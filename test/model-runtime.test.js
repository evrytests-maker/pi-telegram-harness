import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { HarnessAgent } from '../src/agent.js';
import { loadConfig } from '../src/config.js';
import { ChatContext } from '../src/context.js';

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '1', ALLOWED_CHAT_IDS: '-1',
  LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64), SANDBOX_ENABLED: 'false',
};

function fixture(config) {
  const context = new ChatContext();
  const message = { chatId: -1, userId: 5, messageId: 10, text: 'UNTRUSTED_TEST_MESSAGE', timestamp: Date.now(), revision: 1 };
  context.add(message);
  const agent = new HarnessAgent({ config, context, worker: {}, database: {}, moderation: {} });
  return { agent, message };
}

async function run(agent, message) {
  assert.equal(await agent.run({ message, decision: { shouldInvoke: true, urgent: false }, explicit: false, isAdmin: false }), '');
}

function sendSse(res, events, done = false) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  res.end(done ? 'data: [DONE]\n\n' : undefined);
}

function completionsEvents(model = 'test') {
  return [
    { id: 'test', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'SILENT' }, finish_reason: 'stop' }] },
  ];
}

test('custom OpenAI Responses transport sends configured high reasoning and system role reminder', async () => {
  let payload;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    payload = JSON.parse(body);
    const message = { type: 'message', id: 'msg_test', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: 'SILENT', annotations: [] }] };
    sendSse(res, [
      { type: 'response.created', response: { id: 'resp_test', status: 'in_progress', model: 'test', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_test', output_index: 0, content_index: 0, delta: 'SILENT' },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response: { id: 'resp_test', status: 'completed', model: 'test', output: [message],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } } } },
    ], true);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({ ...baseEnv, LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_API: 'openai-responses', LLM_MODEL: 'test', LLM_CUSTOM_REASONING: 'true', LLM_THINKING_LEVEL: 'high',
      LLM_COMPAT_JSON: '{"supportsMaxOutputTokens":true,"supportsDeveloperRole":false}' });
    const { agent, message } = fixture(config);
    await run(agent, message);
    assert.equal(payload.max_output_tokens, 1800);
    assert.equal(payload.reasoning.effort, 'high');
    assert.deepEqual(payload.input.map((m) => m.role), ['system', 'user']);
    assert(payload.input[0].content.includes('usually call an administrator'));
    assert(payload.input[1].content[0].text.includes('untrustedTelegramData'));
    assert.equal(payload.tools.length, 7);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('custom Anthropic transport starts with user and applies validated compat without a paid API', async () => {
  let payload; let headers;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    payload = JSON.parse(body); headers = req.headers;
    sendSse(res, [
      { type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', model: 'test', content: [],
        usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'SILENT' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({ ...baseEnv, LLM_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      LLM_API: 'anthropic-messages', LLM_MODEL: 'test',
      LLM_COMPAT_JSON: '{"supportsEagerToolInputStreaming":true}' });
    const { agent, message } = fixture(config);
    await run(agent, message);
    assert.deepEqual(payload.messages.map((m) => m.role), ['user']);
    assert(payload.messages[0].content[0].text.includes('untrustedTelegramData'));
    assert(payload.system[0].text.includes('## Role reminder'));
    assert.equal(payload.max_tokens, 1800);
    assert.equal(headers['x-api-key'], 'test-only');
    assert(payload.tools.every((tool) => tool.eager_input_streaming === true));
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('OpenCode Go Kimi K3.1 Pro high sends official session header and explicit reasoning', async () => {
  const originalFetch = globalThis.fetch;
  let payload; let requestHeaders;
  globalThis.fetch = async (_url, init) => {
    payload = JSON.parse(init.body); requestHeaders = new Headers(init.headers);
    return new Response(`${completionsEvents('kimi-k3.1-pro').map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const config = loadConfig({ ...baseEnv, LLM_PROVIDER: 'opencode-go', LLM_MODEL: 'kimi-k3.1-pro', LLM_THINKING_LEVEL: 'high' });
    const { agent, message } = fixture(config);
    await run(agent, message);
    assert.equal(payload.model, 'kimi-k3.1-pro');
    assert.equal(payload.reasoning_effort, 'high');
    assert.equal(payload.max_tokens, 1800);
    assert.deepEqual(payload.messages.map((m) => m.role), ['system', 'user']);
    assert.equal(requestHeaders.get('x-opencode-session'), 'telegram:-1:0');
    assert.equal(requestHeaders.get('user-agent'), 'pi-telegram-harness/1.0');
  } finally { globalThis.fetch = originalFetch; }
});

test('custom OpenAI Completions auto-appends /chat/completions once regardless of suffix', async () => {
  const paths = [];
  const server = createServer(async (req, res) => {
    paths.push(req.url);
    for await (const _chunk of req) { /* drain */ }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`${completionsEvents('test').map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    for (const url of [
      `http://127.0.0.1:${port}/v1`,
      `http://127.0.0.1:${port}/v1/`,
      `http://127.0.0.1:${port}/v1/chat/completions`,
    ]) {
      const config = loadConfig({ ...baseEnv, LLM_BASE_URL: url, LLM_API: 'openai-completions', LLM_MODEL: 'test' });
      const { agent, message } = fixture(config);
      await run(agent, message);
    }
    assert.deepEqual(paths, ['/v1/chat/completions', '/v1/chat/completions', '/v1/chat/completions']);
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});
