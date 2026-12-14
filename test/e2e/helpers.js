import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HarnessAgent } from '../../src/agent.js';
import { loadConfig } from '../../src/config.js';
import { ChatContext } from '../../src/context.js';
import { AdminDatabase } from '../../src/database.js';
import { Moderation } from '../../src/moderation.js';
import { buildPrompt } from '../../src/prompt.js';
import { BotReportManager } from '../../src/reports.js';
import { TelegramController, prepareVisionImage } from '../../src/telegram.js';
import { loadToolInstructions } from '../../src/tool-instructions.js';
import { SituationDetector } from '../../src/triggers/index.js';

export const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const NODE_BIN = process.execPath;

// ---------------------------------------------------------------------------
// 1. Dynamic Module Loaders & Subprocess Runner
// ---------------------------------------------------------------------------

export async function loadNotesDbModule() {
  const target = join(REPO_ROOT, 'src', 'notes-db.js');
  if (!existsSync(target)) {
    throw new Error(`Missing src/notes-db.js at ${target}`);
  }
  const mod = await import(pathToFileURL(target).href);
  if (typeof mod?.NotesDatabase !== 'function') {
    throw new Error('src/notes-db.js does not export NotesDatabase');
  }
  return { ...mod, NotesDatabase: mod.NotesDatabase };
}

export async function loadMainAppModule() {
  const target = join(REPO_ROOT, 'src', 'main.js');
  if (!existsSync(target)) {
    throw new Error(`Missing src/main.js at ${target}`);
  }
  const source = readFileSync(target, 'utf8');
  const hasCreateBotApp = /\bexport\s+(?:async\s+)?function\s+createBotApp\b|\bexport\s*\{[^}]*\bcreateBotApp\b/m.test(source);
  const hasStartBot = /\bexport\s+(?:async\s+)?function\s+startBot\b|\bexport\s*\{[^}]*\bstartBot\b/m.test(source);
  if (!hasCreateBotApp && !hasStartBot) {
    throw new Error('src/main.js does not export createBotApp or startBot yet (skipped import to avoid top-level side effects)');
  }
  const mod = await import(pathToFileURL(target).href);
  if (typeof mod?.createBotApp !== 'function' && typeof mod?.startBot !== 'function') {
    throw new Error('src/main.js loaded but neither createBotApp nor startBot is a function export');
  }
  return mod;
}

export async function runNodeSubprocess(
  args,
  { env = {}, cwd = REPO_ROOT, timeoutMs = 15000, cleanEnv = false, input = undefined } = {},
) {
  const childEnv = cleanEnv
    ? { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', ...env }
    : { ...process.env, ...env };

  for (const [k, v] of Object.entries(childEnv)) {
    if (v === undefined) delete childEnv[k];
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(NODE_BIN, args, {
      cwd,
      env: childEnv,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timedOut = false;
    let killTimer = null;

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, 500);
        killTimer.unref?.();
      }, timeoutMs)
      : null;
    timer?.unref?.();

    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      rejectPromise(err);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolvePromise({
        code,
        signal,
        timedOut,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    if (input !== undefined && child.stdin) {
      child.stdin.end(input);
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Temp Workspace, Env Builder & SQLite Fixtures
// ---------------------------------------------------------------------------

export function createTempWorkspace(prefix = 'pi-e2e-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const chatsDir = join(dir, 'chats');
  const universalDbPath = join(dir, 'universal.sqlite');
  const legacyDbPath = join(dir, 'moderation.sqlite');
  const piAgentDir = join(dir, 'pi-agent');
  const reportsDir = join(dir, 'error-reports');
  const workerRoot = join(dir, 'worker');
  const instructionsDir = join(dir, 'instructions');

  mkdirSync(chatsDir, { recursive: true });
  mkdirSync(piAgentDir, { recursive: true });
  mkdirSync(reportsDir, { recursive: true });
  mkdirSync(workerRoot, { recursive: true });
  mkdirSync(instructionsDir, { recursive: true });

  const cleanups = [];

  const registerCleanup = (fn) => {
    if (typeof fn === 'function') cleanups.push(fn);
    return fn;
  };

  const cleanup = async () => {
    const pending = cleanups.splice(0, cleanups.length).reverse();
    for (const fn of pending) {
      try {
        await fn();
      } catch {
        // Ensure all registered cleanups attempt to close before rmSync.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    root: dir,
    chatsDir,
    universalDbPath,
    legacyDbPath,
    piAgentDir,
    reportsDir,
    workerRoot,
    instructionsDir,
    registerCleanup,
    cleanup,
  };
}

const LEGACY_TABLES_ORDER = Object.freeze([
  ['chats', 'chat_id'],
  ['notes', 'id'],
  ['warnings', 'id'],
  ['users', 'chat_id, user_id'],
  ['sanctions', 'id'],
  ['bot_actions', 'id'],
  ['error_reports', 'id'],
]);

export function snapshotLegacyModerationDb(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    const tableSet = new Set(tables);
    const rows = {};
    const counts = {};
    for (const [table, orderBy] of LEGACY_TABLES_ORDER) {
      if (!tableSet.has(table)) continue;
      const list = db.prepare(`SELECT * FROM ${table} ORDER BY ${orderBy}`).all().map((r) => ({ ...r }));
      rows[table] = list;
      counts[table] = list.length;
    }
    return { dbPath, tables, counts, rows };
  } finally {
    db.close();
  }
}

export function createLegacyModerationDbFixture(dbPath, seed = {}) {
  const ownerIds = seed.ownerIds instanceof Set ? seed.ownerIds : new Set(seed.ownerIds || [20]);
  const staffIds = seed.staffIds instanceof Set ? seed.staffIds : new Set([...ownerIds, ...(seed.staffIds || [10])]);
  const adminDb = new AdminDatabase(dbPath, ownerIds, staffIds);
  adminDb.ensureOpen();
  try {
    const now = Date.now();
    const db = adminDb.db;
    db.exec('BEGIN');
    try {
      const chats = seed.chats || [];
      const insertChat = db.prepare('INSERT INTO chats(chat_id, enabled) VALUES (?, ?)');
      for (const row of chats) {
        insertChat.run(row.chat_id ?? row.chatId, row.enabled !== undefined ? (row.enabled ? 1 : 0) : 1);
      }

      const notes = seed.notes || [];
      const insertNoteWithId = db.prepare('INSERT INTO notes(id, chat_id, actor_id, text, created_at) VALUES (?, ?, ?, ?, ?)');
      const insertNoteAuto = db.prepare('INSERT INTO notes(chat_id, actor_id, text, created_at) VALUES (?, ?, ?, ?)');
      for (const row of notes) {
        const chatId = row.chat_id ?? row.chatId;
        const actorId = row.actor_id ?? row.actorId ?? 10;
        const createdAt = row.created_at ?? row.createdAt ?? now;
        if (Number.isSafeInteger(row.id)) insertNoteWithId.run(row.id, chatId, actorId, row.text, createdAt);
        else insertNoteAuto.run(chatId, actorId, row.text, createdAt);
      }

      const warnings = seed.warnings || [];
      const insertWarnWithId = db.prepare('INSERT INTO warnings(id, chat_id, user_id, actor_id, reason, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      const insertWarnAuto = db.prepare('INSERT INTO warnings(chat_id, user_id, actor_id, reason, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)');
      for (const row of warnings) {
        const vals = [
          row.chat_id ?? row.chatId,
          row.user_id ?? row.userId,
          row.actor_id ?? row.actorId ?? 10,
          row.reason ?? 'warning',
          row.expires_at ?? row.expiresAt ?? null,
          row.created_at ?? row.createdAt ?? now,
        ];
        if (Number.isSafeInteger(row.id)) insertWarnWithId.run(row.id, ...vals);
        else insertWarnAuto.run(...vals);
      }

      const users = seed.users || [];
      const insertUser = db.prepare(`
        INSERT INTO users(
          chat_id, user_id, username, display_name, first_seen, last_seen,
          message_count, total_warns, total_mutes, total_bans, muted_until
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of users) {
        insertUser.run(
          row.chat_id ?? row.chatId,
          row.user_id ?? row.userId,
          row.username ?? null,
          row.display_name ?? row.displayName ?? null,
          row.first_seen ?? row.firstSeen ?? now,
          row.last_seen ?? row.lastSeen ?? now,
          row.message_count ?? row.messageCount ?? 0,
          row.total_warns ?? row.totalWarns ?? 0,
          row.total_mutes ?? row.totalMutes ?? 0,
          row.total_bans ?? row.totalBans ?? 0,
          row.muted_until ?? row.mutedUntil ?? null,
        );
      }

      const sanctions = seed.sanctions || [];
      const insertSanctionWithId = db.prepare('INSERT INTO sanctions(id, chat_id, user_id, actor_id, action, reason, seconds, until_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const insertSanctionAuto = db.prepare('INSERT INTO sanctions(chat_id, user_id, actor_id, action, reason, seconds, until_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const row of sanctions) {
        const vals = [
          row.chat_id ?? row.chatId,
          row.user_id ?? row.userId,
          row.actor_id ?? row.actorId ?? 10,
          row.action ?? 'mute',
          row.reason ?? 'spam',
          row.seconds ?? null,
          row.until_ms ?? row.untilMs ?? null,
          row.created_at ?? row.createdAt ?? now,
        ];
        if (Number.isSafeInteger(row.id)) insertSanctionWithId.run(row.id, ...vals);
        else insertSanctionAuto.run(...vals);
      }

      const botActions = seed.bot_actions || seed.botActions || [];
      const insertBotActionWithId = db.prepare(`
        INSERT INTO bot_actions(
          id, chat_id, chat_title, message_id, target_user_id, target_username, target_name,
          actor_id, mode, source, action, category, reason, seconds, deleted,
          message_excerpt, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertBotActionAuto = db.prepare(`
        INSERT INTO bot_actions(
          chat_id, chat_title, message_id, target_user_id, target_username, target_name,
          actor_id, mode, source, action, category, reason, seconds, deleted,
          message_excerpt, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of botActions) {
        const detailsJson = row.details_json ?? (row.details !== undefined ? JSON.stringify(row.details) : null);
        const vals = [
          row.chat_id ?? row.chatId,
          row.chat_title ?? row.chatTitle ?? null,
          row.message_id ?? row.messageId ?? null,
          row.target_user_id ?? row.targetUserId ?? null,
          row.target_username ?? row.targetUsername ?? null,
          row.target_name ?? row.targetName ?? null,
          row.actor_id ?? row.actorId ?? 0,
          row.mode ?? 'executed',
          row.source ?? 'detector',
          row.action ?? 'mute',
          row.category ?? 'spam',
          row.reason ?? 'spam',
          row.seconds ?? null,
          row.deleted !== undefined ? (row.deleted ? 1 : 0) : 0,
          row.message_excerpt ?? row.messageExcerpt ?? '',
          detailsJson,
          row.created_at ?? row.createdAt ?? now,
        ];
        if (Number.isSafeInteger(row.id)) insertBotActionWithId.run(row.id, ...vals);
        else insertBotActionAuto.run(...vals);
      }

      const errorReports = seed.error_reports || seed.errorReports || [];
      const insertReportWithId = db.prepare(`
        INSERT INTO error_reports(
          id, report_id, chat_id, thread_id, reporter_id, category, comment, target_message_id, filename, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertReportAuto = db.prepare(`
        INSERT INTO error_reports(
          report_id, chat_id, thread_id, reporter_id, category, comment, target_message_id, filename, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of errorReports) {
        const vals = [
          row.report_id ?? row.reportId,
          row.chat_id ?? row.chatId,
          row.thread_id ?? row.threadId ?? 0,
          row.reporter_id ?? row.reporterId ?? 10,
          row.category ?? 'other',
          row.comment ?? null,
          row.target_message_id ?? row.targetMessageId ?? null,
          row.filename ?? `${row.report_id ?? row.reportId}.json`,
          row.created_at ?? row.createdAt ?? now,
        ];
        if (Number.isSafeInteger(row.id)) insertReportWithId.run(row.id, ...vals);
        else insertReportAuto.run(...vals);
      }

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  } finally {
    adminDb.close();
  }
  return snapshotLegacyModerationDb(dbPath);
}

export function inspectSqliteFile(dbPath) {
  const stat = statSync(dbPath);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const journalRow = db.prepare('PRAGMA journal_mode').get();
    const busyRow = db.prepare('PRAGMA busy_timeout').get();
    const syncRow = db.prepare('PRAGMA synchronous').get();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    return {
      dbPath,
      journalMode: journalRow?.journal_mode ? String(journalRow.journal_mode).toLowerCase() : null,
      busyTimeout: busyRow?.timeout ?? null,
      synchronous: syncRow?.synchronous ?? null,
      tables,
      indexes,
      mode: stat.mode & 0o777,
      size: stat.size,
    };
  } finally {
    db.close();
  }
}

export function buildBaseEnv(workspace, overrides = {}) {
  const base = {
    TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
    UNIVERSAL_TELEGRAM_BOT_TOKEN: '234567:zyxwvutsrqponmlkjihgfedcba',
    ADMIN_IDS: '10',
    OWNER_IDS: '20',
    ADMIN_SENDER_CHAT_IDS: '-1001234567700',
    ALLOWED_CHAT_IDS: '-1001,-1002',
    LLM_API_KEY: 'test-only-key',
    LLM_BASE_URL: 'http://127.0.0.1:1/v1',
    LLM_MODEL: 'test-model',
    WORKER_TOKEN: 'w'.repeat(64),
    DATABASE_PATH: workspace.legacyDbPath,
    CHAT_DATABASE_DIR: workspace.chatsDir,
    UNIVERSAL_DATABASE_PATH: workspace.universalDbPath,
    PI_AGENT_DIR: workspace.piAgentDir,
    ERROR_REPORTS_DIR: workspace.reportsDir,
    UI_AUTO_DELETE_MS: '0',
    PROVIDER_PING_ENABLED: 'false',
    EXPLICIT_COOLDOWN_MS: '1000',
    TRIGGER_CONTEXT_AFTER: '0',
    TRIGGER_CONTEXT_WAIT_MS: '10',
    SANDBOX_ENABLED: 'true',
  };
  const merged = { ...base, ...overrides };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined) delete merged[k];
  }
  return merged;
}

// ---------------------------------------------------------------------------
// 3. Mock OpenAI-Compatible SSE LLM Server
// ---------------------------------------------------------------------------

function extractSystemPrompt(messages) {
  if (!Array.isArray(messages)) return '';
  return messages
    .filter((m) => m?.role === 'system' || m?.role === 'developer')
    .map((m) => {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content
          .filter((p) => p?.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n');
      }
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

export async function createMockLlmServer(handlerOrQueue = [], options = {}) {
  const requests = [];
  const queue = Array.isArray(handlerOrQueue) ? [...handlerOrQueue] : [];
  let handler = typeof handlerOrQueue === 'function' ? handlerOrQueue : null;
  let closed = false;
  const openWaiters = new Set();

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsed = {};
    try {
      parsed = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      parsed = { _rawBody: rawBody };
    }

    const index = requests.length;
    const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
    const toolNames = tools.map((t) => t?.function?.name).filter(Boolean);
    const record = {
      index,
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: parsed,
      raw: parsed,
      systemPrompt: extractSystemPrompt(parsed.messages),
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      tools,
      toolNames,
    };
    requests.push(record);

    let spec;
    if (handler) {
      spec = await handler(parsed, index, req);
    } else if (queue.length > 0) {
      spec = queue.shift();
    } else {
      spec = options.defaultResponse ?? { text: 'OK' };
    }
    spec = spec || { text: '' };

    if (spec.hang) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      await new Promise((resolveHang) => {
        openWaiters.add(resolveHang);
        req.on('close', () => {
          openWaiters.delete(resolveHang);
          resolveHang();
        });
      });
      return;
    }

    if (Number.isInteger(spec.delayMs) && spec.delayMs > 0) {
      await new Promise((resolveDelay) => {
        const t = setTimeout(resolveDelay, spec.delayMs);
        t.unref?.();
        req.on('close', () => {
          clearTimeout(t);
          resolveDelay();
        });
      });
      if (req.destroyed || res.destroyed) return;
    }

    if (Number.isInteger(spec.status) && spec.status >= 400) {
      const payload = typeof spec.body === 'string'
        ? spec.body
        : JSON.stringify(spec.body ?? { error: { message: `Mock HTTP ${spec.status}` } });
      res.writeHead(spec.status, {
        'content-type': typeof spec.body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
        ...(spec.headers || {}),
      });
      res.end(payload);
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });

    const modelName = parsed.model || 'mock-model';
    const sendChunk = (delta, finishReason = null, usage = undefined) => {
      if (res.destroyed || res.writableEnded) return;
      const evt = {
        id: `chatcmpl-mock-${index}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: modelName,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(usage ? { usage } : {}),
      };
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    };

    let emittedRole = false;

    if (Array.isArray(spec.chunks)) {
      for (const piece of spec.chunks) {
        sendChunk({ ...(emittedRole ? {} : { role: 'assistant' }), content: String(piece) });
        emittedRole = true;
      }
    } else if (typeof spec.text === 'string' && spec.text.length > 0) {
      sendChunk({ role: 'assistant', content: spec.text });
      emittedRole = true;
    }

    if (Array.isArray(spec.toolCalls) && spec.toolCalls.length > 0) {
      const formattedToolCalls = spec.toolCalls.map((tc, tcIdx) => ({
        index: tcIdx,
        id: tc.id || `call_${index}_${tcIdx}`,
        type: 'function',
        function: {
          name: tc.name,
          arguments: typeof tc.arguments === 'string'
            ? tc.arguments
            : JSON.stringify(tc.arguments ?? {}),
        },
      }));
      sendChunk({ ...(emittedRole ? {} : { role: 'assistant' }), tool_calls: formattedToolCalls });
      emittedRole = true;
      sendChunk({}, spec.finishReason || 'tool_calls', spec.usage);
    } else {
      if (!emittedRole) {
        sendChunk({ role: 'assistant', content: '' });
      }
      sendChunk({}, spec.finishReason || 'stop', spec.usage);
    }

    if (!res.destroyed && !res.writableEnded) {
      res.end('data: [DONE]\n\n');
    }
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  return {
    server,
    port,
    url: baseUrl,
    baseUrl,
    requests,
    lastRequest() {
      return requests.at(-1) || null;
    },
    toolNames(idx = -1) {
      return requests.at(idx)?.toolNames || [];
    },
    enqueue(...specs) {
      queue.push(...specs);
    },
    setHandler(fn) {
      handler = typeof fn === 'function' ? fn : null;
    },
    reset() {
      requests.length = 0;
      queue.length = 0;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const resolveHang of [...openWaiters]) resolveHang();
      openWaiters.clear();
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Mock Telegram Bot, Update Builders, Mock Worker & Dual-Bot Harness
// ---------------------------------------------------------------------------

let globalMsgSeq = 1000;
function nextDefaultMsgId() {
  return ++globalMsgSeq;
}

export function createMockTelegramBot({
  id = 999001,
  username = 'tali_test_bot',
  firstName = 'tali',
  canReadAllGroupMessages = true,
  adminIds = [10],
  ownerIds = [20],
  apiOverrides = {},
} = {}) {
  let nextSentId = 10000;
  let running = false;
  let initialized = false;
  let errorHandler = null;

  const handlers = [];
  const sentMessages = [];
  const editedMessages = [];
  const deletedMessages = [];
  const sentDocuments = [];
  const reactions = [];
  const mutes = [];
  const bans = [];
  const callbackAnswers = [];
  const registeredCommands = [];
  const botInfo = {
    id,
    is_bot: true,
    username,
    first_name: firstName,
    can_read_all_group_messages: canReadAllGroupMessages,
  };

  const bot = {
    botInfo,
    handlers,
    sentMessages,
    editedMessages,
    deletedMessages,
    sentDocuments,
    reactions,
    mutes,
    bans,
    callbackAnswers,
    registeredCommands,
    myName: firstName,
    get initialized() {
      return initialized;
    },
    isRunning() {
      return running;
    },
    on(filter, handler) {
      handlers.push({ filter, handler });
      return bot;
    },
    catch(fn) {
      errorHandler = fn;
      return bot;
    },
    async init() {
      initialized = true;
      return botInfo;
    },
    async start() {
      initialized = true;
      running = true;
    },
    async stop() {
      running = false;
    },
    api: null,
  };

  const api = {
    async sendMessage(chatId, text, opts = {}) {
      const message_id = ++nextSentId;
      sentMessages.push({ chatId, text, opts, message_id });
      return { message_id, chat: { id: chatId }, text };
    },
    async editMessageText(chatId, messageId, text, opts = {}) {
      editedMessages.push({ chatId, messageId, text, opts });
      return { message_id: messageId, chat: { id: chatId }, text };
    },
    async editMessageReplyMarkup() {
      return true;
    },
    async deleteMessage(chatId, messageId) {
      deletedMessages.push({ chatId, messageId });
      return true;
    },
    async deleteMessages(chatId, messageIds = []) {
      for (const messageId of messageIds) {
        deletedMessages.push({ chatId, messageId });
      }
      return true;
    },
    async sendDocument(chatId, document, opts = {}) {
      const message_id = ++nextSentId;
      const filename = document?.filename || opts?.filename || 'document';
      const rawData = document?.fileData ?? document;
      const content = Buffer.isBuffer(rawData)
        ? rawData
        : (rawData instanceof Uint8Array ? Buffer.from(rawData) : rawData);
      sentDocuments.push({ chatId, document, filename, content, opts, message_id });
      return { message_id, chat: { id: chatId }, document: { file_name: filename } };
    },
    async setMessageReaction(chatId, messageId, reaction, opts = {}) {
      reactions.push({ chatId, messageId, reaction, opts });
      return true;
    },
    async restrictChatMember(chatId, userId, permissions, opts = {}) {
      mutes.push({ chatId, userId, permissions, opts });
      return true;
    },
    async banChatMember(chatId, userId, opts = {}) {
      bans.push({ chatId, userId, opts });
      return true;
    },
    async unbanChatMember() {
      return true;
    },
    async answerCallbackQuery(cbId, opts = {}) {
      callbackAnswers.push({ id: cbId, opts });
      return true;
    },
    async setMyCommands(commands = []) {
      registeredCommands.splice(0, registeredCommands.length, ...(commands || []));
      return true;
    },
    async setMyName(name) {
      bot.myName = name;
      botInfo.first_name = name;
      return true;
    },
    async sendMessageDraft() {
      return true;
    },
    async sendChatAction() {
      return true;
    },
    async getFile(fileId) {
      return { file_id: fileId, file_path: `photos/${fileId}.png`, file_size: 1024 };
    },
    async getChatMember(chatId, userId) {
      const ownerSet = new Set(ownerIds || []);
      const adminSet = new Set(adminIds || []);
      const status = ownerSet.has(userId) ? 'creator' : (adminSet.has(userId) ? 'administrator' : 'member');
      return { user: { id: userId, is_bot: false, first_name: 'User' }, status };
    },
    async getChat(chatId) {
      return { id: chatId, type: chatId < 0 ? 'supergroup' : 'private', title: 'Test Chat' };
    },
    ...apiOverrides,
  };

  bot.api = api;

  const invokeHandlers = async (matches, ctx) => {
    for (const entry of matches) {
      try {
        await entry.handler(ctx);
      } catch (err) {
        if (typeof errorHandler === 'function') await errorHandler(err);
        else throw err;
      }
    }
  };

  bot.dispatchMessage = async (rawMsg) => {
    const matches = handlers.filter(
      (h) => h.filter === 'message' || (Array.isArray(h.filter) && h.filter.includes('message')),
    );
    const ctx = {
      message: rawMsg,
      chat: rawMsg.chat,
      from: rawMsg.from,
      api: bot.api,
      me: bot.botInfo,
      reply: (text, opts = {}) => bot.api.sendMessage(rawMsg.chat.id, text, {
        reply_parameters: { message_id: rawMsg.message_id, allow_sending_without_reply: true },
        ...opts,
      }),
    };
    await invokeHandlers(matches, ctx);
  };

  bot.dispatchEditedMessage = async (rawMsg) => {
    const matches = handlers.filter(
      (h) => h.filter === 'edited_message' || (Array.isArray(h.filter) && h.filter.includes('edited_message')),
    );
    const ctx = {
      editedMessage: rawMsg,
      chat: rawMsg.chat,
      from: rawMsg.from,
      api: bot.api,
      me: bot.botInfo,
    };
    await invokeHandlers(matches, ctx);
  };

  bot.dispatchCallback = async (query) => {
    const matches = handlers.filter(
      (h) => h.filter === 'callback_query:data'
        || h.filter === 'callback_query'
        || (Array.isArray(h.filter) && (h.filter.includes('callback_query:data') || h.filter.includes('callback_query'))),
    );
    const callbackQuery = query.callbackQuery || {
      id: query.id || `cb_${nextDefaultMsgId()}`,
      from: query.from,
      message: query.message,
      data: query.data,
    };
    const chat = query.chat || callbackQuery.message?.chat;
    const from = query.from || callbackQuery.from;
    const ctx = {
      chat,
      from,
      callbackQuery,
      api: bot.api,
      me: bot.botInfo,
      answerCallbackQuery: (payload = {}) => bot.api.answerCallbackQuery(callbackQuery.id, payload),
      editMessageText: (text, opts = {}) => bot.api.editMessageText(chat?.id, callbackQuery.message?.message_id, text, opts),
      editMessageReplyMarkup: (opts = {}) => bot.api.editMessageReplyMarkup(chat?.id, callbackQuery.message?.message_id, opts),
      ...query.ctxOverrides,
    };
    await invokeHandlers(matches, ctx);
  };

  return bot;
}

// --- Message & Update Builders ---

export function makeGroupMessage({
  chatId = -1001,
  userId = 100,
  messageId = nextDefaultMsgId(),
  text = '',
  name = 'User',
  username = undefined,
  threadId = undefined,
  replyToMessage = undefined,
  entities = undefined,
  chatType = 'supergroup',
  chatTitle = 'Test Group',
  date = Math.floor(Date.now() / 1000),
  ...extra
} = {}) {
  return {
    message_id: messageId,
    date,
    chat: { id: chatId, type: chatType, title: chatTitle },
    from: { id: userId, is_bot: false, first_name: name, ...(username ? { username } : {}) },
    text,
    ...(Number.isSafeInteger(threadId) && threadId > 0 ? { message_thread_id: threadId } : {}),
    ...(replyToMessage ? { reply_to_message: replyToMessage } : {}),
    ...(entities ? { entities } : {}),
    ...extra,
  };
}

export function makeEditedMessage(originalOrOpts = {}, textOrOverrides = undefined, extra = {}) {
  const isStringEdit = typeof textOrOverrides === 'string';
  const base = originalOrOpts?.chat && originalOrOpts?.message_id
    ? originalOrOpts
    : makeGroupMessage(originalOrOpts);
  const overrides = isStringEdit ? extra : (textOrOverrides || {});
  const nextText = isStringEdit ? textOrOverrides : (overrides.text ?? base.text);
  const editDate = overrides.edit_date ?? Math.floor(Date.now() / 1000);
  const { text: _ignoredText, edit_date: _ignoredEditDate, ...restOverrides } = overrides;
  return {
    ...base,
    ...restOverrides,
    text: nextText,
    edit_date: editDate,
  };
}

export function makeTopicMessage({
  chatId = -1001,
  threadId = 42,
  userId = 100,
  messageId = nextDefaultMsgId(),
  text = '',
  isTopicRootReply = false,
  ...extra
} = {}) {
  return makeGroupMessage({
    chatId,
    userId,
    messageId,
    text,
    threadId,
    is_topic_message: true,
    ...(isTopicRootReply
      ? { reply_to_message: { message_id: threadId, forum_topic_created: { name: `Topic ${threadId}` } } }
      : {}),
    ...extra,
  });
}

export function makePhotoMessage({
  chatId = -1001,
  userId = 100,
  messageId = nextDefaultMsgId(),
  caption = '',
  fileId = 'photo_file_1',
  fileUniqueId = 'photo_uniq_1',
  fileSize = 1024,
  width = 100,
  height = 100,
  chatType = 'supergroup',
  chatTitle = 'Test Group',
  name = 'User',
  username = undefined,
  entities = undefined,
  date = Math.floor(Date.now() / 1000),
  ...extra
} = {}) {
  const msg = {
    message_id: messageId,
    date,
    chat: { id: chatId, type: chatType, ...(chatType === 'private' ? {} : { title: chatTitle }) },
    from: { id: userId, is_bot: false, first_name: name, ...(username ? { username } : {}) },
    photo: [{ file_id: fileId, file_unique_id: fileUniqueId, file_size: fileSize, width, height }],
    ...(caption ? { caption } : {}),
    ...(entities ? { caption_entities: entities } : {}),
    ...extra,
  };
  return msg;
}

export function makeForwardedMessage({
  chatId = -1001,
  userId = 100,
  messageId = nextDefaultMsgId(),
  text = '',
  forwardOrigin = { type: 'user', date: Math.floor(Date.now() / 1000) },
  isAutomaticForward = false,
  ...extra
} = {}) {
  return makeGroupMessage({
    chatId,
    userId,
    messageId,
    text,
    forward_origin: forwardOrigin,
    ...(isAutomaticForward ? { is_automatic_forward: true } : {}),
    ...extra,
  });
}

export function makeAnonymousGroupAdminMessage({
  chatId = -1001,
  senderChatId = chatId,
  messageId = nextDefaultMsgId(),
  text = '',
  title = 'Test Group',
  isChannel = false,
  ...extra
} = {}) {
  const date = extra.date ?? Math.floor(Date.now() / 1000);
  const { date: _d, ...rest } = extra;
  return {
    message_id: messageId,
    date,
    chat: { id: chatId, type: 'supergroup', title },
    from: isChannel
      ? { id: 136817688, is_bot: true, first_name: 'Channel_Bot', username: 'Channel_Bot' }
      : { id: 1087968824, is_bot: true, first_name: 'GroupAnonymousBot', username: 'GroupAnonymousBot' },
    sender_chat: { id: senderChatId, type: isChannel ? 'channel' : 'supergroup', title },
    text,
    ...rest,
  };
}

export function makePrivateMessage({
  userId = 10,
  chatId = userId,
  messageId = nextDefaultMsgId(),
  text = '',
  name = 'Private User',
  username = undefined,
  date = Math.floor(Date.now() / 1000),
  ...extra
} = {}) {
  return {
    message_id: messageId,
    date,
    chat: { id: chatId, type: 'private' },
    from: { id: userId, is_bot: false, first_name: name, ...(username ? { username } : {}) },
    text,
    ...extra,
  };
}

export function makeCallbackQuery({
  chatId = -1001,
  userId = 10,
  messageId = 500,
  threadId = 0,
  data = '',
  chatType = chatId < 0 ? 'supergroup' : 'private',
  id = `cb_${nextDefaultMsgId()}`,
  text = 'Menu',
  username = undefined,
  name = 'User',
  ...extra
} = {}) {
  return {
    id,
    from: { id: userId, is_bot: false, first_name: name, ...(username ? { username } : {}) },
    chat: { id: chatId, type: chatType },
    message: {
      message_id: messageId,
      chat: { id: chatId, type: chatType },
      ...(threadId ? { message_thread_id: threadId } : {}),
      text,
    },
    data,
    ...extra,
  };
}

// --- Mock Worker Client ---

export function createMockWorkerClient(options = {}) {
  const ocrCalls = [];
  const piToolCalls = [];
  const createdSessions = [];
  const closedSessions = [];
  const visionCalls = [];
  const readFileCalls = [];

  const files = new Map();
  if (options.initialFiles) {
    const entries = options.initialFiles instanceof Map
      ? options.initialFiles.entries()
      : Object.entries(options.initialFiles);
    for (const [p, content] of entries) {
      files.set(p.replace(/^\/workspace\/?/, ''), Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8'));
    }
  }

  let nextSessionNum = 0;
  const workspaceRoot = options.workspaceRoot ? resolve(options.workspaceRoot) : null;

  const normalizeSandboxPath = (p) => String(p || '.').replace(/^\/workspace\/?/, '').replace(/^\/+/, '');

  const resolveDiskPath = (p) => {
    const rel = normalizeSandboxPath(p);
    const full = resolve(workspaceRoot, rel);
    if (full !== workspaceRoot && !full.startsWith(`${workspaceRoot}/`)) {
      throw new Error(`Path escapes workspaceRoot: ${p}`);
    }
    return full;
  };

  const readVirtualOrDisk = (filePath) => {
    if (workspaceRoot) {
      const full = resolveDiskPath(filePath);
      if (!existsSync(full)) throw new Error(`File not found: ${filePath}`);
      return readFileSync(full);
    }
    const key = normalizeSandboxPath(filePath);
    if (!files.has(key)) throw new Error(`File not found: ${filePath}`);
    return files.get(key);
  };

  const writeVirtualOrDisk = (filePath, contentBuf) => {
    if (workspaceRoot) {
      const full = resolveDiskPath(filePath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, contentBuf);
      return;
    }
    files.set(normalizeSandboxPath(filePath), contentBuf);
  };

  return {
    ocrCalls,
    piToolCalls,
    createdSessions,
    closedSessions,
    visionCalls,
    readFileCalls,
    files,
    async createPiSession(allowed, sessionIdOrOptions, maybeOptions) {
      const sessionId = typeof sessionIdOrOptions === 'string'
        ? sessionIdOrOptions
        : (sessionIdOrOptions?.sessionId || `mock-pi-session-${++nextSessionNum}`);
      const privileged = typeof sessionIdOrOptions === 'string'
        ? Boolean(maybeOptions?.privileged)
        : Boolean(sessionIdOrOptions?.privileged);
      createdSessions.push({ allowed: [...(allowed || [])], sessionId, privileged });
      return { id: sessionId, tools: [...(allowed || [])], reused: false };
    },
    async executePiTool(id, name, args, signal) {
      signal?.throwIfAborted?.();
      piToolCalls.push({ id, name, args });
      if (typeof options.onExecutePiTool === 'function') {
        return options.onExecutePiTool({ id, name, args, signal, files, workspaceRoot });
      }
      if (name === 'write') {
        const buf = Buffer.from(String(args?.content ?? ''), 'utf8');
        writeVirtualOrDisk(args.path, buf);
        return { content: [{ type: 'text', text: `Wrote ${buf.length} bytes to ${args.path}` }], details: {} };
      }
      if (name === 'read') {
        const text = readVirtualOrDisk(args.path).toString('utf8');
        return { content: [{ type: 'text', text }], details: {} };
      }
      if (name === 'edit') {
        let text = readVirtualOrDisk(args.path).toString('utf8');
        for (const edit of args?.edits || []) {
          if (!text.includes(edit.oldText)) {
            throw new Error(`oldText not found in ${args.path}`);
          }
          text = text.replace(edit.oldText, edit.newText);
        }
        writeVirtualOrDisk(args.path, Buffer.from(text, 'utf8'));
        return { content: [{ type: 'text', text: `Edited ${args.path}` }], details: {} };
      }
      if (name === 'ls') {
        const keys = [...files.keys()];
        return { content: [{ type: 'text', text: keys.join('\n') || '(empty)' }], details: {} };
      }
      if (name === 'find') {
        const keys = [...files.keys()];
        return { content: [{ type: 'text', text: keys.join('\n') || '(none)' }], details: {} };
      }
      if (name === 'grep') {
        const pattern = String(args?.pattern || '');
        const matches = [];
        for (const [k, buf] of files.entries()) {
          const txt = buf.toString('utf8');
          if (txt.includes(pattern)) matches.push(`${k}: matched`);
        }
        return { content: [{ type: 'text', text: matches.join('\n') || '(no matches)' }], details: {} };
      }
      if (name === 'bash') {
        const output = typeof options.onBash === 'function'
          ? await options.onBash(args, signal)
          : `executed: ${args?.command || ''}`;
        return { content: [{ type: 'text', text: String(output) }], details: {} };
      }
      return { content: [{ type: 'text', text: `${name} ok` }], details: {} };
    },
    async readPiFile(id, filePath, signal) {
      signal?.throwIfAborted?.();
      readFileCalls.push({ id, path: filePath });
      if (typeof options.onReadPiFile === 'function') {
        return options.onReadPiFile({ id, path: filePath, signal, files, workspaceRoot });
      }
      const buf = readVirtualOrDisk(filePath);
      return {
        contentBase64: buf.toString('base64'),
        filename: basename(filePath),
        size: buf.length,
      };
    },
    async closePiSession(id) {
      closedSessions.push(id);
      return { closed: true };
    },
    async ocr(buffer, signal) {
      signal?.throwIfAborted?.();
      ocrCalls.push({ size: buffer?.length || 0, buffer });
      if (typeof options.onOcr === 'function') {
        return options.onOcr(buffer, signal);
      }
      return options.ocrResult ?? { text: '', confidence: 0 };
    },
    async prepareVision(imageBuffer, optionsOrMime = {}) {
      const signal = typeof optionsOrMime === 'object' && optionsOrMime ? optionsOrMime.signal : undefined;
      signal?.throwIfAborted?.();
      const mimeType = typeof optionsOrMime === 'string'
        ? optionsOrMime
        : (typeof optionsOrMime?.mimeType === 'string' ? optionsOrMime.mimeType : '');
      visionCalls.push({ size: imageBuffer?.length || 0, mimeType });
      if (typeof options.onPrepareVision === 'function') {
        return options.onPrepareVision(imageBuffer, optionsOrMime);
      }
      return prepareVisionImage(imageBuffer, mimeType);
    },
  };
}

// --- Dual-Bot Harness ---

async function tryLoadNotesDbOptional() {
  try {
    return await loadNotesDbModule();
  } catch {
    return null;
  }
}

async function tryLoadMainAppOptional() {
  try {
    return await loadMainAppModule();
  } catch {
    return null;
  }
}

async function assembleBotInstance({
  mode,
  env,
  bot,
  worker,
  workspace,
  mainMod,
}) {
  const config = loadConfig(env);
  if (!config.BOT_MODE) config.BOT_MODE = mode;
  if (!config.CHAT_DATABASE_DIR && env.CHAT_DATABASE_DIR) config.CHAT_DATABASE_DIR = env.CHAT_DATABASE_DIR;
  if (!config.UNIVERSAL_DATABASE_PATH && env.UNIVERSAL_DATABASE_PATH) config.UNIVERSAL_DATABASE_PATH = env.UNIVERSAL_DATABASE_PATH;
  if (!config.UNIVERSAL_INSTRUCTIONS_DIR && env.UNIVERSAL_INSTRUCTIONS_DIR) config.UNIVERSAL_INSTRUCTIONS_DIR = env.UNIVERSAL_INSTRUCTIONS_DIR;

  if (mainMod && typeof mainMod.createBotApp === 'function') {
    const app = await mainMod.createBotApp(config, { bot, worker });
    return {
      mode,
      app,
      config: app.config || config,
      bot: app.bot || bot,
      controller: app.controller,
      agent: app.agent,
      database: app.database || null,
      notesDb: app.notesDb || null,
      context: app.context || app.controller?.context || null,
      moderation: app.moderation || null,
      detector: app.detector || null,
      reports: app.reports || null,
      async stop() {
        if (typeof app.stop === 'function') {
          await app.stop();
        } else {
          await app.controller?.stop?.();
          await app.notesDb?.close?.();
          app.database?.close?.();
        }
      },
    };
  }

  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const notesMod = await tryLoadNotesDbOptional();
  const notesDb = notesMod
    ? new notesMod.NotesDatabase({
      chatDbDir: config.CHAT_DATABASE_DIR || workspace.chatsDir,
      universalDbPath: config.UNIVERSAL_DATABASE_PATH || workspace.universalDbPath,
      legacyDbPath: config.DATABASE_PATH || workspace.legacyDbPath,
      ownerIds: config.ownerIds,
      staffIds: config.staffIds,
    })
    : null;

  const isUniversal = mode === 'universal';
  const prompt = buildPrompt(config, { mode });
  loadToolInstructions(config, { mode });
  const context = new ChatContext({
    maxChats: config.MAX_TRACKED_CHATS,
    maxMessages: config.MAX_MESSAGES_PER_CHAT,
    maxTotalMessages: config.MAX_TOTAL_CONTEXT_MESSAGES,
    retentionMs: config.CONTEXT_RETENTION_MS,
  });

  const database = isUniversal
    ? notesDb
    : new AdminDatabase(config.DATABASE_PATH, config.ownerIds, config.staffIds);
  const detector = isUniversal
    ? null
    : new SituationDetector({
      threshold: config.TRIGGER_THRESHOLD,
      cooldownMs: config.TRIGGER_COOLDOWN_MS,
      windowMs: config.TRIGGER_WINDOW_MS,
      retentionMs: config.TRIGGER_RETENTION_MS,
      maxUsers: config.MAX_TRACKED_USERS,
      rules: config.triggerRules,
      ocrUrgentMinConfidence: config.OCR_URGENT_MIN_CONFIDENCE,
      repeatMinMessages: config.SPAM_REPEAT_MESSAGES,
      ladderMinMessages: config.SPAM_LADDER_MESSAGES,
      voiceSequenceMinMessages: config.VOICE_SEQUENCE_MESSAGES,
      rateWindowMs: config.FLOOD_RATE_WINDOW_MS,
      rateMinMessages: config.FLOOD_RATE_MIN_MESSAGES,
      volumeWindowMs: config.VOLUME_WINDOW_MS,
      volumeMinMessages: config.VOLUME_MIN_MESSAGES,
      volumeMinWords: config.VOLUME_MIN_WORDS,
    });
  const reports = isUniversal ? null : new BotReportManager({ config, database, api: bot.api, logger });
  const moderation = isUniversal ? null : new Moderation({ config, api: bot.api, database, reports });

  const agent = new HarnessAgent({
    config,
    prompt,
    context,
    moderation,
    worker,
    database,
    notesDb,
    reports,
    api: bot.api,
    logger,
  });

  const controllerDetector = isUniversal
    ? { observe: () => ({ shouldInvoke: false, urgent: false }), snapshot: () => null }
    : detector;

  const controller = new TelegramController({
    bot,
    config,
    detector: controllerDetector,
    context,
    agent,
    moderation,
    database,
    notesDb,
    worker,
    linkSafety: null,
    modelManager: null,
    healthMonitor: null,
    reports,
    logger,
  });
  controller.install();
  await bot.init();

  return {
    mode,
    app: null,
    config,
    bot,
    controller,
    agent,
    database,
    notesDb,
    context,
    moderation,
    detector,
    reports,
    async stop() {
      if (bot.isRunning()) await bot.stop();
      await controller.stop();
      await notesDb?.close?.();
      if (database && database !== notesDb && typeof database.close === 'function') {
        database.close();
      }
    },
  };
}

export async function createDualBotHarness(workspace, options = {}) {
  const ownsMockLlm = !options.mockLlm && !options.llmBaseUrl;
  const mockLlm = options.mockLlm || (ownsMockLlm ? await createMockLlmServer(options.llmHandler) : null);
  const llmBaseUrl = options.llmBaseUrl || mockLlm?.baseUrl || 'http://127.0.0.1:1/v1';
  const worker = options.worker || createMockWorkerClient(options.workerOptions);
  const mainMod = options.preferCreateBotApp === false ? null : await tryLoadMainAppOptional();

  const sharedOverrides = {
    LLM_BASE_URL: llmBaseUrl,
    ...(options.sharedEnv || {}),
  };

  const modEnv = buildBaseEnv(workspace, {
    ...sharedOverrides,
    BOT_MODE: 'moderator',
    ...(options.moderatorEnv || {}),
  });

  const uniEnv = buildBaseEnv(workspace, {
    ...sharedOverrides,
    BOT_MODE: 'universal',
    ...(options.universalEnv || {}),
  });

  const parseIdList = (raw) => String(raw || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
  const modBot = createMockTelegramBot({
    id: 999001,
    username: 'tali_mod_test_bot',
    firstName: 'tali',
    adminIds: parseIdList(modEnv.ADMIN_IDS),
    ownerIds: parseIdList(modEnv.OWNER_IDS),
    apiOverrides: options.moderatorApiOverrides,
  });

  const uniBot = createMockTelegramBot({
    id: 999002,
    username: 'tali_uni_test_bot',
    firstName: 'tali',
    adminIds: parseIdList(uniEnv.ADMIN_IDS),
    ownerIds: parseIdList(uniEnv.OWNER_IDS),
    apiOverrides: options.universalApiOverrides,
  });

  const moderator = await assembleBotInstance({
    mode: 'moderator',
    env: modEnv,
    bot: modBot,
    worker,
    workspace,
    mainMod,
  });

  const universal = await assembleBotInstance({
    mode: 'universal',
    env: uniEnv,
    bot: uniBot,
    worker,
    workspace,
    mainMod,
  });

  const drainController = async (controller) => {
    while (controller?.tasks?.size) {
      await Promise.allSettled([...controller.tasks]);
    }
  };

  const drain = async () => {
    await Promise.all([
      drainController(moderator.controller),
      drainController(universal.controller),
    ]);
  };

  const sendToModerator = async (rawMsg, { drain: shouldDrain = true } = {}) => {
    if (rawMsg?.edit_date) await moderator.bot.dispatchEditedMessage(rawMsg);
    else await moderator.bot.dispatchMessage(rawMsg);
    if (shouldDrain) await drainController(moderator.controller);
  };

  const sendToUniversal = async (rawMsg, { drain: shouldDrain = true } = {}) => {
    if (rawMsg?.edit_date) await universal.bot.dispatchEditedMessage(rawMsg);
    else await universal.bot.dispatchMessage(rawMsg);
    if (shouldDrain) await drainController(universal.controller);
  };

  const sendCallbackToModerator = async (query, { drain: shouldDrain = true } = {}) => {
    await moderator.bot.dispatchCallback(query);
    if (shouldDrain) await drainController(moderator.controller);
  };

  const sendCallbackToUniversal = async (query, { drain: shouldDrain = true } = {}) => {
    await universal.bot.dispatchCallback(query);
    if (shouldDrain) await drainController(universal.controller);
  };

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await Promise.allSettled([
      moderator.stop(),
      universal.stop(),
    ]);
    if (ownsMockLlm && mockLlm) {
      await mockLlm.close();
    }
  };

  workspace?.registerCleanup?.(stop);

  return {
    moderator,
    universal,
    mockLlm,
    worker,
    sendToModerator,
    sendToUniversal,
    sendCallbackToModerator,
    sendCallbackToUniversal,
    drain,
    stop,
  };
}

// --- Telegram Image Fetch Stub ---

export function installTelegramImageFetchStub(imageBuffer, mime = 'image/png') {
  const originalFetch = globalThis.fetch;
  const buf = Buffer.isBuffer(imageBuffer) ? imageBuffer : Buffer.from(imageBuffer);
  const calls = [];
  let restored = false;

  globalThis.fetch = async (url, opts) => {
    const urlStr = String(url);
    if (urlStr.includes('api.telegram.org/file/bot')) {
      calls.push({ url: urlStr, opts });
      return new Response(buf, {
        status: 200,
        headers: {
          'content-type': mime,
          'content-length': String(buf.length),
        },
      });
    }
    return originalFetch(url, opts);
  };

  const restore = () => {
    if (restored) return;
    restored = true;
    globalThis.fetch = originalFetch;
  };
  restore.calls = calls;
  return restore;
}
