import { createFingerprinter, extractFacts, nearlyIdentical } from './text.js';
import { compileRules, matchRules } from './custom.js';

const DAY = 86400000;
const CHAT_THRESHOLD = 2;
const PRUNE_INTERVAL_MS = 5000;
const PRUNE_EVERY_OBSERVATIONS = 25;
const MAX_AUTONOMOUS_MUTE_SECONDS = 1800;
const SEVERE_COOLDOWN_BYPASS_RULES = new Set([
  'mother_insult_candidate',
  'prohibited_symbol_candidate',
  'violence_call_candidate',
  'hate_incitement_candidate',
]);
const defaults = {
  threshold: 6, cooldownMs: 60000, windowMs: 600000, flamewarWindowMs: 1200000, retentionMs: DAY,
  maxUsers: 2000, maxMessagesPerUser: 128, maxTotalEvidence: 20000,
  maxMarksPerUser: 32, maxTotalMarks: 6000, maxEvidencePerMark: 8,
  maxTotalMarkEvidence: 24000, maxTextLength: 16384, minOcrConfidence: 0.85,
  maxFutureSkewMs: 30000,
  // Deterministic enforcement thresholds. Durations are fixed by policy below;
  // these options only control how much direct evidence is required.
  repeatMinMessages: 5, ladderMinMessages: 4, voiceSequenceMinMessages: 6,
  rateWindowMs: 60000, rateMinMessages: 11,
  volumeWindowMs: 60000, volumeMinMessages: 20, volumeMinWords: 2000,
};

function optionsWithDefaults(input) {
  const options = { ...defaults, ...input };
  // Telegram/Tesseract integration reports confidence in percent; the internal
  // threshold is a fraction. Keep the fraction spelling for library consumers.
  if (input.ocrUrgentMinConfidence !== undefined) {
    if (!Number.isFinite(input.ocrUrgentMinConfidence) || input.ocrUrgentMinConfidence < 0 || input.ocrUrgentMinConfidence > 100) {
      throw new TypeError('ocrUrgentMinConfidence must be 0..100');
    }
    options.minOcrConfidence = input.ocrUrgentMinConfidence / 100;
  }
  for (const key of Object.keys(defaults)) {
    if (!Number.isFinite(options[key])) throw new TypeError(`${key} must be finite`);
    if (key === 'minOcrConfidence') {
      if (options[key] < 0 || options[key] > 1) throw new TypeError(`${key} must be 0..1`);
    } else if (key === 'threshold') {
      if (options[key] <= 0) throw new TypeError('threshold must be positive');
    } else if (!Number.isSafeInteger(options[key]) || options[key] < (['cooldownMs', 'maxFutureSkewMs'].includes(key) ? 0 : 1)) {
      throw new TypeError(`${key} must be a positive safe integer (cooldown and skew may be zero)`);
    }
  }
  if (input.flamewarWindowMs === undefined && options.flamewarWindowMs > options.retentionMs) {
    options.flamewarWindowMs = options.retentionMs;
  }
  if (options.windowMs > options.retentionMs) throw new TypeError('windowMs must not exceed retentionMs');
  if (options.flamewarWindowMs > options.retentionMs) throw new TypeError('flamewarWindowMs must not exceed retentionMs');
  if (options.rateWindowMs > options.retentionMs || options.volumeWindowMs > options.retentionMs) {
    throw new TypeError('rate/volume windows must not exceed retentionMs');
  }
  if (options.maxTextLength > 65536 || options.maxEvidencePerMark > 128) throw new TypeError('Text/evidence limit exceeds safe maximum');
  if (options.now !== undefined && typeof options.now !== 'function') throw new TypeError('now must be a function');
  return options;
}

function stateActorId(message) {
  if (message.anonymous && Number.isSafeInteger(message.senderChatId)) {
    return message.senderChatId;
  }
  return message.userId;
}

function targetOf(message) {
  if (Number.isSafeInteger(message.replyToUserId) && message.replyToUserId !== message.userId) return message.replyToUserId;
  const mentioned = [...new Set((message.mentionedUserIds ?? []).filter((id) => Number.isSafeInteger(id) && id !== message.userId))];
  return mentioned.length === 1 ? mentioned[0] : null;
}

function validateMessage(message) {
  if (!message || typeof message !== 'object') throw new TypeError('message must be an object');
  for (const field of ['chatId', 'userId', 'messageId']) {
    if (!Number.isSafeInteger(message[field])) throw new TypeError(`${field} must be a safe integer`);
  }
  if (!Number.isFinite(message.timestamp) || message.timestamp < 0) throw new TypeError('timestamp must be nonnegative milliseconds');
  if (message.text !== undefined && typeof message.text !== 'string') throw new TypeError('text must be a string');
  if (message.mentionedUserIds !== undefined && (!Array.isArray(message.mentionedUserIds) || message.mentionedUserIds.length > 100)) {
    throw new TypeError('mentionedUserIds must be an array of at most 100 ids');
  }
}

function runs(records, condition, minimum, similar = () => true) {
  const evidence = [];
  let run = [];
  for (const record of records) {
    const previous = run.at(-1);
    if (!condition(record)) { run = []; continue; }
    if (!previous || (record.sequence === previous.sequence + 1 && record.timestamp >= previous.timestamp && similar(run[0], record))) {
      run.push(record);
    } else run = [record];
    if (run.length === minimum) evidence.push(...run);
    else if (run.length > minimum) evidence.push(record);
  }
  return [...new Map(evidence.map((record) => [record.messageId, record])).values()];
}

// Return only the run ending at the latest chat observation. This lets the
// enforcement contract fire on the threshold-crossing message, rather than on
// every later message, snapshot, edit, or duplicate delivery.
function trailingRun(records, condition, similar = () => true) {
  const sorted = [...records].sort((a, b) => a.sequence - b.sequence);
  let run = [];
  for (const record of sorted) {
    const previous = run.at(-1);
    if (!condition(record)) { run = []; continue; }
    if (!previous || (record.sequence === previous.sequence + 1 && record.timestamp >= previous.timestamp && similar(run[0], record))) {
      run.push(record);
    } else run = [record];
  }
  return run;
}

/** A bounded, in-memory candidate detector. It never executes moderation actions. */
export class SituationDetector {
  constructor(options = {}) {
    this.options = optionsWithDefaults(options);
    this.rules = compileRules(options.rules, this.options);
    this.windows = [...new Set([DAY, this.options.windowMs, this.options.flamewarWindowMs, this.options.rateWindowMs, this.options.volumeWindowMs,
      ...this.rules.map((rule) => rule.windowMs)].map((ms) => Math.min(ms, this.options.retentionMs)))];
    this.now = options.now ?? Date.now;
    this.fingerprint = createFingerprinter();
    this.users = new Map();
    this.chatUsers = new Map();
    this.chats = new Map();
    this.lastTime = 0;
    this.lastPruneAt = -Infinity;
    this.observeCountSincePrune = 0;
    this.order = 0;
    this.stats = { evictedUsers: 0, evictedEvidence: 0, evictedMarks: 0 };
    this.totalEvidence = 0;
    this.totalMarks = 0;
    this.totalMarkEvidence = 0;
  }

  _time() {
    const value = this.now();
    if (!Number.isFinite(value) || value < 0) throw new TypeError('now() must return nonnegative milliseconds');
    // A wall-clock adjustment backwards must not resurrect expired evidence/cooldowns.
    this.lastTime = Math.max(this.lastTime, value);
    return this.lastTime;
  }

  _key(chatId, userId) { return `${chatId}:${userId}`; }

  _addState(key, state) {
    this.users.set(key, state);
    let keys = this.chatUsers.get(state.chatId);
    if (!keys) {
      keys = new Set();
      this.chatUsers.set(state.chatId, keys);
    }
    keys.add(key);
  }

  _removeState(key) {
    const state = this.users.get(key);
    if (!state) return;
    this.totalEvidence -= state.records.size;
    this.totalMarks -= state.marks.size;
    for (const mark of state.marks.values()) this.totalMarkEvidence -= mark.evidenceMessageIds.length;
    this.users.delete(key);
    const keys = this.chatUsers.get(state.chatId);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) this.chatUsers.delete(state.chatId);
    }
  }

  _setRecord(state, messageId, record) {
    if (!state.records.has(messageId)) this.totalEvidence++;
    state.records.set(messageId, record);
  }

  _deleteRecord(state, messageId) {
    if (state.records.delete(messageId)) {
      this.totalEvidence--;
      return true;
    }
    return false;
  }

  _setMarks(state, nextMarks) {
    this.totalMarks -= state.marks.size;
    for (const mark of state.marks.values()) this.totalMarkEvidence -= mark.evidenceMessageIds.length;
    state.marks = nextMarks;
    this.totalMarks += nextMarks.size;
    for (const mark of nextMarks.values()) this.totalMarkEvidence += mark.evidenceMessageIds.length;
  }

  _deleteMark(state, id) {
    const old = state.marks.get(id);
    if (!old) return false;
    state.marks.delete(id);
    this.totalMarks--;
    this.totalMarkEvidence -= old.evidenceMessageIds.length;
    return true;
  }

  _pruneState(key, state, now) {
    const cutoff = now - this.options.retentionMs;
    for (const [id, record] of state.records) {
      if (record.timestamp <= cutoff) this._deleteRecord(state, id);
    }
    for (const [id, mark] of state.marks) {
      if (mark.expiresAt <= now || mark.evidenceMessageIds.some((messageId) => !state.records.has(messageId))) {
        this._deleteMark(state, id);
      }
    }
    if (!state.records.size && now - state.touchedAt >= this.options.retentionMs) {
      this._removeState(key);
      return false;
    }
    return true;
  }

  _hasExceededCaps() {
    return this.users.size > this.options.maxUsers
      || this.totalEvidence > this.options.maxTotalEvidence
      || this.totalMarks > this.options.maxTotalMarks
      || this.totalMarkEvidence > this.options.maxTotalMarkEvidence;
  }

  _maybePrune(now, touchedKey, touchedState) {
    if (
      now - this.lastPruneAt >= PRUNE_INTERVAL_MS
      || this.observeCountSincePrune >= PRUNE_EVERY_OBSERVATIONS
      || this.users.size > this.options.maxUsers
    ) {
      this._prune(now);
      return this.users.get(touchedKey);
    }
    if (touchedState) {
      const alive = this._pruneState(touchedKey, touchedState, now);
      return alive ? touchedState : undefined;
    }
    return undefined;
  }

  _prune(now) {
    this.lastPruneAt = now;
    this.observeCountSincePrune = 0;
    for (const [key, state] of this.users) {
      this._pruneState(key, state, now);
    }
    for (const chatId of this.chats.keys()) {
      if (!this.chatUsers.has(chatId)) this.chats.delete(chatId);
    }
    this._enforceCaps();
  }

  _enforceCaps() {
    while (this.users.size > this.options.maxUsers) {
      const oldest = [...this.users].reduce((a, b) => a[1].touchedOrder < b[1].touchedOrder ? a : b);
      this._removeState(oldest[0]);
      this.stats.evictedUsers++;
    }
    let totalRecords = 0;
    let totalMarks = 0;
    let totalMarkEvidence = 0;
    let needsPerUserRecordTrim = false;
    for (const state of this.users.values()) {
      totalRecords += state.records.size;
      if (state.records.size > this.options.maxMessagesPerUser) needsPerUserRecordTrim = true;
      totalMarks += state.marks.size;
      for (const mark of state.marks.values()) totalMarkEvidence += mark.evidenceMessageIds.length;
    }
    if (totalRecords > this.options.maxTotalEvidence) {
      const records = [...this.users.values()].flatMap((state) => [...state.records.values()].map((record) => ({ state, record })));
      records.sort((a, b) => a.record.timestamp - b.record.timestamp || a.record.order - b.record.order);
      let excess = records.length - this.options.maxTotalEvidence;
      for (const { state, record } of records) {
        if (excess-- <= 0) break;
        state.records.delete(record.messageId);
        this.stats.evictedEvidence++;
        totalRecords--;
      }
      needsPerUserRecordTrim = true;
    }
    if (needsPerUserRecordTrim) {
      totalMarks = 0;
      totalMarkEvidence = 0;
      for (const state of this.users.values()) {
        while (state.records.size > this.options.maxMessagesPerUser) {
          const oldest = [...state.records.values()].reduce((a, b) => a.timestamp < b.timestamp || (a.timestamp === b.timestamp && a.order < b.order) ? a : b);
          state.records.delete(oldest.messageId);
          this.stats.evictedEvidence++;
          totalRecords--;
        }
        for (const [id, mark] of state.marks) {
          if (mark.evidenceMessageIds.some((messageId) => !state.records.has(messageId))) state.marks.delete(id);
        }
        totalMarks += state.marks.size;
        for (const mark of state.marks.values()) totalMarkEvidence += mark.evidenceMessageIds.length;
      }
    }
    if (totalMarks > this.options.maxTotalMarks || totalMarkEvidence > this.options.maxTotalMarkEvidence) {
      const marks = [...this.users.values()].flatMap((state) => [...state.marks].map(([id, mark]) => ({ state, id, mark })));
      marks.sort((a, b) => a.mark.updatedAt - b.mark.updatedAt);
      let markCount = marks.length;
      let evidenceCount = marks.reduce((sum, { mark }) => sum + mark.evidenceMessageIds.length, 0);
      for (const { state, id, mark } of marks) {
        if (markCount <= this.options.maxTotalMarks && evidenceCount <= this.options.maxTotalMarkEvidence) break;
        state.marks.delete(id);
        markCount--;
        evidenceCount -= mark.evidenceMessageIds.length;
        this.stats.evictedMarks++;
      }
      totalMarks = markCount;
      totalMarkEvidence = evidenceCount;
    }
    this.totalEvidence = totalRecords;
    this.totalMarks = totalMarks;
    this.totalMarkEvidence = totalMarkEvidence;
  }

  _chatStates(chatId) {
    const keys = this.chatUsers.get(chatId);
    if (!keys || keys.size === 0) return [];
    const states = [];
    for (const key of keys) {
      const state = this.users.get(key);
      if (state) states.push(state);
    }
    return states;
  }

  _chatRecords(chatId) {
    const states = this._chatStates(chatId);
    const out = [];
    for (const state of states) {
      for (const record of state.records.values()) out.push(record);
    }
    return out;
  }

  _requested(record, chatRecords) {
    if (record.facts.usefulRecommendation) return true;
    return chatRecords.some((request) => request.userId !== record.userId && request.facts.request
      && request.sequence < record.sequence && request.timestamp <= record.timestamp
      && record.timestamp - request.timestamp < 300000
      && (record.replyToUserId === request.userId || record.sequence === request.sequence + 1));
  }

  _refresh(state, now, enforceCaps = true) {
    const records = [...state.records.values()].sort((a, b) => a.sequence - b.sequence);
    const inWindow = (record, ms) => record.timestamp > now - Math.min(ms, this.options.retentionMs) && record.timestamp <= now;
    const recent = records.filter((record) => inWindow(record, this.options.windowMs));
    // Other authors need recalculation only when a sliding window loses a record.
    state.nextExpiry = Infinity;
    for (const record of records) for (const ms of this.windows) {
      const end = record.timestamp + ms;
      if (end > now) state.nextExpiry = Math.min(state.nextExpiry, end);
    }
    const marks = new Map();
    const add = (rule, score, evidence, { windowMs = this.options.windowMs, targetUserId = null, urgent = false, evidenceTypes = [] } = {}) => {
      if (!evidence.length) return;
      const sorted = [...evidence].sort((a, b) => a.timestamp - b.timestamp || a.order - b.order);
      const capped = sorted.slice(-this.options.maxEvidencePerMark);
      const key = `${rule}:${targetUserId ?? ''}`;
      marks.set(key, {
        rule, type: rule, score, count: evidence.length, targetUserId, urgent,
        evidenceMessageIds: capped.map((record) => record.messageId),
        evidenceTypes: [...new Set(evidenceTypes)],
        createdAt: sorted[0].timestamp, updatedAt: sorted.at(-1).timestamp,
        expiresAt: sorted.at(-1).timestamp + Math.min(windowMs, this.options.retentionMs),
      });
    };

    const negativeTargets = new Set(records.filter((record) => record.facts.negative && inWindow(record, DAY)).map((record) => record.targetId));
    for (const targetId of negativeTargets) {
      const evidence = records.filter((record) => record.targetId === targetId && record.facts.negative && inWindow(record, DAY));
      add(evidence.length >= 3 ? 'harassment' : 'targeted_negative', evidence.length >= 3 ? 6 : 2, evidence,
        { windowMs: DAY, targetUserId: targetId, evidenceTypes: ['targeted_negative', 'explicit_target'] });
    }
    add('bullying_incitement', 4, recent.filter((record) => record.facts.bullyingIncitement),
      { windowMs: this.options.flamewarWindowMs, evidenceTypes: ['incitement_to_harass'] });
    add('mother_insult_candidate', 6, recent.filter((record) => record.facts.motherInsult),
      { evidenceTypes: ['mother_insult_pattern', 'needs_context'] });
    add('hate_incitement_candidate', 6, recent.filter((record) => record.facts.hateIncitement),
      { evidenceTypes: ['hate_speech_or_provocation'] });
    add('prohibited_symbol_candidate', 6, recent.filter((record) => record.facts.prohibitedSymbol),
      { evidenceTypes: ['nazi_symbol_or_slogan'] });
    add('violence_call_candidate', 6, recent.filter((record) => record.facts.violenceCall),
      { evidenceTypes: ['call_to_violence'] });
    add('admin_impersonation_candidate', 6, recent.filter((record) => record.facts.adminImpersonation),
      { evidenceTypes: ['admin_impersonation_claim'] });
    add('repeat_spam', 6, runs(recent, (record) => !!record.facts.textHash, this.options.repeatMinMessages, (a, b) => nearlyIdentical(a.facts, b.facts)),
      { evidenceTypes: ['consecutive', 'near_duplicate'] });
    add('voice_sequence_candidate', 2, runs(recent, (record) => record.facts.voice, this.options.voiceSequenceMinMessages), { evidenceTypes: ['consecutive', 'voice'] });
    add('long_voice_candidate', 1, recent.filter((record) => record.facts.longVoice), { evidenceTypes: ['voice', 'duration_over_120s'] });

    add('scam_job_spam', 10, recent.filter((record) => record.facts.scamJobSpam),
      { evidenceTypes: ['job_recruitment_scam', 'payment_or_lure', 'external_contact'] });
    add('scam_job_candidate', 6, recent.filter((record) => record.facts.scamJobCandidate && !record.facts.scamJobSpam),
      { evidenceTypes: ['job_recruitment_scam', 'low_confidence_ocr'] });

    const promoted = recent.filter((record) => record.facts.promotion);
    const chatRecords = promoted.length ? this._chatRecords(state.chatId) : [];
    const promotion = promoted.filter((record) => !this._requested(record, chatRecords));
    add(promotion.length >= 3 ? 'repeated_unsolicited_promotion' : 'promotion_candidate', promotion.length >= 3 ? 6 : 2,
      promotion, { evidenceTypes: ['promotion_language', 'link_or_price', 'no_observed_request'] });

    for (const [fact, rule, sources] of [['urgentThreat', 'credible_threat', 'urgentThreatSources'], ['urgentDoxxing', 'potential_doxxing', 'urgentDoxxingSources']]) {
      const evidence = recent.filter((record) => record.facts[fact]);
      const targets = new Set(evidence.map((record) => record.targetId));
      for (const targetUserId of targets) {
        const targeted = evidence.filter((record) => record.targetId === targetUserId);
        add(rule, 10, targeted, { targetUserId, urgent: true,
          evidenceTypes: [rule === 'credible_threat' ? 'target_intent_harm' : 'disclosure_personal_data_third_party',
            ...targeted.flatMap((record) => record.facts[sources]),
            ...(rule === 'potential_doxxing' ? targeted.flatMap((record) => record.facts.sensitiveKinds) : [])] });
      }
    }
    add('threat_candidate', 2, recent.filter((record) => record.facts.threatCandidate && !record.facts.urgentThreat),
      { evidenceTypes: ['ambiguous_or_low_confidence'] });
    add('threat_review', 6, recent.filter((record) => record.facts.threatReview && !record.facts.urgentThreat),
      { evidenceTypes: ['directed_harm_needs_context'] });
    add('disclosure_review', 6, recent.filter((record) => record.facts.disclosureReview),
      { evidenceTypes: ['public_profile_ownership_needs_context'] });
    add('disclosure_candidate', 2, recent.filter((record) => record.facts.doxxing && !record.facts.urgentDoxxing),
      { evidenceTypes: ['low_confidence_ocr'] });
    for (const rule of this.rules) {
      const evidence = records.filter((record) => inWindow(record, rule.windowMs) && record.customMatches.includes(rule.id));
      if (evidence.length >= rule.minOccurrences) add(`custom:${rule.id}`, rule.score, evidence,
        { windowMs: rule.windowMs, evidenceTypes: ['configured_pattern_candidate'] });
    }
    // Preserve strongest marks when the per-user cap is reached; do not multiply a score by frequency.
    while (state.records.size > this.options.maxMessagesPerUser) {
      const oldest = [...state.records.values()].reduce((a, b) => a.timestamp < b.timestamp || (a.timestamp === b.timestamp && a.order < b.order) ? a : b);
      this._deleteRecord(state, oldest.messageId);
      this.stats.evictedEvidence++;
    }
    const nextMarks = new Map([...marks]
      .filter(([, mark]) => mark.evidenceMessageIds.every((messageId) => state.records.has(messageId)))
      .sort((a, b) => Number(b[1].urgent) - Number(a[1].urgent) || b[1].score - a[1].score)
      .slice(0, this.options.maxMarksPerUser));
    this._setMarks(state, nextMarks);
    if (enforceCaps && this._hasExceededCaps()) this._enforceCaps();
  }

  _deterministicAction(state, record, now) {
    const records = [...state.records.values()].sort((a, b) => a.sequence - b.sequence);
    const inWindow = (item, ms) => item.timestamp > now - Math.min(ms, this.options.retentionMs) && item.timestamp <= now;
    const recent = records.filter((item) => inWindow(item, this.options.windowMs));
    const candidates = [];
    const runCandidate = (reason, seconds, run, minimum) => {
      // Exact threshold crossing is one incident. Continuing the same run does
      // not emit an unbounded stream of moderation commands.
      if (run.length === minimum && run.at(-1)?.messageId === record.messageId) {
        candidates.push({ reason, seconds, evidence: run });
      }
    };
    runCandidate('repeat_spam', 600, trailingRun(recent, (item) => !!item.facts.textHash,
      (a, b) => nearlyIdentical(a.facts, b.facts)), this.options.repeatMinMessages);

    runCandidate('voice_sequence_spam', 1800, trailingRun(recent, (item) => item.facts.voice),
      this.options.voiceSequenceMinMessages);

    if (record.facts.scamJobSpam) {
      candidates.push({
        reason: 'scam_job_spam',
        category: 'advertising',
        seconds: MAX_AUTONOMOUS_MUTE_SECONDS,
        deleteMessage: true,
        evidence: [record],
      });
    }

    if (!candidates.length) return null;
    // If one message proves several conditions, use the longest applicable
    // sanction and keep all other signals as ordinary marks for review.
    const selected = candidates.reduce((best, item) => item.seconds > best.seconds ? item : best);
    return {
      action: 'mute',
      seconds: selected.seconds,
      reason: selected.reason,
      ...(selected.category ? { category: selected.category } : {}),
      ...(selected.deleteMessage ? { deleteMessage: true } : {}),
      chatId: state.chatId,
      userId: state.rawUserId ?? state.userId,
      evidenceMessageIds: selected.evidence.map((item) => item.messageId),
    };
  }

  _result(state, now, extra = {}) {
    const marks = state ? structuredClone([...state.marks.values()]) : [];
    const score = marks.reduce((sum, mark) => sum + mark.score, 0);
    const evidenceMessageIds = [...new Set(marks.flatMap((mark) => mark.evidenceMessageIds))];
    return {
      chatId: state?.chatId ?? extra.chatId, userId: state?.userId ?? extra.userId,
      // This is the potential action subject (the author), not the harassment
      // victim. A mark's targetUserId is the addressed/victimized participant.
      targetUserId: state?.userId ?? extra.userId ?? null,
      marks, score, threshold: this.options.threshold,
      userScore: 0, chatScore: 0, userThreshold: 1, chatThreshold: CHAT_THRESHOLD, activation: null,
      flamewarActive: false, scoreMultiplier: 1,
      shouldInvoke: false, urgent: false, urgentCategories: [], urgentEvidenceMessageIds: [],
      // A synchronous, fully evidenced algorithmic instruction for the main
      // harness. It is null for LLM candidates, snapshots and weak heuristics.
      deterministicAction: null,
      reasons: marks.map((mark) => mark.rule), evidenceMessageIds,
      cooldownRemainingMs: state?.lastInvokedAt == null ? 0 : Math.max(0, this.options.cooldownMs - (now - state.lastInvokedAt)),
      observedAt: now, ...extra,
    };
  }

  // Compute both meters from the same bounded, unconsumed evidence. A chat review
  // consumes its contributors together; a personal review consumes only that author.
  // When a flamewar ("срач") is active in the chat, sensitivity doubles (2x).
  _meters(chatId, userId, now, multiplier = 1) {
    const members = this._chatStates(chatId);
    let refreshed = false;
    for (const s of members) if (s.marks.size && s.nextExpiry <= now) {
      this._refresh(s, now, false);
      refreshed = true;
    }
    if (refreshed && this._hasExceededCaps()) this._enforceCaps();
    const contributors = [];
    let userPoints = 0, chatPoints = 0;
    for (const s of members) {
      const pending = [...s.marks.values()].filter((m) => m.evidenceMessageIds.some((id) => {
        const r = s.records.get(id);
        return r && !r.invokedRules.includes(m.rule);
      }));
      if (!pending.length) continue;
      const points = pending.reduce((sum, m) => sum + (m.urgent ? Math.max(this.options.threshold, m.score) : m.score * multiplier), 0);
      if (userId !== null && s.userId === userId) userPoints = points;
      chatPoints += Math.min(this.options.threshold, points);
      contributors.push({ state: s, pending });
    }
    return { userScore: Math.min(1, userPoints / this.options.threshold),
      chatScore: Math.min(CHAT_THRESHOLD, chatPoints / this.options.threshold), pendingScore: userPoints, contributors };
  }

  _consume({ state, pending }) {
    for (const mark of pending) {
      const records = mark.evidenceMessageIds.map((id) => state.records.get(id));
      for (const r of records) if (r && !r.invokedRules.includes(mark.rule)) r.invokedRules.push(mark.rule);
    }
  }

  // Analyze chat-wide flamewar ("срач") activity algorithmically without an LLM:
  // 1) Ordinary flamewar (active: true): >=2 interacting participants trading
  //    directed hostility/sendoffs (including "пошёл нахуй") -> doubles trigger
  //    sensitivity (2x) so the agent periodically checks if it crosses the line.
  // 2) Escalated flamewar (escalated): severe personal dehumanization / extrusion /
  //    death-wishes / incitement crossing the line -> 5-minute deterministic mute
  //    for the active offenders + public admin ping.
  _analyzeFlamewar(chatId, messageId, now, preFetchedChatRecords = null) {
    const windowMs = Math.min(this.options.flamewarWindowMs, this.options.retentionMs);
    const chatRecords = (preFetchedChatRecords ?? this._chatRecords(chatId))
      .filter((r) => r.timestamp > now - windowMs && r.timestamp <= now)
      .sort((a, b) => a.sequence - b.sequence || a.order - b.order);
    if (chatRecords.length < 2) return { active: false, escalated: null };

    // Group hostile interactions into connected components so disjoint,
    // unrelated messages to separate targets do not merge into one flamewar.
    const parent = new Map();
    const find = (x) => {
      let cur = x;
      while (parent.has(cur) && parent.get(cur) !== cur) cur = parent.get(cur);
      return cur;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent.set(rb, ra);
    };

    const events = [];
    for (const r of chatRecords) {
      const isHostile = r.facts.negative || r.facts.directedAggression;
      if (!isHostile) continue;
      let targetId = r.targetId;
      if (targetId === null && r.facts.directedAggression) {
        // Attach a non-reply hostile message to an active conflict thread within 3 messages and 90s.
        const active = [...events].reverse().find((ev) =>
          (ev.record.userId !== r.userId || ev.targetId !== r.userId)
          && r.sequence - ev.record.sequence <= 3 && r.timestamp - ev.record.timestamp <= 90000);
        if (active) targetId = active.targetId !== r.userId ? active.targetId : active.record.userId;
      }
      if (targetId === null || targetId === r.userId) continue;
      if (!parent.has(r.userId)) parent.set(r.userId, r.userId);
      if (!parent.has(targetId)) parent.set(targetId, targetId);
      union(r.userId, targetId);
      events.push({ record: r, targetId });
    }

    const components = new Map();
    for (const ev of events) {
      const root = find(ev.record.userId);
      if (!components.has(root)) components.set(root, []);
      components.get(root).push(ev);
    }

    let active = false;
    let escalated = null;
    for (const comp of components.values()) {
      const records = comp.map((ev) => ev.record);
      const allParticipants = [...new Set(records.map((r) => r.userId))];
      if (allParticipants.length >= 2 && records.length >= 2) active = true;

      if (messageId === null || escalated) continue;
      // Only consider unconsumed severe events so a participant who already served
      // their 5-minute mute and stayed silent is never re-muted by someone else's follow-up.
      const severeEvents = comp.filter((ev) => ev.record.facts.severeAggression && !ev.record.invokedRules.includes('flamewar'));
      const severeRecords = severeEvents.map((ev) => ev.record);
      if (!severeRecords.some((r) => r.messageId === messageId)) continue;
      const severeOffenders = [...new Set(severeRecords.map((r) => r.userId))];
      if (severeOffenders.length < 2) continue;

      const byTarget = new Map();
      for (const ev of severeEvents) byTarget.set(ev.targetId, (byTarget.get(ev.targetId) || 0) + 1);
      const maxOnSingleTarget = Math.max(...byTarget.values());
      const hasEscalation = severeRecords.some((r) => r.facts.bullyingIncitement || r.facts.extrusion);

      // Crosses past ordinary flamewar when severe abuse escalates:
      // - >=3 distinct severe offenders in the conflict, OR
      // - >=2 severe offenders with >=4 severe attacks, OR
      // - >=2 severe offenders piling >=3 severe attacks onto the same target.
      const crossesLine = severeOffenders.length >= 3
        || severeRecords.length >= 4
        || (maxOnSingleTarget >= 3 && (severeRecords.length >= 3 || hasEscalation));
      if (!crossesLine) continue;

      // Ensure at least one latest evidence message per distinct offender survives maxEvidencePerMark capping.
      const capLimit = this.options.maxEvidencePerMark;
      let capped = severeRecords.slice(-capLimit);
      if (new Set(capped.map((r) => r.userId)).size < 2 && capLimit >= 2) {
        const latestPerOffender = new Map();
        for (const r of severeRecords) latestPerOffender.set(r.userId, r);
        const guaranteed = [...latestPerOffender.values()].sort((a, b) => a.sequence - b.sequence || a.order - b.order).slice(-capLimit);
        const guaranteedIds = new Set(guaranteed.map((r) => r.messageId));
        const fill = severeRecords.filter((r) => !guaranteedIds.has(r.messageId)).slice(-(capLimit - guaranteed.length));
        capped = [...guaranteed, ...fill].sort((a, b) => a.sequence - b.sequence || a.order - b.order);
      }
      const participantUserIds = [...new Set(capped.map((r) => r.userId))].slice(0, 16);
      const primaryTarget = [...byTarget.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
      escalated = {
        participantUserIds,
        evidence: severeRecords,
        mark: {
          rule: 'flamewar',
          type: 'flamewar',
          score: 6,
          count: severeRecords.length,
          targetUserId: primaryTarget,
          participantUserIds,
          urgent: false,
          evidenceMessageIds: capped.map((r) => r.messageId),
          evidenceTypes: ['flamewar', 'multiple_participants', 'chat_wide_escalation'],
          createdAt: severeRecords[0].timestamp,
          updatedAt: severeRecords.at(-1).timestamp,
          expiresAt: severeRecords.at(-1).timestamp + windowMs,
        },
      };
    }
    return { active, escalated };
  }

  _tempLevel(score) {
    return score >= 75 ? 'critical' : score >= 50 ? 'hot' : score >= 25 ? 'warm' : 'calm';
  }

  _scoreUserFromStats(chatId, userId, stat = null, userScore = null) {
    const outHostile = stat?.outHostile ?? 0;
    const outSevere = stat?.outSevere ?? 0;
    const outUrgent = stat?.outUrgent ?? 0;
    const inHostile = stat?.inHostile ?? 0;
    const inSevere = stat?.inSevere ?? 0;
    const inUrgent = stat?.inUrgent ?? 0;
    const attackersCount = stat?.attackers?.size ?? 0;

    const state = this.users.get(this._key(chatId, userId));
    const marks = state ? [...state.marks.values()] : [];
    const activeMarkScore = marks.reduce((sum, m) => sum + (m.score || 0), 0);
    const effUserScore = userScore !== null
      ? userScore
      : Math.min(1, activeMarkScore / this.options.threshold);

    const outgoingRaw = Math.min(36, outHostile * 12)
      + Math.min(30, outSevere * 15)
      + Math.min(45, outUrgent * 35)
      + Math.min(24, Math.round(effUserScore * 24));
    const outgoingScore = Math.max(0, Math.min(100, outgoingRaw));

    const multiAttackerBonus = attackersCount >= 2 ? Math.min(25, attackersCount * 10) : 0;
    const incomingRaw = Math.min(36, inHostile * 12)
      + Math.min(30, inSevere * 15)
      + Math.min(45, inUrgent * 35)
      + multiAttackerBonus;
    const incomingScore = Math.max(0, Math.min(100, incomingRaw));

    // Overall tension around this person: dominant side + cross-escalation boost when both are heated.
    const bothBoost = outgoingScore >= 25 && incomingScore >= 25
      ? Math.min(15, Math.round(Math.min(outgoingScore, incomingScore) * 0.3))
      : 0;
    const score = Math.max(0, Math.min(100, Math.max(outgoingScore, incomingScore) + bothBoost));

    return {
      userId,
      score,
      level: this._tempLevel(score),
      userScore: Number(effUserScore.toFixed(2)),
      outgoingScore,
      incomingScore,
      attackers: attackersCount,
      activeMarks: marks.length,
      urgentSignals: outUrgent + inUrgent,
    };
  }

  /**
   * Computes a bounded 0..100 tension score for a specific participant in a chat:
   * - outgoingScore: tension generated BY this person (hostility, severe/urgent signals, active marks)
   * - incomingScore: tension/pressure directed AT this person (targeted attacks, pile-on, threats, doxxing)
   */
  getUserTemperature(chatId, userId, nowInput = null, { chatRecords = null, userScore = null } = {}) {
    if (!Number.isSafeInteger(userId) || userId <= 0) return null;
    const now = nowInput ?? this._time();
    if (nowInput === null) this._prune(now);
    const tempWindowMs = Math.min(300000, this.options.retentionMs);
    const records = (chatRecords || this._chatRecords(chatId))
      .filter((r) => r.timestamp > now - tempWindowMs && r.timestamp <= now);

    const stat = { outHostile: 0, outSevere: 0, outUrgent: 0, inHostile: 0, inSevere: 0, inUrgent: 0, attackers: new Set() };
    for (const r of records) {
      const f = r.facts || {};
      const isHostile = Boolean(f.negative || f.directedAggression || f.severeAggression || f.motherInsult || f.bullyingIncitement || f.hateIncitement || f.violenceCall);
      const isSevere = Boolean(f.severeAggression || f.urgentThreat || f.urgentDoxxing || f.threatReview || f.disclosureReview || f.violenceCall);
      const isUrgent = Boolean(f.urgentThreat || f.urgentDoxxing);

      if (r.userId === userId) {
        if (isHostile) stat.outHostile++;
        if (isSevere) stat.outSevere++;
        if (isUrgent) stat.outUrgent++;
      } else if (r.targetId === userId) {
        if (isHostile) { stat.inHostile++; stat.attackers.add(r.userId); }
        if (isSevere) { stat.inSevere++; stat.attackers.add(r.userId); }
        if (isUrgent) { stat.inUrgent++; stat.attackers.add(r.userId); }
      }
    }

    return this._scoreUserFromStats(chatId, userId, stat, userScore);
  }

  /**
   * Computes bounded 0..100 live tension ("temperature") for BOTH the chat as a
   * whole and the involved participants (author, target/victim, and hottest users)
   * in a single O(R) pass over recent chat records.
   */
  getChatTemperature(chatId, nowInput = null, { userId = null, targetUserId = null, flamewarActive = null, userScore = null, chatScore = null, chatRecords = null } = {}) {
    const now = nowInput ?? this._time();
    if (nowInput === null) this._prune(now);
    const tempWindowMs = Math.min(300000, this.options.retentionMs);
    const velocityWindowMs = Math.min(60000, this.options.retentionMs);
    const allChatRecords = chatRecords ?? this._chatRecords(chatId);
    const records = allChatRecords.filter((r) => r.timestamp > now - tempWindowMs && r.timestamp <= now);

    let messagesPerMin = 0;
    let hostileMessages = 0;
    let severeMessages = 0;
    let urgentSignals = 0;
    const authors = new Set();
    const participantIds = new Set();
    const userStats = new Map();
    const ensureStat = (uid) => {
      let st = userStats.get(uid);
      if (!st) {
        st = { outHostile: 0, outSevere: 0, outUrgent: 0, inHostile: 0, inSevere: 0, inUrgent: 0, attackers: new Set() };
        userStats.set(uid, st);
      }
      return st;
    };

    for (const r of records) {
      authors.add(r.userId);
      if (Number.isSafeInteger(r.userId) && r.userId > 0) participantIds.add(r.userId);
      if (Number.isSafeInteger(r.targetId) && r.targetId > 0) participantIds.add(r.targetId);
      if (r.timestamp > now - velocityWindowMs) messagesPerMin++;
      const f = r.facts || {};
      const isHostile = Boolean(f.negative || f.directedAggression || f.severeAggression || f.motherInsult || f.bullyingIncitement || f.hateIncitement || f.violenceCall);
      const isSevere = Boolean(f.severeAggression || f.urgentThreat || f.urgentDoxxing || f.threatReview || f.disclosureReview || f.violenceCall);
      const isUrgent = Boolean(f.urgentThreat || f.urgentDoxxing);
      if (isHostile) hostileMessages++;
      if (isSevere) severeMessages++;
      if (isUrgent) urgentSignals++;

      if (isHostile || isSevere || isUrgent) {
        if (Number.isSafeInteger(r.userId) && r.userId > 0) {
          const outStat = ensureStat(r.userId);
          if (isHostile) outStat.outHostile++;
          if (isSevere) outStat.outSevere++;
          if (isUrgent) outStat.outUrgent++;
        }
        if (Number.isSafeInteger(r.targetId) && r.targetId > 0 && r.targetId !== r.userId) {
          const inStat = ensureStat(r.targetId);
          if (isHostile) { inStat.inHostile++; inStat.attackers.add(r.userId); }
          if (isSevere) { inStat.inSevere++; inStat.attackers.add(r.userId); }
          if (isUrgent) { inStat.inUrgent++; inStat.attackers.add(r.userId); }
        }
      }
    }

    const fwActive = flamewarActive !== null ? Boolean(flamewarActive) : this._analyzeFlamewar(chatId, null, now, allChatRecords).active;
    const scoreMultiplier = fwActive ? 2 : 1;
    const effectiveChatScore = chatScore !== null ? chatScore : this._meters(chatId, null, now, scoreMultiplier).chatScore;

    const rawScore = Math.min(15, Math.round(messagesPerMin * 1.2))
      + Math.min(30, hostileMessages * 6)
      + Math.min(25, severeMessages * 10)
      + (fwActive ? 20 : 0)
      + Math.min(15, Math.round(effectiveChatScore * 10))
      + Math.min(40, urgentSignals * 25);
    const score = Math.max(0, Math.min(100, rawScore));
    const level = this._tempLevel(score);

    const user = Number.isSafeInteger(userId) && userId > 0
      ? this._scoreUserFromStats(chatId, userId, userStats.get(userId), userScore)
      : null;
    const target = Number.isSafeInteger(targetUserId) && targetUserId > 0 && targetUserId !== userId
      ? this._scoreUserFromStats(chatId, targetUserId, userStats.get(targetUserId), null)
      : null;

    const hotUsers = [];
    for (const uid of participantIds) {
      const ut = uid === userId && user
        ? user
        : (uid === targetUserId && target ? target : this._scoreUserFromStats(chatId, uid, userStats.get(uid), null));
      if (ut && ut.score >= 25) {
        hotUsers.push({
          userId: ut.userId,
          score: ut.score,
          level: ut.level,
          outgoingScore: ut.outgoingScore,
          incomingScore: ut.incomingScore,
          attackers: ut.attackers,
        });
      }
    }
    hotUsers.sort((a, b) => b.score - a.score);

    return {
      score,
      level,
      messagesPerMin,
      recentMessages: records.length,
      activeUsers: authors.size,
      hostileMessages,
      severeMessages,
      urgentSignals,
      flamewarActive: fwActive,
      chatScore: Number(effectiveChatScore.toFixed(2)),
      ...(user ? { user } : {}),
      ...(target ? { target } : {}),
      hotUsers: hotUsers.slice(0, 5),
    };
  }

  observe(message) {
    validateMessage(message);
    const now = this._time();
    this.observeCountSincePrune++;
    const actorId = stateActorId(message);
    const key = this._key(message.chatId, actorId);
    let state = this._maybePrune(now, key, this.users.get(key));
    const base = { chatId: message.chatId, userId: message.userId, targetUserId: message.userId, messageId: message.messageId };
    if (message.isBot) return this._result(null, now, { ...base, ignored: 'bot', marks: [], reasons: [], score: 0, evidenceMessageIds: [] });
    if (message.isOwner) {
      // Bot owner is immune to detector triggers, while still advancing chat sequence so spam runs break cleanly.
      let chat = this.chats.get(message.chatId);
      if (!chat) { chat = { sequence: 0 }; this.chats.set(message.chatId, chat); }
      chat.sequence++;
      return this._result(null, now, { ...base, ignored: 'owner', marks: [], reasons: [], score: 0, evidenceMessageIds: [] });
    }
    if (message.timestamp <= now - this.options.retentionMs || message.timestamp > now + this.options.maxFutureSkewMs) {
      // Stale replays cannot create a fresh urgent decision.
      return this._result(null, now, { ...base, ignored: 'timestamp_out_of_range', marks: [], reasons: [], score: 0, evidenceMessageIds: [] });
    }
    if (!state) {
      state = {
        chatId: message.chatId, userId: actorId, rawUserId: message.userId, records: new Map(), marks: new Map(),
        lastInvokedAt: null, touchedAt: now, touchedOrder: ++this.order,
      };
      this._addState(key, state);
    }
    const old = state.records.get(message.messageId);
    const targetId = targetOf(message);
    const extracted = extractFacts(message, targetId, this.options, this.fingerprint);
    const customMatches = matchRules(this.rules, extracted.sources, targetId);
    const tempUserId = actorId > 0 ? actorId : null;
    if (old && old.digest === extracted.digest && JSON.stringify(old.customMatches) === JSON.stringify(customMatches)) {
      this._refresh(state, now);
      const chatRecords = this._chatRecords(message.chatId);
      const { active: flamewarActive } = this._analyzeFlamewar(message.chatId, null, now, chatRecords);
      const scoreMultiplier = flamewarActive ? 2 : 1;
      const { userScore, chatScore } = this._meters(message.chatId, actorId, now, scoreMultiplier);
      const chatTemperature = this.getChatTemperature(message.chatId, now, {
        userId: tempUserId, targetUserId: targetId, flamewarActive, userScore, chatScore, chatRecords,
      });
      return this._result(state, now, { ...base, userScore, chatScore, flamewarActive, scoreMultiplier, chatTemperature, duplicate: true, edited: false });
    }
    state.touchedAt = now;
    state.touchedOrder = ++this.order;
    let chat = this.chats.get(message.chatId);
    if (!chat) {
      chat = { sequence: 0 };
      this.chats.set(message.chatId, chat);
    }
    const timestamp = old?.timestamp ?? Math.min(message.timestamp, now);
    const record = {
      messageId: message.messageId, userId: actorId, timestamp,
      sequence: old?.sequence ?? ++chat.sequence, order: old?.order ?? ++this.order,
      targetId, replyToUserId: Number.isSafeInteger(message.replyToUserId) ? message.replyToUserId : null,
      digest: extracted.digest, facts: extracted.facts,
      customMatches,
      // A single original message can bypass cooldown for each supported urgent
      // category once, even across edits/late OCR and wording changes.
      urgentDelivered: old?.urgentDelivered ?? [],
      invokedRules: old?.invokedRules ?? [],
    };
    this._setRecord(state, message.messageId, record);
    this._refresh(state, now);
    const chatRecords = this._chatRecords(message.chatId);
    const { active: flamewarActive, escalated: flamewar } = this._analyzeFlamewar(message.chatId, message.messageId, now, chatRecords);
    const scoreMultiplier = flamewarActive ? 2 : 1;
    const { userScore, chatScore, pendingScore, contributors } = this._meters(message.chatId, actorId, now, scoreMultiplier);
    const chatTemperature = this.getChatTemperature(message.chatId, now, {
      userId: tempUserId, targetUserId: targetId, flamewarActive, userScore, chatScore, chatRecords,
    });
    const result = this._result(state, now, { ...base, userScore, chatScore, flamewarActive, scoreMultiplier, chatTemperature, edited: !!old, duplicate: false });
    if (!state.records.has(message.messageId)) return { ...result, ignored: 'capacity' };
    const deterministicAction = old
      ? (record.facts.scamJobSpam && !old.facts?.scamJobSpam
        ? {
          action: 'mute',
          seconds: MAX_AUTONOMOUS_MUTE_SECONDS,
          reason: 'scam_job_spam',
          category: 'advertising',
          deleteMessage: true,
          chatId: state.chatId,
          userId: message.userId,
          evidenceMessageIds: [record.messageId],
        }
        : null)
      : this._deterministicAction(state, record, now);

    const urgentCategories = [];
    const fresh = now - timestamp <= 120000;
    if (fresh && record.facts.urgentThreat && !record.urgentDelivered.includes('threat')) urgentCategories.push('threat');
    if (fresh && record.facts.urgentDoxxing && !record.urgentDelivered.includes('personal_data')) urgentCategories.push('personal_data');
    // Critically, urgent only belongs to NEW sufficient evidence in this very
    // observation, never to historical marks or an innocent follow-up message.
    const urgent = urgentCategories.length > 0;
    const currentRules = [...state.marks.values()].filter((mark) => mark.evidenceMessageIds.includes(message.messageId)).map((mark) => mark.rule);
    const newRules = currentRules.filter((rule) => !record.invokedRules.includes(rule));
    if (flamewar) {
      result.marks = [...result.marks, flamewar.mark];
      result.reasons = [...result.reasons, 'flamewar'];
      result.score += flamewar.mark.score;
      result.evidenceMessageIds = [...new Set([...result.evidenceMessageIds, ...flamewar.mark.evidenceMessageIds])];
    }
    // Previously delivered strong marks must not lend their score to an
    // unrelated innocent follow-up (e.g. a new low-confidence ladder mark).
    // Severe score>=6 violation candidates bypass regular per-user cooldown so
    // an earlier regular trigger cannot suppress a serious violation within 60s.
    const hasNewSevereRule = fresh && newRules.some((rule) => SEVERE_COOLDOWN_BYPASS_RULES.has(rule));
    const eligible = (result.cooldownRemainingMs === 0 || hasNewSevereRule) && newRules.length > 0;
    const chatCooldownReady = now - (chat.lastReviewAt ?? -Infinity) >= this.options.cooldownMs;
    const chatReady = chatCooldownReady && (!!flamewar || (newRules.length > 0 && chatScore >= CHAT_THRESHOLD));
    const activation = urgent ? 'urgent' : chatReady ? 'chat' : eligible && userScore >= 1 ? 'user' : null;
    const shouldInvoke = activation !== null;
    let finalDeterministicAction = deterministicAction;
    if (!finalDeterministicAction && !old && flamewar && chatCooldownReady) {
      finalDeterministicAction = {
        action: 'mute',
        seconds: 300,
        reason: 'flamewar',
        category: 'flamewar',
        chatId: state.chatId,
        userId: message.userId,
        targetUserIds: flamewar.participantUserIds,
        evidenceMessageIds: flamewar.mark.evidenceMessageIds,
      };
    }
    if (activation === 'chat') {
      const chatIds = flamewar
        ? flamewar.mark.evidenceMessageIds
        : [...new Set(contributors.flatMap(({ pending }) => pending.flatMap((m) => m.evidenceMessageIds)))];
      result.chatEvidenceMessageIds = [...new Set(chatIds)].sort((a, b) => a - b).slice(-this.options.maxEvidencePerMark);
    }
    if (shouldInvoke) {
      state.lastInvokedAt = now;
      if (activation === 'chat') chat.lastReviewAt = now;
      for (const contributor of contributors) {
        if (activation === 'chat' || contributor.state === state) this._consume(contributor);
      }
      if (flamewar) {
        for (const r of flamewar.evidence) {
          if (!r.invokedRules.includes('flamewar')) r.invokedRules.push('flamewar');
        }
      }
      record.urgentDelivered = [...new Set([...record.urgentDelivered, ...urgentCategories])];
    }
    return {
      ...result, activation, shouldInvoke, urgent, urgentCategories, pendingScore,
      deterministicAction: finalDeterministicAction,
      urgentEvidenceMessageIds: urgent ? [message.messageId] : [],
      // Consumers that implement protective actions must still independently
      // check current author/admin status; detection itself grants no authority.
      cooldownRemainingMs: shouldInvoke ? this.options.cooldownMs : result.cooldownRemainingMs,
    };
  }

  snapshot(chatId, userId) {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId)) throw new TypeError('snapshot needs integer chatId and userId');
    const now = this._time();
    this._prune(now);
    const state = this.users.get(this._key(chatId, userId));
    if (state) this._refresh(state, now);
    const chatRecords = this._chatRecords(chatId);
    const { active: flamewarActive } = this._analyzeFlamewar(chatId, null, now, chatRecords);
    const scoreMultiplier = flamewarActive ? 2 : 1;
    const { userScore, chatScore } = this._meters(chatId, userId, now, scoreMultiplier);
    const chatTemperature = this.getChatTemperature(chatId, now, { userId: userId > 0 ? userId : null, flamewarActive, userScore, chatScore, chatRecords });
    const result = this._result(state, now, { chatId, userId, userScore, chatScore, flamewarActive, scoreMultiplier, chatTemperature });
    return {
      ...result,
      retainedEvidenceCount: state?.records.size ?? 0,
      trackedUsers: this.users.size, totalEvidenceCount: this.totalEvidence,
      totalMarks: [...this.users.values()].reduce((sum, item) => sum + item.marks.size, 0),
      totalMarkEvidenceCount: [...this.users.values()].reduce((sum, item) => sum + [...item.marks.values()].reduce((n, mark) => n + mark.evidenceMessageIds.length, 0), 0),
      limits: Object.fromEntries(Object.keys(defaults).filter((name) => name.startsWith('max')).map((name) => [name, this.options[name]])),
      evictions: { ...this.stats },
    };
  }
}
