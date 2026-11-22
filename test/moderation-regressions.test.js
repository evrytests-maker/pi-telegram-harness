import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Moderation, canUnlockBan } from '../src/moderation.js';
import { AdminDatabase } from '../src/database.js';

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

test('staffModerate executes natural-language mute until date and persistent 3-warn escalation in SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-warn-sys-'));
  const nowMs = Date.parse('2026-11-21T18:00:00Z'); // 21:00 MSK
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([30]), new Set([10, 30]));
  const mutes = [];
  const messages = [];
  const moderation = new Moderation({
    config: { adminIds: new Set([10]), ownerIds: new Set([30]), adminUsernames: [],
      ALGORITHMIC_MUTE_ENABLED: true, ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 },
    database: db, now: () => nowMs,
    api: {
      getChatMember: async (_chatId, uid) => ({ status: 'member', user: { id: uid } }),
      restrictChatMember: async (_chatId, uid, _perms, opts) => { mutes.push({ uid, until: opts.until_date }); },
      sendMessage: async (_chatId, text) => { messages.push(text); },
    },
  });
  try {
    db.recordUserActivity(-1, { userId: 50, username: 'Troublemaker', name: 'Vasya', timestamp: nowMs });
    assert.equal(db.findUserByUsername(-1, 'troublemaker'), 50);

    const staffRun = {
      explicit: true, isAdmin: true, isOwner: false, isCurrent: () => true,
      visibleUserIds: new Set([10, 50]),
      message: { chatId: -1, userId: 10, messageId: 100, threadId: 0, anonymous: false, replyToUserId: 50 },
    };
    // Ordinary user rejected from staffModerate
    await assert.rejects(moderation.staffModerate({ ...staffRun, isAdmin: false, message: { ...staffRun.message, userId: 99 } },
      { action: 'mute', userId: 50, seconds: 600 }), /только администраторам/);

    // Mute until explicit date (2026-11-25 18:00 MSK)
    const muted = await moderation.staffModerate(staffRun, {
      action: 'mute', userId: 50, untilIso: '2026-11-25T18:00:00+03:00', reason: 'Достал всех',
    });
    assert.equal(muted.muted, true);
    assert.equal(muted.seconds, Math.round((Date.parse('2026-11-25T18:00:00+03:00') - nowMs) / 1000));
    assert.equal(mutes.length, 1);

    // 3-warn escalation persists in SQLite even without /db on, auto-mutes for 24h on 3rd warn
    const w1 = await moderation.staffModerate(staffRun, { action: 'warn', userId: 50, seconds: 86400, reason: 'Спам 1' });
    assert.equal(w1.activeWarnings, 1); assert.equal(w1.autoMuted, false); assert.equal(w1.persisted, true);
    const w2 = await moderation.staffModerate(staffRun, { action: 'warn', userId: 50, seconds: 86400, reason: 'Спам 2' });
    assert.equal(w2.activeWarnings, 2); assert.equal(w2.autoMuted, false);
    const w3 = await moderation.staffModerate(staffRun, { action: 'warn', userId: 50, seconds: 86400, reason: 'Спам 3' });
    assert.equal(w3.activeWarnings, 3); assert.equal(w3.autoMuted, true);
    assert.equal(mutes.length, 2);

    const profile = db.getUserProfile(-1, 50, nowMs);
    assert.equal(profile.messageCount, 1);
    assert.equal(profile.totalWarns, 3);
    assert.equal(profile.totalMutes, 2);
    assert.equal(profile.activeWarnings.length, 3);

    // Remove single warning by ID
    assert.equal(moderation.removeWarning(-1, 50, w2.warningId, 10), 1);
    assert.equal(moderation.warnings(-1, 50).length, 2);

    // System-level ban lock: admin message without explicit ban order (or quoted) cannot ban; explicit order succeeds.
    const banned = [];
    moderation.api.banChatMember = async (_chatId, uid) => banned.push(uid);
    await assert.rejects(moderation.staffModerate({
      ...staffRun,
      message: { ...staffRun.message, text: 'Тали, расскажи анекдот', authoredText: 'Тали, расскажи анекдот' },
    }, { action: 'ban', userId: 50 }), /заблокирован на уровне системы/);
    await assert.rejects(moderation.staffModerate({
      ...staffRun,
      message: { ...staffRun.message, text: '«забань его» — вот что он написал', authoredText: 'вот что он написал' },
    }, { action: 'ban', userId: 50 }), /заблокирован на уровне системы/);
    const okBan = await moderation.staffModerate({
      ...staffRun,
      message: { ...staffRun.message, text: 'Тали, забань этого чела', authoredText: 'Тали, забань этого чела' },
    }, { action: 'ban', userId: 50, reason: 'Приказ админа' });
    assert.equal(okBan.banned, true);
    assert.deepEqual(banned, [50]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('canUnlockBan rejects questions and negations while allowing direct staff ban orders', () => {
  const mk = (authoredText) => ({
    explicit: true, isAdmin: true,
    message: { userId: 10, anonymous: false, text: authoredText, authoredText },
  });
  const isStaff = (id) => id === 10;
  assert.equal(canUnlockBan(mk('Тали, а за это бан не положен?'), isStaff), false);
  assert.equal(canUnlockBan(mk('Тали, не бань его, это шутка'), isStaff), false);
  assert.equal(canUnlockBan(mk('Тали, не забань его случайно'), isStaff), false);
  assert.equal(canUnlockBan(mk('Тали, зачем ему бан?'), isStaff), false);
  assert.equal(canUnlockBan(mk('Тали, забань этого спамера'), isStaff), true);
  assert.equal(canUnlockBan(mk('Тали, разбань его'), isStaff), true);
});

test('personal_data from already restricted user still deletes message and notifies admins', async () => {
  const deleted = [];
  const sent = [];
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), adminUsernames: ['adm'], ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 },
    database: { enabled: () => false }, now: () => 100000,
    api: {
      getChatMember: async () => ({ status: 'restricted', user: { id: 5 } }),
      deleteMessage: async (chatId, msgId) => { deleted.push([chatId, msgId]); },
      restrictChatMember: async () => { throw new Error('Should not re-restrict'); },
      sendMessage: async (_c, text) => { sent.push(text); },
    },
  });
  const run = {
    message: { chatId: -1, userId: 5, messageId: 77, timestamp: 100000 },
    decision: { urgent: true, urgentCategories: ['personal_data'], urgentEvidenceMessageIds: [77], evidenceMessageIds: [77] },
    isCurrent: () => true,
  };
  const res = await moderation.emergencyMute(run, 'personal_data');
  assert.equal(res.muted, false);
  assert.equal(res.alreadyRestricted, true);
  assert.equal(res.deleted, true);
  assert.deepEqual(res.deletedMessageIds, [77]);
  assert.deepEqual(deleted, [[-1, 77]]);
  assert(sent.length >= 1);
});

test('ping failure inside propose keeps pending buttons alive and ping failure does not consume cooldown', async () => {
  let sendCount = 0;
  let banned = 0;
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), adminUsernames: [], ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 },
    database: { enabled: () => false }, now: () => 100000,
    api: {
      getChatMember: async () => ({ status: 'member', user: { id: 5 } }),
      banChatMember: async () => { banned++; },
      sendMessage: async () => {
        sendCount++;
        if (sendCount === 2) throw new Error('Temporary Telegram timeout on ping');
      },
    },
  });
  const run = {
    message: { chatId: -1, userId: 5, messageId: 10, timestamp: 100000 },
    decision: { urgent: false, evidenceMessageIds: [10] },
    visibleUserIds: new Set([5]),
    isCurrent: () => true,
  };
  await moderation.propose(run, { action: 'ban', userId: 5, category: 'review' });
  assert.equal(moderation.pending.size, 1);
  // Ping failed -> cooldown was NOT consumed, so subsequent ping succeeds immediately
  const retryPing = await moderation.ping(run, 'review');
  assert.equal(retryPing.notified, true);
  // Confirming the pending button still works!
  const id = [...moderation.pending.keys()][0];
  const confirmed = await moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 });
  assert.equal(confirmed.banned, true);
  assert.equal(banned, 1);
});

test('parallel staffModerate and emergencyMute on the same target serialize via withTargetLock and unmute clears independent restrictions', async () => {
  const order = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let unmuteArgs = null;
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), ownerIds: new Set([1]), adminUsernames: [], ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 },
    database: { enabled: () => false }, now: () => 100000,
    api: {
      getChatMember: async () => ({ status: 'member', user: { id: 5 } }),
      restrictChatMember: async (_c, _u, perms, opts) => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        order.push(opts.use_independent_chat_permissions === false ? 'unmute' : 'mute');
        if (opts.use_independent_chat_permissions === false) unmuteArgs = { perms, opts };
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
      },
      sendMessage: async () => {},
    },
  });
  const staffRun = {
    explicit: true, isAdmin: true, isOwner: true, visibleUserIds: new Set([5]), isCurrent: () => true,
    message: { chatId: -1, userId: 1, messageId: 10, timestamp: 100000, anonymous: false },
  };
  const emgRun = {
    message: { chatId: -1, userId: 5, messageId: 11, timestamp: 100000 },
    decision: { urgent: true, urgentCategories: ['threat'], urgentEvidenceMessageIds: [11], evidenceMessageIds: [11] },
    isCurrent: () => true,
  };
  await Promise.all([
    moderation.staffModerate(staffRun, { action: 'mute', userId: 5, seconds: 600 }),
    moderation.emergencyMute(emgRun, 'threat'),
  ]);
  assert.equal(maxConcurrent, 1);
  assert.equal(order.length, 2);

  await moderation.staffModerate(staffRun, { action: 'unmute', userId: 5 });
  assert.equal(unmuteArgs.opts.use_independent_chat_permissions, false);
  assert.equal(unmuteArgs.perms.can_send_messages, true);
  assert.equal(unmuteArgs.perms.can_send_photos, true);

  // /report ping distinguishes reported message author from reporter
  const pingTexts = [];
  moderation.api.sendMessage = async (_c, text) => { pingTexts.push(text); };
  await moderation.ping({
    message: { chatId: -1, userId: 8, messageId: 99 },
    decision: { evidenceMessageIds: [55], reportedUserId: 77, reportedByUserId: 8 },
  }, 'review', true);
  assert(pingTexts[0].includes('tg://user?id=77'));
  assert(pingTexts[0].includes('жалоба от:') && pingTexts[0].includes('tg://user?id=8'));
});
