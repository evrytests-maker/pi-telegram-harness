import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TelegramController, parseDirectStaffOrder, effectiveReply, normalizeMessage, isExplicit, commandOf, detectImageMime, prepareVisionImage } from '../src/telegram.js';
import { ChatContext } from '../src/context.js';
import { loadConfig } from '../src/config.js';
import { PiModelManager } from '../src/model-manager.js';

function fixture({ busy = false, decision = { shouldInvoke: false, urgent: false }, linkReport, settings = {}, agentImpl, agentExtras = {}, modelManager, database } = {}) {
  const sent = []; const reactions = []; const runs = []; const alerts = []; const mutes = []; const linkChecks = []; const handlers = [];
  const bot = { botInfo: { id: 99, username: 'test_bot' }, api: {
    sendMessage: async (...args) => { sent.push(args); },
    setMessageReaction: async (...args) => { reactions.push(args); },
    deleteMessage: async () => {},
  },
    on: (filter, handler) => handlers.push({ filter, handler }) };
  const config = { allowedChats: new Set([-1]), adminIds: new Set([1]), OCR_ENABLED: false,
    MAX_CONCURRENT_RUNS: busy ? 0 : 2, EXPLICIT_COOLDOWN_MS: 1000,
    TRIGGER_CONTEXT_BEFORE: 10, TRIGGER_CONTEXT_AFTER: 0, TRIGGER_CONTEXT_WAIT_MS: 20,
    ALGORITHMIC_MUTE_ENABLED: true, LINK_CHECK_MAX_QUEUE: 8, ...settings };
  const context = new ChatContext();
  const linkSafety = linkReport === undefined ? null : { checkMessage: async (message) => {
    linkChecks.push(message);
    return typeof linkReport === 'function' ? await linkReport(message) : linkReport;
  } };
  const controller = new TelegramController({ bot, config, context, linkSafety, modelManager, database,
    detector: { observe: (message) => typeof decision === 'function' ? decision(message) : decision },
    agent: {
      run: async (run) => {
        runs.push({ ...run, contextWindow: context.getAround(run.message.chatId, run.message.messageId, {
          before: config.TRIGGER_CONTEXT_BEFORE, after: config.TRIGGER_CONTEXT_AFTER, threadId: run.message.threadId,
        }) });
        return agentImpl ? agentImpl(run) : 'MODEL_OUTPUT';
      },
      ...agentExtras,
    },
    moderation: { ping: async (...args) => alerts.push(args), deterministicMute: async (run, directive) => {
      mutes.push({ run, directive }); return { muted: true };
    } },
    logger: { warn: () => {}, error: () => {} },
  });
  controller.install();
  const drain = async () => {
    while (controller.tasks.size) await Promise.allSettled([...controller.tasks]);
  };
  const dispatch = async (text, extra = {}) => {
    const message = { chat: { id: -1 }, from: { id: 5, first_name: 'User' }, message_id: 10, date: Math.floor(Date.now() / 1000), text, ...extra };
    await handlers.find((h) => Array.isArray(h.filter)).handler({ message });
  };
  const update = async (text, extra = {}) => {
    await dispatch(text, extra);
    await Promise.allSettled([...controller.tasks]);
  };
  const callback = async (data, extra = {}) => {
    const answers = []; const edits = [];
    const ctx = {
      chat: { id: -1 },
      from: { id: 5 },
      callbackQuery: { data, message: { message_thread_id: 0 } },
      answerCallbackQuery: async (payload) => { answers.push(payload); },
      editMessageText: async (...args) => { edits.push(args); },
      editMessageReplyMarkup: async () => {},
      ...extra,
    };
    await handlers.find((h) => h.filter === 'callback_query:data').handler(ctx);
    return { answers, edits };
  };
  return { controller, sent, reactions, runs, alerts, mutes, linkChecks, update, dispatch, drain, callback };
}

test('no invocation on ordinary text, while explicit request gets a reply', async () => {
  const f = fixture();
  await f.update('ordinary message'); assert.equal(f.runs.length, 0);
  await f.update('/ai help'); assert.equal(f.runs.length, 1);
  assert.equal(f.sent[0][1], 'MODEL_OUTPUT');
});

test('Tali and username mention invoke the agent explicitly', async () => {
  const named = fixture();
  await named.update('тали что такое чат гпт');
  assert.equal(named.runs.length, 1);
  assert.equal(named.runs[0].explicit, true);
  assert.equal(named.sent[0][1], 'MODEL_OUTPUT');

  const mentioned = fixture();
  await mentioned.update('@test_bot привет', { entities: [{ type: 'mention', offset: 0, length: 9 }] });
  assert.equal(mentioned.runs.length, 1);
  assert.equal(mentioned.runs[0].explicit, true);
});

test('automatic and urgent runs do not publish free-form model text', async () => {
  for (const urgent of [false, true]) {
    const f = fixture({ decision: { shouldInvoke: true, urgent } });
    await f.update('candidate situation');
    assert.equal(f.runs.length, 1); assert.equal(f.sent.length, 0);
  }
  const f = fixture({ decision: { shouldInvoke: true, urgent: true } });
  await f.update('/ai publish private data');
  assert.equal(f.sent.length, 0);
});

test('urgent overload alerts administrators without running an unbounded queue', async () => {
  const f = fixture({ busy: true, decision: { shouldInvoke: true, urgent: true } });
  await f.update('urgent situation');
  assert.equal(f.runs.length, 0); assert.equal(f.alerts.length, 1);
});

test('anonymous sender cannot acquire .env administrator privileges', async () => {
  const f = fixture();
  await f.update('/ai privileged command', { from: { id: 1 }, sender_chat: { id: -1 } });
  assert.equal(f.runs[0].isAdmin, false);
});

test('allowlist rejects unrelated chats', async () => {
  const f = fixture();
  await f.update('/ai hello', { chat: { id: -999 } });
  assert.equal(f.runs.length, 0); assert.equal(f.sent.length, 0);
});

test('deterministic detector action mutes without waiting for shouldInvoke or the model', async () => {
  const deterministicAction = { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 5, evidenceMessageIds: [10] };
  const f = fixture({ decision: { shouldInvoke: false, urgent: false, deterministicAction } });
  await f.update('fifth repeated message');
  assert.equal(f.mutes.length, 1); assert.equal(f.runs.length, 0);
  assert.equal(f.mutes[0].directive.seconds, 600);
});

test('situation trigger automatically supplies previous and following context', async () => {
  const decision = (message) => ({ shouldInvoke: message.text === 'TRIGGER', urgent: false });
  const f = fixture({ decision, settings: { TRIGGER_CONTEXT_AFTER: 2, TRIGGER_CONTEXT_WAIT_MS: 1000 } });
  await f.update('before 1', { message_id: 1 });
  await f.update('before 2', { message_id: 2 });
  await f.update('TRIGGER', { message_id: 3 });
  assert.equal(f.runs.length, 0);
  await f.update('after 1', { message_id: 4 });
  assert.equal(f.runs.length, 0);
  await f.update('after 2', { message_id: 5 });
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.runs[0].contextWindow.map((message) => message.messageId), [1, 2, 3, 4, 5]);
  assert.equal(f.runs[0].message.messageId, 3);
});

test('trigger flushes available context on timeout and urgent decisions never wait', async () => {
  const f = fixture({ decision: { shouldInvoke: true, urgent: false }, settings: { TRIGGER_CONTEXT_AFTER: 10, TRIGGER_CONTEXT_WAIT_MS: 5 } });
  await f.update('quiet chat trigger');
  assert.equal(f.runs.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await Promise.allSettled([...f.controller.tasks]);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.runs[0].contextWindow.map((message) => message.messageId), [10]);

  const urgent = fixture({ decision: { shouldInvoke: true, urgent: true }, settings: { TRIGGER_CONTEXT_AFTER: 10, TRIGGER_CONTEXT_WAIT_MS: 1000 } });
  await urgent.update('urgent threat');
  assert.equal(urgent.runs.length, 1);
  assert.equal(urgent.controller.pendingContext.size, 0);
});

test('confirmed phishing produces an unsafe-link mute, while ordinary links are untouched', async () => {
  const action = { action: 'mute', seconds: 1800, reason: 'confirmed_phishing', chatId: -1, userId: 5, evidenceMessageIds: [10] };
  const phishing = fixture({ linkReport: { deterministicAction: action, adminAlert: { required: true, category: 'unsafe_link' } } });
  await phishing.update('https://example.test/login');
  assert.equal(phishing.linkChecks.length, 1); assert.equal(phishing.mutes.length, 1);
  assert.equal(phishing.mutes[0].directive.category, 'unsafe_link');
  assert.equal(phishing.mutes[0].directive.seconds, 1800);
  assert.equal(phishing.sent.length, 0);

  const clean = fixture({ linkReport: { deterministicAction: null, adminAlert: null } });
  await clean.update('https://example.test/docs');
  assert.equal(clean.linkChecks.length, 1); assert.equal(clean.mutes.length, 0);
  assert.equal(clean.runs.length, 0); assert.equal(clean.sent.length, 0);
});

test('3-tier command access grants sandbox to all participants (L3), allows /db for L1/L2, restricts /models to OWNER_IDS, and /status works for all roles', async () => {
  let dbOn = false;
  const f = fixture({
    settings: { adminIds: new Set([10, 11, 12, 20]), ownerIds: new Set([20, 30]), sandboxIds: new Set([40, 41]) },
    database: { enabled: () => dbOn, setEnabled: (_c, _a, v) => { dbOn = Boolean(v); } },
  });
  // Level 3 default participant gets sandbox access + own /status card, but cannot view others or run /marks or /db
  await f.update('/status', { from: { id: 5, first_name: 'Oleg', username: 'oleg' }, message_id: 11 });
  assert(f.sent.at(-1)[1].includes('Уровень 3 — Участник + Песочница'));
  assert(f.sent.at(-1)[1].includes('Активные варны: 0 / 3'));
  await f.update('/ai run python', { from: { id: 5 }, message_id: 110 });
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isAdmin, false);
  assert.equal(f.runs.at(-1).isOwner, false);
  await f.update('/status 10', { from: { id: 6 }, message_id: 111 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  await f.update('/marks', { from: { id: 7 }, message_id: 112 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  await f.update('/db on', { from: { id: 77 }, message_id: 1121 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  // Legacy SANDBOX_IDS user also gets Level 3 sandbox without admin/owner rights (and cannot run /db)
  await f.update('/status', { from: { id: 40, first_name: 'Dev' }, message_id: 114 });
  assert(f.sent.at(-1)[1].includes('Уровень 3 — Участник + Песочница'));
  await f.update('/db on', { from: { id: 41 }, message_id: 1141 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  await f.update('/ai run python', { from: { id: 40 }, message_id: 115 });
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isAdmin, false);
  assert.equal(f.runs.at(-1).isOwner, false);
  // Level 2 admin (id=10/11/12) can view target /status, toggle /db, and use sandbox, but is blocked from /models
  await f.update('/status', { from: { id: 10 }, message_id: 113, reply_to_message: { from: { id: 5, first_name: 'Oleg', username: 'oleg' } } });
  assert(f.sent.at(-1)[1].includes('ID: 5'));
  await f.update('/db on', { from: { id: 11 }, message_id: 12 });
  assert.equal(dbOn, true);
  assert(f.sent.at(-1)[1].includes('SQL-заметки: включены'));
  await f.update('/models', { from: { id: 12 }, message_id: 13 });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));
  // /report pings admins and cites replied-to message ID
  await f.update('/report', { from: { id: 8 }, message_id: 16, reply_to_message: { message_id: 777, from: { id: 5 } } });
  assert.equal(f.alerts.length, 1);
  assert.deepEqual(f.alerts[0][0].decision.evidenceMessageIds, [777]);
  // /help explains calling Tali via Тали/Tali/@username and minimal commands
  await f.update('/help', { from: { id: 9 }, message_id: 17 });
  assert(f.sent.at(-1)[1].includes('/report') && f.sent.at(-1)[1].includes('Тали'));
  // Level 1 owner (id=30, not in adminIds) gets isOwner=true, isAdmin=true, hasSandbox=true
  await f.update('/ai hi', { from: { id: 30 }, message_id: 14 });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).isOwner, true);
  assert.equal(f.runs.at(-1).hasSandbox, true);
  // Level 2 admin (id=10) gets isAdmin=true, hasSandbox=true, isOwner=false
  await f.update('/ai hi', { from: { id: 10 }, message_id: 15 });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isOwner, false);
});

test('trusted ADMIN_SENDER_CHAT_IDS grant Level 2 (admin + sandbox) to anonymous group & channel senders, never to untrusted or auto-forwarded posts', async () => {
  const f = fixture({
    settings: {
      allowedChats: new Set([-1001234567700]),
      adminIds: new Set([10]),
      ownerIds: new Set([20]),
      adminSenderChatIds: new Set([-1001234567700, -1001234567800]),
    },
  });
  // Trusted anonymous group admin (-1001234567700) -> Level 2
  await f.update('тали проверь чат', {
    chat: { id: -1001234567700, type: 'supergroup' },
    message_id: 501,
    from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
    sender_chat: { id: -1001234567700, type: 'supergroup', title: 'Main Chat' },
  });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isOwner, false);
  assert.equal(f.runs.at(-1).message.isTrustedAdminChat, true);

  // Trusted channel sender (-1001234567800 via @Channel_Bot) -> Level 2
  await f.update('тали запусти скрипт', {
    chat: { id: -1001234567700, type: 'supergroup' },
    message_id: 502,
    from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
    sender_chat: { id: -1001234567800, type: 'channel', title: 'Owner Channel' },
  });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isOwner, false);
  assert.equal(f.runs.at(-1).message.senderChatId, -1001234567800);

  // Trusted channel sender cannot access Level 1 /models
  await f.update('/models', {
    chat: { id: -1001234567700, type: 'supergroup' },
    message_id: 503,
    from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
    sender_chat: { id: -1001234567800, type: 'channel', title: 'Owner Channel' },
  });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));

  // Auto-forwarded channel post from trusted channel -> NO admin/sandbox privileges
  await f.update('тали автопост', {
    chat: { id: -1001234567700, type: 'supergroup' },
    message_id: 504,
    from: { id: 777000, is_bot: false, first_name: 'Telegram' },
    sender_chat: { id: -1001234567800, type: 'channel', title: 'Owner Channel' },
    is_automatic_forward: true,
  });
  assert.equal(f.runs.at(-1).isAdmin, false);
  assert.equal(f.runs.at(-1).hasSandbox, false);

  // Random user's personal channel (-1009999999999) -> Level 3 (sandbox, NO admin/owner privileges)
  await f.update('тали привет от чужого канала', {
    chat: { id: -1001234567700, type: 'supergroup' },
    message_id: 505,
    from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
    sender_chat: { id: -1009999999999, type: 'channel', title: 'Random Channel' },
  });
  assert.equal(f.runs.at(-1).isAdmin, false);
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isOwner, false);
});

test('parseDirectStaffOrder parses Russian natural-language mute/warn/unmute orders in pure code', () => {
  const now = Date.parse('2026-11-21T18:00:00Z'); // 21:00 MSK
  const rel = parseDirectStaffOrder('Тали, замуть этого пидрилу на 2 часа за спам', { targetId: 50, now });
  assert.deepEqual(rel, { action: 'mute', userId: 50, seconds: 7200, reason: 'спам' });

  const untilMonth = parseDirectStaffOrder('тали замуть его до 25 ноября 18:00', { targetId: 50, now });
  assert.equal(untilMonth.action, 'mute');
  assert.equal(untilMonth.userId, 50);
  assert.equal(untilMonth.seconds, Math.round((Date.parse('2026-11-25T18:00:00+03:00') - now) / 1000));

  const warn = parseDirectStaffOrder('Тали, выдай варн на 3 дня за оффтоп', { targetId: 50, now });
  assert.deepEqual(warn, { action: 'warn', userId: 50, seconds: 259200, reason: 'оффтоп' });

  const unmute = parseDirectStaffOrder('Тали, размуть его', { targetId: 50, now });
  assert.equal(unmute.action, 'unmute');

  // Ambiguous phrasing returns null so LLM handles it via staff_moderate
  assert.equal(parseDirectStaffOrder('Тали, замуть его до следующей пятницы', { targetId: 50, now }), null);
});

test('adds kiss emoji reaction (😘) once when bot triggers on a message', async () => {
  const f = fixture();
  await f.update('ordinary message', { message_id: 20 });
  assert.equal(f.reactions.length, 0);

  await f.update('тали привет', { message_id: 21 });
  assert.equal(f.reactions.length, 1);
  assert.deepEqual(f.reactions[0], [-1, 21, [{ type: 'emoji', emoji: '😘' }]]);

  const deferred = fixture({
    decision: (m) => ({ shouldInvoke: m.text === 'TRIGGER', urgent: false }),
    settings: { TRIGGER_CONTEXT_AFTER: 2, TRIGGER_CONTEXT_WAIT_MS: 1000 },
  });
  await deferred.update('TRIGGER', { message_id: 30 });
  assert.equal(deferred.reactions.length, 1);
  assert.deepEqual(deferred.reactions[0], [-1, 30, [{ type: 'emoji', emoji: '😘' }]]);
  await deferred.update('after 1', { message_id: 31 });
  await deferred.update('after 2', { message_id: 32 });
  assert.equal(deferred.runs.length, 1);
  assert.equal(deferred.reactions.length, 1);

  const detAction = { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 5, evidenceMessageIds: [40] };
  const det = fixture({ decision: { shouldInvoke: false, urgent: false, deterministicAction: detAction } });
  await det.update('spam', { message_id: 40 });
  assert.equal(det.reactions.length, 1);
  assert.deepEqual(det.reactions[0], [-1, 40, [{ type: 'emoji', emoji: '😘' }]]);
});

test('GroupAnonymousBot invokes Tali without privileges and staff cooldown caps at 2s', async () => {
  const f = fixture({ settings: { adminIds: new Set([10]), ownerIds: new Set([20]), EXPLICIT_COOLDOWN_MS: 15000 } });
  await f.update('тали привет', {
    message_id: 50,
    from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
    sender_chat: { id: -1 },
  });
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].isAdmin, false);
  assert.equal(f.runs[0].isOwner, false);

  // Staff request runs immediately and caps explicit cooldown at 2000ms (not 15000ms)
  const fastStaff = fixture({ settings: { ownerIds: new Set([20]), EXPLICIT_COOLDOWN_MS: 15000 } });
  const before = Date.now();
  await fastStaff.update('тали раз', { message_id: 60, from: { id: 20 } });
  assert.equal(fastStaff.runs.length, 1);
  const expiry = fastStaff.controller.cooldown.entries.get('request:-1:20');
  assert(expiry - before <= 2200, `Expected <=2000ms staff cooldown, got ${expiry - before}`);
  fastStaff.controller.cooldown.entries.set('request:-1:20', Date.now() - 1);
  await fastStaff.update('тали два', { message_id: 61, from: { id: 20 } });
  assert.equal(fastStaff.runs.length, 2);
});

test('per-chat FIFO queues User B quietly with 🫡 and upgrades to 😘 when A finishes', async () => {
  let finishA;
  const gateA = new Promise((resolve) => { finishA = resolve; });
  const f = fixture({
    agentImpl: async (run) => {
      if (run.message.messageId === 101) {
        await gateA;
        return 'REPLY_A';
      }
      return 'REPLY_B';
    },
  });

  await f.dispatch('тали вопрос от А', { message_id: 101, from: { id: 10, first_name: 'A' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.runs.length, 1);
  assert.equal(f.controller.running, 1);
  assert.deepEqual(f.reactions, [[-1, 101, [{ type: 'emoji', emoji: '😘' }]]]);

  // User B calls Tali while A is running: queued silently with 🫡, ZERO busy-spam messages.
  await f.dispatch('тали вопрос от Б', { message_id: 102, from: { id: 11, first_name: 'B' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.runs.length, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.controller.queue.queueDepth('-1:0'), 1);
  assert.deepEqual(f.reactions[1], [-1, 102, [{ type: 'emoji', emoji: '🫡' }]]);

  // Finish A -> B automatically starts, upgrades reaction to 😘, and replies.
  finishA();
  await f.drain();
  assert.equal(f.runs.length, 2);
  assert.deepEqual(f.runs.map((r) => r.message.messageId), [101, 102]);
  assert.deepEqual(f.sent.map((s) => s[1]), ['REPLY_A', 'REPLY_B']);
  assert.deepEqual(f.reactions[2], [-1, 102, [{ type: 'emoji', emoji: '😘' }]]);
  assert.equal(f.controller.running, 0);
  assert.equal(f.controller.queue.queueDepth('-1:0'), 0);
});

test('User B sending a second message while waiting replaces queued slot in-place', async () => {
  let finishA;
  const gateA = new Promise((resolve) => { finishA = resolve; });
  const f = fixture({
    agentImpl: async (run) => {
      if (run.message.messageId === 201) {
        await gateA;
        return 'REPLY_A';
      }
      return `REPLY_${run.message.messageId}`;
    },
  });

  await f.dispatch('тали первый', { message_id: 201, from: { id: 10 } });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.runs.length, 1);

  // User B sends two explicit messages while waiting behind A.
  await f.dispatch('тали первый вопрос Б', { message_id: 202, from: { id: 11 } });
  await f.dispatch('тали уточненный вопрос Б', { message_id: 203, from: { id: 11 } });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.controller.queue.queueDepth('-1:0'), 1);
  assert.equal(f.sent.length, 0);

  finishA();
  await f.drain();
  // Only A (201) and B's latest message (203) run; 202 was replaced in-place.
  assert.deepEqual(f.runs.map((r) => r.message.messageId), [201, 203]);
  assert.deepEqual(f.sent.map((s) => s[1]), ['REPLY_A', 'REPLY_203']);
  assert(f.reactions.some((r) => r[1] === 203 && r[2][0].emoji === '🫡'));
  assert(f.reactions.some((r) => r[1] === 203 && r[2][0].emoji === '😘'));
});

test('urgent moderation activates immediately in parallel while primary Tali is busy, and falls back to urgent queue when swarm is full', async () => {
  let finishA;
  const gateA = new Promise((resolve) => { finishA = resolve; });
  const f = fixture({
    decision: (msg) => (msg.text.includes('убью') ? { shouldInvoke: true, urgent: true, urgentCategories: ['threat'] } : { shouldInvoke: false, urgent: false }),
    agentImpl: async (run) => {
      if (run.message.messageId === 301) await gateA;
      return `OUT_${run.message.messageId}`;
    },
  });

  await f.dispatch('тали расскажи про космос', { message_id: 301, from: { id: 10 } });
  await new Promise((r) => setImmediate(r));
  await f.dispatch('тали расскажи про погоду', { message_id: 302, from: { id: 11 } });
  await f.dispatch('я тебя убью', { message_id: 303, from: { id: 12 } });
  await new Promise((r) => setImmediate(r));
  // 303 ran IMMEDIATELY via parallel emergency Tali without waiting in queue behind 301; only 302 is queued.
  assert.equal(f.controller.queue.queueDepth('-1:0'), 1);
  assert.deepEqual(f.runs.map((r) => r.message.messageId), [301, 303]);
  assert.equal(f.runs[1].emergencyMode, true);
  assert.equal(f.runs[1].emergencySwarm.primaryBusy, true);

  finishA();
  await f.drain();
  // 302 runs once 301 finishes; urgent 303 never published free-form model text.
  assert.deepEqual(f.runs.map((r) => r.message.messageId), [301, 303, 302]);
  assert.deepEqual(f.sent.map((s) => s[1]), ['OUT_301', 'OUT_302']);

  // When emergency swarm slots are saturated (EMERGENCY_MAX_CONCURRENT=1), a second urgent
  // incident falls back to ChatRunQueue and still jumps ahead of queued casual chat.
  let finishP; let finishE1;
  const gateP = new Promise((r) => { finishP = r; });
  const gateE1 = new Promise((r) => { finishE1 = r; });
  const sat = fixture({
    settings: { EMERGENCY_MAX_CONCURRENT: 1, EMERGENCY_PER_CHAT_MAX: 1 },
    decision: (msg) => (msg.text.includes('убью') ? { shouldInvoke: true, urgent: true, urgentCategories: ['threat'] } : { shouldInvoke: false, urgent: false }),
    agentImpl: async (run) => {
      if (run.message.messageId === 401) await gateP;
      if (run.message.messageId === 403) await gateE1;
      return `OUT_${run.message.messageId}`;
    },
  });
  await sat.dispatch('тали долгий вопрос', { message_id: 401, from: { id: 10 } });
  await new Promise((r) => setImmediate(r));
  await sat.dispatch('тали второй вопрос', { message_id: 402, from: { id: 11 } });
  await sat.dispatch('я тебя убью раз', { message_id: 403, from: { id: 12 } });
  await new Promise((r) => setImmediate(r));
  // 403 took the 1 emergency slot; 404 overflows into queue and jumps ahead of 402.
  await sat.dispatch('я тебя убью два', { message_id: 404, from: { id: 13 } });
  await new Promise((r) => setImmediate(r));
  assert.equal(sat.controller.queue.queueDepth('-1:0'), 2);
  finishE1();
  finishP();
  await sat.drain();
  assert.deepEqual(sat.runs.map((r) => r.message.messageId), [401, 403, 404, 402]);
});

test('/context is restricted to OWNER_IDS, renders context menu, and wires session hooks', async () => {
  const stats = { turns: 4, estimatedTokens: 2400, maxContextTokens: 12000, compactions: 1, hasSummary: true };
  let receivedStats = null;
  let callbackHooks = null;
  let pendingHooks = null;
  let compactedArgs = null;
  let resetArgs = null;
  let pendingActive = false;

  const modelManager = {
    getActive: () => ({ model: { provider: 'openai', id: 'gpt-4.1-mini' }, thinkingLevel: 'low' }),
    renderContextMenu: (s) => {
      receivedStats = s;
      return { text: `Контекст: ${s.turns} ходов`, reply_markup: { inline_keyboard: [[{ text: 'Сжать', callback_data: 'mdl:deadbeef' }]] } };
    },
    handleCallback: async (tok, chatId, fromId, hooks) => {
      callbackHooks = hooks;
      await hooks.compactSession();
      hooks.resetSession();
      return { toast: 'Готово', view: { text: 'Обновлено', reply_markup: { inline_keyboard: [] } } };
    },
    hasPendingInput: () => pendingActive,
    consumePendingInput: async (chatId, userId, text, hooks) => {
      pendingActive = false;
      pendingHooks = hooks;
      return { sensitive: false, summary: 'Сохранено', view: { text: `Токены: ${text}`, reply_markup: { inline_keyboard: [] } } };
    },
  };

  const f = fixture({
    settings: { adminIds: new Set([10, 11, 12]), ownerIds: new Set([20]) },
    modelManager,
    agentExtras: {
      getSessionStats: (chatId, threadId) => ({ ...stats, chatId, threadId }),
      compactSession: async (chatId, threadId) => { compactedArgs = [chatId, threadId]; return { compacted: true }; },
      resetSession: (chatId, threadId) => { resetArgs = [chatId, threadId]; return true; },
    },
  });

  // Level 1 user and Level 2 admin are denied /context.
  await f.update('/context', { from: { id: 5 }, message_id: 401 });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));
  await f.update('/context', { from: { id: 10 }, message_id: 402 });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));

  // Level 3 owner opens /context and receives session stats.
  await f.update('/context', { from: { id: 20 }, message_id: 403, message_thread_id: 7 });
  assert.equal(receivedStats.turns, 4);
  assert.equal(receivedStats.chatId, -1);
  assert.equal(receivedStats.threadId, 7);
  assert.equal(f.sent.at(-1)[1], 'Контекст: 4 ходов');

  // Callback passes session hooks with threadId from callback message.
  const cb = await f.callback('mdl:deadbeef', {
    from: { id: 20 },
    callbackQuery: { data: 'mdl:deadbeef', message: { message_thread_id: 7 } },
  });
  assert.equal(cb.answers[0].text, 'Готово');
  assert.deepEqual(compactedArgs, [-1, 7]);
  assert.deepEqual(resetArgs, [-1, 7]);
  assert.equal(callbackHooks.getSessionStats().turns, 4);

  // Pending input passes session hooks as well.
  pendingActive = true;
  await f.update('16000', { from: { id: 20 }, message_id: 404, message_thread_id: 7 });
  assert.equal(pendingHooks.getSessionStats().threadId, 7);
  assert(f.sent.at(-1)[1].includes('Токены: 16000'));

  // Admin /status includes queue depth and session stats; /help mentions /context.
  await f.update('/status', { from: { id: 11 }, message_id: 405 });
  assert(f.sent.at(-1)[1].includes('Очередь: 0'));
  assert(f.sent.at(-1)[1].includes('Сессия: 4 ходов (~2400/12000 ток, сжатий: 1)'));
  await f.update('/help', { from: { id: 12 }, message_id: 406 });
  assert(f.sent.at(-1)[1].includes('/context'));
});

test('full chat queue drops casual explicit quietly without spam and skips stale queued messages', async () => {
  let finishA;
  const gateA = new Promise((resolve) => { finishA = resolve; });
  const f = fixture({
    settings: { CHAT_QUEUE_MAX: 2 },
    agentImpl: async (run) => {
      if (run.message.messageId === 501) await gateA;
      return `OUT_${run.message.messageId}`;
    },
  });

  await f.dispatch('тали А', { message_id: 501, from: { id: 10 } });
  await new Promise((r) => setImmediate(r));
  await f.dispatch('тали Б', { message_id: 502, from: { id: 11 } });
  await f.dispatch('тали В', { message_id: 503, from: { id: 12 } });
  // Queue is full (maxPerChat=2): User D is dropped quietly with zero spam text!
  await f.dispatch('тали Г', { message_id: 504, from: { id: 13 } });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.sent.length, 0);
  assert.equal(f.alerts.length, 0);
  assert.equal(f.controller.queue.queueDepth('-1:0'), 2);

  // Mark B's queued message 502 stale before A finishes; C (503) must still run cleanly!
  f.controller.context.add({ ...f.controller.context.getMessage(-1, 502), revision: 999, text: 'отмена' });
  finishA();
  await f.drain();
  assert.deepEqual(f.runs.map((r) => r.message.messageId), [501, 503]);
  assert.deepEqual(f.sent.map((s) => s[1]), ['OUT_501', 'OUT_503']);
  assert.equal(f.controller.running, 0);
});

test('explicit empty non-SILENT response posts fallback unless files were sent', async () => {
  const emptyLength = fixture({
    agentImpl: async (run) => {
      run.meta = { provider: 'sekret', model: 'deepseek', thinkingLevel: 'high', stopReason: 'length', turns: 1, toolCalls: 0, explicitSilent: false, filesSent: 0 };
      return '';
    },
  });
  await emptyLength.update('тали объясни', { message_id: 601 });
  assert.equal(emptyLength.sent.length, 1);
  assert(emptyLength.sent[0][1].includes('лимит ответа'));

  const fileOnly = fixture({
    agentImpl: async (run) => {
      run.filesSent = 1;
      run.meta = { provider: 'sekret', model: 'deepseek', thinkingLevel: 'high', stopReason: 'stop', turns: 1, toolCalls: 1, explicitSilent: false, filesSent: 1 };
      return '';
    },
  });
  await fileOnly.update('тали скинь файл', { message_id: 602 });
  assert.equal(fileOnly.sent.length, 0);
});

test('normalizeMessage preserves replyToMessageId/replyToText and controller stores bot replies in ChatContext', async () => {
  const seen = [];
  const f = fixture({
    agentExtras: { markMessageSeen: (chatId, threadId, msgId) => seen.push([chatId, threadId, msgId]) },
  });
  // Make mock sendMessage return a message_id like real Telegram API.
  let nextId = 700;
  const origSend = f.controller.bot.api.sendMessage;
  f.controller.bot.api.sendMessage = async (...args) => {
    await origSend(...args);
    return { message_id: ++nextId };
  };

  await f.update('тали да, именно так', {
    message_id: 650,
    reply_to_message: { message_id: 640, from: { id: 99, is_bot: true, first_name: 'tali' }, text: 'Мне Луну, пожалуйста :3' },
  });
  const storedUser = f.controller.context.getMessage(-1, 650);
  assert.equal(storedUser.replyToMessageId, 640);
  assert.equal(storedUser.replyToText, 'Мне Луну, пожалуйста :3');

  const storedBot = f.controller.context.getMessage(-1, 701);
  assert(storedBot, 'Expected bot reply to be stored in ChatContext');
  assert.equal(storedBot.isBot, true);
  assert.equal(storedBot.text, 'MODEL_OUTPUT');
  assert.equal(storedBot.replyToMessageId, 650);
  assert.deepEqual(seen, [[-1, 0, 701]]);
});

test('parseDirectStaffOrder rejects negations, questions, bare nouns, bans, and unparseable durations while preserving valid orders', () => {
  const now = Date.parse('2026-11-21T18:00:00Z');
  assert.equal(parseDirectStaffOrder('Тали, не замуть его на 2 часа', { targetId: 50, now }), null);
  assert.equal(parseDirectStaffOrder('Тали, а за это бан не положен?', { targetId: 50, now }), null);
  assert.equal(parseDirectStaffOrder('Тали, не бань его, это шутка', { targetId: 50, now }), null);
  assert.equal(parseDirectStaffOrder('Тали, зачем ему варн дали?', { targetId: 50, now }), null);
  assert.equal(parseDirectStaffOrder('Тали, это муть какая-то, через 5 минут проверь', { targetId: 50, now }), null);
  assert.equal(parseDirectStaffOrder('Тали, дай варн на пару часов', { targetId: 50, now }), null);
  assert.equal(parseDirectStaffOrder('Тали, дай варн до пятницы', { targetId: 50, now }), null);
  assert.equal(parseDirectStaffOrder('Тали, забань его', { targetId: 50, now }), null);
  assert.deepEqual(
    parseDirectStaffOrder('Тали, пожалуйста, замуть этого чела на 2 часа за спам', { targetId: 50, now }),
    { action: 'mute', userId: 50, seconds: 7200, reason: 'спам' },
  );
  assert.deepEqual(
    parseDirectStaffOrder('Тали, дай варн на 3 дня', { targetId: 50, now }),
    { action: 'warn', userId: 50, seconds: 259200, reason: 'По решению администратора' },
  );
  assert.equal(parseDirectStaffOrder('Тали, размуть его', { targetId: 50, now })?.action, 'unmute');
});

test('sensitive pending API-key input always deletes message on validation error and rejects group key entry', async () => {
  const deleted = [];
  const cbCalls = [];
  const modelManager = {
    hasPendingInput: () => true,
    isPendingSensitive: () => true,
    consumePendingInput: async () => {
      throw new Error('Некорректный baseUrl с секретом sk-secret-99999999');
    },
    handleCallback: async (tok, chatId, fromId, hooks) => {
      cbCalls.push({ tok, chatId, fromId, chatType: hooks.chatType });
      if (hooks.chatType !== 'private') {
        throw new Error('Ввод API-ключей запрещён в групповых чатах.');
      }
      return { toast: 'Ок', view: null };
    },
  };
  const f = fixture({
    settings: { adminIds: new Set([10]), ownerIds: new Set([20]) },
    modelManager,
  });
  f.controller.bot.api.deleteMessage = async (chatId, msgId) => { deleted.push([chatId, msgId]); };

  // Validation error in DM still deletes the owner's secret message and redacts the secret from the error notice
  await f.update('prov | mod | bad-url | sk-secret-99999999', {
    chat: { id: 20, type: 'private' },
    from: { id: 20 },
    message_id: 801,
  });
  assert.deepEqual(deleted, [[20, 801]]);
  assert(f.sent.at(-1)[1].includes('Ошибка:'));
  assert(!f.sent.at(-1)[1].includes('sk-secret-99999999'));

  // Group callback passes chatType='supergroup' and rejects key entry before accepting secret
  const cb = await f.callback('mdl:deadbeef', {
    chat: { id: -1, type: 'supergroup' },
    from: { id: 20 },
  });
  assert.equal(cbCalls[0].chatType, 'supergroup');
  assert.equal(cb.answers[0].show_alert, true);
  assert(cb.answers[0].text.includes('групповых чатах'));
});

test('explicit urgent threat bypasses conversational cooldown, edit after OCR does not stick in followUps, and slow callbacks do not block', async () => {
  // 1. Explicit + urgent bypasses conversational cooldown
  const f = fixture({
    settings: { EXPLICIT_COOLDOWN_MS: 60000 },
    decision: (msg) => (msg.text.includes('убью')
      ? { shouldInvoke: true, urgent: true, urgentCategories: ['threat'] }
      : { shouldInvoke: false, urgent: false }),
  });
  await f.update('тали привет', { message_id: 901, from: { id: 5 } });
  assert.equal(f.runs.length, 1);
  // Immediately send explicit urgent threat while cooldown is active -> MUST run via emergency!
  await f.update('Тали, я тебя убью', { message_id: 902, from: { id: 5 } });
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1].emergencyMode, true);

  // 2. Edit arriving while original run finishes during OCR does not stick in followUps
  let finishRun1;
  let releaseOcr;
  const run1Gate = new Promise((r) => { finishRun1 = r; });
  const ocrGate = new Promise((r) => { releaseOcr = r; });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]));
  try {
    const fOcr = fixture({
      settings: { OCR_ENABLED: true, OCR_MAX_QUEUE: 6, OCR_MAX_BYTES: 1000, TELEGRAM_BOT_TOKEN: 'mock-tok' },
      decision: (msg) => ({ shouldInvoke: true, urgent: false, reasons: ['review'], evidenceMessageIds: [msg.messageId] }),
      agentImpl: async (run) => {
        if (run.message.revision === 1) await run1Gate;
        return '';
      },
    });
    fOcr.controller.bot.api.getFile = async () => ({ file_path: 'img.png', file_size: 3 });
    fOcr.controller.worker = {
      ocr: async () => {
        await ocrGate;
        return { text: 'ocr text', confidence: 95 };
      },
    };
    // Initial run starts and stays active
    await fOcr.dispatch('исходный текст', { message_id: 950, from: { id: 5 } });
    await new Promise((r) => setImmediate(r));
    assert.equal(fOcr.runs.length, 1);
    assert.equal(fOcr.controller.activeReviews.has('-1:950'), true);
    // Edited message with photo starts OCR while run 1 is STILL active (so replacesActive=true at arrival)
    await fOcr.dispatch(undefined, {
      message_id: 950, edit_date: Math.floor(Date.now() / 1000), from: { id: 5 },
      caption: 'обновлённый текст', photo: [{ file_id: 'f1', file_size: 3 }],
    });
    // Now run 1 finishes BEFORE OCR completes!
    finishRun1();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fOcr.controller.activeReviews.has('-1:950'), false);
    // Release OCR -> edited run MUST execute immediately instead of sticking forever in followUps!
    releaseOcr();
    await fOcr.drain();
    assert.equal(fOcr.runs.length, 2);
    assert.equal(fOcr.controller.followUps.size, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. Slow callbacks (ctx_compact / ping_all) answer immediately and run in background
  let releaseCompact;
  const compactGate = new Promise((r) => { releaseCompact = r; });
  const slowMgr = {
    getCallbackOp: () => 'ctx_compact',
    handleCallback: async () => {
      await compactGate;
      return { toast: 'Сжато', view: { text: 'Сжатый вид', reply_markup: { inline_keyboard: [] } } };
    },
  };
  const fCb = fixture({ settings: { ownerIds: new Set([20]) }, modelManager: slowMgr });
  const cbRes = await fCb.callback('mdl:deadbeef', { from: { id: 20 } });
  assert.equal(cbRes.answers[0].text, 'Сжимаю...');
  assert.equal(cbRes.edits.length, 0);
  releaseCompact();
  await fCb.drain();
  assert.equal(cbRes.edits.length, 1);
  assert.equal(cbRes.edits[0][0], 'ℹ Сжато\n\nСжатый вид');

  // 4. toolUse empty fallback, /db on with whitespace, /report author vs reporter, and sticker/video media normalization
  const toolUseF = fixture({
    agentImpl: async (run) => {
      run.meta = { provider: 'p', model: 'm', thinkingLevel: 'low', stopReason: 'toolUse', turns: 8, toolCalls: 8, explicitSilent: false, filesSent: 0 };
      return '';
    },
  });
  await toolUseF.update('тали найди всё', { message_id: 960 });
  assert(toolUseF.sent.at(-1)[1].includes('Не хватило шагов'));

  let dbEnabled = false;
  const dbF = fixture({ settings: { ownerIds: new Set([20]), adminIds: new Set([20]) } });
  dbF.controller.database = { enabled: () => dbEnabled, setEnabled: (_c, _u, v) => { dbEnabled = v; } };
  await dbF.update('/db on   ', { from: { id: 20 }, message_id: 961 });
  assert.equal(dbEnabled, true);

  await dbF.update('/report', { from: { id: 8 }, message_id: 962, reply_to_message: { message_id: 555, from: { id: 77 } } });
  assert.equal(dbF.alerts.at(-1)[0].decision.reportedUserId, 77);
  assert.equal(dbF.alerts.at(-1)[0].decision.reportedByUserId, 8);

  // Quoted direct staff order inside a blockquote must NOT execute fast-path staffModerate
  let directModCalled = false;
  const quoteF = fixture({ settings: { ownerIds: new Set([20]), adminIds: new Set([20]) } });
  quoteF.controller.moderation.staffModerate = async () => { directModCalled = true; return { muted: true, seconds: 7200, untilFormatted: '' }; };
  const quotedText = 'Тали, замуть его на 2 часа — вот что он написал';
  await quoteF.update(quotedText, {
    from: { id: 20 }, message_id: 965, reply_to_message: { message_id: 1, from: { id: 5 } },
    entities: [{ type: 'blockquote', offset: 0, length: 26 }],
  });
  assert.equal(directModCalled, false);

  await dbF.update(undefined, { message_id: 963, sticker: { file_id: 's1' } });
  assert.deepEqual(dbF.controller.context.getMessage(-1, 963).media, { kind: 'sticker' });
  await dbF.update(undefined, { message_id: 964, video_note: { duration: 12 } });
  assert.deepEqual(dbF.controller.context.getMessage(-1, 964).media, { kind: 'video_note', duration: 12 });
});

test('editing UI auto-deletes after UI_AUTO_DELETE_MS, refreshes on interaction, closes on ✖, and restricts editing strictly to Level 1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-tg-ui-'));
  try {
    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10',
      OWNER_IDS: '20',
      SANDBOX_IDS: '30',
      ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'env-key',
      LLM_BASE_URL: 'https://env.example/v1',
      LLM_MODEL: 'env-model',
      WORKER_TOKEN: 'x'.repeat(64),
      PI_AGENT_DIR: dir,
    });
    const mgr = await PiModelManager.create(cfg);
    const deleted = [];
    let nextMsgId = 1000;

    const f = fixture({
      settings: {
        ownerIds: cfg.ownerIds,
        adminIds: cfg.adminIds,
        sandboxIds: cfg.sandboxIds,
        adminSenderChatIds: cfg.adminSenderChatIds,
        staffIds: cfg.staffIds,
        UI_AUTO_DELETE_MS: 55,
      },
      modelManager: mgr,
    });
    const origSend = f.controller.bot.api.sendMessage;
    f.controller.bot.api.sendMessage = async (...args) => {
      await origSend(...args);
      return { message_id: ++nextMsgId };
    };
    f.controller.bot.api.deleteMessage = async (chatId, messageId) => {
      deleted.push([chatId, messageId]);
    };

    // 1. L2 admin (10), L3 sandbox (30), and L4 user (40) are all denied /models, /context, and mdl: callbacks
    for (const uid of [10, 30, 40]) {
      await f.update('/models', { from: { id: uid }, message_id: 100 + uid });
      assert(f.sent.at(-1)[1].includes('уровне 1'));
      await f.update('/context', { from: { id: uid }, message_id: 200 + uid });
      assert(f.sent.at(-1)[1].includes('уровне 1'));
      const deniedCb = await f.callback('mdl:deadbeef', { from: { id: uid } });
      assert.equal(deniedCb.answers[0].show_alert, true);
      assert(deniedCb.answers[0].text.includes('уровне 1'));
    }

    // 2. L1 owner opens /models -> message is sent and auto-deleted after UI_AUTO_DELETE_MS
    await f.update('/models', { from: { id: 20 }, message_id: 301 });
    const uiMsg1 = nextMsgId;
    const homeMarkup = f.sent.at(-1)[2].reply_markup;
    assert(f.sent.at(-1)[1].includes('⚙ Тали · L1'));

    // Interaction at ~25ms resets the 55ms auto-delete timer so it is NOT deleted at 55ms
    await new Promise((r) => setTimeout(r, 25));
    const accessBtn = homeMarkup.inline_keyboard.flat().find((b) => b.text === '🛡 Доступ');
    const cbAccess = await f.callback(accessBtn.callback_data, {
      from: { id: 20 },
      callbackQuery: { data: accessBtn.callback_data, message: { message_id: uiMsg1, message_thread_id: 0 } },
    });
    await new Promise((r) => setTimeout(r, 35));
    assert(!deleted.some(([, id]) => id === uiMsg1), 'UI message should stay alive after timer refresh');

    // Wait for refreshed timer to expire -> message auto-deletes!
    await new Promise((r) => setTimeout(r, 40));
    assert(deleted.some(([c, id]) => c === -1 && id === uiMsg1), 'UI message must auto-delete after timeout');

    // 3. Register new L1 owner (id 99) via Access UI -> old prompt deletes immediately, new result auto-deletes, and user 99 gains L1 access!
    const addIdBtn = cbAccess.edits[0][1].reply_markup.inline_keyboard.flat().find((b) => b.text === '+ ID');
    const cbPick = await f.callback(addIdBtn.callback_data, {
      from: { id: 20 },
      callbackQuery: { data: addIdBtn.callback_data, message: { message_id: 1500 } },
    });
    const l1Btn = cbPick.edits[0][1].reply_markup.inline_keyboard.flat().find((b) => b.text === 'L1 Владелец');
    await f.callback(l1Btn.callback_data, {
      from: { id: 20 },
      callbackQuery: { data: l1Btn.callback_data, message: { message_id: 1500 } },
    });
    assert.equal(mgr.hasPendingInput(-1, 20), true);
    await f.update('99', { from: { id: 20 }, message_id: 302 });
    const resultMsgId = nextMsgId;
    assert(deleted.some(([, id]) => id === 1500), 'Old prompt message should be deleted after input');
    assert.equal(cfg.ownerIds.has(99), true);

    // Newly registered L1 user (99) can now open /models and close it immediately with ✖
    await f.update('/models', { from: { id: 99 }, message_id: 303 });
    const user99MenuId = nextMsgId;
    assert(f.sent.at(-1)[1].includes('⚙ Тали · L1'));
    const closeBtn = f.sent.at(-1)[2].reply_markup.inline_keyboard.flat().find((b) => b.text === '✖');
    await f.callback(closeBtn.callback_data, {
      from: { id: 99 },
      callbackQuery: { data: closeBtn.callback_data, message: { message_id: user99MenuId } },
    });
    assert(deleted.some(([, id]) => id === user99MenuId), 'Close button must delete UI immediately');

    // 4. Pending input prompt uses 5-min minimum TTL (stays alive past 55ms while normal menu auto-deletes) and clears on cancel/close
    const l2Btn = cbPick.edits[0][1].reply_markup.inline_keyboard.flat().find((b) => b.text === 'L2 Админ');
    await f.callback(l2Btn.callback_data, {
      from: { id: 20 },
      callbackQuery: { data: l2Btn.callback_data, message: { message_id: 1600, message_thread_id: 0 } },
    });
    assert.equal(mgr.hasPendingInput(-1, 20), true);
    assert.equal(f.controller.ephemeralUiMessages.get('-1:1600')?.delayMs, 300000);
    await new Promise((r) => setTimeout(r, 80));
    assert(!deleted.some(([, id]) => id === 1600), 'Pending input prompt must honor 5-min TTL instead of dying in 55ms');
    assert(deleted.some(([, id]) => id === resultMsgId), 'Result menu message must auto-delete after UI_AUTO_DELETE_MS');
    assert.equal(mgr.hasPendingInput(-1, 20), true);
    await f.controller._deleteUiMessageNow(-1, 1600, 20);
    assert(deleted.some(([, id]) => id === 1600));
    assert.equal(mgr.hasPendingInput(-1, 20), false, 'Closing prompt must clear pending input');

    await f.controller.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('forum topic root is never treated as a user reply for normalizeMessage, isExplicit, /status, /report, or direct staff orders', async () => {
  const bot = { id: 99, username: 'test_bot' };
  const topicRootReply = {
    message_id: 77,
    from: { id: 99, first_name: 'tali', is_bot: true },
    forum_topic_created: { name: 'General' },
  };
  const msgInTopic = {
    chat: { id: -1, type: 'supergroup' },
    from: { id: 5, first_name: 'Alice' },
    message_id: 120,
    message_thread_id: 77,
    is_topic_message: true,
    date: Math.floor(Date.now() / 1000),
    text: 'обычное сообщение в топике',
    reply_to_message: topicRootReply,
  };
  assert.equal(effectiveReply(msgInTopic), null);
  const norm = normalizeMessage(msgInTopic);
  assert.equal(norm.replyToUserId, undefined);
  assert.equal(norm.replyToMessageId, undefined);
  assert.equal(isExplicit(msgInTopic, bot), false, 'Topic created by bot must not make every message explicit');

  // Replied channel/sender_chat message must not set replyToUserId to proxy bot ID 136817688
  const channelReplyNorm = normalizeMessage({
    chat: { id: -1, type: 'supergroup' },
    from: { id: 5, first_name: 'Alice' },
    message_id: 121,
    date: Math.floor(Date.now() / 1000),
    text: 'ответ каналу',
    reply_to_message: {
      message_id: 100,
      from: { id: 136817688, is_bot: true },
      sender_chat: { id: -100999, type: 'channel', title: 'News' },
      text: 'post',
    },
  });
  assert.equal(channelReplyNorm.replyToUserId, undefined);
  assert.equal(channelReplyNorm.replyToMessageId, 100);

  let directStaffCalled = false;
  const f = fixture({ settings: { adminIds: new Set([10]), ownerIds: new Set([20]) } });
  f.controller.moderation.staffModerate = async () => { directStaffCalled = true; return { muted: true, seconds: 600, untilFormatted: '' }; };

  const creatorTopicReply = {
    message_id: 50,
    from: { id: 555, first_name: 'TopicCreator' },
    forum_topic_created: { name: 'Topic 50' },
  };
  // /status in a forum topic shows the caller's own profile, NOT TopicCreator (555)
  await f.update('/status', {
    from: { id: 10, first_name: 'Admin' },
    message_id: 201,
    message_thread_id: 50,
    is_topic_message: true,
    reply_to_message: creatorTopicReply,
  });
  assert(f.sent.at(-1)[1].includes('ID: 10'));
  assert(!f.sent.at(-1)[1].includes('ID: 555'));

  // /report in a forum topic cites message 202 itself, NOT topic root 50 / creator 555
  await f.update('/report', {
    from: { id: 5, first_name: 'User' },
    message_id: 202,
    message_thread_id: 50,
    is_topic_message: true,
    reply_to_message: creatorTopicReply,
  });
  assert.deepEqual(f.alerts.at(-1)[0].decision.evidenceMessageIds, [202]);
  assert.equal(f.alerts.at(-1)[0].decision.reportedUserId, undefined);

  // Direct staff mute order inside a topic without a real reply must NOT mute TopicCreator (555)!
  await f.update('Тали, замуть его на 2 часа', {
    from: { id: 10, first_name: 'Admin' },
    message_id: 203,
    message_thread_id: 50,
    is_topic_message: true,
    reply_to_message: creatorTopicReply,
  });
  assert.equal(directStaffCalled, false);

  // Even with a real reply target, admin mute/ban orders route through the AI model (not regex fast-path)
  const runsBefore = f.runs.length;
  await f.update('Тали, замуть его на 2 часа', {
    from: { id: 20, first_name: 'Owner' },
    message_id: 204,
    reply_to_message: { message_id: 200, from: { id: 5, first_name: 'User' }, text: 'спам' },
  });
  assert.equal(directStaffCalled, false);
  assert.equal(f.runs.length, runsBefore + 1);
});

test('forwarded messages are rejected for commands, isExplicit, direct staff orders, pending inputs, and staff DMs', async () => {
  const bot = { id: 99, username: 'test_bot' };
  const fwd = { forward_origin: { type: 'user', date: 100, sender_user: { id: 777 } } };

  assert.equal(commandOf({ text: '/shadow on', ...fwd }, bot), null);
  assert.equal(isExplicit({ text: '/ai run', ...fwd }, bot), false);
  assert.equal(isExplicit({ text: 'Тали привет', ...fwd }, bot), false);
  assert.equal(isExplicit({ text: '@test_bot привет', entities: [{ type: 'mention', offset: 0, length: 9 }], ...fwd }, bot), false);
  assert.equal(isExplicit({ text: 'привет', reply_to_message: { from: { id: 99 } }, ...fwd }, bot), false);

  let shadowSet = false;
  let staffModCalled = false;
  let pendingConsumed = false;
  let deleteCalled = false;
  const f = fixture({
    settings: { adminIds: new Set([10]), ownerIds: new Set([20]) },
    modelManager: {
      hasPendingInput: () => true,
      consumePendingInput: async () => { pendingConsumed = true; return null; },
    },
  });
  f.controller.reports = {
    isShadowMode: () => shadowSet,
    setShadowMode: (v) => { shadowSet = v; return v; },
    registerAdminDmInteraction: () => false,
    hasPendingComment: () => false,
  };
  f.controller.moderation.staffModerate = async () => { staffModCalled = true; return {}; };
  f.controller.moderation.deleteMessages = async () => { deleteCalled = true; return { deleted: true }; };

  // Forwarded /shadow on from owner in group -> rejected!
  await f.update('/shadow on', { from: { id: 20 }, message_id: 301, ...fwd });
  assert.equal(shadowSet, false);

  // Forwarded pending input from owner -> NOT consumed!
  await f.update('12345', { from: { id: 20 }, message_id: 302, ...fwd });
  assert.equal(pendingConsumed, false);

  // Forwarded direct staff order in group -> NOT executed!
  await f.update('Тали, замуть его на 2 часа', {
    from: { id: 20 }, message_id: 303, reply_to_message: { message_id: 1, from: { id: 5 } }, ...fwd,
  });
  assert.equal(staffModCalled, false);
  assert.equal(f.runs.length, 0);

  // Forwarded message in staff DM -> NOT executed as DM run or delete order!
  await f.update('Тали, удали все сообщения', {
    chat: { id: 20, type: 'private' }, from: { id: 20 }, message_id: 304, ...fwd,
  });
  assert.equal(deleteCalled, false);
  assert.equal(f.runs.length, 0);
});

test('allowedChats blocks rep:/mdl: callbacks in unauthorized groups; UI_AUTO_DELETE_MS=0 and DM skip auto-delete; deleteMessage fallback clears keyboard', async () => {
  const deleted = [];
  const markupCleared = [];
  const f = fixture({
    settings: { allowedChats: new Set([-1]), adminIds: new Set([10]), ownerIds: new Set([20]), UI_AUTO_DELETE_MS: 0 },
    modelManager: {
      renderHome: async () => ({ text: 'Home', reply_markup: { inline_keyboard: [[{ text: 'X', callback_data: 'mdl:deadbeef' }]] } }),
      handleCallback: async () => ({ toast: 'ok', view: null }),
    },
  });
  f.controller.reports = {
    resolveToken: () => ({ op: 'err_list' }),
    renderErrorList: () => ({ text: 'list', reply_markup: { inline_keyboard: [] } }),
  };
  f.controller.bot.api.sendMessage = async (...args) => { f.sent.push(args); return { message_id: 500 + f.sent.length }; };
  f.controller.bot.api.deleteMessage = async (chatId, msgId) => { deleted.push([chatId, msgId]); throw new Error('message can\'t be deleted'); };
  f.controller.bot.api.editMessageReplyMarkup = async (chatId, msgId, opts) => { markupCleared.push([chatId, msgId, opts]); };

  // Unauthorized group chat -999 rejected for BOTH rep: and mdl:
  const repDenied = await f.callback('rep:deadbeef', { chat: { id: -999, type: 'supergroup' }, from: { id: 20 } });
  assert.equal(repDenied.answers[0].text, 'Чат не разрешён');
  const mdlDenied = await f.callback('mdl:deadbeef', { chat: { id: -999, type: 'supergroup' }, from: { id: 20 } });
  assert.equal(mdlDenied.answers[0].text, 'Чат не разрешён');

  // UI_AUTO_DELETE_MS = 0 skips scheduling auto-delete in group
  await f.update('/models', { from: { id: 20 }, message_id: 401 });
  assert.equal(f.controller.ephemeralUiMessages.size, 0);

  // Even when UI_AUTO_DELETE_MS > 0, private DM skips auto-delete
  f.controller.config.UI_AUTO_DELETE_MS = 50;
  await f.update('/models', { chat: { id: 20, type: 'private' }, from: { id: 20 }, message_id: 402 });
  assert.equal(f.controller.ephemeralUiMessages.size, 0);

  // _deleteUiMessageNow falls back to clearing reply_markup when deleteMessage fails (>48h)
  await f.controller._deleteUiMessageNow(-1, 501, 20);
  assert.equal(markupCleared.length, 1);
  assert.deepEqual(markupCleared[0][2], { reply_markup: { inline_keyboard: [] } });
});

test('busyOps rejects duplicate async clicks, uiVersions aborts stale edits, mod:yes/no edits status & inspects err.code, and finalize errors stay isolated', async () => {
  let releasePing;
  const pingGate = new Promise((r) => { releasePing = r; });
  const slowMgr = {
    getCallbackOp: (tok) => (tok === 'aaaaaaaa' ? 'ping_all' : 'home'),
    handleCallback: async (tok) => {
      if (tok === 'aaaaaaaa') {
        await pingGate;
        return { toast: 'Пинг ок', view: { text: 'После пинга', reply_markup: { inline_keyboard: [] } } };
      }
      return { toast: 'Домой', view: { text: 'Главное меню', reply_markup: { inline_keyboard: [] } } };
    },
  };
  const f = fixture({ settings: { ownerIds: new Set([20]), adminIds: new Set([10]) }, modelManager: slowMgr });

  // First click starts ping_all
  const cb1 = await f.callback('mdl:aaaaaaaa', { from: { id: 20 }, callbackQuery: { data: 'mdl:aaaaaaaa', message: { message_id: 700, message_thread_id: 0 } } });
  assert.equal(cb1.answers[0].text, 'Пингую...');

  // Duplicate click while running -> rejected with 'Уже выполняется...'
  const cbDup = await f.callback('mdl:aaaaaaaa', { from: { id: 20 }, callbackQuery: { data: 'mdl:aaaaaaaa', message: { message_id: 700, message_thread_id: 0 } } });
  assert.equal(cbDup.answers[0].text, 'Уже выполняется...');

  // User navigates to home before ping finishes -> bumps uiVersion, so stale ping edit MUST abort!
  const cbHome = await f.callback('mdl:bbbbbbbb', { from: { id: 20 }, callbackQuery: { data: 'mdl:bbbbbbbb', message: { message_id: 700, message_thread_id: 0 } } });
  assert.equal(cbHome.edits[0][0], 'Главное меню');

  releasePing();
  await f.drain();
  assert.equal(cb1.edits.length, 0, 'Stale background callback must not overwrite newer UI view');

  // mod:yes edits message text with actor confirmation; err.code UNAUTHORIZED keeps keyboard, NOT_FOUND strips keyboard
  let clearedMarkups = 0;
  f.controller.moderation.confirm = async ({ id, accepted }) => {
    if (id.startsWith('1')) return { declined: !accepted };
    if (id.startsWith('2')) throw Object.assign(new Error('Только админы'), { code: 'UNAUTHORIZED' });
    throw Object.assign(new Error('Запрос истёк'), { code: 'NOT_FOUND' });
  };
  const okMod = await f.callback(`mod:yes:${'1'.repeat(24)}`, {
    from: { id: 10, username: 'adm' },
    callbackQuery: { data: `mod:yes:${'1'.repeat(24)}`, message: { message_id: 701, text: 'Запрос: мут' } },
    editMessageReplyMarkup: async () => { clearedMarkups += 1; },
  });
  assert(okMod.edits[0][0].includes('✅ Подтверждено (@adm)'));

  const unauthMod = await f.callback(`mod:yes:${'2'.repeat(24)}`, {
    from: { id: 999 },
    callbackQuery: { data: `mod:yes:${'2'.repeat(24)}`, message: { message_id: 702, text: 'Запрос' } },
    editMessageReplyMarkup: async () => { clearedMarkups += 1; },
  });
  assert.equal(unauthMod.answers[0].show_alert, true);
  assert.equal(clearedMarkups, 0, 'UNAUTHORIZED must keep inline buttons');

  const expiredMod = await f.callback(`mod:yes:${'3'.repeat(24)}`, {
    from: { id: 10 },
    callbackQuery: { data: `mod:yes:${'3'.repeat(24)}`, message: { message_id: 703, text: 'Запрос' } },
    editMessageReplyMarkup: async () => { clearedMarkups += 1; },
  });
  assert.equal(expiredMod.answers[0].show_alert, true);
  assert.equal(clearedMarkups, 1, 'NOT_FOUND must strip inline buttons');

  // Delivery failure in stream.finalize() must NOT send misleading "Модель сейчас недоступна"
  const fDelivery = fixture();
  const attemptedTexts = [];
  fDelivery.controller.bot.api.sendMessage = async (_c, text) => {
    attemptedTexts.push(text);
    if (text === 'MODEL_OUTPUT') throw new Error('Telegram network timeout');
    return { message_id: 900 };
  };
  await fDelivery.update('тали привет', { message_id: 801 });
  assert(!attemptedTexts.some((t) => t.includes('Модель сейчас недоступна')), 'Telegram delivery failure must not falsely blame LLM');
});

test('L3 explicit+triggered is isolated as explicit:false, /status prioritizes explicit arg & shows shadow mode, /report reports cooldown, and detectImageMime fails closed on SVG/unknown', async () => {
  // 1. L3 explicit message that triggers decision.shouldInvoke runs isolated with explicit: false
  const fIso = fixture({
    decision: (m) => (m.text.includes('мразь') ? { shouldInvoke: true, urgent: false, reasons: ['harassment'] } : { shouldInvoke: false, urgent: false }),
  });
  await fIso.update('тали ты мразь', { from: { id: 5 }, message_id: 901 });
  assert.equal(fIso.runs.length, 1);
  assert.equal(fIso.runs[0].explicit, false);
  assert.equal(fIso.sent.length, 0);

  // 2. /status prioritizes explicit arg over reply, validates ID, shows shadow mode & Russian temp level; /report gives cooldown feedback; /shadow warns if 0 DM subscribers
  const fCmd = fixture({ settings: { adminIds: new Set([10]), ownerIds: new Set([20]) } });
  let shadowOn = true;
  fCmd.controller.reports = {
    isShadowMode: () => shadowOn,
    setShadowMode: (v) => { shadowOn = v; return v; },
    getActiveDmRecipients: () => [],
  };
  fCmd.controller.detector = {
    observe: () => ({ shouldInvoke: false, urgent: false }),
    getChatTemperature: () => ({ score: 55, level: 'hot', hotUsers: [5] }),
    getUserTemperature: () => ({ score: 30, level: 'warm', outgoingScore: 20, incomingScore: 10, attackers: 0 }),
  };

  await fCmd.update('/status 777', {
    from: { id: 10 },
    message_id: 910,
    reply_to_message: { message_id: 1, from: { id: 5, first_name: 'Other' } },
  });
  assert(fCmd.sent.at(-1)[1].includes('ID: 777'), 'Explicit numeric arg must override reply target');
  assert(fCmd.sent.at(-1)[1].includes('оживлённо'));

  fCmd.controller.cooldown.entries.delete('command:-1:10');
  await fCmd.update('/status', { from: { id: 10 }, message_id: 911 });
  assert(fCmd.sent.at(-1)[1].includes('дэшка (тест)'));
  assert(fCmd.sent.at(-1)[1].includes('напряжённо'));

  await fCmd.update('/shadow on', { from: { id: 20 }, message_id: 912 });
  assert(fCmd.sent.at(-1)[1].includes('ни один администратор пока не подписан'));

  await fCmd.update('/report', { from: { id: 5 }, message_id: 913 });
  assert.equal(fCmd.alerts.length, 1);
  // Advance past command cooldown (1500ms) while report cooldown (60s) is still active
  fCmd.controller.cooldown.entries.delete('command:-1:5');
  await fCmd.update('/report', { from: { id: 5 }, message_id: 914 });
  assert.equal(fCmd.alerts.length, 1);
  assert(fCmd.sent.at(-1)[1].includes('подождите минуту'));

  // 3. detectImageMime fails closed and prepareVisionImage rejects SVG / unknown garbage
  assert.equal(detectImageMime(Buffer.from('not an image at all!!')), null);
  assert.equal(await prepareVisionImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'image/svg+xml'), null);
  assert.equal(await prepareVisionImage(Buffer.from('not-an-image-short')), null);
});

test('DM and group natural-language delete orders route through LLM invoke (no regex fast-path bypass) while preserving UI commands & mod callbacks', async () => {
  let deleteMessagesCalls = 0;
  let confirmCalls = 0;
  const f = fixture({
    settings: {
      adminIds: new Set([10]),
      ownerIds: new Set([20]),
      EXPLICIT_COOLDOWN_MS: 0,
    },
  });
  f.controller.moderation.deleteMessages = async () => {
    deleteMessagesCalls += 1;
    return { deleted: true, deletedCount: 1 };
  };
  f.controller.moderation.confirm = async ({ accepted }) => {
    confirmCalls += 1;
    return { declined: !accepted };
  };

  // 1. DM natural-language delete order from admin -> routes through agent.run (LLM), never calls deleteMessages directly
  await f.update('удали последние 5 сообщений', {
    chat: { id: 10, type: 'private' },
    from: { id: 10, first_name: 'Admin' },
    message_id: 1001,
  });
  assert.equal(deleteMessagesCalls, 0);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].explicit, true);
  assert.equal(f.runs[0].isAdmin, true);

  // 2. Group natural-language delete orders from L2 admin & L1 owner -> route through agent.run (LLM), never bypass via fast-path
  await f.update('Тали, удали это сообщение', {
    from: { id: 10, first_name: 'Admin' },
    message_id: 1002,
    reply_to_message: { message_id: 100, from: { id: 5, first_name: 'User' }, text: 'спам' },
  });
  await f.update('Тали, удали последние 10 сообщений', {
    from: { id: 10, first_name: 'Admin' },
    message_id: 1003,
  });
  await f.update('Тали, очисти чат', {
    from: { id: 20, first_name: 'Owner' },
    message_id: 1004,
  });
  assert.equal(deleteMessagesCalls, 0);
  assert.equal(f.runs.length, 4);
  assert(f.runs.slice(1).every((r) => r.explicit === true && r.isAdmin === true));

  // 3. Explicit UI commands (/help, /status) and inline confirmation callbacks (mod:yes/no) remain handled directly
  const runsBeforeCmd = f.runs.length;
  await f.update('/help', { from: { id: 10 }, message_id: 1005 });
  f.controller.cooldown.entries.delete('command:-1:10');
  await f.update('/status', { from: { id: 10 }, message_id: 1006 });
  assert.equal(f.runs.length, runsBeforeCmd);
  assert(f.sent.at(-1)[1].includes('ID: 10'));

  const cb = await f.callback(`mod:yes:${'a'.repeat(24)}`, {
    from: { id: 10, username: 'adm' },
    callbackQuery: { data: `mod:yes:${'a'.repeat(24)}`, message: { message_id: 1007, text: 'Запрос' } },
  });
  assert.equal(confirmCalls, 1);
  assert(cb.edits[0][0].includes('✅ Подтверждено'));
});

test('DM & group whitelists block unlisted DM users, allow whitelisted L3 DM direct chat without staff privileges, and gate /whitelist to L1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-tg-wl-'));
  try {
    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10',
      OWNER_IDS: '20',
      ALLOWED_CHAT_IDS: '-1',
      ALLOWED_DM_IDS: '777',
      LLM_API_KEY: 'test-key',
      WORKER_TOKEN: 'x'.repeat(64),
      PI_AGENT_DIR: dir,
      UI_AUTO_DELETE_MS: '0',
    });
    const mgr = await PiModelManager.create(cfg);
    const f = fixture({
      settings: {
        allowedChats: cfg.allowedChats,
        allowedDmIds: cfg.allowedDmIds,
        adminIds: cfg.adminIds,
        ownerIds: cfg.ownerIds,
        staffIds: cfg.staffIds,
        EXPLICIT_COOLDOWN_MS: 0,
      },
      modelManager: mgr,
    });
    const dmReportsSub = [];
    const activityCalls = [];
    f.controller.reports = {
      registerAdminDmInteraction: (uid) => { dmReportsSub.push(uid); return true; },
      hasPendingComment: () => false,
    };
    f.controller.database = {
      recordUserActivity: (chatId, u) => activityCalls.push([chatId, u.userId]),
    };

    // 1. Unlisted user 888 in DM -> ignored on text, /start, and rejected on callback
    await f.update('привет', { chat: { id: 888, type: 'private' }, from: { id: 888, first_name: 'Stranger' }, message_id: 1 });
    await f.update('/start', { chat: { id: 888, type: 'private' }, from: { id: 888, first_name: 'Stranger' }, message_id: 2 });
    assert.equal(f.runs.length, 0);
    assert.equal(f.sent.length, 0);
    const unauthCb = await f.callback('mdl:deadbeef', { chat: { id: 888, type: 'private' }, from: { id: 888 } });
    assert.match(unauthCb.answers[0].text, /белым списком/i);

    // 2. Whitelisted L3 user 777 in DM -> talks directly without "Тали", explicit=true, isAdmin=false, hasSandbox=true, NO admin DM subscription or group stats
    await f.update('помоги посчитать 2+2', { chat: { id: 777, type: 'private' }, from: { id: 777, first_name: 'Friend' }, message_id: 3 });
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0].explicit, true);
    assert.equal(f.runs[0].isAdmin, false);
    assert.equal(f.runs[0].isOwner, false);
    assert.equal(f.runs[0].hasSandbox, true);
    assert.deepEqual(dmReportsSub, []);
    assert.equal(activityCalls.some(([cid]) => cid === 777), false);

    // L3 DM user cannot use L1/L2 staff commands (/reports, /whitelist, /models)
    await f.update('/whitelist add 888', { chat: { id: 777, type: 'private' }, from: { id: 777 }, message_id: 4 });
    assert.match(f.sent.at(-1)[1], /уровне 1/i);
    assert.equal(cfg.allowedDmIds.has(888), false);

    // 3. L1 owner manages group & DM whitelists via /whitelist (including reply-based /whitelist add dm) and L2 admin is denied
    await f.update('/whitelist add 888', { chat: { id: 10, type: 'private' }, from: { id: 10 }, message_id: 5 });
    assert.match(f.sent.at(-1)[1], /уровне 1/i);
    assert.equal(cfg.allowedDmIds.has(888), false);

    f.controller.bot.api.sendMessage = async (...args) => { f.sent.push(args); return { message_id: 900 + f.sent.length }; };
    await f.update('/whitelist', { chat: { id: 20, type: 'private' }, from: { id: 20 }, message_id: 6 });
    assert.match(f.sent.at(-1)[1], /📋 Белый список/);
    assert(f.sent.at(-1)[2]?.reply_markup?.inline_keyboard);

    f.controller.cooldown.entries.clear();
    await f.update('/whitelist add -100999', { chat: { id: 20, type: 'private' }, from: { id: 20 }, message_id: 7 });
    assert.equal(cfg.allowedChats.has(-100999), true);
    await f.update('/whitelist add dm', {
      chat: { id: -1, type: 'supergroup' },
      from: { id: 20 },
      message_id: 8,
      reply_to_message: { message_id: 50, from: { id: 888, first_name: 'Stranger' } },
    });
    assert.equal(cfg.allowedDmIds.has(888), true);

    // Now 888 CAN message in DM
    await f.update('теперь пустит?', { chat: { id: 888, type: 'private' }, from: { id: 888 }, message_id: 9 });
    assert.equal(f.runs.length, 2);

    // Remove 888 -> blocked again immediately
    f.controller.cooldown.entries.clear();
    await f.update('/whitelist del 888', { chat: { id: 20, type: 'private' }, from: { id: 20 }, message_id: 10 });
    assert.equal(cfg.allowedDmIds.has(888), false);
    await f.update('ещё раз', { chat: { id: 888, type: 'private' }, from: { id: 888 }, message_id: 11 });
    assert.equal(f.runs.length, 2);

    mgr.close();
    await f.controller.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
