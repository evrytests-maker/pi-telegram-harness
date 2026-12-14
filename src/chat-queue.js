/**
 * Strict per-chat/thread FIFO run queue with global concurrency cap,
 * urgent priority jumping, and per-user non-urgent explicit deduplication.
 */
export class ChatRunQueue {
  constructor({ maxPerChat = 5, maxConcurrent = 2 } = {}) {
    this.maxPerChat = Number.isFinite(maxPerChat) ? Math.max(0, Math.floor(maxPerChat)) : 5;
    this.maxConcurrent = Number.isFinite(maxConcurrent) ? Math.max(0, Math.floor(maxConcurrent)) : 2;
    this.activeChats = new Set();
    this.queues = new Map();
    this.running = 0;
  }

  enqueue(chatKey, item) {
    if (this.maxConcurrent <= 0) {
      return { status: 'rejected', reason: 'overloaded' };
    }
    if (!this.activeChats.has(chatKey) && this.running < this.maxConcurrent) {
      this.activeChats.add(chatKey);
      this.running++;
      return { status: 'run_now', item };
    }
    if (this.maxPerChat <= 0) {
      return { status: 'rejected', reason: 'full' };
    }

    let queue = this.queues.get(chatKey);
    const created = !queue;
    if (!queue) queue = [];

    // Urgent priority: insert after existing urgent entries, ahead of normal entries.
    if (item.urgent === true) {
      let insertAt = 0;
      while (insertAt < queue.length && queue[insertAt].urgent) insertAt++;
      let evicted;
      if (queue.length >= this.maxPerChat) {
        let evictIdx = queue.findIndex((entry) => !entry.urgent && !entry.payload?.decision?.shouldInvoke);
        if (evictIdx === -1) evictIdx = queue.findIndex((entry) => !entry.urgent);
        if (evictIdx === -1) {
          return { status: 'rejected', reason: 'full' };
        }
        [evicted] = queue.splice(evictIdx, 1);
      }
      queue.splice(insertAt, 0, item);
      if (created) this.queues.set(chatKey, queue);
      return { status: 'queued', position: insertAt + 1, ...(evicted ? { evicted } : {}) };
    }

    // Per-user flood protection: non-urgent explicit requests replace the user's queued slot in-place,
    // but never replace a queued item that also triggered moderation review (decision.shouldInvoke).
    if (item.explicit && !item.urgent && item.userId !== undefined && item.userId !== null) {
      const existingIdx = queue.findIndex(
        (entry) => entry.explicit
          && !entry.urgent
          && entry.userId === item.userId
          && !entry.payload?.decision?.shouldInvoke,
      );
      if (existingIdx !== -1) {
        const replaced = queue[existingIdx];
        queue[existingIdx] = item;
        return { status: 'replaced', position: existingIdx + 1, replaced };
      }
    }

    // Normal FIFO
    if (queue.length >= this.maxPerChat) {
      return { status: 'rejected', reason: 'full' };
    }
    queue.push(item);
    if (created) this.queues.set(chatKey, queue);
    return { status: 'queued', position: queue.length };
  }

  hasQueuedExplicit(chatKey, userId) {
    if (userId === undefined || userId === null) return false;
    const queue = this.queues.get(chatKey);
    if (!queue || !queue.length) return false;
    return queue.some(
      (entry) => entry.explicit
        && !entry.urgent
        && entry.userId === userId
        && !entry.payload?.decision?.shouldInvoke,
    );
  }

  cancelByMessageId(chatId, threadId, messageId) {
    if (messageId === undefined || messageId === null) return null;
    const chatKey = `${chatId}:${threadId || 0}`;
    const queue = this.queues.get(chatKey);
    if (!queue || !queue.length) return null;
    const idx = queue.findIndex((entry) => entry.messageId === messageId);
    if (idx === -1) return null;
    const [removed] = queue.splice(idx, 1);
    if (!queue.length) this.queues.delete(chatKey);
    return removed;
  }

  _popNext(chatKey) {
    const queue = this.queues.get(chatKey);
    if (!queue || !queue.length) return null;
    const item = queue.shift();
    if (!queue.length) {
      this.queues.delete(chatKey);
    } else {
      // Move chatKey to the back so waiting chats receive fair round-robin turns.
      this.queues.delete(chatKey);
      this.queues.set(chatKey, queue);
    }
    this.activeChats.add(chatKey);
    this.running++;
    return { chatKey, item };
  }

  complete(chatKey) {
    if (this.activeChats.delete(chatKey)) {
      this.running = Math.max(0, this.running - 1);
    }
    const ready = [];
    if (this.maxConcurrent <= 0) return ready;

    // Rotate completed chat to the back of waiting queues for cross-chat fairness.
    const ownQueue = this.queues.get(chatKey);
    if (ownQueue?.length) {
      this.queues.delete(chatKey);
      this.queues.set(chatKey, ownQueue);
    }

    const tryTake = (key) => {
      if (this.running >= this.maxConcurrent) return false;
      if (this.activeChats.has(key)) return false;
      const next = this._popNext(key);
      if (!next) return false;
      ready.push(next);
      return true;
    };

    // Urgent queues take priority across all idle chats in fair queue order.
    for (const [key, queue] of [...this.queues.entries()]) {
      if (this.running >= this.maxConcurrent) break;
      if (this.activeChats.has(key)) continue;
      if (queue.length && queue[0].urgent) tryTake(key);
    }

    // Normal queues next across all idle chats in fair queue order (other waiting chats before completed chat).
    for (const [key, queue] of [...this.queues.entries()]) {
      if (this.running >= this.maxConcurrent) break;
      if (this.activeChats.has(key)) continue;
      if (queue.length) tryTake(key);
    }

    return ready;
  }

  isActive(chatKey) {
    return this.activeChats.has(chatKey);
  }

  queueDepth(chatKey) {
    return this.queues.get(chatKey)?.length || 0;
  }

  totalQueued() {
    let total = 0;
    for (const queue of this.queues.values()) total += queue.length;
    return total;
  }

  runningCount() {
    return this.running;
  }

  clear() {
    this.activeChats.clear();
    this.queues.clear();
    this.running = 0;
  }
}
