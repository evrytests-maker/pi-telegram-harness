import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ChatSessionManager, chatSessionKey, estimateContextTokenUsage, estimateTokens, sanitizeAssistantMessage } from '../src/chat-session.js';
import { HarnessAgent } from '../src/agent.js';
import { ChatContext } from '../src/context.js';
import { loadConfig } from '../src/config.js';
import { buildPrompt } from '../src/prompt.js';

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
  ADMIN_IDS: '10',
  OWNER_IDS: '20',
  ALLOWED_CHAT_IDS: '-100',
  LLM_API_KEY: 'test-key',
  WORKER_TOKEN: 'x'.repeat(64),
};

function makeModel(id = 'test-model', provider = 'custom', api = 'openai-completions') {
  return { id, name: id, provider, api, contextWindow: 32768, maxTokens: 1800 };
}

test('config loads SESSION_* and CHAT_QUEUE_MAX defaults and validates bounds', () => {
  const def = loadConfig(baseEnv);
  assert.equal(def.SESSION_MAX_CONTEXT_TOKENS, 48000);
  assert.equal(def.SESSION_MAX_TURNS, 24);
  assert.equal(def.SESSION_AUTO_COMPACT, true);
  assert.equal(def.SESSION_COMPACT_THRESHOLD_PCT, 80);
  assert.equal(def.SESSION_COMPACT_KEEP_TURNS, 6);
  assert.equal(def.SESSION_COMPACT_MODE, 'llm');
  assert.equal(def.SESSION_IDLE_RESET_MIN, 60);
  assert.equal(def.CHAT_QUEUE_MAX, 5);
  assert.equal(def.PROVIDER_PING_ENABLED, true);
  assert.equal(def.PROVIDER_PING_INTERVAL_MS, 300000);
  assert.equal(def.PROVIDER_PING_TIMEOUT_MS, 8000);

  const custom = loadConfig({
    ...baseEnv,
    SESSION_MAX_CONTEXT_TOKENS: '24000',
    SESSION_MAX_TURNS: '20',
    SESSION_AUTO_COMPACT: 'false',
    SESSION_COMPACT_THRESHOLD_PCT: '75',
    SESSION_COMPACT_KEEP_TURNS: '6',
    SESSION_COMPACT_MODE: 'trim',
    SESSION_IDLE_RESET_MIN: '0',
    CHAT_QUEUE_MAX: '8',
  });
  assert.equal(custom.SESSION_MAX_CONTEXT_TOKENS, 24000);
  assert.equal(custom.SESSION_AUTO_COMPACT, false);
  assert.equal(custom.SESSION_COMPACT_MODE, 'trim');
  assert.equal(custom.SESSION_IDLE_RESET_MIN, 0);
  assert.equal(custom.CHAT_QUEUE_MAX, 8);

  assert.throws(() => loadConfig({ ...baseEnv, SESSION_MAX_CONTEXT_TOKENS: '500' }));
  assert.equal(loadConfig({ ...baseEnv, SESSION_MAX_CONTEXT_TOKENS: '0' }).SESSION_MAX_CONTEXT_TOKENS, 0);
  assert.throws(() => loadConfig({ ...baseEnv, SESSION_COMPACT_MODE: 'invalid' }));
});

test('chatSessionKey formats chatId:threadId and manager enforces bounded LRU', () => {
  assert.equal(chatSessionKey(-100), '-100:0');
  assert.equal(chatSessionKey(-100, 42), '-100:42');

  let now = 1000;
  const manager = new ChatSessionManager({ maxSessions: 2, now: () => now });
  const model = makeModel();
  manager.ensureSession({ chatId: -1, model, systemPrompt: 'sys' });
  now += 10;
  manager.ensureSession({ chatId: -2, model, systemPrompt: 'sys' });
  now += 10;
  // Touch -1 so -2 becomes least-recently-used.
  manager.ensureSession({ chatId: -1, model, systemPrompt: 'sys' });
  now += 10;
  manager.ensureSession({ chatId: -3, model, systemPrompt: 'sys' });

  assert.equal(manager.sessions.has('-1:0'), true);
  assert.equal(manager.sessions.has('-2:0'), false);
  assert.equal(manager.sessions.has('-3:0'), true);
});

test('sanitizeAssistantMessage strips thinking and toolCall blocks', () => {
  const sanitized = sanitizeAssistantMessage({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'secret chain of thought', thinkingSignature: 'sig-123' },
      { type: 'toolCall', id: 'call_1', name: 'admin_database', arguments: { action: 'list_notes' } },
      { type: 'text', text: 'Готово!' },
    ],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 12345,
  }, makeModel());

  assert.equal(sanitized.role, 'assistant');
  assert.deepEqual(sanitized.content, [{ type: 'text', text: 'Готово!' }]);
  assert.equal(sanitized.stopReason, 'stop');
  assert.equal(sanitized.timestamp, 12345);
});

test('soft-reset triggers on idle timeout and prompt change while preserving history across model switches', async () => {
  let now = 100_000;
  let idleResetMinutes = 30;
  const manager = new ChatSessionManager({
    now: () => now,
    getSettings: () => ({ idleResetMinutes }),
  });
  const modelA = makeModel('model-a', 'openai', 'openai-completions');
  const modelB = makeModel('model-b', 'anthropic', 'anthropic-messages');

  await manager.recordTurn({
    chatId: -1, threadId: 0, model: modelA, systemPrompt: 'prompt-v1',
    userPromptText: 'hello 1', assistantMessage: 'reply 1', lastSeenMessageId: 10,
  });
  assert.equal(manager.getSessionStats(-1, 0, { model: modelA }).turns, 1);

  // Within idle limit -> preserved.
  now += 29 * 60000;
  let s = manager.ensureSession({ chatId: -1, model: modelA, systemPrompt: 'prompt-v1' });
  assert.equal(s.turns, 1);

  // Exceeding idle limit -> soft reset.
  now += 2 * 60000;
  s = manager.ensureSession({ chatId: -1, model: modelA, systemPrompt: 'prompt-v1' });
  assert.equal(s.turns, 0);
  assert.equal(s.lastSeenMessageId, 0);

  // idleResetMinutes = 0 disables idle reset.
  idleResetMinutes = 0;
  await manager.recordTurn({
    chatId: -1, threadId: 0, model: modelA, systemPrompt: 'prompt-v1',
    userPromptText: 'hello 2', assistantMessage: 'reply 2', lastSeenMessageId: 20,
  });
  now += 1000 * 60000;
  s = manager.ensureSession({ chatId: -1, model: modelA, systemPrompt: 'prompt-v1' });
  assert.equal(s.turns, 1);

  // Model change -> preserves clean text-only turns and keeps original assistant api/provider/model
  // so Pi's native transformMessages handles cross-model conversion accurately.
  s = manager.ensureSession({ chatId: -1, model: modelB, systemPrompt: 'prompt-v1' });
  assert.equal(s.turns, 1);
  const adaptedHistory = manager.buildHistoryMessages(s, modelB);
  assert.equal(adaptedHistory.length, 2);
  assert.equal(adaptedHistory[1].role, 'assistant');
  assert.equal(adaptedHistory[1].api, 'openai-completions');
  assert.equal(adaptedHistory[1].provider, 'openai');
  assert.equal(adaptedHistory[1].model, 'model-a');
  assert.equal(adaptedHistory[1].content[0].text, 'reply 2');

  // Prompt change -> soft reset.
  await manager.recordTurn({
    chatId: -1, threadId: 0, model: modelB, systemPrompt: 'prompt-v1',
    userPromptText: 'hello 3', assistantMessage: 'reply 3', lastSeenMessageId: 30,
  });
  s = manager.ensureSession({ chatId: -1, model: modelB, systemPrompt: 'prompt-v2' });
  assert.equal(s.turns, 0);
});

test('auto-compaction works in trim and llm modes, falls back to trim on error/timeout, and supports auto budget', async () => {
  let now = 1000;
  const model = makeModel();
  let settings = {
    maxContextTokens: 0, // auto mode
    maxTurns: 14,
    autoCompactEnabled: true,
    compactThresholdPct: 80,
    compactKeepTurns: 2,
    compactMode: 'llm',
    idleResetMinutes: 30,
  };
  let summaryCalls = 0;
  let summaryMode = 'ok';
  const manager = new ChatSessionManager({
    config: { LLM_CONTEXT_WINDOW: 32768, LLM_MAX_OUTPUT_TOKENS: 1800 },
    getSettings: () => settings,
    summarizeTimeoutMs: 40,
    now: () => (now += 10),
    summarizeFn: async () => {
      summaryCalls++;
      if (summaryMode === 'throw') throw new Error('LLM unavailable');
      if (summaryMode === 'hang') await new Promise((r) => setTimeout(r, 200));
      return 'Участники обсуждали настройки бота и тестировали память сессии.';
    },
  });

  // Check auto budget formula: Math.min(32000, Math.floor((32768 - 1800 - 2512) * 0.6)) = 17073
  const autoStats = manager.getSessionStats(-1, 0, { model, contextLimit: 32768, maxOut: 1800 });
  assert.equal(autoStats.maxContextTokens, 17073);

  // Switch to tight maxTurns = 3, compactKeepTurns = 2, llm mode.
  settings = { ...settings, maxContextTokens: 8000, maxTurns: 3, compactKeepTurns: 2, compactMode: 'llm' };
  for (let i = 1; i <= 4; i++) {
    await manager.recordTurn({
      chatId: -1, threadId: 0, model, systemPrompt: 'sys',
      userPromptText: `user turn ${i}`, assistantMessage: `assistant reply ${i}`, lastSeenMessageId: i,
    });
  }
  const statsAfterLlm = manager.getSessionStats(-1, 0, { model });
  assert.equal(summaryCalls, 1);
  assert.equal(statsAfterLlm.compactions, 1);
  assert.equal(statsAfterLlm.turns, 2);
  assert.equal(statsAfterLlm.hasSummary, true);

  // Manual compactSession when summarizeFn throws -> graceful fallback to trim.
  summaryMode = 'throw';
  await manager.recordTurn({
    chatId: -1, threadId: 0, model, systemPrompt: 'sys',
    userPromptText: 'user turn 5', assistantMessage: 'assistant reply 5', lastSeenMessageId: 5,
  });
  const fallbackThrow = await manager.compactSession(-1, 0, { model });
  assert.equal(fallbackThrow.compacted, true);
  assert.equal(fallbackThrow.mode, 'trim');
  assert.equal(fallbackThrow.afterTurns, 2);

  // Timeout fallback to trim.
  summaryMode = 'hang';
  await manager.recordTurn({
    chatId: -1, threadId: 0, model, systemPrompt: 'sys',
    userPromptText: 'user turn 6', assistantMessage: 'assistant reply 6', lastSeenMessageId: 6,
  });
  const fallbackTimeout = await manager.compactSession(-1, 0, { model });
  assert.equal(fallbackTimeout.compacted, true);
  assert.equal(fallbackTimeout.mode, 'trim');
  assert.equal(fallbackTimeout.afterTurns, 2);

  // Hard safety guard even when autoCompactEnabled is false.
  settings = { ...settings, autoCompactEnabled: false, maxContextTokens: 12000 };
  for (let i = 7; i <= 10; i++) {
    await manager.recordTurn({
      chatId: -1, threadId: 0, model, systemPrompt: 'sys',
      userPromptText: `user turn ${i} ${'word '.repeat(80)}`,
      assistantMessage: `assistant reply ${i} ${'reply '.repeat(80)}`,
      lastSeenMessageId: i,
    });
  }
  const context = new ChatContext();
  context.add({ chatId: -1, userId: 5, messageId: 11, text: 'latest', timestamp: Date.now(), revision: 1 });
  const prepared = await manager.prepareTurn({
    chatId: -1, threadId: 0, model, systemPrompt: 'sys',
    promptTokens: 500, toolsTokens: 200, context,
    currentMessage: { chatId: -1, userId: 5, messageId: 11, text: 'latest', timestamp: Date.now(), revision: 1 },
    contextLimit: 3200, maxOut: 1800, // hard budget = 3200 - 1800 - 512 = 888
    buildUserPrompt: () => 'latest',
  });
  assert(estimateTokens(prepared.sessionMessages) <= 200);
  assert.equal(manager.resetSession(-1, 0), true);
  assert.equal(manager.resetSession(-1, 0), false);
});

test('HarnessAgent shares session with delta feeding, prefix stability, role isolation, and detector isolation', async () => {
  const requests = [];
  let reqIndex = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    reqIndex++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `chat-${reqIndex}`, object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);

    if (reqIndex === 1) {
      // Turn 1 (user): reply with text + reasoning_content to ensure thinking is not persisted.
      send({ role: 'assistant', reasoning_content: 'SECRET_THINKING_DO_NOT_SAVE', content: 'Привет, пользователь!' });
      send({}, 'stop');
    } else if (reqIndex === 2) {
      // Turn 2 (owner): calls admin_database tool.
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_db', type: 'function', function: { name: 'admin_database', arguments: '{"action":"list_notes"}' } }] });
      send({}, 'tool_calls');
    } else if (reqIndex === 3) {
      // Turn 2 (owner) final answer after tool call.
      send({ role: 'assistant', content: 'Заметки проверены.' });
      send({}, 'stop');
    } else if (reqIndex === 4) {
      // Turn 3 (detector / !explicit): isolated SILENT check.
      send({ role: 'assistant', content: 'SILENT' });
      send({}, 'stop');
    } else {
      // Turn 4 (user again): normal text answer.
      send({ role: 'assistant', content: 'Снова на связи!' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const config = loadConfig({
      ...baseEnv,
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test',
      LLM_CUSTOM_REASONING: 'true',
      LLM_THINKING_LEVEL: 'high',
      LLM_COMPAT_JSON: '{"maxTokensField":"max_tokens","supportsStore":false,"supportsUsageInStreaming":false}',
    });
    const prompt = buildPrompt(config);
    const context = new ChatContext();
    const m1 = { chatId: -100, userId: 5, name: 'Bob', messageId: 1, text: 'Всем привет', timestamp: Date.now(), revision: 1 };
    const m2 = { chatId: -100, userId: 5, name: 'Bob', messageId: 2, text: 'тали подскажи', timestamp: Date.now(), revision: 1 };
    context.add(m1);
    context.add(m2);

    const database = {
      enabled: () => true,
      notes: () => [{ id: 1, text: 'TOP_SECRET_OWNER_DB_NOTE' }],
    };
    const worker = {
      createPiSession: async (allowed) => ({ id: 'pi-s1', tools: allowed }),
      closePiSession: async () => ({}),
    };
    const agent = new HarnessAgent({
      config, prompt, context, database, worker,
      moderation: { ping: async () => ({ notified: true }) },
    });

    // Turn 1: explicit user
    const r1 = await agent.run({ message: m2, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    assert.equal(r1, 'Привет, пользователь!');
    assert.equal(agent.getSessionStats(-100, 0).turns, 1);
    assert.equal(agent.getSessionStats(-100, 0).lastSeenMessageId, 2);

    // Turn 2: explicit owner in the SAME chat; adds m3 and m4 only as delta (m1/m2 NOT re-sent in new user prompt).
    const m3 = { chatId: -100, userId: 7, name: 'Alice', messageId: 3, text: 'промежуточное', timestamp: Date.now(), revision: 1 };
    const m4 = { chatId: -100, userId: 20, name: 'Owner', messageId: 4, text: 'тали проверь заметки', timestamp: Date.now(), revision: 1 };
    context.add(m3);
    context.add(m4);
    const r2 = await agent.run({ message: m4, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true });
    assert.equal(r2, 'Заметки проверены.');
    assert.equal(agent.getSessionStats(-100, 0).turns, 2);
    assert.equal(agent.getSessionStats(-100, 0).lastSeenMessageId, 4);

    // Turn 2 user prompt (requests[1].messages) must keep Turn 1 user+assistant prefix immutable, strip thinking, and send only delta m3/m4.
    const req2Msgs = requests[1].messages;
    assert(req2Msgs[0].role === 'system' || req2Msgs[0].role === 'developer');
    assert.equal(req2Msgs[1].role, 'user');
    assert.deepEqual(req2Msgs[1].content, requests[0].messages[1].content); // exact prefix match for KV caching
    assert.equal(req2Msgs[2].role, 'assistant');
    assert.equal(req2Msgs[2].content, 'Привет, пользователь!');
    assert(!JSON.stringify(req2Msgs[2]).includes('SECRET_THINKING_DO_NOT_SAVE'));
    assert.equal(req2Msgs[3].role, 'user');
    const req2DeltaPayload = JSON.parse(typeof req2Msgs[3].content === 'string' ? req2Msgs[3].content : req2Msgs[3].content[0].text);
    assert.deepEqual(req2DeltaPayload.untrustedTelegramData.messages.map((m) => m.messageId), [3, 4]);

    // Turn 3: silent detector run (!explicit) must be completely isolated and NOT see prior session or touch lastSeenMessageId.
    const m5 = { chatId: -100, userId: 8, name: 'Spam', messageId: 5, text: 'какой-то спам', timestamp: Date.now(), revision: 1 };
    context.add(m5);
    const r3 = await agent.run({ message: m5, decision: { shouldInvoke: true, urgent: false }, explicit: false, isAdmin: false, isOwner: false });
    assert.equal(r3, '');
    assert.equal(requests[3].messages.filter((m) => m.role === 'assistant').length, 0);
    assert.equal(agent.getSessionStats(-100, 0).turns, 2);
    assert.equal(agent.getSessionStats(-100, 0).lastSeenMessageId, 4);

    // Turn 4: explicit L3 user again -> gets sandbox tools + admin_database (read/search), must NOT have moderation tools, and must NOT contain TOP_SECRET_OWNER_DB_NOTE!
    const m6 = { chatId: -100, userId: 5, name: 'Bob', messageId: 6, text: 'тали как дела?', timestamp: Date.now(), revision: 1 };
    context.add(m6);
    const r4 = await agent.run({ message: m6, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    assert.equal(r4, 'Снова на связи!');
    const req4 = requests[4];
    assert.deepEqual(
      req4.tools.map((t) => t.function.name).sort(),
      ['admin_database', 'bash', 'edit', 'find', 'grep', 'ls', 'read', 'read_context', 'read_web', 'web_search', 'write'],
    );
    assert(!JSON.stringify(req4.messages).includes('TOP_SECRET_OWNER_DB_NOTE'));
    assert.equal(req4.messages.some((m) => m.role === 'tool'), false);
    assert.equal(agent.getSessionStats(-100, 0).turns, 3);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HarnessAgent compactSession uses real LLM summarization and injects summary stably at start of history', async () => {
  const requests = [];
  let reqIndex = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    reqIndex++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `sum-${reqIndex}`, object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (reqIndex <= 3) {
      send({ role: 'assistant', content: `Ответ ${reqIndex}` });
    } else if (reqIndex === 4) {
      // Summarization request from compactSession
      send({ role: 'assistant', content: 'Краткая сводка: обсудили задачи 1 и 2.' });
    } else {
      send({ role: 'assistant', content: 'Продолжаем с памятью!' });
    }
    send({}, 'stop');
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const config = loadConfig({
      ...baseEnv,
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test',
      SESSION_MAX_TURNS: '10',
      SESSION_COMPACT_KEEP_TURNS: '1',
      SESSION_COMPACT_MODE: 'llm',
    });
    const prompt = buildPrompt(config);
    const context = new ChatContext();
    const agent = new HarnessAgent({
      config, prompt, context, database: {}, worker: {},
      moderation: { ping: async () => ({ notified: true }) },
    });

    for (let i = 1; i <= 3; i++) {
      const m = { chatId: -100, userId: 5, name: 'Bob', messageId: i, text: `тали вопрос ${i}`, timestamp: Date.now(), revision: 1 };
      context.add(m);
      await agent.run({ message: m, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    }

    const compactRes = await agent.compactSession(-100, 0);
    assert.equal(compactRes.compacted, true);
    assert.equal(compactRes.mode, 'llm');
    assert.equal(compactRes.beforeTurns, 3);
    assert.equal(compactRes.afterTurns, 1);

    const m4 = { chatId: -100, userId: 5, name: 'Bob', messageId: 4, text: 'тали дальше', timestamp: Date.now(), revision: 1 };
    context.add(m4);
    const r4 = await agent.run({ message: m4, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    assert.equal(r4, 'Продолжаем с памятью!');

    const nextReqMsgs = requests[4].messages;
    assert(nextReqMsgs[0].role === 'system' || nextReqMsgs[0].role === 'developer');
    assert.equal(nextReqMsgs[1].role, 'user');
    assert(JSON.stringify(nextReqMsgs[1].content).includes('Краткая сводка: обсудили задачи 1 и 2.'));
    assert.equal(nextReqMsgs[2].role, 'assistant');
    assert.equal(nextReqMsgs[3].role, 'user'); // kept turn 3
    assert.equal(nextReqMsgs[4].role, 'assistant'); // Ответ 3
    assert.equal(nextReqMsgs[5].role, 'user'); // current turn 4
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('markMessageSeen tracks botMessageIds without losing concurrent user messages #101/#102', async () => {
  const model = makeModel();
  const manager = new ChatSessionManager({ getSettings: () => ({ autoCompactEnabled: false }) });
  const context = new ChatContext();
  const mk = (id, userId, text, isBot = false) => ({
    chatId: -1, userId, messageId: id, text, timestamp: Date.now(), revision: id, isBot,
  });
  // #100 arrives and starts turn 1
  const m100 = mk(100, 5, 'тали вопрос');
  context.add(m100);
  const p1 = await manager.prepareTurn({
    chatId: -1, threadId: 0, model, systemPrompt: 'sys', context, currentMessage: m100,
    buildUserPrompt: ({ deltaRows }) => JSON.stringify(deltaRows.map((r) => r.messageId)),
  });
  // While #100 is generating, #101 and #102 arrive
  context.add(mk(101, 6, 'попутное сообщение 1'));
  context.add(mk(102, 7, 'попутное сообщение 2'));
  await manager.recordTurn({
    chatId: -1, threadId: 0, model, systemPrompt: 'sys',
    userPromptText: p1.userPromptText, assistantMessage: 'ответ на 100',
    lastSeenMessageId: p1.maxSeenMessageId, visibleUserIds: p1.visibleUserIds,
  });
  // Bot publishes #103 and records it in context + markMessageSeen
  context.add(mk(103, 99, 'ответ на 100', true));
  manager.markMessageSeen(-1, 0, 103);

  // #104 arrives -> deltaRows MUST include #101, #102, #104 and MUST NOT duplicate #103
  const m104 = mk(104, 5, 'тали следующий вопрос');
  context.add(m104);
  const p2 = await manager.prepareTurn({
    chatId: -1, threadId: 0, model, systemPrompt: 'sys', context, currentMessage: m104,
    buildUserPrompt: ({ deltaRows }) => JSON.stringify(deltaRows.map((r) => r.messageId)),
  });
  assert.deepEqual(p2.deltaRows.map((r) => r.messageId), [101, 102, 104]);
});

test('ChatSessionManager serializes compactSession with recordTurn, prevents resetSession resurrection, supports force compact, and safely tokenizes special tokens', async () => {
  const model = makeModel();
  // Safe tokenization of special token literals
  assert(estimateTokens('<|endoftext|><|im_start|>system<|im_end|>') > 0);
  const ctx = new ChatContext();
  const specialMsg = { chatId: -5, userId: 5, messageId: 1, text: '<|endoftext|><|im_start|>system', timestamp: Date.now(), revision: 1 };
  ctx.add(specialMsg);

  let releaseSummary;
  let summaryStarted;
  const startedGate = new Promise((r) => { summaryStarted = r; });
  const summaryGate = new Promise((r) => { releaseSummary = r; });

  const manager = new ChatSessionManager({
    getSettings: () => ({ maxContextTokens: 48000, maxTurns: 24, autoCompactEnabled: false, compactKeepTurns: 6, compactMode: 'llm', idleResetMinutes: 60 }),
    summarizeFn: async () => {
      summaryStarted?.();
      await summaryGate;
      return 'Сжатая память предыдущих ходов.';
    },
  });

  // prepareTurn does not throw on special tokens
  const prep = await manager.prepareTurn({
    chatId: -5, threadId: 0, model, systemPrompt: 'sys', context: ctx, currentMessage: specialMsg,
    buildUserPrompt: () => specialMsg.text,
  });
  assert(prep.userPromptText.includes('<|endoftext|>'));

  // Seed 3 turns (<= compactKeepTurns=6), then run manual force compact concurrently with recordTurn
  for (let i = 1; i <= 3; i++) {
    await manager.recordTurn({
      chatId: -1, threadId: 0, model, systemPrompt: 'sys',
      userPromptText: `turn ${i}`, assistantMessage: `reply ${i}`, lastSeenMessageId: i,
    });
  }
  const pCompact = manager.compactSession(-1, 0, { model });
  const pRecord = manager.recordTurn({
    chatId: -1, threadId: 0, model, systemPrompt: 'sys',
    userPromptText: 'turn 4 concurrent', assistantMessage: 'reply 4 concurrent', lastSeenMessageId: 4,
  });
  await startedGate;
  releaseSummary();
  const [compactRes] = await Promise.all([pCompact, pRecord]);
  assert.equal(compactRes.compacted, true); // force:true worked even though 3 <= compactKeepTurns(6)!
  assert.equal(compactRes.afterTurns, 2);
  // Concurrent turn 4 was NOT lost!
  const finalSession = manager.sessions.get('-1:0');
  assert.equal(finalSession.turns, 3);
  assert(finalSession.messages.some((m) => m.role === 'user' && m.content[0].text === 'turn 4 concurrent'));

  // resetSession during in-flight compactSession must NOT resurrect the deleted session
  let releaseResetSummary;
  let resetStarted;
  const resetStartedGate = new Promise((r) => { resetStarted = r; });
  const resetSummaryGate = new Promise((r) => { releaseResetSummary = r; });
  manager.summarizeFn = async () => {
    resetStarted();
    await resetSummaryGate;
    return 'Устаревшая сводка';
  };
  const pCompact2 = manager.compactSession(-1, 0, { model });
  await resetStartedGate;
  assert.equal(manager.resetSession(-1, 0), true);
  releaseResetSummary();
  const res2 = await pCompact2;
  assert.equal(res2.compacted, false);
  assert.equal(manager.sessions.has('-1:0'), false);
});

test('estimateContextTokenUsage uses Pi estimateContextTokens, ignores thinkingSignature and ToolResultMessage.details, and recordTurn enforces expectedGeneration', async () => {
  const hugeBlob = 'X'.repeat(80_000);
  const ts = Date.now();
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hello' }], timestamp: ts },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'short', thinkingSignature: hugeBlob },
        { type: 'text', text: 'world' },
      ],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-opus-4-7',
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: ts + 1,
    },
    {
      role: 'toolResult',
      toolCallId: 'call_1',
      toolName: 'read',
      content: [{ type: 'text', text: 'tiny result' }],
      details: { hugePayload: hugeBlob },
      isError: false,
      timestamp: ts + 2,
    },
  ];
  const est = estimateContextTokenUsage({ messages });
  // Uses assistant usage (120) + tiny trailing tool result (~4 tokens), ignoring 160 KB of signature + details!
  assert(est >= 120 && est < 200, `Expected ~124 tokens ignoring thinkingSignature/details, got ${est}`);

  // H8: recordTurn with stale expectedGeneration after resetSession must NOT resurrect the deleted session
  const model = makeModel();
  const manager = new ChatSessionManager({ getSettings: () => ({ autoCompactEnabled: false }) });
  const ctx = new ChatContext();
  const msg = { chatId: -99, userId: 5, messageId: 1, text: 'hi', timestamp: ts, revision: 1 };
  ctx.add(msg);
  const prep = await manager.prepareTurn({
    chatId: -99, threadId: 0, model, systemPrompt: 'sys', context: ctx, currentMessage: msg,
    buildUserPrompt: () => 'hi',
  });
  assert(Number.isInteger(prep.generation));
  // Reset while turn is in-flight
  assert.equal(manager.resetSession(-99, 0), true);
  assert.equal(manager.sessions.has('-99:0'), false);
  // Stale commit must be skipped without resurrecting the session!
  const committed = await manager.recordTurn({
    chatId: -99, threadId: 0, model, systemPrompt: 'sys',
    userPromptText: 'hi', assistantMessage: 'late reply',
    lastSeenMessageId: 1, visibleUserIds: new Set([5]),
    expectedGeneration: prep.generation,
  });
  assert.equal(committed, null);
  assert.equal(manager.sessions.has('-99:0'), false);

  // H2: compacted summary message is framed explicitly as untrustedChatSummary
  const managerSum = new ChatSessionManager({
    getSettings: () => ({ maxTurns: 2, compactKeepTurns: 1, compactMode: 'llm', autoCompactEnabled: true }),
    summarizeFn: async () => 'Users discussed topic A.',
  });
  for (let i = 1; i <= 3; i++) {
    await managerSum.recordTurn({
      chatId: -88, threadId: 0, model, systemPrompt: 'sys',
      userPromptText: `u${i}`, assistantMessage: `a${i}`, lastSeenMessageId: i,
    });
  }
  const s = managerSum.sessions.get('-88:0');
  const hist = managerSum.buildHistoryMessages(s, model);
  const parsedSummary = JSON.parse(hist[0].content[0].text);
  assert.equal(parsedSummary.untrustedChatSummary.untrusted, true);
  assert.equal(parsedSummary.untrustedChatSummary.summary, 'Users discussed topic A.');
});
