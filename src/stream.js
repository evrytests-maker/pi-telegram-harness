import { sendText } from './util.js';

export const TOOL_LABELS = {
  read_context: 'читаю контекст чата...',
  web_search: 'ищу в сети...',
  read_web: 'открываю страницу...',
  staff_moderate: 'выполняю команду модерации...',
  ping_admin: 'зову админов...',
  request_moderation: 'готовлю запрос админам...',
  emergency_mute: 'выдаю экстренный мут...',
  admin_database: 'работаю с базой...',
  bash: 'выполняю команду в песочнице...',
  read: 'читаю файл...',
  write: 'записываю файл...',
  edit: 'редактирую файл...',
  grep: 'ищу по файлам...',
  find: 'ищу файлы...',
  ls: 'смотрю папку...',
};

export function toolStatusLabel(name) {
  return TOOL_LABELS[name] || 'работаю с инструментом...';
}

/**
 * Streams live tool status and generated text to Telegram, plus keeps the
 * native "typing" chat action alive while the agent is working.
 * Uses Bot API `sendMessageDraft` in private chats and falls back to
 * throttled `sendMessage` + `editMessageText` in groups/supergroups.
 */
export class TelegramLiveStream {
  constructor({
    api,
    chatId,
    threadId = 0,
    replyTo,
    chatType = 'group',
    isCurrent = () => true,
    draftIntervalMs = 250,
    editIntervalMs = 700,
    typingIntervalMs = 4000,
    logger = null,
  }) {
    Object.assign(this, {
      api, chatId, threadId, replyTo, chatType, isCurrent,
      draftIntervalMs, editIntervalMs, typingIntervalMs, logger,
    });
    this.useDraft = chatType === 'private' && typeof api?.sendMessageDraft === 'function';
    this.useGroupEdit = !this.useDraft && typeof api?.editMessageText === 'function';
    this.draftId = Math.floor(Math.random() * 0x7ffffffe) + 1;
    this.actions = [];
    this.shownTool = false;
    this.latestText = '';
    this.lastSentText = '';
    this.previewMessageId = null;
    this.stopped = false;
    this.typingTimer = null;
    this.flushTimer = null;
    this.inFlight = null;
    this.pendingFlush = false;
    this.pendingImmediate = false;
    this.lastFlushAt = 0;
  }

  _threadOpts() {
    return this.threadId ? { message_thread_id: this.threadId } : {};
  }

  _replyOpts() {
    return this.replyTo ? { reply_parameters: { message_id: this.replyTo, allow_sending_without_reply: true } } : {};
  }

  start() {
    if (this.stopped || typeof this.api?.sendChatAction !== 'function') return;
    const sendTyping = () => {
      if (this.stopped || !this.isCurrent()) return;
      this.api.sendChatAction(this.chatId, 'typing', this._threadOpts())
        .catch((e) => this.logger?.warn?.({ chatId: this.chatId, err: e?.description || e?.message }, 'sendChatAction failed'));
    };
    sendTyping();
    this.typingTimer = setInterval(sendTyping, this.typingIntervalMs);
    this.typingTimer.unref?.();
  }

  onProgress(event) {
    if (!event || this.stopped || !this.isCurrent()) return;
    if (event.type === 'tool') {
      const label = event.label || toolStatusLabel(event.toolName);
      if (this.actions.at(-1) !== label) {
        this.actions.push(label);
        if (this.actions.length > 4) this.actions.shift();
      }
      this.shownTool = true;
      this.latestText = '';
      this._scheduleFlush(true);
      return;
    }
    if (event.type === 'text') {
      this.latestText = String(event.text || '');
      this._scheduleFlush(false);
    }
  }

  _renderPreview() {
    if (this.latestText) {
      if (!this.useDraft && !this.previewMessageId && !this.shownTool && this.latestText.length < 12) return '';
      return this.latestText;
    }
    if (this.actions.length) return this.actions.map((a) => `> ${a}`).join('\n');
    return '';
  }

  _scheduleFlush(immediate = false) {
    if (this.stopped || !this.isCurrent()) return;
    if (!this.useDraft && !this.useGroupEdit) return;
    if (this.inFlight) {
      this.pendingFlush = true;
      if (immediate) this.pendingImmediate = true;
      return;
    }
    const interval = this.useDraft ? this.draftIntervalMs : this.editIntervalMs;
    if (this.flushTimer) {
      if (!immediate) return;
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this._runFlush();
      return;
    }
    const elapsed = Date.now() - this.lastFlushAt;
    if (immediate || this.lastFlushAt === 0 || elapsed >= interval) {
      this._runFlush();
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this._runFlush();
    }, interval - elapsed);
    this.flushTimer.unref?.();
  }

  _runFlush() {
    if (this.stopped || !this.isCurrent()) return;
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

  async _doSendPreview(text) {
    if (this.stopped || !this.isCurrent()) return;
    if (this.useDraft) {
      const slice = text.slice(0, 4096);
      if (slice === this.lastSentText) return;
      try {
        await this.api.sendMessageDraft(this.chatId, this.draftId, slice, this._threadOpts());
        this.lastSentText = slice;
        this.lastFlushAt = Date.now();
        return;
      } catch (e) {
        this.logger?.warn?.({ chatId: this.chatId, err: e?.description || e?.message }, 'sendMessageDraft failed; falling back to message edits');
        this.useDraft = false;
        this.useGroupEdit = typeof this.api?.editMessageText === 'function';
        if (!this.useGroupEdit || !this.isCurrent() || this.stopped) return;
      }
    }
    if (!this.useGroupEdit || this.stopped || !this.isCurrent()) return;
    const slice = text.slice(0, 3500);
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
        this.logger?.warn?.({ chatId: this.chatId, err: e?.description || e?.message }, 'Preview sendMessage failed');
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
        const msg = String(e?.description || e?.message || '');
        if (!/message is not modified/i.test(msg)) {
          this.logger?.warn?.({ chatId: this.chatId, messageId: this.previewMessageId, err: msg }, 'Preview editMessageText failed');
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
  }

  async finalize(finalText) {
    this.stop();
    if (this.inFlight) await this.inFlight.catch(() => {});
    if (!finalText || !this.isCurrent()) {
      await this._deletePreview();
      return false;
    }
    const input = String(finalText).slice(0, 12000);
    if (this.previewMessageId) {
      const chunks = [];
      for (let offset = 0; offset < input.length; offset += 3500) {
        chunks.push(input.slice(offset, offset + 3500));
      }
      let editedOk = true;
      if (chunks[0] !== this.lastSentText) {
        try {
          await this.api.editMessageText(this.chatId, this.previewMessageId, chunks[0], {
            link_preview_options: { is_disabled: true },
          });
        } catch (err) {
          if (!/message is not modified/i.test(String(err?.description || err?.message || ''))) {
            editedOk = false;
          }
        }
      }
      if (!editedOk) {
        await this._deletePreview();
        await sendText(this.api, this.chatId, input, { threadId: this.threadId, replyTo: this.replyTo });
        return true;
      }
      this.previewMessageId = null;
      if (chunks.length > 1) {
        await sendText(this.api, this.chatId, chunks.slice(1).join(''), { threadId: this.threadId, replyTo: this.replyTo });
      }
      return true;
    }
    await sendText(this.api, this.chatId, input, { threadId: this.threadId, replyTo: this.replyTo });
    return true;
  }

  async abort() {
    this.stop();
    if (this.inFlight) await this.inFlight.catch(() => {});
    await this._deletePreview();
  }
}
