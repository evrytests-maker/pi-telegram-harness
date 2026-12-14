import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, chmodSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { formatCategoryRu, formatDateRu, formatDurationRu, formatSourceRu, sliceUtf16Safe, isChatTelegramAdmin } from './util.js';
import { redactSecrets } from './stream.js';

export const ERROR_CATEGORIES = Object.freeze({
  missed: 'Бот не вышел вовремя',
  false_positive: 'Бот вышел не вовремя',
  wrong_action: 'Неверное действие / ошибка',
  other: 'Другое',
});

export const ACTION_LABELS_RU = Object.freeze({
  auto_mute: 'Автомут',
  emergency_mute: 'Экстренный мут',
  emergency_delete: 'Экстренное удаление',
  mute: 'Мут',
  delete: 'Удаление сообщения',
  warn: 'Варн',
  ban: 'Бан',
  unmute: 'Размут',
  unban: 'Разбан',
  clearwarns: 'Снятие варнов',
  ping_admin: 'Вызов админов',
  propose: 'Запрос на модерацию',
  scam_mute_delete: 'Антискам: мут + удаление',
});

const SHADOW_ACTION_PHRASES = Object.freeze({
  auto_mute: 'замутил бы',
  emergency_mute: 'выдал бы экстренный мут',
  emergency_delete: 'удалил бы сообщение',
  mute: 'замутил бы',
  delete: 'удалил бы сообщение',
  warn: 'выдал бы варн',
  ban: 'забанил бы',
  ping_admin: 'позвал бы админов',
  propose: 'предложил бы санкцию',
  scam_mute_delete: 'замутил бы, удалил бы сообщение и позвал бы админов',
});

const SAFE_REPORT_ID_RE = /^[A-Za-z0-9._-]{4,120}$/;
const REPORT_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REPORT_TOKEN_MAX_ENTRIES = 2000;
const REPORT_TOKEN_ID_RE = /^[a-f0-9]{8,16}$/;

function safeExcerpt(text, category = '', maxLen = 360) {
  if (category === 'personal_data') return '[личные данные скрыты]';
  const cleaned = redactSecrets(String(text || '')).trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function formatFilenameTimestamp(ms, tzOffsetMinutes = 180) {
  const d = new Date(ms + tzOffsetMinutes * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}_${pad(d.getUTCHours())}-${pad(d.getUTCMinutes())}-${pad(d.getUTCSeconds())}`;
}

function formatShortDateRu(ms) {
  const full = formatDateRu(ms);
  const match = /^(\d{2}\.\d{2})\.\d{4}\s+(\d{2}:\d{2})/.exec(full);
  return match ? `${match[1]} ${match[2]}` : full;
}

function clampMenuText(text, maxLen = 4000) {
  const str = String(text ?? '');
  if (str.length <= maxLen) return str;
  return `${sliceUtf16Safe(str, maxLen - 1)}…`;
}

/**
 * Manages:
 * 1. Bounded in-memory runtime/decision ring buffer for post-mortem error logs.
 * 2. Server-side Error Report files ("система ошибок": не вышел вовремя / вышел не вовремя / и т.д.).
 * 3. Persistent Bot Action Audit Log (both real 'executed' and dry-run 'shadow' actions).
 * 4. Shadow/Demo Mode ("дэшка / тест в бою") & live DM notifications for L1/L2 admins.
 */
export class BotReportManager {
  constructor({
    config = {},
    database = null,
    api = null,
    logger = null,
    reportsDir = null,
    settingsPath = null,
    maxRuntimeEventsPerChat = 250,
    maxGlobalRuntimeEvents = 1000,
    maxReportFiles = 200,
    now = Date.now,
  } = {}) {
    const isMemoryDb = config.DATABASE_PATH === ':memory:';
    const baseDataDir = isMemoryDb
      ? join(tmpdir(), `pi-reports-${process.pid}`)
      : dirname(resolve(config.DATABASE_PATH || './data/moderation.sqlite'));
    const configuredPiDir = typeof config.PI_AGENT_DIR === 'string' ? config.PI_AGENT_DIR.trim() : '';
    const configuredReportsDir = typeof reportsDir === 'string' ? reportsDir.trim() : '';
    const configuredEnvReportsDir = typeof config.ERROR_REPORTS_DIR === 'string' ? config.ERROR_REPORTS_DIR.trim() : '';
    const configuredSettingsPath = typeof settingsPath === 'string' ? settingsPath.trim() : '';
    const piDir = configuredPiDir ? resolve(configuredPiDir) : (isMemoryDb ? null : join(baseDataDir, 'pi'));
    this.config = config;
    this.database = database;
    this.api = api;
    this.logger = logger;
    this.reportsDir = resolve(
      configuredReportsDir
      || configuredEnvReportsDir
      || (isMemoryDb ? join(tmpdir(), `pi-error-reports-${process.pid}`) : join(baseDataDir, 'error-reports')),
    );
    this.settingsPath = configuredSettingsPath || (piDir ? join(piDir, 'report-settings.json') : null);
    this.maxRuntimeEventsPerChat = maxRuntimeEventsPerChat;
    this.maxGlobalRuntimeEvents = maxGlobalRuntimeEvents;
    this.maxReportFiles = maxReportFiles;
    this.now = now;

    this.chatEvents = new Map(); // chatId -> Array<event>
    this.globalEvents = [];
    this.volatileActions = [];
    this.chatTitles = new Map(); // chatId -> title
    this.tokensPath = this.settingsPath ? join(dirname(this.settingsPath), 'report-tokens.json') : null;
    this._tokensDirty = false;
    this._tokensFlushQueued = false;
    this.tokens = this._loadTokens(); // 16-hex -> payload
    this.quickErrReports = new Map(); // `${actionId}:${reporterId}` -> { reportId, filename, ts }
    this.pendingComments = new Map(); // `${chatId}:${threadId}:${userId}` -> { reportId, promptMessageId?, ... }
    this._chatAuthCache = new Map();

    this._settings = this._loadSettings();
  }

  _loadSettings() {
    const defaults = {
      shadowMode: Boolean(this.config?.SHADOW_MODE_DEFAULT),
      dmSubscribers: [],
      dmMutedAdmins: [],
    };
    if (!this.settingsPath || !existsSync(this.settingsPath)) return defaults;
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, 'utf8'));
      return {
        shadowMode: typeof parsed?.shadowMode === 'boolean' ? parsed.shadowMode : defaults.shadowMode,
        dmSubscribers: Array.isArray(parsed?.dmSubscribers)
          ? [...new Set(parsed.dmSubscribers.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
          : [],
        dmMutedAdmins: Array.isArray(parsed?.dmMutedAdmins)
          ? [...new Set(parsed.dmMutedAdmins.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))]
          : [],
      };
    } catch {
      return defaults;
    }
  }

  _saveSettings() {
    if (!this.settingsPath) return;
    try {
      mkdirSync(dirname(this.settingsPath), { recursive: true, mode: 0o700 });
      writeFileSync(this.settingsPath, `${JSON.stringify(this._settings, null, 2)}\n`, { mode: 0o600 });
      chmodSync(this.settingsPath, 0o600);
    } catch (err) {
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 180) }, 'Failed to save report-settings.json');
    }
  }

  isShadowMode() {
    return Boolean(this._settings.shadowMode);
  }

  setShadowMode(enabled) {
    this._settings.shadowMode = Boolean(enabled);
    this._saveSettings();
    return this._settings.shadowMode;
  }

  isDmSubscribed(userId) {
    return this._settings.dmSubscribers.includes(Number(userId));
  }

  /**
   * Automatically subscribes an admin the first time they interact with Tali in DM,
   * unless they explicitly opted out via toggleDmSubscription(userId, false).
   */
  registerAdminDmInteraction(userId) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    if (this._settings.dmMutedAdmins.includes(id)) return false;
    if (!this._settings.dmSubscribers.includes(id)) {
      this._settings.dmSubscribers.push(id);
      this._saveSettings();
      return true;
    }
    return false;
  }

  setDmSubscription(userId, enabled) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0) return false;
    this._settings.dmSubscribers = this._settings.dmSubscribers.filter((x) => x !== id);
    this._settings.dmMutedAdmins = this._settings.dmMutedAdmins.filter((x) => x !== id);
    if (enabled) {
      this._settings.dmSubscribers.push(id);
    } else {
      this._settings.dmMutedAdmins.push(id);
    }
    this._saveSettings();
    return Boolean(enabled);
  }

  getActiveDmRecipients() {
    const allowed = new Set();
    for (const id of this.config?.ownerIds || []) if (Number.isSafeInteger(id) && id > 0) allowed.add(id);
    for (const id of this.config?.adminIds || []) if (Number.isSafeInteger(id) && id > 0) allowed.add(id);
    return this._settings.dmSubscribers.filter((id) => allowed.has(id));
  }

  rememberChatTitle(chatId, title) {
    if (!Number.isSafeInteger(chatId) || !title) return;
    const clean = String(title).trim().slice(0, 120);
    if (!clean) return;
    this.chatTitles.set(chatId, clean);
    while (this.chatTitles.size > 200) this.chatTitles.delete(this.chatTitles.keys().next().value);
  }

  getChatTitle(chatId) {
    return this.chatTitles.get(chatId) || null;
  }

  _loadTokens() {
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
        if (!REPORT_TOKEN_ID_RE.test(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const ts = Number(entry.ts);
        if (!Number.isFinite(ts) || now - ts > REPORT_TOKEN_TTL_MS) continue;
        live.push([id, { ...entry, ts }]);
      }
      live.sort((a, b) => a[1].ts - b[1].ts);
      for (const [id, entry] of live.slice(-REPORT_TOKEN_MAX_ENTRIES)) {
        map.set(id, entry);
      }
    } catch (err) {
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 180) }, 'Failed to load persisted report tokens');
    }
    return map;
  }

  _pruneTokens(now = this.now()) {
    for (const [id, entry] of this.tokens) {
      if (!entry || !Number.isFinite(entry.ts) || now - entry.ts > REPORT_TOKEN_TTL_MS) {
        this.tokens.delete(id);
      }
    }
    while (this.tokens.size > REPORT_TOKEN_MAX_ENTRIES) {
      this.tokens.delete(this.tokens.keys().next().value);
    }
  }

  flushTokens() {
    this._persistTokensNow();
  }

  _persistTokensNow() {
    if (!this._tokensDirty || !this.tokensPath) return;
    const targetDir = dirname(this.tokensPath);
    if (!existsSync(targetDir)) {
      const parentDir = dirname(targetDir);
      if (!existsSync(parentDir)) {
        this._tokensDirty = false;
        return;
      }
      try {
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      } catch {
        this._tokensDirty = false;
        return;
      }
    }
    this._tokensDirty = false;
    const tmpPath = join(targetDir, `.report-tokens.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      this._pruneTokens();
      const tokens = {};
      for (const [id, entry] of this.tokens) tokens[id] = entry;
      writeFileSync(tmpPath, `${JSON.stringify({ tokens })}\n`, { mode: 0o600 });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, this.tokensPath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 180) }, 'Failed to persist report tokens');
    }
  }

  _scheduleTokensPersist() {
    if (!this.tokensPath) return;
    this._tokensDirty = true;
    if (this._tokensFlushQueued) return;
    this._tokensFlushQueued = true;
    queueMicrotask(() => {
      this._tokensFlushQueued = false;
      this._persistTokensNow();
    });
  }

  _tok(payload, { chatId = null, userId = null } = {}) {
    const id = randomBytes(8).toString('hex');
    const now = this.now();
    this.tokens.set(id, {
      ...payload,
      ...(Number.isSafeInteger(chatId) ? { _bindChatId: chatId } : {}),
      ...(Number.isSafeInteger(userId) ? { _bindUserId: userId } : {}),
      ts: now,
    });
    this._pruneTokens(now);
    this._scheduleTokensPersist();
    return `rep:${id}`;
  }

  resolveToken(id, { chatId = null, userId = null } = {}) {
    const key = String(id || '');
    const qeMatch = /^(?:rep:)?qe:(\d+)$/.exec(key);
    if (qeMatch) {
      return this.resolveQuickError(Number(qeMatch[1]));
    }
    const cleanId = key.startsWith('rep:') ? key.slice(4) : key;
    const entry = this.tokens.get(cleanId);
    const now = this.now();
    if (!entry || !Number.isFinite(entry.ts) || now - entry.ts > REPORT_TOKEN_TTL_MS) {
      if (entry) {
        this.tokens.delete(cleanId);
        this._scheduleTokensPersist();
      }
      return null;
    }
    if (Number.isSafeInteger(entry._bindChatId) && Number.isSafeInteger(chatId) && entry._bindChatId !== chatId) {
      return null;
    }
    if (Number.isSafeInteger(entry._bindUserId) && Number.isSafeInteger(userId) && entry._bindUserId !== userId) {
      return null;
    }
    entry.ts = now;
    this.tokens.delete(cleanId);
    this.tokens.set(cleanId, entry);
    this._scheduleTokensPersist();
    return entry;
  }

  consumeToken(id, { chatId = null, userId = null } = {}) {
    const cleanId = String(id || '').startsWith('rep:') ? String(id).slice(4) : String(id || '');
    const entry = this.resolveToken(cleanId, { chatId, userId });
    if (!entry) return null;
    this.tokens.delete(cleanId);
    this._scheduleTokensPersist();
    return entry;
  }

  getActionById(actionId) {
    const id = Number(actionId);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    if (typeof this.database?.getBotAction === 'function') {
      try {
        const row = this.database.getBotAction(id);
        if (row) return row;
      } catch { /* fall through */ }
    }
    const inMem = this.volatileActions.find((item) => item.id === id);
    if (inMem) return inMem;
    if (typeof this.database?.queryBotActions === 'function') {
      try {
        return this.database.queryBotActions({ limit: 500 }).find((item) => item.id === id) || null;
      } catch { /* ignore */ }
    }
    return null;
  }

  resolveQuickError(actionId) {
    const entry = this.getActionById(actionId);
    if (!entry) return null;
    const isShadow = entry.mode === 'shadow';
    const actionName = ACTION_LABELS_RU[entry.action] || entry.action;
    const threadId = Number.isSafeInteger(entry.threadId)
      ? entry.threadId
      : (Number.isSafeInteger(entry.details?.threadId) ? entry.details.threadId : 0);
    return {
      op: 'quick_err',
      category: 'false_positive',
      chatId: entry.chatId,
      threadId,
      messageId: entry.messageId,
      actionId: entry.id,
      actionEntry: entry,
      note: `${isShadow ? '[ТЕСТ] ' : ''}${actionName} (${formatCategoryRu(entry.category)}) по сообщ. #${entry.messageId ?? '?'}`,
    };
  }

  getQuickErrorReport(actionId, reporterId) {
    if (!Number.isSafeInteger(actionId) || !Number.isSafeInteger(reporterId)) return null;
    const key = `${actionId}:${reporterId}`;
    const existing = this.quickErrReports.get(key);
    if (!existing) return null;
    if (this.now() - existing.ts > 86400000) {
      this.quickErrReports.delete(key);
      return null;
    }
    return existing;
  }

  claimQuickErrorReport(actionId, reporterId, placeholder = { pending: true }) {
    if (!Number.isSafeInteger(actionId) || !Number.isSafeInteger(reporterId)) return true;
    const existing = this.getQuickErrorReport(actionId, reporterId);
    if (existing) return false;
    const key = `${actionId}:${reporterId}`;
    this.quickErrReports.set(key, { ...placeholder, ts: this.now() });
    while (this.quickErrReports.size > 500) this.quickErrReports.delete(this.quickErrReports.keys().next().value);
    return true;
  }

  completeQuickErrorReport(actionId, reporterId, saved) {
    if (!Number.isSafeInteger(actionId) || !Number.isSafeInteger(reporterId)) return;
    const key = `${actionId}:${reporterId}`;
    if (!saved) {
      this.quickErrReports.delete(key);
      return;
    }
    this.quickErrReports.set(key, { reportId: saved.reportId, filename: saved.filename, ts: this.now() });
    while (this.quickErrReports.size > 500) this.quickErrReports.delete(this.quickErrReports.keys().next().value);
  }

  // --- Runtime event ring buffer for server error-report log dumps ---

  recordRuntimeEvent(event) {
    if (!event || typeof event !== 'object') return;
    const ts = Number.isFinite(event.ts) ? event.ts : this.now();
    const clean = {
      ts,
      time: formatDateRu(ts),
      type: String(event.type || 'event').slice(0, 64),
      ...(Number.isSafeInteger(event.chatId) ? { chatId: event.chatId } : {}),
      ...(Number.isSafeInteger(event.threadId) && event.threadId ? { threadId: event.threadId } : {}),
      ...(Number.isSafeInteger(event.messageId) ? { messageId: event.messageId } : {}),
      ...(Number.isSafeInteger(event.userId) ? { userId: event.userId } : {}),
      ...(event.username ? { username: String(event.username).slice(0, 32) } : {}),
      ...(event.summary ? { summary: redactSecrets(String(event.summary)).slice(0, 400) } : {}),
      ...(event.details && typeof event.details === 'object' ? { details: this._sanitizeObject(event.details) } : {}),
    };
    this.globalEvents.push(clean);
    if (this.globalEvents.length > this.maxGlobalRuntimeEvents) {
      this.globalEvents.splice(0, this.globalEvents.length - this.maxGlobalRuntimeEvents);
    }
    if (Number.isSafeInteger(clean.chatId)) {
      let list = this.chatEvents.get(clean.chatId);
      if (!list) {
        list = [];
        this.chatEvents.set(clean.chatId, list);
        while (this.chatEvents.size > 100) this.chatEvents.delete(this.chatEvents.keys().next().value);
      }
      list.push(clean);
      if (list.length > this.maxRuntimeEventsPerChat) {
        list.splice(0, list.length - this.maxRuntimeEventsPerChat);
      }
    }
  }

  _sanitizeObject(obj, depth = 0) {
    if (depth > 3 || obj === null || obj === undefined) return obj;
    if (typeof obj === 'string') return redactSecrets(obj).slice(0, 300);
    if (typeof obj === 'number' || typeof obj === 'boolean') return obj;
    if (Array.isArray(obj)) return obj.slice(0, 20).map((item) => this._sanitizeObject(item, depth + 1));
    if (typeof obj === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(obj).slice(0, 24)) {
        if (/token|key|password|secret|authorization/i.test(k)) continue;
        out[k] = this._sanitizeObject(v, depth + 1);
      }
      return out;
    }
    return String(obj).slice(0, 120);
  }

  getRecentRuntimeEvents(chatId = null, limit = 100) {
    const cap = Math.max(1, Math.min(Number(limit) || 100, 300));
    const source = Number.isSafeInteger(chatId) ? (this.chatEvents.get(chatId) || []) : this.globalEvents;
    return source.slice(-cap);
  }

  // --- Action Audit Log & Live DM Feed ---

  recordAction({
    chatId,
    chatTitle = null,
    threadId = 0,
    messageId = null,
    targetUserId = null,
    targetUsername = null,
    targetName = null,
    actorId = 0,
    mode = 'executed',
    source = 'algorithm',
    action = 'review',
    category = 'review',
    reason = '',
    seconds = null,
    deleted = false,
    messageText = '',
    details = null,
    notifyDm = true,
  } = {}) {
    const createdAt = this.now();
    const resolvedTitle = chatTitle || this.getChatTitle(chatId) || null;
    const resolvedThreadId = Number.isSafeInteger(threadId) && threadId > 0 ? threadId : 0;
    const excerpt = safeExcerpt(messageText, category, 360);
    const sanitizedDetails = details && typeof details === 'object' ? this._sanitizeObject(details) : null;
    const persistedDetails = resolvedThreadId
      ? { ...(sanitizedDetails || {}), threadId: resolvedThreadId }
      : sanitizedDetails;
    const record = {
      chatId: Number.isSafeInteger(chatId) ? chatId : 0,
      chatTitle: resolvedTitle,
      threadId: resolvedThreadId,
      messageId: Number.isSafeInteger(messageId) ? messageId : null,
      targetUserId: Number.isSafeInteger(targetUserId) ? targetUserId : null,
      targetUsername: targetUsername ? String(targetUsername).replace(/^@/, '').slice(0, 32) : null,
      targetName: targetName ? String(targetName).trim().slice(0, 100) : null,
      actorId: Number.isSafeInteger(actorId) ? actorId : 0,
      mode: mode === 'shadow' ? 'shadow' : 'executed',
      source: String(source || 'algorithm').slice(0, 40),
      action: String(action || 'review').slice(0, 40),
      category: String(category || 'review').slice(0, 40),
      reason: redactSecrets(String(reason || '')).slice(0, 500),
      seconds: Number.isSafeInteger(seconds) ? seconds : null,
      deleted: Boolean(deleted),
      messageExcerpt: excerpt,
      details: persistedDetails,
      createdAt,
    };

    let id = null;
    try {
      if (typeof this.database?.recordBotAction === 'function') {
        id = this.database.recordBotAction(record);
      }
    } catch (err) {
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 180) }, 'Failed to persist bot action');
    }
    const saved = { id, ...record };
    this.volatileActions.push(saved);
    if (this.volatileActions.length > 500) this.volatileActions.shift();

    this.recordRuntimeEvent({
      ts: createdAt,
      type: `action:${record.mode}:${record.action}`,
      chatId: record.chatId,
      threadId: record.threadId,
      messageId: record.messageId,
      userId: record.targetUserId,
      summary: `[${record.mode}] ${record.action} (${record.category})${record.seconds ? ` ${record.seconds}s` : ''}${record.deleted ? ' +delete' : ''}: ${record.reason}`,
      details: record.details,
    });

    if (notifyDm && record.chatId < 0) {
      this.notifyAdminsDm(saved).catch(() => {});
    }
    return saved;
  }

  formatDmActionCard(entry) {
    const isShadow = entry.mode === 'shadow';
    const chatLabel = entry.chatTitle ? `«${entry.chatTitle}» (${entry.chatId})` : `ID ${entry.chatId}`;
    const actionName = ACTION_LABELS_RU[entry.action] || entry.action;
    const categoryRu = formatCategoryRu(entry.category);
    const sourceRu = formatSourceRu(entry.source);
    const threadId = Number.isSafeInteger(entry.threadId) && entry.threadId > 0
      ? entry.threadId
      : (Number.isSafeInteger(entry.details?.threadId) && entry.details.threadId > 0 ? entry.details.threadId : 0);
    const dur = entry.seconds ? ` на ${formatDurationRu(entry.seconds)}` : '';
    const delSuffix = entry.deleted && !['delete', 'emergency_delete', 'scam_mute_delete'].includes(entry.action)
      ? ' + удаление сообщения'
      : '';
    const userLabel = entry.targetUserId
      ? `${entry.targetName || `Пользователь ${entry.targetUserId}`}${entry.targetUsername ? ` (@${entry.targetUsername})` : ''} [ID: ${entry.targetUserId}]`
      : 'не указан';

    const lines = [];
    if (isShadow) {
      const shadowVerb = SHADOW_ACTION_PHRASES[entry.action] || `выполнил бы ${actionName}`;
      lines.push(`🧪 [ТЕСТ / ДЭШКА] Чат ${chatLabel}`);
      lines.push(`Что сделал бы бот: ${shadowVerb}${dur}${delSuffix}`);
    } else {
      lines.push(`🛡 Действие бота · Чат ${chatLabel}`);
      lines.push(`Выполнено: ${actionName}${dur}${delSuffix}`);
    }
    lines.push(`Категория: ${categoryRu} · Источник: ${sourceRu}`);
    lines.push(`Участник: ${userLabel}`);
    if (entry.messageId) {
      lines.push(`Сообщение: #${entry.messageId}${threadId ? ` (топик #${threadId})` : ''}`);
    } else if (threadId) {
      lines.push(`Топик: #${threadId}`);
    }
    if (entry.messageExcerpt) lines.push(`Текст: «${entry.messageExcerpt}»`);
    if (entry.reason) lines.push(`Причина: ${entry.reason}`);
    if (Array.isArray(entry.details?.mutedUserIds) && entry.details.mutedUserIds.length) {
      lines.push(`Затронутые ID: ${entry.details.mutedUserIds.join(', ')}`);
    }
    lines.push(`Время: ${formatDateRu(entry.createdAt)}`);

    const callbackData = Number.isSafeInteger(entry.id) && entry.id > 0
      ? `rep:qe:${entry.id}`
      : this._tok({
        op: 'quick_err',
        category: 'false_positive',
        chatId: entry.chatId,
        threadId,
        messageId: entry.messageId,
        actionId: entry.id,
        note: `${isShadow ? '[ТЕСТ] ' : ''}${actionName} (${categoryRu}) по сообщ. #${entry.messageId ?? '?'}`,
      });

    const keyboard = [[
      {
        text: '⚡ Вышел не вовремя (сохранить лог)',
        callback_data: callbackData,
      },
    ]];
    return { text: clampMenuText(lines.join('\n'), 4000), reply_markup: { inline_keyboard: keyboard } };
  }

  async notifyAdminsDm(entry) {
    if (!this.api || typeof this.api.sendMessage !== 'function') return 0;
    const recipients = this.getActiveDmRecipients();
    if (!recipients.length) return 0;
    const card = this.formatDmActionCard(entry);
    let sentCount = 0;
    for (const adminId of recipients) {
      if (!this.config?.ownerIds?.has(adminId) && Number.isSafeInteger(entry?.chatId) && entry.chatId < 0) {
        if (!(await isChatTelegramAdmin(this.api, this._chatAuthCache, entry.chatId, adminId, { now: this.now }))) {
          continue;
        }
      }
      try {
        await this.api.sendMessage(adminId, card.text, {
          reply_markup: card.reply_markup,
          link_preview_options: { is_disabled: true },
        });
        sentCount++;
      } catch {
        // Admin may not have started a private chat with the bot or blocked it.
      }
    }
    return sentCount;
  }

  queryActions({ chatId = null, allowedChatIds = null, mode = null, action = null, sinceMs = null, limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 50, 500));
    const hasAllowSet = allowedChatIds instanceof Set;
    if (hasAllowSet && (allowedChatIds.size === 0 || (Number.isSafeInteger(chatId) && !allowedChatIds.has(chatId)))) {
      return [];
    }
    if (typeof this.database?.queryBotActions === 'function') {
      try {
        const dbLimit = (hasAllowSet && !Number.isSafeInteger(chatId)) ? Math.min(500, Math.max(cap * 4, 200)) : cap;
        const rows = this.database.queryBotActions({ chatId, mode, action, sinceMs, limit: dbLimit });
        return (hasAllowSet && !Number.isSafeInteger(chatId))
          ? rows.filter((row) => allowedChatIds.has(row.chatId)).slice(0, cap)
          : rows;
      } catch { /* fall through to volatile */ }
    }
    return [...this.volatileActions]
      .reverse()
      .filter((row) => {
        if (Number.isSafeInteger(chatId) && row.chatId !== chatId) return false;
        if (hasAllowSet && !allowedChatIds.has(row.chatId)) return false;
        if (mode && row.mode !== mode) return false;
        if (action && row.action !== action) return false;
        if (Number.isFinite(sinceMs) && row.createdAt < sinceMs) return false;
        return true;
      })
      .slice(0, cap);
  }

  getActionSummary({ chatId = null, allowedChatIds = null, hours = 24, mode = null, limit = 30 } = {}) {
    const now = this.now();
    const sinceMs = hours && hours > 0 ? now - hours * 3600000 : null;
    const cap = Math.max(limit, 200);
    const probeLimit = cap < 500 ? cap + 1 : cap;
    const queried = this.queryActions({ chatId, allowedChatIds, mode, sinceMs, limit: probeLimit });
    const truncated = cap < 500 ? queried.length > cap : queried.length >= 500;
    const actions = queried.slice(0, cap);
    const byAction = {};
    const byCategory = {};
    const byMode = { executed: 0, shadow: 0 };
    const chats = new Set();
    for (const item of actions) {
      byAction[item.action] = (byAction[item.action] || 0) + 1;
      byCategory[item.category] = (byCategory[item.category] || 0) + 1;
      byMode[item.mode] = (byMode[item.mode] || 0) + 1;
      if (item.chatId) chats.add(item.chatId);
    }
    return {
      generatedAt: now,
      hours: hours || 0,
      chatId,
      mode: mode || 'all',
      shadowModeActive: this.isShadowMode(),
      total: actions.length,
      truncated,
      cap,
      byMode,
      byAction,
      byCategory,
      chatCount: chats.size,
      recent: actions.slice(0, limit),
    };
  }

  formatReportText({ chatId = null, allowedChatIds = null, hours = 24, mode = null, limit = 15, full = false } = {}) {
    const summary = this.getActionSummary({ chatId, allowedChatIds, hours, mode, limit: full ? 500 : limit });
    const periodLabel = hours && hours > 0 ? `за последние ${hours} ч` : 'за всё время';
    const modeLabel = mode === 'shadow' ? 'только тест (дэшка)' : mode === 'executed' ? 'только боевые' : 'все режимы';
    const totalLabel = summary.truncated
      ? `${summary.cap}+ (показаны последние ${summary.cap})`
      : String(summary.total);
    const lines = [
      `📊 Отчёт по действиям Тали (${periodLabel}, ${modeLabel})`,
      `Режим бота сейчас: ${summary.shadowModeActive ? '🧪 ТЕСТОВЫЙ (дэшка — без санкций в чате)' : '🛡 БОЕВОЙ'}`,
      `Всего записей: ${totalLabel} (боевых: ${summary.byMode.executed}, тест/дэшка: ${summary.byMode.shadow})`,
    ];
    if (Object.keys(summary.byAction).length) {
      const breakdown = Object.entries(summary.byAction)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${ACTION_LABELS_RU[k] || k}: ${v}`)
        .join(' · ');
      lines.push(`По действиям: ${breakdown}`);
    }
    if (Object.keys(summary.byCategory).length) {
      const catBreakdown = Object.entries(summary.byCategory)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => `${formatCategoryRu(k)}: ${v}`)
        .join(' · ');
      lines.push(`По категориям: ${catBreakdown}`);
    }
    if (!summary.recent.length) {
      lines.push('', 'За выбранный период действий пока не зафиксировано.');
      return lines.join('\n');
    }
    lines.push('', full ? '=== ПОДРОБНЫЙ ЖУРНАЛ ===' : 'Последние действия:');
    for (const item of summary.recent) {
      const tag = item.mode === 'shadow' ? '🧪 ТЕСТ' : '🛡';
      const actLabel = ACTION_LABELS_RU[item.action] || item.action;
      const catLabel = formatCategoryRu(item.category);
      const srcLabel = formatSourceRu(item.source);
      const dur = item.seconds ? ` (${formatDurationRu(item.seconds)})` : '';
      const del = item.deleted ? ' [удалено]' : '';
      const chatStr = item.chatTitle ? `${item.chatTitle} (${item.chatId})` : `${item.chatId}`;
      const userStr = item.targetUserId
        ? `${item.targetUsername ? `@${item.targetUsername}` : (item.targetName || 'user')} (${item.targetUserId})`
        : '—';
      if (full) {
        lines.push(
          `#${item.id ?? '-'} [${formatDateRu(item.createdAt)}] ${tag} | ${actLabel}${dur}${del} | категория: ${catLabel} | источник: ${srcLabel}`,
          `  Чат: ${chatStr} | Цель: ${userStr} | Сообщ: #${item.messageId ?? '—'} | Актор: ${item.actorId || 'бот'}`,
          ...(item.reason ? [`  Причина: ${item.reason}`] : []),
          ...(item.messageExcerpt ? [`  Текст: ${item.messageExcerpt}`] : []),
          ...(item.details ? [`  Детали: ${JSON.stringify(item.details)}`] : []),
        );
      } else {
        const excerptPart = item.messageExcerpt ? ` · «${item.messageExcerpt.slice(0, 70)}»` : '';
        lines.push(`• [${formatDateRu(item.createdAt)}] ${tag} ${actLabel}${dur}${del} (${catLabel}) → ${userStr}${excerptPart}`);
      }
    }
    return lines.join('\n');
  }

  // --- Server-Side Error Report Files ("Система ошибок") ---

  saveErrorReport({
    chatId,
    chatTitle = null,
    threadId = 0,
    reporterId,
    reporterUsername = null,
    reporterName = null,
    category = 'other',
    comment = '',
    targetMessage = null,
    actionId = null,
    actionEntry = null,
    detectorSnapshot = null,
    contextMessages = [],
    recentActions = null,
    runtimeEvents = null,
    activeModel = '',
    thinkingLevel = '',
    chatTemperature = null,
    queueInfo = null,
  } = {}) {
    const now = this.now();
    const safeCat = Object.hasOwn(ERROR_CATEGORIES, category) ? category : 'other';
    const catLabel = ERROR_CATEGORIES[safeCat];
    const suffix = randomBytes(3).toString('hex');
    const reportId = `${formatFilenameTimestamp(now)}_${safeCat}_${suffix}`;
    const filename = `${reportId}.log`;
    const filePath = join(this.reportsDir, filename);

    mkdirSync(this.reportsDir, { recursive: true, mode: 0o700 });

    const resolvedTitle = chatTitle || this.getChatTitle(chatId) || '—';
    const events = runtimeEvents || this.getRecentRuntimeEvents(chatId < 0 ? chatId : null, 120);
    const actions = recentActions || this.queryActions({ chatId: chatId < 0 ? chatId : null, limit: 25 });
    const safeComment = redactSecrets(String(comment || '')).trim();

    // Fall back to action audit record if targetMessage was deleted from volatile ChatContext.
    let resolvedTarget = targetMessage;
    const linkedAction = actionEntry || (Number.isSafeInteger(actionId) ? this.getActionById(actionId) : null);
    if (!resolvedTarget && linkedAction) {
      resolvedTarget = {
        messageId: linkedAction.messageId,
        userId: linkedAction.targetUserId,
        username: linkedAction.targetUsername,
        name: linkedAction.targetName,
        timestamp: linkedAction.createdAt,
        text: linkedAction.category === 'personal_data' ? '[личные данные скрыты]' : (linkedAction.messageExcerpt || ''),
        category: linkedAction.category,
        fromActionAudit: true,
      };
    }

    // Collect message IDs known to contain personal_data / potential_doxxing so .log files never leak raw PII.
    const sensitiveMsgIds = new Set();
    const markIfDox = (msgId) => { if (Number.isSafeInteger(msgId) && msgId > 0) sensitiveMsgIds.add(msgId); };
    if (linkedAction?.category === 'personal_data') markIfDox(linkedAction.messageId);
    for (const a of actions) {
      if (a?.category === 'personal_data') {
        markIfDox(a.messageId);
        for (const eid of a.details?.evidenceMessageIds || []) markIfDox(eid);
      }
    }
    for (const m of detectorSnapshot?.marks || []) {
      if (m?.rule === 'potential_doxxing') {
        for (const eid of m.evidenceMessageIds || []) markIfDox(eid);
      }
    }
    for (const ev of events) {
      if (/personal_data|potential_doxxing/i.test(String(ev?.summary || ''))) markIfDox(ev.messageId);
    }
    const isSensitiveTarget = Boolean(
      resolvedTarget && (
        resolvedTarget.category === 'personal_data'
        || sensitiveMsgIds.has(resolvedTarget.messageId)
      ),
    );

    const lines = [
      '========================================================================',
      `TALI BOT ERROR REPORT · ${reportId}`,
      '========================================================================',
      `Время (МСК):    ${formatDateRu(now)}`,
      `Время (ISO):    ${new Date(now).toISOString()}`,
      `Тип ошибки:     ${catLabel} (${safeCat})`,
      `Администратор:  ${reporterName || '—'}${reporterUsername ? ` (@${reporterUsername})` : ''} [ID: ${reporterId ?? '—'}]`,
      `Чат:            ${resolvedTitle} [chatId=${chatId ?? '—'}, threadId=${threadId || 0}]`,
      `Режим бота:     ${this.isShadowMode() ? 'SHADOW / ДЭШКА (тест)' : 'PRODUCTION (боевой)'}`,
      `Модель / Effort:${activeModel ? ` ${activeModel}` : ' —'}${thinkingLevel ? ` (${thinkingLevel})` : ''}`,
      ...(queueInfo ? [`Очередь / Рой:  ${JSON.stringify(this._sanitizeObject(queueInfo))}`] : []),
      ...(chatTemperature ? [`Напряжение:     ${JSON.stringify(this._sanitizeObject(chatTemperature))}`] : []),
      `Комментарий:    ${safeComment || '(не указан)'}`,
      '',
    ];

    if (resolvedTarget) {
      const targetText = isSensitiveTarget
        ? '[личные данные скрыты]'
        : (redactSecrets(String(resolvedTarget.text || '')).slice(0, 2000) || '(пусто / медиа)');
      const safeMedia = resolvedTarget.media
        ? (isSensitiveTarget ? { kind: resolvedTarget.media.kind || 'media', ocrText: '[личные данные скрыты]' } : this._sanitizeObject(resolvedTarget.media))
        : null;
      lines.push(
        `--- ЦЕЛЕВОЕ СООБЩЕНИЕ${resolvedTarget.fromActionAudit ? ' (из журнала действий)' : ''} ---`,
        `Message ID: ${resolvedTarget.messageId ?? '—'} | Author: ${resolvedTarget.name || '—'}${resolvedTarget.username ? ` (@${resolvedTarget.username})` : ''} [ID: ${resolvedTarget.userId ?? '—'}]`,
        `Timestamp:  ${resolvedTarget.timestamp ? formatDateRu(resolvedTarget.timestamp) : '—'}`,
        `Text:       ${targetText}`,
        ...(safeMedia ? [`Media:      ${JSON.stringify(safeMedia)}`] : []),
        '',
      );
    }

    if (detectorSnapshot) {
      lines.push(
        '--- СНИМОК ДЕТЕКТОРА (SNAPSHOT) ---',
        JSON.stringify(this._sanitizeObject(detectorSnapshot), null, 2),
        '',
      );
    }

    lines.push(`--- КОНТЕКСТ ЧАТА (${contextMessages.length} сообщ.) ---`);
    if (!contextMessages.length) {
      lines.push('(нет сохранённых сообщений в оперативном контексте)');
    } else {
      for (const m of contextMessages.slice(-30)) {
        const who = `${m.name || 'user'}${m.username ? ` (@${m.username})` : ''} [${m.userId}]`;
        const replyTag = m.replyToMessageId ? ` -> reply #${m.replyToMessageId}` : '';
        const txt = (m.category === 'personal_data' || sensitiveMsgIds.has(m.messageId))
          ? '[личные данные скрыты]'
          : (redactSecrets(String(m.text || '')).slice(0, 500) || (m.media ? `[${m.media.kind}]` : ''));
        lines.push(`[${formatDateRu(m.timestamp)}] #${m.messageId} ${who}${replyTag}: ${txt}`);
      }
    }
    lines.push('');

    lines.push(`--- ПОСЛЕДНИЕ ДЕЙСТВИЯ БОТА (${actions.length}) ---`);
    if (!actions.length) {
      lines.push('(действий нет)');
    } else {
      for (const a of actions) {
        const excerptStr = a.category === 'personal_data'
          ? ' | "[личные данные скрыты]"'
          : (a.messageExcerpt ? ` | "${a.messageExcerpt}"` : '');
        lines.push(
          `[${formatDateRu(a.createdAt)}] [${a.mode}] ${a.action} (${a.category}/${a.source}) chat=${a.chatId} msg=#${a.messageId ?? '-'} target=${a.targetUserId ?? '-'} dur=${a.seconds ?? '-'} del=${a.deleted} :: ${a.reason}${excerptStr}`,
        );
      }
    }
    lines.push('');

    lines.push(`--- ЖУРНАЛ СОБЫТИЙ И РЕШЕНИЙ ДЕТЕКТОРА (${events.length}) ---`);
    if (!events.length) {
      lines.push('(событий в буфере нет)');
    } else {
      for (const ev of events) {
        const det = ev.details ? ` | ${JSON.stringify(ev.details)}` : '';
        lines.push(`[${ev.time}] [${ev.type}] msg=#${ev.messageId ?? '-'} user=${ev.userId ?? '-'} ${ev.summary || ''}${det}`);
      }
    }
    lines.push('');

    const content = `${lines.join('\n')}\n`;
    writeFileSync(filePath, content, { mode: 0o600 });
    chmodSync(filePath, 0o600);
    const size = Buffer.byteLength(content, 'utf8');

    try {
      this.database?.recordErrorReport?.({
        reportId,
        chatId: Number.isSafeInteger(chatId) ? chatId : 0,
        threadId: threadId || 0,
        reporterId: Number.isSafeInteger(reporterId) ? reporterId : 0,
        category: safeCat,
        comment: safeComment,
        targetMessageId: resolvedTarget?.messageId ?? null,
        filename,
        createdAt: now,
      });
    } catch (err) {
      this.logger?.warn?.({ err: redactSecrets(err?.message || String(err)).slice(0, 180) }, 'Failed to index error report in SQLite');
    }

    this._pruneOldReportFiles();

    return {
      reportId,
      filename,
      filePath,
      category: safeCat,
      categoryLabel: catLabel,
      createdAt: now,
      size,
    };
  }

  appendErrorReportComment(reportId, comment, actorId = null) {
    const cleanId = String(reportId || '').replace(/\.log$/i, '').trim();
    if (!SAFE_REPORT_ID_RE.test(cleanId)) throw new Error('Некорректный ID отчёта об ошибке.');
    const filePath = join(this.reportsDir, `${cleanId}.log`);
    if (!existsSync(filePath)) throw new Error('Файл отчёта об ошибке не найден.');
    const safeComment = redactSecrets(String(comment || '')).trim().slice(0, 2000);
    if (!safeComment) throw new Error('Комментарий не может быть пустым.');
    const ts = this.now();
    const block = `\n--- ДОПОЛНИТЕЛЬНЫЙ КОММЕНТАРИЙ [${formatDateRu(ts)}] (admin ID: ${actorId ?? '—'}) ---\n${safeComment}\n`;
    appendFileSync(filePath, block, { encoding: 'utf8', mode: 0o600 });
    try {
      this.database?.updateErrorReportComment?.(cleanId, safeComment);
    } catch { /* ignore */ }
    return { reportId: cleanId, filename: `${cleanId}.log`, filePath, comment: safeComment };
  }

  _pruneOldReportFiles() {
    if (!existsSync(this.reportsDir)) return;
    try {
      const files = readdirSync(this.reportsDir)
        .filter((f) => f.endsWith('.log') && SAFE_REPORT_ID_RE.test(f))
        .map((name) => {
          const full = join(this.reportsDir, name);
          return { name, full, mtimeMs: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      const removed = [];
      for (const extra of files.slice(this.maxReportFiles)) {
        try {
          unlinkSync(extra.full);
          removed.push(extra.name);
        } catch { /* ignore */ }
      }
      if (removed.length) {
        try {
          this.database?.deleteErrorReportsByFilenames?.(removed);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  getErrorReportChatId(reportIdOrFilename) {
    const base = basename(String(reportIdOrFilename || '').trim());
    const cleanId = base.replace(/\.log$/i, '');
    if (!SAFE_REPORT_ID_RE.test(cleanId)) return null;
    try {
      const row = this.database?.getErrorReport?.(cleanId);
      if (row && Number.isSafeInteger(Number(row.chat_id))) return Number(row.chat_id);
    } catch { /* fallback to header parse */ }
    try {
      const { content } = this.readErrorReport(cleanId);
      const m = /\[chatId=(-?\d+)/.exec(content.slice(0, 1200));
      if (m) {
        const cid = Number(m[1]);
        if (Number.isSafeInteger(cid)) return cid;
      }
    } catch { /* ignore */ }
    return null;
  }

  listErrorReports({ chatId = null, allowedChatIds = null, limit = 20 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    const hasAllowSet = allowedChatIds instanceof Set;
    if (hasAllowSet && (allowedChatIds.size === 0 || (Number.isSafeInteger(chatId) && !allowedChatIds.has(chatId)))) {
      return [];
    }
    if (typeof this.database?.listErrorReports === 'function') {
      try {
        const dbLimit = (hasAllowSet && !Number.isSafeInteger(chatId)) ? Math.min(100, Math.max(cap * 4, 50)) : cap;
        const rawRows = this.database.listErrorReports({ chatId, limit: dbLimit });
        const dbRows = (hasAllowSet && !Number.isSafeInteger(chatId))
          ? rawRows.filter((row) => allowedChatIds.has(Number(row.chat_id))).slice(0, cap)
          : rawRows;
        return dbRows.map((row) => ({
          reportId: row.report_id,
          chatId: row.chat_id,
          reporterId: row.reporter_id,
          category: row.category,
          categoryLabel: ERROR_CATEGORIES[row.category] || row.category,
          comment: row.comment || '',
          targetMessageId: row.target_message_id ?? null,
          filename: row.filename,
          exists: existsSync(join(this.reportsDir, row.filename)),
          createdAt: row.created_at,
        }));
      } catch { /* fallback to fs only if DB fails */ }
    }
    // Never leak unindexed cross-chat files when a specific chatId or allowedChatIds filter was requested.
    if (Number.isSafeInteger(chatId) || hasAllowSet) return [];
    if (!existsSync(this.reportsDir)) return [];
    try {
      return readdirSync(this.reportsDir)
        .filter((f) => f.endsWith('.log') && SAFE_REPORT_ID_RE.test(f))
        .map((filename) => {
          const full = join(this.reportsDir, filename);
          const st = statSync(full);
          const reportId = filename.replace(/\.log$/i, '');
          const match = /_(missed|false_positive|wrong_action|other)_/.exec(reportId);
          const category = match ? match[1] : 'other';
          return {
            reportId,
            chatId: null,
            reporterId: null,
            category,
            categoryLabel: ERROR_CATEGORIES[category] || category,
            comment: '',
            targetMessageId: null,
            filename,
            exists: true,
            size: st.size,
            createdAt: Math.round(st.mtimeMs),
          };
        })
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, cap);
    } catch {
      return [];
    }
  }

  readErrorReport(reportIdOrFilename) {
    const base = basename(String(reportIdOrFilename || '').trim());
    const cleanName = base.endsWith('.log') ? base : `${base}.log`;
    if (!SAFE_REPORT_ID_RE.test(cleanName)) throw new Error('Некорректное имя файла отчёта.');
    const filePath = join(this.reportsDir, cleanName);
    if (!existsSync(filePath)) throw new Error('Файл отчёта не найден на сервере.');
    const content = readFileSync(filePath, 'utf8');
    return {
      reportId: cleanName.replace(/\.log$/i, ''),
      filename: cleanName,
      filePath,
      size: Buffer.byteLength(content, 'utf8'),
      content,
    };
  }

  // --- Inline Telegram UI views for /err and /reports ---

  renderErrorMenu({ chatId, threadId = 0, targetMessageId = null, initialComment = '', userId = null } = {}) {
    const title = this.getChatTitle(chatId);
    const lines = [
      '🐞 Система ошибок Тали',
      `Чат: ${title ? `«${title}» (${chatId})` : chatId}${targetMessageId ? ` · Сообщ. #${targetMessageId}` : ''}`,
      ...(initialComment ? [`Комментарий: ${redactSecrets(initialComment).slice(0, 120)}`] : []),
      'Нажмите кнопку — бот сразу сохранит все логи и контекст в отдельный файл на сервере:',
    ];
    const scope = { chatId: Number.isSafeInteger(chatId) ? chatId : null, userId };
    const meta = { chatId, threadId, targetMessageId, comment: initialComment.slice(0, 400) };
    const keyboard = [
      [
        { text: '⏰ Не вышел вовремя', callback_data: this._tok({ op: 'err_save', category: 'missed', ...meta }, scope) },
        { text: '⚡ Вышел не вовремя', callback_data: this._tok({ op: 'err_save', category: 'false_positive', ...meta }, scope) },
      ],
      [
        { text: '❌ Неверное действие', callback_data: this._tok({ op: 'err_save', category: 'wrong_action', ...meta }, scope) },
        { text: '📝 Другое', callback_data: this._tok({ op: 'err_save', category: 'other', ...meta }, scope) },
      ],
      [
        { text: '📂 Сохранённые отчёты', callback_data: this._tok({ op: 'err_list', ret: { op: 'err_menu', ...meta } }, scope) },
        { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
      ],
    ];
    return { text: clampMenuText(lines.join('\n'), 4000), reply_markup: { inline_keyboard: keyboard } };
  }

  renderErrorSaved(saved, { chatId = null, userId = null } = {}) {
    const lines = [
      '✅ Отчёт об ошибке сохранён на сервере',
      `Тип: ${saved.categoryLabel}`,
      `ID: ${saved.reportId}`,
      `Файл: ${saved.filename} (${Math.max(1, Math.round(saved.size / 1024))} КБ)`,
    ];
    const scope = { chatId: Number.isSafeInteger(chatId) ? chatId : null, userId };
    const keyboard = [
      [
        { text: '📄 Скачать лог', callback_data: this._tok({ op: 'err_dl', reportId: saved.reportId }, scope) },
        { text: '💬 Добавить коммент', callback_data: this._tok({ op: 'err_ask_comment', reportId: saved.reportId }, scope) },
      ],
      [
        { text: '📂 Все отчёты', callback_data: this._tok({ op: 'err_list' }, scope) },
        { text: '✖', callback_data: this._tok({ op: 'close' }, scope) },
      ],
    ];
    return { text: clampMenuText(lines.join('\n'), 4000), reply_markup: { inline_keyboard: keyboard } };
  }

  renderAskCommentPrompt({ reportId, chatId = null, threadId = 0, userId = null } = {}) {
    const scope = { chatId: Number.isSafeInteger(chatId) ? chatId : null, userId };
    const text = clampMenuText(
      `💬 Отправьте текстом комментарий к отчёту ${reportId} (действует 5 мин; /cancel для отмены):`,
      4000,
    );
    const keyboard = [[
      { text: '❌ Отмена', callback_data: this._tok({ op: 'err_cancel_comment', reportId, threadId }, scope) },
    ]];
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  renderErrorList(opts = {}) {
    const normalized = typeof opts === 'number' ? { limit: opts } : (opts || {});
    const { chatId = null, allowedChatIds = null, limit = 6, ret = null, userId = null } = normalized;
    const cap = Math.max(1, Math.min(Number(limit) || 6, 20));
    const items = this.listErrorReports({ chatId, allowedChatIds, limit: cap });
    const scope = { chatId: Number.isSafeInteger(chatId) ? chatId : null, userId };
    const lines = [
      `📂 Отчёты об ошибках (${items.length})`,
    ];
    if (!items.length) {
      lines.push('', 'Отчётов пока нет. Вызовите /err чтобы зафиксировать ошибку.');
    } else {
      lines.push('');
      for (const item of items) {
        const comm = item.comment ? ` — ${item.comment.slice(0, 60)}` : '';
        const missingTag = item.exists ? '' : ' [файл удалён]';
        lines.push(`• [${formatDateRu(item.createdAt)}] ${item.categoryLabel}${comm} (${item.filename})${missingTag}`);
      }
    }
    const downloadable = items.filter((item) => item.exists).slice(0, cap);
    const keyboard = [];
    for (let i = 0; i < downloadable.length; i += 2) {
      keyboard.push(downloadable.slice(i, i + 2).map((item) => ({
        text: `📄 ${item.category === 'missed' ? '⏰' : item.category === 'false_positive' ? '⚡' : '🐞'} ${formatShortDateRu(item.createdAt)}`,
        callback_data: this._tok({ op: 'err_dl', reportId: item.reportId }, scope),
      })));
    }
    const navRow = [];
    if (ret === 'err' || (ret && typeof ret === 'object' && ret.op === 'err_menu')) {
      const backPayload = typeof ret === 'object'
        ? { ...ret, op: 'err_menu' }
        : { op: 'err_menu', ...(Number.isSafeInteger(chatId) ? { chatId } : {}) };
      navRow.push({ text: '← Назад', callback_data: this._tok(backPayload, scope) });
    }
    navRow.push({ text: '📊 Отчёты действий', callback_data: this._tok({ op: 'rep_view', hours: 24, mode: null }, scope) });
    navRow.push({ text: '✖', callback_data: this._tok({ op: 'close' }, scope) });
    keyboard.push(navRow);
    return { text: clampMenuText(lines.join('\n'), 4000), reply_markup: { inline_keyboard: keyboard } };
  }

  renderReportsMenu({ userId, isOwner = false, isPrivate = false, chatId = null, allowedChatIds = null, hours = 24, mode = null } = {}) {
    const filterChatId = isPrivate ? null : chatId;
    const text = clampMenuText(this.formatReportText({ chatId: filterChatId, allowedChatIds, hours, mode, limit: 12, full: false }), 4000);
    const subscribed = this.isDmSubscribed(userId);
    const shadow = this.isShadowMode();
    const scope = { chatId: Number.isSafeInteger(chatId) ? chatId : null, userId: isPrivate ? userId : null };
    const keyboard = [
      [
        { text: hours === 24 ? '✓ 24ч' : '24ч', callback_data: this._tok({ op: 'rep_view', hours: 24, mode }, scope) },
        { text: hours === 168 ? '✓ 7д' : '7д', callback_data: this._tok({ op: 'rep_view', hours: 168, mode }, scope) },
        { text: !hours ? '✓ Всё' : 'Всё', callback_data: this._tok({ op: 'rep_view', hours: 0, mode }, scope) },
      ],
      [
        { text: !mode ? '✓ Все' : 'Все', callback_data: this._tok({ op: 'rep_view', hours, mode: null }, scope) },
        { text: mode === 'executed' ? '✓ 🛡 Боевые' : '🛡 Боевые', callback_data: this._tok({ op: 'rep_view', hours, mode: 'executed' }, scope) },
        { text: mode === 'shadow' ? '✓ 🧪 Тест' : '🧪 Тест', callback_data: this._tok({ op: 'rep_view', hours, mode: 'shadow' }, scope) },
      ],
      [
        { text: '📄 Полный отчёт (файл)', callback_data: this._tok({ op: 'rep_export', hours, mode }, scope) },
        { text: '🐞 Ошибки', callback_data: this._tok({ op: 'err_list' }, scope) },
      ],
    ];
    const ctrlRow = [];
    if (isPrivate) {
      ctrlRow.push({
        text: `🔔 ЛС-отчёты: ${subscribed ? 'вкл' : 'выкл'}`,
        callback_data: this._tok({ op: 'toggle_dm', hours, mode }, scope),
      });
    }
    if (isOwner) {
      ctrlRow.push({
        text: `🧪 Дэшка: ${shadow ? 'вкл' : 'выкл'}`,
        callback_data: this._tok({ op: 'toggle_shadow', hours, mode }, scope),
      });
    }
    ctrlRow.push({ text: '✖', callback_data: this._tok({ op: 'close' }, scope) });
    keyboard.push(ctrlRow);
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  _pendingCommentKey(chatId, userId, threadId = 0) {
    const tid = Number.isSafeInteger(threadId) ? threadId : 0;
    return `${chatId}:${tid}:${userId}`;
  }

  setPendingComment(chatId, userId, payload, threadId = 0) {
    const tid = Number.isSafeInteger(threadId) && threadId !== 0
      ? threadId
      : (Number.isSafeInteger(payload?.threadId) ? payload.threadId : 0);
    const key = this._pendingCommentKey(chatId, userId, tid);
    this.pendingComments.set(key, {
      ...payload,
      chatId,
      userId,
      threadId: tid,
      promptMessageId: Number.isSafeInteger(payload?.promptMessageId) ? payload.promptMessageId : null,
      expires: this.now() + 300000,
    });
    while (this.pendingComments.size > 100) this.pendingComments.delete(this.pendingComments.keys().next().value);
  }

  hasPendingComment(chatId, userId, threadId = 0) {
    const key = this._pendingCommentKey(chatId, userId, threadId);
    const entry = this.pendingComments.get(key);
    if (!entry) return false;
    if (entry.expires <= this.now()) { this.pendingComments.delete(key); return false; }
    return true;
  }

  clearPendingComment(chatId, userId, threadId = 0) {
    if (threadId === null) {
      let removed = false;
      for (const [k, entry] of [...this.pendingComments.entries()]) {
        if (entry.chatId === chatId && entry.userId === userId) {
          this.pendingComments.delete(k);
          removed = true;
        }
      }
      return removed;
    }
    const key = this._pendingCommentKey(chatId, userId, threadId);
    return this.pendingComments.delete(key);
  }

  clearPendingCommentsForMessage(chatId, messageId) {
    if (!Number.isSafeInteger(messageId)) return 0;
    let removed = 0;
    for (const [k, entry] of [...this.pendingComments.entries()]) {
      if (entry.chatId === chatId && entry.promptMessageId === messageId) {
        this.pendingComments.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  consumePendingComment(chatId, userId, text, threadId = 0) {
    const key = this._pendingCommentKey(chatId, userId, threadId);
    const entry = this.pendingComments.get(key);
    if (!entry || entry.expires <= this.now()) { this.pendingComments.delete(key); return null; }
    this.pendingComments.delete(key);
    const res = this.appendErrorReportComment(entry.reportId, text, userId);
    return { ...res, promptMessageId: entry.promptMessageId ?? null };
  }
}
