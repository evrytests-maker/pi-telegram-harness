import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { resolveInstructionsTarget } from './prompt.js';

const text = z.string().trim().min(1).max(5000);

const COMMON_TOOL_DEFINITIONS = {
  read_context: ['limit', 'before'],
  web_search: ['query'],
  read_web: ['url'],
  read: ['path', 'offset', 'limit'],
  write: ['path', 'content'],
  edit: ['path', 'edits'],
  bash: ['command', 'timeout'],
  grep: ['pattern', 'path', 'glob', 'ignoreCase', 'literal', 'context', 'limit'],
  find: ['pattern', 'path', 'limit'],
  ls: ['path', 'limit'],
  send_file: ['path', 'caption', 'filename'],
  admin_database: ['action', 'scope', 'query', 'noteId', 'text', 'limit'],
};

const MODERATION_ONLY_TOOL_DEFINITIONS = {
  ping_admin: ['category'],
  emergency_mute: ['category', 'deleteMessage'],
  moderate_mute: ['userId', 'category', 'seconds', 'deleteMessage', 'reason'],
  delete_message: ['messageId', 'messageIds', 'userId', 'all', 'lastCount', 'fromMessageId', 'toMessageId', 'includeCurrent', 'reason', 'category'],
  request_moderation: ['action', 'userId', 'category', 'seconds'],
  staff_moderate: ['action', 'userId', 'seconds', 'untilIso', 'reason'],
  bot_reports: ['action', 'chatId', 'hours', 'mode', 'limit', 'reportId'],
  chat_memory: ['action', 'scope', 'userId', 'username', 'displayName', 'category', 'query', 'memoryId', 'text', 'limit'],
};

export const UNIVERSAL_TOOL_NAMES = Object.freeze(Object.keys(COMMON_TOOL_DEFINITIONS));
export const MODERATION_TOOL_NAMES = Object.freeze(Object.keys(MODERATION_ONLY_TOOL_DEFINITIONS));
export const MODERATOR_TOOL_NAMES = Object.freeze([...UNIVERSAL_TOOL_NAMES, ...MODERATION_TOOL_NAMES]);

const buildSchema = (definitions) => z.strictObject(
  Object.fromEntries(Object.entries(definitions).map(([name, parameters]) => [
    name,
    z.strictObject({
      label: text,
      description: text,
      parameters: z.strictObject(Object.fromEntries(parameters.map((p) => [p, text]))),
    }),
  ])),
);

const schemas = {
  moderator: buildSchema({ ...COMMON_TOOL_DEFINITIONS, ...MODERATION_ONLY_TOOL_DEFINITIONS }),
  universal: buildSchema(COMMON_TOOL_DEFINITIONS),
};

const TOOLS_CACHE_MAX = 16;
const toolInstructionsCache = new Map();

export function loadToolInstructions(config = {}, options = {}) {
  const { mode, directory } = resolveInstructionsTarget(config, options);
  const path = join(directory, 'tools.json');
  const cacheKey = `${mode}:${path}`;
  let sig;
  try {
    const st = statSync(path);
    if (st.size > 131072) throw new Error('file exceeds 128 KiB');
    sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  } catch (error) {
    toolInstructionsCache.delete(cacheKey);
    throw new Error(`Cannot load tool instructions ${path}: ${error.code || error.message}`);
  }
  const cached = toolInstructionsCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.value;
  }
  toolInstructionsCache.delete(cacheKey);

  let data;
  try {
    data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) { throw new Error(`Cannot load tool instructions ${path}: ${error.code || error.message}`); }
  const parsed = schemas[mode].safeParse(data);
  if (!parsed.success) {
    throw new Error(`Invalid tools.json: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  toolInstructionsCache.set(cacheKey, { sig, value: parsed.data });
  while (toolInstructionsCache.size > TOOLS_CACHE_MAX) {
    toolInstructionsCache.delete(toolInstructionsCache.keys().next().value);
  }
  return parsed.data;
}

export function defineTool(instructions, name, properties, required, execute) {
  const entry = instructions[name];
  if (!entry) throw new Error(`Unknown tool instruction: ${name}`);
  return {
    name, label: entry.label, description: entry.description,
    parameters: {
      type: 'object', additionalProperties: false, required,
      properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, { ...value, description: entry.parameters[key] }])),
    },
    execute: async (_id, args, signal) => ({ content: [{ type: 'text', text: JSON.stringify(await execute(args, signal)) }], details: {} }),
  };
}
