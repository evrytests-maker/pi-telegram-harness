import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramController, parseDirectStaffOrder } from '../src/telegram.js';
import { ChatContext } from '../src/context.js';

function fixture({ busy = false, decision = { shouldInvoke: false, urgent: false }, linkReport, settings = {}, agentImpl, agentExtras = {}, modelManager } = {}) {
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
  const controller = new TelegramController({ bot, config, context, linkSafety, modelManager,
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

test('4-tier command access restricts /db and notes to OWNER_IDS, grants sandbox to L3, and /status works for all roles', async () => {
  const f = fixture({ settings: { adminIds: new Set([10, 11, 12, 20]), ownerIds: new Set([20, 30]), sandboxIds: new Set([40]) } });
  // Level 4 ordinary user gets their own /status card, but cannot view others or run /marks or /db
  await f.update('/status', { from: { id: 5, first_name: 'Oleg', username: 'oleg' }, message_id: 11 });
  assert(f.sent.at(-1)[1].includes('Уровень 4 — Обычный участник'));
  assert(f.sent.at(-1)[1].includes('Активные варны: 0 / 3'));
  await f.update('/status 10', { from: { id: 6 }, message_id: 111 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  await f.update('/marks', { from: { id: 7 }, message_id: 112 });
  assert(f.sent.at(-1)[1].includes('ADMIN_IDS'));
  // Level 3 sandbox user gets sandbox flag without admin/owner rights
  await f.update('/status', { from: { id: 40, first_name: 'Dev' }, message_id: 114 });
  assert(f.sent.at(-1)[1].includes('Уровень 3 — Песочница'));
  await f.update('/ai run python', { from: { id: 40 }, message_id: 115 });
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isAdmin, false);
  assert.equal(f.runs.at(-1).isOwner, false);
  // Level 2 admin (id=10/11/12) can view target /status and use sandbox, but is blocked from /db on and /models
  await f.update('/status', { from: { id: 10 }, message_id: 113, reply_to_message: { from: { id: 5, first_name: 'Oleg', username: 'oleg' } } });
  assert(f.sent.at(-1)[1].includes('ID: 5'));
  await f.update('/db on', { from: { id: 11 }, message_id: 12 });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));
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
      allowedChats: new Set([-1002725067700]),
      adminIds: new Set([10]),
      ownerIds: new Set([20]),
      adminSenderChatIds: new Set([-1002725067700, -1002783916744]),
    },
  });
  // Trusted anonymous group admin (-1002725067700) -> Level 2
  await f.update('тали проверь чат', {
    chat: { id: -1002725067700, type: 'supergroup' },
    message_id: 501,
    from: { id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' },
    sender_chat: { id: -1002725067700, type: 'supergroup', title: 'Main Chat' },
  });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isOwner, false);
  assert.equal(f.runs.at(-1).message.isTrustedAdminChat, true);

  // Trusted channel sender (-1002783916744 via @Channel_Bot) -> Level 2
  await f.update('тали запусти скрипт', {
    chat: { id: -1002725067700, type: 'supergroup' },
    message_id: 502,
    from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
    sender_chat: { id: -1002783916744, type: 'channel', title: 'Owner Channel' },
  });
  assert.equal(f.runs.at(-1).isAdmin, true);
  assert.equal(f.runs.at(-1).hasSandbox, true);
  assert.equal(f.runs.at(-1).isOwner, false);
  assert.equal(f.runs.at(-1).message.senderChatId, -1002783916744);

  // Trusted channel sender cannot access Level 1 /models
  await f.update('/models', {
    chat: { id: -1002725067700, type: 'supergroup' },
    message_id: 503,
    from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
    sender_chat: { id: -1002783916744, type: 'channel', title: 'Owner Channel' },
  });
  assert(f.sent.at(-1)[1].includes('OWNER_IDS'));

  // Auto-forwarded channel post from trusted channel -> NO admin/sandbox privileges
  await f.update('тали автопост', {
    chat: { id: -1002725067700, type: 'supergroup' },
    message_id: 504,
    from: { id: 777000, is_bot: false, first_name: 'Telegram' },
    sender_chat: { id: -1002783916744, type: 'channel', title: 'Owner Channel' },
    is_automatic_forward: true,
  });
  assert.equal(f.runs.at(-1).isAdmin, false);
  assert.equal(f.runs.at(-1).hasSandbox, false);

  // Random user's personal channel (-1009999999999) -> Level 4 (NO privileges)
  await f.update('тали привет от чужого канала', {
    chat: { id: -1002725067700, type: 'supergroup' },
    message_id: 505,
    from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
    sender_chat: { id: -1009999999999, type: 'channel', title: 'Random Channel' },
  });
  assert.equal(f.runs.at(-1).isAdmin, false);
  assert.equal(f.runs.at(-1).hasSandbox, false);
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
