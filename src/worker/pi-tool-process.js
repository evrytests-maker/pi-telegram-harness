import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { killJobProcesses } from './job-processes.js';

const childPath = fileURLToPath(new URL('./pi-tool-child.js', import.meta.url));
// Module loading needs read access too. Production images contain no credentials under /app.
const applicationRoot = fileURLToPath(new URL('../../', import.meta.url));

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY'];

function proxyEnvironment() {
  const env = {};
  for (const key of PROXY_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function childEnvironment(root, gid, sharedUidForTests) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    HOME: root, TMPDIR: root, PWD: root, SHELL: '/bin/bash',
    PI_EXPECTED_GID: String(gid), PI_SHARED_UID_TEST: sharedUidForTests ? '1' : '0',
    PI_PRODUCTION: process.env.NODE_ENV === 'production' ? '1' : '0',
    ...proxyEnvironment(),
  };
}

function rootPidSafe(pid) {
  return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid;
}

function killRootProcess(child) {
  if (!rootPidSafe(child.pid)) return;
  // This fallback is synchronous and deliberately independent of /proc availability.
  try { process.kill(child.pid, 'SIGKILL'); } catch { /* already exited */ }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
}

function terminationError(message) {
  const error = new Error(message);
  error.code = 'SANDBOX_CLEANUP_FAILED';
  return error;
}

async function withDeadline(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Cleanup deadline exceeded')), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Exported separately for deterministic control-flow tests with a child that never emits close. */
export function manageToolChild({ child, job, timeoutMs, signal,
  cleanupFn = killJobProcesses, killRoot = () => killRootProcess(child),
  terminationMs = 1000, cleanupTimeoutMs = 2200 }) {
  let cleanupPromise;
  const cleanup = () => {
    if (!cleanupPromise) {
      const current = Promise.resolve().then(() => cleanupFn(job));
      cleanupPromise = current;
      // Rejections and false results must not be cached forever: close/finalization may retry.
      const clear = () => { if (cleanupPromise === current) cleanupPromise = null; };
      current.then(clear, clear);
    }
    return cleanupPromise;
  };

  return new Promise((resolve, reject) => {
    let response;
    let failure;
    let settled = false;
    let outputBytes = 0;
    let diagnosticText = '';
    let timer;
    let forcedTimer;
    const cleanupListeners = () => {
      clearTimeout(timer);
      clearTimeout(forcedTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(error);
    };
    const stop = (error) => {
      if (settled) return;
      failure ||= error;
      killRoot();
      cleanup().catch(() => {});
      if (!forcedTimer) {
        forcedTimer = setTimeout(() => {
          killRoot();
          cleanup().catch(() => {});
          fail(terminationError('Sandbox termination deadline exceeded; session UID quarantined'));
        }, terminationMs);
      }
    };
    const onAbort = () => stop(new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => stop(new Error('Pi tool execution timed out')), timeoutMs);

    const diagnostic = (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes <= 65536) diagnosticText += chunk.toString('utf8');
      else stop(new Error('Pi tool diagnostic output exceeded its limit'));
    };
    child.stdout.on('data', diagnostic);
    child.stderr.on('data', diagnostic);
    child.once('message', (message) => { response = message; });
    child.on('error', (error) => stop(error));
    child.once('close', async () => {
      if (settled) return;
      clearTimeout(timer);
      clearTimeout(forcedTimer);
      forcedTimer = null;
      killRoot();
      let cleaned = false;
      try { cleaned = await withDeadline(cleanup(), cleanupTimeoutMs); }
      catch { cleaned = false; }
      if (settled) return;
      if (!cleaned) return fail(terminationError('Sandbox process cleanup failed; session UID quarantined'));
      if (failure) return fail(failure);
      if (!response || response.ok !== true) {
        return fail(new Error(response?.error || `Pi tool execution failed${diagnosticText ? `: ${diagnosticText.trim()}` : ''}`));
      }
      settled = true;
      cleanupListeners();
      resolve(response.value);
    });
    if (signal?.aborted) onAbort();
  });
}

export async function runPiTool({ root, uid, gid, name, args, options, timeoutMs, signal, sharedUidForTests = false }) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid sandbox execution deadline');
  const child = spawn(process.execPath, [
    '--permission', `--allow-fs-read=${root}`, `--allow-fs-write=${root}`,
    `--allow-fs-read=${applicationRoot}`,
    ...(process.env.NODE_ENV === 'production' ? ['--allow-fs-read=/usr/local/lib/node_modules/npm'] : []),
    ...(name === 'bash' && process.env.NODE_ENV === 'production' && process.env.PI_PROXY_NETWORK === '1' && process.env.HTTPS_PROXY ? ['--allow-net'] : []),
    // safe-files.js only uses these magic links for descriptors it opened with O_NOFOLLOW.
    '--allow-fs-read=/proc/self/fd', '--allow-fs-write=/proc/self/fd',
    '--allow-child-process', '--disable-proto=throw', '--max-old-space-size=96', childPath,
  ], {
    cwd: root, uid, gid, env: childEnvironment(root, gid, sharedUidForTests), detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const managed = manageToolChild({
    child, job: { uid, rootPid: child.pid, sharedUidForTests }, timeoutMs, signal,
  });
  const searchPath = process.env.NODE_ENV === 'production'
    ? '/usr/local/bin:/usr/bin:/bin' : process.env.PATH;
  try {
    child.send({ name, args, options: { ...options, searchPath } }, (error) => {
      if (error) child.emit('error', error);
    });
  } catch (error) { child.emit('error', error); }
  return managed;
}
