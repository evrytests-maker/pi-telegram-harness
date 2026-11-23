import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Structured SQLite storage for user profiles, warnings, sanctions, and owner-controlled notes.
export class AdminDatabase {
  constructor(path, ownerIds, staffIds = ownerIds) {
    this.path = path;
    this.adminIds = ownerIds;
    this.ownerIds = ownerIds;
    this.staffIds = staffIds instanceof Set ? staffIds : new Set([...ownerIds, ...staffIds]);
    this.db = null;
    if (existsSync(path)) this.open();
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

  open() {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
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
      CREATE INDEX IF NOT EXISTS bot_actions_created ON bot_actions(created_at DESC);
      CREATE INDEX IF NOT EXISTS bot_actions_chat_created ON bot_actions(chat_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS error_reports_created ON error_reports(created_at DESC);`);
  }

  recordUserActivity(chatId, { userId, username = null, name = null, timestamp = Date.now(), isEdit = false } = {}) {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId <= 0) return;
    this.ensureOpen();
    const cleanUser = username ? String(username).replace(/^@/, '').slice(0, 32).toLowerCase() : null;
    const cleanName = name ? String(name).trim().slice(0, 100) : null;
    const ts = Number.isFinite(timestamp) ? Math.floor(timestamp) : Date.now();
    const inc = isEdit ? 0 : 1;
    if (cleanUser) {
      // Clear stale username ownership from any other user in this chat to avoid misattribution.
      this.db.prepare('UPDATE users SET username = NULL WHERE chat_id = ? AND username = ? AND user_id != ?')
        .run(chatId, cleanUser, userId);
    }
    this.db.prepare(`
      INSERT INTO users(chat_id, user_id, username, display_name, first_seen, last_seen, message_count)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, user_id) DO UPDATE SET
        username = CASE WHEN ? THEN excluded.username ELSE COALESCE(excluded.username, users.username) END,
        display_name = COALESCE(excluded.display_name, users.display_name),
        first_seen = MIN(users.first_seen, excluded.first_seen),
        last_seen = MAX(users.last_seen, excluded.last_seen),
        message_count = users.message_count + ?
    `).run(chatId, userId, cleanUser, cleanName, ts, ts, inc, isEdit ? 0 : 1, inc);
  }

  findUserByUsername(chatId, username) {
    if (!this.db || !username) return null;
    const clean = String(username).replace(/^@/, '').trim().toLowerCase();
    if (!clean) return null;
    const rows = this.db.prepare('SELECT user_id FROM users WHERE chat_id=? AND username=? ORDER BY last_seen DESC LIMIT 2').all(chatId, clean);
    return rows.length === 1 ? Number(rows[0].user_id) : null;
  }

  countTrackedUsers(chatId) {
    if (!this.db) return 0;
    return Number(this.db.prepare('SELECT COUNT(*) AS cnt FROM users WHERE chat_id=?').get(chatId)?.cnt || 0);
  }

  addSanctionWarning(chatId, userId, actorId, reason, expiresAt, now = Date.now()) {
    this.authorizeStaff(actorId);
    this.ensureOpen();
    const cleanReason = String(reason || 'Предупреждение').slice(0, 500);
    const id = Number(this.db.prepare('INSERT INTO warnings(chat_id,user_id,actor_id,reason,expires_at,created_at) VALUES (?,?,?,?,?,?)')
      .run(chatId, userId, actorId, cleanReason, expiresAt ?? null, now).lastInsertRowid);
    this.db.prepare('INSERT INTO sanctions(chat_id,user_id,actor_id,action,reason,seconds,until_ms,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(chatId, userId, actorId, 'warn', cleanReason, expiresAt ? Math.max(0, Math.round((expiresAt - now) / 1000)) : null, expiresAt ?? null, now);
    this.db.prepare(`
      INSERT INTO users(chat_id, user_id, first_seen, last_seen, message_count, total_warns)
      VALUES (?, ?, ?, ?, 0, 1)
      ON CONFLICT(chat_id, user_id) DO UPDATE SET total_warns = users.total_warns + 1
    `).run(chatId, userId, now, now);
    const active = this.activeWarnings(chatId, userId, now);
    const totalWarns = Number(this.db.prepare('SELECT total_warns FROM users WHERE chat_id=? AND user_id=?').get(chatId, userId)?.total_warns || active.length);
    return { id, activeCount: active.length, totalWarns };
  }

  activeWarnings(chatId, userId, now = Date.now()) {
    if (!this.db) return [];
    return this.db.prepare('SELECT id,actor_id,reason,expires_at,created_at FROM warnings WHERE chat_id=? AND user_id=? AND (expires_at IS NULL OR expires_at>?) ORDER BY id DESC')
      .all(chatId, userId, now);
  }

  removeWarning(chatId, userId, warningId, actorId) {
    this.authorizeStaff(actorId);
    if (!this.db) return 0;
    if (!Number.isSafeInteger(warningId) || warningId <= 0) throw new Error('Неверный ID варна.');
    const sql = userId
      ? this.db.prepare('DELETE FROM warnings WHERE chat_id=? AND user_id=? AND id=?').run(chatId, userId, warningId)
      : this.db.prepare('DELETE FROM warnings WHERE chat_id=? AND id=?').run(chatId, warningId);
    return Number(sql.changes);
  }

  clearUserWarnings(chatId, userId, actorId) {
    this.authorizeStaff(actorId);
    if (!this.db) return 0;
    return Number(this.db.prepare('DELETE FROM warnings WHERE chat_id=? AND user_id=?').run(chatId, userId).changes);
  }

  recordSanction(chatId, userId, actorId, action, reason, seconds = null, untilMs = null, now = Date.now()) {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId <= 0) return;
    this.ensureOpen();
    const cleanReason = String(reason || action).slice(0, 500);
    this.db.prepare('INSERT INTO sanctions(chat_id,user_id,actor_id,action,reason,seconds,until_ms,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(chatId, userId, actorId || 0, action, cleanReason, seconds ?? null, untilMs ?? null, now);
    const isMute = action === 'mute' || action === 'auto_mute';
    const isBan = action === 'ban';
    const clearsMute = action === 'unmute' || action === 'unban';
    this.db.prepare(`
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
    `).run(chatId, userId, now, now, isMute ? 1 : 0, isBan ? 1 : 0, isMute ? untilMs : null,
      isMute ? 1 : 0, isBan ? 1 : 0, clearsMute ? 1 : 0, isMute ? 1 : 0, untilMs ?? null);
  }

  recentSanctions(chatId, userId, limit = 5) {
    if (!this.db) return [];
    return this.db.prepare('SELECT id,actor_id,action,reason,seconds,until_ms,created_at FROM sanctions WHERE chat_id=? AND user_id=? ORDER BY id DESC LIMIT ?')
      .all(chatId, userId, limit);
  }

  getUserProfile(chatId, userId, now = Date.now()) {
    const row = this.db?.prepare('SELECT * FROM users WHERE chat_id=? AND user_id=?').get(chatId, userId);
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

  recordBotAction(entry) {
    this.ensureOpen();
    const detailsJson = entry.details ? JSON.stringify(entry.details).slice(0, 4000) : null;
    const res = this.db.prepare(`
      INSERT INTO bot_actions(
        chat_id, chat_title, message_id, target_user_id, target_username, target_name,
        actor_id, mode, source, action, category, reason, seconds, deleted,
        message_excerpt, details_json, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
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
    return rows.map((r) => {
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
    });
  }

  recordErrorReport(entry) {
    this.ensureOpen();
    this.db.prepare(`
      INSERT INTO error_reports(
        report_id, chat_id, thread_id, reporter_id, category, comment, target_message_id, filename, created_at
      ) VALUES (?,?,?,?,?,?,?,?,?)
    `).run(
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
    const row = this.db.prepare('SELECT comment FROM error_reports WHERE report_id = ?').get(reportId);
    if (!row) return 0;
    const merged = [row.comment, String(comment || '').trim()].filter(Boolean).join(' | ').slice(0, 2000);
    return Number(this.db.prepare('UPDATE error_reports SET comment = ? WHERE report_id = ?').run(merged, reportId).changes);
  }

  listErrorReports({ chatId = null, limit = 20 } = {}) {
    if (!this.db) return [];
    const cap = Math.max(1, Math.min(Number(limit) || 20, 100));
    if (Number.isSafeInteger(chatId)) {
      return this.db.prepare('SELECT * FROM error_reports WHERE chat_id = ? ORDER BY id DESC LIMIT ?').all(chatId, cap);
    }
    return this.db.prepare('SELECT * FROM error_reports ORDER BY id DESC LIMIT ?').all(cap);
  }

  close() { this.db?.close(); }
}
