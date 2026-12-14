import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramController, normalizeMessage } from '../src/telegram.js';
import { ChatContext } from '../src/context.js';
import { SituationDetector } from '../src/triggers/index.js';
import { Moderation } from '../src/moderation.js';

function fixture({ detector = new SituationDetector(), settings = {}, worker, linkSafety, agent } = {}) {
  const handlers = []; const runs = []; const mutes = []; const alerts = []; const sent = [];
  const config = {
    allowedChats: new Set([-1]), adminIds: new Set([1]), OCR_ENABLED: false,
    MAX_CONCURRENT_RUNS: 2, EXPLICIT_COOLDOWN_MS: 1000,
    TRIGGER_CONTEXT_BEFORE: 10, TRIGGER_CONTEXT_AFTER: 0, TRIGGER_CONTEXT_WAIT_MS: 60000,
    ALGORITHMIC_MUTE_ENABLED: true, LINK_CHECK_MAX_QUEUE: 8,
    OCR_MAX_QUEUE: 6, OCR_MAX_BYTES: 1000, TELEGRAM_BOT_TOKEN: 'mock-not-a-real-token', ...settings,
  };
  const bot = {
    botInfo: { id: 99, username: 'test_bot' },
    api: { sendMessage: async (...args) => sent.push(args), getFile: async () => ({ file_path: 'mock.png', file_size: 3 }) },
    on: (filter, handler) => handlers.push({ filter, handler }),
  };
  const context = new ChatContext();
  const controller = new TelegramController({
    bot, config, context, detector, worker, linkSafety,
    moderation: { deterministicMute: async (run, directive) => mutes.push({ run, directive }), ping: async (...args) => alerts.push(args) },
    agent: { run: async (run) => { runs.push(run); return agent ? agent(run) : ''; } },
    logger: { warn() {}, error() {} },
  });
  controller.install();
  const drain = async () => { while (controller.tasks.size) await Promise.allSettled([...controller.tasks]); };
  const update = async (text, extra = {}, edited = false) => {
    const raw = { chat: { id: -1 }, from: { id: 5, first_name: 'User' }, message_id: 1, date: Math.floor(Date.now() / 1000), text, ...extra };
    await handlers.find((row) => Array.isArray(row.filter)).handler(edited ? { editedMessage: raw } : { message: raw });
    await drain();
  };
  return { controller, context, runs, mutes, alerts, sent, update, drain };
}

test('OCR enrichment cannot consume the original caption review before an agent run', async (t) => {
  const f = fixture({ settings: { OCR_ENABLED: true }, worker: { ocr: async () => ({ text: '', confidence: 95 }) } });
  t.after(() => f.controller.stop());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]));
  t.after(() => { globalThis.fetch = originalFetch; });
  await f.update('ты мразь', { message_id: 1, reply_to_message: { from: { id: 7 } } });
  await f.update('ты ничтожество', { message_id: 2, reply_to_message: { from: { id: 7 } } });
  await f.update(undefined, { message_id: 3, caption: 'мразь!', reply_to_message: { from: { id: 7 } }, photo: [{ file_id: 'mock', file_size: 3 }] });
  assert.equal(f.runs.length, 1);
  assert(f.runs[0].decision.reasons.includes('harassment'));
  assert.equal(f.runs[0].message.media.ocrConfidence, 95);
});

test('unchanged edits refresh an outstanding context review instead of losing it', async (t) => {
  const f = fixture({ settings: { TRIGGER_CONTEXT_AFTER: 10 } });
  t.after(() => f.controller.stop());
  for (let id = 1; id <= 3; id++) await f.update('ты мразь', { message_id: id, reply_to_message: { from: { id: 7 } } });
  assert.equal(f.controller.pendingContext.size, 1);
  await f.update('ты мразь', { message_id: 3, edit_date: Math.floor(Date.now() / 1000), reply_to_message: { from: { id: 7 } } }, true);
  for (const key of [...f.controller.pendingContext.keys()]) f.controller.flushTriggerContext(key);
  await f.drain();
  assert.equal(f.runs.length, 1);
  assert.equal(f.context.isCurrent(f.runs[0].message), true);
});

test('an edit removing the evidence also cancels a pending review', async (t) => {
  const f = fixture({ settings: { TRIGGER_CONTEXT_AFTER: 10 } });
  t.after(() => f.controller.stop());
  for (let id = 1; id <= 3; id++) await f.update('ты мразь', { message_id: id, reply_to_message: { from: { id: 7 } } });
  await f.update('Спасибо за объяснение', { message_id: 3, reply_to_message: { from: { id: 7 } } }, true);
  for (const key of [...f.controller.pendingContext.keys()]) f.controller.flushTriggerContext(key);
  await f.drain();
  assert.equal(f.runs.length, 0);
});

test('deterministic spam enforcement never suppresses a simultaneous urgent review', async (t) => {
  const directive = { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 5, evidenceMessageIds: [1] };
  for (const enabled of [true, false]) {
    const f = fixture({ settings: { ALGORITHMIC_MUTE_ENABLED: enabled }, detector: { observe: () => ({
      shouldInvoke: true, urgent: true, urgentCategories: ['threat'], deterministicAction: directive,
    }) } });
    t.after(() => f.controller.stop());
    await f.update('Я тебя убью');
    assert.equal(f.mutes.length, enabled ? 1 : 0);
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0].decision.urgent, true);
  }
});

test('ordinary mentions resolve only from observed usernames without granting privileges', async (t) => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await f.update('Содержательное сообщение', { message_id: 1, from: { id: 7, username: 'KnownUser' } });
  for (let id = 2; id <= 4; id++) await f.update('@KnownUser ты мразь', {
    message_id: id, entities: [{ type: 'mention', offset: 0, length: 10 }],
  });
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].decision.marks.find((mark) => mark.rule === 'harassment').targetUserId, 7);
  assert.equal(f.runs[0].isAdmin, false);
  const unknown = normalizeMessage({ chat: { id: -1 }, from: { id: 5 }, message_id: 1, date: 1,
    text: '@UnknownUser привет', entities: [{ type: 'mention', offset: 0, length: 12 }] });
  assert.equal(unknown.hasMentions, true);
  assert.deepEqual(unknown.mentionedUserIds, []);
});

test('edits do not manufacture a fresh original timestamp', () => {
  const message = normalizeMessage({ chat: { id: -1 }, from: { id: 5 }, message_id: 1, date: 1, edit_date: 100, text: 'Я тебя убью' });
  assert.equal(message.timestamp, 1000);
  assert.equal(message.editedAt, 100000);
});

test('known malware alerts an administrator without an automatic sanction', async (t) => {
  const f = fixture({ linkSafety: { checkMessage: async () => ({ deterministicAction: null,
    adminAlert: { required: true, reason: 'known_other_threat', evidenceMessageIds: [1] } }) } });
  t.after(() => f.controller.stop());
  await f.update('https://example.test/download');
  assert.equal(f.mutes.length, 0);
  assert.equal(f.alerts.length, 1);
  assert.equal(f.alerts[0][1], 'unsafe_link');
});

test('an edited explicit request never publishes an obsolete model response', async (t) => {
  let resolve;
  const output = new Promise((done) => { resolve = done; });
  const f = fixture({ agent: async () => output });
  t.after(() => f.controller.stop());
  const first = f.update('/ai исходный запрос');
  await new Promise((done) => setImmediate(done));
  f.context.add({ ...f.context.getMessage(-1, 1), revision: 999, text: 'изменено' });
  resolve('obsolete');
  await first;
  assert.equal(f.sent.length, 0);
});

test('an equivalent edit during urgent model work schedules a fresh review rather than consuming urgency', async (t) => {
  let finishFirst;
  const gate = new Promise((resolve) => { finishFirst = resolve; });
  let count = 0;
  const f = fixture({ agent: async () => { if (++count === 1) await gate; return ''; } });
  t.after(() => f.controller.stop());
  const first = f.update('Я тебя убью');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.runs.length, 1);
  const edit = f.update('Я тебя убью', { edit_date: Math.floor(Date.now() / 1000) }, true);
  await new Promise((resolve) => setImmediate(resolve));
  finishFirst();
  await Promise.all([first, edit]);
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1].decision.urgent, true);
  assert.equal(f.context.isCurrent(f.runs[1].message), true);
  assert.equal(f.controller.followUps.size, 0);
});

test('escalated chat flamewar ("срач") applies algorithmic 5-minute mute without invoking the LLM', async (t) => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await f.update('Ты уебок', { message_id: 1, from: { id: 5 }, reply_to_message: { from: { id: 6 } } });
  await f.update('Пошел нахуй, мразь', { message_id: 2, from: { id: 6 }, reply_to_message: { from: { id: 5 } } });
  await f.update('Вали отсюда, тварь', { message_id: 3, from: { id: 5 }, reply_to_message: { from: { id: 6 } } });
  await f.update('Закрой ебало, хуесос', { message_id: 4, from: { id: 6 }, reply_to_message: { from: { id: 5 } } });
  assert.equal(f.runs.length, 0);
  assert.equal(f.mutes.length, 1);
  assert.equal(f.mutes[0].directive.reason, 'flamewar');
  assert.equal(f.mutes[0].directive.seconds, 300);
  assert.deepEqual(f.mutes[0].directive.targetUserIds, [5, 6]);
});

test('when ALGORITHMIC_MUTE_ENABLED is false, spam/scam/flamewar/phishing delegate mute/delete decisions to LLM', async (t) => {
  const f = fixture({
    settings: { ALGORITHMIC_MUTE_ENABLED: false, TRIGGER_CONTEXT_AFTER: 10 },
    linkSafety: {
      checkMessage: async (msg) => ({
        deterministicAction: {
          action: 'mute', seconds: 1800, reason: 'confirmed_phishing',
          chatId: msg.chatId, userId: msg.userId, evidenceMessageIds: [msg.messageId],
        },
        adminAlert: { required: true, category: 'unsafe_link', reason: 'confirmed_phishing', evidenceMessageIds: [msg.messageId] },
        evidenceIds: ['gsb:SOCIAL_ENGINEERING:evil'],
      }),
    },
  });
  t.after(() => f.controller.stop());

  // 1. Scam job ad delegates to LLM immediately (no algorithmic mute, no waiting for 10 follow-up messages)
  await f.update('Набираем людей на работенку\nВсему обучим\nЗП 150$\nПодробности @markvelikiy', { message_id: 1, from: { id: 5 } });
  assert.equal(f.mutes.length, 0);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].decision.deterministicAction, null);
  assert.equal(f.runs[0].decision.deterministicCandidate?.reason, 'scam_job_spam');

  // 2. Confirmed phishing link delegates to LLM instead of algorithmic mute
  await f.update('Заходи сюда https://phishing.example/login', { message_id: 2, from: { id: 6 } });
  assert.equal(f.mutes.length, 0);
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1].decision.deterministicCandidate?.reason, 'confirmed_phishing');
});

test('Moderation.llmMute enforces category caps, protects admins, deletes message when requested, and supports shadow mode', async () => {
  const restricted = [];
  const deleted = [];
  const sent = [];
  const api = {
    getChatMember: async (_chatId, uid) => ({
      status: uid === 1 ? 'administrator' : 'member',
      user: { id: uid, is_bot: false },
    }),
    restrictChatMember: async (...args) => restricted.push(args),
    deleteMessage: async (chatId, msgId) => deleted.push([chatId, msgId]),
    sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return { message_id: sent.length }; },
  };
  let shadow = false;
  const recorded = [];
  const reports = { isShadowMode: () => shadow, recordAction: (entry) => recorded.push(entry) };
  const moderation = new Moderation({
    config: { adminIds: new Set([1]), ownerIds: new Set([1]), adminUsernames: [], ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_SECONDS: 300 },
    api, reports, now: () => 100000,
  });
  const baseRun = {
    message: { chatId: -1, userId: 5, messageId: 10, timestamp: 100000, text: 'спам' },
    decision: { shouldInvoke: true, reasons: ['scam_job_spam'] },
    visibleUserIds: new Set([5, 6]),
    isCurrent: () => true,
  };

  // Clamps duration to autonomous cap (1800s) and deletes current message
  const res = await moderation.llmMute(baseRun, { category: 'spam', seconds: 999999, deleteMessage: true, reason: 'Спам-рассылка' });
  assert.equal(res.muted, true);
  assert.equal(res.deleted, true);
  assert.equal(res.seconds, 1800);
  assert.equal(res.durationSeconds, 1800);
  assert.equal(res.requestedSeconds, 999999);
  assert.equal(res.capped, true);
  assert.equal(res.maxAutonomousSeconds, 1800);
  assert.deepEqual(deleted, [[-1, 10]]);
  assert.equal(restricted.length, 1);

  // Deduplicates repeat mute for same user + category within 60s
  const dup = await moderation.llmMute(baseRun, { category: 'spam', seconds: 600 });
  assert.equal(dup.duplicate, true);
  assert.equal(restricted.length, 1);

  // Can mute another visible participant (e.g. flamewar participant 6)
  const flameRes = await moderation.llmMute(baseRun, { userId: 6, category: 'flamewar', seconds: 300 });
  assert.equal(flameRes.muted, true);
  assert.equal(flameRes.userId, 6);
  assert.equal(flameRes.seconds, 300);

  // Refuses to mute an admin or invisible user
  await assert.rejects(moderation.llmMute({ ...baseRun, visibleUserIds: new Set([1, 5, 6]) }, { userId: 1, category: 'spam' }), /защищена|администратор/i);
  await assert.rejects(moderation.llmMute(baseRun, { userId: 999, category: 'spam' }), /не найден в прочитанном контексте/i);

  // Respects shadow mode without touching Telegram
  shadow = true;
  const shadowRes = await moderation.llmMute(baseRun, { userId: 6, category: 'advertising', deleteMessage: false });
  assert.equal(shadowRes.shadow, true);
  assert.equal(shadowRes.muted, false);
  assert.equal(shadowRes.wouldMute, true);
  assert.equal(restricted.length, 2);
});

test('OCR burst window allows 2-photo albums and preserves OCR text on caption edit when file_unique_id is unchanged', async (t) => {
  let ocrCount = 0;
  const f = fixture({
    settings: { OCR_ENABLED: true },
    worker: {
      ocr: async () => {
        ocrCount += 1;
        return { text: `img-text-${ocrCount}`, confidence: 92 };
      },
    },
  });
  t.after(() => f.controller.stop());
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));
  t.after(() => { globalThis.fetch = originalFetch; });

  // 2 photos sent in immediate succession by the same user (album) MUST BOTH get OCR!
  await f.update(undefined, { message_id: 10, caption: 'фото 1', photo: [{ file_id: 'f1', file_unique_id: 'uniq1', file_size: 12 }] });
  await f.update(undefined, { message_id: 11, caption: 'фото 2', photo: [{ file_id: 'f2', file_unique_id: 'uniq2', file_size: 12 }] });
  assert.equal(ocrCount, 2, 'Both photos in a 2-photo burst must be OCRed');
  assert.equal(f.context.getMessage(-1, 10)?.media?.ocrText, 'img-text-1');
  assert.equal(f.context.getMessage(-1, 11)?.media?.ocrText, 'img-text-2');

  // Caption edit with identical file_unique_id preserves existing ocrText without re-running OCR
  await f.update(undefined, {
    message_id: 10,
    edit_date: Math.floor(Date.now() / 1000),
    caption: 'изменённая подпись',
    photo: [{ file_id: 'f1', file_unique_id: 'uniq1', file_size: 12 }],
  }, true);
  assert.equal(ocrCount, 2, 'Unchanged file_unique_id on caption edit should reuse cached OCR');
  assert.equal(f.context.getMessage(-1, 10)?.media?.ocrText, 'img-text-1');
  assert.equal(f.context.getMessage(-1, 10)?.media?.ocrConfidence, 92);
});

test('edited_message aborts stale in-flight run via AbortController signal and owner skips checkLinks/OCR', async (t) => {
  let firstSignal = null;
  let releaseFirst;
  const gate = new Promise((r) => { releaseFirst = r; });
  let linkChecked = 0;
  let ocrCalls = 0;
  const f = fixture({
    settings: { OCR_ENABLED: true, ownerIds: new Set([1]), adminIds: new Set([1]) },
    linkSafety: { checkMessage: async () => { linkChecked += 1; return { deterministicAction: null, adminAlert: null }; } },
    worker: { ocr: async () => { ocrCalls += 1; return { text: 'x', confidence: 90 }; } },
    agent: async (run) => {
      if (run.message.messageId === 60 && !firstSignal) {
        firstSignal = run.signal;
        await gate;
      }
      return '';
    },
  });
  t.after(() => f.controller.stop());

  // Owner messages skip link checks and automation OCR
  await f.update('https://example.test/doc', { message_id: 50, from: { id: 1 } });
  await f.update(undefined, { message_id: 51, from: { id: 1 }, photo: [{ file_id: 'p1', file_size: 10 }] });
  assert.equal(linkChecked, 0);
  assert.equal(ocrCalls, 0);

  // Start an active run on message 60, then edit message 60 -> signal must abort immediately!
  const firstPromise = f.update('Я тебя убью', { message_id: 60, from: { id: 5 } });
  await new Promise((r) => setImmediate(r));
  assert(firstSignal instanceof AbortSignal);
  assert.equal(firstSignal.aborted, false);

  const editPromise = f.update('Просто шутка, извини', {
    message_id: 60, from: { id: 5 }, edit_date: Math.floor(Date.now() / 1000),
  }, true);
  assert.equal(firstSignal.aborted, true, 'edited_message must abort stale in-flight run immediately');
  releaseFirst();
  await Promise.all([firstPromise, editPromise]);
});

test('SituationDetector scam_job_spam caps autonomous mute duration at 1800s (both initial and edit)', () => {
  let now = 1800000000000;
  const detector = new SituationDetector({ now: () => now });
  const scamText = 'Набираем людей на работенку\nВсему обучим\nЗП 150$\nПодробности @markvelikiy';
  const initial = detector.observe({ chatId: -1, userId: 50, messageId: 1, text: scamText, timestamp: now });
  assert.equal(initial.deterministicAction?.reason, 'scam_job_spam');
  assert.equal(initial.deterministicAction?.seconds, 1800);

  detector.observe({ chatId: -1, userId: 51, messageId: 2, text: 'привет', timestamp: now });
  const edited = detector.observe({ chatId: -1, userId: 51, messageId: 2, text: scamText, timestamp: now });
  assert.equal(edited.deterministicAction?.reason, 'scam_job_spam');
  assert.equal(edited.deterministicAction?.seconds, 1800);
});
