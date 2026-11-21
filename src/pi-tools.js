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

export async function createPiTools({ worker, instructions, allowed, sessionId }) {
  if (!allowed?.length) return null;
  const session = sessionId
    ? await worker.createPiSession(allowed, sessionId)
    : await worker.createPiSession(allowed);
  if (!session || typeof session.id !== 'string' || !Array.isArray(session.tools)
    || session.tools.some((name) => !allowed.includes(name) || !Object.hasOwn(factories, name))) {
    if (session?.id) await worker.closePiSession(session.id).catch(() => {});
    throw new Error('Worker returned invalid Pi session capabilities');
  }
  let closed = false;
  const tools = session.tools.map((name) => {
    const base = factories[name]('/workspace');
    const entry = instructions[name];
    const properties = Object.fromEntries(Object.entries(base.parameters.properties).map(([key, schema]) => [key, {
      ...schema, description: entry.parameters[key],
    }]));
    return {
      ...base, label: entry.label, description: entry.description,
      parameters: { ...base.parameters, properties },
      execute: async (_id, args, signal) => worker.executePiTool(session.id, name, args, signal),
    };
  });
  return {
    sessionId: session.id,
    reused: Boolean(session.reused),
    tools,
    readFile: async (path, signal) => {
      if (typeof worker.readPiFile !== 'function') {
        throw new Error('Worker does not support reading sandbox files');
      }
      return worker.readPiFile(session.id, path, signal);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await worker.closePiSession(session.id);
    },
  };
}
