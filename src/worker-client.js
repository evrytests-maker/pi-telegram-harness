export class WorkerClient {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.ocrPending = 0;
    this.piPending = 0;
    this.piQueue = [];
    this.ocrQueue = [];
    this.visionQueue = [];
    this.ocrDispatching = false;
    this.piDispatching = false;
  }

  get pending() {
    return this.ocrPending + this.piPending;
  }

  _drainOcr() {
    if (this.ocrDispatching) return;
    const next = this.visionQueue.shift() || this.ocrQueue.shift();
    if (!next) return;
    this.ocrDispatching = true;
    next.onStart?.();
    Promise.resolve()
      .then(next.run)
      .then(next.resolve, next.reject)
      .finally(() => {
        this.ocrDispatching = false;
        this._drainOcr();
      });
  }

  _drainPi() {
    if (this.piDispatching) return;
    const next = this.piQueue.shift();
    if (!next) return;
    this.piDispatching = true;
    next.onStart?.();
    Promise.resolve()
      .then(next.run)
      .then(next.resolve, next.reject)
      .finally(() => {
        this.piDispatching = false;
        this._drainPi();
      });
  }

  async request(path, body, { binary = false, signal } = {}) {
    signal?.throwIfAborted();
    const c = this.config;
    const isVision = path === '/vision-prepare';
    const isOcr = path === '/ocr' || isVision;
    const maxOcrQueue = c.OCR_MAX_QUEUE ?? 6;
    const maxPiQueue = Math.max(4, (c.PI_SESSION_MAX ?? 4) * 2);

    if (isOcr) {
      if (this.ocrPending >= maxOcrQueue) throw new Error('Очередь OCR изолированного обработчика заполнена');
      this.ocrPending++;
    } else {
      if (this.piPending >= maxPiQueue) throw new Error('Очередь песочницы изолированного обработчика заполнена');
      this.piPending++;
    }

    let released = false;
    const releasePending = () => {
      if (released) return;
      released = true;
      if (isOcr) this.ocrPending--;
      else this.piPending--;
    };

    const execute = async () => {
      signal?.throwIfAborted();
      const timeout = isOcr ? (c.OCR_TIMEOUT_MS ?? 25000) + 5000 : (c.SANDBOX_TIMEOUT_MS ?? 8000) + 6000;
      const response = await this.fetchImpl(new URL(path, c.WORKER_URL), {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${c.WORKER_TOKEN}`,
          'content-type': binary ? 'application/octet-stream' : 'application/json',
        },
        body: binary ? body : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      });
      if (!response.ok) {
        response.body?.cancel?.().catch?.(() => {});
        throw new Error(`Изолированный обработчик недоступен (${response.status})`);
      }
      return response.json();
    };

    try {
      return await new Promise((resolve, reject) => {
        const queue = isVision ? this.visionQueue : isOcr ? this.ocrQueue : this.piQueue;
        const onQueuedAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx === -1) return;
          queue.splice(idx, 1);
          releasePending();
          reject(signal.reason ?? new Error('Aborted'));
        };
        const entry = {
          run: execute,
          resolve,
          reject,
          onStart: () => {
            signal?.removeEventListener('abort', onQueuedAbort);
          },
        };
        if (signal) {
          if (signal.aborted) {
            releasePending();
            return reject(signal.reason ?? new Error('Aborted'));
          }
          signal.addEventListener('abort', onQueuedAbort, { once: true });
        }
        queue.push(entry);
        if (isOcr) this._drainOcr();
        else this._drainPi();
      });
    } finally {
      releasePending();
    }
  }

  createPiSession(allowed, sessionIdOrOptions, maybeOptions) {
    if (!this.config.SANDBOX_ENABLED) throw new Error('Sandbox выключен');
    let sessionId;
    let privileged = false;
    if (typeof sessionIdOrOptions === 'string') {
      sessionId = sessionIdOrOptions;
      privileged = Boolean(maybeOptions?.privileged);
    } else if (sessionIdOrOptions && typeof sessionIdOrOptions === 'object') {
      sessionId = typeof sessionIdOrOptions.sessionId === 'string' ? sessionIdOrOptions.sessionId : undefined;
      privileged = Boolean(sessionIdOrOptions.privileged);
    }
    const payload = { allowed };
    if (sessionId) payload.sessionId = sessionId;
    if (privileged) payload.privileged = true;
    return this.request('/pi/session', payload);
  }

  executePiTool(id, name, args, signal) { return this.request('/pi/tool', { id, name, args }, { signal }); }
  readPiFile(id, path, signal) { return this.request('/pi/read-file', { id, path }, { signal }); }
  closePiSession(id) { return this.request('/pi/close', { id }); }
  ocr(buffer, signal) { return this.request('/ocr', buffer, { binary: true, signal }); }

  async prepareVision(imageBuffer, optionsOrMime = {}) {
    if (!Buffer.isBuffer(imageBuffer) || !imageBuffer.length) return null;
    const signal = typeof optionsOrMime === 'object' && optionsOrMime ? optionsOrMime.signal : undefined;
    const mimeType = typeof optionsOrMime === 'string'
      ? optionsOrMime
      : (typeof optionsOrMime?.mimeType === 'string' ? optionsOrMime.mimeType : '');
    try {
      const result = await this.request('/vision-prepare', {
        imageBase64: imageBuffer.toString('base64'),
        mimeType,
      }, { signal });
      if (!result || typeof result.data !== 'string' || !result.data.length || typeof result.mimeType !== 'string') {
        return null;
      }
      return { type: 'image', data: result.data, mimeType: result.mimeType };
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    }
  }
}
