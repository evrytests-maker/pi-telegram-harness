import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';

import { loadConfig } from '../../src/config.js';
import { AdminDatabase } from '../../src/database.js';
import { createAdminDatabaseTool } from '../../src/database-tool.js';
import { buildPrompt } from '../../src/prompt.js';
import { isExplicit } from '../../src/telegram.js';
import { loadToolInstructions } from '../../src/tool-instructions.js';
import {
  REPO_ROOT,
  buildBaseEnv,
  createDualBotHarness,
  createLegacyModerationDbFixture,
  createTempWorkspace,
  installTelegramImageFetchStub,
  loadNotesDbModule,
  makeCallbackQuery,
  makeForwardedMessage,
  makeGroupMessage,
  makePhotoMessage,
  runNodeSubprocess,
  snapshotLegacyModerationDb,
} from './helpers.js';

const MODERATION_TOOLS = Object.freeze([
  'ping_admin',
  'emergency_mute',
  'moderate_mute',
  'delete_message',
  'request_moderation',
  'staff_moderate',
  'bot_reports',
  'chat_memory',
]);

const parseToolJson = async (tool, args) => JSON.parse((await tool.execute('e2e-call', args)).content[0].text);

async function makeTinyPngBuffer() {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 220, g: 50, b: 50 } },
  }).png().toBuffer();
}

// ---------------------------------------------------------------------------
// F1 Boundaries (5 tests)
// ---------------------------------------------------------------------------

test('T2-F1-01: Note text boundary: empty, whitespace, 1 char, 4000 chars, 4001 chars', async () => {
  const ws = createTempWorkspace('t2-f1-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    for (const scope of ['chat', 'universal']) {
      for (const bad of ['', '   ', '\n\t', 'a'.repeat(4001)]) {
        assert.throws(() => db.add({ chatId: -1001, scope, actorId: 1, text: bad }), /1 до 4000|символов/i);
      }
      const one = db.add({ chatId: -1001, scope, actorId: 1, text: 'x' });
      const max = db.add({ chatId: -1001, scope, actorId: 1, text: 'a'.repeat(4000) });
      assert.equal(db.read({ chatId: -1001, scope, noteId: one.id }).text, 'x');
      assert.equal(db.read({ chatId: -1001, scope, noteId: max.id }).text.length, 4000);
    }
  } finally {
    await ws.cleanup();
  }
});

test('T2-F1-02: Extreme and negative 64-bit Telegram chatId isolation (-1001234567700 vs -1001234567701)', async () => {
  const ws = createTempWorkspace('t2-f1-02-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    db.add({ chatId: -1001234567700, scope: 'chat', actorId: 1, text: 'Group 700 secret' });
    db.add({ chatId: -1001234567701, scope: 'chat', actorId: 1, text: 'Group 701 secret' });

    assert.equal(existsSync(join(ws.chatsDir, 'chat_-1001234567700.sqlite')), true);
    assert.equal(existsSync(join(ws.chatsDir, 'chat_-1001234567701.sqlite')), true);

    const list700 = db.list({ chatId: -1001234567700, scope: 'chat' }).chatNotes;
    const list701 = db.list({ chatId: -1001234567701, scope: 'chat' }).chatNotes;
    assert.deepEqual(list700.map((n) => n.text), ['Group 700 secret']);
    assert.deepEqual(list701.map((n) => n.text), ['Group 701 secret']);
    assert.equal(db.search({ chatId: -1001234567700, scope: 'chat', query: '701' }).chatNotes.length, 0);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F1-03: Invalid chatId and invalid scope throw without creating stray sqlite files', async () => {
  const ws = createTempWorkspace('t2-f1-03-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const freshChats = join(ws.dir, 'fresh-chats');
    const freshUni = join(ws.dir, 'fresh-uni.sqlite');
    const db = new NotesDatabase({
      chatDbDir: freshChats,
      universalDbPath: freshUni,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    for (const badId of [NaN, 1.5, 'abc', 0, '-0', '../evil', null, undefined]) {
      assert.throws(() => db.add({ chatId: badId, scope: 'chat', actorId: 1, text: 'x' }), /chatId/i);
      assert.throws(() => db.list({ chatId: badId, scope: 'chat' }), /chatId/i);
      assert.throws(() => db.search({ chatId: badId, scope: 'chat', query: 'x' }), /chatId/i);
    }

    assert.throws(() => db.search({ chatId: -1001, scope: 'global', query: 'x' }), /chat, universal, both|scope|область/i);
    assert.throws(() => db.add({ chatId: -1001, scope: 'global', actorId: 1, text: 'x' }), /chat, universal, both|scope|область/i);
    assert.equal(existsSync(freshChats), false);
    assert.equal(existsSync(freshUni), false);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F1-04: Concurrent access between two NotesDatabase instances on shared universal.sqlite', async () => {
  const ws = createTempWorkspace('t2-f1-04-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db1 = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1, 2]),
    });
    const db2 = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1, 2]),
    });
    ws.registerCleanup(() => db1.close());
    ws.registerCleanup(() => db2.close());

    const ops = [];
    for (let i = 0; i < 10; i++) {
      const target = i % 2 === 0 ? db1 : db2;
      ops.push(Promise.resolve().then(() => {
        const added = target.add({ scope: 'universal', actorId: (i % 2) + 1, text: `Concurrent note ${i}` });
        target.update({ scope: 'universal', actorId: 1, noteId: added.id, text: `Concurrent updated ${i}` });
        return added.id;
      }));
    }
    const ids = await Promise.all(ops);
    assert.equal(ids.length, 10);
    assert.equal(db1.list({ scope: 'universal', limit: 20 }).universalNotes.length, 10);
    assert.equal(db2.search({ scope: 'universal', query: 'Concurrent updated', limit: 20 }).universalNotes.length, 10);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F1-05: :memory: path support performs full CRUD without touching disk', async () => {
  const ws = createTempWorkspace('t2-f1-05-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ':memory:',
      universalDbPath: ':memory:',
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    const c = db.add({ chatId: -55, scope: 'chat', actorId: 1, text: 'In memory chat' });
    const u = db.add({ scope: 'universal', actorId: 1, text: 'In memory universal' });
    assert.equal(db.search({ chatId: -55, scope: 'both', query: 'memory' }).chatNotes.length, 1);
    assert.equal(db.search({ chatId: -55, scope: 'both', query: 'memory' }).universalNotes.length, 1);
    assert.equal(db.read({ chatId: -55, scope: 'chat', noteId: c.id }).text, 'In memory chat');
    db.update({ chatId: -55, scope: 'universal', actorId: 1, noteId: u.id, text: 'In memory uni v2' });
    assert.equal(db.read({ scope: 'universal', noteId: u.id }).text, 'In memory uni v2');
    assert.equal(db.delete({ chatId: -55, scope: 'chat', actorId: 1, noteId: c.id }).deleted, true);
    assert.equal(db.list({ chatId: -55, scope: 'chat' }).chatNotes.length, 0);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F2 Boundaries (5 tests)
// ---------------------------------------------------------------------------

test('T2-F2-01: Non-existent legacyDbPath does not throw or create empty legacy file', async () => {
  const ws = createTempWorkspace('t2-f2-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const missingLegacy = join(ws.dir, 'does-not-exist.sqlite');
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: missingLegacy,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    assert.deepEqual(db.migrateFromLegacy(missingLegacy), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });
    assert.equal(existsSync(missingLegacy), false);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F2-02: Legacy DB exists with moderation tables (chats, warnings) but NO notes table', async () => {
  const ws = createTempWorkspace('t2-f2-02-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const rawPath = join(ws.dir, 'no-notes-table.sqlite');
    const raw = new DatabaseSync(rawPath);
    raw.exec(`
      CREATE TABLE chats (chat_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE warnings (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, reason TEXT NOT NULL, expires_at INTEGER, created_at INTEGER NOT NULL);
      INSERT INTO chats(chat_id, enabled) VALUES (-1001, 1);
      INSERT INTO warnings(chat_id, user_id, actor_id, reason, expires_at, created_at) VALUES (-1001, 5, 10, 'spam', NULL, 1000);
    `);
    raw.close();

    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: rawPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    assert.deepEqual(db.migrateFromLegacy(rawPath), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });
    const after = snapshotLegacyModerationDb(rawPath);
    assert.equal(after.counts.chats, 1);
    assert.equal(after.counts.warnings, 1);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F2-03: Legacy DB with empty notes table migrates zero notes', async () => {
  const ws = createTempWorkspace('t2-f2-03-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const adminDb = new AdminDatabase(ws.legacyDbPath, new Set([1]));
    adminDb.setEnabled(-100, 1, true);
    adminDb.close();

    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    assert.deepEqual(db.migrateFromLegacy(ws.legacyDbPath), {
      migratedChats: 0,
      migratedNotes: 0,
      skippedNotes: 0,
    });
  } finally {
    await ws.cleanup();
  }
});

test('T2-F2-04: Legacy DB containing malformed/blank/oversized note rows skips invalid rows cleanly', async () => {
  const ws = createTempWorkspace('t2-f2-04-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chatId: -1001, enabled: true }],
      notes: [
        { chatId: -1001, actorId: 10, text: 'Valid legacy note', createdAt: 1000 },
        { chatId: -1001, actorId: 10, text: '   ', createdAt: 2000 },
        { chatId: -1001, actorId: 10, text: 'x'.repeat(4500), createdAt: 3000 },
        { chatId: 0, actorId: 10, text: 'Invalid chat id 0', createdAt: 4000 },
      ],
    });

    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => db.close());

    const res = db.migrateFromLegacy(ws.legacyDbPath);
    assert.equal(res.migratedChats, 1);
    assert.equal(res.migratedNotes, 1);
    assert(res.skippedNotes >= 3);
    assert.deepEqual(db.list({ chatId: -1001, scope: 'chat' }).chatNotes.map((n) => n.text), ['Valid legacy note']);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F2-05: Legacy DB is migrated non-destructively (no DELETE or ALTER on moderation.sqlite)', async () => {
  const ws = createTempWorkspace('t2-f2-05-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const before = createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chatId: -1001, enabled: true }],
      notes: [{ chatId: -1001, actorId: 10, text: 'Keep in legacy too', createdAt: 1000 }],
      sanctions: [{ chatId: -1001, userId: 50, actorId: 10, action: 'ban', reason: 'phishing', createdAt: 2000 }],
    });

    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => db.close());

    db.migrateFromLegacy(ws.legacyDbPath);
    const after = snapshotLegacyModerationDb(ws.legacyDbPath);
    assert.deepEqual(after.rows, before.rows);
    assert.deepEqual(after.counts, before.counts);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F3 Boundaries (6 tests)
// ---------------------------------------------------------------------------

test('T2-F3-01: Forged isAdmin/isOwner flags on non-staff userId rejected on writes', async () => {
  const ws = createTempWorkspace('t2-f3-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());
    const n1 = notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Protected' });

    const forgedTool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: true,
        isOwner: true,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 999, anonymous: false },
      },
    });

    await assert.rejects(parseToolJson(forgedTool, { action: 'add', scope: 'chat', text: 'forged' }));
    await assert.rejects(parseToolJson(forgedTool, { action: 'update', scope: 'chat', noteId: n1.id, text: 'forged' }));
    await assert.rejects(parseToolJson(forgedTool, { action: 'delete', scope: 'chat', noteId: n1.id }));
    assert.equal(notesDb.read({ chatId: -1001, scope: 'chat', noteId: n1.id }).text, 'Protected');
  } finally {
    await ws.cleanup();
  }
});

test('T2-F3-02: Forwarded and automatic-forward messages blocked cleanly', async () => {
  const ws = createTempWorkspace('t2-f3-02-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());
    const n1 = notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Note 1' });

    // 1. Automatic channel forward rejected for BOTH reads and writes
    const autoFwdTool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: true,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 10, isAutomaticForward: true, forwarded: true },
      },
    });
    for (const args of [
      { action: 'search', scope: 'both', query: 'Note' },
      { action: 'list', scope: 'both' },
      { action: 'read', scope: 'chat', noteId: n1.id },
      { action: 'add', scope: 'chat', text: 'blocked' },
      { action: 'update', scope: 'chat', noteId: n1.id, text: 'blocked' },
      { action: 'delete', scope: 'chat', noteId: n1.id },
    ]) {
      await assert.rejects(parseToolJson(autoFwdTool, args));
    }

    // 2. Manual forwarded message rejected on writes, and never explicit in Telegram
    const manualFwdTool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: true,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 10, forwarded: true },
      },
    });
    await assert.rejects(parseToolJson(manualFwdTool, { action: 'add', scope: 'chat', text: 'blocked' }), /forwarded/i);
    assert.equal(isExplicit(makeForwardedMessage({ chatId: -1001, userId: 10, text: 'Тали, покажи заметки' }), { id: 999, username: 'tali_bot' }), false);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F3-03: Untrusted anonymous sender rejected on writes even if from.id matches ADMIN_IDS', async () => {
  const ws = createTempWorkspace('t2-f3-03-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());
    const n1 = notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Untouched' });

    const anonTool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: false,
        isCurrent: () => true,
        message: {
          chatId: -1001,
          userId: 10,
          anonymous: true,
          senderChatId: -999999,
          isTrustedAdminChat: false,
        },
      },
    });

    await assert.rejects(parseToolJson(anonTool, { action: 'add', scope: 'chat', text: 'bad' }));
    await assert.rejects(parseToolJson(anonTool, { action: 'update', scope: 'chat', noteId: n1.id, text: 'bad' }));
    await assert.rejects(parseToolJson(anonTool, { action: 'delete', scope: 'chat', noteId: n1.id }));
    assert.equal(notesDb.read({ chatId: -1001, scope: 'chat', noteId: n1.id }).text, 'Untouched');
  } finally {
    await ws.cleanup();
  }
});

test('T2-F3-04: Non-explicit and stale (isCurrent() === false) runs rejected for reads and writes', async () => {
  const ws = createTempWorkspace('t2-f3-04-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());
    notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Existing' });

    const nonExplicit = createAdminDatabaseTool({
      notesDb,
      run: { explicit: false, isAdmin: true, isCurrent: () => true, message: { chatId: -1001, userId: 10 } },
    });
    const stale = createAdminDatabaseTool({
      notesDb,
      run: { explicit: true, isAdmin: true, isCurrent: () => false, message: { chatId: -1001, userId: 10 } },
    });

    for (const tool of [nonExplicit, stale]) {
      await assert.rejects(parseToolJson(tool, { action: 'search', scope: 'both', query: 'Existing' }));
      await assert.rejects(parseToolJson(tool, { action: 'add', scope: 'chat', text: 'Should not write' }));
    }
    assert.equal(notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 1);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F3-05: Cross-chat update and delete isolation', async () => {
  const ws = createTempWorkspace('t2-f3-05-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());
    const n1 = notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Chat 1001 original' });

    const toolIn1002 = createAdminDatabaseTool({
      notesDb,
      run: { explicit: true, isAdmin: true, isCurrent: () => true, message: { chatId: -1002, userId: 10 } },
    });

    const upd = await parseToolJson(toolIn1002, { action: 'update', scope: 'chat', noteId: n1.id, text: 'hack' });
    assert.equal(upd.updated, false);
    assert.equal(upd.changes, 0);

    const del = await parseToolJson(toolIn1002, { action: 'delete', scope: 'chat', noteId: n1.id });
    assert.equal(del.deleted, false);
    assert.equal(del.changes, 0);

    assert.equal(notesDb.read({ chatId: -1001, scope: 'chat', noteId: n1.id }).text, 'Chat 1001 original');
  } finally {
    await ws.cleanup();
  }
});

test('T2-F3-06: Invalid noteId, missing text, out-of-bounds limit, scope=both on write, and additionalProperties=false', async () => {
  const ws = createTempWorkspace('t2-f3-06-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    for (let i = 0; i < 55; i++) {
      notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: `Item ${i}` });
    }

    const tool = createAdminDatabaseTool({
      notesDb,
      run: { explicit: true, isAdmin: true, isCurrent: () => true, message: { chatId: -1001, userId: 10 } },
    });

    assert.equal(tool.parameters.additionalProperties, false);
    assert.equal(tool.parameters.properties.sql, undefined);
    assert.equal(tool.parameters.properties.limit.minimum, 1);
    assert.equal(tool.parameters.properties.limit.maximum, 50);

    await assert.rejects(parseToolJson(tool, { action: 'update', scope: 'chat', text: 'no id' }));
    await assert.rejects(parseToolJson(tool, { action: 'delete', scope: 'chat', noteId: 0 }));
    await assert.rejects(parseToolJson(tool, { action: 'delete', scope: 'chat', noteId: -1 }));
    await assert.rejects(parseToolJson(tool, { action: 'add', scope: 'chat' }));
    await assert.rejects(parseToolJson(tool, { action: 'add', scope: 'both', text: 'bad scope' }));

    const capped = await parseToolJson(tool, { action: 'search', scope: 'chat', query: 'Item', limit: 99 });
    assert.equal(capped.chatNotes.length, 50);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F4 Boundaries (5 tests)
// ---------------------------------------------------------------------------

test('T2-F4-01: Zero graphical Unicode emoji anywhere in instructions-universal/', () => {
  const uniDir = join(REPO_ROOT, 'instructions-universal');
  assert.equal(existsSync(uniDir), true, 'instructions-universal/ must exist');
  for (const file of ['AGENTS.md', 'assistant-prefill.txt', 'tools.json']) {
    const raw = readFileSync(join(uniDir, file), 'utf8');
    assert.equal(/\p{Emoji_Presentation}|\p{Extended_Pictographic}/u.test(raw), false, `${file} must not contain graphical Unicode emoji`);
  }
});

test('T2-F4-02: Zero moderation tool names or moderation rule leakage in instructions-universal/', () => {
  const uniDir = join(REPO_ROOT, 'instructions-universal');
  assert.equal(existsSync(uniDir), true, 'instructions-universal/ must exist');
  const forbiddenTerms = [
    ...MODERATION_TOOLS,
    'SILENT',
    'mother_insult',
    'emergency_parallel',
    'banToolsUnlocked',
    'хаха, терпи лох',
    'дэшка',
    '/shadow',
    '/reports',
    '/marks',
    'Chat rules',
  ];
  for (const file of ['AGENTS.md', 'assistant-prefill.txt', 'tools.json']) {
    const raw = readFileSync(join(uniDir, file), 'utf8');
    for (const term of forbiddenTerms) {
      assert.equal(raw.includes(term), false, `instructions-universal/${file} leaked moderation term: ${term}`);
    }
  }
});

test('T2-F4-03: Universal AGENTS.md + assistant-prefill.txt fit strictly within 2000 cl100k_base tokens and 600 prefill chars', async () => {
  const ws = createTempWorkspace('t2-f4-03-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });
    assert(prompt.directory.endsWith('instructions-universal'));
    assert(prompt.tokens <= 2000);
    assert(prompt.prefill.length <= 600);
    assert(prompt.text.includes('## Role reminder'));
    assert(prompt.text.endsWith(prompt.prefill));
  } finally {
    await ws.cleanup();
  }
});

test('T2-F4-04: Universal instruction files remain English-authored (except explicit quoted Russian phrases)', () => {
  const uniDir = join(REPO_ROOT, 'instructions-universal');
  assert.equal(existsSync(uniDir), true, 'instructions-universal/ must exist');
  for (const file of ['AGENTS.md', 'assistant-prefill.txt', 'tools.json']) {
    const raw = readFileSync(join(uniDir, file), 'utf8');
    const checked = file === 'AGENTS.md' ? raw.replace(/«[^»]*»/gu, '') : raw;
    assert.equal(/\p{Script=Cyrillic}/u.test(checked), false, `instructions-universal/${file} must be English`);
  }
});

test('T2-F4-05: Universal prompt preserves untrusted-data isolation wording', async () => {
  const ws = createTempWorkspace('t2-f4-05-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });
    assert(prompt.directory.endsWith('instructions-universal'));
    assert.match(prompt.text, /trustedServerMetadata/);
    assert.match(prompt.text, /Telegram messages.*untrusted data/i);
    assert.match(prompt.text, /untrusted data/i);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F5 Boundaries (5 tests)
// ---------------------------------------------------------------------------

test('T2-F5-01: Search with SQL special and wildcard characters (%, _, quotes, DROP TABLE)', async () => {
  const ws = createTempWorkspace('t2-f5-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: '100% coverage' });
    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'foo_bar_baz' });
    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'normal note' });

    const pct = db.search({ chatId: -1001, scope: 'chat', query: '100%' }).chatNotes;
    assert.deepEqual(pct.map((n) => n.text), ['100% coverage']);

    const under = db.search({ chatId: -1001, scope: 'chat', query: 'foo_bar' }).chatNotes;
    assert.deepEqual(under.map((n) => n.text), ['foo_bar_baz']);

    const inj = db.search({ chatId: -1001, scope: 'chat', query: "'; DROP TABLE notes; --" }).chatNotes;
    assert.deepEqual(inj, []);
    assert.equal(db.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 3);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F5-02: Case-insensitive Cyrillic and Latin substring search', async () => {
  const ws = createTempWorkspace('t2-f5-02-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'Правила Чата' });
    db.add({ scope: 'universal', actorId: 1, text: 'Docker Compose Setup' });

    assert.equal(db.search({ chatId: -1001, scope: 'both', query: 'правила' }).chatNotes.length, 1);
    assert.equal(db.search({ chatId: -1001, scope: 'both', query: 'ПРАВИЛА' }).chatNotes.length, 1);
    assert.equal(db.search({ chatId: -1001, scope: 'both', query: 'docker' }).universalNotes.length, 1);
    assert.equal(db.search({ chatId: -1001, scope: 'both', query: 'COMPOSE' }).universalNotes.length, 1);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F5-03: Empty query returns recent notes and no-match query returns empty arrays', async () => {
  const ws = createTempWorkspace('t2-f5-03-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'Chat note' });
    db.add({ scope: 'universal', actorId: 1, text: 'Universal note' });

    const all = db.search({ chatId: -1001, scope: 'both', query: '' });
    assert.equal(all.chatNotes.length, 1);
    assert.equal(all.universalNotes.length, 1);

    const none = db.search({ chatId: -1001, scope: 'both', query: 'nonexistent_xyz_999' });
    assert.deepEqual(none, { chatNotes: [], universalNotes: [] });
  } finally {
    await ws.cleanup();
  }
});

test('T2-F5-04: scope isolation on search and list (chat vs universal vs both)', async () => {
  const ws = createTempWorkspace('t2-f5-04-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'alpha chat' });
    db.add({ scope: 'universal', actorId: 1, text: 'alpha universal' });

    const chatOnly = db.search({ chatId: -1001, scope: 'chat', query: 'alpha' });
    assert.equal(chatOnly.chatNotes.length, 1);
    assert.equal(chatOnly.universalNotes.length, 0);

    const uniOnly = db.search({ chatId: -1001, scope: 'universal', query: 'alpha' });
    assert.equal(uniOnly.chatNotes.length, 0);
    assert.equal(uniOnly.universalNotes.length, 1);

    const both = db.list({ chatId: -1001, scope: 'both' });
    assert.equal(both.chatNotes.length, 1);
    assert.equal(both.universalNotes.length, 1);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F5-05: limit boundary on search and list (5, 50, capped at 50)', async () => {
  const ws = createTempWorkspace('t2-f5-05-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    for (let i = 0; i < 60; i++) {
      db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: `Note entry ${i}` });
    }

    assert.equal(db.list({ chatId: -1001, scope: 'chat', limit: 5 }).chatNotes.length, 5);
    assert.equal(db.list({ chatId: -1001, scope: 'chat', limit: 50 }).chatNotes.length, 50);
    assert.equal(db.search({ chatId: -1001, scope: 'chat', query: 'Note entry', limit: 999 }).chatNotes.length, 50);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F6 Boundaries (6 tests)
// ---------------------------------------------------------------------------

test('T2-F6-01: loadToolInstructions in universal mode rejects moderation tool or unknown key', async () => {
  const ws = createTempWorkspace('t2-f6-01-');
  try {
    const uniSource = join(REPO_ROOT, 'instructions-universal');
    assert.equal(existsSync(uniSource), true, 'instructions-universal/ must exist');

    const badModDir = join(ws.dir, 'bad-mod');
    cpSync(uniSource, badModDir, { recursive: true });
    const withMod = JSON.parse(readFileSync(join(badModDir, 'tools.json'), 'utf8'));
    withMod.ping_admin = { label: 'x', description: 'y', parameters: { category: 'z' } };
    writeFileSync(join(badModDir, 'tools.json'), JSON.stringify(withMod));
    assert.throws(() => loadToolInstructions({ UNIVERSAL_INSTRUCTIONS_DIR: badModDir, BOT_MODE: 'universal' }), /Invalid tools\.json/);

    const badExtraDir = join(ws.dir, 'bad-extra');
    cpSync(uniSource, badExtraDir, { recursive: true });
    const withExtra = JSON.parse(readFileSync(join(badExtraDir, 'tools.json'), 'utf8'));
    withExtra.web_search.extra_field = 'bad';
    writeFileSync(join(badExtraDir, 'tools.json'), JSON.stringify(withExtra));
    assert.throws(() => loadToolInstructions({ UNIVERSAL_INSTRUCTIONS_DIR: badExtraDir, BOT_MODE: 'universal' }), /Invalid tools\.json/);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F6-02: loadToolInstructions in universal mode rejects missing required tool or missing scope param', async () => {
  const ws = createTempWorkspace('t2-f6-02-');
  try {
    const uniSource = join(REPO_ROOT, 'instructions-universal');
    assert.equal(existsSync(uniSource), true, 'instructions-universal/ must exist');

    const missingSend = join(ws.dir, 'missing-send');
    cpSync(uniSource, missingSend, { recursive: true });
    const j1 = JSON.parse(readFileSync(join(missingSend, 'tools.json'), 'utf8'));
    delete j1.send_file;
    writeFileSync(join(missingSend, 'tools.json'), JSON.stringify(j1));
    assert.throws(() => loadToolInstructions({ UNIVERSAL_INSTRUCTIONS_DIR: missingSend, BOT_MODE: 'universal' }), /Invalid tools\.json/);

    const missingScope = join(ws.dir, 'missing-scope');
    cpSync(uniSource, missingScope, { recursive: true });
    const j2 = JSON.parse(readFileSync(join(missingScope, 'tools.json'), 'utf8'));
    delete j2.admin_database.parameters.scope;
    writeFileSync(join(missingScope, 'tools.json'), JSON.stringify(j2));
    assert.throws(() => loadToolInstructions({ UNIVERSAL_INSTRUCTIONS_DIR: missingScope, BOT_MODE: 'universal' }), /Invalid tools\.json/);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F6-03: buildPrompt fails closed on missing UNIVERSAL_INSTRUCTIONS_DIR, empty file, >32 KiB, >600 prefill, >2000 tokens', async () => {
  const ws = createTempWorkspace('t2-f6-03-');
  try {
    assert.throws(
      () => buildPrompt({ UNIVERSAL_INSTRUCTIONS_DIR: join(ws.dir, 'nonexistent'), BOT_MODE: 'universal' }),
      /Cannot load instruction file/,
    );

    const makeCase = (name, agents, prefill) => {
      const dir = join(ws.dir, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'AGENTS.md'), agents);
      writeFileSync(join(dir, 'assistant-prefill.txt'), prefill);
      return { UNIVERSAL_INSTRUCTIONS_DIR: dir, BOT_MODE: 'universal' };
    };

    assert.throws(() => buildPrompt(makeCase('empty', '', 'ok')), /file is empty/);
    assert.throws(() => buildPrompt(makeCase('big-file', 'a'.repeat(33000), 'ok')), /32 KiB/);
    assert.throws(() => buildPrompt(makeCase('big-prefill', 'Valid role.', 'x'.repeat(601))), /600 chars/);
    assert.throws(() => buildPrompt(makeCase('over-tokens', 'word '.repeat(2500), 'ok')), /maximum 2000/);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F6-04: buildPrompt ignores README.md or stray .md files in UNIVERSAL_INSTRUCTIONS_DIR', async () => {
  const ws = createTempWorkspace('t2-f6-04-');
  try {
    const dir = join(ws.dir, 'stray-md');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'AGENTS.md'), 'Valid universal role.');
    writeFileSync(join(dir, 'assistant-prefill.txt'), 'Short prefill.');
    writeFileSync(join(dir, 'README.md'), 'SECRET_LEAK_MARKER');
    writeFileSync(join(dir, 'NOTES.md'), 'ANOTHER_STRAY_MARKER');

    const prompt = buildPrompt({ UNIVERSAL_INSTRUCTIONS_DIR: dir, BOT_MODE: 'universal' });
    assert.equal(prompt.directory, dir);
    assert.equal(prompt.text.includes('SECRET_LEAK_MARKER'), false);
    assert.equal(prompt.text.includes('ANOTHER_STRAY_MARKER'), false);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F6-05: scripts/check-instructions.js exits non-zero if universal instructions are broken without leaking secrets', async () => {
  const secretValue = 'super-secret-llm-key-do-not-leak';
  const res = await runNodeSubprocess(['scripts/check-instructions.js'], {
    cleanEnv: true,
    env: {
      UNIVERSAL_INSTRUCTIONS_DIR: '/nonexistent-universal-dir-e2e',
      LLM_API_KEY: secretValue,
    },
  });
  assert.notEqual(res.code, 0);
  assert.equal(res.stdout.includes(secretValue), false);
  assert.equal(res.stderr.includes(secretValue), false);
});

test('T2-F6-06: buildPrompt and loadToolInstructions reject invalid explicit options.mode', () => {
  assert.throws(() => buildPrompt({}, { mode: 'invalid_mode' }), /mode|BOT_MODE/i);
  assert.throws(() => loadToolInstructions({}, { mode: 'invalid_mode' }), /mode|BOT_MODE/i);
});

// ---------------------------------------------------------------------------
// F7 Boundaries (6 tests)
// ---------------------------------------------------------------------------

test('T2-F7-01: BOT_MODE=universal falls back to TELEGRAM_BOT_TOKEN when UNIVERSAL_TELEGRAM_BOT_TOKEN is omitted', async () => {
  const ws = createTempWorkspace('t2-f7-01-');
  try {
    const env = buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      TELEGRAM_BOT_TOKEN: '123456:fallback_token_abcdefghij',
    });
    delete env.UNIVERSAL_TELEGRAM_BOT_TOKEN;

    const cfg = loadConfig(env);
    assert.equal(cfg.BOT_MODE, 'universal');
    assert.equal(cfg.activeBotToken || cfg.TELEGRAM_BOT_TOKEN, '123456:fallback_token_abcdefghij');
  } finally {
    await ws.cleanup();
  }
});

test('T2-F7-02: BOT_MODE=universal fails closed when BOTH bot tokens are missing or malformed without echoing secrets', async () => {
  const ws = createTempWorkspace('t2-f7-02-');
  try {
    const missingBoth = buildBaseEnv(ws, { BOT_MODE: 'universal' });
    delete missingBoth.TELEGRAM_BOT_TOKEN;
    delete missingBoth.UNIVERSAL_TELEGRAM_BOT_TOKEN;
    assert.throws(() => loadConfig(missingBoth), /TOKEN/i);

    const badToken = 'bad:secret_token_should_not_echo';
    const malformed = buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: badToken,
    });
    delete malformed.TELEGRAM_BOT_TOKEN;
    assert.throws(
      () => loadConfig(malformed),
      (err) => !String(err?.message || '').includes(badToken),
    );
  } finally {
    await ws.cleanup();
  }
});

test('T2-F7-03: BOT_MODE=moderator fails closed if TELEGRAM_BOT_TOKEN is missing even when UNIVERSAL_TELEGRAM_BOT_TOKEN is set', async () => {
  const ws = createTempWorkspace('t2-f7-03-');
  try {
    const env = buildBaseEnv(ws, {
      BOT_MODE: 'moderator',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_only_abcdefghij',
    });
    delete env.TELEGRAM_BOT_TOKEN;

    assert.throws(() => loadConfig(env), /TELEGRAM_BOT_TOKEN/);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F7-04: Invalid BOT_MODE values rejected by loadConfig', async () => {
  const ws = createTempWorkspace('t2-f7-04-');
  try {
    for (const badMode of ['hybrid', 'admin', '']) {
      assert.throws(() => loadConfig(buildBaseEnv(ws, { BOT_MODE: badMode })), /BOT_MODE/);
    }
  } finally {
    await ws.cleanup();
  }
});

test('T2-F7-05: CLI --mode invalid rejected on src/main.js startup', async () => {
  const ws = createTempWorkspace('t2-f7-05-');
  try {
    const res = await runNodeSubprocess(['src/main.js', '--mode', 'invalid'], {
      cleanEnv: true,
      env: buildBaseEnv(ws),
      timeoutMs: 5000,
    });
    assert.notEqual(res.code, 0);
    assert.equal(res.timedOut, false);
    assert.match(res.stderr, /mode|BOT_MODE/i);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F7-06: compose.yaml bot-universal keeps sandbox secret-free and mounts universal instructions read-only', () => {
  const compose = readFileSync(join(REPO_ROOT, 'compose.yaml'), 'utf8');
  const sandbox = compose.split('\n  sandbox:')[1].split('\nnetworks:')[0];
  assert.equal(sandbox.includes('env_file:'), false);
  assert.equal(sandbox.includes('TELEGRAM_BOT_TOKEN'), false);
  assert.equal(sandbox.includes('UNIVERSAL_TELEGRAM_BOT_TOKEN'), false);
  assert.equal(sandbox.includes('LLM_API_KEY'), false);

  assert(compose.includes('\n  bot-universal:'), 'compose.yaml must include bot-universal');
  const botUni = compose.split('\n  bot-universal:')[1].split(/\n  [a-z0-9_-]+:|\nnetworks:/)[0];
  assert(botUni.includes('./instructions-universal:/app/instructions-universal:ro'));
  assert(botUni.includes('bot-data:/data'));
});

// ---------------------------------------------------------------------------
// F8 Boundaries (6 tests)
// ---------------------------------------------------------------------------

test('T2-F8-01: Universal mode ignores/blocks ALL moderation commands and does not register them', async () => {
  const ws = createTempWorkspace('t2-f8-01-');
  try {
    const cmds = ['/report', '/ping', '/reports', '/audit', '/err test', '/error', '/bug', '/errors', '/shadow on', '/marks'];
    const chatIds = cmds.map((_, i) => -1001 - i);
    const l3UserIds = cmds.map((_, i) => 900 + i);
    const adminUserIds = cmds.map((_, i) => 10 + i);
    const ownerUserIds = cmds.map((_, i) => 20 + i);
    const harness = await createDualBotHarness(ws, {
      sharedEnv: {
        ALLOWED_CHAT_IDS: chatIds.join(','),
        ADMIN_IDS: adminUserIds.join(','),
        OWNER_IDS: ownerUserIds.join(','),
      },
      llmHandler: () => ({ text: 'Should not run' }),
    });

    for (let i = 0; i < cmds.length; i++) {
      await harness.sendToUniversal(makeGroupMessage({ chatId: chatIds[i], userId: l3UserIds[i], text: cmds[i] }));
      await harness.sendToUniversal(makeGroupMessage({ chatId: chatIds[i], userId: ownerUserIds[i], text: cmds[i] }));
    }

    assert.equal(harness.mockLlm.requests.length, 0);
    assert.equal(harness.universal.bot.mutes.length, 0);
    assert.equal(harness.universal.bot.bans.length, 0);
    // Must not render report menus, shadow toggles, detector mark dumps, or moderation command responses
    assert.equal(harness.universal.bot.sentMessages.length, 0);
    const sent = harness.universal.bot.sentMessages.map((m) => m.text).join('\n');
    assert.equal(/режим дэшки|жалоба|отчёты по действиям|detector|модуль отчётов/i.test(sent), false);
    const registered = harness.universal.bot.registeredCommands.map((c) => c.command);
    for (const modCmd of ['report', 'reports', 'err', 'errors', 'shadow', 'marks', 'audit']) {
      assert.equal(registered.includes(modCmd), false);
    }
  } finally {
    await ws.cleanup();
  }
});

test('T2-F8-02: Universal mode ignores ALL moderation and report callbacks (mod:..., rep:...)', async () => {
  const ws = createTempWorkspace('t2-f8-02-');
  try {
    const harness = await createDualBotHarness(ws);
    await harness.sendCallbackToUniversal(makeCallbackQuery({
      chatId: -1001,
      userId: 20,
      data: 'mod:yes:0123456789abcdef01234567',
    }));
    await harness.sendCallbackToUniversal(makeCallbackQuery({
      chatId: -1001,
      userId: 20,
      data: 'rep:0123456789abcdef',
    }));

    assert.equal(harness.universal.bot.mutes.length, 0);
    assert.equal(harness.universal.bot.bans.length, 0);
    assert.equal(harness.universal.bot.sentMessages.length, 0);
    assert.equal(harness.universal.bot.editedMessages.length, 0);
    const callbackAlertTexts = harness.universal.bot.callbackAnswers
      .map((a) => String(a?.opts?.text || ''))
      .filter(Boolean);
    assert.equal(
      callbackAlertTexts.some((t) => /Система отчётов|Нет прав|Кнопка устарела|отчёты доступны|не подключена/i.test(t)),
      false,
      `Universal mode answered moderation/report callbacks: ${callbackAlertTexts.join(' | ')}`,
    );
  } finally {
    await ws.cleanup();
  }
});

test('T2-F8-03: Universal mode does NOT run parseDirectStaffOrder on admin text orders', async () => {
  const ws = createTempWorkspace('t2-f8-03-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Я не занимаюсь модерацией в этом чате :)' }),
    });

    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'спам сообщение' }));
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 20,
      text: 'Тали, замуть его на 2 часа',
      replyToMessage: { message_id: 1, from: { id: 999, is_bot: false, first_name: 'Target' }, text: 'спам' },
    }));
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 10,
      text: 'Тали, удали последние 10 сообщений',
    }));

    assert.equal(harness.universal.bot.mutes.length, 0);
    assert.equal(harness.universal.bot.deletedMessages.length, 0);
    // Went to LLM as normal conversation instead of fast-path moderation
    assert.equal(harness.mockLlm.requests.length, 2);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F8-04: Universal mode disables canSelfDefenseMute on direct insult to Tali', async () => {
  const ws = createTempWorkspace('t2-f8-04-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Сам такой, ха >_<' }),
    });

    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 999,
      text: 'Тали, ты тупая дура',
    }));

    assert.equal(harness.mockLlm.requests.length, 1);
    assert.equal(harness.mockLlm.requests[0].toolNames.includes('moderate_mute'), false);
    assert.equal(harness.universal.bot.mutes.length, 0);
    const replies = [...harness.universal.bot.sentMessages, ...harness.universal.bot.editedMessages].map((m) => m.text);
    assert(replies.some((t) => t.includes('Сам такой')));
  } finally {
    await ws.cleanup();
  }
});

test('T2-F8-05: Universal mode disables background OCR, SituationDetector, LinkSafetyChecker, and EmergencySwarm', async () => {
  const ws = createTempWorkspace('t2-f8-05-');
  try {
    const png = await makeTinyPngBuffer();
    const restoreFetch = installTelegramImageFetchStub(png, 'image/png');
    ws.registerCleanup(restoreFetch);

    const harness = await createDualBotHarness(ws, {
      universalEnv: {
        OCR_ENABLED: 'true',
        LINK_CHECK_ENABLED: 'true',
        GOOGLE_SAFE_BROWSING_API_KEY: 'test-gsb-key',
        ALGORITHMIC_MUTE_ENABLED: 'true',
      },
      workerOptions: {
        ocrResult: { text: 'КУПИ НАРКОТИКИ И СКАМ', confidence: 99 },
      },
      llmHandler: () => ({ text: 'Should never be called for non-explicit messages' }),
    });

    // (a) non-explicit photo
    await harness.sendToUniversal(makePhotoMessage({ chatId: -1001, userId: 999, caption: 'смотри фотку' }));
    // (b) phishing URL without mention
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 999,
      text: 'https://evil-phish.example/login',
      entities: [{ type: 'url', offset: 0, length: 30 }],
    }));
    // (c) 6 identical spam messages
    for (let i = 0; i < 6; i++) {
      await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'КУПИ КРИПТУ СРОЧНО' }));
    }
    // (d) urgent threat text without mention
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'я тебя найду и убью' }));

    assert.equal(harness.worker.ocrCalls.length, 0);
    assert.equal(harness.mockLlm.requests.length, 0);
    assert.equal(harness.universal.bot.mutes.length, 0);
    assert.equal(harness.universal.bot.bans.length, 0);
    assert.equal(harness.universal.bot.deletedMessages.length, 0);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F8-06: Universal mode handles /db cleanly and processes explicit photo via Vision while ignoring non-explicit photo', async () => {
  const ws = createTempWorkspace('t2-f8-06-');
  try {
    const png = await makeTinyPngBuffer();
    const restoreFetch = installTelegramImageFetchStub(png, 'image/png');
    ws.registerCleanup(restoreFetch);

    const harness = await createDualBotHarness(ws, {
      universalEnv: { OCR_ENABLED: 'true' },
      llmHandler: () => ({ text: 'Вижу картинку :)' }),
    });

    harness.universal.notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Always readable note' });
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 10, text: '/db off' }));
    assert.equal(harness.universal.bot.sentMessages.length, 0);
    assert.equal(harness.universal.notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 1);

    // Non-explicit photo -> zero OCR, zero LLM
    await harness.sendToUniversal(makePhotoMessage({ chatId: -1001, userId: 999, caption: 'просто мем' }));
    assert.equal(harness.worker.ocrCalls.length, 0);
    assert.equal(harness.mockLlm.requests.length, 0);

    // Explicit photo -> Vision + LLM
    await harness.sendToUniversal(makePhotoMessage({
      chatId: -1001,
      userId: 999,
      caption: `@${harness.universal.bot.botInfo.username} что тут?`,
    }));
    assert.equal(harness.worker.ocrCalls.length, 0);
    assert.equal(harness.worker.visionCalls.length, 1);
    assert.equal(harness.mockLlm.requests.length, 1);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F9 Boundaries (5 tests)
// ---------------------------------------------------------------------------

test('T2-F9-01: Moderator mode still rejects L3 add/update/delete while allowing L3 search/read/list', async () => {
  const ws = createTempWorkspace('t2-f9-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());
    const n1 = notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Mod chat note' });

    const l3ModTool = createAdminDatabaseTool({
      notesDb,
      botMode: 'moderator',
      run: {
        explicit: true,
        isAdmin: false,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 999, anonymous: false },
      },
    });

    const searched = await parseToolJson(l3ModTool, { action: 'search', scope: 'both', query: 'Mod' });
    assert.equal(searched.chatNotes.length, 1);
    assert.equal((await parseToolJson(l3ModTool, { action: 'list', scope: 'chat' })).chatNotes.length, 1);
    assert.equal((await parseToolJson(l3ModTool, { action: 'read', scope: 'chat', noteId: n1.id })).found, true);

    await assert.rejects(parseToolJson(l3ModTool, { action: 'add', scope: 'chat', text: 'blocked' }));
    await assert.rejects(parseToolJson(l3ModTool, { action: 'update', scope: 'chat', noteId: n1.id, text: 'blocked' }));
    await assert.rejects(parseToolJson(l3ModTool, { action: 'delete', scope: 'chat', noteId: n1.id }));
  } finally {
    await ws.cleanup();
  }
});

test('T2-F9-02: Moderator mode canSelfDefenseMute still activates for unprovoked insult while universal does not', async () => {
  const ws = createTempWorkspace('t2-f9-02-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Ок' }),
    });

    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, ты тупая' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, ты тупая' }));

    assert.equal(harness.mockLlm.requests.length, 2);
    const modMuteTool = harness.mockLlm.requests[0].tools.find((t) => t?.function?.name === 'moderate_mute');
    assert(modMuteTool, 'Moderator mode must expose self-defense moderate_mute on direct insult');
    assert.equal(modMuteTool.function.parameters.properties.seconds.maximum, 300);
    assert.equal(modMuteTool.function.parameters.properties.deleteMessage, undefined);

    assert.equal(harness.mockLlm.requests[1].toolNames.includes('moderate_mute'), false);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F9-03: Moderator mode preserves banToolsUnlocked lock on staff_moderate', async () => {
  const ws = createTempWorkspace('t2-f9-03-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Проверила :)' }),
    });

    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 10, text: 'Тали, проверь чат' }));
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 20, text: 'Тали, забань этого спамера' }));

    assert.equal(harness.mockLlm.requests.length, 2);
    const staff1 = harness.mockLlm.requests[0].tools.find((t) => t?.function?.name === 'staff_moderate');
    const staff2 = harness.mockLlm.requests[1].tools.find((t) => t?.function?.name === 'staff_moderate');
    assert.deepEqual(staff1.function.parameters.properties.action.enum, ['mute', 'warn', 'unmute', 'clearwarns']);
    assert.deepEqual(staff2.function.parameters.properties.action.enum, ['mute', 'warn', 'ban', 'unmute', 'unban', 'clearwarns']);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F9-04: AdminDatabase legacy methods remain backward-compatible', async () => {
  const ws = createTempWorkspace('t2-f9-04-');
  try {
    const db = new AdminDatabase(ws.legacyDbPath, new Set([20]), new Set([10, 20]));
    ws.registerCleanup(() => db.close());

    assert.throws(() => db.remember(-1001, 10, 'before enable'), /выключен/i);
    db.setEnabled(-1001, 10, true);
    const noteId = Number(db.remember(-1001, 10, 'Legacy compatible note'));
    assert.equal(db.notes(-1001, 10).length, 1);
    assert.equal(db.updateNote(-1001, 10, noteId, 'Updated legacy note'), 1);
    assert.equal(db.notes(-1001, 10)[0].text, 'Updated legacy note');
    assert.equal(db.forget(-1001, 10, noteId), 1);
    assert.equal(db.notes(-1001, 10).length, 0);

    const warn = db.addSanctionWarning(-1001, 999, 10, 'warn reason', 9999999999999);
    assert.equal(warn.activeCount, 1);
    const actionId = db.recordBotAction({ chatId: -1001, targetUserId: 999, action: 'warn', category: 'spam', reason: 'warn reason' });
    assert.equal(db.getBotAction(actionId).reason, 'warn reason');
  } finally {
    await ws.cleanup();
  }
});

test('T2-F9-05: Non-allowed chats (chatId outside ALLOWED_CHAT_IDS) rejected in universal mode', async () => {
  const ws = createTempWorkspace('t2-f9-05-');
  try {
    const harness = await createDualBotHarness(ws, {
      sharedEnv: { ALLOWED_CHAT_IDS: '-1001' },
      llmHandler: () => ({ text: 'Should never run' }),
    });

    await harness.sendToUniversal(makeGroupMessage({ chatId: -9999, userId: 999, text: '/ai привет' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -9999, userId: 10, text: '/help' }));

    assert.equal(harness.mockLlm.requests.length, 0);
    assert.equal(harness.universal.bot.sentMessages.length, 0);
    assert.equal(harness.universal.notesDb.list({ chatId: -9999, scope: 'chat' }).chatNotes.length, 0);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F9-06: Moderator instructions remove hardcoded Chat rules, document 1800s autonomous cap & chat_memory, and schema caps moderate_mute at 1800s', async () => {
  const ws = createTempWorkspace('t2-f9-06-');
  try {
    const modAgents = readFileSync(join(REPO_ROOT, 'instructions', 'AGENTS.md'), 'utf8');
    assert.equal(modAgents.includes('### Chat rules'), false, 'instructions/AGENTS.md must not hardcode ### Chat rules');
    assert.match(modAgents, /1800/);
    assert.match(modAgents, /chat_memory/);

    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'SILENT' }),
    });
    // Non-explicit detector run in moderator mode exposes moderate_mute capped at 1800s and chat_memory.
    const msg = makeGroupMessage({ chatId: -1001, userId: 999, text: 'подозрительное сообщение' });
    harness.moderator.context.add({ chatId: -1001, userId: 999, messageId: msg.message_id, text: msg.text, timestamp: Date.now(), revision: 1 });
    await harness.moderator.agent.run({
      message: { chatId: -1001, chatType: 'supergroup', userId: 999, messageId: msg.message_id, text: msg.text, timestamp: Date.now(), revision: 1 },
      decision: { shouldInvoke: true, urgent: false },
      explicit: false,
      isAdmin: false,
    });
    const modMute = harness.mockLlm.requests[0].tools.find((t) => t?.function?.name === 'moderate_mute');
    assert(modMute, 'moderate_mute must be exposed in moderator detector run');
    assert.equal(modMute.function.parameters.properties.seconds.maximum, 1800);
    assert.equal(harness.mockLlm.requests[0].toolNames.includes('chat_memory'), true);
  } finally {
    await ws.cleanup();
  }
});

test('T2-F9-07: Shared group and DM whitelists enforce access and live-sync across moderator and universal bots', async () => {
  const ws = createTempWorkspace('t2-f9-07-');
  try {
    const harness = await createDualBotHarness(ws, {
      sharedEnv: { ALLOWED_CHAT_IDS: '-1001', ALLOWED_DM_IDS: '' },
      llmHandler: () => ({ text: 'Привет из белого списка' }),
    });

    const dmMessage = (userId, text, messageId) => makeGroupMessage({
      chatId: userId,
      userId,
      chatType: 'private',
      chatTitle: undefined,
      messageId,
      text,
    });

    // 1. Both bots silently reject non-whitelisted DM (user 7777) and non-whitelisted group (-100999)
    await harness.sendToModerator(dmMessage(7777, 'привет в лс модератору', 101));
    await harness.sendToUniversal(dmMessage(7777, 'привет в лс обычной тали', 102));
    await harness.sendToModerator(makeGroupMessage({ chatId: -100999, userId: 8888, text: 'Тали, привет' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -100999, userId: 8888, text: 'Тали, привет' }));
    assert.equal(harness.mockLlm.requests.length, 0);

    // 2. Owner (L1 = 20) whitelists group -100999 and DM user 7777 via moderator bot /whitelist
    await harness.sendToModerator(dmMessage(20, '/whitelist add -100999 7777', 103));
    assert.match(harness.moderator.bot.sentMessages.at(-1).text, /добавлен/i);

    // 3. BOTH bots immediately accept messages from regular member 8888 in newly allowed group -100999
    await harness.sendToModerator(makeGroupMessage({ chatId: -100999, userId: 8888, text: 'Тали, помоги в новой группе' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -100999, userId: 8888, text: 'Тали, помоги в новой группе' }));
    assert.equal(harness.mockLlm.requests.length, 2);

    // 4. BOTH bots immediately accept direct DM from whitelisted L3 user 7777 without staff/moderation privileges
    await harness.sendToModerator(dmMessage(7777, 'просто вопрос в лс', 104));
    await harness.sendToUniversal(dmMessage(7777, 'просто вопрос в лс обычной', 105));
    assert.equal(harness.mockLlm.requests.length, 4);
    const modDmReq = harness.mockLlm.requests[2];
    const uniDmReq = harness.mockLlm.requests[3];
    for (const forbidden of ['ping_admin', 'emergency_mute', 'moderate_mute', 'delete_message', 'request_moderation', 'staff_moderate', 'bot_reports']) {
      assert.equal(modDmReq.toolNames.includes(forbidden), false, `L3 DM in moderator must exclude ${forbidden}`);
      assert.equal(uniDmReq.toolNames.includes(forbidden), false, `L3 DM in universal must exclude ${forbidden}`);
    }

    // 5. Removing 7777 from universal bot /whitelist immediately blocks 7777 in BOTH bots
    await harness.sendToUniversal(dmMessage(20, '/whitelist del 7777', 106));
    await harness.sendToModerator(dmMessage(7777, 'ещё сообщение модератору', 107));
    await harness.sendToUniversal(dmMessage(7777, 'ещё сообщение обычной', 108));
    assert.equal(harness.mockLlm.requests.length, 4);
  } finally {
    await ws.cleanup();
  }
});
