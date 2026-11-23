import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { DEFAULT_INSTRUCTIONS_DIR } from './prompt.js';

const text = z.string().trim().min(1).max(5000);
const definitions = {
  read_context: ['limit', 'before'],
  web_search: ['query'],
  read_web: ['url'],
  ping_admin: ['category'],
  emergency_mute: ['category', 'deleteMessage'],
  moderate_mute: ['userId', 'category', 'seconds', 'deleteMessage', 'reason'],
  delete_message: ['messageId', 'messageIds', 'userId', 'all', 'lastCount', 'fromMessageId', 'toMessageId', 'includeCurrent', 'reason', 'category'],
  request_moderation: ['action', 'userId', 'category', 'seconds'],
  staff_moderate: ['action', 'userId', 'seconds', 'untilIso', 'reason'],
  bot_reports: ['action', 'chatId', 'hours', 'mode', 'limit', 'reportId'],
  read: ['path', 'offset', 'limit'],
  write: ['path', 'content'],
  edit: ['path', 'edits'],
  bash: ['command', 'timeout'],
  grep: ['pattern', 'path', 'glob', 'ignoreCase', 'literal', 'context', 'limit'],
  find: ['pattern', 'path', 'limit'],
  ls: ['path', 'limit'],
  send_file: ['path', 'caption', 'filename'],
  admin_database: ['action', 'noteId', 'text'],
};
const schema = z.strictObject(Object.fromEntries(Object.entries(definitions).map(([name, parameters]) => [name,
  z.strictObject({ label: text, description: text, parameters: z.strictObject(Object.fromEntries(parameters.map((p) => [p, text]))) }),
])));

export function loadToolInstructions(config = {}) {
  const path = join(resolve(config.INSTRUCTIONS_DIR || DEFAULT_INSTRUCTIONS_DIR), 'tools.json');
  let data;
  try {
    if (statSync(path).size > 131072) throw new Error('file exceeds 128 KiB');
    data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) { throw new Error(`Cannot load tool instructions ${path}: ${error.code || error.message}`); }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new Error(`Invalid tools.json: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

export function defineTool(instructions, name, properties, required, execute) {
  const entry = instructions[name];
  return {
    name, label: entry.label, description: entry.description,
    parameters: {
      type: 'object', additionalProperties: false, required,
      properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, { ...value, description: entry.parameters[key] }])),
    },
    execute: async (_id, args, signal) => ({ content: [{ type: 'text', text: JSON.stringify(await execute(args, signal)) }], details: {} }),
  };
}
