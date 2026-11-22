import { createAssistantMessageEventStream, isRetryableAssistantError } from '@earendil-works/pi-ai';
import { redactSecrets } from './stream.js';

const EXTRA_RETRYABLE_PATTERN = /\b(429|500|502|503|504|520|522|524|overloaded|rate.?limit|temporar|timeout|timed.?out|stall|econnreset|econnrefused|epipe|etimedout|socket|network|fetch failed|premature close|unexpected end|stream closed|connection closed|connection interrupted|other side closed|terminated|bad gateway|service unavailable)\b/i;
const NON_RETRYABLE_STATUS = /\b(400|401|403|404|422)\b/;

export function isRetryableStreamError(message) {
  if (!message) return false;
  if (isRetryableAssistantError(message)) return true;
  const err = String(message.errorMessage || '');
  if (!err) return false;
  if (NON_RETRYABLE_STATUS.test(err) && !/\b(429|5\d\d)\b/.test(err)) return false;
  return EXTRA_RETRYABLE_PATTERN.test(err);
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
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
 * Wraps a Pi `streamSimple` call with per-attempt stall detection and automatic
 * retries on transient provider errors / hangs before substantive output is emitted.
 * Guarantees at most one `start` event is forwarded to `pi-agent-core`.
 */
export function streamWithRetry({
  streamFactory,
  model,
  outerSignal,
  maxRetries = 2,
  retryDelayMs = 1500,
  firstChunkTimeoutMs = 90000,
  stallTimeoutMs = 45000,
  onRetry = null,
  logger = null,
  logContext = {},
}) {
  const outer = createAssistantMessageEventStream();
  const totalAttempts = Math.max(1, (Number.isFinite(maxRetries) ? Math.floor(maxRetries) : 0) + 1);
  const effectiveFirstMs = Number.isFinite(firstChunkTimeoutMs) && firstChunkTimeoutMs > 0 ? firstChunkTimeoutMs : 0;
  const effectiveStallMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : 0;

  (async () => {
    let forwardedSubstantive = false;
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
      let stalledAfterMs = effectiveFirstMs;
      let stallTimer = null;

      const clearStall = () => {
        if (stallTimer) {
          clearTimeout(stallTimer);
          stallTimer = null;
        }
      };

      const armStall = (ms, phase) => {
        clearStall();
        if (!ms) return;
        stallTimer = setTimeout(() => {
          stalled = true;
          stalledPhase = phase;
          stalledAfterMs = ms;
          attemptController.abort(new Error(`Stream stalled (${phase}) after ${ms}ms`));
        }, ms);
        stallTimer.unref?.();
      };

      const onOuterAbort = () => attemptController.abort(new Error('Request aborted'));
      outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

      let terminalEvent = null;
      let thrownError = null;
      let receivedEvents = 0;

      try {
        armStall(effectiveFirstMs || effectiveStallMs, 'first_chunk');
        const inner = await streamFactory(attemptController.signal);
        for await (const event of inner) {
          receivedEvents += 1;
          armStall(effectiveStallMs || effectiveFirstMs, 'mid_stream');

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

          if (
            event.type === 'text_delta'
            || event.type === 'toolcall_start'
            || event.type === 'toolcall_delta'
            || event.type === 'toolcall_end'
          ) {
            forwardedSubstantive = true;
          }
          outer.push(event);
        }
      } catch (err) {
        thrownError = err;
      } finally {
        clearStall();
        outerSignal?.removeEventListener('abort', onOuterAbort);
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

      const canRetry = attempt < totalAttempts
        && !forwardedSubstantive
        && (stalled || Boolean(thrownError) || isRetryableStreamError(syntheticErrMsg));

      if (!canRetry) {
        const reason = syntheticErrMsg.stopReason === 'aborted' ? 'aborted' : 'error';
        outer.push({ type: 'error', reason, error: syntheticErrMsg });
        outer.end(syntheticErrMsg);
        return;
      }

      const delayMs = Math.min(10000, Math.round(retryDelayMs * (2 ** (attempt - 1))));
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
