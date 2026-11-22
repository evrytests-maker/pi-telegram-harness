import { createAssistantMessageEventStream, isRetryableAssistantError } from '@earendil-works/pi-ai';
import { redactSecrets } from './stream.js';

const NON_RETRYABLE_PATTERN = /(?:^|[^0-9])(400|401|403|404|422)(?:$|[^0-9])|invalid_request_error|authentication_error|permission_error|not_found_error|context_length_exceeded|context token budget exceeded|credit balance|insufficient_quota|billing|invalid api key/i;
const RETRYABLE_PATTERN = /(?:^|[^0-9])(408|429|500|502|503|504|520|522|524|529)(?:$|[^0-9])|overloaded|rate[_ -]?limit|too many requests|api_error|server_error|internal[_ -]?error|internal server error|temporar|timeout|timed[_ -]?out|headers_timeout|body_timeout|stall|econnreset|econnrefused|epipe|etimedout|enotfound|ehostunreach|socket|network|fetch failed|undici|err_stream|premature close|unexpected end|\beof\b|stream closed|stream aborted|connection closed|connection interrupted|connection reset|other side closed|terminated|bad[_ -]?gateway|service[_ -]?unavailable|gateway[_ -]?timeout|upstream|downstream|try again|capacity|busy|empty response/i;

export function isRetryableStreamError(message) {
  if (!message) return false;
  if (isRetryableAssistantError(message)) return true;
  const err = String(message.errorMessage || '').trim();
  if (!err) return message.stopReason === 'error' || message.stopReason === 'aborted';
  const hasTransientStatus = /(?:^|[^0-9])(408|429|5\d\d)(?:$|[^0-9])/.test(err);
  if (NON_RETRYABLE_PATTERN.test(err) && !hasTransientStatus) return false;
  return RETRYABLE_PATTERN.test(err);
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

function raceWithTimeout(promise, ms, signal, onTimeout) {
  if ((!ms || ms <= 0) && !signal) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason || new Error('Request aborted'));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    if (ms && ms > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = onTimeout?.() || new Error(`Stream stalled after ${ms}ms`);
        reject(err);
      }, ms);
      timer.unref?.();
    }

    Promise.resolve(promise).then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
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

          receivedContent = true;
          outer.push(event);
        }
      } catch (err) {
        thrownError = err;
      } finally {
        outerSignal?.removeEventListener('abort', onOuterAbort);
        if (stalled || thrownError) {
          // Non-blocking cleanup so a stuck upstream iterator cannot block retry.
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

      const retryable = stalled || Boolean(thrownError) || isRetryableStreamError(syntheticErrMsg);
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
