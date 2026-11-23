import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PI_TOOL_NAMES, PiSessionManager } from './pi-session.js';

const token = process.env.WORKER_TOKEN;
if (!token || token.length < 32) throw new Error('WORKER_TOKEN must contain >=32 characters');
if (process.getuid() !== 0) throw new Error('Worker controller needs root to drop child UID; see compose.yaml');
const expected = Buffer.from(`Bearer ${token}`);
const ocrLanguages = process.env.OCR_LANGUAGES || 'rus+eng';
const ocrLangPath = process.env.OCR_LANG_PATH || '/opt/tessdata';
const maxBytes = Number(process.env.OCR_MAX_BYTES || 6000000);
const ocrTimeout = Number(process.env.OCR_TIMEOUT_MS || 25000);
const sandboxTimeout = Number(process.env.SANDBOX_TIMEOUT_MS || 8000);
const piMaxFileBytes = Number(process.env.PI_MAX_FILE_BYTES || 4194304);
const configuredTools = (process.env.PI_WORKER_TOOLS || PI_TOOL_NAMES.join(',')).split(',').map((name) => name.trim()).filter(Boolean);
if (![maxBytes, ocrTimeout, sandboxTimeout, piMaxFileBytes].every((value) => Number.isSafeInteger(value) && value > 0)
  || maxBytes > 15000000 || ocrTimeout > 60000 || sandboxTimeout > 15000 || piMaxFileBytes > 10485760) {
  throw new Error('Invalid worker byte/time limits');
}
if (!configuredTools.length || new Set(configuredTools).size !== configuredTools.length
  || configuredTools.some((name) => !PI_TOOL_NAMES.includes(name))) throw new Error('PI_WORKER_TOOLS contains an invalid tool list');
const piSessions = new PiSessionManager({
  serverAllowed: configuredTools,
  maxSessions: Number(process.env.PI_SESSION_MAX || 4),
  idleMs: Number(process.env.PI_SESSION_IDLE_MS || 1800000),
  maxFileBytes: piMaxFileBytes,
  defaultTimeoutMs: sandboxTimeout,
  maxTimeoutMs: Math.max(1000, Math.min(sandboxTimeout, 15000)),
});
let busy = false;

async function body(req, limit, signal) {
  const chunks = []; let size = 0;
  const onAbort = () => req.destroy();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const chunk of req) {
      signal?.throwIfAborted();
      size += chunk.length;
      if (size > limit) throw new Error('Body too large');
      chunks.push(chunk);
    }
    signal?.throwIfAborted();
    return Buffer.concat(chunks);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

function recognize(buffer, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('OCR aborted'));
    const child = spawn(process.execPath, [fileURLToPath(new URL('./ocr-child.js', import.meta.url))], {
      uid: 10001, gid: 10001, cwd: '/workspace', detached: true,
      env: { LANG: 'C.UTF-8', PI_EXPECTED_GID: '10001', PI_PRODUCTION: '1', OCR_LANGUAGES: ocrLanguages, OCR_LANG_PATH: ocrLangPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let output = '';
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ } };
    const onAbort = () => kill();
    const timer = setTimeout(kill, ocrTimeout);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => { output += chunk; if (output.length > 100000) kill(); });
    child.stderr.resume(); // OCR diagnostics may contain input; never persist them.
    child.stdin.on('error', () => {});
    child.once('error', (err) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(err); });
    child.once('close', (code) => {
      clearTimeout(timer); signal?.removeEventListener('abort', onAbort); kill();
      if (signal?.aborted) return reject(new Error('OCR aborted'));
      if (code !== 0) return reject(new Error('OCR failed or timed out'));
      try { resolve(JSON.parse(output)); } catch { reject(new Error('Invalid OCR output')); }
    });
    child.stdin.end(buffer);
  });
}

function sanitizeToolError(error, sessionRoot) {
  let text = String(error?.message || error || 'Tool execution failed').trim();
  if (sessionRoot) text = text.replaceAll(sessionRoot, '/workspace');
  text = text.replace(/\/workspace\/pi-session-[^/\s:'"]+(?:\/work)?/g, '/workspace');
  text = text.replace(/\bBearer\s+[^\s'"]+/gi, 'Bearer ***');
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (text || 'Tool execution failed').slice(0, 500);
}

const server = createServer(async (req, res) => {
  const reply = (status, result) => {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
  };
  if (req.url === '/health' && req.method === 'GET') return reply(200, { ok: true });
  const authorization = Buffer.from(req.headers.authorization || '');
  if (authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) return reply(401, { error: 'Unauthorized' });
  if (req.method !== 'POST' || !['/ocr', '/pi/session', '/pi/tool', '/pi/read-file', '/pi/close'].includes(req.url)) return reply(404, { error: 'Not found' });
  if (busy) return reply(429, { error: 'Worker busy' });
  busy = true;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  const onDisconnect = () => { if (!res.writableEnded) onAbort(); };
  req.once('aborted', onAbort);
  res.once('close', onDisconnect);
  const timeout = req.url === '/ocr' ? ocrTimeout + 1000 : sandboxTimeout + 4000;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    if (req.url === '/ocr') return reply(200, await recognize(await body(req, maxBytes, controller.signal), controller.signal));
    const request = JSON.parse((await body(req, piMaxFileBytes * 2 + 50000, controller.signal)).toString('utf8'));
    if (req.url === '/pi/session') return reply(200, await piSessions.create(request.allowed, request.sessionId));
    if (typeof request.id !== 'string') throw new Error('Invalid Pi session ID');
    if (req.url === '/pi/close') return reply(200, { closed: await piSessions.close(request.id) });
    if (req.url === '/pi/read-file') {
      if (typeof request.path !== 'string') throw new Error('Invalid Pi file path');
      return reply(200, await piSessions.get(request.id).readFile(request.path));
    }
    if (typeof request.name !== 'string') throw new Error('Invalid Pi tool name');
    const session = piSessions.get(request.id);
    try {
      const output = await session.execute(request.name, request.args, controller.signal);
      reply(200, output);
    } catch (toolError) {
      if (
        toolError?.code === 'SANDBOX_CLEANUP_FAILED'
        || toolError?.message === 'Pi session is closed'
        || toolError?.message === 'Pi session is busy'
        || /^Pi tool is not allowed/i.test(String(toolError?.message || ''))
      ) {
        throw toolError;
      }
      reply(200, {
        isError: true,
        content: [{ type: 'text', text: sanitizeToolError(toolError, session.root) }],
      });
    }
  } catch {
    reply(400, { error: 'Job failed: invalid input, permission denied, limit exceeded, or runtime unavailable' });
  } finally {
    clearTimeout(timer);
    req.removeListener('aborted', onAbort);
    res.removeListener('close', onDisconnect);
    busy = false;
  }
});
server.requestTimeout = Math.max(65000, ocrTimeout + 5000);
server.headersTimeout = 10000;
server.listen(8080, '0.0.0.0');
let workerStopping = false;
const workerShutdown = async () => {
  if (workerStopping) return;
  workerStopping = true;
  server.close();
  await piSessions.closeAll().catch(() => {});
  process.exit(0);
};
process.once('SIGINT', workerShutdown);
process.once('SIGTERM', workerShutdown);
