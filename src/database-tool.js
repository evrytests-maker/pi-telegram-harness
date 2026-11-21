import { defineTool } from './tool-instructions.js';

export function createAdminDatabaseTool(instructions, database, run) {
  return defineTool(instructions, 'admin_database', {
    action: { type: 'string', enum: ['list', 'add', 'update', 'delete'] },
    noteId: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    text: { type: 'string', maxLength: 4000 },
  }, ['action'], async ({ action, noteId, text }) => {
    const { message } = run;
    const isOwner = run.isOwner === true || (run.isOwner === undefined && run.isAdmin === true);
    if (!run.explicit || !isOwner || message.anonymous) throw new Error('Database access requires an explicit request from a configured bot owner.');
    database.authorize(message.userId);
    if (run.isCurrent && !run.isCurrent()) throw new Error('The request message changed before the database operation.');
    const chatId = message.chatId;
    if (action === 'list') return { notes: await database.notes(chatId, message.userId) };
    if (action === 'add') {
      if (typeof text !== 'string') throw new Error('text is required for add.');
      return { added: true, noteId: Number(await database.remember(chatId, message.userId, text)) };
    }
    if (action === 'update') {
      if (typeof text !== 'string') throw new Error('text is required for update.');
      const changes = Number(await database.updateNote(chatId, message.userId, noteId, text));
      return { updated: changes === 1, changes };
    }
    if (action === 'delete') {
      const changes = Number(await database.forget(chatId, message.userId, noteId));
      return { deleted: changes === 1, changes };
    }
    throw new Error('Unknown database action.');
  });
}
