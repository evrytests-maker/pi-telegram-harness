export class WorkerClient {
  constructor(config) { this.config = config; this.pending = 0; this.tail = Promise.resolve(); }

  async request(path, body, { binary = false, signal } = {}) {
    const c = this.config;
    if (this.pending >= c.OCR_MAX_QUEUE) throw new Error('Очередь изолированного обработчика заполнена');
    this.pending++;
    const task = this.tail.then(async () => {
      signal?.throwIfAborted();
      const timeout = path === '/ocr' ? c.OCR_TIMEOUT_MS + 5000 : c.SANDBOX_TIMEOUT_MS + 3000;
      const response = await fetch(new URL(path, c.WORKER_URL), {
        method: 'POST', headers: { authorization: `Bearer ${c.WORKER_TOKEN}`, 'content-type': binary ? 'application/octet-stream' : 'application/json' },
        body: binary ? body : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      });
      if (!response.ok) throw new Error(`Изолированный обработчик недоступен (${response.status})`);
      return response.json();
    });
    this.tail = task.catch(() => {});
    try { return await task; } finally { this.pending--; }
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
