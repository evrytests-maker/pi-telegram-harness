import {
  clampTelegramText,
  extractRetryAfterSec,
  formatActionRu,
  formatCategoryRu,
  formatDurationRu,
  sendText,
  sliceUtf16Safe,
  splitUtf16Safe,
} from './util.js';

export const TOOL_LABELS = {
  read_context: 'читаю контекст чата...',
  web_search: 'ищу в сети...',
  read_web: 'открываю страницу...',
  staff_moderate: 'выполняю команду модерации...',
  ping_admin: 'зову админов...',
  request_moderation: 'готовлю запрос админам...',
  emergency_mute: 'выдаю экстренный мут...',
  moderate_mute: 'выдаю мут по правилам...',
  delete_message: 'удаляю сообщение...',
  bot_reports: 'собираю отчёт по действиям...',
  admin_database: 'работаю с базой...',
  chat_memory: 'работаю с памятью...',
  bash: 'выполняю команду в песочнице...',
  read: 'читаю файл...',
  write: 'записываю файл...',
  edit: 'редактирую файл...',
  grep: 'ищу по файлам...',
  find: 'ищу файлы...',
  ls: 'смотрю папку...',
  send_file: 'отправляю файл...',
};

const MODERATION_ACTION_LABELS = {
  mute: 'мут',
  warn: 'варн',
  ban: 'бан',
  unmute: 'размут',
  unban: 'разбан',
  clearwarns: 'снятие варнов',
};

const DB_ACTION_LABELS_RU = {
  search: 'поиск',
  read: 'чтение записи',
  list: 'чтение заметок',
  add: 'добавление заметки',
  update: 'обновление заметки',
  delete: 'удаление заметки',
  remember: 'сохранение факта',
  forget: 'удаление факта',
};

const THINKING_PHRASES = ['думаю', 'обдумываю', 'прикидываю'];
const SYNTHESIS_PHRASES = ['формулирую ответ', 'собираю ответ'];

const registeredSecrets = new Set();
let sortedRegisteredSecrets = [];

/**
 * Registers literal secret strings (>= 8 chars) for exact-match scrubbing in redactSecrets().
 */
export function registerRedactedSecrets(values) {
  const items = Array.isArray(values) ? values : [values];
  let changed = false;
  for (const val of items) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (trimmed.length >= 8 && !registeredSecrets.has(trimmed)) {
      registeredSecrets.add(trimmed);
      changed = true;
    }
  }
  if (changed) {
    sortedRegisteredSecrets = [...registeredSecrets].sort((a, b) => b.length - a.length);
  }
}

/**
 * Redacts API keys, tokens, credentials, and control whitespace from text
 * before displaying tool arguments in public or private preview messages.
 */
export function redactSecrets(text) {
  if (text == null) return '';
  let out = String(text).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!out) return '';
  // Exact-match scrubbing for registered runtime secrets.
  for (const secret of sortedRegisteredSecrets) {
    if (out.includes(secret)) out = out.replaceAll(secret, '***');
  }
  // Strip URL userinfo credentials before parameter matching so passwords with '=' are masked.
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]*@)/gi, '$1***@');
  out = out.replace(/(^|[\s"'(\[])([^\s/:@]+:[^\s/@]+@)(?=[A-Za-z0-9.-]+)/g, '$1***@');
  // Bearer tokens.
  out = out.replace(/\bBearer\s+[^\s'"]+/gi, 'Bearer ***');
  // JWTs (eyJ...).
  out = out.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '***');
  // Telegram bot tokens (e.g. 123456789:AAH... or bot123456789:AAH...).
  out = out.replace(/\d{6,}:[\w-]{20,}/g, '***');
  // Common provider API keys.
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '***');
  out = out.replace(/\bAIza[0-9A-Za-z_-]{10,}/g, '***');
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{10,}/g, '***');
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '***');
  // JSON string fields for secrets ("api_key", "apiKey", "secret", "token", "password", etc.).
  out = out.replace(/("(?:[a-z0-9_]*_)?(?:api_?key|secret|token|password|access_?token|refresh_?token|private_?key|authorization)"\s*:\s*)"[^"]*"/gi, '$1"***"');
  // Query parameters, headers, object-style, and env-style key/value secrets.
  out = out.replace(/\b(x-api-key|auth-key|api-key|(?:[a-z0-9_]*_)?(?:api_?key|secret|password|access_?token|refresh_?token|private_?key))(\s*:\s*)(?:"[^"]*"|'[^']*'|[^\s&;,'"}\])]+)/gi, '$1$2***');
  out = out.replace(/\b(authorization)(\s*:\s*)(?:Bearer|Token|Basic)\s+[^\s'"]+/gi, '$1$2***');
  out = out.replace(
    /\b((?:[a-z0-9_]*_)?(?:api_?key|token|key|password|secret|auth))(\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s&;,'"}\])]+)/gi,
    '$1$2***',
  );
  return out;
}

function truncateText(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1)}…`;
}

function cleanField(value, maxLen) {
  if (typeof value !== 'string') return '';
  const safe = redactSecrets(value);
  return safe ? truncateText(safe, maxLen) : '';
}

function formatSafeUrlHostPath(rawUrl) {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  let hostPath = '';
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    hostPath = parsed.host ? `${parsed.host}${pathname}` : '';
  } catch {
    hostPath = trimmed
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
      .replace(/^[^/@?#]+@/, '')
      .split(/[?#]/)[0]
      .replace(/\/+$/, '');
  }
  return cleanField(hostPath, 55);
}

/**
 * Formats a concise, secret-safe Russian status label for an active tool call.
 */
export function formatToolStatus(name, args) {
  const fallback = TOOL_LABELS[name] || 'работаю с инструментом...';
  if (!args || typeof args !== 'object') return fallback;

  switch (name) {
    case 'web_search': {
      const q = cleanField(args.query, 55);
      return q ? `ищу в сети: «${q}»` : fallback;
    }
    case 'read_web': {
      const target = formatSafeUrlHostPath(args.url);
      return target ? `открываю: ${target}` : fallback;
    }
    case 'read_context': {
      const limit = Number(args.limit);
      return Number.isFinite(limit) && limit > 0
        ? `читаю контекст чата (последние ${Math.trunc(limit)} сообщ.)`
        : fallback;
    }
    case 'staff_moderate': {
      const actionKey = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
      const actionLabel = MODERATION_ACTION_LABELS[actionKey];
      if (!actionLabel) return fallback;
      const seconds = Number(args.seconds);
      if (Number.isFinite(seconds) && seconds > 0) {
        return `модерация: ${actionLabel} на ${formatDurationRu(seconds)}`;
      }
      if (typeof args.untilIso === 'string' && args.untilIso.trim()) {
        const until = redactSecrets(args.untilIso).slice(0, 16);
        if (until) return `модерация: ${actionLabel} до ${until}`;
      }
      return `модерация: ${actionLabel}`;
    }
    case 'ping_admin': {
      const category = cleanField(args.category, 40);
      return category ? `зову админов (${formatCategoryRu(category)})` : fallback;
    }
    case 'request_moderation': {
      const action = cleanField(args.action, 40);
      return action ? `готовлю запрос админам: ${formatActionRu(action)}` : fallback;
    }
    case 'emergency_mute': {
      const category = cleanField(args.category, 40);
      return category ? `экстренный мут (${formatCategoryRu(category)})` : fallback;
    }
    case 'moderate_mute': {
      const category = cleanField(args.category, 40);
      return category ? `мут по правилам (${formatCategoryRu(category)})` : fallback;
    }
    case 'delete_message': {
      if (args.all === true) return 'удаляю все сообщения...';
      if (Number.isFinite(Number(args.userId)) && Number(args.userId) > 0) return 'удаляю все сообщения участника...';
      if (Number.isFinite(Number(args.lastCount)) && Number(args.lastCount) > 0) return `удаляю последние ${Math.trunc(Number(args.lastCount))} сообщ...`;
      if (Number.isFinite(Number(args.fromMessageId))) return 'удаляю диапазон сообщений...';
      const count = Array.isArray(args.messageIds) ? args.messageIds.length : (args.messageId ? 1 : 0);
      return count > 1 ? `удаляю сообщения (${count} шт.)` : fallback;
    }
    case 'bot_reports': {
      const action = cleanField(args.action, 30);
      return action === 'export_file'
        ? 'формирую полный файл отчёта...'
        : action === 'list_errors' || action === 'read_error'
          ? 'читаю отчёты об ошибках...'
          : fallback;
    }
    case 'admin_database':
    case 'chat_memory': {
      const action = cleanField(args.action, 30);
      const label = DB_ACTION_LABELS_RU[action.toLowerCase()] || action;
      const prefix = name === 'chat_memory' ? 'память' : 'база данных';
      return label ? `${prefix}: ${label}` : fallback;
    }
    case 'bash': {
      const cmd = cleanField(args.command ?? args.cmd, 50);
      return cmd ? `песочница: ${cmd}` : fallback;
    }
    case 'read': {
      const p = cleanField(args.path ?? args.file_path, 50);
      return p ? `читаю файл: ${p}` : fallback;
    }
    case 'edit': {
      const p = cleanField(args.path ?? args.file_path, 50);
      return p ? `редактирую файл: ${p}` : fallback;
    }
    case 'write': {
      const p = cleanField(args.path ?? args.file_path, 50);
      return p ? `записываю файл: ${p}` : fallback;
    }
    case 'grep': {
      const pat = cleanField(args.pattern ?? args.query, 45);
      return pat ? `ищу по файлам: «${pat}»` : fallback;
    }
    case 'find': {
      const pat = cleanField(args.pattern ?? args.path, 45);
      return pat ? `ищу файлы: «${pat}»` : fallback;
    }
    case 'ls': {
      const p = cleanField(args.path, 45);
      return p ? `смотрю папку: ${p}` : fallback;
    }
    case 'send_file': {
      const p = cleanField(args.filename ?? args.path, 50);
      return p ? `отправляю файл: ${p}` : fallback;
    }
    default:
      return fallback;
  }
}

export function toolStatusLabel(name, args) {
  return formatToolStatus(name, args);
}

/**
 * Streams live thinking/tool status and generated text to Telegram, plus keeps
 * the native "typing" chat action alive while the agent is working.
 * Uses Bot API `sendMessageDraft` in private chats and falls back to
 * rate-limit-friendly `sendMessage` + `editMessageText` in groups/supergroups.
 */
export class TelegramLiveStream {
  constructor({
    api,
    chatId,
    threadId = 0,
    replyTo,
    chatType = 'group',
    isCurrent = () => true,
    draftIntervalMs = 350,
    editIntervalMs = 2500,
    typingIntervalMs = 4500,
    thinkingDelayMs = 400,
    animIntervalMs,
    rateLimits = null,
    logger = null,
  }) {
    const useDraft = chatType === 'private' && typeof api?.sendMessageDraft === 'function';
    const resolvedAnimIntervalMs = animIntervalMs !== undefined
      ? animIntervalMs
      : (useDraft ? 1200 : 0);
    Object.assign(this, {
      api, chatId, threadId, replyTo, chatType, isCurrent,
      draftIntervalMs, editIntervalMs, typingIntervalMs,
      thinkingDelayMs, animIntervalMs: resolvedAnimIntervalMs, rateLimits, logger,
    });
    this.useDraft = useDraft;
    this.useGroupEdit = !this.useDraft && typeof api?.editMessageText === 'function';
    this.animEnabled = Number.isFinite(this.animIntervalMs) && this.animIntervalMs > 0;
    this.draftId = Math.floor(Math.random() * 0x7ffffffe) + 1;
    this.steps = [];
    this.shownTool = false;
    this.thinkingActive = false;
    this.retryNotice = '';
    this.animFrame = 0;
    this.latestText = '';
    this.lastSentText = '';
    this.previewMessageId = null;
    this.publishedMessageId = null;
    this.stopped = false;
    this.typingTimer = null;
    this.flushTimer = null;
    this.thinkingTimer = null;
    this.animTimer = null;
    this.inFlight = null;
    this.pendingFlush = false;
    this.pendingImmediate = false;
    this.lastFlushAt = 0;
    this.retryUntil = 0;
  }

  _getRetryUntil() {
    const shared = this.rateLimits?.get?.(this.chatId) || 0;
    return Math.max(this.retryUntil, shared);
  }

  _threadOpts() {
    return this.threadId ? { message_thread_id: this.threadId } : {};
  }

  _replyOpts() {
    return this.replyTo ? { reply_parameters: { message_id: this.replyTo, allow_sending_without_reply: true } } : {};
  }

  _startAnimTimer() {
    if (this.stopped || !this.isCurrent() || this.animTimer) return;
    if (!this.useDraft && !this.useGroupEdit) return;
    if (!this.animEnabled) return;
    this.animTimer = setInterval(() => {
      if (this.stopped || !this.isCurrent() || this.latestText) {
        this._stopAnimTimer();
        return;
      }
      if (!this.thinkingActive && this.steps.length === 0) return;
      this.animFrame += 1;
      this._scheduleFlush(false);
    }, this.animIntervalMs);
    this.animTimer.unref?.();
  }

  _stopAnimTimer() {
    if (this.animTimer) {
      clearInterval(this.animTimer);
      this.animTimer = null;
    }
  }

  _clearThinkingTimer() {
    if (this.thinkingTimer) {
      clearTimeout(this.thinkingTimer);
      this.thinkingTimer = null;
    }
  }

  start() {
    if (this.stopped) return;
    if (typeof this.api?.sendChatAction === 'function') {
      const sendTyping = () => {
        if (this.stopped || !this.isCurrent()) return;
        if (Date.now() < this._getRetryUntil()) return;
        this.api.sendChatAction(this.chatId, 'typing', this._threadOpts())
          .catch((e) => {
            if (!this._recordRateLimit(e, 'sendChatAction')) {
              this.logger?.warn?.({
                chatId: this.chatId,
                err: redactSecrets(e?.description || e?.message || String(e)).slice(0, 200),
              }, 'sendChatAction failed');
            }
          });
      };
      sendTyping();
      this.typingTimer = setInterval(sendTyping, this.typingIntervalMs);
      this.typingTimer.unref?.();
    }
    if ((this.useDraft || this.useGroupEdit) && Number.isFinite(this.thinkingDelayMs) && this.thinkingDelayMs >= 0) {
      this.thinkingTimer = setTimeout(() => {
        this.thinkingTimer = null;
        if (this.stopped || !this.isCurrent() || this.latestText || this.steps.length > 0 || this.thinkingActive) return;
        this.thinkingActive = true;
        this.animFrame = 0;
        this._startAnimTimer();
        this._scheduleFlush(true);
      }, this.thinkingDelayMs);
      this.thinkingTimer.unref?.();
    }
  }

  onProgress(event) {
    if (!event || this.stopped || !this.isCurrent()) return;

    if (event.type === 'retry') {
      this._clearThinkingTimer();
      const attempt = Number(event.attempt) || 2;
      const total = Number(event.totalAttempts) || attempt;
      // Reset partial draft text from the failed attempt so the retry streams cleanly.
      this.latestText = '';
      this.retryNotice = `модель подвисла, пробую снова (${attempt}/${total})`;
      this.thinkingActive = true;
      this._scheduleFlush(false);
      return;
    }

    if (event.type === 'thinking') {
      if (this.latestText) return;
      this._clearThinkingTimer();
      const hadRetryNotice = Boolean(this.retryNotice);
      this.retryNotice = '';
      if (this.steps.length === 0) {
        if (!this.thinkingActive) {
          this.thinkingActive = true;
          this.animFrame = 0;
          this._startAnimTimer();
          this._scheduleFlush(true);
        } else if (hadRetryNotice) {
          this.animFrame = 0;
          this._startAnimTimer();
          this._scheduleFlush(false);
        }
      } else if (this.steps.every((s) => s.done)) {
        this._startAnimTimer();
        if (hadRetryNotice) this._scheduleFlush(false);
      }
      return;
    }

    if (event.type === 'tool') {
      this._clearThinkingTimer();
      this.thinkingActive = false;
      this.retryNotice = '';
      for (const step of this.steps) {
        if (!step.done) step.done = true;
      }
      const label = event.label || formatToolStatus(event.toolName, event.args);
      this.steps.push({ toolName: event.toolName || '', label, done: false, error: false });
      if (this.steps.length > 4) this.steps.shift();
      this.shownTool = true;
      this.latestText = '';
      this.animFrame = 0;
      this._startAnimTimer();
      this._scheduleFlush(true);
      return;
    }

    if (event.type === 'tool_end') {
      let target = null;
      for (let i = this.steps.length - 1; i >= 0; i -= 1) {
        if (!this.steps[i].done && (!event.toolName || this.steps[i].toolName === event.toolName)) {
          target = this.steps[i];
          break;
        }
      }
      if (!target) {
        for (let i = this.steps.length - 1; i >= 0; i -= 1) {
          if (!this.steps[i].done) {
            target = this.steps[i];
            break;
          }
        }
      }
      if (!target) return;
      target.done = true;
      target.error = Boolean(event.isError);
      if (!this.latestText && this.steps.every((s) => s.done)) {
        this.animFrame = 0;
        this._startAnimTimer();
      }
      this._scheduleFlush(false);
      return;
    }

    if (event.type === 'text') {
      const nextText = String(event.text || '');
      if (!nextText) return;
      this._clearThinkingTimer();
      this.thinkingActive = false;
      this.retryNotice = '';
      this._stopAnimTimer();
      this.latestText = nextText;
      this._scheduleFlush(false);
    }
  }

  _renderPreview() {
    if (this.latestText) {
      if (!this.useDraft && !this.previewMessageId && !this.shownTool && !this.thinkingActive && this.latestText.length < 12) {
        return '';
      }
      return this.latestText;
    }
    if (this.steps.length > 0) {
      const lines = [];
      let hasRunning = false;
      for (const step of this.steps) {
        if (step.done) {
          const base = step.label.replace(/\.+$/, '');
          lines.push(`${step.error ? '×' : '✓'} ${base}`);
        } else {
          hasRunning = true;
          const base = step.label.replace(/\.+$/, '');
          const dots = this.animFrame === 0 ? '...' : '.'.repeat(((this.animFrame - 1) % 3) + 1);
          lines.push(`> ${base}${dots}`);
        }
      }
      if (!hasRunning) {
        if (this.retryNotice) {
          lines.push(`> ${this.retryNotice}...`);
        } else if (!this.animEnabled) {
          lines.push(`> ${SYNTHESIS_PHRASES[0]}...`);
        } else {
          const phrase = SYNTHESIS_PHRASES[Math.floor(this.animFrame / 3) % SYNTHESIS_PHRASES.length];
          const dots = '.'.repeat((this.animFrame % 3) + 1);
          lines.push(`> ${phrase}${dots}`);
        }
      }
      return lines.join('\n');
    }
    if (this.retryNotice) {
      return `> ${this.retryNotice}...`;
    }
    if (this.thinkingActive) {
      if (!this.animEnabled) return `> ${THINKING_PHRASES[0]}...`;
      const phrase = THINKING_PHRASES[Math.floor(this.animFrame / 3) % THINKING_PHRASES.length];
      const dots = '.'.repeat((this.animFrame % 3) + 1);
      return `> ${phrase}${dots}`;
    }
    return '';
  }

  _scheduleFlush(immediate = false) {
    if (this.stopped || !this.isCurrent()) return;
    if (!this.useDraft && !this.useGroupEdit) return;
    // In groups, only allow immediate bypass for the initial preview send;
    // subsequent edits must respect editIntervalMs so multi-tool bursts don't hit Telegram 429.
    const allowImmediate = immediate && (this.useDraft || (!this.previewMessageId && this.lastFlushAt === 0));
    if (this.inFlight) {
      this.pendingFlush = true;
      if (allowImmediate) this.pendingImmediate = true;
      return;
    }
    const now = Date.now();
    const interval = this.useDraft ? this.draftIntervalMs : this.editIntervalMs;
    const rateBackoff = Math.max(0, this._getRetryUntil() - now);

    if (this.flushTimer) {
      if (!allowImmediate || rateBackoff > 0) return;
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this._runFlush();
      return;
    }

    const elapsed = now - this.lastFlushAt;
    const intervalDelay = (allowImmediate || this.lastFlushAt === 0 || elapsed >= interval) ? 0 : (interval - elapsed);
    const delay = Math.max(rateBackoff, intervalDelay);

    if (delay === 0) {
      this._runFlush();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this._runFlush();
    }, delay);
    this.flushTimer.unref?.();
  }

  _runFlush() {
    if (this.stopped || !this.isCurrent()) return;
    if (Date.now() < this._getRetryUntil()) {
      this._scheduleFlush(false);
      return;
    }
    const text = this._renderPreview();
    if (!text) return;
    this.pendingFlush = false;
    this.pendingImmediate = false;
    this.inFlight = this._doSendPreview(text).finally(() => {
      this.inFlight = null;
      if (!this.stopped && this.pendingFlush) {
        const imm = this.pendingImmediate;
        this.pendingFlush = false;
        this.pendingImmediate = false;
        this._scheduleFlush(imm);
      }
    });
  }

  _recordRateLimit(err, method) {
    const retrySec = extractRetryAfterSec(err);
    if (retrySec <= 0) return false;
    const until = Math.max(this._getRetryUntil(), Date.now() + Math.ceil((retrySec + 0.5) * 1000));
    this.retryUntil = until;
    this.rateLimits?.set?.(this.chatId, until);
    if (method !== 'sendChatAction') {
      this.pendingFlush = true;
      this.pendingImmediate = false;
    }
    this.logger?.warn?.({ chatId: this.chatId, retryAfter: retrySec, method }, 'Telegram preview rate-limited; backing off');
    return true;
  }

  async _doSendPreview(text) {
    if (this.stopped || !this.isCurrent()) return;
    if (Date.now() < this._getRetryUntil()) {
      this.pendingFlush = true;
      return;
    }
    if (this.useDraft) {
      const slice = sliceUtf16Safe(text, 4096);
      if (slice === this.lastSentText) return;
      try {
        await this.api.sendMessageDraft(this.chatId, this.draftId, slice, this._threadOpts());
        this.lastSentText = slice;
        this.lastFlushAt = Date.now();
        return;
      } catch (e) {
        if (this._recordRateLimit(e, 'sendMessageDraft')) return;
        this.logger?.warn?.({
          chatId: this.chatId,
          err: redactSecrets(e?.description || e?.message || String(e)).slice(0, 200),
        }, 'sendMessageDraft failed; falling back to message edits');
        this.useDraft = false;
        this.useGroupEdit = typeof this.api?.editMessageText === 'function';
        this.animEnabled = false;
        this._stopAnimTimer();
        if (!this.useGroupEdit || !this.isCurrent() || this.stopped) return;
      }
    }
    if (!this.useGroupEdit || this.stopped || !this.isCurrent()) return;
    const slice = sliceUtf16Safe(text, 3500);
    if (!this.previewMessageId) {
      try {
        const msg = await this.api.sendMessage(this.chatId, slice, {
          ...this._threadOpts(),
          ...this._replyOpts(),
          link_preview_options: { is_disabled: true },
        });
        this.previewMessageId = msg?.message_id || null;
        this.lastSentText = slice;
        this.lastFlushAt = Date.now();
      } catch (e) {
        if (!this._recordRateLimit(e, 'sendMessage')) {
          this.logger?.warn?.({
            chatId: this.chatId,
            err: redactSecrets(e?.description || e?.message || String(e)).slice(0, 200),
          }, 'Preview sendMessage failed');
        }
      }
      return;
    }
    if (slice !== this.lastSentText) {
      try {
        await this.api.editMessageText(this.chatId, this.previewMessageId, slice, {
          link_preview_options: { is_disabled: true },
        });
        this.lastSentText = slice;
        this.lastFlushAt = Date.now();
      } catch (e) {
        if (this._recordRateLimit(e, 'editMessageText')) return;
        const msg = String(e?.description || e?.message || '');
        if (/message to edit not found|message_id_invalid/i.test(msg)) {
          this.previewMessageId = null;
          this.useGroupEdit = false;
          this._stopAnimTimer();
          this.logger?.warn?.({
            chatId: this.chatId,
            err: redactSecrets(msg).slice(0, 200),
          }, 'Preview message missing; disabling further edits');
          return;
        }
        if (!/message is not modified/i.test(msg)) {
          this.logger?.warn?.({
            chatId: this.chatId,
            messageId: this.previewMessageId,
            err: redactSecrets(msg).slice(0, 200),
          }, 'Preview editMessageText failed');
        }
      }
    }
  }

  async _deletePreview() {
    const id = this.previewMessageId;
    this.previewMessageId = null;
    if (id && typeof this.api?.deleteMessage === 'function') {
      await this.api.deleteMessage(this.chatId, id).catch(() => {});
    }
  }

  stop() {
    this.stopped = true;
    if (this.typingTimer) { clearInterval(this.typingTimer); this.typingTimer = null; }
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    this._clearThinkingTimer();
    this._stopAnimTimer();
  }

  async finalize(finalText) {
    this.stop();
    if (this.inFlight) await this.inFlight.catch(() => {});
    if (!finalText || !String(finalText).trim() || !this.isCurrent()) {
      await this._deletePreview();
      return false;
    }
    const remainingBackoff = Math.min(15000, Math.max(0, this._getRetryUntil() - Date.now()));
    if (remainingBackoff > 0) {
      await new Promise((r) => {
        const timer = setTimeout(r, remainingBackoff);
        timer.unref?.();
      });
      if (!this.isCurrent()) {
        await this._deletePreview();
        return false;
      }
    }
    const input = clampTelegramText(finalText, 12000);
    if (this.previewMessageId) {
      const chunks = splitUtf16Safe(input, 3500);
      let editedOk = true;
      if (chunks[0] !== this.lastSentText) {
        try {
          await this.api.editMessageText(this.chatId, this.previewMessageId, chunks[0], {
            link_preview_options: { is_disabled: true },
          });
        } catch (err) {
          const retrySec = extractRetryAfterSec(err);
          if (retrySec > 0 && retrySec <= 35) {
            this.logger?.warn?.({ chatId: this.chatId, retryAfter: retrySec, method: 'finalize.editMessageText' }, 'Final edit rate-limited; retrying');
            await new Promise((r) => {
              const timer = setTimeout(r, Math.ceil((retrySec + 0.5) * 1000));
              timer.unref?.();
            });
            if (!this.isCurrent()) {
              await this._deletePreview();
              return false;
            }
            try {
              await this.api.editMessageText(this.chatId, this.previewMessageId, chunks[0], {
                link_preview_options: { is_disabled: true },
              });
            } catch (err2) {
              if (!/message is not modified/i.test(String(err2?.description || err2?.message || ''))) {
                editedOk = false;
              }
            }
          } else if (!/message is not modified/i.test(String(err?.description || err?.message || ''))) {
            editedOk = false;
          }
        }
      }
      if (!editedOk) {
        await this._deletePreview();
        if (!this.isCurrent()) return false;
        const sent = await sendText(this.api, this.chatId, input, { threadId: this.threadId, replyTo: this.replyTo });
        this.publishedMessageId = sent?.[0]?.message_id || null;
        return true;
      }
      this.publishedMessageId = this.previewMessageId;
      this.previewMessageId = null;
      if (chunks.length > 1) {
        await sendText(this.api, this.chatId, chunks.slice(1).join(''), { threadId: this.threadId });
      }
      return true;
    }
    const sent = await sendText(this.api, this.chatId, input, { threadId: this.threadId, replyTo: this.replyTo });
    this.publishedMessageId = sent?.[0]?.message_id || null;
    return true;
  }

  async abort() {
    this.stop();
    if (this.inFlight) await this.inFlight.catch(() => {});
    await this._deletePreview();
  }
}
