import { duration, parseUntilDate, formatDateRu, formatDurationRu, sendText, BoundedCooldown } from './util.js';
import { WARN_LIMIT } from './moderation.js';

// Telegram offsets and JS slice both use UTF-16 code units. Preserve the actual
// message for context, but do not attribute a formatted quotation to its sender.
function outsideQuotes(text, entities) {
  const ranges = entities.filter((e) => ['blockquote', 'expandable_blockquote', 'code', 'pre'].includes(e.type))
    .sort((a, b) => a.offset - b.offset);
  if (!ranges.length) return text;
  let result = '', end = 0;
  for (const { offset, length } of ranges) {
    if (offset > end) result += text.slice(end, offset);
    result += '\n'; end = Math.max(end, offset + length);
  }
  return result + text.slice(end);
}

export function normalizeMessage(raw) {
  const text = raw.text || raw.caption || '';
  const entities = raw.entities || raw.caption_entities || [];
  const mentions = entities.filter((e) => e.type === 'text_mention').map((e) => e.user.id);
  const mentionedUsernames = entities.filter((e) => e.type === 'mention')
    .map((e) => text.slice(e.offset, e.offset + e.length).replace(/^@/u, '').toLowerCase()).slice(0, 100);
  const urls = entities.flatMap((entity) => {
    if (entity.type === 'text_link' && typeof entity.url === 'string') return [entity.url];
    if (entity.type === 'url') return [text.slice(entity.offset, entity.offset + entity.length)];
    return [];
  }).slice(0, 32);
  const media = raw.photo ? { kind: 'photo' } : raw.document ? { kind: 'document' } : raw.voice ? { kind: 'voice', duration: raw.voice.duration } : undefined;
  return {
    chatId: raw.chat.id, userId: raw.from?.id || 0, messageId: raw.message_id,
    threadId: raw.message_thread_id || 0, timestamp: raw.date * 1000, editedAt: raw.edit_date ? raw.edit_date * 1000 : undefined,
    text: text.slice(0, 12000), name: [raw.from?.first_name, raw.from?.last_name].filter(Boolean).join(' ').slice(0, 100),
    replyToUserId: raw.reply_to_message?.from?.id,
    username: raw.from?.username?.slice(0, 32),
    mentionedUserIds: mentions, mentionedUsernames, hasMentions: mentions.length > 0 || mentionedUsernames.length > 0,
    urls, media, forwarded: Boolean(raw.forward_origin), authoredText: outsideQuotes(text, entities).slice(0, 12000), isBot: Boolean(raw.from?.is_bot),
    // Anonymous/sender-chat messages must never borrow privileges from from.id.
    anonymous: Boolean(raw.sender_chat),
  };
}

export function isExplicit(raw, botInfo) {
  const text = raw.text || raw.caption || '';
  const entities = raw.entities || raw.caption_entities || [];
  const addressedByName = !raw.forward_origin && /^\s*(?:(?:привет|эй|слушай|hey|hi)[\s,!:—-]+)?(?:тали|tali)(?=$|[\s,!.?:—-])/iu.test(outsideQuotes(text, entities).normalize('NFKC'));
  if (addressedByName) return true;
  if (/^\/ai(?:@[a-zA-Z0-9_]+)?(?:\s|$)/i.test(text)) {
    const command = text.split(/\s/)[0];
    return !command.includes('@') || command.split('@')[1].toLowerCase() === botInfo.username.toLowerCase();
  }
  if (raw.reply_to_message?.from?.id === botInfo.id) return true;
  return entities.some((entity) => entity.type === 'mention' &&
    text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${botInfo.username.toLowerCase()}`);
}

export function commandOf(raw, botInfo) {
  const text = raw.text || '';
  const match = /^\/([a-z]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match || (match[2] && match[2].toLowerCase() !== botInfo.username.toLowerCase())) return null;
  return { name: match[1], args: match[3] || '' };
}

function preservePendingReview(previous, current, messageId, timestamp) {
  if (!previous?.shouldInvoke) return current;
  if (previous.urgent && Date.now() - timestamp <= 120000) {
    const rules = { threat: 'credible_threat', personal_data: 'potential_doxxing' };
    const categories = (previous.urgentCategories || []).filter((category) => (current.marks || [])
      .some((mark) => mark.rule === rules[category] && mark.urgent && mark.evidenceMessageIds?.includes(messageId)));
    if (categories.length) return { ...current, shouldInvoke: true, urgent: true,
      urgentCategories: [...new Set([...(current.urgentCategories || []), ...categories])], urgentEvidenceMessageIds: [messageId] };
  }
  if (current.shouldInvoke) return current;
  const previousRules = new Set((previous.marks || []).filter((mark) => mark.evidenceMessageIds?.includes(messageId)).map((mark) => mark.rule));
  const stillRelevant = (current.marks || []).some((mark) => previousRules.has(mark.rule) && mark.evidenceMessageIds?.includes(messageId));
  return stillRelevant ? { ...current, shouldInvoke: true, activation: previous.activation,
    ...(previous.activation === 'chat' ? { chatEvidenceMessageIds: previous.chatEvidenceMessageIds } : {}) } : current;
}

export async function downloadImage(api, token, raw, maxBytes) {
  const candidate = raw.photo?.at(-1) || (raw.document?.mime_type?.startsWith('image/') ? raw.document : null);
  if (!candidate) return null;
  if (candidate.file_size > maxBytes) throw new Error('Image too large');
  const file = await api.getFile(candidate.file_id);
  if (!file.file_path || file.file_size > maxBytes) throw new Error('Image unavailable or too large');
  // Never log this URL: it contains the Telegram credential.
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path.split('/').map(encodeURIComponent).join('/')}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new Error('Telegram download failed');
  const chunks = []; let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('Image too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class TelegramController {
  constructor({ bot, config, detector, context, agent, moderation, database, worker, linkSafety, logger }) {
    Object.assign(this, { bot, config, detector, context, agent, moderation, database, worker, linkSafety, logger });
    this.cooldown = new BoundedCooldown();
    this.active = new Set(); this.running = 0; this.ocrPending = 0; this.linkPending = 0;
    this.activeReviews = new Map(); this.followUps = new Map();
    this.tasks = new Set(); this.stopping = false;
    this.pendingContext = new Map();
    this.sequence = 0;
  }

  launch(task) {
    if (this.stopping) return;
    const promise = Promise.resolve().then(task).catch(() => this.logger.warn('Background task failed; sensitive details omitted'));
    this.tasks.add(promise);
    promise.finally(() => this.tasks.delete(promise));
  }

  flushTriggerContext(key) {
    const pending = this.pendingContext.get(key);
    if (!pending) return;
    clearTimeout(pending.timer); this.pendingContext.delete(key);
    pending.run.contextReady = true;
    this.launch(() => this.invoke(pending.run));
  }

  scheduleTriggerContext(run) {
    const key = `${run.message.chatId}:${run.message.threadId || 0}:${run.message.messageId}`;
    if (this.pendingContext.has(key)) return;
    if (this.pendingContext.size >= 16) this.flushTriggerContext(this.pendingContext.keys().next().value);
    const pending = { run, observed: new Set(), timer: null };
    this.pendingContext.set(key, pending);
    // Cap total wait relative to original message timestamp so repeated edits cannot starve review indefinitely.
    const maxWait = Math.max(0, (run.message.timestamp + this.config.TRIGGER_CONTEXT_WAIT_MS * 2) - Date.now());
    const waitMs = Math.min(this.config.TRIGGER_CONTEXT_WAIT_MS, maxWait);
    pending.timer = setTimeout(() => this.flushTriggerContext(key), waitMs);
    pending.timer.unref();
    // OCR may have delayed scheduling while the conversation continued.
    const rows = this.context.getAround(run.message.chatId, run.message.messageId, {
      before: 0, after: this.config.TRIGGER_CONTEXT_AFTER, threadId: run.message.threadId,
    });
    for (const row of rows) if (row.messageId > run.message.messageId) pending.observed.add(row.messageId);
    if (pending.observed.size >= this.config.TRIGGER_CONTEXT_AFTER) this.flushTriggerContext(key);
  }

  cancelTriggerContext(message) {
    const key = `${message.chatId}:${message.threadId || 0}:${message.messageId}`;
    const pending = this.pendingContext.get(key);
    if (pending) { clearTimeout(pending.timer); this.pendingContext.delete(key); }
    return pending?.run;
  }

  observeTriggerContext(message) {
    for (const [key, pending] of this.pendingContext) {
      if (pending.run.message.chatId !== message.chatId || (pending.run.message.threadId || 0) !== (message.threadId || 0)
        || message.messageId <= pending.run.message.messageId) continue;
      pending.observed.add(message.messageId);
      if (pending.observed.size >= this.config.TRIGGER_CONTEXT_AFTER) this.flushTriggerContext(key);
    }
  }

  async checkLinks(message) {
    if (!this.context.isCurrent(message)) return;
    const report = await this.linkSafety.checkMessage(message);
    if (!this.context.isCurrent(message)) return;
    if (!report.deterministicAction) {
      if (report.adminAlert?.required) await this.moderation.ping({
        message, decision: { evidenceMessageIds: report.adminAlert.evidenceMessageIds || [message.messageId] },
      }, 'unsafe_link');
      return;
    }
    const decision = {
      chatId: message.chatId, userId: message.userId, targetUserId: message.userId,
      evidenceMessageIds: report.deterministicAction.evidenceMessageIds,
    };
    try {
      await this.moderation.deterministicMute({
        message, decision, isAdmin: message.isAdmin, isCurrent: () => this.context.isCurrent(message),
      }, { ...report.deterministicAction, category: report.adminAlert?.category || 'unsafe_link' });
    } catch {
      // A protected/already restricted member must not suppress a real link alert.
      await this.moderation.ping({ message, decision }, 'unsafe_link');
    }
  }

  install() {
    this.bot.on('callback_query:data', async (ctx) => {
      if (!this.config.allowedChats.has(ctx.chat?.id)) return ctx.answerCallbackQuery({ text: 'Чат не разрешён' });
      const match = /^mod:(yes|no):([a-f0-9]{24})$/.exec(ctx.callbackQuery.data);
      if (!match) return ctx.answerCallbackQuery();
      try {
        const result = await this.moderation.confirm({ id: match[2], accepted: match[1] === 'yes', actorId: ctx.from.id, chatId: ctx.chat.id });
        await ctx.answerCallbackQuery({ text: result.declined ? 'Отклонено' : 'Выполнено' });
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] });
      } catch { await ctx.answerCallbackQuery({ text: 'Нет прав, запрос истёк или действие недоступно', show_alert: true }); }
    });
    this.bot.on(['message', 'edited_message'], async (ctx) => {
      const raw = ctx.message || ctx.editedMessage;
      if (!this.config.allowedChats.has(raw.chat.id) || !raw.from || raw.from.is_bot) return;
      const message = normalizeMessage(raw);
      message.revision = ++this.sequence;
      const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
      message.isOwner = !message.anonymous && effectiveOwners.has(message.userId);
      message.isAdmin = !message.anonymous && (message.isOwner || this.config.adminIds.has(message.userId));
      if (!message.anonymous && Number.isSafeInteger(message.userId) && message.userId > 0) {
        try {
          this.database?.recordUserActivity?.(message.chatId, {
            userId: message.userId, username: message.username, name: message.name,
            timestamp: message.timestamp, isEdit: Boolean(raw.edit_date),
          });
          const replied = raw.reply_to_message?.from;
          if (replied && !replied.is_bot && !raw.reply_to_message?.sender_chat && Number.isSafeInteger(replied.id) && replied.id > 0) {
            this.database?.recordUserActivity?.(message.chatId, {
              userId: replied.id,
              username: replied.username,
              name: [replied.first_name, replied.last_name].filter(Boolean).join(' '),
              timestamp: (raw.reply_to_message.date || raw.date) * 1000,
              isEdit: true,
            });
          }
        } catch { /* Never block message processing on stats write failure */ }
      }
      message.mentionedUserIds = [...new Set([...message.mentionedUserIds, ...message.mentionedUsernames
        .map((username) => this.context.resolveUsername(message.chatId, username) ?? this.database?.findUserByUsername?.(message.chatId, username))
        .filter(Number.isSafeInteger)])];
      const previousPending = this.cancelTriggerContext(message);
      const messageKey = `${message.chatId}:${message.messageId}`;
      const previousActive = this.activeReviews.get(messageKey);
      const command = commandOf(raw, this.bot.botInfo);
      this.context.add(message);
      const knownCommand = command && ['start', 'help', 'ping', 'status', 'marks', 'db', 'remember', 'notes', 'forget', 'warn', 'unwarn', 'mute', 'ban', 'unmute', 'unban', 'warnings', 'clearwarns'].includes(command.name);
      if (knownCommand && this.tasks.size < 50 && this.cooldown.take(`command:${message.chatId}:${message.userId}`, 1500)) {
        this.launch(() => this.command(ctx, raw, message, command));
      }
      const explicit = isExplicit(raw, this.bot.botInfo);
      const decision = preservePendingReview(previousPending?.decision || previousActive?.decision,
        this.detector.observe(message), message.messageId, message.timestamp);
      const run = { message, decision, explicit: explicit && !knownCommand, isAdmin: message.isAdmin, isOwner: message.isOwner,
        replacesActive: Boolean(previousActive), isCurrent: () => this.context.isCurrent(message) };
      if (decision.deterministicAction) {
        const evidence = decision.deterministicAction.evidenceMessageIds.map((id) => this.context.getMessage(message.chatId, id));
        run.isEvidenceCurrent = () => evidence.length > 0 && evidence.every((row) => row && this.context.isCurrent(row));
      }
      this.observeTriggerContext(message);
      const hasDeterministicAction = Boolean(decision.deterministicAction);
      const hasLinks = message.urls.length > 0 || /https?:\/\/|(?:^|\s)(?:www\.|t\.me\/)/iu.test(message.text);
      if (this.linkSafety && this.config.ALGORITHMIC_MUTE_ENABLED && hasLinks
        && this.linkPending < this.config.LINK_CHECK_MAX_QUEUE && this.tasks.size < 50) {
        this.linkPending++;
        this.launch(async () => {
          try { await this.checkLinks(message); }
          catch { this.logger.warn({ chatId: message.chatId, messageId: message.messageId }, 'Link reputation check unavailable; no sanction inferred'); }
          finally { this.linkPending--; }
        });
      }
      const image = raw.photo || raw.document?.mime_type?.startsWith('image/');
      if (image && this.config.OCR_ENABLED && this.ocrPending < this.config.OCR_MAX_QUEUE &&
          this.cooldown.take(`ocr:${message.chatId}:${message.userId}`, 1500)) {
        this.ocrPending++;
        // Text urgency must not wait behind OCR. The image may provide a second independent decision.
        const textUrgent = decision.urgent && decision.shouldInvoke;
        const dispatched = textUrgent || hasDeterministicAction;
        if (dispatched) this.launch(() => this.invoke({ ...run, message: structuredClone(message), decision: structuredClone(decision) }));
        this.launch(async () => {
          try {
            const buffer = await downloadImage(this.bot.api, this.config.TELEGRAM_BOT_TOKEN, raw, this.config.OCR_MAX_BYTES);
            if (buffer) {
              const ocr = await this.worker.ocr(buffer);
              if (!this.context.isCurrent(message)) return;
              message.media = { ...message.media, ocrText: ocr.text, ocrConfidence: ocr.confidence };
              this.context.add(message);
              const enriched = this.detector.observe(message);
              run.decision = dispatched ? enriched : preservePendingReview(decision, enriched, message.messageId, message.timestamp);
            }
          } catch {
            this.logger.warn({ chatId: message.chatId, messageId: message.messageId }, 'OCR unavailable; image not considered safe or classified');
            if (explicit && !textUrgent) await sendText(this.bot.api, message.chatId, 'Не удалось извлечь текст из изображения. Могу разобрать подпись, но не подтверждаю содержимое картинки.', { threadId: message.threadId });
          } finally { this.ocrPending--; }
          if (!dispatched) await this.invoke(run);
          else if (run.decision.urgent && run.decision.shouldInvoke) await this.invoke({ ...run, explicit: false });
        });
      } else this.launch(() => this.invoke(run));
    });
  }

  async invoke(run) {
    const c = this.config;
    if (!this.context.isCurrent(run.message)) return;
    if (run.decision.deterministicAction) {
      try {
        if (c.ALGORITHMIC_MUTE_ENABLED) await this.moderation.deterministicMute(run, run.decision.deterministicAction);
      } catch {
        this.logger.warn('Algorithmic action unavailable; independent review is preserved');
        await this.moderation.ping(run, 'review').catch(() => {});
      }
      // Spam/flamewar enforcement and urgent/mother-insult semantic review are independent decisions.
      const hasMotherCandidate = (run.decision.marks || []).some((m) => m.rule === 'mother_insult_candidate');
      if (c.ALGORITHMIC_MUTE_ENABLED && !run.explicit && !run.decision.urgent && !hasMotherCandidate) return;
      run = { ...run, decision: { ...run.decision, deterministicAction: null } };
    }
    if (!run.explicit && !run.decision.shouldInvoke) return;
    if (!run.explicit && !run.decision.urgent && !run.contextReady && c.TRIGGER_CONTEXT_AFTER > 0) {
      this.scheduleTriggerContext(run);
      return;
    }
    if (run.explicit && !this.cooldown.take(`request:${run.message.chatId}:${run.message.userId}`, c.EXPLICIT_COOLDOWN_MS)) return;
    const key = `${run.message.chatId}:${run.message.threadId}:${run.message.userId}`;
    if (this.active.has(key) || this.running >= c.MAX_CONCURRENT_RUNS) {
      if (this.active.has(key) && run.decision.shouldInvoke
        && (run.replacesActive || this.activeReviews.has(`${run.message.chatId}:${run.message.messageId}`))) {
        this.followUps.set(key, run); // At most one latest replacement per active run.
        return;
      }
      if (!run.explicit || run.decision.urgent) await this.moderation.ping(run, 'review');
      else if (run.explicit) await sendText(this.bot.api, run.message.chatId, 'Сейчас обрабатываю другие запросы. Повторите чуть позже.', { threadId: run.message.threadId });
      return;
    }
    this.active.add(key); this.running++;
    const messageKey = `${run.message.chatId}:${run.message.messageId}`;
    this.activeReviews.set(messageKey, run);
    try {
      const output = await this.agent.run(run);
      // Automatic moderation only speaks through fixed templates, except for a
      // brief clapback after a confirmed personal mother-insult mute.
      const allowClapback = Boolean(run.motherInsultMuted) && !run.decision.urgent;
      if (output && (run.explicit || allowClapback) && !run.decision.urgent && this.context.isCurrent(run.message)) {
        const reply = allowClapback && !run.explicit ? output.slice(0, 300) : output;
        await sendText(this.bot.api, run.message.chatId, reply, { threadId: run.message.threadId, replyTo: run.message.messageId });
      }
    } catch {
      this.logger.error({ chatId: run.message.chatId, messageId: run.message.messageId }, 'Agent request failed; credentials and payload omitted');
      if (!run.explicit || run.decision.urgent) await this.moderation.ping(run, 'review');
      if (run.explicit) await sendText(this.bot.api, run.message.chatId, 'Модель сейчас недоступна или превышен лимит. Попробуйте позже.', { threadId: run.message.threadId });
    } finally {
      this.active.delete(key); this.running--;
      if (this.activeReviews.get(messageKey) === run) this.activeReviews.delete(messageKey);
      const followUp = this.followUps.get(key);
      this.followUps.delete(key);
      if (followUp) this.launch(() => this.invoke({ ...followUp, explicit: false, replacesActive: false }));
    }
  }

  parseSanctionTimeAndReason(args, { permanent = false, minimum = 60 } = {}) {
    const trimmed = String(args || '').trim();
    if (!trimmed) throw new Error('Укажите срок: 5m, 2h, 3d или «до ДД.ММ.ГГГГ [ЧЧ:ММ]».');
    const untilMatch = /^до\s+(\d{1,2}\.\d{1,2}(?:\.\d{2,4})?(?:\s+\d{1,2}:\d{2})?|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?)(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (untilMatch) {
      const { seconds } = parseUntilDate(untilMatch[1], { minimum });
      return { seconds, reason: (untilMatch[2] || '').trim().slice(0, 500) || 'По решению администратора' };
    }
    const [time, ...words] = trimmed.split(/\s+/);
    const seconds = duration(time, { permanent });
    return { seconds, reason: words.join(' ').slice(0, 500) || 'По решению администратора' };
  }

  roleInfo(userId) {
    const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
    if (effectiveOwners.has(userId)) {
      return {
        level: 3,
        title: 'Уровень 3 — Владелец бота',
        rights: 'полный доступ (модерация, прямые команды Тали, SQL БД, заметки, sandbox-инструменты, иммунитет от детектора и санкций)',
      };
    }
    if (this.config.adminIds.has(userId)) {
      return {
        level: 2,
        title: 'Уровень 2 — Администратор',
        rights: 'модерация участников (/warn, /mute, /ban, /unmute, /unban, /unwarn, /clearwarns, приказы Тали), подтверждение санкций, /marks, защита от автомутов',
      };
    }
    return {
      level: 1,
      title: 'Уровень 1 — Обычный участник',
      rights: 'общение с Тали (/ai, веб-поиск), /status (свой профиль), /ping',
    };
  }

  formatUserStatus(chatId, userId, fallback = {}) {
    const role = this.roleInfo(userId);
    const profile = typeof this.database?.getUserProfile === 'function'
      ? this.database.getUserProfile(chatId, userId)
      : { userId, username: null, displayName: null, firstSeen: null, lastSeen: null, messageCount: 0, totalWarns: 0, totalMutes: 0, totalBans: 0, mutedUntil: null, activeWarnings: [], recentSanctions: [] };
    const warnings = typeof this.moderation?.warnings === 'function'
      ? this.moderation.warnings(chatId, userId)
      : (profile.activeWarnings || []);
    const name = profile.displayName || fallback.name || `Пользователь ${userId}`;
    const uname = profile.username || fallback.username;
    const header = uname ? `${name} (@${uname}, ID: ${userId})` : `${name} (ID: ${userId})`;
    const statusLine = profile.mutedUntil ? `Мут до ${formatDateRu(profile.mutedUntil)}` : 'Активен';
    const lines = [
      `Профиль: ${header}`,
      `Роль: ${role.title}`,
      `Права: ${role.rights}`,
      `Статус: ${statusLine}`,
      `Активные варны: ${warnings.length} / ${WARN_LIMIT} (всего за всё время: ${Math.max(profile.totalWarns, warnings.length)})`,
    ];
    if (warnings.length) {
      for (const w of warnings.slice(0, 5)) {
        const exp = w.expires_at ?? w.expiresAt;
        const idTag = w.id ? `#${w.id} ` : '';
        lines.push(`  • ${idTag}${w.reason} (${exp ? `до ${formatDateRu(exp)}` : 'бессрочно'})`);
      }
    }
    lines.push(`Статистика: сообщений ${profile.messageCount}, мутов ${profile.totalMutes}, банов ${profile.totalBans}`);
    if (profile.firstSeen) {
      lines.push(`В чате с: ${formatDateRu(profile.firstSeen)} | Последняя активность: ${formatDateRu(profile.lastSeen)}`);
    }
    if (profile.recentSanctions?.length) {
      lines.push('Последние санкции:');
      for (const s of profile.recentSanctions.slice(0, 3)) {
        const dur = s.seconds ? ` (${formatDurationRu(s.seconds)})` : '';
        lines.push(`  • [${formatDateRu(s.created_at)}] ${s.action}${dur}: ${s.reason}`);
      }
    }
    return lines.join('\n');
  }

  async command(ctx, raw, message, { name, args }) {
    const reply = (text) => sendText(this.bot.api, message.chatId, text, { threadId: message.threadId, replyTo: message.messageId });
    if (['start', 'help'].includes(name)) return reply('Позвать: «Тали, что такое ChatGPT?», /ai вопрос, @упоминание или ответ на сообщение бота.\n/status — ваш профиль, права и варны; /ping — позвать администратора.\nАдминам (ADMIN_IDS): /status [реплай/@user/ID], /marks (ответом), /warn, /unwarn ID, /mute, /ban (срок: 5m/2h/3d, «до ДД.ММ.ГГГГ ЧЧ:ММ» или permanent), /unmute, /unban ID, /warnings, /clearwarns, а также приказы Тали обычным текстом («Тали, замуть его на 2 часа / до 25 ноября»).\nВладельцу (OWNER_IDS): /db on|off|status, /remember текст, /notes, /forget ID и sandbox-инструменты.');
    if (name === 'ping') {
      if (!this.cooldown.take(`ping:${message.chatId}:${message.userId}`, 60000)) return;
      return this.moderation.ping({ message, decision: {} }, 'review');
    }
    if (name === 'status') {
      let targetId = message.userId;
      let fallback = { name: message.name, username: message.username };
      const arg = args.trim();
      const repliedUser = raw.reply_to_message?.from;
      const wantsOther = Boolean((repliedUser && !raw.reply_to_message?.sender_chat && repliedUser.id !== message.userId) || arg);
      if (wantsOther) {
        if (!message.isAdmin) return reply('Просматривать статус других участников могут только администраторы (ADMIN_IDS) и владелец (OWNER_IDS). Вызовите /status без ответа, чтобы увидеть свой профиль.');
        if (repliedUser && !raw.reply_to_message?.sender_chat) {
          targetId = repliedUser.id;
          fallback = { name: [repliedUser.first_name, repliedUser.last_name].filter(Boolean).join(' '), username: repliedUser.username };
        } else if (/^\d+$/.test(arg)) {
          targetId = Number(arg);
          fallback = {};
        } else if (arg.startsWith('@')) {
          const uname = arg.slice(1).toLowerCase();
          const resolved = this.context.resolveUsername(message.chatId, uname) ?? this.database?.findUserByUsername?.(message.chatId, uname);
          if (!Number.isSafeInteger(resolved)) return reply(`Пользователь ${arg} не найден в истории чата.`);
          targetId = resolved;
          fallback = { username: uname };
        } else {
          return reply('Использование: /status (ответом на сообщение, @username или числовой ID).');
        }
      }
      let out = this.formatUserStatus(message.chatId, targetId, fallback);
      if (message.isAdmin && !wantsOther) {
        const tracked = typeof this.database?.countTrackedUsers === 'function' ? this.database.countTrackedUsers(message.chatId) : 0;
        const sqlEnabled = typeof this.database?.enabled === 'function' ? this.database.enabled(message.chatId) : false;
        out += `\n\nБот: готов. Задач: ${this.running}. Пользователей в базе чата: ${tracked}. SQL-заметки: ${sqlEnabled ? 'вкл' : 'выкл'}. OCR: ${this.config.OCR_ENABLED ? 'вкл' : 'выкл'}. Модель: ${this.config.LLM_MODEL || this.config.LLM_PROVIDER}.`;
      }
      return reply(out);
    }
    if (!message.isAdmin) return reply('Эта команда доступна только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
    const ownerOnlyCommands = new Set(['db', 'remember', 'notes', 'forget']);
    if (ownerOnlyCommands.has(name) && !message.isOwner) {
      return reply('Эта команда доступна только владельцу бота (OWNER_IDS).');
    }
    try {
      if (name === 'marks') {
        const userId = raw.reply_to_message?.from?.id || message.userId;
        return reply(JSON.stringify(this.detector.snapshot(message.chatId, userId), null, 2).slice(0, 10000));
      }
      if (name === 'db') {
        if (!['on', 'off', 'status'].includes(args)) return reply('/db on|off|status');
        if (args !== 'status') this.database.setEnabled(message.chatId, message.userId, args === 'on');
        return reply(`SQL-заметки: ${this.database.enabled(message.chatId) ? 'включены' : 'выключены'}. Профили и варны сохраняются постоянно.`);
      }
      if (name === 'remember') return reply(`Сохранена заметка #${this.database.remember(message.chatId, message.userId, args)}`);
      if (name === 'notes') return reply(JSON.stringify(this.database.notes(message.chatId, message.userId), null, 2));
      if (name === 'forget') {
        if (!/^\d+$/.test(args)) return reply('/forget ID');
        return reply(`Удалено: ${this.database.forget(message.chatId, message.userId, Number(args))}`);
      }
      if (name === 'unban') {
        if (!/^\d+$/.test(args)) return reply('/unban ID');
        const id = Number(args);
        await this.moderation.adminAction({ chatId: message.chatId, userId: id, actorId: message.userId, action: 'unban', threadId: message.threadId });
        return reply('Участник разблокирован.');
      }
      if (name === 'unwarn') {
        if (!/^\d+$/.test(args.trim())) return reply('/unwarn ID_варна');
        const targetId = raw.reply_to_message?.from?.id || null;
        const removed = this.moderation.removeWarning(message.chatId, targetId, Number(args.trim()), message.userId);
        return reply(removed ? `Варн #${args.trim()} снят.` : `Варн #${args.trim()} не найден.`);
      }
      const target = raw.reply_to_message?.from;
      if (!target || raw.reply_to_message.sender_chat) return reply('Выполните эту команду ответом на сообщение участника.');
      if (name === 'warnings') return reply(this.formatUserStatus(message.chatId, target.id, { name: [target.first_name, target.last_name].filter(Boolean).join(' '), username: target.username }));
      if (name === 'clearwarns') {
        const count = this.moderation.clearWarnings(message.chatId, target.id, message.userId);
        return reply(`Снято активных варнов: ${count}.`);
      }
      if (name === 'unmute') {
        await this.moderation.adminAction({ chatId: message.chatId, userId: target.id, actorId: message.userId, action: 'unmute', threadId: message.threadId });
        return reply('Мут снят; восстановлены стандартные права чата.');
      }
      if (['warn', 'mute', 'ban'].includes(name)) {
        const { seconds, reason } = this.parseSanctionTimeAndReason(args, { permanent: name !== 'mute', minimum: name === 'warn' ? 30 : 60 });
        const outcome = await this.moderation.adminAction({
          chatId: message.chatId, userId: target.id, actorId: message.userId,
          action: name, seconds, reason, threadId: message.threadId,
        });
        return reply(`Выполнено: ${JSON.stringify(outcome)}`);
      }
      return reply('Неизвестная команда. /help');
    } catch (error) {
      // Known application validation errors contain no tokens; API errors may contain request data.
      const safe = error.constructor === Error && !/https?:|token|Bearer/i.test(error.message) ? error.message : 'Действие не выполнено. Проверьте права бота и параметры команды.';
      return reply(safe);
    }
  }

  async stop() {
    this.stopping = true;
    for (const pending of this.pendingContext.values()) clearTimeout(pending.timer);
    this.pendingContext.clear();
    await Promise.allSettled([...this.tasks]);
  }
}
