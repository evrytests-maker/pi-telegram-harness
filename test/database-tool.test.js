import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminDatabase } from '../src/database.js';
import { createAdminDatabaseTool } from '../src/database-tool.js';
import { loadToolInstructions } from '../src/tool-instructions.js';

const result = async (tool, args) => JSON.parse((await tool.execute('test-call', args)).content[0].text);

test('admin database tool performs scoped CRUD only after explicit admin opt-in', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-admin-database-tool-'));
  const database = new AdminDatabase(join(directory, 'db.sqlite'), new Set([1]));
  const instructions = loadToolInstructions();
  const run = { explicit: true, isAdmin: true, isCurrent: () => true,
    message: { chatId: -100, userId: 1, messageId: 10, anonymous: false } };
  const tool = createAdminDatabaseTool(instructions, database, run);
  try {
    await assert.rejects(result(tool, { action: 'add', text: 'first' }), /выключен/i);
    database.setEnabled(-100, 1, true);
    const added = await result(tool, { action: 'add', text: 'first' });
    assert.equal(added.added, true); assert(Number.isSafeInteger(added.noteId));
    const listed = await result(tool, { action: 'list' });
    assert.equal(listed.notes[0].text, 'first');
    assert.deepEqual(await result(tool, { action: 'update', noteId: added.noteId, text: 'edited' }), { updated: true, changes: 1 });
    assert.equal((await result(tool, { action: 'list' })).notes[0].text, 'edited');
    assert.deepEqual(await result(tool, { action: 'delete', noteId: added.noteId }), { deleted: true, changes: 1 });
    assert.deepEqual((await result(tool, { action: 'list' })).notes, []);
    assert.equal(tool.parameters.additionalProperties, false);
    assert(!tool.parameters.properties.sql);
  } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('database executor rejects ordinary users, forged admin flags and non-explicit runs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-admin-database-auth-'));
  const database = new AdminDatabase(join(directory, 'db.sqlite'), new Set([1]));
  database.setEnabled(-100, 1, true);
  const instructions = loadToolInstructions();
  const base = { explicit: true, isAdmin: false, isCurrent: () => true,
    message: { chatId: -100, userId: 2, messageId: 10, anonymous: false } };
  try {
    for (const run of [
      base,
      { ...base, isAdmin: true },
      { ...base, explicit: false },
      { ...base, message: { ...base.message, userId: 1 }, isAdmin: true, explicit: false },
      { ...base, message: { ...base.message, userId: 1, anonymous: true }, isAdmin: true },
    ]) {
      const tool = createAdminDatabaseTool(instructions, database, run);
      await assert.rejects(result(tool, { action: 'list' }));
    }
  } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
});
