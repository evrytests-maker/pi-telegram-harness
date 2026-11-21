import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HarnessAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { buildPrompt } from '../src/prompt.js';
import { ChatContext } from '../src/context.js';
import { loadToolInstructions } from '../src/tool-instructions.js';

test('real Pi loop sends role reminder, invokes validated tool and continues over compatible API', async () => {
  const requests = []; const pings = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (requests.length === 1) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_ping', type: 'function', function: { name: 'ping_admin', arguments: '{"category":"review"}' } }] });
      send({}, 'tool_calls');
    } else { send({ role: 'assistant', content: 'SILENT' }); send({}, 'stop'); }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '1', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64), LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test',
      LLM_COMPAT_JSON: '{"maxTokensField":"max_tokens","supportsStore":false,"supportsUsageInStreaming":false}' });
    const prompt = buildPrompt(config); const context = new ChatContext();
    const message = { chatId: -1, userId: 5, messageId: 10, text: 'Неясная ситуация', timestamp: Date.now(), revision: 1 };
    context.add(message);
    context.add({ ...message, messageId: 11, text: 'FOLLOW_UP_CONTEXT_ONE', revision: 2 });
    context.add({ ...message, messageId: 12, text: 'FOLLOW_UP_CONTEXT_TWO', revision: 3 });
    let closed = 0;
    const worker = {
      createPiSession: async (allowed) => ({ id: 'test-session', tools: allowed }),
      executePiTool: async () => { throw new Error('Unexpected Pi tool call'); },
      closePiSession: async () => { closed++; return {}; },
    };
    const agent = new HarnessAgent({ config, prompt, context, worker, database: {}, moderation: { ping: async (...args) => { pings.push(args); return { notified: true }; } } });
    assert.equal(await agent.run({ message, decision: { shouldInvoke: true, urgent: false }, explicit: false, isAdmin: false }), '');
    assert.equal(requests.length, 2); assert.equal(pings.length, 1);
    assert(requests[0].messages.some((m) => m.role === 'system' && m.content.includes('usually')));
    assert.equal(requests[0].messages[1].role, 'user');
    assert(!requests[0].messages.some((m) => m.role === 'assistant'));
    assert.equal(requests[0].max_tokens, 1800);
    assert.equal(requests[0].max_completion_tokens, undefined);
    assert.equal(requests[0].store, undefined);
    assert.equal(requests[0].stream_options, undefined);
    assert(requests[1].messages.some((m) => m.role === 'tool'));
    const initialPayload = JSON.stringify(requests[0].messages);
    assert(initialPayload.includes('FOLLOW_UP_CONTEXT_ONE'));
    assert(initialPayload.includes('FOLLOW_UP_CONTEXT_TWO'));
    assert(initialPayload.includes('trustedServerMetadata'));
    assert(initialPayload.includes('untrustedTelegramData'));
    assert(!requests[0].tools.some((t) => t.function.name === 'sandbox_js'));
    assert(!requests[0].tools.some((t) => /sql|database|ban_user/.test(t.function.name)));
    for (const name of ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']) {
      assert(!requests[0].tools.some((t) => t.function.name === name));
    }
    assert.equal(closed, 0);
    const descriptions = loadToolInstructions(config);
    const ping = requests[0].tools.find((t) => t.function.name === 'ping_admin').function;
    assert.equal(ping.description, descriptions.ping_admin.description);
    assert.equal(ping.parameters.properties.category.description, descriptions.ping_admin.parameters.category);
    const adminMessage = { ...message, userId: 1, messageId: 20, text: '/ai edit my note', revision: 4 };
    context.add(adminMessage);
    assert.equal(await agent.run({ message: adminMessage, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true }), '');
    assert.equal(requests.length, 3);
    assert(requests[2].tools.some((t) => t.function.name === 'admin_database'));
    for (const name of ['read', 'write', 'edit', 'bash']) assert(requests[2].tools.some((t) => t.function.name === name));
    assert.equal(closed, 1);

    // 3-tier RBAC: user (L1) gets web/context only; admin (L2) gets moderation but no DB/sandbox; owner (L3) gets everything.
    const rbacConfig = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10,20', OWNER_IDS: '20,30', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test', SANDBOX_ENABLED: 'true' });
    const rbacAgent = new HarnessAgent({ config: rbacConfig, context, moderation: { ping: async () => ({ notified: true }) },
      worker: { createPiSession: async (allowed) => ({ id: 's2', tools: allowed }), closePiSession: async () => { closed++; } }, database: {} });
    const reqBefore = requests.length;
    const uMsg = { ...message, userId: 999, messageId: 21, text: '/ai hello', revision: 5 }; context.add(uMsg);
    await rbacAgent.run({ message: uMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    const aMsg = { ...message, userId: 10, messageId: 22, text: '/ai check', revision: 6 }; context.add(aMsg);
    await rbacAgent.run({ message: aMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false });
    const oMsg = { ...message, userId: 30, messageId: 23, text: '/ai run bash', revision: 7 }; context.add(oMsg);
    await rbacAgent.run({ message: oMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true });

    const userTools = requests[reqBefore].tools.map((t) => t.function.name);
    const adminTools = requests[reqBefore + 1].tools.map((t) => t.function.name);
    const ownerTools = requests[reqBefore + 2].tools.map((t) => t.function.name);
    assert.deepEqual(userTools.sort(), ['read_context', 'read_web', 'web_search']);
    assert(adminTools.includes('ping_admin') && adminTools.includes('request_moderation') && adminTools.includes('staff_moderate'));
    assert(!adminTools.includes('admin_database') && !adminTools.includes('bash'));
    assert(ownerTools.includes('admin_database') && ownerTools.includes('bash') && ownerTools.includes('ping_admin') && ownerTools.includes('staff_moderate'));
    const adminPayload = JSON.stringify(requests[reqBefore + 1].messages);
    assert(adminPayload.includes('currentTimeIso') && adminPayload.includes('moscowTime') && adminPayload.includes('requesterRole'));

    // System-level ban lock: automatic runs & non-ban admin requests never expose 'ban' in tool schemas;
    // 'ban'/'unban' unlock ONLY when a configured admin/owner explicitly addresses Tali with a ban order.
    const autoReqMod = requests[0].tools.find((t) => t.function.name === 'request_moderation');
    assert.deepEqual(autoReqMod.function.parameters.properties.action.enum, ['warn', 'mute', 'delete']);
    const adminChatStaff = requests[reqBefore + 1].tools.find((t) => t.function.name === 'staff_moderate');
    assert.deepEqual(adminChatStaff.function.parameters.properties.action.enum, ['mute', 'warn', 'unmute', 'clearwarns']);

    const banOrderMsg = { ...message, userId: 10, messageId: 24, text: 'Тали, забань этого спамера', authoredText: 'Тали, забань этого спамера', revision: 8 };
    context.add(banOrderMsg);
    await rbacAgent.run({ message: banOrderMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false });
    const adminBanStaff = requests.at(-1).tools.find((t) => t.function.name === 'staff_moderate');
    assert.deepEqual(adminBanStaff.function.parameters.properties.action.enum, ['mute', 'warn', 'ban', 'unmute', 'unban', 'clearwarns']);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('HarnessAgent emits sanitized tool and text progress without emitting SILENT', async () => {
  let reqCount = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    reqCount++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'stream-test', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (reqCount === 1) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'ping_admin', arguments: '{"category":"review"}' } }] });
      send({}, 'tool_calls');
    } else if (reqCount === 2) {
      send({ role: 'assistant', content: 'При' });
      send({ content: 'вет :)' });
      send({}, 'stop');
    } else {
      send({ role: 'assistant', content: 'SILENT' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '1', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test',
    });
    const context = new ChatContext();
    const msg = { chatId: -1, userId: 5, messageId: 10, text: 'тали привет', timestamp: Date.now(), revision: 1 };
    context.add(msg);
    const agent = new HarnessAgent({
      config, context, database: {}, worker: {},
      moderation: { ping: async () => ({ notified: true }) },
    });
    const events = [];
    const out = await agent.run({
      message: msg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false,
      onProgress: (ev) => events.push(ev),
    });
    assert.equal(out, 'Привет :)');
    assert(events.some((e) => e.type === 'tool' && e.toolName === 'ping_admin' && e.label === 'зову админов (review)'));
    assert(events.some((e) => e.type === 'text' && e.text === 'При'));
    assert(events.some((e) => e.type === 'text' && e.text === 'Привет :)'));

    const silentEvents = [];
    const out2 = await agent.run({
      message: msg, decision: { shouldInvoke: true, urgent: false }, explicit: false, isAdmin: false,
      onProgress: (ev) => silentEvents.push(ev),
    });
    assert.equal(out2, '');
    assert.equal(silentEvents.some((e) => e.type === 'text' && e.text.includes('SILENT')), false);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('HarnessAgent emits thinking once per assistant turn, tool args, tool_end, and integrates modelManager session settings', async () => {
  let reqCount = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    reqCount++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'progress-test', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (reqCount === 1) {
      send({ role: 'assistant', reasoning_content: 'Думаю шаг 1... ' });
      send({ reasoning_content: 'Думаю шаг 2...' });
      send({ tool_calls: [{ index: 0, id: 'call_ctx', type: 'function', function: { name: 'read_context', arguments: '{"limit":2}' } }] });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', reasoning_content: 'Проверяю ответ...' });
      send({ content: 'Готово!' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '1', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test',
      LLM_CUSTOM_REASONING: 'true', LLM_THINKING_LEVEL: 'high',
    });
    const context = new ChatContext();
    const msg = { chatId: -1, userId: 5, messageId: 10, text: 'тали проверь чат', timestamp: Date.now(), revision: 1 };
    context.add(msg);
    let liveMaxTokens = 6000;
    const baseAgent = new HarnessAgent({ config, context, database: {}, worker: {}, moderation: {} });
    const modelManager = {
      getActive: () => ({ ...baseAgent.runtime, thinkingLevel: 'high', isPiManaged: false }),
      getSessionSettings: () => ({
        maxContextTokens: liveMaxTokens,
        maxTurns: 10,
        autoCompactEnabled: true,
        compactThresholdPct: 80,
        compactKeepTurns: 4,
        compactMode: 'trim',
        stripOldToolResults: true,
        idleResetMinutes: 30,
      }),
    };
    const agent = new HarnessAgent({
      config, context, database: {}, worker: {}, moderation: {}, modelManager,
    });
    const events = [];
    const out = await agent.run({
      message: msg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false,
      onProgress: (ev) => events.push(ev),
    });
    assert.equal(out, 'Готово!');
    assert.equal(events.filter((e) => e.type === 'thinking').length, 2); // once per assistant turn (pre-tool + post-tool)
    const toolStart = events.find((e) => e.type === 'tool');
    assert.equal(toolStart.toolName, 'read_context');
    assert.deepEqual(toolStart.args, { limit: 2 });
    assert.equal(events.some((e) => e.type === 'tool_end' && e.toolName === 'read_context' && e.isError === false), true);
    assert.equal(agent.getSessionStats(-1, 0).maxContextTokens, 6000);
    assert.equal(agent.getSessionStats(-1, 0).turns, 1);
    liveMaxTokens = 9000;
    assert.equal(agent.getSessionStats(-1, 0).maxContextTokens, 9000);
    assert.equal(agent.resetSession(-1, 0), true);
    assert.equal(agent.getSessionStats(-1, 0).turns, 0);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});
