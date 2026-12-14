import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const MAX_USERNAME_CACHE = 5000;

// Structured SQLite storage for user profiles, warnings, sanctions, and owner-controlled notes.
export class AdminDatabase {
  constructor(path, ownerIds, staffIds = ownerIds, options = {}) {
    this.path = path;
    this.adminIds = ownerIds;
    this.ownerIds = ownerIds;
    this.staffIds = staffIds instanceof Set ? staffIds : new Set([...ownerIds, ...staffIds]);
    this.notesDb = options?.notesDb || null;
    this.db = null;
    this._stmts = null;
    this._usernameCache = new Map();
    if (path !== ':memory:' && existsSync(path)) this.open();
  }

  attachNotesDatabase(notesDb) {
    this.notesDb = notesDb || null;
  }

  authorize(actorId) {
    if (!this.staffIds.has(actorId) && !this.ownerIds.has(actorId)) {
      throw new Error('Только администраторы (ADMIN_IDS) и владелец (OWNER_IDS) могут управлять SQL.');
    }
  }

  authorizeStaff(actorId) {
    if (!this.staffIds.has(actorId) && !this.ownerIds.has(actorId)) {
      throw new Error('Нужны права администратора (ADMIN_IDS) или владельца (OWNER_IDS).');
    }
  }

  ensureOpen() {
    if (!this.db) this.open();
  }

  _transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw error;
    }
  }

  _rememberCachedUsername(chatId, userId, username) {
    const key = `${chatId}:${userId}`;
    if (this._usernameCache.has(key)) {
      this._usernameCache.delete(key);
    } else if (this._usernameCache.size >= MAX_USERNAME_CACHE) {
      const oldest = this._usernameCache.keys().next().value;
      if (oldest !== undefined) this._usernameCache.delete(oldest);
    }
    this._usernameCache.set(key, username);
  }

  _invalidateCachedUsernameForChat(chatId, username, exceptUserId) {
    const prefix = `${chatId}:`;
    const exceptKey = `${chatId}:${exceptUserId}`;
    for (const [key, cached] of this._usernameCache) {
      if (key !== exceptKey && key.startsWith(prefix) && cached === username) {
        this._usernameCache.delete(key);
      }
    }
  }

  _mapBotActionRow(r) {
    let details = null;
    if (r.details_json) {
      try { details = JSON.parse(r.details_json); } catch { details = null; }
    }
    return {
      id: Number(r.id),
      chatId: Number(r.chat_id),
      chatTitle: r.chat_title || null,
      messageId: r.message_id !== null && r.message_id !== undefined ? Number(r.message_id) : null,
      targetUserId: r.target_user_id !== null && r.target_user_id !== undefined ? Number(r.target_user_id) : null,
      targetUsername: r.target_username || null,
      targetName: r.target_name || null,
      actorId: Number(r.actor_id || 0),
      mode: r.mode || 'executed',
      source: r.source,
      action: r.action,
      category: r.category,
      reason: r.reason,
      seconds: r.seconds !== null && r.seconds !== undefined ? Number(r.seconds) : null,
      deleted: Boolean(r.deleted),
      messageExcerpt: r.message_excerpt || '',
      details,
      createdAt: Number(r.created_at),
    };
  }

  open() {
    if (this.path !== ':memory:') {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(this.path);
    this.db.exec('PRAGMA busy_timeout = 3000;');
    this.db.exec(`PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS chats (chat_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, actor_id INTEGER NOT NULL,
        text TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS warnings (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        actor_id INTEGER NOT NULL, reason TEXT NOT NULL, expires_at INTEGER, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS users (
        chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        username TEXT, display_name TEXT,
        first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        total_warns INTEGER NOT NULL DEFAULT 0,
        total_mutes INTEGER NOT NULL DEFAULT 0,
        total_bans INTEGER NOT NULL DEFAULT 0,
        muted_until INTEGER,
        PRIMARY KEY (chat_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS sanctions (
        id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        actor_id INTEGER NOT NULL, action TEXT NOT NULL, reason TEXT NOT NULL,
        seconds INTEGER, until_ms INTEGER, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bot_actions (
        id INTEGER PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        chat_title TEXT,
        message_id INTEGER,
        target_user_id INTEGER,
        target_username TEXT,
        target_name TEXT,
        actor_id INTEGER NOT NULL DEFAULT 0,
        mode TEXT NOT NULL DEFAULT 'executed',
        source TEXT NOT NULL,
        action TEXT NOT NULL,
        category TEXT NOT NULL,
        reason TEXT NOT NULL,
        seconds INTEGER,
        deleted INTEGER NOT NULL DEFAULT 0,
        message_excerpt TEXT,
        details_json TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS error_reports (
        id INTEGER PRIMARY KEY,
        report_id TEXT UNIQUE NOT NULL,
        chat_id INTEGER NOT NULL,
        thread_id INTEGER NOT NULL DEFAULT 0,
        reporter_id INTEGER NOT NULL,
        category TEXT NOT NULL,
        comment TEXT,
        target_message_id INTEGER,
        filename TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notes_chat ON notes(chat_id);
      CREATE INDEX IF NOT EXISTS warnings_chat_user ON warnings(chat_id,user_id);
      CREATE INDEX IF NOT EXISTS users_chat_username ON users(chat_id, username);
      CREATE INDEX IF NOT EXISTS sanctions_chat_user ON sanctions(chat_id, user_id, created_at);
      CREATE INDEX IF NOT EXISTS sanctions_chat_user_id ON sanctions(chat_id, user_id, id DESC);
      CREATE INDEX IF NOT EXISTS bot_actions_created ON bot_actions(created_at DESC);
      CREATE INDEX IF NOT EXISTS bot_actions_chat_created ON bot_actions(chat_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS bot_actions_chat_id ON bot_actions(chat_id, id DESC);
      CREATE INDEX IF NOT EXISTS error_reports_created ON error_reports(created_at DESC);
      CREATE INDEX IF NOT EXISTS error_reports_chat_id ON error_reports(chat_id, id DESC);`);

    if (this.path !== ':memory:') {
      try { chmodSync(this.path, 0o600); } catch { /* ignore on unsupported fs */ }
    }

    this._stmts = {
      getUserUsername: this.db.prepare('SELECT username FROM users WHERE chat_id = ? AND user_id = ?'),
      clearStaleUsername: this.db.prepare('UPDATE users SET username = NULL WHERE chat_id = ? AND username = ? AND user_id != ?'),
      upsertUserActivity: this.db.prepare(`
        INSERT INTO users(chat_id, user_id, username, display_name, first_seen, last_seen, message_count)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(chat_id, user_id) DO UPDATE SET
          username = CASE WHEN ? THEN excluded.username ELSE COALESCE(excluded.username, users.username) END,
          display_name = COALESCE(excluded.display_name, users.display_name),
          first_seen = MIN(users.first_seen, excluded.first_seen),
          last_seen = MAX(users.last_seen, excluded.last_seen),
          message_count = users.message_count + ?
      `),
      findUserByUsername: this.db.prepare('SELECT user_id FROM users WHERE chat_id=? AND username=? ORDER BY last_seen DESC LIMIT 2'),
      countTrackedUsers: this.db.prepare('SELECT COUNT(*) AS cnt FROM users WHERE chat_id=?'),
      insertWarning: this.db.prepare('INSERT INTO warnings(chat_id,user_id,actor_id,reason,expires_at,created_at) VALUES (?,?,?,?,?,?)'),
      insertSanction: this.db.prepare('INSERT INTO sanctions(chat_id,user_id,actor_id,action,reason,seconds,until_ms,created_at) VALUES (?,?,?,?,?,?,?,?)'),
      incrementUserWarns: this.db.prepare(`
        INSERT INTO users(chat_id, user_id, first_seen, last_seen, message_count, total_warns)
        VALUES (?, ?, ?, ?, 0, 1)
        ON CONFLICT(chat_id, user_id) DO UPDATE SET total_warns = users.total_warns + 1
      `),
      getUserTotalWarns: this.db.prepare('SELECT total_warns FROM users WHERE chat_id=? AND user_id=?'),
      activeWarnings: this.db.prepare('SELECT id,actor_id,reason,expires_at,created_at FROM warnings WHERE chat_id=? AND user_id=? AND (expires_at IS NULL OR expires_at>?) ORDER BY id DESC'),
      deleteWarningForUser: this.db.prepare('DELETE FROM warnings WHERE chat_id=? AND user_id=? AND id=?'),
      deleteWarningById: this.db.prepare('DELETE FROM warnings WHERE chat_id=? AND id=?'),
      clearUserWarnings: this.db.prepare('DELETE FROM warnings WHERE chat_id=? AND user_id=?'),
      upsertUserSanction: this.db.prepare(`
        INSERT INTO users(chat_id, user_id, first_seen, last_seen, message_count, total_mutes, total_bans, muted_until)
        VALUES (?, ?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(chat_id, user_id) DO UPDATE SET
          total_mutes = users.total_mutes + ?,
          total_bans = users.total_bans + ?,
          muted_until = CASE
            WHEN ? THEN NULL
            WHEN ? THEN COALESCE(?, users.muted_until)
            ELSE users.muted_until
          END
      `),
      recentSanctions: this.db.prepare('SELECT id,actor_id,action,reason,seconds,until_ms,created_at FROM sanctions WHERE chat_id=? AND user_id=? ORDER BY id DESC LIMIT ?'),
      getUser: this.db.prepare('SELECT * FROM users WHERE chat_id=? AND user_id=?'),
      chatEnabled: this.db.prepare('SELECT enabled FROM chats WHERE chat_id = ?'),
      setChatEnabled: this.db.prepare('INSERT INTO chats(chat_id,enabled) VALUES (?,?) ON CONFLICT(chat_id) DO UPDATE SET enabled=excluded.enabled'),
      insertNote: this.db.prepare('INSERT INTO notes(chat_id,actor_id,text,created_at) VALUES (?,?,?,?)'),
      listNotes: this.db.prepare('SELECT id,text,created_at FROM notes WHERE chat_id=? ORDER BY id DESC LIMIT 20'),
      listNotesLimited: this.db.prepare('SELECT id,text,created_at FROM notes WHERE chat_id=? ORDER BY id DESC LIMIT ?'),
      readNote: this.db.prepare('SELECT id,text,created_at FROM notes WHERE chat_id=? AND id=?'),
      updateNote: this.db.prepare('UPDATE notes SET text=? WHERE chat_id=? AND id=?'),
      deleteNote: this.db.prepare('DELETE FROM notes WHERE chat_id=? AND id=?'),
      legacyWarnings: this.db.prepare('SELECT id,reason,expires_at FROM warnings WHERE chat_id=? AND user_id=? AND (expires_at IS NULL OR expires_at>?)'),
      insertBotAction: this.db.prepare(`
        INSERT INTO bot_actions(
          chat_id, chat_title, message_id, target_user_id, target_username, target_name,
          actor_id, mode, source, action, category, reason, seconds, deleted,
          message_excerpt, details_json, created_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `),
      getBotAction: this.db.prepare(`
        SELECT id, chat_id, chat_title, message_id, target_user_id, target_username, target_name,
          actor_id, mode, source, action, category, reason, seconds, deleted,
          message_excerpt, details_json, created_at
        FROM bot_actions
        WHERE id = ?
      `),
      insertErrorReport: this.db.prepare(`
        INSERT INTO error_reports(
          report_id, chat_id, thread_id, reporter_id, category, comment, target_message_id, filename, created_at
        ) VALUES (?,?,?,?,?,?,?,?,?)
      `),
      getErrorReport: this.db.prepare('SELECT * FROM error_reports WHERE report_id = ?'),
      getErrorReportComment: this.db.prepare('SELECT comment FROM error_reports WHERE report_id = ?'),
      updateErrorReportComment: this.db.prepare('UPDATE error_reports SET comment = ? WHERE report_id = ?'),
      listErrorReportsByChat: this.db.prepare('SELECT * FROM error_reports WHERE chat_id = ? ORDER BY id DESC LIMIT ?'),
      listErrorReportsAll: this.db.prepare('SELECT * FROM error_reports ORDER BY id DESC LIMIT ?'),
      deleteErrorReportByFilename: this.db.prepare('DELETE FROM error_reports WHERE filename = ?'),
    };
  }

  recordUserActivity(chatId, { userId, username = null, name = null, timestamp = Date.now(), isEdit = false } = {}) {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId <= 0) return;
    this.ensureOpen();
    const cleanUser = username ? String(username).replace(/^@/, '').slice(0, 32).toLowerCase() : null;
    const cleanName = name ? String(name).trim().slice(0, 100) : null;
    const ts = Number.isFinite(timestamp) ? Math.floor(timestamp) : Date.now();
    const inc = isEdit ? 0 : 1;
    const cacheKey = `${chatId}:${userId}`;
    let knownUsername;
    if (this._usernameCache.has(cacheKey)) {
      knownUsername = this._usernameCache.get(cacheKey);
    } else if (cleanUser) {
      knownUsername = this._stmts.getUserUsername.get(chatId, userId)?.username ?? null;
    }

    if (cleanUser && knownUsername !== cleanUser) {
      // Clear stale username ownership from any other user in this chat only when username actually changed.
      const sweep = this._stmts.clearStaleUsername.run(chatId, cleanUser, userId);
      if (Number(sweep.changes) > 0) {
        this._invalidateCachedUsernameForChat(chatId, cleanUser, userId);
      }
    }

    this._stmts.upsertUserActivity.run(chatId, userId, cleanUser, cleanName, ts, ts, inc, isEdit ? 0 : 1, inc);
    if (!isEdit || cleanUser !== null) {
      this._rememberCachedUsername(chatId, userId, cleanUser);
    }
  }

  findUserByUsername(chatId, username) {
    if (!this.db || !username) return null;
    const clean = String(username).replace(/^@/, '').trim().toLowerCase();
    if (!clean) return null;
    const rows = this._stmts.findUserByUsername.all(chatId, clean);
    return rows.length === 1 ? Number(rows[0].user_id) : null;
  }

  countTrackedUsers(chatId) {
    if (!this.db) return 0;
    return Number(this._stmts.countTrackedUsers.get(chatId)?.cnt || 0);
  }

  addSanctionWarning(chatId, userId, actorId, reason, expiresAt, now = Date.now()) {
    this.authorizeStaff(actorId);
    this.ensureOpen();
    const cleanReason = String(reason || 'Предупреждение').slice(0, 500);
    return this._transaction(() => {
      const id = Number(this._stmts.insertWarning.run(chatId, userId, actorId, cleanReason, expiresAt ?? null, now).lastInsertRowid);
      this._stmts.insertSanction.run(
        chatId, userId, actorId, 'warn', cleanReason,
        expiresAt ? Math.max(0, Math.round((expiresAt - now) / 1000)) : null,
        expiresAt ?? null, now,
      );
      this._stmts.incrementUserWarns.run(chatId, userId, now, now);
      const active = this.activeWarnings(chatId, userId, now);
      const totalWarns = Number(this._stmts.getUserTotalWarns.get(chatId, userId)?.total_warns || active.length);
      return { id, activeCount: active.length, totalWarns };
    });
  }

  activeWarnings(chatId, userId, now = Date.now()) {
    if (!this.db) return [];
    return this._stmts.activeWarnings.all(chatId, userId, now);
  }

  removeWarning(chatId, userId, warningId, actorId) {
    this.authorizeStaff(actorId);
    if (!this.db) return 0;
    if (!Number.isSafeInteger(warningId) || warningId <= 0) throw new Error('Неверный ID варна.');
    const sql = userId
      ? this._stmts.deleteWarningForUser.run(chatId, userId, warningId)
      : this._stmts.deleteWarningById.run(chatId, warningId);
    return Number(sql.changes);
  }

  clearUserWarnings(chatId, userId, actorId) {
    this.authorizeStaff(actorId);
    if (!this.db) return 0;
    return Number(this._stmts.clearUserWarnings.run(chatId, userId).changes);
  }

  recordSanction(chatId, userId, actorId, action, reason, seconds = null, untilMs = null, now = Date.now()) {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId <= 0) return;
    this.ensureOpen();
    const cleanReason = String(reason || action).slice(0, 500);
    const isMute = action === 'mute' || action === 'auto_mute';
    const isBan = action === 'ban';
    const clearsMute = action === 'unmute' || action === 'unban';
    this._transaction(() => {
      this._stmts.insertSanction.run(chatId, userId, actorId || 0, action, cleanReason, seconds ?? null, untilMs ?? null, now);
      this._stmts.upsertUserSanction.run(
        chatId, userId, now, now,
        isMute ? 1 : 0, isBan ? 1 : 0, isMute ? untilMs : null,
        isMute ? 1 : 0, isBan ? 1 : 0, clearsMute ? 1 : 0, isMute ? 1 : 0, untilMs ?? null,
      );
    });
  }

  recentSanctions(chatId, userId, limit = 5) {
    if (!this.db) return [];
    return this._stmts.recentSanctions.all(chatId, userId, limit);
  }

  getUserProfile(chatId, userId, now = Date.now()) {
    const row = this.db ? this._stmts.getUser.get(chatId, userId) : undefined;
    const activeWarnings = this.activeWarnings(chatId, userId, now);
    const recentSanctions = this.recentSanctions(chatId, userId, 5);
    const mutedUntil = row?.muted_until && Number(row.muted_until) > now ? Number(row.muted_until) : null;
    return {
      userId,
      username: row?.username || null,
      displayName: row?.display_name || null,
      firstSeen: row ? Number(row.first_seen) : null,
      lastSeen: row ? Number(row.last_seen) : null,
      messageCount: row ? Number(row.message_count) : 0,
      totalWarns: row ? Number(row.total_warns) : activeWarnings.length,
      totalMutes: row ? Number(row.total_mutes) : 0,
      totalBans: row ? Number(row.total_bans) : 0,
      mutedUntil,
      activeWarnings,
      recentSanctions,
    };
  }

  enabled(chatId) {
    return Boolean(this.db ? this._stmts.chatEnabled.get(chatId)?.enabled : false);
  }

  setEnabled(chatId, actorId, enabled) {
    this.authorize(actorId);
    if (!this.db && !enabled) return;
    if (!this.db) this.open();
    this._stmts.setChatEnabled.run(chatId, Number(enabled));
  }

  requireEnabled(chatId, actorId) {
    this.authorize(actorId);
    if (!this.enabled(chatId)) throw new Error('SQL для этого чата выключен. Администратор может включить: /db on');
  }

  remember(chatId, actorId, text) {
    this.requireEnabled(chatId, actorId);
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw new Error('Текст заметки: от 1 до 4000 символов.');
    if (this.notesDb) {
      return this.notesDb.add({ chatId, scope: 'chat', actorId, text }).id;
    }
    return this._stmts.insertNote.run(chatId, actorId, text, Date.now()).lastInsertRowid;
  }

  notes(chatId, actorId) {
    this.requireEnabled(chatId, actorId);
    if (this.notesDb) {
      return this.notesDb.list({ chatId, scope: 'chat', limit: 20 }).chatNotes;
    }
    return this._stmts.listNotes.all(chatId);
  }

  listNotesPublic(chatId, limit = 20) {
    if (!Number.isSafeInteger(chatId) || chatId === 0 || !this.enabled(chatId)) return [];
    const parsed = Number(limit);
    const cap = Number.isFinite(parsed) ? Math.max(1, Math.min(Math.trunc(parsed), 50)) : 20;
    if (this.notesDb) {
      return this.notesDb.list({ chatId, scope: 'chat', limit: cap }).chatNotes;
    }
    return this._stmts.listNotesLimited.all(chatId, cap);
  }

  readNotePublic(chatId, noteId) {
    if (!Number.isSafeInteger(chatId) || chatId === 0 || !Number.isSafeInteger(noteId) || noteId <= 0 || !this.enabled(chatId)) {
      return null;
    }
    if (this.notesDb) {
      return this.notesDb.read({ chatId, scope: 'chat', noteId });
    }
    return this._stmts.readNote.get(chatId, noteId) || null;
  }

  updateNote(chatId, actorId, id, text) {
    this.requireEnabled(chatId, actorId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('ID заметки должен быть положительным числом.');
    if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw new Error('Текст заметки: от 1 до 4000 символов.');
    if (this.notesDb) {
      return this.notesDb.update({ chatId, scope: 'chat', actorId, noteId: id, text }) ? 1 : 0;
    }
    return this._stmts.updateNote.run(text, chatId, id).changes;
  }

  forget(chatId, actorId, id) {
    this.requireEnabled(chatId, actorId);
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('ID заметки должен быть положительным числом.');
    if (this.notesDb) {
      return this.notesDb.delete({ chatId, scope: 'chat', actorId, noteId: id }).changes;
    }
    return this._stmts.deleteNote.run(chatId, id).changes;
  }

  addWarning(chatId, userId, actorId, reason, expiresAt) {
    this.requireEnabled(chatId, actorId);
    return this._stmts.insertWarning.run(chatId, userId, actorId, reason.slice(0, 500), expiresAt, Date.now()).lastInsertRowid;
  }

  warnings(chatId, userId, now = Date.now()) {
    if (!this.enabled(chatId)) return [];
    return this._stmts.legacyWarnings.all(chatId, userId, now);
  }

  clearWarnings(chatId, userId, actorId) {
    this.requireEnabled(chatId, actorId);
    this._stmts.clearUserWarnings.run(chatId, userId);
  }

  recordBotAction(entry) {
    this.ensureOpen();
    const detailsJson = entry.details ? JSON.stringify(entry.details).slice(0, 4000) : null;
    const res = this._stmts.insertBotAction.run(
      entry.chatId ?? 0,
      entry.chatTitle ?? null,
      entry.messageId ?? null,
      entry.targetUserId ?? null,
      entry.targetUsername ?? null,
      entry.targetName ?? null,
      entry.actorId ?? 0,
      entry.mode === 'shadow' ? 'shadow' : 'executed',
      String(entry.source || 'algorithm').slice(0, 40),
      String(entry.action || 'review').slice(0, 40),
      String(entry.category || 'review').slice(0, 40),
      String(entry.reason || '').slice(0, 500),
      Number.isSafeInteger(entry.seconds) ? entry.seconds : null,
      entry.deleted ? 1 : 0,
      entry.messageExcerpt ? String(entry.messageExcerpt).slice(0, 400) : null,
      detailsJson,
      Number.isFinite(entry.createdAt) ? Math.floor(entry.createdAt) : Date.now(),
    );
    return Number(res.lastInsertRowid);
  }

  getBotAction(id) {
    if (!this.db || !Number.isSafeInteger(id) || id <= 0) return null;
    const row = this._stmts.getBotAction.get(id);
    return row ? this._mapBotActionRow(row) : null;
  }

  queryBotActions({ chatId = null, mode = null, action = null, sinceMs = null, limit = 50 } = {}) {
    if (!this.db) return [];
    const clauses = [];
    const params = [];
    if (Number.isSafeInteger(chatId)) { clauses.push('chat_id = ?'); params.push(chatId); }
    if (mode === 'executed' || mode === 'shadow') { clauses.push('mode = ?'); params.push(mode); }
    if (typeof action === 'string' && action) { clauses.push('action = ?'); params.push(action); }
    if (Number.isFinite(sinceMs)) { clauses.push('created_at >= ?'); params.push(Math.floor(sinceMs)); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const cap = Math.max(1, Math.min(Number(limit) || 50, 500));
    params.push(cap);
    const rows = this.db.prepare(`
      SELECT id, chat_id, chat_title, message_id, target_user_id, target_username, target_name,
        actor_id, mode, source, action, category, reason, seconds, deleted,
        message_excerpt, details_json, created_at
      FROM bot_actions
      ${where}
      ORDER BY id DESC
      LIMIT ?
    `).all(...params);
    return rows.map((r) => this._mapBotActionRow(r));
  }

  recordErrorReport(entry) {
    this.ensureOpen();
    this._stmts.insertErrorReport.run(
      String(entry.reportId).slice(0, 120),
      Number.isSafeInteger(entry.chatId) ? entry.chatId : 0,
      Number.isSafeInteger(entry.threadId) ? entry.threadId : 0,
      Number.isSafeInteger(entry.reporterId) ? entry.reporterId : 0,
      String(entry.category || 'other').slice(0, 40),
      String(entry.comment || '').slice(0, 2000),
      Number.isSafeInteger(entry.targetMessageId) ? entry.targetMessageId : null,
      String(entry.filename).slice(0, 140),
      Number.isFinite(entry.createdAt) ? Math.floor(entry.createdAt) : Date.now(),
    );
  }

  updateErrorReportComment(reportId, comment) {
    if (!this.db) return 0;
    const row = this._stmts.getErrorReportComment.get(reportId);
    if (!row) return 0;
    const merged = [row.comment, String(comment || '').trim()].filter(Boolean).join(' | ').slice(0, 2000);
    return Number(this._stmts.updateErrorReportComment.run(merged, reportId).changes);
  }

  getErrorReport(reportId) {
    if (!this.db || !reportId) return null;
    return this._stmts.getErrorReport.get(String(reportId).trim()) || null;
  }

  listErrorReports({ chatId = null, limit = 20 } = {}) {
    if (!this.db) return [];
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    if (Number.isSafeInteger(chatId)) {
      return this._stmts.listErrorReportsByChat.all(chatId, cap);
    }
    return this._stmts.listErrorReportsAll.all(cap);
  }

  deleteErrorReportsByFilenames(filenames) {
    if (!this.db || !Array.isArray(filenames) || !filenames.length) return 0;
    const clean = [...new Set(filenames.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.slice(0, 140)))];
    if (!clean.length) return 0;
    return this._transaction(() => {
      let deleted = 0;
      for (const filename of clean) {
        deleted += Number(this._stmts.deleteErrorReportByFilename.run(filename).changes);
      }
      return deleted;
    });
  }

  close() {
    this.db?.close();
    this.db = null;
    this._stmts = null;
    this._usernameCache.clear();
  }
}
