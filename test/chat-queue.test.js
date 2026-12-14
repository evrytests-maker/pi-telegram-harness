import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatRunQueue } from '../src/chat-queue.js';

test('strict 1-at-a-time per chat with FIFO ordering between users', () => {
  const q = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 4 });
  const a = { userId: 1, messageId: 10, urgent: false, explicit: true, payload: 'A' };
  const b = { userId: 2, messageId: 11, urgent: false, explicit: true, payload: 'B' };
  const c = { userId: 3, messageId: 12, urgent: false, explicit: true, payload: 'C' };

  const r1 = q.enqueue('-100:0', a);
  assert.equal(r1.status, 'run_now');
  assert.equal(q.isActive('-100:0'), true);
  assert.equal(q.runningCount(), 1);

  // Even with maxConcurrent=4, a second item in the same chat MUST queue.
  const r2 = q.enqueue('-100:0', b);
  assert.deepEqual(r2, { status: 'queued', position: 1 });
  const r3 = q.enqueue('-100:0', c);
  assert.deepEqual(r3, { status: 'queued', position: 2 });
  assert.equal(q.runningCount(), 1);
  assert.equal(q.queueDepth('-100:0'), 2);
  assert.equal(q.totalQueued(), 2);

  // Completing A launches ONLY B (FIFO, strictly 1 active per chat).
  const next1 = q.complete('-100:0');
  assert.equal(next1.length, 1);
  assert.equal(next1[0].chatKey, '-100:0');
  assert.equal(next1[0].item.payload, 'B');
  assert.equal(q.isActive('-100:0'), true);
  assert.equal(q.runningCount(), 1);
  assert.equal(q.queueDepth('-100:0'), 1);

  // Completing B launches C.
  const next2 = q.complete('-100:0');
  assert.equal(next2.length, 1);
  assert.equal(next2[0].item.payload, 'C');
  assert.equal(q.queueDepth('-100:0'), 0);

  // Completing C leaves chat idle.
  const next3 = q.complete('-100:0');
  assert.deepEqual(next3, []);
  assert.equal(q.isActive('-100:0'), false);
  assert.equal(q.runningCount(), 0);
  assert.equal(q.totalQueued(), 0);
});

test('per-user flood dedup replaces queued explicit request in-place without taking a second slot', () => {
  const q = new ChatRunQueue({ maxPerChat: 2, maxConcurrent: 2 });
  q.enqueue('-1:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: 'A' });
  const b1 = { userId: 2, messageId: 2, urgent: false, explicit: true, payload: 'B1' };
  const c1 = { userId: 3, messageId: 3, urgent: false, explicit: true, payload: 'C1' };
  const b2 = { userId: 2, messageId: 4, urgent: false, explicit: true, payload: 'B2' };

  assert.deepEqual(q.enqueue('-1:0', b1), { status: 'queued', position: 1 });
  assert.deepEqual(q.enqueue('-1:0', c1), { status: 'queued', position: 2 });
  assert.equal(q.queueDepth('-1:0'), 2);
  assert.equal(q.hasQueuedExplicit('-1:0', 2), true);
  assert.equal(q.hasQueuedExplicit('-1:0', 99), false);

  // Queue is at maxPerChat=2, yet B's newer explicit request replaces B1 in-place at position 1!
  const replaced = q.enqueue('-1:0', b2);
  assert.equal(replaced.status, 'replaced');
  assert.equal(replaced.position, 1);
  assert.equal(replaced.replaced, b1);
  assert.equal(q.queueDepth('-1:0'), 2);

  // A new user D is rejected because queue is genuinely full.
  const d = q.enqueue('-1:0', { userId: 4, messageId: 5, urgent: false, explicit: true, payload: 'D' });
  assert.deepEqual(d, { status: 'rejected', reason: 'full' });

  // Order preserved: B2 (position 1) then C1 (position 2).
  assert.equal(q.complete('-1:0')[0].item.payload, 'B2');
  assert.equal(q.complete('-1:0')[0].item.payload, 'C1');
  assert.deepEqual(q.complete('-1:0'), []);
});

test('urgent items jump ahead of normal items and evict oldest non-urgent when full', () => {
  const q = new ChatRunQueue({ maxPerChat: 2, maxConcurrent: 2 });
  q.enqueue('-1:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: 'A' });
  const n1 = { userId: 2, messageId: 2, urgent: false, explicit: true, payload: 'N1' };
  const n2 = { userId: 3, messageId: 3, urgent: false, explicit: true, payload: 'N2' };
  const u1 = { userId: 4, messageId: 4, urgent: true, explicit: false, payload: 'U1' };
  const u2 = { userId: 5, messageId: 5, urgent: true, explicit: false, payload: 'U2' };
  const u3 = { userId: 6, messageId: 6, urgent: true, explicit: false, payload: 'U3' };

  assert.equal(q.enqueue('-1:0', n1).status, 'queued');
  assert.equal(q.enqueue('-1:0', n2).status, 'queued');

  // U1 inserts at front (pos 1) and evicts oldest non-urgent (N1).
  const rU1 = q.enqueue('-1:0', u1);
  assert.equal(rU1.status, 'queued');
  assert.equal(rU1.position, 1);
  assert.equal(rU1.evicted, n1);

  // U2 inserts after U1 (pos 2) and evicts remaining non-urgent (N2).
  const rU2 = q.enqueue('-1:0', u2);
  assert.equal(rU2.status, 'queued');
  assert.equal(rU2.position, 2);
  assert.equal(rU2.evicted, n2);

  // All queued items are urgent and queue is full -> U3 rejected.
  assert.deepEqual(q.enqueue('-1:0', u3), { status: 'rejected', reason: 'full' });

  // Execution order: U1, then U2.
  assert.equal(q.complete('-1:0')[0].item.payload, 'U1');
  assert.equal(q.complete('-1:0')[0].item.payload, 'U2');
  assert.deepEqual(q.complete('-1:0'), []);
});

test('urgent item jumps ahead without evicting when queue has space', () => {
  const q = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 2 });
  q.enqueue('-1:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: 'A' });
  q.enqueue('-1:0', { userId: 2, messageId: 2, urgent: false, explicit: true, payload: 'N1' });
  q.enqueue('-1:0', { userId: 3, messageId: 3, urgent: false, explicit: true, payload: 'N2' });

  const u1 = q.enqueue('-1:0', { userId: 4, messageId: 4, urgent: true, explicit: false, payload: 'U1' });
  assert.equal(u1.status, 'queued');
  assert.equal(u1.position, 1);
  assert.equal(u1.evicted, undefined);

  const u2 = q.enqueue('-1:0', { userId: 5, messageId: 5, urgent: true, explicit: false, payload: 'U2' });
  assert.equal(u2.status, 'queued');
  assert.equal(u2.position, 2);
  assert.equal(q.queueDepth('-1:0'), 4);

  assert.equal(q.complete('-1:0')[0].item.payload, 'U1');
  assert.equal(q.complete('-1:0')[0].item.payload, 'U2');
  assert.equal(q.complete('-1:0')[0].item.payload, 'N1');
  assert.equal(q.complete('-1:0')[0].item.payload, 'N2');
});

test('cross-chat parallelism respects maxConcurrent and prioritizes urgent idle chats', () => {
  const q = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 2 });

  // Two different chats/threads run in parallel up to maxConcurrent=2.
  assert.equal(q.enqueue('-1:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: 'C1' }).status, 'run_now');
  assert.equal(q.enqueue('-2:0', { userId: 2, messageId: 2, urgent: false, explicit: true, payload: 'C2' }).status, 'run_now');
  assert.equal(q.runningCount(), 2);

  // Third and fourth chats queue while global concurrency is saturated.
  assert.equal(q.enqueue('-3:0', { userId: 3, messageId: 3, urgent: false, explicit: true, payload: 'C3-normal' }).status, 'queued');
  assert.equal(q.enqueue('-4:0', { userId: 4, messageId: 4, urgent: true, explicit: false, payload: 'C4-urgent' }).status, 'queued');
  assert.equal(q.totalQueued(), 2);

  // When -1:0 completes (with no own queue), urgent idle chat -4:0 starts ahead of -3:0.
  const next1 = q.complete('-1:0');
  assert.equal(next1.length, 1);
  assert.equal(next1[0].chatKey, '-4:0');
  assert.equal(next1[0].item.payload, 'C4-urgent');
  assert.equal(q.runningCount(), 2);

  // When -2:0 completes, -3:0 starts.
  const next2 = q.complete('-2:0');
  assert.equal(next2.length, 1);
  assert.equal(next2[0].chatKey, '-3:0');
  assert.equal(next2[0].item.payload, 'C3-normal');
  assert.equal(q.totalQueued(), 0);
});

test('different forum threads in the same chat run independently up to maxConcurrent', () => {
  const q = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 2 });
  assert.equal(q.enqueue('-1:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: 'root' }).status, 'run_now');
  assert.equal(q.enqueue('-1:42', { userId: 2, messageId: 2, urgent: false, explicit: true, payload: 'topic42' }).status, 'run_now');
  assert.equal(q.runningCount(), 2);
  assert.equal(q.isActive('-1:0'), true);
  assert.equal(q.isActive('-1:42'), true);
});

test('maxConcurrent=0 rejects immediately as overloaded and clear resets all state', () => {
  const overloaded = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 0 });
  assert.deepEqual(
    overloaded.enqueue('-1:0', { userId: 1, messageId: 1, urgent: true, explicit: false, payload: 'U' }),
    { status: 'rejected', reason: 'overloaded' },
  );
  assert.equal(overloaded.runningCount(), 0);
  assert.equal(overloaded.totalQueued(), 0);

  const q = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 2 });
  q.enqueue('-1:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: 'A' });
  q.enqueue('-1:0', { userId: 2, messageId: 2, urgent: false, explicit: true, payload: 'B' });
  assert.equal(q.runningCount(), 1);
  assert.equal(q.totalQueued(), 1);
  q.clear();
  assert.equal(q.runningCount(), 0);
  assert.equal(q.totalQueued(), 0);
  assert.equal(q.isActive('-1:0'), false);
  // Defensive complete on cleared chat does not underflow runningCount.
  assert.deepEqual(q.complete('-1:0'), []);
  assert.equal(q.runningCount(), 0);
});

test('complete() schedules fairly across waiting chats instead of starving other chats', () => {
  const q = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 1 });
  assert.equal(q.enqueue('-1:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: 'A1' }).status, 'run_now');
  assert.equal(q.enqueue('-1:0', { userId: 2, messageId: 2, urgent: false, explicit: true, payload: 'A2' }).status, 'queued');
  assert.equal(q.enqueue('-2:0', { userId: 3, messageId: 3, urgent: false, explicit: true, payload: 'B1' }).status, 'queued');

  // When chat -1:0 finishes, waiting chat -2:0 gets the slot before -1:0's second item
  const next1 = q.complete('-1:0');
  assert.equal(next1.length, 1);
  assert.equal(next1[0].chatKey, '-2:0');
  assert.equal(next1[0].item.payload, 'B1');

  // When chat -2:0 finishes, -1:0 gets its second item
  const next2 = q.complete('-2:0');
  assert.equal(next2.length, 1);
  assert.equal(next2[0].chatKey, '-1:0');
  assert.equal(next2[0].item.payload, 'A2');
});

test('per-user flood dedup NEVER replaces a queued item whose decision.shouldInvoke is true, and cancelByMessageId removes queued entries', () => {
  const q = new ChatRunQueue({ maxPerChat: 5, maxConcurrent: 2 });
  q.enqueue('-100:0', { userId: 1, messageId: 1, urgent: false, explicit: true, payload: { decision: { shouldInvoke: false } } });

  const triggered = {
    userId: 2,
    messageId: 2,
    urgent: false,
    explicit: true,
    payload: { decision: { shouldInvoke: true, reasons: ['harassment'] } },
  };
  const followupCasual = {
    userId: 2,
    messageId: 3,
    urgent: false,
    explicit: true,
    payload: { decision: { shouldInvoke: false } },
  };

  assert.deepEqual(q.enqueue('-100:0', triggered), { status: 'queued', position: 1 });
  assert.equal(q.hasQueuedExplicit('-100:0', 2), false);

  // Follow-up casual explicit message must queue separately instead of replacing triggered moderation item!
  const second = q.enqueue('-100:0', followupCasual);
  assert.equal(second.status, 'queued');
  assert.equal(second.position, 2);
  assert.equal(q.queueDepth('-100:0'), 2);

  // cancelByMessageId removes specific queued entry cleanly and returns it
  const removed = q.cancelByMessageId(-100, 0, 2);
  assert.equal(removed, triggered);
  assert.equal(q.queueDepth('-100:0'), 1);
  assert.equal(q.cancelByMessageId(-100, 0, 999), null);

  // Remaining item executes cleanly
  const next = q.complete('-100:0');
  assert.equal(next.length, 1);
  assert.equal(next[0].item, followupCasual);
});
