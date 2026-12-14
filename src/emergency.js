/**
 * Parallel Emergency Tali Swarm coordinator.
 *
 * Allows multiple lightweight, fast-response Tali moderation instances to run
 * concurrently in the same chat — even while the primary Tali is busy on a
 * casual/admin/sandbox task — linked by shared live ChatContext, chat
 * temperature, and a live coordination state of sibling emergency workers and
 * recently applied emergency actions.
 */
export class EmergencySwarm {
  constructor({ maxConcurrent = 3, maxPerChat = 3, actionRetentionMs = 120000, now = Date.now } = {}) {
    this.maxConcurrent = Number.isFinite(maxConcurrent) ? Math.max(0, Math.floor(maxConcurrent)) : 3;
    this.maxPerChat = Number.isFinite(maxPerChat) ? Math.max(0, Math.floor(maxPerChat)) : 3;
    this.actionRetentionMs = Number.isFinite(actionRetentionMs) ? Math.max(1000, Math.floor(actionRetentionMs)) : 120000;
    this.now = now;
    this.active = new Map();        // workerId -> worker record
    this.byChat = new Map();        // chatKey -> Set<workerId>
    this.byMessage = new Map();     // `${chatId}:${messageId}` -> workerId
    this.recentActions = new Map(); // chatId -> Array<actionRecord>
    this.seq = 0;
  }

  /**
   * Decides whether a run should bypass the per-chat FIFO queue and activate a
   * parallel emergency Tali worker immediately.
   */
  shouldFastTrack(run, { primaryBusy = false, chatTemperature = null } = {}) {
    if (this.maxConcurrent <= 0 || this.maxPerChat <= 0) return false;
    // Explicit commands from configured staff (L1/L2) must stay on the primary lane
    // and never be hijacked or silenced by lean emergency moderation workers.
    if (run?.explicit && (run?.isAdmin || run?.isOwner)) return false;
    const decision = run?.decision;
    if (!decision?.shouldInvoke) return false;
    // Urgent threats & personal data leaks ALWAYS fast-track to the emergency lane.
    if (decision.urgent) return true;
    // Ordinary explicit chat never enters the emergency lane unless urgent.
    if (run.explicit) return false;

    const marks = Array.isArray(decision.marks) ? decision.marks : [];
    const hasMotherInsult = marks.some((m) => m.rule === 'mother_insult_candidate');
    const temp = chatTemperature || decision.chatTemperature || null;
    const chatTempScore = Number(temp?.score ?? 0);
    const chatTempLevel = temp?.level ?? 'calm';
    const personTempScore = Math.max(
      Number(temp?.user?.score ?? 0),
      Number(temp?.target?.score ?? 0),
    );
    const isPileOnCrisis = Number(temp?.target?.attackers ?? 0) >= 2 && Number(temp?.target?.score ?? 0) >= 75;

    const candidateReason = decision.deterministicCandidate?.reason || '';
    if (candidateReason === 'scam_job_spam' || candidateReason === 'confirmed_phishing') return true;

    // Critical tension on the chat OR multi-attacker pile-on crisis on a person triggers immediate parallel triage.
    if (chatTempLevel === 'critical' || chatTempScore >= 75 || isPileOnCrisis) return true;

    // When primary Tali is busy in this chat, spin up a parallel emergency Tali
    // for mother insults, hot chat tension, hot per-person tension, flamewars, spam candidates, or chat-wide escalations.
    if (primaryBusy) {
      if (hasMotherInsult || Boolean(decision.deterministicCandidate)) return true;
      if (chatTempScore >= 50 || personTempScore >= 50 || decision.flamewarActive || decision.activation === 'chat') return true;
    }
    return false;
  }

  acquire(chatKey, { chatId, threadId = 0, messageId, userId, categories = [], reason = 'emergency' }) {
    if (this.maxConcurrent <= 0 || this.maxPerChat <= 0) {
      return { acquired: false, reason: 'overloaded' };
    }
    const messageKey = `${chatId}:${messageId}`;
    if (this.byMessage.has(messageKey)) {
      return { acquired: false, reason: 'duplicate_message' };
    }
    const chatSet = this.byChat.get(chatKey);
    const chatActive = chatSet ? chatSet.size : 0;
    if (this.active.size >= this.maxConcurrent || chatActive >= this.maxPerChat) {
      return { acquired: false, reason: 'full' };
    }
    const workerId = `emg-${++this.seq}`;
    const record = {
      workerId,
      chatKey,
      chatId,
      threadId,
      messageId,
      messageKey,
      userId,
      categories: [...new Set(categories)],
      reason,
      startedAt: this.now(),
    };
    this.active.set(workerId, record);
    if (!chatSet) this.byChat.set(chatKey, new Set([workerId]));
    else chatSet.add(workerId);
    this.byMessage.set(messageKey, workerId);
    return {
      acquired: true,
      workerId,
      activeInChat: this.byChat.get(chatKey).size,
      activeTotal: this.active.size,
    };
  }

  release(workerId) {
    const record = this.active.get(workerId);
    if (!record) return false;
    this.active.delete(workerId);
    const chatSet = this.byChat.get(record.chatKey);
    if (chatSet) {
      chatSet.delete(workerId);
      if (chatSet.size === 0) this.byChat.delete(record.chatKey);
    }
    if (this.byMessage.get(record.messageKey) === workerId) {
      this.byMessage.delete(record.messageKey);
    }
    return true;
  }

  isMessageActive(messageKey) {
    return this.byMessage.has(messageKey);
  }

  recordAction(chatId, action) {
    const now = this.now();
    this._pruneActions(now);
    const list = this.recentActions.get(chatId) || [];
    list.push({
      userId: action.userId ?? null,
      messageId: action.messageId ?? null,
      action: String(action.action || 'emergency_mute'),
      category: String(action.category || 'review'),
      muted: Boolean(action.muted),
      deleted: Boolean(action.deleted),
      notified: Boolean(action.notified),
      at: now,
    });
    this.recentActions.set(chatId, list.slice(-20));
    while (this.recentActions.size > 200) {
      this.recentActions.delete(this.recentActions.keys().next().value);
    }
  }

  _pruneActions(now = this.now()) {
    const cutoff = now - this.actionRetentionMs;
    for (const [chatId, list] of this.recentActions) {
      const fresh = list.filter((item) => item.at > cutoff);
      if (fresh.length) this.recentActions.set(chatId, fresh);
      else this.recentActions.delete(chatId);
    }
  }

  getRecentActions(chatId) {
    this._pruneActions();
    return (this.recentActions.get(chatId) || []).map((item) => ({ ...item }));
  }

  getChatState(chatKey, chatId, { primaryBusy = false, excludeWorkerId = null } = {}) {
    this._pruneActions();
    const ids = [...(this.byChat.get(chatKey) || [])];
    const siblingIncidents = [];
    for (const id of ids) {
      if (excludeWorkerId && id === excludeWorkerId) continue;
      const rec = this.active.get(id);
      if (!rec) continue;
      siblingIncidents.push({
        workerId: rec.workerId,
        messageId: rec.messageId,
        userId: rec.userId,
        categories: rec.categories,
      });
    }
    return {
      primaryBusy: Boolean(primaryBusy),
      activeEmergencyWorkers: ids.length,
      totalEmergencyWorkers: this.active.size,
      maxEmergencyWorkers: this.maxConcurrent,
      siblingIncidents,
      recentEmergencyActions: this.getRecentActions(chatId),
    };
  }

  activeCount() {
    return this.active.size;
  }

  activeForChat(chatKey) {
    return this.byChat.get(chatKey)?.size || 0;
  }

  clear() {
    this.active.clear();
    this.byChat.clear();
    this.byMessage.clear();
    this.recentActions.clear();
  }
}
