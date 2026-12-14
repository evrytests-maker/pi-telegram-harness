import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

const GOOGLE_ENDPOINT = 'https://safebrowsing.googleapis.com/v4/threatMatches:find';
const URLHAUS_ENDPOINT = 'https://urlhaus-api.abuse.ch/v1/url/';
const VERDICTS = new Set(['clean', 'phishing', 'other_threat', 'unknown']);
const CACHEABLE_VERDICTS = new Set(['clean', 'phishing', 'other_threat']);

function boundedInteger(value, name, minimum, maximum) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be a safe integer in ${minimum}..${maximum}`);
  }
  return value;
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function providerId(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/u.test(value)) {
    throw new TypeError('Provider id must match [a-z][a-z0-9_-]{0,47}');
  }
  return value;
}

function apiKey(value, required) {
  if (value === undefined && !required) return null;
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) {
    throw new TypeError('Provider API key must be a string of 1..512 characters');
  }
  return value;
}

function safeEndpoint(value, defaultHost, allowedHosts) {
  const endpoint = new URL(value);
  const hostname = endpoint.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  const hosts = allowedHosts ?? [defaultHost];
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > 8
    || hosts.some((host) => typeof host !== 'string' || host.length < 1 || host.length > 253)) {
    throw new TypeError('allowedHosts must contain 1..8 hostnames');
  }
  const allowed = new Set(hosts.map((host) => host.toLowerCase().replace(/^\[|\]$/gu, '')));
  // Production providers use HTTPS DNS names. Rejecting IP literals and local
  // names also prevents accidentally turning a configurable resolver into SSRF.
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash
    || (endpoint.port && endpoint.port !== '443') || isIP(hostname)
    || hostname === 'localhost' || hostname.endsWith('.localhost')
    || hostname.endsWith('.local') || hostname.endsWith('.internal') || !allowed.has(hostname)) {
    throw new TypeError('Provider endpoint must be an explicitly allowed public HTTPS DNS host');
  }
  return endpoint;
}

function normalizeSubmittedUrl(value, maxUrlLength) {
  if (typeof value !== 'string' || value.length < 1 || value.length > maxUrlLength) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    // Strip deceptive userinfo (e.g. https://trusted.com@phishing.example/) so @ tricks never bypass checks.
    url.username = '';
    url.password = '';
    url.hash = '';
    const normalized = url.toString();
    return normalized.length <= maxUrlLength ? normalized : null;
  } catch {
    return null;
  }
}

function urlIdentifier(url) {
  // Reports do not echo URLs, query tokens, or potential credentials.
  return createHash('sha256').update(url).digest('hex').slice(0, 24);
}

function extractUrls(text, options) {
  const source = text.slice(0, options.maxTextLength);
  const candidates = source.match(/https?:\/\/[^\s<>"'`]+|(?<![\p{L}\p{N}_])(?:www[.]|t[.]me\/)[^\s<>"'`]+/giu) ?? [];
  const urls = [];
  const seen = new Set();
  let invalidUrlCount = 0;
  let truncated = text.length > options.maxTextLength;
  for (const candidate of candidates) {
    // Sentence punctuation is not part of the usual copied link. This parsing
    // choice never contributes to a safety/phishing verdict.
    const cleaned = candidate.replace(/[.,!?;:\)\]\}…]+$/gu, '');
    const url = normalizeSubmittedUrl(/^https?:\/\//iu.test(cleaned) ? cleaned : `https://${cleaned}`, options.maxUrlLength);
    if (!url) { invalidUrlCount++; continue; }
    if (seen.has(url)) continue;
    if (urls.length >= options.maxUrls) { truncated = true; continue; }
    seen.add(url);
    urls.push(url);
  }
  return { urls, invalidUrlCount, truncated };
}

/** Google Safe Browsing v4 adapter. SOCIAL_ENGINEERING is explicit phishing evidence. */
export function createGoogleSafeBrowsingProvider({ apiKey: key, endpoint = GOOGLE_ENDPOINT, allowedHosts } = {}) {
  const validKey = apiKey(key, true);
  const base = safeEndpoint(endpoint, new URL(GOOGLE_ENDPOINT).hostname, allowedHosts);
  const id = 'google_safe_browsing';
  return Object.freeze({
    id,
    async check(urls, { request }) {
      const target = new URL(base);
      const body = JSON.stringify({
        client: { clientId: 'pi-telegram-harness', clientVersion: '1.0.0' },
        threatInfo: {
          threatTypes: ['SOCIAL_ENGINEERING', 'MALWARE', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION'],
          platformTypes: ['ANY_PLATFORM'], threatEntryTypes: ['URL'],
          threatEntries: urls.map((url) => ({ url })),
        },
      });
      const data = await request(target, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'X-Goog-Api-Key': validKey,
        },
        body,
      });
      if (!plainObject(data) || (data.matches !== undefined && !Array.isArray(data.matches))) {
        throw new Error('Invalid Safe Browsing response');
      }
      const results = urls.map(() => ({ verdict: 'clean' }));
      for (const match of data.matches ?? []) {
        if (!plainObject(match) || typeof match.threatType !== 'string'
          || !plainObject(match.threat) || typeof match.threat.url !== 'string') {
          throw new Error('Invalid Safe Browsing match');
        }
        const matched = normalizeSubmittedUrl(match.threat.url, 8192);
        const index = matched === null ? -1 : urls.indexOf(matched);
        if (index < 0) continue;
        if (match.threatType === 'SOCIAL_ENGINEERING') {
          results[index] = { verdict: 'phishing', threatType: match.threatType };
        } else if (['MALWARE', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION'].includes(match.threatType)) {
          if (results[index].verdict !== 'phishing') results[index] = { verdict: 'other_threat', threatType: match.threatType };
        } else if (results[index].verdict === 'clean') {
          results[index] = { verdict: 'unknown' };
        }
      }
      return results;
    },
  });
}

/**
 * URLhaus tracks malware distribution, not phishing. A positive listing is a
 * human-review signal only, never an independent phishing confirmation.
 */
export function createUrlhausProvider({ apiKey: key, endpoint = URLHAUS_ENDPOINT, allowedHosts } = {}) {
  const validKey = apiKey(key, true);
  const base = safeEndpoint(endpoint, new URL(URLHAUS_ENDPOINT).hostname, allowedHosts);
  const id = 'urlhaus';
  return Object.freeze({
    id,
    async check(urls, { request }) {
      return Promise.all(urls.map(async (url) => {
        const headers = { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' };
        if (validKey !== null) headers['auth-key'] = validKey;
        const data = await request(base, {
          method: 'POST', headers, body: new URLSearchParams({ url }).toString(),
        });
        if (!plainObject(data) || typeof data.query_status !== 'string') throw new Error('Invalid URLhaus response');
        if (data.query_status === 'no_results') return { verdict: 'clean' };
        if (data.query_status !== 'ok') return { verdict: 'unknown' };
        if (typeof data.url_status !== 'string'
          || (data.threat !== undefined && typeof data.threat !== 'string')
          || (data.tags !== undefined && (!Array.isArray(data.tags) || data.tags.some((tag) => typeof tag !== 'string')))) {
          throw new Error('Invalid URLhaus listing');
        }
        const threat = data.threat?.toLowerCase() ?? '';
        if (data.url_status === 'online' && threat) return { verdict: 'other_threat', threatType: threat.toUpperCase().slice(0, 64) };
        if (data.url_status === 'offline') return { verdict: 'other_threat', threatType: 'KNOWN_INACTIVE' };
        return { verdict: 'unknown' };
      }));
    },
  });
}

async function readResponseText(response, maxBytes) {
  const announced = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(announced) && announced > maxBytes) throw new Error('Provider response too large');
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) throw new Error('Provider response too large');
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      throw new Error('Provider response too large');
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/** Bounded async reputation checks. No submitted URL is fetched or resolved here. */
export class LinkSafetyChecker {
  constructor(options = {}) {
    this.providers = options.providers ?? [];
    if (!Array.isArray(this.providers) || this.providers.length > 4) throw new TypeError('providers must contain at most 4 adapters');
    const ids = new Set();
    for (const provider of this.providers) {
      if (!plainObject(provider) || typeof provider.check !== 'function') throw new TypeError('Each provider needs an async check function');
      providerId(provider.id);
      if (ids.has(provider.id)) throw new TypeError('Provider ids must be unique');
      ids.add(provider.id);
    }
    this.fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.fetch !== 'function') throw new TypeError('fetch must be a function');
    this.timeoutMs = boundedInteger(options.timeoutMs ?? 5000, 'timeoutMs', 1, 60000);
    this.maxResponseBytes = boundedInteger(options.maxResponseBytes ?? 65536, 'maxResponseBytes', 1, 1048576);
    this.maxRequestBytes = boundedInteger(options.maxRequestBytes ?? 65536, 'maxRequestBytes', 1, 1048576);
    this.maxTextLength = boundedInteger(options.maxTextLength ?? 65536, 'maxTextLength', 1, 262144);
    this.maxUrls = boundedInteger(options.maxUrls ?? 8, 'maxUrls', 1, 32);
    this.maxUrlLength = boundedInteger(options.maxUrlLength ?? 2048, 'maxUrlLength', 128, 8192);
    this.minConfirmations = boundedInteger(options.minConfirmations ?? 1, 'minConfirmations', 1, 4);
    this.cacheTtlMs = boundedInteger(options.cacheTtlMs ?? 300000, 'cacheTtlMs', 0, 86400000);
    this.cacheMaxEntries = boundedInteger(options.cacheMaxEntries ?? 2000, 'cacheMaxEntries', 1, 10000);
    this.now = options.now ?? Date.now;
    if (typeof this.now !== 'function') throw new TypeError('now must be a function');
    if (this.providers.length && this.minConfirmations > this.providers.length) {
      throw new TypeError('minConfirmations cannot exceed the number of independent providers');
    }
    this._cache = new Map();
  }

  _getCachedVerdict(url, id, now) {
    if (this.cacheTtlMs <= 0) return null;
    const bucket = this._cache.get(url);
    if (!bucket) return null;
    const entry = bucket.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      bucket.delete(id);
      if (bucket.size === 0) this._cache.delete(url);
      return null;
    }
    this._cache.delete(url);
    this._cache.set(url, bucket);
    return entry.result;
  }

  _setCachedVerdict(url, id, result, now) {
    if (this.cacheTtlMs <= 0 || !CACHEABLE_VERDICTS.has(result.verdict)) return;
    let bucket = this._cache.get(url);
    if (bucket) {
      this._cache.delete(url);
    } else {
      while (this._cache.size >= this.cacheMaxEntries) {
        const oldestKey = this._cache.keys().next().value;
        if (oldestKey === undefined) break;
        this._cache.delete(oldestKey);
      }
      bucket = new Map();
    }
    bucket.set(id, { result, expiresAt: now + this.cacheTtlMs });
    this._cache.set(url, bucket);
  }

  async _request(endpoint, init) {
    if (init.body !== undefined && Buffer.byteLength(init.body) > this.maxRequestBytes) throw new Error('Provider request too large');
    const response = await this.fetch(endpoint.toString(), {
      ...init, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response || typeof response.ok !== 'boolean') throw new Error('Invalid provider HTTP response');
    if (!response.ok) throw new Error('Provider HTTP error');
    const text = await readResponseText(response, this.maxResponseBytes);
    try { return JSON.parse(text); } catch { throw new Error('Provider response was not JSON'); }
  }

  async checkMessage(message) {
    if (!plainObject(message)) throw new TypeError('message must be an object');
    for (const field of ['chatId', 'userId', 'messageId']) {
      if (!Number.isSafeInteger(message[field])) throw new TypeError(`${field} must be a safe integer`);
    }
    if (message.text !== undefined && typeof message.text !== 'string') throw new TypeError('text must be a string');
    if (message.urls !== undefined && (!Array.isArray(message.urls) || message.urls.some((url) => typeof url !== 'string'))) {
      throw new TypeError('urls must be an array of strings');
    }
    const extracted = extractUrls(message.text ?? '', this);
    let invalidUrlCount = extracted.invalidUrlCount;
    let truncated = extracted.truncated;
    const urls = [...extracted.urls];
    const seen = new Set(urls);
    for (const candidate of message.urls ?? []) {
      const cleaned = typeof candidate === 'string' ? candidate.trim().replace(/[.,!?;:\)\]\}…]+$/gu, '') : '';
      const withScheme = cleaned && !/^[a-z][a-z0-9+.-]*:\/\//iu.test(cleaned) && /^[a-z0-9.-]+\.[a-z]{2,}(?:\/|$|\?|#)/iu.test(cleaned)
        ? `https://${cleaned}`
        : cleaned;
      const url = normalizeSubmittedUrl(withScheme, this.maxUrlLength);
      if (!url) { invalidUrlCount++; continue; }
      if (seen.has(url)) continue;
      if (urls.length >= this.maxUrls) { truncated = true; continue; }
      seen.add(url);
      urls.push(url);
    }
    const base = {
      chatId: message.chatId, userId: message.userId, messageId: message.messageId,
      confirmedPhishing: false, checkedUrlCount: urls.length, invalidUrlCount, truncated,
      results: [], evidenceIds: [], deterministicAction: null, adminAlert: null,
    };
    if (!urls.length) return { ...base, status: 'no_links' };

    const now = this.now();
    const request = (endpoint, init) => this._request(endpoint, init);
    const byProvider = await Promise.all(this.providers.map(async (provider) => {
      const providerResults = new Array(urls.length);
      const uncachedIndices = [];
      const uncachedUrls = [];
      for (let i = 0; i < urls.length; i++) {
        const cached = this._getCachedVerdict(urls[i], provider.id, now);
        if (cached) {
          providerResults[i] = cached;
        } else {
          uncachedIndices.push(i);
          uncachedUrls.push(urls[i]);
        }
      }
      if (uncachedUrls.length > 0) {
        let fetched = null;
        try {
          const outcome = await provider.check(uncachedUrls, { request });
          if (Array.isArray(outcome) && outcome.length === uncachedUrls.length) {
            fetched = outcome;
          }
        } catch {
          fetched = null;
        }
        const writeNow = this.now();
        for (let j = 0; j < uncachedIndices.length; j++) {
          const idx = uncachedIndices[j];
          const rawResult = fetched ? fetched[j] : null;
          if (!plainObject(rawResult) || !VERDICTS.has(rawResult.verdict)) {
            providerResults[idx] = { verdict: 'error' };
          } else {
            const normalized = {
              verdict: rawResult.verdict,
              ...(typeof rawResult.threatType === 'string' ? { threatType: rawResult.threatType.slice(0, 64) } : {}),
            };
            providerResults[idx] = normalized;
            this._setCachedVerdict(uncachedUrls[j], provider.id, normalized, writeNow);
          }
        }
      }
      return { id: provider.id, results: providerResults };
    }));

    const results = urls.map((url, urlIndex) => {
      const urlId = urlIdentifier(url);
      const providers = byProvider.map(({ id, results: providerResults }) => {
        const result = providerResults[urlIndex];
        return {
          providerId: id, verdict: result.verdict,
          ...(result.threatType ? { threatType: result.threatType } : {}),
          ...(result.verdict === 'phishing' ? {
            evidenceId: `${id}:${result.threatType ?? 'PHISHING'}:${urlId}`,
          } : {}),
        };
      });
      const phishing = providers.filter((provider) => provider.verdict === 'phishing');
      const confirmed = new Set(phishing.map((provider) => provider.providerId)).size >= this.minConfirmations;
      const unknown = providers.length === 0 || providers.some((provider) => ['error', 'unknown'].includes(provider.verdict));
      return {
        urlId,
        status: confirmed ? 'confirmed_phishing' : unknown ? 'unknown' : 'not_confirmed',
        phishingConfirmations: phishing.length,
        evidenceIds: phishing.map((provider) => provider.evidenceId),
        providers,
      };
    });
    const confirmedResults = results.filter((result) => result.status === 'confirmed_phishing');
    const evidenceIds = [...new Set(confirmedResults.flatMap((result) => result.evidenceIds))];
    const confirmedPhishing = confirmedResults.length > 0;
    const status = confirmedPhishing ? 'confirmed_phishing'
      : results.some((result) => result.status === 'unknown') ? 'unknown' : 'not_confirmed';
    let deterministicAction = null;
    let adminAlert = null;
    if (confirmedPhishing) {
      deterministicAction = {
        action: 'mute', seconds: 1800, reason: 'confirmed_phishing',
        chatId: message.chatId, userId: message.userId,
        evidenceMessageIds: [message.messageId], evidenceIds,
      };
      adminAlert = {
        required: true, category: 'unsafe_link', reason: 'confirmed_phishing',
        chatId: message.chatId, userId: message.userId,
        evidenceMessageIds: [message.messageId], evidenceIds,
      };
    } else if (byProvider.some((provider) => provider.results.some((result) => result.verdict === 'other_threat'))) {
      adminAlert = {
        required: true, category: 'unsafe_link', reason: 'known_other_threat',
        chatId: message.chatId, userId: message.userId, evidenceMessageIds: [message.messageId], evidenceIds: [],
      };
    }
    return { ...base, status, confirmedPhishing, results, evidenceIds, deterministicAction, adminAlert };
  }
}

export async function checkMessageLinks(message, options) {
  return new LinkSafetyChecker(options).checkMessage(message);
}
