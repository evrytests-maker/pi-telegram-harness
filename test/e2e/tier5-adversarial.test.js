import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { loadConfig, resolveBotToken } from '../../src/config.js';
import { ChatContext } from '../../src/context.js';
import { createAdminDatabaseTool } from '../../src/database-tool.js';
import { createBotApp } from '../../src/main.js';
import { PiModelManager } from '../../src/model-manager.js';
import { NotesDatabase } from '../../src/notes-db.js';
import { BotReportManager } from '../../src/reports.js';
import { TelegramController } from '../../src/telegram.js';
import {
  buildBaseEnv,
  createMockLlmServer,
  createMockTelegramBot,
  createMockWorkerClient,
  createTempWorkspace,
  makeCallbackQuery,
  makeEditedMessage,
  makeGroupMessage,
  makePhotoMessage,
} from './helpers.js';

const PORTABLE_REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const parseToolJson = async (tool, args) => JSON.parse((await tool.execute('t5-call', args)).content[0].text);

test('T5-01: resolveBotToken and TelegramController._botToken() trim whitespace and handle bypass/non-string inputs', async () => {
  const modTok = '111111:mod_secret_token_abcdefghij_12345';
  const uniTok = '222222:uni_secret_token_abcdefghij_12345';

  assert.equal(
    resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: '   ', TELEGRAM_BOT_TOKEN: modTok }),
    modTok,
  );
  assert.equal(
    resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: '\t\n ', TELEGRAM_BOT_TOKEN: '  ' }),
    '',
  );
  assert.equal(
    resolveBotToken({ BOT_MODE: 'moderator', TELEGRAM_BOT_TOKEN: '   ' }),
    '',
  );
  assert.equal(
    resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: ` ${uniTok} ` }),
    uniTok,
  );
  assert.equal(resolveBotToken(null), '');
  assert.equal(resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: 123 }), '');

  const bot = createMockTelegramBot({ id: 901, username: 'uni_tali' });
  const controller = new TelegramController({
    bot,
    config: {
      BOT_MODE: 'universal',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '   ',
      TELEGRAM_BOT_TOKEN: modTok,
      MAX_CONCURRENT_RUNS: 1,
      CHAT_QUEUE_MAX: 2,
    },
    botMode: 'universal',
    context: new ChatContext(),
    agent: { run: async () => 'ok' },
    worker: createMockWorkerClient(),
    logger: { info() {}, warn() {}, error() {} },
  });
  assert.equal(controller._botToken(), modTok);

  const fallbackBot = createMockTelegramBot({ id: 902, username: 'uni_tali_2' });
  fallbackBot.token = ` ${uniTok} `;
  const controllerBotFallback = new TelegramController({
    bot: fallbackBot,
    config: {
      BOT_MODE: 'universal',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '  \t ',
      TELEGRAM_BOT_TOKEN: '   ',
      MAX_CONCURRENT_RUNS: 1,
      CHAT_QUEUE_MAX: 2,
    },
    botMode: 'universal',
    context: new ChatContext(),
    agent: { run: async () => 'ok' },
    worker: createMockWorkerClient(),
    logger: { info() {}, warn() {}, error() {} },
  });
  assert.equal(controllerBotFallback._botToken(), uniTok);
  await controller.stop();
  await controllerBotFallback.stop();
});

test('T5-02: :memory: config never pollutes cwd or repo root with ./pi/ or ./error-reports/ and cleans up ephemeral dirs', async () => {
  const prevCwd = process.cwd();
  const tempEmptyCwd = mkdtempSync(join(tmpdir(), 'pi-t5-empty-cwd-'));
  const modTok = '111111:mod_secret_token_abcdefghij_12345';
  const uniTok = '222222:uni_secret_token_abcdefghij_12345';

  try {
    process.chdir(tempEmptyCwd);
    const cfg = loadConfig({
      ADMIN_IDS: '10',
      OWNER_IDS: '10',
      ALLOWED_CHAT_IDS: '-1001',
      LLM_API_KEY: 'test-llm-key',
      WORKER_TOKEN: 'w'.repeat(40),
      TELEGRAM_BOT_TOKEN: modTok,
      UNIVERSAL_TELEGRAM_BOT_TOKEN: uniTok,
      INSTRUCTIONS_DIR: join(PORTABLE_REPO_ROOT, 'instructions'),
      UNIVERSAL_INSTRUCTIONS_DIR: join(PORTABLE_REPO_ROOT, 'instructions-universal'),
      DATABASE_PATH: ':memory:',
      PROVIDER_PING_ENABLED: 'false',
    });

    const mgr = await PiModelManager.create(cfg);
    const mgrEphDir = mgr._ephemeralDir;
    assert.ok(mgrEphDir && existsSync(mgrEphDir));
    mgr.close();
    assert.equal(existsSync(mgrEphDir), false);

    const reports = new BotReportManager({ config: cfg });
    assert.equal(reports.settingsPath, null);
    reports.setShadowMode(true);
    assert.equal(reports.reportsDir.startsWith(tempEmptyCwd), false);

    const bot = createMockTelegramBot({ id: 903, username: 'uni_tali_mem' });
    const app = await createBotApp(cfg, {
      mode: 'universal',
      bot,
      worker: createMockWorkerClient(),
      startPolling: false,
    });
    const appEphDir = app.modelManager?._ephemeralDir;
    assert.ok(appEphDir && existsSync(appEphDir));
    await app.stop();
    assert.equal(existsSync(appEphDir), false);

    assert.equal(existsSync(join(tempEmptyCwd, 'pi')), false);
    assert.equal(existsSync(join(tempEmptyCwd, 'error-reports')), false);
    assert.equal(existsSync(join(PORTABLE_REPO_ROOT, 'pi')), false);
    assert.equal(existsSync(join(PORTABLE_REPO_ROOT, 'error-reports')), false);

    // Whitespace-only PI_AGENT_DIR / ERROR_REPORTS_DIR via loadConfig and direct bypass under :memory:
    const wsCfg = loadConfig({
      ADMIN_IDS: '10',
      OWNER_IDS: '10',
      ALLOWED_CHAT_IDS: '-1001',
      LLM_API_KEY: 'test-llm-key',
      WORKER_TOKEN: 'w'.repeat(40),
      TELEGRAM_BOT_TOKEN: modTok,
      UNIVERSAL_TELEGRAM_BOT_TOKEN: uniTok,
      INSTRUCTIONS_DIR: join(PORTABLE_REPO_ROOT, 'instructions'),
      UNIVERSAL_INSTRUCTIONS_DIR: join(PORTABLE_REPO_ROOT, 'instructions-universal'),
      DATABASE_PATH: ':memory:',
      PI_AGENT_DIR: '   ',
      ERROR_REPORTS_DIR: '   ',
      PROVIDER_PING_ENABLED: 'false',
    });
    assert.equal(wsCfg.PI_AGENT_DIR, '');
    assert.equal(wsCfg.ERROR_REPORTS_DIR, '');
    const wsCfgMgr = await PiModelManager.create(wsCfg);
    try {
      assert.ok(wsCfgMgr._ephemeralDir && existsSync(wsCfgMgr._ephemeralDir));
    } finally {
      wsCfgMgr.close();
    }
    const wsCfgReports = new BotReportManager({ config: wsCfg });
    assert.equal(wsCfgReports.settingsPath, null);
    assert.equal(wsCfgReports.reportsDir.startsWith(tempEmptyCwd), false);

    const directWsCfg = {
      DATABASE_PATH: ':memory:',
      PI_AGENT_DIR: '   ',
      ERROR_REPORTS_DIR: '   ',
      LLM_API_KEY: 'test-llm-key',
    };
    const directWsMgr = await PiModelManager.create(directWsCfg);
    try {
      assert.ok(directWsMgr._ephemeralDir && existsSync(directWsMgr._ephemeralDir));
    } finally {
      directWsMgr.close();
    }
    const directWsReports = new BotReportManager({
      config: directWsCfg,
      reportsDir: '   ',
      settingsPath: '   ',
    });
    assert.equal(directWsReports.settingsPath, null);
    assert.equal(directWsReports.reportsDir.startsWith(tempEmptyCwd), false);
    directWsReports.setShadowMode(true);
    const savedReport = directWsReports.saveErrorReport({ chatId: -1001, reporterId: 10, comment: 'ws check' });
    assert.equal(savedReport.filePath.startsWith(tempEmptyCwd), false);
    rmSync(directWsReports.reportsDir, { recursive: true, force: true });

    assert.equal(existsSync(join(tempEmptyCwd, '   ')), false);
    assert.equal(existsSync(join(tempEmptyCwd, 'pi')), false);
    assert.equal(existsSync(join(tempEmptyCwd, 'error-reports')), false);
    assert.equal(existsSync(join(PORTABLE_REPO_ROOT, '   ')), false);
    assert.equal(existsSync(join(PORTABLE_REPO_ROOT, 'pi')), false);
    assert.equal(existsSync(join(PORTABLE_REPO_ROOT, 'error-reports')), false);
  } finally {
    process.chdir(prevCwd);
    rmSync(tempEmptyCwd, { recursive: true, force: true });
  }
});

test('T5-03: NotesDatabase handles whitespace paths, 0-byte/corrupt/open-WAL/RO-WAL legacy DBs, null created_at, Unicode ё/е/NFD, double close, and tool bounds', async () => {
  const ws = createTempWorkspace('t5-03-');
  let roDir = null;
  let roDbPath = null;
  try {
    // 1. Whitespace-only paths resolve cleanly to ':memory:' / null without creating '   ' dirs
    const blankPathDb = new NotesDatabase({
      chatDbDir: '   ',
      universalDbPath: '\t\n ',
      legacyDbPath: '   ',
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    ws.registerCleanup(() => blankPathDb.close());
    assert.equal(blankPathDb.chatDbDir, ':memory:');
    assert.equal(blankPathDb.universalDbPath, ':memory:');
    assert.equal(blankPathDb.legacyDbPath, null);
    assert.equal(existsSync(join(PORTABLE_REPO_ROOT, '   ')), false);

    // 2. 0-byte legacy DB returns zero migration counts
    const zeroByteLegacy = join(ws.dir, 'zero.sqlite');
    writeFileSync(zeroByteLegacy, '');
    const zeroNotesDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      legacyDbPath: zeroByteLegacy,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
      autoMigrate: true,
    });
    ws.registerCleanup(() => zeroNotesDb.close());
    assert.deepEqual(zeroNotesDb.lastMigration, { migratedChats: 0, migratedNotes: 0, skippedNotes: 0 });

    // 3. Corrupt non-SQLite legacy DB fails closed with descriptive error without creating/corrupting chat/universal DBs
    const corruptLegacy = join(ws.dir, 'corrupt.sqlite');
    writeFileSync(corruptLegacy, 'NOT_A_VALID_SQLITE_HEADER_0000000');
    const cleanChatsDir = join(ws.dir, 'clean-chats');
    const cleanUniPath = join(ws.dir, 'clean-uni.sqlite');
    assert.throws(
      () => new NotesDatabase({
        chatDbDir: cleanChatsDir,
        universalDbPath: cleanUniPath,
        legacyDbPath: corruptLegacy,
        ownerIds: new Set([1]),
        autoMigrate: true,
      }),
      /Не удалось прочитать устаревшую базу/,
    );
    assert.equal(existsSync(cleanChatsDir), false);
    assert.equal(existsSync(cleanUniPath), false);

    // 4. Open WAL-mode legacy DB with uncheckpointed rows + NULL created_at migrates cleanly with created_at > 0
    const openWalPath = join(ws.dir, 'open-wal.sqlite');
    const openWriter = new DatabaseSync(openWalPath);
    openWriter.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE notes (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER);
      INSERT INTO notes (id, chat_id, actor_id, text, created_at) VALUES (1, -1001, 1, 'Uncheckpointed WAL note', NULL);
    `);
    const walChatsDir = join(ws.dir, 'wal-chats');
    const walUniPath = join(ws.dir, 'wal-uni.sqlite');
    const walNotesDb = new NotesDatabase({
      chatDbDir: walChatsDir,
      universalDbPath: walUniPath,
      legacyDbPath: openWalPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
      autoMigrate: true,
    });
    try {
      assert.equal(walNotesDb.lastMigration.migratedNotes, 1);
      const migrated = walNotesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes;
      assert.equal(migrated.length, 1);
      assert.equal(migrated[0].text, 'Uncheckpointed WAL note');
      assert(migrated[0].created_at > 0, `Expected non-zero created_at for NULL legacy row, got ${migrated[0].created_at}`);
    } finally {
      walNotesDb.close();
      openWriter.close();
    }

    // 5. Read-only (0o400) WAL-mode legacy DB inside read-only (0o500) directory migrates via immutable fallback
    roDir = join(ws.dir, 'ro-wal-dir');
    mkdirSync(roDir, { recursive: true });
    roDbPath = join(roDir, 'ro-legacy.sqlite');
    const roSeed = new DatabaseSync(roDbPath);
    roSeed.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE notes (id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER);
      INSERT INTO notes (id, chat_id, actor_id, text, created_at) VALUES (1, -2002, 1, 'RO WAL immutable note', 5000);
    `);
    roSeed.close();
    chmodSync(roDbPath, 0o400);
    chmodSync(roDir, 0o500);

    const roChatsDir = join(ws.dir, 'ro-chats');
    const roUniPath = join(ws.dir, 'ro-uni.sqlite');
    const roNotesDb = new NotesDatabase({
      chatDbDir: roChatsDir,
      universalDbPath: roUniPath,
      legacyDbPath: roDbPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
      autoMigrate: true,
    });
    try {
      assert.equal(roNotesDb.lastMigration.migratedNotes, 1);
      assert.equal(roNotesDb.list({ chatId: -2002, scope: 'chat' }).chatNotes[0].text, 'RO WAL immutable note');
    } finally {
      roNotesDb.close();
    }

    // 6. Cyrillic ё/е + NFC/NFD normalization, double close() idempotency, and post-close disk reopen
    const diskChatsDir = join(ws.dir, 'unicode-chats');
    const diskUniPath = join(ws.dir, 'unicode-uni.sqlite');
    const uDb = new NotesDatabase({
      chatDbDir: diskChatsDir,
      universalDbPath: diskUniPath,
      ownerIds: new Set([1]),
      staffIds: new Set([1]),
    });
    uDb.add({ chatId: -3003, scope: 'chat', actorId: 1, text: 'Ёжик в тумане' });
    uDb.add({ scope: 'universal', actorId: 1, text: `${'й'.normalize('NFD')}огурт свежий` });
    assert.equal(uDb.search({ chatId: -3003, scope: 'chat', query: 'ежик' }).chatNotes.length, 1);
    assert.equal(uDb.search({ scope: 'universal', query: 'йогурт' }).universalNotes.length, 1);

    uDb.close();
    uDb.close(); // idempotent double close
    assert.equal(uDb.list({ chatId: -3003, scope: 'both' }).chatNotes.length, 1);
    assert.equal(uDb.list({ chatId: -3003, scope: 'both' }).universalNotes.length, 1);

    // 7. createAdminDatabaseTool rejects query > 500 chars and non-integer noteId
    const l3Tool = createAdminDatabaseTool({
      notesDb: uDb,
      run: {
        explicit: true,
        isAdmin: false,
        isOwner: false,
        isCurrent: () => true,
        message: { chatId: -3003, userId: 55, anonymous: false },
      },
    });
    await assert.rejects(() => parseToolJson(l3Tool, { action: 'search', query: 'a'.repeat(501) }), /500/);
    await assert.rejects(() => parseToolJson(l3Tool, { action: 'search', query: 12345 }), /строк/i);
    for (const badId of [1.5, '1', NaN, 0, -1]) {
      await assert.rejects(() => parseToolJson(l3Tool, { action: 'read', noteId: badId }), /положительным числом/);
    }
    uDb.close();
  } finally {
    if (roDir && existsSync(roDir)) {
      try { chmodSync(roDir, 0o700); } catch { /* ignore */ }
    }
    if (roDbPath && existsSync(roDbPath)) {
      try { chmodSync(roDbPath, 0o600); } catch { /* ignore */ }
    }
    await ws.cleanup();
  }
});

test('T5-04: Universal mode @botname aliases, spoofed positive senderChatId, dynamic access sync, edited_message abort, forwarded media, and DM callbacks', async () => {
  const ws = createTempWorkspace('t5-04-');
  try {
  const mockLlm = await createMockLlmServer();
  ws.registerCleanup(() => mockLlm.close());

  const cfg = loadConfig(buildBaseEnv(ws, {
    BOT_MODE: 'universal',
    ADMIN_IDS: '10',
    OWNER_IDS: '10',
    ALLOWED_CHAT_IDS: '-1001',
    INSTRUCTIONS_DIR: join(PORTABLE_REPO_ROOT, 'instructions'),
    UNIVERSAL_INSTRUCTIONS_DIR: join(PORTABLE_REPO_ROOT, 'instructions-universal'),
    LLM_BASE_URL: mockLlm.baseUrl,
    EXPLICIT_COOLDOWN_MS: '1000',
    PROVIDER_PING_ENABLED: 'false',
  }));
  const modelManager = await PiModelManager.create(cfg);
  ws.registerCleanup(() => modelManager.close());

  const bot = createMockTelegramBot({ id: 999002, username: 'uni_tali', adminIds: [10, 999], ownerIds: [10] });
  const worker = createMockWorkerClient();
  const app = await createBotApp(cfg, {
    mode: 'universal',
    bot,
    modelManager,
    worker,
    startPolling: false,
  });
  ws.registerCleanup(() => app.stop());

  const drain = async () => {
    while (app.controller.tasks.size) {
      await Promise.allSettled([...app.controller.tasks]);
    }
  };

  // 1. @botname aliases
  for (const cmd of ['/report@uni_tali', '/db@uni_tali on', '/shadow@uni_tali on', '/help@other_bot', '/ai@other_bot расскажи']) {
    await bot.dispatchMessage(makeGroupMessage({ chatId: -1001, userId: 10, text: cmd }));
    await drain();
  }
  assert.equal(bot.sentMessages.length, 0);
  assert.equal(mockLlm.requests.length, 0);

  await bot.dispatchMessage(makeGroupMessage({ chatId: -1001, userId: 701, text: '/help@uni_tali' }));
  await drain();
  assert.equal(bot.sentMessages.length, 1);
  assert(bot.sentMessages[0].text.includes('Тали'));

  mockLlm.enqueue({ text: 'Ответ на /ai@uni_tali :)' });
  await bot.dispatchMessage(makeGroupMessage({ chatId: -1001, userId: 702, text: '/ai@uni_tali привет' }));
  await drain();
  assert.equal(mockLlm.requests.length, 1);
  assert(bot.sentMessages.at(-1).text.includes('Ответ на /ai@uni_tali'));

  // 2. Spoofed positive sender_chat.id=10 (matching OWNER_IDS=10), including defense-in-depth mutated adminSenderChatIds
  cfg.adminSenderChatIds.add(10);
  const spoofMsg = makeGroupMessage({
    chatId: -1001,
    userId: 10,
    text: '/status',
    sender_chat: { id: 10, type: 'supergroup', title: 'Spoofed' },
  });
  await bot.dispatchMessage(spoofMsg);
  await drain();
  assert(bot.sentMessages.at(-1).text.includes('Уровень 3'));

  // Verify HarnessAgent + admin_database rejects spoofed positive senderChatId even if adminSenderChatIds was mutated
  mockLlm.enqueue(
    { toolCalls: [{ name: 'admin_database', arguments: { action: 'add', scope: 'chat', text: 'spoofed write' } }] },
    { text: 'Denied' },
  );
  const spoofRunMsg = {
    chatId: -1001,
    chatType: 'supergroup',
    userId: 10,
    senderChatId: 10,
    anonymous: true,
    messageId: 8801,
    text: 'тали добавь заметку',
    timestamp: Date.now(),
    revision: 1,
  };
  app.context.add(spoofRunMsg);
  await app.agent.run({
    message: spoofRunMsg,
    decision: { shouldInvoke: false, urgent: false },
    explicit: true,
    isAdmin: false,
    isOwner: false,
  });
  const spoofToolOut = mockLlm.lastRequest().messages.findLast((m) => m.role === 'tool')?.content || '';
  assert(/error|admin|owner|администратор/i.test(spoofToolOut));
  assert.equal(app.notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 0);
  cfg.adminSenderChatIds.delete(10);

  // 3. Dynamic PiModelManager.setAccessLevel(999, 2) & removeAccessEntry(999) live sync
  const reqCountBeforeSync = mockLlm.requests.length;
  modelManager.setAccessLevel(999, 2);
  mockLlm.enqueue(
    { toolCalls: [{ name: 'admin_database', arguments: { action: 'add', scope: 'chat', text: 'Promoted L2 note' } }] },
    { text: 'Добавлено :)' },
  );
  await bot.dispatchMessage(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, запомни в чате: Promoted L2 note' }));
  await drain();
  assert.equal(app.notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 1);

  modelManager.removeAccessEntry(999);
  mockLlm.enqueue(
    { toolCalls: [{ name: 'admin_database', arguments: { action: 'add', scope: 'chat', text: 'Revoked L3 note' } }] },
    { text: 'Нет прав :)' },
  );
  await bot.dispatchMessage(makeGroupMessage({ chatId: -1001, userId: 703, text: 'other' })); // ensure user 999 has fresh turn
  // Bypass explicit cooldown using direct agent.run or wait? Wait: cooldown for user 999 is 1000ms; use HarnessAgent or wait 1050ms!
  await new Promise((r) => setTimeout(r, 1050));
  await bot.dispatchMessage(makeGroupMessage({ chatId: -1001, userId: 999, text: 'Тали, запомни еще: Revoked L3 note' }));
  await drain();
  assert.equal(app.notesDb.list({ chatId: -1001, scope: 'chat' }).chatNotes.length, 1);
  assert(mockLlm.requests.length > reqCountBeforeSync);

  // 4. edited_message: non-explicit -> explicit triggers LLM; in-flight explicit -> non-explicit aborts without publishing stale text
  const msgToEdit = makeGroupMessage({ chatId: -1001, userId: 704, messageId: 9001, text: 'обычное сообщение' });
  await bot.dispatchMessage(msgToEdit);
  await drain();
  const llmBeforeEdit1 = mockLlm.requests.length;
  mockLlm.enqueue({ text: 'Увидела правку :)' });
  await bot.dispatchEditedMessage(makeEditedMessage(msgToEdit, 'Тали, привет после правки'));
  await drain();
  assert.equal(mockLlm.requests.length, llmBeforeEdit1 + 1);
  assert(bot.sentMessages.at(-1).text.includes('Увидела правку'));

  const sentBeforeHang = bot.sentMessages.length;
  const inflightMsg = makeGroupMessage({ chatId: -1001, userId: 705, messageId: 9002, text: 'Тали, долгий запрос' });
  mockLlm.enqueue({ hang: true });
  const sendPromise = bot.dispatchMessage(inflightMsg);
  const hangDeadline = Date.now() + 5000;
  while (mockLlm.requests.length <= llmBeforeEdit1 + 1 && Date.now() < hangDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(mockLlm.requests.length, llmBeforeEdit1 + 2);
  await bot.dispatchEditedMessage(makeEditedMessage(inflightMsg, 'уже не к боту'));
  await sendPromise;
  await drain();
  assert.equal(bot.sentMessages.length, sentBeforeHang);

  // 5. Forwarded photo with "Тали, посмотри" -> 0 Vision, 0 OCR, 0 LLM calls
  const llmBeforeFwd = mockLlm.requests.length;
  const fwdPhoto = makePhotoMessage({
    chatId: -1001,
    userId: 706,
    caption: 'Тали, посмотри',
    forward_origin: { type: 'user', date: Math.floor(Date.now() / 1000) },
  });
  await bot.dispatchMessage(fwdPhoto);
  await drain();
  assert.equal(worker.visionCalls.length, 0);
  assert.equal(worker.ocrCalls.length, 0);
  assert.equal(mockLlm.requests.length, llmBeforeFwd);

  // 6. Private DM callback_query: unlisted user 777 rejected at whitelist gate; whitelisted L3 user 777 gets L1 alert on mdl: and group-only notice on mod:
  await bot.dispatchCallback(makeCallbackQuery({ chatId: 777, userId: 777, chatType: 'private', data: 'mdl:deadbeef' }));
  await drain();
  assert(/белым списком/i.test(bot.callbackAnswers.at(-1).opts.text || ''));

  modelManager.addWhitelistDm(777);
  await bot.dispatchCallback(makeCallbackQuery({ chatId: 777, userId: 777, chatType: 'private', data: 'mdl:deadbeef' }));
  await drain();
  assert.equal(bot.callbackAnswers.at(-1).opts.show_alert, true);
  assert(/L1|владел/i.test(bot.callbackAnswers.at(-1).opts.text || ''));

  await bot.dispatchCallback(makeCallbackQuery({ chatId: 777, userId: 777, chatType: 'private', data: 'mod:yes:0123456789abcdef01234567' }));
  await drain();
  assert(/группах|разрешён/i.test(bot.callbackAnswers.at(-1).opts.text || ''));
  modelManager.removeWhitelistDm(777);
  } finally {
    await ws.cleanup();
  }
});

test('T5-05: package.json test scripts, compose.yaml invariants, and repo hygiene + git status preservation', () => {
  const pkg = JSON.parse(readFileSync(join(PORTABLE_REPO_ROOT, 'package.json'), 'utf8'));
  assert(pkg.scripts.test.includes('test/*.test.js'));
  assert(pkg.scripts.test.includes('test/e2e/*.test.js'));
  assert.equal(pkg.scripts['test:e2e'], 'node --test test/e2e/*.test.js');
  assert.equal(pkg.scripts['start:universal'], 'node --env-file-if-exists=.env src/main.js --mode universal');

  const compose = readFileSync(join(PORTABLE_REPO_ROOT, 'compose.yaml'), 'utf8');
  assert(compose.includes('bot-universal:'));
  assert(compose.includes('\n  sandbox:'));
  assert(compose.includes('\nnetworks:'));
  assert(compose.indexOf('bot-universal:') < compose.indexOf('\n  sandbox:'));
  assert(compose.indexOf('\n  sandbox:') < compose.indexOf('\nnetworks:'));

  assert.equal(existsSync(join(PORTABLE_REPO_ROOT, 'pi')), false);
  assert.equal(existsSync(join(PORTABLE_REPO_ROOT, 'error-reports')), false);
  assert.equal(existsSync(join(PORTABLE_REPO_ROOT, '.agents')), false);

  const gitRes = spawnSync('git', ['status', '--short'], { cwd: PORTABLE_REPO_ROOT, encoding: 'utf8' });
  assert.equal(gitRes.status, 0);
  const statusText = gitRes.stdout;
  const required = ['scripts/setup-egress-firewall.sh', 'src/worker/vision-child.js', 'src/notes-db.js', 'instructions-universal/AGENTS.md'];
  for (const path of required) assert(existsSync(join(PORTABLE_REPO_ROOT, path)), path);
  const tracked = spawnSync('git', ['ls-files', '--error-unmatch', '--', ...required], { cwd: PORTABLE_REPO_ROOT, encoding: 'utf8' });
  assert.equal(tracked.status, 0, tracked.stderr);
  assert(!/^\?\?\s+pi\/?$/m.test(statusText));
});
