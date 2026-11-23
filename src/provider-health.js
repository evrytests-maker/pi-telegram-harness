import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import { normalizeBaseUrl } from './model-manager.js';
import { redactSecrets } from './stream.js';

const MAX_MODELS_RESPONSE_BYTES = 512 * 1024;
const KNOWN_EFFORTS = new Set(MODEL_THINKING_LEVELS);

export function buildThinkingMapFromDiscovery(item) {
  const rawValid = Array.isArray(item?.think_efforts?.valid_efforts)
    ? item.think_efforts.valid_efforts
    : (Array.isArray(item?.reasoning?.effort?.valid) ? item.reasoning.effort.valid : null);
  const thinkingOnly = item?.supports_thinking_type === 'only' || item?.reasoning?.type === 'only';
  if (!rawValid || !rawValid.length) {
    return thinkingOnly ? { off: null } : undefined;
  }
  const normalized = new Set(rawValid.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean));
  const map = {};
  let hasMapped = false;
  for (const level of MODEL_THINKING_LEVELS) {
    if (level === 'off') {
      if (thinkingOnly) map.off = null;
      else if (normalized.has('none')) { map.off = 'none'; hasMapped = true; }
      else if (normalized.has('off')) { map.off = 'off'; hasMapped = true; }
      else map.off = null;
      continue;
    }
    if (normalized.has(level) && KNOWN_EFFORTS.has(level)) {
      map[level] = level;
      hasMapped = true;
    } else {
      map[level] = null;
    }
  }
  return hasMapped ? map : undefined;
}

export function parseDiscoveredModels(payload) {
  const list = Array.isArray(payload?.data)
    ? payload.data
    : (Array.isArray(payload?.models) ? payload.models : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.active === false) continue;
    const mtype = typeof item.model_type === 'string' ? item.model_type.toLowerCase() : '';
    if (mtype && !['text', 'chat', 'multimodal', 'llm'].includes(mtype)) continue;
    const id = String(item.id || item.model_id || '').trim();
    if (!id || id.length > 128 || seen.has(id)) continue;
    seen.add(id);
    const rawCtx = item.context_length ?? item.context_window ?? item.contextWindow ?? item.limit?.context;
    const contextWindow = Number.isSafeInteger(rawCtx) && rawCtx >= 4096 && rawCtx <= 2000000 ? rawCtx : 128000;
    const rawMax = item.max_tokens ?? item.max_output_tokens ?? item.maxTokens ?? item.limit?.output;
    const maxTokens = Number.isSafeInteger(rawMax) && rawMax >= 128 && rawMax <= 65536 ? rawMax : 16384;
    const hasVision = Boolean(
      item.supports_image_in
      || item.model_options?.supports_vision
      || (Array.isArray(item.modalities?.input) && item.modalities.input.includes('image')),
    );
    const explicitNoVision = item.supports_image_in === false
      || item.model_options?.supports_vision === false
      || (Array.isArray(item.modalities?.input) && !item.modalities.input.includes('image'));
    const explicitNoReasoning = item.supports_reasoning === false
      || item.model_options?.supports_reasoning === false
      || item.reasoning === false;
    const thinkingLevelMap = explicitNoReasoning ? undefined : buildThinkingMapFromDiscovery(item);
    out.push({
      id,
      name: String(item.display_name || item.name || id).trim() || id,
      reasoning: !explicitNoReasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: (hasVision || !explicitNoVision) ? ['text', 'image'] : ['text'],
      contextWindow,
      maxTokens,
    });
  }
  return out;
}

async function readBoundedJson(res) {
  if (!res) return null;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_MODELS_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(Buffer.from(value));
      }
      return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    }
  }
  if (typeof res.json === 'function') {
    try { return await res.json(); } catch { return null; }
  }
  if (typeof res.text === 'function') {
    try {
      const txt = await res.text();
      return txt.length <= MAX_MODELS_RESPONSE_BYTES ? JSON.parse(txt) : null;
    } catch { return null; }
  }
  res.body?.cancel?.().catch?.(() => {});
  return null;
}

function statusEmoji(status) {
  if (status === 'ok') return '🟢';
  if (status === 'rate_limited') return '🟡';
  if (status === 'auth_error' || status === 'error' || status === 'down') return '🔴';
  return '⚪';
}

export function formatProviderHealthShort(entry) {
  if (!entry) return '';
  const icon = statusEmoji(entry.status);
  if (entry.status === 'ok') return `${icon} ${entry.latencyMs}ms`;
  if (entry.status === 'rate_limited') return `${icon} 429 (${entry.latencyMs}ms)`;
  if (entry.status === 'auth_error') return `${icon} auth ${entry.httpStatus || ''}`.trim();
  if (entry.httpStatus) return `${icon} HTTP ${entry.httpStatus}`;
  return `${icon} ${entry.error || 'down'}`;
}

/**
 * Periodically probes configured LLM provider endpoints (zero-token GET /models)
 * to track availability, latency, and status transitions.
 */
export class ProviderHealthMonitor {
  constructor({
    modelManager = null,
    config = {},
    logger = null,
    fetchImpl = globalThis.fetch,
    intervalMs = config.PROVIDER_PING_INTERVAL_MS ?? 300000,
    timeoutMs = config.PROVIDER_PING_TIMEOUT_MS ?? 8000,
    enabled = config.PROVIDER_PING_ENABLED ?? true,
    now = Date.now,
    onStatusChange = null,
  } = {}) {
    Object.assign(this, {
      modelManager,
      config,
      logger,
      fetchImpl,
      intervalMs,
      timeoutMs,
      enabled,
      now,
      onStatusChange,
    });
    this.results = new Map();
    this.lastSyncedAdded = [];
    this.timer = null;
    this.inFlight = null;
    this.stopping = false;
    this.controllers = new Set();
  }

  async _resolveApiKey(providerId, fallbackKey = '') {
    if (typeof this.modelManager?.runtime?.getAuth === 'function') {
      try {
        const res = await this.modelManager.runtime.getAuth(providerId);
        const key = res?.auth?.apiKey || res?.auth?.token || res?.apiKey || '';
        if (typeof key === 'string' && key.trim()) return key.trim();
      } catch { /* fall back to models.json / env */ }
    }
    return fallbackKey;
  }

  async _collectTargets() {
    const targets = new Map();
    const raw = this.modelManager?.readModelsJson?.() || { providers: {} };
    for (const [id, prov] of Object.entries(raw.providers || {})) {
      const api = prov?.api || 'openai-completions';
      const baseUrl = normalizeBaseUrl(prov?.baseUrl || prov?.models?.[0]?.baseUrl || '', api);
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) continue;
      let fallbackKey = typeof prov?.apiKey === 'string' ? prov.apiKey.trim() : '';
      if (!fallbackKey && this.config?.LLM_BASE_URL && this.config?.LLM_API_KEY) {
        const envRoot = normalizeBaseUrl(this.config.LLM_BASE_URL, 'anthropic-messages');
        const targetRoot = normalizeBaseUrl(baseUrl, 'anthropic-messages');
        if (envRoot && envRoot === targetRoot) fallbackKey = String(this.config.LLM_API_KEY).trim();
      }
      const apiKey = await this._resolveApiKey(id, fallbackKey);
      targets.set(id, { id, api, baseUrl, apiKey, editable: true });
    }
    const active = this.modelManager?.getActive?.();
    const activeModel = active?.model;
    if (activeModel?.provider && activeModel?.baseUrl && !targets.has(activeModel.provider)) {
      const api = activeModel.api || this.config?.LLM_API || 'openai-completions';
      const baseUrl = normalizeBaseUrl(activeModel.baseUrl, api);
      if (/^https?:\/\//i.test(baseUrl)) {
        const fallbackKey = !active.isPiManaged ? String(this.config?.LLM_API_KEY || '').trim() : '';
        const apiKey = await this._resolveApiKey(activeModel.provider, fallbackKey);
        targets.set(activeModel.provider, { id: activeModel.provider, api, baseUrl, apiKey, editable: false });
      }
    } else if (!this.modelManager && this.config?.LLM_BASE_URL) {
      const api = this.config.LLM_API || 'openai-completions';
      const baseUrl = normalizeBaseUrl(this.config.LLM_BASE_URL, api);
      if (/^https?:\/\//i.test(baseUrl)) {
        targets.set('custom', {
          id: 'custom',
          api,
          baseUrl,
          apiKey: String(this.config.LLM_API_KEY || '').trim(),
          editable: false,
        });
      }
    }
    return [...targets.values()];
  }

  _buildHeaders(target) {
    const headers = { accept: 'application/json', 'user-agent': 'pi-telegram-harness/1.0' };
    if (!target.apiKey) return headers;
    if (target.api === 'anthropic-messages') {
      headers['x-api-key'] = target.apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.authorization = `Bearer ${target.apiKey}`;
    }
    return headers;
  }

  async _probeOne(target) {
    const started = this.now();
    const prev = this.results.get(target.id) || null;
    const cleanBase = target.baseUrl.replace(/\/+$/u, '');
    const probeUrl = target.api === 'anthropic-messages' && !/\/v1$/iu.test(cleanBase)
      ? `${cleanBase}/v1/models`
      : `${cleanBase}/models`;
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    timer.unref?.();

    let status = 'down';
    let ok = false;
    let httpStatus = null;
    let error = null;
    let discoveredModels = [];

    try {
      const res = await this.fetchImpl(probeUrl, {
        method: 'GET',
        redirect: 'error',
        headers: this._buildHeaders(target),
        signal: controller.signal,
      });
      httpStatus = res.status;
      if (res.status >= 200 && res.status < 300) {
        status = 'ok';
        ok = true;
        if (target.editable) {
          const payload = await readBoundedJson(res);
          discoveredModels = parseDiscoveredModels(payload);
        } else {
          res.body?.cancel?.().catch?.(() => {});
        }
      } else {
        res.body?.cancel?.().catch?.(() => {});
        if (res.status === 429) {
          status = 'rate_limited';
          ok = true;
        } else if (res.status === 401 || res.status === 403) {
          status = 'auth_error';
          ok = false;
          error = `HTTP ${res.status}`;
        } else {
          status = 'error';
          ok = false;
          error = `HTTP ${res.status}`;
        }
      }
    } catch (err) {
      const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError'
        || /timeout|aborted/i.test(String(err?.message || err));
      status = 'down';
      ok = false;
      error = isTimeout ? 'timeout' : redactSecrets(err?.cause?.code || err?.code || err?.message || 'network error').slice(0, 60);
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }

    const checkedAt = this.now();
    const latencyMs = Math.max(0, checkedAt - started);
    const entry = {
      providerId: target.id,
      status,
      ok,
      httpStatus,
      latencyMs,
      checkedAt,
      lastOkAt: ok ? checkedAt : (prev?.lastOkAt ?? null),
      consecutiveFailures: ok ? 0 : ((prev?.consecutiveFailures || 0) + 1),
      error,
      remoteModelCount: discoveredModels.length || prev?.remoteModelCount || 0,
    };
    this.results.set(target.id, entry);

    if (prev && prev.ok !== entry.ok) {
      if (!entry.ok) {
        this.logger?.warn?.({
          provider: target.id,
          status: entry.status,
          httpStatus: entry.httpStatus,
          latencyMs: entry.latencyMs,
          error: entry.error,
          consecutiveFailures: entry.consecutiveFailures,
        }, 'Provider health degraded');
      } else {
        this.logger?.info?.({
          provider: target.id,
          status: entry.status,
          httpStatus: entry.httpStatus,
          latencyMs: entry.latencyMs,
        }, 'Provider health recovered');
      }
      try { this.onStatusChange?.(target.id, prev, entry); } catch {}
    }

    return { entry, discoveredModels };
  }

  async pingAll({ reason = 'manual' } = {}) {
    if (this.inFlight) return this.inFlight;
    const run = (async () => {
      try {
        const targets = await this._collectTargets();
        const activeIds = new Set(targets.map((t) => t.id));
        for (const existingId of [...this.results.keys()]) {
          if (!activeIds.has(existingId)) this.results.delete(existingId);
        }
        const probed = await Promise.all(targets.map((target) => this._probeOne(target)));
        const checked = probed.map((p) => p.entry);
        const discoveredByProvider = {};
        for (const { entry, discoveredModels } of probed) {
          if (discoveredModels.length) discoveredByProvider[entry.providerId] = discoveredModels;
        }
        let added = [];
        if (Object.keys(discoveredByProvider).length && typeof this.modelManager?.syncDiscoveredModels === 'function') {
          try {
            const syncRes = await this.modelManager.syncDiscoveredModels(discoveredByProvider);
            added = syncRes?.added || [];
          } catch (err) {
            this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 200) }, 'Provider model sync failed');
          }
        }
        this.lastSyncedAdded = added;
        if (added.length) {
          this.logger?.info?.({ reason, added }, 'Synced new models from provider /models endpoint');
        }
        if (checked.length) {
          const summary = checked.map((r) => ({
            provider: r.providerId,
            status: r.status,
            httpStatus: r.httpStatus,
            ms: r.latencyMs,
            ...(r.remoteModelCount ? { models: r.remoteModelCount } : {}),
            ...(r.error ? { err: r.error } : {}),
          }));
          const hasDown = checked.some((r) => !r.ok);
          const logFn = hasDown ? this.logger?.warn : this.logger?.info;
          logFn?.call(this.logger, { reason, providers: summary }, 'Provider health ping completed');
        }
        return checked;
      } finally {
        if (this.inFlight === run) this.inFlight = null;
      }
    })();
    this.inFlight = run;
    return run;
  }

  getStatus(providerId) {
    return this.results.get(providerId) || null;
  }

  formatStatus(providerId) {
    return formatProviderHealthShort(this.results.get(providerId) || null);
  }

  getAllStatuses() {
    return Object.fromEntries(this.results.entries());
  }

  formatSummary() {
    if (!this.results.size) return '';
    return [...this.results.values()]
      .sort((a, b) => a.providerId.localeCompare(b.providerId))
      .map((entry) => `${entry.providerId} ${formatProviderHealthShort(entry)}`)
      .join(', ');
  }

  start() {
    if (!this.enabled || this.stopping || this.timer) return;
    this.pingAll({ reason: 'startup' }).catch(() => {});
    if (Number.isFinite(this.intervalMs) && this.intervalMs > 0) {
      this.timer = setInterval(() => {
        if (!this.stopping) this.pingAll({ reason: 'scheduled' }).catch(() => {});
      }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  stop() {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const c of this.controllers) {
      try { c.abort(new Error('stopped')); } catch {}
    }
    this.controllers.clear();
  }
}
