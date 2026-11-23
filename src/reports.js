import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync, chmodSync, appendFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { formatDateRu, formatDurationRu } from './util.js';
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
    const baseDataDir = dirname(resolve(config.DATABASE_PATH || './data/moderation.sqlite'));
    const piDir = config.PI_AGENT_DIR ? resolve(config.PI_AGENT_DIR) : join(baseDataDir, 'pi');
    this.config = config;
    this.database = database;
    this.api = api;
    this.logger = logger;
    this.reportsDir = resolve(reportsDir || config.ERROR_REPORTS_DIR || join(baseDataDir, 'error-reports'));
    this.settingsPath = settingsPath || join(piDir, 'report-settings.json');
    this.maxRuntimeEventsPerChat = maxRuntimeEventsPerChat;
    this.maxGlobalRuntimeEvents = maxGlobalRuntimeEvents;
    this.maxReportFiles = maxReportFiles;
    this.now = now;

    this.chatEvents = new Map(); // chatId -> Array<event>
    this.globalEvents = [];
    this.volatileActions = [];
    this.chatTitles = new Map(); // chatId -> title
    this.tokens = new Map(); // 8-hex -> payload
    this.pendingComments = new Map(); // `${chatId}:${userId}` -> { mode, reportId?, ... }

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

  _tok(payload) {
    const id = randomBytes(4).toString('hex');
    this.tokens.set(id, { ...payload, ts: this.now() });
    while (this.tokens.size > 500) this.tokens.delete(this.tokens.keys().next().value);
    return `rep:${id}`;
  }

  resolveToken(id) {
    const entry = this.tokens.get(id);
    if (!entry || this.now() - entry.ts > 3600000) return null;
    return entry;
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
    const excerpt = safeExcerpt(messageText, category, 360);
    const record = {
      chatId: Number.isSafeInteger(chatId) ? chatId : 0,
      chatTitle: resolvedTitle,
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
      details: details && typeof details === 'object' ? this._sanitizeObject(details) : null,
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
    lines.push(`Категория: ${entry.category} · Источник: ${entry.source}`);
    lines.push(`Участник: ${userLabel}`);
    if (entry.messageId) lines.push(`Сообщение: #${entry.messageId}`);
    if (entry.messageExcerpt) lines.push(`Текст: «${entry.messageExcerpt}»`);
    if (entry.reason) lines.push(`Причина: ${entry.reason}`);
    if (Array.isArray(entry.details?.mutedUserIds) && entry.details.mutedUserIds.length) {
      lines.push(`Затронутые ID: ${entry.details.mutedUserIds.join(', ')}`);
    }
    lines.push(`Время: ${formatDateRu(entry.createdAt)}`);

    const keyboard = [[
      {
        text: '⚡ Вышел не вовремя (сохранить лог)',
        callback_data: this._tok({
          op: 'quick_err',
          category: 'false_positive',
          chatId: entry.chatId,
          messageId: entry.messageId,
          actionId: entry.id,
          note: `${isShadow ? '[ТЕСТ] ' : ''}${actionName} (${entry.category}) по сообщ. #${entry.messageId ?? '?'}`,
        }),
      },
    ]];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  async notifyAdminsDm(entry) {
    if (!this.api || typeof this.api.sendMessage !== 'function') return 0;
    const recipients = this.getActiveDmRecipients();
    if (!recipients.length) return 0;
    const card = this.formatDmActionCard(entry);
    let sentCount = 0;
    for (const adminId of recipients) {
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

  queryActions({ chatId = null, mode = null, action = null, sinceMs = null, limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 50, 500));
    if (typeof this.database?.queryBotActions === 'function') {
      try {
        return this.database.queryBotActions({ chatId, mode, action, sinceMs, limit: cap });
      } catch { /* fall through to volatile */ }
    }
    return [...this.volatileActions]
      .reverse()
      .filter((row) => {
        if (Number.isSafeInteger(chatId) && row.chatId !== chatId) return false;
        if (mode && row.mode !== mode) return false;
        if (action && row.action !== action) return false;
        if (Number.isFinite(sinceMs) && row.createdAt < sinceMs) return false;
        return true;
      })
      .slice(0, cap);
  }

  getActionSummary({ chatId = null, hours = 24, mode = null, limit = 30 } = {}) {
    const now = this.now();
    const sinceMs = hours && hours > 0 ? now - hours * 3600000 : null;
    const actions = this.queryActions({ chatId, mode, sinceMs, limit: Math.max(limit, 200) });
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
      byMode,
      byAction,
      byCategory,
      chatCount: chats.size,
      recent: actions.slice(0, limit),
    };
  }

  formatReportText({ chatId = null, hours = 24, mode = null, limit = 15, full = false } = {}) {
    const summary = this.getActionSummary({ chatId, hours, mode, limit: full ? 500 : limit });
    const periodLabel = hours && hours > 0 ? `за последние ${hours} ч` : 'за всё время';
    const modeLabel = mode === 'shadow' ? 'только тест (дэшка)' : mode === 'executed' ? 'только боевые' : 'все режимы';
    const lines = [
      `📊 Отчёт по действиям Тали (${periodLabel}, ${modeLabel})`,
      `Режим бота сейчас: ${summary.shadowModeActive ? '🧪 ТЕСТОВЫЙ (дэшка — без санкций в чате)' : '🛡 БОЕВОЙ'}`,
      `Всего записей: ${summary.total} (боевых: ${summary.byMode.executed}, тест/дэшка: ${summary.byMode.shadow})`,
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
        .map(([k, v]) => `${k}: ${v}`)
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
      const dur = item.seconds ? ` (${formatDurationRu(item.seconds)})` : '';
      const del = item.deleted ? ' [удалено]' : '';
      const chatStr = item.chatTitle ? `${item.chatTitle} (${item.chatId})` : `${item.chatId}`;
      const userStr = item.targetUserId
        ? `${item.targetUsername ? `@${item.targetUsername}` : (item.targetName || 'user')} (${item.targetUserId})`
        : '—';
      if (full) {
        lines.push(
          `#${item.id ?? '-'} [${formatDateRu(item.createdAt)}] ${tag} | ${actLabel}${dur}${del} | cat=${item.category} | src=${item.source}`,
          `  Чат: ${chatStr} | Цель: ${userStr} | Сообщ: #${item.messageId ?? '—'} | Актор: ${item.actorId || 'бот'}`,
          ...(item.reason ? [`  Причина: ${item.reason}`] : []),
          ...(item.messageExcerpt ? [`  Текст: ${item.messageExcerpt}`] : []),
          ...(item.details ? [`  Детали: ${JSON.stringify(item.details)}`] : []),
        );
      } else {
        const excerptPart = item.messageExcerpt ? ` · «${item.messageExcerpt.slice(0, 70)}»` : '';
        lines.push(`• [${formatDateRu(item.createdAt)}] ${tag} ${actLabel}${dur}${del} (${item.category}) → ${userStr}${excerptPart}`);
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
    const events = runtimeEvents || this.getRecentRuntimeEvents(chatId, 120);
    const actions = recentActions || this.queryActions({ chatId: chatId < 0 ? chatId : null, limit: 25 });
    const safeComment = redactSecrets(String(comment || '')).trim();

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

    if (targetMessage) {
      lines.push(
        '--- ЦЕЛЕВОЕ СООБЩЕНИЕ ---',
        `Message ID: ${targetMessage.messageId ?? '—'} | Author: ${targetMessage.name || '—'}${targetMessage.username ? ` (@${targetMessage.username})` : ''} [ID: ${targetMessage.userId ?? '—'}]`,
        `Timestamp:  ${targetMessage.timestamp ? formatDateRu(targetMessage.timestamp) : '—'}`,
        `Text:       ${redactSecrets(String(targetMessage.text || '')).slice(0, 2000) || '(пусто / медиа)'}`,
        ...(targetMessage.media ? [`Media:      ${JSON.stringify(this._sanitizeObject(targetMessage.media))}`] : []),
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
        const txt = redactSecrets(String(m.text || '')).slice(0, 500) || (m.media ? `[${m.media.kind}]` : '');
        lines.push(`[${formatDateRu(m.timestamp)}] #${m.messageId} ${who}${replyTag}: ${txt}`);
      }
    }
    lines.push('');

    lines.push(`--- ПОСЛЕДНИЕ ДЕЙСТВИЯ БОТА (${actions.length}) ---`);
    if (!actions.length) {
      lines.push('(действий нет)');
    } else {
      for (const a of actions) {
        lines.push(
          `[${formatDateRu(a.createdAt)}] [${a.mode}] ${a.action} (${a.category}/${a.source}) chat=${a.chatId} msg=#${a.messageId ?? '-'} target=${a.targetUserId ?? '-'} dur=${a.seconds ?? '-'} del=${a.deleted} :: ${a.reason}${a.messageExcerpt ? ` | "${a.messageExcerpt}"` : ''}`,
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
        targetMessageId: targetMessage?.messageId ?? null,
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
      for (const extra of files.slice(this.maxReportFiles)) {
        try { unlinkSync(extra.full); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  listErrorReports({ chatId = null, limit = 20 } = {}) {
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    let dbRows = [];
    if (typeof this.database?.listErrorReports === 'function') {
      try {
        dbRows = this.database.listErrorReports({ chatId, limit: cap });
      } catch { /* fallback to fs */ }
    }
    if (dbRows.length) {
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
    }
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

  renderErrorMenu({ chatId, threadId = 0, targetMessageId = null, initialComment = '' } = {}) {
    const title = this.getChatTitle(chatId);
    const lines = [
      '🐞 Система ошибок Тали',
      `Чат: ${title ? `«${title}» (${chatId})` : chatId}${targetMessageId ? ` · Сообщ. #${targetMessageId}` : ''}`,
      ...(initialComment ? [`Комментарий: ${redactSecrets(initialComment).slice(0, 120)}`] : []),
      'Нажмите кнопку — бот сразу сохранит все логи и контекст в отдельный файл на сервере:',
    ];
    const meta = { chatId, threadId, targetMessageId, comment: initialComment.slice(0, 400) };
    const keyboard = [
      [
        { text: '⏰ Не вышел вовремя', callback_data: this._tok({ op: 'err_save', category: 'missed', ...meta }) },
        { text: '⚡ Вышел не вовремя', callback_data: this._tok({ op: 'err_save', category: 'false_positive', ...meta }) },
      ],
      [
        { text: '❌ Неверное действие', callback_data: this._tok({ op: 'err_save', category: 'wrong_action', ...meta }) },
        { text: '📝 Другое', callback_data: this._tok({ op: 'err_save', category: 'other', ...meta }) },
      ],
      [
        { text: '📂 Сохранённые отчёты', callback_data: this._tok({ op: 'err_list' }) },
        { text: '✖', callback_data: this._tok({ op: 'close' }) },
      ],
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderErrorSaved(saved) {
    const lines = [
      '✅ Отчёт об ошибке сохранён на сервере',
      `Тип: ${saved.categoryLabel}`,
      `Файл: ${saved.filename} (${Math.max(1, Math.round(saved.size / 1024))} КБ)`,
      `Путь: ${saved.filePath}`,
    ];
    const keyboard = [
      [
        { text: '📄 Скачать лог', callback_data: this._tok({ op: 'err_dl', reportId: saved.reportId }) },
        { text: '💬 Добавить коммент', callback_data: this._tok({ op: 'err_ask_comment', reportId: saved.reportId }) },
      ],
      [
        { text: '📂 Все отчёты', callback_data: this._tok({ op: 'err_list' }) },
        { text: '✖', callback_data: this._tok({ op: 'close' }) },
      ],
    ];
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderErrorList(limit = 8) {
    const items = this.listErrorReports({ limit });
    const lines = [
      `📂 Отчёты об ошибках на сервере (${items.length})`,
      `Папка: ${this.reportsDir}`,
    ];
    if (!items.length) {
      lines.push('', 'Отчётов пока нет. Вызовите /err чтобы зафиксировать ошибку.');
    } else {
      lines.push('');
      for (const item of items) {
        const comm = item.comment ? ` — ${item.comment.slice(0, 60)}` : '';
        lines.push(`• [${formatDateRu(item.createdAt)}] ${item.categoryLabel}${comm} (${item.filename})`);
      }
    }
    const keyboard = [];
    for (let i = 0; i < Math.min(items.length, 6); i += 2) {
      keyboard.push(items.slice(i, i + 2).map((item) => ({
        text: `📄 ${item.category === 'missed' ? '⏰' : item.category === 'false_positive' ? '⚡' : '🐞'} ${item.reportId.slice(5, 19)}`,
        callback_data: this._tok({ op: 'err_dl', reportId: item.reportId }),
      })));
    }
    keyboard.push([
      { text: '📊 Отчёты действий', callback_data: this._tok({ op: 'rep_view', hours: 24, mode: null }) },
      { text: '✖', callback_data: this._tok({ op: 'close' }) },
    ]);
    return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
  }

  renderReportsMenu({ userId, isOwner = false, isPrivate = false, chatId = null, hours = 24, mode = null } = {}) {
    const filterChatId = isPrivate ? null : chatId;
    const text = this.formatReportText({ chatId: filterChatId, hours, mode, limit: 12, full: false });
    const subscribed = this.isDmSubscribed(userId);
    const shadow = this.isShadowMode();
    const keyboard = [
      [
        { text: hours === 24 ? '✓ 24ч' : '24ч', callback_data: this._tok({ op: 'rep_view', hours: 24, mode }) },
        { text: hours === 168 ? '✓ 7д' : '7д', callback_data: this._tok({ op: 'rep_view', hours: 168, mode }) },
        { text: !hours ? '✓ Всё' : 'Всё', callback_data: this._tok({ op: 'rep_view', hours: 0, mode }) },
      ],
      [
        { text: !mode ? '✓ Все' : 'Все', callback_data: this._tok({ op: 'rep_view', hours, mode: null }) },
        { text: mode === 'executed' ? '✓ 🛡 Боевые' : '🛡 Боевые', callback_data: this._tok({ op: 'rep_view', hours, mode: 'executed' }) },
        { text: mode === 'shadow' ? '✓ 🧪 Тест' : '🧪 Тест', callback_data: this._tok({ op: 'rep_view', hours, mode: 'shadow' }) },
      ],
      [
        { text: '📄 Полный отчёт (файл)', callback_data: this._tok({ op: 'rep_export', hours, mode }) },
        { text: '🐞 Ошибки', callback_data: this._tok({ op: 'err_list' }) },
      ],
    ];
    const ctrlRow = [];
    if (isPrivate) {
      ctrlRow.push({
        text: `🔔 ЛС-отчёты: ${subscribed ? 'вкл' : 'выкл'}`,
        callback_data: this._tok({ op: 'toggle_dm', hours, mode }),
      });
    }
    if (isOwner) {
      ctrlRow.push({
        text: `🧪 Дэшка: ${shadow ? 'вкл' : 'выкл'}`,
        callback_data: this._tok({ op: 'toggle_shadow', hours, mode }),
      });
    }
    ctrlRow.push({ text: '✖', callback_data: this._tok({ op: 'close' }) });
    keyboard.push(ctrlRow);
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  setPendingComment(chatId, userId, payload) {
    const key = `${chatId}:${userId}`;
    this.pendingComments.set(key, { ...payload, expires: this.now() + 300000 });
    while (this.pendingComments.size > 100) this.pendingComments.delete(this.pendingComments.keys().next().value);
  }

  hasPendingComment(chatId, userId) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingComments.get(key);
    if (!entry) return false;
    if (entry.expires <= this.now()) { this.pendingComments.delete(key); return false; }
    return true;
  }

  consumePendingComment(chatId, userId, text) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingComments.get(key);
    if (!entry || entry.expires <= this.now()) { this.pendingComments.delete(key); return null; }
    this.pendingComments.delete(key);
    return this.appendErrorReportComment(entry.reportId, text, userId);
  }
}
