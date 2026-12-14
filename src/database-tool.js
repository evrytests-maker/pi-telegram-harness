import { defineTool, loadToolInstructions } from './tool-instructions.js';
import { matchesQueryTokens } from './notes-db.js';

const FALLBACK_TOOL_ENTRY = {
  label: 'База заметок',
  description: 'Поиск, чтение и управление заметками чата и универсальной базы.',
  parameters: {
    action: 'Операция с базой заметок: search, read, list, add, update или delete.',
    scope: 'Область поиска или записи: chat (база текущего чата), universal (общая универсальная база) или both (обе базы для чтения/поиска).',
    query: 'Поисковый запрос по тексту заметок (для action=search).',
    noteId: 'Числовой ID заметки (для action=read, update, delete).',
    text: 'Текст заметки длиной от 1 до 4000 символов (для action=add, update).',
    limit: 'Максимальное количество заметок в выдаче (от 1 до 50).',
  },
};

const FALLBACK_CHAT_MEMORY_ENTRY = {
  label: 'Память чата и участников',
  description: 'Поиск, чтение, сохранение, обновление и удаление фактов о чате и участниках (автономная память бота).',
  parameters: {
    action: 'Операция с памятью: search, list, remember, update или forget.',
    scope: 'Область памяти: chat (текущий чат), universal (общая межчатовая память об участниках) или both (обе базы для search/list).',
    userId: 'Числовой Telegram userId участника, к которому относится факт.',
    username: 'Telegram username участника (с @ или без).',
    displayName: 'Отображаемое имя участника.',
    category: 'Категория факта (например: fact, preference, role, context). По умолчанию fact.',
    query: 'Поисковый запрос по тексту памяти (для action=search или forget).',
    memoryId: 'Числовой ID записи памяти (для action=update или forget).',
    text: 'Текст факта или заметки памяти длиной от 1 до 4000 символов (для action=remember, update).',
    limit: 'Максимальное количество записей в выдаче (от 1 до 50).',
  },
};

function isNotesDbLike(obj) {
  return Boolean(obj && typeof obj === 'object'
    && typeof obj.search === 'function'
    && typeof obj.list === 'function'
    && typeof obj.read === 'function'
    && typeof obj.add === 'function'
    && typeof obj.authorize === 'function');
}

function isAdminDbLike(obj) {
  return Boolean(obj && typeof obj === 'object'
    && (typeof obj.remember === 'function' || typeof obj.notes === 'function' || typeof obj.enabled === 'function'));
}

function isSingleOptionsArg(arg) {
  return Boolean(arg && typeof arg === 'object' && !arg.admin_database && !arg.chat_memory
    && ('notesDb' in arg || 'database' in arg || 'run' in arg || 'chatId' in arg
      || 'actorId' in arg || 'message' in arg || 'botMode' in arg || 'instructions' in arg));
}

function normalizeCreateArgs(arg1, arg2, arg3, arg4) {
  if (arg2 === undefined && arg3 === undefined && arg4 === undefined && isSingleOptionsArg(arg1)) {
    return arg1;
  }
  const baseOpts = (arg2 && typeof arg2 === 'object' && !isNotesDbLike(arg2) && !isAdminDbLike(arg2)) ? arg2 : {};
  const dbArg = (isNotesDbLike(arg2) || isAdminDbLike(arg2)) ? arg2 : null;
  const extraOpts = (arg4 && typeof arg4 === 'object') ? arg4 : {};
  const opts = {
    ...baseOpts,
    ...extraOpts,
    instructions: arg1 ?? baseOpts.instructions ?? extraOpts.instructions,
    run: baseOpts.run ?? arg3 ?? extraOpts.run,
  };
  if (dbArg) {
    if (isNotesDbLike(dbArg)) opts.notesDb = opts.notesDb || dbArg;
    else opts.database = opts.database || dbArg;
  }
  return opts;
}

function clampLimit(limit, fallback = 20) {
  if (limit === undefined || limit === null) return fallback;
  const parsed = Number(limit);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(Math.trunc(parsed), 50));
}

function patchNamedToolInstructions(instructions, botMode, toolName, fallbackEntry) {
  let resolved = instructions;
  if (!resolved) {
    try {
      resolved = loadToolInstructions(botMode ? { BOT_MODE: botMode } : {});
    } catch {
      resolved = {};
    }
  }
  const entry = resolved?.[toolName] || {};
  return {
    ...resolved,
    [toolName]: {
      label: entry.label || fallbackEntry.label,
      description: entry.description || fallbackEntry.description,
      parameters: {
        ...fallbackEntry.parameters,
        ...(entry.parameters || {}),
      },
    },
  };
}

function patchToolInstructions(instructions, botMode) {
  return patchNamedToolInstructions(instructions, botMode, 'admin_database', FALLBACK_TOOL_ENTRY);
}

function validateScope(scope, defaultScope) {
  const effective = scope ?? defaultScope;
  if (effective !== 'chat' && effective !== 'universal' && effective !== 'both') {
    throw new Error('Некорректная область базы данных (допустимо: chat, universal, both).');
  }
  return effective;
}

function legacyReadChatNotes(database, chatId, actorId, limit) {
  if (!database) return [];
  if (typeof database.listNotesPublic === 'function') {
    return database.listNotesPublic(chatId, limit);
  }
  if (typeof database.enabled === 'function' && !database.enabled(chatId)) {
    return [];
  }
  if (typeof database.notes === 'function') {
    const rows = database.notes(chatId, actorId);
    return Array.isArray(rows) ? rows.slice(0, limit) : [];
  }
  return [];
}

export function createAdminDatabaseTool(arg1, arg2, arg3, arg4) {
  const opts = normalizeCreateArgs(arg1, arg2, arg3, arg4);
  const patchedInstructions = patchToolInstructions(opts.instructions, opts.botMode);
  const database = opts.database || null;
  const notesDb = opts.notesDb || database?.notesDb || null;
  const effectiveRun = opts.run || {};
  const effectiveMessage = opts.message ?? effectiveRun.message ?? {};
  const effectiveChatId = opts.chatId ?? effectiveMessage.chatId;
  const hasExplicitActorId = opts.actorId !== undefined && opts.actorId !== null;
  const hasTrustedSenderChat = Number.isSafeInteger(effectiveMessage?.senderChatId) && effectiveMessage.senderChatId < 0;
  const trustedSender = Boolean(
    opts.trustedSender !== undefined && opts.trustedSender !== null
      ? (opts.trustedSender && (hasExplicitActorId || hasTrustedSenderChat))
      : (effectiveMessage?.isTrustedAdminChat && hasTrustedSenderChat),
  );
  const effectiveActorId = hasExplicitActorId
    ? opts.actorId
    : (trustedSender ? effectiveMessage.senderChatId : effectiveMessage.userId);
  const effectiveIsAdmin = opts.isAdmin ?? effectiveRun.isAdmin ?? false;
  const effectiveIsOwner = opts.isOwner ?? effectiveRun.isOwner ?? false;
  const effectiveBotMode = opts.botMode ?? effectiveRun.botMode ?? null;
  const defaultReadScope = 'both';
  const explicitRun = (effectiveRun.explicit ?? opts.explicit) === true;

  return defineTool(patchedInstructions, 'admin_database', {
    action: { type: 'string', enum: ['search', 'read', 'list', 'add', 'update', 'delete'] },
    scope: { type: 'string', enum: ['chat', 'universal', 'both'] },
    query: { type: 'string', maxLength: 500 },
    noteId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    text: { type: 'string', maxLength: 4000 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['action'], async ({ action, scope, query, noteId, text, limit }) => {
    if (!explicitRun) {
      throw new Error('Database access requires an explicit request.');
    }
    if (effectiveRun.isCurrent && !effectiveRun.isCurrent()) {
      throw new Error('The request message changed before the database operation.');
    }
    if (effectiveMessage?.isAutomaticForward) {
      throw new Error('Database access is not allowed for automatic channel forwards.');
    }

    if (action === 'search' || action === 'list') {
      if (query !== undefined && (typeof query !== 'string' || query.length > 500)) {
        throw new Error('Поисковый запрос должен быть строкой не длиннее 500 символов.');
      }
      const effectiveScope = validateScope(scope, defaultReadScope);
      const cap = clampLimit(limit);

      if (notesDb) {
        const { chatNotes, universalNotes } = action === 'search'
          ? notesDb.search({ chatId: effectiveChatId, scope: effectiveScope, query: query ?? '', limit: cap })
          : notesDb.list({ chatId: effectiveChatId, scope: effectiveScope, limit: cap });
        return {
          scope: effectiveScope,
          chatNotes,
          universalNotes,
          notes: [...chatNotes, ...universalNotes],
        };
      }

      let chatNotes = [];
      if (effectiveScope === 'chat' || (effectiveScope === 'both' && effectiveChatId !== null && effectiveChatId !== undefined)) {
        const all = legacyReadChatNotes(database, effectiveChatId, effectiveActorId, action === 'search' ? 50 : cap);
        chatNotes = action === 'search'
          ? all.filter((n) => matchesQueryTokens(n.text, query ?? '')).slice(0, cap)
          : all.slice(0, cap);
      }
      return {
        scope: effectiveScope,
        chatNotes,
        universalNotes: [],
        notes: chatNotes,
      };
    }

    if (action === 'read') {
      const effectiveScope = validateScope(scope, defaultReadScope);
      if (!Number.isSafeInteger(noteId) || noteId <= 0) {
        throw new Error('ID заметки должен быть положительным числом.');
      }

      if (notesDb) {
        let chatNote = null;
        let universalNote = null;
        if (effectiveScope === 'chat') {
          chatNote = notesDb.read({ chatId: effectiveChatId, scope: 'chat', noteId });
        } else if (effectiveScope === 'universal') {
          universalNote = notesDb.read({ chatId: effectiveChatId, scope: 'universal', noteId });
        } else {
          if (effectiveChatId !== null && effectiveChatId !== undefined) {
            chatNote = notesDb.read({ chatId: effectiveChatId, scope: 'chat', noteId });
          }
          universalNote = notesDb.read({ chatId: effectiveChatId, scope: 'universal', noteId });
        }
        const notes = [chatNote, universalNote].filter(Boolean);
        return {
          scope: effectiveScope,
          found: notes.length > 0,
          note: effectiveScope === 'universal' ? universalNote : (chatNote ?? universalNote ?? null),
          chatNote,
          universalNote,
          notes,
        };
      }

      let chatNote = null;
      if (effectiveScope === 'chat' || (effectiveScope === 'both' && effectiveChatId !== null && effectiveChatId !== undefined)) {
        if (database && typeof database.readNotePublic === 'function') {
          chatNote = database.readNotePublic(effectiveChatId, noteId);
        } else {
          chatNote = legacyReadChatNotes(database, effectiveChatId, effectiveActorId, 50)
            .find((n) => Number(n.id) === noteId) || null;
        }
      }
      const notes = chatNote ? [chatNote] : [];
      return {
        scope: effectiveScope,
        found: Boolean(chatNote),
        note: chatNote,
        chatNote,
        universalNote: null,
        notes,
      };
    }

    if (action === 'add' || action === 'update' || action === 'delete') {
      if (effectiveMessage?.forwarded) {
        throw new Error('Database access is not allowed for forwarded messages.');
      }
      const isStaff = effectiveIsAdmin === true || effectiveIsOwner === true || trustedSender;
      if (!isStaff || (effectiveMessage?.anonymous && !trustedSender)) {
        throw new Error('Database access requires an explicit request from a configured admin or owner.');
      }

      const effectiveScope = validateScope(scope, 'chat');
      if (effectiveScope === 'both') {
        throw new Error('Write actions require scope "chat" or "universal", not "both".');
      }
      if (effectiveScope === 'universal' && effectiveIsOwner !== true) {
        throw new Error('Только владелец (OWNER_IDS) может изменять общую универсальную базу (scope: "universal"). Для правил и заметок этого чата используйте scope: "chat".');
      }

      if (notesDb) {
        if (!notesDb.authorize(effectiveActorId)) {
          throw new Error('Только администраторы (ADMIN_IDS) и владелец (OWNER_IDS) могут изменять заметки.');
        }
        if (action === 'add') {
          if (typeof text !== 'string') throw new Error('text is required for add.');
          const note = notesDb.add({ chatId: effectiveChatId, scope: effectiveScope, actorId: effectiveActorId, text });
          return { added: true, noteId: Number(note.id), scope: note.scope, note };
        }
        if (action === 'update') {
          if (typeof text !== 'string') throw new Error('text is required for update.');
          const note = notesDb.update({ chatId: effectiveChatId, scope: effectiveScope, actorId: effectiveActorId, noteId, text });
          return { updated: Boolean(note), changes: note ? 1 : 0, scope: effectiveScope, ...(note ? { note } : {}) };
        }
        const deleted = notesDb.delete({ chatId: effectiveChatId, scope: effectiveScope, actorId: effectiveActorId, noteId });
        return { deleted: Boolean(deleted.deleted), changes: Number(deleted.changes), noteId, scope: effectiveScope };
      }

      if (!database) {
        throw new Error('Administrator database is not configured.');
      }
      database.authorize(effectiveActorId);
      if (effectiveScope === 'universal') {
        throw new Error('Universal notes database is not configured.');
      }
      if (action === 'add') {
        if (typeof text !== 'string') throw new Error('text is required for add.');
        return { added: true, noteId: Number(await database.remember(effectiveChatId, effectiveActorId, text)) };
      }
      if (action === 'update') {
        if (typeof text !== 'string') throw new Error('text is required for update.');
        const changes = Number(await database.updateNote(effectiveChatId, effectiveActorId, noteId, text));
        return { updated: changes === 1, changes };
      }
      const changes = Number(await database.forget(effectiveChatId, effectiveActorId, noteId));
      return { deleted: changes === 1, changes };
    }

    throw new Error('Unknown database action.');
  });
}

export const createDatabaseTool = createAdminDatabaseTool;

export function createChatMemoryTool(arg1, arg2, arg3, arg4) {
  const opts = normalizeCreateArgs(arg1, arg2, arg3, arg4);
  const effectiveRun = opts.run || {};
  const effectiveBotMode = opts.botMode ?? effectiveRun.botMode ?? 'moderator';
  const patchedInstructions = patchNamedToolInstructions(
    opts.instructions,
    effectiveBotMode,
    'chat_memory',
    FALLBACK_CHAT_MEMORY_ENTRY,
  );
  const database = opts.database || null;
  const notesDb = opts.notesDb || database?.notesDb || null;
  const effectiveMessage = opts.message ?? effectiveRun.message ?? {};
  const effectiveChatId = opts.chatId ?? effectiveMessage.chatId ?? null;
  const effectiveActorId = opts.actorId ?? effectiveMessage.senderChatId ?? effectiveMessage.userId ?? null;

  return defineTool(patchedInstructions, 'chat_memory', {
    action: { type: 'string', enum: ['search', 'list', 'remember', 'update', 'forget'] },
    scope: { type: 'string', enum: ['chat', 'universal', 'both'] },
    userId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    username: { type: 'string', maxLength: 64 },
    displayName: { type: 'string', maxLength: 128 },
    category: { type: 'string', maxLength: 64 },
    query: { type: 'string', maxLength: 500 },
    memoryId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    text: { type: 'string', maxLength: 4000 },
    limit: { type: 'integer', minimum: 1, maximum: 50 },
  }, ['action'], async ({ action, scope, userId, username, displayName, category, query, memoryId, text, limit }) => {
    if (effectiveRun.isCurrent && !effectiveRun.isCurrent()) {
      throw new Error('The request message changed before the memory operation.');
    }
    if (!notesDb || typeof notesDb.rememberMemory !== 'function') {
      throw new Error('Memory database is not configured.');
    }

    if (action === 'search' || action === 'list') {
      if (query !== undefined && (typeof query !== 'string' || query.length > 500)) {
        throw new Error('Поисковый запрос должен быть строкой не длиннее 500 символов.');
      }
      const effectiveScope = validateScope(scope, 'both');
      const cap = clampLimit(limit, action === 'search' ? 15 : 20);
      const { chatMemories, universalMemories } = action === 'search'
        ? notesDb.searchMemories({
          scope: effectiveScope,
          chatId: effectiveChatId,
          userId,
          username,
          query: query ?? '',
          category,
          limit: cap,
        })
        : notesDb.listMemories({
          scope: effectiveScope,
          chatId: effectiveChatId,
          userId,
          username,
          category,
          limit: cap,
        });
      return {
        scope: effectiveScope,
        chatMemories,
        universalMemories,
        memories: [...chatMemories, ...universalMemories],
      };
    }

    if (action === 'remember') {
      const effectiveScope = validateScope(scope, 'chat');
      if (effectiveScope === 'both') {
        throw new Error('Write actions require scope "chat" or "universal", not "both".');
      }
      if (typeof text !== 'string' || !text.trim()) {
        throw new Error('text is required for remember.');
      }
      const { memory, created } = notesDb.rememberMemory({
        scope: effectiveScope,
        chatId: effectiveChatId,
        userId,
        username,
        displayName,
        category: category ?? 'fact',
        text,
        sourceChatId: effectiveChatId,
        createdBy: effectiveActorId,
      });
      return {
        saved: true,
        created,
        memoryId: memory.id,
        scope: memory.scope,
        memory,
      };
    }

    if (action === 'update') {
      const effectiveScope = validateScope(scope, 'chat');
      if (effectiveScope === 'both') {
        throw new Error('Write actions require scope "chat" or "universal", not "both".');
      }
      if (!Number.isSafeInteger(memoryId) || memoryId <= 0) {
        throw new Error('memoryId должен быть положительным числом.');
      }
      const memory = notesDb.updateMemory({
        scope: effectiveScope,
        chatId: effectiveChatId,
        id: memoryId,
        text,
        category,
        userId,
        username,
        displayName,
      });
      return {
        updated: Boolean(memory),
        scope: effectiveScope,
        memoryId,
        ...(memory ? { memory } : {}),
      };
    }

    if (action === 'forget') {
      const effectiveScope = validateScope(scope, 'chat');
      if (effectiveScope === 'both') {
        throw new Error('Write actions require scope "chat" or "universal", not "both".');
      }
      const res = notesDb.forgetMemory({
        scope: effectiveScope,
        chatId: effectiveChatId,
        id: memoryId,
        userId,
        username,
        query,
      });
      return {
        deleted: Number(res.deleted || 0),
        scope: effectiveScope,
        ...(Number.isSafeInteger(memoryId) ? { memoryId } : {}),
      };
    }

    throw new Error('Unknown memory action.');
  });
}

function clipContextText(text, maxLen = 400) {
  if (typeof text !== 'string') return '';
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`;
}

function clampContextLimit(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed <= 0) return 0;
  return Math.min(Math.trunc(parsed), 50);
}

function parseOptionalChatId(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw !== 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed) && trimmed !== '-0') {
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) && parsed !== 0 ? parsed : null;
    }
  }
  return null;
}

export function buildKnowledgeAndMemoryContext({
  notesDb = null,
  database = null,
  chatId = null,
  activeUsers = [],
  limitUniversalNotes = 10,
  limitChatNotes = 15,
  limitUniversalMemories = 10,
  limitChatMemories = 15,
} = {}) {
  const effectiveNotesDb = notesDb || database?.notesDb || null;
  const validChatId = parseOptionalChatId(chatId);
  const capUniNotes = clampContextLimit(limitUniversalNotes, 10);
  const capChatNotes = clampContextLimit(limitChatNotes, 15);
  const capUniMemories = clampContextLimit(limitUniversalMemories, 10);
  const capChatMemories = clampContextLimit(limitChatMemories, 15);

  const userIds = [];
  const seenUserIds = new Set();
  const usernames = [];
  const seenUsernames = new Set();

  for (const item of Array.isArray(activeUsers) ? activeUsers : []) {
    if (typeof item === 'number') {
      if (Number.isSafeInteger(item) && item > 0 && !seenUserIds.has(item)) {
        seenUserIds.add(item);
        userIds.push(item);
      }
      continue;
    }
    if (typeof item === 'string') {
      const clean = item.trim().replace(/^@+/, '').toLowerCase();
      if (clean && !seenUsernames.has(clean)) {
        seenUsernames.add(clean);
        usernames.push(clean);
      }
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const rawId = item.userId ?? item.id;
    const parsedId = typeof rawId === 'number' ? rawId : Number(rawId);
    if (Number.isSafeInteger(parsedId) && parsedId > 0 && !seenUserIds.has(parsedId)) {
      seenUserIds.add(parsedId);
      userIds.push(parsedId);
    }
    const rawName = item.username;
    if (typeof rawName === 'string') {
      const clean = rawName.trim().replace(/^@+/, '').toLowerCase();
      if (clean && !seenUsernames.has(clean)) {
        seenUsernames.add(clean);
        usernames.push(clean);
      }
    }
  }

  if (validChatId !== null && typeof database?.findUserByUsername === 'function') {
    for (const uname of usernames) {
      try {
        const resolvedId = database.findUserByUsername(validChatId, uname);
        if (Number.isSafeInteger(resolvedId) && resolvedId > 0 && !seenUserIds.has(resolvedId)) {
          seenUserIds.add(resolvedId);
          userIds.push(resolvedId);
        }
      } catch {
        // ignore lookup errors
      }
    }
  }

  let universalKnowledge = [];
  if (effectiveNotesDb && typeof effectiveNotesDb.list === 'function' && capUniNotes > 0) {
    try {
      const { universalNotes = [] } = effectiveNotesDb.list({ scope: 'universal', limit: capUniNotes }) || {};
      universalKnowledge = universalNotes
        .map((n) => ({ id: Number(n.id), text: clipContextText(n.text, 500) }))
        .filter((n) => Boolean(n.text));
    } catch {
      universalKnowledge = [];
    }
  }

  let chatKnowledge = [];
  if (validChatId !== null && capChatNotes > 0) {
    try {
      let rawNotes = [];
      if (effectiveNotesDb && typeof effectiveNotesDb.list === 'function') {
        rawNotes = effectiveNotesDb.list({ chatId: validChatId, scope: 'chat', limit: capChatNotes })?.chatNotes || [];
      } else if (database && typeof database.listNotesPublic === 'function') {
        rawNotes = database.listNotesPublic(validChatId, capChatNotes) || [];
      }
      chatKnowledge = rawNotes
        .map((n) => ({ id: Number(n.id), text: clipContextText(n.text, 500) }))
        .filter((n) => Boolean(n.text));
    } catch {
      chatKnowledge = [];
    }
  }

  let chatMemories = [];
  let universalMemories = [];
  if (effectiveNotesDb && typeof effectiveNotesDb.getMemberMemories === 'function' && (capChatMemories > 0 || capUniMemories > 0)) {
    try {
      const limitPerScope = Math.max(1, Math.max(capChatMemories, capUniMemories));
      const res = effectiveNotesDb.getMemberMemories({
        chatId: validChatId,
        userIds,
        usernames,
        limitPerScope,
      }) || {};
      const mapMem = (m) => ({
        id: Number(m.id),
        scope: m.scope,
        ...(m.userId ? { userId: m.userId } : {}),
        ...(m.username ? { username: m.username } : {}),
        ...(m.displayName ? { displayName: clipContextText(m.displayName, 80) } : {}),
        category: m.category || 'fact',
        text: clipContextText(m.text, 350),
        updatedAt: m.updatedAt,
      });
      if (validChatId !== null && capChatMemories > 0) {
        chatMemories = (res.chatMemories || []).slice(0, capChatMemories).map(mapMem).filter((m) => Boolean(m.text));
      }
      if (capUniMemories > 0) {
        universalMemories = (res.universalMemories || []).slice(0, capUniMemories).map(mapMem).filter((m) => Boolean(m.text));
      }
    } catch {
      chatMemories = [];
      universalMemories = [];
    }
  }

  const memberProfiles = [];
  if (validChatId !== null && database && typeof database.getUserProfile === 'function') {
    for (const uid of userIds.slice(0, 15)) {
      try {
        const profile = database.getUserProfile(validChatId, uid);
        if (!profile) continue;
        const hasActivity = profile.firstSeen !== null
          || profile.messageCount > 0
          || profile.totalWarns > 0
          || profile.totalMutes > 0
          || profile.totalBans > 0
          || profile.mutedUntil !== null;
        if (!hasActivity) continue;
        memberProfiles.push({
          userId: profile.userId,
          ...(profile.username ? { username: profile.username } : {}),
          ...(profile.displayName ? { displayName: clipContextText(profile.displayName, 80) } : {}),
          messageCount: profile.messageCount,
          ...(profile.totalWarns > 0 ? { totalWarns: profile.totalWarns } : {}),
          ...(profile.totalMutes > 0 ? { totalMutes: profile.totalMutes } : {}),
          ...(profile.totalBans > 0 ? { totalBans: profile.totalBans } : {}),
          ...(profile.activeWarnings?.length ? { activeWarnings: profile.activeWarnings.length } : {}),
          ...(profile.mutedUntil ? { mutedUntil: new Date(profile.mutedUntil).toISOString() } : {}),
        });
      } catch {
        // ignore profile lookup failure
      }
    }
  }

  return {
    universalKnowledge,
    chatKnowledge,
    chatMemory: {
      chatMemories,
      universalMemories,
      memberProfiles,
    },
  };
}
