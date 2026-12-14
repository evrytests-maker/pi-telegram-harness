import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_NOTE_LENGTH = 4000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function clampLimit(limit, fallback = DEFAULT_LIMIT) {
  if (limit === undefined || limit === null) return fallback;
  const parsed = Number(limit);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(Math.trunc(parsed), MAX_LIMIT));
}

function normalizeUsername(username) {
  if (typeof username !== 'string') return null;
  const clean = username.trim().replace(/^@+/, '').toLowerCase().slice(0, 64);
  return clean || null;
}

function normalizeDisplayName(displayName) {
  if (typeof displayName !== 'string') return null;
  const clean = displayName.trim().slice(0, 128);
  return clean || null;
}

function normalizeCategory(category, fallback = 'fact') {
  if (category === undefined || category === null) return fallback;
  if (typeof category !== 'string') return fallback;
  const clean = category.trim().toLowerCase().slice(0, 64);
  return clean || fallback;
}

function normalizeOptionalUserId(userId) {
  if (userId === undefined || userId === null || userId === '') return null;
  const parsed = typeof userId === 'number' ? userId : Number(String(userId).trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error('userId должен быть положительным целым числом.');
  }
  return parsed;
}

function normalizeOptionalInt(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(parsed) || parsed === 0) return null;
  return parsed;
}

function validateMemoryId(memoryId) {
  if (!Number.isSafeInteger(memoryId) || memoryId <= 0) {
    throw new Error('ID памяти должен быть положительным числом.');
  }
}

function validateMemoryText(text) {
  if (typeof text !== 'string' || !text.trim() || text.trim().length > MAX_NOTE_LENGTH) {
    throw new Error('Текст памяти: от 1 до 4000 символов.');
  }
}

function normalizeSearchText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/gu, 'е');
}

export function scoreQueryMatch(text, query) {
  const q = normalizeSearchText(query).trim();
  if (!q) return 2;
  const hay = normalizeSearchText(text);
  if (hay.includes(q)) return 2;
  const tokens = q.split(/\s+/).filter(Boolean);
  return (tokens.length > 0 && tokens.every((token) => hay.includes(token))) ? 1 : 0;
}

export function matchesQueryTokens(text, query) {
  return scoreQueryMatch(text, query) > 0;
}

function assertNotSymlink(filePath) {
  if (!filePath || filePath === ':memory:') return;
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      throw new Error('Символические ссылки для файлов базы данных запрещены.');
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

function normalizeScope(scope, defaultScope) {
  const effective = scope ?? defaultScope;
  if (effective !== 'chat' && effective !== 'universal' && effective !== 'both') {
    throw new Error('Некорректная область базы данных (допустимо: chat, universal, both).');
  }
  return effective;
}

function validateNoteId(noteId) {
  if (!Number.isSafeInteger(noteId) || noteId <= 0) {
    throw new Error('ID заметки должен быть положительным числом.');
  }
}

function validateNoteText(text) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_NOTE_LENGTH) {
    throw new Error('Текст заметки: от 1 до 4000 символов.');
  }
}

function canonicalSourcePath(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(String(filePath));
  }
}

export class NotesDatabase {
  constructor({
    chatDbDir = ':memory:',
    universalDbPath = ':memory:',
    legacyDbPath = null,
    ownerIds = new Set(),
    staffIds = ownerIds,
    autoMigrate = false,
  } = {}) {
    this.ownerIds = ownerIds instanceof Set ? ownerIds : new Set(ownerIds || []);
    this.staffIds = staffIds instanceof Set
      ? staffIds
      : (staffIds === ownerIds ? this.ownerIds : new Set([...this.ownerIds, ...(staffIds || [])]));
    const cleanChatDbDir = typeof chatDbDir === 'string' ? chatDbDir.trim() : (chatDbDir ? String(chatDbDir).trim() : '');
    const cleanUniversalDbPath = typeof universalDbPath === 'string' ? universalDbPath.trim() : (universalDbPath ? String(universalDbPath).trim() : '');
    const cleanLegacyDbPath = typeof legacyDbPath === 'string' ? legacyDbPath.trim() : (legacyDbPath ? String(legacyDbPath).trim() : '');
    this.chatDbDir = (!cleanChatDbDir || cleanChatDbDir === ':memory:') ? ':memory:' : resolve(cleanChatDbDir);
    this.universalDbPath = (!cleanUniversalDbPath || cleanUniversalDbPath === ':memory:') ? ':memory:' : resolve(cleanUniversalDbPath);
    this.legacyDbPath = (!cleanLegacyDbPath || cleanLegacyDbPath === ':memory:') ? null : resolve(cleanLegacyDbPath);
    this._chatDbs = new Map();
    this._universal = null;
    this.lastMigration = null;
    if (autoMigrate && this.legacyDbPath && existsSync(this.legacyDbPath)) {
      this.lastMigration = this.migrateFromLegacy(this.legacyDbPath);
    }
  }

  authorize(actorId) {
    return Number.isSafeInteger(actorId) && actorId !== 0 && (this.staffIds.has(actorId) || this.ownerIds.has(actorId));
  }

  _requireAuthorized(actorId) {
    if (!this.authorize(actorId)) {
      throw new Error('Только администраторы (ADMIN_IDS) и владелец (OWNER_IDS) могут изменять заметки.');
    }
  }

  _parseChatId(raw) {
    if (typeof raw === 'number') {
      if (Number.isSafeInteger(raw) && raw !== 0) return raw;
      throw new Error('Некорректный chatId.');
    }
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (/^-?\d+$/.test(trimmed) && trimmed !== '-0') {
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed) && parsed !== 0) return parsed;
      }
    }
    throw new Error('Некорректный chatId.');
  }

  _chatFilePath(chatId) {
    const validId = this._parseChatId(chatId);
    if (this.chatDbDir === ':memory:') return ':memory:';
    const filename = `chat_${validId}.sqlite`;
    const filePath = resolve(this.chatDbDir, filename);
    const dirPrefix = this.chatDbDir.endsWith(sep) ? this.chatDbDir : `${this.chatDbDir}${sep}`;
    if (!filePath.startsWith(dirPrefix) || dirname(filePath) !== this.chatDbDir || basename(filePath) !== filename) {
      throw new Error('Недопустимый путь к базе данных чата.');
    }
    assertNotSymlink(filePath);
    return filePath;
  }

  _openSqlite(filePath) {
    assertNotSymlink(filePath);
    if (filePath !== ':memory:') {
      const parentDir = dirname(filePath);
      const dirExisted = existsSync(parentDir);
      mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      if (!dirExisted) {
        try { chmodSync(parentDir, 0o700); } catch { /* ignore on unsupported fs */ }
      }
    }
    const db = new DatabaseSync(filePath);
    db.exec('PRAGMA busy_timeout = 3000;');
    db.exec(`PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;`);
    if (filePath !== ':memory:') {
      try { chmodSync(filePath, 0o600); } catch { /* ignore on unsupported fs */ }
    }
    db.function('contains_tokens', { deterministic: true }, (text, query) => (matchesQueryTokens(text, query) ? 1 : 0));
    db.function('search_score', { deterministic: true }, (text, query) => scoreQueryMatch(text, query));
    return db;
  }

  _initMemoriesSchema(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER,
        username TEXT,
        display_name TEXT,
        category TEXT NOT NULL DEFAULT 'fact',
        text TEXT NOT NULL,
        source_chat_id INTEGER,
        created_by INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memories_user_id ON memories(user_id);
      CREATE INDEX IF NOT EXISTS memories_username ON memories(username);
      CREATE INDEX IF NOT EXISTS memories_updated_at ON memories(updated_at DESC);`);

    const cols = 'id, user_id, username, display_name, category, text, source_chat_id, created_by, created_at, updated_at';
    return {
      insertMemory: db.prepare(`INSERT INTO memories(user_id, username, display_name, category, text, source_chat_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      readMemory: db.prepare(`SELECT ${cols} FROM memories WHERE id = ?`),
      updateMemory: db.prepare(`UPDATE memories SET user_id = ?, username = ?, display_name = ?, category = ?, text = ?, source_chat_id = ?, created_by = ?, updated_at = ? WHERE id = ?`),
      deleteMemoryById: db.prepare('DELETE FROM memories WHERE id = ?'),
      findMemoriesByUser: db.prepare(`SELECT ${cols} FROM memories WHERE category = ? AND (user_id = ? OR (user_id IS NULL AND username = ?))`),
      findMemoriesByUserIdOnly: db.prepare(`SELECT ${cols} FROM memories WHERE category = ? AND user_id = ?`),
      findMemoriesByUsernameOnly: db.prepare(`SELECT ${cols} FROM memories WHERE category = ? AND username = ?`),
      findGeneralMemories: db.prepare(`SELECT ${cols} FROM memories WHERE category = ? AND user_id IS NULL AND username IS NULL`),
      listGeneralMemories: db.prepare(`SELECT ${cols} FROM memories WHERE user_id IS NULL AND username IS NULL ORDER BY updated_at DESC, id DESC LIMIT ?`),
      listRecentMemories: db.prepare(`SELECT ${cols} FROM memories ORDER BY updated_at DESC, id DESC LIMIT ?`),
    };
  }

  _getChatDb(chatId, { create = false } = {}) {
    const validId = this._parseChatId(chatId);
    const cached = this._chatDbs.get(validId);
    if (cached) return cached;

    const filePath = this._chatFilePath(validId);
    if (filePath === ':memory:') {
      if (!create) return null;
    } else if (!create && !existsSync(filePath)) {
      return null;
    }

    const db = this._openSqlite(filePath);
    db.exec(`CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        actor_id INTEGER NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS notes_chat_created ON notes(chat_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS migrated_legacy_notes (
        legacy_source TEXT NOT NULL,
        legacy_id INTEGER NOT NULL,
        migrated_at INTEGER NOT NULL,
        PRIMARY KEY (legacy_source, legacy_id)
      );`);
    const memoryStmts = this._initMemoriesSchema(db);

    const stmts = {
      insert: db.prepare('INSERT INTO notes(chat_id, actor_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, NULL)'),
      list: db.prepare('SELECT id, chat_id, actor_id, text, created_at, updated_at FROM notes WHERE chat_id = ? ORDER BY id DESC LIMIT ?'),
      search: db.prepare('SELECT id, chat_id, actor_id, text, created_at, updated_at FROM notes WHERE chat_id = ? AND search_score(text, ?) > 0 ORDER BY search_score(text, ?) DESC, id DESC LIMIT ?'),
      read: db.prepare('SELECT id, chat_id, actor_id, text, created_at, updated_at FROM notes WHERE chat_id = ? AND id = ?'),
      update: db.prepare('UPDATE notes SET text = ?, updated_at = ? WHERE id = ? AND chat_id = ?'),
      del: db.prepare('DELETE FROM notes WHERE id = ? AND chat_id = ?'),
      hasMigratedLegacy: db.prepare('SELECT 1 FROM migrated_legacy_notes WHERE legacy_source = ? AND legacy_id = ?'),
      insertMigratedLegacy: db.prepare('INSERT INTO migrated_legacy_notes(legacy_source, legacy_id, migrated_at) VALUES (?, ?, ?)'),
      ...memoryStmts,
    };
    const handle = { db, stmts, chatId: validId };
    this._chatDbs.set(validId, handle);
    return handle;
  }

  _getUniversalDb({ create = false } = {}) {
    if (this._universal) return this._universal;

    assertNotSymlink(this.universalDbPath);
    if (this.universalDbPath === ':memory:') {
      if (!create) return null;
    } else if (!create && !existsSync(this.universalDbPath)) {
      return null;
    }

    const db = this._openSqlite(this.universalDbPath);
    db.exec(`CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY,
        actor_id INTEGER NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS universal_notes_created ON notes(created_at DESC);`);
    const memoryStmts = this._initMemoriesSchema(db);

    const stmts = {
      insert: db.prepare('INSERT INTO notes(actor_id, text, created_at, updated_at) VALUES (?, ?, ?, NULL)'),
      list: db.prepare('SELECT id, actor_id, text, created_at, updated_at FROM notes ORDER BY id DESC LIMIT ?'),
      search: db.prepare('SELECT id, actor_id, text, created_at, updated_at FROM notes WHERE search_score(text, ?) > 0 ORDER BY search_score(text, ?) DESC, id DESC LIMIT ?'),
      read: db.prepare('SELECT id, actor_id, text, created_at, updated_at FROM notes WHERE id = ?'),
      update: db.prepare('UPDATE notes SET text = ?, updated_at = ? WHERE id = ?'),
      del: db.prepare('DELETE FROM notes WHERE id = ?'),
      ...memoryStmts,
    };
    this._universal = { db, stmts };
    return this._universal;
  }

  _mapRow(row, scope, fallbackChatId = null) {
    if (!row) return null;
    return {
      id: Number(row.id),
      scope,
      chatId: scope === 'chat' ? Number(row.chat_id ?? fallbackChatId) : null,
      actorId: Number(row.actor_id),
      text: row.text,
      created_at: Number(row.created_at),
      updated_at: row.updated_at !== null && row.updated_at !== undefined ? Number(row.updated_at) : null,
    };
  }

  _rankSearchRows(rows, query, scope, limit, fallbackChatId = null) {
    const q = normalizeSearchText(query).trim();
    const mapped = rows.map((row) => this._mapRow(row, scope, fallbackChatId));
    if (!q) return mapped.slice(0, limit);
    mapped.sort((a, b) => {
      const aExact = normalizeSearchText(a.text).includes(q) ? 1 : 0;
      const bExact = normalizeSearchText(b.text).includes(q) ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return b.id - a.id;
    });
    return mapped.slice(0, limit);
  }

  migrateFromLegacy(legacyDbPath = this.legacyDbPath) {
    const emptyResult = { migratedChats: 0, migratedNotes: 0, skippedNotes: 0 };
    const cleanLegacy = typeof legacyDbPath === 'string' ? legacyDbPath.trim() : (legacyDbPath ? String(legacyDbPath).trim() : '');
    if (!cleanLegacy || cleanLegacy === ':memory:') {
      this.lastMigration = emptyResult;
      return emptyResult;
    }
    const resolvedLegacy = resolve(cleanLegacy);
    if (!existsSync(resolvedLegacy)) {
      this.lastMigration = emptyResult;
      return emptyResult;
    }

    const legacySource = canonicalSourcePath(resolvedLegacy);
    const readLegacyRows = (target) => {
      const legacyDb = new DatabaseSync(target, { readOnly: true });
      try {
        const hasNotesTable = legacyDb
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'")
          .get();
        if (!hasNotesTable) return null;
        return legacyDb
          .prepare('SELECT id, chat_id, actor_id, text, created_at FROM notes ORDER BY id ASC')
          .all();
      } finally {
        try { legacyDb.close(); } catch { /* ignore */ }
      }
    };

    let rows;
    try {
      rows = readLegacyRows(resolvedLegacy);
    } catch (err) {
      const isReadOnlyWalError = /readonly/i.test(err?.message || '') || err?.errcode === 1544 || err?.errcode === 8;
      if (isReadOnlyWalError) {
        try {
          const immutableUrl = pathToFileURL(resolvedLegacy);
          immutableUrl.searchParams.set('immutable', '1');
          rows = readLegacyRows(immutableUrl.href);
        } catch (immutableErr) {
          throw new Error(`Не удалось прочитать устаревшую базу заметок (${resolvedLegacy}): ${immutableErr?.message || String(immutableErr)}`, { cause: immutableErr });
        }
      } else {
        throw new Error(`Не удалось прочитать устаревшую базу заметок (${resolvedLegacy}): ${err?.message || String(err)}`, { cause: err });
      }
    }

    if (!rows || !rows.length) {
      this.lastMigration = emptyResult;
      return emptyResult;
    }

    let skippedNotes = 0;
    const grouped = new Map();
    for (const row of rows) {
      let validChatId;
      try {
        validChatId = this._parseChatId(row.chat_id);
      } catch {
        skippedNotes += 1;
        continue;
      }
      const list = grouped.get(validChatId);
      if (list) list.push(row);
      else grouped.set(validChatId, [row]);
    }

    let migratedNotes = 0;
    const migratedChatIds = new Set();
    const now = Date.now();

    for (const [chatId, chatRows] of grouped) {
      const handle = this._getChatDb(chatId, { create: true });
      handle.db.exec('BEGIN');
      try {
        for (const row of chatRows) {
          const legacyId = Number(row.id);
          if (!Number.isSafeInteger(legacyId) || legacyId <= 0) {
            skippedNotes += 1;
            continue;
          }
          if (handle.stmts.hasMigratedLegacy.get(legacySource, legacyId)) {
            skippedNotes += 1;
            continue;
          }
          const text = typeof row.text === 'string' ? row.text : String(row.text ?? '');
          if (!text.trim() || text.length > MAX_NOTE_LENGTH) {
            skippedNotes += 1;
            continue;
          }
          const actorId = Number.isSafeInteger(Number(row.actor_id)) ? Number(row.actor_id) : 0;
          const hasCreatedAt = row.created_at !== null
            && row.created_at !== undefined
            && (typeof row.created_at !== 'string' || row.created_at.trim() !== '');
          const createdAt = hasCreatedAt && Number.isFinite(Number(row.created_at))
            ? Math.floor(Number(row.created_at))
            : now;
          handle.stmts.insert.run(chatId, actorId, text, createdAt);
          handle.stmts.insertMigratedLegacy.run(legacySource, legacyId, now);
          migratedNotes += 1;
          migratedChatIds.add(chatId);
        }
        handle.db.exec('COMMIT');
      } catch (error) {
        try { handle.db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
        throw error;
      }
    }

    const result = {
      migratedChats: migratedChatIds.size,
      migratedNotes,
      skippedNotes,
    };
    this.lastMigration = result;
    return result;
  }

  search({ chatId = null, scope = 'both', query = '', limit = DEFAULT_LIMIT } = {}) {
    const effectiveScope = normalizeScope(scope, 'both');
    const cap = clampLimit(limit);
    const cleanQuery = String(query ?? '').trim();

    let chatNotes = [];
    if (effectiveScope === 'chat' || (effectiveScope === 'both' && chatId !== null && chatId !== undefined)) {
      const validChatId = this._parseChatId(chatId);
      const handle = this._getChatDb(validChatId, { create: false });
      if (handle) {
        const rows = cleanQuery
          ? handle.stmts.search.all(validChatId, cleanQuery, cleanQuery, cap)
          : handle.stmts.list.all(validChatId, cap);
        chatNotes = this._rankSearchRows(rows, cleanQuery, 'chat', cap, validChatId);
      }
    }

    let universalNotes = [];
    if (effectiveScope === 'universal' || effectiveScope === 'both') {
      const handle = this._getUniversalDb({ create: false });
      if (handle) {
        const rows = cleanQuery
          ? handle.stmts.search.all(cleanQuery, cleanQuery, cap)
          : handle.stmts.list.all(cap);
        universalNotes = this._rankSearchRows(rows, cleanQuery, 'universal', cap);
      }
    }

    return { chatNotes, universalNotes };
  }

  list({ chatId = null, scope = 'both', limit = DEFAULT_LIMIT } = {}) {
    const effectiveScope = normalizeScope(scope, 'both');
    const cap = clampLimit(limit);

    let chatNotes = [];
    if (effectiveScope === 'chat' || (effectiveScope === 'both' && chatId !== null && chatId !== undefined)) {
      const validChatId = this._parseChatId(chatId);
      const handle = this._getChatDb(validChatId, { create: false });
      if (handle) {
        chatNotes = handle.stmts.list.all(validChatId, cap).map((r) => this._mapRow(r, 'chat', validChatId));
      }
    }

    let universalNotes = [];
    if (effectiveScope === 'universal' || effectiveScope === 'both') {
      const handle = this._getUniversalDb({ create: false });
      if (handle) {
        universalNotes = handle.stmts.list.all(cap).map((r) => this._mapRow(r, 'universal'));
      }
    }

    return { chatNotes, universalNotes };
  }

  read({ chatId = null, scope = 'both', noteId } = {}) {
    const effectiveScope = normalizeScope(scope, 'both');
    validateNoteId(noteId);

    if (effectiveScope === 'chat') {
      const validChatId = this._parseChatId(chatId);
      const handle = this._getChatDb(validChatId, { create: false });
      if (!handle) return null;
      return this._mapRow(handle.stmts.read.get(validChatId, noteId), 'chat', validChatId);
    }

    if (effectiveScope === 'universal') {
      const handle = this._getUniversalDb({ create: false });
      if (!handle) return null;
      return this._mapRow(handle.stmts.read.get(noteId), 'universal');
    }

    let chatNote = null;
    if (chatId !== null && chatId !== undefined) {
      const validChatId = this._parseChatId(chatId);
      const chatHandle = this._getChatDb(validChatId, { create: false });
      if (chatHandle) {
        chatNote = this._mapRow(chatHandle.stmts.read.get(validChatId, noteId), 'chat', validChatId);
      }
    }
    const uniHandle = this._getUniversalDb({ create: false });
    const universalNote = uniHandle ? this._mapRow(uniHandle.stmts.read.get(noteId), 'universal') : null;

    if (chatNote && universalNote) return [chatNote, universalNote];
    return chatNote || universalNote || null;
  }

  add({ chatId = null, scope = 'chat', actorId, text } = {}) {
    this._requireAuthorized(actorId);
    const effectiveScope = normalizeScope(scope, 'chat');
    if (effectiveScope === 'both') {
      throw new Error('Для добавления заметки укажите scope "chat" или "universal".');
    }
    validateNoteText(text);
    const now = Date.now();

    if (effectiveScope === 'chat') {
      const validChatId = this._parseChatId(chatId);
      const handle = this._getChatDb(validChatId, { create: true });
      const res = handle.stmts.insert.run(validChatId, actorId, text, now);
      return {
        id: Number(res.lastInsertRowid),
        scope: 'chat',
        chatId: validChatId,
        actorId,
        text,
        created_at: now,
        updated_at: null,
      };
    }

    const handle = this._getUniversalDb({ create: true });
    const res = handle.stmts.insert.run(actorId, text, now);
    return {
      id: Number(res.lastInsertRowid),
      scope: 'universal',
      chatId: null,
      actorId,
      text,
      created_at: now,
      updated_at: null,
    };
  }

  update({ chatId = null, scope = 'chat', actorId, noteId, text } = {}) {
    this._requireAuthorized(actorId);
    const effectiveScope = normalizeScope(scope, 'chat');
    if (effectiveScope === 'both') {
      throw new Error('Для обновления заметки укажите scope "chat" или "universal".');
    }
    validateNoteId(noteId);
    validateNoteText(text);
    const now = Date.now();

    if (effectiveScope === 'chat') {
      const validChatId = this._parseChatId(chatId);
      const handle = this._getChatDb(validChatId, { create: false });
      if (!handle) return null;
      const res = handle.stmts.update.run(text, now, noteId, validChatId);
      if (Number(res.changes) === 0) return null;
      return this._mapRow(handle.stmts.read.get(validChatId, noteId), 'chat', validChatId);
    }

    const handle = this._getUniversalDb({ create: false });
    if (!handle) return null;
    const res = handle.stmts.update.run(text, now, noteId);
    if (Number(res.changes) === 0) return null;
    return this._mapRow(handle.stmts.read.get(noteId), 'universal');
  }

  delete({ chatId = null, scope = 'chat', actorId, noteId } = {}) {
    this._requireAuthorized(actorId);
    const effectiveScope = normalizeScope(scope, 'chat');
    if (effectiveScope === 'both') {
      throw new Error('Для удаления заметки укажите scope "chat" или "universal".');
    }
    validateNoteId(noteId);

    if (effectiveScope === 'chat') {
      const validChatId = this._parseChatId(chatId);
      const handle = this._getChatDb(validChatId, { create: false });
      if (!handle) return { deleted: false, changes: 0, id: noteId, scope: 'chat' };
      const res = handle.stmts.del.run(noteId, validChatId);
      const changes = Number(res.changes);
      return { deleted: changes === 1, changes, id: noteId, scope: 'chat' };
    }

    const handle = this._getUniversalDb({ create: false });
    if (!handle) return { deleted: false, changes: 0, id: noteId, scope: 'universal' };
    const res = handle.stmts.del.run(noteId);
    const changes = Number(res.changes);
    return { deleted: changes === 1, changes, id: noteId, scope: 'universal' };
  }

  _mapMemoryRow(row, scope, fallbackChatId = null) {
    if (!row) return null;
    return {
      id: Number(row.id),
      scope,
      chatId: scope === 'chat' ? (fallbackChatId ?? null) : null,
      userId: row.user_id !== null && row.user_id !== undefined ? Number(row.user_id) : null,
      username: row.username || null,
      displayName: row.display_name || null,
      category: row.category || 'fact',
      text: row.text,
      sourceChatId: row.source_chat_id !== null && row.source_chat_id !== undefined ? Number(row.source_chat_id) : null,
      createdBy: row.created_by !== null && row.created_by !== undefined ? Number(row.created_by) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  _resolveMemoryHandle(scope, chatId, { create = false } = {}) {
    if (scope === 'chat') {
      const validChatId = this._parseChatId(chatId);
      return { handle: this._getChatDb(validChatId, { create }), validChatId };
    }
    return { handle: this._getUniversalDb({ create }), validChatId: null };
  }

  _queryMemoriesFromHandle(handle, scope, validChatId, { userId = null, username = null, category = null, query = '', limit = DEFAULT_LIMIT } = {}) {
    const clauses = [];
    const params = [];

    if (userId !== null && username !== null) {
      clauses.push('(user_id = ? OR (user_id IS NULL AND username = ?))');
      params.push(userId, username);
    } else if (userId !== null) {
      clauses.push('user_id = ?');
      params.push(userId);
    } else if (username !== null) {
      clauses.push('username = ?');
      params.push(username);
    }

    if (category) {
      clauses.push('LOWER(category) = ?');
      params.push(category);
    }

    if (query) {
      clauses.push('search_score(text, ?) > 0');
      params.push(query);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBy = query
      ? 'ORDER BY search_score(text, ?) DESC, updated_at DESC, id DESC'
      : 'ORDER BY updated_at DESC, id DESC';
    if (query) params.push(query);
    params.push(limit);

    const rows = handle.db.prepare(`
      SELECT id, user_id, username, display_name, category, text, source_chat_id, created_by, created_at, updated_at
      FROM memories
      ${where}
      ${orderBy}
      LIMIT ?
    `).all(...params);
    return rows.map((row) => this._mapMemoryRow(row, scope, validChatId));
  }

  rememberMemory({
    scope = 'chat',
    chatId = null,
    userId = null,
    username = null,
    displayName = null,
    category = 'fact',
    text,
    sourceChatId = null,
    createdBy = null,
  } = {}) {
    const effectiveScope = normalizeScope(scope, 'chat');
    if (effectiveScope === 'both') {
      throw new Error('Для сохранения памяти укажите scope "chat" или "universal".');
    }
    validateMemoryText(text);

    const cleanText = text.trim();
    const cleanUserId = normalizeOptionalUserId(userId);
    const cleanUsername = normalizeUsername(username);
    const cleanDisplayName = normalizeDisplayName(displayName);
    const cleanCategory = normalizeCategory(category, 'fact');
    const parsedChatId = (chatId !== null && chatId !== undefined) ? this._parseChatId(chatId) : null;
    const cleanSourceChatId = (sourceChatId !== null && sourceChatId !== undefined)
      ? this._parseChatId(sourceChatId)
      : parsedChatId;
    const cleanCreatedBy = normalizeOptionalInt(createdBy);

    const { handle, validChatId } = this._resolveMemoryHandle(effectiveScope, chatId, { create: true });

    let candidates;
    if (cleanUserId !== null && cleanUsername !== null) {
      candidates = handle.stmts.findMemoriesByUser.all(cleanCategory, cleanUserId, cleanUsername);
    } else if (cleanUserId !== null) {
      candidates = handle.stmts.findMemoriesByUserIdOnly.all(cleanCategory, cleanUserId);
    } else if (cleanUsername !== null) {
      candidates = handle.stmts.findMemoriesByUsernameOnly.all(cleanCategory, cleanUsername);
    } else {
      candidates = handle.stmts.findGeneralMemories.all(cleanCategory);
    }

    const normalizedTarget = normalizeSearchText(cleanText).trim();
    const existing = candidates.find((row) => normalizeSearchText(row.text).trim() === normalizedTarget);
    const nowIso = new Date().toISOString();

    if (existing) {
      const nextUserId = cleanUserId ?? (existing.user_id !== null && existing.user_id !== undefined ? Number(existing.user_id) : null);
      const nextUsername = cleanUsername ?? existing.username ?? null;
      const nextDisplayName = cleanDisplayName ?? existing.display_name ?? null;
      const nextSourceChatId = cleanSourceChatId ?? (existing.source_chat_id !== null && existing.source_chat_id !== undefined ? Number(existing.source_chat_id) : null);
      const nextCreatedBy = (existing.created_by !== null && existing.created_by !== undefined ? Number(existing.created_by) : null) ?? cleanCreatedBy;

      handle.stmts.updateMemory.run(
        nextUserId,
        nextUsername,
        nextDisplayName,
        cleanCategory,
        cleanText,
        nextSourceChatId,
        nextCreatedBy,
        nowIso,
        existing.id,
      );
      const updated = handle.stmts.readMemory.get(existing.id);
      return { memory: this._mapMemoryRow(updated, effectiveScope, validChatId), created: false };
    }

    const res = handle.stmts.insertMemory.run(
      cleanUserId,
      cleanUsername,
      cleanDisplayName,
      cleanCategory,
      cleanText,
      cleanSourceChatId,
      cleanCreatedBy,
      nowIso,
      nowIso,
    );
    const inserted = handle.stmts.readMemory.get(Number(res.lastInsertRowid));
    return { memory: this._mapMemoryRow(inserted, effectiveScope, validChatId), created: true };
  }

  updateMemory({
    scope = 'chat',
    chatId = null,
    id,
    text,
    category,
    userId,
    username,
    displayName,
  } = {}) {
    const effectiveScope = normalizeScope(scope, 'chat');
    if (effectiveScope === 'both') {
      throw new Error('Для обновления памяти укажите scope "chat" или "universal".');
    }
    validateMemoryId(id);
    if (text !== undefined) validateMemoryText(text);

    const { handle, validChatId } = this._resolveMemoryHandle(effectiveScope, chatId, { create: false });
    if (!handle) return null;

    const existing = handle.stmts.readMemory.get(id);
    if (!existing) return null;

    const nextText = text !== undefined ? text.trim() : existing.text;
    const nextCategory = category !== undefined ? normalizeCategory(category, existing.category || 'fact') : existing.category;
    const nextUserId = userId !== undefined
      ? normalizeOptionalUserId(userId)
      : (existing.user_id !== null && existing.user_id !== undefined ? Number(existing.user_id) : null);
    const nextUsername = username !== undefined ? normalizeUsername(username) : (existing.username || null);
    const nextDisplayName = displayName !== undefined ? normalizeDisplayName(displayName) : (existing.display_name || null);
    const nowIso = new Date().toISOString();

    handle.stmts.updateMemory.run(
      nextUserId,
      nextUsername,
      nextDisplayName,
      nextCategory,
      nextText,
      existing.source_chat_id ?? null,
      existing.created_by ?? null,
      nowIso,
      id,
    );
    return this._mapMemoryRow(handle.stmts.readMemory.get(id), effectiveScope, validChatId);
  }

  forgetMemory({
    scope = 'chat',
    chatId = null,
    id = null,
    userId = null,
    username = null,
    query = null,
  } = {}) {
    const effectiveScope = normalizeScope(scope, 'chat');
    if (effectiveScope === 'both') {
      throw new Error('Для удаления памяти укажите scope "chat" или "universal".');
    }
    if (id !== undefined && id !== null) validateMemoryId(id);
    const cleanUserId = normalizeOptionalUserId(userId);
    const cleanUsername = normalizeUsername(username);
    const cleanQuery = typeof query === 'string' ? query.trim() : '';

    if ((id === undefined || id === null) && cleanUserId === null && cleanUsername === null && !cleanQuery) {
      throw new Error('Для удаления памяти укажите id, userId, username или query.');
    }

    const { handle } = this._resolveMemoryHandle(effectiveScope, chatId, { create: false });
    if (!handle) return { deleted: 0, scope: effectiveScope };

    if (id !== undefined && id !== null && cleanUserId === null && cleanUsername === null && !cleanQuery) {
      const res = handle.stmts.deleteMemoryById.run(id);
      return { deleted: Number(res.changes), scope: effectiveScope };
    }

    const clauses = [];
    const params = [];
    if (id !== undefined && id !== null) {
      clauses.push('id = ?');
      params.push(id);
    }
    if (cleanUserId !== null && cleanUsername !== null) {
      clauses.push('(user_id = ? OR (user_id IS NULL AND username = ?))');
      params.push(cleanUserId, cleanUsername);
    } else if (cleanUserId !== null) {
      clauses.push('user_id = ?');
      params.push(cleanUserId);
    } else if (cleanUsername !== null) {
      clauses.push('username = ?');
      params.push(cleanUsername);
    }
    if (cleanQuery) {
      clauses.push('search_score(text, ?) > 0');
      params.push(cleanQuery);
    }

    const res = handle.db.prepare(`DELETE FROM memories WHERE ${clauses.join(' AND ')}`).run(...params);
    return { deleted: Number(res.changes), scope: effectiveScope };
  }

  searchMemories({
    scope = 'both',
    chatId = null,
    userId = null,
    username = null,
    query = '',
    category = null,
    limit = 15,
  } = {}) {
    const effectiveScope = normalizeScope(scope, 'both');
    const cap = clampLimit(limit, 15);
    const cleanUserId = normalizeOptionalUserId(userId);
    const cleanUsername = normalizeUsername(username);
    const cleanCategory = category !== undefined && category !== null && String(category).trim()
      ? normalizeCategory(category)
      : null;
    const cleanQuery = String(query ?? '').trim();

    const filters = {
      userId: cleanUserId,
      username: cleanUsername,
      category: cleanCategory,
      query: cleanQuery,
      limit: cap,
    };

    let chatMemories = [];
    if (effectiveScope === 'chat' || (effectiveScope === 'both' && chatId !== null && chatId !== undefined)) {
      const { handle, validChatId } = this._resolveMemoryHandle('chat', chatId, { create: false });
      if (handle) {
        chatMemories = this._queryMemoriesFromHandle(handle, 'chat', validChatId, filters);
      }
    }

    let universalMemories = [];
    if (effectiveScope === 'universal' || effectiveScope === 'both') {
      const { handle } = this._resolveMemoryHandle('universal', null, { create: false });
      if (handle) {
        universalMemories = this._queryMemoriesFromHandle(handle, 'universal', null, filters);
      }
    }

    return { chatMemories, universalMemories };
  }

  listMemories({
    scope = 'both',
    chatId = null,
    userId = null,
    username = null,
    category = null,
    limit = DEFAULT_LIMIT,
  } = {}) {
    return this.searchMemories({
      scope,
      chatId,
      userId,
      username,
      query: '',
      category,
      limit: clampLimit(limit, DEFAULT_LIMIT),
    });
  }

  getMemberMemories({
    chatId = null,
    userIds = [],
    usernames = [],
    limitPerScope = 10,
  } = {}) {
    const cap = clampLimit(limitPerScope, 10);
    const cleanUserIds = [];
    const seenIds = new Set();
    for (const rawId of userIds || []) {
      const parsed = typeof rawId === 'number' ? rawId : Number(String(rawId ?? '').trim());
      if (Number.isSafeInteger(parsed) && parsed > 0 && !seenIds.has(parsed)) {
        seenIds.add(parsed);
        cleanUserIds.push(parsed);
      }
    }
    const cleanUsernames = [];
    const seenNames = new Set();
    for (const rawName of usernames || []) {
      const norm = normalizeUsername(rawName);
      if (norm && !seenNames.has(norm)) {
        seenNames.add(norm);
        cleanUsernames.push(norm);
      }
    }

    const collectFromHandle = (handle, scope, validChatId, includeRecentFallback) => {
      if (!handle) return [];
      const cols = 'id, user_id, username, display_name, category, text, source_chat_id, created_by, created_at, updated_at';
      const participantClauses = [];
      const params = [];
      if (cleanUserIds.length > 0) {
        participantClauses.push(`user_id IN (${cleanUserIds.map(() => '?').join(', ')})`);
        params.push(...cleanUserIds);
      }
      if (cleanUsernames.length > 0) {
        participantClauses.push(`username IN (${cleanUsernames.map(() => '?').join(', ')})`);
        params.push(...cleanUsernames);
      }

      const participantRows = participantClauses.length > 0
        ? handle.db.prepare(`
          SELECT ${cols} FROM memories
          WHERE ${participantClauses.join(' OR ')}
          ORDER BY updated_at DESC, id DESC
          LIMIT ?
        `).all(...params, cap)
        : [];

      const generalRows = handle.stmts.listGeneralMemories.all(cap);
      const merged = [];
      const usedIds = new Set();

      const generalReserve = (includeRecentFallback && generalRows.length > 0 && participantRows.length >= cap)
        ? Math.min(generalRows.length, Math.max(1, Math.floor(cap / 3)))
        : 0;
      const participantCap = cap - generalReserve;

      for (const row of participantRows) {
        if (merged.length >= participantCap) break;
        if (usedIds.has(row.id)) continue;
        usedIds.add(row.id);
        merged.push(this._mapMemoryRow(row, scope, validChatId));
      }
      for (const row of generalRows) {
        if (merged.length >= cap) break;
        if (usedIds.has(row.id)) continue;
        usedIds.add(row.id);
        merged.push(this._mapMemoryRow(row, scope, validChatId));
      }
      if (includeRecentFallback && merged.length < cap && participantClauses.length === 0) {
        const recentRows = handle.stmts.listRecentMemories.all(cap);
        for (const row of recentRows) {
          if (merged.length >= cap) break;
          if (usedIds.has(row.id)) continue;
          usedIds.add(row.id);
          merged.push(this._mapMemoryRow(row, scope, validChatId));
        }
      }
      return merged;
    };

    let chatMemories = [];
    if (chatId !== null && chatId !== undefined) {
      const { handle, validChatId } = this._resolveMemoryHandle('chat', chatId, { create: false });
      chatMemories = collectFromHandle(handle, 'chat', validChatId, true);
    }

    const { handle: uniHandle } = this._resolveMemoryHandle('universal', null, { create: false });
    const universalMemories = collectFromHandle(uniHandle, 'universal', null, false);

    return { chatMemories, universalMemories };
  }

  close() {
    if (this._universal) {
      this._universal.db.close();
      this._universal = null;
    }
    for (const handle of this._chatDbs.values()) {
      handle.db.close();
    }
    this._chatDbs.clear();
  }
}
