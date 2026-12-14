import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig } from '../../src/config.js';
import { AdminDatabase } from '../../src/database.js';
import { buildPrompt } from '../../src/prompt.js';
import { loadToolInstructions } from '../../src/tool-instructions.js';
import { HarnessAgent } from '../../src/agent.js';
import { ChatContext } from '../../src/context.js';
import {
  REPO_ROOT,
  buildBaseEnv,
  createDualBotHarness,
  createLegacyModerationDbFixture,
  createMockLlmServer,
  createMockTelegramBot,
  createMockWorkerClient,
  createTempWorkspace,
  installTelegramImageFetchStub,
  loadMainAppModule,
  loadNotesDbModule,
  makeAnonymousGroupAdminMessage,
  makeGroupMessage,
  makePhotoMessage,
  makeTopicMessage,
  runNodeSubprocess,
} from './helpers.js';

const MODERATION_TOOLS = [
  'ping_admin',
  'emergency_mute',
  'moderate_mute',
  'delete_message',
  'request_moderation',
  'staff_moderate',
  'bot_reports',
  'chat_memory',
];

const UNIVERSAL_TOOLS = [
  'read_context',
  'web_search',
  'read_web',
  'read',
  'write',
  'edit',
  'bash',
  'grep',
  'find',
  'ls',
  'send_file',
  'admin_database',
];

const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

function getSystemPrompt(body) {
  return (body?.messages || [])
    .filter((m) => m?.role === 'system' || m?.role === 'developer')
    .map((m) => {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
      }
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function getToolNames(body) {
  return (body?.tools || []).map((t) => t?.function?.name).filter(Boolean);
}

function getLatestUserText(body) {
  const userMsgs = (body?.messages || []).filter((m) => m.role === 'user');
  const last = userMsgs.at(-1);
  if (!last) return '';
  let raw = '';
  if (typeof last.content === 'string') {
    raw = last.content;
  } else if (Array.isArray(last.content)) {
    raw = last.content
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.untrustedTelegramData?.currentMessage?.text === 'string') {
      return parsed.untrustedTelegramData.currentMessage.text;
    }
  } catch {
    // Non-JSON user prompts fall back to raw text.
  }
  return raw;
}

function getToolMessages(body) {
  return (body?.messages || []).filter((m) => m.role === 'tool');
}

function collectBotTexts(bot, chatId = null) {
  const texts = [];
  for (const m of bot.sentMessages) {
    if (chatId === null || m.chatId === chatId) texts.push(m.text);
  }
  for (const m of bot.editedMessages) {
    if (chatId === null || m.chatId === chatId) texts.push(m.text);
  }
  return texts;
}

// ---------------------------------------------------------------------------
// T3-01 (F1 + F2): Legacy migration + universal DB isolation across two chats
// ---------------------------------------------------------------------------
test('T3-01: Legacy migration + universal DB isolation across two chats', async () => {
  const ws = createTempWorkspace('t3-01-');
  try {
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [
        { chat_id: -101, enabled: 1 },
        { chat_id: -102, enabled: 1 },
      ],
      notes: [
        { id: 1, chat_id: -101, actor_id: 10, text: 'Legacy note -101 alpha' },
        { id: 2, chat_id: -101, actor_id: 10, text: 'Legacy note -101 beta' },
        { id: 3, chat_id: -102, actor_id: 10, text: 'Legacy note -102 gamma' },
      ],
    });

    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
      autoMigrate: true,
    });
    ws.registerCleanup(() => notesDb.close());

    if (!notesDb.lastMigration || notesDb.lastMigration.migratedNotes === 0) {
      notesDb.migrateFromLegacy(ws.legacyDbPath);
    }

    notesDb.add({ chatId: -101, scope: 'universal', actorId: 20, text: 'Shared Policy' });

    const res101 = notesDb.search({ chatId: -101, scope: 'both', query: '' });
    assert.deepEqual(res101.chatNotes.map((n) => n.text).sort(), [
      'Legacy note -101 alpha',
      'Legacy note -101 beta',
    ]);
    assert.deepEqual(res101.universalNotes.map((n) => n.text), ['Shared Policy']);

    const res102 = notesDb.search({ chatId: -102, scope: 'both', query: '' });
    assert.deepEqual(res102.chatNotes.map((n) => n.text), ['Legacy note -102 gamma']);
    assert.deepEqual(res102.universalNotes.map((n) => n.text), ['Shared Policy']);

    const res103 = notesDb.search({ chatId: -103, scope: 'both', query: '' });
    assert.equal(res103.chatNotes.length, 0);
    assert.deepEqual(res103.universalNotes.map((n) => n.text), ['Shared Policy']);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-02 (F1 + F3): Dual-bot concurrent read/write via shared universal.sqlite with RBAC
// ---------------------------------------------------------------------------
test('T3-02: Dual-bot concurrent read/write via shared universal.sqlite with RBAC', async () => {
  const ws = createTempWorkspace('t3-02-');
  try {
    let addedUniversalId = null;
    const observedToolResults = [];

    const harness = await createDualBotHarness(ws, {
      sharedEnv: { OWNER_IDS: '20,21' },
      llmHandler: (body) => {
        const userText = getLatestUserText(body);
        const tools = getToolMessages(body);
        if (tools.length > 0) {
          const lastToolContent = typeof tools.at(-1).content === 'string'
            ? tools.at(-1).content
            : JSON.stringify(tools.at(-1).content);
          observedToolResults.push(lastToolContent);
          try {
            const parsed = JSON.parse(lastToolContent);
            if (parsed?.added && Number.isSafeInteger(parsed.noteId)) {
              addedUniversalId = parsed.noteId;
            }
          } catch {
            // keep text result for assertions
          }
          return { text: 'Готово :)' };
        }

        if (userText.includes('добавь в общую базу')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'add', scope: 'universal', text: 'Общий регламент: митап в пятницу' },
            }],
          };
        }
        if (userText.includes('когда митап')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'search', scope: 'both', query: 'митап' },
            }],
          };
        }
        if (userText.includes('удали общую заметку')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'delete', scope: 'universal', noteId: addedUniversalId ?? 1 },
            }],
          };
        }
        if (userText.includes('обнови общую заметку')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: {
                action: 'update',
                scope: 'universal',
                noteId: addedUniversalId ?? 1,
                text: 'Общий регламент: митап перенесён на субботу',
              },
            }],
          };
        }
        if (userText.includes('проверь перенос')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'search', scope: 'universal', query: 'субботу' },
            }],
          };
        }
        return { text: 'Ок :)' };
      },
    });

    // 1. Owner adds a universal note via Moderator bot in chat -1001.
    await harness.sendToModerator(makeGroupMessage({
      chatId: -1001,
      userId: 20,
      text: 'Тали, добавь в общую базу регламент митапа',
    }));
    assert.ok(Number.isSafeInteger(addedUniversalId), 'Admin add in moderator bot should create universal note');

    // 2. L3 user in chat -1002 reads/searches via Universal bot.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1002,
      userId: 999,
      text: 'Тали, когда митап?',
    }));
    assert.match(observedToolResults.at(-1) || '', /митап в пятницу/);

    // 3. L3 user (distinct userId to avoid cooldown) attempts delete via Universal bot -> rejected.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1002,
      userId: 998,
      text: 'Тали, удали общую заметку',
    }));
    const deleteToolRes = observedToolResults.at(-1) || '';
    assert.match(deleteToolRes, /admin|owner|администратор|владел|прав|разреш/i);

    // 4. Owner updates universal note via Moderator bot in chat -1001.
    await harness.sendToModerator(makeGroupMessage({
      chatId: -1001,
      userId: 21,
      text: 'Тали, обнови общую заметку',
    }));

    // 5. L3 user in chat -1002 immediately sees updated note via Universal bot.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1002,
      userId: 997,
      text: 'Тали, проверь перенос митапа',
    }));
    assert.match(observedToolResults.at(-1) || '', /перенесён на субботу/);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-03 (F2 + F9): Legacy migration + live Moderator bot warnings & sanctions
// ---------------------------------------------------------------------------
test('T3-03: Legacy migration + live Moderator bot moderation warnings & sanctions', async () => {
  const ws = createTempWorkspace('t3-03-');
  try {
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chat_id: -1001, enabled: 1 }],
      users: [{ chat_id: -1001, user_id: 500, username: 'troublemaker', display_name: 'Trouble', total_warns: 1 }],
      warnings: [{ id: 1, chat_id: -1001, user_id: 500, actor_id: 10, reason: 'legacy flood' }],
      sanctions: [{ id: 1, chat_id: -1001, user_id: 500, actor_id: 10, action: 'warn', reason: 'legacy flood' }],
      notes: [{ id: 1, chat_id: -1001, actor_id: 10, text: 'Legacy moderator note' }],
    });

    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: ws.legacyDbPath,
      ownerIds: new Set([20]),
      staffIds: new Set([10, 20]),
    });
    ws.registerCleanup(() => notesDb.close());

    const migration = notesDb.migrateFromLegacy(ws.legacyDbPath);
    assert.equal(migration.migratedNotes, 1);

    const adminDb = new AdminDatabase(ws.legacyDbPath, new Set([20]), new Set([10, 20]), { notesDb });
    ws.registerCleanup(() => adminDb.close());
    adminDb.ensureOpen();

    adminDb.addSanctionWarning(-1001, 500, 10, 'live spam', Date.now() + 3600_000);
    adminDb.recordBotAction({
      chatId: -1001,
      targetUserId: 500,
      actorId: 10,
      source: 'staff',
      action: 'warn',
      category: 'spam',
      reason: 'live spam',
    });

    const profile = adminDb.getUserProfile(-1001, 500);
    assert.ok(profile.activeWarnings.length >= 2, 'Both legacy and new warnings must be active');
    assert.ok(profile.activeWarnings.some((w) => w.reason === 'legacy flood'));
    assert.ok(profile.activeWarnings.some((w) => w.reason === 'live spam'));

    const migrated = notesDb.list({ chatId: -1001, scope: 'chat' });
    assert.deepEqual(migrated.chatNotes.map((n) => n.text), ['Legacy moderator note']);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-04 (F3 + F5): Auto-search read succeeds for L3, write in same turn fails safely
// ---------------------------------------------------------------------------
test('T3-04: Auto-search triggers admin_database read for L3, write in same conversation fails safely', async () => {
  const ws = createTempWorkspace('t3-04-');
  try {
    const toolTurnResults = [];
    let step = 0;

    const harness = await createDualBotHarness(ws, {
      llmHandler: (body) => {
        const tools = getToolMessages(body);
        if (tools.length > step) {
          step = tools.length;
          const lastText = typeof tools.at(-1).content === 'string'
            ? tools.at(-1).content
            : JSON.stringify(tools.at(-1).content);
          toolTurnResults.push(lastText);
        }

        if (tools.length === 0) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'search', scope: 'both', query: 'правил' },
            }],
          };
        }
        if (tools.length === 1) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'add', scope: 'chat', text: 'Пункт 5 от L3' },
            }],
          };
        }
        return { text: 'Правила нашла, но добавлять заметки могут только админы :)' };
      },
    });

    assert.ok(harness.universal.notesDb, 'Universal bot must initialize NotesDatabase');
    harness.universal.notesDb.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Правило 1: будь вежлив' });
    harness.universal.notesDb.add({ chatId: -1001, scope: 'universal', actorId: 20, text: 'Общее правило: без спама' });

    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 999,
      text: 'Тали, найди правила и добавь пункт 5',
    }));

    assert.equal(toolTurnResults.length, 2);
    assert.match(toolTurnResults[0], /Правило 1: будь вежлив/);
    assert.match(toolTurnResults[0], /Общее правило: без спама/);
    assert.match(toolTurnResults[1], /admin|owner|администратор|владел|прав/i);

    const remaining = harness.universal.notesDb.list({ chatId: -1001, scope: 'chat' });
    assert.equal(remaining.chatNotes.length, 1);
    assert.equal(remaining.chatNotes[0].text, 'Правило 1: будь вежлив');

    const replies = collectBotTexts(harness.universal.bot, -1001);
    assert.ok(replies.some((t) => t.includes('только админы')));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-05 (F3 + F8): Trusted channel admin in universal mode gets DB write + sandbox, zero moderation
// ---------------------------------------------------------------------------
test('T3-05: Universal mode trusted ADMIN_SENDER_CHAT_IDS gets DB write + sandbox with zero moderation', async () => {
  const ws = createTempWorkspace('t3-05-');
  try {
    let observedToolNames = [];

    const harness = await createDualBotHarness(ws, {
      universalApiOverrides: {
        getChat: async (chatId) => ({ id: chatId, type: 'supergroup', linked_chat_id: chatId === -1001 ? -1001234567700 : undefined }),
      },
      llmHandler: (body) => {
        observedToolNames = getToolNames(body);
        const tools = getToolMessages(body);
        if (tools.length === 0) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'add', scope: 'chat', text: 'Дежурство канала' },
            }],
          };
        }
        if (tools.length === 1) {
          return {
            toolCalls: [{
              name: 'bash',
              arguments: { command: 'echo channel-sandbox-ok' },
            }],
          };
        }
        return { text: 'Сохранила заметку и проверила скрипт :)' };
      },
    });

    await harness.sendToUniversal(makeAnonymousGroupAdminMessage({
      chatId: -1001,
      senderChatId: -1001234567700,
      isChannel: true,
      text: 'Тали, сохрани заметку и проверь скрипт',
    }));

    for (const modTool of MODERATION_TOOLS) {
      assert.ok(!observedToolNames.includes(modTool), `Universal mode must exclude ${modTool}`);
    }
    for (const uniTool of UNIVERSAL_TOOLS) {
      assert.ok(observedToolNames.includes(uniTool), `Universal mode must expose ${uniTool}`);
    }

    const notes = harness.universal.notesDb.list({ chatId: -1001, scope: 'chat' });
    assert.equal(notes.chatNotes.length, 1);
    assert.equal(notes.chatNotes[0].text, 'Дежурство канала');
    assert.equal(notes.chatNotes[0].actorId, -1001234567700);
    assert.ok(harness.worker.piToolCalls.some((c) => c.name === 'bash'));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-06 (F4 + F6): Mode-aware buildPrompt + loadToolInstructions verified in HarnessAgent
// ---------------------------------------------------------------------------
test('T3-06: Mode-aware buildPrompt + loadToolInstructions verified together in HarnessAgent', async () => {
  const ws = createTempWorkspace('t3-06-');
  try {
    const defaultUniDir = join(REPO_ROOT, 'instructions-universal');
    assert.ok(existsSync(join(defaultUniDir, 'AGENTS.md')), 'instructions-universal/AGENTS.md must exist');
    assert.ok(existsSync(join(defaultUniDir, 'assistant-prefill.txt')), 'instructions-universal/assistant-prefill.txt must exist');
    assert.ok(existsSync(join(defaultUniDir, 'tools.json')), 'instructions-universal/tools.json must exist');

    cpSync(defaultUniDir, ws.instructionsDir, { recursive: true });

    const mockLlm = await createMockLlmServer([{ text: 'Приветик, я тут :)' }]);
    ws.registerCleanup(() => mockLlm.close());

    const config = loadConfig(buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      UNIVERSAL_INSTRUCTIONS_DIR: ws.instructionsDir,
      LLM_BASE_URL: mockLlm.baseUrl,
    }));
    assert.equal(config.BOT_MODE, 'universal');
    assert.equal(config.UNIVERSAL_INSTRUCTIONS_DIR, ws.instructionsDir);

    const prompt = buildPrompt(config, { mode: 'universal' });
    const toolInstructions = loadToolInstructions(config, { mode: 'universal' });
    assert.equal(Object.keys(toolInstructions).length, 12);
    assert.ok(prompt.tokens <= 2000);

    const { NotesDatabase } = await loadNotesDbModule();
    const notesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: config.ownerIds,
      staffIds: config.staffIds,
    });
    ws.registerCleanup(() => notesDb.close());

    const context = new ChatContext();
    const worker = createMockWorkerClient();
    const agent = new HarnessAgent({
      config,
      prompt,
      context,
      moderation: null,
      worker,
      database: notesDb,
      notesDb,
      api: createMockTelegramBot().api,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    ws.registerCleanup(() => agent.close());

    const message = {
      chatId: -1001,
      chatType: 'supergroup',
      userId: 999,
      messageId: 10,
      threadId: 0,
      timestamp: Date.now(),
      revision: 1,
      text: 'Тали, расскажи про проект',
      authoredText: 'Тали, расскажи про проект',
      urls: [],
      mentionedUserIds: [],
      mentionedUsernames: [],
      forwarded: false,
      anonymous: false,
    };
    context.add(message);

    const reply = await agent.run({
      message,
      decision: { shouldInvoke: false, urgent: false },
      explicit: true,
      isAdmin: false,
      isOwner: false,
    });
    assert.equal(reply, 'Приветик, я тут :)');

    const req = mockLlm.lastRequest();
    assert.ok(req, 'LLM request must be captured');
    assert.match(req.systemPrompt, /<tools>[\s\S]*<\/tools>/);
    assert.match(req.systemPrompt, /<rules>[\s\S]*<\/rules>/);
    assert.match(req.systemPrompt, /<cwd>[\s\S]*\/workspace[\s\S]*<\/cwd>/);
    assert.match(req.systemPrompt, /Tali/i);
    assert.match(req.systemPrompt, /## Role reminder/);
    assert.match(req.systemPrompt, /admin_database/);

    for (const forbidden of ['ping_admin', 'emergency_mute', 'moderate_mute', 'delete_message', 'request_moderation', 'staff_moderate', 'bot_reports', 'chat_memory']) {
      assert.ok(!req.systemPrompt.includes(forbidden), `Universal prompt must not mention ${forbidden}`);
      assert.ok(!req.toolNames.includes(forbidden), `Universal tools must not include ${forbidden}`);
    }

    assert.deepEqual([...req.toolNames].sort(), [...UNIVERSAL_TOOLS].sort());
    const dbTool = req.tools.find((t) => t.function?.name === 'admin_database')?.function;
    assert.ok(dbTool);
    assert.deepEqual(Object.keys(dbTool.parameters.properties).sort(), ['action', 'limit', 'noteId', 'query', 'scope', 'text']);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-07 (F4 + F8): Universal Tali prompt + Vision + zero OCR on explicit image request
// ---------------------------------------------------------------------------
test('T3-07: Universal Tali prompt + Vision + zero OCR on explicit image request', async () => {
  const ws = createTempWorkspace('t3-07-');
  try {
    const restoreFetch = installTelegramImageFetchStub(MINIMAL_PNG, 'image/png');
    ws.registerCleanup(restoreFetch);

    const harness = await createDualBotHarness(ws, {
      sharedEnv: { OCR_ENABLED: 'true' },
      llmHandler: () => ({ text: 'На графике точка 1x1 :)' }),
    });

    await harness.sendToUniversal(makePhotoMessage({
      chatId: -1001,
      userId: 999,
      caption: 'Тали, объясни этот график',
    }));

    assert.equal(harness.worker.ocrCalls.length, 0, 'Universal mode must never invoke OCR');
    assert.equal(harness.worker.visionCalls.length, 1, 'Explicit image request must invoke prepareVision');

    const req = harness.mockLlm.lastRequest();
    assert.ok(req);
    assert.match(req.systemPrompt, /<tools>[\s\S]*<\/tools>/);
    for (const modTool of MODERATION_TOOLS) {
      assert.ok(!req.toolNames.includes(modTool));
    }
    const hasImagePart = req.messages.some(
      (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'),
    );
    assert.ok(hasImagePart, 'OpenAI payload must contain multimodal image_url part');

    const replies = collectBotTexts(harness.universal.bot, -1001);
    assert.ok(replies.some((t) => t.includes('На графике точка 1x1')));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-08 (F5 + F7): Universal bot startup (createBotApp) loads auto-search prompt + DB + PiModelManager
// ---------------------------------------------------------------------------
test('T3-08: Universal bot startup (createBotApp) loads auto-search prompt, dual-scope DB, and shared model runtime', async () => {
  const ws = createTempWorkspace('t3-08-');
  try {
    const mainMod = await loadMainAppModule();
    assert.equal(typeof mainMod.createBotApp, 'function', 'src/main.js must export createBotApp');

    const mockLlm = await createMockLlmServer((body) => {
      const tools = getToolMessages(body);
      if (tools.length === 0) {
        return {
          toolCalls: [{
            name: 'admin_database',
            arguments: { action: 'search', scope: 'both', query: 'релиз' },
          }],
        };
      }
      return { text: 'По заметкам релиз на Node 26 :)' };
    });
    ws.registerCleanup(() => mockLlm.close());

    const uniBot = createMockTelegramBot({ id: 999002, username: 'tali_uni_test_bot' });
    const worker = createMockWorkerClient();

    const config = loadConfig(buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      TELEGRAM_BOT_TOKEN: undefined,
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '234567:zyxwvutsrqponmlkjihgfedcba',
      LLM_BASE_URL: mockLlm.baseUrl,
    }));

    const app = await mainMod.createBotApp(config, { bot: uniBot, worker });
    ws.registerCleanup(() => app.stop?.());

    assert.ok(app.notesDb, 'createBotApp must open NotesDatabase');
    app.notesDb.add({ chatId: -1001, scope: 'universal', actorId: 20, text: 'Релиз собирается на Node 26' });

    await uniBot.dispatchMessage(makeGroupMessage({
      chatId: -1001,
      userId: 999,
      text: 'Тали, на какой версии релиз?',
    }));
    while (app.controller?.tasks?.size) {
      await Promise.allSettled([...app.controller.tasks]);
    }

    const req = mockLlm.requests[0];
    assert.ok(req);
    assert.match(req.systemPrompt, /admin_database/);
    const replies = collectBotTexts(uniBot, -1001);
    assert.ok(replies.some((t) => t.includes('Node 26')));

    await app.stop();
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-09 (F6 + F7): check-instructions.js + loadConfig validate custom UNIVERSAL_INSTRUCTIONS_DIR
// ---------------------------------------------------------------------------
test('T3-09: check-instructions.js + loadConfig validate custom UNIVERSAL_INSTRUCTIONS_DIR & BOT_MODE=universal', async () => {
  const ws = createTempWorkspace('t3-09-');
  try {
    const defaultUniDir = join(REPO_ROOT, 'instructions-universal');
    assert.ok(existsSync(join(defaultUniDir, 'AGENTS.md')), 'instructions-universal/ must exist');
    cpSync(defaultUniDir, ws.instructionsDir, { recursive: true });

    const env = buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      TELEGRAM_BOT_TOKEN: undefined,
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '234567:zyxwvutsrqponmlkjihgfedcba',
      UNIVERSAL_INSTRUCTIONS_DIR: ws.instructionsDir,
    });

    const config = loadConfig(env);
    assert.equal(config.BOT_MODE, 'universal');
    assert.equal(config.UNIVERSAL_INSTRUCTIONS_DIR, ws.instructionsDir);

    const res = await runNodeSubprocess(['scripts/check-instructions.js'], { env });
    assert.equal(res.code, 0, `check-instructions.js failed: ${res.stderr}\n${res.stdout}`);
    assert.ok(res.stdout.includes(ws.instructionsDir), 'check-instructions.js must validate overridden universal dir');
    assert.match(res.stdout, /instructions/i);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-10 (F7 + F8): Dual-bot runtime parity on hostile vs explicit messages
// ---------------------------------------------------------------------------
test('T3-10: Dual-bot runtime parity: hostile message triggers moderation only in Moderator bot; explicit works in both', async () => {
  const ws = createTempWorkspace('t3-10-');
  try {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('safebrowsing.googleapis.com')) {
        return new Response(JSON.stringify({
          matches: [{ threatType: 'SOCIAL_ENGINEERING', threat: { url: 'https://evil-phish.example/login' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(url, opts);
    };
    ws.registerCleanup(() => {
      globalThis.fetch = originalFetch;
    });

    const harness = await createDualBotHarness(ws, {
      sharedEnv: {
        LINK_CHECK_ENABLED: 'true',
        GOOGLE_SAFE_BROWSING_API_KEY: 'test-gsb-key',
        ALGORITHMIC_MUTE_ENABLED: 'false',
      },
      llmHandler: (body) => {
        const hasModTools = getToolNames(body).includes('moderate_mute');
        if (hasModTools && getLatestUserText(body).includes('evil-phish.example')) {
          return {
            toolCalls: [{
              name: 'moderate_mute',
              arguments: { category: 'unsafe_link', seconds: 1800, deleteMessage: true, reason: 'Фишинг' },
            }],
          };
        }
        if (getToolMessages(body).length > 0) {
          return { text: 'SILENT' };
        }
        return { text: '4 :)' };
      },
    });

    const phishingMsg = makeGroupMessage({
      chatId: -1001,
      userId: 700,
      text: 'Смотри https://evil-phish.example/login',
      entities: [{ type: 'url', offset: 7, length: 31 }],
    });

    // (a) Universal bot stays completely silent with zero moderation side effects.
    const llmBeforeUni = harness.mockLlm.requests.length;
    await harness.sendToUniversal({ ...phishingMsg, message_id: 2001 });
    assert.equal(harness.mockLlm.requests.length, llmBeforeUni, 'Universal bot must not invoke LLM on non-explicit URL');
    assert.equal(harness.universal.bot.mutes.length, 0);
    assert.equal(harness.universal.bot.deletedMessages.length, 0);
    assert.equal(harness.universal.bot.sentMessages.length, 0);

    // (a) Moderator bot catches phishing link and moderates.
    const llmBeforeMod = harness.mockLlm.requests.length;
    await harness.sendToModerator({ ...phishingMsg, message_id: 2002 });
    assert.ok(
      harness.mockLlm.requests.length > llmBeforeMod || harness.moderator.bot.mutes.length > 0,
      'Moderator bot must trigger link-safety moderation review',
    );
    assert.ok(harness.moderator.bot.mutes.length >= 1, 'Moderator bot should mute phishing sender');

    // (b) Explicit helper request works in BOTH bots.
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, сколько будет 2+2?' }));
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 998, text: 'Тали, сколько будет 2+2?' }));
    assert.ok(collectBotTexts(harness.universal.bot, -1001).some((t) => t.includes('4')));
    assert.ok(collectBotTexts(harness.moderator.bot, -1001).some((t) => t.includes('4')));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-11 (F3 + F9): Moderator mode supports scope=universal writes while preserving /db & moderation
// ---------------------------------------------------------------------------
test('T3-11: Moderator mode admin_database supports scope=universal writes while preserving /db & moderation', async () => {
  const ws = createTempWorkspace('t3-11-');
  try {
    const observedResults = [];
    const harness = await createDualBotHarness(ws, {
      llmHandler: (body) => {
        const tools = getToolMessages(body);
        if (tools.length > 0) {
          observedResults.push(String(tools.at(-1).content));
          return { text: 'Записала :)' };
        }
        const text = getLatestUserText(body);
        if (text.includes('добавь в общую базу')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'add', scope: 'universal', text: 'дежурный @admin' },
            }],
          };
        }
        return {
          toolCalls: [{
            name: 'admin_database',
            arguments: { action: 'search', scope: 'both', query: 'дежурный' },
          }],
        };
      },
    });

    // Legacy /db command still works in moderator bot.
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 10, text: '/db on' }));
    assert.ok(collectBotTexts(harness.moderator.bot, -1001).some((t) => /SQL-заметки/i.test(t)));

    // L1 owner adds universal note via moderator bot (L2 admin is restricted to scope=chat).
    await harness.sendToModerator(makeGroupMessage({
      chatId: -1001,
      userId: 20,
      text: '/ai добавь в общую базу: дежурный @admin',
    }));

    // L3 user in chat -1002 reads it via universal bot.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1002,
      userId: 999,
      text: 'Тали, кто дежурный?',
    }));

    assert.match(observedResults.at(-1) || '', /дежурный @admin/);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-12 (F5 + F8): Universal mode read_context + admin_database search + web_search chained
// ---------------------------------------------------------------------------
test('T3-12: Universal mode chains read_context + admin_database search + web_search in one turn', async () => {
  const ws = createTempWorkspace('t3-12-');
  try {
    let observedTools = [];
    const toolOutputs = [];

    const harness = await createDualBotHarness(ws, {
      llmHandler: (body) => {
        observedTools = getToolNames(body);
        const tools = getToolMessages(body);
        if (tools.length > toolOutputs.length) {
          toolOutputs.push(String(tools.at(-1).content));
        }
        if (tools.length === 0) {
          return { toolCalls: [{ name: 'read_context', arguments: { limit: 10 } }] };
        }
        if (tools.length === 1) {
          return { toolCalls: [{ name: 'admin_database', arguments: { action: 'search', scope: 'both', query: 'релиз' } }] };
        }
        if (tools.length === 2) {
          return { toolCalls: [{ name: 'web_search', arguments: { query: 'Node.js 26 release' } }] };
        }
        return { text: 'Контекст и заметки проверила: релиз v2.4 на Node 26 :)' };
      },
    });

    harness.universal.notesDb.add({
      chatId: -1001,
      scope: 'chat',
      actorId: 10,
      text: 'Релиз v2.4 требует Node 26',
    });

    // Seed prior chat message into universal context.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 555,
      messageId: 3001,
      text: 'Обсуждали релиз v2.4 на созвоне',
    }));

    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 999,
      messageId: 3002,
      text: 'Тали, напомни контекст релиза, проверь заметки и поищи Node 26',
    }));

    for (const modTool of MODERATION_TOOLS) {
      assert.ok(!observedTools.includes(modTool));
    }
    assert.equal(toolOutputs.length, 3);
    assert.match(toolOutputs[0], /Обсуждали релиз v2\.4/);
    assert.match(toolOutputs[1], /Релиз v2\.4 требует Node 26/);
    assert.ok(toolOutputs[2].length > 0, 'web_search must return structured payload or handled error');
    assert.ok(collectBotTexts(harness.universal.bot, -1001).some((t) => t.includes('релиз v2.4 на Node 26')));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-13 (F1 + F7 + F8): Universal bot Pi sandbox + send_file + DB search in forum topic
// ---------------------------------------------------------------------------
test('T3-13: Universal bot Pi sandbox + send_file + DB search isolated to forum topic threadId=42', async () => {
  const ws = createTempWorkspace('t3-13-');
  try {
    const dbOutputs = [];
    const harness = await createDualBotHarness(ws, {
      llmHandler: (body) => {
        const tools = getToolMessages(body);
        if (tools.length === 1) {
          dbOutputs.push(String(tools[0].content));
        }
        if (tools.length === 0) {
          return { toolCalls: [{ name: 'admin_database', arguments: { action: 'search', scope: 'both', query: 'скрипт' } }] };
        }
        if (tools.length === 1) {
          return { toolCalls: [{ name: 'write', arguments: { path: 'report.txt', content: 'topic-42-ok' } }] };
        }
        if (tools.length === 2) {
          return { toolCalls: [{ name: 'bash', arguments: { command: 'cat report.txt' } }] };
        }
        if (tools.length === 3) {
          return { toolCalls: [{ name: 'send_file', arguments: { path: 'report.txt', caption: 'Отчёт топика 42' } }] };
        }
        return { text: 'Готово, файл в топике :)' };
      },
    });

    harness.universal.notesDb.add({
      chatId: -1001,
      scope: 'chat',
      actorId: 10,
      text: 'Скрипт должен создать report.txt',
    });

    await harness.sendToUniversal(makeTopicMessage({
      chatId: -1001,
      threadId: 42,
      userId: 999,
      isTopicRootReply: true,
      text: 'Тали, посмотри заметку про скрипт, сделай report.txt и пришли сюда',
    }));

    assert.match(dbOutputs[0] || '', /Скрипт должен создать report\.txt/);
    assert.ok(harness.worker.createdSessions.length >= 1);
    assert.ok(harness.worker.piToolCalls.some((c) => c.name === 'write'));
    assert.ok(harness.worker.piToolCalls.some((c) => c.name === 'bash'));

    assert.equal(harness.universal.bot.sentDocuments.length, 1);
    const doc = harness.universal.bot.sentDocuments[0];
    assert.equal(doc.filename, 'report.txt');
    assert.equal(doc.content.toString('utf8'), 'topic-42-ok');
    assert.equal(doc.opts.message_thread_id, 42);

    const topicStats = harness.universal.agent.getSessionStats(-1001, 42);
    const rootStats = harness.universal.agent.getSessionStats(-1001, 0);
    assert.ok(topicStats.turns >= 1, 'Topic 42 session must record the turn');
    assert.equal(rootStats.turns, 0, 'Root topic 0 session must remain isolated');
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-14 (F6 + F9): check.js + check-instructions.js + compose.yaml + package.json parity
// ---------------------------------------------------------------------------
test('T3-14: Repo check.js, check-instructions.js, package.json start:universal, and compose.yaml parity', async () => {
  const ws = createTempWorkspace('t3-14-');
  try {
    const checkRes = await runNodeSubprocess(['scripts/check.js']);
    assert.equal(checkRes.code, 0, `scripts/check.js failed: ${checkRes.stderr}`);

    const instrRes = await runNodeSubprocess(['scripts/check-instructions.js']);
    assert.equal(instrRes.code, 0, `scripts/check-instructions.js failed: ${instrRes.stderr}\n${instrRes.stdout}`);
    assert.match(instrRes.stdout, /instructions-universal/i);

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts['start:universal'], 'node --env-file-if-exists=.env src/main.js --mode universal');
    assert.match(pkg.engines.node, />=\s*26/);

    const compose = readFileSync(join(REPO_ROOT, 'compose.yaml'), 'utf8');
    assert.match(compose, /\n  bot-universal:/);
    assert.match(compose, /\.\/instructions-universal:\/app\/instructions-universal:ro/);
    // Preserve exact splits verified by test/docker.test.js.
    const sandbox = compose.split('\n  sandbox:')[1]?.split('\nnetworks:')[0] || '';
    assert.ok(sandbox.length > 0);
    assert.ok(!sandbox.includes('env_file:'));
    assert.ok(!sandbox.includes('TELEGRAM_BOT_TOKEN'));
    assert.ok(!sandbox.includes('UNIVERSAL_TELEGRAM_BOT_TOKEN'));
    assert.ok(!sandbox.includes('LLM_API_KEY'));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T3-15 (Wave 2): LLM-routed staff deletion + autonomous chat_memory + 1800s mute cap
// ---------------------------------------------------------------------------
test('T3-15: Moderator routes staff deletion to LLM, runs autonomous chat_memory, and caps moderate_mute at 1800s', async () => {
  const ws = createTempWorkspace('t3-15-');
  try {
    const harness = await createDualBotHarness(ws, {
      llmHandler: (body) => {
        const tools = getToolMessages(body);
        const userText = getLatestUserText(body);
        if (tools.length > 0) {
          if (userText.includes('удали')) return { text: 'Удалила сообщение :)' };
          return { text: 'Запомнила и замутила :)' };
        }
        if (userText.includes('удали это сообщение')) {
          return {
            toolCalls: [{ name: 'delete_message', arguments: { messageId: 1001, reason: 'staff order' } }],
          };
        }
        return {
          toolCalls: [
            { name: 'chat_memory', arguments: { action: 'remember', scope: 'chat', userId: 777, username: 'target777', category: 'fact', text: 'Repeated off-topic poster' } },
            { name: 'moderate_mute', arguments: { userId: 777, category: 'spam', seconds: 1800, reason: 'spam' } },
          ],
        };
      },
    });

    // 1. Seed a target message and send natural-language staff delete order -> MUST route through LLM (never fast-path bypass).
    await harness.sendToModerator(makeGroupMessage({ chatId: -1001, userId: 777, message_id: 1001, text: 'лишнее сообщение' }));
    await harness.sendToModerator({
      ...makeGroupMessage({ chatId: -1001, userId: 10, message_id: 1002, text: 'Тали, удали это сообщение' }),
      reply_to_message: { message_id: 1001, from: { id: 777, is_bot: false, first_name: 'Target' }, text: 'лишнее сообщение' },
    });
    assert.ok(harness.mockLlm.requests.length >= 1, 'Staff deletion order must go through LLM');
    assert.ok(harness.moderator.bot.deletedMessages.some((d) => d.messageId === 1001));

    // 2. Non-explicit moderator run executes autonomous chat_memory + moderate_mute capped at 1800s.
    const autoMsg = { chatId: -1001, chatType: 'supergroup', userId: 777, username: 'target777', messageId: 1003, text: 'спам тест', timestamp: Date.now(), revision: 1 };
    harness.moderator.context.add(autoMsg);
    await harness.moderator.agent.run({
      message: autoMsg,
      decision: { shouldInvoke: true, urgent: false },
      explicit: false,
      isAdmin: false,
    });
    const mems = harness.moderator.notesDb.searchMemories({ scope: 'chat', chatId: -1001, userId: 777, query: 'off-topic' });
    assert.equal(mems.chatMemories.length, 1);
    const muteCall = harness.moderator.bot.mutes.at(-1);
    assert.ok(muteCall);
    const lastModReq = harness.mockLlm.requests.at(-1);
    assert.equal(lastModReq.tools.find((t) => t.function?.name === 'moderate_mute')?.function?.parameters?.properties?.seconds?.maximum, 1800);
  } finally {
    await ws.cleanup();
  }
});
