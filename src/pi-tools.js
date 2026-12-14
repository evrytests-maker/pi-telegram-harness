import {
  createReadTool, createWriteTool, createEditTool, createBashTool,
  createGrepTool, createFindTool, createLsTool,
} from '@earendil-works/pi-coding-agent';

export const PI_TOOL_NAMES = Object.freeze(['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']);
const factories = {
  read: createReadTool, write: createWriteTool, edit: createEditTool, bash: createBashTool,
  grep: createGrepTool, find: createFindTool, ls: createLsTool,
};

// Both roles receive the same isolated task capabilities. The only additional
// agent capability for configured administrators is the separate database tool.
export function allowedPiTools(config) {
  return config.SANDBOX_ENABLED ? [...(config.PI_WORKER_TOOLS || PI_TOOL_NAMES)] : [];
}

const EXPIRED_SESSION_RE = /unknown or expired pi session/i;

export async function createPiTools({
  worker,
  instructions,
  allowed,
  sessionId,
  privileged = false,
  lazy = false,
  onSessionCreated = null,
}) {
  if (!allowed?.length) return null;
  const requested = [...new Set(allowed)].filter((name) => Object.hasOwn(factories, name));
  if (!requested.length) return null;

  let requestedSessionId = sessionId || null;
  let activeSessionId = null;
  let reused = false;
  let grantedTools = null;
  let initPromise = null;
  let closed = false;

  const resetCachedSession = () => {
    requestedSessionId = null;
    activeSessionId = null;
    reused = false;
    grantedTools = null;
    initPromise = null;
  };

  const ensureSession = async () => {
    if (closed) throw new Error('Pi session is closed');
    if (activeSessionId && grantedTools) return { id: activeSessionId, tools: grantedTools, reused };
    if (!initPromise) {
      initPromise = (async () => {
        const createOpts = {
          ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
          privileged: Boolean(privileged),
        };
        const session = await worker.createPiSession(requested, createOpts);
        if (closed) {
          if (session?.id) await worker.closePiSession(session.id).catch(() => {});
          throw new Error('Pi session is closed');
        }
        if (!session || typeof session.id !== 'string' || !Array.isArray(session.tools)
          || session.tools.some((name) => !requested.includes(name) || !Object.hasOwn(factories, name))) {
          if (session?.id) await worker.closePiSession(session.id).catch(() => {});
          throw new Error('Worker returned invalid Pi session capabilities');
        }
        activeSessionId = session.id;
        requestedSessionId = session.id;
        reused = Boolean(session.reused);
        grantedTools = new Set(session.tools);
        onSessionCreated?.(session.id, reused);
        return { id: activeSessionId, tools: grantedTools, reused };
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  };

  const runWithSessionRetry = async (fn) => {
    let retried = false;
    while (true) {
      const session = await ensureSession();
      try {
        return await fn(session);
      } catch (err) {
        if (!retried && !closed && EXPIRED_SESSION_RE.test(String(err?.message || err))) {
          retried = true;
          resetCachedSession();
          continue;
        }
        throw err;
      }
    }
  };

  if (!lazy) {
    await ensureSession();
  }

  const toolNames = lazy ? requested : [...grantedTools];
  const tools = toolNames.map((name) => {
    const base = factories[name]('/workspace');
    const entry = instructions[name];
    const properties = Object.fromEntries(Object.entries(base.parameters.properties).map(([key, schema]) => [key, {
      ...schema, description: entry.parameters[key],
    }]));
    return {
      ...base, label: entry.label, description: entry.description,
      parameters: { ...base.parameters, properties },
      execute: async (_id, args, signal) => runWithSessionRetry(async (session) => {
        if (!session.tools.has(name)) {
          throw new Error(`Pi tool is not allowed: ${name}`);
        }
        return worker.executePiTool(session.id, name, args, signal);
      }),
    };
  });

  return {
    get sessionId() { return activeSessionId; },
    get reused() { return reused; },
    tools,
    readFile: async (path, signal) => {
      if (typeof worker.readPiFile !== 'function') {
        throw new Error('Worker does not support reading sandbox files');
      }
      return runWithSessionRetry((session) => worker.readPiFile(session.id, path, signal));
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (activeSessionId) {
        await worker.closePiSession(activeSessionId);
      }
    },
  };
}
