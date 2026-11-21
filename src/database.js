import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// No message log, arbitrary SQL, or implicit activation. Model CRUD requires explicit admin authorization.
export class AdminDatabase {
  constructor(path, adminIds) {
    this.path = path;
    this.adminIds = adminIds;
    this.db = null;
    if (existsSync(path)) this.open();
  }

  authorize(actorId) {
    if (!this.adminIds.has(actorId)) throw new Error('Только владелец (OWNER_IDS) может управлять SQL.');
  }

  open() {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS chats (chat_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, actor_id INTEGER NOT NULL,
        text TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS warnings (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        actor_id INTEGER NOT NULL, reason TEXT NOT NULL, expires_at INTEGER, created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS notes_chat ON notes(chat_id);
      CREATE INDEX IF NOT EXISTS warnings_chat_user ON warnings(chat_id,user_id);`);
  }

  enabled(chatId) {
    return Boolean(this.db?.prepare('SELECT enabled FROM chats WHERE chat_id = ?').get(chatId)?.enabled);
  }

  setEnabled(chatId, actorId, enabled) {
    this.authorize(actorId);
    if (!this.db && !enabled) return;
    if (!this.db) this.open();
    this.db.prepare('INSERT INTO chats(chat_id,enabled) VALUES (?,?) ON CONFLICT(chat_id) DO UPDATE SET enabled=excluded.enabled')
      .run(chatId, Number(enabled));
  }

  requireEnabled(chatId, actorId) {
    this.authorize(actorId);
    if (!this.enabled(chatId)) throw new Error('SQL для этого чата выключен. Администратор может включить: /db on');
  }

  remember(chatId, actorId, text) {
    this.requireEnabled(chatId, actorId);
    if (!text.trim() || text.length > 4000) throw new Error('Заметка: 1–4000 символов.');
    return this.db.prepare('INSERT INTO notes(chat_id,actor_id,text,created_at) VALUES (?,?,?,?)')
      .run(chatId, actorId, text, Date.now()).lastInsertRowid;
  }

  notes(chatId, actorId) {
    this.requireEnabled(chatId, actorId);
    return this.db.prepare('SELECT id,text,created_at FROM notes WHERE chat_id=? ORDER BY id DESC LIMIT 20').all(chatId);
  }

  updateNote(chatId, actorId, id, text) {
    this.requireEnabled(chatId, actorId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Note ID must be a positive integer.');
    if (!text.trim() || text.length > 4000) throw new Error('Note: 1–4000 characters.');
    return this.db.prepare('UPDATE notes SET text=? WHERE chat_id=? AND id=?').run(text, chatId, id).changes;
  }

  forget(chatId, actorId, id) {
    this.requireEnabled(chatId, actorId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Note ID must be a positive integer.');
    return this.db.prepare('DELETE FROM notes WHERE chat_id=? AND id=?').run(chatId, id).changes;
  }

  addWarning(chatId, userId, actorId, reason, expiresAt) {
    this.requireEnabled(chatId, actorId);
    return this.db.prepare('INSERT INTO warnings(chat_id,user_id,actor_id,reason,expires_at,created_at) VALUES (?,?,?,?,?,?)')
      .run(chatId, userId, actorId, reason.slice(0, 500), expiresAt, Date.now()).lastInsertRowid;
  }

  warnings(chatId, userId, now = Date.now()) {
    if (!this.enabled(chatId)) return [];
    return this.db.prepare('SELECT id,reason,expires_at FROM warnings WHERE chat_id=? AND user_id=? AND (expires_at IS NULL OR expires_at>?)')
      .all(chatId, userId, now);
  }

  clearWarnings(chatId, userId, actorId) {
    this.requireEnabled(chatId, actorId);
    this.db.prepare('DELETE FROM warnings WHERE chat_id=? AND user_id=?').run(chatId, userId);
  }

  close() { this.db?.close(); }
}
