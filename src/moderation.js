import { randomBytes } from 'node:crypto';
import { BoundedCooldown, escapeHtml, parseUntilDate, formatDateRu, formatDurationRu } from './util.js';

export const WARN_LIMIT = 3;
export const WARN_LIMIT_MUTE_SECONDS = 86400;

const EXPLICIT_BAN_RE = /(?:^|[^\p{L}\p{N}_])(забан\p{L}*|бан|бань|разбан\p{L}*|анбан|ban|unban)(?=[^\p{L}\p{N}_]|$)/iu;
const BAN_NEGATION_OR_QUESTION_RE = /\?|(?:^|[^\p{L}\p{N}_])(?:не\s+(?:за|раз)?бан\p{L}*|не\s+надо|ненадо|не\s+стоит|не\s+нужно|без\s+бана|передумал\p{L}*|отмена|почему|зачем|разве|можно\s+ли|стоит\s+ли|положен\p{L}*)(?=[^\p{L}\p{N}_]|$)/iu;

const UNMUTE_PERMISSIONS = Object.freeze({
  can_send_messages: true,
  can_send_audios: true,
  can_send_documents: true,
  can_send_photos: true,
  can_send_videos: true,
  can_send_video_notes: true,
  can_send_voice_notes: true,
  can_send_polls: true,
  can_send_other_messages: true,
  can_add_web_page_previews: true,
  can_change_info: true,
  can_invite_users: true,
  can_pin_messages: true,
  can_manage_topics: true,
});

/**
 * System-level ban gate: ban/unban tools only unlock when a configured staff ID
 * (ADMIN_IDS or OWNER_IDS) explicitly addresses Tali with an unquoted ban/unban order.
 */
export function canUnlockBan(run, isStaff) {
  if (!run?.explicit || !run?.isAdmin) return false;
  const trustedSender = Boolean(run.message?.isTrustedAdminChat && Number.isSafeInteger(run.message?.senderChatId) && run.message.senderChatId < 0);
  if (run.message?.anonymous && !trustedSender) return false;
  const actorId = trustedSender ? run.message.senderChatId : run.message?.userId;
  if (typeof isStaff === 'function' && !isStaff(actorId)) return false;
  const authored = String(run.message?.authoredText ?? run.message?.text ?? '');
  if (BAN_NEGATION_OR_QUESTION_RE.test(authored)) return false;
  return EXPLICIT_BAN_RE.test(authored);
}

export const REASONS = {
  threat: 'Возможная прямая угроза участнику',
  personal_data: 'Возможное раскрытие чужих личных данных',
  harassment: 'Возможная травля, срач или жёсткие личные оскорбления',
  flamewar: 'Срач в чате, перешедший рамки дозволенного',
  mother_insult: 'Личное оскорбление матери участника',
  spam: 'Возможный спам или флуд-атака',
  advertising: 'Возможная навязчивая реклама',
  prohibited_media: 'Медиа требуют проверки администратора',
  unsafe_link: 'Возможная опасная ссылка',
  provocation: 'Возможная провокация или имитация администрации',
  review: 'Требуется проверка контекста администратором',
};

export class Moderation {
  constructor({ config, api, database, now = Date.now }) {
    Object.assign(this, { config, api, database, now });
    this.cooldown = new BoundedCooldown(5000, now);
    this.pending = new Map();
    this.volatileWarnings = new Map();
    this.emergencies = new Map();
    this.deterministicMutes = new Map();
    this.targetLocks = new Map();
  }

  options(run) { return run.message.threadId ? { message_thread_id: run.message.threadId } : {}; }

  async ping(run, category = 'review', force = false) {
    const chatId = run.message.chatId;
    const reportedUserId = Number.isSafeInteger(run.decision?.reportedUserId) && run.decision.reportedUserId > 0
      ? run.decision.reportedUserId
      : null;
    const reportedByUserId = Number.isSafeInteger(run.decision?.reportedByUserId) && run.decision.reportedByUserId > 0
      ? run.decision.reportedByUserId
      : null;
    const subjectUserId = reportedUserId ?? run.message.userId;
    const cooldownKey = `${chatId}:${subjectUserId}:${category}`;
    if (!force && this.cooldown.isCoolingDown(cooldownKey)) {
      return { notified: false, note: 'Администраторы уже уведомлены недавно' };
    }
    const mentions = [...this.config.adminIds].map((id) => `<a href="tg://user?id=${id}">Администратор</a>`).join(' ');
    const usernames = (this.config.adminUsernames || []).map((name) => `@${name}`).join(' ');
    // No model-written free text: do not re-publish doxxing payloads in an alert.
    const group = run.decision.activation === 'chat' || category === 'flamewar';
    const evidence = (group ? (run.decision.chatEvidenceMessageIds || run.decision.evidenceMessageIds) : run.decision.evidenceMessageIds)?.slice(-5) || [run.message.messageId];
    let subject;
    if (group) {
      subject = 'Общая проверка разговора';
    } else if (reportedUserId !== null) {
      const reporterNote = reportedByUserId && reportedByUserId !== reportedUserId
        ? ` (жалоба от: <a href="tg://user?id=${reportedByUserId}">${reportedByUserId}</a>)`
        : '';
      subject = `Автор сообщения: <a href="tg://user?id=${reportedUserId}">${reportedUserId}</a>${reporterNote}`;
    } else {
      subject = `Автор: <a href="tg://user?id=${run.message.userId}">${run.message.userId}</a>`;
    }
    const text = `${mentions} ${usernames}\n${REASONS[category] || REASONS.review}.\n${subject}. Сообщения: ${evidence.join(', ')}. Чувствительные данные не цитируются.`;
    await this.api.sendMessage(chatId, text, {
      ...this.options(run), parse_mode: 'HTML',
    });
    if (!force) this.cooldown.set(cooldownKey, this.config.ADMIN_PING_COOLDOWN_MS);
    return { notified: true };
  }

  isOwner(userId) {
    return Boolean(this.config.ownerIds?.has(userId));
  }

  isTrustedAdminChat(senderChatId) {
    return Number.isSafeInteger(senderChatId) && senderChatId < 0 && Boolean(this.config.adminSenderChatIds?.has(senderChatId));
  }

  isStaff(actorId) {
    return this.config.adminIds.has(actorId) || this.isOwner(actorId) || this.isTrustedAdminChat(actorId);
  }

  async assertTarget(chatId, userId) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || this.isStaff(userId)) throw new Error('Цель защищена или недопустима');
    const member = await this.api.getChatMember(chatId, userId);
    if (['creator', 'administrator', 'left', 'kicked'].includes(member.status) || member.user?.is_bot) throw new Error('Нельзя применить действие к администратору, боту или отсутствующему участнику');
    return member;
  }

  requireAdmin(actorId) {
    if (!this.isStaff(actorId)) throw new Error('Нужны права администратора (ADMIN_IDS) или владельца (OWNER_IDS)');
  }

  prune() {
    const now = this.now();
    for (const [id, value] of this.pending) if (value.expires <= now) this.pending.delete(id);
    for (const [id, value] of this.volatileWarnings) {
      const alive = value.filter((w) => w.expiresAt === null || w.expiresAt > now);
      if (alive.length) this.volatileWarnings.set(id, alive); else this.volatileWarnings.delete(id);
    }
    for (const [id, value] of this.emergencies) if (value.until * 1000 + 3600000 < now) this.emergencies.delete(id);
    for (const [id, value] of this.deterministicMutes) if (value.until * 1000 + 3600000 < now) this.deterministicMutes.delete(id);
  }

  async deterministicMute(run, directive) {
    const key = directive?.reason === 'flamewar'
      ? `${run.message?.chatId}:flamewar`
      : `${run.message?.chatId}:${run.message?.userId}`;
    return this.withTargetLock(key, () => this.applyDeterministicMute(run, directive));
  }

  async withTargetLock(keyOrRun, action) {
    const key = typeof keyOrRun === 'string'
      ? keyOrRun
      : `${keyOrRun.message?.chatId}:${keyOrRun.message?.userId}`;
    const previous = this.targetLocks.get(key) || Promise.resolve();
    const operation = previous.catch(() => {}).then(action);
    this.targetLocks.set(key, operation);
    try { return await operation; }
    finally { if (this.targetLocks.get(key) === operation) this.targetLocks.delete(key); }
  }

  async applyDeterministicMute(run, directive) {
    this.prune();
    if (this.config.ALGORITHMIC_MUTE_ENABLED === false) throw new Error('Алгоритмические муты выключены');
    const isFlamewar = directive?.reason === 'flamewar';
    const validDuration = isFlamewar ? directive?.seconds === 300 : [600, 1800].includes(directive?.seconds);
    if (!directive || directive.action !== 'mute' || !validDuration) throw new Error('Недопустимое алгоритмическое действие');
    const { message } = run;
    if (!message || message.anonymous || !Number.isSafeInteger(message.userId) || message.userId <= 0) throw new Error('Неоднозначный автор');
    if (directive.chatId !== message.chatId || directive.userId !== message.userId) throw new Error('Алгоритмический чат или автор не совпадает с сообщением');
    if (directive.targetUserId !== undefined && directive.targetUserId !== message.userId) throw new Error('Алгоритмическая цель не совпадает с автором');
    if (run.decision?.targetUserId !== undefined && run.decision.targetUserId !== message.userId) throw new Error('Цель решения не совпадает с автором');
    const evidence = directive.evidenceMessageIds || run.decision?.evidenceMessageIds || [];
    if (!evidence.includes(message.messageId)) throw new Error('Текущее сообщение отсутствует в доказательствах');
    if (this.now() - message.timestamp > 120000 || message.timestamp > this.now() + 5000) throw new Error('Сообщение слишком старое или имеет недостоверное время');
    if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до применения алгоритмического мута');
    if (run.isEvidenceCurrent && !run.isEvidenceCurrent()) throw new Error('Доказательства изменены до применения алгоритмического мута');
    const key = `${message.chatId}:${message.messageId}:${directive.reason || directive.category || 'algorithm'}`;
    if (this.deterministicMutes.has(key)) return { muted: true, duplicate: true, seconds: directive.seconds };

    if (isFlamewar) {
      const targets = Array.isArray(directive.targetUserIds) ? [...new Set(directive.targetUserIds)] : [];
      if (targets.length < 2 || targets.length > 16 || !targets.every((id) => Number.isSafeInteger(id) && id > 0) || !targets.includes(message.userId)) {
        throw new Error('Недопустимый список участников срача');
      }
      const until = Math.floor(this.now() / 1000) + directive.seconds;
      const mutedUserIds = [];
      const skippedUserIds = [];
      for (const uid of targets) {
        if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до применения алгоритмического мута');
        if (run.isEvidenceCurrent && !run.isEvidenceCurrent()) throw new Error('Доказательства изменены до применения алгоритмического мута');
        try {
          const applied = await this.withTargetLock(`${message.chatId}:${uid}`, async () => {
            const member = await this.assertTarget(message.chatId, uid);
            if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до применения алгоритмического мута');
            if (run.isEvidenceCurrent && !run.isEvidenceCurrent()) throw new Error('Доказательства изменены до применения алгоритмического мута');
            if (member.status !== 'member') return false;
            await this.api.restrictChatMember(message.chatId, uid, { can_send_messages: false }, {
              until_date: until, use_independent_chat_permissions: true,
            });
            this.database?.recordSanction?.(message.chatId, uid, 0, 'auto_mute', REASONS.flamewar, directive.seconds, until * 1000, this.now());
            return true;
          });
          if (applied) mutedUserIds.push(uid);
          else skippedUserIds.push(uid);
        } catch (err) {
          if (/изменено|изменены/i.test(err?.message || '')) throw err;
          skippedUserIds.push(uid);
        }
      }
      this.deterministicMutes.set(key, { until });
      while (this.deterministicMutes.size > 5000) this.deterministicMutes.delete(this.deterministicMutes.keys().next().value);
      let notified = false;
      try {
        await this.ping(run, 'flamewar', true);
        if (mutedUserIds.length > 0) {
          const mentions = mutedUserIds.map((id) => `<a href="tg://user?id=${id}">${id}</a>`).join(', ');
          await this.api.sendMessage(
            message.chatId,
            `Срач перешёл рамки дозволенного: мут на 5 минут (${mentions}). Администраторы уведомлены.`,
            { ...this.options(run), parse_mode: 'HTML' },
          );
        }
        notified = true;
      } catch { /* Mutes remain applied even if a notification fails. */ }
      return { muted: mutedUserIds.length > 0, mutedUserIds, skippedUserIds, duplicate: false, seconds: directive.seconds, notified };
    }

    const member = await this.assertTarget(message.chatId, message.userId);
    if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до применения алгоритмического мута');
    if (run.isEvidenceCurrent && !run.isEvidenceCurrent()) throw new Error('Доказательства изменены до применения алгоритмического мута');
    if (member.status !== 'member') throw new Error('Участник уже ограничен; существующие ограничения не заменяются');
    const until = Math.floor(this.now() / 1000) + directive.seconds;
    await this.api.restrictChatMember(message.chatId, message.userId, { can_send_messages: false }, {
      until_date: until, use_independent_chat_permissions: true,
    });
    this.deterministicMutes.set(key, { until });
    while (this.deterministicMutes.size > 5000) this.deterministicMutes.delete(this.deterministicMutes.keys().next().value);
    const category = directive.category === 'unsafe_link' || directive.reason === 'confirmed_phishing' ? 'unsafe_link' : 'spam';
    this.database?.recordSanction?.(message.chatId, message.userId, 0, 'auto_mute', REASONS[category] || directive.reason, directive.seconds, until * 1000, this.now());
    let notified = false;
    try {
      await this.ping(run, category, category === 'unsafe_link');
      await this.api.sendMessage(message.chatId, `Алгоритмическая проверка: мут на ${directive.seconds / 60} минут. Администраторы уведомлены.`, this.options(run));
      notified = true;
    } catch { /* The mute remains applied even if a notification fails. */ }
    return { muted: true, duplicate: false, seconds: directive.seconds, notified };
  }

  async emergencyMute(run, category, options = {}) {
    return this.withTargetLock(run, () => this.applyEmergencyMute(run, category, options));
  }

  async _deleteEmergencyMessages(chatId, messageIds) {
    const deletedMessageIds = [];
    if (typeof this.api?.deleteMessage !== 'function') return deletedMessageIds;
    for (const id of messageIds) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      try {
        await this.api.deleteMessage(chatId, id);
        deletedMessageIds.push(id);
      } catch { /* best-effort deletion; never suppress protective mute */ }
    }
    return deletedMessageIds;
  }

  async applyEmergencyMute(run, category, options = {}) {
    this.prune();
    const isMotherInsult = category === 'mother_insult';
    if (!this.config.EMERGENCY_MUTE_ENABLED || !['threat', 'personal_data', 'mother_insult'].includes(category)) {
      throw new Error('Нет независимого срочного сигнала детектора');
    }
    if (run.message.anonymous || (run.decision.targetUserId !== undefined && run.decision.targetUserId !== run.message.userId)) throw new Error('Неоднозначный автор или цель срочного сигнала');
    if (isMotherInsult) {
      const hasMotherMark = (run.decision?.marks || []).some((mark) =>
        mark.rule === 'mother_insult_candidate' && mark.evidenceMessageIds?.includes(run.message.messageId));
      if (!hasMotherMark) throw new Error('Нет независимого сигнала оскорбления матери для текущего сообщения');
    } else {
      if (!run.decision.urgent) throw new Error('Нет независимого срочного сигнала детектора');
      if (run.decision.urgentCategories && !run.decision.urgentCategories.includes(category)) throw new Error('Причина не подтверждена срочным детектором');
      if (run.decision.urgentEvidenceMessageIds && !run.decision.urgentEvidenceMessageIds.includes(run.message.messageId)) throw new Error('Текущее сообщение отсутствует в срочных доказательствах');
    }
    if (this.now() - run.message.timestamp > 120000) throw new Error('Сообщение уже слишком старое для срочного мута');
    if (run.message.timestamp > this.now() + 5000) throw new Error('Недостоверное время сообщения');
    const { chatId, userId } = run.message;
    const shouldDelete = !isMotherInsult && (options?.deleteMessage === true || (options?.deleteMessage !== false && category === 'personal_data'));
    const key = isMotherInsult ? `${chatId}:${userId}:mother:${run.message.messageId}` : `${chatId}:${userId}`;
    const existing = this.emergencies.get(key);
    if (existing) {
      // If a sibling emergency Tali already muted this author seconds ago, still
      // immediately delete any newly leaked personal_data message from them.
      if (category === 'personal_data' && shouldDelete && existing.messageIds && !existing.messageIds.has(run.message.messageId)) {
        await this.assertTarget(chatId, userId);
        if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до удаления');
        const deletedMessageIds = await this._deleteEmergencyMessages(chatId, [run.message.messageId]);
        const deleted = deletedMessageIds.length > 0;
        existing.messageIds.add(run.message.messageId);
        let notified = false;
        try {
          await this.ping(run, category, false);
          notified = true;
        } catch { /* ignore notification errors */ }
        run.onEmergencyAction?.({
          userId, messageId: run.message.messageId, action: 'emergency_delete',
          category, muted: false, deleted, deletedMessageIds, notified,
        });
        return { muted: false, alreadyMuted: true, deleted, deletedMessageIds, seconds: 0, notified };
      }
      throw new Error('Защитный мут уже применялся; повтор решает администратор');
    }
    const member = await this.assertTarget(chatId, userId);
    if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до применения мута');
    if (member.status !== 'member') {
      if (category === 'personal_data' && shouldDelete && member.status === 'restricted') {
        const deletedMessageIds = await this._deleteEmergencyMessages(chatId, [run.message.messageId]);
        const deleted = deletedMessageIds.length > 0;
        const until = Math.floor(this.now() / 1000) + this.config.EMERGENCY_MUTE_SECONDS;
        this.emergencies.set(key, { until, messageIds: new Set([run.message.messageId]) });
        while (this.emergencies.size > 2000) this.emergencies.delete(this.emergencies.keys().next().value);
        let notified = false;
        try {
          await this.ping(run, category, true);
          if (deleted) {
            await this.api.sendMessage(
              chatId,
              'Сообщение с личными данными удалено (участник уже имел ограничения). Администраторы уведомлены.',
              this.options(run),
            );
          }
          notified = true;
        } catch { /* ignore notification errors */ }
        run.onEmergencyAction?.({
          userId, messageId: run.message.messageId, action: 'emergency_delete',
          category, muted: false, alreadyRestricted: true, deleted, deletedMessageIds, notified,
        });
        return { muted: false, alreadyRestricted: true, deleted, deletedMessageIds, seconds: 0, notified };
      }
      throw new Error('Участник уже ограничен; не заменяю существующие ограничения');
    }
    const seconds = isMotherInsult ? 900 : this.config.EMERGENCY_MUTE_SECONDS;
    const until = Math.floor(this.now() / 1000) + seconds;
    await this.api.restrictChatMember(chatId, userId, { can_send_messages: false }, { until_date: until, use_independent_chat_permissions: true });
    const deletedMessageIds = shouldDelete ? await this._deleteEmergencyMessages(chatId, [run.message.messageId]) : [];
    const deleted = deletedMessageIds.length > 0;
    this.database?.recordSanction?.(chatId, userId, 0, 'auto_mute', REASONS[category] || category, seconds, until * 1000, this.now());
    this.emergencies.set(key, { until, messageIds: new Set([run.message.messageId]) });
    while (this.emergencies.size > 2000) this.emergencies.delete(this.emergencies.keys().next().value);
    if (isMotherInsult) run.motherInsultMuted = true;
    // Alert failure must not be mistaken for failure to mute: return both outcomes.
    let notified = false;
    try {
      await this.ping(run, category, true);
      if (!isMotherInsult) {
        const notice = deleted
          ? (category === 'personal_data'
            ? `Сообщение с личными данными удалено, применён защитный мут на ${seconds} секунд. Окончательное решение — за администратором.`
            : `Нарушающее сообщение удалено, применён защитный мут на ${seconds} секунд. Окончательное решение — за администратором.`)
          : `Применён защитный мут на ${seconds} секунд. Окончательное решение — за администратором.`;
        await this.api.sendMessage(chatId, notice, this.options(run));
      }
      notified = true;
    } catch { /* caller will also receive notification status */ }
    run.onEmergencyAction?.({
      userId, messageId: run.message.messageId, action: 'emergency_mute',
      category, muted: true, deleted, deletedMessageIds, seconds, notified,
    });
    return { muted: true, deleted, deletedMessageIds, seconds, notified };
  }

  async propose(run, { action, userId, category, seconds = null }) {
    this.prune();
    const visible = run.visibleUserIds;
    if (!visible.has(userId)) throw new Error('Цель отсутствует в доступном контексте');
    await this.assertTarget(run.message.chatId, userId);
    if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до создания предложения');
    if (!['warn', 'mute', 'ban', 'delete'].includes(action)) throw new Error('Недопустимое действие');
    if (seconds !== null && (!Number.isInteger(seconds) || seconds < 30 || seconds > 31536000)) throw new Error('Недопустимая длительность');
    if (['mute', 'ban'].includes(action) && seconds !== null && seconds < 60) throw new Error('Мут/бан: минимум 60 секунд во избежание бессрочного ограничения Telegram');
    if (action === 'mute' && seconds === null) throw new Error('Для мута нужна длительность');
    const id = randomBytes(12).toString('hex');
    const request = { chatId: run.message.chatId, userId, action, category, seconds, messageId: run.message.messageId,
      isCurrent: run.isCurrent, expires: this.now() + 600000 };
    if (action === 'delete' && userId !== run.message.userId) throw new Error('Удалить можно только текущее проверяемое сообщение');
    this.pending.set(id, request);
    while (this.pending.size > 200) this.pending.delete(this.pending.keys().next().value);
    try {
      await this.api.sendMessage(request.chatId,
        `Запрос администратору: ${action}, участник ${userId}. ${REASONS[category] || REASONS.review}. ${seconds ? `Срок: ${seconds} сек.` : 'Без срока (если применимо).'} Самостоятельно не выполнено.`,
        { ...this.options(run), reply_markup: { inline_keyboard: [[
          { text: 'Подтвердить', callback_data: `mod:yes:${id}` }, { text: 'Отклонить', callback_data: `mod:no:${id}` },
        ]] } });
    } catch (error) { this.pending.delete(id); throw error; }
    try {
      await this.ping(run, category);
    } catch { /* Keep pending buttons live even if administrator ping fails. */ }
    return { pending: true, expiresInSeconds: 600 };
  }

  async confirm({ id, accepted, actorId, chatId }) {
    this.requireAdmin(actorId); this.prune();
    const request = this.pending.get(id);
    if (!request || request.chatId !== chatId) throw new Error('Запрос истёк или принадлежит другому чату');
    this.pending.delete(id); // Consume before awaiting API; no double-confirm race.
    if (!accepted) return { declined: true };
    if (request.isCurrent && !request.isCurrent()) throw new Error('Исходное сообщение изменено или удалено из памяти; нужна новая проверка');
    if (request.action === 'delete') {
      await this.api.deleteMessage(chatId, request.messageId); return { deleted: true };
    }
    return this.adminAction({ ...request, actorId });
  }

  async staffModerate(run, { action, userId, seconds = null, untilIso = null, reason } = {}) {
    const trustedSender = Boolean(
      run.message?.isTrustedAdminChat
      && !run.message?.isAutomaticForward
      && this.isTrustedAdminChat(run.message?.senderChatId),
    );
    if (!run.explicit || !run.isAdmin || (run.message?.anonymous && !trustedSender)) {
      throw new Error('Прямая модерация через Тали доступна только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
    }
    const actorId = trustedSender ? run.message.senderChatId : run.message.userId;
    this.requireAdmin(actorId);
    if ((action === 'ban' || action === 'unban') && !canUnlockBan(run, (id) => this.isStaff(id))) {
      throw new Error('Бан заблокирован на уровне системы: требуется прямое обращение от администратора (ADMIN_IDS) или владельца (OWNER_IDS) с явной командой бана.');
    }
    if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('Нужен корректный числовой ID пользователя.');
    if (action !== 'unban' && run.visibleUserIds && !run.visibleUserIds.has(userId)) {
      throw new Error('Цель не найдена в контексте чата, реплае или упоминаниях.');
    }
    return this.adminAction({
      chatId: run.message.chatId,
      userId,
      actorId,
      action,
      seconds,
      untilIso,
      reason: reason || 'По решению администратора',
      threadId: run.message.threadId || 0,
      isCurrent: run.isCurrent,
    });
  }

  async adminAction({ chatId, userId, actorId, action, seconds = null, untilIso = null, category = 'review', reason, threadId = 0, isCurrent }) {
    this.requireAdmin(actorId);
    let resolvedSeconds = seconds;
    if (resolvedSeconds === null && untilIso) {
      const parsed = parseUntilDate(untilIso, { now: this.now(), minimum: action === 'warn' ? 30 : 60 });
      resolvedSeconds = parsed.seconds;
    }
    if (resolvedSeconds !== null && (!Number.isSafeInteger(resolvedSeconds) || resolvedSeconds < 30 || resolvedSeconds > 31536000)) {
      throw new Error('Недопустимая длительность');
    }
    return this.withTargetLock(`${chatId}:${userId}`, async () => {
      if (action === 'unban') {
        if (!Number.isSafeInteger(userId) || userId <= 0 || this.isStaff(userId)) throw new Error('Недопустимый ID для разбана');
        if (isCurrent && !isCurrent()) throw new Error('Исходное сообщение изменено; нужна новая проверка');
        await this.api.unbanChatMember(chatId, userId, { only_if_banned: true });
        this.database?.recordSanction?.(chatId, userId, actorId, 'unban', reason || 'Разбан по решению администратора', null, null, this.now());
        return { unbanned: true, userId };
      }
      if (action === 'clearwarns') {
        if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('Недопустимый ID');
        if (isCurrent && !isCurrent()) throw new Error('Исходное сообщение изменено; нужна новая проверка');
        const cleared = this.clearWarnings(chatId, userId, actorId);
        return { cleared: true, count: cleared, userId };
      }
      await this.assertTarget(chatId, userId);
      if (isCurrent && !isCurrent()) throw new Error('Исходное сообщение изменено; нужна новая проверка');
      const text = reason || REASONS[category] || REASONS.review;
      const msgOpts = threadId ? { message_thread_id: threadId, parse_mode: 'HTML' } : { parse_mode: 'HTML' };
      if (action === 'warn') {
        const now = this.now();
        const expiresAt = resolvedSeconds === null ? null : now + resolvedSeconds * 1000;
        let warningId = null;
        let activeCount = 1;
        let persisted = false;
        if (typeof this.database?.addSanctionWarning === 'function') {
          const res = this.database.addSanctionWarning(chatId, userId, actorId, text, expiresAt, now);
          warningId = res.id;
          activeCount = res.activeCount;
          persisted = true;
        } else if (this.database?.enabled?.(chatId)) {
          warningId = Number(this.database.addWarning(chatId, userId, actorId, text, expiresAt));
          activeCount = this.database.warnings(chatId, userId, now).length;
          persisted = true;
        } else {
          this.prune();
          const key = `${chatId}:${userId}`;
          const list = this.volatileWarnings.get(key) || [];
          const next = [...list, { reason: text, expiresAt }].slice(-50);
          this.volatileWarnings.set(key, next);
          activeCount = next.length;
          while (this.volatileWarnings.size > 2000) this.volatileWarnings.delete(this.volatileWarnings.keys().next().value);
        }
        let autoMuted = false;
        let autoMuteUntil = null;
        if (activeCount >= WARN_LIMIT) {
          const muteUntil = Math.floor(now / 1000) + WARN_LIMIT_MUTE_SECONDS;
          try {
            await this.api.restrictChatMember(chatId, userId, { can_send_messages: false }, {
              until_date: muteUntil, use_independent_chat_permissions: true,
            });
            autoMuted = true;
            autoMuteUntil = muteUntil * 1000;
            this.database?.recordSanction?.(chatId, userId, actorId, 'auto_mute', `Достигнут лимит варнов (${activeCount}/${WARN_LIMIT})`, WARN_LIMIT_MUTE_SECONDS, autoMuteUntil, now);
          } catch { /* warn still recorded even if Telegram mute fails */ }
        }
        const durationText = resolvedSeconds === null ? 'Бессрочное.' : `До ${formatDateRu(expiresAt)} (${formatDurationRu(resolvedSeconds)}).`;
        const escalationText = autoMuted ? `\nДостигнут лимит варнов (${activeCount}/${WARN_LIMIT}): выдан автоматический мут на 24 часа.` : '';
        await this.api.sendMessage(
          chatId,
          `<a href="tg://user?id=${userId}">Участник ${userId}</a>: предупреждение${warningId ? ` #${warningId}` : ''} (${activeCount}/${WARN_LIMIT}). ${escapeHtml(text)}. ${durationText}${escalationText}`,
          msgOpts,
        );
        return { warned: true, warningId, activeWarnings: activeCount, warnLimit: WARN_LIMIT, autoMuted, expiresAt, persisted };
      }
      if (action === 'mute') {
        if (!Number.isInteger(resolvedSeconds) || resolvedSeconds < 60 || resolvedSeconds > 31536000) throw new Error('Длительность мута: минимум 60 секунд');
        const until = Math.floor(this.now() / 1000) + resolvedSeconds;
        await this.api.restrictChatMember(chatId, userId, { can_send_messages: false }, {
          until_date: until, use_independent_chat_permissions: true,
        });
        this.database?.recordSanction?.(chatId, userId, actorId, 'mute', text, resolvedSeconds, until * 1000, this.now());
        return { muted: true, userId, seconds: resolvedSeconds, until: until * 1000, untilFormatted: formatDateRu(until * 1000) };
      }
      if (action === 'unmute') {
        await this.api.restrictChatMember(chatId, userId, { ...UNMUTE_PERMISSIONS }, { use_independent_chat_permissions: false });
        this.database?.recordSanction?.(chatId, userId, actorId, 'unmute', text, null, null, this.now());
        return { unmuted: true, userId };
      }
      if (action === 'ban') {
        if (resolvedSeconds !== null && (!Number.isInteger(resolvedSeconds) || resolvedSeconds < 60 || resolvedSeconds > 31536000)) throw new Error('Длительность бана: минимум 60 секунд');
        const until = resolvedSeconds === null ? null : Math.floor(this.now() / 1000) + resolvedSeconds;
        await this.api.banChatMember(chatId, userId, until === null ? {} : { until_date: until });
        this.database?.recordSanction?.(chatId, userId, actorId, 'ban', text, resolvedSeconds, until ? until * 1000 : null, this.now());
        return { banned: true, userId, seconds: resolvedSeconds, until: until ? until * 1000 : null };
      }
      throw new Error('Неизвестное действие');
    });
  }

  warnings(chatId, userId) {
    this.prune();
    const persisted = typeof this.database?.activeWarnings === 'function'
      ? this.database.activeWarnings(chatId, userId, this.now())
      : (this.database?.warnings?.(chatId, userId, this.now()) || []);
    return [...persisted, ...(this.volatileWarnings.get(`${chatId}:${userId}`) || [])];
  }

  removeWarning(chatId, userId, warningId, actorId) {
    this.requireAdmin(actorId);
    if (typeof this.database?.removeWarning === 'function') {
      return this.database.removeWarning(chatId, userId, warningId, actorId);
    }
    return 0;
  }

  clearWarnings(chatId, userId, actorId) {
    this.requireAdmin(actorId);
    const volatileCount = (this.volatileWarnings.get(`${chatId}:${userId}`) || []).length;
    this.volatileWarnings.delete(`${chatId}:${userId}`);
    if (typeof this.database?.clearUserWarnings === 'function') {
      return volatileCount + this.database.clearUserWarnings(chatId, userId, actorId);
    }
    if (this.database?.enabled?.(chatId)) this.database.clearWarnings(chatId, userId, actorId);
    return volatileCount;
  }
}
