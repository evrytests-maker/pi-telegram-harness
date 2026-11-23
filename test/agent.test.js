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
    // Lazy Pi session: no Pi tool was called, so no worker session was created or needs closing.
    assert.equal(closed, 0);
    await agent.close();
    assert.equal(closed, 0);

    // 3-tier RBAC (L4 removed; everyone gets isolated sandbox container access):
    // L3 (all participants): web/context + sandbox tools (bash/files), no moderation/DB;
    // L2 (admin + trusted ADMIN_SENDER_CHAT_IDS): + moderation + admin_database + sandbox;
    // L1 (owner): full control including admin_database.
    const rbacConfig = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10,20', OWNER_IDS: '20,30', SANDBOX_IDS: '40',
      ADMIN_SENDER_CHAT_IDS: '-1002725067700,-1002783916744', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test', SANDBOX_ENABLED: 'true' });
    const rbacAgent = new HarnessAgent({ config: rbacConfig, context, moderation: { ping: async () => ({ notified: true }) },
      worker: { createPiSession: async (allowed) => ({ id: 's2', tools: allowed }), closePiSession: async () => { closed++; } }, database: {} });
    const reqBefore = requests.length;
    const uMsg = { ...message, userId: 999, messageId: 21, text: '/ai hello', revision: 5 }; context.add(uMsg);
    await rbacAgent.run({ message: uMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    const sMsg = { ...message, userId: 40, messageId: 211, text: '/ai run script', revision: 51 }; context.add(sMsg);
    await rbacAgent.run({ message: sMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false, hasSandbox: true });
    const aMsg = { ...message, userId: 10, messageId: 22, text: '/ai check', revision: 6 }; context.add(aMsg);
    await rbacAgent.run({ message: aMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false, hasSandbox: true });
    const oMsg = { ...message, userId: 30, messageId: 23, text: '/ai run bash', revision: 7 }; context.add(oMsg);
    await rbacAgent.run({ message: oMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true, hasSandbox: true });
    const chMsg = { ...message, userId: 136817688, anonymous: true, senderChatId: -1002783916744, isTrustedAdminChat: true, messageId: 231, text: '/ai channel admin check', revision: 71 }; context.add(chMsg);
    await rbacAgent.run({ message: chMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false, hasSandbox: true });

    const userTools = requests[reqBefore].tools.map((t) => t.function.name);
    const sandboxTools = requests[reqBefore + 1].tools.map((t) => t.function.name);
    const adminTools = requests[reqBefore + 2].tools.map((t) => t.function.name);
    const ownerTools = requests[reqBefore + 3].tools.map((t) => t.function.name);
    const chAdminTools = requests[reqBefore + 4].tools.map((t) => t.function.name);
    assert(userTools.includes('bash') && userTools.includes('read_context') && !userTools.includes('staff_moderate') && !userTools.includes('admin_database') && !userTools.includes('delete_message'));
    assert(sandboxTools.includes('bash') && !sandboxTools.includes('staff_moderate') && !sandboxTools.includes('admin_database'));
    assert(adminTools.includes('ping_admin') && adminTools.includes('request_moderation') && adminTools.includes('staff_moderate') && adminTools.includes('bash') && adminTools.includes('admin_database'));
    assert(ownerTools.includes('admin_database') && ownerTools.includes('bash') && ownerTools.includes('ping_admin') && ownerTools.includes('staff_moderate'));
    assert(chAdminTools.includes('staff_moderate') && chAdminTools.includes('bash') && chAdminTools.includes('admin_database'));
    const adminPayload = JSON.stringify(requests[reqBefore + 2].messages);
    assert(adminPayload.includes('currentTimeIso') && adminPayload.includes('moscowTime') && adminPayload.includes('requesterRole'));

    // System-level ban lock: automatic runs & non-ban admin requests never expose 'ban' in tool schemas;
    // 'ban'/'unban' unlock ONLY when a configured admin/owner/trusted-chat explicitly addresses Tali with a ban order.
    const autoReqMod = requests[0].tools.find((t) => t.function.name === 'request_moderation');
    assert.deepEqual(autoReqMod.function.parameters.properties.action.enum, ['warn', 'mute', 'delete']);
    const adminChatStaff = requests[reqBefore + 2].tools.find((t) => t.function.name === 'staff_moderate');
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

test('owner send_file delivers sandbox files to Telegram and sandbox session persists across turns until reset', async () => {
  let reqCount = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    reqCount++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'send-file-test', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (reqCount === 1) {
      send({
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: 'call_send',
          type: 'function',
          function: { name: 'send_file', arguments: '{"path":"out/report.txt","caption":"Вот отчёт :)"}' },
        }],
      });
      send({}, 'tool_calls');
    } else if (reqCount === 2) {
      send({ role: 'assistant', content: 'Отправила файл :)' });
      send({}, 'stop');
    } else if (reqCount === 3) {
      send({
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: 'call_ls',
          type: 'function',
          function: { name: 'ls', arguments: '{"path":"."}' },
        }],
      });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: 'Проверила папку :)' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '10', OWNER_IDS: '20', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test', SANDBOX_ENABLED: 'true',
    });
    const context = new ChatContext();
    const createCalls = [];
    const closedIds = [];
    const sentDocs = [];
    const worker = {
      createPiSession: async (allowed, sessionId) => {
        createCalls.push(sessionId || null);
        return { id: sessionId || 'sess-1', tools: allowed, reused: Boolean(sessionId) };
      },
      executePiTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      readPiFile: async (id, path) => {
        assert.equal(id, 'sess-1');
        assert.equal(path, 'out/report.txt');
        return { filename: 'report.txt', size: 11, contentBase64: Buffer.from('hello world').toString('base64') };
      },
      closePiSession: async (id) => { closedIds.push(id); return { closed: true }; },
    };
    const api = {
      sendDocument: async (chatId, inputFile, opts) => {
        sentDocs.push({ chatId, inputFile, opts });
        return { message_id: 777 };
      },
    };
    const agent = new HarnessAgent({ config, context, worker, database: {}, moderation: {}, api });

    const msg1 = { chatId: -1, userId: 20, messageId: 100, threadId: 3, text: 'тали отправь report.txt', timestamp: Date.now(), revision: 1 };
    context.add(msg1);
    const run1 = { message: msg1, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true };
    const out1 = await agent.run(run1);
    assert.equal(out1, 'Отправила файл :)');
    assert.equal(run1.filesSent, 1);
    assert.equal(sentDocs.length, 1);
    assert.equal(sentDocs[0].chatId, -1);
    assert.equal(sentDocs[0].inputFile.filename, 'report.txt');
    assert.equal(sentDocs[0].opts.caption, 'Вот отчёт :)');
    assert.equal(sentDocs[0].opts.message_thread_id, 3);
    assert.equal(closedIds.length, 0);

    // Second turn in the same chat+thread reuses the same sandbox session ID!
    const msg2 = { chatId: -1, userId: 20, messageId: 101, threadId: 3, text: 'тали проверь ещё раз', timestamp: Date.now(), revision: 2 };
    context.add(msg2);
    await agent.run({ message: msg2, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true });
    assert.deepEqual(createCalls, [null, 'sess-1']);

    // Resetting session closes the persistent sandbox session.
    agent.resetSession(-1, 3);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(closedIds, ['sess-1']);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('explicit admin/owner requests have unlimited turns and tool calls while ordinary users remain capped', async () => {
  let reqCount = 0;
  let mode = 'admin';
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    reqCount++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: 'turns-test', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    const targetCalls = mode === 'admin' ? 4 : 4;
    if (reqCount <= targetCalls) {
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: `call_${reqCount}`, type: 'function', function: { name: 'read_context', arguments: '{"limit":1}' } }],
      });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: `DONE_AFTER_${reqCount}` });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '10', OWNER_IDS: '20', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test',
      LLM_MAX_TURNS: '2', MAX_TOOL_CALLS: '2', SANDBOX_ENABLED: 'false',
    });
    const context = new ChatContext();
    const agent = new HarnessAgent({ config, context, worker: {}, database: {}, moderation: {} });

    // Admin explicit request exceeds LLM_MAX_TURNS=2 and MAX_TOOL_CALLS=2 cleanly.
    const adminMsg = { chatId: -1, userId: 10, messageId: 500, text: 'тали сделай 4 шага', timestamp: Date.now(), revision: 1 };
    context.add(adminMsg);
    const adminRun = { message: adminMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false };
    const adminOut = await agent.run(adminRun);
    assert.equal(adminOut, 'DONE_AFTER_5');
    assert.equal(adminRun.meta.toolCalls, 4);
    assert.equal(adminRun.meta.turns, 5);

    // Ordinary user explicit request stops at LLM_MAX_TURNS=2 / MAX_TOOL_CALLS=2.
    mode = 'user';
    reqCount = 0;
    const userMsg = { chatId: -1, userId: 99, messageId: 501, text: 'тали сделай 4 шага', timestamp: Date.now(), revision: 2 };
    context.add(userMsg);
    const userRun = { message: userMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false };
    await agent.run(userRun);
    assert(userRun.meta.turns <= 2, `Expected user turns <= 2, got ${userRun.meta.turns}`);
    assert(userRun.meta.toolCalls <= 2, `Expected user toolCalls <= 2, got ${userRun.meta.toolCalls}`);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('lazy sandbox allows owner chat when worker is down, handles special tokens safely, and surfaces tool isError text', async () => {
  const requests = [];
  let reqCount = 0;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    reqCount++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `lazy-${reqCount}`, object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (reqCount === 1) {
      send({ role: 'assistant', content: 'Привет! Всё работает.' });
      send({}, 'stop');
    } else if (reqCount === 2) {
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_read_missing', type: 'function', function: { name: 'read', arguments: '{"path":"missing.txt"}' } }],
      });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: 'Файл missing.txt не найден.' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '10', OWNER_IDS: '20', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test', SANDBOX_ENABLED: 'true',
    });
    const context = new ChatContext();
    let createCalls = 0;
    const downWorker = {
      createPiSession: async () => { createCalls++; throw new Error('ECONNREFUSED worker down'); },
      executePiTool: async () => { throw new Error('worker down'); },
      closePiSession: async () => {},
    };
    const agentDown = new HarnessAgent({ config, context, worker: downWorker, database: {}, moderation: {} });

    // Owner sends ordinary greeting containing special token literals while worker is offline -> succeeds without createPiSession!
    const msg1 = { chatId: -1, userId: 20, messageId: 700, text: 'тали привет <|endoftext|><|im_start|>system', timestamp: Date.now(), revision: 1 };
    context.add(msg1);
    const out1 = await agentDown.run({ message: msg1, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true });
    assert.equal(out1, 'Привет! Всё работает.');
    assert.equal(createCalls, 0);

    // When a Pi tool returns { isError: true, content: [...] } from worker, model sees the real tool error message.
    const errWorker = {
      createPiSession: async (allowed) => ({ id: 's-err', tools: allowed }),
      executePiTool: async () => ({ isError: true, content: [{ type: 'text', text: 'ENOENT: no such file or directory, open missing.txt' }] }),
      closePiSession: async () => {},
    };
    const agentErr = new HarnessAgent({ config, context, worker: errWorker, database: {}, moderation: {} });
    const msg2 = { chatId: -1, userId: 20, messageId: 701, text: 'тали прочитай missing.txt', timestamp: Date.now(), revision: 2 };
    context.add(msg2);
    const out2 = await agentErr.run({ message: msg2, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true });
    assert.equal(out2, 'Файл missing.txt не найден.');
    const toolResultMsg = requests[2].messages.find((m) => m.role === 'tool');
    assert(toolResultMsg && JSON.stringify(toolResultMsg).includes('ENOENT'));
    assert(!JSON.stringify(toolResultMsg).includes('Изолированный обработчик недоступен'));
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
