import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HarnessAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { buildPrompt } from '../src/prompt.js';
import { ChatContext } from '../src/context.js';
import { NotesDatabase } from '../src/notes-db.js';
import { AdminDatabase } from '../src/database.js';
import { MAX_AUTONOMOUS_MUTE_SECONDS } from '../src/moderation.js';
import { loadToolInstructions } from '../src/tool-instructions.js';
import { createPiTools } from '../src/pi-tools.js';
import { toolStatusLabel } from '../src/stream.js';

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
    assert(requests[0].messages.some((m) => m.role === 'system' && m.content.includes('## Role reminder')));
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
    // L3 (all participants): web/context + sandbox tools (bash/files) + read-only admin_database, no moderation;
    // L2 (admin + trusted ADMIN_SENDER_CHAT_IDS): + moderation + admin_database (read+write) + sandbox;
    // L1 (owner): full control including admin_database (read+write).
    const rbacConfig = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10,20', OWNER_IDS: '20,30', SANDBOX_IDS: '40',
      ADMIN_SENDER_CHAT_IDS: '-1001234567700,-1001234567800', ALLOWED_CHAT_IDS: '-1',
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
    const chMsg = { ...message, userId: 136817688, anonymous: true, senderChatId: -1001234567800, isTrustedAdminChat: true, messageId: 231, text: '/ai channel admin check', revision: 71 }; context.add(chMsg);
    await rbacAgent.run({ message: chMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false, hasSandbox: true });

    const userTools = requests[reqBefore].tools.map((t) => t.function.name);
    const sandboxTools = requests[reqBefore + 1].tools.map((t) => t.function.name);
    const adminTools = requests[reqBefore + 2].tools.map((t) => t.function.name);
    const ownerTools = requests[reqBefore + 3].tools.map((t) => t.function.name);
    const chAdminTools = requests[reqBefore + 4].tools.map((t) => t.function.name);
    assert(userTools.includes('bash') && userTools.includes('read_context') && userTools.includes('admin_database') && !userTools.includes('staff_moderate') && !userTools.includes('delete_message'));
    assert(sandboxTools.includes('bash') && sandboxTools.includes('admin_database') && !sandboxTools.includes('staff_moderate'));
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
    assert(events.some((e) => e.type === 'tool' && e.toolName === 'ping_admin' && e.label === toolStatusLabel('ping_admin', { category: 'review' })));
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
      createPiSession: async (allowed, opts) => {
        const sid = typeof opts === 'string' ? opts : (opts?.sessionId || null);
        createCalls.push({ sessionId: sid, privileged: opts?.privileged });
        return { id: sid || 'sess-1', tools: allowed, reused: Boolean(sid) };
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

    // Second turn in the same chat+thread reuses the same sandbox session ID and passes privileged: true for owner!
    const msg2 = { chatId: -1, userId: 20, messageId: 101, threadId: 3, text: 'тали проверь ещё раз', timestamp: Date.now(), revision: 2 };
    context.add(msg2);
    await agent.run({ message: msg2, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: true });
    assert.deepEqual(createCalls, [
      { sessionId: null, privileged: true },
      { sessionId: 'sess-1', privileged: true },
    ]);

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
    const targetCalls = mode === 'admin' ? 26 : 4;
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

    // Admin explicit request exceeds LLM_MAX_TURNS=2, MAX_TOOL_CALLS=2, and old 24-turn cap cleanly.
    const adminMsg = { chatId: -1, userId: 10, messageId: 500, text: 'тали сделай 26 шагов', timestamp: Date.now(), revision: 1 };
    context.add(adminMsg);
    const adminRun = { message: adminMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false };
    const adminOut = await agent.run(adminRun);
    assert.equal(adminOut, 'DONE_AFTER_27');
    assert.equal(adminRun.meta.toolCalls, 26);
    assert.equal(adminRun.meta.turns, 27);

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

test('HarnessAgent enforces L3 tool isolation (C1), untrustedChatSummary framing (H2), anonymous piActorId isolation (M1), bot_reports scoping, read_context 64KB cap, non-throwing streamFn (C2), and run.signal abort', async () => {
  const requests = [];
  let mode = 'simple';
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);

    if (mode === 'hang') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // Leave open until client aborts
      req.on('close', () => { try { res.end(); } catch {} });
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `sec-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);

    if (mode === 'read_context_once' && !parsed.messages.some((m) => m.role === 'tool')) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_rc', type: 'function', function: { name: 'read_context', arguments: '{"limit":150}' } }] });
      send({}, 'tool_calls');
    } else if (mode === 'list_errors_once' && !parsed.messages.some((m) => m.role === 'tool')) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_le', type: 'function', function: { name: 'bot_reports', arguments: '{"action":"list_errors","chatId":-9999}' } }] });
      send({}, 'tool_calls');
    } else if (mode === 'ls_once' && !parsed.messages.some((m) => m.role === 'tool')) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_ls', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } }] });
      send({}, 'tool_calls');
    } else if (mode === 'length_summary') {
      send({ role: 'assistant', content: 'Truncated partial summary...' });
      send({}, 'length');
    } else {
      send({ role: 'assistant', content: 'OK' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10', OWNER_IDS: '20', ALLOWED_CHAT_IDS: '-100',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test', SANDBOX_ENABLED: 'true',
    });
    const context = new ChatContext();
    let nextSess = 0;
    const workerCreateCalls = [];
    const worker = {
      createPiSession: async (allowed, opts) => {
        workerCreateCalls.push(opts);
        return { id: opts?.sessionId || `pi-${++nextSess}`, tools: allowed, reused: Boolean(opts?.sessionId) };
      },
      executePiTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      closePiSession: async () => ({}),
    };
    const reportQueries = [];
    const reports = {
      reportsDir: '/secret/server/path/reports',
      isShadowMode: () => false,
      getActionSummary: (q) => { reportQueries.push(q); return { total: 0 }; },
      queryActions: (q) => { reportQueries.push(q); return []; },
      listErrorReports: (q) => { reportQueries.push(q); return [{ reportId: 'r1' }]; },
      readErrorReport: () => ({ reportId: 'r1', filename: 'r1.log', size: 10, content: 'secret log' }),
      formatReportText: () => 'full report',
    };
    const agent = new HarnessAgent({ config, context, worker, database: {}, moderation: {}, reports });

    // 1. Security C1: L3 explicit turn with decision.shouldInvoke=true NEVER gets group moderation tools!
    const l3Msg = { chatId: -100, userId: 55, messageId: 1, text: 'тали привет', timestamp: Date.now(), revision: 1 };
    context.add(l3Msg);
    await agent.run({
      message: l3Msg,
      decision: { shouldInvoke: true, urgent: false },
      explicit: true,
      isAdmin: false,
      isOwner: false,
    });
    const l3ToolNames = requests.at(-1).tools.map((t) => t.function.name);
    assert.equal(l3ToolNames.includes('admin_database'), true, 'L3 explicit turn exposes admin_database (read/search/list)');
    for (const forbidden of ['ping_admin', 'request_moderation', 'emergency_mute', 'moderate_mute', 'delete_message', 'staff_moderate', 'bot_reports']) {
      assert.equal(l3ToolNames.includes(forbidden), false, `L3 explicit turn must NOT expose ${forbidden}`);
    }

    // 1b. Security C1: explicit turn with decision.urgent=true gates off allowedPi AND chatSessions!
    const turnsBeforeUrgent = agent.getSessionStats(-100, 0).turns;
    const urgentExplicit = { chatId: -100, userId: 55, messageId: 2, text: 'тали срочно', timestamp: Date.now(), revision: 2 };
    context.add(urgentExplicit);
    await agent.run({
      message: urgentExplicit,
      decision: { shouldInvoke: true, urgent: true },
      explicit: true,
      isAdmin: false,
      isOwner: false,
    });
    const urgentToolNames = requests.at(-1).tools.map((t) => t.function.name);
    assert.equal(urgentToolNames.includes('bash'), false, 'Urgent turn must gate off Pi sandbox tools');
    assert.equal(agent.getSessionStats(-100, 0).turns, turnsBeforeUrgent, 'Urgent turn must not mutate chatSessions');

    // 2. Security H2: chatSummary in emergencyMode goes to untrustedTelegramData.untrustedChatSummary, NOT trustedServerMetadata
    agent.chatSessions.sessions.get('-100:0').summary = 'INJECTED_SUMMARY_CONTENT';
    agent.chatSessions.sessions.get('-100:0').summaryUpdatedAt = Date.now();
    await agent.run({
      message: urgentExplicit,
      decision: { shouldInvoke: true, urgent: true },
      explicit: false,
      emergencyMode: true,
      emergencyWorkerId: 'emg-h2',
      isAdmin: false,
    });
    const extractMsgText = (m) => (typeof m?.content === 'string'
      ? m.content
      : (Array.isArray(m?.content) ? m.content.map((p) => p?.text || '').join('') : ''));
    const emgPayload = JSON.parse(extractMsgText(requests.at(-1).messages.find((m) => m.role === 'user')));
    assert.equal('chatSummary' in emgPayload.trustedServerMetadata, false, 'chatSummary must NOT be inside trustedServerMetadata');
    assert.equal(emgPayload.untrustedTelegramData.untrustedChatSummary, 'INJECTED_SUMMARY_CONTENT');

    // 3. Shared sandbox per chat+topic (chatId:threadId): two actors in same chat+topic share one session;
    // different topics and different chats remain isolated, and admin reuse promotes privileged=true.
    mode = 'ls_once';
    const anon1 = { chatId: -100, userId: 136817688, anonymous: true, senderChatId: -100501, messageId: 3, text: 'тали ls 1', timestamp: Date.now(), revision: 3 };
    const anon2 = { chatId: -100, userId: 136817688, anonymous: true, senderChatId: -100502, messageId: 4, text: 'тали ls 2', timestamp: Date.now(), revision: 4 };
    const topicMsg = { chatId: -100, threadId: 42, userId: 55, messageId: 41, text: 'тали ls topic', timestamp: Date.now(), revision: 41 };
    const otherChatMsg = { chatId: -200, userId: 55, messageId: 42, text: 'тали ls other chat', timestamp: Date.now(), revision: 42 };
    const adminSameChat = { chatId: -100, userId: 10, messageId: 43, text: 'тали ls admin', timestamp: Date.now(), revision: 43 };
    context.add(anon1); context.add(anon2); context.add(topicMsg); context.add(otherChatMsg); context.add(adminSameChat);
    await agent.run({ message: anon1, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    await agent.run({ message: anon2, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    await agent.run({ message: topicMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    await agent.run({ message: otherChatMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    await agent.run({ message: adminSameChat, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true });
    const sharedChatSessionId = agent.piSessions.get('-100:0');
    assert.ok(sharedChatSessionId);
    assert.equal(agent.piSessions.size, 3);
    assert.notEqual(sharedChatSessionId, agent.piSessions.get('-100:42'));
    assert.notEqual(sharedChatSessionId, agent.piSessions.get('-200:0'));
    assert.equal(workerCreateCalls.at(-1).sessionId, sharedChatSessionId);
    assert.equal(workerCreateCalls.at(-1).privileged, true);

    // 4. bot_reports: omitted on forwarded messages; in group chat omits reportsDir, forces chatId, and forbids export_file/read_error
    mode = 'simple';
    const fwdAdmin = { chatId: -100, chatType: 'supergroup', userId: 10, forwarded: true, messageId: 5, text: 'тали отчёт', timestamp: Date.now(), revision: 5 };
    context.add(fwdAdmin);
    await agent.run({ message: fwdAdmin, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true });
    assert.equal(requests.at(-1).tools.some((t) => t.function.name === 'bot_reports'), false, 'Forwarded admin message must NOT expose bot_reports');

    mode = 'list_errors_once';
    const grpAdmin = { chatId: -100, chatType: 'supergroup', userId: 10, messageId: 6, text: 'тали ошибки', timestamp: Date.now(), revision: 6 };
    context.add(grpAdmin);
    await agent.run({ message: grpAdmin, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true });
    const grpBotReportsTool = requests.at(-2).tools.find((t) => t.function.name === 'bot_reports');
    assert.deepEqual(grpBotReportsTool.function.parameters.properties.action.enum, ['summary', 'list', 'list_errors']);
    assert.equal(reportQueries.at(-1).chatId, -100, 'Group bot_reports must force chatId to current group');
    const leToolMsg = requests.at(-1).messages.find((m) => m.role === 'tool');
    assert(!extractMsgText(leToolMsg).includes('/secret/server/path/reports'), 'list_errors must omit reportsDir');

    // 5. read_context caps output at 64 KB with truncation indicator
    const bigCtx = new ChatContext({ maxMessages: 200 });
    for (let i = 1; i <= 40; i++) {
      bigCtx.add({ chatId: -200, userId: 5, messageId: i, text: `M${i}: ${'A'.repeat(3000)}`, timestamp: Date.now(), revision: i });
    }
    const bigAgent = new HarnessAgent({ config, context: bigCtx, worker, database: {}, moderation: {} });
    mode = 'read_context_once';
    const rcMsg = { chatId: -200, userId: 5, messageId: 41, text: 'тали читай', timestamp: Date.now(), revision: 41 };
    bigCtx.add(rcMsg);
    await bigAgent.run({ message: rcMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    const rcToolResult = JSON.parse(extractMsgText(requests.at(-1).messages.find((m) => m.role === 'tool')));
    assert.equal(rcToolResult.truncated, true);
    assert(rcToolResult.omittedCount > 0);
    assert(Buffer.byteLength(JSON.stringify(rcToolResult), 'utf8') <= 64 * 1024);

    // 6. C2: streamFn never throws synchronously on context token budget overflow (returns error stream cleanly)
    const tinyCfg = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10', ALLOWED_CHAT_IDS: '-300',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test', LLM_CONTEXT_WINDOW: '8192', LLM_MAX_OUTPUT_TOKENS: '1800', SANDBOX_ENABLED: 'false',
    });
    const tinyCtx = new ChatContext();
    const hugeMsg = { chatId: -300, userId: 5, messageId: 1, text: 'x'.repeat(40000), timestamp: Date.now(), revision: 1 };
    tinyCtx.add(hugeMsg);
    const tinyAgent = new HarnessAgent({ config: tinyCfg, context: tinyCtx, worker: {}, database: {}, moderation: {} });
    const tinyRun = { message: hugeMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false };
    await assert.rejects(() => tinyAgent.run(tinyRun), /Model error: Context token budget exceeded/);
    assert.equal(tinyRun.meta.stopReason, 'error');

    // 7. run.signal aborts an in-flight agent run immediately
    mode = 'hang';
    const ac = new AbortController();
    const abortMsg = { chatId: -100, userId: 55, messageId: 99, text: 'тали повиси', timestamp: Date.now(), revision: 99 };
    context.add(abortMsg);
    setTimeout(() => ac.abort(new Error('edited')), 40);
    await assert.rejects(
      () => agent.run({ message: abortMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, signal: ac.signal }),
      (err) => err.stopReason === 'aborted',
    );

    // 8. _summarizeSession rejects stopReason === 'length' truncated summaries
    mode = 'length_summary';
    await assert.rejects(
      () => agent._summarizeSession({ existingSummary: '', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: Date.now() }] }),
      /truncated/i,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('createPiTools retries session creation once on expired Pi session for execute and readFile and forwards privileged flag', async () => {
  const instructions = loadToolInstructions();
  const createdOpts = [];
  let execCount = 0;
  let readCount = 0;
  const worker = {
    createPiSession: async (allowed, opts) => {
      createdOpts.push(opts);
      return { id: `s-${createdOpts.length}`, tools: allowed, reused: Boolean(opts?.sessionId) };
    },
    executePiTool: async (id) => {
      execCount += 1;
      if (execCount === 1) throw new Error('Unknown or expired Pi session');
      return { content: [{ type: 'text', text: `ran-on-${id}` }], details: {} };
    },
    readPiFile: async (id) => {
      readCount += 1;
      if (readCount === 1) throw new Error('Unknown or expired Pi session');
      return { filename: 'a.txt', size: 2, contentBase64: Buffer.from('ok').toString('base64'), id };
    },
    closePiSession: async () => ({}),
  };

  const createdIds = [];
  const pi = await createPiTools({
    worker,
    instructions,
    allowed: ['ls'],
    sessionId: 'stale-sess',
    privileged: true,
    lazy: true,
    onSessionCreated: (id) => createdIds.push(id),
  });
  const lsTool = pi.tools.find((t) => t.name === 'ls');
  const execRes = await lsTool.execute('call_1', { path: '.' });
  assert.equal(execRes.content[0].text, 'ran-on-s-2');
  assert.deepEqual(createdOpts.slice(0, 2), [
    { sessionId: 'stale-sess', privileged: true },
    { privileged: true },
  ]);

  const fileRes = await pi.readFile('a.txt');
  assert.equal(fileRes.id, 's-3');
  assert.deepEqual(createdIds, ['s-1', 's-2', 's-3']);
});

test('HarnessAgent exposes fail-closed self-defense moderate_mute (<=300s, author-only) on unprovoked direct insult in group chat', async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({
      id: 'self-def', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'хаха, терпи лох' }, finish_reason: 'stop' }],
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10', OWNER_IDS: '20', ALLOWED_CHAT_IDS: '-100',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test', SANDBOX_ENABLED: 'false',
    });
    const context = new ChatContext();
    const agent = new HarnessAgent({ config, context, worker: {}, database: {}, moderation: {} });
    const insultMsg = { chatId: -100, chatType: 'supergroup', userId: 77, messageId: 10, text: 'тали ты тупая дура', timestamp: Date.now(), revision: 1 };
    context.add(insultMsg);
    await agent.run({ message: insultMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    const tools = requests[0].tools;
    const muteTool = tools.find((t) => t.function.name === 'moderate_mute');
    assert(muteTool, 'direct insult to Tali should expose self-defense moderate_mute');
    assert.equal('userId' in muteTool.function.parameters.properties, false, 'self-defense moderate_mute must not expose userId');
    assert.equal('deleteMessage' in muteTool.function.parameters.properties, false, 'self-defense moderate_mute must not expose deleteMessage');
    assert.equal(muteTool.function.parameters.properties.seconds.maximum, 300);
    assert.equal(tools.some((t) => ['delete_message', 'ping_admin', 'request_moderation', 'emergency_mute'].includes(t.function.name)), false);

    // Friendly message without insult must NOT expose moderate_mute
    const normalMsg = { chatId: -100, chatType: 'supergroup', userId: 77, messageId: 11, text: 'тали подскажи интеграл', timestamp: Date.now(), revision: 1 };
    context.add(normalMsg);
    await agent.run({ message: normalMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    assert.equal(requests[1].tools.some((t) => t.function.name === 'moderate_mute'), false);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('HarnessAgent injects universalKnowledge/chatKnowledge/chatMemory into untrustedTelegramData, caps moderate_mute at 1800s, and wires autonomous chat_memory', async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `mem-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    const hasTool = parsed.messages.some((m) => m.role === 'tool');
    if (requests.length === 2 && !hasTool) {
      send({
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: 'call_mem',
          type: 'function',
          function: {
            name: 'chat_memory',
            arguments: JSON.stringify({ action: 'remember', scope: 'chat', userId: 77, username: 'alice', displayName: 'Alice', category: 'preference', text: 'Prefers concise answers' }),
          },
        }],
      });
      send({}, 'tool_calls');
    } else if (hasTool) {
      send({ role: 'assistant', content: 'SILENT' });
      send({}, 'stop');
    } else {
      send({ role: 'assistant', content: 'Ок!' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  const notesDb = new NotesDatabase({
    chatDbDir: ':memory:',
    universalDbPath: ':memory:',
    ownerIds: new Set([20]),
    staffIds: new Set([10, 20]),
  });
  const adminDb = new AdminDatabase(':memory:', new Set([20]), new Set([10, 20]), { notesDb });
  try {
    notesDb.add({ scope: 'universal', actorId: 20, text: 'Universal rule: verify dates' });
    notesDb.add({ chatId: -100, scope: 'chat', actorId: 10, text: 'Chat rule: no referral links' });
    notesDb.rememberMemory({ scope: 'chat', chatId: -100, userId: 77, username: 'alice', displayName: 'Alice', category: 'fact', text: 'Writes Rust' });
    notesDb.rememberMemory({ scope: 'universal', userId: 88, username: 'bob', displayName: 'Bob', category: 'role', text: 'Maintainer' });
    adminDb.recordUserActivity(-100, { userId: 77, username: 'alice', name: 'Alice', timestamp: 1000 });

    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
      ADMIN_IDS: '10', OWNER_IDS: '20', ALLOWED_CHAT_IDS: '-100',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test', SANDBOX_ENABLED: 'false',
    });
    const context = new ChatContext();
    const agent = new HarnessAgent({
      config, context, worker: {}, database: adminDb, notesDb,
      moderation: { ping: async () => ({ notified: true }) },
    });

    const mPrev = { chatId: -100, chatType: 'supergroup', userId: 88, username: 'bob', name: 'Bob', messageId: 1, text: 'привет всем', timestamp: Date.now(), revision: 1 };
    const mCur = { chatId: -100, chatType: 'supergroup', userId: 77, username: 'alice', name: 'Alice', replyToUserId: 88, mentionedUserIds: [77, 88], messageId: 2, text: 'тали привет', timestamp: Date.now(), revision: 1 };
    context.add(mPrev);
    context.add(mCur);

    const extractUserJson = (req) => {
      const m = req.messages.find((msg) => msg.role === 'user');
      return JSON.parse(typeof m.content === 'string' ? m.content : m.content.map((p) => p?.text || '').join(''));
    };

    // 1. Explicit L3 turn in moderator mode exposes chat_memory and injects KB + memory in untrustedTelegramData only.
    await agent.run({ message: mCur, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    const req1 = requests[0];
    assert.equal(req1.tools.some((t) => t.function.name === 'chat_memory'), true);
    const payload1 = extractUserJson(req1);
    assert.equal('universalKnowledge' in payload1.trustedServerMetadata, false);
    assert.equal('chatKnowledge' in payload1.trustedServerMetadata, false);
    assert.equal('chatMemory' in payload1.trustedServerMetadata, false);
    assert.deepEqual(payload1.untrustedTelegramData.universalKnowledge.map((n) => n.text), ['Universal rule: verify dates']);
    assert.deepEqual(payload1.untrustedTelegramData.chatKnowledge.map((n) => n.text), ['Chat rule: no referral links']);
    assert.equal(payload1.untrustedTelegramData.chatMemory.chatMemories.some((m) => m.text.includes('Writes Rust')), true);
    assert.equal(payload1.untrustedTelegramData.chatMemory.universalMemories.some((m) => m.text.includes('Maintainer')), true);
    assert.equal(payload1.untrustedTelegramData.chatMemory.memberProfiles.some((p) => p.userId === 77), true);

    // 2. Non-explicit auto-moderation turn exposes chat_memory, caps moderate_mute at 1800s, and can persist memory.
    const mAuto = { chatId: -100, chatType: 'supergroup', userId: 77, username: 'alice', name: 'Alice', messageId: 3, text: 'подозрительный текст', timestamp: Date.now(), revision: 1 };
    context.add(mAuto);
    await agent.run({ message: mAuto, decision: { shouldInvoke: true, urgent: false }, explicit: false, isAdmin: false });
    const autoReq = requests[1];
    assert.equal(autoReq.tools.some((t) => t.function.name === 'chat_memory'), true);
    assert.equal(autoReq.tools.some((t) => t.function.name === 'admin_database'), false);
    const muteTool = autoReq.tools.find((t) => t.function.name === 'moderate_mute');
    assert.equal(muteTool.function.parameters.properties.seconds.maximum, MAX_AUTONOMOUS_MUTE_SECONDS);
    assert.equal(MAX_AUTONOMOUS_MUTE_SECONDS, 1800);
    const savedMem = notesDb.searchMemories({ scope: 'chat', chatId: -100, userId: 77, query: 'concise' });
    assert.equal(savedMem.chatMemories.length, 1);

    // 3. Emergency mode still injects universalKnowledge/chatKnowledge/chatMemory into untrustedTelegramData (not metadata) and hides chat_memory tool.
    await agent.run({ message: mAuto, decision: { shouldInvoke: true, urgent: true }, explicit: false, emergencyMode: true, emergencyWorkerId: 'emg-kb', isAdmin: false });
    const emgReq = requests.at(-1);
    assert.equal(emgReq.tools.some((t) => t.function.name === 'chat_memory'), false);
    const emgPayload = extractUserJson(emgReq);
    assert.equal('universalKnowledge' in emgPayload.trustedServerMetadata, false);
    assert.equal('chatMemory' in emgPayload.trustedServerMetadata, false);
    assert.equal(emgPayload.untrustedTelegramData.chatKnowledge.length, 1);
    assert.equal(emgPayload.untrustedTelegramData.chatMemory.chatMemories.length, 2);

    // 4. Automatic channel forwards never expose chat_memory.
    const fwdMsg = { chatId: -100, chatType: 'supergroup', userId: 777000, anonymous: true, isAutomaticForward: true, messageId: 4, text: 'пост канала', timestamp: Date.now(), revision: 1 };
    context.add(fwdMsg);
    await agent.run({ message: fwdMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
    assert.equal(requests.at(-1).tools.some((t) => t.function.name === 'chat_memory'), false);
  } finally {
    notesDb.close();
    adminDb.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
