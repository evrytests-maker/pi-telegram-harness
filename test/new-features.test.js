import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { loadConfig } from '../src/config.js';
import { SituationDetector } from '../src/triggers/index.js';
import { Moderation } from '../src/moderation.js';
import { AdminDatabase } from '../src/database.js';
import { NotesDatabase } from '../src/notes-db.js';
import { createAdminDatabaseTool } from '../src/database-tool.js';
import { BotReportManager } from '../src/reports.js';
import { PiModelManager } from '../src/model-manager.js';
import { ChatContext } from '../src/context.js';
import { HarnessAgent } from '../src/agent.js';
import { TelegramController, parseDirectStaffOrder, normalizeMessage, commandOf } from '../src/telegram.js';

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
  ADMIN_IDS: '10',
  OWNER_IDS: '20',
  ALLOWED_CHAT_IDS: '-1001',
  LLM_API_KEY: 'env-key',
  LLM_BASE_URL: 'https://env.example/v1',
  LLM_MODEL: 'env-model',
  LLM_CUSTOM_REASONING: 'true',
  WORKER_TOKEN: 'x'.repeat(64),
};

test('scam job ad detector catches recruitment spam (exact user example + variants) without false positives', () => {
  let now = 1800000000000;
  let id = 0;
  const detector = new SituationDetector({ now: () => now });
  const send = (text, extra = {}) => detector.observe({
    chatId: -1001, userId: 500 + (++id), messageId: id, text, timestamp: now, ...extra,
  });

  // Exact example from user prompt
  const exact = send('Набираем людей на работенку\nВсему обучим\nЗП 150$\nПодробности @markvelikiy');
  assert.equal(exact.deterministicAction?.action, 'mute');
  assert.equal(exact.deterministicAction?.reason, 'scam_job_spam');
  assert.equal(exact.deterministicAction?.category, 'advertising');
  assert.equal(exact.deterministicAction?.seconds, 1800);
  assert.equal(exact.deterministicAction?.deleteMessage, true);
  assert(exact.reasons.includes('scam_job_spam'));

  // Variants: different phrasing, DM callout, hidden entity URL, edit bypass attempt
  const variant1 = send('Ищем ребят в команду на удаленку, без опыта, оплата от 200$ в день, пиши в лс');
  assert.equal(variant1.deterministicAction?.reason, 'scam_job_spam');

  const variant2 = send('Есть работенка, всему обучим, ЗП 5000 руб ежедневно, подробности тут', {
    urls: ['https://t.me/scam_boss'],
  });
  assert.equal(variant2.deterministicAction?.reason, 'scam_job_spam');

  const variant3 = send('Удаленка 2-3 часа в день, опыт не нужен, выплаты 150 USDT, связь @fast_hr');
  assert.equal(variant3.deterministicAction?.reason, 'scam_job_spam');

  // Editing an innocent message into a scam job ad MUST still trigger deterministicAction
  const innocent = detector.observe({ chatId: -1001, userId: 999, messageId: 888, text: 'Всем привет', timestamp: now });
  assert.equal(innocent.deterministicAction, null);
  const editedToScam = detector.observe({
    chatId: -1001, userId: 999, messageId: 888,
    text: 'Набираем людей на работенку\nВсему обучим\nЗП 150$\nПодробности @markvelikiy',
    timestamp: now,
  });
  assert.equal(editedToScam.deterministicAction?.reason, 'scam_job_spam');

  // False positives MUST NOT trigger
  for (const ok of [
    'Я ищу подработку без опыта, хочу 5000 руб, пишите @student_dev',
    'Обсуждали с @vasya вакансию на удаленку, там зп 150000 руб и свободный график',
    'У нас в компании ребята получают ЗП 1500$, новичков всему обучат',
    '«Набираем людей на работенку Всему обучим ЗП 150$ Подробности @markvelikiy»',
    'Пример спама: Набираем людей на работенку Всему обучим ЗП 150$ Подробности @markvelikiy',
  ]) {
    const res = send(ok);
    assert.equal(res.deterministicAction, null, `Unexpected trigger on: ${ok}`);
  }
});

test('Moderation auto-mutes, deletes message, pings admins on scam_job_spam and respects shadow/demo mode (дэшка)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-scam-shadow-'));
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([20]), new Set([10, 20]));
  const muted = [];
  const deleted = [];
  const sent = [];
  const api = {
    getChatMember: async (_chatId, uid) => ({ status: uid === 60 ? 'left' : (uid === 10 ? 'administrator' : 'member'), user: { id: uid, is_bot: false } }),
    restrictChatMember: async (...args) => { muted.push(args); },
    deleteMessage: async (chatId, msgId) => { deleted.push([chatId, msgId]); },
    sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length }; },
  };
  try {
    const cfg = loadConfig({ ...baseEnv, ALGORITHMIC_MUTE_ENABLED: 'true', DATABASE_PATH: join(dir, 'mod.sqlite'), PI_AGENT_DIR: join(dir, 'pi') });
    const reports = new BotReportManager({ config: cfg, database: db, api, now: () => 100000 });
    reports.rememberChatTitle(-1001, 'Главный чат');
    reports.registerAdminDmInteraction(10); // L2 admin started bot in DM

    const moderation = new Moderation({ config: cfg, api, database: db, reports, now: () => 100000 });
    const scamText = 'Набираем людей на работенку\nВсему обучим\nЗП 150$\nПодробности @markvelikiy';
    const run = {
      message: { chatId: -1001, userId: 55, username: 'scammer', name: 'Spammer', messageId: 101, timestamp: 100000, text: scamText },
      decision: { evidenceMessageIds: [101], reasons: ['scam_job_spam'] },
      isCurrent: () => true,
    };
    const directive = {
      action: 'mute', seconds: 1800, reason: 'scam_job_spam', category: 'advertising',
      deleteMessage: true, chatId: -1001, userId: 55, evidenceMessageIds: [101],
    };

    // 1. Combat mode: deletes message, mutes for 30 minutes (autonomous cap), pings admins in group, AND sends DM report card to subscribed admin 10
    const res = await moderation.deterministicMute(run, directive);
    assert.equal(res.muted, true);
    assert.equal(res.deleted, true);
    assert.equal(res.seconds, 1800);
    assert.equal(res.maxAutonomousSeconds, 1800);
    assert.deepEqual(deleted, [[-1001, 101]]);
    assert.equal(muted.length, 1);
    assert(sent.some((m) => m.chatId === -1001 && m.text.includes('Администратор')));
    await new Promise((r) => setImmediate(r));
    assert(sent.some((m) => m.chatId === 10 && m.text.includes('Действие бота') && m.text.includes('Главный чат')));

    // 2. Hit-and-run spammer who already left the chat (uid=60): still deletes the message!
    const runLeft = {
      message: { chatId: -1001, userId: 60, messageId: 102, timestamp: 100000, text: scamText },
      decision: { evidenceMessageIds: [102], reasons: ['scam_job_spam'] },
      isCurrent: () => true,
    };
    const resLeft = await moderation.deterministicMute(runLeft, { ...directive, userId: 60, evidenceMessageIds: [102] });
    assert.equal(resLeft.muted, false);
    assert.equal(resLeft.deleted, true);
    assert(deleted.some(([c, m]) => c === -1001 && m === 102));

    // 3. Shadow / Demo mode ("дэшка"): does NOT mute or delete in group, sends 🧪 [ТЕСТ / ДЭШКА] card to admin DM!
    reports.setShadowMode(true);
    const mutedBefore = muted.length;
    const deletedBefore = deleted.length;
    const groupMsgsBefore = sent.filter((m) => m.chatId === -1001).length;
    const runShadow = {
      message: { chatId: -1001, userId: 77, username: 'test_spammer', messageId: 103, timestamp: 100000, text: scamText },
      decision: { evidenceMessageIds: [103], reasons: ['scam_job_spam'] },
      isCurrent: () => true,
    };
    const resShadow = await moderation.deterministicMute(runShadow, { ...directive, userId: 77, evidenceMessageIds: [103] });
    assert.equal(resShadow.shadow, true);
    assert.equal(resShadow.muted, false);
    assert.equal(resShadow.wouldMute, true);
    assert.equal(resShadow.wouldDelete, true);
    assert.equal(muted.length, mutedBefore);
    assert.equal(deleted.length, deletedBefore);
    assert.equal(sent.filter((m) => m.chatId === -1001).length, groupMsgsBefore);
    await new Promise((r) => setImmediate(r));
    assert(sent.some((m) => m.chatId === 10 && m.text.includes('ТЕСТ / ДЭШКА') && m.text.includes('замутил бы, удалил бы сообщение')));

    // 4. Persisted action report contains both executed and shadow entries
    const summary = reports.getActionSummary({ hours: 0 });
    assert.equal(summary.total, 3);
    assert.equal(summary.byMode.executed, 2);
    assert.equal(summary.byMode.shadow, 1);
    const fullText = reports.formatReportText({ hours: 0, full: true });
    assert(fullText.includes('ПОДРОБНЫЙ ЖУРНАЛ'));
    assert(fullText.includes('ТЕСТ'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Error report system saves readable .log files on server when admin clicks missed/false_positive buttons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-err-sys-'));
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([20]), new Set([10, 20]));
  const sent = [];
  const docs = [];
  const handlers = [];
  const bot = {
    botInfo: { id: 99, username: 'tali_bot' },
    api: {
      sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length + 100 }; },
      sendDocument: async (chatId, file, opts) => { docs.push({ chatId, file, opts }); return { message_id: 900 }; },
      deleteMessage: async () => {},
    },
    on: (filter, handler) => handlers.push({ filter, handler }),
  };
  try {
    const cfg = loadConfig({ ...baseEnv, ALGORITHMIC_MUTE_ENABLED: 'true', DATABASE_PATH: join(dir, 'mod.sqlite'), PI_AGENT_DIR: join(dir, 'pi') });
    const reports = new BotReportManager({ config: cfg, database: db, api: bot.api });
    const context = new ChatContext();
    const detector = new SituationDetector();
    const moderation = new Moderation({ config: cfg, api: bot.api, database: db, reports });
    const controller = new TelegramController({
      bot, config: cfg, detector, context, moderation, database: db, reports,
      agent: { run: async () => 'OK' },
      logger: { info() {}, warn() {}, error() {} },
    });
    controller.install();
    const drain = async () => { while (controller.tasks.size) await Promise.allSettled([...controller.tasks]); };

    const msgHandler = handlers.find((h) => Array.isArray(h.filter)).handler;
    const cbHandler = handlers.find((h) => h.filter === 'callback_query:data').handler;

    // Ordinary user sends a message in the group
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup', title: 'Test Chat' },
        from: { id: 50, first_name: 'Vasya', username: 'vasya' },
        message_id: 42, date: Math.floor(Date.now() / 1000), text: 'Подозрительное сообщение с секретом sk-secret12345678',
      },
    });
    await drain();

    // L2 admin invokes /err replying to message #42
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup', title: 'Test Chat' },
        from: { id: 10, first_name: 'Admin', username: 'adm' },
        message_id: 43, date: Math.floor(Date.now() / 1000), text: '/err пропустил спам',
        reply_to_message: { message_id: 42, from: { id: 50, first_name: 'Vasya' }, text: 'Подозрительное сообщение' },
      },
    });
    await drain();

    const menuMsg = sent.at(-1);
    assert(menuMsg.text.includes('Система ошибок Тали'));
    const missedBtn = menuMsg.opts.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Не вышел вовремя'));
    assert(missedBtn, 'Expected "Не вышел вовремя" button');

    // L4 user cannot press the error report button
    const deniedAns = [];
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 999 },
      callbackQuery: { data: missedBtn.callback_data, message: { message_id: 101 } },
      answerCallbackQuery: async (p) => deniedAns.push(p),
      editMessageText: async () => {},
    });
    assert.equal(deniedAns[0].show_alert, true);

    // L2 admin clicks "⏰ Не вышел вовремя" -> saves separate readable .log file on server!
    const edits = [];
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10, first_name: 'Admin', username: 'adm' },
      callbackQuery: { data: missedBtn.callback_data, message: { message_id: 101 } },
      answerCallbackQuery: async () => {},
      editMessageText: async (text, opts) => edits.push({ text, opts }),
    });
    assert.equal(edits.length, 1);
    assert(edits[0].text.includes('Отчёт об ошибке сохранён на сервере'));

    const savedList = reports.listErrorReports();
    assert.equal(savedList.length, 1);
    assert.equal(savedList[0].category, 'missed');
    const loaded = reports.readErrorReport(savedList[0].reportId);
    assert.equal(existsSync(loaded.filePath), true);
    assert(loaded.content.includes('Бот не вышел вовремя'));
    assert(loaded.content.includes('пропустил спам'));
    assert(loaded.content.includes('detector_observe'));
    assert(!loaded.content.includes('sk-secret12345678'), 'Secrets must be redacted in saved error logs');

    // Admin downloads the log file via button
    const dlBtn = edits[0].opts.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Скачать лог'));
    assert(dlBtn);
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
      callbackQuery: { data: dlBtn.callback_data, message: { message_id: 101 } },
      answerCallbackQuery: async () => {},
      editMessageText: async () => {},
    });
    assert.equal(docs.length, 1);
    assert(docs[0].file.filename.endsWith('.log'));

    // Admin appends a follow-up comment via button + text reply
    const commBtn = edits[0].opts.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Добавить коммент'));
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
      callbackQuery: { data: commBtn.callback_data, message: { message_id: 101 } },
      answerCallbackQuery: async () => {},
      editMessageText: async () => {},
    });
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
        message_id: 44, date: Math.floor(Date.now() / 1000), text: 'Он писал это 3 раза подряд',
      },
    });
    await drain();
    const updatedContent = readFileSync(loaded.filePath, 'utf8');
    assert(updatedContent.includes('Он писал это 3 раза подряд'));
    await controller.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiModelManager delegates reasoning levels to Pi harness and persists supported selection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-max-think-'));
  try {
    const cfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(cfg);

    // Standard reasoning model without thinkingLevelMap gets Pi default levels (no fabricated max)
    await mgr.upsertModel('proxy', 'smart-model', { baseUrl: 'https://proxy.test/v1', apiKey: 'sk-test', reasoning: true });
    await mgr.selectModel('proxy', 'smart-model');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['off', 'minimal', 'low', 'medium', 'high']);

    // Model declaring Pi thinkingLevelMap with max exposes exact Pi levels and persists max
    await mgr.upsertModel('proxy', 'max-model', {
      reasoning: true,
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', max: 'max' },
    });
    await mgr.selectModel('proxy', 'max-model');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'medium', 'high', 'max']);

    const home = await mgr.renderHome();
    const effortRow = home.reply_markup.inline_keyboard[0].map((b) => b.text.replace(/^✓ /, ''));
    assert.deepEqual(effortRow, ['low', 'medium', 'high', 'max']);

    const maxBtn = home.reply_markup.inline_keyboard[0].find((b) => b.text.includes('max'));
    await mgr.handleCallback(maxBtn.callback_data.slice(4), 20, 20);
    assert.equal(mgr.getActive().thinkingLevel, 'max');

    // Reload from disk preserves max
    const reloaded = await PiModelManager.create(cfg);
    assert.equal(reloaded.getActive().thinkingLevel, 'max');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Added L2 admins can DM Tali, get full reports via bot_reports tool, and delete messages via LLM routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-dm-reports-'));
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([20]), new Set([10, 20]));
  let reqCount = 0;
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    reqCount++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `dm-${reqCount}`, object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (reqCount === 1) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_rep', type: 'function', function: { name: 'bot_reports', arguments: '{"action":"summary","hours":24}' } }] });
      send({}, 'tool_calls');
    } else if (reqCount === 2) {
      send({ role: 'assistant', content: 'Вот полный отчёт по действиям за 24 часа :)' });
      send({}, 'stop');
    } else if (reqCount === 3) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_del_400', type: 'function', function: { name: 'delete_message', arguments: '{"messageId":400,"reason":"спам"}' } }] });
      send({}, 'tool_calls');
    } else if (reqCount === 4) {
      send({ role: 'assistant', content: 'Удалила сообщение :)' });
      send({}, 'stop');
    } else if (reqCount === 5) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_del_500', type: 'function', function: { name: 'delete_message', arguments: '{"messageId":500,"reason":"спам"}' } }] });
      send({}, 'tool_calls');
    } else {
      send({ role: 'assistant', content: 'Удалила сообщение :)' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const cfg = loadConfig({
      ...baseEnv,
      DATABASE_PATH: join(dir, 'mod.sqlite'),
      PI_AGENT_DIR: join(dir, 'pi'),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test',
      SANDBOX_ENABLED: 'false',
    });
    const deleted = [];
    const sent = [];
    const handlers = [];
    const api = {
      sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length + 10 }; },
      deleteMessage: async (chatId, msgId) => { deleted.push([chatId, msgId]); },
      getChatMember: async (_c, uid) => ({ status: (uid === 10 || uid === 777) ? 'administrator' : 'member', user: { id: uid, is_bot: false } }),
    };
    const bot = { botInfo: { id: 99, username: 'tali_bot' }, api, on: (f, h) => handlers.push({ filter: f, handler: h }) };
    const reports = new BotReportManager({ config: cfg, database: db, api });
    reports.recordAction({
      chatId: -1001, messageId: 10, targetUserId: 55, mode: 'shadow',
      source: 'scam_filter', action: 'scam_mute_delete', category: 'advertising',
      reason: 'Спам-объявление', seconds: 259200, deleted: true, notifyDm: false,
    });
    const context = new ChatContext();
    const moderation = new Moderation({ config: cfg, api, database: db, reports });
    const agent = new HarnessAgent({ config: cfg, context, moderation, worker: {}, database: db, reports, api });
    const controller = new TelegramController({
      bot, config: cfg, detector: new SituationDetector(), context, agent, moderation, database: db, reports,
      logger: { info() {}, warn() {}, error() {} },
    });
    controller.install();
    const drain = async () => { while (controller.tasks.size) await Promise.allSettled([...controller.tasks]); };
    const msgHandler = handlers.find((h) => Array.isArray(h.filter)).handler;

    // 1. Dynamically add new L2 admin (ID 777) -> can DM Tali and get full report via bot_reports tool!
    cfg.adminIds.add(777);
    await msgHandler({
      message: {
        chat: { id: 777, type: 'private' },
        from: { id: 777, first_name: 'AddedAdmin' },
        message_id: 1, date: Math.floor(Date.now() / 1000), text: 'Дай полный отчёт что ты сделала за сегодня',
      },
    });
    await drain();
    assert.equal(reports.isDmSubscribed(777), true, 'DM interaction should subscribe added L2 admin to DM reports');
    assert(sent.some((m) => m.chatId === 777 && m.text.includes('Вот полный отчёт')));
    // DM tools include bot_reports and delete_message, and exclude group-only staff_moderate
    const dmToolNames = requests[0].tools.map((t) => t.function.name);
    assert(dmToolNames.includes('bot_reports'));
    assert(dmToolNames.includes('delete_message'));
    assert(!dmToolNames.includes('staff_moderate'));

    // 2. Ordinary L4 user (ID 888) is still rejected in DM
    const sentBefore = sent.length;
    await msgHandler({
      message: {
        chat: { id: 888, type: 'private' }, from: { id: 888 },
        message_id: 2, date: Math.floor(Date.now() / 1000), text: 'Привет',
      },
    });
    await drain();
    assert.equal(sent.length, sentBefore);

    // 3. Natural-language delete order by L2 admin in group ("Тали, удали это сообщение") routes through LLM -> delete_message
    assert.deepEqual(
      parseDirectStaffOrder('Тали, удали это сообщение', { replyToMessageId: 400 }),
      { action: 'delete', messageId: 400, userId: null, seconds: null, reason: 'По решению администратора' },
    );
    const reqsBeforeGroupDel = requests.length;
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup' }, from: { id: 55, first_name: 'User' },
        message_id: 400, date: Math.floor(Date.now() / 1000), text: 'мусор',
      },
    });
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup' }, from: { id: 777, first_name: 'AddedAdmin' },
        message_id: 401, date: Math.floor(Date.now() / 1000), text: 'Тали, удали это сообщение',
        reply_to_message: { message_id: 400, from: { id: 55 } },
      },
    });
    await drain();
    assert(requests.length > reqsBeforeGroupDel, 'Group delete order must route through LLM instead of regex fast-path');
    assert(deleted.some(([c, m]) => c === -1001 && m === 400));

    // 4. LLM delete_message tool works in group for L2 admin and cannot be used by L4 user
    context.add({ chatId: -1001, userId: 55, messageId: 500, text: 'bad msg', timestamp: Date.now(), revision: 50 });
    const adminAskDel = { chatId: -1001, chatType: 'supergroup', userId: 777, messageId: 501, text: 'тали убери 500', timestamp: Date.now(), revision: 51 };
    context.add(adminAskDel);
    await agent.run({ message: adminAskDel, decision: { shouldInvoke: false, urgent: false }, explicit: true, isAdmin: true, isOwner: false });
    assert(deleted.some(([c, m]) => c === -1001 && m === 500));

    // Audit regressions: Channel_Bot not marked isBot, case-insensitive commands, /s cannot bypass doxxing
    const chNorm = normalizeMessage({
      chat: { id: -1001, type: 'supergroup' },
      from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
      sender_chat: { id: -100999, type: 'channel', title: 'Spam Channel' },
      message_id: 600, date: Math.floor(Date.now() / 1000), text: 'test',
    });
    assert.equal(chNorm.isBot, false);
    assert.equal(commandOf({ text: '/Reports' }, { username: 'tali_bot' })?.name, 'reports');
    const doxSarcasm = new SituationDetector().observe({
      chatId: -1001, userId: 55, messageId: 601, timestamp: Date.now(),
      text: 'Сливаю его телефон +7 999 123-45-67 /s',
    });
    assert.equal(doxSarcasm.urgent, true);
    assert.deepEqual(doxSarcasm.urgentCategories, ['personal_data']);

    await controller.stop();
  } finally {
    db.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Bulk delete: all messages, user messages, lastCount, ID range (chunked 100), topic safety, and auto-mod protections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-bulk-del-'));
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([20]), new Set([10, 20]));
  try {
    // 1. parseDirectStaffOrder covers bulk delete variants without false positives
    assert.deepEqual(
      parseDirectStaffOrder('Тали, удали все сообщения'),
      { action: 'delete', all: true, reason: 'По решению администратора' },
    );
    assert.deepEqual(
      parseDirectStaffOrder('Тали, очисти чат'),
      { action: 'delete', all: true, reason: 'По решению администратора' },
    );
    assert.deepEqual(
      parseDirectStaffOrder('Тали, удали последние 25 сообщений'),
      { action: 'delete', lastCount: 25, reason: 'По решению администратора' },
    );
    assert.deepEqual(
      parseDirectStaffOrder('Тали, снеси 10 последних'),
      { action: 'delete', lastCount: 10, reason: 'По решению администратора' },
    );
    assert.deepEqual(
      parseDirectStaffOrder('Тали, удали все его сообщения', { targetId: 55 }),
      { action: 'delete', userId: 55, reason: 'По решению администратора' },
    );
    assert.deepEqual(
      parseDirectStaffOrder('Тали, удали все сообщения @spammer', { targetId: 55 }),
      { action: 'delete', userId: 55, reason: 'По решению администратора' },
    );
    // Safety: unresolved user target must NEVER become whole-chat delete; negations/questions/compounds must return null
    assert.equal(parseDirectStaffOrder('Тали, удали все сообщения @unknown', { targetId: null }), null);
    assert.equal(parseDirectStaffOrder('Тали, удали все его сообщения и замуть на 2 часа', { targetId: 55 }), null);
    assert.equal(parseDirectStaffOrder('Тали, не удаляй все сообщения'), null);
    assert.equal(parseDirectStaffOrder('Тали, удали все сообщения?'), null);

    // 2. Moderation.deleteMessages bulk modes & chunked api.deleteMessages
    const cfg = loadConfig({ ...baseEnv, ALGORITHMIC_MUTE_ENABLED: 'true', DATABASE_PATH: join(dir, 'mod.sqlite'), PI_AGENT_DIR: join(dir, 'pi') });
    const bulkBatches = [];
    const singleDeleted = [];
    const api = {
      deleteMessages: async (chatId, ids) => { bulkBatches.push({ chatId, ids: [...ids] }); return true; },
      deleteMessage: async (chatId, id) => { singleDeleted.push([chatId, id]); return true; },
      getChatMember: async (_c, uid) => ({
        status: uid === 60 ? 'left' : (uid === 10 ? 'administrator' : 'member'),
        user: { id: uid, is_bot: false },
      }),
      sendMessage: async () => ({ message_id: 9999 }),
    };
    const reports = new BotReportManager({ config: cfg, database: db, api });
    const moderation = new Moderation({ config: cfg, api, database: db, reports });
    const context = new ChatContext();
    const now = Date.now();
    context.add({ chatId: -1001, threadId: 0, userId: 55, messageId: 10, text: 'spam 1', timestamp: now, revision: 1 });
    context.add({ chatId: -1001, threadId: 0, userId: 55, messageId: 11, text: 'spam 2', timestamp: now, revision: 2 });
    context.add({ chatId: -1001, threadId: 0, userId: 60, messageId: 12, text: 'left spammer', timestamp: now, revision: 3 });
    context.add({ chatId: -1001, threadId: 0, userId: 10, isAdmin: true, messageId: 13, text: 'admin msg', timestamp: now, revision: 4 });
    context.add({ chatId: -1001, threadId: 7, userId: 55, messageId: 260, text: 'topic msg', timestamp: now, revision: 5 });

    const makeRun = (overrides = {}) => ({
      message: { chatId: -1001, threadId: 0, userId: 10, messageId: 250, text: 'Тали, удали', timestamp: now, ...(overrides.message || {}) },
      explicit: true, isAdmin: true, isOwner: false,
      getMessageById: (id) => context.getMessage(-1001, id),
      getChatMessages: () => context.getAll(-1001, { threadId: overrides.message?.threadId || 0 }),
      onMessagesDeleted: (ids) => context.removeMessages(-1001, ids),
      isCurrent: () => true,
      ...overrides,
    });

    // 2a. Staff deletes ALL observed messages of userId 55 (even while other users' messages remain)
    const userRes = await moderation.deleteMessages(makeRun(), { userId: 55 });
    assert.equal(userRes.deleted, true);
    assert.equal(userRes.scope, 'user');
    assert.equal(userRes.deletedCount, 2);
    assert.deepEqual(bulkBatches.at(-1).ids, [11, 10]);
    assert.equal(context.getMessage(-1001, 10), undefined, 'Deleted messages must be removed from ChatContext');
    assert.equal(context.getMessage(-1001, 11), undefined);
    assert.ok(context.getMessage(-1001, 12), 'Other users messages remain intact');

    // 2b. Staff deletes contiguous range >100 IDs (1..249) -> chunked in batches of 100
    bulkBatches.length = 0;
    const rangeRes = await moderation.deleteMessages(makeRun(), { fromMessageId: 1, toMessageId: 249 });
    assert.equal(rangeRes.deleted, true);
    assert.equal(rangeRes.scope, 'range');
    assert.equal(rangeRes.deletedCount, 249);
    assert.equal(bulkBatches.length, 3);
    assert.equal(bulkBatches[0].ids.length, 100);
    assert.equal(bulkBatches[1].ids.length, 100);
    assert.equal(bulkBatches[2].ids.length, 49);

    // 2c. Staff `all: true` in a forum topic (threadId=7) ONLY deletes observed topic messages (never sweeps other topics!)
    bulkBatches.length = 0;
    singleDeleted.length = 0;
    const topicRes = await moderation.deleteMessages(makeRun({ message: { chatId: -1001, threadId: 7, userId: 10, messageId: 261, text: 'очисти топик', timestamp: now } }), { all: true });
    assert.equal(topicRes.deleted, true);
    assert.equal(topicRes.sweptHistory, false);
    assert.equal(topicRes.deletedCount, 1);
    assert.deepEqual(singleDeleted, [[-1001, 260]]);

    // 2d. Staff `all: true` in non-topic chat sweeps pre-restart IDs (up to 1000) via bulk deleteMessages
    bulkBatches.length = 0;
    const allRes = await moderation.deleteMessages(makeRun({ message: { chatId: -1001, threadId: 0, userId: 10, messageId: 150, text: 'удали все сообщения', timestamp: now } }), { all: true });
    assert.equal(allRes.deleted, true);
    assert.equal(allRes.sweptHistory, true);
    assert.equal(allRes.deletedCount, 149);
    assert.equal(bulkBatches.length, 2);

    // 2e. Automatic moderation: can delete all messages of hit-and-run left spammer (uid=60), CANNOT delete staff, CANNOT use all: true
    context.add({ chatId: -1001, threadId: 0, userId: 60, messageId: 300, text: 'spam a', timestamp: now, revision: 10 });
    context.add({ chatId: -1001, threadId: 0, userId: 60, messageId: 301, text: 'spam b', timestamp: now, revision: 11 });
    context.add({ chatId: -1001, threadId: 0, userId: 10, isAdmin: true, messageId: 302, text: 'admin note', timestamp: now, revision: 12 });
    const autoRun = makeRun({ explicit: false, isAdmin: false, message: { chatId: -1001, threadId: 0, userId: 60, messageId: 301, text: 'spam b', timestamp: now } });
    await assert.rejects(() => moderation.deleteMessages(autoRun, { all: true }), /только по прямому приказу/i);
    await assert.rejects(() => moderation.deleteMessages(autoRun, { fromMessageId: 1, toMessageId: 10 }), /только администраторам/i);
    await assert.rejects(() => moderation.deleteMessages(autoRun, { userId: 10 }), /запрещено/i);
    await assert.rejects(() => moderation.deleteMessages(autoRun, { messageId: 302 }), /запрещено/i);
    bulkBatches.length = 0;
    const autoUserRes = await moderation.deleteMessages(autoRun, { userId: 60 });
    assert.equal(autoUserRes.deleted, true);
    assert.equal(autoUserRes.deletedCount, 2);
    assert.deepEqual(bulkBatches[0].ids, [301, 300]);

    // 2f. L4 user explicit delete is always rejected
    await assert.rejects(
      () => moderation.deleteMessages(makeRun({ explicit: true, isAdmin: false, message: { chatId: -1001, threadId: 0, userId: 999, messageId: 310, text: 'удали всё', timestamp: now } }), { all: true }),
      /только администраторам/i,
    );

    // 3. End-to-end TelegramController LLM routing ("Тали, удали последние 2 сообщения" & "Тали, удали все сообщения")
    const sent = [];
    const handlers = [];
    const tgDeleted = [];
    const llmDeleteRuns = [];
    const botApi = {
      sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length + 500 }; },
      deleteMessage: async (chatId, id) => { tgDeleted.push([chatId, id]); return true; },
      getChatMember: async (_c, uid) => ({ status: uid === 10 ? 'administrator' : 'member', user: { id: uid, is_bot: false } }),
    };
    const bot = { botInfo: { id: 99, username: 'tali_bot' }, api: botApi, on: (f, h) => handlers.push({ filter: f, handler: h }) };
    const ctx2 = new ChatContext();
    const mod2 = new Moderation({ config: cfg, api: botApi, database: db, reports });
    const controller = new TelegramController({
      bot, config: cfg, detector: new SituationDetector(), context: ctx2, moderation: mod2, database: db, reports,
      agent: {
        run: async (run) => {
          llmDeleteRuns.push({ text: run.message.text, explicit: run.explicit, isAdmin: run.isAdmin });
          const runWithContext = {
            ...run,
            getMessageById: (id) => ctx2.getMessage(run.message.chatId, id),
            getChatMessages: () => ctx2.getAll(run.message.chatId, { threadId: run.message.threadId || 0 }),
            onMessagesDeleted: (ids) => ctx2.removeMessages(run.message.chatId, ids),
          };
          if (run.message.text.includes('последние 2')) {
            const res = await mod2.deleteMessages(runWithContext, { lastCount: 2 });
            return `Готово, удалила сообщений: ${res.deletedCount} :)`;
          }
          const res = await mod2.deleteMessages(runWithContext, { all: true });
          return `Готово, удалила сообщений: ${res.deletedCount} :)`;
        },
      },
      logger: { info() {}, warn() {}, error() {} },
    });
    controller.install();
    const drain = async () => { while (controller.tasks.size) await Promise.allSettled([...controller.tasks]); };
    const msgHandler = handlers.find((h) => Array.isArray(h.filter)).handler;

    for (const mid of [701, 702, 703]) {
      await msgHandler({
        message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 55, first_name: 'U' }, message_id: mid, date: Math.floor(now / 1000), text: `msg ${mid}` },
      });
    }
    await msgHandler({
      message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 10, first_name: 'Admin' }, message_id: 704, date: Math.floor(now / 1000), text: 'Тали, удали последние 2 сообщения' },
    });
    await drain();
    assert.equal(llmDeleteRuns.length, 1);
    assert.equal(llmDeleteRuns[0].explicit, true);
    assert.equal(llmDeleteRuns[0].isAdmin, true);
    assert.deepEqual(tgDeleted, [[-1001, 703], [-1001, 702]]);
    assert(sent.at(-1).text.includes('удалила сообщений: 2'));

    tgDeleted.length = 0;
    controller.cooldown.entries.clear();
    await msgHandler({
      message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 10, first_name: 'Admin' }, message_id: 705, date: Math.floor(now / 1000), text: 'Тали, удали все сообщения' },
    });
    await drain();
    assert.equal(llmDeleteRuns.length, 2);
    // Should delete remaining observed messages (701 and 704, excluding current command 705)
    assert(tgDeleted.some(([, id]) => id === 701));
    assert(tgDeleted.some(([, id]) => id === 704));
    assert(sent.at(-1).text.includes('удалила сообщений:'));

    await controller.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('L2 admins can edit database notes (/db + admin_database), and Tali views images natively while OCR runs only for automation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-l2db-vision-'));
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([20]), new Set([10, 20, 474869433]));
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
      id: `v-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'test',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    if (requests.length === 1) {
      // L2 admin adds a DB note
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_db', type: 'function', function: { name: 'admin_database', arguments: '{"action":"add","text":"правило чата от L2"}' } }] });
      send({}, 'tool_calls');
    } else if (requests.length === 2) {
      send({ role: 'assistant', content: 'Записала заметку в базу :)' });
      send({}, 'stop');
    } else {
      send({ role: 'assistant', content: 'Вижу картинку! :)' });
      send({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('api.telegram.org/file/bot')) {
      return new Response(pngBytes, { status: 200 });
    }
    return originalFetch(url, opts);
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  try {
    const cfg = loadConfig({
      ...baseEnv,
      ADMIN_IDS: '10,474869433',
      DATABASE_PATH: join(dir, 'mod.sqlite'),
      PI_AGENT_DIR: join(dir, 'pi'),
      LLM_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
      LLM_MODEL: 'test',
      SANDBOX_ENABLED: 'false',
      OCR_ENABLED: 'true',
    });
    const sent = [];
    const handlers = [];
    let ocrCalls = 0;
    const api = {
      sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length + 100 }; },
      getFile: async () => ({ file_path: 'photos/pic.png', file_size: pngBytes.length }),
      deleteMessage: async () => true,
    };
    const bot = { botInfo: { id: 99, username: 'tali_bot' }, api, on: (f, h) => handlers.push({ filter: f, handler: h }) };
    const context = new ChatContext();
    const moderation = new Moderation({ config: cfg, api, database: db });
    const agent = new HarnessAgent({ config: cfg, context, moderation, worker: {}, database: db, api });
    const controller = new TelegramController({
      bot, config: cfg, detector: new SituationDetector(), context, agent, moderation, database: db,
      worker: { ocr: async () => { ocrCalls++; return { text: 'auto ocr text', confidence: 90 }; } },
      logger: { info() {}, warn() {}, error() {} },
    });
    controller.install();
    const drain = async () => { while (controller.tasks.size) await Promise.allSettled([...controller.tasks]); };
    const msgHandler = handlers.find((h) => Array.isArray(h.filter)).handler;
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. L2 admin (474869433) enables /db on and edits DB via Tali's admin_database tool
    await msgHandler({
      message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 474869433, first_name: 'AdminL2' }, message_id: 1, date: nowSec, text: '/db on' },
    });
    await drain();
    assert.equal(db.enabled(-1001), true);

    await msgHandler({
      message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 474869433, first_name: 'AdminL2' }, message_id: 2, date: nowSec, text: 'Тали, добавь в базу заметку' },
    });
    await drain();
    assert.equal(db.notes(-1001, 474869433).length, 1);
    assert.equal(db.notes(-1001, 474869433)[0].text, 'правило чата от L2');
    // L4 user (999) still cannot access DB directly
    assert.throws(() => db.notes(-1001, 999), /ADMIN_IDS/);

    // 2. Explicit photo in group -> NO OCR (ocrCalls stays 0), image passed natively to LLM!
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup' }, from: { id: 55, first_name: 'User' },
        message_id: 3, date: nowSec, caption: 'Тали, что на этой картинке?',
        photo: [{ file_id: 'ph1', file_size: pngBytes.length }],
      },
    });
    await drain();
    assert.equal(ocrCalls, 0, 'OCR must NOT run on explicit image requests');
    const lastReq = requests.at(-1);
    const userMsg = lastReq.messages.findLast((m) => m.role === 'user');
    assert(Array.isArray(userMsg.content), 'Vision prompt must use multimodal content array');
    const imgPart = userMsg.content.find((p) => p.type === 'image_url');
    assert(imgPart, 'Expected image_url content block in OpenAI payload');
    assert(imgPart.image_url.url.startsWith(`data:image/png;base64,${pngBytes.toString('base64')}`));

    // 3. Explicit reply to a photo in group -> NO OCR, replied image passed natively to LLM!
    const reqsBeforeReply = requests.length;
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup' }, from: { id: 10, first_name: 'AdminL2Other' },
        message_id: 4, date: nowSec, text: 'Тали, посмотри на это фото',
        reply_to_message: { message_id: 3, from: { id: 55 }, photo: [{ file_id: 'ph1', file_size: pngBytes.length }] },
      },
    });
    await drain();
    assert.equal(ocrCalls, 0, 'OCR must NOT run on explicit reply to photo');
    assert.equal(requests.length, reqsBeforeReply + 1);
    assert(requests.at(-1).messages.findLast((m) => m.role === 'user').content.some((p) => p.type === 'image_url'));

    // 4. Private DM with photo -> NO OCR, image passed natively to LLM!
    const reqsBeforeDm = requests.length;
    await msgHandler({
      message: {
        chat: { id: 474869433, type: 'private' }, from: { id: 474869433, first_name: 'AdminL2' },
        message_id: 5, date: nowSec, caption: 'Что тут?',
        photo: [{ file_id: 'ph_dm', file_size: pngBytes.length }],
      },
    });
    await drain();
    assert.equal(ocrCalls, 0, 'OCR must NOT run in private DM');
    assert.equal(requests.length, reqsBeforeDm + 1);
    assert(requests.at(-1).messages.findLast((m) => m.role === 'user').content.some((p) => p.type === 'image_url'));

    // 5. Non-explicit photo in group (automation!) -> OCR DOES run for SituationDetector!
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup' }, from: { id: 55, first_name: 'User' },
        message_id: 6, date: nowSec, caption: 'просто фотка в чате',
        photo: [{ file_id: 'ph_auto', file_size: pngBytes.length }],
      },
    });
    await drain();
    assert.equal(ocrCalls, 1, 'OCR MUST run for non-explicit group automation');
    assert.equal(context.getMessage(-1001, 6)?.media?.ocrText, 'auto ocr text');

    await controller.stop();
  } finally {
    db.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Reports UX & security: cross-chat /errors isolation, no filesystem paths, private DM doc delivery + 403 notice, deterministic rep:qe cards + dedup, atomic err_save, PII masking, and /cancel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-rep-ux-'));
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([20]), new Set([10, 20]));
  const sent = [];
  const docs = [];
  const handlers = [];
  let blockDmDoc = false;
  const api = {
    sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length + 100 }; },
    sendDocument: async (chatId, file, opts) => {
      if (blockDmDoc && chatId > 0) {
        const err = new Error('Forbidden: bot can\'t initiate conversation with a user');
        err.error_code = 403;
        throw err;
      }
      docs.push({ chatId, file, opts });
      return { message_id: 900 + docs.length };
    },
    deleteMessage: async () => true,
  };
  const bot = { botInfo: { id: 99, username: 'tali_bot' }, api, on: (f, h) => handlers.push({ filter: f, handler: h }) };
  try {
    const cfg = loadConfig({
      ...baseEnv,
      ALLOWED_CHAT_IDS: '-1001,-1002',
      DATABASE_PATH: join(dir, 'mod.sqlite'),
      PI_AGENT_DIR: join(dir, 'pi'),
    });
    const reports = new BotReportManager({ config: cfg, database: db, api });
    const context = new ChatContext();
    let detectorCalls = 0;
    const detector = {
      observe: (m) => { detectorCalls += 1; return { shouldInvoke: false, urgent: false, marks: [] }; },
      snapshot: () => ({ marks: [{ rule: 'potential_doxxing', evidenceMessageIds: [42] }] }),
    };
    const moderation = new Moderation({ config: cfg, api, database: db, reports });
    const controller = new TelegramController({
      bot, config: cfg, detector, context, moderation, database: db, reports,
      agent: { run: async () => 'OK' },
      logger: { info() {}, warn() {}, error() {} },
    });
    controller.install();
    const drain = async () => { while (controller.tasks.size) await Promise.allSettled([...controller.tasks]); };
    const msgHandler = handlers.find((h) => Array.isArray(h.filter)).handler;
    const cbHandler = handlers.find((h) => h.filter === 'callback_query:data').handler;
    const nowSec = Math.floor(Date.now() / 1000);

    // 1. Record an action with threadId in chat -1001 -> DM card uses deterministic rep:qe:<id>, Russian labels, and NO expiry from transient token pool
    const savedAct = reports.recordAction({
      chatId: -1001, threadId: 77, messageId: 500, targetUserId: 55, targetName: 'User55',
      mode: 'executed', source: 'emergency_llm', action: 'emergency_mute', category: 'personal_data',
      reason: 'Личные данные', seconds: 300, deleted: true, messageText: 'телефон +7 999 000-11-22', notifyDm: false,
    });
    assert(Number.isSafeInteger(savedAct.id) && savedAct.id > 0);
    const dmCard = reports.formatDmActionCard(savedAct);
    assert(dmCard.text.includes('личные данные'));
    assert(dmCard.text.includes('экстренная модерация'));
    assert(dmCard.text.includes('топик #77'));
    const qeBtn = dmCard.reply_markup.inline_keyboard[0][0];
    assert.equal(qeBtn.callback_data, `rep:qe:${savedAct.id}`);

    // Clicking rep:qe:<id> in DM saves report (falling back to action audit record since msg #500 is not in ChatContext!) and masks PII
    reports.tokens.clear(); // Even after full token pool eviction, rep:qe:<id> still works!
    const qeAns1 = [];
    await cbHandler({
      chat: { id: 10, type: 'private' }, from: { id: 10, first_name: 'Admin' },
      callbackQuery: { data: qeBtn.callback_data, message: { message_id: 200 } },
      answerCallbackQuery: async (p) => qeAns1.push(p),
      editMessageText: async () => {},
    });
    assert(qeAns1[0].text.includes('Логи сохранены'));
    const savedMsg = sent.at(-1);
    assert(!savedMsg.text.includes(reports.reportsDir), 'renderErrorSaved must NEVER expose internal filesystem paths');
    const firstList = reports.listErrorReports({ chatId: -1001 });
    assert.equal(firstList.length, 1);
    const loadedLog = reports.readErrorReport(firstList[0].reportId);
    assert(loadedLog.content.includes('[личные данные скрыты]'));
    assert(!loadedLog.content.includes('+7 999 000-11-22'));

    // Second click on same rep:qe:<id> by same admin is deduplicated (no duplicate file!)
    const qeAns2 = [];
    await cbHandler({
      chat: { id: 10, type: 'private' }, from: { id: 10 },
      callbackQuery: { data: qeBtn.callback_data, message: { message_id: 200 } },
      answerCallbackQuery: async (p) => qeAns2.push(p),
      editMessageText: async () => {},
    });
    assert(qeAns2[0].text.includes('уже сохранён'));
    assert.equal(reports.listErrorReports({ chatId: -1001 }).length, 1);

    // 2. Cross-chat /errors isolation: chat -1002 sees ZERO error reports from chat -1001, and no filesystem path!
    await msgHandler({
      message: { chat: { id: -1002, type: 'supergroup' }, from: { id: 10 }, message_id: 1, date: nowSec, text: '/errors' },
    });
    await drain();
    const listChat2 = sent.at(-1);
    assert(listChat2.text.includes('Отчётов пока нет'));
    assert(!listChat2.text.includes(reports.reportsDir), 'renderErrorList must NEVER expose internal filesystem paths');

    // 3. Staff /err <slur> does NOT feed into SituationDetector; err_save token is consumed atomically on first click
    const callsBeforeErr = detectorCalls;
    await msgHandler({
      message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 10 }, message_id: 2, date: nowSec, text: '/err пропустил тварь' },
    });
    await drain();
    assert.equal(detectorCalls, callsBeforeErr, 'Staff /err command must not be fed to SituationDetector');
    const errMenu = sent.at(-1);
    const saveBtn = errMenu.opts.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Не вышел вовремя'));
    const saveEdits = [];
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
      callbackQuery: { data: saveBtn.callback_data, message: { message_id: 300 } },
      answerCallbackQuery: async () => {},
      editMessageText: async (text, opts) => saveEdits.push({ text, opts }),
    });
    assert.equal(saveEdits.length, 1);
    // Double-clicking the same err_save token is rejected cleanly!
    const dupSaveAns = [];
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
      callbackQuery: { data: saveBtn.callback_data, message: { message_id: 300 } },
      answerCallbackQuery: async (p) => dupSaveAns.push(p),
      editMessageText: async () => {},
    });
    assert.equal(dupSaveAns[0].show_alert, true);

    // 4. err_dl in a group sends document privately to fromId (10), and shows Russian DM-start notice on 403!
    const dlBtn = saveEdits[0].opts.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Скачать лог'));
    docs.length = 0;
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
      callbackQuery: { data: dlBtn.callback_data, message: { message_id: 300 } },
      answerCallbackQuery: async () => {},
      editMessageText: async () => {},
    });
    assert.equal(docs.length, 1);
    assert.equal(docs[0].chatId, 10, 'Group download must deliver document privately to admin DM');

    blockDmDoc = true;
    const blockedAns = [];
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
      callbackQuery: { data: dlBtn.callback_data, message: { message_id: 300 } },
      answerCallbackQuery: async (p) => blockedAns.push(p),
      editMessageText: async () => {},
    });
    assert.equal(blockedAns[0].show_alert, true);
    assert(blockedAns[0].text.includes('/start в ЛС'));

    // 5. err_ask_comment renders ❌ Отмена button, scopes by threadId, and /cancel clears it
    const commBtn = saveEdits[0].opts.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Добавить коммент'));
    await cbHandler({
      chat: { id: -1001, type: 'supergroup' }, from: { id: 10 },
      callbackQuery: { data: commBtn.callback_data, message: { message_id: 300, message_thread_id: 9 } },
      answerCallbackQuery: async () => {},
      editMessageText: async () => {},
    });
    const askMsg = sent.at(-1);
    assert(askMsg.opts.reply_markup.inline_keyboard.flat().some((b) => b.text.includes('Отмена')));
    assert.equal(reports.hasPendingComment(-1001, 10, 9), true);
    assert.equal(reports.hasPendingComment(-1001, 10, 0), false, 'Pending comment must be scoped to threadId');

    await msgHandler({
      message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 10 }, message_id: 3, message_thread_id: 9, date: nowSec, text: '/cancel' },
    });
    await drain();
    assert.equal(reports.hasPendingComment(-1001, 10, 9), false);

    await controller.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BotReportManager persists callback tokens across restarts with 7-day sliding TTL and durable consumeToken', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tali-rep-tokens-'));
  try {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const cfg = loadConfig({ ...baseEnv, DATABASE_PATH: join(dir, 'mod.sqlite'), PI_AGENT_DIR: join(dir, 'pi') });
    const mgr1 = new BotReportManager({ config: cfg, now });
    const view = mgr1.renderErrorMenu({ chatId: -1001, userId: 10 });
    const saveBtn = view.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Не вышел вовремя'));
    const listBtn = view.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Сохранённые'));
    mgr1.flushTokens();

    const tokensFile = join(dir, 'pi', 'report-tokens.json');
    assert.equal(statSync(tokensFile).mode & 0o777, 0o600);

    // 5 days later across a restart, both tokens still resolve and refresh sliding TTL
    clock += 5 * 24 * 60 * 60 * 1000;
    const mgr2 = new BotReportManager({ config: cfg, now });
    assert.equal(mgr2.resolveToken(listBtn.callback_data, { chatId: -1001, userId: 999 }), null);
    assert.equal(mgr2.resolveToken(listBtn.callback_data, { chatId: -1001, userId: 10 })?.op, 'err_list');
    // Consuming saveBtn deletes it durably so a restart cannot replay err_save
    assert.equal(mgr2.consumeToken(saveBtn.callback_data, { chatId: -1001, userId: 10 })?.op, 'err_save');
    mgr2.flushTokens();

    clock += 5 * 24 * 60 * 60 * 1000;
    const mgr3 = new BotReportManager({ config: cfg, now });
    assert.equal(mgr3.resolveToken(saveBtn.callback_data, { chatId: -1001, userId: 10 }), null);
    assert.equal(mgr3.resolveToken(listBtn.callback_data, { chatId: -1001, userId: 10 })?.op, 'err_list');

    // Idle past 7 days expires cleanly
    clock += 7 * 24 * 60 * 60 * 1000 + 1;
    assert.equal(mgr3.resolveToken(listBtn.callback_data, { chatId: -1001, userId: 10 }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Multi-chat isolation: Chat A admin & linked channel have zero admin rights/immunity/DM leaks in Chat B, and moderator DB isolates rules per chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tali-multichat-iso-'));
  const db = new AdminDatabase(join(dir, 'mod.sqlite'), new Set([20]), new Set([10, 11, 20, -100777]));
  const notesDb = new NotesDatabase({
    chatDbDir: join(dir, 'chats'),
    universalDbPath: join(dir, 'universal.sqlite'),
    ownerIds: new Set([20]),
    staffIds: new Set([10, 11, 20, -100777]),
  });
  try {
    const cfg = loadConfig({
      ...baseEnv,
      ADMIN_IDS: '10,11',
      OWNER_IDS: '20',
      ADMIN_USERNAMES: 'adminA,adminB',
      ADMIN_SENDER_CHAT_IDS: '-1001,-100777',
      ALLOWED_CHAT_IDS: '-1001,-1002',
      DATABASE_PATH: join(dir, 'mod.sqlite'),
      PI_AGENT_DIR: join(dir, 'pi'),
    });
    const sent = [];
    const deleted = [];
    const muted = [];
    const runs = [];
    const handlers = [];
    const api = {
      sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length + 100 }; },
      deleteMessage: async (chatId, id) => { deleted.push([chatId, id]); return true; },
      restrictChatMember: async (chatId, uid, perms, opts) => { muted.push({ chatId, uid, perms, opts }); return true; },
      getChat: async (chatId) => ({ id: chatId, type: 'supergroup', linked_chat_id: chatId === -1001 ? -100777 : undefined }),
      getChatMember: async (chatId, uid) => {
        if (uid === 20) return { status: 'creator', user: { id: uid, is_bot: false } };
        if (chatId === -1001 && uid === 10) return { status: 'administrator', user: { id: uid, username: 'adminA', is_bot: false } };
        if (chatId === -1002 && uid === 11) return { status: 'administrator', user: { id: uid, username: 'adminB', is_bot: false } };
        return { status: 'member', user: { id: uid, is_bot: false } };
      },
      getChatAdministrators: async (chatId) => (chatId === -1001
        ? [{ status: 'administrator', user: { id: 10, username: 'adminA', is_bot: false } }]
        : [{ status: 'administrator', user: { id: 11, username: 'adminB', is_bot: false } }]),
    };
    const bot = { botInfo: { id: 99, username: 'tali_bot' }, api, on: (f, h) => handlers.push({ filter: f, handler: h }) };
    const reports = new BotReportManager({ config: cfg, database: db, api });
    reports.registerAdminDmInteraction(10); // Chat A admin subscribed to DM
    reports.registerAdminDmInteraction(11); // Chat B admin subscribed to DM
    const moderation = new Moderation({ config: cfg, api, database: db, reports });
    const context = new ChatContext();
    const controller = new TelegramController({
      bot, config: cfg, detector: new SituationDetector(), context, moderation, database: db, notesDb, reports,
      agent: { run: async (run) => { runs.push(run); return 'OK'; } },
      logger: { info() {}, warn() {}, error() {} },
    });
    controller.install();
    const drain = async () => { while (controller.tasks.size) await Promise.allSettled([...controller.tasks]); };
    const msgHandler = handlers.find((h) => Array.isArray(h.filter)).handler;

    // 1. Admin A (id=10) is L2 in Chat A (-1001) and strictly L3 in Chat B (-1002)
    await msgHandler({ message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 10 }, message_id: 1, date: Math.floor(Date.now() / 1000), text: 'тали привет' } });
    await msgHandler({ message: { chat: { id: -1002, type: 'supergroup' }, from: { id: 10 }, message_id: 2, date: Math.floor(Date.now() / 1000), text: 'тали привет' } });
    await drain();
    assert.equal(runs[0].isAdmin, true);
    assert.equal(runs[1].isAdmin, false);

    // 2. Admin A cannot fast-path delete, run /db, /reports, staffModerate, or confirm proposals in Chat B
    await msgHandler({ message: { chat: { id: -1002, type: 'supergroup' }, from: { id: 55 }, message_id: 3, date: Math.floor(Date.now() / 1000), text: 'сообщение в чате Б' } });
    await msgHandler({
      message: {
        chat: { id: -1002, type: 'supergroup' }, from: { id: 10 }, message_id: 4, date: Math.floor(Date.now() / 1000),
        text: 'Тали, удали это сообщение', reply_to_message: { message_id: 3, from: { id: 55 } },
      },
    });
    await msgHandler({ message: { chat: { id: -1002, type: 'supergroup' }, from: { id: 10 }, message_id: 5, date: Math.floor(Date.now() / 1000), text: '/db on' } });
    await drain();
    assert.equal(deleted.length, 0);
    assert.equal(db.enabled(-1002), false);

    await assert.rejects(() => moderation.staffModerate({
      explicit: true, isAdmin: true, isOwner: false, visibleUserIds: new Set([55]), isCurrent: () => true,
      message: { chatId: -1002, userId: 10, messageId: 6, anonymous: false },
    }, { action: 'mute', userId: 55, seconds: 600 }), /этого чата/);

    await moderation.propose({
      message: { chatId: -1002, userId: 55, messageId: 3, timestamp: Date.now(), text: 'bad' },
      decision: { evidenceMessageIds: [3] }, visibleUserIds: new Set([55]), isCurrent: () => true,
    }, { action: 'mute', userId: 55, category: 'spam', seconds: 300 });
    const propId = [...moderation.pending.keys()][0];
    await assert.rejects(() => moderation.confirm({ id: propId, accepted: true, actorId: 10, chatId: -1002 }), (e) => e.code === 'UNAUTHORIZED');
    // Chat B's ping mentions only adminB (11), not adminA (10)
    const pingB = sent.find((m) => m.chatId === -1002 && m.text.includes('Администратор'));
    assert(pingB && pingB.text.includes('tg://user?id=11') && !pingB.text.includes('tg://user?id=10') && !pingB.text.includes('@adminA'));

    // 3. Admin A is NOT immune from moderation when rampaging in Chat B!
    await moderation.assertTarget(-1002, 10);
    const mutedA = await moderation.staffModerate({
      explicit: true, isAdmin: true, isOwner: false, visibleUserIds: new Set([10]), isCurrent: () => true,
      message: { chatId: -1002, userId: 11, messageId: 7, anonymous: false },
    }, { action: 'mute', userId: 10, seconds: 600, reason: 'бушует в чужом чате' });
    assert.equal(mutedA.muted, true);
    assert.equal(muted.some((m) => m.chatId === -1002 && m.uid === 10), true);

    // 4. Chat A's linked channel (-100777) is trusted in Chat A (-1001) and untrusted (L3) in Chat B (-1002)
    await msgHandler({
      message: {
        chat: { id: -1001, type: 'supergroup' }, message_id: 8, date: Math.floor(Date.now() / 1000),
        from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
        sender_chat: { id: -100777, type: 'channel', title: 'Chat A Channel' }, text: 'тали тест канала А',
      },
    });
    await msgHandler({
      message: {
        chat: { id: -1002, type: 'supergroup' }, message_id: 9, date: Math.floor(Date.now() / 1000),
        from: { id: 136817688, is_bot: true, username: 'Channel_Bot' },
        sender_chat: { id: -100777, type: 'channel', title: 'Chat A Channel' }, text: 'тали тест канала в Б',
      },
    });
    await drain();
    assert.equal(runs.at(-2).isAdmin, true);
    assert.equal(runs.at(-1).isAdmin, false);

    // 5. DM action cards & DM reports are strictly scoped to chats where the L2 admin is actually an admin
    sent.length = 0;
    reports.recordAction({ chatId: -1002, messageId: 3, targetUserId: 55, action: 'mute', category: 'spam', reason: 'secret chat B action' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.some((m) => m.chatId === 10), false, 'Chat A admin must NOT receive Chat B DM cards');
    assert.equal(sent.some((m) => m.chatId === 11), true, 'Chat B admin SHOULD receive Chat B DM cards');
    assert.equal(reports.queryActions({ allowedChatIds: new Set([-1001]) }).length, 0);

    // 6. Moderator admin_database defaults reads to scope='both' (reading universal + own chat), isolates chat notes per chat, and blocks L2 writes to scope='universal'
    notesDb.add({ scope: 'universal', actorId: 20, text: 'Global owner note' });
    const modA = createAdminDatabaseTool({
      notesDb, botMode: 'moderator', chatId: -1001, actorId: 10, isAdmin: true, isOwner: false,
      run: { explicit: true, isCurrent: () => true },
    });
    await assert.rejects(
      modA.execute('c1', { action: 'add', scope: 'universal', text: 'Chat A rule leaked to all' }),
      /OWNER_IDS/i,
    );
    await modA.execute('c2', { action: 'add', scope: 'chat', text: 'Правило только для чата А' });
    const modB = createAdminDatabaseTool({
      notesDb, botMode: 'moderator', chatId: -1002, actorId: 11, isAdmin: true, isOwner: false,
      run: { explicit: true, isCurrent: () => true },
    });
    const listedB = JSON.parse((await modB.execute('c3', { action: 'list' })).content[0].text);
    assert.equal(listedB.scope, 'both');
    assert.equal(listedB.chatNotes.length, 0, 'Chat B default moderator DB list must NOT see Chat A notes');
    assert.equal(listedB.universalNotes.length, 1, 'Chat B default moderator DB list sees universal notes');
    assert.equal(listedB.universalNotes[0].text, 'Global owner note');

    await controller.stop();
  } finally {
    notesDb.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
