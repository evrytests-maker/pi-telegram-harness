import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmod, chown, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PI_TOOL_NAMES, PiSessionManager } from './pi-session.js';
import { killJobProcesses } from './job-processes.js';

const OCR_UID = 10001;
const OCR_GID = 10001;
const ALLOWED_POST_PATHS = new Set(['/ocr', '/vision-prepare', '/pi/session', '/pi/tool', '/pi/read-file', '/pi/close']);

export function hashBearerToken(value) {
  return createHash('sha256').update(String(value || '')).digest();
}

export function isValidAuthorization(header, expectedDigest) {
  const actualDigest = hashBearerToken(header);
  return timingSafeEqual(actualDigest, expectedDigest);
}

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

function sanitizeToolError(error, sessionRoot) {
  let text = String(error?.message || error || 'Tool execution failed').trim();
  if (sessionRoot) text = text.replaceAll(sessionRoot, '/workspace');
  text = text.replace(/\/workspace\/pi-session-[^/\s:'"]+(?:\/work)?/g, '/workspace');
  text = text.replace(/\bBearer\s+[^\s'"]+/gi, 'Bearer ***');
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (text || 'Tool execution failed').slice(0, 500);
}

export function createWorkerServer(options = {}) {
  const env = options.env || process.env;
  const sharedUidForTests = options.allowSharedUidForTests === true;
  const token = options.token ?? env.WORKER_TOKEN;
  if (!token || token.length < 32) throw new Error('WORKER_TOKEN must contain >=32 characters');

  if (sharedUidForTests) {
    if (process.env.NODE_ENV === 'production' || process.getuid() === 0) {
      throw new Error('Shared UID mode is restricted to explicit non-root tests');
    }
  } else {
    if (process.getuid() !== 0) throw new Error('Worker controller needs root to drop child UID; see compose.yaml');
    if (typeof process.getuid === 'function' && process.getuid() === 0 && typeof process.setgroups === 'function') {
      process.setgroups([]);
    }
  }

  const expectedDigest = hashBearerToken(`Bearer ${token}`);
  const ocrLanguages = options.ocrLanguages ?? (env.OCR_LANGUAGES || 'rus+eng');
  const ocrLangPath = options.ocrLangPath ?? (env.OCR_LANG_PATH || '/opt/tessdata');
  const maxBytes = Number(options.maxBytes ?? (env.OCR_MAX_BYTES || 6000000));
  const ocrTimeout = Number(options.ocrTimeout ?? (env.OCR_TIMEOUT_MS || 25000));
  const sandboxTimeout = Number(options.sandboxTimeout ?? (env.SANDBOX_TIMEOUT_MS || 8000));
  const piMaxFileBytes = Number(options.piMaxFileBytes ?? (env.PI_MAX_FILE_BYTES || 4194304));
  const workspaceRoot = options.workspaceRoot || (sharedUidForTests ? tmpdir() : '/workspace');
  const configuredTools = (options.configuredTools ?? (env.PI_WORKER_TOOLS || PI_TOOL_NAMES.join(',')).split(','))
    .map((name) => name.trim()).filter(Boolean);
  if (![maxBytes, ocrTimeout, sandboxTimeout, piMaxFileBytes].every((value) => Number.isSafeInteger(value) && value > 0)
    || maxBytes > 15000000 || ocrTimeout > 60000 || sandboxTimeout > 15000 || piMaxFileBytes > 10485760) {
    throw new Error('Invalid worker byte/time limits');
  }
  if (!configuredTools.length || new Set(configuredTools).size !== configuredTools.length
    || configuredTools.some((name) => !PI_TOOL_NAMES.includes(name))) throw new Error('PI_WORKER_TOOLS contains an invalid tool list');

  const piSessions = options.piSessions || new PiSessionManager({
    root: workspaceRoot,
    serverAllowed: configuredTools,
    maxSessions: Number(options.maxSessions ?? (env.PI_SESSION_MAX || 4)),
    idleMs: Number(options.idleMs ?? (env.PI_SESSION_IDLE_MS || 1800000)),
    maxFileBytes: piMaxFileBytes,
    defaultTimeoutMs: sandboxTimeout,
    maxTimeoutMs: Math.max(1000, Math.min(sandboxTimeout, 15000)),
    allowSharedUidForTests: sharedUidForTests,
  });

  const isRoot = !sharedUidForTests && typeof process.getuid === 'function' && process.getuid() === 0;
  let ocrBusy = false;
  let piBusy = false;

  async function runIsolatedMediaChild({ scriptUrl, prefix, inputBuffer, envExtra, maxOutputBytes, timeoutMs, signal, label }) {
    if (signal?.aborted) throw new Error(`${label} aborted`);
    const jobTmp = await mkdtemp(join(workspaceRoot, `${prefix}-`));
    let childPid = 0;
    try {
      await chmod(jobTmp, 0o700);
      if (isRoot) await chown(jobTmp, OCR_UID, OCR_GID);
      const spawnOptions = {
        cwd: jobTmp,
        detached: true,
        env: {
          LANG: 'C.UTF-8',
          HOME: jobTmp,
          TMPDIR: jobTmp,
          ...(isRoot
            ? { PI_EXPECTED_GID: String(OCR_GID), PI_PRODUCTION: '1' }
            : { PI_SHARED_UID_TEST: '1', PI_PRODUCTION: '0' }),
          ...envExtra,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      };
      if (isRoot) {
        spawnOptions.uid = OCR_UID;
        spawnOptions.gid = OCR_GID;
      }

      return await new Promise((resolvePromise, reject) => {
        if (signal?.aborted) return reject(new Error(`${label} aborted`));
        const child = spawn(process.execPath, [fileURLToPath(scriptUrl)], spawnOptions);
        childPid = child.pid || 0;
        let output = '';
        let overflow = false;
        const killImmediate = () => {
          if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { /* exited */ }
          }
        };
        const onAbort = () => killImmediate();
        const timer = setTimeout(killImmediate, timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', (chunk) => {
          output += chunk.toString('utf8');
          if (output.length > maxOutputBytes) {
            overflow = true;
            killImmediate();
          }
        });
        child.stderr.resume(); // Media diagnostics may contain untrusted input; never persist them.
        child.stdin.on('error', () => {});
        child.once('error', (err) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          killImmediate();
          reject(err);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          killImmediate();
          if (signal?.aborted) return reject(new Error(`${label} aborted`));
          if (overflow) return reject(new Error(`${label} output exceeded limit`));
          if (code !== 0) return reject(new Error(`${label} failed or timed out`));
          try { resolvePromise(JSON.parse(output)); } catch { reject(new Error(`Invalid ${label} output`)); }
        });
        child.stdin.end(inputBuffer);
      });
    } finally {
      if (isRoot) {
        await killJobProcesses({ uid: OCR_UID, rootPid: childPid, sharedUidForTests: false }).catch(() => {});
      } else if (childPid) {
        try { process.kill(-childPid, 'SIGKILL'); } catch { /* exited */ }
        await killJobProcesses({ uid: process.getuid(), rootPid: childPid, sharedUidForTests: true }).catch(() => {});
      }
      await rm(jobTmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  const recognize = options.recognize || ((buffer, signal) => runIsolatedMediaChild({
    scriptUrl: new URL('./ocr-child.js', import.meta.url),
    prefix: 'ocr',
    inputBuffer: buffer,
    envExtra: { OCR_LANGUAGES: ocrLanguages, OCR_LANG_PATH: ocrLangPath },
    maxOutputBytes: 100000,
    timeoutMs: ocrTimeout,
    signal,
    label: 'OCR',
  }));

  const prepareVision = options.prepareVision || ((buffer, mimeType, signal) => runIsolatedMediaChild({
    scriptUrl: new URL('./vision-child.js', import.meta.url),
    prefix: 'vision',
    inputBuffer: buffer,
    envExtra: {
      OCR_MAX_BYTES: String(maxBytes),
      ...(mimeType ? { VISION_MIME_HINT: String(mimeType).slice(0, 64) } : {}),
    },
    maxOutputBytes: 6 * 1024 * 1024,
    timeoutMs: ocrTimeout,
    signal,
    label: 'Vision',
  }));

  const server = createServer(async (req, res) => {
    const reply = (status, result) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    };
    if (req.url === '/health' && req.method === 'GET') return reply(200, { ok: true });
    if (!isValidAuthorization(req.headers.authorization || '', expectedDigest)) return reply(401, { error: 'Unauthorized' });
    if (req.method !== 'POST' || !ALLOWED_POST_PATHS.has(req.url)) return reply(404, { error: 'Not found' });

    const isOcrSlot = req.url === '/ocr' || req.url === '/vision-prepare';
    if (isOcrSlot) {
      if (ocrBusy) return reply(429, { error: 'Worker busy' });
      ocrBusy = true;
    } else {
      if (piBusy) return reply(429, { error: 'Worker busy' });
      piBusy = true;
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    const onDisconnect = () => { if (!res.writableEnded) onAbort(); };
    req.once('aborted', onAbort);
    res.once('close', onDisconnect);
    const timeout = isOcrSlot ? ocrTimeout + 1000 : sandboxTimeout + 4000;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      if (req.url === '/ocr') {
        return reply(200, await recognize(await body(req, maxBytes, controller.signal), controller.signal));
      }
      if (req.url === '/vision-prepare') {
        const visionBodyLimit = Math.ceil(maxBytes * 4 / 3) + 4096;
        const request = JSON.parse((await body(req, visionBodyLimit, controller.signal)).toString('utf8'));
        if (!request || typeof request.imageBase64 !== 'string' || !request.imageBase64.length) {
          throw new Error('Invalid vision image payload');
        }
        if (request.mimeType !== undefined && typeof request.mimeType !== 'string') {
          throw new Error('Invalid vision mimeType');
        }
        const imageBuffer = Buffer.from(request.imageBase64, 'base64');
        if (!imageBuffer.length || imageBuffer.length > maxBytes) {
          throw new Error('Vision image exceeds size limit');
        }
        return reply(200, await prepareVision(imageBuffer, request.mimeType || '', controller.signal));
      }

      const request = JSON.parse((await body(req, piMaxFileBytes * 2 + 50000, controller.signal)).toString('utf8'));
      if (req.url === '/pi/session') {
        return reply(200, await piSessions.create(request.allowed, {
          sessionId: request.sessionId,
          privileged: Boolean(request.privileged),
        }));
      }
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
    } catch (error) {
      if (error?.status === 429 || error?.code === 'PI_SESSION_BUSY') {
        return reply(429, { error: 'Worker busy' });
      }
      reply(400, { error: 'Job failed: invalid input, permission denied, limit exceeded, or runtime unavailable' });
    } finally {
      clearTimeout(timer);
      req.removeListener('aborted', onAbort);
      res.removeListener('close', onDisconnect);
      if (isOcrSlot) ocrBusy = false;
      else piBusy = false;
    }
  });

  server.requestTimeout = Math.max(65000, ocrTimeout + 5000);
  server.headersTimeout = 10000;

  const close = async () => {
    await new Promise((resolveClose) => server.close(() => resolveClose()));
    await piSessions.closeAll().catch(() => {});
  };

  return { server, piSessions, close };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { server, close } = createWorkerServer();
  server.listen(8080, '0.0.0.0');
  let workerStopping = false;
  const workerShutdown = async () => {
    if (workerStopping) return;
    workerStopping = true;
    await close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', workerShutdown);
  process.once('SIGTERM', workerShutdown);
}
