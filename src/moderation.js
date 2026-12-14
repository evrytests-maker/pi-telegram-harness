import { randomBytes } from 'node:crypto';
import { BoundedCooldown, escapeHtml, extractRetryAfterSec, parseUntilDate, formatDateRu, formatDurationRu, isChatTelegramAdmin, isLinkedSenderChat, getChatAdminSet } from './util.js';
import { unquoted } from './triggers/text.js';

export const WARN_LIMIT = 3;
export const WARN_LIMIT_MUTE_SECONDS = 86400;
export const MAX_AUTONOMOUS_MUTE_SECONDS = 1800;
const MAX_STAFF_BULK_DELETE = 1000;
const MAX_AUTO_USER_DELETE = 25;
const MAX_AUTO_BATCH_DELETE = 50;
const MAX_AUTO_LAST_DELETE = 20;
const AUTO_USER_DELETE_FRESHNESS_MS = 3600000;
const MAX_EMERGENCY_TRACKED_MSG_IDS = 50;
const TELEGRAM_DELETE_BATCH_SIZE = 100;
const DELETE_PERM_ERROR_RE = /not enough rights|chat_admin_required|have no rights|need administrator|can't delete/i;

const ACTION_LABELS_RU = Object.freeze({
  warn: 'предупреждение',
  mute: 'мут',
  ban: 'бан',
  delete: 'удаление сообщения',
  unmute: 'снятие мута',
  unban: 'разбан',
  clearwarns: 'снятие предупреждений',
});

const CATEGORY_LABELS_RU = Object.freeze({
  threat: 'угроза',
  personal_data: 'личные данные',
  harassment: 'травля / оскорбления',
  flamewar: 'срач в чате',
  mother_insult: 'оскорбление матери',
  spam: 'спам / флуд',
  advertising: 'реклама / скам',
  prohibited_media: 'запрещённые медиа',
  unsafe_link: 'опасная ссылка',
  provocation: 'провокация',
  review: 'проверка контекста',
});

const formatActionRuLocal = (action) => ACTION_LABELS_RU[action] || String(action || '');
const formatCategoryRuLocal = (category) => CATEGORY_LABELS_RU[category] || String(category || '');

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
  if (run.message?.forwarded || run.forwarded) return false;
  const trustedSender = Boolean(run.message?.isTrustedAdminChat && Number.isSafeInteger(run.message?.senderChatId) && run.message.senderChatId < 0);
  if (run.message?.anonymous && !trustedSender) return false;
  const actorId = trustedSender ? run.message.senderChatId : run.message?.userId;
  if (typeof isStaff === 'function' && !isStaff(actorId)) return false;
  const authored = unquoted(String(run.message?.authoredText ?? run.message?.text ?? ''));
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

export const LLM_MUTE_RULES = Object.freeze({
  spam: { defaultSeconds: 1800, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  advertising: { defaultSeconds: 1800, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  flamewar: { defaultSeconds: 300, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  mother_insult: { defaultSeconds: 900, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  harassment: { defaultSeconds: 1800, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  prohibited_media: { defaultSeconds: 1800, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  unsafe_link: { defaultSeconds: 1800, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  provocation: { defaultSeconds: 1800, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  threat: { defaultSeconds: 300, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  personal_data: { defaultSeconds: 300, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
  review: { defaultSeconds: 300, maxSeconds: MAX_AUTONOMOUS_MUTE_SECONDS },
});

export class Moderation {
  constructor({ config, api, database, reports = null, now = Date.now }) {
    Object.assign(this, { config, api, database, reports, now });
    this.cooldown = new BoundedCooldown(5000, now);
    this.pending = new Map();
    this.confirming = new Set();
    this.volatileWarnings = new Map();
    this.emergencies = new Map();
    this.deterministicMutes = new Map();
    this.llmMutes = new Map();
    this.targetLocks = new Map();
    this._chatAuthCache = new Map();
  }

  isShadowMode() {
    return Boolean(this.reports?.isShadowMode?.());
  }

  _findRecentShadowMute(chatId, targetUserId, now) {
    for (const entry of this.llmMutes.values()) {
      if (entry.shadow && entry.chatId === chatId && entry.userId === targetUserId && entry.at + 60000 > now) {
        return entry;
      }
    }
    const emg = this.emergencies.get(`${chatId}:${targetUserId}`);
    if (emg?.shadow && emg.until * 1000 > now) {
      return emg;
    }
    const motherPrefix = `${chatId}:${targetUserId}:mother:`;
    for (const [k, v] of this.emergencies) {
      if (k.startsWith(motherPrefix) && v.shadow && v.until * 1000 > now) {
        return v;
      }
    }
    return null;
  }

  _recordAction(entry) {
    try {
      this.reports?.recordAction?.(entry);
    } catch { /* reporting must never break moderation */ }
  }

  _safeRecordSanction(...args) {
    try {
      this.database?.recordSanction?.(...args);
    } catch { /* DB error must not undo applied Telegram sanction or suppress alerts */ }
  }

  _canApplyMute(member) {
    if (!member) return false;
    if (member.status === 'member') return true;
    // Allow muting partially restricted members (e.g. stickers disabled) who can still send text messages.
    return member.status === 'restricted' && member.can_send_messages === true;
  }

  options(run) { return run.message.threadId ? { message_thread_id: run.message.threadId } : {}; }

  async ping(run, category = 'review', force = false, { skipReport = false, targetUserId = null } = {}) {
    const chatId = run.message.chatId;
    const explicitTargetId = Number.isSafeInteger(targetUserId) && targetUserId > 0 ? targetUserId : null;
    const reportedUserId = Number.isSafeInteger(run.decision?.reportedUserId) && run.decision.reportedUserId > 0
      ? run.decision.reportedUserId
      : null;
    const reportedByUserId = Number.isSafeInteger(run.decision?.reportedByUserId) && run.decision.reportedByUserId > 0
      ? run.decision.reportedByUserId
      : null;
    const subjectUserId = explicitTargetId ?? reportedUserId ?? run.message.userId;
    const isCurrentAuthorSubject = subjectUserId === run.message.userId;
    const cooldownKey = `${chatId}:${subjectUserId}:${category}`;
    if (!force && this.cooldown.isCoolingDown(cooldownKey)) {
      return { notified: false, note: 'Администраторы уже уведомлены недавно' };
    }
    const group = run.decision?.activation === 'chat' || category === 'flamewar';
    const evidence = (group ? (run.decision?.chatEvidenceMessageIds || run.decision?.evidenceMessageIds) : run.decision?.evidenceMessageIds)?.slice(-5) || [run.message.messageId];
    const isShadow = this.isShadowMode() && !(run.explicit && run.isAdmin) && !reportedByUserId;
    if (isShadow) {
      if (!force) this.cooldown.set(cooldownKey, this.config.ADMIN_PING_COOLDOWN_MS);
      if (!skipReport) {
        this._recordAction({
          chatId,
          messageId: run.message.messageId,
          targetUserId: subjectUserId > 0 ? subjectUserId : null,
          targetUsername: isCurrentAuthorSubject ? run.message.username : null,
          targetName: isCurrentAuthorSubject ? run.message.name : null,
          actorId: 0,
          mode: 'shadow',
          source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
          action: 'ping_admin',
          category,
          reason: REASONS[category] || REASONS.review,
          messageText: run.message.text || '',
          details: { evidenceMessageIds: evidence },
        });
      }
      return { notified: true, shadow: true };
    }
    const chatAdmins = chatId < 0 ? await getChatAdminSet(this.api, this._chatAuthCache, chatId, { now: this.now }) : null;
    const allStaffIds = [...new Set([...(this.config.adminIds || []), ...(this.config.ownerIds || [])])];
    const scopedIds = chatAdmins ? allStaffIds.filter((id) => chatAdmins.ids.has(id)) : allStaffIds;
    const staffIds = scopedIds.length ? scopedIds : (chatAdmins ? [...(this.config.ownerIds || [])] : allStaffIds);
    const mentions = staffIds.map((id) => `<a href="tg://user?id=${id}">Администратор</a>`).join(' ');
    const rawUsernames = this.config.adminUsernames || [];
    const scopedUsernames = chatAdmins
      ? rawUsernames.filter((name) => chatAdmins.usernames.has(String(name).toLowerCase()))
      : rawUsernames;
    const usernames = scopedUsernames.map((name) => `@${name}`).join(' ');
    // No model-written free text: do not re-publish doxxing payloads in an alert.
    let subject;
    if (group && explicitTargetId === null) {
      subject = 'Общая проверка разговора';
    } else if (reportedUserId !== null && explicitTargetId === null) {
      const reporterNote = reportedByUserId && reportedByUserId !== reportedUserId
        ? ` (жалоба от: <a href="tg://user?id=${reportedByUserId}">${reportedByUserId}</a>)`
        : '';
      subject = `Автор сообщения: <a href="tg://user?id=${reportedUserId}">${reportedUserId}</a>${reporterNote}`;
    } else if (explicitTargetId !== null && explicitTargetId !== run.message.userId) {
      subject = `Участник: <a href="tg://user?id=${explicitTargetId}">${explicitTargetId}</a>`;
    } else {
      subject = `Автор: <a href="tg://user?id=${subjectUserId}">${subjectUserId}</a>`;
    }
    const text = `${mentions} ${usernames}\n${REASONS[category] || REASONS.review}.\n${subject}. Сообщения: ${evidence.join(', ')}. Чувствительные данные не цитируются.`;
    await this.api.sendMessage(chatId, text, {
      ...this.options(run), parse_mode: 'HTML',
    });
    if (!force) this.cooldown.set(cooldownKey, this.config.ADMIN_PING_COOLDOWN_MS);
    if (!skipReport) {
      this._recordAction({
        chatId,
        messageId: run.message.messageId,
        targetUserId: subjectUserId > 0 ? subjectUserId : null,
        targetUsername: isCurrentAuthorSubject ? run.message.username : null,
        targetName: isCurrentAuthorSubject ? run.message.name : null,
        actorId: reportedByUserId || 0,
        mode: 'executed',
        source: reportedByUserId ? 'user_report' : (run.emergencyMode ? 'emergency_llm' : 'moderation_llm'),
        action: 'ping_admin',
        category,
        reason: REASONS[category] || REASONS.review,
        messageText: run.message.text || '',
        details: { evidenceMessageIds: evidence },
      });
    }
    return { notified: true };
  }

  isOwner(userId) {
    const owners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
    return Boolean(owners?.has(userId));
  }

  isTrustedAdminChat(senderChatId) {
    return Number.isSafeInteger(senderChatId) && senderChatId < 0 && Boolean(this.config.adminSenderChatIds?.has(senderChatId));
  }

  isStaff(actorId) {
    return this.config.adminIds.has(actorId) || this.isOwner(actorId) || this.isTrustedAdminChat(actorId);
  }

  async isChatStaff(chatId, actorId) {
    if (this.isOwner(actorId)) return true;
    if (this.isTrustedAdminChat(actorId)) {
      return isLinkedSenderChat(this.api, this._chatAuthCache, chatId, actorId, { now: this.now });
    }
    if (!this.config.adminIds?.has(actorId)) return false;
    if (!Number.isSafeInteger(chatId) || chatId >= 0) return true;
    return isChatTelegramAdmin(this.api, this._chatAuthCache, chatId, actorId, { now: this.now });
  }

  async assertTarget(chatId, userId, { allowLeft = false } = {}) {
    const fallbackStaffProtect = typeof this.api?.getChatMember !== 'function' && this.isStaff(userId);
    if (!Number.isSafeInteger(userId) || userId <= 0 || this.isOwner(userId) || fallbackStaffProtect) {
      throw new Error('Цель защищена или недопустима');
    }
    const member = await this.api.getChatMember(chatId, userId);
    const blocked = allowLeft ? ['creator', 'administrator'] : ['creator', 'administrator', 'left', 'kicked'];
    if (blocked.includes(member.status) || member.user?.is_bot) throw new Error('Нельзя применить действие к администратору, боту или отсутствующему участнику');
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
    for (const [id, value] of this.llmMutes) if (value.at + 3600000 < now) this.llmMutes.delete(id);
  }

  async llmMute(run, args = {}) {
    const targetUserId = Number.isSafeInteger(args?.userId) && args.userId > 0
      ? args.userId
      : run?.message?.userId;
    const key = `${run?.message?.chatId}:${targetUserId}`;
    return this.withTargetLock(key, () => this.applyLlmMute(run, args));
  }

  async applyLlmMute(run, { userId = null, category = 'review', seconds = null, deleteMessage = false, reason = '' } = {}) {
    this.prune();
    if (!run?.message || !Number.isSafeInteger(run.message.chatId)) {
      throw new Error('Некорректный контекст сообщения.');
    }
    const selfDefenseOnly = Boolean(run.selfDefenseOnly);
    if (!selfDefenseOnly && !run.decision?.shouldInvoke && !run.emergencyMode) {
      throw new Error('Автоматический мут доступен только при сигнале детектора или в экстренном режиме.');
    }
    if (!selfDefenseOnly && run.explicit && !run.isAdmin && !run.emergencyMode) {
      throw new Error('Автоматический мут недоступен по обычному запросу участника.');
    }
    const rule = LLM_MUTE_RULES[category];
    if (!rule) throw new Error('Недопустимая категория нарушения для мута.');
    const chatId = run.message.chatId;
    const targetUserId = userId !== null && userId !== undefined ? userId : run.message.userId;
    if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
      throw new Error('Неоднозначный автор или целевой участник.');
    }
    if (selfDefenseOnly && targetUserId !== run.message.userId) {
      throw new Error('В режиме самозащиты можно замутить только автора текущего сообщения.');
    }
    if (targetUserId === run.message.userId && run.message.anonymous) {
      throw new Error('Нельзя применить мут к анонимному отправителю.');
    }
    const isCurrentAuthor = targetUserId === run.message.userId;
    if (!isCurrentAuthor) {
      const visibleUsers = run.visibleUserIds instanceof Set ? run.visibleUserIds : null;
      if (!visibleUsers || !visibleUsers.has(targetUserId)) {
        throw new Error('Участник не найден в прочитанном контексте чата.');
      }
      const decisionOffenders = new Set();
      if (Number.isSafeInteger(run.decision?.targetUserId) && run.decision.targetUserId > 0) {
        decisionOffenders.add(run.decision.targetUserId);
      }
      if (Number.isSafeInteger(run.decision?.reportedUserId) && run.decision.reportedUserId > 0) {
        decisionOffenders.add(run.decision.reportedUserId);
      }
      for (const mark of run.decision?.marks || []) {
        if (Array.isArray(mark?.participantUserIds)) {
          for (const pid of mark.participantUserIds) {
            if (Number.isSafeInteger(pid) && pid > 0) decisionOffenders.add(pid);
          }
        }
      }
      for (const pid of run.decision?.deterministicCandidate?.targetUserIds || []) {
        if (Number.isSafeInteger(pid) && pid > 0) decisionOffenders.add(pid);
      }
      for (const pid of run.decision?.deterministicAction?.targetUserIds || []) {
        if (Number.isSafeInteger(pid) && pid > 0) decisionOffenders.add(pid);
      }

      const hasObservedSource = typeof run.getChatMessages === 'function' || run.observedAuthorIds instanceof Set;
      if (hasObservedSource) {
        const observedAuthors = new Set(decisionOffenders);
        if (run.observedAuthorIds instanceof Set) {
          for (const aid of run.observedAuthorIds) {
            if (Number.isSafeInteger(aid) && aid > 0) observedAuthors.add(aid);
          }
        }
        if (typeof run.getChatMessages === 'function') {
          for (const m of (run.getChatMessages() || [])) {
            if (!m || m.anonymous) continue;
            if (Number.isSafeInteger(m.userId) && m.userId > 0) observedAuthors.add(m.userId);
          }
        }
        if (!observedAuthors.has(targetUserId)) {
          throw new Error('Участник не отправлял наблюдаемых сообщений в текущем контексте чата.');
        }
      } else {
        const mentioned = Array.isArray(run.message.mentionedUserIds) ? run.message.mentionedUserIds : [];
        if (mentioned.includes(targetUserId) && !decisionOffenders.has(targetUserId)) {
          throw new Error('Нельзя применить автоматический мут к участнику только по упоминанию без его сообщений в чате.');
        }
      }
    }
    const now = this.now();
    if (now - run.message.timestamp > 600000 || run.message.timestamp > now + 5000) {
      throw new Error('Сообщение слишком старое для автоматического мута.');
    }
    const baseDefault = selfDefenseOnly
      ? 300
      : ((category === 'threat' || category === 'personal_data')
        ? (this.config.EMERGENCY_MUTE_SECONDS || rule.defaultSeconds)
        : rule.defaultSeconds);
    const requestedSeconds = seconds !== null && seconds !== undefined ? Math.trunc(Number(seconds)) : baseDefault;
    if (!Number.isSafeInteger(requestedSeconds) || requestedSeconds < 60) {
      throw new Error('Длительность мута должна быть не менее 60 секунд.');
    }
    const durationSeconds = selfDefenseOnly
      ? Math.min(requestedSeconds, 300, rule.maxSeconds, MAX_AUTONOMOUS_MUTE_SECONDS)
      : Math.min(requestedSeconds, rule.maxSeconds, MAX_AUTONOMOUS_MUTE_SECONDS);
    const capped = durationSeconds < requestedSeconds;
    const isShadow = this.isShadowMode();
    const dedupeKey = `${chatId}:${targetUserId}:${category}`;
    const existing = this.llmMutes.get(dedupeKey);
    if (existing && existing.at + 60000 > now && Boolean(existing.shadow) === isShadow) {
      return {
        muted: !isShadow,
        ...(isShadow ? { shadow: true, wouldMute: false, wouldDelete: false } : {}),
        duplicate: true,
        userId: targetUserId,
        category,
        seconds: existing.seconds,
        requestedSeconds,
        durationSeconds: existing.seconds,
        capped: existing.seconds < requestedSeconds,
        maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS,
        deleted: false,
        deletedMessageIds: [],
        notified: false,
      };
    }
    if (isShadow) {
      const recentShadow = this._findRecentShadowMute(chatId, targetUserId, now);
      if (recentShadow) {
        const recentDuration = recentShadow.seconds || durationSeconds;
        return {
          muted: false,
          shadow: true,
          duplicate: true,
          wouldMute: false,
          wouldDelete: false,
          userId: targetUserId,
          category,
          seconds: recentDuration,
          requestedSeconds,
          durationSeconds: recentDuration,
          capped: recentDuration < requestedSeconds,
          maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS,
          deleted: false,
          deletedMessageIds: [],
          notified: false,
        };
      }
    }
    const shouldDelete = !selfDefenseOnly && Boolean(deleteMessage) && isCurrentAuthor && Number.isSafeInteger(run.message.messageId) && run.message.messageId > 0;
    const member = await this.assertTarget(chatId, targetUserId, { allowLeft: shouldDelete });
    if (typeof run.isCurrent === 'function' && !run.isCurrent()) {
      throw new Error('Сообщение изменено до применения мута.');
    }
    const canMute = this._canApplyMute(member);
    if (!canMute && !(shouldDelete && ['restricted', 'left', 'kicked'].includes(member.status))) {
      throw new Error('Участник уже ограничен; существующие ограничения не заменяются.');
    }
    const until = Math.floor(now / 1000) + durationSeconds;
    const reasonText = String(reason || '').trim().slice(0, 240) || REASONS[category] || category;
    const source = run.emergencyMode ? 'emergency_llm' : 'moderation_llm';
    if (isShadow) {
      this.llmMutes.set(dedupeKey, {
        at: now, until, seconds: durationSeconds, shadow: true, chatId, userId: targetUserId, messageId: run.message.messageId,
      });
      while (this.llmMutes.size > 5000) this.llmMutes.delete(this.llmMutes.keys().next().value);
      this._recordAction({
        chatId,
        messageId: run.message.messageId,
        targetUserId,
        targetUsername: isCurrentAuthor ? run.message.username : null,
        targetName: isCurrentAuthor ? run.message.name : null,
        actorId: 0,
        mode: 'shadow',
        source,
        action: 'auto_mute',
        category,
        reason: reasonText,
        seconds: canMute ? durationSeconds : null,
        deleted: shouldDelete,
        messageText: isCurrentAuthor ? (run.message.text || '') : '',
        details: { wouldMute: canMute, wouldDelete: shouldDelete, llmDecided: true },
      });
      run.onEmergencyAction?.({
        userId: targetUserId, messageId: run.message.messageId, action: 'moderate_mute',
        category, muted: false, shadow: true, deleted: false, deletedMessageIds: [], seconds: durationSeconds, notified: false,
      });
      return {
        muted: false, shadow: true, wouldMute: canMute, wouldDelete: shouldDelete,
        userId: targetUserId, category, seconds: durationSeconds,
        requestedSeconds, durationSeconds, capped, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS,
        deleted: false, deletedMessageIds: [], notified: false,
      };
    }
    const deletedMessageIds = shouldDelete
      ? await this._deleteEmergencyMessages(chatId, [run.message.messageId])
      : [];
    const deleted = deletedMessageIds.length > 0;
    if (deleted) {
      try { run.onMessagesDeleted?.(deletedMessageIds); } catch { /* cache cleanup must not fail mute */ }
    }
    let muted = false;
    if (canMute) {
      await this.api.restrictChatMember(chatId, targetUserId, { can_send_messages: false }, {
        until_date: until, use_independent_chat_permissions: true,
      });
      muted = true;
      this._safeRecordSanction(chatId, targetUserId, 0, 'auto_mute', reasonText, durationSeconds, until * 1000, now);
    }
    this.llmMutes.set(dedupeKey, {
      at: now, until, seconds: durationSeconds, shadow: false, chatId, userId: targetUserId, messageId: run.message.messageId,
    });
    while (this.llmMutes.size > 5000) this.llmMutes.delete(this.llmMutes.keys().next().value);
    if (category === 'mother_insult' && isCurrentAuthor && muted) run.motherInsultMuted = true;
    this._recordAction({
      chatId,
      messageId: run.message.messageId,
      targetUserId,
      targetUsername: isCurrentAuthor ? run.message.username : null,
      targetName: isCurrentAuthor ? run.message.name : null,
      actorId: 0,
      mode: 'executed',
      source,
      action: 'auto_mute',
      category,
      reason: reasonText,
      seconds: muted ? durationSeconds : null,
      deleted,
      messageText: isCurrentAuthor ? (run.message.text || '') : '',
      details: { muted, deletedMessageIds, llmDecided: true },
    });
    let notified = false;
    try {
      const forcePing = ['threat', 'personal_data', 'unsafe_link', 'prohibited_media', 'advertising'].includes(category);
      await this.ping(run, category, forcePing, { skipReport: true, targetUserId });
      if (category !== 'mother_insult') {
        const dur = formatDurationRu(durationSeconds);
        const notice = muted
          ? (deleted
            ? `Нарушающее сообщение удалено, участнику выдан мут на ${dur}. Администраторы уведомлены.`
            : `Участнику выдан мут на ${dur} (${REASONS[category] || category}). Администраторы уведомлены.`)
          : 'Нарушающее сообщение удалено (участник уже ограничен). Администраторы уведомлены.';
        await this.api.sendMessage(chatId, notice, this.options(run));
      }
      notified = true;
    } catch { /* Mute and deletion remain applied even if notification fails. */ }
    run.onEmergencyAction?.({
      userId: targetUserId, messageId: run.message.messageId, action: 'moderate_mute',
      category, muted, deleted, deletedMessageIds, seconds: muted ? durationSeconds : 0, notified,
    });
    return {
      muted, deleted, deletedMessageIds, duplicate: false,
      userId: targetUserId, category, seconds: muted ? durationSeconds : 0,
      requestedSeconds, durationSeconds, capped, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS,
      untilFormatted: formatDateRu(until * 1000), notified,
    };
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
    if (this.config.ALGORITHMIC_MUTE_ENABLED !== true) throw new Error('Алгоритмические муты выключены');
    const isFlamewar = directive?.reason === 'flamewar';
    const isScamSpam = directive?.reason === 'scam_job_spam';
    const validDuration = isFlamewar
      ? directive?.seconds === 300
      : isScamSpam
        ? (Number.isInteger(directive?.seconds) && directive.seconds >= 60)
        : [600, 1800].includes(directive?.seconds);
    if (!directive || directive.action !== 'mute' || !validDuration) throw new Error('Недопустимое алгоритмическое действие');
    const effectiveSeconds = Math.min(directive.seconds, MAX_AUTONOMOUS_MUTE_SECONDS);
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
    if (this.deterministicMutes.has(key)) return { muted: true, duplicate: true, seconds: effectiveSeconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS };
    const isShadow = this.isShadowMode();

    if (isFlamewar) {
      const targets = Array.isArray(directive.targetUserIds) ? [...new Set(directive.targetUserIds)] : [];
      if (targets.length < 2 || targets.length > 16 || !targets.every((id) => Number.isSafeInteger(id) && id > 0) || !targets.includes(message.userId)) {
        throw new Error('Недопустимый список участников срача');
      }
      const until = Math.floor(this.now() / 1000) + effectiveSeconds;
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
            if (!this._canApplyMute(member)) return false;
            if (!isShadow) {
              await this.api.restrictChatMember(message.chatId, uid, { can_send_messages: false }, {
                until_date: until, use_independent_chat_permissions: true,
              });
              this._safeRecordSanction(message.chatId, uid, 0, 'auto_mute', REASONS.flamewar, effectiveSeconds, until * 1000, this.now());
            }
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
      this._recordAction({
        chatId: message.chatId,
        messageId: message.messageId,
        targetUserId: message.userId,
        targetUsername: message.username,
        targetName: message.name,
        actorId: 0,
        mode: isShadow ? 'shadow' : 'executed',
        source: 'algorithm',
        action: 'auto_mute',
        category: 'flamewar',
        reason: REASONS.flamewar,
        seconds: effectiveSeconds,
        messageText: message.text || '',
        details: { mutedUserIds, skippedUserIds, evidenceMessageIds: evidence },
      });
      if (isShadow) {
        return { muted: false, shadow: true, wouldMuteUserIds: mutedUserIds, mutedUserIds: [], skippedUserIds, duplicate: false, seconds: effectiveSeconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified: false };
      }
      let notified = false;
      try {
        await this.ping(run, 'flamewar', true, { skipReport: true });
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
      return { muted: mutedUserIds.length > 0, mutedUserIds, skippedUserIds, duplicate: false, seconds: effectiveSeconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified };
    }

    const member = await this.assertTarget(message.chatId, message.userId, { allowLeft: isScamSpam });
    if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до применения алгоритмического мута');
    if (run.isEvidenceCurrent && !run.isEvidenceCurrent()) throw new Error('Доказательства изменены до применения алгоритмического мута');

    if (isScamSpam) {
      const until = Math.floor(this.now() / 1000) + effectiveSeconds;
      const canMute = this._canApplyMute(member);
      if (!canMute && !['restricted', 'left', 'kicked'].includes(member.status)) {
        throw new Error('Участник уже ограничен или отсутствует; существующие ограничения не заменяются');
      }
      this.deterministicMutes.set(key, { until });
      while (this.deterministicMutes.size > 5000) this.deterministicMutes.delete(this.deterministicMutes.keys().next().value);
      const scamReason = 'Спам-объявление о «работёнке» / наборе людей';
      if (isShadow) {
        this._recordAction({
          chatId: message.chatId,
          messageId: message.messageId,
          targetUserId: message.userId,
          targetUsername: message.username,
          targetName: message.name,
          actorId: 0,
          mode: 'shadow',
          source: 'scam_filter',
          action: 'scam_mute_delete',
          category: 'advertising',
          reason: scamReason,
          seconds: canMute ? effectiveSeconds : null,
          deleted: true,
          messageText: message.text || '',
          details: { wouldMute: canMute, wouldDelete: true, evidenceMessageIds: evidence },
        });
        return { muted: false, shadow: true, wouldMute: canMute, wouldDelete: true, deleted: false, duplicate: false, seconds: effectiveSeconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified: false };
      }
      // Always delete the scam message first so spam is removed even if restrictChatMember fails.
      const deletedMessageIds = await this._deleteEmergencyMessages(message.chatId, [message.messageId]);
      const deleted = deletedMessageIds.length > 0;
      if (deleted) {
        try { run.onMessagesDeleted?.(deletedMessageIds); } catch { /* cache cleanup must not fail mute */ }
      }
      let muted = false;
      if (canMute) {
        await this.api.restrictChatMember(message.chatId, message.userId, { can_send_messages: false }, {
          until_date: until, use_independent_chat_permissions: true,
        });
        muted = true;
        this._safeRecordSanction(message.chatId, message.userId, 0, 'auto_mute', scamReason, effectiveSeconds, until * 1000, this.now());
      }
      this._recordAction({
        chatId: message.chatId,
        messageId: message.messageId,
        targetUserId: message.userId,
        targetUsername: message.username,
        targetName: message.name,
        actorId: 0,
        mode: 'executed',
        source: 'scam_filter',
        action: 'scam_mute_delete',
        category: 'advertising',
        reason: scamReason,
        seconds: muted ? effectiveSeconds : null,
        deleted,
        messageText: message.text || '',
        details: { muted, deletedMessageIds, evidenceMessageIds: evidence },
      });
      let notified = false;
      try {
        await this.ping(run, 'advertising', true, { skipReport: true });
        const notice = muted
          ? (deleted
            ? `Спам-объявление удалено, автору выдан мут на ${formatDurationRu(effectiveSeconds)}. Администраторы уведомлены.`
            : `Спам-объявление обнаружено, автору выдан мут на ${formatDurationRu(effectiveSeconds)}. Администраторы уведомлены.`)
          : 'Спам-объявление удалено (участник уже ограничен). Администраторы уведомлены.';
        await this.api.sendMessage(message.chatId, notice, this.options(run));
        notified = true;
      } catch { /* Mute and deletion remain applied even if notification fails. */ }
      return { muted, deleted, deletedMessageIds, duplicate: false, seconds: muted ? effectiveSeconds : 0, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified };
    }

    if (!this._canApplyMute(member)) throw new Error('Участник уже ограничен; существующие ограничения не заменяются');
    const until = Math.floor(this.now() / 1000) + effectiveSeconds;
    const category = directive.category === 'unsafe_link' || directive.reason === 'confirmed_phishing' ? 'unsafe_link' : 'spam';
    if (isShadow) {
      this.deterministicMutes.set(key, { until });
      while (this.deterministicMutes.size > 5000) this.deterministicMutes.delete(this.deterministicMutes.keys().next().value);
      this._recordAction({
        chatId: message.chatId,
        messageId: message.messageId,
        targetUserId: message.userId,
        targetUsername: message.username,
        targetName: message.name,
        actorId: 0,
        mode: 'shadow',
        source: category === 'unsafe_link' ? 'link_safety' : 'algorithm',
        action: 'auto_mute',
        category,
        reason: REASONS[category] || directive.reason,
        seconds: effectiveSeconds,
        messageText: message.text || '',
        details: { reasonCode: directive.reason, evidenceMessageIds: evidence },
      });
      return { muted: false, shadow: true, wouldMute: true, duplicate: false, seconds: effectiveSeconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified: false };
    }
    await this.api.restrictChatMember(message.chatId, message.userId, { can_send_messages: false }, {
      until_date: until, use_independent_chat_permissions: true,
    });
    this.deterministicMutes.set(key, { until });
    while (this.deterministicMutes.size > 5000) this.deterministicMutes.delete(this.deterministicMutes.keys().next().value);
    this.database?.recordSanction?.(message.chatId, message.userId, 0, 'auto_mute', REASONS[category] || directive.reason, effectiveSeconds, until * 1000, this.now());
    this._recordAction({
      chatId: message.chatId,
      messageId: message.messageId,
      targetUserId: message.userId,
      targetUsername: message.username,
      targetName: message.name,
      actorId: 0,
      mode: 'executed',
      source: category === 'unsafe_link' ? 'link_safety' : 'algorithm',
      action: 'auto_mute',
      category,
      reason: REASONS[category] || directive.reason,
      seconds: effectiveSeconds,
      messageText: message.text || '',
      details: { reasonCode: directive.reason, evidenceMessageIds: evidence },
    });
    let notified = false;
    try {
      await this.ping(run, category, category === 'unsafe_link', { skipReport: true });
      await this.api.sendMessage(message.chatId, `Алгоритмическая проверка: мут на ${formatDurationRu(effectiveSeconds)}. Администраторы уведомлены.`, this.options(run));
      notified = true;
    } catch { /* The mute remains applied even if a notification fails. */ }
    return { muted: true, duplicate: false, seconds: effectiveSeconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified };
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
    const isShadow = this.isShadowMode();
    const rawExisting = this.emergencies.get(key);
    const existing = rawExisting && (!rawExisting.shadow || isShadow) ? rawExisting : null;
    if (existing) {
      // If a sibling emergency Tali already muted this author seconds ago, still
      // immediately delete any newly leaked personal_data message from them.
      if (category === 'personal_data' && shouldDelete && existing.messageIds && !existing.messageIds.has(run.message.messageId)) {
        await this.assertTarget(chatId, userId, { allowLeft: true });
        if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до удаления');
        const trackEmergencyMessageId = (msgId) => {
          existing.messageIds.add(msgId);
          while (existing.messageIds.size > MAX_EMERGENCY_TRACKED_MSG_IDS) {
            existing.messageIds.delete(existing.messageIds.values().next().value);
          }
        };
        if (isShadow) {
          trackEmergencyMessageId(run.message.messageId);
          this._recordAction({
            chatId,
            messageId: run.message.messageId,
            targetUserId: userId,
            targetUsername: run.message.username,
            targetName: run.message.name,
            actorId: 0,
            mode: 'shadow',
            source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
            action: 'emergency_delete',
            category,
            reason: REASONS[category] || category,
            deleted: true,
            messageText: run.message.text || '',
            details: { alreadyMuted: true, wouldDelete: true },
          });
          run.onEmergencyAction?.({
            userId, messageId: run.message.messageId, action: 'emergency_delete',
            category, muted: false, shadow: true, alreadyMuted: true, deleted: false, deletedMessageIds: [], notified: false,
          });
          return {
            muted: false,
            shadow: true,
            alreadyMuted: true,
            wouldDelete: true,
            category,
            deleted: false,
            deletedMessageIds: [],
            seconds: 0,
            notified: false,
          };
        }
        const deletedMessageIds = await this._deleteEmergencyMessages(chatId, [run.message.messageId]);
        const deleted = deletedMessageIds.length > 0;
        trackEmergencyMessageId(run.message.messageId);
        if (deleted) {
          try { run.onMessagesDeleted?.(deletedMessageIds); } catch { /* cache cleanup must not fail */ }
        }
        this._recordAction({
          chatId,
          messageId: run.message.messageId,
          targetUserId: userId,
          targetUsername: run.message.username,
          targetName: run.message.name,
          actorId: 0,
          mode: 'executed',
          source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
          action: 'emergency_delete',
          category,
          reason: REASONS[category] || category,
          deleted,
          messageText: run.message.text || '',
          details: { deletedMessageIds, alreadyMuted: true },
        });
        let notified = false;
        try {
          await this.ping(run, category, false, { skipReport: true });
          notified = true;
        } catch { /* ignore notification errors */ }
        run.onEmergencyAction?.({
          userId, messageId: run.message.messageId, action: 'emergency_delete',
          category, muted: false, alreadyMuted: true, deleted, deletedMessageIds, notified,
        });
        return { muted: false, alreadyMuted: true, category, deleted, deletedMessageIds, seconds: 0, notified };
      }
      throw new Error('Защитный мут уже применялся; повтор решает администратор');
    }
    const cfgRaw = this.config.EMERGENCY_MUTE_SECONDS;
    const rawSeconds = isMotherInsult
      ? 900
      : (cfgRaw !== undefined && cfgRaw !== null && cfgRaw !== '' && Number.isFinite(Number(cfgRaw)) ? Number(cfgRaw) : 300);
    const seconds = Math.max(60, Math.min(Math.trunc(rawSeconds), MAX_AUTONOMOUS_MUTE_SECONDS));
    const member = await this.assertTarget(chatId, userId, { allowLeft: category === 'personal_data' && shouldDelete });
    if (run.isCurrent && !run.isCurrent()) throw new Error('Сообщение изменено до применения мута');
    if (!this._canApplyMute(member)) {
      if (category === 'personal_data' && shouldDelete && ['restricted', 'left', 'kicked'].includes(member.status)) {
        const deletedMessageIds = isShadow ? [] : await this._deleteEmergencyMessages(chatId, [run.message.messageId]);
        const deleted = deletedMessageIds.length > 0;
        if (deleted) {
          try { run.onMessagesDeleted?.(deletedMessageIds); } catch { /* cache cleanup must not fail */ }
        }
        const until = Math.floor(this.now() / 1000) + seconds;
        this.emergencies.set(key, {
          until, at: this.now(), shadow: isShadow, seconds: 0, messageId: run.message.messageId, messageIds: new Set([run.message.messageId]),
        });
        while (this.emergencies.size > 2000) this.emergencies.delete(this.emergencies.keys().next().value);
        if (isShadow) {
          this._recordAction({
            chatId, messageId: run.message.messageId, targetUserId: userId, targetUsername: run.message.username, targetName: run.message.name,
            actorId: 0, mode: 'shadow', source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
            action: 'emergency_delete', category, reason: REASONS[category] || category, deleted: true, messageText: run.message.text || '',
          });
          return { muted: false, shadow: true, alreadyRestricted: true, wouldDelete: true, category, deleted: false, deletedMessageIds: [], seconds: 0, notified: false };
        }
        this._recordAction({
          chatId, messageId: run.message.messageId, targetUserId: userId, targetUsername: run.message.username, targetName: run.message.name,
          actorId: 0, mode: 'executed', source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
          action: 'emergency_delete', category, reason: REASONS[category] || category, deleted, messageText: run.message.text || '',
          details: { deletedMessageIds, alreadyRestricted: true },
        });
        let notified = false;
        try {
          await this.ping(run, category, true, { skipReport: true });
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
        return { muted: false, alreadyRestricted: true, category, deleted, deletedMessageIds, seconds: 0, notified };
      }
      throw new Error('Участник уже ограничен; не заменяю существующие ограничения');
    }
    const now = this.now();
    const until = Math.floor(now / 1000) + seconds;
    if (isShadow) {
      const recentShadow = this._findRecentShadowMute(chatId, userId, now);
      if (recentShadow) {
        if (category === 'personal_data' && shouldDelete && recentShadow.messageId !== run.message.messageId) {
          this.emergencies.set(key, {
            until, at: now, shadow: true, seconds, messageId: run.message.messageId, messageIds: new Set([run.message.messageId]),
          });
          while (this.emergencies.size > 2000) this.emergencies.delete(this.emergencies.keys().next().value);
          this._recordAction({
            chatId,
            messageId: run.message.messageId,
            targetUserId: userId,
            targetUsername: run.message.username,
            targetName: run.message.name,
            actorId: 0,
            mode: 'shadow',
            source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
            action: 'emergency_delete',
            category,
            reason: REASONS[category] || category,
            deleted: true,
            messageText: run.message.text || '',
            details: { alreadyMuted: true, wouldDelete: true },
          });
          return {
            muted: false, shadow: true, alreadyMuted: true, wouldMute: false, wouldDelete: true,
            category, deleted: false, deletedMessageIds: [], seconds: 0, notified: false,
          };
        }
        return {
          muted: false, shadow: true, duplicate: true, alreadyMuted: true, wouldMute: false, wouldDelete: false,
          category, deleted: false, deletedMessageIds: [], seconds: 0, notified: false,
        };
      }
      this.emergencies.set(key, {
        until, at: now, shadow: true, seconds, messageId: run.message.messageId, messageIds: new Set([run.message.messageId]),
      });
      while (this.emergencies.size > 2000) this.emergencies.delete(this.emergencies.keys().next().value);
      this._recordAction({
        chatId,
        messageId: run.message.messageId,
        targetUserId: userId,
        targetUsername: run.message.username,
        targetName: run.message.name,
        actorId: 0,
        mode: 'shadow',
        source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
        action: 'emergency_mute',
        category,
        reason: REASONS[category] || category,
        seconds,
        deleted: shouldDelete,
        messageText: run.message.text || '',
        details: { wouldMute: true, wouldDelete: shouldDelete },
      });
      run.onEmergencyAction?.({
        userId, messageId: run.message.messageId, action: 'emergency_mute',
        category, muted: false, shadow: true, deleted: false, deletedMessageIds: [], seconds, notified: false,
      });
      return { muted: false, shadow: true, wouldMute: true, wouldDelete: shouldDelete, category, deleted: false, deletedMessageIds: [], seconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified: false };
    }
    // Delete leaked personal_data immediately before restricting so a restrict API failure cannot leave sensitive data exposed.
    const deletedMessageIds = (category === 'personal_data' && shouldDelete)
      ? await this._deleteEmergencyMessages(chatId, [run.message.messageId])
      : [];
    if (deletedMessageIds.length > 0) {
      try { run.onMessagesDeleted?.(deletedMessageIds); } catch { /* cache cleanup must not fail */ }
    }
    try {
      await this.api.restrictChatMember(chatId, userId, { can_send_messages: false }, { until_date: until, use_independent_chat_permissions: true });
    } catch (restrictErr) {
      if (deletedMessageIds.length > 0) {
        this.emergencies.set(key, {
          until, at: now, shadow: false, seconds: 0, messageId: run.message.messageId, messageIds: new Set([run.message.messageId]),
        });
        while (this.emergencies.size > 2000) this.emergencies.delete(this.emergencies.keys().next().value);
        this._recordAction({
          chatId,
          messageId: run.message.messageId,
          targetUserId: userId,
          targetUsername: run.message.username,
          targetName: run.message.name,
          actorId: 0,
          mode: 'executed',
          source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
          action: 'emergency_delete',
          category,
          reason: REASONS[category] || category,
          deleted: true,
          messageText: run.message.text || '',
          details: { deletedMessageIds, restrictFailed: true },
        });
        run.onEmergencyAction?.({
          userId, messageId: run.message.messageId, action: 'emergency_delete',
          category, muted: false, deleted: true, deletedMessageIds, seconds: 0, notified: false,
        });
      }
      throw restrictErr;
    }
    if (category !== 'personal_data' && shouldDelete) {
      const extraDeleted = await this._deleteEmergencyMessages(chatId, [run.message.messageId]);
      if (extraDeleted.length > 0) {
        deletedMessageIds.push(...extraDeleted);
        try { run.onMessagesDeleted?.(extraDeleted); } catch { /* cache cleanup must not fail */ }
      }
    }
    const deleted = deletedMessageIds.length > 0;
    this._safeRecordSanction(chatId, userId, 0, 'auto_mute', REASONS[category] || category, seconds, until * 1000, this.now());
    this.emergencies.set(key, {
      until, at: now, shadow: false, seconds, messageId: run.message.messageId, messageIds: new Set([run.message.messageId]),
    });
    while (this.emergencies.size > 2000) this.emergencies.delete(this.emergencies.keys().next().value);
    if (isMotherInsult) run.motherInsultMuted = true;
    this._recordAction({
      chatId,
      messageId: run.message.messageId,
      targetUserId: userId,
      targetUsername: run.message.username,
      targetName: run.message.name,
      actorId: 0,
      mode: 'executed',
      source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
      action: 'emergency_mute',
      category,
      reason: REASONS[category] || category,
      seconds,
      deleted,
      messageText: run.message.text || '',
      details: { deletedMessageIds },
    });
    // Alert failure must not be mistaken for failure to mute: return both outcomes.
    let notified = false;
    try {
      await this.ping(run, category, true, { skipReport: true });
      if (!isMotherInsult) {
        const dur = formatDurationRu(seconds);
        const notice = deleted
          ? (category === 'personal_data'
            ? `Сообщение с личными данными удалено, применён защитный мут на ${dur}. Окончательное решение — за администратором.`
            : `Нарушающее сообщение удалено, применён защитный мут на ${dur}. Окончательное решение — за администратором.`)
          : `Применён защитный мут на ${dur}. Окончательное решение — за администратором.`;
        await this.api.sendMessage(chatId, notice, this.options(run));
      }
      notified = true;
    } catch { /* caller will also receive notification status */ }
    run.onEmergencyAction?.({
      userId, messageId: run.message.messageId, action: 'emergency_mute',
      category, muted: true, deleted, deletedMessageIds, seconds, notified,
    });
    return { muted: true, deleted, deletedMessageIds, seconds, maxAutonomousSeconds: MAX_AUTONOMOUS_MUTE_SECONDS, notified };
  }

  async _executeTelegramDeletes(chatId, ids, { observedIds = new Set(), isSwept = false } = {}) {
    const hasBulkApi = typeof this.api?.deleteMessages === 'function';
    const hasSingleApi = typeof this.api?.deleteMessage === 'function';
    if (!hasBulkApi && !hasSingleApi) {
      throw new Error('Telegram API deleteMessage недоступен.');
    }
    const deletedMessageIds = [];
    const failedMessageIds = [];
    let permissionError = false;
    const waitRetry = async (err) => {
      const retrySec = extractRetryAfterSec(err);
      if (retrySec > 0 && retrySec <= 15) {
        await new Promise((r) => setTimeout(r, Math.ceil((retrySec + 0.5) * 1000)));
        return true;
      }
      return false;
    };
    const deleteSingle = async (id) => {
      try {
        await this.api.deleteMessage(chatId, id);
        deletedMessageIds.push(id);
        return true;
      } catch (err) {
        if (await waitRetry(err)) {
          try {
            await this.api.deleteMessage(chatId, id);
            deletedMessageIds.push(id);
            return true;
          } catch (retryErr) {
            if (DELETE_PERM_ERROR_RE.test(String(retryErr?.description || retryErr?.message || ''))) permissionError = true;
            failedMessageIds.push(id);
            return false;
          }
        }
        if (DELETE_PERM_ERROR_RE.test(String(err?.description || err?.message || ''))) permissionError = true;
        failedMessageIds.push(id);
        return false;
      }
    };

    for (let i = 0; i < ids.length; i += TELEGRAM_DELETE_BATCH_SIZE) {
      const chunk = ids.slice(i, i + TELEGRAM_DELETE_BATCH_SIZE);
      if (permissionError) {
        failedMessageIds.push(...chunk);
        continue;
      }
      if (hasBulkApi && chunk.length > 1) {
        try {
          await this.api.deleteMessages(chatId, chunk);
          deletedMessageIds.push(...chunk);
          continue;
        } catch (err) {
          if (await waitRetry(err)) {
            try {
              await this.api.deleteMessages(chatId, chunk);
              deletedMessageIds.push(...chunk);
              continue;
            } catch (retryErr) {
              err = retryErr;
            }
          }
          if (DELETE_PERM_ERROR_RE.test(String(err?.description || err?.message || ''))) {
            permissionError = true;
            failedMessageIds.push(...chunk);
            continue;
          }
          // Fall back to per-message deletion for observed IDs or small explicit batches (never blind 1000-ID sweeps).
          if (hasSingleApi && (!isSwept || chunk.some((id) => observedIds.has(id)))) {
            const fallbackIds = isSwept ? chunk.filter((id) => observedIds.has(id)) : chunk;
            const skippedIds = isSwept ? chunk.filter((id) => !observedIds.has(id)) : [];
            if (fallbackIds.length <= 50) {
              for (const id of fallbackIds) {
                if (permissionError) { failedMessageIds.push(id); continue; }
                await deleteSingle(id);
              }
              failedMessageIds.push(...skippedIds);
              continue;
            }
          }
          failedMessageIds.push(...chunk);
          continue;
        }
      }
      for (const id of chunk) {
        if (permissionError) { failedMessageIds.push(id); continue; }
        await deleteSingle(id);
      }
    }
    return { deletedMessageIds, failedMessageIds, permissionError };
  }

  async deleteMessages(run, {
    messageId = null,
    messageIds = null,
    userId = null,
    all = false,
    lastCount = null,
    fromMessageId = null,
    toMessageId = null,
    includeCurrent = false,
    reason = '',
    category = 'review',
  } = {}) {
    if (!run?.message || !Number.isSafeInteger(run.message.chatId)) throw new Error('Некорректный контекст сообщения.');
    const chatId = run.message.chatId;
    const trustedSender = Boolean(
      run.message?.isTrustedAdminChat
      && !run.message?.isAutomaticForward
      && this.isTrustedAdminChat(run.message?.senderChatId),
    );
    if (run.explicit && run.isAdmin && run.message?.forwarded) {
      throw new Error('Пересланные сообщения не могут использоваться для прямого приказа на удаление.');
    }
    const isStaffExplicit = Boolean(
      run.explicit
      && run.isAdmin
      && !run.message?.forwarded
      && (!run.message.anonymous || trustedSender),
    );
    if (run.explicit && !isStaffExplicit && !run.decision?.shouldInvoke && !run.emergencyMode) {
      throw new Error('Удаление сообщений по прямому запросу доступно только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
    }
    const actorId = isStaffExplicit ? (trustedSender ? run.message.senderChatId : run.message.userId) : 0;
    if (isStaffExplicit) {
      this.requireAdmin(actorId);
      if (!(await this.isChatStaff(chatId, actorId))) {
        throw new Error('Нужны права администратора этого чата (ADMIN_IDS) или владельца (OWNER_IDS).');
      }
    }

    const chatMessages = typeof run.getChatMessages === 'function' ? (run.getChatMessages() || []) : [];
    const byId = new Map();
    for (const m of chatMessages) {
      if (Number.isSafeInteger(m?.messageId) && m.messageId > 0) byId.set(m.messageId, m);
    }
    const lookupRecord = (id) => {
      if (byId.has(id)) return byId.get(id);
      if (typeof run.getMessageById === 'function') return run.getMessageById(id) || null;
      return id === run.message.messageId ? run.message : null;
    };
    const isProtectedAutoMessage = (rec) => Boolean(
      !rec
      || rec.isOwner
      || rec.isAdmin
      || rec.isTrustedAdminChat
      || rec.isAutomaticForward
      || rec.isBot
      || rec.anonymous
      || (Number.isSafeInteger(rec.userId) && rec.userId > 0 && this.isOwner(rec.userId)),
    );

    const hasExplicitIds = (Number.isSafeInteger(messageId) && messageId > 0)
      || (Array.isArray(messageIds) && messageIds.length > 0);
    const hasRange = fromMessageId !== null || toMessageId !== null;
    const hasUser = userId !== null && userId !== undefined;
    const hasLast = lastCount !== null && lastCount !== undefined;
    const hasAll = Boolean(all);
    const currentMsgId = Number.isSafeInteger(run.message.messageId) && run.message.messageId > 0 ? run.message.messageId : null;
    const isTopic = Boolean(run.message.threadId);
    const canSweepHistory = Boolean(isStaffExplicit && !isTopic && typeof this.api?.deleteMessages === 'function' && currentMsgId && currentMsgId > 1);

    let scope = 'ids';
    let uniqueIds = [];
    let sweptHistory = false;
    const observedIds = new Set(byId.keys());
    if (currentMsgId) observedIds.add(currentMsgId);
    if (Number.isSafeInteger(run.message.replyToMessageId) && run.message.replyToMessageId > 0) {
      observedIds.add(run.message.replyToMessageId);
    }

    if (hasAll) {
      if (!isStaffExplicit) {
        throw new Error('Массовое удаление всех сообщений доступно только по прямому приказу администратора или владельца.');
      }
      scope = 'all';
      const candidateSet = new Set();
      for (const m of chatMessages) {
        if (!Number.isSafeInteger(m?.messageId) || m.messageId <= 0) continue;
        if (!includeCurrent && m.messageId === currentMsgId) continue;
        candidateSet.add(m.messageId);
      }
      if (includeCurrent && currentMsgId) candidateSet.add(currentMsgId);
      if (canSweepHistory) {
        const startId = includeCurrent ? currentMsgId : currentMsgId - 1;
        const minId = Math.max(1, startId - MAX_STAFF_BULK_DELETE + 1);
        for (let id = startId; id >= minId && candidateSet.size < MAX_STAFF_BULK_DELETE; id--) {
          if (!observedIds.has(id)) sweptHistory = true;
          candidateSet.add(id);
        }
      }
      uniqueIds = [...candidateSet].sort((a, b) => b - a).slice(0, MAX_STAFF_BULK_DELETE);
      if (!uniqueIds.length) {
        return {
          deleted: false, scope, deletedCount: 0, observedDeletedCount: 0,
          sweptHistory: false, deletedMessageIds: [], failedCount: 0, failedMessageIds: [],
          note: 'В памяти чата не найдено сообщений для удаления.',
        };
      }
    } else if (hasRange) {
      if (!isStaffExplicit) {
        throw new Error('Удаление диапазона ID сообщений доступно только администраторам и владельцу.');
      }
      scope = 'range';
      if (!Number.isSafeInteger(fromMessageId) || fromMessageId <= 0) {
        throw new Error('Укажите корректный начальный ID (fromMessageId) для диапазона удаления.');
      }
      const resolvedTo = toMessageId === null
        ? (includeCurrent ? currentMsgId : (currentMsgId ? currentMsgId - 1 : null))
        : toMessageId;
      if (!Number.isSafeInteger(resolvedTo) || resolvedTo <= 0 || fromMessageId > resolvedTo) {
        throw new Error('Некорректный диапазон ID: fromMessageId должен быть меньше или равен toMessageId.');
      }
      const count = resolvedTo - fromMessageId + 1;
      if (count > MAX_STAFF_BULK_DELETE) {
        throw new Error(`За один вызов можно удалить диапазон не более ${MAX_STAFF_BULK_DELETE} сообщений.`);
      }
      for (let id = resolvedTo; id >= fromMessageId; id--) {
        if (!observedIds.has(id)) sweptHistory = true;
        uniqueIds.push(id);
      }
    } else if (hasUser) {
      scope = 'user';
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error('Укажите корректный числовой userId для удаления сообщений участника.');
      }
      const now = this.now();
      if (!isStaffExplicit) {
        if (this.isOwner(userId) || (await this.isChatStaff(chatId, userId))) {
          throw new Error('Автоматическое удаление сообщений администраторов и владельца запрещено.');
        }
        const visibleUsers = run.visibleUserIds instanceof Set ? run.visibleUserIds : null;
        if (userId !== run.message.userId && (!visibleUsers || !visibleUsers.has(userId))) {
          throw new Error('Участник не найден в прочитанном контексте чата.');
        }
        if (typeof this.api?.getChatMember === 'function') {
          await this.assertTarget(chatId, userId, { allowLeft: true });
        }
      }
      const maxUserDel = isStaffExplicit ? MAX_STAFF_BULK_DELETE : MAX_AUTO_USER_DELETE;
      const isFreshAuto = (rec) => Number.isFinite(rec?.timestamp)
        && (now - rec.timestamp <= AUTO_USER_DELETE_FRESHNESS_MS)
        && (rec.timestamp <= now + 5000);
      const matched = new Set();
      for (const m of chatMessages) {
        if (m?.userId !== userId || !Number.isSafeInteger(m.messageId) || m.messageId <= 0) continue;
        if (!includeCurrent && m.messageId === currentMsgId) continue;
        if (!isStaffExplicit && (isProtectedAutoMessage(m) || !isFreshAuto(m))) continue;
        matched.add(m.messageId);
      }
      if (run.message.replyToUserId === userId && Number.isSafeInteger(run.message.replyToMessageId) && run.message.replyToMessageId > 0) {
        if (isStaffExplicit) {
          matched.add(run.message.replyToMessageId);
        } else {
          const replyRec = lookupRecord(run.message.replyToMessageId);
          if (replyRec && !isProtectedAutoMessage(replyRec) && isFreshAuto(replyRec)) {
            matched.add(run.message.replyToMessageId);
          }
        }
      }
      if (!isStaffExplicit && run.message.userId === userId && currentMsgId) {
        if (!isProtectedAutoMessage(run.message) && (!Number.isFinite(run.message.timestamp) || isFreshAuto(run.message))) {
          matched.add(currentMsgId);
        }
      }
      uniqueIds = [...matched].sort((a, b) => b - a).slice(0, maxUserDel);
      if (!uniqueIds.length) {
        return {
          deleted: false, scope, userId, deletedCount: 0, observedDeletedCount: 0,
          sweptHistory: false, deletedMessageIds: [], failedCount: 0, failedMessageIds: [],
          note: 'В памяти чата не найдено сообщений этого пользователя.',
        };
      }
    } else if (hasLast) {
      scope = 'last';
      const maxLast = isStaffExplicit ? MAX_STAFF_BULK_DELETE : MAX_AUTO_LAST_DELETE;
      if (!Number.isInteger(lastCount) || lastCount < 1 || lastCount > maxLast) {
        throw new Error(`Укажите lastCount от 1 до ${maxLast}.`);
      }
      const eligible = chatMessages.filter((m) => {
        if (!Number.isSafeInteger(m?.messageId) || m.messageId <= 0) return false;
        if (!includeCurrent && m.messageId === currentMsgId) return false;
        if (!isStaffExplicit && isProtectedAutoMessage(m)) return false;
        return true;
      });
      const candidateSet = new Set(eligible.slice(-lastCount).map((m) => m.messageId));
      if (includeCurrent && currentMsgId && candidateSet.size < lastCount) candidateSet.add(currentMsgId);
      if (canSweepHistory && candidateSet.size < lastCount) {
        const startId = includeCurrent ? currentMsgId : currentMsgId - 1;
        for (let id = startId; id >= 1 && candidateSet.size < lastCount; id--) {
          if (!candidateSet.has(id)) {
            if (!observedIds.has(id)) sweptHistory = true;
            candidateSet.add(id);
          }
        }
      }
      uniqueIds = [...candidateSet].sort((a, b) => b - a).slice(0, lastCount);
      if (!uniqueIds.length) {
        return {
          deleted: false, scope, deletedCount: 0, observedDeletedCount: 0,
          sweptHistory: false, deletedMessageIds: [], failedCount: 0, failedMessageIds: [],
          note: 'Нет доступных сообщений для удаления.',
        };
      }
    } else if (hasExplicitIds) {
      scope = 'ids';
      const rawIds = [];
      if (Number.isSafeInteger(messageId) && messageId > 0) rawIds.push(messageId);
      if (Array.isArray(messageIds)) {
        for (const id of messageIds) {
          if (Number.isSafeInteger(id) && id > 0) rawIds.push(id);
        }
      }
      uniqueIds = [...new Set(rawIds)];
      const maxBatch = isStaffExplicit ? MAX_STAFF_BULK_DELETE : MAX_AUTO_BATCH_DELETE;
      if (!uniqueIds.length || uniqueIds.length > maxBatch) {
        throw new Error(`Укажите от 1 до ${maxBatch} корректных ID сообщений для удаления.`);
      }
      if (!isStaffExplicit) {
        const allowedIds = new Set([...(run.visibleMessageIds || []), ...observedIds]);
        for (const id of uniqueIds) {
          if (!allowedIds.has(id)) {
            throw new Error(`Сообщение #${id} отсутствует в доступном контексте чата.`);
          }
        }
      }
    } else {
      throw new Error('Укажите messageId/messageIds, userId, lastCount, диапазон fromMessageId..toMessageId или all: true.');
    }

    if (!isStaffExplicit && run.isCurrent && !run.isCurrent()) {
      throw new Error('Исходное сообщение изменено до удаления.');
    }

    const cleanCategory = Object.hasOwn(REASONS, category) ? category : 'review';
    const baseReason = String(reason || (isStaffExplicit ? 'По решению администратора' : (REASONS[cleanCategory] || REASONS.review))).slice(0, 260);

    // Protect staff/admin/bot/channel/uncached messages during automatic (non-staff-ordered) deletions.
    const checkedAuthors = new Set();
    const targetRecords = [];
    if (!isStaffExplicit && scope === 'last') {
      const filteredIds = [];
      const authorAllowed = new Map();
      for (const id of uniqueIds) {
        const rec = lookupRecord(id);
        if (!rec || isProtectedAutoMessage(rec)) continue;
        const authorId = rec.userId;
        if (!Number.isSafeInteger(authorId) || authorId <= 0) continue;
        if (!authorAllowed.has(authorId)) {
          let ok = true;
          if (typeof this.api?.getChatMember === 'function') {
            try {
              await this.assertTarget(chatId, authorId, { allowLeft: true });
            } catch {
              ok = false;
            }
          }
          authorAllowed.set(authorId, ok);
        }
        if (!authorAllowed.get(authorId)) continue;
        filteredIds.push(id);
        targetRecords.push({ id, rec });
      }
      uniqueIds = filteredIds;
      if (!uniqueIds.length) {
        return {
          deleted: false, scope, deletedCount: 0, observedDeletedCount: 0,
          sweptHistory: false, deletedMessageIds: [], failedCount: 0, failedMessageIds: [],
          note: 'Нет доступных сообщений для удаления.',
        };
      }
    } else {
      for (const id of uniqueIds) {
        const rec = lookupRecord(id);
        if (!isStaffExplicit) {
          if (!rec) {
            throw new Error(`Нельзя автоматически удалить сообщение #${id}: нет проверенных данных об авторе в кэше чата.`);
          }
          if (isProtectedAutoMessage(rec)) {
            throw new Error('Автоматическое удаление сообщений администраторов, ботов, каналов и анонимных отправителей запрещено.');
          }
          if (scope !== 'user') {
            const authorId = rec.userId;
            if (!Number.isSafeInteger(authorId) || authorId <= 0) {
              throw new Error(`Нельзя автоматически удалить сообщение #${id}: не определён автор сообщения.`);
            }
            if (!checkedAuthors.has(authorId)) {
              if (typeof this.api?.getChatMember === 'function') {
                await this.assertTarget(chatId, authorId, { allowLeft: true });
              }
              checkedAuthors.add(authorId);
            }
          }
        }
        targetRecords.push({ id, rec });
      }
    }

    const firstRec = targetRecords.find((t) => t.rec)?.rec || null;
    const resolvedTargetUserId = scope === 'user' ? userId : (firstRec?.userId > 0 ? firstRec.userId : null);
    const isShadow = !isStaffExplicit && this.isShadowMode();
    if (isShadow) {
      this._recordAction({
        chatId,
        messageId: uniqueIds[0],
        targetUserId: resolvedTargetUserId,
        targetUsername: firstRec?.username || null,
        targetName: firstRec?.name || null,
        actorId: 0,
        mode: 'shadow',
        source: run.emergencyMode ? 'emergency_llm' : 'moderation_llm',
        action: 'delete',
        category: cleanCategory,
        reason: uniqueIds.length > 1 ? `${baseReason} (${uniqueIds.length} шт.)` : baseReason,
        deleted: true,
        messageText: firstRec?.text || '',
        details: { scope, wouldDeleteCount: uniqueIds.length, wouldDeleteMessageIds: uniqueIds.slice(0, 50) },
      });
      return {
        deleted: false,
        shadow: true,
        scope,
        wouldDeleteCount: uniqueIds.length,
        wouldDeleteMessageIds: uniqueIds.slice(0, 100),
        deletedCount: 0,
        deletedMessageIds: [],
        failedCount: 0,
        failedMessageIds: [],
      };
    }

    const { deletedMessageIds, failedMessageIds, permissionError } = await this._executeTelegramDeletes(chatId, uniqueIds, {
      observedIds,
      isSwept: sweptHistory,
    });
    if (deletedMessageIds.length > 0) {
      try { run.onMessagesDeleted?.(deletedMessageIds); } catch { /* cache cleanup must not fail delete */ }
    }
    const observedDeletedCount = deletedMessageIds.filter((id) => observedIds.has(id)).length;
    const oldestAttemptedId = uniqueIds.length ? Math.min(...uniqueIds) : null;
    const hasMoreOlder = Boolean(sweptHistory && oldestAttemptedId && oldestAttemptedId > 1);
    const reportReason = deletedMessageIds.length > 1
      ? `${baseReason} (${deletedMessageIds.length} шт.)`
      : baseReason;

    this._recordAction({
      chatId,
      messageId: uniqueIds[0],
      targetUserId: resolvedTargetUserId,
      targetUsername: firstRec?.username || null,
      targetName: firstRec?.name || null,
      actorId,
      mode: 'executed',
      source: isStaffExplicit ? (run.fastPath ? 'staff_fast_path' : 'staff_llm') : (run.emergencyMode ? 'emergency_llm' : 'moderation_llm'),
      action: 'delete',
      category: cleanCategory,
      reason: reportReason,
      deleted: deletedMessageIds.length > 0,
      messageText: firstRec?.text || '',
      details: {
        scope,
        deletedCount: deletedMessageIds.length,
        observedDeletedCount,
        sweptHistory,
        deletedMessageIds: deletedMessageIds.slice(0, 50),
        failedCount: failedMessageIds.length,
        failedMessageIds: failedMessageIds.slice(0, 20),
      },
    });
    return {
      deleted: deletedMessageIds.length > 0,
      scope,
      deletedCount: deletedMessageIds.length,
      observedDeletedCount,
      sweptHistory,
      oldestAttemptedId,
      hasMoreOlder,
      permissionError,
      deletedMessageIds: deletedMessageIds.slice(0, 100),
      truncatedIds: deletedMessageIds.length > 100,
      failedCount: failedMessageIds.length,
      failedMessageIds: failedMessageIds.slice(0, 50),
    };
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
    const request = {
      chatId: run.message.chatId,
      threadId: run.message.threadId || 0,
      userId,
      action,
      category,
      seconds,
      messageId: run.message.messageId,
      isCurrent: run.isCurrent,
      onMessagesDeleted: run.onMessagesDeleted,
      expires: this.now() + 600000,
    };
    if (action === 'delete' && userId !== run.message.userId) throw new Error('Удалить можно только текущее проверяемое сообщение');
    if (this.isShadowMode() && !(run.explicit && run.isAdmin)) {
      this._recordAction({
        chatId: request.chatId,
        messageId: request.messageId,
        targetUserId: userId,
        targetUsername: userId === run.message.userId ? run.message.username : null,
        targetName: userId === run.message.userId ? run.message.name : null,
        actorId: 0,
        mode: 'shadow',
        source: 'moderation_llm',
        action: 'propose',
        category,
        reason: `${action}: ${REASONS[category] || REASONS.review}`,
        seconds,
        deleted: action === 'delete',
        messageText: run.message.text || '',
        details: { proposedAction: action },
      });
      return { pending: false, shadow: true, wouldPropose: action };
    }
    this.pending.set(id, request);
    while (this.pending.size > 200) this.pending.delete(this.pending.keys().next().value);
    const actionRu = formatActionRuLocal(action);
    const categoryRu = formatCategoryRuLocal(category);
    const durationText = seconds
      ? `Срок: ${formatDurationRu(seconds)}.`
      : (action === 'delete' ? '' : 'Без срока.');
    const proposalText = `Запрос администратору: ${actionRu}, участник <a href="tg://user?id=${userId}">${userId}</a>.\nКатегория: ${escapeHtml(categoryRu)} — ${escapeHtml(REASONS[category] || REASONS.review)}.${durationText ? ` ${durationText}` : ''}\nСамостоятельно не выполнено.`;
    try {
      await this.api.sendMessage(request.chatId, proposalText, {
        ...this.options(run),
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[
          { text: 'Подтвердить', callback_data: `mod:yes:${id}` }, { text: 'Отклонить', callback_data: `mod:no:${id}` },
        ]] },
      });
    } catch (error) { this.pending.delete(id); throw error; }
    this._recordAction({
      chatId: request.chatId,
      messageId: request.messageId,
      targetUserId: userId,
      targetUsername: userId === run.message.userId ? run.message.username : null,
      targetName: userId === run.message.userId ? run.message.name : null,
      actorId: 0,
      mode: 'executed',
      source: 'moderation_llm',
      action: 'propose',
      category,
      reason: `${action}: ${REASONS[category] || REASONS.review}`,
      seconds,
      deleted: action === 'delete',
      messageText: run.message.text || '',
      details: { proposedAction: action },
    });
    try {
      await this.ping(run, category, false, { skipReport: true, targetUserId: userId });
    } catch { /* Keep pending buttons live even if administrator ping fails. */ }
    return { pending: true, expiresInSeconds: 600 };
  }

  async confirm({ id, accepted, actorId, chatId }) {
    if (!this.isStaff(actorId) || !(await this.isChatStaff(chatId, actorId))) {
      const err = new Error('Нужны права администратора этого чата (ADMIN_IDS) или владельца (OWNER_IDS)');
      err.code = 'UNAUTHORIZED';
      throw err;
    }
    const rawRequest = this.pending.get(id);
    this.prune();
    const request = this.pending.get(id);
    if (!request || request.chatId !== chatId) {
      if (rawRequest && rawRequest.expires <= this.now()) {
        this.pending.delete(id);
      }
      const err = new Error('Запрос истёк или принадлежит другому чату');
      err.code = 'NOT_FOUND';
      throw err;
    }
    if (this.confirming.has(id)) {
      const err = new Error('Запрос уже обрабатывается');
      err.code = 'BUSY';
      throw err;
    }
    if (!accepted) {
      this.pending.delete(id);
      const actionRu = formatActionRuLocal(request.action);
      return {
        ok: true,
        approved: false,
        declined: true,
        action: request.action,
        targetUserId: request.userId,
        category: request.category || 'review',
        seconds: request.seconds ?? null,
        deletedMessageIds: [],
        summary: `Отклонено: ${actionRu} для участника ${request.userId}`,
      };
    }
    if (request.isCurrent && !request.isCurrent()) {
      this.pending.delete(id);
      const err = new Error('Исходное сообщение изменено или удалено из памяти; нужна новая проверка');
      err.code = 'EDITED';
      throw err;
    }
    this.confirming.add(id);
    try {
      if (request.action === 'delete') {
        await this.api.deleteMessage(chatId, request.messageId);
        const deletedMessageIds = [request.messageId];
        try { request.onMessagesDeleted?.(deletedMessageIds); } catch { /* cache cleanup must not fail */ }
        this.pending.delete(id);
        this._recordAction({
          chatId,
          messageId: request.messageId,
          targetUserId: request.userId,
          actorId,
          mode: 'executed',
          source: 'confirm_button',
          action: 'delete',
          category: request.category || 'review',
          reason: REASONS[request.category] || REASONS.review,
          deleted: true,
          details: { deletedMessageIds },
        });
        return {
          ok: true,
          approved: true,
          deleted: true,
          action: 'delete',
          targetUserId: request.userId,
          category: request.category || 'review',
          seconds: null,
          deletedMessageIds,
          summary: `Сообщение #${request.messageId} удалено (участник ${request.userId})`,
        };
      }
      const res = await this.adminAction({ ...request, actorId, source: 'confirm_button' });
      this.pending.delete(id);
      const actionRu = formatActionRuLocal(request.action);
      const durPart = request.seconds ? ` (${formatDurationRu(request.seconds)})` : '';
      return {
        ...res,
        ok: true,
        approved: true,
        action: request.action,
        targetUserId: request.userId,
        category: request.category || 'review',
        seconds: request.seconds ?? null,
        deletedMessageIds: [],
        summary: `Выполнено: ${actionRu}${durPart} для участника ${request.userId}`,
      };
    } finally {
      this.confirming.delete(id);
    }
  }

  async staffModerate(run, { action, userId, seconds = null, untilIso = null, reason } = {}) {
    if (run.message?.forwarded) {
      throw new Error('Пересланные сообщения не могут использоваться для команд прямой модерации.');
    }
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
    if (!(await this.isChatStaff(run.message.chatId, actorId))) {
      throw new Error('Прямая модерация через Тали доступна только администраторам этого чата (ADMIN_IDS) и владельцу (OWNER_IDS).');
    }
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

  async adminAction({ chatId, userId, actorId, action, seconds = null, untilIso = null, category = 'review', reason, threadId = 0, isCurrent, source = 'staff_llm', messageId = null }) {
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
        if (!Number.isSafeInteger(userId) || userId <= 0 || this.isOwner(userId)) throw new Error('Недопустимый ID для разбана');
        if (isCurrent && !isCurrent()) throw new Error('Исходное сообщение изменено; нужна новая проверка');
        await this.api.unbanChatMember(chatId, userId, { only_if_banned: true });
        this.database?.recordSanction?.(chatId, userId, actorId, 'unban', reason || 'Разбан по решению администратора', null, null, this.now());
        this._recordAction({ chatId, messageId, targetUserId: userId, actorId, mode: 'executed', source, action: 'unban', category, reason: reason || 'Разбан по решению администратора' });
        return { unbanned: true, userId };
      }
      if (action === 'clearwarns') {
        if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('Недопустимый ID');
        if (isCurrent && !isCurrent()) throw new Error('Исходное сообщение изменено; нужна новая проверка');
        const cleared = this.clearWarnings(chatId, userId, actorId);
        this._recordAction({ chatId, messageId, targetUserId: userId, actorId, mode: 'executed', source, action: 'clearwarns', category, reason: reason || 'Снятие варнов', details: { count: cleared } });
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
        try {
          await this.api.sendMessage(
            chatId,
            `<a href="tg://user?id=${userId}">Участник ${userId}</a>: предупреждение${warningId ? ` #${warningId}` : ''} (${activeCount}/${WARN_LIMIT}). ${escapeHtml(text)}. ${durationText}${escalationText}`,
            msgOpts,
          );
        } catch { /* Warning already persisted in DB; do not fail so caller doesn't issue duplicate warns */ }
        this._recordAction({ chatId, messageId, targetUserId: userId, actorId, mode: 'executed', source, action: 'warn', category, reason: text, seconds: resolvedSeconds, details: { warningId, activeWarnings: activeCount, autoMuted } });
        return { warned: true, warningId, activeWarnings: activeCount, warnLimit: WARN_LIMIT, autoMuted, expiresAt, persisted };
      }
      if (action === 'mute') {
        if (!Number.isInteger(resolvedSeconds) || resolvedSeconds < 60 || resolvedSeconds > 31536000) throw new Error('Длительность мута: минимум 60 секунд');
        const until = Math.floor(this.now() / 1000) + resolvedSeconds;
        await this.api.restrictChatMember(chatId, userId, { can_send_messages: false }, {
          until_date: until, use_independent_chat_permissions: true,
        });
        this.database?.recordSanction?.(chatId, userId, actorId, 'mute', text, resolvedSeconds, until * 1000, this.now());
        this._recordAction({ chatId, messageId, targetUserId: userId, actorId, mode: 'executed', source, action: 'mute', category, reason: text, seconds: resolvedSeconds });
        return { muted: true, userId, seconds: resolvedSeconds, until: until * 1000, untilFormatted: formatDateRu(until * 1000) };
      }
      if (action === 'unmute') {
        await this.api.restrictChatMember(chatId, userId, { ...UNMUTE_PERMISSIONS }, { use_independent_chat_permissions: false });
        this.database?.recordSanction?.(chatId, userId, actorId, 'unmute', text, null, null, this.now());
        this._recordAction({ chatId, messageId, targetUserId: userId, actorId, mode: 'executed', source, action: 'unmute', category, reason: text });
        return { unmuted: true, userId };
      }
      if (action === 'ban') {
        if (resolvedSeconds !== null && (!Number.isInteger(resolvedSeconds) || resolvedSeconds < 60 || resolvedSeconds > 31536000)) throw new Error('Длительность бана: минимум 60 секунд');
        const until = resolvedSeconds === null ? null : Math.floor(this.now() / 1000) + resolvedSeconds;
        await this.api.banChatMember(chatId, userId, until === null ? {} : { until_date: until });
        this.database?.recordSanction?.(chatId, userId, actorId, 'ban', text, resolvedSeconds, until ? until * 1000 : null, this.now());
        this._recordAction({ chatId, messageId, targetUserId: userId, actorId, mode: 'executed', source, action: 'ban', category, reason: text, seconds: resolvedSeconds });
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
