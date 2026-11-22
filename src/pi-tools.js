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

export async function createPiTools({ worker, instructions, allowed, sessionId, lazy = false, onSessionCreated = null }) {
  if (!allowed?.length) return null;
  const requested = [...new Set(allowed)].filter((name) => Object.hasOwn(factories, name));
  if (!requested.length) return null;

  let activeSessionId = null;
  let reused = false;
  let grantedTools = null;
  let initPromise = null;
  let closed = false;

  const ensureSession = async () => {
    if (closed) throw new Error('Pi session is closed');
    if (activeSessionId && grantedTools) return { id: activeSessionId, tools: grantedTools, reused };
    if (!initPromise) {
      initPromise = (async () => {
        const session = sessionId
          ? await worker.createPiSession(requested, sessionId)
          : await worker.createPiSession(requested);
        if (!session || typeof session.id !== 'string' || !Array.isArray(session.tools)
          || session.tools.some((name) => !requested.includes(name) || !Object.hasOwn(factories, name))) {
          if (session?.id) await worker.closePiSession(session.id).catch(() => {});
          throw new Error('Worker returned invalid Pi session capabilities');
        }
        activeSessionId = session.id;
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
      execute: async (_id, args, signal) => {
        const session = await ensureSession();
        if (!session.tools.has(name)) {
          throw new Error(`Pi tool is not allowed: ${name}`);
        }
        return worker.executePiTool(session.id, name, args, signal);
      },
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
      const session = await ensureSession();
      return worker.readPiFile(session.id, path, signal);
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
