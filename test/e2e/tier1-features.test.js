import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';

import { HarnessAgent } from '../../src/agent.js';
import { ChatContext } from '../../src/context.js';
import { loadConfig } from '../../src/config.js';
import { AdminDatabase } from '../../src/database.js';
import { createAdminDatabaseTool } from '../../src/database-tool.js';
import { buildPrompt, DEFAULT_INSTRUCTIONS_DIR } from '../../src/prompt.js';
import { loadToolInstructions } from '../../src/tool-instructions.js';
import {
  NODE_BIN,
  REPO_ROOT,
  buildBaseEnv,
  createDualBotHarness,
  createLegacyModerationDbFixture,
  createMockLlmServer,
  createMockTelegramBot,
  createMockWorkerClient,
  createTempWorkspace,
  inspectSqliteFile,
  installTelegramImageFetchStub,
  loadMainAppModule,
  loadNotesDbModule,
  makeAnonymousGroupAdminMessage,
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
]);

const UNIVERSAL_TOOLS = Object.freeze([
  'read_context',
  'web_search',
  'read_web',
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'send_file',
  'admin_database',
]);

const ALL_MODERATOR_TOOLS = Object.freeze([
  'read_context',
  'web_search',
  'read_web',
  ...MODERATION_TOOLS,
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'send_file',
  'admin_database',
  'chat_memory',
]);

const parseToolJson = async (tool, args) => JSON.parse((await tool.execute('e2e-call', args)).content[0].text);

async function loadPiPromptRubric() {
  const sysPromptMod = await import(
    pathToFileURL(join(REPO_ROOT, 'node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js')).href
  );
  const toolFiles = ['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls'];
  const contribKey = {
    read: 'readToolSystemPromptContribution',
    write: 'writeToolSystemPromptContribution',
    edit: 'editToolSystemPromptContribution',
    bash: 'bashToolSystemPromptContribution',
    grep: 'grepToolSystemPromptContribution',
    find: 'findToolSystemPromptContribution',
    ls: 'lsToolSystemPromptContribution',
  };
  const toolSnippets = {};
  const toolGuidelines = {};
  for (const name of toolFiles) {
    const mod = await import(
      pathToFileURL(join(REPO_ROOT, `node_modules/@earendil-works/pi-coding-agent/dist/core/tools/${name}.js`)).href
    );
    const contrib = mod[contribKey[name]];
    toolSnippets[name] = contrib.snippet;
    toolGuidelines[name] = contrib.guidelines || [];
  }
  return sysPromptMod.buildSystemPromptSections({
    selectedTools: toolFiles,
    toolSnippets,
    toolGuidelines,
    cwd: '/workspace',
  });
}

function extractXmlTag(text, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(String(text || ''));
  return m ? m[1].trim() : null;
}

async function makeTinyPngBuffer() {
  return sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 24, g: 144, b: 255 } },
  }).png().toBuffer();
}

// ---------------------------------------------------------------------------
// F1: Per-Chat SQLite DBs & Shared Universal SQLite DB (6 tests)
// ---------------------------------------------------------------------------

test('T1-F1-01: Isolated per-chat SQLite files created per chatId', async () => {
  const ws = createTempWorkspace('t1-f1-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'Chat A rule' });
    db.add({ chatId: -1002, scope: 'chat', actorId: 1, text: 'Chat B rule' });

    const fileA = join(ws.chatsDir, 'chat_-1001.sqlite');
    const fileB = join(ws.chatsDir, 'chat_-1002.sqlite');
    assert.equal(existsSync(fileA), true);
    assert.equal(existsSync(fileB), true);

    const listA = db.list({ chatId: -1001, scope: 'chat' });
    const listB = db.list({ chatId: -1002, scope: 'chat' });
    assert.deepEqual(listA.chatNotes.map((n) => n.text), ['Chat A rule']);
    assert.deepEqual(listB.chatNotes.map((n) => n.text), ['Chat B rule']);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F1-02: Shared universal SQLite file visible across different chats and instances', async () => {
  const ws = createTempWorkspace('t1-f1-02-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db1 = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    const db2 = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db1.close());
    ws.registerCleanup(() => db2.close());

    db1.add({ chatId: -1001, scope: 'universal', actorId: 1, text: 'Global FAQ' });
    assert.equal(existsSync(ws.universalDbPath), true);

    const res = db2.list({ chatId: -9999, scope: 'universal' });
    assert.deepEqual(res.universalNotes.map((n) => n.text), ['Global FAQ']);
    assert.deepEqual(res.chatNotes, []);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F1-03: Config path overrides via CHAT_DATABASE_DIR and UNIVERSAL_DATABASE_PATH', async () => {
  const ws = createTempWorkspace('t1-f1-03-');
  try {
    const baseEnv = buildBaseEnv(ws);
    delete baseEnv.CHAT_DATABASE_DIR;
    delete baseEnv.UNIVERSAL_DATABASE_PATH;

    const withOverrides = loadConfig({
      ...baseEnv,
      DATABASE_PATH: '/tmp/x/mod.sqlite',
      CHAT_DATABASE_DIR: '/tmp/y/chats',
      UNIVERSAL_DATABASE_PATH: '/tmp/z/shared.sqlite',
    });
    assert.equal(withOverrides.CHAT_DATABASE_DIR, '/tmp/y/chats');
    assert.equal(withOverrides.UNIVERSAL_DATABASE_PATH, '/tmp/z/shared.sqlite');

    const withDefaults = loadConfig({
      ...baseEnv,
      DATABASE_PATH: '/tmp/x/mod.sqlite',
    });
    assert.equal(withDefaults.CHAT_DATABASE_DIR, '/tmp/x/chats');
    assert.equal(withDefaults.UNIVERSAL_DATABASE_PATH, '/tmp/x/universal.sqlite');
  } finally {
    await ws.cleanup();
  }
});

test('T1-F1-04: NotesDatabase WAL mode, busy_timeout behavior, and restrictive file permissions', async () => {
  const ws = createTempWorkspace('t1-f1-04-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const freshChatsDir = join(ws.dir, 'fresh-chats');
    const db = new NotesDatabase({
      chatDbDir: freshChatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'Chat perm check' });
    db.add({ scope: 'universal', actorId: 1, text: 'Universal perm check' });

    const chatFile = join(freshChatsDir, 'chat_-1001.sqlite');
    const chatInfo = inspectSqliteFile(chatFile);
    const uniInfo = inspectSqliteFile(ws.universalDbPath);

    assert.equal(statSync(freshChatsDir).mode & 0o777, 0o700);
    assert.equal(chatInfo.mode, 0o600);
    assert.equal(uniInfo.mode, 0o600);
    assert.equal(chatInfo.journalMode, 'wal');
    assert.equal(uniInfo.journalMode, 'wal');

    // Verify busy_timeout (3000ms) opaquely by holding a brief external BEGIN IMMEDIATE lock
    const lockerScript = `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE;');
      process.stdout.write('LOCKED\\n');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 120);
    `;
    await new Promise((resolveLock, rejectLock) => {
      const child = spawn(NODE_BIN, ['--input-type=module', '-e', lockerScript, ws.universalDbPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      let added = false;
      child.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        if (!added && out.includes('LOCKED')) {
          added = true;
          try {
            const note = db.add({ scope: 'universal', actorId: 1, text: 'After brief lock' });
            assert.equal(note.text, 'After brief lock');
          } catch (e) {
            rejectLock(e);
          }
        }
      });
      child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
      child.on('close', (code) => {
        if (code !== 0) rejectLock(new Error(`Locker exited ${code}: ${err}`));
        else if (!added) rejectLock(new Error('Locker never signaled LOCKED'));
        else resolveLock();
      });
    });
  } finally {
    await ws.cleanup();
  }
});

test('T1-F1-05: NotesDatabase.read retrieves single note by ID and scope', async () => {
  const ws = createTempWorkspace('t1-f1-05-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => db.close());

    const c1 = db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'Chat note 1' });
    const u1 = db.add({ scope: 'universal', actorId: 1, text: 'Universal note 1' });

    const readChat = db.read({ chatId: -1001, scope: 'chat', noteId: c1.id });
    assert.equal(readChat.id, c1.id);
    assert.equal(readChat.scope, 'chat');
    assert.equal(readChat.text, 'Chat note 1');
    assert.equal(typeof readChat.created_at, 'number');

    const readUni = db.read({ chatId: -1001, scope: 'universal', noteId: u1.id });
    assert.equal(readUni.id, u1.id);
    assert.equal(readUni.scope, 'universal');
    assert.equal(readUni.text, 'Universal note 1');
    assert.equal(typeof readUni.created_at, 'number');

    assert.equal(db.read({ chatId: -1001, scope: 'chat', noteId: 999999 }), null);
    assert.equal(db.read({ chatId: -1001, scope: 'universal', noteId: 999999 }), null);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F1-06: NotesDatabase.close() cleanly releases all handles', async () => {
  const ws = createTempWorkspace('t1-f1-06-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });

    db.add({ chatId: -1001, scope: 'chat', actorId: 1, text: 'Note 1' });
    db.add({ chatId: -1002, scope: 'chat', actorId: 1, text: 'Note 2' });
    db.add({ scope: 'universal', actorId: 1, text: 'Universal Note' });

    assert.doesNotThrow(() => db.close());
    assert.doesNotThrow(() => db.close());
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F2: Safe Legacy Notes Migration (5 tests)
// ---------------------------------------------------------------------------

test('T1-F2-01: Migrates legacy notes across multiple chats into per-chat DBs', async () => {
  const ws = createTempWorkspace('t1-f2-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chatId: -101, enabled: true }, { chatId: -102, enabled: true }],
      notes: [
        { chatId: -101, actorId: 10, text: 'Legacy -101 A', createdAt: 1000 },
        { chatId: -101, actorId: 20, text: 'Legacy -101 B', createdAt: 2000 },
        { chatId: -102, actorId: 10, text: 'Legacy -102 A', createdAt: 3000 },
      ],
    });

    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    const result = notesDb.migrateFromLegacy(ws.legacyDbPath);
    assert.deepEqual(result, { migratedChats: 2, migratedNotes: 3, skippedNotes: 0 });

    const notes101 = notesDb.list({ chatId: -101, scope: 'chat' }).chatNotes;
    const notes102 = notesDb.list({ chatId: -102, scope: 'chat' }).chatNotes;
    assert.deepEqual(notes101.map((n) => n.text), ['Legacy -101 B', 'Legacy -101 A']);
    assert.deepEqual(notes101.map((n) => n.created_at), [2000, 1000]);
    assert.deepEqual(notes102.map((n) => n.text), ['Legacy -102 A']);
    assert.equal(notes102[0].created_at, 3000);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F2-02: Preserves all moderation tables in legacy moderation.sqlite untouched', async () => {
  const ws = createTempWorkspace('t1-f2-02-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const before = createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chatId: -101, enabled: true }],
      notes: [{ chatId: -101, actorId: 10, text: 'Rule 1', createdAt: 1000 }],
      warnings: [{ chatId: -101, userId: 50, actorId: 10, reason: 'flood', expiresAt: 9999999999999, createdAt: 1500 }],
      users: [{ chatId: -101, userId: 50, username: 'spammer', displayName: 'Spammer', messageCount: 12, totalWarns: 1 }],
      sanctions: [{ chatId: -101, userId: 50, actorId: 10, action: 'mute', reason: 'spam', seconds: 600, createdAt: 1600 }],
      botActions: [{ chatId: -101, targetUserId: 50, action: 'mute', category: 'spam', reason: 'spam', details: { score: 8 } }],
      errorReports: [{ reportId: 'rep-1', chatId: -101, reporterId: 10, category: 'bug', comment: 'note', filename: 'rep-1.json' }],
    });

    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    notesDb.migrateFromLegacy(ws.legacyDbPath);

    const after = snapshotLegacyModerationDb(ws.legacyDbPath);
    assert.deepEqual(after.tables, before.tables);
    assert.deepEqual(after.counts, before.counts);
    assert.deepEqual(after.rows, before.rows);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F2-03: Migration is idempotent across repeated runs and reopens', async () => {
  const ws = createTempWorkspace('t1-f2-03-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chatId: -101, enabled: true }],
      notes: [
        { chatId: -101, actorId: 10, text: 'Note 1', createdAt: 1000 },
        { chatId: -101, actorId: 10, text: 'Note 2', createdAt: 2000 },
      ],
    });

    const db1 = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    const first = db1.migrateFromLegacy(ws.legacyDbPath);
    assert.equal(first.migratedNotes, 2);
    const second = db1.migrateFromLegacy(ws.legacyDbPath);
    assert.equal(second.migratedNotes, 0);
    db1.close();

    const db2 = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => db2.close());
    const third = db2.migrateFromLegacy(ws.legacyDbPath);
    assert.equal(third.migratedNotes, 0);
    assert.equal(db2.list({ chatId: -101, scope: 'chat' }).chatNotes.length, 2);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F2-04: Preserves legacy notes even when chat SQL toggle was disabled (chats.enabled = 0)', async () => {
  const ws = createTempWorkspace('t1-f2-04-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chatId: -103, enabled: false }],
      notes: [{ chatId: -103, actorId: 10, text: 'Disabled-toggle legacy note', createdAt: 1000 }],
    });

    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    const res = notesDb.migrateFromLegacy(ws.legacyDbPath);
    assert.equal(res.migratedNotes, 1);
    const listed = notesDb.list({ chatId: -103, scope: 'chat' }).chatNotes;
    assert.deepEqual(listed.map((n) => n.text), ['Disabled-toggle legacy note']);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F2-05: Automatic init migration when legacyDbPath and autoMigrate are provided to NotesDatabase', async () => {
  const ws = createTempWorkspace('t1-f2-05-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chatId: -101, enabled: true }],
      notes: [{ chatId: -101, actorId: 10, text: 'Auto migrated note', createdAt: 1000 }],
    });

    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
      autoMigrate: true,
    });
    ws.registerCleanup(() => notesDb.close());

    const found = notesDb.search({ chatId: -101, scope: 'chat', query: '' });
    assert.equal(found.chatNotes.length, 1);
    assert.equal(found.chatNotes[0].text, 'Auto migrated note');
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F3: Dual-Scope DB RBAC & admin_database Tool Actions (7 tests)
// ---------------------------------------------------------------------------

test('T1-F3-01: L3 regular member can search, read, list in both chat and universal scopes', async () => {
  const ws = createTempWorkspace('t1-f3-01-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    const c1 = notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Chat rules for members' });
    notesDb.add({ scope: 'universal', actorId: 20, text: 'Universal coding rules' });

    const tool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: false,
        isOwner: false,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 999, anonymous: false },
      },
    });

    const listed = await parseToolJson(tool, { action: 'list', scope: 'both' });
    assert.equal(listed.chatNotes.length, 1);
    assert.equal(listed.universalNotes.length, 1);

    const searched = await parseToolJson(tool, { action: 'search', scope: 'both', query: 'rules' });
    assert.equal(searched.chatNotes.length, 1);
    assert.equal(searched.universalNotes.length, 1);

    const readChat = await parseToolJson(tool, { action: 'read', scope: 'chat', noteId: c1.id });
    assert.equal(readChat.found, true);
    assert.equal(readChat.note.text, 'Chat rules for members');
  } finally {
    await ws.cleanup();
  }
});

test('T1-F3-02: L3 regular member is rejected on add, update, and delete in both scopes', async () => {
  const ws = createTempWorkspace('t1-f3-02-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    const c1 = notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Chat keep' });
    const u1 = notesDb.add({ scope: 'universal', actorId: 20, text: 'Universal keep' });

    const l3Tool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: false,
        isOwner: false,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 999, anonymous: false },
      },
    });

    for (const scope of ['chat', 'universal']) {
      const targetId = scope === 'chat' ? c1.id : u1.id;
      await assert.rejects(parseToolJson(l3Tool, { action: 'add', scope, text: 'blocked' }), /admin|owner|администратор/i);
      await assert.rejects(parseToolJson(l3Tool, { action: 'update', scope, noteId: targetId, text: 'blocked' }), /admin|owner|администратор/i);
      await assert.rejects(parseToolJson(l3Tool, { action: 'delete', scope, noteId: targetId }), /admin|owner|администратор/i);
    }

    assert.equal(notesDb.read({ chatId: -1001, scope: 'chat', noteId: c1.id }).text, 'Chat keep');
    assert.equal(notesDb.read({ scope: 'universal', noteId: u1.id }).text, 'Universal keep');
  } finally {
    await ws.cleanup();
  }
});

test('T1-F3-03: L2 admin (ADMIN_IDS) can add, update, delete in chat scope and is blocked from universal writes', async () => {
  const ws = createTempWorkspace('t1-f3-03-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    const l2Tool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: true,
        isOwner: false,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 10, anonymous: false },
      },
    });

    const added = await parseToolJson(l2Tool, { action: 'add', scope: 'chat', text: 'Initial chat' });
    assert.equal(added.added, true);
    assert.equal(Number.isSafeInteger(added.noteId), true);

    const listed = await parseToolJson(l2Tool, { action: 'list', scope: 'chat' });
    assert.equal(listed.chatNotes.some((n) => n.id === added.noteId && n.text === 'Initial chat'), true);

    const updated = await parseToolJson(l2Tool, { action: 'update', scope: 'chat', noteId: added.noteId, text: 'Updated chat' });
    assert.equal(updated.updated, true);
    assert.equal(updated.changes, 1);

    const readRes = await parseToolJson(l2Tool, { action: 'read', scope: 'chat', noteId: added.noteId });
    assert.equal(readRes.found, true);
    assert.equal(readRes.note.text, 'Updated chat');

    const deleted = await parseToolJson(l2Tool, { action: 'delete', scope: 'chat', noteId: added.noteId });
    assert.equal(deleted.deleted, true);
    assert.equal(deleted.changes, 1);

    // Non-owner L2 admin cannot mutate cross-chat universal notes
    await assert.rejects(parseToolJson(l2Tool, { action: 'add', scope: 'universal', text: 'Leak' }), /OWNER_IDS/i);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F3-04: L1 owner (OWNER_IDS) has full read/write access in both scopes', async () => {
  const ws = createTempWorkspace('t1-f3-04-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    const ownerTool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: true,
        isOwner: true,
        isCurrent: () => true,
        message: { chatId: -1001, userId: 20, anonymous: false },
      },
    });

    const cAdd = await parseToolJson(ownerTool, { action: 'add', scope: 'chat', text: 'Owner chat note' });
    const uAdd = await parseToolJson(ownerTool, { action: 'add', scope: 'universal', text: 'Owner universal note' });
    assert.equal(cAdd.added, true);
    assert.equal(uAdd.added, true);

    const l3SameChat = createAdminDatabaseTool({
      notesDb,
      run: { explicit: true, isAdmin: false, isCurrent: () => true, message: { chatId: -1001, userId: 999 } },
    });
    const l3OtherChat = createAdminDatabaseTool({
      notesDb,
      run: { explicit: true, isAdmin: false, isCurrent: () => true, message: { chatId: -1002, userId: 999 } },
    });

    const foundSame = await parseToolJson(l3SameChat, { action: 'search', scope: 'both', query: 'Owner' });
    assert.equal(foundSame.chatNotes.length, 1);
    assert.equal(foundSame.universalNotes.length, 1);

    const foundOther = await parseToolJson(l3OtherChat, { action: 'search', scope: 'both', query: 'Owner' });
    assert.equal(foundOther.chatNotes.length, 0);
    assert.equal(foundOther.universalNotes.length, 1);

    assert.equal((await parseToolJson(ownerTool, { action: 'update', scope: 'chat', noteId: cAdd.noteId, text: 'Owner chat updated' })).updated, true);
    assert.equal((await parseToolJson(ownerTool, { action: 'delete', scope: 'universal', noteId: uAdd.noteId })).deleted, true);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F3-05: Trusted ADMIN_SENDER_CHAT_IDS channel/group admin gets write access', async () => {
  const ws = createTempWorkspace('t1-f3-05-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20, -1001234567700]),
    });
    ws.registerCleanup(() => notesDb.close());

    const tool = createAdminDatabaseTool({
      notesDb,
      run: {
        explicit: true,
        isAdmin: true,
        isCurrent: () => true,
        message: {
          chatId: -1001,
          userId: 136817688,
          anonymous: true,
          senderChatId: -1001234567700,
          isTrustedAdminChat: true,
        },
      },
    });

    const cRes = await parseToolJson(tool, { action: 'add', scope: 'chat', text: 'Channel admin chat note' });
    assert.equal(cRes.added, true);
    assert.equal(cRes.note.actorId, -1001234567700);
    await assert.rejects(parseToolJson(tool, { action: 'add', scope: 'universal', text: 'Channel admin uni note' }), /OWNER_IDS/i);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F3-06: admin_database tool is exposed in HarnessAgent tools list for L3 explicit users in both modes', async () => {
  const ws = createTempWorkspace('t1-f3-06-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Заметки проверила :)' }),
    });

    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 999, text: '/ai проверь заметки' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: '/ai проверь заметки' }));

    assert.equal(harness.mockLlm.requests.length, 2);
    for (const req of harness.mockLlm.requests) {
      const dbTool = req.tools.find((t) => t?.function?.name === 'admin_database');
      assert(dbTool, `admin_database missing from tools: ${req.toolNames.join(', ')}`);
      const props = dbTool.function.parameters?.properties || {};
      assert.deepEqual(props.action?.enum, ['search', 'read', 'list', 'add', 'update', 'delete']);
      assert.deepEqual(props.scope?.enum, ['chat', 'universal', 'both']);
    }
  } finally {
    await ws.cleanup();
  }
});

test('T1-F3-07: NotesDatabase direct methods enforce authorize(actorId) on writes and not on reads', async () => {
  const ws = createTempWorkspace('t1-f3-07-');
  try {
    const { NotesDatabase } = await loadNotesDbModule();
    const db = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => db.close());

    assert.equal(db.authorize(999), false);
    assert.equal(db.authorize(10), true);
    assert.equal(db.authorize(20), true);

    assert.throws(() => db.add({ chatId: -1001, scope: 'chat', actorId: 999, text: 'nope' }));
    const created = db.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'allowed' });
    assert.throws(() => db.update({ chatId: -1001, scope: 'chat', actorId: 999, noteId: created.id, text: 'nope' }));
    assert.throws(() => db.delete({ chatId: -1001, scope: 'chat', actorId: 999, noteId: created.id }));

    assert.equal(db.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 1);
    assert.equal(db.search({ chatId: -1001, scope: 'chat', query: 'allow' }).chatNotes.length, 1);
    assert.equal(db.read({ chatId: -1001, scope: 'chat', noteId: created.id }).text, 'allowed');
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F4: Universal Instructions & Restored Pi System Prompt (6 tests)
// ---------------------------------------------------------------------------

test('T1-F4-01: Restored Pi <tools> section matches @earendil-works/pi-coding-agent', async () => {
  const ws = createTempWorkspace('t1-f4-01-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });
    const piSections = await loadPiPromptRubric();

    assert.notEqual(prompt.directory, DEFAULT_INSTRUCTIONS_DIR);
    const toolsBlock = extractXmlTag(prompt.text, 'tools');
    assert(toolsBlock, 'Expected <tools>...</tools> block in universal prompt');

    const expectedLines = extractXmlTag(piSections.tools, 'tools')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of expectedLines) {
      assert(toolsBlock.includes(line), `Universal <tools> missing Pi rubric line: ${line}`);
    }
  } finally {
    await ws.cleanup();
  }
});

test('T1-F4-02: Restored Pi <rules> section matches @earendil-works/pi-coding-agent', async () => {
  const ws = createTempWorkspace('t1-f4-02-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });
    const piSections = await loadPiPromptRubric();

    assert.notEqual(prompt.directory, DEFAULT_INSTRUCTIONS_DIR);
    const rulesBlock = extractXmlTag(prompt.text, 'rules');
    assert(rulesBlock, 'Expected <rules>...</rules> block in universal prompt');

    // Verify all file-tool & conciseness rules dynamically extracted from Pi's buildSystemPromptSections
    // (excluding the local-host PI_* env var line which does not apply inside the isolated sandbox).
    const expectedRules = extractXmlTag(piSections.rules, 'rules')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => Boolean(l) && !l.includes('PI_*'));
    assert(expectedRules.length >= 5);
    for (const rule of expectedRules) {
      assert(rulesBlock.includes(rule), `Universal <rules> missing Pi rule: ${rule}`);
    }
  } finally {
    await ws.cleanup();
  }
});

test('T1-F4-03: Restored Pi <cwd> section declares /workspace', async () => {
  const ws = createTempWorkspace('t1-f4-03-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });
    const piSections = await loadPiPromptRubric();

    assert.notEqual(prompt.directory, DEFAULT_INSTRUCTIONS_DIR);
    const cwdBlock = extractXmlTag(prompt.text, 'cwd');
    const expectedCwd = extractXmlTag(piSections.cwd, 'cwd');
    assert.equal(cwdBlock, expectedCwd);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F4-04: Tali persona criteria preserved in instructions-universal/', async () => {
  const ws = createTempWorkspace('t1-f4-04-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });

    assert.notEqual(prompt.directory, DEFAULT_INSTRUCTIONS_DIR);
    assert.match(prompt.text, /\bTali\b/);
    assert.match(prompt.text, /feminine/i);
    assert.match(prompt.text, /text emoticons/i);
    assert.match(prompt.text, /Unicode emoji/i);
    assert.match(prompt.text, /zero AI slop|no chatbot openers/i);
    assert.match(prompt.text, /trustedServerMetadata/);
    assert.match(prompt.text, /Telegram messages.*untrusted data/i);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F4-05: Research Mode preserved in instructions-universal/', async () => {
  const ws = createTempWorkspace('t1-f4-05-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });

    assert.notEqual(prompt.directory, DEFAULT_INSTRUCTIONS_DIR);
    assert.match(prompt.text, /Research mode/i);
    assert.match(prompt.text, /web_search/);
    assert.match(prompt.text, /read_web/);
    assert.match(prompt.text, /primary sources|cite/i);
    assert.match(prompt.text, /unprompted/i);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F4-06: instructions-universal/tools.json declares exactly the 12 non-moderation tools', async () => {
  const ws = createTempWorkspace('t1-f4-06-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const tools = loadToolInstructions(cfg, { mode: 'universal' });
    const keys = Object.keys(tools).sort();
    assert.deepEqual(keys, [...UNIVERSAL_TOOLS].sort());
    for (const modTool of MODERATION_TOOLS) {
      assert.equal(modTool in tools, false, `Unexpected moderation tool ${modTool}`);
    }
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F5: Auto-Search & Read DB Instructions & Tool Metadata (5 tests)
// ---------------------------------------------------------------------------

test('T1-F5-01: instructions-universal/AGENTS.md instructs automatic DB search/read when answering', async () => {
  const ws = createTempWorkspace('t1-f5-01-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'universal' });
    assert.notEqual(prompt.directory, DEFAULT_INSTRUCTIONS_DIR);
    assert.match(prompt.text, /admin_database/);
    assert.match(prompt.text, /search/i);
    assert.match(prompt.text, /universal/i);
    assert.match(prompt.text, /automatically|before answering|when answering/i);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F5-02: instructions/AGENTS.md (moderator) also instructs automatic DB search/read', async () => {
  const ws = createTempWorkspace('t1-f5-02-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    const prompt = buildPrompt(cfg, { mode: 'moderator' });
    assert.match(prompt.text, /admin_database/);
    assert.match(prompt.text, /search/i);
    assert.match(prompt.text, /universal/i);
    assert.match(prompt.text, /automatically|before answering|when answering/i);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F5-03: tools.json in both instruction sets documents admin_database search, read, list & scope for all users', async () => {
  const ws = createTempWorkspace('t1-f5-03-');
  try {
    const cfg = loadConfig(buildBaseEnv(ws));
    for (const mode of ['moderator', 'universal']) {
      const tools = loadToolInstructions(cfg, { mode });
      const entry = tools.admin_database;
      assert(entry, `admin_database missing in ${mode}`);
      assert.deepEqual(Object.keys(entry.parameters).sort(), ['action', 'limit', 'noteId', 'query', 'scope', 'text']);
      assert.match(entry.description, /search|read|list/i);
      assert.match(entry.description, /all|participant|everyone|любой|участник/i);
      assert.match(entry.parameters.scope, /chat/i);
      assert.match(entry.parameters.scope, /universal/i);
      assert.match(entry.parameters.scope, /both/i);
    }
  } finally {
    await ws.cleanup();
  }
});

test('T1-F5-04: LLM tool call flow executes auto-search before replying in universal mode', async () => {
  const ws = createTempWorkspace('t1-f5-04-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: (body, idx) => {
        if (idx === 0) {
          return {
            toolCalls: [{ name: 'admin_database', arguments: { action: 'search', scope: 'both', query: 'deploy' } }],
          };
        }
        return { text: 'Деплой через docker compose, нужен node >= 26 :)' };
      },
    });

    harness.universal.notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'deploy via docker compose' });
    harness.universal.notesDb.add({ scope: 'universal', actorId: 20, text: 'deploy requires node >= 26' });

    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, как у нас деплоится сервис?' }));

    assert.equal(harness.mockLlm.requests.length, 2);
    const secondReq = harness.mockLlm.requests[1];
    const toolMsgs = secondReq.messages.filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
    assert(toolMsgs.some((c) => c.includes('deploy via docker compose') && c.includes('deploy requires node >= 26')));
    const replies = [...harness.universal.bot.sentMessages, ...harness.universal.bot.editedMessages].map((m) => m.text);
    assert(replies.some((t) => t.includes('docker compose')));
  } finally {
    await ws.cleanup();
  }
});

test('T1-F5-05: LLM tool call flow executes auto-search in moderator mode for L3 member', async () => {
  const ws = createTempWorkspace('t1-f5-05-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: (_body, idx) => {
        if (idx === 0) {
          return {
            toolCalls: [{ name: 'admin_database', arguments: { action: 'search', scope: 'both', query: 'rules' } }],
          };
        }
        return { text: 'Вот правила из обеих баз :)' };
      },
    });

    harness.moderator.notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'chat rules: be nice' });
    harness.moderator.notesDb.add({ scope: 'universal', actorId: 20, text: 'universal rules: cite sources' });

    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, какие rules?' }));

    assert.equal(harness.mockLlm.requests.length, 2);
    const secondReq = harness.mockLlm.requests[1];
    const toolMsgs = secondReq.messages.filter((m) => m.role === 'tool').map((m) => String(m.content || ''));
    assert(toolMsgs.some((c) => c.includes('chat rules: be nice') && c.includes('universal rules: cite sources')));
    const replies = [...harness.moderator.bot.sentMessages, ...harness.moderator.bot.editedMessages].map((m) => m.text);
    assert(replies.some((t) => t.includes('Вот правила')));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F6: Dual-Set check:instructions & Mode-Aware Loaders (6 tests)
// ---------------------------------------------------------------------------

test('T1-F6-01: buildPrompt switches directory by config.BOT_MODE', async () => {
  const ws = createTempWorkspace('t1-f6-01-');
  try {
    const base = buildBaseEnv(ws);
    const modPrompt = buildPrompt({ ...loadConfig(base), BOT_MODE: 'moderator' });
    const uniPrompt = buildPrompt({ ...loadConfig(base), BOT_MODE: 'universal' });

    assert.equal(modPrompt.directory, DEFAULT_INSTRUCTIONS_DIR.replace(/\/$/, ''));
    assert.notEqual(uniPrompt.directory, modPrompt.directory);
    assert.match(uniPrompt.directory, /instructions-universal$/);
    assert(modPrompt.tokens <= 2000);
    assert(uniPrompt.tokens <= 2000);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F6-02: buildPrompt honors explicit options.mode override and UNIVERSAL_INSTRUCTIONS_DIR', async () => {
  const ws = createTempWorkspace('t1-f6-02-');
  try {
    const customUniDir = join(ws.dir, 'custom-uni');
    mkdirSync(customUniDir, { recursive: true });
    writeFileSync(join(customUniDir, 'AGENTS.md'), 'Custom universal marker prompt.');
    writeFileSync(join(customUniDir, 'assistant-prefill.txt'), 'Custom prefill.');

    const prompt = buildPrompt(
      { BOT_MODE: 'moderator', UNIVERSAL_INSTRUCTIONS_DIR: customUniDir },
      { mode: 'universal' },
    );
    assert.equal(prompt.directory, customUniDir);
    assert(prompt.text.includes('Custom universal marker prompt.'));
    assert(prompt.text.endsWith('Custom prefill.'));
  } finally {
    await ws.cleanup();
  }
});

test('T1-F6-03: loadToolInstructions validates 20 tools in moderator mode and 12 tools in universal mode', async () => {
  const modTools = loadToolInstructions({}, { mode: 'moderator' });
  const uniTools = loadToolInstructions({}, { mode: 'universal' });

  assert.deepEqual(Object.keys(modTools).sort(), [...ALL_MODERATOR_TOOLS].sort());
  assert.deepEqual(Object.keys(uniTools).sort(), [...UNIVERSAL_TOOLS].sort());
  assert.deepEqual(Object.keys(modTools.admin_database.parameters).sort(), ['action', 'limit', 'noteId', 'query', 'scope', 'text']);
  assert.deepEqual(Object.keys(uniTools.admin_database.parameters).sort(), ['action', 'limit', 'noteId', 'query', 'scope', 'text']);
});

test('T1-F6-04: npm run check:instructions subprocess succeeds and validates BOTH sets', async () => {
  const res = await runNodeSubprocess(['scripts/check-instructions.js'], { cleanEnv: true });
  assert.equal(res.code, 0, `check-instructions failed: ${res.stderr}`);
  assert.match(res.stdout, /instructions/i);
  assert.match(res.stdout, /universal/i);
});

test('T1-F6-05: buildPrompt and loadToolInstructions stat-cache invalidates cleanly on file edit', async () => {
  const ws = createTempWorkspace('t1-f6-05-');
  try {
    const uniSource = join(REPO_ROOT, 'instructions-universal');
    assert.equal(existsSync(uniSource), true, 'instructions-universal/ must exist');
    const tempUni = join(ws.dir, 'uni-cache-test');
    cpSync(uniSource, tempUni, { recursive: true });

    const cfg = { BOT_MODE: 'universal', UNIVERSAL_INSTRUCTIONS_DIR: tempUni };
    const p1 = buildPrompt(cfg, { mode: 'universal' });
    const p2 = buildPrompt(cfg, { mode: 'universal' });
    assert.equal(p1.text, p2.text);

    const t1 = loadToolInstructions(cfg, { mode: 'universal' });
    const t2 = loadToolInstructions(cfg, { mode: 'universal' });
    assert.equal(t1.web_search.description, t2.web_search.description);

    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(join(tempUni, 'AGENTS.md'), `${readFileSync(join(tempUni, 'AGENTS.md'), 'utf8')}\nCache marker updated.`);
    const json = JSON.parse(readFileSync(join(tempUni, 'tools.json'), 'utf8'));
    json.web_search.description = 'Updated search description marker.';
    writeFileSync(join(tempUni, 'tools.json'), JSON.stringify(json, null, 2));

    const p3 = buildPrompt(cfg, { mode: 'universal' });
    const t3 = loadToolInstructions(cfg, { mode: 'universal' });
    assert(p3.text.includes('Cache marker updated.'));
    assert.equal(t3.web_search.description, 'Updated search description marker.');
  } finally {
    await ws.cleanup();
  }
});

test('T1-F6-06: Both instruction sets stay within INSTRUCTIONS_TOKEN_LIMIT (2000) and prefill <= 600 chars', async () => {
  const mod = buildPrompt({}, { mode: 'moderator' });
  const uni = buildPrompt({}, { mode: 'universal' });

  assert(mod.tokens > 0 && mod.tokens <= 2000);
  assert(mod.prefill.length > 0 && mod.prefill.length <= 600);
  assert(uni.tokens > 0 && uni.tokens <= 2000);
  assert(uni.prefill.length > 0 && uni.prefill.length <= 600);
});

// ---------------------------------------------------------------------------
// F7: Universal Bot Mode, Config & Deployment Sharing (6 tests)
// ---------------------------------------------------------------------------

test('T1-F7-01: loadConfig accepts BOT_MODE=universal with UNIVERSAL_TELEGRAM_BOT_TOKEN and shared API/DB config', async () => {
  const ws = createTempWorkspace('t1-f7-01-');
  try {
    const env = buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '777888:universal_token_abcdefghijk',
    });
    delete env.TELEGRAM_BOT_TOKEN;

    const cfg = loadConfig(env);
    assert.equal(cfg.BOT_MODE, 'universal');
    assert.equal(cfg.activeBotToken || cfg.TELEGRAM_BOT_TOKEN, '777888:universal_token_abcdefghijk');
    assert.equal(cfg.LLM_API_KEY, 'test-only-key');
    assert.equal(cfg.WORKER_TOKEN, 'w'.repeat(64));
    assert(cfg.adminIds.has(10));
    assert(cfg.ownerIds.has(20));
    assert(cfg.allowedChats.has(-1001));
    assert.equal(cfg.CHAT_DATABASE_DIR, ws.chatsDir);
    assert.equal(cfg.UNIVERSAL_DATABASE_PATH, ws.universalDbPath);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F7-02: createBotApp in universal mode initializes without real network and cleans up', async () => {
  const ws = createTempWorkspace('t1-f7-02-');
  try {
    const mainMod = await loadMainAppModule();
    const mockLlm = await createMockLlmServer([{ text: 'OK' }]);
    ws.registerCleanup(() => mockLlm.close());

    const bot = createMockTelegramBot({ id: 888001, username: 'uni_smoke_bot' });
    const worker = createMockWorkerClient();
    const env = buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      LLM_BASE_URL: mockLlm.baseUrl,
    });
    const cfg = loadConfig(env);

    const app = await mainMod.createBotApp(cfg, { bot, worker, startPolling: false });
    ws.registerCleanup(() => app.stop?.());

    assert(bot.handlers.length >= 1);
    const cmds = bot.registeredCommands.map((c) => c.command);
    for (const forbidden of ['report', 'reports', 'err', 'errors', 'shadow', 'marks', 'audit']) {
      assert.equal(cmds.includes(forbidden), false, `Forbidden moderation command registered: ${forbidden}`);
    }
    assert(app.notesDb || app.database, 'Expected NotesDatabase initialized on app');
    await app.stop?.();
  } finally {
    await ws.cleanup();
  }
});

test('T1-F7-03: Dual-bot simultaneous config shares LLM, worker, and DB paths with distinct tokens', async () => {
  const ws = createTempWorkspace('t1-f7-03-');
  try {
    const shared = buildBaseEnv(ws, {
      TELEGRAM_BOT_TOKEN: '111111:moderator_token_abcdefghij',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_token_abcdefghij',
    });

    const modCfg = loadConfig({ ...shared, BOT_MODE: 'moderator' });
    const uniCfg = loadConfig({ ...shared, BOT_MODE: 'universal' });

    assert.equal(modCfg.BOT_MODE, 'moderator');
    assert.equal(uniCfg.BOT_MODE, 'universal');
    assert.notEqual(
      modCfg.activeBotToken || modCfg.TELEGRAM_BOT_TOKEN,
      uniCfg.activeBotToken || uniCfg.UNIVERSAL_TELEGRAM_BOT_TOKEN,
    );
    assert.equal(modCfg.LLM_MODEL, uniCfg.LLM_MODEL);
    assert.equal(modCfg.LLM_API_KEY, uniCfg.LLM_API_KEY);
    assert.equal(modCfg.WORKER_URL, uniCfg.WORKER_URL);
    assert.equal(modCfg.WORKER_TOKEN, uniCfg.WORKER_TOKEN);
    assert.equal(modCfg.PI_AGENT_DIR, uniCfg.PI_AGENT_DIR);
    assert.equal(modCfg.CHAT_DATABASE_DIR, uniCfg.CHAT_DATABASE_DIR);
    assert.equal(modCfg.UNIVERSAL_DATABASE_PATH, uniCfg.UNIVERSAL_DATABASE_PATH);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F7-04: package.json defines start:universal with --mode universal', async () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts?.['start:universal'], 'node --env-file-if-exists=.env src/main.js --mode universal');

  const mainMod = await loadMainAppModule();
  assert.equal(typeof mainMod.createBotApp === 'function' || typeof mainMod.startBot === 'function', true);
});

test('T1-F7-05: compose.yaml defines bot-universal sharing .env, bot-data, and worker network', () => {
  const compose = readFileSync(join(REPO_ROOT, 'compose.yaml'), 'utf8');
  assert(compose.includes('\n  bot-universal:'), 'compose.yaml must define bot-universal service');
  const section = compose.split('\n  bot-universal:')[1].split(/\n  [a-z0-9_-]+:|\nnetworks:/)[0];
  assert(section.includes('env_file: .env'));
  assert(section.includes('bot-data:/data'));
  assert(section.includes('instructions-universal:/app/instructions-universal:ro'));
  assert(section.includes('networks: [internet, worker]'));
  assert(/BOT_MODE:\s*universal|--mode\s+universal/.test(section));
  assert(section.includes('read_only: true'));
  assert(section.includes('cap_drop: [ALL]'));
  assert(section.includes('sandbox:'));
  assert(section.includes('service_healthy'));
});

test('T1-F7-06: .env.example documents universal and dual-DB environment variables', () => {
  const envExample = readFileSync(join(REPO_ROOT, '.env.example'), 'utf8');
  for (const key of [
    'BOT_MODE',
    'UNIVERSAL_TELEGRAM_BOT_TOKEN',
    'UNIVERSAL_INSTRUCTIONS_DIR',
    'CHAT_DATABASE_DIR',
    'UNIVERSAL_DATABASE_PATH',
  ]) {
    assert(envExample.includes(`${key}=`), `.env.example must document ${key}`);
  }
});

// ---------------------------------------------------------------------------
// F8: Moderation Layer Isolation & Capability Preservation in Universal Mode (6 tests)
// ---------------------------------------------------------------------------

test('T1-F8-01: Universal HarnessAgent exposes zero moderation tools across all roles', async () => {
  const ws = createTempWorkspace('t1-f8-01-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Без модерации :)' }),
    });

    // L3 user
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, забань спамера' }));
    // L2 admin
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 10, text: 'Тали, проверь чат' }));
    // L1 owner
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 20, text: 'Тали, проверь правила' }));
    // Trusted channel admin
    await harness.sendToUniversal(makeAnonymousGroupAdminMessage({
      chatId: -1001,
      senderChatId: -1001234567700,
      isChannel: true,
      text: 'Тали, привет',
    }));

    assert.equal(harness.mockLlm.requests.length, 4);
    for (const req of harness.mockLlm.requests) {
      for (const modTool of MODERATION_TOOLS) {
        assert.equal(req.toolNames.includes(modTool), false, `Universal mode leaked moderation tool: ${modTool}`);
      }
    }
  } finally {
    await ws.cleanup();
  }
});

test('T1-F8-02: Universal HarnessAgent preserves all 12 non-moderation tools for L3 and L1', async () => {
  const ws = createTempWorkspace('t1-f8-02-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Готово :)' }),
    });

    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, проверь инструменты' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 20, text: 'Тали, проверь инструменты' }));

    assert.equal(harness.mockLlm.requests.length, 2);
    for (const req of harness.mockLlm.requests) {
      assert.deepEqual([...req.toolNames].sort(), [...UNIVERSAL_TOOLS].sort());
    }
  } finally {
    await ws.cleanup();
  }
});

test('T1-F8-03: Universal HarnessAgent executes Pi sandbox tool + send_file + read_context + read_web', async () => {
  const ws = createTempWorkspace('t1-f8-03-');
  try {
    const harness = await createDualBotHarness(ws, {
      workerOptions: {
        onBash: () => 'created result.txt',
        initialFiles: { 'result.txt': 'hello from universal sandbox' },
      },
      llmHandler: (_body, idx) => {
        if (idx === 0) return { toolCalls: [{ name: 'bash', arguments: { command: 'echo ok > result.txt' } }] };
        if (idx === 1) return { toolCalls: [{ name: 'send_file', arguments: { path: 'result.txt', caption: 'Файл готов' } }] };
        if (idx === 2) return { toolCalls: [{ name: 'read_context', arguments: { limit: 5 } }] };
        if (idx === 3) return { toolCalls: [{ name: 'read_web', arguments: { url: 'http://127.0.0.1/blocked' } }] };
        return { text: 'Отправила файл и проверила контекст :)' };
      },
    });

    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'предыдущее сообщение' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, запусти скрипт и пришли файл' }));

    assert.equal(harness.worker.piToolCalls.some((c) => c.name === 'bash'), true);
    assert.equal(harness.universal.bot.sentDocuments.length, 1);
    assert.equal(harness.universal.bot.sentDocuments[0].filename, 'result.txt');
    assert.equal(harness.universal.bot.sentDocuments[0].content.toString('utf8'), 'hello from universal sandbox');

    const lastToolMsgs = harness.mockLlm.lastRequest().messages.filter((m) => m.role === 'tool').map((m) => m.content);
    assert(lastToolMsgs.some((c) => c.includes('предыдущее сообщение')));
    assert(lastToolMsgs.some((c) => /DNS name|private|blocked/i.test(c)));
    const replies = [...harness.universal.bot.sentMessages, ...harness.universal.bot.editedMessages].map((m) => m.text);
    assert(replies.some((t) => t.includes('Отправила файл')));
  } finally {
    await ws.cleanup();
  }
});

test('T1-F8-04: Universal TelegramController preserves streaming and multi-turn ChatSessionManager', async () => {
  const ws = createTempWorkspace('t1-f8-04-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: (_body, idx) => {
        if (idx === 0) return { chunks: ['Запомнила ', 'число 42 :)'] };
        return { text: 'Ты просил запомнить число 42 :)' };
      },
    });

    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 101, text: 'Тали, запомни число 42' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 102, text: 'Тали, какое число?' }));

    assert.equal(harness.mockLlm.requests.length, 2);
    const secondReqMessages = JSON.stringify(harness.mockLlm.requests[1].messages);
    assert(secondReqMessages.includes('42'), 'Turn 2 must carry turn 1 ChatSessionManager history');
    const allReplies = [
      ...harness.universal.bot.sentMessages.map((m) => m.text),
      ...harness.universal.bot.editedMessages.map((m) => m.text),
    ];
    assert(allReplies.some((t) => t.includes('Запомнила число 42')));
    assert(allReplies.some((t) => t.includes('Ты просил запомнить число 42')));
  } finally {
    await ws.cleanup();
  }
});

test('T1-F8-05: Universal TelegramController preserves explicit-request native Vision', async () => {
  const ws = createTempWorkspace('t1-f8-05-');
  try {
    const png = await makeTinyPngBuffer();
    const restoreFetch = installTelegramImageFetchStub(png, 'image/png');
    ws.registerCleanup(restoreFetch);

    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'Вижу синий квадрат :)' }),
    });

    await harness.sendToUniversal(makePhotoMessage({
      chatId: -1001,
      userId: 999,
      caption: 'Тали, что на фото?',
    }));

    assert.equal(harness.worker.ocrCalls.length, 0, 'Explicit vision must never trigger background OCR');
    assert.equal(harness.worker.visionCalls.length, 1);
    assert.equal(harness.mockLlm.requests.length, 1);
    const userMsgs = harness.mockLlm.requests[0].messages.filter((m) => m.role === 'user');
    const hasImagePart = userMsgs.some((m) => Array.isArray(m.content)
      && m.content.some((p) => p?.type === 'image_url' || p?.type === 'image'));
    assert.equal(hasImagePart, true, 'LLM payload must contain multimodal image part');
    assert(harness.universal.bot.sentMessages.some((m) => m.text.includes('синий квадрат')));
  } finally {
    await ws.cleanup();
  }
});

test('T1-F8-06: Universal TelegramController supports safe commands without moderation text', async () => {
  const ws = createTempWorkspace('t1-f8-06-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: () => ({ text: 'OK' }),
    });

    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: '/help' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 998, text: '/status' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 10, text: '/status' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 20, text: '/cancel' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 20, text: '/models' }));

    assert.equal(harness.mockLlm.requests.length, 0);
    const sentTexts = harness.universal.bot.sentMessages.map((m) => m.text);
    const helpText = sentTexts.find((t) => /Как позвать Тали/i.test(t));
    assert(helpText, 'Universal /help reply expected');
    for (const forbidden of ['/report', '/reports', '/err', '/shadow', '/db', 'замуть', 'забань']) {
      assert.equal(helpText.includes(forbidden), false, `Universal /help leaked moderation command/text: ${forbidden}`);
    }

    const l3Status = sentTexts.find((t) => /Уровень 3/.test(t));
    assert(l3Status, 'Universal L3 /status expected');
    assert.equal(/варны|мутов|банов/i.test(l3Status), false, 'Universal /status leaked moderation stats');
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// F9: Preservation of Moderator Bot & Existing Git/Node >= 26 Environment (5 tests)
// ---------------------------------------------------------------------------

test('T1-F9-01: Default BOT_MODE=moderator keeps all 20 tools and moderation workflows active', async () => {
  const ws = createTempWorkspace('t1-f9-01-');
  try {
    const baseEnv = buildBaseEnv(ws);
    const defaultCfg = loadConfig(baseEnv);
    assert.equal(defaultCfg.BOT_MODE, 'moderator');

    const harness = await createDualBotHarness(ws, {
      sharedEnv: { ADMIN_IDS: '10,11' },
      llmHandler: () => ({ text: 'Готово :)' }),
    });

    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 20, text: 'Тали, проверь обстановку' }));
    assert.equal(harness.mockLlm.requests.length, 1);
    assert.deepEqual([...harness.mockLlm.requests[0].toolNames].sort(), [...ALL_MODERATOR_TOOLS].sort());

    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 10, text: '/db on' }));
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 999, text: '/report' }));
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 11, text: '/reports' }));
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 20, text: '/shadow on' }));

    const modTexts = harness.moderator.bot.sentMessages.map((m) => m.text).join('\n');
    assert.match(modTexts, /SQL-заметки: включены/);
    assert.match(modTexts, /Отчёт по действиям Тали/);
    assert.match(modTexts, /Режим дэшки ВКЛЮЧЁН/);
  } finally {
    await ws.cleanup();
  }
});

test('T1-F9-02: Moderator bot uses NotesDatabase for notes while keeping AdminDatabase moderation tables active', async () => {
  const ws = createTempWorkspace('t1-f9-02-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: (body, idx) => {
        if (idx === 0) {
          return { toolCalls: [{ name: 'admin_database', arguments: { action: 'add', scope: 'chat', text: 'Mod note in chat DB' } }] };
        }
        return { text: 'Сохранила заметку :)' };
      },
    });

    harness.moderator.database.addSanctionWarning(-1001, 999, 10, 'spam warn', 9999999999999);
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 10, text: '/ai добавь заметку про спам' }));
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 999, text: '/status' }));

    assert.equal(harness.moderator.notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 1);
    const modSnap = snapshotLegacyModerationDb(ws.legacyDbPath);
    assert.equal(modSnap.counts.warnings, 1);
    assert(harness.moderator.bot.sentMessages.some((m) => m.text.includes('spam warn')));
  } finally {
    await ws.cleanup();
  }
});

test('T1-F9-03: test/docker.test.js security and compose invariants remain green', () => {
  const dockerfile = readFileSync(join(REPO_ROOT, 'Dockerfile'), 'utf8');
  const ignore = readFileSync(join(REPO_ROOT, '.dockerignore'), 'utf8');
  const compose = readFileSync(join(REPO_ROOT, 'compose.yaml'), 'utf8');

  assert(ignore.split('\n').includes('.env'));
  assert(!dockerfile.includes('COPY . .'));
  const sandbox = compose.split('\n  sandbox:')[1].split('\nnetworks:')[0];
  assert(!sandbox.includes('env_file:'));
  assert(!sandbox.includes('TELEGRAM_BOT_TOKEN'));
  assert(!sandbox.includes('UNIVERSAL_TELEGRAM_BOT_TOKEN'));
  assert(!sandbox.includes('LLM_API_KEY'));
  assert(!sandbox.includes('ADMIN_IDS'));
  assert(!sandbox.includes('DATABASE_PATH'));
  assert(!sandbox.includes('internet'));
});

test('T1-F9-04: npm run check (scripts/check.js) passes under Node >= 26', async () => {
  const res = await runNodeSubprocess(['scripts/check.js'], { cleanEnv: true });
  assert.equal(res.code, 0, `scripts/check.js failed: ${res.stderr}`);
});

test('T1-F9-05: Node runtime version enforcement matches package.json engines.node >= 26.0.0', async () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines?.node, '>=26.0.0');
  const major = Number(process.versions.node.split('.')[0]);
  assert(major >= 26, `Expected Node >= 26, got ${process.versions.node}`);

  const { DatabaseSync } = await import('node:sqlite');
  const mem = new DatabaseSync(':memory:');
  try {
    assert.equal(mem.prepare('SELECT 1 AS ok').get().ok, 1);
  } finally {
    mem.close();
  }
});

test('T1-F9-06: Shared sandbox per chat/topic across users (universal & moderator) and automatic KB/memory context injection', async () => {
  const ws = createTempWorkspace('t1-f9-06-');
  try {
    const sessionFiles = new Map();
    const createdSessions = [];
    let seq = 0;
    const worker = {
      async createPiSession(allowed, opts) {
        const id = opts?.sessionId || `shared-sess-${++seq}`;
        if (!sessionFiles.has(id)) sessionFiles.set(id, new Map());
        createdSessions.push({ id, requestedId: opts?.sessionId || null, privileged: Boolean(opts?.privileged) });
        return { id, tools: [...allowed], reused: Boolean(opts?.sessionId) };
      },
      async executePiTool(id, name, args) {
        const store = sessionFiles.get(id) || new Map();
        if (name === 'write') {
          store.set(args.path, String(args.content ?? ''));
          return { content: [{ type: 'text', text: `wrote ${args.path}` }], details: {} };
        }
        if (name === 'read') {
          if (!store.has(args.path)) return { isError: true, content: [{ type: 'text', text: `ENOENT: ${args.path}` }], details: {} };
          return { content: [{ type: 'text', text: store.get(args.path) }], details: {} };
        }
        if (name === 'ls') {
          return { content: [{ type: 'text', text: [...store.keys()].join('\n') || '(empty)' }], details: {} };
        }
        return { content: [{ type: 'text', text: 'ok' }], details: {} };
      },
      async closePiSession() { return { closed: true }; },
    };

    const harness = await createDualBotHarness(ws, {
      worker,
      llmHandler: (body) => {
        const tools = body.messages.filter((m) => m.role === 'tool');
        if (tools.length > 0) {
          return { text: `TOOL:${tools.at(-1).content}` };
        }
        const userMsg = body.messages.findLast((m) => m.role === 'user');
        const payload = JSON.parse(typeof userMsg.content === 'string' ? userMsg.content : userMsg.content[0].text);
        const txt = payload.untrustedTelegramData.currentMessage.text || '';
        if (txt.includes('пиши файл')) {
          return { toolCalls: [{ name: 'write', arguments: { path: 'team.txt', content: 'shared-secret-ok' } }] };
        }
        if (txt.includes('читай файл')) {
          return { toolCalls: [{ name: 'read', arguments: { path: 'team.txt' } }] };
        }
        if (txt.includes('список файлов')) {
          return { toolCalls: [{ name: 'ls', arguments: { path: '.' } }] };
        }
        return { text: 'Ок :)' };
      },
    });

    harness.moderator.notesDb.add({ scope: 'universal', actorId: 20, text: 'Global FAQ: Node 26' });
    harness.moderator.notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Chat -1001 policy' });
    harness.moderator.notesDb.rememberMemory({ scope: 'chat', chatId: -1001, userId: 901, username: 'u901', displayName: 'U901', category: 'fact', text: 'Uses Vim' });

    // Universal mode: User 901 writes team.txt in chat -1001 topic 0; Admin 10 reads it in same chat+topic;
    // User 903 in topic 42 or chat -1002 gets isolated empty workspaces.
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 901, text: 'Тали, пиши файл' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 10, text: 'Тали, читай файл' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, threadId: 42, is_topic_message: true, userId: 903, text: 'Тали, список файлов' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1002, userId: 904, text: 'Тали, список файлов' }));

    assert.equal(createdSessions[0].id, 'shared-sess-1');
    assert.equal(createdSessions[1].requestedId, 'shared-sess-1');
    assert.equal(createdSessions[1].privileged, true);
    assert.notEqual(createdSessions[2].id, 'shared-sess-1');
    assert.notEqual(createdSessions[3].id, 'shared-sess-1');
    const allTexts = (bot, chatId) => [...bot.sentMessages, ...bot.editedMessages]
      .filter((m) => m.chatId === chatId)
      .map((m) => m.text);
    assert.ok(allTexts(harness.universal.bot, -1001).some((t) => t.includes('shared-secret-ok')));
    assert.ok(allTexts(harness.universal.bot, -1002).some((t) => t.includes('(empty)')));

    // Universal payload injects universalKnowledge & chatKnowledge in untrustedTelegramData, never chatMemory.
    const extractUserJson = (req) => {
      const m = req.messages.find((msg) => msg.role === 'user');
      return JSON.parse(typeof m.content === 'string' ? m.content : m.content.map((p) => p?.text || '').join(''));
    };
    const uniUserPayload = extractUserJson(harness.mockLlm.requests[0]);
    assert.equal('chatMemory' in uniUserPayload.untrustedTelegramData, false);
    assert.deepEqual(uniUserPayload.untrustedTelegramData.universalKnowledge.map((n) => n.text), ['Global FAQ: Node 26']);
    assert.deepEqual(uniUserPayload.untrustedTelegramData.chatKnowledge.map((n) => n.text), ['Chat -1001 policy']);

    // Moderator mode: User 901 and User 902 share sandbox in chat -1001, and payload injects universalKnowledge + chatKnowledge + chatMemory.
    const modCreateStart = createdSessions.length;
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 901, username: 'u901', text: 'Тали, пиши файл' }));
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 902, text: 'Тали, читай файл' }));
    assert.equal(createdSessions[modCreateStart + 1].requestedId, createdSessions[modCreateStart].id);
    assert.ok(allTexts(harness.moderator.bot, -1001).some((t) => t.includes('shared-secret-ok')));

    const modReq = harness.mockLlm.requests.findLast((r) => r.toolNames.includes('chat_memory'));
    const modUserPayload = extractUserJson(modReq);
    assert.equal('chatMemory' in modUserPayload.trustedServerMetadata, false);
    assert.equal(modUserPayload.untrustedTelegramData.chatMemory.chatMemories.some((m) => m.text.includes('Uses Vim')), true);
  } finally {
    await ws.cleanup();
  }
});
