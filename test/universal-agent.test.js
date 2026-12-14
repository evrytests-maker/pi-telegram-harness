import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, resolveBotToken } from '../src/config.js';
import { createBotApp, parseCliArgs, startBot } from '../src/main.js';
import { HarnessAgent } from '../src/agent.js';
import { TelegramController } from '../src/telegram.js';
import { ChatContext } from '../src/context.js';
import { NotesDatabase } from '../src/notes-db.js';
import { AdminDatabase } from '../src/database.js';
import { MODERATION_TOOL_NAMES, UNIVERSAL_TOOL_NAMES } from '../src/tool-instructions.js';

function baseEnv(overrides = {}) {
  return {
    ADMIN_IDS: '10',
    OWNER_IDS: '10',
    ALLOWED_CHAT_IDS: '-1001,-1002',
    LLM_API_KEY: 'test-llm-key',
    WORKER_TOKEN: 'w'.repeat(40),
    LLM_MODEL: 'gpt-4.1-mini',
    ...overrides,
  };
}

function makeMockBot({ id = 999, username = 'uni_tali_bot', token = '' } = {}) {
  const handlers = [];
  const calls = {
    init: 0,
    setMyName: [],
    setMyCommands: [],
    sendMessage: [],
    sendDocument: [],
    setMessageReaction: [],
    deleteMessage: [],
    start: [],
    stop: 0,
  };
  let running = false;
  const bot = {
    token,
    botInfo: { id, username, first_name: 'tali', can_read_all_group_messages: true },
    api: {
      setMyName: async (name) => { calls.setMyName.push(name); },
      setMyCommands: async (cmds) => { calls.setMyCommands.push(cmds); },
      sendMessage: async (...args) => { calls.sendMessage.push(args); return { message_id: 700 + calls.sendMessage.length }; },
      editMessageText: async () => ({}),
      editMessageReplyMarkup: async () => ({}),
      sendDocument: async (...args) => { calls.sendDocument.push(args); return { message_id: 800 + calls.sendDocument.length }; },
      setMessageReaction: async (...args) => { calls.setMessageReaction.push(args); },
      deleteMessage: async (...args) => { calls.deleteMessage.push(args); },
      getFile: async () => ({ file_path: 'photos/test.jpg', file_size: 16 }),
    },
    on: (filter, handler) => handlers.push({ filter, handler }),
    catch: () => {},
    init: async () => { calls.init += 1; },
    start: async (opts) => { running = true; calls.start.push(opts); },
    stop: async () => { running = false; calls.stop += 1; },
    isRunning: () => running,
  };
  return { bot, handlers, calls };
}

function makeSseStreamServer(responder) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    requests.push(parsed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `chatcmpl-${requests.length}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: parsed.model || 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    await responder({ parsed, requests, send });
    res.end('data: [DONE]\n\n');
  });
  return { server, requests };
}

test('config supports BOT_MODE, universal token resolution, fail-closed checks, DB paths, and .env.example', () => {
  const uniOnlyToken = '222222:universal_secret_token_value_12345';
  const modToken = '111111:moderator_secret_token_value_12345';

  // Universal mode with UNIVERSAL_TELEGRAM_BOT_TOKEN only (TELEGRAM_BOT_TOKEN empty/omitted)
  const uniCfg = loadConfig(baseEnv({
    BOT_MODE: 'universal',
    TELEGRAM_BOT_TOKEN: '   ',
    UNIVERSAL_TELEGRAM_BOT_TOKEN: uniOnlyToken,
    DATABASE_PATH: '/var/lib/tali/moderation.sqlite',
  }));
  assert.equal(uniCfg.BOT_MODE, 'universal');
  assert.equal(uniCfg.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(uniCfg.UNIVERSAL_TELEGRAM_BOT_TOKEN, uniOnlyToken);
  assert.equal(uniCfg.activeBotToken, uniOnlyToken);
  assert.equal(resolveBotToken(uniCfg), uniOnlyToken);
  assert.equal(uniCfg.UNIVERSAL_INSTRUCTIONS_DIR, './instructions-universal');
  assert.equal(uniCfg.CHAT_DATABASE_DIR, '/var/lib/tali/chats');
  assert.equal(uniCfg.UNIVERSAL_DATABASE_PATH, '/var/lib/tali/universal.sqlite');

  // Universal mode falls back to TELEGRAM_BOT_TOKEN when UNIVERSAL_TELEGRAM_BOT_TOKEN omitted
  const fallbackCfg = loadConfig(baseEnv({
    BOT_MODE: 'universal',
    TELEGRAM_BOT_TOKEN: modToken,
    DATABASE_PATH: ':memory:',
  }));
  assert.equal(fallbackCfg.activeBotToken, modToken);
  assert.equal(fallbackCfg.CHAT_DATABASE_DIR, ':memory:');
  assert.equal(fallbackCfg.UNIVERSAL_DATABASE_PATH, ':memory:');

  // resolveBotToken trims whitespace-only tokens and non-strings when called directly
  assert.equal(resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: '   ', TELEGRAM_BOT_TOKEN: modToken }), modToken);
  assert.equal(resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: '\t\n ', TELEGRAM_BOT_TOKEN: '  ' }), '');
  assert.equal(resolveBotToken({ BOT_MODE: 'moderator', TELEGRAM_BOT_TOKEN: '   ' }), '');
  assert.equal(resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: ` ${uniOnlyToken} ` }), uniOnlyToken);
  assert.equal(resolveBotToken(null), '');
  assert.equal(resolveBotToken({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: 123 }), '');

  // Universal mode fails closed when both tokens are missing
  assert.throws(
    () => loadConfig(baseEnv({ BOT_MODE: 'universal' })),
    /UNIVERSAL_TELEGRAM_BOT_TOKEN or TELEGRAM_BOT_TOKEN/,
  );

  // Moderator mode requires TELEGRAM_BOT_TOKEN even if UNIVERSAL_TELEGRAM_BOT_TOKEN is set
  assert.throws(
    () => loadConfig(baseEnv({ BOT_MODE: 'moderator', UNIVERSAL_TELEGRAM_BOT_TOKEN: uniOnlyToken })),
    /TELEGRAM_BOT_TOKEN/,
  );

  // Malformed token error must never leak the supplied secret
  const badSecret = '123:leaked_bad_secret!';
  assert.throws(
    () => loadConfig(baseEnv({ BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: badSecret })),
    (err) => !err.message.includes(badSecret),
  );

  // Invalid BOT_MODE values (including empty string) must fail closed
  for (const badMode of ['hybrid', 'admin', '']) {
    assert.throws(() => loadConfig(baseEnv({ BOT_MODE: badMode, TELEGRAM_BOT_TOKEN: modToken })), /BOT_MODE/);
  }

  // .env.example documents all new variables
  const envExample = readFileSync('.env.example', 'utf8');
  for (const key of ['BOT_MODE', 'UNIVERSAL_TELEGRAM_BOT_TOKEN', 'UNIVERSAL_INSTRUCTIONS_DIR', 'CHAT_DATABASE_DIR', 'UNIVERSAL_DATABASE_PATH']) {
    assert(envExample.includes(`${key}=`), `.env.example must document ${key}`);
  }
});

test('src/main.js supports CLI parsing, invalid --mode exit, and mock-start in both universal and moderator modes', async () => {
  assert.deepEqual(parseCliArgs([]), { mode: null });
  assert.deepEqual(parseCliArgs(['--mode', 'universal']), { mode: 'universal' });
  assert.deepEqual(parseCliArgs(['--mode=moderator']), { mode: 'moderator' });
  assert.throws(() => parseCliArgs(['--mode', 'bogus']), /mode/i);
  assert.throws(() => parseCliArgs(['--mode']), /mode/i);

  const cliBad = spawnSync(process.execPath, ['src/main.js', '--mode', 'bogus'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, ...baseEnv({ TELEGRAM_BOT_TOKEN: '111111:moderator_secret_token_value_12345' }) },
  });
  assert.notEqual(cliBad.status, 0);
  assert.match(cliBad.stderr, /mode|BOT_MODE/i);

  const dir = mkdtempSync(join(tmpdir(), 'tali-main-'));
  try {
    const legacyDbPath = join(dir, 'moderation.sqlite');
    const piDir = join(dir, 'pi');
    const chatDbDir = join(dir, 'chats');
    const universalDbPath = join(dir, 'universal.sqlite');
    const legacyRaw = new DatabaseSync(legacyDbPath);
    legacyRaw.exec(`
      CREATE TABLE chats (chat_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE warnings (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, user_id INTEGER NOT NULL, actor_id INTEGER NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER);
      INSERT INTO chats (chat_id, enabled) VALUES (-1001, 1);
      INSERT INTO notes (chat_id, actor_id, text, created_at) VALUES (-1001, 10, 'Migrated legacy rule', 1000);
      INSERT INTO warnings (chat_id, user_id, actor_id, reason, created_at) VALUES (-1001, 55, 10, 'kept intact', 1000);
    `);
    legacyRaw.close();

    const uniBot = makeMockBot({ id: 901, username: 'uni_tali' });
    const modBot = makeMockBot({ id: 902, username: 'mod_tali' });
    const sharedEnv = baseEnv({
      TELEGRAM_BOT_TOKEN: '111111:moderator_secret_token_value_12345',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_secret_token_value_12345',
      DATABASE_PATH: legacyDbPath,
      CHAT_DATABASE_DIR: chatDbDir,
      UNIVERSAL_DATABASE_PATH: universalDbPath,
      PI_AGENT_DIR: piDir,
      PROVIDER_PING_ENABLED: 'false',
    });

    const uniApp = await createBotApp(sharedEnv, {
      mode: 'universal',
      bot: uniBot.bot,
      worker: { ping: async () => true },
      startPolling: false,
    });
    assert.equal(uniApp.botMode, 'universal');
    assert.equal(uniApp.config.activeBotToken, '222222:universal_secret_token_value_12345');
    assert.equal(uniApp.database, null);
    assert.equal(uniApp.detector, null);
    assert.equal(uniApp.linkSafety, null);
    assert.equal(uniApp.reports, null);
    assert.equal(uniApp.moderation, null);
    assert.equal(uniApp.controller.emergencySwarm, null);
    assert.equal(uniBot.calls.init, 1);
    assert.equal(uniBot.calls.start.length, 0);
    assert.deepEqual(
      uniBot.calls.setMyCommands[0].map((c) => c.command),
      ['ai', 'id', 'cancel', 'help', 'status', 'models', 'whitelist', 'context'],
    );
    // Legacy notes migrated non-destructively into per-chat DB
    const migrated = uniApp.notesDb.list({ chatId: -1001, scope: 'chat' });
    assert.equal(migrated.chatNotes.length, 1);
    assert.equal(migrated.chatNotes[0].text, 'Migrated legacy rule');
    await uniApp.stop();
    // Idempotent stop
    await uniApp.stop();

    const modApp = await startBot(sharedEnv, {
      mode: 'moderator',
      bot: modBot.bot,
      worker: { ping: async () => true },
      startPolling: true,
      registerSignals: true,
    });
    assert.equal(modApp.botMode, 'moderator');
    assert.equal(modApp.config.activeBotToken, '111111:moderator_secret_token_value_12345');
    assert.ok(modApp.database instanceof AdminDatabase);
    assert.ok(modApp.detector);
    assert.ok(modApp.reports);
    assert.ok(modApp.moderation);
    assert.ok(modApp.controller.emergencySwarm);
    assert.equal(modBot.calls.start.length, 1);
    assert(modBot.calls.setMyCommands[0].some((c) => c.command === 'report'));
    assert(modBot.calls.setMyCommands[0].some((c) => c.command === 'shadow'));
    assert(modBot.calls.setMyCommands[0].some((c) => c.command === 'db'));
    // Legacy moderation warnings table untouched
    assert.equal(modApp.database.warnings(-1001, 55).length, 1);
    await modApp.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBotApp fails closed on cross-mode token mismatch and closes SQLite handles on mid-init failure', async () => {
  const uniOnlyCfg = loadConfig(baseEnv({
    BOT_MODE: 'universal',
    UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_secret_token_value_12345',
    DATABASE_PATH: ':memory:',
    PROVIDER_PING_ENABLED: 'false',
  }));

  // 1. Pre-loaded universal config with mode='moderator' must fail closed instead of leaking UNIVERSAL_TELEGRAM_BOT_TOKEN
  await assert.rejects(
    () => createBotApp(uniOnlyCfg, {
      mode: 'moderator',
      bot: makeMockBot({ id: 903, username: 'mod_tali' }).bot,
      worker: { ping: async () => true },
      startPolling: false,
    }),
    /TELEGRAM_BOT_TOKEN/,
  );

  // 2. Mid-init failure (e.g., bot.init rejects) closes notesDb and database cleanly
  const mockModelManager = {
    setHealthMonitor: () => {},
    settleCredentialWrites: async () => {},
    getActive: () => ({ model: { provider: 'openai', id: 'gpt-4.1-mini' }, thinkingLevel: 'off' }),
  };

  const uniNotesDb = new NotesDatabase({
    chatDbDir: ':memory:',
    universalDbPath: ':memory:',
    ownerIds: uniOnlyCfg.ownerIds,
    staffIds: uniOnlyCfg.staffIds,
  });
  uniNotesDb.add({ scope: 'universal', actorId: 10, text: 'open handle before init failure' });
  assert.notEqual(uniNotesDb._universal, null);
  let uniNotesCloseCount = 0;
  const origUniClose = uniNotesDb.close.bind(uniNotesDb);
  uniNotesDb.close = () => {
    uniNotesCloseCount += 1;
    return origUniClose();
  };

  const failingBot = makeMockBot({ id: 904, username: 'fail_tali' }).bot;
  failingBot.init = async () => { throw new Error('Telegram init boom'); };

  await assert.rejects(
    () => createBotApp(uniOnlyCfg, {
      mode: 'universal',
      bot: failingBot,
      notesDb: uniNotesDb,
      modelManager: mockModelManager,
      worker: { ping: async () => true },
      startPolling: false,
    }),
    /Telegram init boom/,
  );
  assert.equal(uniNotesCloseCount, 1);
  assert.equal(uniNotesDb._universal, null);
  assert.equal(uniNotesDb._chatDbs.size, 0);

  // Also verify moderator mode mid-init failure closes both AdminDatabase and NotesDatabase
  const modCfg = loadConfig(baseEnv({
    BOT_MODE: 'moderator',
    TELEGRAM_BOT_TOKEN: '111111:moderator_secret_token_value_12345',
    DATABASE_PATH: ':memory:',
    PROVIDER_PING_ENABLED: 'false',
  }));
  const modNotesDb = new NotesDatabase({
    chatDbDir: ':memory:',
    universalDbPath: ':memory:',
    ownerIds: modCfg.ownerIds,
    staffIds: modCfg.staffIds,
  });
  modNotesDb.add({ scope: 'universal', actorId: 10, text: 'open mod handle' });
  const modAdminDb = new AdminDatabase(':memory:', modCfg.ownerIds, modCfg.staffIds, { notesDb: modNotesDb });
  let modNotesCloseCount = 0;
  let modAdminCloseCount = 0;
  const origModNotesClose = modNotesDb.close.bind(modNotesDb);
  const origModAdminClose = modAdminDb.close.bind(modAdminDb);
  modNotesDb.close = () => {
    modNotesCloseCount += 1;
    return origModNotesClose();
  };
  modAdminDb.close = () => {
    modAdminCloseCount += 1;
    return origModAdminClose();
  };

  await assert.rejects(
    () => createBotApp(modCfg, {
      mode: 'moderator',
      bot: failingBot,
      database: modAdminDb,
      notesDb: modNotesDb,
      modelManager: mockModelManager,
      worker: { ping: async () => true },
      startPolling: false,
    }),
    /Telegram init boom/,
  );
  assert.equal(modAdminCloseCount, 1);
  assert.equal(modNotesCloseCount, 1);
  assert.equal(modNotesDb._universal, null);
  assert.equal(modNotesDb._chatDbs.size, 0);
  assert.equal(existsSync('pi'), false);
  assert.equal(existsSync('error-reports'), false);
});

test('Universal HarnessAgent exposes exact 12 non-moderation tools, preserves sandbox/web/send_file/vision/sessions, and enforces L3 read vs L1/L2 write DB RBAC', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tali-uni-agent-'));
  const { server, requests } = makeSseStreamServer(async ({ parsed, requests: reqs, send }) => {
    const idx = reqs.length;
    const lastMsg = parsed.messages.at(-1);
    if (lastMsg?.role === 'tool') {
      send({ role: 'assistant', content: `TOOL_RESULT:${lastMsg.content}` });
      send({}, 'stop');
      return;
    }
    if (idx === 1) {
      // L3 explicit user writes to chat/universal DB -> must fail; search -> must succeed
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_l3_add', type: 'function', function: { name: 'admin_database', arguments: '{"action":"add","scope":"universal","text":"hack"}' } }],
      });
      send({}, 'tool_calls');
      return;
    }
    if (idx === 3) {
      // L3 explicit user searches both DBs
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_l3_search', type: 'function', function: { name: 'admin_database', arguments: '{"action":"search","scope":"both","query":"shared"}' } }],
      });
      send({}, 'tool_calls');
      return;
    }
    if (idx === 6) {
      // send_file test
      send({
        role: 'assistant',
        tool_calls: [{ index: 0, id: 'call_send', type: 'function', function: { name: 'send_file', arguments: '{"path":"out.txt","caption":"done"}' } }],
      });
      send({}, 'tool_calls');
      return;
    }
    send({ role: 'assistant', content: 'Готово :)' });
    send({}, 'stop');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  let uniNotesDb;
  let modNotesDb;
  try {
    const chatDbDir = join(dir, 'chats');
    const universalDbPath = join(dir, 'universal.sqlite');
    const ownerIds = new Set([10]);
    const staffIds = new Set([10, 20]);

    uniNotesDb = new NotesDatabase({ chatDbDir, universalDbPath, ownerIds, staffIds });
    modNotesDb = new NotesDatabase({ chatDbDir, universalDbPath, ownerIds, staffIds });

    // Seed universal note from moderator bot and chat notes in two separate chats
    modNotesDb.add({ scope: 'universal', actorId: 20, text: 'Shared universal knowledge base entry' });
    modNotesDb.add({ chatId: -1001, scope: 'chat', actorId: 20, text: 'Chat 1001 shared note' });
    modNotesDb.add({ chatId: -1002, scope: 'chat', actorId: 20, text: 'Chat 1002 isolated secret' });

    const uniConfig = loadConfig(baseEnv({
      BOT_MODE: 'universal',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_secret_token_value_12345',
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      CHAT_DATABASE_DIR: chatDbDir,
      UNIVERSAL_DATABASE_PATH: universalDbPath,
      SANDBOX_ENABLED: 'true',
    }));

    const sentDocs = [];
    const context = new ChatContext();
    const agent = new HarnessAgent({
      config: uniConfig,
      botMode: 'universal',
      context,
      notesDb: uniNotesDb,
      worker: {
        createPiSession: async (allowed) => ({ id: 'pi-uni-1', tools: allowed }),
        executePiTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        readPiFile: async () => ({ filename: 'out.txt', size: 5, contentBase64: Buffer.from('hello').toString('base64') }),
        closePiSession: async () => ({}),
      },
      api: {
        sendDocument: async (...args) => { sentDocs.push(args); return { message_id: 501 }; },
      },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    // 1. L3 explicit user with direct insult -> NO moderation tools, NO self-defense mute, exact 12 tools, L3 add rejected
    const l3InsultMsg = { chatId: -1001, chatType: 'supergroup', userId: 77, messageId: 1, text: 'тали ты тупая дура', authoredText: 'тали ты тупая дура', timestamp: Date.now(), revision: 1 };
    context.add(l3InsultMsg);
    const r1 = await agent.run({ message: l3InsultMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    assert(r1.includes('TOOL_RESULT:'));
    assert(/admin|owner|администратор/i.test(r1));
    const toolNames = requests[0].tools.map((t) => t.function.name).sort();
    assert.deepEqual(toolNames, [...UNIVERSAL_TOOL_NAMES].sort());
    assert.equal(toolNames.includes('chat_memory'), false);
    for (const modTool of MODERATION_TOOL_NAMES) {
      assert.equal(toolNames.includes(modTool), false, `Universal mode must exclude ${modTool}`);
    }
    // Verify universal payload includes universalKnowledge + chatKnowledge in untrustedTelegramData (never chatMemory or trustedServerMetadata)
    const firstUserMsg = requests[0].messages.find((m) => m.role === 'user');
    const uniPayload = JSON.parse(typeof firstUserMsg.content === 'string'
      ? firstUserMsg.content
      : firstUserMsg.content.map((p) => p?.text || '').join(''));
    assert.equal('universalKnowledge' in uniPayload.trustedServerMetadata, false);
    assert.equal('chatKnowledge' in uniPayload.trustedServerMetadata, false);
    assert.equal('chatMemory' in uniPayload.trustedServerMetadata, false);
    assert.equal('chatMemory' in uniPayload.untrustedTelegramData, false);
    assert.deepEqual(uniPayload.untrustedTelegramData.universalKnowledge.map((n) => n.text), ['Shared universal knowledge base entry']);
    assert.deepEqual(uniPayload.untrustedTelegramData.chatKnowledge.map((n) => n.text), ['Chat 1001 shared note']);
    // Verify universal instructions loaded (no moderation sections)
    assert(!requests[0].messages[0].content.includes('ping_admin'));
    assert(!requests[0].messages[0].content.includes('emergency_mute'));

    // 2. L3 search across both DBs reads universal note + chat -1001 note, never leaks chat -1002
    const l3SearchMsg = { chatId: -1001, chatType: 'supergroup', userId: 77, messageId: 2, text: 'тали найди заметки', timestamp: Date.now(), revision: 1 };
    context.add(l3SearchMsg);
    const r2 = await agent.run({ message: l3SearchMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    assert(r2.includes('Shared universal knowledge base entry'));
    assert(r2.includes('Chat 1001 shared note'));
    assert(!r2.includes('Chat 1002 isolated secret'));

    // 3. Even emergencyMode=true in universal mode has zero moderation tools
    await agent.run({ message: l3InsultMsg, decision: { shouldInvoke: true, urgent: true }, explicit: false, emergencyMode: true, isAdmin: true });
    const emgToolNames = requests.at(-1).tools.map((t) => t.function.name);
    for (const modTool of MODERATION_TOOL_NAMES) {
      assert.equal(emgToolNames.includes(modTool), false);
    }

    // 4. send_file works & explicit Vision attaches image
    const imgMsg = { chatId: -1001, chatType: 'supergroup', userId: 77, messageId: 3, text: 'тали отправь файл и посмотри', timestamp: Date.now(), revision: 1 };
    context.add(imgMsg);
    const progressEvents = [];
    const r4 = await agent.run({
      message: imgMsg,
      decision: { shouldInvoke: false, urgent: false },
      explicit: true,
      isAdmin: false,
      images: [{ type: 'image', mimeType: 'image/png', data: Buffer.from('png').toString('base64') }],
      onProgress: (ev) => progressEvents.push(ev),
    });
    assert(r4.includes('TOOL_RESULT:'));
    assert.equal(sentDocs.length, 1);
    assert(progressEvents.some((e) => e.type === 'tool' && e.toolName === 'send_file'));
    const visionUserMsg = requests[5].messages.findLast((m) => m.role === 'user');
    assert(Array.isArray(visionUserMsg.content) && visionUserMsg.content.some((p) => p.type === 'image_url'));

    // 5. isAutomaticForward hides admin_database and Pi sandbox
    const fwdMsg = { chatId: -1001, chatType: 'supergroup', userId: 777000, anonymous: true, isAutomaticForward: true, messageId: 4, text: 'тали пост канала', timestamp: Date.now(), revision: 1 };
    context.add(fwdMsg);
    await agent.run({ message: fwdMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    const fwdToolNames = requests.at(-1).tools.map((t) => t.function.name);
    assert.equal(fwdToolNames.includes('admin_database'), false);
    assert.equal(fwdToolNames.includes('bash'), false);

    // 6. Moderator mode also exposes admin_database to L3 explicit user with real NotesDatabase
    const modConfig = loadConfig(baseEnv({
      BOT_MODE: 'moderator',
      TELEGRAM_BOT_TOKEN: '111111:moderator_secret_token_value_12345',
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      CHAT_DATABASE_DIR: chatDbDir,
      UNIVERSAL_DATABASE_PATH: universalDbPath,
    }));
    const modAgent = new HarnessAgent({
      config: modConfig,
      botMode: 'moderator',
      context,
      notesDb: modNotesDb,
      moderation: { ping: async () => ({ notified: true }) },
      worker: { createPiSession: async () => ({ id: 'pi-m', tools: [] }), closePiSession: async () => ({}) },
    });
    await modAgent.run({ message: l3SearchMsg, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false, isOwner: false });
    const modL3ToolNames = requests.at(-1).tools.map((t) => t.function.name);
    assert.equal(modL3ToolNames.includes('admin_database'), true);
    assert.equal(modL3ToolNames.includes('chat_memory'), true);
    assert.equal(modL3ToolNames.includes('ping_admin'), false);

    // 7. Universal mode shares sandbox session per chat+topic across users while isolating different topics and chats
    let uniPiSeq = 0;
    const uniPiCalls = [];
    const { server: lsServer } = makeSseStreamServer(async ({ parsed, send }) => {
      if (parsed.messages.some((m) => m.role === 'tool')) {
        send({ role: 'assistant', content: 'готово' });
        send({}, 'stop');
      } else {
        send({ role: 'assistant', tool_calls: [{ index: 0, id: 'c_ls', type: 'function', function: { name: 'ls', arguments: '{"path":"."}' } }] });
        send({}, 'tool_calls');
      }
    });
    await new Promise((resolve) => lsServer.listen(0, '127.0.0.1', resolve));
    try {
      const lsConfig = loadConfig(baseEnv({
        BOT_MODE: 'universal',
        UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_secret_token_value_12345',
        LLM_BASE_URL: `http://127.0.0.1:${lsServer.address().port}/v1`,
        CHAT_DATABASE_DIR: chatDbDir,
        UNIVERSAL_DATABASE_PATH: universalDbPath,
        SANDBOX_ENABLED: 'true',
      }));
      const lsAgent = new HarnessAgent({
        config: lsConfig,
        botMode: 'universal',
        context,
        notesDb: uniNotesDb,
        worker: {
          createPiSession: async (allowed, opts) => {
            uniPiCalls.push(opts);
            const id = opts?.sessionId || `uni-sess-${++uniPiSeq}`;
            return { id, tools: allowed, reused: Boolean(opts?.sessionId) };
          },
          executePiTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
          closePiSession: async () => ({}),
        },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      });
      const u1 = { chatId: -1001, threadId: 0, chatType: 'supergroup', userId: 77, messageId: 40, text: 'тали ls', timestamp: Date.now(), revision: 1 };
      const u2 = { chatId: -1001, threadId: 0, chatType: 'supergroup', userId: 88, messageId: 41, text: 'тали ls 2', timestamp: Date.now(), revision: 1 };
      const t9 = { chatId: -1001, threadId: 9, chatType: 'supergroup', userId: 77, messageId: 42, text: 'тали ls topic 9', timestamp: Date.now(), revision: 1 };
      const c2 = { chatId: -1002, threadId: 0, chatType: 'supergroup', userId: 77, messageId: 43, text: 'тали ls chat 2', timestamp: Date.now(), revision: 1 };
      context.add(u1); context.add(u2); context.add(t9); context.add(c2);
      await lsAgent.run({ message: u1, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
      await lsAgent.run({ message: u2, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true });
      await lsAgent.run({ message: t9, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
      await lsAgent.run({ message: c2, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: false });
      assert.equal(lsAgent.piSessions.get('-1001:0'), 'uni-sess-1');
      assert.equal(uniPiCalls[1].sessionId, 'uni-sess-1');
      assert.equal(uniPiCalls[1].privileged, true);
      assert.equal(lsAgent.piSessions.get('-1001:9'), 'uni-sess-2');
      assert.equal(lsAgent.piSessions.get('-1002:0'), 'uni-sess-3');
      await lsAgent.close();
    } finally {
      lsServer.closeAllConnections();
      await new Promise((resolve) => lsServer.close(resolve));
    }

    await agent.close();
    await modAgent.close();
  } finally {
    uniNotesDb?.close();
    modNotesDb?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Universal TelegramController ignores moderation commands/callbacks/direct orders/background OCR and uses UNIVERSAL_TELEGRAM_BOT_TOKEN for explicit Vision', async () => {
  const { bot, handlers, calls } = makeMockBot({ id: 901, username: 'uni_tali' });
  const uniToken = '222222:universal_secret_token_value_12345';
  const modToken = '111111:moderator_secret_token_value_12345';
  const config = loadConfig(baseEnv({
    BOT_MODE: 'universal',
    TELEGRAM_BOT_TOKEN: modToken,
    UNIVERSAL_TELEGRAM_BOT_TOKEN: uniToken,
    ADMIN_IDS: '10,11,12',
    OWNER_IDS: '10,11,12',
    ALLOWED_CHAT_IDS: '-1001',
    OCR_ENABLED: 'true',
    EXPLICIT_COOLDOWN_MS: '1000',
  }));
  const context = new ChatContext();
  const agentRuns = [];
  let ocrCalls = 0;
  let detectorCalls = 0;
  let linkChecks = 0;
  let moderationCalls = 0;
  const modelCalls = [];
  const notesDb = new NotesDatabase({ chatDbDir: ':memory:', universalDbPath: ':memory:', ownerIds: config.ownerIds, staffIds: config.staffIds });

  const controller = new TelegramController({
    bot,
    config,
    botMode: 'universal',
    context,
    notesDb,
    detector: { observe: () => { detectorCalls += 1; return { shouldInvoke: true, urgent: true }; } },
    linkSafety: { checkMessage: async () => { linkChecks += 1; return {}; } },
    moderation: {
      ping: async () => { moderationCalls += 1; },
      staffModerate: async () => { moderationCalls += 1; },
      deleteMessages: async () => { moderationCalls += 1; },
      confirm: async () => { moderationCalls += 1; },
    },
    worker: {
      ocr: async () => { ocrCalls += 1; return { text: 'bad', confidence: 99 }; },
      prepareVision: async (buf) => ({ type: 'image', mimeType: 'image/png', data: buf.toString('base64') }),
    },
    modelManager: {
      getActive: () => ({ model: { provider: 'openai', id: 'gpt-4.1-mini' }, thinkingLevel: 'off' }),
      renderHome: async () => ({ text: 'Models Menu', reply_markup: { inline_keyboard: [] } }),
      renderContextMenu: async () => ({ text: 'Context Menu', reply_markup: { inline_keyboard: [] } }),
      getCallbackOp: () => 'refresh',
      handleCallback: async (id) => { modelCalls.push(id); return { toast: 'Refreshed', view: { text: 'Updated', reply_markup: { inline_keyboard: [] } } }; },
      clearPendingInput: () => false,
    },
    agent: {
      getSessionStats: () => ({ turns: 1, estimatedTokens: 120, maxContextTokens: 48000, compactions: 0 }),
      run: async (run) => { agentRuns.push(run); return 'Привет из универсального режима :)'; },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  controller.install();
  const msgHandler = handlers.find((h) => Array.isArray(h.filter)).handler;
  const cbHandler = handlers.find((h) => h.filter === 'callback_query:data').handler;

  const sendMsg = async (msg) => {
    await msgHandler({ message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 10, first_name: 'Owner' }, date: Math.floor(Date.now() / 1000), ...msg } });
    while (controller.tasks.size) await Promise.allSettled([...controller.tasks]);
  };

  // 1. All moderation commands + /db are silently ignored (even for L1 owner)
  let msgId = 10;
  for (const cmd of ['/report', '/ping', '/reports', '/audit', '/err test', '/error', '/bug', '/errors', '/shadow on', '/marks', '/db status']) {
    await sendMsg({ message_id: ++msgId, text: cmd });
  }
  assert.equal(calls.sendMessage.length, 0);
  assert.equal(agentRuns.length, 0);
  assert.equal(moderationCalls, 0);

  // 2. Direct moderation orders go to normal agent chat (no fast-path moderation execution)
  await sendMsg({ message_id: ++msgId, text: 'Тали, удали это сообщение', reply_to_message: { message_id: 5, from: { id: 77, first_name: 'Bob' }, text: 'hi' } });
  assert.equal(moderationCalls, 0);
  assert.equal(agentRuns.length, 1);

  // 3. Non-explicit image + phishing-like link does NOT run background OCR, detector, or linkSafety
  await sendMsg({
    message_id: ++msgId,
    from: { id: 77, first_name: 'Bob' },
    text: 'check https://example.com',
    photo: [{ file_id: 'ph1', file_unique_id: 'u1', file_size: 100 }],
  });
  assert.equal(ocrCalls, 0);
  assert.equal(detectorCalls, 0);
  assert.equal(linkChecks, 0);
  assert.equal(agentRuns.length, 1);

  // 4. Explicit Vision downloads image using UNIVERSAL_TELEGRAM_BOT_TOKEN, NOT TELEGRAM_BOT_TOKEN
  const fetchedUrls = [];
  const origFetch = globalThis.fetch;
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489', 'hex');
  globalThis.fetch = async (url) => {
    fetchedUrls.push(String(url));
    return {
      ok: true,
      body: (async function* () { yield fakePng; })(),
    };
  };
  try {
    await sendMsg({
      message_id: ++msgId,
      from: { id: 77, first_name: 'Bob' },
      caption: 'Тали, что на картинке?',
      photo: [{ file_id: 'ph2', file_unique_id: 'u2', file_size: 100 }],
    });
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(fetchedUrls.length, 1);
  assert(fetchedUrls[0].includes(`/bot${uniToken}/`));
  assert(!fetchedUrls[0].includes(modToken));
  assert.equal(agentRuns.length, 2);
  assert.equal(agentRuns[1].images?.length, 1);

  // 5. /help and /status render cleanly without moderation terminology
  await sendMsg({ message_id: ++msgId, from: { id: 77, first_name: 'Bob' }, text: '/help' });
  const helpText = calls.sendMessage.at(-1)[1];
  assert(!helpText.includes('/report'));
  assert(!helpText.includes('/shadow'));
  assert(!helpText.includes('/err'));
  assert(!helpText.includes('/db'));

  await sendMsg({ message_id: ++msgId, from: { id: 10, first_name: 'Owner' }, text: '/status' });
  const statusText = calls.sendMessage.at(-1)[1];
  assert(statusText.includes('универсальный'));
  assert(!statusText.includes('варны'));
  assert(!statusText.includes('мутов'));
  assert(!statusText.includes('OCR'));
  assert(!statusText.includes('дэшка'));

  // 6. /models, /context, /cancel, and mdl: callbacks work; rep: and mod: callbacks are silently ignored
  await sendMsg({ message_id: ++msgId, from: { id: 11, first_name: 'Owner2' }, text: '/models' });
  assert.equal(calls.sendMessage.at(-1)[1], 'Models Menu');
  await sendMsg({ message_id: ++msgId, from: { id: 12, first_name: 'Owner3' }, text: '/context' });
  assert.equal(calls.sendMessage.at(-1)[1], 'Context Menu');
  await sendMsg({ message_id: ++msgId, from: { id: 77, first_name: 'Bob' }, text: '/cancel' });
  assert.equal(calls.sendMessage.at(-1)[1], 'Нет активного ввода для отмены.');

  const cbAnswers = [];
  const runCb = async (data) => {
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' },
      from: { id: 10 },
      callbackQuery: { data, message: { message_id: 50, message_thread_id: 0 } },
      answerCallbackQuery: async (p) => { cbAnswers.push(p); },
      editMessageText: async () => {},
      editMessageReplyMarkup: async () => {},
    });
    while (controller.tasks.size) await Promise.allSettled([...controller.tasks]);
  };
  await runCb('rep:abcdef12');
  assert.deepEqual(cbAnswers.at(-1), {});
  await runCb('mod:yes:0123456789abcdef01234567');
  assert.deepEqual(cbAnswers.at(-1), {});
  assert.equal(moderationCalls, 0);
  await runCb('mdl:abcdef12');
  assert.deepEqual(modelCalls, ['abcdef12']);

  await controller.stop();
  notesDb.close();
});
