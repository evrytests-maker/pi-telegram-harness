import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createModelRuntime } from './agent.js';

export const SUPPORTED_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'];

const CANONICAL_CATALOG_PROVIDERS = [
  'openai', 'anthropic', 'google', 'kimi-coding', 'zai', 'deepseek',
  'xai', 'mistral', 'opencode', 'opencode-go', 'openrouter', 'azure',
  'cloudflare-ai-gateway', 'github-copilot', 'vercel-ai-gateway',
];

let _builtinCatalogCache = null;
function getBuiltinCatalogModels() {
  if (!_builtinCatalogCache) {
    _builtinCatalogCache = builtinModels().getModels();
  }
  return _builtinCatalogCache;
}

function catalogProviderRank(provider) {
  const idx = CANONICAL_CATALOG_PROVIDERS.indexOf(provider);
  return idx >= 0 ? idx : CANONICAL_CATALOG_PROVIDERS.length;
}

function modelHasExtendedThinking(map) {
  if (!map || typeof map !== 'object') return false;
  return Boolean((typeof map.xhigh === 'string' && map.xhigh) || (typeof map.max === 'string' && map.max));
}

/**
 * Resolves Pi's own built-in catalog thinkingLevelMap for custom/proxy model definitions
 * whose provider ID differs from the canonical Pi catalog provider (or overrides a catalog provider).
 * Returns null if the model is not in Pi's catalog (never fabricates levels).
 */
export function resolvePiCatalogThinking(providerId, modelId, api = '') {
  const pid = String(providerId || '').trim().toLowerCase();
  const mid = String(modelId || '').trim().toLowerCase();
  if (!mid) return null;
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
    return {
      thinkingLevelMap: { ...withMap[0].thinkingLevelMap },
      forceAdaptiveThinking: Boolean(
        api === 'anthropic-messages'
        && (withMap[0].compat?.forceAdaptiveThinking === true || modelHasExtendedThinking(withMap[0].thinkingLevelMap)),
      ),
      source: `${withMap[0].provider}/${withMap[0].id}`,
    };
  };

  // 1. Exact provider + modelId match in Pi catalog (e.g. kimi-coding/k3.1-pro)
  const exactProv = catalog.find((m) => m.provider.toLowerCase() === pid && m.id.toLowerCase() === mid);
  if (exactProv?.reasoning && exactProv.thinkingLevelMap) {
    return {
      thinkingLevelMap: { ...exactProv.thinkingLevelMap },
      forceAdaptiveThinking: Boolean(
        api === 'anthropic-messages'
        && (exactProv.compat?.forceAdaptiveThinking === true || modelHasExtendedThinking(exactProv.thinkingLevelMap)),
      ),
      source: `${exactProv.provider}/${exactProv.id}`,
    };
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
const ALLOWED_ASK_FIELDS = new Set(['m_ctx', 'm_max', 'm_name', 'ctx_tokens', 'ctx_turns', 'ctx_idle', 'add_access']);
const ACCESS_LEVEL_NAMES = {
  1: 'Владелец',
  2: 'Админ',
  3: 'Песочница',
  4: 'Обычный',
};
const SHORT_API_LABELS = {
  'openai-completions': 'oai-chat',
  'openai-responses': 'oai-resp',
  'anthropic-messages': 'anthropic',
};
const MODELS_PAGE_SIZE = 6;
const ACCESS_PAGE_SIZE = 6;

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
  constructor({ config, dir, modelsPath, authPath, sessionSettingsPath, accessPath, runtime, settings, fallback, healthMonitor = null }) {
    Object.assign(this, {
      config,
      dir,
      modelsPath,
      authPath,
      sessionSettingsPath: sessionSettingsPath || (dir ? join(dir, 'session-settings.json') : null),
      accessPath: accessPath || (dir ? join(dir, 'access-ids.json') : null),
      runtime,
      settings,
      fallback,
      healthMonitor,
    });
    this.tokens = new Map();
    this.pendingInputs = new Map();
    this._sessionSettings = null;
    this._accessEntries = null;
    this._baseAccess = {
      ownerIds: new Set(config?.ownerIds || []),
      adminIds: new Set(config?.adminIds || []),
      sandboxIds: new Set(config?.sandboxIds || []),
      adminSenderChatIds: new Set(config?.adminSenderChatIds || []),
      staffIds: new Set(config?.staffIds || []),
    };
    this._modelsWriteTail = Promise.resolve();
  }

  _withModelsLock(fn) {
    const op = this._modelsWriteTail.catch(() => {}).then(fn);
    this._modelsWriteTail = op.catch(() => {});
    return op;
  }

  setHealthMonitor(monitor) {
    this.healthMonitor = monitor || null;
  }

  _tok(payload) {
    const id = randomBytes(4).toString('hex');
    this.tokens.set(id, { ...payload, ts: Date.now() });
    while (this.tokens.size > 400) this.tokens.delete(this.tokens.keys().next().value);
    return `mdl:${id}`;
  }

  _resolveTok(id) {
    const entry = this.tokens.get(id);
    if (!entry || Date.now() - entry.ts > 3600000) return null;
    return entry;
  }

  getCallbackOp(tokenId) {
    return this._resolveTok(tokenId)?.op || null;
  }

  static async create(config) {
    const dir = resolve(config.PI_AGENT_DIR || join(dirname(config.DATABASE_PATH || './data/moderation.sqlite'), 'pi'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const modelsPath = join(dir, 'models.json');
    const authPath = join(dir, 'auth.json');
    const runtime = await ModelRuntime.create({ modelsPath, authPath, refreshOnCreate: false });
    await runtime.refresh({ allowNetwork: false });
    const settings = SettingsManager.create(dir, dir);
    const fallback = createModelRuntime(config);
    const manager = new PiModelManager({ config, dir, modelsPath, authPath, runtime, settings, fallback });
    manager._loadAndSyncAccess();
    await manager._registerEnvFallback({ migrateLegacyVision: true });
    return manager;
  }

  async _registerEnvFallback({ migrateLegacyVision = false } = {}) {
    const c = this.config;
    const raw = this.readModelsJson();
    // Auto-heal anthropic-messages providers whose baseUrl still ends with /v1 (Anthropic SDK appends /v1/messages),
    // upgrade legacy custom models with text-only input so multimodal vision works out of the box,
    // and inherit Pi built-in catalog thinkingLevelMap for known catalog models on custom/proxy providers.
    let repaired = false;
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
          } else if (m.reasoning && effectiveApi === 'anthropic-messages' && modelHasExtendedThinking(m.thinkingLevelMap) && m.compat?.forceAdaptiveThinking !== true) {
            m.compat = { ...(m.compat && typeof m.compat === 'object' ? m.compat : {}), forceAdaptiveThinking: true };
            repaired = true;
          }
        }
      }
    }
    if (repaired) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(this.modelsPath, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
      await this.runtime.refresh({ allowNetwork: false });
    }
    if (c.LLM_BASE_URL) {
      const envUrl = normalizeBaseUrl(c.LLM_BASE_URL, c.LLM_API);
      let matchedProviderWithModel = false;
      for (const [pid, prov] of Object.entries(raw.providers || {})) {
        if (sameBaseEndpoint(prov?.baseUrl, envUrl)) {
          if (!prov.apiKey && c.LLM_API_KEY) {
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
      } else if (!raw.providers?.custom && matchedProviderWithModel) {
        this.runtime.unregisterProvider?.('custom');
      }
    } else if (c.LLM_PROVIDER && c.LLM_API_KEY && !this.runtime.hasConfiguredAuth(c.LLM_PROVIDER)) {
      await this.runtime.setRuntimeApiKey(c.LLM_PROVIDER, c.LLM_API_KEY).catch(() => {});
    }
  }

  readModelsJson() {
    if (!existsSync(this.modelsPath)) return { providers: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.modelsPath, 'utf8'));
      return parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object'
        ? parsed : { providers: {} };
    } catch { return { providers: {} }; }
  }

  async _writeModelsJsonUnlocked(data) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(this.modelsPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await this.runtime.refresh({ allowNetwork: false });
    await this._registerEnvFallback();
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
  }

  _readAccessJson() {
    if (!this.accessPath || !existsSync(this.accessPath)) return new Map();
    try {
      const parsed = JSON.parse(readFileSync(this.accessPath, 'utf8'));
      const raw = parsed?.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)
        ? parsed.entries
        : {};
      const map = new Map();
      for (const [idStr, item] of Object.entries(raw)) {
        if (!/^-?\d+$/.test(idStr)) continue;
        const id = Number(idStr);
        const level = Number(item?.level);
        if (!Number.isSafeInteger(id) || id === 0) continue;
        if (![1, 2, 3].includes(level)) continue;
        if (id < 0 && level !== 2) continue;
        const updatedAt = Number.isFinite(item?.updatedAt) ? Number(item.updatedAt) : Date.now();
        map.set(id, { level, updatedAt });
      }
      return map;
    } catch {
      return new Map();
    }
  }

  _writeAccessJson(map) {
    if (!this.accessPath) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const entries = {};
    for (const [id, item] of [...map.entries()].sort((a, b) => a[0] - b[0])) {
      entries[String(id)] = { level: item.level, updatedAt: item.updatedAt };
    }
    writeFileSync(this.accessPath, `${JSON.stringify({ entries }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(this.accessPath, 0o600);
  }

  _getAccessMap() {
    if (!this._accessEntries) this._accessEntries = this._readAccessJson();
    return this._accessEntries;
  }

  _loadAndSyncAccess() {
    this._accessEntries = this._readAccessJson();
    this.syncAccessToConfig();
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

    ownerIds.clear();
    adminIds.clear();
    sandboxIds.clear();
    adminSenderChatIds.clear();
    staffIds.clear();

    for (const id of this._baseAccess.ownerIds) ownerIds.add(id);
    for (const id of this._baseAccess.adminIds) adminIds.add(id);
    for (const id of this._baseAccess.sandboxIds) sandboxIds.add(id);
    for (const id of this._baseAccess.adminSenderChatIds) adminSenderChatIds.add(id);
    for (const id of this._baseAccess.staffIds) staffIds.add(id);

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
  }

  _getEnvAccessLevel(id) {
    if (id > 0 && this._baseAccess.ownerIds.has(id)) return 1;
    if ((id > 0 && this._baseAccess.adminIds.has(id)) || (id < 0 && this._baseAccess.adminSenderChatIds.has(id))) return 2;
    if (id > 0 && this._baseAccess.sandboxIds.has(id)) return 3;
    return 4;
  }

  getEffectiveAccessLevel(rawId) {
    const id = Number(rawId);
    const envLevel = this._getEnvAccessLevel(id);
    const dynamic = this._getAccessMap().get(id) || null;
    const dynamicLevel = dynamic?.level ?? null;
    const level = dynamicLevel !== null ? Math.min(envLevel, dynamicLevel) : envLevel;
    const source = dynamicLevel !== null && dynamicLevel < envLevel ? 'dynamic' : (envLevel < 4 ? 'env' : 'default');
    return { id, level, source, envLevel, dynamicLevel };
  }

  listAccessEntries() {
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
    const id = Number(rawId);
    const level = Number(rawLevel);
    if (!Number.isSafeInteger(id) || id === 0) {
      throw new Error('Укажите корректный числовой Telegram ID.');
    }
    if (![1, 2, 3, 4].includes(level)) {
      throw new Error('Уровень доступа: 1 (Владелец), 2 (Админ), 3 (Песочница) или 4 (Сброс).');
    }
    if (id < 0 && (level === 1 || level === 3)) {
      throw new Error('Уровни 1 и 3 — только для User ID (> 0). Отрицательный ID канала/чата доступен для уровня 2.');
    }
    const envLevel = this._getEnvAccessLevel(id);
    const map = this._getAccessMap();
    if (level === 4) {
      const had = map.delete(id);
      if (!had && envLevel < 4) {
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
    return this.setAccessLevel(rawId, 4);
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
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      writeFileSync(this.sessionSettingsPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
      chmodSync(this.sessionSettingsPath, 0o600);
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

  getActive() {
    const providerId = this.settings.getDefaultProvider();
    const modelId = this.settings.getDefaultModel();
    const selected = providerId && modelId ? this.runtime.getModel(providerId, modelId) : undefined;
    const thinkingBudgets = this.settings.getThinkingBudgets?.();
    const budgetsPart = thinkingBudgets ? { thinkingBudgets } : {};
    if (selected) {
      return {
        models: this.runtime,
        model: selected,
        thinkingLevel: clampThinkingLevel(selected, this._resolveRequestedThinkingLevel(selected)),
        ...budgetsPart,
        isPiManaged: true,
      };
    }
    if (this.config.LLM_BASE_URL) {
      const envUrl = normalizeBaseUrl(this.config.LLM_BASE_URL, this.config.LLM_API);
      const raw = this.readModelsJson();
      for (const [pid, prov] of Object.entries(raw.providers || {})) {
        if (sameBaseEndpoint(prov?.baseUrl, envUrl)) {
          const matched = this.runtime.getModel(pid, this.config.LLM_MODEL);
          if (matched && (prov.apiKey || this.runtime.hasConfiguredAuth(pid))) {
            return {
              models: this.runtime,
              model: matched,
              thinkingLevel: clampThinkingLevel(matched, this._resolveRequestedThinkingLevel(matched)),
              ...budgetsPart,
              isPiManaged: true,
            };
          }
        }
      }
    }
    return {
      models: this.fallback.models,
      model: this.fallback.model,
      thinkingLevel: clampThinkingLevel(this.fallback.model, this._resolveRequestedThinkingLevel(this.fallback.model)),
      ...budgetsPart,
      isPiManaged: false,
    };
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
    if (prefModel) {
      const raw = this.readModelsJson();
      const hasAuth = (pid) => Boolean(raw.providers?.[pid]?.apiKey || this.runtime.hasConfiguredAuth(pid));
      if (prefProvider) {
        const exact = this.runtime.getModel(prefProvider, prefModel);
        if (exact && hasAuth(prefProvider)) {
          return {
            models: this.runtime,
            model: exact,
            thinkingLevel: clampThinkingLevel(exact, prefThinking),
            isPiManaged: true,
            isEmergencyModel: true,
          };
        }
      }
      for (const pid of Object.keys(raw.providers || {})) {
        const matched = this.runtime.getModel(pid, prefModel);
        if (matched && hasAuth(pid)) {
          return {
            models: this.runtime,
            model: matched,
            thinkingLevel: clampThinkingLevel(matched, prefThinking),
            isPiManaged: true,
            isEmergencyModel: true,
          };
        }
      }
    }
    const active = this.getActive();
    return {
      ...active,
      thinkingLevel: clampThinkingLevel(active.model, prefThinking),
      isEmergencyModel: false,
    };
  }

  async listProviders() {
    const raw = this.readModelsJson();
    const customIds = new Set(Object.keys(raw.providers || {}));
    const available = await this.runtime.getAvailable();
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
      hasApiKey: Boolean(raw.providers?.[id]?.apiKey || this.runtime.hasConfiguredAuth(id)),
    })).sort((a, b) => Number(b.editable) - Number(a.editable) || a.id.localeCompare(b.id));
  }

  listModels(providerId) {
    const raw = this.readModelsJson();
    const active = this.getActive().model;
    const customModels = new Set((raw.providers?.[providerId]?.models || []).map((m) => m.id));
    return this.runtime.getModels(providerId).map((m) => ({
      id: m.id,
      name: m.name || m.id,
      provider: m.provider,
      api: m.api,
      baseUrl: m.baseUrl,
      reasoning: Boolean(m.reasoning),
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      editable: customModels.has(m.id),
      active: active.provider === m.provider && active.id === m.id,
    }));
  }

  getSupportedThinkingLevelsForActive() {
    const { model } = this.getActive();
    return model ? getSupportedThinkingLevels(model) : ['off'];
  }

  async selectModel(providerId, modelId) {
    const model = this.runtime.getModel(providerId, modelId);
    if (!model) throw new Error(`Модель ${providerId}/${modelId} не найдена в Pi.`);
    this.settings.setDefaultModelAndProvider(providerId, modelId);
    const clamped = clampThinkingLevel(model, this._resolveRequestedThinkingLevel(model));
    await this.settings.flush();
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
      const updated = {
        ...current,
        id: mid,
        ...(patch.name !== undefined ? { name: String(patch.name).trim() || mid } : {}),
        ...(nextApi ? { api: nextApi } : {}),
        ...(patch.modelBaseUrl !== undefined ? { baseUrl: normalizeBaseUrl(patch.modelBaseUrl, nextApi || provider.api) } : {}),
        ...(patch.reasoning !== undefined ? { reasoning: Boolean(patch.reasoning) } : {}),
        ...(Array.isArray(patch.input) && patch.input.length ? { input: patch.input } : {}),
        ...(patch.contextWindow !== undefined ? { contextWindow: Number(patch.contextWindow) } : {}),
        ...(patch.maxTokens !== undefined ? { maxTokens: Number(patch.maxTokens) } : {}),
      };
      if (patch.thinkingLevelMap === null) {
        delete updated.thinkingLevelMap;
      } else if (patch.thinkingLevelMap && typeof patch.thinkingLevelMap === 'object' && !Array.isArray(patch.thinkingLevelMap)) {
        updated.thinkingLevelMap = { ...patch.thinkingLevelMap };
      } else if (updated.reasoning && !updated.thinkingLevelMap) {
        const cat = resolvePiCatalogThinking(pid, mid, nextApi || provider.api || '');
        if (cat?.thinkingLevelMap) {
          updated.thinkingLevelMap = cat.thinkingLevelMap;
          if (cat.forceAdaptiveThinking) {
            updated.compat = { ...(updated.compat && typeof updated.compat === 'object' ? updated.compat : {}), forceAdaptiveThinking: true };
          }
        }
      }
      if (updated.reasoning && (nextApi || provider.api) === 'anthropic-messages' && modelHasExtendedThinking(updated.thinkingLevelMap)) {
        updated.compat = { ...(updated.compat && typeof updated.compat === 'object' ? updated.compat : {}), forceAdaptiveThinking: true };
      }
      if (!Number.isSafeInteger(updated.contextWindow) || updated.contextWindow < 4096 || updated.contextWindow > 2000000) {
        throw new Error('contextWindow: целое число от 4096 до 2000000.');
      }
      if (!Number.isSafeInteger(updated.maxTokens) || updated.maxTokens < 128 || updated.maxTokens > 65536) {
        throw new Error('maxTokens: целое число от 128 до 65536.');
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
          if (!mid || mid.length > 128) continue;
          const discoveredMap = item.thinkingLevelMap && typeof item.thinkingLevelMap === 'object' && !Array.isArray(item.thinkingLevelMap)
            ? { ...item.thinkingLevelMap }
            : undefined;
          const existing = existingById.get(mid);
          if (existing) {
            const effectiveApi = existing.api || provider.api || '';
            if (existing.reasoning && !existing.thinkingLevelMap) {
              const resolvedMap = discoveredMap || resolvePiCatalogThinking(pid, mid, effectiveApi)?.thinkingLevelMap;
              if (resolvedMap) {
                existing.thinkingLevelMap = resolvedMap;
                if (effectiveApi === 'anthropic-messages' && modelHasExtendedThinking(resolvedMap) && existing.compat?.forceAdaptiveThinking !== true) {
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
          const mt = Number.isSafeInteger(item.maxTokens) && item.maxTokens >= 128 && item.maxTokens <= 65536
            ? item.maxTokens
            : 16384;
          const input = Array.isArray(item.input) && item.input.length ? item.input : ['text', 'image'];
          const reasoning = item.reasoning !== false;
          const effectiveApi = provider.api || '';
          const catalogInfo = reasoning && !discoveredMap ? resolvePiCatalogThinking(pid, mid, effectiveApi) : null;
          const thinkingLevelMap = discoveredMap || catalogInfo?.thinkingLevelMap;
          const needsAdaptive = Boolean(reasoning && effectiveApi === 'anthropic-messages' && modelHasExtendedThinking(thinkingLevelMap));
          const entry = {
            id: mid,
            name: String(item.name || mid).trim() || mid,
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
    const raw = this.readModelsJson();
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

    const available = await this.runtime.getAvailable();
    for (const m of available) {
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
        active: active.provider === m.provider && active.id === m.id,
      });
    }

    builtin.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
    return [...custom, ...builtin];
  }

  _effortRow(retView = 'home', retMeta = {}) {
    const { model, thinkingLevel } = this.getActive();
    const levels = this.getSupportedThinkingLevelsForActive();
    if (model?.reasoning && levels.length > 0) {
      return levels.map((lvl) => ({
        text: lvl === thinkingLevel ? `✓ ${lvl}` : lvl,
        callback_data: this._tok({ op: 'set_think', level: lvl, ret: retView, ...retMeta }),
      }));
    }
    const editable = this.listModels(model.provider).some((m) => m.id === model.id && m.editable);
    if (editable) {
      return [{ text: '⚡ Вкл. effort', callback_data: this._tok({ op: 'enable_effort', p: model.provider, m: model.id, ret: retView, ...retMeta }) }];
    }
    return [];
  }

  async renderHome() {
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
    const effortRow = this._effortRow('home');
    if (effortRow.length) keyboard.push(effortRow);
    keyboard.push([
      { text: '🤖 Модели', callback_data: this._tok({ op: 'models', page: 0 }) },
      { text: '🧠 Контекст', callback_data: this._tok({ op: 'ctx_menu' }) },
      { text: '🛡 Доступ', callback_data: this._tok({ op: 'access_menu', page: 0 }) },
    ]);
    keyboard.push([
      ...(this.healthMonitor ? [{ text: '📡 Пинг', callback_data: this._tok({ op: 'ping_all', ret: 'home' }) }] : []),
      { text: '🔄', callback_data: this._tok({ op: 'refresh' }) },
      { text: '✖', callback_data: this._tok({ op: 'close' }) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  async renderModels(page = 0) {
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
      const row = [{
        text: `${prefix}${m.provider}/${m.id}`.slice(0, 42),
        callback_data: this._tok({ op: 'use_model', p: m.provider, m: m.id, page: safePage }),
      }];
      if (m.editable) {
        row.push({ text: '✏', callback_data: this._tok({ op: 'edit_m', p: m.provider, m: m.id, page: safePage }) });
      }
      return row;
    });
    if (totalPages > 1) {
      keyboard.push([
        { text: '◀', callback_data: this._tok({ op: 'models', page: (safePage - 1 + totalPages) % totalPages }) },
        { text: `${safePage + 1}/${totalPages}`, callback_data: this._tok({ op: 'models', page: safePage }) },
        { text: '▶', callback_data: this._tok({ op: 'models', page: (safePage + 1) % totalPages }) },
      ]);
    }
    keyboard.push([
      ...(this.healthMonitor ? [{ text: '📡 Пинг', callback_data: this._tok({ op: 'ping_all', ret: 'models', page: safePage }) }] : []),
      { text: '← Назад', callback_data: this._tok({ op: 'home' }) },
      { text: '✖', callback_data: this._tok({ op: 'close' }) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderModelEdit(providerId, modelId, page = 0) {
    const m = this.listModels(providerId).find((item) => item.id === modelId && item.editable);
    if (!m) return this.renderModels(page);
    const safePage = Math.max(0, Number(page) || 0);
    const lines = [
      `✏ ${providerId}/${m.id}`,
      `${m.name} · ${this._shortApi(m.api)}`,
      `Ctx ${this._formatCompactTokens(m.contextWindow)} · Out ${this._formatCompactTokens(m.maxTokens)} · Effort: ${m.reasoning ? 'вкл' : 'выкл'}`,
    ];
    const keyboard = [
      [
        { text: m.active ? '✓ Активна' : 'Выбрать', callback_data: this._tok({ op: 'use_edit', p: providerId, m: m.id, page: safePage }) },
        { text: `Reasoning: ${m.reasoning ? 'вкл' : 'выкл'}`, callback_data: this._tok({ op: 'toggle_r', p: providerId, m: m.id, page: safePage }) },
      ],
    ];
    if (m.active) {
      const effortRow = this._effortRow('edit_m', { p: providerId, m: m.id, page: safePage });
      if (effortRow.length > 1) keyboard.push(effortRow);
    }
    keyboard.push([
      { text: `API: ${this._shortApi(m.api)}`, callback_data: this._tok({ op: 'cycle_m_api', p: providerId, m: m.id, page: safePage }) },
      { text: `Ctx: ${this._formatCompactTokens(m.contextWindow)}`, callback_data: this._tok({ op: 'ask', field: 'm_ctx', p: providerId, m: m.id, page: safePage }) },
      { text: `Out: ${this._formatCompactTokens(m.maxTokens)}`, callback_data: this._tok({ op: 'ask', field: 'm_max', p: providerId, m: m.id, page: safePage }) },
    ]);
    keyboard.push([
      { text: 'Имя', callback_data: this._tok({ op: 'ask', field: 'm_name', p: providerId, m: m.id, page: safePage }) },
      { text: '← Модели', callback_data: this._tok({ op: 'models', page: safePage }) },
      { text: '✖', callback_data: this._tok({ op: 'close' }) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderContextMenu(stats = null) {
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
        { text: `Компакт: ${s.autoCompactEnabled ? 'вкл' : 'выкл'}`, callback_data: this._tok({ op: 'ctx_toggle_auto' }) },
        { text: `Режим: ${modeLabel}`, callback_data: this._tok({ op: 'ctx_toggle_mode' }) },
      ],
      [
        { text: `Лимит: ${tokLabel}`, callback_data: this._tok({ op: 'ctx_cycle_tokens' }) },
        { text: `Ходы: ${turnsLabel}`, callback_data: this._tok({ op: 'ctx_cycle_turns' }) },
        { text: `Простой: ${idleLabel}`, callback_data: this._tok({ op: 'ctx_cycle_idle' }) },
      ],
      [
        { text: `Порог: ${s.compactThresholdPct}%`, callback_data: this._tok({ op: 'ctx_cycle_thresh' }) },
        { text: `Ост.: ${s.compactKeepTurns}`, callback_data: this._tok({ op: 'ctx_cycle_keep' }) },
        { text: '✏ Лимит', callback_data: this._tok({ op: 'ask', field: 'ctx_tokens' }) },
      ],
      [
        { text: 'Сжать', callback_data: this._tok({ op: 'ctx_compact' }) },
        { text: 'Сбросить', callback_data: this._tok({ op: 'ctx_reset' }) },
      ],
      [
        { text: '← Назад', callback_data: this._tok({ op: 'home' }) },
        { text: '✖', callback_data: this._tok({ op: 'close' }) },
      ],
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderAccessMenu(page = 0) {
    const counts = this.getEnvAccessCounts();
    const entries = this.listAccessEntries();
    const totalPages = Math.max(1, Math.ceil(entries.length / ACCESS_PAGE_SIZE));
    const safePage = Math.max(0, Math.min(Number(page) || 0, totalPages - 1));
    const slice = entries.slice(safePage * ACCESS_PAGE_SIZE, (safePage + 1) * ACCESS_PAGE_SIZE);
    const lines = [
      `🛡 Доступ${totalPages > 1 ? ` (${safePage + 1}/${totalPages})` : ''}`,
      `.env: L1:${counts.l1} · L2:${counts.l2} · L3:${counts.l3}`,
      `Добавлено: ${entries.length}`,
    ];
    const keyboard = [];
    for (let i = 0; i < slice.length; i += 2) {
      keyboard.push(slice.slice(i, i + 2).map((e) => ({
        text: `L${e.level} · ${e.id}`,
        callback_data: this._tok({ op: 'access_edit', id: e.id, page: safePage }),
      })));
    }
    if (totalPages > 1) {
      keyboard.push([
        { text: '◀', callback_data: this._tok({ op: 'access_menu', page: (safePage - 1 + totalPages) % totalPages }) },
        { text: `${safePage + 1}/${totalPages}`, callback_data: this._tok({ op: 'access_menu', page: safePage }) },
        { text: '▶', callback_data: this._tok({ op: 'access_menu', page: (safePage + 1) % totalPages }) },
      ]);
    }
    keyboard.push([
      { text: '+ ID', callback_data: this._tok({ op: 'access_add_pick' }) },
      { text: '← Назад', callback_data: this._tok({ op: 'home' }) },
      { text: '✖', callback_data: this._tok({ op: 'close' }) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderAccessLevelPick() {
    const lines = [
      '➕ Новый ID · уровень',
      'L1 — Владелец · L2 — Админ · L3 — Песочница',
    ];
    const keyboard = [
      [
        { text: 'L1 Владелец', callback_data: this._tok({ op: 'ask', field: 'add_access', level: 1 }) },
        { text: 'L2 Админ', callback_data: this._tok({ op: 'ask', field: 'add_access', level: 2 }) },
        { text: 'L3 Песочница', callback_data: this._tok({ op: 'ask', field: 'add_access', level: 3 }) },
      ],
      [
        { text: '← Доступ', callback_data: this._tok({ op: 'access_menu', page: 0 }) },
        { text: '✖', callback_data: this._tok({ op: 'close' }) },
      ],
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderAccessEdit(targetId, page = 0) {
    const id = Number(targetId);
    const info = this.getEffectiveAccessLevel(id);
    const safePage = Math.max(0, Number(page) || 0);
    const lines = [
      `🛡 ID: ${id}`,
      `Уровень: L${info.level} (${ACCESS_LEVEL_NAMES[info.level] || 'Обычный'})${info.envLevel < 4 ? ` · .env: L${info.envLevel}` : ''}`,
    ];
    const levels = id < 0 ? [2] : [1, 2, 3];
    const levelRow = levels.map((lvl) => ({
      text: info.level === lvl ? `✓ L${lvl}` : `L${lvl}`,
      callback_data: this._tok({ op: 'access_set', id, level: lvl, page: safePage }),
    }));
    const navRow = [
      ...(info.dynamicLevel !== null ? [{ text: '🗑 Снять', callback_data: this._tok({ op: 'access_del', id, page: safePage }) }] : []),
      { text: '← Доступ', callback_data: this._tok({ op: 'access_menu', page: safePage }) },
      { text: '✖', callback_data: this._tok({ op: 'close' }) },
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: [levelRow, navRow] } };
  }

  renderThinkingMenu() {
    const { model, thinkingLevel } = this.getActive();
    const levels = this.getSupportedThinkingLevelsForActive();
    const text = `⚡ Effort · ${model.provider}/${model.id}\nТекущий: ${thinkingLevel}`;
    const levelButtons = levels.map((lvl) => ({
      text: `${lvl === thinkingLevel ? '✓ ' : ''}${lvl}`,
      callback_data: this._tok({ op: 'set_think', level: lvl, ret: 'home' }),
    }));
    const levelRows = [];
    for (let i = 0; i < levelButtons.length; i += 4) {
      levelRows.push(levelButtons.slice(i, i + 4));
    }
    const keyboard = [
      ...levelRows,
      [
        { text: '← Назад', callback_data: this._tok({ op: 'home' }) },
        { text: '✖', callback_data: this._tok({ op: 'close' }) },
      ],
    ];
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  clearPendingInput(chatId, userId, messageId = null) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingInputs.get(key);
    if (!entry) return false;
    if (messageId !== null && entry.promptMessageId && entry.promptMessageId !== messageId) return false;
    this.pendingInputs.delete(key);
    return true;
  }

  async handleCallback(tokenId, chatId, userId, hooks = {}) {
    const action = this._resolveTok(tokenId);
    if (!action) throw new Error('Кнопка устарела — вызовите /models заново.');
    const key = `${chatId}:${userId}`;
    const getStats = () => hooks?.getSessionStats?.() ?? null;

    if (action.op === 'close') {
      this.pendingInputs.delete(key);
      return { toast: 'Закрыто', close: true };
    }
    if (action.op === 'home') return { toast: 'Ок', view: await this.renderHome() };
    if (action.op === 'refresh') {
      await this.refresh();
      let syncNote = '';
      if (this.healthMonitor) {
        await this.healthMonitor.pingAll({ reason: 'manual' });
        const added = this.healthMonitor.lastSyncedAdded || [];
        if (added.length) syncNote = ` (+${added.length}: ${added.map((a) => a.id).join(', ')})`;
      }
      return { toast: `Обновлено${syncNote}`.slice(0, 180), view: await this.renderHome() };
    }
    if (action.op === 'ping_all') {
      if (this.healthMonitor) await this.healthMonitor.pingAll({ reason: 'manual' });
      const added = this.healthMonitor?.lastSyncedAdded || [];
      const summary = this.healthMonitor?.formatSummary?.();
      const addedText = added.length ? `+${added.length} (${added.map((a) => a.id).join(', ')}) | ` : '';
      const view = action.ret === 'models' ? await this.renderModels(action.page || 0) : await this.renderHome();
      return { toast: `${addedText}${summary || 'Пинг выполнен'}`.slice(0, 180), view };
    }
    if (action.op === 'models') {
      return { toast: 'Модели', view: await this.renderModels(action.page || 0) };
    }
    if (action.op === 'use_model') {
      const { model, thinkingLevel } = await this.selectModel(action.p, action.m);
      return { toast: `${model.provider}/${model.id} (${thinkingLevel})`, view: await this.renderModels(action.page || 0) };
    }
    if (action.op === 'use_edit') {
      const { model, thinkingLevel } = await this.selectModel(action.p, action.m);
      return { toast: `${model.provider}/${model.id} (${thinkingLevel})`, view: await this.renderModelEdit(action.p, action.m, action.page || 0) };
    }
    if (action.op === 'edit_m') {
      this._requireEditableModel(action.p, action.m);
      return { toast: action.m, view: await this.renderModelEdit(action.p, action.m, action.page || 0) };
    }
    if (action.op === 'think_menu') return { toast: 'Effort', view: this.renderThinkingMenu() };
    if (action.op === 'set_think') {
      const lvl = await this.setThinkingLevel(action.level);
      const view = action.ret === 'edit_m' && action.p && action.m
        ? await this.renderModelEdit(action.p, action.m, action.page || 0)
        : await this.renderHome();
      return { toast: `Effort: ${lvl}`, view };
    }
    if (action.op === 'enable_effort') {
      this._requireEditableModel(action.p, action.m);
      await this.upsertModel(action.p, action.m, { reasoning: true });
      const view = action.ret === 'edit_m'
        ? await this.renderModelEdit(action.p, action.m, action.page || 0)
        : await this.renderHome();
      return { toast: 'Effort включён', view };
    }
    if (action.op === 'toggle_r') {
      const m = this._requireEditableModel(action.p, action.m);
      await this.upsertModel(action.p, action.m, { reasoning: !m.reasoning });
      return { toast: `Reasoning: ${!m.reasoning ? 'вкл' : 'выкл'}`, view: await this.renderModelEdit(action.p, action.m, action.page || 0) };
    }
    if (action.op === 'cycle_m_api') {
      const m = this._requireEditableModel(action.p, action.m);
      const prov = this.readModelsJson().providers?.[action.p];
      const provApi = prov?.api || 'openai-completions';
      const curApi = m.api || provApi;
      const next = SUPPORTED_APIS[(SUPPORTED_APIS.indexOf(curApi) + 1) % SUPPORTED_APIS.length];
      const baseCandidate = m.baseUrl || prov?.baseUrl;
      const normalizedModelBase = baseCandidate ? normalizeBaseUrl(baseCandidate, next) : undefined;
      await this.upsertModel(action.p, action.m, {
        api: next,
        ...(normalizedModelBase && normalizedModelBase !== prov?.baseUrl ? { modelBaseUrl: normalizedModelBase } : {}),
      });
      return { toast: `API: ${this._shortApi(next)}`, view: await this.renderModelEdit(action.p, action.m, action.page || 0) };
    }
    if (action.op === 'ctx_menu') return { toast: 'Контекст', view: this.renderContextMenu(getStats()) };
    if (action.op === 'ctx_toggle_auto') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ autoCompactEnabled: !cur.autoCompactEnabled });
      return { toast: `Компакт: ${next.autoCompactEnabled ? 'вкл' : 'выкл'}`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_toggle_mode') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ compactMode: cur.compactMode === 'llm' ? 'trim' : 'llm' });
      return { toast: `Режим: ${next.compactMode === 'llm' ? 'LLM' : 'обрезка'}`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_cycle_tokens') {
      const cur = this.getSessionSettings();
      const nextVal = this._cycleValue([16000, 32000, 48000, 64000, 128000, 0], cur.maxContextTokens);
      const next = this.updateSessionSettings({ maxContextTokens: nextVal });
      const lbl = next.maxContextTokens === 0 ? 'авто' : this._formatTokens(next.maxContextTokens);
      return { toast: `Лимит: ${lbl}`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_set_tokens') {
      const next = this.updateSessionSettings({ maxContextTokens: action.tokens });
      const lbl = next.maxContextTokens === 0 ? 'авто' : this._formatTokens(next.maxContextTokens);
      return { toast: `Лимит: ${lbl}`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_cycle_turns') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ maxTurns: this._cycleValue([12, 20, 24, 36, 50, 0], cur.maxTurns) });
      return { toast: `Ходы: ${next.maxTurns === 0 ? '∞' : next.maxTurns}`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_cycle_thresh') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ compactThresholdPct: this._cycleValue([70, 80, 85, 90], cur.compactThresholdPct) });
      return { toast: `Порог: ${next.compactThresholdPct}%`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_cycle_keep') {
      const cur = this.getSessionSettings();
      const candidates = cur.maxTurns > 0 ? [4, 6, 8, 12].filter((v) => v <= cur.maxTurns) : [4, 6, 8, 12];
      const next = this.updateSessionSettings({ compactKeepTurns: this._cycleValue(candidates.length ? candidates : [1], cur.compactKeepTurns) });
      return { toast: `Оставлять: ${next.compactKeepTurns}`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_cycle_idle') {
      const cur = this.getSessionSettings();
      const next = this.updateSessionSettings({ idleResetMinutes: this._cycleValue([30, 60, 120, 240, 0], cur.idleResetMinutes) });
      return { toast: `Простой: ${next.idleResetMinutes === 0 ? 'выкл' : `${next.idleResetMinutes}м`}`, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_compact') {
      const res = await hooks?.compactSession?.();
      let toast = 'Сжатие недоступно';
      if (res && typeof res === 'object') {
        toast = res.compacted
          ? `Сжато: ${res.beforeTokens} -> ${res.afterTokens} ток`
          : 'Сжимать пока нечего';
      }
      return { toast, view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'ctx_reset') {
      await hooks?.resetSession?.();
      return { toast: 'Сессия сброшена', view: this.renderContextMenu(getStats()) };
    }
    if (action.op === 'access_menu') {
      return { toast: 'Доступ', view: this.renderAccessMenu(action.page || 0) };
    }
    if (action.op === 'access_add_pick') {
      return { toast: 'Выбор уровня', view: this.renderAccessLevelPick() };
    }
    if (action.op === 'access_edit') {
      return { toast: `ID ${action.id}`, view: this.renderAccessEdit(action.id, action.page || 0) };
    }
    if (action.op === 'access_set') {
      if (Number(action.id) === Number(userId) && Number(action.level) > 1) {
        throw new Error('Нельзя понизить собственный доступ L1.');
      }
      const res = this.setAccessLevel(action.id, action.level);
      return { toast: `${res.id} → L${res.level}`, view: this.renderAccessEdit(res.id, action.page || 0) };
    }
    if (action.op === 'access_del') {
      if (Number(action.id) === Number(userId)) {
        throw new Error('Нельзя снять собственный доступ L1.');
      }
      this.removeAccessEntry(action.id);
      return { toast: `Доступ снят (${action.id})`, view: this.renderAccessMenu(action.page || 0) };
    }
    if (action.op === 'cancel_input') {
      this.pendingInputs.delete(key);
      if (action.ret === 'ctx') return { toast: 'Отменено', view: this.renderContextMenu(getStats()) };
      if (action.ret === 'access') return { toast: 'Отменено', view: this.renderAccessMenu(0) };
      if (action.ret === 'edit_m' && action.p && action.m) {
        return { toast: 'Отменено', view: await this.renderModelEdit(action.p, action.m, action.page || 0) };
      }
      return { toast: 'Отменено', view: await this.renderHome() };
    }
    if (action.op === 'ask') {
      if (!ALLOWED_ASK_FIELDS.has(action.field)) {
        throw new Error('Регистрация и правка провайдеров через бота отключена.');
      }
      if (action.field === 'm_ctx' || action.field === 'm_max' || action.field === 'm_name') {
        this._requireEditableModel(action.p, action.m);
      }
      const promptMessageId = Number.isSafeInteger(hooks?.promptMessageId) ? hooks.promptMessageId : null;
      this.pendingInputs.set(key, { ...action, promptMessageId, expires: Date.now() + 300000 });
      const lvlName = ACCESS_LEVEL_NAMES[action.level] || '';
      const prompts = {
        m_ctx: `✏ Ctx для ${action.p}/${action.m}\nЧисло 4096..2000000 (напр. 128k):`,
        m_max: `✏ MaxOut для ${action.p}/${action.m}\nЧисло 128..65536 (напр. 16k):`,
        m_name: `✏ Имя для ${action.p}/${action.m}:`,
        ctx_tokens: '✏ Лимит контекста (2000..500000, напр. 48k или «авто»):',
        ctx_turns: '✏ Макс. ходов (2..100 или 0 / «безлимит»):',
        ctx_idle: '✏ Простой в минутах (0..1440, 0 — выкл):',
        add_access: `➕ Новый ID → L${action.level} (${lvlName})\nОтправьте Telegram ID (можно через запятую${action.level === 2 ? '; каналы/чаты < 0' : ''}):`,
      };
      const ret = action.field.startsWith('ctx_')
        ? 'ctx'
        : action.field === 'add_access'
          ? 'access'
          : action.field.startsWith('m_')
            ? 'edit_m'
            : 'home';
      const cancelMeta = ret === 'edit_m' ? { p: action.p, m: action.m, page: action.page || 0 } : {};
      return {
        toast: 'Жду ввод',
        view: {
          text: prompts[action.field] || 'Отправьте значение:',
          reply_markup: {
            inline_keyboard: [[
              { text: 'Отмена', callback_data: this._tok({ op: 'cancel_input', ret, ...cancelMeta }) },
              { text: '✖', callback_data: this._tok({ op: 'close' }) },
            ]],
          },
        },
      };
    }
    throw new Error('Действие недоступно.');
  }

  hasPendingInput(chatId, userId) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingInputs.get(key);
    if (!entry) return false;
    if (entry.expires <= Date.now()) { this.pendingInputs.delete(key); return false; }
    return true;
  }

  isPendingSensitive(chatId, userId) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingInputs.get(key);
    if (!entry) return false;
    if (entry.expires <= Date.now()) { this.pendingInputs.delete(key); return false; }
    return SENSITIVE_PENDING_FIELDS.has(entry.field);
  }

  async consumePendingInput(chatId, userId, text, hooks = {}) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingInputs.get(key);
    if (!entry || entry.expires <= Date.now()) { this.pendingInputs.delete(key); return null; }
    const val = String(text || '').trim();
    const getStats = () => hooks?.getSessionStats?.() ?? null;
    const finish = (result) => {
      if (this.pendingInputs.get(key) === entry) this.pendingInputs.delete(key);
      return { ...result, sensitive: false, promptMessageId: entry.promptMessageId ?? null };
    };
    if (!ALLOWED_ASK_FIELDS.has(entry.field)) {
      this.pendingInputs.delete(key);
      throw new Error('Регистрация и правка провайдеров через бота отключена.');
    }
    if (entry.field === 'm_ctx') {
      this._requireEditableModel(entry.p, entry.m);
      const parsed = parseCompactInt(val);
      await this.upsertModel(entry.p, entry.m, { contextWindow: parsed });
      return finish({ view: await this.renderModelEdit(entry.p, entry.m, entry.page || 0), summary: `Ctx: ${this._formatCompactTokens(parsed)}` });
    }
    if (entry.field === 'm_max') {
      this._requireEditableModel(entry.p, entry.m);
      const parsed = parseCompactInt(val);
      await this.upsertModel(entry.p, entry.m, { maxTokens: parsed });
      return finish({ view: await this.renderModelEdit(entry.p, entry.m, entry.page || 0), summary: `Out: ${this._formatCompactTokens(parsed)}` });
    }
    if (entry.field === 'm_name') {
      this._requireEditableModel(entry.p, entry.m);
      if (!val || val.length > 80) throw new Error('Имя модели: от 1 до 80 символов.');
      await this.upsertModel(entry.p, entry.m, { name: val });
      return finish({ view: await this.renderModelEdit(entry.p, entry.m, entry.page || 0), summary: `Имя: ${val}` });
    }
    if (entry.field === 'add_access') {
      const level = Number(entry.level);
      if (![1, 2, 3].includes(level)) throw new Error('Выберите уровень доступа (1, 2 или 3).');
      const rawTokens = [...new Set(val.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))];
      if (!rawTokens.length || rawTokens.length > 20) {
        throw new Error('Укажите от 1 до 20 числовых Telegram ID.');
      }
      const parsedIds = rawTokens.map((tok) => {
        if (!/^-?\d+$/.test(tok)) throw new Error(`Некорректный ID: ${tok}`);
        const id = Number(tok);
        if (!Number.isSafeInteger(id) || id === 0) throw new Error(`Некорректный ID: ${tok}`);
        if (id < 0 && level !== 2) {
          throw new Error('Уровни 1 и 3 — только для User ID (> 0). Отрицательный ID канала/чата доступен для уровня 2.');
        }
        if (id === Number(userId) && level > 1) {
          throw new Error('Нельзя понизить собственный доступ L1.');
        }
        const envLevel = this._getEnvAccessLevel(id);
        if (level > envLevel) {
          throw new Error(`ID ${id} уже имеет L${envLevel} в .env — понизить можно только в .env.`);
        }
        return id;
      });
      for (const id of parsedIds) this.setAccessLevel(id, level);
      const lvlName = ACCESS_LEVEL_NAMES[level];
      const summary = parsedIds.length === 1
        ? `ID ${parsedIds[0]} → L${level} (${lvlName})`
        : `Добавлено ID (${parsedIds.length}) → L${level} (${lvlName})`;
      return finish({ view: this.renderAccessMenu(0), summary });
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
        view: this.renderContextMenu(getStats()),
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
        view: this.renderContextMenu(getStats()),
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
        view: this.renderContextMenu(getStats()),
        summary: `Простой: ${updated.idleResetMinutes === 0 ? 'выкл' : `${updated.idleResetMinutes}м`}`,
      });
    }
    return null;
  }
}
