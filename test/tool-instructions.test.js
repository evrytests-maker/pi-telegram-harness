import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_INSTRUCTIONS_DIR, DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR } from '../src/prompt.js';
import {
  loadToolInstructions,
  defineTool,
  UNIVERSAL_TOOL_NAMES,
  MODERATION_TOOL_NAMES,
  MODERATOR_TOOL_NAMES,
} from '../src/tool-instructions.js';

test('tool descriptions and parameter help are editable and reloaded, but schemas remain code-controlled', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-tools-test-'));
  try {
    const data = JSON.parse(readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, 'tools.json'), 'utf8'));
    const save = () => writeFileSync(join(directory, 'tools.json'), JSON.stringify(data));
    save();
    const config = { INSTRUCTIONS_DIR: directory };
    const first = loadToolInstructions(config);
    assert.equal(Object.keys(first).length, 20);
    // Unchanged file hits stat cache and returns identical object
    assert.equal(loadToolInstructions(config), first);
    data.ping_admin.label = 'Новое название';
    data.ping_admin.description = 'EDITED_TOOL_PROMPT';
    data.ping_admin.parameters.category = 'EDITED_ARGUMENT_PROMPT';
    save();
    const instructions = loadToolInstructions(config);
    assert.notEqual(instructions, first);
    const tool = defineTool(instructions, 'ping_admin', { category: { type: 'string', enum: ['review'] } }, ['category'], async () => ({ notified: true }));
    assert.equal(tool.description, 'EDITED_TOOL_PROMPT');
    assert.equal(tool.label, 'Новое название');
    assert.equal(tool.parameters.properties.category.description, 'EDITED_ARGUMENT_PROMPT');
    assert.deepEqual(tool.parameters.properties.category.enum, ['review']);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(JSON.parse((await tool.execute('id', { category: 'review' })).content[0].text).notified, true);
    data.ping_admin.parameters.chatId = 'Cannot change chat scope through JSON'; save();
    assert.throws(() => loadToolInstructions(config), /Invalid tools.json/);
    delete data.ping_admin.parameters.chatId;
    data.ping_admin.description = ''; save();
    assert.throws(() => loadToolInstructions(config), /Invalid tools.json/);
    writeFileSync(join(directory, 'tools.json'), '{');
    assert.throws(() => loadToolInstructions(config), /Cannot load tool instructions/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('admin_database tool instructions document dual-scope search/read/write parameters in both modes', async () => {
  const mod = loadToolInstructions();
  const univ = loadToolInstructions({}, { mode: 'universal' });
  assert.equal(Object.keys(mod).length, 20);
  assert.equal(Object.keys(univ).length, 12);
  assert.deepEqual(
    Object.keys(mod.chat_memory.parameters).sort(),
    ['action', 'category', 'displayName', 'limit', 'memoryId', 'query', 'scope', 'text', 'userId', 'username'],
  );
  assert.match(mod.moderate_mute.description, /30 minutes[\s\S]*1800/);
  assert.doesNotMatch(mod.moderate_mute.description, /chat rules/i);

  for (const set of [mod, univ]) {
    const db = set.admin_database;
    assert.deepEqual(Object.keys(db.parameters).sort(), ['action', 'limit', 'noteId', 'query', 'scope', 'text']);
    assert.match(db.description, /automatically search and read/i);
    assert.match(db.description, /chat/i);
    assert.match(db.description, /universal/i);
    assert.match(db.description, /both/i);
    assert.match(db.description, /Levels 1-3/i);
    assert.match(db.description, /admins.*owners/i);
    for (const op of ['search', 'read', 'list', 'add', 'update', 'delete']) {
      assert(db.parameters.action.includes(op));
    }
    for (const scope of ['chat', 'universal', 'both']) {
      assert(db.parameters.scope.includes(scope));
    }
  }

  const tool = defineTool(
    univ,
    'admin_database',
    {
      action: { type: 'string', enum: ['search', 'read', 'list', 'add', 'update', 'delete'] },
      scope: { type: 'string', enum: ['chat', 'universal', 'both'] },
      query: { type: 'string' },
      noteId: { type: 'integer' },
      text: { type: 'string' },
      limit: { type: 'integer' },
    },
    ['action'],
    async (args) => ({ ok: true, action: args.action }),
  );
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['action', 'limit', 'noteId', 'query', 'scope', 'text']);
  assert.equal(JSON.parse((await tool.execute('id', { action: 'search' })).content[0].text).action, 'search');
  assert.throws(() => defineTool(univ, 'ping_admin', { category: { type: 'string' } }, ['category'], async () => ({})),
    /Unknown tool instruction: ping_admin/);
});

test('loadToolInstructions switches strictly between 20 moderator tools and 12 universal tools with mode-scoped cache', () => {
  assert.equal(UNIVERSAL_TOOL_NAMES.length, 12);
  assert.equal(MODERATION_TOOL_NAMES.length, 8);
  assert.equal(MODERATOR_TOOL_NAMES.length, 20);
  for (const modTool of MODERATION_TOOL_NAMES) {
    assert(!UNIVERSAL_TOOL_NAMES.includes(modTool));
  }

  const directory = mkdtempSync(join(tmpdir(), 'pi-tools-mode-test-'));
  try {
    const modJson = readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, 'tools.json'), 'utf8');
    writeFileSync(join(directory, 'tools.json'), modJson);

    // Same file passes under moderator mode (and hits stat cache), then MUST fail under universal mode
    const firstMod = loadToolInstructions({ INSTRUCTIONS_DIR: directory });
    assert.equal(loadToolInstructions({ INSTRUCTIONS_DIR: directory }), firstMod);
    assert.throws(() => loadToolInstructions({ UNIVERSAL_INSTRUCTIONS_DIR: directory }, { mode: 'universal' }), /Invalid tools\.json/);

    // Universal tools.json passes under universal mode (and hits stat cache), then MUST fail under moderator mode
    const univJson = readFileSync(join(DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR, 'tools.json'), 'utf8');
    writeFileSync(join(directory, 'tools.json'), univJson);
    const firstUniv = loadToolInstructions({ BOT_MODE: 'universal', UNIVERSAL_INSTRUCTIONS_DIR: directory });
    assert.equal(loadToolInstructions({ UNIVERSAL_INSTRUCTIONS_DIR: directory }, { mode: 'universal' }), firstUniv);
    assert.throws(() => loadToolInstructions({ BOT_MODE: 'universal', INSTRUCTIONS_DIR: directory }, { mode: 'moderator' }), /Invalid tools\.json/);
    assert.throws(() => loadToolInstructions({}, { mode: 'unknown' }), /Invalid instruction mode/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
