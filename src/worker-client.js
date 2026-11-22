export class WorkerClient {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.ocrPending = 0;
    this.piPending = 0;
    this.piQueue = [];
    this.ocrQueue = [];
    this.dispatching = false;
  }

  get pending() {
    return this.ocrPending + this.piPending;
  }

  _drain() {
    if (this.dispatching) return;
    const next = this.piQueue.shift() || this.ocrQueue.shift();
    if (!next) return;
    this.dispatching = true;
    Promise.resolve()
      .then(next.run)
      .then(next.resolve, next.reject)
      .finally(() => {
        this.dispatching = false;
        this._drain();
      });
  }

  async request(path, body, { binary = false, signal } = {}) {
    const c = this.config;
    const isOcr = path === '/ocr';
    const maxOcrQueue = c.OCR_MAX_QUEUE ?? 6;
    const maxPiQueue = Math.max(4, (c.PI_SESSION_MAX ?? 4) * 2);

    if (isOcr) {
      if (this.ocrPending >= maxOcrQueue) throw new Error('Очередь OCR изолированного обработчика заполнена');
      this.ocrPending++;
    } else {
      if (this.piPending >= maxPiQueue) throw new Error('Очередь песочницы изолированного обработчика заполнена');
      this.piPending++;
    }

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
        const entry = { run: execute, resolve, reject };
        if (isOcr) this.ocrQueue.push(entry);
        else this.piQueue.push(entry);
        this._drain();
      });
    } finally {
      if (isOcr) this.ocrPending--;
      else this.piPending--;
    }
  }

  createPiSession(allowed, sessionId) {
    if (!this.config.SANDBOX_ENABLED) throw new Error('Sandbox выключен');
    return this.request('/pi/session', sessionId ? { allowed, sessionId } : { allowed });
  }

  executePiTool(id, name, args, signal) { return this.request('/pi/tool', { id, name, args }, { signal }); }
  readPiFile(id, path, signal) { return this.request('/pi/read-file', { id, path }, { signal }); }
  closePiSession(id) { return this.request('/pi/close', { id }); }
  ocr(buffer, signal) { return this.request('/ocr', buffer, { binary: true, signal }); }
}
