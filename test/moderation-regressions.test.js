import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Moderation, MAX_AUTONOMOUS_MUTE_SECONDS, LLM_MUTE_RULES, canUnlockBan } from '../src/moderation.js';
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
      getChatMember: async (_chatId, uid) => ({ status: uid === 10 ? 'administrator' : 'member', user: { id: uid } }),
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

test('shadow mode 2nd personal_data leak does NOT call deleteMessage and caps tracked emergency IDs to 50', async () => {
  const deleted = [];
  const recorded = [];
  const evicted = [];
  let shadow = true;
  const moderation = new Moderation({
    config: {
      adminIds: new Set([1]), ownerIds: new Set([2]), adminUsernames: [],
      ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300,
    },
    database: { enabled: () => false },
    reports: { isShadowMode: () => shadow, recordAction: (entry) => recorded.push(entry) },
    now: () => 100000,
    api: {
      getChatMember: async () => ({ status: 'left', user: { id: 5 } }),
      restrictChatMember: async () => { throw new Error('Must not restrict in shadow mode'); },
      deleteMessage: async (_c, mid) => { deleted.push(mid); },
      sendMessage: async () => { throw new Error('Must not send group message in shadow mode'); },
    },
  });
  // First personal_data leak in shadow mode (member status)
  moderation.api.getChatMember = async () => ({ status: 'member', user: { id: 5 } });
  const mkRun = (msgId) => ({
    message: { chatId: -1, userId: 5, messageId: msgId, timestamp: 100000, text: 'сливаю его номер +7 999 000 11 22' },
    decision: { urgent: true, urgentCategories: ['personal_data'], urgentEvidenceMessageIds: [msgId], evidenceMessageIds: [msgId] },
    isCurrent: () => true,
    onMessagesDeleted: (ids) => evicted.push(...ids),
  });
  const first = await moderation.emergencyMute(mkRun(100), 'personal_data');
  assert.equal(first.shadow, true);
  assert.equal(first.deleted, false);
  assert.equal(deleted.length, 0);

  // Second personal_data leak from same user who even left chat -> shadow mode MUST NOT call deleteMessage!
  moderation.api.getChatMember = async () => ({ status: 'left', user: { id: 5 } });
  const second = await moderation.emergencyMute(mkRun(101), 'personal_data');
  assert.equal(second.shadow, true);
  assert.equal(second.alreadyMuted, true);
  assert.equal(second.wouldDelete, true);
  assert.equal(second.deleted, false);
  assert.equal(second.category, 'personal_data');
  assert.equal(deleted.length, 0);
  assert.equal(recorded.at(-1).mode, 'shadow');
  assert.equal(recorded.at(-1).action, 'emergency_delete');

  // Sending >55 unique leaked message IDs caps tracked emergency messageIds Set at 50
  for (let i = 102; i <= 160; i++) {
    await moderation.emergencyMute(mkRun(i), 'personal_data');
  }
  assert.equal(moderation.emergencies.get('-1:5').messageIds.size, 50);

  // Switching to live mode ignores stale shadow emergency entry, deletes and evicts on restrict failure
  shadow = false;
  moderation.api.getChatMember = async () => ({ status: 'member', user: { id: 5 } });
  moderation.api.restrictChatMember = async () => { throw new Error('Telegram 500'); };
  await assert.rejects(moderation.emergencyMute(mkRun(200), 'personal_data'), /Telegram 500/);
  assert.deepEqual(deleted, [200]);
  assert.deepEqual(evicted, [200]);
  assert.equal(recorded.at(-1).mode, 'executed');
  assert.equal(recorded.at(-1).action, 'emergency_delete');
  assert.equal(recorded.at(-1).deleted, true);
  assert.equal(moderation.emergencies.get('-1:5').messageIds.has(200), true);
});

test('autonomous delete_message fails closed on uncached/protected targets, scopes user sweeps, and skips Telegram-only admins in lastCount', async () => {
  const deleted = [];
  const evicted = [];
  const now = 5_000_000;
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), ownerIds: new Set([2]), adminUsernames: [], ADMIN_PING_COOLDOWN_MS: 60000 },
    database: { enabled: () => false },
    now: () => now,
    api: {
      getChatMember: async (_c, uid) => ({
        status: uid === 88 ? 'administrator' : 'member',
        user: { id: uid, is_bot: uid === 77 },
      }),
      deleteMessage: async (_c, id) => { deleted.push(id); },
      deleteMessages: async (_c, ids) => { deleted.push(...ids); },
      sendMessage: async () => {},
    },
  });

  const cached = [
    { messageId: 10, userId: 50, timestamp: now - 1000, text: 'normal 1' },
    { messageId: 11, userId: 88, timestamp: now - 900, text: 'tg-only admin msg' },
    { messageId: 12, userId: 50, timestamp: now - 800, text: 'normal 2' },
    { messageId: 13, userId: 777000, timestamp: now - 700, text: 'channel post', isAutomaticForward: true },
    { messageId: 14, userId: 77, timestamp: now - 600, text: 'bot msg', isBot: true },
    { messageId: 15, userId: 136817688, timestamp: now - 500, text: 'anon channel', anonymous: true },
    { messageId: 16, userId: 50, timestamp: now - 4_000_000, text: 'stale >1h msg' },
  ];
  // Add 30 fresh messages for user 60 to test 25-message autonomous cap
  for (let i = 0; i < 30; i++) {
    cached.push({ messageId: 200 + i, userId: 60, timestamp: now - 1000 - i, text: `spam ${i}` });
  }
  const byId = new Map(cached.map((m) => [m.messageId, m]));
  const baseAutoRun = {
    explicit: false,
    isAdmin: false,
    decision: { shouldInvoke: true },
    visibleUserIds: new Set([50, 60]),
    visibleMessageIds: new Set([10, 12, 13, 14, 15, 999]),
    message: { chatId: -1, userId: 50, messageId: 12, replyToMessageId: 999, replyToUserId: 50, timestamp: now },
    getChatMessages: () => cached,
    getMessageById: (id) => byId.get(id) || null,
    onMessagesDeleted: (ids) => evicted.push(...ids),
    isCurrent: () => true,
  };

  // Uncached replyToMessageId #999 MUST fail closed (never bypass assertTarget!)
  await assert.rejects(() => moderation.deleteMessages(baseAutoRun, { messageId: 999 }), /нет проверенных данных/i);
  // Linked channel post (isAutomaticForward), bot, and anonymous messages MUST be rejected
  await assert.rejects(() => moderation.deleteMessages(baseAutoRun, { messageId: 13 }), /запрещено/i);
  await assert.rejects(() => moderation.deleteMessages(baseAutoRun, { messageId: 14 }), /запрещено/i);
  await assert.rejects(() => moderation.deleteMessages(baseAutoRun, { messageId: 15 }), /запрещено/i);
  assert.equal(deleted.length, 0);

  // Autonomous user sweep: enforces visibleUserIds, 1h freshness, and 25-message cap
  await assert.rejects(() => moderation.deleteMessages(baseAutoRun, { userId: 999 }), /не найден в прочитанном контексте/i);
  const user50 = await moderation.deleteMessages(baseAutoRun, { userId: 50 });
  assert.equal(user50.deleted, true);
  // Must include fresh #10 and #12, exclude stale #16 (>1h) and uncached reply #999
  assert.deepEqual(user50.deletedMessageIds.sort((a, b) => a - b), [10, 12]);

  deleted.length = 0;
  const user60 = await moderation.deleteMessages(baseAutoRun, { userId: 60 });
  assert.equal(user60.deletedCount, 25);

  // Autonomous scope === 'last': filters protected messages AND skips Telegram-only admin (uid 88) without aborting batch!
  deleted.length = 0;
  const lastMsgs = [
    { messageId: 301, userId: 50, timestamp: now - 300, text: 'm1' },
    { messageId: 302, userId: 88, timestamp: now - 200, text: 'tg admin' },
    { messageId: 303, userId: 777000, timestamp: now - 150, text: 'channel', isAutomaticForward: true },
    { messageId: 304, userId: 50, timestamp: now - 100, text: 'm2' },
  ];
  const lastMap = new Map(lastMsgs.map((m) => [m.messageId, m]));
  const lastRun = {
    ...baseAutoRun,
    message: { chatId: -1, userId: 50, messageId: 305, timestamp: now },
    getChatMessages: () => lastMsgs,
    getMessageById: (id) => lastMap.get(id) || null,
  };
  const lastRes = await moderation.deleteMessages(lastRun, { lastCount: 4 });
  assert.equal(lastRes.deleted, true);
  assert.deepEqual(lastRes.deletedMessageIds.sort((a, b) => a - b), [301, 304]);

  // H2: explicit L3 with decision.shouldInvoke can still autonomously delete offending message, but NOT staff scopes
  deleted.length = 0;
  const explicitTriggered = { ...baseAutoRun, explicit: true, isAdmin: false, decision: { shouldInvoke: true } };
  await assert.rejects(() => moderation.deleteMessages(explicitTriggered, { all: true }), /только по прямому приказу/i);
  const okDel = await moderation.deleteMessages(explicitTriggered, { messageId: 12 });
  assert.equal(okDel.deleted, true);
  assert.deepEqual(deleted, [12]);
});

test('moderate_mute enforces C1 scoping, isCurrent, H3 non-poisoning dedupe, correct ping target, and cross-worker shadow dedupe', async () => {
  const sent = [];
  const recorded = [];
  let restrictCalls = 0;
  let failRestrictOnce = true;
  let shadow = false;
  const moderation = new Moderation({
    config: {
      adminIds: new Set([1]), ownerIds: new Set([2]), adminUsernames: [],
      ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300,
    },
    database: { enabled: () => false },
    reports: { isShadowMode: () => shadow, recordAction: (entry) => recorded.push(entry) },
    now: () => 100000,
    api: {
      getChatMember: async (_c, uid) => ({ status: 'member', user: { id: uid, is_bot: false } }),
      restrictChatMember: async () => {
        restrictCalls++;
        if (failRestrictOnce) {
          failRestrictOnce = false;
          throw new Error('Telegram 429 retry after 5');
        }
      },
      sendMessage: async (_c, text) => { sent.push(text); },
    },
  });

  const chatMsgs = [
    { messageId: 8, userId: 5, timestamp: 99000, text: 'author msg' },
    { messageId: 9, userId: 6, timestamp: 99500, text: 'observed offender msg' },
  ];
  const baseRun = {
    explicit: false,
    isAdmin: false,
    emergencyMode: false,
    decision: { shouldInvoke: true, evidenceMessageIds: [10] },
    visibleUserIds: new Set([5, 6, 77]), // 77 is ONLY @mentioned, never sent a message!
    getChatMessages: () => chatMsgs,
    message: { chatId: -1, userId: 5, messageId: 10, timestamp: 100000, text: '@victim', mentionedUserIds: [77] },
    isCurrent: () => true,
  };

  // Refuses without shouldInvoke / emergencyMode
  await assert.rejects(() => moderation.llmMute({ ...baseRun, decision: { shouldInvoke: false } }, { category: 'spam' }), /сигнале детектора/i);
  // Refuses L3 explicit even when decision.shouldInvoke is true (unless emergencyMode)
  await assert.rejects(() => moderation.llmMute({ ...baseRun, explicit: true, isAdmin: false }, { category: 'spam' }), /обычному запросу/i);
  // Refuses non-author @mentioned-only user 77 (not in observed chat messages)
  await assert.rejects(() => moderation.llmMute(baseRun, { userId: 77, category: 'harassment' }), /наблюдаемых сообщений/i);
  // Enforces isCurrent() even when targeting another user (userId 6)
  await assert.rejects(() => moderation.llmMute({ ...baseRun, isCurrent: () => false }, { userId: 6, category: 'flamewar' }), /изменено/i);

  // Failed Telegram restrictChatMember MUST NOT poison 60s dedupe cache
  await assert.rejects(() => moderation.llmMute(baseRun, { userId: 6, category: 'flamewar', seconds: 300 }), /429/);
  assert.equal(restrictCalls, 1);
  // Immediate retry succeeds and pings actual muted target (userId 6) AND mentions ownerIds (2) alongside adminIds (1)
  const retried = await moderation.llmMute(baseRun, { userId: 6, category: 'flamewar', seconds: 300 });
  assert.equal(retried.muted, true);
  assert.equal(retried.duplicate, false);
  assert.equal(restrictCalls, 2);
  assert(sent.some((t) => t.includes('tg://user?id=6') && !t.includes('tg://user?id=5')));
  assert(sent.some((t) => t.includes('tg://user?id=1') && t.includes('tg://user?id=2')));

  // Shadow mode cross-worker dedupe: emergencyMute + llmMute on same (chatId, targetUserId) do not duplicate shadow mutes
  shadow = true;
  recorded.length = 0;
  const emgRun = {
    ...baseRun,
    emergencyMode: true,
    decision: { shouldInvoke: true, urgent: true, urgentCategories: ['threat'], urgentEvidenceMessageIds: [11], evidenceMessageIds: [11] },
    message: { chatId: -1, userId: 9, messageId: 11, timestamp: 100000, text: 'я тебя убью' },
  };
  const s1 = await moderation.emergencyMute(emgRun, 'threat');
  assert.equal(s1.shadow, true);
  assert.equal(s1.wouldMute, true);
  assert.equal(recorded.length, 1);
  const s2 = await moderation.llmMute(emgRun, { userId: 9, category: 'harassment' });
  assert.equal(s2.shadow, true);
  assert.equal(s2.duplicate, true);
  assert.equal(s2.wouldMute, false);
  assert.equal(recorded.length, 1);

  // H1: Shadow mode blocks public ping() and propose() for L3 explicit runs too!
  const sentBefore = sent.length;
  const shadowPing = await moderation.ping({ ...baseRun, explicit: true, isAdmin: false }, 'review', true);
  assert.equal(shadowPing.shadow, true);
  const shadowPropose = await moderation.propose({ ...baseRun, explicit: true, isAdmin: false }, { action: 'warn', userId: 5, category: 'review' });
  assert.equal(shadowPropose.shadow, true);
  assert.equal(sent.length, sentBefore);
});

test('forwarded messages are rejected in canUnlockBan, staffModerate, and staff deleteMessages', async () => {
  const moderation = new Moderation({
    config: { adminIds: new Set([10]), ownerIds: new Set([20]), adminUsernames: [], ADMIN_PING_COOLDOWN_MS: 60000 },
    database: { enabled: () => false },
    now: () => 100000,
    api: {
      getChatMember: async () => ({ status: 'member', user: { id: 50 } }),
      banChatMember: async () => {},
      deleteMessage: async () => {},
      sendMessage: async () => {},
    },
  });
  const fwdRun = {
    explicit: true,
    isAdmin: true,
    isOwner: false,
    visibleUserIds: new Set([50]),
    isCurrent: () => true,
    message: {
      chatId: -1, userId: 10, messageId: 40, timestamp: 100000,
      anonymous: false, forwarded: true,
      text: 'Тали, забань его', authoredText: 'Тали, забань его',
    },
  };
  assert.equal(canUnlockBan(fwdRun, (id) => id === 10), false);
  await assert.rejects(() => moderation.staffModerate(fwdRun, { action: 'mute', userId: 50, seconds: 300 }), /Пересланные/i);
  await assert.rejects(() => moderation.deleteMessages(fwdRun, { messageId: 10 }), /Пересланные/i);
});

test('confirm() uses in-flight lock, error codes, preserves proposal on transient error, evicts deleted message, and formats Russian propose()', async () => {
  let failDeleteOnce = true;
  let releaseSecondDelete;
  const secondDeleteGate = new Promise((r) => { releaseSecondDelete = r; });
  const sent = [];
  const evicted = [];
  let now = 100000;
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), ownerIds: new Set([2]), adminUsernames: [], ADMIN_PING_COOLDOWN_MS: 60000 },
    database: { enabled: () => false },
    now: () => now,
    api: {
      getChatMember: async (_c, uid) => ({ status: uid === 1 ? 'administrator' : 'member', user: { id: uid ?? 5 } }),
      deleteMessage: async () => {
        if (failDeleteOnce) {
          failDeleteOnce = false;
          throw new Error('Too Many Requests: retry after 5');
        }
        await secondDeleteGate;
      },
      sendMessage: async (_c, text) => { sent.push(text); },
    },
  });

  const run = {
    message: { chatId: -1, userId: 5, messageId: 77, timestamp: now, text: 'нарушение' },
    decision: { evidenceMessageIds: [77] },
    visibleUserIds: new Set([5]),
    isCurrent: () => true,
    onMessagesDeleted: (ids) => evicted.push(...ids),
  };

  await moderation.propose(run, { action: 'delete', userId: 5, category: 'spam' });
  assert(sent[0].includes('удаление сообщения'));
  assert(sent[0].includes('спам / флуд'));
  const id = [...moderation.pending.keys()][0];

  // Unauthorized user -> UNAUTHORIZED, proposal preserved
  await assert.rejects(
    () => moderation.confirm({ id, accepted: true, actorId: 999, chatId: -1 }),
    (err) => err.code === 'UNAUTHORIZED',
  );
  assert.equal(moderation.pending.has(id), true);

  // Transient Telegram error -> proposal MUST remain in pending for retry!
  await assert.rejects(() => moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 }), /Too Many Requests/);
  assert.equal(moderation.pending.has(id), true);

  // Concurrent double-click while in-flight -> BUSY; first finishes, deletes proposal, evicts from context, returns structured summary
  const p1 = moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 });
  await assert.rejects(
    () => moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 }),
    (err) => err.code === 'BUSY',
  );
  releaseSecondDelete();
  const res = await p1;
  assert.equal(res.ok, true);
  assert.equal(res.approved, true);
  assert.equal(res.deleted, true);
  assert.equal(res.action, 'delete');
  assert.equal(res.targetUserId, 5);
  assert.equal(res.category, 'spam');
  assert.deepEqual(res.deletedMessageIds, [77]);
  assert(res.summary.includes('#77'));
  assert.deepEqual(evicted, [77]);
  assert.equal(moderation.pending.has(id), false);

  // Unknown/expired -> NOT_FOUND
  await assert.rejects(
    () => moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 }),
    (err) => err.code === 'NOT_FOUND',
  );

  // Edited message -> EDITED and deletes proposal; mute proposal uses formatDurationRu (not raw seconds)
  let current = true;
  await moderation.propose({ ...run, isCurrent: () => current }, { action: 'mute', userId: 5, category: 'advertising', seconds: 3600 });
  assert(sent.some((t) => t.includes('мут') && t.includes('1 ч') && !t.includes('3600 сек')));
  const muteId = [...moderation.pending.keys()][0];
  current = false;
  await assert.rejects(
    () => moderation.confirm({ id: muteId, accepted: true, actorId: 1, chatId: -1 }),
    (err) => err.code === 'EDITED',
  );
  assert.equal(moderation.pending.has(muteId), false);
});

test('applyDeterministicMute scam_job_spam evicts deleted message via run.onMessagesDeleted', async () => {
  const evicted = [];
  const moderation = new Moderation({
    config: {
      adminIds: new Set([1]), ownerIds: new Set([2]), adminUsernames: [],
      ALGORITHMIC_MUTE_ENABLED: true, ADMIN_PING_COOLDOWN_MS: 60000,
    },
    database: { enabled: () => false },
    now: () => 100000,
    api: {
      getChatMember: async () => ({ status: 'member', user: { id: 55 } }),
      deleteMessage: async () => {},
      restrictChatMember: async () => {},
      sendMessage: async () => {},
    },
  });
  const res = await moderation.deterministicMute({
    message: { chatId: -1, userId: 55, messageId: 404, timestamp: 100000, text: 'набираем на работенку' },
    decision: { evidenceMessageIds: [404] },
    isCurrent: () => true,
    onMessagesDeleted: (ids) => evicted.push(...ids),
  }, {
    action: 'mute', seconds: 1800, reason: 'scam_job_spam', category: 'advertising',
    deleteMessage: true, chatId: -1, userId: 55, evidenceMessageIds: [404],
  });
  assert.equal(res.muted, true);
  assert.equal(res.seconds, 1800);
  assert.equal(res.maxAutonomousSeconds, 1800);
  assert.equal(res.deleted, true);
  assert.deepEqual(evicted, [404]);
});

test('selfDefenseOnly llmMute allows <=300s self-only mute for unprovoked bot insults and blocks targeting others or deleting', async () => {
  const restricted = [];
  let deletedCalls = 0;
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), ownerIds: new Set([2]), adminUsernames: [], ADMIN_PING_COOLDOWN_MS: 60000 },
    database: { enabled: () => false },
    now: () => 100000,
    api: {
      getChatMember: async (_chatId, uid) => ({ status: 'member', user: { id: uid } }),
      restrictChatMember: async (_chatId, uid, _perms, opts) => { restricted.push({ uid, until: opts.until_date }); },
      deleteMessage: async () => { deletedCalls += 1; },
      sendMessage: async () => {},
    },
  });
  const baseRun = {
    explicit: true,
    isAdmin: false,
    selfDefenseOnly: true,
    decision: { shouldInvoke: false, urgent: false },
    visibleUserIds: new Set([55, 66]),
    isCurrent: () => true,
    message: { chatId: -1, userId: 55, messageId: 500, timestamp: 100000, text: 'тали ты тупая дура' },
  };
  // Must refuse targeting another user even if visibleUserIds includes them
  await assert.rejects(() => moderation.llmMute(baseRun, { userId: 66, category: 'provocation', seconds: 300 }), /самозащиты/i);
  // Self-only mute succeeds, clamps seconds to <= 300, and never deletes message
  const res = await moderation.llmMute(baseRun, { category: 'provocation', seconds: 99999, deleteMessage: true, reason: 'Оскорбление Тали' });
  assert.equal(res.muted, true);
  assert.equal(res.userId, 55);
  assert.equal(res.seconds, 300);
  assert.equal(res.deleted, false);
  assert.equal(deletedCalls, 0);
  assert.equal(restricted.length, 1);
  assert.equal(restricted[0].uid, 55);
});

test('autonomous mute cap enforces <=1800s across LLM_MUTE_RULES, applyLlmMute, applyEmergencyMute, and applyDeterministicMute while keeping staff/confirm uncapped', async () => {
  assert.equal(MAX_AUTONOMOUS_MUTE_SECONDS, 1800);
  for (const [cat, rule] of Object.entries(LLM_MUTE_RULES)) {
    assert(rule.defaultSeconds <= 1800, `${cat}.defaultSeconds must be <= 1800`);
    assert(rule.maxSeconds <= 1800, `${cat}.maxSeconds must be <= 1800`);
  }

  const now = 100000;
  const restricted = [];
  const makeMod = (cfgOverrides = {}) => new Moderation({
    config: {
      adminIds: new Set([1]), ownerIds: new Set([2]), adminUsernames: [],
      ALGORITHMIC_MUTE_ENABLED: true, ADMIN_PING_COOLDOWN_MS: 60000,
      EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 99999,
      ...cfgOverrides,
    },
    database: { enabled: () => false },
    now: () => now,
    api: {
      getChatMember: async (_c, uid) => ({ status: uid === 1 ? 'administrator' : 'member', user: { id: uid, is_bot: false } }),
      restrictChatMember: async (_c, uid, _p, opts) => { restricted.push({ uid, until: opts.until_date }); },
      deleteMessage: async () => {},
      sendMessage: async () => {},
    },
  });

  const mod = makeMod();

  // 1. applyLlmMute clamps >1800s across categories and reports requestedSeconds/durationSeconds/capped/maxAutonomousSeconds
  const llmCapped = await mod.llmMute({
    message: { chatId: -1, userId: 50, messageId: 10, timestamp: now, text: 'реклама' },
    decision: { shouldInvoke: true, evidenceMessageIds: [10] },
    isCurrent: () => true,
  }, { category: 'advertising', seconds: 86400 });
  assert.equal(llmCapped.muted, true);
  assert.equal(llmCapped.seconds, 1800);
  assert.equal(llmCapped.durationSeconds, 1800);
  assert.equal(llmCapped.requestedSeconds, 86400);
  assert.equal(llmCapped.capped, true);
  assert.equal(llmCapped.maxAutonomousSeconds, 1800);
  assert.equal(restricted.at(-1).until, Math.floor(now / 1000) + 1800);

  const llmUncapped = await mod.llmMute({
    message: { chatId: -1, userId: 51, messageId: 11, timestamp: now, text: 'спам' },
    decision: { shouldInvoke: true, evidenceMessageIds: [11] },
    isCurrent: () => true,
  }, { category: 'spam', seconds: 600 });
  assert.equal(llmUncapped.seconds, 600);
  assert.equal(llmUncapped.durationSeconds, 600);
  assert.equal(llmUncapped.requestedSeconds, 600);
  assert.equal(llmUncapped.capped, false);
  assert.equal(llmUncapped.maxAutonomousSeconds, 1800);

  // 2. applyEmergencyMute clamps EMERGENCY_MUTE_SECONDS to [60, 1800]
  const emgHigh = await mod.emergencyMute({
    message: { chatId: -1, userId: 52, messageId: 12, timestamp: now, text: 'я тебя убью' },
    decision: { urgent: true, urgentCategories: ['threat'], urgentEvidenceMessageIds: [12], evidenceMessageIds: [12] },
    isCurrent: () => true,
  }, 'threat');
  assert.equal(emgHigh.muted, true);
  assert.equal(emgHigh.seconds, 1800);
  assert.equal(emgHigh.maxAutonomousSeconds, 1800);
  assert.equal(restricted.at(-1).until, Math.floor(now / 1000) + 1800);

  const modLow = makeMod({ EMERGENCY_MUTE_SECONDS: 15 });
  const emgLow = await modLow.emergencyMute({
    message: { chatId: -1, userId: 53, messageId: 13, timestamp: now, text: 'я тебя убью' },
    decision: { urgent: true, urgentCategories: ['threat'], urgentEvidenceMessageIds: [13], evidenceMessageIds: [13] },
    isCurrent: () => true,
  }, 'threat');
  assert.equal(emgLow.seconds, 60);

  // 3. applyDeterministicMute fails closed when ALGORITHMIC_MUTE_ENABLED !== true and clamps durations to <=1800
  for (const disabledVal of [false, undefined, null, 'true', 1]) {
    const modDisabled = makeMod({ ALGORITHMIC_MUTE_ENABLED: disabledVal });
    await assert.rejects(
      () => modDisabled.deterministicMute({
        message: { chatId: -1, userId: 54, messageId: 14, timestamp: now },
        decision: { evidenceMessageIds: [14] },
        isCurrent: () => true,
      }, { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 54, evidenceMessageIds: [14] }),
      /выключены/i,
    );
  }
  const detClamped = await mod.deterministicMute({
    message: { chatId: -1, userId: 55, messageId: 15, timestamp: now, text: 'набираем на работенку' },
    decision: { evidenceMessageIds: [15] },
    isCurrent: () => true,
  }, { action: 'mute', seconds: 259200, reason: 'scam_job_spam', category: 'advertising', deleteMessage: true, chatId: -1, userId: 55, evidenceMessageIds: [15] });
  assert.equal(detClamped.muted, true);
  assert.equal(detClamped.seconds, 1800);
  assert.equal(detClamped.maxAutonomousSeconds, 1800);
  assert.equal(restricted.at(-1).until, Math.floor(now / 1000) + 1800);

  // 4. staffModerate and propose->confirm remain UNCAPPED (>1800s up to 365 days)
  const staffRes = await mod.staffModerate({
    explicit: true, isAdmin: true, isOwner: true, visibleUserIds: new Set([56]), isCurrent: () => true,
    message: { chatId: -1, userId: 2, messageId: 16, timestamp: now, anonymous: false },
  }, { action: 'mute', userId: 56, seconds: 259200, reason: 'Приказ админа' });
  assert.equal(staffRes.muted, true);
  assert.equal(staffRes.seconds, 259200);
  assert.equal(restricted.at(-1).until, Math.floor(now / 1000) + 259200);

  await mod.propose({
    message: { chatId: -1, userId: 57, messageId: 17, timestamp: now, text: 'нарушение' },
    decision: { evidenceMessageIds: [17] },
    visibleUserIds: new Set([57]),
    isCurrent: () => true,
  }, { action: 'mute', userId: 57, category: 'advertising', seconds: 86400 });
  const propId = [...mod.pending.keys()][0];
  const confirmed = await mod.confirm({ id: propId, accepted: true, actorId: 2, chatId: -1 });
  assert.equal(confirmed.muted, true);
  assert.equal(confirmed.seconds, 86400);
  assert.equal(restricted.at(-1).until, Math.floor(now / 1000) + 86400);
});
