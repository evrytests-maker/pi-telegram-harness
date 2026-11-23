import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { loadConfig } from '../src/config.js';
import { SituationDetector } from '../src/triggers/index.js';
import { Moderation } from '../src/moderation.js';
import { AdminDatabase } from '../src/database.js';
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
  assert.equal(exact.deterministicAction?.seconds, 259200);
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
    getChatMember: async (_chatId, uid) => ({ status: uid === 60 ? 'left' : 'member', user: { id: uid, is_bot: false } }),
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
      action: 'mute', seconds: 259200, reason: 'scam_job_spam', category: 'advertising',
      deleteMessage: true, chatId: -1001, userId: 55, evidenceMessageIds: [101],
    };

    // 1. Combat mode: deletes message, mutes for 3 days, pings admins in group, AND sends DM report card to subscribed admin 10
    const res = await moderation.deterministicMute(run, directive);
    assert.equal(res.muted, true);
    assert.equal(res.deleted, true);
    assert.equal(res.seconds, 259200);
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

test('Added L2 admins can DM Tali, get full reports via bot_reports tool, and delete messages via tool or fast-path', async () => {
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
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_del', type: 'function', function: { name: 'delete_message', arguments: '{"messageId":500,"reason":"спам"}' } }] });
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
      getChatMember: async (_c, uid) => ({ status: 'member', user: { id: uid, is_bot: false } }),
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

    // 3. Fast-path delete order by L2 admin in group ("Тали, удали это сообщение")
    assert.deepEqual(
      parseDirectStaffOrder('Тали, удали это сообщение', { replyToMessageId: 400 }),
      { action: 'delete', messageId: 400, userId: null, seconds: null, reason: 'По решению администратора' },
    );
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

    // 3. End-to-end TelegramController fast-path ("Тали, удали последние 2 сообщения" & "Тали, удали все сообщения")
    const sent = [];
    const handlers = [];
    const tgDeleted = [];
    const botApi = {
      sendMessage: async (chatId, text, opts) => { sent.push({ chatId, text, opts }); return { message_id: sent.length + 500 }; },
      deleteMessage: async (chatId, id) => { tgDeleted.push([chatId, id]); return true; },
      getChatMember: async (_c, uid) => ({ status: 'member', user: { id: uid, is_bot: false } }),
    };
    const bot = { botInfo: { id: 99, username: 'tali_bot' }, api: botApi, on: (f, h) => handlers.push({ filter: f, handler: h }) };
    const ctx2 = new ChatContext();
    const mod2 = new Moderation({ config: cfg, api: botApi, database: db, reports });
    const controller = new TelegramController({
      bot, config: cfg, detector: new SituationDetector(), context: ctx2, moderation: mod2, database: db, reports,
      agent: { run: async () => 'OK' },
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
    assert.deepEqual(tgDeleted, [[-1001, 703], [-1001, 702]]);
    assert(sent.at(-1).text.includes('удалила сообщений: 2'));

    tgDeleted.length = 0;
    await msgHandler({
      message: { chat: { id: -1001, type: 'supergroup' }, from: { id: 10, first_name: 'Admin' }, message_id: 705, date: Math.floor(now / 1000), text: 'Тали, удали все сообщения' },
    });
    await drain();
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
