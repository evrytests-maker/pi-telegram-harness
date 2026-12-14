import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LinkSafetyChecker, checkMessageLinks,
  createGoogleSafeBrowsingProvider, createUrlhausProvider,
} from '../src/link-safety.js';

const message = (text, extra = {}) => ({ chatId: -100, userId: 42, messageId: 99, text, ...extra });
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' },
});
const google = () => createGoogleSafeBrowsingProvider({ apiKey: 'unit-test-key' });
const urlhaus = () => createUrlhausProvider({ apiKey: 'unit-test-key' });
const googleMatch = (url, threatType = 'SOCIAL_ENGINEERING') => ({
  matches: [{ threatType, platformType: 'ANY_PLATFORM', threatEntryType: 'URL', threat: { url }, cacheDuration: '300s' }],
});

test('Safe Browsing SOCIAL_ENGINEERING is confirmed phishing with admin alert and 1800 second mute', async () => {
  const calls = [];
  const checker = new LinkSafetyChecker({
    providers: [google()],
    fetch: async (url, init) => {
      calls.push({ url, init });
      const body = JSON.parse(init.body);
      return json(googleMatch(body.threatInfo.threatEntries[0].url));
    },
  });
  const report = await checker.checkMessage(message('Проверь https://example.test/login.'));
  assert.equal(report.status, 'confirmed_phishing');
  assert.equal(report.confirmedPhishing, true);
  assert.equal(report.checkedUrlCount, 1);
  assert.equal(report.results[0].providers[0].verdict, 'phishing');
  assert.equal(report.results[0].providers[0].threatType, 'SOCIAL_ENGINEERING');
  assert.equal(report.deterministicAction.evidenceIds.length, 1);
  assert.deepEqual(report.deterministicAction, {
    action: 'mute', seconds: 1800, reason: 'confirmed_phishing',
    chatId: -100, userId: 42, evidenceMessageIds: [99],
    evidenceIds: report.deterministicAction.evidenceIds,
  });
  assert.equal(report.adminAlert.required, true);
  assert.equal(report.adminAlert.category, 'unsafe_link');
  assert.deepEqual(report.adminAlert.evidenceIds, report.deterministicAction.evidenceIds);
  assert.equal(calls.length, 1);
  const endpoint = new URL(calls[0].url);
  assert.equal(endpoint.hostname, 'safebrowsing.googleapis.com');
  assert.equal(endpoint.searchParams.get('key'), null, 'API key must not be placed in query string');
  assert.equal(calls[0].init.headers['X-Goog-Api-Key'], 'unit-test-key');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(calls[0].init.signal.aborted, false);
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('example.test'), false, 'report does not republish URLs');
  assert.equal(serialized.includes('unit-test-key'), false, 'report does not leak credentials');
});

test('ordinary links and explicit clean provider answers never create deletion or sanctions', async () => {
  const checker = new LinkSafetyChecker({
    providers: [google(), urlhaus()],
    fetch: async (url) => new URL(url).hostname === 'safebrowsing.googleapis.com'
      ? json({}) : json({ query_status: 'no_results' }),
  });
  const report = await checker.checkMessage(message('Документация: https://example.test/docs'));
  assert.equal(report.status, 'not_confirmed');
  assert.equal(report.confirmedPhishing, false);
  assert.equal(report.deterministicAction, null);
  assert.equal(report.adminAlert, null);
  assert.equal(report.results[0].providers.every((provider) => provider.verdict === 'clean'), true);
  assert.equal(Object.hasOwn(report, 'delete'), false);
});

test('timeouts, HTTP failures, malformed data, unknown status and non-phishing malware are not proof', async (t) => {
  const scenarios = [
    ['timeout', async () => { throw new DOMException('timeout', 'TimeoutError'); }],
    ['http error', async () => json({}, 503)],
    ['invalid json', async () => new Response('{broken', { status: 200 })],
    ['malformed result', async () => json({ matches: 'not-an-array' })],
    ['malware only', async (url, init) => {
      const body = JSON.parse(init.body);
      return json(googleMatch(body.threatInfo.threatEntries[0].url, 'MALWARE'));
    }],
    ['unknown threat status', async (url, init) => {
      const body = JSON.parse(init.body);
      return json(googleMatch(body.threatInfo.threatEntries[0].url, 'THREAT_TYPE_UNSPECIFIED'));
    }],
  ];
  for (const [name, fetch] of scenarios) {
    await t.test(name, async () => {
      const report = await new LinkSafetyChecker({ providers: [google()], fetch })
        .checkMessage(message('https://example.test/account'));
      assert.equal(report.confirmedPhishing, false);
      assert.equal(report.deterministicAction, null);
      if (name !== 'malware only') assert.equal(report.adminAlert, null);
      else assert.equal(report.adminAlert.reason, 'known_other_threat');
      assert.notEqual(report.status, 'confirmed_phishing');
    });
  }
});

test('URLhaus never pretends to confirm phishing, and known malware goes to human review', async (t) => {
  const scenarios = [
    ['online phishing', { query_status: 'ok', url_status: 'online', threat: 'phishing', tags: [] }, false],
    ['online phishing tag', { query_status: 'ok', url_status: 'online', threat: 'other', tags: ['Phishing'] }, false],
    ['offline phishing', { query_status: 'ok', url_status: 'offline', threat: 'phishing', tags: [] }, false],
    ['online malware', { query_status: 'ok', url_status: 'online', threat: 'malware_download', tags: ['exe'] }, false],
    ['unknown listing status', { query_status: 'ok', url_status: 'unknown', threat: 'phishing', tags: [] }, false],
  ];
  for (const [name, response, confirmed] of scenarios) {
    await t.test(name, async () => {
      let requestBody;
      const checker = new LinkSafetyChecker({
        providers: [urlhaus()],
        fetch: async (url, init) => { requestBody = init.body; return json(response); },
      });
      const report = await checker.checkMessage(message('https://example.test/verify'));
      assert.equal(report.confirmedPhishing, confirmed);
      assert.equal(report.deterministicAction === null, !confirmed);
      if (response.url_status === 'online' || response.url_status === 'offline') assert.equal(report.adminAlert.reason, 'known_other_threat');
      assert.match(requestBody, /url=https/);
    });
  }
});

test('independent provider quorum is configurable and unknown never counts as confirmation', async () => {
  const bothPositive = new LinkSafetyChecker({
    providers: [google(), { id: 'independent_test_adapter', check: async (urls) => urls.map(() => ({ verdict: 'phishing' })) }], minConfirmations: 2,
    fetch: async (url, init) => {
      if (new URL(url).hostname === 'urlhaus-api.abuse.ch') {
        return json({ query_status: 'ok', url_status: 'online', threat: 'phishing', tags: [] });
      }
      const body = JSON.parse(init.body);
      return json(googleMatch(body.threatInfo.threatEntries[0].url));
    },
  });
  const confirmed = await bothPositive.checkMessage(message('https://example.test/login'));
  assert.equal(confirmed.results[0].phishingConfirmations, 2);
  assert.equal(confirmed.evidenceIds.length, 2);
  assert.equal(confirmed.deterministicAction.seconds, 1800);

  const onePositive = new LinkSafetyChecker({
    providers: [google(), urlhaus()], minConfirmations: 2,
    fetch: async (url, init) => {
      if (new URL(url).hostname === 'urlhaus-api.abuse.ch') return json({ query_status: 'no_results' });
      const body = JSON.parse(init.body);
      return json(googleMatch(body.threatInfo.threatEntries[0].url));
    },
  });
  const insufficient = await onePositive.checkMessage(message('https://example.test/login'));
  assert.equal(insufficient.results[0].phishingConfirmations, 1);
  assert.equal(insufficient.deterministicAction, null);
  assert.equal(insufficient.adminAlert, null);

  const unavailableSecond = new LinkSafetyChecker({
    providers: [google(), urlhaus()], minConfirmations: 2,
    fetch: async (url, init) => {
      if (new URL(url).hostname === 'urlhaus-api.abuse.ch') throw new Error('offline');
      const body = JSON.parse(init.body);
      return json(googleMatch(body.threatInfo.threatEntries[0].url));
    },
  });
  const unknown = await unavailableSecond.checkMessage(message('https://example.test/login'));
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.deterministicAction, null);
});

test('one explicit confirmation remains sufficient at default policy even if another provider is down', async () => {
  const checker = new LinkSafetyChecker({
    providers: [google(), urlhaus()],
    fetch: async (url, init) => {
      if (new URL(url).hostname === 'urlhaus-api.abuse.ch') throw new Error('offline');
      const body = JSON.parse(init.body);
      return json(googleMatch(body.threatInfo.threatEntries[0].url));
    },
  });
  const report = await checker.checkMessage(message('https://example.test/login'));
  assert.equal(report.confirmedPhishing, true);
  assert.equal(report.results[0].phishingConfirmations, 1);
  assert.equal(report.deterministicAction.seconds, 1800);
});

test('response byte limits fail closed without mistaking oversized payloads for phishing', async () => {
  const checker = new LinkSafetyChecker({
    providers: [google()], maxResponseBytes: 32,
    fetch: async () => json({ matches: [], padding: 'x'.repeat(200) }),
  });
  const report = await checker.checkMessage(message('https://example.test/'));
  assert.equal(report.status, 'unknown');
  assert.equal(report.deterministicAction, null);
  const announced = new LinkSafetyChecker({
    providers: [google()], maxResponseBytes: 32,
    fetch: async () => new Response('{}', { status: 200, headers: { 'content-length': '1000' } }),
  });
  assert.equal((await announced.checkMessage(message('https://example.test/'))).deterministicAction, null);
});

test('provider endpoints are bounded HTTPS allowlists and custom endpoints require explicit trust', async () => {
  for (const endpoint of [
    'http://safebrowsing.googleapis.com/v4/threatMatches:find',
    'https://127.0.0.1/check', 'https://localhost/check', 'https://scanner.example.test/check',
  ]) assert.throws(() => createGoogleSafeBrowsingProvider({ apiKey: 'x', endpoint }), TypeError);
  assert.throws(() => createGoogleSafeBrowsingProvider({
    apiKey: 'x', endpoint: 'https://127.0.0.1/check', allowedHosts: ['127.0.0.1'],
  }), TypeError);

  let called;
  const provider = createGoogleSafeBrowsingProvider({
    apiKey: 'x', endpoint: 'https://scanner.example.test/check', allowedHosts: ['scanner.example.test'],
  });
  const report = await checkMessageLinks(message('https://example.test/'), {
    providers: [provider], fetch: async (url) => { called = new URL(url); return json({}); },
  });
  assert.equal(called.hostname, 'scanner.example.test');
  assert.equal(called.pathname, '/check');
  assert.equal(report.deterministicAction, null);
});

test('URL count, text and URL length are bounded; only provider endpoints are fetched', async () => {
  let calls = 0;
  let submitted = 0;
  const checker = new LinkSafetyChecker({
    providers: [google()], maxUrls: 2, maxTextLength: 4096,
    fetch: async (url, init) => {
      calls++;
      assert.equal(new URL(url).hostname, 'safebrowsing.googleapis.com');
      submitted = JSON.parse(init.body).threatInfo.threatEntries.length;
      return json({});
    },
  });
  const report = await checker.checkMessage(message([
    'https://one.example.test/a', 'https://two.example.test/b', 'https://three.example.test/c',
  ].join(' ')));
  assert.equal(calls, 1);
  assert.equal(submitted, 2);
  assert.equal(report.checkedUrlCount, 2);
  assert.equal(report.truncated, true);
  assert.equal(report.deterministicAction, null);
  assert.equal((await checker.checkMessage(message('Обычный текст без ссылок'))).status, 'no_links');
  assert.equal(calls, 1, 'no resolver or provider request for text without links');
});

test('invalid checker configuration and message context are rejected before any network request', async () => {
  assert.throws(() => new LinkSafetyChecker({ providers: [google()], minConfirmations: 2 }), TypeError);
  assert.throws(() => new LinkSafetyChecker({ providers: [google()], timeoutMs: 0 }), TypeError);
  assert.throws(() => new LinkSafetyChecker({ providers: [google()], maxUrls: 100 }), TypeError);
  assert.throws(() => createGoogleSafeBrowsingProvider(), TypeError);
  assert.throws(() => createUrlhausProvider(), TypeError);
  const checker = new LinkSafetyChecker({ providers: [google()], fetch: async () => { throw new Error('must not fetch'); } });
  await assert.rejects(() => checker.checkMessage({ text: 'https://example.test' }), TypeError);
  const noProviders = new LinkSafetyChecker({ providers: [], fetch: async () => { throw new Error('must not fetch'); } });
  const report = await noProviders.checkMessage(message('https://example.test'));
  assert.equal(report.status, 'unknown');
  assert.equal(report.deterministicAction, null);
});

test('Google uses the official threat field and never accepts the old incorrect mock shape', async () => {
  const report = await new LinkSafetyChecker({ providers: [google()], fetch: async () => json({
    matches: [{ threatType: 'SOCIAL_ENGINEERING', threatEntry: { url: 'https://example.test/' } }],
  }) }).checkMessage(message('https://example.test/'));
  assert.equal(report.status, 'unknown');
  assert.equal(report.deterministicAction, null);
});

test('bare Telegram and www links are checked without fetching the submitted destination', async () => {
  let submitted;
  const checker = new LinkSafetyChecker({ providers: [google()], fetch: async (endpoint, init) => {
    assert.equal(new URL(endpoint).hostname, 'safebrowsing.googleapis.com');
    submitted = JSON.parse(init.body).threatInfo.threatEntries.map((entry) => entry.url);
    return json({});
  } });
  await checker.checkMessage(message('t.me/example_channel и www.example.test/help'));
  assert.deepEqual(submitted, ['https://t.me/example_channel', 'https://www.example.test/help']);
});

test('URLs containing deceptive @ userinfo are stripped and still checked rather than bypassed', async () => {
  const submitted = [];
  const checker = new LinkSafetyChecker({
    providers: [google()],
    fetch: async (_endpoint, init) => {
      const urls = JSON.parse(init.body).threatInfo.threatEntries.map((entry) => entry.url);
      submitted.push(...urls);
      return json(googleMatch(urls[0]));
    },
  });
  const report = await checker.checkMessage(message('https://trusted.google.com:pass@evil-phish.example/login'));
  assert.deepEqual(submitted, ['https://evil-phish.example/login']);
  assert.equal(report.checkedUrlCount, 1);
  assert.equal(report.confirmedPhishing, true);
  assert.equal(report.deterministicAction.action, 'mute');
});

test('verdict cache avoids duplicate provider calls within TTL, expires after TTL, bounds size, and never caches errors', async () => {
  let now = 10000;
  let calls = 0;
  let shouldFail = false;
  const checker = new LinkSafetyChecker({
    providers: [google()],
    cacheTtlMs: 300000,
    cacheMaxEntries: 2,
    now: () => now,
    fetch: async (_endpoint, init) => {
      calls++;
      if (shouldFail) return json({}, 503);
      const urls = JSON.parse(init.body).threatInfo.threatEntries.map((entry) => entry.url);
      return json(urls.includes('https://bad.example/a') ? googleMatch('https://bad.example/a') : {});
    },
  });

  // First check hits network
  const first = await checker.checkMessage(message('https://bad.example/a', { messageId: 1 }));
  assert.equal(first.confirmedPhishing, true);
  assert.equal(calls, 1);

  // Second check within TTL hits cache without network call
  const second = await checker.checkMessage(message('https://bad.example/a', { messageId: 2 }));
  assert.equal(second.confirmedPhishing, true);
  assert.deepEqual(second.deterministicAction.evidenceMessageIds, [2]);
  assert.equal(calls, 1);

  // Advance past TTL -> re-queries provider
  now += 300001;
  await checker.checkMessage(message('https://bad.example/a', { messageId: 3 }));
  assert.equal(calls, 2);

  // Bound max entries to 2 (LRU eviction): add b and c, evicting a
  await checker.checkMessage(message('https://ok.example/b', { messageId: 4 }));
  await checker.checkMessage(message('https://ok.example/c', { messageId: 5 }));
  assert.equal(calls, 4);
  await checker.checkMessage(message('https://bad.example/a', { messageId: 6 }));
  assert.equal(calls, 5, 'evicted URL must be queried again');

  // Errors are never cached
  shouldFail = true;
  const errReport = await checker.checkMessage(message('https://flaky.example/x', { messageId: 7 }));
  assert.equal(errReport.status, 'unknown');
  assert.equal(calls, 6);
  shouldFail = false;
  const recovered = await checker.checkMessage(message('https://flaky.example/x', { messageId: 8 }));
  assert.equal(recovered.status, 'not_confirmed');
  assert.equal(calls, 7, 'transient error must not be cached');
});
