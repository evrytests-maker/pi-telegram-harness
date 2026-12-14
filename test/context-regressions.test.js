import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatContext, modelContext } from '../src/context.js';
import { allowedPiTools, createPiTools } from '../src/pi-tools.js';

test('username resolution is scoped, bounded and refuses ambiguous or superseded identities', () => {
  const context = new ChatContext();
  const add = (messageId, userId, username, extra = {}) => context.add({
    chatId: 1, messageId, userId, username, timestamp: Date.now(), text: '', revision: messageId, ...extra,
  });
  add(1, 10, 'OldName');
  assert.equal(context.resolveUsername(1, 'oldname'), 10);
  assert.equal(context.resolveUsername(2, 'oldname'), null);
  add(2, 10, 'NewName');
  assert.equal(context.resolveUsername(1, 'oldname'), null);
  assert.equal(context.resolveUsername(1, 'NEWNAME'), 10);
  add(3, 20, 'NewName');
  assert.equal(context.resolveUsername(1, 'newname'), null);
  add(4, 20, undefined);
  assert.equal(context.resolveUsername(1, 'newname'), 10);
  const detached = context.getMessage(1, 4);
  detached.userId = 999;
  assert.equal(context.getMessage(1, 4).userId, 20);
});

test('Pi tool selection honors the configured server allowlist for both roles', () => {
  assert.deepEqual(allowedPiTools({ SANDBOX_ENABLED: true, PI_WORKER_TOOLS: ['read', 'ls'] }), ['read', 'ls']);
  assert.deepEqual(allowedPiTools({ SANDBOX_ENABLED: false, PI_WORKER_TOOLS: ['bash'] }), []);
});

test('a worker response cannot add capabilities the agent did not request', async () => {
  let closed = false;
  await assert.rejects(createPiTools({
    allowed: ['read'], instructions: {}, worker: {
      createPiSession: async () => ({ id: 'mock', tools: ['read', 'bash'] }),
      closePiSession: async () => { closed = true; },
    },
  }), /invalid Pi session/);
  assert.equal(closed, true);
});

test('modelContext preserves forwarded flag and ChatContext monotonic append + throttled prune work accurately', () => {
  let now = 10000;
  const ctx = new ChatContext({ retentionMs: 10000, now: () => now });
  ctx.add({ chatId: -1, messageId: 1, userId: 5, text: 'first', timestamp: now, revision: 1, forwarded: true });
  ctx.add({ chatId: -1, messageId: 2, userId: 6, text: 'second', timestamp: now + 100, revision: 2, forwarded: false });
  const modeled = modelContext(ctx.get(-1, { limit: 10 }));
  assert.equal(modeled.length, 2);
  assert.equal(modeled[0].forwarded, true);
  assert.equal('forwarded' in modeled[1], false);

  // Advance past retention of msg 1 (even if within 5s prune throttle, read returns only live rows)
  now = 20050;
  assert.deepEqual(ctx.get(-1, { limit: 10 }).map((m) => m.messageId), [2]);
  now = 21000;
  assert.deepEqual(ctx.get(-1, { limit: 10 }), []);
});
