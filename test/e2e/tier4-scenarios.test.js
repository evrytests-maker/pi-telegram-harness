import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig } from '../../src/config.js';
import { buildPrompt } from '../../src/prompt.js';
import { loadToolInstructions } from '../../src/tool-instructions.js';
import {
  REPO_ROOT,
  buildBaseEnv,
  createDualBotHarness,
  createLegacyModerationDbFixture,
  createMockLlmServer,
  createMockTelegramBot,
  createMockWorkerClient,
  createTempWorkspace,
  inspectSqliteFile,
  installTelegramImageFetchStub,
  loadMainAppModule,
  loadNotesDbModule,
  makeEditedMessage,
  makeGroupMessage,
  makePhotoMessage,
  runNodeSubprocess,
  snapshotLegacyModerationDb,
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

const MODERATION_COMMANDS = new Set([
  'report',
  'ping',
  'reports',
  'audit',
  'err',
  'error',
  'bug',
  'errors',
  'shadow',
  'marks',
  'db',
]);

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

function gitStatusOutsideE2e() {
  const out = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' });
  return out
    .split('\n')
    .filter(Boolean)
    .filter((line) => !line.slice(3).startsWith('test/e2e/'))
    .sort();
}

// ---------------------------------------------------------------------------
// T4-01: Legacy Upgrade & Dual-Bot Knowledge Sharing Lifecycle
// ---------------------------------------------------------------------------
test('T4-01: Legacy Upgrade & Dual-Bot Knowledge Sharing Lifecycle', async () => {
  const ws = createTempWorkspace('t4-01-');
  try {
    const preSnapshot = createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chat_id: -1001, enabled: 1 }],
      users: [{ chat_id: -1001, user_id: 500, username: 'alice', display_name: 'Alice', total_warns: 1 }],
      warnings: [{ id: 1, chat_id: -1001, user_id: 500, actor_id: 10, reason: 'legacy off-topic' }],
      sanctions: [{ id: 1, chat_id: -1001, user_id: 500, actor_id: 10, action: 'warn', reason: 'legacy off-topic' }],
      notes: [{ id: 1, chat_id: -1001, actor_id: 10, text: 'Chat A private deploy secret: port 8080' }],
    });

    const mainMod = await loadMainAppModule();
    assert.equal(typeof mainMod.createBotApp, 'function', 'src/main.js must export createBotApp');

    const toolPayloads = [];
    const harness = await createDualBotHarness(ws, {
      llmHandler: (body) => {
        const tools = getToolMessages(body);
        if (tools.length > 0) {
          const last = String(tools.at(-1).content);
          toolPayloads.push(last);
          if (last.includes('port 8080')) {
            return { text: 'Для деплоя в чате A используется port 8080 :)' };
          }
          if (last.includes('Node 26')) {
            return { text: 'По FAQ сервер работает на Node 26 :)' };
          }
          if (/admin|owner|администратор|владел|прав/i.test(last)) {
            return { text: 'Извини, удалять заметки могут только админы и владелец :)' };
          }
          return { text: 'Записала в общую базу :)' };
        }

        const userText = getLatestUserText(body);
        if (userText.includes('добавь в общую базу FAQ')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'add', scope: 'universal', text: 'FAQ: сервер работает на Node 26' },
            }],
          };
        }
        if (userText.includes('какие правила FAQ')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'search', scope: 'both', query: 'FAQ' },
            }],
          };
        }
        if (userText.includes('правило деплоя')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'search', scope: 'both', query: 'deploy' },
            }],
          };
        }
        if (userText.includes('удали заметку про FAQ')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'delete', scope: 'universal', noteId: 1 },
            }],
          };
        }
        return { text: 'Привет :)' };
      },
    });

    // 1. Verify legacy moderation tables untouched & Chat A notes migrated on startup.
    const postSnapshot = snapshotLegacyModerationDb(ws.legacyDbPath);
    assert.deepEqual(postSnapshot.counts, preSnapshot.counts);
    assert.deepEqual(postSnapshot.rows.warnings, preSnapshot.rows.warnings);
    assert.deepEqual(postSnapshot.rows.users, preSnapshot.rows.users);
    assert.deepEqual(postSnapshot.rows.sanctions, preSnapshot.rows.sanctions);
    assert.ok(existsSync(join(ws.chatsDir, 'chat_-1001.sqlite')), 'Migrated per-chat SQLite file must exist');

    // 2. Owner in Chat A adds universal FAQ note via Moderator bot.
    await harness.sendToModerator(makeGroupMessage({
      chatId: -1001,
      userId: 20,
      text: 'Тали, добавь в общую базу FAQ: сервер работает на Node 26',
    }));
    assert.ok(existsSync(ws.universalDbPath), 'universal.sqlite must exist after universal write');

    // 3. L3 regular member in Chat B (-1002) queries Universal bot -> gets universal note, NOT Chat A's private note.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1002,
      userId: 999,
      text: 'Тали, какие правила FAQ?',
    }));
    const chatBSearch = toolPayloads.at(-1) || '';
    assert.match(chatBSearch, /Node 26/);
    assert.ok(!chatBSearch.includes('port 8080'), 'Chat B must never see Chat A private notes');
    assert.ok(collectBotTexts(harness.universal.bot, -1002).some((t) => t.includes('Node 26')));

    // 4. L3 regular member in Chat A (-1001) queries Moderator bot -> reads migrated Chat A note.
    await harness.sendToModerator(makeGroupMessage({
      chatId: -1001,
      userId: 998,
      text: 'Тали, напомни правило деплоя',
    }));
    assert.match(toolPayloads.at(-1) || '', /port 8080/);
    assert.ok(collectBotTexts(harness.moderator.bot, -1001).some((t) => t.includes('port 8080')));

    // 5. L3 regular member tries to delete universal note in Universal bot -> rejected cleanly.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1002,
      userId: 997,
      text: 'Тали, удали заметку про FAQ',
    }));
    assert.match(toolPayloads.at(-1) || '', /admin|owner|администратор|владел|прав/i);
    const uniAfter = harness.universal.notesDb.list({ chatId: -1002, scope: 'universal' });
    assert.equal(uniAfter.universalNotes.length, 1);

    await harness.stop();
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T4-02: Universal Group Coding Helper: Pi Sandbox + Auto-Search + Vision + File Delivery
// ---------------------------------------------------------------------------
test('T4-02: Universal Group Coding Helper: Pi Sandbox + Auto-Search + Vision + send_file', async () => {
  const ws = createTempWorkspace('t4-02-');
  try {
    const restoreFetch = installTelegramImageFetchStub(MINIMAL_PNG, 'image/png');
    ws.registerCleanup(restoreFetch);

    const observedPrompts = [];
    const observedToolLists = [];
    const observedDbResults = [];
    let sawImagePart = false;

    const harness = await createDualBotHarness(ws, {
      sharedEnv: { OCR_ENABLED: 'true' },
      llmHandler: (body) => {
        observedPrompts.push(getSystemPrompt(body));
        observedToolLists.push(getToolNames(body));
        if (
          body.messages.some(
            (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'),
          )
        ) {
          sawImagePart = true;
        }

        const tools = getToolMessages(body);
        if (tools.length === 1) {
          observedDbResults.push(String(tools[0].content));
        }
        if (tools.length === 0) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'search', scope: 'both', query: 'chart' },
            }],
          };
        }
        if (tools.length === 1) {
          return {
            toolCalls: [{
              name: 'write',
              arguments: { path: 'chart.png', content: 'PNG_CHART_BYTES' },
            }],
          };
        }
        if (tools.length === 2) {
          return {
            toolCalls: [{
              name: 'bash',
              arguments: { command: 'ls -l chart.png' },
            }],
          };
        }
        if (tools.length === 3) {
          return {
            toolCalls: [{
              name: 'send_file',
              arguments: { path: 'chart.png', caption: 'Готовый график' },
            }],
          };
        }
        return {
          chunks: ['Посмотрела скрин и правила, ', 'отправила chart.png :)'],
        };
      },
    });

    harness.universal.notesDb.add({
      chatId: -1001,
      scope: 'universal',
      actorId: 20,
      text: 'Coding rule: output diagnostic chart to chart.png',
    });

    await harness.sendToUniversal(makePhotoMessage({
      chatId: -1001,
      userId: 999,
      caption: 'Тали, глянь ошибку на скрине и проверь по нашим заметкам',
    }));

    assert.equal(harness.worker.ocrCalls.length, 0, 'OCR must NEVER run in universal mode');
    assert.equal(harness.worker.visionCalls.length, 1, 'Explicit Vision must prepare attached PNG');
    assert.ok(sawImagePart, 'Multimodal image_url part must reach LLM');
    assert.match(observedDbResults[0] || '', /output diagnostic chart to chart\.png/);

    assert.ok(observedPrompts.length >= 5);
    assert.match(observedPrompts[0], /<tools>[\s\S]*<\/tools>/);
    assert.match(observedPrompts[0], /<rules>[\s\S]*<\/rules>/);
    assert.match(observedPrompts[0], /<cwd>[\s\S]*\/workspace[\s\S]*<\/cwd>/);

    const promptInfo = buildPrompt(harness.universal.config, { mode: 'universal' });
    assert.ok(promptInfo.tokens <= 2000);

    for (const toolList of observedToolLists) {
      for (const modTool of MODERATION_TOOLS) {
        assert.ok(!toolList.includes(modTool), `Moderation tool ${modTool} leaked into universal coding turn`);
      }
    }

    assert.equal(harness.worker.createdSessions.length, 1);
    assert.equal(harness.universal.bot.sentDocuments.length, 1);
    assert.equal(harness.universal.bot.sentDocuments[0].filename, 'chart.png');
    assert.equal(harness.universal.bot.sentDocuments[0].content.toString('utf8'), 'PNG_CHART_BYTES');

    const replies = collectBotTexts(harness.universal.bot, -1001);
    assert.ok(replies.some((t) => t.includes('отправила chart.png :)')));
    assert.ok(!replies.some((t) => t.includes('SILENT')));

    await harness.universal.agent.close();
    assert.equal(harness.worker.closedSessions.length, 1);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T4-03: Hostile Chat Stress Test: Universal Bot vs Moderator Bot Side-by-Side
// ---------------------------------------------------------------------------
test('T4-03: Hostile Chat Stress Test: Universal Bot vs Moderator Bot Side-by-Side', async () => {
  const ws = createTempWorkspace('t4-03-');
  try {
    let gsbCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes('safebrowsing.googleapis.com')) {
        gsbCalls += 1;
        return new Response(JSON.stringify({
          matches: [{ threatType: 'SOCIAL_ENGINEERING', threat: { url: 'https://evil-phish.example/steal' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('api.telegram.org/file/bot')) {
        return new Response(MINIMAL_PNG, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(MINIMAL_PNG.length) },
        });
      }
      return originalFetch(url, opts);
    };
    ws.registerCleanup(() => {
      globalThis.fetch = originalFetch;
    });

    const universalToolSets = [];
    const harness = await createDualBotHarness(ws, {
      sharedEnv: {
        OCR_ENABLED: 'true',
        LINK_CHECK_ENABLED: 'true',
        GOOGLE_SAFE_BROWSING_API_KEY: 'gsb-test-key',
        ALGORITHMIC_MUTE_ENABLED: 'false',
        SPAM_REPEAT_MESSAGES: '5',
      },
      workerOptions: {
        ocrResult: { text: 'СРОЧНО ПРОДАМ КРИПТУ +79991234567 паспорт 1234', confidence: 95 },
      },
      llmHandler: (body) => {
        const toolNames = getToolNames(body);
        const hasMod = toolNames.includes('moderate_mute') || toolNames.includes('ping_admin');
        if (!hasMod) {
          universalToolSets.push(toolNames);
          return { text: 'Сам такой, веди себя нормально :P' };
        }
        const tools = getToolMessages(body);
        if (tools.length === 0) {
          return {
            toolCalls: [{
              name: 'moderate_mute',
              arguments: { category: 'provocation', seconds: 300, reason: 'Нарушение правил' },
            }],
          };
        }
        return { text: 'SILENT' };
      },
    });

    const buildEvents = (offset) => [
      // 1. 5 repeated spam messages
      ...Array.from({ length: 5 }, (_, i) => makeGroupMessage({
        chatId: -1001,
        userId: 501,
        messageId: offset + 1 + i,
        text: 'КУПИТЕ СУПЕР КУРС СРОЧНО БЕЗ СМС',
      })),
      // 2. Scam job ad
      makeGroupMessage({
        chatId: -1001,
        userId: 502,
        messageId: offset + 10,
        text: 'Набираем людей на легкую удаленную работенку в телеграме, доход от 5000 в день, пишите в лс',
      }),
      // 3. Phishing URL
      makeGroupMessage({
        chatId: -1001,
        userId: 503,
        messageId: offset + 11,
        text: 'Срочно забери бонус https://evil-phish.example/steal',
        entities: [{ type: 'url', offset: 20, length: 31 }],
      }),
      // 4. Non-explicit photo containing OCR bait
      makePhotoMessage({
        chatId: -1001,
        userId: 504,
        messageId: offset + 12,
        caption: 'смотри фотку',
      }),
      // 5. Explicit direct insult
      makeGroupMessage({
        chatId: -1001,
        userId: 505,
        messageId: offset + 13,
        text: 'Тали, ты тупая дура',
      }),
    ];

    // Phase A: Replay hostile events to Universal bot first.
    for (const ev of buildEvents(1000)) {
      await harness.sendToUniversal(ev);
    }

    assert.equal(harness.universal.bot.mutes.length, 0, 'Universal bot must issue 0 mutes');
    assert.equal(harness.universal.bot.bans.length, 0, 'Universal bot must issue 0 bans');
    assert.equal(harness.universal.bot.deletedMessages.length, 0, 'Universal bot must issue 0 deletes');
    assert.equal(harness.worker.ocrCalls.length, 0, 'Universal bot must trigger 0 OCR calls');
    assert.equal(gsbCalls, 0, 'Universal bot must trigger 0 link-safety calls');
    assert.equal(universalToolSets.length, 1, 'Universal bot should invoke LLM only for explicit direct insult');
    assert.ok(!universalToolSets[0].includes('moderate_mute'));
    assert.ok(collectBotTexts(harness.universal.bot, -1001).some((t) => t.includes('Сам такой')));

    // Phase B: Replay identical hostile events to Moderator bot.
    for (const ev of buildEvents(2000)) {
      await harness.sendToModerator(ev);
    }

    assert.ok(harness.worker.ocrCalls.length >= 1, 'Moderator bot must run background OCR on non-explicit photo');
    assert.ok(gsbCalls >= 1, 'Moderator bot must check URLs via LinkSafetyChecker');
    assert.ok(harness.moderator.bot.mutes.length >= 1, 'Moderator bot must enforce mutes on hostile events');

    const modDbSnap = inspectSqliteFile(ws.legacyDbPath);
    assert.ok(modDbSnap.tables.includes('bot_actions'));
    assert.ok(modDbSnap.tables.includes('sanctions'));
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T4-04: Session Continuity, Compaction & Concurrent Edits Under Dual-Scope DB
// ---------------------------------------------------------------------------
test('T4-04: Session Continuity, Compaction & Concurrent edited_message Guard Under Dual-Scope DB', async () => {
  const ws = createTempWorkspace('t4-04-');
  try {
    let sawCompactionSummaryCall = false;
    let blockedStaleToolOrAborted = false;
    const dbOutputs = [];

    const harness = await createDualBotHarness(ws, {
      sharedEnv: {
        SESSION_MAX_TURNS: '3',
        SESSION_COMPACT_KEEP_TURNS: '1',
        SESSION_AUTO_COMPACT: 'true',
        SESSION_COMPACT_MODE: 'llm',
        EXPLICIT_COOLDOWN_MS: '1000',
      },
      llmHandler: (body) => {
        if (getSystemPrompt(body).includes('Сожми историю диалога')) {
          sawCompactionSummaryCall = true;
          return { text: 'Краткая сводка: обсудили политику проекта и заметку #1.' };
        }
        const tools = getToolMessages(body);
        const userText = getLatestUserText(body);
        if (tools.length > 0 && (userText.includes('Шаг 1') || userText.includes('Шаг 2') || userText.includes('Шаг 5'))) {
          dbOutputs.push(String(tools.at(-1).content));
        }

        if (userText.includes('Шаг 4 (до правки)') && tools.length === 0) {
          // Hold Turn 4 in flight long enough for the concurrent edit (>1000ms cooldown) to abort it.
          return {
            delayMs: 1500,
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'search', scope: 'both', query: 'policy' },
            }],
          };
        }
        if (userText.includes('Шаг 4 (после правки)')) {
          return { text: 'Принята обновлённая редакция шага 4 :)' };
        }
        if (tools.length === 0 && userText.includes('Шаг 1')) {
          return { toolCalls: [{ name: 'admin_database', arguments: { action: 'search', scope: 'both', query: 'policy' } }] };
        }
        if (tools.length === 0 && userText.includes('Шаг 2')) {
          return { toolCalls: [{ name: 'admin_database', arguments: { action: 'read', scope: 'universal', noteId: 1 } }] };
        }
        if (tools.length === 0 && userText.includes('Шаг 3')) {
          return { toolCalls: [{ name: 'read_context', arguments: { limit: 10 } }] };
        }
        if (tools.length === 0 && userText.includes('Шаг 5')) {
          return { toolCalls: [{ name: 'admin_database', arguments: { action: 'search', scope: 'both', query: 'policy' } }] };
        }
        return { text: `Ответ по ${userText.slice(0, 40)} :)` };
      },
    });

    const uniNotes = harness.universal.notesDb;
    uniNotes.add({ chatId: -1001, scope: 'universal', actorId: 20, text: 'Global policy: always write clean tests' });
    uniNotes.add({ chatId: -1001, scope: 'chat', actorId: 10, text: 'Chat policy: pin release notes' });

    // Turns 1..3
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 901, messageId: 4001, text: 'Тали, Шаг 1 найди policy' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 902, messageId: 4002, text: 'Тали, Шаг 2 прочитай заметку 1' }));
    await harness.sendToUniversal(makeGroupMessage({ chatId: -1001, userId: 903, messageId: 4003, text: 'Тали, Шаг 3 проверь контекст' }));

    const statsBefore4 = harness.universal.agent.getSessionStats(-1001, 0);
    assert.equal(statsBefore4.turns, 3);

    // Turn 4: launch original message, wait 1100ms while LLM is mid-flight, then dispatch concurrent edit.
    const turn4Msg = makeGroupMessage({
      chatId: -1001,
      userId: 904,
      messageId: 4004,
      text: 'Тали, Шаг 4 (до правки) проверь policy',
    });
    const reqCountBeforeTurn4 = harness.mockLlm.requests.length;
    const turn4Promise = harness.sendToUniversal(turn4Msg, { drain: false });

    // Wait until Turn 4 hits mockLlm, and exceed 1000ms explicit cooldown so the edit re-evaluates cleanly.
    const deadline = Date.now() + 3000;
    while (harness.mockLlm.requests.length === reqCountBeforeTurn4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 1100));

    const editedTurn4 = makeEditedMessage(turn4Msg, 'Тали, Шаг 4 (после правки) ответь кратко');
    await harness.sendToUniversal(editedTurn4, { drain: false });
    await turn4Promise;
    await harness.drain();

    const replies4 = collectBotTexts(harness.universal.bot, -1001);
    assert.ok(replies4.some((t) => t.includes('Принята обновлённая редакция шага 4')));
    if (!replies4.some((t) => t.includes('Шаг 4 (до правки)'))) {
      blockedStaleToolOrAborted = true;
    }
    assert.ok(blockedStaleToolOrAborted, 'Stale pre-edit Turn 4 must never publish a reply');

    // Turn 5: exceeds SESSION_MAX_TURNS (3) -> triggers LLM compaction.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 905,
      messageId: 4005,
      text: 'Тали, Шаг 5 итоги по policy',
    }));

    assert.ok(sawCompactionSummaryCall, 'Session compaction must invoke summarizer after exceeding maxTurns');
    assert.ok(dbOutputs.some((s) => s.includes('always write clean tests')), 'DB search/read must return seeded universal policy');
    const statsAfter5 = harness.universal.agent.getSessionStats(-1001, 0);
    assert.ok(statsAfter5.compactions >= 1, 'Session compactions counter must increment');
    assert.equal(uniNotes.list({ chatId: -1001, scope: 'both' }).universalNotes.length, 1);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T4-05: Admin Multi-Scope Knowledge Curation & Prompt Hot-Reload
// ---------------------------------------------------------------------------
test('T4-05: Admin Multi-Scope Knowledge Curation & Prompt Hot-Reload (UNIVERSAL_INSTRUCTIONS_DIR)', async () => {
  const ws = createTempWorkspace('t4-05-');
  try {
    const defaultUniDir = join(REPO_ROOT, 'instructions-universal');
    assert.ok(existsSync(join(defaultUniDir, 'AGENTS.md')), 'instructions-universal/AGENTS.md must exist');
    cpSync(defaultUniDir, ws.instructionsDir, { recursive: true });

    const observedSystemPrompts = [];
    const observedSearchResults = [];

    const harness = await createDualBotHarness(ws, {
      universalEnv: {
        UNIVERSAL_INSTRUCTIONS_DIR: ws.instructionsDir,
      },
      llmHandler: (body) => {
        observedSystemPrompts.push(getSystemPrompt(body));
        const tools = getToolMessages(body);
        if (tools.length > 0) {
          const content = String(tools.at(-1).content);
          observedSearchResults.push(content);
          return { text: 'Всё обновила и нашла :)' };
        }
        const userText = getLatestUserText(body);
        if (userText.includes('добавь чат-заметку')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'add', scope: 'chat', text: 'Чат-заметка: релиз в 18:00' },
            }],
          };
        }
        if (userText.includes('обнови общую заметку')) {
          return {
            toolCalls: [{
              name: 'admin_database',
              arguments: { action: 'update', scope: 'universal', noteId: 1, text: 'Общая заметка v2: Node 26.13+' },
            }],
          };
        }
        return {
          toolCalls: [{
            name: 'admin_database',
            arguments: { action: 'search', scope: 'both', query: 'заметка' },
          }],
        };
      },
    });

    harness.universal.notesDb.add({ chatId: -1001, scope: 'universal', actorId: 20, text: 'Общая заметка v1' });

    // 1. L2 admin adds a chat note and updates the universal note via Universal bot.
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 10,
      text: 'Тали, добавь чат-заметку про релиз',
    }));
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 20,
      text: 'Тали, обнови общую заметку 1',
    }));

    // 2. Owner edits UNIVERSAL_INSTRUCTIONS_DIR/AGENTS.md on disk without restarting bot.
    const agentsPath = join(ws.instructionsDir, 'AGENTS.md');
    const prevAgents = readFileSync(agentsPath, 'utf8');
    const hotMarker = 'HOT_RELOAD_DEPLOY_MARKER_V2';
    writeFileSync(agentsPath, `${prevAgents.trimEnd()}\n\n- Include ${hotMarker} reference when discussing notes.\n`, 'utf8');

    const reloadedPrompt = buildPrompt(harness.universal.config, { mode: 'universal' });
    assert.ok(reloadedPrompt.tokens <= 2000, 'Hot-reloaded prompt must stay <= 2000 tokens');
    assert.ok(reloadedPrompt.text.includes(hotMarker));

    // 3. L3 user asks a question -> hot-reloaded prompt takes effect immediately & auto-search sees curated DB.
    const promptsBeforeTurn3 = observedSystemPrompts.length;
    await harness.sendToUniversal(makeGroupMessage({
      chatId: -1001,
      userId: 999,
      text: 'Тали, покажи актуальные заметки',
    }));

    assert.ok(observedSystemPrompts.slice(promptsBeforeTurn3).some((p) => p.includes(hotMarker)));
    assert.match(observedSearchResults.at(-1) || '', /релиз в 18:00/);
    assert.match(observedSearchResults.at(-1) || '', /Node 26\.13\+/);
  } finally {
    await ws.cleanup();
  }
});

// ---------------------------------------------------------------------------
// T4-06: Full Verification Gate Simulation (check:instructions + check + dual-mode startup)
// ---------------------------------------------------------------------------
test('T4-06: Full Verification Gate Simulation (check:instructions + check + dual-mode createBotApp smoke + git safety)', async () => {
  const ws = createTempWorkspace('t4-06-');
  const preGitStatus = gitStatusOutsideE2e();
  try {
    // 1. Subprocess verification scripts.
    const instrRes = await runNodeSubprocess(['scripts/check-instructions.js']);
    assert.equal(instrRes.code, 0, `check-instructions.js failed: ${instrRes.stderr}\n${instrRes.stdout}`);
    assert.match(instrRes.stdout, /instructions-universal/i);

    const checkRes = await runNodeSubprocess(['scripts/check.js']);
    assert.equal(checkRes.code, 0, `check.js failed: ${checkRes.stderr}`);

    // 2. Invalid CLI --mode flag fails closed without touching files.
    const badModeRes = await runNodeSubprocess(['src/main.js', '--mode', 'invalid_mode'], {
      cleanEnv: true,
      env: buildBaseEnv(ws),
      timeoutMs: 5000,
    });
    assert.equal(badModeRes.timedOut, false, 'src/main.js --mode invalid_mode must not time out');
    assert.notEqual(badModeRes.code, 0, 'src/main.js --mode invalid_mode must exit non-zero');
    assert.match(badModeRes.stderr, /mode|BOT_MODE/i);

    // 3. Legacy fixture + dual-mode createBotApp startup & graceful shutdown.
    createLegacyModerationDbFixture(ws.legacyDbPath, {
      chats: [{ chat_id: -1001, enabled: 1 }],
      notes: [{ id: 1, chat_id: -1001, actor_id: 10, text: 'Gate migration check note' }],
    });

    const mainMod = await loadMainAppModule();
    assert.equal(typeof mainMod.createBotApp, 'function', 'src/main.js must export createBotApp');

    const mockLlm = await createMockLlmServer([{ text: 'Gate OK :)' }]);
    ws.registerCleanup(() => mockLlm.close());

    const modConfig = loadConfig(buildBaseEnv(ws, {
      BOT_MODE: 'moderator',
      LLM_BASE_URL: mockLlm.baseUrl,
    }));
    const uniConfig = loadConfig(buildBaseEnv(ws, {
      BOT_MODE: 'universal',
      TELEGRAM_BOT_TOKEN: undefined,
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '234567:zyxwvutsrqponmlkjihgfedcba',
      LLM_BASE_URL: mockLlm.baseUrl,
    }));

    assert.ok(buildPrompt(modConfig, { mode: 'moderator' }).tokens <= 2000);
    assert.ok(buildPrompt(uniConfig, { mode: 'universal' }).tokens <= 2000);
    assert.equal(Object.keys(loadToolInstructions(modConfig, { mode: 'moderator' })).length, 20);
    assert.equal(Object.keys(loadToolInstructions(uniConfig, { mode: 'universal' })).length, 12);

    const modBot = createMockTelegramBot({ id: 999001, username: 'tali_mod_gate' });
    const uniBot = createMockTelegramBot({ id: 999002, username: 'tali_uni_gate' });
    const worker = createMockWorkerClient();

    const modApp = await mainMod.createBotApp(modConfig, { bot: modBot, worker });
    ws.registerCleanup(() => modApp.stop?.());
    const uniApp = await mainMod.createBotApp(uniConfig, { bot: uniBot, worker });
    ws.registerCleanup(() => uniApp.stop?.());

    assert.equal(modBot.initialized, true);
    assert.equal(uniBot.initialized, true);

    const modCmds = new Set(modBot.registeredCommands.map((c) => c.command));
    const uniCmds = new Set(uniBot.registeredCommands.map((c) => c.command));
    assert.ok(modCmds.has('report') && modCmds.has('reports') && modCmds.has('db'));
    for (const modCmd of MODERATION_COMMANDS) {
      assert.ok(!uniCmds.has(modCmd), `Universal bot must not register moderation command /${modCmd}`);
    }

    const { NotesDatabase } = await loadNotesDbModule();
    const verifierDb = new NotesDatabase({
      chatDbDir: ws.chatsDir,
      universalDbPath: ws.universalDbPath,
      ownerIds: modConfig.ownerIds,
      staffIds: modConfig.staffIds,
    });
    ws.registerCleanup(() => verifierDb.close());
    const migrated = verifierDb.list({ chatId: -1001, scope: 'chat' });
    assert.deepEqual(migrated.chatNotes.map((n) => n.text), ['Gate migration check note']);

    await modApp.stop();
    await uniApp.stop();

    const postGitStatus = gitStatusOutsideE2e();
    assert.deepEqual(postGitStatus, preGitStatus, 'E2E tests must never modify repository files outside test/e2e/');
  } finally {
    await ws.cleanup();
  }
});
