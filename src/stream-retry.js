import {
  createAssistantMessageEventStream,
  isContextOverflow,
  isRetryableAssistantError,
  retryDelayMs as piRetryDelayMs,
} from '@earendil-works/pi-ai';
import { sleep } from '@earendil-works/pi-ai/utils/sleep';
import { raceWithAbortSignal } from '@earendil-works/pi-ai/utils/abort';
import { redactSecrets } from './stream.js';

const NON_RETRYABLE_PATTERN = /(?:^|[\s(:=])(?:400|401|403|404|422)(?=$|[\s.,;:}\)])|invalid_request_error|authentication_error|permission_error|not_found_error|context_length_exceeded|context token budget exceeded|credit balance|insufficient_quota|billing|usage limit|GoUsageLimitError|"code"\s*:\s*"?1308(?![0-9])|invalid api key|unauthorized|forbidden/i;
const RETRYABLE_PATTERN = /(?:^|(?:http|status|code|error)[\s:=]*)(?:408|429|500|502|503|504|520|522|524|529)(?=$|[\s.,;:}\)])|overloaded|rate[_ -]?limit|too many requests|api_error|server_error|internal[_ -]?error|internal server error|temporar|timeout|timed[_ -]?out|headers_timeout|body_timeout|stall|econnreset|econnrefused|epipe|etimedout|enotfound|ehostunreach|socket|network|fetch failed|undici|err_stream|premature close|unexpected end|\beof\b|stream closed|stream aborted|connection closed|connection interrupted|connection reset|other side closed|terminated|bad[_ -]?gateway|service[_ -]?unavailable|gateway[_ -]?timeout|upstream|downstream|try again|capacity|busy|empty response/i;
const SUBSTANTIVE_EVENT_TYPES = new Set(['thinking_delta', 'text_delta', 'toolcall_start', 'toolcall_delta', 'toolcall_end']);

export function isRetryableStreamError(message) {
  if (!message) return false;
  if (isContextOverflow(message)) return false;
  const err = String(message.errorMessage || '').trim();
  if (!err) return message.stopReason === 'error' || message.stopReason === 'aborted';
  if (NON_RETRYABLE_PATTERN.test(err)) return false;
  if (isRetryableAssistantError(message)) return true;
  return RETRYABLE_PATTERN.test(err);
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  const effectiveSignal = signal || new AbortController().signal;
  return sleep(ms, effectiveSignal);
}

function raceWithTimeout(promise, ms, signal, onTimeout) {
  const op = Promise.resolve(promise);
  if (signal?.aborted) {
    void op.catch(() => {});
    return Promise.reject(signal.reason || new Error('Request aborted'));
  }
  if ((!ms || ms <= 0) && !signal) return op;
  const stepController = new AbortController();
  let timer = null;
  const onOuterAbort = () => stepController.abort(signal.reason || new Error('Request aborted'));
  signal?.addEventListener('abort', onOuterAbort, { once: true });
  if (ms && ms > 0) {
    timer = setTimeout(() => {
      const err = onTimeout?.() || new Error(`Stream stalled after ${ms}ms`);
      stepController.abort(err);
    }, ms);
    timer.unref?.();
  }
  return raceWithAbortSignal(op, stepController.signal).finally(() => {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onOuterAbort);
  });
}

function makeErrorMessage(model, stopReason, errorMessage) {
  return {
    role: 'assistant',
    content: [],
    api: model?.api || 'openai-completions',
    provider: model?.provider || 'custom',
    model: model?.id || 'unknown',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

/**
 * Wraps a Pi `streamSimple` call with active per-chunk stall breaking and
 * automatic retries on transient provider errors, disconnects, or hangs anywhere
 * before `done` (including mid-stream text/toolcall drops, since no tool executes
 * and no final message is committed until `done`).
 * Guarantees at most one `start` event is forwarded to `pi-agent-core`.
 */
export function streamWithRetry({
  streamFactory,
  model,
  outerSignal,
  maxRetries = 3,
  retryDelayMs = 1000,
  firstChunkTimeoutMs = 0,
  stallTimeoutMs = 0,
  onRetry = null,
  logger = null,
  logContext = {},
}) {
  const outer = createAssistantMessageEventStream();
  const totalAttempts = Math.max(1, (Number.isFinite(maxRetries) ? Math.floor(maxRetries) : 0) + 1);
  const effectiveFirstMs = Number.isFinite(firstChunkTimeoutMs) && firstChunkTimeoutMs > 0 ? firstChunkTimeoutMs : 0;
  const effectiveStallMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : 0;

  (async () => {
    let emittedStart = false;

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      if (outerSignal?.aborted) {
        const msg = makeErrorMessage(model, 'aborted', 'Request aborted');
        outer.push({ type: 'error', reason: 'aborted', error: msg });
        outer.end(msg);
        return;
      }

      const attemptController = new AbortController();
      let stalled = false;
      let stalledPhase = 'first_chunk';
      let stalledAfterMs = effectiveFirstMs || effectiveStallMs;

      const onOuterAbort = () => attemptController.abort(new Error('Request aborted'));
      outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

      let terminalEvent = null;
      let thrownError = null;
      let receivedEvents = 0;
      let receivedContent = false;
      let iter = null;

      try {
        const firstMs = effectiveFirstMs || effectiveStallMs;
        const inner = await raceWithTimeout(
          Promise.resolve().then(() => streamFactory(attemptController.signal)),
          firstMs,
          outerSignal,
          () => {
            stalled = true;
            stalledPhase = 'first_chunk';
            stalledAfterMs = firstMs;
            const err = new Error(`Stream stalled (first_chunk) after ${firstMs}ms`);
            attemptController.abort(err);
            return err;
          },
        );
        iter = inner[Symbol.asyncIterator]();

        while (true) {
          // Anthropic/proxy adapters emit `start` (`message_start`) BEFORE the model
          // finishes prompt processing / reasoning warmup. Keep the longer
          // `firstChunkTimeoutMs` until the first real content/thinking/tool chunk arrives!
          const waitMs = !receivedContent ? firstMs : (effectiveStallMs || effectiveFirstMs);
          const phase = !receivedContent ? 'first_chunk' : 'mid_stream';
          const step = await raceWithTimeout(
            iter.next(),
            waitMs,
            outerSignal,
            () => {
              stalled = true;
              stalledPhase = phase;
              stalledAfterMs = waitMs;
              const err = new Error(`Stream stalled (${phase}) after ${waitMs}ms`);
              attemptController.abort(err);
              return err;
            },
          );
          if (step.done) break;
          const event = step.value;
          receivedEvents += 1;

          if (event.type === 'error') {
            terminalEvent = event;
            break;
          }
          if (event.type === 'done') {
            terminalEvent = event;
            break;
          }

          if (event.type === 'start') {
            if (emittedStart) continue;
            emittedStart = true;
            outer.push(event);
            continue;
          }

          if (SUBSTANTIVE_EVENT_TYPES.has(event.type)) {
            receivedContent = true;
          }
          outer.push(event);
        }
      } catch (err) {
        thrownError = err;
      } finally {
        outerSignal?.removeEventListener('abort', onOuterAbort);
        if (terminalEvent?.type !== 'done') {
          if (!attemptController.signal.aborted) attemptController.abort();
          // Non-blocking cleanup so a stuck or errored upstream iterator cannot leak or block retry.
          Promise.resolve().then(() => iter?.return?.()).catch(() => {});
        }
      }

      // Clean completion!
      if (terminalEvent?.type === 'done') {
        outer.push(terminalEvent);
        outer.end(terminalEvent.message);
        return;
      }

      // Outer abort is always terminal.
      if (outerSignal?.aborted) {
        const msg = terminalEvent?.error || makeErrorMessage(model, 'aborted', 'Request aborted');
        outer.push({ type: 'error', reason: 'aborted', error: msg });
        outer.end(msg);
        return;
      }

      const errorText = stalled
        ? `Stream stalled (${stalledPhase}) after ${Math.round(stalledAfterMs / 1000)}s without chunks`
        : redactSecrets(terminalEvent?.error?.errorMessage || thrownError?.message || 'Connection interrupted').slice(0, 240);

      const syntheticErrMsg = terminalEvent?.error
        ? { ...terminalEvent.error, ...(stalled ? { stopReason: 'error', errorMessage: errorText } : {}) }
        : makeErrorMessage(model, 'error', errorText);

      const retryable = stalled || isRetryableStreamError(syntheticErrMsg);
      const canRetry = attempt < totalAttempts && retryable;

      if (!canRetry) {
        logger?.warn?.({
          ...logContext,
          model: `${model?.provider || 'custom'}/${model?.id || 'unknown'}`,
          attempt,
          totalAttempts,
          stalled,
          retryable,
          receivedEvents,
          stopReason: syntheticErrMsg.stopReason,
          err: errorText,
        }, 'LLM stream failed permanently');
        const reason = syntheticErrMsg.stopReason === 'aborted' ? 'aborted' : 'error';
        outer.push({ type: 'error', reason, error: syntheticErrMsg });
        outer.end(syntheticErrMsg);
        return;
      }

      const delayMs = piRetryDelayMs({ baseDelayMs: retryDelayMs, maxAgentDelayMs: 10000 }, attempt);
      logger?.warn?.({
        ...logContext,
        model: `${model?.provider || 'custom'}/${model?.id || 'unknown'}`,
        attempt,
        nextAttempt: attempt + 1,
        totalAttempts,
        stalled,
        receivedEvents,
        delayMs,
        err: errorText,
      }, 'LLM stream stalled or failed; retrying');

      try {
        onRetry?.({
          attempt: attempt + 1,
          totalAttempts,
          stalled,
          delayMs,
          reason: errorText,
        });
      } catch { /* ignore UI progress hook errors */ }

      try {
        await sleepAbortable(delayMs, outerSignal);
      } catch {
        const msg = makeErrorMessage(model, 'aborted', 'Request aborted during retry backoff');
        outer.push({ type: 'error', reason: 'aborted', error: msg });
        outer.end(msg);
        return;
      }
    }
  })().catch((err) => {
    const msg = makeErrorMessage(model, 'error', redactSecrets(err?.message || String(err)).slice(0, 240));
    outer.push({ type: 'error', reason: 'error', error: msg });
    outer.end(msg);
  });

  return outer;
}
