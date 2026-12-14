import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EmergencySwarm } from '../src/emergency.js';
import { SituationDetector } from '../src/triggers/index.js';
import { Moderation } from '../src/moderation.js';
import { TelegramController } from '../src/telegram.js';
import { ChatContext } from '../src/context.js';
import { HarnessAgent, pickEmergencyThinkingLevel } from '../src/agent.js';
import { PiModelManager } from '../src/model-manager.js';
import { loadConfig } from '../src/config.js';

test('SituationDetector.getChatTemperature rises from calm to critical on hostility, flamewar, and urgent doxxing/threats', () => {
  let now = 1_000_000;
  const detector = new SituationDetector({ now: () => now });
  const send = (text, userId, messageId, replyToUserId) => {
    now += 1000;
    return detector.observe({ chatId: -1, userId, messageId, text, timestamp: now, replyToUserId });
  };

  const calm = send('Привет всем, как дела?', 10, 1);
  assert.equal(calm.chatTemperature.level, 'calm');
  assert(calm.chatTemperature.score < 25);

  // Escalate into hostility between two participants
  send('Ты уебок', 11, 2, 12);
  const fw = send('Пошел нахуй, мразь', 12, 3, 11);
  assert.equal(fw.chatTemperature.flamewarActive, true);
  assert(fw.chatTemperature.score >= 50, `Expected hot temperature >= 50, got ${fw.chatTemperature.score}`);
  assert(['hot', 'critical'].includes(fw.chatTemperature.level));

  // Urgent personal data leak pushes temperature to critical
  const dox = send('Сливаю его телефон +7 999 123-45-67 и адрес ул. Ленина 15', 13, 4, 10);
  assert.equal(dox.urgent, true);
  assert.equal(dox.chatTemperature.level, 'critical');
  assert(dox.chatTemperature.score >= 75);
  assert(dox.chatTemperature.urgentSignals >= 1);

  // Per-person tension captures BOTH outgoing tension from attacker (13) AND incoming pressure on victim (10)
  assert.equal(dox.chatTemperature.user.userId, 13);
  assert(dox.chatTemperature.user.outgoingScore >= 50);
  assert.equal(dox.chatTemperature.target.userId, 10);
  assert(dox.chatTemperature.target.incomingScore >= 50);
  assert(dox.chatTemperature.hotUsers.some((u) => u.userId === 13));
  assert(dox.chatTemperature.hotUsers.some((u) => u.userId === 10));

  // Multiple attackers piling on victim 10 increases victim's incoming tension & attackers count
  send('ты мразь и уебок', 14, 5, 10);
  const victimTemp = detector.getUserTemperature(-1, 10);
  assert(victimTemp.attackers >= 2);
  assert.equal(victimTemp.level, 'critical');

  // snapshot() also exposes live chatTemperature with user tension
  const snap = detector.snapshot(-1, 13);
  assert.equal(snap.chatTemperature.level, 'critical');
  assert.equal(snap.chatTemperature.user.userId, 13);
});

test('EmergencySwarm coordinates multiple parallel workers per chat, enforces caps, and shares recent actions', () => {
  let now = 10_000;
  const swarm = new EmergencySwarm({ maxConcurrent: 3, maxPerChat: 2, actionRetentionMs: 60000, now: () => now });

  assert.equal(swarm.shouldFastTrack({ decision: { shouldInvoke: true, urgent: true } }), true);
  assert.equal(swarm.shouldFastTrack({ explicit: true, isAdmin: true, decision: { shouldInvoke: true, urgent: true } }, { primaryBusy: true, chatTemperature: { score: 95, level: 'critical' } }), false);
  assert.equal(swarm.shouldFastTrack({ explicit: true, isOwner: true, decision: { shouldInvoke: true, urgent: true } }, { primaryBusy: true }), false);
  assert.equal(swarm.shouldFastTrack({ explicit: true, isAdmin: false, decision: { shouldInvoke: true, urgent: true } }), true);
  assert.equal(swarm.shouldFastTrack({ explicit: true, decision: { shouldInvoke: true, urgent: false } }, { primaryBusy: true }), false);
  assert.equal(swarm.shouldFastTrack({ explicit: false, decision: { shouldInvoke: true, urgent: false, flamewarActive: true } }, { primaryBusy: true }), true);
  assert.equal(swarm.shouldFastTrack({ explicit: false, decision: { shouldInvoke: true, urgent: false } }, { primaryBusy: false, chatTemperature: { score: 80, level: 'critical' } }), true);
  // Multi-attacker pile-on on a specific target also fast-tracks even if chat overall is warm!
  assert.equal(swarm.shouldFastTrack({ explicit: false, decision: { shouldInvoke: true, urgent: false } }, { primaryBusy: false, chatTemperature: { score: 35, level: 'warm', target: { score: 80, level: 'critical', attackers: 2 } } }), true);
  assert.equal(swarm.shouldFastTrack({ explicit: false, decision: { shouldInvoke: true, urgent: false } }, { primaryBusy: true, chatTemperature: { score: 30, level: 'warm', user: { score: 55, level: 'hot' } } }), true);

  const w1 = swarm.acquire('-1:0', { chatId: -1, messageId: 10, userId: 100, categories: ['personal_data'] });
  assert.equal(w1.acquired, true);
  assert.equal(w1.activeInChat, 1);

  // Duplicate message rejected
  assert.deepEqual(swarm.acquire('-1:0', { chatId: -1, messageId: 10, userId: 100, categories: ['personal_data'] }), {
    acquired: false, reason: 'duplicate_message',
  });

  // Second parallel emergency Tali in the SAME chat succeeds
  const w2 = swarm.acquire('-1:0', { chatId: -1, messageId: 11, userId: 101, categories: ['threat'] });
  assert.equal(w2.acquired, true);
  assert.equal(w2.activeInChat, 2);

  // Third in same chat hits maxPerChat=2
  assert.deepEqual(swarm.acquire('-1:0', { chatId: -1, messageId: 12, userId: 102, categories: ['threat'] }), {
    acquired: false, reason: 'full',
  });

  // Record action from w1 and inspect state visible to w2
  swarm.recordAction(-1, { userId: 100, messageId: 10, action: 'emergency_mute', category: 'personal_data', muted: true, deleted: true, notified: true });
  const stateForW2 = swarm.getChatState('-1:0', -1, { primaryBusy: true, excludeWorkerId: w2.workerId });
  assert.equal(stateForW2.primaryBusy, true);
  assert.equal(stateForW2.activeEmergencyWorkers, 2);
  assert.equal(stateForW2.siblingIncidents.length, 1);
  assert.equal(stateForW2.siblingIncidents[0].messageId, 10);
  assert.equal(stateForW2.recentEmergencyActions.length, 1);
  assert.equal(stateForW2.recentEmergencyActions[0].deleted, true);

  // Releasing frees capacity
  swarm.release(w1.workerId);
  swarm.release(w2.workerId);
  assert.equal(swarm.activeCount(), 0);
  assert.equal(swarm.activeForChat('-1:0'), 0);
});

test('multiple parallel Emergency Tali workers activate simultaneously in one chat while primary Tali is busy', async () => {
  let releasePrimary;
  let releaseE1;
  let releaseE2;
  const primaryGate = new Promise((r) => { releasePrimary = r; });
  const e1Gate = new Promise((r) => { releaseE1 = r; });
  const e2Gate = new Promise((r) => { releaseE2 = r; });

  const startedRuns = [];
  const handlers = [];
  const sent = [];
  const detector = new SituationDetector();
  const context = new ChatContext();
  const bot = {
    botInfo: { id: 99, username: 'tali_bot' },
    api: {
      sendMessage: async (...args) => { sent.push(args); return { message_id: 900 + sent.length }; },
      setMessageReaction: async () => true,
      deleteMessage: async () => true,
    },
    on: (filter, handler) => handlers.push({ filter, handler }),
  };
  const config = {
    allowedChats: new Set([-1]),
    adminIds: new Set([1]),
    ownerIds: new Set([1]),
    OCR_ENABLED: false,
    MAX_CONCURRENT_RUNS: 2,
    EMERGENCY_MAX_CONCURRENT: 3,
    EMERGENCY_PER_CHAT_MAX: 3,
    EXPLICIT_COOLDOWN_MS: 1000,
    TRIGGER_CONTEXT_BEFORE: 10,
    TRIGGER_CONTEXT_AFTER: 5,
    TRIGGER_CONTEXT_WAIT_MS: 10000,
    ALGORITHMIC_MUTE_ENABLED: true,
    LINK_CHECK_MAX_QUEUE: 8,
  };
  const controller = new TelegramController({
    bot, config, context, detector,
    moderation: { ping: async () => ({ notified: true }), deterministicMute: async () => ({ muted: true }) },
    agent: {
      run: async (run) => {
        startedRuns.push(run);
        if (run.message.messageId === 100) { await primaryGate; return 'PRIMARY_DONE'; }
        if (run.message.messageId === 101) {
          run.onEmergencyAction?.({ userId: 20, messageId: 101, action: 'emergency_mute', category: 'personal_data', muted: true, deleted: true, notified: true });
          await e1Gate;
          return '';
        }
        if (run.message.messageId === 102) { await e2Gate; return ''; }
        return '';
      },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  controller.install();
  const dispatch = async (raw) => {
    await handlers.find((h) => Array.isArray(h.filter)).handler({ message: { chat: { id: -1, type: 'supergroup' }, date: Math.floor(Date.now() / 1000), ...raw } });
  };

  // 1. Primary Tali starts a long task for owner.
  await dispatch({ message_id: 100, from: { id: 1, first_name: 'Owner' }, text: 'тали сделай сложный анализ' });
  await new Promise((r) => setImmediate(r));
  assert.equal(startedRuns.length, 1);
  assert.equal(controller.queue.isActive('-1:0'), true);
  assert.equal(controller.emergencySwarm.activeCount(), 0);

  // 2. While primary Tali is STILL busy, User 20 leaks personal data AND User 21 sends a direct threat!
  await dispatch({ message_id: 101, from: { id: 20, first_name: 'Doxxer' }, reply_to_message: { from: { id: 5 } }, text: 'Сливаю его телефон +7 999 555-44-33 и домашний адрес ул. Мира 10' });
  await new Promise((r) => setImmediate(r));
  await dispatch({ message_id: 102, from: { id: 21, first_name: 'Threat' }, reply_to_message: { from: { id: 5 } }, text: 'Я тебя убью' });
  await new Promise((r) => setImmediate(r));

  // ALL THREE (1 primary + 2 parallel Emergency Tali) are active simultaneously in the SAME chat!
  assert.equal(startedRuns.length, 3);
  assert.equal(controller.queue.isActive('-1:0'), true);
  assert.equal(controller.emergencySwarm.activeForChat('-1:0'), 2);

  const e1 = startedRuns[1];
  const e2 = startedRuns[2];
  assert.equal(e1.emergencyMode, true);
  assert.equal(e2.emergencyMode, true);
  assert.equal(e1.emergencySwarm.primaryBusy, true);
  assert.equal(e2.emergencySwarm.primaryBusy, true);
  // e2 sees e1 as an active sibling worker AND sees e1's recorded emergency action!
  assert.equal(e2.emergencySwarm.siblingIncidents.some((s) => s.messageId === 101), true);
  assert.equal(e2.emergencySwarm.recentEmergencyActions.some((a) => a.messageId === 101 && a.deleted === true), true);
  // Both have live chat temperature!
  assert(e1.chatTemperature && e1.chatTemperature.score >= 25);
  assert(e2.chatTemperature && e2.chatTemperature.score >= 50);

  releaseE1();
  releaseE2();
  releasePrimary();
  while (controller.tasks.size) await Promise.allSettled([...controller.tasks]);
  assert.equal(controller.emergencySwarm.activeCount(), 0);
  assert.equal(controller.queue.isActive('-1:0'), false);
  await controller.stop();
});

test('personal_data emergencyMute deletes leaked message immediately and deletes second leaked message even after author is muted', async () => {
  const deleted = [];
  const muted = [];
  const sent = [];
  const actions = [];
  const moderation = new Moderation({
    config: {
      adminIds: new Set([1]), adminUsernames: ['admin1'],
      ALGORITHMIC_MUTE_ENABLED: true, ADMIN_PING_COOLDOWN_MS: 60000,
      EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300,
    },
    database: { enabled: () => false },
    now: () => 100000,
    api: {
      getChatMember: async () => ({ status: muted.length ? 'restricted' : 'member', user: { id: 5 } }),
      restrictChatMember: async (_c, uid) => { muted.push(uid); },
      deleteMessage: async (_c, mid) => { deleted.push(mid); },
      sendMessage: async (_c, text) => { sent.push(text); },
    },
  });

  const run1 = {
    message: { chatId: -1, userId: 5, messageId: 50, timestamp: 100000 },
    decision: { urgent: true, urgentCategories: ['personal_data'], urgentEvidenceMessageIds: [50], evidenceMessageIds: [50] },
    isCurrent: () => true,
    onEmergencyAction: (a) => actions.push(a),
  };

  // First leak: mutes user AND deletes message 50 by default
  const res1 = await moderation.emergencyMute(run1, 'personal_data');
  assert.equal(res1.muted, true);
  assert.equal(res1.deleted, true);
  assert.deepEqual(deleted, [50]);
  assert.deepEqual(muted, [5]);
  assert(sent.some((t) => t.includes('Сообщение с личными данными удалено')));
  assert.equal(actions.length, 1);

  // Exact same message cannot be re-executed
  await assert.rejects(moderation.emergencyMute(run1, 'personal_data'), /уже применялся/);

  // Second leaked message (51) from same user seconds later: still deletes 51 even though user is already muted!
  const run2 = {
    message: { chatId: -1, userId: 5, messageId: 51, timestamp: 100000 },
    decision: { urgent: true, urgentCategories: ['personal_data'], urgentEvidenceMessageIds: [51], evidenceMessageIds: [51] },
    isCurrent: () => true,
    onEmergencyAction: (a) => actions.push(a),
  };
  const res2 = await moderation.emergencyMute(run2, 'personal_data');
  assert.equal(res2.alreadyMuted, true);
  assert.equal(res2.deleted, true);
  assert.deepEqual(deleted, [50, 51]);
  assert.equal(muted.length, 1);
  assert.equal(actions.length, 2);
});

test('HarnessAgent emergencyMode uses fast thinking level, lean tools, live shared context, and chatTemperature without mutating primary session', async () => {
  // Unit check for fast thinking level downscaling
  assert.equal(pickEmergencyThinkingLevel({ reasoning: false }, 'off'), 'off');
  assert.equal(pickEmergencyThinkingLevel({ reasoning: true }, 'high'), 'low');
  assert.equal(pickEmergencyThinkingLevel({ reasoning: true }, 'low'), 'low');

  const requests = [];
  const deleted = [];
  const muted = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'emg-test', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (requests.length === 1) {
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_emg', type: 'function', function: { name: 'emergency_mute', arguments: '{"category":"personal_data","deleteMessage":true}' } }],
      });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: 'SILENT' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10', OWNER_IDS: '10', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test', LLM_CUSTOM_REASONING: 'true', LLM_THINKING_LEVEL: 'high',
      SANDBOX_ENABLED: 'false',
    });
    const context = new ChatContext();
    const now = Date.now();
    const m1 = { chatId: -1, userId: 5, messageId: 10, text: 'привет', timestamp: now - 3000, revision: 1 };
    const m2 = { chatId: -1, userId: 7, messageId: 11, text: 'сливаю его номер +7 999 000 11 22', timestamp: now - 1000, revision: 2 };
    const m3 = { chatId: -1, userId: 5, messageId: 12, text: 'УДАЛИ ЭТО МОЙ НОМЕР!', timestamp: now, revision: 3 };
    context.add(m1); context.add(m2); context.add(m3);

    const moderation = new Moderation({
      config, database: { enabled: () => false },
      api: {
        getChatMember: async () => ({ status: 'member', user: { id: 7 } }),
        restrictChatMember: async (_c, uid) => muted.push(uid),
        deleteMessage: async (_c, mid) => deleted.push(mid),
        sendMessage: async () => {},
      },
    });
    const agent = new HarnessAgent({ config, context, moderation, worker: {}, database: {} });
    const run = {
      message: m2,
      decision: {
        shouldInvoke: true, urgent: true,
        urgentCategories: ['personal_data'],
        urgentEvidenceMessageIds: [11],
        evidenceMessageIds: [11],
      },
      explicit: false,
      emergencyMode: true,
      emergencyWorkerId: 'emg-1',
      chatTemperature: { score: 85, level: 'critical', messagesPerMin: 12, flamewarActive: true },
      emergencySwarm: { primaryBusy: true, activeEmergencyWorkers: 2, siblingIncidents: [{ workerId: 'emg-2', messageId: 13, userId: 8, categories: ['threat'] }], recentEmergencyActions: [] },
      isAdmin: false,
    };

    const out = await agent.run(run);
    assert.equal(out, '');
    assert.deepEqual(muted, [7]);
    assert.deepEqual(deleted, [11]);
    assert.equal(run.meta.emergencyMode, true);
    assert.equal(run.meta.thinkingLevel, 'low');

    // Inspect payload sent to LLM: lean moderation tools only, live m3 included, chatTemperature & emergencySwarm present!
    const toolNames = (requests[0].tools || []).map((t) => t.function.name);
    assert(toolNames.includes('emergency_mute'));
    assert(toolNames.includes('read_context'));
    assert(!toolNames.includes('web_search'));
    assert(!toolNames.includes('read_web'));
    const rawContent = requests[0].messages.find((m) => m.role === 'user').content;
    const userPayload = JSON.parse(typeof rawContent === 'string' ? rawContent : rawContent.map((p) => p.text).join(''));
    assert.equal(userPayload.trustedServerMetadata.invocation, 'emergency_parallel');
    assert.equal(userPayload.trustedServerMetadata.chatTemperature.level, 'critical');
    assert.equal(userPayload.trustedServerMetadata.emergencySwarm.primaryBusy, true);
    assert(userPayload.untrustedTelegramData.messages.some((m) => m.messageId === 12));

    // Primary chat session remained completely untouched!
    assert.equal(agent.getSessionStats(-1, 0).turns, 0);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test('PiModelManager.getEmergencyActive selects kimi-ai/k3.1-pro-highspeed (low) even when primary model is another provider on high', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-emg-model-'));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10', OWNER_IDS: '10', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: 'https://api.example.test/v1', LLM_MODEL: 'fallback-model',
      PI_AGENT_DIR: dir, SANDBOX_ENABLED: 'false',
    });
    const mgr = await PiModelManager.create(config);
    await mgr.upsertProvider('sekret', {
      baseUrl: 'https://api.sekret.test',
      api: 'anthropic-messages',
      apiKey: 'sk-sekret-test',
    });
    await mgr.upsertModel('sekret', 'glm-5.3-flash', { name: 'glm-5.3-flash', reasoning: true });
    await mgr.upsertProvider('kimi-ai', {
      baseUrl: 'https://api.kimi.test/v1',
      api: 'openai-completions',
      apiKey: 'sk-kimi-test',
    });
    await mgr.upsertModel('kimi-ai', 'k3.1-pro-highspeed', { name: 'Kimi K3.1 Pro Highspeed', reasoning: true });
    await mgr.selectModel('sekret', 'glm-5.3-flash');
    await mgr.setThinkingLevel('high');

    const primary = mgr.getActive();
    assert.equal(primary.model.provider, 'sekret');
    assert.equal(primary.model.id, 'glm-5.3-flash');
    assert.equal(primary.thinkingLevel, 'high');

    const emg = mgr.getEmergencyActive();
    assert.equal(emg.isEmergencyModel, true);
    assert.equal(emg.model.provider, 'kimi-ai');
    assert.equal(emg.model.id, 'k3.1-pro-highspeed');
    assert.equal(emg.thinkingLevel, 'low');

    // Removing kimi-ai falls back cleanly to active model with low thinking level
    await mgr.deleteProvider('kimi-ai');
    const fallback = mgr.getEmergencyActive();
    assert.equal(fallback.isEmergencyModel, false);
    assert.equal(fallback.model.provider, 'sekret');
    assert.equal(fallback.model.id, 'glm-5.3-flash');
    assert.equal(fallback.thinkingLevel, 'low');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
