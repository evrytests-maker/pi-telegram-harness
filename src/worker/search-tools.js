import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { basename } from 'node:path';
import {
  createGrepTool, createFindTool, DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine,
} from '@earendil-works/pi-coding-agent';
import { openSearchTarget, closeSearchTarget } from './safe-files.js';

const MAX_PROCESS_OUTPUT_BYTES = 1024 * 1024;
const MAX_BUFFER_BYTES = DEFAULT_MAX_BYTES + 16384;
const GREP_LINE_TRUNCATION_CHARS = 500;

function searchEnvironment(root, searchPath) {
  return {
    PATH: searchPath || '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8',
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
    if (error?.code === 'ENOENT') throw error;
    throw new Error(`Search tool unavailable: ${error.message}`);
  }
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  let processBytes = 0;
  let stopped = false;
  const kill = () => {
    stopped = true;
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
    }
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
    if (child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already exited */ }
    }
  });
  if (signal?.aborted) throw new Error('Operation aborted');
  if (!stopped && code !== 0 && code !== 1) throw new Error(stderr.trim() || 'Search tool failed');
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
      if (glob) args.push(`--glob=${glob.replace(/^(!?)(?:\.\/)+/, '$1')}`);
      if (contextLines) args.push(`--context=${contextLines}`);
      // spawn remaps the pinned descriptor to child FD 3, not its parent number.
      args.push('--', pattern, directory ? '.' : '/proc/self/fd/3');

      const output = [];
      let outputBytes = 0;
      let outputLineCount = 0;
      let matches = 0;
      let matchLimitReached = false;
      let linesTruncated = false;
      let limitHit = false;
      let lastFile = '';
      let trailingContextEnd = 0;

      const pushLine = (file, lineNumber, rawText, isMatch) => {
        lastFile = file;
        const display = directory ? file.replace(/^\.\//, '') : basename(path);
        const sanitized = rawText.replace(/\r?\n?$/, '');
        const { text: truncatedText, wasTruncated } = truncateLine(sanitized);
        if (wasTruncated) linesTruncated = true;
        const separator = isMatch ? ':' : '-';
        const row = `${display}${separator}${lineNumber}${separator} ${truncatedText}`;
        if (outputBytes - 1 <= DEFAULT_MAX_BYTES) output.push(row);
        outputBytes += Buffer.byteLength(row, 'utf8') + 1;
        outputLineCount++;
      };

      try {
        await runSearch({ executable: 'rg', args, target, root, searchPath, signal, onLine(line, stop) {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          const isMatch = event.type === 'match';
          if (!isMatch && event.type !== 'context') return;
          const data = event.data;
          const file = decode(data?.path);
          const lineNumber = data?.line_number;
          if (!file || !Number.isFinite(lineNumber)) return;
          const lineText = decode(data?.lines);

          if (!limitHit) {
            pushLine(file, lineNumber, lineText, isMatch);
            if (outputBytes > MAX_BUFFER_BYTES) { stop(); return; }
            if (!isMatch) return;
            matches++;
            if (matches >= effectiveLimit) {
              limitHit = true;
              trailingContextEnd = lineNumber + contextLines;
            }
            return;
          }

          const inWindow = file === lastFile && lineNumber <= trailingContextEnd;
          if (inWindow) pushLine(file, lineNumber, lineText, false);
          if (isMatch) matchLimitReached = true;
          if (outputBytes > MAX_BUFFER_BYTES || (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd))) {
            stop();
          }
        } });
      } finally {
        await closeSearchTarget(target);
      }

      if (matches === 0) {
        return { content: [{ type: 'text', text: 'No matches found' }], details: undefined };
      }

      const truncation = truncateHead(output.join('\n'), { maxLines: Number.MAX_SAFE_INTEGER });
      truncation.totalLines = outputLineCount;
      truncation.totalBytes = Math.max(0, outputBytes - 1);

      let text = truncation.content;
      const details = {};
      const notices = [];
      if (matchLimitReached) {
        notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
        details.matchLimitReached = effectiveLimit;
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = truncation;
      }
      if (linesTruncated) {
        notices.push(`Some lines truncated to ${GREP_LINE_TRUNCATION_CHARS} chars. Use read tool to see full lines`);
        details.linesTruncated = true;
      }
      if (notices.length > 0) text += `\n\n[${notices.join('. ')}]`;

      return {
        content: [{ type: 'text', text }],
        details: Object.keys(details).length > 0 ? details : undefined,
      };
    },
  };
}

async function openFindDirectory(root, targetPath) {
  try {
    return await openSearchTarget(root, targetPath, { directory: true });
  } catch (error) {
    if (error?.code === 'ENOTDIR') {
      // On Linux, open(O_DIRECTORY | O_NOFOLLOW) on a symlink yields ENOTDIR instead of ELOOP.
      // Probing with O_NOFOLLOW (without O_DIRECTORY) surfaces the exact "Symbolic links" error.
      let probe;
      try {
        probe = await openSearchTarget(root, targetPath);
      } finally {
        await closeSearchTarget(probe);
      }
      throw new Error('Not a directory');
    }
    throw error;
  }
}

export function createSecureFindTool(root, searchPath) {
  return createFindTool(root, {
    operations: {
      async exists(targetPath) {
        let target;
        try {
          target = await openFindDirectory(root, targetPath);
          return true;
        } catch (error) {
          if (error?.code === 'ENOENT') return false;
          throw error;
        } finally {
          await closeSearchTarget(target);
        }
      },
      async glob(pattern, cwd, options = {}) {
        const target = await openFindDirectory(root, cwd);
        const maxResults = Math.max(1, Math.min(5001, Math.floor(options.limit || 1001)));
        let effectivePattern = String(pattern ?? '');
        const isPathPattern = effectivePattern.includes('/');
        if (isPathPattern && !effectivePattern.startsWith('/') && !effectivePattern.startsWith('**/') && effectivePattern !== '**') {
          effectivePattern = `**/${effectivePattern}`;
        }
        const args = ['--color=never', '--hidden', '--no-require-git', '--glob',
          '--max-results', String(maxResults)];
        for (const ignored of options.ignore ?? []) {
          if (typeof ignored !== 'string' || !ignored) continue;
          const cleaned = ignored.replace(/^\*\*\//, '').replace(/\/\*\*$/, '');
          if (cleaned) args.push(`--exclude=${cleaned}`);
        }
        if (isPathPattern) args.push('--full-path');
        args.push('--', effectivePattern, '.');

        const output = [];
        let bytes = 0;
        const executeFd = async (executable) => {
          output.length = 0;
          bytes = 0;
          await runSearch({
            executable, args, target, root, searchPath,
            onLine(line, stop) {
              const normalized = line.replace(/\r$/, '').trim().replace(/^\.\//, '');
              if (!normalized) return;
              bytes += Buffer.byteLength(normalized, 'utf8') + 1;
              if (output.length < maxResults) output.push(normalized);
              if (output.length >= maxResults || bytes > MAX_BUFFER_BYTES) stop();
            },
          });
        };

        try {
          try {
            await executeFd('fd');
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            await executeFd('fdfind');
          }
          return output;
        } finally {
          await closeSearchTarget(target);
        }
      },
    },
  });
}
