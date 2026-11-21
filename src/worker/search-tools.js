import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { basename } from 'node:path';
import { createGrepTool, createFindTool } from '@earendil-works/pi-coding-agent';
import { openSearchTarget, closeSearchTarget } from './safe-files.js';

const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_PROCESS_OUTPUT_BYTES = 1024 * 1024;

function searchEnvironment(root, searchPath) {
  return {
    PATH: searchPath, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
    HOME: root, TMPDIR: root, PWD: root,
  };
}

function decode(value) {
  if (typeof value?.text === 'string') return value.text;
  if (typeof value?.bytes === 'string') return Buffer.from(value.bytes, 'base64').toString('utf8');
  return '';
}

async function runSearch({ executable, args, target, root, searchPath, signal, onLine }) {
  let child;
  try {
    child = spawn(executable, args, {
      cwd: target.stats.isDirectory() ? target.path : root,
      env: searchEnvironment(root, searchPath), detached: true,
      // Keep the pinned descriptor available while rg/fd resolves /proc/self/fd/N.
      stdio: ['ignore', 'pipe', 'pipe', target.handle.fd],
    });
  } catch (error) {
    throw new Error(`Search tool unavailable: ${error.message}`);
  }
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  let processBytes = 0;
  let stopped = false;
  const kill = () => {
    stopped = true;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
  };
  const onAbort = () => kill();
  signal?.addEventListener('abort', onAbort, { once: true });
  lines.on('line', (line) => { if (!stopped) onLine(line, kill); });
  child.stdout.on('data', (chunk) => {
    processBytes += chunk.length;
    if (processBytes > MAX_PROCESS_OUTPUT_BYTES) kill();
  });
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-16384); });
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  }).finally(() => {
    lines.close();
    signal?.removeEventListener('abort', onAbort);
  });
  if (signal?.aborted) throw new Error('Operation aborted');
  if (!stopped && code !== 0 && code !== 1) throw new Error(stderr.trim() || 'Search tool failed');
}

function result(text) {
  return { content: [{ type: 'text', text: text || 'No matches found' }] };
}

export function createSecureGrepTool(root, maxFileBytes, searchPath) {
  const base = createGrepTool(root);
  return {
    name: base.name, label: base.label, description: base.description, parameters: base.parameters,
    async execute(_id, { pattern, path = '.', glob, ignoreCase, literal, context = 0, limit = 100 }, signal) {
      const target = await openSearchTarget(root, path);
      const directory = target.stats.isDirectory();
      const effectiveLimit = Math.max(1, Math.min(1000, Math.floor(limit || 100)));
      const contextLines = Math.max(0, Math.min(100, Math.floor(context || 0)));
      const args = ['--no-config', '--json', '--line-number', '--color=never', '--hidden',
        '--max-columns=4096', '--max-columns-preview', `--max-filesize=${maxFileBytes}`];
      if (ignoreCase) args.push('--ignore-case');
      if (literal) args.push('--fixed-strings');
      if (glob) args.push('--glob', glob.replace(/^(!?)(?:\.\/)+/, '$1'));
      if (contextLines) args.push('--context', String(contextLines));
      // spawn remaps the pinned descriptor to child FD 3, not its parent number.
      args.push('--', pattern, directory ? '.' : '/proc/self/fd/3');
      const output = [];
      let bytes = 0;
      let matches = 0;
      try {
        await runSearch({ executable: 'rg', args, target, root, searchPath, signal, onLine(line, stop) {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          if (!['match', 'context'].includes(event.type)) return;
          const data = event.data;
          const file = decode(data?.path);
          const lineNumber = data?.line_number;
          if (!file || !Number.isFinite(lineNumber)) return;
          let display = directory ? file.replace(/^\.\//, '') : basename(path);
          const separator = event.type === 'match' ? ':' : '-';
          const row = `${display}${separator}${lineNumber}${separator} ${decode(data?.lines).replace(/\r?\n?$/, '')}`;
          bytes += Buffer.byteLength(row) + 1;
          if (bytes <= MAX_OUTPUT_BYTES) output.push(row);
          if (event.type === 'match') matches++;
          if (matches >= effectiveLimit || bytes > MAX_OUTPUT_BYTES) stop();
        } });
      } finally {
        await closeSearchTarget(target);
      }
      if (matches >= effectiveLimit || bytes > MAX_OUTPUT_BYTES) output.push('[Search output limit reached]');
      return result(output.join('\n'));
    },
  };
}

export function createSecureFindTool(root, searchPath) {
  const base = createFindTool(root);
  return {
    name: base.name, label: base.label, description: base.description, parameters: base.parameters,
    async execute(_id, { pattern, path = '.', limit = 1000 }, signal) {
      const target = await openSearchTarget(root, path, { directory: true });
      const effectiveLimit = Math.max(1, Math.min(5000, Math.floor(limit || 1000)));
      const args = ['--color=never', '--hidden', '--no-require-git', '--glob',
        '--max-results', String(effectiveLimit + 1)];
      if (pattern.includes('/')) args.push('--full-path');
      args.push('--', pattern, '.');
      const output = [];
      let bytes = 0;
      try {
        await runSearch({ executable: 'fd', args, target, root, searchPath, signal, onLine(line, stop) {
          const normalized = line.replace(/\r$/, '').trim().replace(/^\.\//, '');
          if (!normalized) return;
          bytes += Buffer.byteLength(normalized) + 1;
          if (output.length < effectiveLimit && bytes <= MAX_OUTPUT_BYTES) output.push(normalized);
          if (output.length >= effectiveLimit || bytes > MAX_OUTPUT_BYTES) stop();
        } });
      } finally {
        await closeSearchTarget(target);
      }
      if (bytes > MAX_OUTPUT_BYTES) output.push('[Find output limit reached]');
      return { content: [{ type: 'text', text: output.join('\n') || '(no files)' }] };
    },
  };
}
