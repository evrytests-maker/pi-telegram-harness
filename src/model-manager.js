import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { getBuiltinModel, getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { redactSecrets } from './stream.js';

export const SUPPORTED_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'];
const MAX_MODEL_OUTPUT_TOKENS = 262144;

const CANONICAL_CATALOG_PROVIDERS = [
  'openai', 'anthropic', 'google', 'kimi-coding', 'zai', 'deepseek',
  'xai', 'mistral', 'opencode', 'opencode-go', 'openrouter', 'azure',
  'cloudflare-ai-gateway', 'github-copilot', 'vercel-ai-gateway',
];

let _builtinCatalogCache = null;
function getBuiltinCatalogModels() {
  if (!_builtinCatalogCache) {
    _builtinCatalogCache = getBuiltinProviders().flatMap((provider) => getBuiltinModels(provider));
  }
  return _builtinCatalogCache;
}

function catalogProviderRank(provider) {
  const idx = CANONICAL_CATALOG_PROVIDERS.indexOf(provider);
  return idx >= 0 ? idx : CANONICAL_CATALOG_PROVIDERS.length;
}

function stripJsonc(input) {
  const noBom = String(input || '').replace(/^\uFEFF/, '');
  const withoutComments = noBom.replace(
    /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match) => (match[0] === '"' ? match : ''),
  );
  return withoutComments.replace(
    /"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,
    (match, tail) => (match[0] === '"' ? match : tail),
  );
}

const SECRET_LIKE_NAME_RE = /\b(?:sk-[a-z0-9_-]{12,}|sk-ant-[a-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+\S{8,})\b|\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/i;

function sanitizeModelDisplayName(raw) {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned;
}

function looksLikeSecret(value) {
  if (!value) return false;
  if (SECRET_LIKE_NAME_RE.test(value)) return true;
  return redactSecrets(value) !== value;
}

/**
 * Resolves Pi's own built-in catalog thinkingLevelMap for custom/proxy model definitions
 * whose provider ID differs from the canonical Pi catalog provider (or overrides a catalog provider).
 * Returns null if the model is not in Pi's catalog (never fabricates levels).
 */
export function resolvePiCatalogThinking(providerId, modelId, api = '') {
  const pid = String(providerId || '').trim().toLowerCase();
  const rawMid = String(modelId || '').trim();
  const mid = rawMid.toLowerCase();
  if (!mid) return null;

  const toResult = (entry) => ({
    thinkingLevelMap: { ...entry.thinkingLevelMap },
    forceAdaptiveThinking: Boolean(
      api === 'anthropic-messages' && entry.compat?.forceAdaptiveThinking === true,
    ),
    source: `${entry.provider}/${entry.id}`,
  });

  // 1. Exact provider + modelId match in Pi catalog (O(1) static lookup first)
  const direct = pid ? getBuiltinModel(pid, rawMid) : undefined;
  if (direct?.reasoning && direct.thinkingLevelMap && Object.keys(direct.thinkingLevelMap).length > 0) {
    return toResult(direct);
  }

  const catalog = getBuiltinCatalogModels();

  const pickBest = (candidates) => {
    const withMap = candidates.filter((m) => m.reasoning && m.thinkingLevelMap && Object.keys(m.thinkingLevelMap).length > 0);
    if (!withMap.length) return null;
    withMap.sort((a, b) => {
      const rankDiff = catalogProviderRank(a.provider) - catalogProviderRank(b.provider);
      if (rankDiff !== 0) return rankDiff;
      const apiDiff = (a.api === api ? 0 : 1) - (b.api === api ? 0 : 1);
      if (apiDiff !== 0) return apiDiff;
      return b.id.localeCompare(a.id, undefined, { numeric: true });
    });
    return toResult(withMap[0]);
  };

  const exactProv = catalog.find((m) => m.provider.toLowerCase() === pid && m.id.toLowerCase() === mid);
  if (exactProv?.reasoning && exactProv.thinkingLevelMap) {
    return toResult(exactProv);
  }

  // 2. Exact modelId (or provider-prefixed suffix /<id> or .<id>) across Pi's canonical catalog
  const exactIdMatches = catalog.filter((m) => {
    const cid = m.id.toLowerCase();
    return cid === mid || cid.endsWith(`/${mid}`) || cid.endsWith(`.${mid}`);
  });
  const exactPick = pickBest(exactIdMatches);
  if (exactPick) return exactPick;

  // 3. Version-sibling family match for newer minor versions of known Pi catalog families
  //    (e.g. gpt-6.2-sol -> openai/gpt-6.1-sol, gemini-4-neon -> google/gemini-4-argon)
  const gptMatch = /^(gpt-\d+)(?:\.\d+)?-(luna|sol|astra|terra|cyber)$/.exec(mid);
  if (gptMatch) {
    const [, major, family] = gptMatch;
    const sibling = pickBest(catalog.filter((m) => m.provider === 'openai' && m.id.toLowerCase().startsWith(major) && m.id.toLowerCase().endsWith(`-${family}`)))
      || pickBest(catalog.filter((m) => m.provider === 'openai' && m.id.toLowerCase().startsWith(major)));
    if (sibling) return sibling;
  }
  const geminiMatch = /^(gemini-\d+)(?:\.\d+)?-[a-z0-9-]+$/.exec(mid);
  if (geminiMatch) {
    const [, major] = geminiMatch;
    const sibling = pickBest(catalog.filter((m) => m.provider === 'google' && m.id.toLowerCase().startsWith(major)));
    if (sibling) return sibling;
  }
  return null;
}

export const DEFAULT_SESSION_SETTINGS = {
  maxContextTokens: 48000,      // integer 2000..500000, or 0 for 'auto'
  maxTurns: 24,                 // integer 2..100
  autoCompactEnabled: true,     // boolean
  compactThresholdPct: 80,      // integer 50..95
  compactKeepTurns: 6,          // integer 1..30
  compactMode: 'llm',           // 'llm' | 'trim'
  idleResetMinutes: 60,         // integer 0..1440 (0 = off)
};

const SESSION_SETTING_FIELDS = Object.keys(DEFAULT_SESSION_SETTINGS);
const SENSITIVE_PENDING_FIELDS = new Set();
const ALLOWED_ASK_FIELDS = new Set(['ctx_tokens', 'ctx_turns', 'ctx_idle', 'add_access', 'add_wl_group', 'add_wl_dm']);
const ACCESS_LEVEL_NAMES = {
  1: 'Владелец',
  2: 'Админ',
  3: 'Участник (песочница)',
};
const SHORT_API_LABELS = {
  'openai-completions': 'oai-chat',
  'openai-responses': 'oai-resp',
  'anthropic-messages': 'anthropic',
};
const MODELS_PAGE_SIZE = 6;
const ACCESS_PAGE_SIZE = 6;
const WHITELIST_PAGE_SIZE = 6;
const UI_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const UI_TOKEN_MAX_ENTRIES = 2000;
const UI_TOKEN_ID_RE = /^[a-f0-9]{8,16}$/;

function parseCompactInt(val) {
  const s = String(val || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  const kMatch = /^(\d+)\s*[kк]$/iu.exec(s);
  if (kMatch) return Number(kMatch[1]) * 1000;
  return NaN;
}

export function normalizeBaseUrl(url, api = 'openai-completions') {
  const trimmed = String(url || '').trim().replace(/\/+$/u, '');
  if (!trimmed) return '';
  if (api === 'anthropic-messages') {
    return trimmed.replace(/\/v1\/messages$/iu, '').replace(/\/messages$/iu, '').replace(/\/v1$/iu, '');
  }
  if (api === 'openai-responses') {
    return trimmed.replace(/\/responses$/iu, '');
  }
  return trimmed.replace(/\/chat\/completions$/iu, '');
}

function sameBaseEndpoint(a, b) {
  const na = normalizeBaseUrl(a, 'anthropic-messages');
  const nb = normalizeBaseUrl(b, 'anthropic-messages');
  return Boolean(na && nb && na === nb);
}

/**
 * Thin wrapper over official Pi ModelRuntime + SettingsManager.
 * Stores custom providers/models in standard Pi models.json, credentials in auth.json,
 * and active model/thinking selection in settings.json.
 */
export class PiModelManager {
  constructor({ config, dir, modelsPath, authPath, sessionSettingsPath, accessPath, tokensPath = null, runtime, settings, healthMonitor = null, logger = null, ephemeralDir = null, now = Date.now }) {
    const tokenFileName = config?.BOT_MODE === 'universal' ? 'ui-tokens-universal.json' : 'ui-tokens.json';
    Object.assign(this, {
      config,
      dir,
      modelsPath,
      authPath,
      sessionSettingsPath: sessionSettingsPath || (dir ? join(dir, 'session-settings.json') : null),
      accessPath: accessPath || (dir ? join(dir, 'access-ids.json') : null),
      tokensPath: tokensPath || (dir ? join(dir, tokenFileName) : null),
      runtime,
      settings,
      healthMonitor,
      logger,
    });
    this.now = typeof now === 'function' ? now : Date.now;
    this._ephemeralDir = ephemeralDir || null;
    this._closed = false;
    this._tokensDirty = false;
    this._tokensFlushQueued = false;
    this.tokens = this._loadTokensJson();
    this.pendingInputs = new Map();
    this._sessionSettings = null;
    this._accessEntries = null;
    this._whitelistGroups = null;
    this._whitelistDm = null;
    this._accessFileSig = null;
    const baseAllowedChats = new Set(config?.allowedChats || []);
    const baseAllowedDmIds = new Set([
      ...(config?.allowedDmIds || []),
      ...[...baseAllowedChats].filter((id) => Number.isSafeInteger(id) && id > 0),
    ]);
    this._baseAccess = {
      ownerIds: new Set(config?.ownerIds || []),
      adminIds: new Set(config?.adminIds || []),
      sandboxIds: new Set(config?.sandboxIds || []),
      adminSenderChatIds: new Set(config?.adminSenderChatIds || []),
      staffIds: new Set(config?.staffIds || []),
      allowedChats: baseAllowedChats,
      allowedDmIds: baseAllowedDmIds,
    };
    this._modelsWriteTail = Promise.resolve();
  }

  _withModelsLock(fn) {
    const op = this._modelsWriteTail.catch(() => {}).then(fn);
    this._modelsWriteTail = op.catch(() => {});
    return op;
  }

  _writeFileAtomic(filePath, content) {
    const targetDir = dirname(filePath);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const base = filePath.split(/[\\/]/).pop() || 'file.json';
    const tmpPath = join(targetDir, `.${base}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      writeFileSync(tmpPath, content, { mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, filePath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }

  _loadTokensJson() {
    const map = new Map();
    if (!this.tokensPath || !existsSync(this.tokensPath)) return map;
    try {
      const parsed = JSON.parse(readFileSync(this.tokensPath, 'utf8'));
      const raw = parsed?.tokens && typeof parsed.tokens === 'object' && !Array.isArray(parsed.tokens)
        ? parsed.tokens
        : {};
      const now = this.now();
      const live = [];
      for (const [id, entry] of Object.entries(raw)) {
        if (!UI_TOKEN_ID_RE.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const ts = Number(entry.ts);
        if (!Number.isFinite(ts) || now - ts > UI_TOKEN_TTL_MS) continue;
        live.push([id, { ...entry, ts }]);
      }
      live.sort((a, b) => a[1].ts - b[1].ts);
      for (const [id, entry] of live.slice(-UI_TOKEN_MAX_ENTRIES)) {
        map.set(id, entry);
      }
    } catch (err) {
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 200) }, 'Failed to load persisted UI tokens');
    }
    return map;
  }

  _pruneTokens(now = this.now()) {
    for (const [id, entry] of this.tokens) {
      if (!entry || !Number.isFinite(entry.ts) || now - entry.ts > UI_TOKEN_TTL_MS) {
        this.tokens.delete(id);
      }
    }
    while (this.tokens.size > UI_TOKEN_MAX_ENTRIES) {
      this.tokens.delete(this.tokens.keys().next().value);
    }
  }

  flushTokens() {
    this._persistTokensNow();
  }

  _persistTokensNow() {
    if (!this._tokensDirty || !this.tokensPath || this._closed) return;
    const targetDir = dirname(this.tokensPath);
    if (!existsSync(targetDir)) {
      this._tokensDirty = false;
      return;
    }
    this._tokensDirty = false;
    try {
      this._pruneTokens();
      const tokens = {};
      for (const [id, entry] of this.tokens) tokens[id] = entry;
      this._writeFileAtomic(this.tokensPath, `${JSON.stringify({ tokens })}\n`);
    } catch (err) {
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 200) }, 'Failed to persist UI tokens');
    }
  }

  _scheduleTokensPersist() {
    if (!this.tokensPath || this._closed) return;
    this._tokensDirty = true;
    if (this._tokensFlushQueued) return;
    this._tokensFlushQueued = true;
    queueMicrotask(() => {
      this._tokensFlushQueued = false;
      this._persistTokensNow();
    });
  }

  _logRuntimeAndSettingsErrors() {
    const runtimeErr = this.runtime?.getError?.();
    if (runtimeErr) {
      this.logger?.warn?.({ err: redactSecrets(String(runtimeErr)).slice(0, 400) }, 'Pi ModelRuntime reported configuration/availability errors');
    }
    const settingsErrors = this.settings?.drainErrors?.() || [];
    for (const se of settingsErrors) {
      this.logger?.warn?.(
        {
          scope: se?.scope,
          path: se?.path,
          err: redactSecrets(se?.error?.message || String(se?.error || 'unknown')).slice(0, 300),
        },
        'Pi SettingsManager reported an error',
      );
    }
  }

  async settleCredentialWrites() {
    await this.runtime?.settleCredentialWrites?.();
  }

  close() {
    if (!this._ephemeralDir && this._tokensDirty) {
      this._persistTokensNow();
    }
    this._closed = true;
    if (this._ephemeralDir) {
      try { rmSync(this._ephemeralDir, { recursive: true, force: true }); } catch { /* ignore */ }
      this._ephemeralDir = null;
    }
  }

  setHealthMonitor(monitor) {
    this.healthMonitor = monitor || null;
  }

  _tok(payload, scope = null) {
    const id = randomBytes(8).toString('hex');
    const bound = {};
    if (scope && Number.isSafeInteger(scope.chatId)) bound.chatId = scope.chatId;
    if (scope && Number.isSafeInteger(scope.userId)) bound.userId = scope.userId;
    const now = this.now();
    this.tokens.set(id, { ...payload, ...bound, ts: now });
    this._pruneTokens(now);
    this._scheduleTokensPersist();
    return `mdl:${id}`;
  }

  _resolveTok(id, { chatId = null, userId = null } = {}) {
    const entry = this.tokens.get(id);
    if (!entry) return null;
    const now = this.now();
    if (!Number.isFinite(entry.ts) || now - entry.ts > UI_TOKEN_TTL_MS) {
      this.tokens.delete(id);
      this._scheduleTokensPersist();
      return null;
    }
    if (Number.isSafeInteger(entry.chatId) && Number.isSafeInteger(chatId) && entry.chatId !== chatId) return null;
    if (Number.isSafeInteger(entry.userId) && Number.isSafeInteger(userId) && entry.userId !== userId) return null;
    entry.ts = now;
    this.tokens.delete(id);
    this.tokens.set(id, entry);
    this._scheduleTokensPersist();
    return entry;
  }

  getCallbackOp(tokenId, scope = {}) {
    return this._resolveTok(tokenId, scope)?.op || null;
  }

  static async create(config, { logger = null, now = Date.now } = {}) {
    let ephemeralDir = null;
    let dir;
    const configuredPiDir = typeof config?.PI_AGENT_DIR === 'string' ? config.PI_AGENT_DIR.trim() : '';
    if (configuredPiDir) {
      dir = resolve(configuredPiDir);
    } else if (config.DATABASE_PATH === ':memory:') {
      ephemeralDir = mkdtempSync(join(tmpdir(), 'pi-agent-'));
      dir = ephemeralDir;
    } else {
      dir = resolve(join(dirname(config.DATABASE_PATH || './data/moderation.sqlite'), 'pi'));
    }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const modelsPath = join(dir, 'models.json');
      const authPath = join(dir, 'auth.json');
      const runtime = await ModelRuntime.create({ modelsPath, authPath, refreshOnCreate: false });
      await runtime.refresh({ allowNetwork: false });
      const settings = SettingsManager.create(dir, dir, { projectTrusted: false });
      const manager = new PiModelManager({ config, dir, modelsPath, authPath, runtime, settings, logger, ephemeralDir, now });
      manager._loadAndSyncAccess();
      await manager._registerEnvFallback({ migrateLegacyVision: true });
      manager._logRuntimeAndSettingsErrors();
      return manager;
    } catch (err) {
      if (ephemeralDir) {
        try { rmSync(ephemeralDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  async _registerEnvFallback({ migrateLegacyVision = false } = {}) {
    return this._withModelsLock(() => this._registerEnvFallbackUnlocked({ migrateLegacyVision }));
  }

  async _registerEnvFallbackUnlocked({ migrateLegacyVision = false } = {}) {
    const c = this.config;
    let raw = { providers: {} };
    let canRepairFile = true;
    try {
      raw = this.readModelsJson();
    } catch (err) {
      canRepairFile = false;
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 300) }, 'Skipping models.json repair due to parse error');
    }
    // Auto-heal anthropic-messages providers whose baseUrl still ends with /v1 (Anthropic SDK appends /v1/messages),
    // upgrade legacy custom models with text-only input so multimodal vision works out of the box,
    // and inherit Pi built-in catalog thinkingLevelMap for known catalog models on custom/proxy providers.
    let repaired = false;
    if (canRepairFile) {
      for (const [pid, prov] of Object.entries(raw.providers || {})) {
        if (prov?.api === 'anthropic-messages' && typeof prov.baseUrl === 'string') {
          const normalized = normalizeBaseUrl(prov.baseUrl, 'anthropic-messages');
          if (normalized && normalized !== prov.baseUrl) {
            prov.baseUrl = normalized;
            repaired = true;
          }
        }
        if (migrateLegacyVision && Array.isArray(prov?.models)) {
          for (const m of prov.models) {
            if (!m) continue;
            if (!Array.isArray(m.input) || (m.input.length === 1 && m.input[0] === 'text')) {
              m.input = ['text', 'image'];
              repaired = true;
            }
            const effectiveApi = m.api || prov.api || '';
            if (m.reasoning && !m.thinkingLevelMap) {
              const cat = resolvePiCatalogThinking(pid, m.id, effectiveApi);
              if (cat?.thinkingLevelMap) {
                m.thinkingLevelMap = cat.thinkingLevelMap;
                if (cat.forceAdaptiveThinking && m.compat?.forceAdaptiveThinking !== true) {
                  m.compat = { ...(m.compat && typeof m.compat === 'object' ? m.compat : {}), forceAdaptiveThinking: true };
                }
                repaired = true;
              }
            } else if (m.reasoning && effectiveApi === 'anthropic-messages' && m.compat?.forceAdaptiveThinking !== true) {
              const cat = resolvePiCatalogThinking(pid, m.id, effectiveApi);
              if (cat?.forceAdaptiveThinking) {
                m.compat = { ...(m.compat && typeof m.compat === 'object' ? m.compat : {}), forceAdaptiveThinking: true };
                repaired = true;
              }
            }
          }
        }
      }
      if (repaired) {
        this._writeFileAtomic(this.modelsPath, `${JSON.stringify(raw, null, 2)}\n`);
        await this.runtime.refresh({ allowNetwork: false });
      }
    }
    if (c.LLM_BASE_URL) {
      const envUrl = normalizeBaseUrl(c.LLM_BASE_URL, c.LLM_API);
      let matchedProviderWithModel = false;
      for (const [pid, prov] of Object.entries(raw.providers || {})) {
        if (sameBaseEndpoint(prov?.baseUrl, envUrl)) {
          if (!this.runtime.hasConfiguredAuth(pid) && c.LLM_API_KEY) {
            await this.runtime.setRuntimeApiKey(pid, c.LLM_API_KEY).catch(() => {});
          }
          if (this.runtime.getModel(pid, c.LLM_MODEL)) matchedProviderWithModel = true;
        }
      }
      if (!raw.providers?.custom && !matchedProviderWithModel) {
        this.runtime.registerProvider('custom', {
          baseUrl: envUrl,
          apiKey: c.LLM_API_KEY,
          api: c.LLM_API,
          models: [{
            id: c.LLM_MODEL,
            name: c.LLM_MODEL,
            reasoning: Boolean(c.LLM_CUSTOM_REASONING),
            input: ['text', 'image'],
            contextWindow: c.LLM_CONTEXT_WINDOW,
            maxTokens: c.LLM_MAX_OUTPUT_TOKENS,
            ...(Object.keys(c.llmCompat || {}).length ? { compat: c.llmCompat } : {}),
          }],
        });
      } else if (!raw.providers?.custom && matchedProviderWithModel && this.runtime.getRegisteredProviderConfig?.('custom')) {
        this.runtime.unregisterProvider?.('custom');
      }
    } else if (c.LLM_PROVIDER && c.LLM_API_KEY && !this.runtime.hasConfiguredAuth(c.LLM_PROVIDER)) {
      await this.runtime.setRuntimeApiKey(c.LLM_PROVIDER, c.LLM_API_KEY).catch(() => {});
    }
  }

  readModelsJson() {
    if (!existsSync(this.modelsPath)) return { providers: {} };
    const rawText = readFileSync(this.modelsPath, 'utf8');
    if (!rawText.replace(/^\uFEFF/, '').trim()) return { providers: {} };
    let parsed;
    try {
      parsed = JSON.parse(stripJsonc(rawText));
    } catch (err) {
      throw new Error(`Failed to parse models.json (${this.modelsPath}): ${err?.message || String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid models.json (${this.modelsPath}): expected top-level JSON object`);
    }
    if (parsed.providers !== undefined && (!parsed.providers || typeof parsed.providers !== 'object' || Array.isArray(parsed.providers))) {
      throw new Error(`Invalid models.json (${this.modelsPath}): "providers" must be an object`);
    }
    if (!parsed.providers) parsed.providers = {};
    return parsed;
  }

  _readModelsJsonSafe() {
    try {
      return this.readModelsJson();
    } catch (err) {
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 300) }, 'Failed to read models.json');
      return { providers: {} };
    }
  }

  async _writeModelsJsonUnlocked(data) {
    this._writeFileAtomic(this.modelsPath, `${JSON.stringify(data, null, 2)}\n`);
    await this.runtime.refresh({ allowNetwork: false });
    await this._registerEnvFallbackUnlocked();
    this._logRuntimeAndSettingsErrors();
  }

  async writeModelsJson(data) {
    return this._withModelsLock(() => this._writeModelsJsonUnlocked(data));
  }

  async refresh() {
    await this.runtime.refresh({ allowNetwork: false });
    await this.settings.reload();
    this._sessionSettings = null;
    this.getSessionSettings();
    this._accessEntries = null;
    this._loadAndSyncAccess();
    await this._registerEnvFallback();
    this._logRuntimeAndSettingsErrors();
  }

  _accessStatSig() {
    if (!this.accessPath) return 'none';
    try {
      const st = statSync(this.accessPath);
      return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
    } catch {
      return 'missing';
    }
  }

  _readAccessState() {
    const empty = { entries: new Map(), whitelistGroups: new Map(), whitelistDm: new Map() };
    if (!this.accessPath || !existsSync(this.accessPath)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(this.accessPath, 'utf8'));
      const raw = parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
        ? parsed.entries
        : {};
      const entries = new Map();
      for (const [idStr, item] of Object.entries(raw)) {
        if (!/^-?\d+$/.test(idStr)) continue;
        const id = Number(idStr);
        const level = Number(item?.level);
        if (!Number.isSafeInteger(id) || id === 0) continue;
        if (![1, 2].includes(level)) continue;
        if (id < 0 && level !== 2) continue;
        const updatedAt = Number.isFinite(item?.updatedAt) ? Number(item.updatedAt) : Date.now();
        entries.set(id, { level, updatedAt });
      }
      const parseIdMap = (obj, pattern, validFn) => {
        const out = new Map();
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
        for (const [idStr, item] of Object.entries(obj)) {
          if (!pattern.test(idStr)) continue;
          const id = Number(idStr);
          if (!Number.isSafeInteger(id) || !validFn(id)) continue;
          const updatedAt = Number.isFinite(item?.updatedAt) ? Number(item.updatedAt) : Date.now();
          out.set(id, { updatedAt });
        }
        return out;
      };
      const whitelistGroups = parseIdMap(parsed?.whitelistGroups, /^-\d+$/, (id) => id < 0);
      const whitelistDm = parseIdMap(parsed?.whitelistDm, /^\d+$/, (id) => id > 0);
      return { entries, whitelistGroups, whitelistDm };
    } catch {
      return empty;
    }
  }

  _readAccessJson() {
    return this._readAccessState().entries;
  }

  _writeAccessJson(map, wlGroups = this._getWhitelistGroupsMap(), wlDm = this._getWhitelistDmMap()) {
    if (!this.accessPath) return;
    const serializeMap = (src, pick) => {
      const obj = {};
      for (const [id, item] of [...(src?.entries?.() || [])].sort((a, b) => a[0] - b[0])) {
        obj[String(id)] = pick(item);
      }
      return obj;
    };
    const payload = {
      entries: serializeMap(map, (item) => ({ level: item.level, updatedAt: item.updatedAt })),
      whitelistGroups: serializeMap(wlGroups, (item) => ({ updatedAt: item.updatedAt })),
      whitelistDm: serializeMap(wlDm, (item) => ({ updatedAt: item.updatedAt })),
    };
    this._writeFileAtomic(this.accessPath, `${JSON.stringify(payload, null, 2)}\n`);
    this._accessFileSig = this._accessStatSig();
  }

  _getAccessMap() {
    if (!this._accessEntries) this._accessEntries = this._readAccessState().entries;
    return this._accessEntries;
  }

  _getWhitelistGroupsMap() {
    if (!this._whitelistGroups) this._whitelistGroups = this._readAccessState().whitelistGroups;
    return this._whitelistGroups;
  }

  _getWhitelistDmMap() {
    if (!this._whitelistDm) this._whitelistDm = this._readAccessState().whitelistDm;
    return this._whitelistDm;
  }

  _loadAndSyncAccess() {
    const state = this._readAccessState();
    this._accessEntries = state.entries;
    this._whitelistGroups = state.whitelistGroups;
    this._whitelistDm = state.whitelistDm;
    this._accessFileSig = this._accessStatSig();
    this.syncAccessToConfig();
  }

  /** Reloads dynamic L1/L2 access levels and whitelists if another process modified access-ids.json. */
  syncAccessIfChanged() {
    if (!this.accessPath) return false;
    const sig = this._accessStatSig();
    if (sig === this._accessFileSig) return false;
    this._loadAndSyncAccess();
    return true;
  }

  syncAccessToConfig() {
    const c = this.config;
    if (!c) return;
    const ensureSet = (name) => {
      if (!(c[name] instanceof Set)) c[name] = new Set();
      return c[name];
    };
    const ownerIds = ensureSet('ownerIds');
    const adminIds = ensureSet('adminIds');
    const sandboxIds = ensureSet('sandboxIds');
    const adminSenderChatIds = ensureSet('adminSenderChatIds');
    const staffIds = ensureSet('staffIds');
    const allowedChats = ensureSet('allowedChats');
    const allowedDmIds = ensureSet('allowedDmIds');

    ownerIds.clear();
    adminIds.clear();
    sandboxIds.clear();
    adminSenderChatIds.clear();
    staffIds.clear();
    allowedChats.clear();
    allowedDmIds.clear();

    for (const id of this._baseAccess.ownerIds) ownerIds.add(id);
    for (const id of this._baseAccess.adminIds) adminIds.add(id);
    for (const id of this._baseAccess.sandboxIds) sandboxIds.add(id);
    for (const id of this._baseAccess.adminSenderChatIds) adminSenderChatIds.add(id);
    for (const id of this._baseAccess.staffIds) staffIds.add(id);
    for (const id of this._baseAccess.allowedChats) allowedChats.add(id);
    for (const id of this._baseAccess.allowedDmIds) allowedDmIds.add(id);

    for (const [id, entry] of this._getAccessMap().entries()) {
      if (entry.level === 1 && id > 0) {
        ownerIds.add(id);
        staffIds.add(id);
      } else if (entry.level === 2) {
        if (id > 0) adminIds.add(id);
        else if (id < 0) adminSenderChatIds.add(id);
        staffIds.add(id);
      } else if (entry.level === 3 && id > 0) {
        sandboxIds.add(id);
      }
    }
    for (const id of this._getWhitelistGroupsMap().keys()) allowedChats.add(id);
    for (const id of this._getWhitelistDmMap().keys()) allowedDmIds.add(id);
  }

  _getEnvAccessLevel(id) {
    if (id > 0 && this._baseAccess.ownerIds.has(id)) return 1;
    if ((id > 0 && this._baseAccess.adminIds.has(id)) || (id < 0 && this._baseAccess.adminSenderChatIds.has(id))) return 2;
    return 3;
  }

  getEffectiveAccessLevel(rawId) {
    this.syncAccessIfChanged();
    const id = Number(rawId);
    const envLevel = this._getEnvAccessLevel(id);
    const dynamic = this._getAccessMap().get(id) || null;
    const dynamicLevel = dynamic?.level ?? null;
    const level = dynamicLevel !== null ? Math.min(envLevel, dynamicLevel) : envLevel;
    const source = dynamicLevel !== null && dynamicLevel < envLevel ? 'dynamic' : (envLevel < 3 ? 'env' : 'default');
    return { id, level, source, envLevel, dynamicLevel };
  }

  listAccessEntries() {
    this.syncAccessIfChanged();
    const map = this._getAccessMap();
    return [...map.entries()]
      .map(([id, item]) => ({
        id,
        level: item.level,
        envLevel: this._getEnvAccessLevel(id),
        updatedAt: item.updatedAt,
      }))
      .sort((a, b) => a.level - b.level || a.id - b.id);
  }

  setAccessLevel(rawId, rawLevel) {
    this.syncAccessIfChanged();
    const id = Number(rawId);
    const level = Number(rawLevel);
    if (!Number.isSafeInteger(id) || id === 0) {
      throw new Error('Укажите корректный числовой Telegram ID.');
    }
    if (![1, 2, 3, 4].includes(level)) {
      throw new Error('Уровень доступа: 1 (Владелец), 2 (Админ) или 3 (Сброс до базового).');
    }
    if (id < 0 && level === 1) {
      throw new Error('Уровень 1 — только для User ID (> 0). Отрицательный ID канала/чата доступен для уровня 2.');
    }
    const envLevel = this._getEnvAccessLevel(id);
    const map = this._getAccessMap();
    if (level >= 3) {
      const had = map.delete(id);
      if (!had && envLevel < 3) {
        throw new Error(`ID ${id} задан в .env (L${envLevel}) — базовый доступ нельзя снять через бота.`);
      }
      this._writeAccessJson(map);
      this.syncAccessToConfig();
      return { id, level: envLevel, removed: had, envLevel };
    }
    if (level > envLevel) {
      throw new Error(`ID ${id} уже имеет L${envLevel} в .env — понизить можно только в .env.`);
    }
    if (level === envLevel) {
      map.delete(id);
    } else {
      map.set(id, { level, updatedAt: Date.now() });
    }
    this._writeAccessJson(map);
    this.syncAccessToConfig();
    return { id, level, removed: false, envLevel };
  }

  removeAccessEntry(rawId) {
    return this.setAccessLevel(rawId, 3);
  }

  _setWhitelistEntry(kind, rawId, present) {
    this.syncAccessIfChanged();
    const id = Number(rawId);
    const isGroup = kind === 'group';
    if (isGroup) {
      if (!Number.isSafeInteger(id) || id >= 0) {
        throw new Error('Для группы укажите отрицательный Telegram Chat ID (например, -1001234567890).');
      }
    } else if (!Number.isSafeInteger(id) || id <= 0) {
      throw new Error('Для ЛС укажите положительный Telegram User ID (> 0).');
    }
    const baseSet = isGroup ? this._baseAccess.allowedChats : this._baseAccess.allowedDmIds;
    const dynMap = isGroup ? this._getWhitelistGroupsMap() : this._getWhitelistDmMap();
    const envVar = isGroup ? 'ALLOWED_CHAT_IDS' : 'ALLOWED_DM_IDS';
    const label = isGroup ? 'Группа' : 'Пользователь';
    if (present) {
      if (baseSet.has(id)) {
        return { id, added: false, source: 'env' };
      }
      if (dynMap.has(id)) {
        return { id, added: false, source: 'dynamic' };
      }
      dynMap.set(id, { updatedAt: Date.now() });
      this._writeAccessJson(this._getAccessMap());
      this.syncAccessToConfig();
      return { id, added: true, source: 'dynamic' };
    }
    const had = dynMap.delete(id);
    if (!had && baseSet.has(id)) {
      throw new Error(`${label} ${id} задан в .env (${envVar}) — убрать его можно только в .env.`);
    }
    if (had) {
      this._writeAccessJson(this._getAccessMap());
      this.syncAccessToConfig();
    }
    return { id, removed: had };
  }

  addWhitelistGroup(rawId) {
    return this._setWhitelistEntry('group', rawId, true);
  }

  removeWhitelistGroup(rawId) {
    return this._setWhitelistEntry('group', rawId, false);
  }

  addWhitelistDm(rawId) {
    return this._setWhitelistEntry('dm', rawId, true);
  }

  removeWhitelistDm(rawId) {
    return this._setWhitelistEntry('dm', rawId, false);
  }

  listWhitelist() {
    this.syncAccessIfChanged();
    const buildEntries = (baseSet, dynMap, filterFn) => {
      const seen = new Map();
      let envCount = 0;
      let dynamicCount = 0;
      for (const [id, item] of dynMap.entries()) {
        if (!filterFn(id)) continue;
        seen.set(id, { id, source: 'dynamic', updatedAt: item.updatedAt });
        dynamicCount += 1;
      }
      for (const id of baseSet) {
        if (!filterFn(id)) continue;
        if (!seen.has(id)) {
          seen.set(id, { id, source: 'env', updatedAt: null });
          envCount += 1;
        }
      }
      const list = [...seen.values()].sort((a, b) => {
        if (a.source !== b.source) return a.source === 'dynamic' ? -1 : 1;
        return a.id - b.id;
      });
      return { list, envCount, dynamicCount };
    };
    const groupsRes = buildEntries(this._baseAccess.allowedChats, this._getWhitelistGroupsMap(), (id) => Number.isSafeInteger(id) && id < 0);
    const dmRes = buildEntries(this._baseAccess.allowedDmIds, this._getWhitelistDmMap(), (id) => Number.isSafeInteger(id) && id > 0);
    return {
      groups: groupsRes.list,
      dmUsers: dmRes.list,
      envGroupsCount: groupsRes.envCount,
      envDmCount: dmRes.envCount,
      dynamicGroupsCount: groupsRes.dynamicCount,
      dynamicDmCount: dmRes.dynamicCount,
    };
  }

  getEnvAccessCounts() {
    const l1 = this._baseAccess.ownerIds.size;
    let l2 = this._baseAccess.adminSenderChatIds.size;
    for (const id of this._baseAccess.adminIds) {
      if (!this._baseAccess.ownerIds.has(id)) l2 += 1;
    }
    let l3 = 0;
    for (const id of this._baseAccess.sandboxIds) {
      if (!this._baseAccess.ownerIds.has(id) && !this._baseAccess.adminIds.has(id)) l3 += 1;
    }
    return { l1, l2, l3 };
  }

  _requireEditableModel(providerId, modelId) {
    if (getBuiltinModel(providerId, modelId)) {
      throw new Error('Редактирование встроенных моделей каталога Pi через models[] отключено.');
    }
    const raw = this.readModelsJson();
    const prov = raw.providers?.[providerId];
    const model = prov?.models?.find((m) => m.id === modelId);
    if (!prov || !model) {
      throw new Error('Редактирование доступно только для моделей из models.json.');
    }
    return model;
  }

  _shortApi(api) {
    return SHORT_API_LABELS[api] || api || '—';
  }

  _formatCompactTokens(n) {
    if (!Number.isFinite(n) || n <= 0) return 'авто';
    if (n >= 1000 && n % 1000 === 0) return `${n / 1000}k`;
    if (n >= 1000) return `${Math.round(n / 100) / 10}k`;
    return String(n);
  }

  _configSessionDefaults() {
    const c = this.config || {};
    const parseIntOpt = (val, min, max, fallback, allowZero = false) => {
      if (val === undefined || val === null || val === '') return fallback;
      const n = typeof val === 'number' ? val : Number(String(val).trim());
      if (!Number.isSafeInteger(n)) return fallback;
      if (allowZero && n === 0) return 0;
      return n >= min && n <= max ? n : fallback;
    };
    const parseBoolOpt = (val, fallback) => {
      if (typeof val === 'boolean') return val;
      if (val === 'true') return true;
      if (val === 'false') return false;
      return fallback;
    };
    const maxContextTokens = parseIntOpt(c.SESSION_MAX_CONTEXT_TOKENS, 2000, 500000, DEFAULT_SESSION_SETTINGS.maxContextTokens, true);
    const maxTurns = parseIntOpt(c.SESSION_MAX_TURNS, 2, 100, DEFAULT_SESSION_SETTINGS.maxTurns, true);
    const autoCompactEnabled = parseBoolOpt(c.SESSION_AUTO_COMPACT, DEFAULT_SESSION_SETTINGS.autoCompactEnabled);
    const compactThresholdPct = parseIntOpt(c.SESSION_COMPACT_THRESHOLD_PCT, 50, 95, DEFAULT_SESSION_SETTINGS.compactThresholdPct);
    const compactKeepTurnsRaw = parseIntOpt(c.SESSION_COMPACT_KEEP_TURNS, 1, 30, DEFAULT_SESSION_SETTINGS.compactKeepTurns);
    const compactMode = c.SESSION_COMPACT_MODE === 'llm' || c.SESSION_COMPACT_MODE === 'trim'
      ? c.SESSION_COMPACT_MODE
      : DEFAULT_SESSION_SETTINGS.compactMode;
    const idleResetMinutes = parseIntOpt(c.SESSION_IDLE_RESET_MIN, 0, 1440, DEFAULT_SESSION_SETTINGS.idleResetMinutes);
    return {
      maxContextTokens,
      maxTurns,
      autoCompactEnabled,
      compactThresholdPct,
      compactKeepTurns: maxTurns > 0 ? Math.min(compactKeepTurnsRaw, maxTurns) : compactKeepTurnsRaw,
      compactMode,
      idleResetMinutes,
    };
  }

  _validateSessionField(key, value) {
    switch (key) {
      case 'maxContextTokens':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || (value !== 0 && (value < 2000 || value > 500000))) {
          throw new Error('Лимит контекста (maxContextTokens): укажите целое число от 2000 до 500000 (или 0 для «авто»).');
        }
        return value;
      case 'maxTurns':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || (value !== 0 && (value < 2 || value > 100))) {
          throw new Error('Макс. ходов (maxTurns): целое число от 2 до 100 (или 0 — безлимит).');
        }
        return value;
      case 'autoCompactEnabled':
        if (typeof value !== 'boolean') {
          throw new Error('Автокомпакт (autoCompactEnabled): ожидается true или false.');
        }
        return value;
      case 'compactThresholdPct':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 50 || value > 95) {
          throw new Error('Порог автокомпакта (compactThresholdPct): целое число от 50 до 95 (%).');
        }
        return value;
      case 'compactKeepTurns':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 30) {
          throw new Error('Оставлять свежих ходов (compactKeepTurns): целое число от 1 до 30.');
        }
        return value;
      case 'compactMode':
        if (value !== 'llm' && value !== 'trim') {
          throw new Error('Режим сжатия (compactMode): допустимы только "llm" или "trim".');
        }
        return value;
      case 'idleResetMinutes':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 1440) {
          throw new Error('Сброс при простое (idleResetMinutes): целое число от 0 до 1440 минут (0 — выкл).');
        }
        return value;
      default:
        throw new Error(`Неизвестный параметр сессии: ${key}`);
    }
  }

  _readSessionSettingsJson() {
    if (!this.sessionSettingsPath || !existsSync(this.sessionSettingsPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.sessionSettingsPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const clean = {};
      for (const key of SESSION_SETTING_FIELDS) {
        if (key in parsed && parsed[key] !== undefined) {
          try {
            clean[key] = this._validateSessionField(key, parsed[key]);
          } catch {
            // Ignore single corrupted persisted field and fall back to config default.
          }
        }
      }
      return clean;
    } catch {
      return {};
    }
  }

  getSessionSettings() {
    if (!this._sessionSettings) {
      const merged = { ...this._configSessionDefaults(), ...this._readSessionSettingsJson() };
      if (merged.maxTurns > 0) merged.compactKeepTurns = Math.min(merged.compactKeepTurns, merged.maxTurns);
      this._sessionSettings = merged;
    }
    return { ...this._sessionSettings };
  }

  updateSessionSettings(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('Некорректный формат настроек сессии.');
    }
    const validated = {};
    for (const key of SESSION_SETTING_FIELDS) {
      if (key in patch && patch[key] !== undefined) {
        validated[key] = this._validateSessionField(key, patch[key]);
      }
    }
    const next = { ...this.getSessionSettings(), ...validated };
    if (next.maxTurns > 0) next.compactKeepTurns = Math.min(next.compactKeepTurns, next.maxTurns);
    if (this.sessionSettingsPath) {
      this._writeFileAtomic(this.sessionSettingsPath, `${JSON.stringify(next, null, 2)}\n`);
    }
    this._sessionSettings = next;
    return { ...next };
  }

  _formatTokens(tokens) {
    if (tokens === 0) return 'авто';
    return tokens % 1000 === 0 ? `${tokens / 1000}k` : String(tokens);
  }

  _cycleValue(list, current) {
    const idx = list.indexOf(current);
    if (idx >= 0) return list[(idx + 1) % list.length];
    return list.find((v) => v > current) ?? list[0];
  }

  _resolveRequestedThinkingLevel(model) {
    const perModel = model ? this.settings.getModelThinkingLevel?.(model.provider, model.id) : undefined;
    return perModel || this.settings.getDefaultThinkingLevel() || this.config.LLM_THINKING_LEVEL || 'off';
  }

  modelAllowed(model) {
    if (!model || !this.config.OPENROUTER_FREE_ONLY) return true;
    const router = model.provider === 'openrouter' || /^https?:\/\/(?:[\w.-]+\.)?openrouter\.ai(?::\d+)?(?:\/|$)/i.test(model.baseUrl || '');
    return !router || /^[^,\s/]+\/[^,\s]+:free$/.test(model.id);
  }

  getFallbacks(primary) {
    const result = [];
    for (const key of new Set(this.config.LLM_FALLBACK_MODELS || [])) {
      if (key === `${primary.provider}/${primary.id}`) continue;
      const i = key.indexOf('/');
      const model = this.runtime.getModel(key.slice(0, i), key.slice(i + 1));
      if (!model || !this.modelAllowed(model) || !this.runtime.hasConfiguredAuth(model.provider)) continue;
      result.push({ model, models: this.runtime, isPiManaged: true, thinkingLevel: clampThinkingLevel(model, 'off') });
    }
    return result;
  }

  getActive() {
    const providerId = this.settings.getDefaultProvider();
    const modelId = this.settings.getDefaultModel();
    const selected = providerId && modelId ? this.runtime.getModel(providerId, modelId) : undefined;
    const thinkingBudgets = this.settings.getThinkingBudgets?.();
    const budgetsPart = thinkingBudgets ? { thinkingBudgets } : {};
    const makeResult = (model, isPiManaged) => {
      if (!this.modelAllowed(model)) throw new Error('OpenRouter requires an explicit :free model');
      return {
        models: this.runtime,
        model,
        thinkingLevel: clampThinkingLevel(model, this._resolveRequestedThinkingLevel(model)),
        ...budgetsPart,
        isPiManaged,
      };
    };
    if (selected && this.modelAllowed(selected) && this.runtime.hasConfiguredAuth(selected.provider)) {
      return makeResult(selected, true);
    }
    if (this.config.LLM_BASE_URL) {
      const envUrl = normalizeBaseUrl(this.config.LLM_BASE_URL, this.config.LLM_API);
      const raw = this._readModelsJsonSafe();
      for (const [pid, prov] of Object.entries(raw.providers || {})) {
        if (sameBaseEndpoint(prov?.baseUrl, envUrl)) {
          const matched = this.runtime.getModel(pid, this.config.LLM_MODEL);
          if (matched && this.runtime.hasConfiguredAuth(pid)) {
            return makeResult(matched, true);
          }
        }
      }
      const customModel = this.runtime.getModel('custom', this.config.LLM_MODEL);
      if (customModel && this.runtime.hasConfiguredAuth('custom')) {
        return makeResult(customModel, false);
      }
    } else if (this.config.LLM_PROVIDER && this.config.LLM_MODEL) {
      const envCatalog = this.runtime.getModel(this.config.LLM_PROVIDER, this.config.LLM_MODEL);
      if (envCatalog && this.runtime.hasConfiguredAuth(this.config.LLM_PROVIDER)) {
        return makeResult(envCatalog, false);
      }
    }
    const available = this.runtime.getAvailableSnapshot?.() || [];
    const firstAvailable = available.find((m) => this.runtime.hasConfiguredAuth(m.provider)) || available[0];
    if (firstAvailable) {
      return makeResult(firstAvailable, true);
    }
    const lastResort = (this.config.LLM_BASE_URL
      ? this.runtime.getModel('custom', this.config.LLM_MODEL)
      : this.runtime.getModel(this.config.LLM_PROVIDER, this.config.LLM_MODEL))
      || selected
      || this.runtime.getModels?.()?.[0];
    return makeResult(lastResort, false);
  }

  /**
   * Resolves the dedicated fast model for parallel emergency Tali triage
   * (defaults to kimi-ai/k3.1-pro-highspeed with `low` reasoning effort).
   * Falls back to the active model if the preferred model is unavailable.
   */
  getEmergencyActive() {
    const prefProvider = String(this.config.EMERGENCY_LLM_PROVIDER || '').trim();
    const prefModel = String(this.config.EMERGENCY_LLM_MODEL || '').trim();
    const prefThinking = this.config.EMERGENCY_LLM_THINKING_LEVEL || 'low';
    const thinkingBudgets = this.settings.getThinkingBudgets?.();
    const budgetsPart = thinkingBudgets ? { thinkingBudgets } : {};
    if (prefModel) {
      const hasAuth = (pid) => Boolean(this.runtime.hasConfiguredAuth(pid));
      if (prefProvider) {
        const exact = this.runtime.getModel(prefProvider, prefModel);
        if (exact && this.modelAllowed(exact) && hasAuth(prefProvider)) {
          return {
            models: this.runtime,
            model: exact,
            thinkingLevel: clampThinkingLevel(exact, prefThinking),
            ...budgetsPart,
            isPiManaged: true,
            isEmergencyModel: true,
          };
        }
      }
      const raw = this._readModelsJsonSafe();
      for (const pid of Object.keys(raw.providers || {})) {
        const matched = this.runtime.getModel(pid, prefModel);
        if (matched && this.modelAllowed(matched) && hasAuth(pid)) {
          return {
            models: this.runtime,
            model: matched,
            thinkingLevel: clampThinkingLevel(matched, prefThinking),
            ...budgetsPart,
            isPiManaged: true,
            isEmergencyModel: true,
          };
        }
      }
      const snapMatch = (this.runtime.getAvailableSnapshot?.() || []).find(
        (m) => m.id === prefModel && hasAuth(m.provider),
      );
      if (snapMatch) {
        return {
          models: this.runtime,
          model: snapMatch,
          thinkingLevel: clampThinkingLevel(snapMatch, prefThinking),
          ...budgetsPart,
          isPiManaged: true,
          isEmergencyModel: true,
        };
      }
    }
    const active = this.getActive();
    return {
      ...active,
      thinkingLevel: clampThinkingLevel(active.model, prefThinking),
      ...budgetsPart,
      isEmergencyModel: false,
    };
  }

  async listProviders() {
    const raw = this._readModelsJsonSafe();
    const customIds = new Set(Object.keys(raw.providers || {}));
    const available = this.runtime.getAvailableSnapshot();
    const byProvider = new Map();
    for (const model of available) {
      if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
      byProvider.get(model.provider).push(model);
    }
    for (const pid of customIds) {
      if (!byProvider.has(pid)) byProvider.set(pid, [...this.runtime.getModels(pid)]);
    }
    return [...byProvider.entries()].map(([id, models]) => ({
      id,
      count: models.length,
      editable: customIds.has(id),
      baseUrl: raw.providers?.[id]?.baseUrl || models[0]?.baseUrl || '',
      api: raw.providers?.[id]?.api || models[0]?.api || 'openai-completions',
      hasApiKey: Boolean(this.runtime.hasConfiguredAuth(id)),
    })).sort((a, b) => Number(b.editable) - Number(a.editable) || a.id.localeCompare(b.id));
  }

  listModels(providerId) {
    const raw = this._readModelsJsonSafe();
    const active = this.getActive().model;
    const customModels = new Set((raw.providers?.[providerId]?.models || []).map((m) => m.id));
    return this.runtime.getModels(providerId).filter(m => this.modelAllowed(m)).map((m) => ({
      id: m.id,
      name: m.name || m.id,
      provider: m.provider,
      api: m.api,
      baseUrl: m.baseUrl,
      reasoning: Boolean(m.reasoning),
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      editable: customModels.has(m.id) && !getBuiltinModel(providerId, m.id),
      active: Boolean(active && active.provider === m.provider && active.id === m.id),
    }));
  }

  getSupportedThinkingLevelsForActive() {
    const { model } = this.getActive();
    return model ? getSupportedThinkingLevels(model) : ['off'];
  }

  async selectModel(providerId, modelId) {
    const model = this.runtime.getModel(providerId, modelId);
    if (!this.modelAllowed(model)) throw new Error('OpenRouter: разрешены только модели :free');
    if (!model) throw new Error(`Модель ${providerId}/${modelId} не найдена в Pi.`);
    if (!this.runtime.hasConfiguredAuth(providerId)) {
      throw new Error(`Для провайдера ${providerId} не настроена авторизация (API key / OAuth).`);
    }
    this.settings.setDefaultModelAndProvider(providerId, modelId);
    const clamped = clampThinkingLevel(model, this._resolveRequestedThinkingLevel(model));
    await this.settings.flush();
    this._logRuntimeAndSettingsErrors();
    return { model, thinkingLevel: clamped };
  }

  async setThinkingLevel(level) {
    const { model } = this.getActive();
    const clamped = clampThinkingLevel(model, level);
    if (model && this.settings.getModelThinkingLevel?.(model.provider, model.id) !== undefined) {
      this.settings.setModelThinkingLevel(model.provider, model.id, clamped);
    }
    this.settings.setDefaultThinkingLevel(clamped);
    await this.settings.flush();
    this._logRuntimeAndSettingsErrors();
    return clamped;
  }

  async upsertProvider(providerId, patch) {
    return this._withModelsLock(async () => {
      const id = String(providerId || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(id)) throw new Error('ID провайдера: латиница, цифры, -, _, . (до 48 симв.).');
      const data = this.readModelsJson();
      const existing = data.providers[id] || { api: 'openai-completions', models: [] };
      const prevApi = existing.api || 'openai-completions';
      const api = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : prevApi;
      let rawBaseUrl = patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl;
      if (patch.baseUrl === undefined && prevApi === 'anthropic-messages' && api !== 'anthropic-messages' && typeof rawBaseUrl === 'string') {
        try {
          const u = new URL(rawBaseUrl);
          if (u.pathname === '/' || u.pathname === '') rawBaseUrl = `${rawBaseUrl.replace(/\/+$/u, '')}/v1`;
        } catch { /* ignore */ }
      }
      const baseUrl = rawBaseUrl !== undefined ? normalizeBaseUrl(rawBaseUrl, api) : existing.baseUrl;
      if (patch.baseUrl !== undefined && !/^https?:\/\/.+/.test(baseUrl)) throw new Error('Некорректный baseUrl (нужен http:// или https://).');
      const nextProvider = {
        ...existing,
        ...(baseUrl ? { baseUrl } : {}),
        api,
        ...(patch.apiKey !== undefined ? { apiKey: String(patch.apiKey).trim() } : {}),
        models: Array.isArray(existing.models) ? existing.models : [],
      };
      if (prevApi !== api && nextProvider.compat) {
        delete nextProvider.compat;
      }
      data.providers[id] = nextProvider;
      await this._writeModelsJsonUnlocked(data);
      return data.providers[id];
    });
  }

  async upsertModel(providerId, modelId, patch = {}) {
    return this._withModelsLock(async () => {
      const pid = String(providerId || '').trim().toLowerCase();
      const mid = String(modelId || '').trim();
      if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(pid)) throw new Error('Некорректный ID провайдера.');
      if (!mid || mid.length > 128) throw new Error('Некорректный ID модели.');
      if (getBuiltinModel(pid, mid)) {
        throw new Error(`Модель ${pid}/${mid} входит во встроенный каталог Pi и не может быть перезаписана в models[].`);
      }
      const data = this.readModelsJson();
      if (!data.providers[pid]) {
        const api = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : 'openai-completions';
        const baseUrl = normalizeBaseUrl(patch.baseUrl || '', api);
        if (!/^https?:\/\/.+/.test(baseUrl)) throw new Error('Для нового провайдера нужен корректный baseUrl.');
        data.providers[pid] = {
          baseUrl,
          api,
          ...(api === 'openai-completions' ? { compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true } } : {}),
          ...(patch.apiKey ? { apiKey: String(patch.apiKey).trim() } : {}),
          models: [],
        };
      } else if (patch.baseUrl || patch.apiKey) {
        const api = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : (data.providers[pid].api || 'openai-completions');
        if (patch.baseUrl) data.providers[pid].baseUrl = normalizeBaseUrl(patch.baseUrl, api);
        if (patch.apiKey) data.providers[pid].apiKey = String(patch.apiKey).trim();
      }
      const provider = data.providers[pid];
      provider.models ||= [];
      const idx = provider.models.findIndex((m) => m.id === mid);
      const current = idx >= 0 ? provider.models[idx] : { id: mid, name: mid, reasoning: true, input: ['text', 'image'], contextWindow: 128000, maxTokens: 16384 };
      const nextApi = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : current.api;
      const cleanName = patch.name !== undefined ? sanitizeModelDisplayName(patch.name) : undefined;
      const updated = {
        ...current,
        id: mid,
        ...(cleanName !== undefined ? { name: cleanName || mid } : {}),
        ...(nextApi ? { api: nextApi } : {}),
        ...(patch.modelBaseUrl !== undefined ? { baseUrl: normalizeBaseUrl(patch.modelBaseUrl, nextApi || provider.api) } : {}),
        ...(patch.reasoning !== undefined ? { reasoning: Boolean(patch.reasoning) } : {}),
        ...(Array.isArray(patch.input) && patch.input.length ? { input: patch.input } : {}),
        ...(patch.contextWindow !== undefined ? { contextWindow: Number(patch.contextWindow) } : {}),
        ...(patch.maxTokens !== undefined ? { maxTokens: Number(patch.maxTokens) } : {}),
      };
      const effectiveApi = nextApi || provider.api || '';
      if (patch.thinkingLevelMap === null) {
        delete updated.thinkingLevelMap;
      } else if (patch.thinkingLevelMap && typeof patch.thinkingLevelMap === 'object' && !Array.isArray(patch.thinkingLevelMap)) {
        updated.thinkingLevelMap = { ...patch.thinkingLevelMap };
      } else if (updated.reasoning && !updated.thinkingLevelMap) {
        const cat = resolvePiCatalogThinking(pid, mid, effectiveApi);
        if (cat?.thinkingLevelMap) {
          updated.thinkingLevelMap = cat.thinkingLevelMap;
          if (cat.forceAdaptiveThinking) {
            updated.compat = { ...(updated.compat && typeof updated.compat === 'object' ? updated.compat : {}), forceAdaptiveThinking: true };
          }
        }
      }
      if (!Number.isSafeInteger(updated.contextWindow) || updated.contextWindow < 4096 || updated.contextWindow > 2000000) {
        throw new Error('contextWindow: целое число от 4096 до 2000000.');
      }
      if (!Number.isSafeInteger(updated.maxTokens) || updated.maxTokens < 128 || updated.maxTokens > MAX_MODEL_OUTPUT_TOKENS) {
        throw new Error(`maxTokens: целое число от 128 до ${MAX_MODEL_OUTPUT_TOKENS}.`);
      }
      if (updated.contextWindow <= updated.maxTokens + 2512) {
        throw new Error('contextWindow должен быть больше maxTokens + 2512 (резерв инструкций и ответа).');
      }
      if (idx >= 0) provider.models[idx] = updated;
      else provider.models.push(updated);
      await this._writeModelsJsonUnlocked(data);
      return updated;
    });
  }

  async syncDiscoveredModels(discoveredByProvider, { maxModelsPerProvider = 64 } = {}) {
    if (!discoveredByProvider || typeof discoveredByProvider !== 'object') return { added: [] };
    return this._withModelsLock(async () => {
      const data = this.readModelsJson();
      const added = [];
      let updatedExisting = false;
      for (const [pid, remoteModels] of Object.entries(discoveredByProvider)) {
        const provider = data.providers?.[pid];
        if (!provider || !Array.isArray(remoteModels) || !remoteModels.length) continue;
        provider.models ||= [];
        const existingById = new Map(provider.models.map((m) => [m.id, m]));
        for (const item of remoteModels) {
          const mid = String(item?.id || '').trim();
          if (!mid || mid.length > 128 || !this.modelAllowed({provider:pid, baseUrl:provider.baseUrl, id:mid})) continue;
          // Never shadow or overwrite built-in Pi catalog models in models.json models[].
          if (getBuiltinModel(pid, mid)) continue;
          const discoveredMap = item.thinkingLevelMap && typeof item.thinkingLevelMap === 'object' && !Array.isArray(item.thinkingLevelMap)
            ? { ...item.thinkingLevelMap }
            : undefined;
          const existing = existingById.get(mid);
          if (existing) {
            const effectiveApi = existing.api || provider.api || '';
            if (existing.reasoning && !existing.thinkingLevelMap) {
              const catalogInfo = resolvePiCatalogThinking(pid, mid, effectiveApi);
              const resolvedMap = discoveredMap || catalogInfo?.thinkingLevelMap;
              if (resolvedMap) {
                existing.thinkingLevelMap = resolvedMap;
                if (catalogInfo?.forceAdaptiveThinking && existing.compat?.forceAdaptiveThinking !== true) {
                  existing.compat = { ...(existing.compat && typeof existing.compat === 'object' ? existing.compat : {}), forceAdaptiveThinking: true };
                }
                updatedExisting = true;
              }
            }
            continue;
          }
          if (provider.models.length >= maxModelsPerProvider) break;
          const cw = Number.isSafeInteger(item.contextWindow) && item.contextWindow >= 4096 && item.contextWindow <= 2000000
            ? item.contextWindow
            : 128000;
          const mt = Number.isSafeInteger(item.maxTokens) && item.maxTokens >= 128 && item.maxTokens <= MAX_MODEL_OUTPUT_TOKENS
            ? item.maxTokens
            : 16384;
          const input = Array.isArray(item.input) && item.input.length ? item.input : ['text', 'image'];
          const reasoning = Boolean(item.reasoning);
          const effectiveApi = provider.api || '';
          const catalogInfo = reasoning ? resolvePiCatalogThinking(pid, mid, effectiveApi) : null;
          const thinkingLevelMap = discoveredMap || catalogInfo?.thinkingLevelMap;
          const needsAdaptive = Boolean(reasoning && catalogInfo?.forceAdaptiveThinking === true);
          const entry = {
            id: mid,
            name: sanitizeModelDisplayName(item.name || mid) || mid,
            reasoning,
            ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
            ...(needsAdaptive ? { compat: { forceAdaptiveThinking: true } } : {}),
            input,
            contextWindow: cw,
            maxTokens: mt,
          };
          provider.models.push(entry);
          existingById.set(mid, entry);
          added.push({ provider: pid, id: mid });
        }
      }
      if (added.length > 0 || updatedExisting) {
        await this._writeModelsJsonUnlocked(data);
      }
      return { added };
    });
  }

  async deleteModel(providerId, modelId) {
    return this._withModelsLock(async () => {
      const data = this.readModelsJson();
      const provider = data.providers[providerId];
      if (!provider?.models) return false;
      const before = provider.models.length;
      provider.models = provider.models.filter((m) => m.id !== modelId);
      if (!provider.models.length) delete data.providers[providerId];
      await this._writeModelsJsonUnlocked(data);
      return provider.models ? provider.models.length < before : true;
    });
  }

  async deleteProvider(providerId) {
    return this._withModelsLock(async () => {
      const data = this.readModelsJson();
      if (!data.providers[providerId]) return false;
      delete data.providers[providerId];
      await this._writeModelsJsonUnlocked(data);
      return true;
    });
  }

  async _listAllModels() {
    const raw = this._readModelsJsonSafe();
    const active = this.getActive().model;
    const seen = new Set();
    const custom = [];
    const builtin = [];

    for (const pid of Object.keys(raw.providers || {}).sort((a, b) => a.localeCompare(b))) {
      for (const m of this.listModels(pid)) {
        const key = `${m.provider}/${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (m.editable) custom.push(m);
        else builtin.push(m);
      }
    }

    const available = this.runtime.getAvailableSnapshot();
    for (const m of available) {
      if (!this.modelAllowed(m)) continue;
      const key = `${m.provider}/${m.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      builtin.push({
        id: m.id,
        name: m.name || m.id,
        provider: m.provider,
        api: m.api,
        baseUrl: m.baseUrl,
        reasoning: Boolean(m.reasoning),
        contextWindow: m.contextWindow,
        maxTokens: m.maxTokens,
        editable: false,
        active: Boolean(active && active.provider === m.provider && active.id === m.id),
      });
    }

    builtin.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
    return [...custom, ...builtin];
  }

  _effortRows(retView = 'home', retMeta = {}, scope = null) {
    const { model, thinkingLevel } = this.getActive();
    const levels = this.getSupportedThinkingLevelsForActive();
    let buttons = [];
    if (model?.reasoning && levels.length > 0) {
      buttons = levels.map((lvl) => ({
        text: lvl === thinkingLevel ? `✓ ${lvl}` : lvl,
        callback_data: this._tok({ op: 'set_think', level: lvl, ret: retView, ...retMeta }, scope),
      }));
    }
    const rows = [];
    for (let i = 0; i < buttons.length; i += 4) {
      rows.push(buttons.slice(i, i + 4));
    }
    return rows;
  }

  async renderHome(scope = null) {
    const { model, thinkingLevel } = this.getActive();
    const session = this.getSessionSettings();
    const tokSummary = session.maxContextTokens === 0 ? 'авто' : this._formatTokens(session.maxContextTokens);
    const turnsSummary = session.maxTurns === 0 ? '∞' : `${session.maxTurns}х`;
    const compactSummary = session.autoCompactEnabled
      ? `${session.compactThresholdPct}% ${session.compactMode}`
      : 'выкл';
    const pingSummary = this.healthMonitor?.formatSummary?.() || '';
    const lines = [
      '⚙ Тали · L1',
      `🤖 ${model.provider}/${model.id} · ${thinkingLevel}`,
      `🧠 ${tokSummary}/${turnsSummary} · компакт: ${compactSummary}`,
      ...(pingSummary ? [`📡 ${pingSummary}`] : []),
    ];
    const keyboard = [];
    for (const row of this._effortRows('home', {}, scope)) {
      keyboard.push(row);
    }
    keyboard.push([
      { text: '🤖 Модели', callback_data: this._tok({ op: 'models', page: 0 }, scope) },
      { text: '🧠 Контекст', callback_data: this._tok({ op: 'ctx_menu' }, scope) },
      { text: '🛡 Доступ', callback_data: this._tok({ op: 'access_menu', page: 0 }, scope) },
    ]);
    keyboard.push([
      ...(this.healthMonitor ? [{ text: '📡 Пинг', callback_data: this._tok({ op: 'ping_all', ret: 'home' }, scope) }] : []),
      { text: '🔄', callback_data: this._tok({ op: 'refresh' }, scope) },
      { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  async renderModels(page = 0, scope = null) {
    const { model: activeModel, thinkingLevel } = this.getActive();
    const models = await this._listAllModels();
    const totalPages = Math.max(1, Math.ceil(models.length / MODELS_PAGE_SIZE));
    const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    const slice = models.slice(safePage * MODELS_PAGE_SIZE, (safePage + 1) * MODELS_PAGE_SIZE);
    const lines = [
      `🤖 Модели${totalPages > 1 ? ` (${safePage + 1}/${totalPages})` : ''}`,
      `${activeModel.provider}/${activeModel.id} · ${thinkingLevel}`,
    ];
    const keyboard = slice.map((m) => {
      const prefix = m.active ? '✓ ' : '';
      return [{
        text: `${prefix}${m.provider}/${m.id}`.slice(0, 42),
        callback_data: this._tok({ op: 'use_model', p: m.provider, m: m.id, page: safePage }, scope),
      }];
    });
    if (totalPages > 1) {
      keyboard.push([
        { text: '◀', callback_data: this._tok({ op: 'models', page: (safePage - 1 + totalPages) % totalPages }, scope) },
        { text: `${safePage + 1}/${totalPages}`, callback_data: this._tok({ op: 'models', page: safePage }, scope) },
        { text: '▶', callback_data: this._tok({ op: 'models', page: (safePage + 1) % totalPages }, scope) },
      ]);
    }
    keyboard.push([
      ...(this.healthMonitor ? [{ text: '📡 Пинг', callback_data: this._tok({ op: 'ping_all', ret: 'models', page: safePage }, scope) }] : []),
      { text: '← Назад', callback_data: this._tok({ op: 'home' }, scope) },
      { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderContextMenu(stats = null, scope = null) {
    const s = this.getSessionSettings();
    const tokLabel = s.maxContextTokens === 0 ? 'авто' : this._formatTokens(s.maxContextTokens);
    const turnsLabel = s.maxTurns === 0 ? '∞' : String(s.maxTurns);
    const idleLabel = s.idleResetMinutes === 0 ? 'выкл' : `${s.idleResetMinutes}м`;
    const modeLabel = s.compactMode === 'llm' ? 'LLM' : 'обрезка';
    const compactLine = s.autoCompactEnabled
      ? `Компакт: вкл (${s.compactThresholdPct}%, ${modeLabel}, ост. ${s.compactKeepTurns})`
      : 'Компакт: выкл';
    const lines = [
      '🧠 Контекст',
      `Лимит: ${tokLabel} · Ходы: ${turnsLabel} · Простой: ${idleLabel}`,
      compactLine,
    ];
    if (stats && typeof stats === 'object') {
      const turns = stats.turns ?? 0;
      const est = stats.estimatedTokens ?? 0;
      const maxTok = stats.maxContextTokens ?? (s.maxContextTokens || 'авто');
      const comp = stats.compactions ?? 0;
      lines.push(`Чат: ${turns}х · ~${est}/${maxTok} · сжатий ${comp}${stats.hasSummary ? ' · память' : ''}`);
    }
    const keyboard = [
      [
        { text: `Компакт: ${s.autoCompactEnabled ? 'вкл' : 'выкл'}`, callback_data: this._tok({ op: 'ctx_toggle_auto' }, scope) },
        { text: `Режим: ${modeLabel}`, callback_data: this._tok({ op: 'ctx_toggle_mode' }, scope) },
      ],
      [
        { text: `Лимит: ${tokLabel}`, callback_data: this._tok({ op: 'ctx_cycle_tokens' }, scope) },
        { text: `Ходы: ${turnsLabel}`, callback_data: this._tok({ op: 'ctx_cycle_turns' }, scope) },
        { text: `Простой: ${idleLabel}`, callback_data: this._tok({ op: 'ctx_cycle_idle' }, scope) },
      ],
      [
        { text: `Порог: ${s.compactThresholdPct}%`, callback_data: this._tok({ op: 'ctx_cycle_thresh' }, scope) },
        { text: `Ост.: ${s.compactKeepTurns}`, callback_data: this._tok({ op: 'ctx_cycle_keep' }, scope) },
        { text: '✏ Лимит', callback_data: this._tok({ op: 'ask', field: 'ctx_tokens' }, scope) },
      ],
      [
        { text: 'Сжать', callback_data: this._tok({ op: 'ctx_compact' }, scope) },
        { text: 'Сбросить', callback_data: this._tok({ op: 'ctx_reset_confirm' }, scope) },
      ],
      [
        { text: '← Назад', callback_data: this._tok({ op: 'home' }, scope) },
        { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
      ],
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderContextResetConfirm(scope = null) {
    const lines = [
      '⚠ Сбросить сессию чата?',
      'Будет очищена память диалога, сводка и рабочая песочница Pi для этого чата.',
    ];
    const keyboard = [
      [
        { text: 'Да, сбросить', callback_data: this._tok({ op: 'ctx_reset' }, scope) },
        { text: 'Отмена', callback_data: this._tok({ op: 'ctx_menu' }, scope) },
      ],
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderAccessMenu(page = 0, scope = null) {
    const counts = this.getEnvAccessCounts();
    const entries = this.listAccessEntries();
    const wl = this.listWhitelist();
    const totalPages = Math.max(1, Math.ceil(entries.length / ACCESS_PAGE_SIZE));
    const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    const slice = entries.slice(safePage * ACCESS_PAGE_SIZE, (safePage + 1) * ACCESS_PAGE_SIZE);
    const lines = [
      `🛡 Доступ${totalPages > 1 ? ` (${safePage + 1}/${totalPages})` : ''}`,
      `.env: L1:${counts.l1} · L2:${counts.l2} · L3: все`,
      `Белый список: групп ${wl.groups.length} · ЛС ${wl.dmUsers.length} (+L1/L2)`,
      `Добавлено прав L1/L2: ${entries.length}`,
    ];
    const keyboard = [];
    for (let i = 0; i < slice.length; i += 2) {
      keyboard.push(slice.slice(i, i + 2).map((e) => ({
        text: `L${e.level} · ${e.id}`,
        callback_data: this._tok({ op: 'access_edit', id: e.id, page: safePage }, scope),
      })));
    }
    if (totalPages > 1) {
      keyboard.push([
        { text: '◀', callback_data: this._tok({ op: 'access_menu', page: (safePage - 1 + totalPages) % totalPages }, scope) },
        { text: `${safePage + 1}/${totalPages}`, callback_data: this._tok({ op: 'access_menu', page: safePage }, scope) },
        { text: '▶', callback_data: this._tok({ op: 'access_menu', page: (safePage + 1) % totalPages }, scope) },
      ]);
    }
    keyboard.push([
      { text: '📋 Белый список', callback_data: this._tok({ op: 'wl_menu', page: 0 }, scope) },
    ]);
    keyboard.push([
      { text: '+ ID', callback_data: this._tok({ op: 'access_add_pick' }, scope) },
      { text: '← Назад', callback_data: this._tok({ op: 'home' }, scope) },
      { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderWhitelistMenu(page = 0, scope = null) {
    const wl = this.listWhitelist();
    const combined = [
      ...wl.groups.map((item) => ({ ...item, kind: 'group' })),
      ...wl.dmUsers.map((item) => ({ ...item, kind: 'dm' })),
    ];
    const totalPages = Math.max(1, Math.ceil(combined.length / WHITELIST_PAGE_SIZE));
    const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    const slice = combined.slice(safePage * WHITELIST_PAGE_SIZE, (safePage + 1) * WHITELIST_PAGE_SIZE);
    const formatEnvSummary = (items) => {
      const envIds = items.filter((i) => i.source === 'env').map((i) => String(i.id));
      if (!envIds.length) return 'нет';
      const joined = envIds.slice(0, 6).join(', ');
      return envIds.length > 6 ? `${joined} (+${envIds.length - 6})` : joined;
    };
    const lines = [
      `📋 Белый список${totalPages > 1 ? ` (${safePage + 1}/${totalPages})` : ''} · общий для обеих Тали`,
      `Группы: ${wl.groups.length} (.env: ${wl.envGroupsCount}, доб.: ${wl.dynamicGroupsCount})`,
      `ЛС: ${wl.dmUsers.length} (.env: ${wl.envDmCount}, доб.: ${wl.dynamicDmCount}) + L1/L2`,
      `.env группы: ${formatEnvSummary(wl.groups)}`,
      `.env ЛС: ${formatEnvSummary(wl.dmUsers)}`,
    ];
    const keyboard = [];
    for (let i = 0; i < slice.length; i += 2) {
      keyboard.push(slice.slice(i, i + 2).map((item) => ({
        text: `${item.kind === 'group' ? '👥' : '👤'} ${item.id}${item.source === 'env' ? ' (.env)' : ''}`,
        callback_data: this._tok({ op: 'wl_edit', kind: item.kind, id: item.id, page: safePage }, scope),
      })));
    }
    if (totalPages > 1) {
      keyboard.push([
        { text: '◀', callback_data: this._tok({ op: 'wl_menu', page: (safePage - 1 + totalPages) % totalPages }, scope) },
        { text: `${safePage + 1}/${totalPages}`, callback_data: this._tok({ op: 'wl_menu', page: safePage }, scope) },
        { text: '▶', callback_data: this._tok({ op: 'wl_menu', page: (safePage + 1) % totalPages }, scope) },
      ]);
    }
    keyboard.push([
      { text: '+ Группа', callback_data: this._tok({ op: 'ask', field: 'add_wl_group' }, scope) },
      { text: '+ ЛС (ID)', callback_data: this._tok({ op: 'ask', field: 'add_wl_dm' }, scope) },
    ]);
    keyboard.push([
      { text: '← Доступ', callback_data: this._tok({ op: 'access_menu', page: 0 }, scope) },
      { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderWhitelistEdit(kind, targetId, page = 0, scope = null) {
    const id = Number(targetId);
    const wl = this.listWhitelist();
    const list = kind === 'group' ? wl.groups : wl.dmUsers;
    const entry = list.find((item) => item.id === id) || null;
    const safePage = Math.max(0, Number(page) || 0);
    const kindLabel = kind === 'group' ? 'Группа' : 'Пользователь (ЛС)';
    const sourceLabel = !entry
      ? 'не найден'
      : entry.source === 'dynamic'
        ? 'динамически (редактируется через бота)'
        : `.env (${kind === 'group' ? 'ALLOWED_CHAT_IDS' : 'ALLOWED_DM_IDS'})`;
    const lines = [
      `📋 ${kindLabel}: ${id}`,
      `Источник: ${sourceLabel}`,
    ];
    const navRow = [
      ...(entry?.source === 'dynamic'
        ? [{ text: '🗑 Убрать', callback_data: this._tok({ op: 'wl_del', kind, id, page: safePage }, scope) }]
        : []),
      { text: '← Белый список', callback_data: this._tok({ op: 'wl_menu', page: safePage }, scope) },
      { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: [navRow] } };
  }

  renderAccessLevelPick(scope = null) {
    const lines = [
      '➕ Новый ID · уровень',
      'L1 — Владелец · L2 — Админ (L3 песочница — у всех)',
    ];
    const keyboard = [
      [
        { text: 'L1 Владелец', callback_data: this._tok({ op: 'ask', field: 'add_access', level: 1 }, scope) },
        { text: 'L2 Админ', callback_data: this._tok({ op: 'ask', field: 'add_access', level: 2 }, scope) },
      ],
      [
        { text: '← Доступ', callback_data: this._tok({ op: 'access_menu', page: 0 }, scope) },
        { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
      ],
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderAccessEdit(targetId, page = 0, scope = null) {
    const id = Number(targetId);
    const info = this.getEffectiveAccessLevel(id);
    const safePage = Math.max(0, Number(page) || 0);
    const lines = [
      `🛡 ID: ${id}`,
      `Уровень: L${info.level} (${ACCESS_LEVEL_NAMES[info.level] || 'Участник (песочница)'})${info.envLevel < 3 ? ` · .env: L${info.envLevel}` : ''}`,
    ];
    const levels = id < 0 ? [2] : [1, 2];
    const levelRow = levels.map((lvl) => ({
      text: info.level === lvl ? `✓ L${lvl}` : `L${lvl}`,
      callback_data: this._tok({ op: 'access_set', id, level: lvl, page: safePage }, scope),
    }));
    const navRow = [
      ...(info.dynamicLevel !== null ? [{ text: '🗑 Снять', callback_data: this._tok({ op: 'access_del', id, page: safePage }, scope) }] : []),
      { text: '← Доступ', callback_data: this._tok({ op: 'access_menu', page: safePage }, scope) },
      { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: [levelRow, navRow] } };
  }

  renderThinkingMenu(scope = null) {
    const { model, thinkingLevel } = this.getActive();
    const levels = this.getSupportedThinkingLevelsForActive();
    const text = `⚡ Effort · ${model.provider}/${model.id}\nТекущий: ${thinkingLevel}`;
    const levelButtons = levels.map((lvl) => ({
      text: `${lvl === thinkingLevel ? '✓ ' : ''}${lvl}`,
      callback_data: this._tok({ op: 'set_think', level: lvl, ret: 'home' }, scope),
    }));
    const levelRows = [];
    for (let i = 0; i < levelButtons.length; i += 4) {
      levelRows.push(levelButtons.slice(i, i + 4));
    }
    const keyboard = [
      ...levelRows,
      [
        { text: '← Назад', callback_data: this._tok({ op: 'home' }, scope) },
        { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
      ],
    ];
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  _pendingKey(chatId, userId, threadId = 0) {
    const tid = Number.isSafeInteger(threadId) && threadId > 0 ? threadId : 0;
    return `${chatId}:${tid}:${userId}`;
  }

  setPendingPromptMessage(chatId, userId, threadId = 0, messageId = null) {
    if (!Number.isSafeInteger(messageId)) return false;
    const key = this._pendingKey(chatId, userId, threadId);
    const entry = this.pendingInputs.get(key);
    if (!entry) return false;
    entry.promptMessageId = messageId;
    return true;
  }

  clearPendingInputsForMessage(chatId, messageId) {
    if (!Number.isSafeInteger(messageId)) return 0;
    let removed = 0;
    for (const [key, entry] of [...this.pendingInputs.entries()]) {
      if (entry.chatId === chatId && entry.promptMessageId === messageId) {
        this.pendingInputs.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clearPendingInput(chatId, userId, messageId = null, threadId = null) {
    if (threadId !== null && threadId !== undefined) {
      const key = this._pendingKey(chatId, userId, threadId);
      const entry = this.pendingInputs.get(key);
      if (!entry) return false;
      if (messageId !== null && entry.promptMessageId && entry.promptMessageId !== messageId) return false;
      this.pendingInputs.delete(key);
      return true;
    }
    let removed = false;
    for (const [key, entry] of [...this.pendingInputs.entries()]) {
      if (entry.chatId !== chatId || entry.userId !== userId) continue;
      if (messageId !== null && entry.promptMessageId && entry.promptMessageId !== messageId) continue;
      this.pendingInputs.delete(key);
      removed = true;
    }
    return removed;
  }

  async handleCallback(tokenId, chatId, userId, hooks = {}) {
    const scope = { chatId, userId };
    const action = this._resolveTok(tokenId, scope);
    if (!action) throw new Error('Кнопка устарела — вызовите /models заново.');
    const threadId = Number.isSafeInteger(hooks?.threadId) && hooks.threadId > 0 ? hooks.threadId : 0;
    const key = this._pendingKey(chatId, userId, threadId);
    const getStats = () => hooks?.getSessionStats?.() ?? null;

    if (action.op === 'close') {
      this.pendingInputs.delete(key);
      if (Number.isSafeInteger(hooks?.promptMessageId)) {
        this.clearPendingInputsForMessage(chatId, hooks.promptMessageId);
      }
      return { toast: 'Закрыто', close: true };
    }
    if (action.op === 'home') return { toast: 'Ок', view: await this.renderHome(scope) };
    if (action.op === 'refresh') {
      await this.refresh();
      if (this.healthMonitor) {
        await this.healthMonitor.pingAll({ reason: 'manual' });
      }
      return { toast: 'Обновлено с сервера', view: await this.renderHome(scope) };
    }
    if (action.op === 'ping_all') {
      if (this.healthMonitor) await this.healthMonitor.pingAll({ reason: 'manual' });
      const summary = this.healthMonitor?.formatSummary?.();
      const view = action.ret === 'models' ? await this.renderModels(action.page || 0, scope) : await this.renderHome(scope);
      return { toast: `${summary || 'Пинг выполнен'}`.slice(0, 180), view };
    }
    if (action.op === 'models') {
      return { toast: 'Модели', view: await this.renderModels(action.page || 0, scope) };
    }
    if (action.op === 'use_model') {
      const { model, thinkingLevel } = await this.selectModel(action.p, action.m);
      return { toast: `${model.provider}/${model.id} (${thinkingLevel})`, view: await this.renderModels(action.page || 0, scope) };
    }
    if (action.op === 'think_menu') return { toast: 'Effort', view: this.renderThinkingMenu(scope) };
    if (action.op === 'set_think') {
      const lvl = await this.setThinkingLevel(action.level);
      return { toast: `Effort: ${lvl}`, view: await this.renderHome(scope) };
    }
    if (action.op === 'edit_m' || action.op === 'use_edit' || action.op === 'enable_effort' || action.op === 'toggle_r' || action.op === 'cycle_m_api') {
      throw new Error('Добавление и редактирование моделей через бота отключено — обновляйте models.json на сервере.');
    }
    if (action.op === 'ctx_menu') return { toast: 'Контекст', view: this.renderContextMenu(getStats(), scope) };
    if (action.op === 'ctx_toggle_auto') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ autoCompactEnabled: !cur.autoCompactEnabled });
      return { toast: `Компакт: ${next.autoCompactEnabled ? 'вкл' : 'выкл'}`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_toggle_mode') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ compactMode: cur.compactMode === 'llm' ? 'trim' : 'llm' });
      return { toast: `Режим: ${next.compactMode === 'llm' ? 'LLM' : 'обрезка'}`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_cycle_tokens') {
      const cur = this.getSessionSettings();
      const nextVal = this._cycleValue([16000, 32000, 48000, 64000, 128000, 0], cur.maxContextTokens);
      const next = this.updateSessionSettings({ maxContextTokens: nextVal });
      const lbl = next.maxContextTokens === 0 ? 'авто' : this._formatTokens(next.maxContextTokens);
      return { toast: `Лимит: ${lbl}`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_set_tokens') {
      const next = this.updateSessionSettings({ maxContextTokens: action.tokens });
      const lbl = next.maxContextTokens === 0 ? 'авто' : this._formatTokens(next.maxContextTokens);
      return { toast: `Лимит: ${lbl}`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_cycle_turns') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ maxTurns: this._cycleValue([12, 20, 24, 36, 50, 0], cur.maxTurns) });
      return { toast: `Ходы: ${next.maxTurns === 0 ? '∞' : next.maxTurns}`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_cycle_thresh') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ compactThresholdPct: this._cycleValue([70, 80, 85, 90], cur.compactThresholdPct) });
      return { toast: `Порог: ${next.compactThresholdPct}%`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_cycle_keep') {
      const cur = this.getSessionSettings();
      const candidates = cur.maxTurns > 0 ? [4, 6, 8, 12].filter((v) => v <= cur.maxTurns) : [4, 6, 8, 12];
      const next = this.updateSessionSettings({ compactKeepTurns: this._cycleValue(candidates.length ? candidates : [1], cur.compactKeepTurns) });
      return { toast: `Оставлять: ${next.compactKeepTurns}`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_cycle_idle') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ idleResetMinutes: this._cycleValue([30, 60, 120, 240, 0], cur.idleResetMinutes) });
      return { toast: `Простой: ${next.idleResetMinutes === 0 ? 'выкл' : `${next.idleResetMinutes}м`}`, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_compact') {
      const res = await hooks?.compactSession?.();
      let toast = 'Сжатие недоступно';
      if (res && typeof res === 'object') {
        toast = res.compacted
          ? `Сжато: ${res.beforeTokens} -> ${res.afterTokens} ток`
          : 'Сжимать пока нечего';
      }
      return { toast, view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'ctx_reset_confirm') {
      return { toast: 'Подтвердите сброс', view: this.renderContextResetConfirm(scope) };
    }
    if (action.op === 'ctx_reset') {
      await hooks?.resetSession?.();
      return { toast: 'Сессия сброшена', view: this.renderContextMenu(getStats(), scope) };
    }
    if (action.op === 'access_menu') {
      return { toast: 'Доступ', view: this.renderAccessMenu(action.page || 0, scope) };
    }
    if (action.op === 'access_add_pick') {
      return { toast: 'Выбор уровня', view: this.renderAccessLevelPick(scope) };
    }
    if (action.op === 'access_edit') {
      return { toast: `ID ${action.id}`, view: this.renderAccessEdit(action.id, action.page || 0, scope) };
    }
    if (action.op === 'access_set') {
      if (Number(action.id) === Number(userId) && Number(action.level) > 1) {
        throw new Error('Нельзя понизить собственный доступ L1.');
      }
      const res = this.setAccessLevel(action.id, action.level);
      return { toast: `${res.id} → L${res.level}`, view: this.renderAccessEdit(res.id, action.page || 0, scope) };
    }
    if (action.op === 'access_del') {
      if (Number(action.id) === Number(userId)) {
        throw new Error('Нельзя снять собственный доступ L1.');
      }
      this.removeAccessEntry(action.id);
      return { toast: `Доступ снят (${action.id})`, view: this.renderAccessMenu(action.page || 0, scope) };
    }
    if (action.op === 'wl_menu') {
      return { toast: 'Белый список', view: this.renderWhitelistMenu(action.page || 0, scope) };
    }
    if (action.op === 'wl_edit') {
      return { toast: `ID ${action.id}`, view: this.renderWhitelistEdit(action.kind, action.id, action.page || 0, scope) };
    }
    if (action.op === 'wl_del') {
      if (action.kind === 'group') this.removeWhitelistGroup(action.id);
      else this.removeWhitelistDm(action.id);
      return { toast: `Убрано (${action.id})`, view: this.renderWhitelistMenu(action.page || 0, scope) };
    }
    if (action.op === 'cancel_input') {
      this.pendingInputs.delete(key);
      if (action.ret === 'ctx') return { toast: 'Отменено', view: this.renderContextMenu(getStats(), scope) };
      if (action.ret === 'access') return { toast: 'Отменено', view: this.renderAccessMenu(0, scope) };
      if (action.ret === 'wl') return { toast: 'Отменено', view: this.renderWhitelistMenu(0, scope) };
      return { toast: 'Отменено', view: await this.renderHome(scope) };
    }
    if (action.op === 'ask') {
      if (!ALLOWED_ASK_FIELDS.has(action.field)) {
        throw new Error('Добавление и редактирование моделей/провайдеров через бота отключено — обновляйте models.json на сервере.');
      }
      const promptMessageId = Number.isSafeInteger(hooks?.promptMessageId) ? hooks.promptMessageId : null;
      this.pendingInputs.set(key, {
        ...action,
        chatId,
        userId,
        threadId,
        promptMessageId,
        expires: Date.now() + 300000,
      });
      const lvlName = ACCESS_LEVEL_NAMES[action.level] || '';
      const prompts = {
        ctx_tokens: '✏ Лимит контекста (2000..500000, напр. 48k или «авто»):',
        ctx_turns: '✏ Макс. ходов (2..100 или 0 / «безлимит»):',
        ctx_idle: '✏ Простой в минутах (0..1440, 0 — выкл):',
        add_access: `➕ Новый ID → L${action.level} (${lvlName})\nОтправьте Telegram ID (можно через запятую${action.level === 2 ? '; каналы/чаты < 0' : ''}):`,
        add_wl_group: '➕ Новая группа в белый список\nОтправьте отрицательный Chat ID (можно через запятую, например -1001234567890):',
        add_wl_dm: '➕ Пользователь в белый список ЛС\nОтправьте положительный User ID (можно через запятую):',
      };
      const ret = action.field.startsWith('ctx_')
        ? 'ctx'
        : action.field === 'add_access'
          ? 'access'
          : (action.field === 'add_wl_group' || action.field === 'add_wl_dm')
            ? 'wl'
            : 'home';
      return {
        toast: 'Жду ввод',
        view: {
          text: prompts[action.field] || 'Отправьте значение:',
          reply_markup: {
            inline_keyboard: [[
              { text: 'Отмена', callback_data: this._tok({ op: 'cancel_input', ret }, scope) },
              { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
            ]],
          },
        },
      };
    }
    throw new Error('Действие недоступно.');
  }

  hasPendingInput(chatId, userId, threadId = 0) {
    const key = this._pendingKey(chatId, userId, threadId);
    const entry = this.pendingInputs.get(key);
    if (!entry) return false;
    if (entry.expires <= Date.now()) { this.pendingInputs.delete(key); return false; }
    return true;
  }

  isPendingSensitive(chatId, userId, threadId = 0) {
    const key = this._pendingKey(chatId, userId, threadId);
    const entry = this.pendingInputs.get(key);
    if (!entry) return false;
    if (entry.expires <= Date.now()) { this.pendingInputs.delete(key); return false; }
    return SENSITIVE_PENDING_FIELDS.has(entry.field);
  }

  async consumePendingInput(chatId, userId, text, hooks = {}) {
    const threadId = Number.isSafeInteger(hooks?.threadId) && hooks.threadId > 0 ? hooks.threadId : 0;
    const key = this._pendingKey(chatId, userId, threadId);
    const entry = this.pendingInputs.get(key);
    if (!entry || entry.expires <= Date.now()) { this.pendingInputs.delete(key); return null; }
    const val = String(text || '').trim();
    const scope = { chatId, userId };
    const getStats = () => hooks?.getSessionStats?.() ?? null;
    const finish = (result) => {
      if (this.pendingInputs.get(key) === entry) this.pendingInputs.delete(key);
      return { ...result, sensitive: false, promptMessageId: entry.promptMessageId ?? null };
    };
    if (!ALLOWED_ASK_FIELDS.has(entry.field)) {
      this.pendingInputs.delete(key);
      throw new Error('Добавление и редактирование моделей/провайдеров через бота отключено — обновляйте models.json на сервере.');
    }
    if (entry.field === 'add_access' || entry.field === 'add_wl_group' || entry.field === 'add_wl_dm') {
      const rawTokens = [...new Set(val.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))];
      if (!rawTokens.length || rawTokens.length > 20) {
        throw new Error('Укажите от 1 до 20 числовых Telegram ID.');
      }
      const parsedIds = rawTokens.map((tok) => {
        if (!/^-?\d+$/.test(tok)) throw new Error(`Некорректный ID: ${tok}`);
        const id = Number(tok);
        if (!Number.isSafeInteger(id) || id === 0) throw new Error(`Некорректный ID: ${tok}`);
        return id;
      });
      if (entry.field === 'add_wl_group') {
        for (const id of parsedIds) this.addWhitelistGroup(id);
        const summary = parsedIds.length === 1
          ? `Группа ${parsedIds[0]} → белый список`
          : `Добавлено групп в белый список: ${parsedIds.length}`;
        return finish({ view: this.renderWhitelistMenu(0, scope), summary });
      }
      if (entry.field === 'add_wl_dm') {
        for (const id of parsedIds) this.addWhitelistDm(id);
        const summary = parsedIds.length === 1
          ? `Пользователь ${parsedIds[0]} → белый список ЛС`
          : `Добавлено в белый список ЛС: ${parsedIds.length}`;
        return finish({ view: this.renderWhitelistMenu(0, scope), summary });
      }
      const level = Number(entry.level);
      if (![1, 2].includes(level)) throw new Error('Выберите уровень доступа (1 или 2).');
      for (const id of parsedIds) {
        if (id < 0 && level !== 2) {
          throw new Error('Уровень 1 — только для User ID (> 0). Отрицательный ID канала/чата доступен для уровня 2.');
        }
        if (id === Number(userId) && level > 1) {
          throw new Error('Нельзя понизить собственный доступ L1.');
        }
        const envLevel = this._getEnvAccessLevel(id);
        if (level > envLevel) {
          throw new Error(`ID ${id} уже имеет L${envLevel} в .env — понизить можно только в .env.`);
        }
      }
      for (const id of parsedIds) this.setAccessLevel(id, level);
      const lvlName = ACCESS_LEVEL_NAMES[level];
      const summary = parsedIds.length === 1
        ? `ID ${parsedIds[0]} → L${level} (${lvlName})`
        : `Добавлено ID (${parsedIds.length}) → L${level} (${lvlName})`;
      return finish({ view: this.renderAccessMenu(0, scope), summary });
    }
    if (entry.field === 'ctx_tokens') {
      const lower = val.toLowerCase();
      let tokens;
      if (lower === 'авто' || lower === 'auto') tokens = 0;
      else tokens = parseCompactInt(val);
      if (!Number.isSafeInteger(tokens)) {
        throw new Error('Лимит контекста (maxContextTokens): укажите целое число от 2000 до 500000 (или 0 / «авто»).');
      }
      const updated = this.updateSessionSettings({ maxContextTokens: tokens });
      return finish({
        view: this.renderContextMenu(getStats(), scope),
        summary: `Лимит контекста: ${updated.maxContextTokens === 0 ? 'авто' : this._formatTokens(updated.maxContextTokens)}`,
      });
    }
    if (entry.field === 'ctx_turns') {
      const lower = val.toLowerCase();
      let turns;
      if (lower === 'безлимит' || lower === 'unlimited' || lower === 'off' || lower === '∞') turns = 0;
      else if (/^\d+$/.test(val)) turns = Number(val);
      else throw new Error('Макс. ходов (maxTurns): целое число от 2 до 100 (или 0 — безлимит).');
      const updated = this.updateSessionSettings({ maxTurns: turns });
      return finish({
        view: this.renderContextMenu(getStats(), scope),
        summary: `Макс. ходов: ${updated.maxTurns === 0 ? 'безлимит' : updated.maxTurns}`,
      });
    }
    if (entry.field === 'ctx_idle') {
      const lower = val.toLowerCase();
      let minutes;
      if (lower === 'выкл' || lower === 'off') minutes = 0;
      else if (/^\d+$/.test(val)) minutes = Number(val);
      else throw new Error('Сброс при простое (idleResetMinutes): целое число от 0 до 1440 минут (0 — выкл).');
      const updated = this.updateSessionSettings({ idleResetMinutes: minutes });
      return finish({
        view: this.renderContextMenu(getStats(), scope),
        summary: `Простой: ${updated.idleResetMinutes === 0 ? 'выкл' : `${updated.idleResetMinutes}м`}`,
      });
    }
    return null;
  }
}
