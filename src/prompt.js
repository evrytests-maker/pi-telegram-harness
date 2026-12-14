import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { INSTRUCTIONS_TOKEN_LIMIT } from './config.js';
import { estimateTokens } from './chat-session.js';

export const DEFAULT_INSTRUCTIONS_DIR = fileURLToPath(new URL('../instructions/', import.meta.url));
export const DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR = fileURLToPath(new URL('../instructions-universal/', import.meta.url));
export const SYSTEM_FILES = ['AGENTS.md'];
export const PREFILL_FILE = 'assistant-prefill.txt';

const PROMPT_CACHE_MAX = 16;
const promptCache = new Map();

export function resolveInstructionsTarget(config = {}, options = {}) {
  const cfg = config ?? {};
  const rawMode = options?.mode ?? (cfg.BOT_MODE || 'moderator');
  if (rawMode !== 'moderator' && rawMode !== 'universal') {
    throw new Error(`Invalid instruction mode: ${rawMode}`);
  }
  const directory = rawMode === 'universal'
    ? resolve(cfg.UNIVERSAL_INSTRUCTIONS_DIR || DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR)
    : resolve(cfg.INSTRUCTIONS_DIR || DEFAULT_INSTRUCTIONS_DIR);
  return { mode: rawMode, directory };
}

export function buildPrompt(config = {}, options = {}) {
  const { mode, directory } = resolveInstructionsTarget(config, options);
  const cacheKey = `${mode}:${directory}`;
  const trackedFiles = [...SYSTEM_FILES, PREFILL_FILE];
  const sigParts = [];
  for (const name of trackedFiles) {
    const path = join(directory, name);
    try {
      const st = statSync(path);
      if (st.size > 32768) throw new Error('file exceeds 32 KiB');
      sigParts.push(`${name}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`);
    } catch (error) {
      promptCache.delete(cacheKey);
      throw new Error(`Cannot load instruction file ${path}: ${error.code || error.message}`);
    }
  }
  const sig = sigParts.join('|');
  const cached = promptCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value;
  }
  promptCache.delete(cacheKey);

  const read = (name) => {
    const path = join(directory, name);
    try {
      if (statSync(path).size > 32768) throw new Error('file exceeds 32 KiB');
      const content = readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim();
      if (!content) throw new Error('file is empty');
      return content;
    } catch (error) {
      throw new Error(`Cannot load instruction file ${path}: ${error.code || error.message}`);
    }
  };
  // Explicit order; README and reference files never become part of the model prompt.
  const system = SYSTEM_FILES.map(read).join('\n\n');
  const prefill = read(PREFILL_FILE);
  if (prefill.length > 600) throw new Error('assistant-prefill.txt must contain 1–2 short sentences (<=600 chars)');
  // Keep the role reminder editable, but place it in system instructions rather than
  // a provider-dependent initial assistant turn or an API-specific tail prefill.
  const text = `${system}\n\n## Role reminder\n${prefill}`;
  const count = estimateTokens(text);
  if (count > INSTRUCTIONS_TOKEN_LIMIT) throw new Error(`System prompt + prefill: ${count} cl100k tokens; maximum ${INSTRUCTIONS_TOKEN_LIMIT}`);
  const value = { text, prefill, tokens: count, directory, mode };
  promptCache.set(cacheKey, { sig, value });
  while (promptCache.size > PROMPT_CACHE_MAX) {
    promptCache.delete(promptCache.keys().next().value);
  }
  return value;
}
