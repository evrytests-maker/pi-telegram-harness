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

test('isRetryableStreamError distinguishes transient provider failures from 4xx client errors', () => {
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '503 Service Unavailable' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '429 Too Many Requests' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: 'Connection interrupted' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: 'fetch failed: ECONNRESET' }), true);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '404 {"error":"not found"}' }), false);
  assert.equal(isRetryableStreamError({ stopReason: 'error', errorMessage: '401 Unauthorized' }), false);
});

test('streamWithRetry retries on first-chunk stall and transient error, emitting at most one start event', async () => {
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
    streamFactory: (signal) => {
      attempts++;
      const s = createAssistantMessageEventStream();
      if (attempts === 1) {
        // Attempt 1 emits start + thinking, then hangs until stall aborts it.
        const partial = makeAssistantMessage('', 'stop');
        s.push({ type: 'start', partial });
        s.push({ type: 'thinking_start', contentIndex: 0, partial });
        signal.addEventListener('abort', () => {
          const err = makeAssistantMessage('', 'aborted', 'stalled');
          s.push({ type: 'error', reason: 'aborted', error: err });
          s.end(err);
        }, { once: true });
      } else if (attempts === 2) {
        // Attempt 2 fails with transient 503.
        const err = makeAssistantMessage('', 'error', '503 Service Unavailable');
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

test('streamWithRetry does not retry non-retryable 404 errors or failures after text has already streamed', async () => {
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

  let attemptsMid = 0;
  const sMid = streamWithRetry({
    model: mockModel,
    maxRetries: 2,
    retryDelayMs: 5,
    streamFactory: () => {
      attemptsMid++;
      const s = createAssistantMessageEventStream();
      const partial = makeAssistantMessage('часть ответа', 'stop');
      const err = makeAssistantMessage('', 'error', 'Connection interrupted');
      s.push({ type: 'start', partial });
      s.push({ type: 'text_delta', contentIndex: 0, delta: 'часть ответа', partial });
      s.push({ type: 'error', reason: 'error', error: err });
      s.end(err);
      return s;
    },
  });
  const rMid = await sMid.result();
  assert.equal(attemptsMid, 1);
  assert.equal(rMid.stopReason, 'error');
});

test('HarnessAgent auto-retries when upstream drops connection on first attempt and notifies TelegramLiveStream', async () => {
  let reqCount = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) {}
    reqCount++;
    if (reqCount === 1) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Service temporarily overloaded' } }));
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
      LLM_MAX_RETRIES: '2', LLM_RETRY_DELAY_MS: '100', SANDBOX_ENABLED: 'false',
    });
    const context = new ChatContext();
    const msg = { chatId: -1, userId: 5, messageId: 800, text: 'тали привет', timestamp: Date.now(), revision: 1 };
    context.add(msg);
    const agent = new HarnessAgent({ config, context, worker: {}, database: {}, moderation: {} });

    const progress = [];
    const run = {
      message: msg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false,
      onProgress: (ev) => progress.push(ev),
    };
    const out = await agent.run(run);
    assert.equal(out, 'Сработало со второй попытки :)');
    assert.equal(reqCount, 2);
    assert.equal(run.meta.retries, 1);
    assert(progress.some((p) => p.type === 'retry' && p.attempt === 2 && p.totalAttempts === 3));

    // Verify TelegramLiveStream renders retry notice cleanly.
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
    live.onProgress({ type: 'retry', attempt: 2, totalAttempts: 3 });
    await new Promise((r) => setTimeout(r, 15));
    assert(sent.some((t) => t.includes('модель подвисла, пробую снова (2/3)')));
    live.stop();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
