import { chmod, chown, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { runPiTool } from './pi-tool-process.js';
import { killJobProcesses } from './job-processes.js';
import { inside, secureReadFile } from './safe-files.js';

export const PI_TOOL_NAMES = Object.freeze(['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']);
const FIRST_SESSION_UID = 20000;
const LAST_SESSION_UID = 60000;
const reservedUids = new Set();

function validIdentity(uid, gid) {
  return Number.isSafeInteger(uid) && Number.isSafeInteger(gid)
    && uid >= FIRST_SESSION_UID && uid <= LAST_SESSION_UID && gid === uid;
}

export class PiSession {
  constructor({ id, root, containerRoot, allowed, uid, gid, defaultTimeoutMs, maxTimeoutMs, maxFileBytes,
    privileged = false, sharedUidForTests, toolRunner, processCleaner }) {
    Object.assign(this, { id, root, containerRoot, uid, gid, defaultTimeoutMs, maxTimeoutMs, maxFileBytes,
      privileged: Boolean(privileged), sharedUidForTests, toolRunner, processCleaner });
    this.allowed = new Set(allowed);
    this.closed = false;
    this.tainted = false;
    this.active = null;
    this.closePromise = null;
    this.lastUsed = Date.now();
  }

  static async create({ root = '/workspace', allowed, uid, gid,
    defaultTimeoutMs = 8000, maxTimeoutMs = 15000, maxFileBytes = 1024 * 1024,
    privileged = false,
    allowSharedUidForTests = false, toolRunner = runPiTool, processCleaner = killJobProcesses } = {}) {
    if (!Array.isArray(allowed) || allowed.length === 0 || allowed.length > PI_TOOL_NAMES.length
      || new Set(allowed).size !== allowed.length || allowed.some((name) => !PI_TOOL_NAMES.includes(name))) {
      throw new Error('Invalid Pi tool allowlist');
    }
    if (![defaultTimeoutMs, maxTimeoutMs, maxFileBytes].every((value) => Number.isSafeInteger(value) && value > 0)
      || maxTimeoutMs > 15000 || defaultTimeoutMs > maxTimeoutMs) throw new Error('Invalid Pi session limits');

    const sharedUidForTests = allowSharedUidForTests === true;
    if (sharedUidForTests) {
      if (process.env.NODE_ENV === 'production' || process.getuid() === 0
        || uid !== process.getuid() || gid !== process.getgid()) {
        throw new Error('Shared UID mode is restricted to explicit non-root tests');
      }
    } else {
      if (process.getuid() !== 0) throw new Error('Production Pi sessions require root to allocate unique UIDs');
      if (!validIdentity(uid, gid)) throw new Error('Production Pi sessions require a unique non-root UID/GID pair');
      if (toolRunner !== runPiTool || processCleaner !== killJobProcesses) {
        throw new Error('Worker dependency overrides are restricted to explicit non-root tests');
      }
      if (reservedUids.has(uid)) throw new Error('Pi session UID is already in use');
      reservedUids.add(uid);
    }

    let containerRoot;
    try {
      containerRoot = await mkdtemp(join(root, 'pi-session-'));
      // Root-owned 0711 prevents the session UID from renaming/replacing its work root.
      await chmod(containerRoot, 0o711);
      const directory = join(containerRoot, 'work');
      await mkdir(directory, { mode: 0o700 });
      if (!sharedUidForTests) await chown(directory, uid, gid);
      return new PiSession({ id: randomUUID(), root: directory, containerRoot, allowed, uid, gid,
        defaultTimeoutMs, maxTimeoutMs, maxFileBytes, privileged: Boolean(privileged),
        sharedUidForTests, toolRunner, processCleaner });
    } catch (error) {
      if (containerRoot) await rm(containerRoot, { recursive: true, force: true }).catch(() => {});
      if (!sharedUidForTests) reservedUids.delete(uid);
      throw error;
    }
  }

  async execute(name, args, signal) {
    if (this.closed) throw new Error('Pi session is closed');
    if (!this.allowed.has(name)) throw new Error(`Pi tool is not allowed: ${name}`);
    if (this.active) throw new Error('Pi session is busy');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid tool arguments');
    this.lastUsed = Date.now();
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let timeoutMs = this.defaultTimeoutMs;
    if (name === 'bash' && args.timeout !== undefined) {
      const requested = Number(args.timeout) * 1000;
      if (!Number.isFinite(requested) || requested <= 0) throw new Error('Invalid bash timeout');
      timeoutMs = Math.min(requested, this.maxTimeoutMs);
    } else if (name === 'bash') timeoutMs = this.maxTimeoutMs;
    const active = { controller, promise: null };
    this.active = active;
    active.promise = this.toolRunner({
      root: this.root, uid: this.uid, gid: this.gid, name, args,
      options: {
        root: this.root, maxFileBytes: this.maxFileBytes,
        defaultTimeoutMs: this.defaultTimeoutMs, maxTimeoutMs: this.maxTimeoutMs,
      },
      timeoutMs: timeoutMs + 500, signal: combined, sharedUidForTests: this.sharedUidForTests,
    });
    try { return await active.promise; }
    catch (error) {
      if (error?.code === 'SANDBOX_CLEANUP_FAILED') {
        this.closed = true;
        this.tainted = true;
      }
      throw error;
    } finally {
      if (this.active === active) this.active = null;
      this.lastUsed = Date.now();
    }
  }

  async readFile(path) {
    if (this.closed) throw new Error('Pi session is closed');
    if (this.active) throw new Error('Pi session is busy');
    if (typeof path !== 'string' || !path.trim()) throw new Error('Invalid sandbox file path');
    this.lastUsed = Date.now();
    const target = inside(this.root, path);
    const data = await secureReadFile(this.root, path, this.maxFileBytes);
    this.lastUsed = Date.now();
    return {
      filename: basename(target) || 'file',
      size: data.length,
      contentBase64: data.toString('base64'),
    };
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const closing = (async () => {
      const active = this.active;
      active?.controller.abort();
      if (active) await active.promise.catch(() => {});
      let cleaned;
      try {
        cleaned = await this.processCleaner({
          uid: this.uid, rootPid: 0, sharedUidForTests: this.sharedUidForTests,
        });
      } catch (error) {
        this.tainted = true;
        throw error;
      }
      if (!cleaned) {
        this.tainted = true;
        throw new Error('Refusing to release a Pi session UID while its processes remain');
      }
      await rm(this.containerRoot, { recursive: true, force: true });
      // A termination/cleanup failure permanently quarantines the identity until worker restart.
      if (!this.sharedUidForTests && !this.tainted) reservedUids.delete(this.uid);
    })();
    this.closePromise = closing;
    closing.catch(() => { if (this.closePromise === closing) this.closePromise = null; });
    return closing;
  }
}

export class PiSessionManager {
  constructor(options = {}) {
    this.options = options;
    this.sessions = new Map();
    this.maxSessions = options.maxSessions ?? 4;
    this.idleMs = options.idleMs ?? 120000;
    if (!Number.isSafeInteger(this.maxSessions) || this.maxSessions < 1 || this.maxSessions > 16
      || !Number.isSafeInteger(this.idleMs) || this.idleMs < 1000) throw new Error('Invalid Pi session manager limits');
    this.serverAllowed = new Set(options.serverAllowed || PI_TOOL_NAMES);
    this.nextUid = FIRST_SESSION_UID;
    this.timer = setInterval(() => { this.prune().catch(() => {}); }, Math.min(this.idleMs, 30000));
    this.timer.unref();
  }

  allocateUid() {
    for (let attempts = 0; attempts <= LAST_SESSION_UID - FIRST_SESSION_UID; attempts++) {
      const uid = this.nextUid++;
      if (this.nextUid > LAST_SESSION_UID) this.nextUid = FIRST_SESSION_UID;
      if (!reservedUids.has(uid)) return uid;
    }
    throw new Error('No unique Pi session UID is available');
  }

  async create(allowed, sessionIdOrOptions, maybeOptions) {
    await this.prune();
    if (!Array.isArray(allowed)) throw new Error('Invalid Pi tool allowlist');
    let sessionId = null;
    let privileged = false;
    if (typeof sessionIdOrOptions === 'string') {
      sessionId = sessionIdOrOptions;
      privileged = Boolean(maybeOptions?.privileged);
    } else if (sessionIdOrOptions && typeof sessionIdOrOptions === 'object') {
      sessionId = typeof sessionIdOrOptions.sessionId === 'string' ? sessionIdOrOptions.sessionId : null;
      privileged = Boolean(sessionIdOrOptions.privileged);
    }

    const selected = [...new Set(allowed)].filter((name) => this.serverAllowed.has(name));
    if (sessionId) {
      const existing = this.sessions.get(sessionId);
      if (existing && !existing.closed && !existing.tainted
        && existing.allowed.size === selected.length
        && selected.every((name) => existing.allowed.has(name))) {
        if (privileged) existing.privileged = true;
        existing.lastUsed = Date.now();
        return { id: existing.id, tools: [...existing.allowed], reused: true };
      }
    }
    if (this.sessions.size >= this.maxSessions) {
      const idle = [...this.sessions.values()].filter((s) => !s.active);
      const oldestNonPrivileged = idle.filter((s) => !s.privileged).sort((a, b) => a.lastUsed - b.lastUsed)[0];
      const oldestPrivileged = privileged
        ? idle.filter((s) => s.privileged).sort((a, b) => a.lastUsed - b.lastUsed)[0]
        : null;
      const victim = oldestNonPrivileged || oldestPrivileged;
      if (victim) await this.close(victim.id);
    }
    if (this.sessions.size >= this.maxSessions) {
      const error = new Error('Pi session limit reached');
      error.status = 429;
      error.code = 'PI_SESSION_BUSY';
      throw error;
    }
    const shared = this.options.allowSharedUidForTests === true;
    const uid = shared ? process.getuid() : this.allocateUid();
    const gid = shared ? process.getgid() : uid;
    const session = await PiSession.create({ ...this.options, allowed: selected, uid, gid, privileged });
    this.sessions.set(session.id, session);
    return { id: session.id, tools: [...session.allowed], reused: false };
  }

  get(id) {
    const session = this.sessions.get(id);
    if (!session || session.closed) throw new Error('Unknown or expired Pi session');
    return session;
  }

  async close(id) {
    const session = this.sessions.get(id);
    if (!session) return;
    try {
      await session.close();
    } finally {
      // Always detach closed/tainted sessions so a quarantined UID cannot permanently block maxSessions or prune().
      if (this.sessions.get(id) === session) this.sessions.delete(id);
    }
  }

  async prune() {
    const expired = [...this.sessions.values()].filter((session) =>
      (session.closed || session.tainted || Date.now() - session.lastUsed > this.idleMs) && !session.active);
    await Promise.allSettled(expired.map((session) => this.close(session.id)));
  }

  async closeAll() {
    clearInterval(this.timer);
    await Promise.allSettled([...this.sessions.keys()].map((id) => this.close(id)));
  }
}
