import { normalizeBaseUrl } from './model-manager.js';
import { redactSecrets } from './stream.js';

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
    this.timer = null;
    this.inFlight = null;
    this.stopping = false;
    this.controllers = new Set();
  }

  _collectTargets() {
    const targets = new Map();
    const raw = this.modelManager?.readModelsJson?.() || { providers: {} };
    for (const [id, prov] of Object.entries(raw.providers || {})) {
      const api = prov?.api || 'openai-completions';
      const baseUrl = normalizeBaseUrl(prov?.baseUrl || prov?.models?.[0]?.baseUrl || '', api);
      if (!baseUrl || !/^https?:\/\//i.test(baseUrl)) continue;
      let apiKey = typeof prov?.apiKey === 'string' ? prov.apiKey.trim() : '';
      if (!apiKey && this.config?.LLM_BASE_URL && this.config?.LLM_API_KEY) {
        const envUrl = normalizeBaseUrl(this.config.LLM_BASE_URL, this.config.LLM_API || api);
        if (envUrl === baseUrl) apiKey = String(this.config.LLM_API_KEY).trim();
      }
      targets.set(id, { id, api, baseUrl, apiKey });
    }
    const active = this.modelManager?.getActive?.();
    const activeModel = active?.model;
    if (activeModel?.provider && activeModel?.baseUrl && !targets.has(activeModel.provider)) {
      const api = activeModel.api || this.config?.LLM_API || 'openai-completions';
      const baseUrl = normalizeBaseUrl(activeModel.baseUrl, api);
      if (/^https?:\/\//i.test(baseUrl)) {
        const apiKey = !active.isPiManaged ? String(this.config?.LLM_API_KEY || '').trim() : '';
        targets.set(activeModel.provider, { id: activeModel.provider, api, baseUrl, apiKey });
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
    const probeUrl = `${target.baseUrl.replace(/\/+$/u, '')}/models`;
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error('timeout')), this.timeoutMs);
    timer.unref?.();

    let status = 'down';
    let ok = false;
    let httpStatus = null;
    let error = null;

    try {
      const res = await this.fetchImpl(probeUrl, {
        method: 'GET',
        headers: this._buildHeaders(target),
        signal: controller.signal,
      });
      httpStatus = res.status;
      // Drain/cancel body to release sockets promptly without buffering large payloads.
      res.body?.cancel?.().catch?.(() => {});
      if (res.status >= 200 && res.status < 300) {
        status = 'ok';
        ok = true;
      } else if (res.status === 429) {
        status = 'rate_limited';
        ok = true;
      } else if (res.status === 401 || res.status === 403) {
        status = 'auth_error';
        ok = false;
        error = `HTTP ${res.status}`;
      } else if (res.status === 404 || res.status === 405) {
        // Endpoint reached, provider simply doesn't implement /models.
        status = 'ok';
        ok = true;
      } else if (res.status >= 500) {
        status = 'error';
        ok = false;
        error = `HTTP ${res.status}`;
      } else {
        status = 'ok';
        ok = true;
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

    return entry;
  }

  async pingAll({ reason = 'manual' } = {}) {
    if (this.inFlight) return this.inFlight;
    const run = (async () => {
      try {
        const targets = this._collectTargets();
        const activeIds = new Set(targets.map((t) => t.id));
        for (const existingId of [...this.results.keys()]) {
          if (!activeIds.has(existingId)) this.results.delete(existingId);
        }
        const checked = await Promise.all(targets.map((target) => this._probeOne(target)));
        if (checked.length) {
          const summary = checked.map((r) => ({
            provider: r.providerId,
            status: r.status,
            httpStatus: r.httpStatus,
            ms: r.latencyMs,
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
