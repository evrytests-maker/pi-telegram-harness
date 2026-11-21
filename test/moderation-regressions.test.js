import test from 'node:test';
import assert from 'node:assert/strict';
import { Moderation } from '../src/moderation.js';

function fixture() {
  let restrictions = 0;
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), adminUsernames: [], ALGORITHMIC_MUTE_ENABLED: true,
      ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 },
    database: { enabled: () => false }, now: () => 100000,
    api: { getChatMember: async () => ({ status: 'member', user: { id: 5 } }),
      restrictChatMember: async () => { restrictions++; await new Promise((done) => setImmediate(done)); },
      sendMessage: async () => {} },
  });
  const run = { message: { chatId: -1, userId: 5, messageId: 10, timestamp: 100000 },
    decision: { urgent: true, urgentCategories: ['threat'], urgentEvidenceMessageIds: [10], evidenceMessageIds: [10] },
    isCurrent: () => true };
  const directive = { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 5, evidenceMessageIds: [10] };
  return { moderation, run, directive, restrictions: () => restrictions };
}

test('concurrent identical algorithmic actions are applied only once', async () => {
  const f = fixture();
  const results = await Promise.all([f.moderation.deterministicMute(f.run, f.directive), f.moderation.deterministicMute(f.run, f.directive)]);
  assert.equal(f.restrictions(), 1);
  assert.equal(results.filter((result) => result.duplicate).length, 1);
  assert.equal(f.moderation.targetLocks.size, 0);
});

test('concurrent emergency attempts cannot create two independent protective mutes', async () => {
  const f = fixture();
  const results = await Promise.allSettled([f.moderation.emergencyMute(f.run, 'threat'), f.moderation.emergencyMute(f.run, 'threat')]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.restrictions(), 1);
});

test('changing earlier spam evidence invalidates the action even when current message is unchanged', async () => {
  const f = fixture();
  await assert.rejects(f.moderation.deterministicMute({ ...f.run, isEvidenceCurrent: () => false }, f.directive), /Доказательства/);
  assert.equal(f.restrictions(), 0);
});

test('urgent evidence cannot refer only to an unrelated older message', async () => {
  const f = fixture();
  await assert.rejects(f.moderation.emergencyMute({ ...f.run, decision: { ...f.run.decision, urgentEvidenceMessageIds: [9] } }, 'threat'), /доказательствах/);
  assert.equal(f.restrictions(), 0);
});

test('mother_insult emergency mute applies 15-minute restriction only with mother_insult_candidate mark', async () => {
  const f = fixture();
  const motherRun = {
    ...f.run,
    decision: {
      urgent: false,
      marks: [{ rule: 'mother_insult_candidate', evidenceMessageIds: [10] }],
      evidenceMessageIds: [10],
    },
  };
  const applied = await f.moderation.emergencyMute(motherRun, 'mother_insult');
  assert.equal(applied.muted, true);
  assert.equal(applied.seconds, 900);
  assert.equal(f.restrictions(), 1);

  const noMark = fixture();
  await assert.rejects(noMark.moderation.emergencyMute({
    ...noMark.run,
    decision: { urgent: false, marks: [], evidenceMessageIds: [10] },
  }, 'mother_insult'), /оскорбления матери/);
  assert.equal(noMark.restrictions(), 0);
});

test('flamewar deterministic mute restricts active participants for 5 minutes, skips admins, and pings admins publicly', async () => {
  const muted = [];
  const messages = [];
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), adminUsernames: ['admin1'], ALGORITHMIC_MUTE_ENABLED: true,
      ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 },
    database: { enabled: () => false }, now: () => 100000,
    api: {
      getChatMember: async (_chatId, uid) => ({ status: uid === 1 ? 'administrator' : 'member', user: { id: uid } }),
      restrictChatMember: async (_chatId, uid, _perms, opts) => { muted.push({ uid, until: opts.until_date }); },
      sendMessage: async (_chatId, text) => { messages.push(text); },
    },
  });
  const run = {
    message: { chatId: -1, userId: 5, messageId: 10, timestamp: 100000 },
    decision: { activation: 'chat', chatEvidenceMessageIds: [7, 8, 9, 10], evidenceMessageIds: [7, 8, 9, 10] },
    isCurrent: () => true,
  };
  const directive = {
    action: 'mute', seconds: 300, reason: 'flamewar', category: 'flamewar',
    chatId: -1, userId: 5, targetUserIds: [5, 6, 1], evidenceMessageIds: [7, 8, 9, 10],
  };
  const outcome = await moderation.deterministicMute(run, directive);
  assert.equal(outcome.muted, true);
  assert.equal(outcome.seconds, 300);
  assert.deepEqual(outcome.mutedUserIds, [5, 6]);
  assert.deepEqual(outcome.skippedUserIds, [1]);
  assert.equal(muted.length, 2);
  assert.equal(muted[0].until, 100 + 300);
  assert.equal(messages.some((text) => text.includes('@admin1') && text.includes('Срач в чате')), true);
  assert.equal(messages.some((text) => text.includes('мут на 5 минут')), true);

  // Duplicate delivery is idempotent; invalid durations for flamewar or spam are rejected.
  assert.equal((await moderation.deterministicMute(run, directive)).duplicate, true);
  await assert.rejects(moderation.deterministicMute(run, { ...directive, seconds: 600 }), /Недопустимое/);
  await assert.rejects(moderation.deterministicMute(run, {
    action: 'mute', seconds: 300, reason: 'repeat_spam', chatId: -1, userId: 5, evidenceMessageIds: [10],
  }), /Недопустимое/);
});

test('owner accounts are protected from moderation actions and can authorize admin actions', async () => {
  const moderation = new Moderation({
    config: { adminIds: new Set([10]), ownerIds: new Set([10, 30]), adminUsernames: [],
      ALGORITHMIC_MUTE_ENABLED: true, ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 },
    database: { enabled: () => false }, now: () => 100000,
    api: { getChatMember: async (_chatId, uid) => ({ status: 'member', user: { id: uid } }),
      restrictChatMember: async () => {}, sendMessage: async () => {} },
  });
  await assert.rejects(moderation.assertTarget(-1, 30), /защищена/);
  await assert.rejects(moderation.assertTarget(-1, 10), /защищена/);
  assert.doesNotThrow(() => moderation.requireAdmin(30));
  assert.doesNotThrow(() => moderation.requireAdmin(10));
  assert.throws(() => moderation.requireAdmin(999), /ADMIN_IDS/);
});
