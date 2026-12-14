import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AdminDatabase } from '../src/database.js';
import { NotesDatabase } from '../src/notes-db.js';
import {
  createAdminDatabaseTool,
  createDatabaseTool,
  createChatMemoryTool,
  buildKnowledgeAndMemoryContext,
} from '../src/database-tool.js';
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

test('database executor allows L3 explicit reads while rejecting L3/forged/forwarded/anonymous writes and non-explicit/auto-forward/stale runs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-admin-database-auth-'));
  const database = new AdminDatabase(join(directory, 'db.sqlite'), new Set([1]));
  database.setEnabled(-100, 1, true);
  const noteId = Number(database.remember(-100, 1, 'public rule'));
  const instructions = loadToolInstructions();
  const base = { explicit: true, isAdmin: false, isCurrent: () => true,
    message: { chatId: -100, userId: 2, messageId: 10, anonymous: false } };
  try {
    // Ordinary L3 explicit user can read/list/search
    const l3Tool = createAdminDatabaseTool(instructions, database, base);
    const listed = await result(l3Tool, { action: 'list' });
    assert.equal(listed.notes.length, 1);
    assert.equal(listed.notes[0].text, 'public rule');
    const searched = await result(l3Tool, { action: 'search', query: 'public' });
    assert.equal(searched.notes.length, 1);
    const readRes = await result(l3Tool, { action: 'read', noteId });
    assert.equal(readRes.found, true);
    assert.equal(readRes.note.text, 'public rule');

    // Writes must reject L3, forged admin, non-explicit, untrusted anonymous, forwarded
    for (const run of [
      base,
      { ...base, isAdmin: true },
      { ...base, explicit: false },
      { ...base, message: { ...base.message, userId: 1 }, isAdmin: true, explicit: false },
      { ...base, message: { ...base.message, userId: 1, anonymous: true }, isAdmin: true },
      { ...base, message: { ...base.message, userId: 1, forwarded: true }, isAdmin: true },
      { ...base, message: { ...base.message, userId: 1, isAutomaticForward: true }, isAdmin: true },
      { ...base, message: { ...base.message, userId: 1 }, isAdmin: true, isCurrent: () => false },
    ]) {
      const tool = createAdminDatabaseTool(instructions, database, run);
      await assert.rejects(result(tool, { action: 'add', text: 'blocked' }));
      await assert.rejects(result(tool, { action: 'update', noteId, text: 'blocked' }));
      await assert.rejects(result(tool, { action: 'delete', noteId }));
    }

    // Non-explicit, stale, and automatic-forward runs must reject reads too
    for (const run of [
      { ...base, explicit: false },
      { ...base, isCurrent: () => false },
      { ...base, message: { ...base.message, isAutomaticForward: true } },
    ]) {
      const tool = createAdminDatabaseTool(instructions, database, run);
      await assert.rejects(result(tool, { action: 'list' }));
      await assert.rejects(result(tool, { action: 'search', query: 'public' }));
      await assert.rejects(result(tool, { action: 'read', noteId }));
    }
  } finally { database.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('AdminDatabase sets 0600 permissions, pragmas, aligned indexes, transactions, Russian validation errors, and new helpers', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-admin-db-hardening-'));
  const dbPath = join(directory, 'moderation.sqlite');
  const db = new AdminDatabase(dbPath, new Set([1]));
  try {
    db.setEnabled(-100, 1, true);
    assert.equal(statSync(dbPath).mode & 0o777, 0o600);

    // Verify pragmas and aligned indexes
    assert.equal(db.db.prepare('PRAGMA journal_mode').get().journal_mode.toLowerCase(), 'wal');
    assert.equal(db.db.prepare('PRAGMA synchronous').get().synchronous, 1);
    assert.equal(db.db.prepare('PRAGMA temp_store').get().temp_store, 2);
    const indexes = new Set(db.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
    assert(indexes.has('sanctions_chat_user_id'));
    assert(indexes.has('bot_actions_chat_id'));
    assert(indexes.has('error_reports_chat_id'));

    // Public read helpers respect opt-in without throwing
    assert.deepEqual(db.listNotesPublic(-999), []);
    assert.equal(db.readNotePublic(-999, 1), null);
    const id = Number(db.remember(-100, 1, 'public note'));
    assert.equal(db.listNotesPublic(-100).length, 1);
    assert.equal(db.readNotePublic(-100, id).text, 'public note');

    // Russian validation errors
    assert.throws(() => db.updateNote(-100, 1, 0, 'text'), /ID заметки должен быть положительным числом/);
    assert.throws(() => db.updateNote(-100, 1, 1, '   '), /Текст заметки: от 1 до 4000 символов/);
    assert.throws(() => db.forget(-100, 1, -5), /ID заметки должен быть положительным числом/);

    // Username conflict transfer & steady-state cache
    db.recordUserActivity(-100, { userId: 10, username: '@Alice', name: 'Alice', timestamp: 1000 });
    db.recordUserActivity(-100, { userId: 10, username: 'alice', name: 'Alice', timestamp: 2000 });
    assert.equal(db.findUserByUsername(-100, 'alice'), 10);
    db.recordUserActivity(-100, { userId: 20, username: 'alice', name: 'Bob', timestamp: 3000 });
    assert.equal(db.findUserByUsername(-100, 'alice'), 20);
    assert.equal(db.getUserProfile(-100, 10).username, null);
    // Reclaiming username back transfers cleanly even after cache invalidation
    db.recordUserActivity(-100, { userId: 10, username: 'alice', name: 'Alice', timestamp: 4000 });
    assert.equal(db.findUserByUsername(-100, 'alice'), 10);
    assert.equal(db.getUserProfile(-100, 20).username, null);

    // Transactional sanctions and warnings
    const warn = db.addSanctionWarning(-100, 10, 1, 'spam', 9999999999999, 5000);
    assert.equal(warn.activeCount, 1);
    assert.equal(warn.totalWarns, 1);
    db.recordSanction(-100, 10, 1, 'mute', 'repeat', 600, 5000 + 600000, 5000);
    const profile = db.getUserProfile(-100, 10, 6000);
    assert.equal(profile.totalMutes, 1);
    assert.equal(profile.recentSanctions.length, 2);

    // getBotAction(id)
    const actionId = db.recordBotAction({
      chatId: -100, messageId: 77, targetUserId: 10, source: 'link_safety',
      action: 'mute', category: 'unsafe_link', reason: 'phishing', seconds: 1800,
      details: { evidence: ['e1'] }, createdAt: 7000,
    });
    const fetched = db.getBotAction(actionId);
    assert.equal(fetched.id, actionId);
    assert.equal(fetched.action, 'mute');
    assert.deepEqual(fetched.details, { evidence: ['e1'] });
    assert.equal(db.getBotAction(999999), null);
    assert.equal(db.getBotAction(-1), null);

    // deleteErrorReportsByFilenames
    db.recordErrorReport({ reportId: 'r1', chatId: -100, reporterId: 1, category: 'bug', filename: 'err-1.json', createdAt: 100 });
    db.recordErrorReport({ reportId: 'r2', chatId: -100, reporterId: 1, category: 'bug', filename: 'err-2.json', createdAt: 200 });
    db.recordErrorReport({ reportId: 'r3', chatId: -100, reporterId: 1, category: 'bug', filename: 'err-3.json', createdAt: 300 });
    assert.equal(db.deleteErrorReportsByFilenames(['err-1.json', 'err-3.json', 'missing.json']), 2);
    const remaining = db.listErrorReports({ chatId: -100 });
    assert.deepEqual(remaining.map((r) => r.filename), ['err-2.json']);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('NotesDatabase isolates per-chat SQLite files, enforces 0700/0600 permissions, pragmas, :memory:, and rejects path traversal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-notes-db-iso-'));
  const chatDbDir = join(dir, 'chats');
  const universalDbPath = join(dir, 'universal.sqlite');
  const db = new NotesDatabase({
    chatDbDir,
    universalDbPath,
    ownerIds: new Set([1]),
    staffIds: new Set([1, 10]),
  });

  const memDb = new NotesDatabase({
    chatDbDir: ':memory:',
    universalDbPath: ':memory:',
    ownerIds: new Set([1]),
  });

  try {
    // Lazy file creation: reads before writes create no files on disk
    assert.deepEqual(db.list({ chatId: -1001234567890, scope: 'both' }), { chatNotes: [], universalNotes: [] });
    assert.equal(existsSync(chatDbDir), false);
    assert.equal(existsSync(universalDbPath), false);

    // Path traversal & invalid chatIds rejected
    for (const badChatId of ['../evil', '..\\x', '-100/../../a', 'abc', 0, '-0', NaN, 1.5, null, undefined]) {
      assert.throws(() => db.add({ chatId: badChatId, scope: 'chat', actorId: 1, text: 'bad' }), /chatId/i);
      assert.throws(() => db.list({ chatId: badChatId, scope: 'chat' }), /chatId/i);
    }

    // Isolated per-chat DBs for negative supergroups & positive private chats
    const n1 = db.add({ chatId: -1001234567890, scope: 'chat', actorId: 1, text: 'Заметка первого чата' });
    const n2 = db.add({ chatId: -2002, scope: 'chat', actorId: 10, text: 'Заметка второго чата' });
    const n3 = db.add({ chatId: 555, scope: 'chat', actorId: 1, text: 'Личный чат' });

    const chat1Path = join(chatDbDir, 'chat_-1001234567890.sqlite');
    const chat2Path = join(chatDbDir, 'chat_-2002.sqlite');
    const chat3Path = join(chatDbDir, 'chat_555.sqlite');
    assert.equal(existsSync(chat1Path), true);
    assert.equal(existsSync(chat2Path), true);
    assert.equal(existsSync(chat3Path), true);
    assert.equal(statSync(chatDbDir).mode & 0o777, 0o700);
    assert.equal(statSync(chat1Path).mode & 0o777, 0o600);

    // Verify pragmas on per-chat DB
    const chat1Handle = db._getChatDb(-1001234567890);
    assert.equal(chat1Handle.db.prepare('PRAGMA journal_mode').get().journal_mode.toLowerCase(), 'wal');
    assert.equal(chat1Handle.db.prepare('PRAGMA busy_timeout').get().timeout, 3000);

    // Strict isolation across chats
    assert.deepEqual(db.list({ chatId: -1001234567890, scope: 'chat' }).chatNotes.map((x) => x.id), [n1.id]);
    assert.deepEqual(db.list({ chatId: -2002, scope: 'chat' }).chatNotes.map((x) => x.id), [n2.id]);
    assert.deepEqual(db.list({ chatId: 555, scope: 'chat' }).chatNotes.map((x) => x.id), [n3.id]);
    assert.equal(db.read({ chatId: -1001234567890, scope: 'chat', noteId: n2.id }).text, 'Заметка первого чата');

    // :memory: works without creating disk files
    const mChat = memDb.add({ chatId: -42, scope: 'chat', actorId: 1, text: 'В памяти' });
    const mUni = memDb.add({ scope: 'universal', actorId: 1, text: 'Общая в памяти' });
    assert.equal(mChat.scope, 'chat');
    assert.equal(mUni.scope, 'universal');
    assert.equal(memDb.search({ chatId: -42, query: 'памяти' }).chatNotes.length, 1);
    assert.equal(memDb.search({ chatId: -42, query: 'памяти' }).universalNotes.length, 1);
  } finally {
    db.close();
    memDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NotesDatabase supports Cyrillic/multi-token/literal wildcard search, limit bounds, read scopes, and live Set mutations', () => {
  const ownerIds = new Set([1]);
  const staffIds = new Set([1, 2]);
  const db = new NotesDatabase({ ownerIds, staffIds });
  try {
    db.add({ chatId: -100, scope: 'chat', actorId: 1, text: 'Правила Чата: без спама и флуда' });
    db.add({ chatId: -100, scope: 'chat', actorId: 2, text: 'Скидка 100% на_тест только сегодня' });
    db.add({ chatId: -100, scope: 'chat', actorId: 1, text: 'Ещё одна заметка про флуд' });
    db.add({ scope: 'universal', actorId: 1, text: 'Глобальные ПРАВИЛА общения' });

    // Cyrillic case-insensitive & multi-token search
    const cyr = db.search({ chatId: -100, scope: 'both', query: 'ПРАВИЛА' });
    assert.equal(cyr.chatNotes.length, 1);
    assert.equal(cyr.universalNotes.length, 1);

    const multi = db.search({ chatId: -100, scope: 'chat', query: 'правила флуда' });
    assert.equal(multi.chatNotes.length, 1);
    assert.match(multi.chatNotes[0].text, /без спама/);

    // Literal % and _ handling (no LIKE wildcard injection)
    const pct = db.search({ chatId: -100, scope: 'chat', query: '100%' });
    assert.equal(pct.chatNotes.length, 1);
    const wildOnly = db.search({ chatId: -100, scope: 'chat', query: '%' });
    assert.equal(wildOnly.chatNotes.length, 1);
    const underOnly = db.search({ chatId: -100, scope: 'chat', query: '_' });
    assert.equal(underOnly.chatNotes.length, 1);

    // Limit clamping 1..50
    assert.equal(db.list({ chatId: -100, scope: 'chat', limit: 0 }).chatNotes.length, 1);
    assert.equal(db.list({ chatId: -100, scope: 'chat', limit: -10 }).chatNotes.length, 1);
    assert.equal(db.list({ chatId: -100, scope: 'chat', limit: 999 }).chatNotes.length, 3);

    // read({ scope: 'both', noteId: 1 }) returns array when both exist, single when one exists, null when absent
    const bothRead = db.read({ chatId: -100, scope: 'both', noteId: 1 });
    assert.equal(Array.isArray(bothRead), true);
    assert.equal(bothRead.length, 2);
    assert.equal(db.read({ chatId: -100, scope: 'both', noteId: 2 }).scope, 'chat');
    assert.equal(db.read({ chatId: -100, scope: 'both', noteId: 999 }), null);

    // Writes reject scope: 'both' and validate text/noteId
    assert.throws(() => db.add({ chatId: -100, scope: 'both', actorId: 1, text: 'x' }));
    assert.throws(() => db.update({ chatId: -100, scope: 'both', actorId: 1, noteId: 1, text: 'x' }));
    assert.throws(() => db.delete({ chatId: -100, scope: 'both', actorId: 1, noteId: 1 }));
    assert.throws(() => db.add({ chatId: -100, scope: 'chat', actorId: 1, text: '   ' }), /1 до 4000/);
    assert.throws(() => db.add({ chatId: -100, scope: 'chat', actorId: 1, text: 'a'.repeat(4001) }), /1 до 4000/);

    // Live Set mutation updates authorize() immediately (e.g. PiModelManager.syncAccessToConfig)
    assert.equal(db.authorize(777), false);
    staffIds.add(777);
    assert.equal(db.authorize(777), true);
    const addedBy777 = db.add({ scope: 'universal', actorId: 777, text: 'От нового админа' });
    assert.equal(addedBy777.actorId, 777);
    staffIds.delete(777);
    assert.equal(db.authorize(777), false);
    assert.throws(() => db.delete({ scope: 'universal', actorId: 777, noteId: addedBy777.id }));
  } finally {
    db.close();
  }
});

test('Shared universal SQLite DB works across two NotesDatabase instances with lazy visibility and no SQLITE_BUSY', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-notes-shared-uni-'));
  const chatDbDir = join(dir, 'chats');
  const universalDbPath = join(dir, 'universal.sqlite');

  const modBot = new NotesDatabase({ chatDbDir, universalDbPath, ownerIds: new Set([1]), staffIds: new Set([1, 2]) });
  const uniBot = new NotesDatabase({ chatDbDir, universalDbPath, ownerIds: new Set([1]), staffIds: new Set([1, 2]) });

  try {
    // uniBot checks before file exists (must NOT cache missing file!)
    assert.deepEqual(uniBot.list({ scope: 'universal' }).universalNotes, []);

    // modBot creates universal.sqlite and writes a note
    const u1 = modBot.add({ scope: 'universal', actorId: 1, text: 'Общая заметка от модератора' });
    assert.equal(statSync(universalDbPath).mode & 0o777, 0o600);

    // uniBot immediately sees it
    const seenByUni = uniBot.search({ scope: 'universal', query: 'модератора' });
    assert.equal(seenByUni.universalNotes.length, 1);
    assert.equal(seenByUni.universalNotes[0].id, u1.id);

    // Interleaved / concurrent writes across both instances without SQLITE_BUSY
    await Promise.all([
      Promise.resolve().then(() => modBot.add({ scope: 'universal', actorId: 2, text: 'Параллельная запись M1' })),
      Promise.resolve().then(() => uniBot.add({ scope: 'universal', actorId: 2, text: 'Параллельная запись U1' })),
      Promise.resolve().then(() => modBot.add({ scope: 'universal', actorId: 1, text: 'Параллельная запись M2' })),
      Promise.resolve().then(() => uniBot.add({ scope: 'universal', actorId: 1, text: 'Параллельная запись U2' })),
    ]);

    assert.equal(modBot.list({ scope: 'universal' }).universalNotes.length, 5);
    assert.equal(uniBot.list({ scope: 'universal' }).universalNotes.length, 5);
  } finally {
    modBot.close();
    uniBot.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NotesDatabase.migrateFromLegacy is idempotent, non-destructive to moderation tables, and does not resurrect deleted notes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-notes-migrate-'));
  const legacyPath = join(dir, 'moderation.sqlite');
  const modOnlyPath = join(dir, 'mod-only.sqlite');
  const chatDbDir = join(dir, 'chats');
  const universalDbPath = join(dir, 'universal.sqlite');

  // 1. Legacy DB with moderation data + multi-chat notes
  const legacyDb = new AdminDatabase(legacyPath, new Set([1]), new Set([1, 2]));
  legacyDb.setEnabled(-1001, 1, true);
  legacyDb.setEnabled(777, 1, true);
  legacyDb.remember(-1001, 1, 'Legacy rule A');
  legacyDb.remember(-1001, 2, 'Legacy rule B');
  legacyDb.remember(777, 1, 'Private legacy note');
  legacyDb.recordUserActivity(-1001, { userId: 50, username: 'target', name: 'Target', timestamp: 1000 });
  legacyDb.addSanctionWarning(-1001, 50, 1, 'spam', 9999999999999, 2000);
  legacyDb.recordSanction(-1001, 50, 1, 'mute', 'spam', 600, 602000, 2000);
  const actionId = legacyDb.recordBotAction({ chatId: -1001, targetUserId: 50, source: 'manual', action: 'mute', category: 'spam', reason: 'test', createdAt: 3000 });
  legacyDb.recordErrorReport({ reportId: 'err-1', chatId: -1001, reporterId: 1, category: 'bug', filename: 'err-1.json', createdAt: 4000 });
  legacyDb.close();

  // 2. Moderation-only DB without notes rows
  const modOnly = new AdminDatabase(modOnlyPath, new Set([1]));
  modOnly.recordUserActivity(-1001, { userId: 51, username: 'onlymod', name: 'OnlyMod', timestamp: 1000 });
  modOnly.close();

  const notesDb = new NotesDatabase({
    chatDbDir,
    universalDbPath,
    legacyDbPath: legacyPath,
    ownerIds: new Set([1]),
    staffIds: new Set([1, 2]),
  });

  try {
    // Constructor must not auto-migrate when autoMigrate is false
    assert.equal(existsSync(chatDbDir), false);

    // Missing file returns zero counts
    assert.deepEqual(notesDb.migrateFromLegacy(join(dir, 'does-not-exist.sqlite')), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });

    // DB with empty notes table returns zero counts
    assert.deepEqual(notesDb.migrateFromLegacy(modOnlyPath), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });

    // Migrate from legacy DB
    const firstRun = notesDb.migrateFromLegacy();
    assert.deepEqual(firstRun, { migratedChats: 2, migratedNotes: 3, skippedNotes: 0 });
    assert.deepEqual(notesDb.lastMigration, firstRun);

    // Subsequent early-return migrations must update lastMigration instead of leaving stale counts
    assert.deepEqual(notesDb.migrateFromLegacy(modOnlyPath), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });
    assert.deepEqual(notesDb.lastMigration, { migratedChats: 0, migratedNotes: 0, skippedNotes: 0 });
    assert.deepEqual(notesDb.migrateFromLegacy(join(dir, 'still-missing.sqlite')), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });
    assert.deepEqual(notesDb.lastMigration, { migratedChats: 0, migratedNotes: 0, skippedNotes: 0 });
    assert.deepEqual(notesDb.migrateFromLegacy(null), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });
    assert.deepEqual(notesDb.lastMigration, { migratedChats: 0, migratedNotes: 0, skippedNotes: 0 });

    const chat1Notes = notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes;
    assert.equal(chat1Notes.length, 2);
    assert.deepEqual(chat1Notes.map((n) => n.text).sort(), ['Legacy rule A', 'Legacy rule B']);
    const chat2Notes = notesDb.list({ chatId: 777, scope: 'chat' }).chatNotes;
    assert.equal(chat2Notes.length, 1);
    assert.equal(chat2Notes[0].text, 'Private legacy note');

    // Delete a migrated note and update another, then re-run migration
    const toDelete = chat1Notes.find((n) => n.text === 'Legacy rule A');
    const toUpdate = chat1Notes.find((n) => n.text === 'Legacy rule B');
    notesDb.delete({ chatId: -1001, scope: 'chat', actorId: 1, noteId: toDelete.id });
    notesDb.update({ chatId: -1001, scope: 'chat', actorId: 1, noteId: toUpdate.id, text: 'Updated B' });

    const secondRun = notesDb.migrateFromLegacy();
    assert.deepEqual(secondRun, { migratedChats: 0, migratedNotes: 0, skippedNotes: 3 });

    const afterReRun = notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes;
    assert.equal(afterReRun.length, 1);
    assert.equal(afterReRun[0].text, 'Updated B');

    // Verify legacy moderation tables are completely untouched
    const verifyLegacy = new AdminDatabase(legacyPath, new Set([1]), new Set([1, 2]));
    try {
      assert.equal(verifyLegacy.enabled(-1001), true);
      assert.equal(verifyLegacy.findUserByUsername(-1001, 'target'), 50);
      assert.equal(verifyLegacy.activeWarnings(-1001, 50, 2500).length, 1);
      assert.equal(verifyLegacy.recentSanctions(-1001, 50, 5).length, 2);
      assert.equal(verifyLegacy.getBotAction(actionId).reason, 'test');
      assert.equal(verifyLegacy.listErrorReports({ chatId: -1001 }).length, 1);
      assert.equal(verifyLegacy.notes(-1001, 1).length, 2);
    } finally {
      verifyLegacy.close();
    }
  } finally {
    notesDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createAdminDatabaseTool supports options-object & dual-scope RBAC matrix for L1/L2/trusted vs L3', async () => {
  assert.equal(createDatabaseTool, createAdminDatabaseTool);
  const dir = mkdtempSync(join(tmpdir(), 'pi-db-tool-matrix-'));
  const notesDb = new NotesDatabase({
    chatDbDir: join(dir, 'chats'),
    universalDbPath: join(dir, 'universal.sqlite'),
    ownerIds: new Set([1]),
    staffIds: new Set([1, 10, -100999]),
  });

  try {
    // L1 owner creates chat + universal notes via options-object signature
    const l1Tool = createAdminDatabaseTool({
      notesDb,
      chatId: -100500,
      actorId: 1,
      isAdmin: true,
      isOwner: true,
      botMode: 'moderator',
      run: { explicit: true, isCurrent: () => true },
    });

    // Verify schema has all 6 parameters with non-empty descriptions and additionalProperties=false
    for (const param of ['action', 'scope', 'query', 'noteId', 'text', 'limit']) {
      assert.equal(typeof l1Tool.parameters.properties[param]?.description, 'string');
      assert(l1Tool.parameters.properties[param].description.length > 0);
    }
    assert.equal(l1Tool.parameters.additionalProperties, false);
    assert(!l1Tool.parameters.properties.sql);

    const c1 = await result(l1Tool, { action: 'add', scope: 'chat', text: 'Чат: встреча в пятницу' });
    assert.equal(c1.added, true);
    assert.equal(c1.scope, 'chat');

    const u1 = await result(l1Tool, { action: 'add', scope: 'universal', text: 'Общее: бот отвечает кратко' });
    assert.equal(u1.added, true);
    assert.equal(u1.scope, 'universal');

    // L2 admin updates chat note and trusted anonymous admin chat updates universal note
    const l2Tool = createAdminDatabaseTool({
      notesDb,
      chatId: -100500,
      actorId: 10,
      isAdmin: true,
      run: { explicit: true, isCurrent: () => true },
    });
    const upd = await result(l2Tool, { action: 'update', scope: 'chat', noteId: c1.noteId, text: 'Чат: встреча в субботу' });
    assert.equal(upd.updated, true);

    const trustedAnonTool = createAdminDatabaseTool({
      notesDb,
      chatId: -100500,
      trustedSender: true,
      isAdmin: true,
      message: { chatId: -100500, senderChatId: -100999, anonymous: true, isTrustedAdminChat: true },
      run: { explicit: true, isCurrent: () => true },
    });
    // Non-owner L2 / trusted channel admin can write chat notes, but cannot modify cross-chat universal notes
    await assert.rejects(result(trustedAnonTool, { action: 'add', scope: 'universal', text: 'Запрещённая общая заметка' }), /OWNER_IDS/i);
    await assert.rejects(result(l2Tool, { action: 'add', scope: 'universal', text: 'Запрещённая общая от L2' }), /OWNER_IDS/i);
    const c2 = await result(trustedAnonTool, { action: 'add', scope: 'chat', text: 'Заметка от анонимного админа чата' });
    assert.equal(c2.added, true);
    const u2 = await result(l1Tool, { action: 'add', scope: 'universal', text: 'Общее от владельца' });
    assert.equal(u2.added, true);

    // L3 ordinary participant in universal mode can search/list/read both scopes, cannot write
    const l3Tool = createAdminDatabaseTool({
      notesDb,
      chatId: -100500,
      actorId: 500,
      isAdmin: false,
      botMode: 'universal',
      message: { chatId: -100500, userId: 500, anonymous: false },
      run: { explicit: true, isCurrent: () => true },
    });

    const searchedBoth = await result(l3Tool, { action: 'search', scope: 'both', query: 'субботу' });
    assert.equal(searchedBoth.chatNotes.length, 1);
    assert.equal(searchedBoth.universalNotes.length, 0);

    const searchedAll = await result(l3Tool, { action: 'list', scope: 'both' });
    assert.equal(searchedAll.chatNotes.length, 2);
    assert.equal(searchedAll.universalNotes.length, 2);
    assert.equal(searchedAll.notes.length, 4);

    const readBoth = await result(l3Tool, { action: 'read', scope: 'both', noteId: 1 });
    assert.equal(readBoth.found, true);
    assert.equal(readBoth.chatNote.text, 'Чат: встреча в субботу');
    assert.equal(readBoth.universalNote.text, 'Общее: бот отвечает кратко');

    // L3 write rejection across both scopes
    await assert.rejects(result(l3Tool, { action: 'add', scope: 'chat', text: 'hack' }));
    await assert.rejects(result(l3Tool, { action: 'add', scope: 'universal', text: 'hack' }));
    await assert.rejects(result(l3Tool, { action: 'update', scope: 'chat', noteId: 1, text: 'hack' }));
    await assert.rejects(result(l3Tool, { action: 'delete', scope: 'universal', noteId: 1 }));

    // Write with scope='both' rejected even for L1
    await assert.rejects(result(l1Tool, { action: 'add', scope: 'both', text: 'nope' }));
    await assert.rejects(result(l1Tool, { action: 'delete', scope: 'both', noteId: 1 }));

    // AdminDatabase.attachNotesDatabase delegates legacy methods while preserving opt-in
    const adminDb = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([1]), new Set([1, 10]), { notesDb });
    assert.throws(() => adminDb.remember(-100500, 1, 'before opt-in'), /выключен/i);
    adminDb.setEnabled(-100500, 1, true);
    const viaLegacy = Number(adminDb.remember(-100500, 1, 'Через AdminDatabase'));
    assert.equal(adminDb.notes(-100500, 1).some((n) => n.id === viaLegacy), true);
    assert.equal(notesDb.read({ chatId: -100500, scope: 'chat', noteId: viaLegacy }).text, 'Через AdminDatabase');
    adminDb.close();
  } finally {
    notesDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('NotesDatabase handles multi-process cold-start concurrent writes on shared universal.sqlite without SQLITE_BUSY', async () => {
  const notesDbModuleUrl = pathToFileURL(join(process.cwd(), 'src/notes-db.js')).href;
  const childCode = `
    import { NotesDatabase } from ${JSON.stringify(notesDbModuleUrl)};
    const [chatDbDir, universalDbPath, workerId, writesStr] = process.argv.slice(1);
    const writes = Number(writesStr);
    const db = new NotesDatabase({ chatDbDir, universalDbPath, ownerIds: new Set([1]) });
    try {
      for (let i = 0; i < writes; i += 1) {
        db.add({ scope: 'universal', actorId: 1, text: 'proc-' + workerId + '-item-' + i });
      }
    } finally {
      db.close();
    }
  `;

  const spawnWorker = (chatDbDir, universalDbPath, workerId, writes) => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', childCode, chatDbDir, universalDbPath, String(workerId), String(writes)],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', rejectPromise);
    child.on('exit', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`Worker ${workerId} exited with ${code}: ${stderr}`));
    });
  });

  const rounds = 4;
  const procsPerRound = 4;
  const writesPerProc = 5;

  for (let round = 0; round < rounds; round += 1) {
    const dir = mkdtempSync(join(tmpdir(), `pi-notes-multiproc-${round}-`));
    const chatDbDir = join(dir, 'chats');
    const universalDbPath = join(dir, 'universal.sqlite');
    try {
      await Promise.all(
        Array.from({ length: procsPerRound }, (_, idx) => spawnWorker(chatDbDir, universalDbPath, idx, writesPerProc)),
      );
      const verifier = new NotesDatabase({ chatDbDir, universalDbPath, ownerIds: new Set([1]) });
      try {
        const listed = verifier.list({ scope: 'universal', limit: 50 }).universalNotes;
        assert.equal(listed.length, procsPerRound * writesPerProc);
      } finally {
        verifier.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('NotesDatabase.search ranks older exact-phrase matches ahead of >200 newer token-matching rows', () => {
  const db = new NotesDatabase({ ownerIds: new Set([1]) });
  try {
    const exactChat = db.add({ chatId: -200, scope: 'chat', actorId: 1, text: 'alpha beta exact' });
    const exactUni = db.add({ scope: 'universal', actorId: 1, text: 'alpha beta universal exact' });
    for (let i = 0; i < 250; i += 1) {
      db.add({ chatId: -200, scope: 'chat', actorId: 1, text: `beta filler ${i} alpha` });
      db.add({ scope: 'universal', actorId: 1, text: `beta filler ${i} alpha` });
    }

    const res = db.search({ chatId: -200, scope: 'both', query: 'alpha beta', limit: 5 });
    assert.equal(res.chatNotes.length, 5);
    assert.equal(res.chatNotes[0].id, exactChat.id);
    assert.equal(res.chatNotes[0].text, 'alpha beta exact');

    assert.equal(res.universalNotes.length, 5);
    assert.equal(res.universalNotes[0].id, exactUni.id);
    assert.equal(res.universalNotes[0].text, 'alpha beta universal exact');
  } finally {
    db.close();
  }
});

test('NotesDatabase rejects symlinked chat and universal .sqlite files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-notes-symlink-'));
  const chatDbDir = join(dir, 'chats');
  const universalDbPath = join(dir, 'universal.sqlite');
  const outsideChat = join(dir, 'outside-chat.sqlite');
  const outsideUni = join(dir, 'outside-uni.sqlite');
  mkdirSync(chatDbDir, { recursive: true, mode: 0o700 });
  symlinkSync(outsideChat, join(chatDbDir, 'chat_-777.sqlite'));
  symlinkSync(outsideUni, universalDbPath);

  const db = new NotesDatabase({ chatDbDir, universalDbPath, ownerIds: new Set([1]) });
  try {
    assert.throws(() => db.add({ chatId: -777, scope: 'chat', actorId: 1, text: 'escape' }), /символическ|symlink/i);
    assert.throws(() => db.list({ chatId: -777, scope: 'chat' }), /символическ|symlink/i);
    assert.equal(existsSync(outsideChat), false);

    assert.throws(() => db.add({ scope: 'universal', actorId: 1, text: 'escape' }), /символическ|symlink/i);
    assert.throws(() => db.list({ scope: 'universal' }), /символическ|symlink/i);
    assert.equal(existsSync(outsideUni), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createAdminDatabaseTool rejects opts.trustedSender=true with positive senderChatId unless actorId is explicitly supplied', async () => {
  const notesDb = new NotesDatabase({ ownerIds: new Set([1]), staffIds: new Set([1, -100999]) });
  try {
    const spoofedAnon = createAdminDatabaseTool({
      notesDb,
      chatId: -100,
      trustedSender: true,
      isAdmin: true,
      message: { chatId: -100, senderChatId: 1, anonymous: true },
      run: { explicit: true, isCurrent: () => true },
    });
    await assert.rejects(result(spoofedAnon, { action: 'add', scope: 'chat', text: 'spoof' }));

    const spoofedNonAnon = createAdminDatabaseTool({
      notesDb,
      chatId: -100,
      trustedSender: true,
      isAdmin: true,
      message: { chatId: -100, userId: 500, senderChatId: 1, anonymous: false },
      run: { explicit: true, isCurrent: () => true },
    });
    await assert.rejects(result(spoofedNonAnon, { action: 'add', scope: 'chat', text: 'spoof' }));

    const explicitActor = createAdminDatabaseTool({
      notesDb,
      chatId: -100,
      actorId: 1,
      trustedSender: true,
      isAdmin: true,
      message: { chatId: -100, senderChatId: 1, anonymous: true },
      run: { explicit: true, isCurrent: () => true },
    });
    const ok = await result(explicitActor, { action: 'add', scope: 'chat', text: 'explicit actor allowed' });
    assert.equal(ok.added, true);
  } finally {
    notesDb.close();
  }
});

test('NotesDatabase autonomous memories: schema, normalization, dedup, update, forget, search, list, and non-creating reads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-notes-memories-'));
  const chatDbDir = join(dir, 'chats');
  const universalDbPath = join(dir, 'universal.sqlite');
  const db = new NotesDatabase({
    chatDbDir,
    universalDbPath,
    ownerIds: new Set([1]),
    staffIds: new Set([1]),
  });

  try {
    // Read-only memory operations must NOT create empty sqlite files
    assert.deepEqual(db.searchMemories({ chatId: -100, scope: 'both', query: 'anything' }), {
      chatMemories: [],
      universalMemories: [],
    });
    assert.deepEqual(db.listMemories({ chatId: -100, scope: 'both' }), {
      chatMemories: [],
      universalMemories: [],
    });
    assert.deepEqual(db.getMemberMemories({ chatId: -100, userIds: [42], usernames: ['@alice'] }), {
      chatMemories: [],
      universalMemories: [],
    });
    assert.equal(db.updateMemory({ chatId: -100, scope: 'chat', id: 1, text: 'nope' }), null);
    assert.equal(db.forgetMemory({ chatId: -100, scope: 'chat', id: 1 }).deleted, 0);
    assert.equal(existsSync(chatDbDir), false);
    assert.equal(existsSync(universalDbPath), false);

    // Save chat & universal memories without staff privileges (autonomous bot writes)
    const r1 = db.rememberMemory({
      scope: 'chat',
      chatId: -100,
      userId: 501,
      username: '@@Alice_Dev',
      displayName: '  Alice  ',
      category: 'Preference',
      text: 'Любит чёрный кофе и TypeScript',
      createdBy: 999,
    });
    assert.equal(r1.created, true);
    assert.equal(r1.memory.scope, 'chat');
    assert.equal(r1.memory.chatId, -100);
    assert.equal(r1.memory.userId, 501);
    assert.equal(r1.memory.username, 'alice_dev');
    assert.equal(r1.memory.displayName, 'Alice');
    assert.equal(r1.memory.category, 'preference');
    assert.equal(r1.memory.sourceChatId, -100);
    assert.equal(r1.memory.createdBy, 999);
    assert.equal(typeof r1.memory.createdAt, 'string');
    assert.equal(typeof r1.memory.updatedAt, 'string');

    // Verify memories table & indexes exist on disk DBs
    const chatHandle = db._getChatDb(-100);
    const chatIndexes = new Set(
      chatHandle.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name),
    );
    assert(chatIndexes.has('memories_user_id'));
    assert(chatIndexes.has('memories_username'));
    assert(chatIndexes.has('memories_updated_at'));

    // Dedup identical/duplicate memory (case/yo-normalized) updates metadata instead of creating duplicate
    const r1Dup = db.rememberMemory({
      scope: 'chat',
      chatId: -100,
      userId: 501,
      username: '@alice_new',
      displayName: 'Alice Updated',
      category: 'preference',
      text: '  любит черный кофе и typescript  ',
    });
    assert.equal(r1Dup.created, false);
    assert.equal(r1Dup.memory.id, r1.memory.id);
    assert.equal(r1Dup.memory.username, 'alice_new');
    assert.equal(r1Dup.memory.displayName, 'Alice Updated');

    // Different category or different user does NOT dedup
    const r2 = db.rememberMemory({
      scope: 'chat',
      chatId: -100,
      userId: 501,
      username: '@alice_new',
      category: 'role',
      text: 'Любит чёрный кофе и TypeScript',
    });
    assert.equal(r2.created, true);
    assert.notEqual(r2.memory.id, r1.memory.id);

    // General chat memory (no userId/username) + another user memory
    const rGen = db.rememberMemory({
      scope: 'chat',
      chatId: -100,
      category: 'context',
      text: 'По пятницам в чате созвон в 19:00',
    });
    assert.equal(rGen.created, true);
    assert.equal(rGen.memory.userId, null);

    // Universal memory
    const u1 = db.rememberMemory({
      scope: 'universal',
      chatId: -100,
      userId: 501,
      username: '@Alice_New',
      category: 'fact',
      text: 'Живёт в Берлине (UTC+1)',
    });
    assert.equal(u1.created, true);
    assert.equal(u1.memory.scope, 'universal');
    assert.equal(u1.memory.chatId, null);
    assert.equal(u1.memory.sourceChatId, -100);

    const uOther = db.rememberMemory({
      scope: 'universal',
      chatId: -200,
      userId: 777,
      username: 'other_user',
      text: 'Другой участник из другого чата',
    });
    assert.equal(uOther.created, true);

    const uniHandle = db._getUniversalDb();
    const uniIndexes = new Set(
      uniHandle.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name),
    );
    assert(uniIndexes.has('memories_user_id'));
    assert(uniIndexes.has('memories_username'));
    assert(uniIndexes.has('memories_updated_at'));

    // Search with query + filters (and empty query with filters)
    const searchCoffee = db.searchMemories({ chatId: -100, scope: 'both', query: 'кофе' });
    assert.equal(searchCoffee.chatMemories.length, 2);
    assert.equal(searchCoffee.universalMemories.length, 0);

    const searchByUserEmptyQuery = db.searchMemories({
      chatId: -100,
      scope: 'both',
      username: '@ALICE_NEW',
      query: '',
    });
    assert.equal(searchByUserEmptyQuery.chatMemories.length, 2);
    assert.equal(searchByUserEmptyQuery.universalMemories.length, 1);
    assert.equal(searchByUserEmptyQuery.universalMemories[0].text, 'Живёт в Берлине (UTC+1)');

    const listCat = db.listMemories({ chatId: -100, scope: 'chat', category: 'context' });
    assert.equal(listCat.chatMemories.length, 1);
    assert.equal(listCat.chatMemories[0].id, rGen.memory.id);

    // getMemberMemories collects active participant chat + universal memories + general chat memories,
    // without leaking unrelated other users' universal memories
    const memberMem = db.getMemberMemories({
      chatId: -100,
      userIds: [501],
      usernames: ['@nonexistent'],
      limitPerScope: 10,
    });
    assert.equal(memberMem.chatMemories.length, 3);
    assert.equal(memberMem.universalMemories.length, 1);
    assert.equal(memberMem.universalMemories[0].userId, 501);

    // updateMemory
    const upd = db.updateMemory({
      scope: 'chat',
      chatId: -100,
      id: r2.memory.id,
      text: 'Тимлид фронтенда',
      category: 'role',
    });
    assert.equal(upd.text, 'Тимлид фронтенда');
    assert.equal(upd.category, 'role');

    // forgetMemory by id, query, and userId
    assert.deepEqual(db.forgetMemory({ scope: 'chat', chatId: -100, id: r2.memory.id }), {
      deleted: 1,
      scope: 'chat',
    });
    assert.equal(db.forgetMemory({ scope: 'chat', chatId: -100, query: 'созвон' }).deleted, 1);
    assert.equal(db.forgetMemory({ scope: 'universal', userId: 777 }).deleted, 1);

    // Validation errors
    assert.throws(() => db.rememberMemory({ scope: 'both', chatId: -100, text: 'x' }));
    assert.throws(() => db.rememberMemory({ scope: 'chat', chatId: -100, text: '   ' }));
    assert.throws(() => db.rememberMemory({ scope: 'chat', chatId: -100, userId: -5, text: 'x' }));
    assert.throws(() => db.updateMemory({ scope: 'both', chatId: -100, id: 1, text: 'x' }));
    assert.throws(() => db.forgetMemory({ scope: 'both', chatId: -100, id: 1 }));
    assert.throws(() => db.forgetMemory({ scope: 'chat', chatId: -100 }));

    // Existing curated notes RBAC remains intact
    assert.throws(() => db.add({ chatId: -100, scope: 'chat', actorId: 501, text: 'curated' }), /ADMIN_IDS|OWNER_IDS/);
    const curated = db.add({ chatId: -100, scope: 'chat', actorId: 1, text: 'curated rule' });
    assert.equal(curated.text, 'curated rule');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('admin_database defaults to scope=both in moderator mode while enforcing staff/owner write RBAC', async () => {
  const notesDb = new NotesDatabase({ ownerIds: new Set([1]), staffIds: new Set([1, 10]) });
  try {
    notesDb.add({ chatId: -100, scope: 'chat', actorId: 10, text: 'Чат: правило модерации' });
    notesDb.add({ scope: 'universal', actorId: 1, text: 'Универсально: правило модерации' });

    const l3ModTool = createAdminDatabaseTool({
      notesDb,
      chatId: -100,
      actorId: 500,
      isAdmin: false,
      botMode: 'moderator',
      run: { explicit: true, isCurrent: () => true },
    });

    const listedDefault = await result(l3ModTool, { action: 'list' });
    assert.equal(listedDefault.scope, 'both');
    assert.equal(listedDefault.chatNotes.length, 1);
    assert.equal(listedDefault.universalNotes.length, 1);
    assert.equal(listedDefault.notes.length, 2);

    const searchedDefault = await result(l3ModTool, { action: 'search', query: 'модерации' });
    assert.equal(searchedDefault.scope, 'both');
    assert.equal(searchedDefault.chatNotes.length, 1);
    assert.equal(searchedDefault.universalNotes.length, 1);

    const readDefault = await result(l3ModTool, { action: 'read', noteId: 1 });
    assert.equal(readDefault.scope, 'both');
    assert.equal(readDefault.found, true);
    assert.equal(readDefault.notes.length, 2);

    // L3 writes remain strictly rejected
    await assert.rejects(result(l3ModTool, { action: 'add', scope: 'chat', text: 'blocked' }));
  } finally {
    notesDb.close();
  }
});

test('createChatMemoryTool exposes exact 10 parameters and allows autonomous CRUD without staff/explicit gate', async () => {
  const notesDb = new NotesDatabase({ ownerIds: new Set([1]), staffIds: new Set([1]) });
  try {
    const tool = createChatMemoryTool({
      notesDb,
      chatId: -300,
      actorId: 9999,
      run: { explicit: false, isCurrent: () => true },
    });

    assert.equal(tool.name, 'chat_memory');
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(
      Object.keys(tool.parameters.properties).sort(),
      ['action', 'category', 'displayName', 'limit', 'memoryId', 'query', 'scope', 'text', 'userId', 'username'],
    );
    for (const key of Object.keys(tool.parameters.properties)) {
      assert.equal(typeof tool.parameters.properties[key].description, 'string');
      assert(tool.parameters.properties[key].description.length > 0);
    }

    // Autonomous remember in chat scope (default) and universal scope
    const rem1 = await result(tool, {
      action: 'remember',
      userId: 42,
      username: '@Bob',
      displayName: 'Bob',
      category: 'preference',
      text: 'Предпочитает отвечать коротко',
    });
    assert.equal(rem1.saved, true);
    assert.equal(rem1.created, true);
    assert.equal(rem1.scope, 'chat');

    // Duplicate remember updates existing rather than duplicating
    const remDup = await result(tool, {
      action: 'remember',
      userId: 42,
      username: 'bob',
      category: 'preference',
      text: 'предпочитает отвечать коротко',
    });
    assert.equal(remDup.created, false);
    assert.equal(remDup.memoryId, rem1.memoryId);

    const remUni = await result(tool, {
      action: 'remember',
      scope: 'universal',
      userId: 42,
      username: '@Bob',
      text: 'Разработчик на Go',
    });
    assert.equal(remUni.saved, true);
    assert.equal(remUni.scope, 'universal');

    // Search & list default to scope='both'
    const searched = await result(tool, { action: 'search', userId: 42, query: 'коротко' });
    assert.equal(searched.scope, 'both');
    assert.equal(searched.chatMemories.length, 1);
    assert.equal(searched.universalMemories.length, 0);

    const listed = await result(tool, { action: 'list', username: '@BOB' });
    assert.equal(listed.scope, 'both');
    assert.equal(listed.memories.length, 2);

    // Update & forget
    const upd = await result(tool, {
      action: 'update',
      memoryId: rem1.memoryId,
      text: 'Предпочитает ответы с примерами кода',
    });
    assert.equal(upd.updated, true);
    assert.equal(upd.memory.text, 'Предпочитает ответы с примерами кода');

    const forgotten = await result(tool, { action: 'forget', memoryId: rem1.memoryId });
    assert.equal(forgotten.deleted, 1);

    // Write scope='both' rejected
    await assert.rejects(result(tool, { action: 'remember', scope: 'both', text: 'bad' }));
    await assert.rejects(result(tool, { action: 'forget', scope: 'both', memoryId: 1 }));

    // Stale run rejected
    let current = true;
    const staleTool = createChatMemoryTool({
      notesDb,
      chatId: -300,
      run: { isCurrent: () => current },
    });
    current = false;
    await assert.rejects(result(staleTool, { action: 'list' }), /changed/i);
  } finally {
    notesDb.close();
  }
});

test('buildKnowledgeAndMemoryContext returns universalKnowledge, chatKnowledge, chatMemory cleanly and clips long entries', () => {
  // Gracefully empty when DBs/chatId unavailable
  assert.deepEqual(buildKnowledgeAndMemoryContext({}), {
    universalKnowledge: [],
    chatKnowledge: [],
    chatMemory: { chatMemories: [], universalMemories: [], memberProfiles: [] },
  });

  const dir = mkdtempSync(join(tmpdir(), 'pi-kb-mem-ctx-'));
  const notesDb = new NotesDatabase({
    chatDbDir: join(dir, 'chats'),
    universalDbPath: join(dir, 'universal.sqlite'),
    ownerIds: new Set([1]),
    staffIds: new Set([1]),
  });
  const adminDb = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([1]));

  try {
    // Missing chatId still returns universalKnowledge if available, without creating chat DB files
    notesDb.add({ scope: 'universal', actorId: 1, text: 'Универсальная заметка '.repeat(40) });
    const noChatCtx = buildKnowledgeAndMemoryContext({ notesDb, database: adminDb, chatId: null });
    assert.equal(noChatCtx.universalKnowledge.length, 1);
    assert(noChatCtx.universalKnowledge[0].text.length <= 500);
    assert(noChatCtx.universalKnowledge[0].text.endsWith('…'));
    assert.deepEqual(noChatCtx.chatKnowledge, []);
    assert.equal(existsSync(join(dir, 'chats')), false);

    // Populate chat KB, chat/universal memories, and user activity profiles
    notesDb.add({ chatId: -500, scope: 'chat', actorId: 1, text: 'Правила чата -500' });
    notesDb.rememberMemory({
      scope: 'chat',
      chatId: -500,
      userId: 101,
      username: 'alice',
      displayName: 'Alice',
      text: 'Факт в чате '.repeat(50),
    });
    notesDb.rememberMemory({
      scope: 'chat',
      chatId: -500,
      category: 'context',
      text: 'Общий контекст чата',
    });
    notesDb.rememberMemory({
      scope: 'universal',
      chatId: -500,
      userId: 101,
      username: 'alice',
      text: 'Межчатовый факт об Алисе',
    });
    notesDb.rememberMemory({
      scope: 'universal',
      chatId: -999,
      userId: 202,
      username: 'stranger',
      text: 'Чужой факт',
    });
    adminDb.recordUserActivity(-500, { userId: 101, username: 'alice', name: 'Alice', timestamp: 1000 });
    adminDb.addSanctionWarning(-500, 101, 1, 'test warn', 9999999999999, 2000);

    // Pass only username in activeUsers; buildKnowledgeAndMemoryContext resolves userId via AdminDatabase
    const ctx = buildKnowledgeAndMemoryContext({
      notesDb,
      database: adminDb,
      chatId: -500,
      activeUsers: [{ username: '@Alice' }],
    });
    assert.equal(ctx.universalKnowledge.length, 1);
    assert.equal(ctx.chatKnowledge.length, 1);
    assert.equal(ctx.chatKnowledge[0].text, 'Правила чата -500');
    assert.equal(ctx.chatMemory.chatMemories.length, 2);
    assert(ctx.chatMemory.chatMemories.every((m) => m.text.length <= 350));
    assert.equal(ctx.chatMemory.universalMemories.length, 1);
    assert.equal(ctx.chatMemory.universalMemories[0].text, 'Межчатовый факт об Алисе');
    assert.equal(ctx.chatMemory.memberProfiles.length, 1);
    assert.equal(ctx.chatMemory.memberProfiles[0].userId, 101);
    assert.equal(ctx.chatMemory.memberProfiles[0].messageCount, 1);
    assert.equal(ctx.chatMemory.memberProfiles[0].totalWarns, 1);
  } finally {
    notesDb.close();
    adminDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
