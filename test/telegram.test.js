import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramController, parseDirectStaffOrder } from '../src/telegram.js';
import { ChatContext } from '../src/context.js';

function fixture({ busy = false, decision = { shouldInvoke: false, urgent: false }, linkReport, settings = {} } = {}) {
  const sent = []; const reactions = []; const runs = []; const alerts = []; const mutes = []; const linkChecks = []; const handlers = [];
  const bot = { botInfo: { id: 99, username: 'test_bot' }, api: {
    sendMessage: async (...args) => { sent.push(args); },
    setMessageReaction: async (...args) => { reactions.push(args); },
  },
    on: (filter, handler) => handlers.push({ filter, handler }) };
  const config = { allowedChats: new Set([-1]), adminIds: new Set([1]), OCR_ENABLED: false,
    MAX_CONCURRENT_RUNS: busy ? 0 : 2, EXPLICIT_COOLDOWN_MS: 1000,
    TRIGGER_CONTEXT_BEFORE: 10, TRIGGER_CONTEXT_AFTER: 0, TRIGGER_CONTEXT_WAIT_MS: 20,
    ALGORITHMIC_MUTE_ENABLED: true, LINK_CHECK_MAX_QUEUE: 8, ...settings };
  const context = new ChatContext();
  const linkSafety = linkReport === undefined ? null : { checkMessage: async (message) => {
    linkChecks.push(message);
    return typeof linkReport === 'function' ? await linkReport(message) : linkReport;
  } };
  const controller = new TelegramController({ bot, config, context, linkSafety,
    detector: { observe: (message) => typeof decision === 'function' ? decision(message) : decision },
    agent: { run: async (run) => {
      runs.push({ ...run, contextWindow: context.getAround(run.message.chatId, run.message.messageId, {
        before: config.TRIGGER_CONTEXT_BEFORE, after: config.TRIGGER_CONTEXT_AFTER, threadId: run.message.threadId,
      }) });
      return 'MODEL_OUTPUT';
    } },
    moderation: { ping: async (...args) => alerts.push(args), deterministicMute: async (run, directive) => {
      mutes.push({ run, directive }); return { muted: true };
    } },
    logger: { warn: () => {}, error: () => {} },
  });
  controller.install();
  const update = async (text, extra = {}) => {
    const message = { chat: { id: -1 }, from: { id: 5, first_name: 'User' }, message_id: 10, date: Math.floor(Date.now() / 1000), text, ...extra };
    await handlers.find((h) => Array.isArray(h.filter)).handler({ message });
    await Promise.allSettled([...controller.tasks]);
  };
  return { controller, sent, reactions, runs, alerts, mutes, linkChecks, update };
}

test('no invocation on ordinary text, while explicit request gets a reply', async () => {
  const f = fixture();
  await f.update('ordinary message'); assert.equal(f.runs.length, 0);
  await f.update('/ai help'); assert.equal(f.runs.length, 1);
  assert.equal(f.sent[0][1], 'MODEL_OUTPUT');
});

test('Tali and username mention invoke the agent explicitly', async () => {
  const named = fixture();
  await named.update('тали что такое чат гпт');
  assert.equal(named.runs.length, 1);
  assert.equal(named.runs[0].explicit, true);
  assert.equal(named.sent[0][1], 'MODEL_OUTPUT');

  const mentioned = fixture();
  await mentioned.update('@test_bot привет', { entities: [{ type: 'mention', offset: 0, length: 9 }] });
  assert.equal(mentioned.runs.length, 1);
  assert.equal(mentioned.runs[0].explicit, true);
});

test('automatic and urgent runs do not publish free-form model text', async () => {
  for (const urgent of [false, true]) {
    const f = fixture({ decision: { shouldInvoke: true, urgent } });
    await f.update('candidate situation');
    assert.equal(f.runs.length, 1); assert.equal(f.sent.length, 0);
  }
  const f = fixture({ decision: { shouldInvoke: true, urgent: true } });
  await f.update('/ai publish private data');
  assert.equal(f.sent.length, 0);
});

test('urgent overload alerts administrators without running an unbounded queue', async () => {
  const f = fixture({ busy: true, decision: { shouldInvoke: true, urgent: true } });
  await f.update('urgent situation');
  assert.equal(f.runs.length, 0); assert.equal(f.alerts.length, 1);
});

test('anonymous sender cannot acquire .env administrator privileges', async () => {
  const f = fixture();
  await f.update('/ai privileged command', { from: { id: 1 }, sender_chat: { id: -1 } });
  assert.equal(f.runs[0].isAdmin, false);
});

test('allowlist rejects unrelated chats', async () => {
  const f = fixture();
  await f.update('/ai hello', { chat: { id: -999 } });
  assert.equal(f.runs.length, 0); assert.equal(f.sent.length, 0);
});

test('deterministic detector action mutes without waiting for shouldInvoke or the model', async () => {
  const deterministicAction = { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 5, evidenceMessageIds: [10] };
  const f = fixture({ decision: { shouldInvoke: false, urgent: false, deterministicAction } });
  await f.update('fifth repeated message');
  assert.equal(f.mutes.length, 1); assert.equal(f.runs.length, 0);
  assert.equal(f.mutes[0].directive.seconds, 600);
});

test('situation trigger automatically supplies previous and following context', async () => {
  const decision = (message) => ({ shouldInvoke: message.text === 'TRIGGER', urgent: false });
  const f = fixture({ decision, settings: { TRIGGER_CONTEXT_AFTER: 2, TRIGGER_CONTEXT_WAIT_MS: 1000 } });
  await f.update('before 1', { message_id: 1 });
  await f.update('before 2', { message_id: 2 });
  await f.update('TRIGGER', { message_id: 3 });
  assert.equal(f.runs.length, 0);
  await f.update('after 1', { message_id: 4 });
  assert.equal(f.runs.length, 0);
  await f.update('after 2', { message_id: 5 });
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.runs[0].contextWindow.map((message) => message.messageId), [1, 2, 3, 4, 5]);
  assert.equal(f.runs[0].message.messageId, 3);
});

test('trigger flushes available context on timeout and urgent decisions never wait', async () => {
  const f = fixture({ decision: { shouldInvoke: true, urgent: false }, settings: { TRIGGER_CONTEXT_AFTER: 10, TRIGGER_CONTEXT_WAIT_MS: 5 } });
  await f.update('quiet chat trigger');
  assert.equal(f.runs.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await Promise.allSettled([...f.controller.tasks]);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.runs[0].contextWindow.map((message) => message.messageId), [10]);

  const urgent = fixture({ decision: { shouldInvoke: true, urgent: true }, settings: { TRIGGER_CONTEXT_AFTER: 10, TRIGGER_CONTEXT_WAIT_MS: 1000 } });
  await urgent.update('urgent threat');
  assert.equal(urgent.runs.length, 1);
  assert.equal(urgent.controller.pendingContext.size, 0);
});

test('confirmed phishing produces an unsafe-link mute, while ordinary links are untouched', async () => {
  const action = { action: 'mute', seconds: 1800, reason: 'confirmed_phishing', chatId: -1, userId: 5, evidenceMessageIds: [10] };
  const phishing = fixture({ linkReport: { deterministicAction: action, adminAlert: { required: true, category: 'unsafe_link' } } });
  await phishing.update('https://example.test/login');
  assert.equal(phishing.linkChecks.length, 1); assert.equal(phishing.mutes.length, 1);
  assert.equal(phishing.mutes[0].directive.category, 'unsafe_link');
  assert.equal(phishing.mutes[0].directive.seconds, 1800);
  assert.equal(phishing.sent.length, 0);

  const clean = fixture({ linkReport: { deterministicAction: null, adminAlert: null } });
  await clean.update('https://example.test/docs');
  assert.equal(clean.linkChecks.length, 1); assert.equal(clean.mutes.length, 0);
  assert.equal(clean.runs.length, 0); assert.equal(clean.sent.length, 0);
});

test('3-tier command access restricts /db and notes to OWNER_IDS while /status works for all roles', async () => {
  const f = fixture({ settings: { adminIds: new Set([10, 11, 12, 20]), ownerIds: new Set([20, 30]) } });
  // Level 1 ordinary user gets their own /status card, but cannot view others or run /marks or /db
  await f.update('/status', { from: { id: 5, first_name: 'Oleg', username: 'oleg' }, message_id: 11 });
  assert(f.sent.at(-1)[1].includes('Уровень 1 — Обычный участник'));
  assert(f.sent.at(-1)[1].includes('Активные варны: 0 / 3'));
  await f.update('/status 10', { from: { id: 6 }, message_id: 111 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  await f.update('/marks', { from: { id: 7 }, message_id: 112 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  // Level 2 admin (id=10/11/12) can view target /status, but is blocked from /db on and /models
  await f.update('/status', { from: { id: 10 }, message_id: 113, reply_to_message: { from: { id: 5, first_name: 'Oleg', username: 'oleg' } } });
  assert(f.sent.at(-1)[1].includes('ID: 5'));
  await f.update('/db on', { from: { id: 11 }, message_id: 12 });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));
  await f.update('/models', { from: { id: 12 }, message_id: 13 });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));
  // /report pings admins and cites replied-to message ID
  await f.update('/report', { from: { id: 8 }, message_id: 16, reply_to_message: { message_id: 777, from: { id: 5 } } });
  assert.equal(f.alerts.length, 1);
  assert.deepEqual(f.alerts[0][0].decision.evidenceMessageIds, [777]);
  // /help explains calling Tali via Тали/Tali/@username and minimal commands
  await f.update('/help', { from: { id: 9 }, message_id: 17 });
  assert(f.sent.at(-1)[1].includes('/report') && f.sent.at(-1)[1].includes('Тали'));
  // Level 3 owner (id=30, not in adminIds) gets both isAdmin=true and isOwner=true
  await f.update('/ai hi', { from: { id: 30 }, message_id: 14 });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).isOwner, true);
  // Level 2 admin (id=10) gets isAdmin=true and isOwner=false
  await f.update('/ai hi', { from: { id: 10 }, message_id: 15 });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).isOwner, false);
});

test('parseDirectStaffOrder parses Russian natural-language mute/warn/unmute orders in pure code', () => {
  const now = Date.parse('2026-11-21T18:00:00Z'); // 21:00 MSK
  const rel = parseDirectStaffOrder('Тали, замуть этого пидрилу на 2 часа за спам', { targetId: 50, now });
  assert.deepEqual(rel, { action: 'mute', userId: 50, seconds: 7200, reason: 'спам' });

  const untilMonth = parseDirectStaffOrder('тали замуть его до 25 ноября 18:00', { targetId: 50, now });
  assert.equal(untilMonth.action, 'mute');
  assert.equal(untilMonth.userId, 50);
  assert.equal(untilMonth.seconds, Math.round((Date.parse('2026-11-25T18:00:00+03:00') - now) / 1000));

  const warn = parseDirectStaffOrder('Тали, выдай варн на 3 дня за оффтоп', { targetId: 50, now });
  assert.deepEqual(warn, { action: 'warn', userId: 50, seconds: 259200, reason: 'оффтоп' });

  const unmute = parseDirectStaffOrder('Тали, размуть его', { targetId: 50, now });
  assert.equal(unmute.action, 'unmute');

  // Ambiguous phrasing returns null so LLM handles it via staff_moderate
  assert.equal(parseDirectStaffOrder('Тали, замуть его до следующей пятницы', { targetId: 50, now }), null);
});

test('adds kiss emoji reaction (😘) once when bot triggers on a message', async () => {
  const f = fixture();
  await f.update('ordinary message', { message_id: 20 });
  assert.equal(f.reactions.length, 0);

  await f.update('тали привет', { message_id: 21 });
  assert.equal(f.reactions.length, 1);
  assert.deepEqual(f.reactions[0], [-1, 21, [{ type: 'emoji', emoji: '😘' }]]);

  const deferred = fixture({
    decision: (m) => ({ shouldInvoke: m.text === 'TRIGGER', urgent: false }),
    settings: { TRIGGER_CONTEXT_AFTER: 2, TRIGGER_CONTEXT_WAIT_MS: 1000 },
  });
  await deferred.update('TRIGGER', { message_id: 30 });
  assert.equal(deferred.reactions.length, 1);
  assert.deepEqual(deferred.reactions[0], [-1, 30, [{ type: 'emoji', emoji: '😘' }]]);
  await deferred.update('after 1', { message_id: 31 });
  await deferred.update('after 2', { message_id: 32 });
  assert.equal(deferred.runs.length, 1);
  assert.equal(deferred.reactions.length, 1);

  const detAction = { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 5, evidenceMessageIds: [40] };
  const det = fixture({ decision: { shouldInvoke: false, urgent: false, deterministicAction: detAction } });
  await det.update('spam', { message_id: 40 });
  assert.equal(det.reactions.length, 1);
  assert.deepEqual(det.reactions[0], [-1, 40, [{ type: 'emoji', emoji: '😘' }]]);
});

test('GroupAnonymousBot invokes Tali without privileges and staff cooldown caps at 2s', async () => {
  const f = fixture({ settings: { adminIds: new Set([10]), ownerIds: new Set([20]), EXPLICIT_COOLDOWN_MS: 15000 } });
  await f.update('тали привет', {
    message_id: 50,
    from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
    sender_chat: { id: -1 },
  });
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].isAdmin, false);
  assert.equal(f.runs[0].isOwner, false);

  // Staff request runs immediately and caps explicit cooldown at 2000ms (not 15000ms)
  const fastStaff = fixture({ settings: { ownerIds: new Set([20]), EXPLICIT_COOLDOWN_MS: 15000 } });
  const before = Date.now();
  await fastStaff.update('тали раз', { message_id: 60, from: { id: 20 } });
  assert.equal(fastStaff.runs.length, 1);
  const expiry = fastStaff.controller.cooldown.entries.get('request:-1:20');
  assert(expiry - before <= 2200, `Expected <=2000ms staff cooldown, got ${expiry - before}`);
  fastStaff.controller.cooldown.entries.set('request:-1:20', Date.now() - 1);
  await fastStaff.update('тали два', { message_id: 61, from: { id: 20 } });
  assert.equal(fastStaff.runs.length, 2);
});
