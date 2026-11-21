import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { get_encoding } from 'tiktoken';
import { INSTRUCTIONS_TOKEN_LIMIT } from './config.js';

export const DEFAULT_INSTRUCTIONS_DIR = fileURLToPath(new URL('../instructions/', import.meta.url));
export const SYSTEM_FILES = ['AGENTS.md'];
export const PREFILL_FILE = 'assistant-prefill.txt';

export function buildPrompt(config = {}) {
  const directory = resolve(config.INSTRUCTIONS_DIR || DEFAULT_INSTRUCTIONS_DIR);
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
  const encoder = get_encoding('cl100k_base');
  try {
    const count = encoder.encode(text).length;
    if (count > INSTRUCTIONS_TOKEN_LIMIT) throw new Error(`System prompt + prefill: ${count} cl100k tokens; maximum ${INSTRUCTIONS_TOKEN_LIMIT}`);
    return { text, prefill, tokens: count, directory };
  } finally { encoder.free(); }
}
