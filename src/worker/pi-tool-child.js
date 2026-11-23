import { constants } from 'node:fs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  createReadTool, createWriteTool, createEditTool, createBashTool, createLsTool,
} from '@earendil-works/pi-coding-agent';
import {
  secureAccess, secureReadFile, secureWriteFile, secureMkdir, secureStat, secureReaddir,
} from './safe-files.js';
import { createSecureGrepTool, createSecureFindTool } from './search-tools.js';
import { guardPiToolGroups } from './group-guard.js';

// Do not trust libuv's setuid/setgid ordering: verify the actual kernel credentials
// before accepting any tool request. Production accepts only [] or [expectedGid].
guardPiToolGroups();

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY'];

function proxyEnvironment() {
  const env = {};
  for (const key of PROXY_ENV_KEYS) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function cleanEnvironment(root) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    HOME: root, TMPDIR: root, PWD: root, SHELL: '/bin/bash',
    ...proxyEnvironment(),
  };
}

function bashOperations({ root, defaultTimeoutMs, maxTimeoutMs }) {
  return {
    exec: (command, cwd, { onData, signal, timeout }) => new Promise((resolvePromise, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'));
      const requested = timeout === undefined ? defaultTimeoutMs : Number(timeout) * 1000;
      if (!Number.isFinite(requested) || requested <= 0) return reject(new Error('Invalid bash timeout'));
      const timeoutMs = Math.min(requested, maxTimeoutMs);
      const child = spawn('/bin/bash', ['-c', command], {
        cwd, env: cleanEnvironment(cwd), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let settled = false;
      let bytes = 0;
      let timer;
      const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ } };
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      const fail = (error) => {
        if (settled) return;
        settled = true; cleanup(); kill(); reject(error);
      };
      const onAbort = () => fail(new Error('aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => fail(new Error(`timeout:${Math.ceil(timeoutMs / 1000)}`)), timeoutMs);
      const data = (chunk) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) return fail(new Error('Shell output exceeded 2 MiB'));
        onData(chunk);
      };
      child.stdout.on('data', data);
      child.stderr.on('data', data);
      child.once('error', fail);
      child.once('close', (code, signalName) => {
        if (settled) return;
        settled = true; cleanup(); kill();
        resolvePromise({ exitCode: code ?? (signalName ? 128 : null) });
      });
    }),
  };
}

function createTool(name, options) {
  const { root, maxFileBytes } = options;
  const read = (path) => secureReadFile(root, path, maxFileBytes);
  const write = (path, content) => secureWriteFile(root, path, content, maxFileBytes);
  switch (name) {
    case 'read': return createReadTool(root, { autoResizeImages: false, operations: {
      access: (path) => secureAccess(root, path, constants.R_OK), readFile: read,
      detectImageMimeType: async () => null,
    } });
    case 'write': return createWriteTool(root, { operations: {
      mkdir: (path) => secureMkdir(root, path), writeFile: write,
    } });
    case 'edit': return createEditTool(root, { operations: {
      access: (path) => secureAccess(root, path, constants.R_OK | constants.W_OK), readFile: read, writeFile: write,
    } });
    case 'bash': return createBashTool(root, {
      exposeSessionEnvironment: false,
      spawnHook: ({ command }) => ({ command, cwd: root, env: cleanEnvironment(root) }),
      operations: bashOperations(options),
    });
    case 'grep': return createSecureGrepTool(root, maxFileBytes, options.searchPath);
    case 'find': return createSecureFindTool(root, options.searchPath);
    case 'ls': return createLsTool(root, { operations: {
      exists: async (path) => {
        try { await secureStat(root, path); return true; }
        catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      },
      stat: (path) => secureStat(root, path),
      readdir: (path) => secureReaddir(root, path),
    } });
    default: throw new Error('Pi tool is not allowed');
  }
}

process.once('message', async (request) => {
  let response;
  try {
    const tool = createTool(request.name, request.options);
    const value = await tool.execute(randomUUID(), request.args);
    response = { ok: true, value };
  } catch (error) {
    response = { ok: false, error: error instanceof Error ? (error.message || 'Pi tool execution failed') : 'Pi tool execution failed' };
  }
  if (!process.connected) return;
  await new Promise((resolve) => process.send(response, resolve));
  process.disconnect();
});
