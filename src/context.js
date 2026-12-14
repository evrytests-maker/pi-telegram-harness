export class ChatContext {
  constructor({ maxChats = 100, maxMessages = 300, maxTotalMessages = 3000, retentionMs = 86400000, now = Date.now } = {}) {
    Object.assign(this, { maxChats, maxMessages, maxTotalMessages, retentionMs, now });
    this.chats = new Map();
    this._lastPruneAt = null;
  }

  _maybePrune() {
    const now = this.now();
    const interval = Math.min(5000, Math.max(0, this.retentionMs));
    if (this._lastPruneAt !== null && now >= this._lastPruneAt && now - this._lastPruneAt < interval) return;
    this.prune();
  }

  add(message) {
    this._maybePrune();
    const rows = this.chats.get(message.chatId) || [];
    const row = structuredClone(message);
    row.text = row.text.slice(0, 12000);
    if (row.media?.ocrText) row.media.ocrText = row.media.ocrText.slice(0, 12000);
    if (rows.length === 0 || rows[rows.length - 1].messageId < row.messageId) {
      rows.push(row);
    } else {
      const index = rows.findIndex((m) => m.messageId === row.messageId);
      if (index >= 0 && (rows[index].revision || 0) > (row.revision || 0)) return;
      if (index >= 0) {
        rows[index] = row;
      } else {
        rows.push(row);
        rows.sort((a, b) => a.messageId - b.messageId);
      }
    }
    this.chats.delete(message.chatId);
    this.chats.set(message.chatId, rows.length > this.maxMessages ? rows.slice(-this.maxMessages) : rows);
    while (this.chats.size > this.maxChats) this.chats.delete(this.chats.keys().next().value);
    let total = [...this.chats.values()].reduce((n, messages) => n + messages.length, 0);
    while (total > this.maxTotalMessages) {
      const [key, messages] = this.chats.entries().next().value;
      messages.shift(); total--;
      if (!messages.length) this.chats.delete(key);
    }
  }

  get(chatId, { limit = 10, before, through = Infinity, threadId = 0 } = {}) {
    this._maybePrune();
    const cutoff = this.now() - this.retentionMs;
    return structuredClone((this.chats.get(chatId) || []).filter((m) =>
      m.timestamp >= cutoff && (m.threadId || 0) === threadId && m.messageId <= through && (before === undefined || m.messageId < before),
    ).slice(-Math.max(1, Math.min(limit, this.maxMessages))));
  }

  getAll(chatId, { threadId = 0, includeAllThreads = false } = {}) {
    this._maybePrune();
    const cutoff = this.now() - this.retentionMs;
    const rows = (this.chats.get(chatId) || []).filter((m) => m.timestamp >= cutoff);
    return structuredClone(includeAllThreads ? rows : rows.filter((m) => (m.threadId || 0) === threadId));
  }

  removeMessages(chatId, messageIds) {
    const rows = this.chats.get(chatId);
    if (!rows || !Array.isArray(messageIds) || !messageIds.length) return 0;
    const drop = new Set(messageIds.filter((id) => Number.isSafeInteger(id)));
    if (!drop.size) return 0;
    const remaining = rows.filter((m) => !drop.has(m.messageId));
    const removed = rows.length - remaining.length;
    if (remaining.length) this.chats.set(chatId, remaining);
    else this.chats.delete(chatId);
    return removed;
  }

  getAround(chatId, messageId, { before = 10, after = 10, threadId = 0 } = {}) {
    this._maybePrune();
    const cutoff = this.now() - this.retentionMs;
    const rows = (this.chats.get(chatId) || []).filter((message) => message.timestamp >= cutoff && (message.threadId || 0) === threadId);
    const index = rows.findIndex((message) => message.messageId === messageId);
    if (index < 0) return [];
    return structuredClone(rows.slice(Math.max(0, index - before), Math.min(rows.length, index + after + 1)));
  }

  prune() {
    const now = this.now();
    this._lastPruneAt = now;
    const cutoff = now - this.retentionMs;
    for (const [key, rows] of this.chats) {
      const fresh = rows.filter((r) => r.timestamp >= cutoff);
      if (fresh.length) this.chats.set(key, fresh);
      else this.chats.delete(key);
    }
  }

  clear(chatId) { this.chats.delete(chatId); }

  getMessage(chatId, messageId) {
    this._maybePrune();
    const cutoff = this.now() - this.retentionMs;
    const row = this.chats.get(chatId)?.find((message) => message.messageId === messageId && message.timestamp >= cutoff);
    return row ? structuredClone(row) : undefined;
  }

  resolveUsername(chatId, username) {
    this._maybePrune();
    if (typeof username !== 'string') return null;
    const cutoff = this.now() - this.retentionMs;
    const latest = new Map();
    for (const row of this.chats.get(chatId) || []) {
      if (row.timestamp < cutoff) continue;
      if (row.anonymous || row.isBot || !Number.isSafeInteger(row.userId) || row.userId <= 0) continue;
      const previous = latest.get(row.userId);
      if (!previous || (row.revision || row.messageId) > (previous.revision || previous.messageId)) latest.set(row.userId, row);
    }
    const matches = [...latest.values()].filter((row) => row.username?.toLowerCase() === username.toLowerCase());
    // Never invent an ID from a name, or choose between conflicting old usernames.
    return matches.length === 1 ? matches[0].userId : null;
  }

  isCurrent(message) {
    const rows = this.chats.get(message.chatId);
    if (!rows) return false;
    const latest = rows.find((m) => m.messageId === message.messageId);
    if (!latest || latest.revision !== message.revision) return false;
    return latest.timestamp >= this.now() - this.retentionMs;
  }
}

export function modelContext(messages) {
  return messages.map((m) => ({
    messageId: m.messageId, userId: m.userId, name: m.name,
    username: m.username, replyToUserId: m.replyToUserId,
    ...(Number.isSafeInteger(m.replyToMessageId) ? { replyToMessageId: m.replyToMessageId } : {}),
    ...(m.replyToText ? { replyToText: m.replyToText } : {}),
    ...(m.forwarded ? { forwarded: true } : {}),
    ...(m.isBot ? { isBot: true } : {}),
    mentionedUserIds: m.mentionedUserIds, text: m.text,
    media: m.media, timestamp: new Date(m.timestamp).toISOString(),
  }));
}
