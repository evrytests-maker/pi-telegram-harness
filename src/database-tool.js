import { defineTool } from './tool-instructions.js';

export function createAdminDatabaseTool(instructions, database, run) {
  return defineTool(instructions, 'admin_database', {
    action: { type: 'string', enum: ['list', 'add', 'update', 'delete'] },
    noteId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    text: { type: 'string', maxLength: 4000 },
  }, ['action'], async ({ action, noteId, text }) => {
    const { message } = run;
    const trustedSender = Boolean(message?.isTrustedAdminChat && Number.isSafeInteger(message?.senderChatId) && message.senderChatId < 0);
    const isStaff = run.isAdmin === true || run.isOwner === true || trustedSender;
    if (!run.explicit || !isStaff || (message.anonymous && !trustedSender)) {
      throw new Error('Database access requires an explicit request from a configured admin or owner.');
    }
    const actorId = trustedSender ? message.senderChatId : message.userId;
    database.authorize(actorId);
    if (run.isCurrent && !run.isCurrent()) throw new Error('The request message changed before the database operation.');
    const chatId = message.chatId;
    if (action === 'list') return { notes: await database.notes(chatId, actorId) };
    if (action === 'add') {
      if (typeof text !== 'string') throw new Error('text is required for add.');
      return { added: true, noteId: Number(await database.remember(chatId, actorId, text)) };
    }
    if (action === 'update') {
      if (typeof text !== 'string') throw new Error('text is required for update.');
      const changes = Number(await database.updateNote(chatId, actorId, noteId, text));
      return { updated: changes === 1, changes };
    }
    if (action === 'delete') {
      const changes = Number(await database.forget(chatId, actorId, noteId));
      return { deleted: changes === 1, changes };
    }
    throw new Error('Unknown database action.');
  });
}
