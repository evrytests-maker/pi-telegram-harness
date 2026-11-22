import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { streamWithRetry, isRetryableStreamError } from '../src/stream-retry.js';
import { HarnessAgent } from '../src/agent.js';
import { ChatContext } from '../src/context.js';
import { loadConfig } from '../src/config.js';
import { TelegramLiveStream } from '../src/stream.js';

const mockModel = { id: 'test-model', provider: 'sekret', api: 'openai-completions' };

function makeAssistantMessage(text, stopReason = 'stop', errorMessage) {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider: 'sekret',
    model: 'test-model',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

test('isRetryableStreamError catches Anthropic/OpenAI underscore errors, 529, empty stream errors, and rejects 4xx client errors', () => {
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '503 Service Unavailable' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '429 Too Many Requests' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '529 {"type":"overloaded_error"}' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '{"type":"rate_limit_error"}' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '{"type":"api_error","message":"Internal server error"}' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: 'Connection interrupted' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: 'fetch failed: ECONNRESET' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '404 {"error":"not found"}' }), false);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '401 Unauthorized' }), false);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '400 invalid_request_error' }), false);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: 'context_length_exceeded' }), false);
});

test('streamWithRetry retries on hung iterator ignoring abort and transient error, emitting at most one start event', async () => {
  let attempts = 0;
  const retries = [];
  const events = [];

  const stream = streamWithRetry({
    model: mockModel,
    maxRetries: 2,
    retryDelayMs: 10,
    firstChunkTimeoutMs: 40,
    stallTimeoutMs: 40,
    onRetry: (info) => retries.push(info),
    streamFactory: () => {
      attempts++;
      if (attempts === 1) {
        // Attempt 1 emits start + thinking, then hangs FOREVER ignoring AbortSignal!
        return {
          [Symbol.asyncIterator]() {
            let idx = 0;
            const partial = makeAssistantMessage('', 'stop');
            const initial = [
              { type: 'start', partial },
              { type: 'thinking_start', contentIndex: 0, partial },
            ];
            return {
              next() {
                if (idx < initial.length) return Promise.resolve({ value: initial[idx++], done: false });
                return new Promise(() => {}); // Hung TCP socket that ignores abort
              },
            };
          },
        };
      }
      const s = createAssistantMessageEventStream();
      if (attempts === 2) {
        // Attempt 2 fails with Anthropic overloaded_error.
        const err = makeAssistantMessage('', 'error', '529 {"type":"overloaded_error"}');
        s.push({ type: 'error', reason: 'error', error: err });
        s.end(err);
      } else {
        // Attempt 3 succeeds!
        const partial = makeAssistantMessage('', 'stop');
        const finalMsg = makeAssistantMessage('Привет, всё получилось!', 'stop');
        s.push({ type: 'start', partial });
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'Привет, всё получилось!', partial: finalMsg });
        s.push({ type: 'done', reason: 'stop', message: finalMsg });
        s.end(finalMsg);
      }
      return s;
    },
  });

  for await (const ev of stream) events.push(ev);
  const res = await stream.result();

  assert.equal(attempts, 3);
  assert.equal(retries.length, 2);
  assert.equal(retries[0].stalled, true);
  assert.equal(retries[1].stalled, false);
  // Critical for pi-agent-core: start event was forwarded only ONCE across retries.
  assert.equal(events.filter((e) => e.type === 'start').length, 1);
  assert.equal(res.stopReason, 'stop');
  assert.equal(res.content[0].text, 'Привет, всё получилось!');
});

test('streamWithRetry keeps firstChunkTimeoutMs after Anthropic start event until real thinking/text chunks arrive', async () => {
  let attempts = 0;
  const stream = streamWithRetry({
    model: mockModel,
    maxRetries: 2,
    retryDelayMs: 5,
    firstChunkTimeoutMs: 120,
    stallTimeoutMs: 25,
    streamFactory: () => {
      attempts++;
      const s = createAssistantMessageEventStream();
      const partial = makeAssistantMessage('', 'stop');
      const finalMsg = makeAssistantMessage('Дождались после start!', 'stop');
      s.push({ type: 'start', partial });
      // Wait 55ms (> stallTimeoutMs=25ms, < firstChunkTimeoutMs=120ms) before first thinking/text chunk!
      setTimeout(() => {
        s.push({ type: 'thinking_start', contentIndex: 0, partial });
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'Дождались после start!', partial: finalMsg });
        s.push({ type: 'done', reason: 'stop', message: finalMsg });
        s.end(finalMsg);
      }, 55);
      return s;
    },
  });
  const res = await stream.result();
  assert.equal(attempts, 1);
  assert.equal(res.stopReason, 'stop');
  assert.equal(res.content[0].text, 'Дождались после start!');
});

test('streamWithRetry retries mid-stream disconnects after partial text and rejects non-retryable 404', async () => {
  let attempts404 = 0;
  const s404 = streamWithRetry({
    model: mockModel,
    maxRetries: 2,
    retryDelayMs: 5,
    streamFactory: () => {
      attempts404++;
      const s = createAssistantMessageEventStream();
      const err = makeAssistantMessage('', 'error', '404 Not Found');
      s.push({ type: 'error', reason: 'error', error: err });
      s.end(err);
      return s;
    },
  });
  const r404 = await s404.result();
  assert.equal(attempts404, 1);
  assert.equal(r404.stopReason, 'error');

  // Mid-stream disconnect after partial text_delta retries cleanly and returns ONLY the fresh answer!
  let attemptsMid = 0;
  const sMid = streamWithRetry({
    model: mockModel,
    maxRetries: 2,
    retryDelayMs: 5,
    streamFactory: () => {
      attemptsMid++;
      const s = createAssistantMessageEventStream();
      if (attemptsMid === 1) {
        const partial = makeAssistantMessage('обрыв посередине', 'stop');
        const err = makeAssistantMessage('', 'error', 'Connection interrupted');
        s.push({ type: 'start', partial });
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'обрыв посередине', partial });
        s.push({ type: 'error', reason: 'error', error: err });
        s.end(err);
      } else {
        const finalMsg = makeAssistantMessage('Полный чистый ответ!', 'stop');
        s.push({ type: 'start', partial: finalMsg });
        s.push({ type: 'text_delta', contentIndex: 0, delta: 'Полный чистый ответ!', partial: finalMsg });
        s.push({ type: 'done', reason: 'stop', message: finalMsg });
        s.end(finalMsg);
      }
      return s;
    },
  });
  const rMid = await sMid.result();
  assert.equal(attemptsMid, 2);
  assert.equal(rMid.stopReason, 'stop');
  assert.equal(rMid.content[0].text, 'Полный чистый ответ!');
});

test('HarnessAgent auto-retries mid-stream SSE drop cleanly and resets TelegramLiveStream draft text', async () => {
  let reqCount = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    reqCount++;
    if (reqCount === 1) {
      // Simulate mid-stream cut-off after streaming partial text (no [DONE], abrupt socket destroy)
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        id: 'retry-cut', object: 'chat.completion.chunk', created: 1, model: 'test',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Начало и обрыв...' }, finish_reason: null }],
      })}\n\n`);
      res.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({
      id: 'retry-ok', object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Сработало со второй попытки :)' }, finish_reason: 'stop' }],
    })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const config = loadConfig({
      TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '10', ALLOWED_CHAT_IDS: '-1',
      LLM_API_KEY: 'test-only', WORKER_TOKEN: 'x'.repeat(64),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, LLM_MODEL: 'test',
      LLM_MAX_RETRIES: '3', LLM_RETRY_DELAY_MS: '100', SANDBOX_ENABLED: 'false',
    });
    const context = new ChatContext();
    const msg = { chatId: -1, userId: 5, messageId: 800, text: 'тали привет', timestamp: Date.now(), revision: 1 };
    context.add(msg);
    const agent = new HarnessAgent({ config, context, worker: {}, database: {}, moderation: {} });

    const sent = [];
    const live = new TelegramLiveStream({
      api: {
        sendChatAction: async () => true,
        sendMessage: async (_c, t) => { sent.push(t); return { message_id: 1 }; },
        editMessageText: async (_c, _m, t) => { sent.push(t); return true; },
        deleteMessage: async () => true,
      },
      chatId: -1, chatType: 'supergroup', editIntervalMs: 0, thinkingDelayMs: 60000,
    });

    const progress = [];
    const run = {
      message: msg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false,
      onProgress: (ev) => { progress.push(ev); live.onProgress(ev); },
    };
    const out = await agent.run(run);
    assert.equal(out, 'Сработало со второй попытки :)');
    assert.equal(reqCount, 2);
    assert.equal(run.meta.retries, 1);
    assert(progress.some((p) => p.type === 'retry' && p.attempt === 2 && p.totalAttempts === 4));

    await live.finalize(out);
    assert.equal(sent.at(-1), 'Сработало со второй попытки :)');
    assert(!sent.at(-1).includes('Начало и обрыв'));
    live.stop();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
