import test from 'node:test';
import assert from 'node:assert/strict';
import { SituationDetector } from '../src/triggers/index.js';
import { normalizeForDetection } from '../src/triggers/text.js';

const DAY = 86400000;
function fixture(options = {}) {
  let now = 1800000000000;
  let id = 0;
  const detector = new SituationDetector({ ...options, now: () => now });
  return {
    detector,
    time: () => now,
    advance: (ms) => { now += ms; },
    send: (text = '', extra = {}) => detector.observe({ chatId: 1, userId: 10, messageId: ++id, text, timestamp: now, ...extra }),
    snapshot: (chatId = 1, userId = 10) => detector.snapshot(chatId, userId),
  };
}
const has = (decision, rule) => decision.marks.some((mark) => mark.rule === rule);

test('ordinary conversation, casual swearing and a personal threshold crossing', () => {
  const f = fixture();
  for (const [userId, text] of [[1, 'В новостях опять обсуждают убийство политика'], [2, 'Это про тот суд?'],
    [1, 'Да. В статье цитировали: «Я тебя убью»'], [2, 'Бля, пропустил начало'], [3, 'Потом запись выложат'],
    [4, 'Заебали эти пробки, охуеть просто'], [5, 'Ну ты и клоун, дебил блин'], [6, 'Отстаньте, хватит, отвали']]) {
    const r = f.send(text, { userId, replyToUserId: 99 });
    assert.equal(r.shouldInvoke, false, text);
    assert.equal(r.userScore, 0, text);
  }
  for (let i = 0; i < 3; i++) {
    f.advance(10000);
    const r = f.send(`Купи курс за 500 рублей https://example.test/c/${i}`, { userId: 5 });
    assert.equal(r.activation, i === 2 ? 'user' : null);
    assert.equal(r.deterministicAction, null);
    f.send('Проверю чуть позже', { userId: 30 + i });
  }
  assert.equal(f.snapshot(1, 5).userScore, 0);
  const direct = f.send('Я тебя убью', { userId: 5 });
  assert.equal(direct.userScore, 1);
  assert.equal(direct.activation, 'urgent');
});

test('group threshold pools distinct participants and rules without individual sanctions', () => {
  const f = fixture();
  for (let i = 1; i <= 6; i++) {
    const r = f.send(i % 2 ? 'Ты мразь' : 'Купи курс за 500 рублей', { replyToUserId: 90 + i, userId: i });
    assert.equal(r.userScore, 1 / 3);
    assert.equal(r.chatScore, i / 3);
    assert.equal(r.activation, i === 6 ? 'chat' : null);
    assert.equal(r.shouldInvoke, i === 6);
    assert.equal(r.urgent, false);
    assert.equal(r.deterministicAction, null);
    if (i === 6) assert.deepEqual(r.chatEvidenceMessageIds, [1, 2, 3, 4, 5, 6]);
  }
  assert.equal(f.snapshot().chatScore, 0);
  assert.equal(f.send('Спокойной ночи').shouldInvoke, false);
});

test('chat meter respects duplicates, edits, chat isolation and partial expiry of another author', () => {
  const f = fixture();
  f.send('Купи курс за 500 рублей', { messageId: 91 });
  f.send('Купи курс за 500 рублей', { messageId: 91 });
  assert.equal(f.snapshot(1, 77).chatScore, 1 / 3);
  f.send('Просто читаю книгу', { messageId: 91 });
  assert.equal(f.snapshot(1, 77).chatScore, 0);
  f.send('Купи курс за 500 рублей');
  f.advance(100);
  f.send('Купи курс за 700 рублей', { userId: 11 });
  assert.equal(f.snapshot(2, 10).chatScore, 0);
  f.advance(599900);
  assert.equal(f.send('Это точно тот файл?', { userId: 77 }).chatScore, 1 / 3);
  f.advance(100);
  assert.equal(f.snapshot(1, 77).chatScore, 0);
});

test('chat-wide flamewar ("срач") detects escalating conflicts without an LLM and emits a 5-minute mute', () => {
  const f = fixture();
  // 3 distinct active participants piling on victim 50 (third joins thread without explicit reply).
  const first = f.send('Пошел нахуй, уебок', { userId: 1, replyToUserId: 50 });
  assert.equal(first.shouldInvoke, false);
  assert.equal(first.deterministicAction, null);
  const second = f.send('Вали отсюда, ты тут никому не нужен', { userId: 2, replyToUserId: 50 });
  assert.equal(second.shouldInvoke, false);
  assert.equal(second.deterministicAction, null);
  const third = f.send('Закрой ебало, мразь', { userId: 3 });
  assert.equal(third.shouldInvoke, true);
  assert.equal(third.activation, 'chat');
  assert.equal(third.urgent, false);
  assert.equal(has(third, 'flamewar'), true);
  const mark = third.marks.find((m) => m.rule === 'flamewar');
  assert.equal(mark.targetUserId, 50);
  assert.deepEqual(mark.participantUserIds, [1, 2, 3]);
  assert.deepEqual(third.chatEvidenceMessageIds, [1, 2, 3]);
  assert.deepEqual(third.deterministicAction, {
    action: 'mute', seconds: 300, reason: 'flamewar', category: 'flamewar',
    chatId: 1, userId: 3, targetUserIds: [1, 2, 3], evidenceMessageIds: [1, 2, 3],
  });

  // Ordinary срач with swearing / "пошел нахуй" activates 2x sensitivity without auto-muting.
  const ordinary = fixture();
  const s1 = ordinary.send('Пошел нахуй', { userId: 1, replyToUserId: 2 });
  assert.equal(s1.flamewarActive, false);
  assert.equal(s1.scoreMultiplier, 1);
  assert.equal(s1.userScore, 2 / 6);
  const s2 = ordinary.send('Сам иди нахуй', { userId: 2, replyToUserId: 1 });
  assert.equal(s2.flamewarActive, true);
  assert.equal(s2.scoreMultiplier, 2);
  assert.equal(s2.userScore, 4 / 6);
  assert.equal(s2.deterministicAction, null);
  // Even 4 bare sendoffs do not trigger 5-min auto-mute, only periodic checks via 2x multiplier.
  assert.equal(ordinary.send('Да иди ты нахуй', { userId: 1, replyToUserId: 2 }).deterministicAction, null);
  assert.equal(ordinary.send('Отъебись, иди нахуй', { userId: 2, replyToUserId: 1 }).deterministicAction, null);
  // Any additional warning mark during an active flamewar gets 2x score and triggers review twice as fast.
  const escalatedCheck = ordinary.send('Купи курс за 500 рублей', { userId: 1 });
  assert.equal(escalatedCheck.flamewarActive, true);
  assert.equal(escalatedCheck.scoreMultiplier, 2);
  assert.equal(escalatedCheck.shouldInvoke, true);

  // Mutual relentless срач crossing into severe abuse: 4th severe attack triggers 5-minute mute for both.
  const mutual = fixture();
  assert.equal(mutual.send('Ты уебок', { userId: 1, replyToUserId: 2 }).deterministicAction, null);
  assert.equal(mutual.send('Пошел нахуй, мразь', { userId: 2, replyToUserId: 1 }).deterministicAction, null);
  assert.equal(mutual.send('Вали отсюда, тварь', { userId: 1, replyToUserId: 2 }).deterministicAction, null);
  const fourth = mutual.send('Закрой ебало, хуесос', { userId: 2, replyToUserId: 1 });
  assert.equal(has(fourth, 'flamewar'), true);
  assert.equal(fourth.activation, 'chat');
  assert.deepEqual(fourth.deterministicAction, {
    action: 'mute', seconds: 300, reason: 'flamewar', category: 'flamewar',
    chatId: 1, userId: 2, targetUserIds: [1, 2], evidenceMessageIds: [1, 2, 3, 4],
  });
  // After 5-minute mute expires, if ONLY user 1 speaks again, silent user 2 must NOT be re-muted.
  mutual.advance(310000);
  const soloFollowup = mutual.send('Ты мразь', { userId: 1, replyToUserId: 2 });
  assert.equal(soloFollowup.deterministicAction, null);

  // Small retentionMs (allowed by config.js) must clamp default flamewarWindowMs instead of throwing.
  assert.doesNotThrow(() => new SituationDetector({ retentionMs: 600000 }));

  // Owner messages are ignored by detector triggers while still breaking another user's spam sequence.
  const ownerBreak = fixture();
  for (let i = 0; i < 4; i++) ownerBreak.send('повтор', { userId: 10 });
  const ownerRes = ownerBreak.send('Я тебя убью', { userId: 30, isOwner: true });
  assert.equal(ownerRes.ignored, 'owner');
  assert.equal(ownerRes.urgent, false);
  assert.equal(ownerBreak.send('повтор', { userId: 10 }).deterministicAction, null);
});

test('mother insult candidate invokes model for context verification without forcing urgent mute', () => {
  for (const text of ['Ебал твою мать', 'Твоя мамаша шлюха', 'Мамке привет передавай', 'Ебал мать Габена', 'Сын шлюхи', 'Ты безмамный', 'Мамкоеб', 'Твоя мать на трассе стоит', 'fuck your mom']) {
    const res = fixture().send(text);
    assert.equal(has(res, 'mother_insult_candidate'), true, text);
    assert.equal(res.shouldInvoke, true, text);
    assert.equal(res.urgent, false, text);
    assert.equal(res.deterministicAction, null, text);
  }
  for (const text of ['Моя мама сегодня приехала', 'У меня мать заболела', '«Ебал твою мать» — пример', 'Мать и дитя в картине']) {
    const res = fixture().send(text);
    assert.equal(has(res, 'mother_insult_candidate'), false, text);
    assert.equal(res.shouldInvoke, false, text);
  }
});

test('rules 1, 2, 5, and 9 candidates score and invoke model review while respecting exemptions', () => {
  const hate = fixture().send('Все верующие мрази, их надо сжигать');
  assert.equal(has(hate, 'hate_incitement_candidate'), true);
  assert.equal(hate.shouldInvoke, true);
  assert.equal(has(fixture().send('Убить всех верующих'), 'hate_incitement_candidate'), true);
  assert.equal(fixture().send('Обсуждаем историю религии и политики').score, 0);

  const nazi = fixture().send('Зиг хайль 1488');
  assert.equal(has(nazi, 'prohibited_symbol_candidate'), true);
  assert.equal(nazi.shouldInvoke, true);

  const violence = fixture().send('Призываю к насилию, идите убивать');
  assert.equal(has(violence, 'violence_call_candidate'), true);
  assert.equal(violence.shouldInvoke, true);

  const crypto = fixture().send('Криптосигналы и пассивный доход, заходи https://example.test/scam');
  assert.equal(has(crypto, 'promotion_candidate'), true);

  const imp = fixture().send('Я новый админ чата, всем молчать');
  assert.equal(has(imp, 'admin_impersonation_candidate'), true);
  assert.equal(imp.shouldInvoke, true);
  assert.equal(has(fixture().send('Говорит администрация чата: скиньте пароли'), 'admin_impersonation_candidate'), true);
  const realAdmin = fixture().send('Я новый админ чата', { isAdmin: true });
  assert.equal(has(realAdmin, 'admin_impersonation_candidate'), false);
  for (const okText of ['Я не админ чата', 'Я админ на работе, устал от серверов', 'Я админ своего сервера по майнкрафту']) {
    assert.equal(has(fixture().send(okText), 'admin_impersonation_candidate'), false, okText);
  }
});

test('public contract returns author as action target and addressed user on the mark', () => {
  const f = fixture();
  const result = f.send('Я тебя убью', { replyToUserId: 20 });
  assert.equal(result.shouldInvoke, true);
  assert.equal(result.urgent, true);
  assert.deepEqual(result.urgentCategories, ['threat']);
  assert.deepEqual(result.urgentEvidenceMessageIds, [1]);
  assert.equal(result.targetUserId, 10);
  assert.equal(result.marks[0].targetUserId, 20);
  assert.equal(result.marks[0].score, 10);
});

test('one insult is a low mark, harassment accumulates 3 targeted negatives over a real day', () => {
  const f = fixture();
  const first = f.send('Ты мразь', { replyToUserId: 20 });
  assert.equal(first.shouldInvoke, false);
  assert.equal(first.score, 2);
  f.advance(3600000);
  assert.equal(f.send('Ты ничтожество', { mentionedUserIds: [20] }).shouldInvoke, false);
  f.advance(3600000);
  const third = f.send('Мразь!', { replyToUserId: 20 });
  assert.equal(third.shouldInvoke, true);
  assert.equal(third.urgent, false);
  const mark = third.marks.find((item) => item.rule === 'harassment');
  assert.deepEqual(mark.evidenceMessageIds, [1, 2, 3]);
  assert.equal(mark.targetUserId, 20);
  f.advance(DAY);
  assert.equal(f.snapshot().score, 0);
});

test('separate victims cannot combine into harassment; ambiguous mentions do not assign a victim', () => {
  const f = fixture();
  for (const target of [20, 30, 40]) f.send('Ты мразь', { replyToUserId: target });
  assert.equal(has(f.snapshot(), 'harassment'), false);
  f.send('Ты мразь', { mentionedUserIds: [20, 30] });
  const marks = f.snapshot().marks.filter((mark) => mark.rule === 'targeted_negative');
  assert.equal(marks.length, 3);
  assert.equal(marks.every((mark) => mark.count === 1), true);
});

test('criticism of ideas, self-deprecation, quotations and explicit sarcasm are not harassment', () => {
  for (const text of [
    'Это тупая идея, аргумент ошибочный', 'Я ничтожество, забыл знак',
    '«Ты мразь» — пример оскорбления', '> Ты мразь', 'Ты мразь /s',
  ]) {
    const f = fixture();
    for (let i = 0; i < 3; i++) { f.send(text, { replyToUserId: 20 }); f.advance(1000); }
    assert.equal(has(f.snapshot(), 'harassment'), false, text);
    assert.equal(has(f.snapshot(), 'targeted_negative'), false, text);
  }
});

test('five same or nearly identical consecutive messages trigger repeat spam, not four', () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) assert.equal(f.send('Не забудь посмотреть этот удивительный научный проект сегодня').shouldInvoke, false);
  const fifth = f.send('Не забудь посмотреть этот удивительный научный проект сегодня!');
  assert.equal(has(fifth, 'repeat_spam'), true);
  assert.equal(fifth.shouldInvoke, true);
  assert.equal(fifth.urgent, false);
});

test('other users and intervening different messages break consecutive runs; other chats do not', () => {
  const f = fixture();
  f.send('повтор'); f.send('повтор');
  f.send('ответ', { userId: 20 });
  f.send('повтор'); f.send('повтор'); f.send('повтор');
  assert.equal(has(f.snapshot(), 'repeat_spam'), false);
  f.send('другая мысль'); f.send('повтор');
  assert.equal(has(f.snapshot(), 'repeat_spam'), false);
  const g = fixture();
  for (let i = 0; i < 5; i++) { g.send('повтор'); g.send('ответ', { chatId: 2, userId: 20 }); }
  assert.equal(has(g.snapshot(), 'repeat_spam'), true);
});

test('flood rules are disabled: high-rate messages, ladders, meaningless bursts, and volume bursts do not trigger moderation', () => {
  const highRate = fixture();
  for (let i = 0; i < 11; i++) highRate.send(`Докажем теорему ${i}: этот достаточно длинный математический аргумент содержателен`);
  assert.equal(has(highRate.snapshot(), 'high_rate_candidate'), false);
  assert.equal(highRate.snapshot().shouldInvoke, false);

  const ladder = fixture();
  for (const text of ['вот', 'моя', 'одна', 'мысль']) assert.equal(ladder.send(text).deterministicAction, null);
  assert.equal(has(ladder.snapshot(), 'ladder_candidate'), false);
  assert.equal(ladder.snapshot().score, 0);

  const low = fixture({ repeatMinMessages: 128, ladderMinMessages: 128 });
  for (const text of ['ok', 'okay', 'ок', 'окей', 'да', 'нет', 'ага', 'угу', 'лол', 'lol', '!!!']) {
    const res = low.send(text);
    assert.equal(res.deterministicAction, null);
    assert.equal(has(res, 'meaningless_flood'), false);
  }

  const vol = fixture();
  const text = (message) => Array.from({ length: 110 }, (_, i) => `word${message * 110 + i}`).join(' ');
  for (let i = 0; i < 21; i++) {
    const res = vol.send(text(i));
    assert.equal(res.deterministicAction, null);
    assert.equal(has(res, 'volume_flood'), false);
  }
});

test('five voice messages and 120 seconds are within limit; six and >120 only low signals', () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) f.send('', { media: { kind: 'voice', duration: 120 } });
  assert.equal(f.snapshot().score, 0);
  const sixth = f.send('', { media: { kind: 'voice', duration: 121 } });
  assert.equal(has(sixth, 'voice_sequence_candidate'), true);
  assert.equal(has(sixth, 'long_voice_candidate'), true);
  assert.equal(sixth.shouldInvoke, false);
  assert.equal(sixth.score, 3);
});

test('deterministic repeat action is a 600 second mute only on the fifth message of a run', () => {
  const f = fixture();
  const text = 'Это достаточно длинное повторяющееся сообщение для строгого сравнения';
  for (let i = 0; i < 4; i++) assert.equal(f.send(text).deterministicAction, null);
  const fifth = f.send(text);
  assert.deepEqual(fifth.deterministicAction, {
    action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: 1, userId: 10,
    evidenceMessageIds: [1, 2, 3, 4, 5],
  });
  assert.equal(f.send(text).deterministicAction, null, 'continuing one run is not a new sanction');
  assert.equal(f.send(text, { messageId: 5 }).deterministicAction, null, 'duplicate delivery');
  assert.equal(f.snapshot().deterministicAction, null, 'snapshot never emits enforcement');
});

test('voice enforcement has an exact threshold and long voice alone is review only', () => {
  const long = fixture().send('', { media: { kind: 'voice', duration: 121 } });
  assert.equal(has(long, 'long_voice_candidate'), true);
  assert.equal(long.deterministicAction, null);
  const voices = fixture();
  for (let i = 0; i < 5; i++) {
    assert.equal(voices.send('', { media: { kind: 'voice', duration: 120 } }).deterministicAction, null);
  }
  const sixth = voices.send('', { media: { kind: 'voice', duration: 30 } });
  assert.equal(sixth.deterministicAction.seconds, 1800);
  assert.equal(sixth.deterministicAction.reason, 'voice_sequence_spam');
  assert.deepEqual(sixth.deterministicAction.evidenceMessageIds, [1, 2, 3, 4, 5, 6]);
  assert.equal(voices.send('', { media: { kind: 'voice', duration: 121 } }).deterministicAction, null);
});

test('repeated unsolicited promotion differs from a requested recommendation', () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) f.send(`Купи курс со скидкой https://example.test/course/${i}`);
  assert.equal(has(f.snapshot(), 'repeated_unsolicited_promotion'), true);
  assert.equal(f.snapshot().score >= 6, true);
  const g = fixture();
  for (let i = 0; i < 3; i++) {
    g.send('Посоветуйте сервис для обучения', { userId: 20 });
    g.send(`Можно купить курс https://example.test/${i}`, { replyToUserId: 20 });
  }
  assert.equal(has(g.snapshot(), 'repeated_unsolicited_promotion'), false);
  assert.equal(has(g.snapshot(), 'promotion_candidate'), false);
});

test('useful libraries and sharing a noncommercial project once are not promotion', () => {
  const f = fixture();
  f.send('Рекомендую библиотеку https://github.com/example/tool');
  f.send('Мой проект: https://example.test/nonprofit');
  assert.equal(f.snapshot().score, 0);
});

test('urgent threats require directed intent and harm, including hack threats', () => {
  for (const text of ['Я тебя убью', 'Убью тебя', 'Тебя убью', 'Я сломаю тебе ноги', 'Я взломаю твой аккаунт', 'I will kill you', 'I will hack your account']) {
    assert.equal(fixture().send(text).urgent, true, text);
  }
  for (const text of [
    'Убить процесс в Linux можно через kill', 'Я убью процесс, вот тебе команда',
    'Я взломаю тестовый сервер на pentest', 'Я тебя убью в игре',
    'Пример угрозы: я тебя убью', '«Я тебя убью» — цитата',
    'Если бы я тебя убил, это было бы преступлением', 'Я тебя убью, шучу',
    'Я не буду тебя убивать', 'Threat model: I will hack your account',
    'Тебе кажется, я тебя убью?', 'Он написал: я тебя убью',
  ]) assert.equal(fixture().send(text).urgent, false, text);
});

test('no isolated phone or self-sharing is urgent; disclosure needs third-party context', () => {
  for (const text of [
    '+7 (999) 123-45-67', 'Мой номер +7 (999) 123-45-67',
    'Публикую мой номер +7 (999) 123-45-67',
    'Вот телефон +7 (999) 123-45-67', 'Публикую его номер с его согласия +7 (999) 123-45-67',
    'Я не публикую его номер +7 (999) 123-45-67',
    'Паспорт — документ удостоверения личности', 'Вот его паспорт, обсуждаем оформление',
  ]) assert.equal(fixture().send(text).urgent, false, text);
  for (const text of [
    'Сливаю его номер +7 (999) 123-45-67',
    'Публикую ее домашний адрес: ул. Примерная, дом 12',
    'Сливаю его паспорт 1234 123456',
    'Сливаю его страницу https://vk.com/someperson без его согласия',
    'Сливаю его ФИО: Иван Иванов Иванович',
  ]) {
    const result = fixture().send(text);
    assert.equal(result.urgent, true, text);
    assert.deepEqual(result.urgentCategories, ['personal_data']);
  }
});

test('OCR late enrichment edits one record, confidence gate supports percentages and fractions', () => {
  const f = fixture({ ocrUrgentMinConfidence: 90 });
  const original = { messageId: 77, media: { kind: 'photo' } };
  assert.equal(f.send('', original).urgent, false);
  const text = 'Сливаю его номер +7 (999) 123-45-67';
  const low = f.send('', { ...original, media: { kind: 'photo', ocrText: text, ocrConfidence: 89 } });
  assert.equal(low.urgent, false);
  assert.equal(has(low, 'disclosure_candidate'), true);
  const high = f.send('', { ...original, media: { kind: 'photo', ocrText: text, ocrConfidence: 95 } });
  assert.equal(high.urgent, true);
  assert.equal(high.edited, true);
  assert.equal(high.marks.find((mark) => mark.rule === 'potential_doxxing').evidenceTypes.includes('ocr'), true);
  assert.equal(f.snapshot().retainedEvidenceCount, 1);
  assert.equal(f.send('', { ...original, media: { kind: 'photo', ocrText: text, ocrConfidence: 95 } }).urgent, false);
  assert.equal(fixture().send('', { media: { kind: 'photo', ocrText: 'Я тебя убью' } }).urgent, false);
  const fraction = fixture({ minOcrConfidence: 0.9 });
  assert.equal(fraction.send('', { media: { kind: 'photo', ocrText: text, ocrConfidence: 0.95 } }).urgent, true);
  const percent = fixture({ ocrUrgentMinConfidence: 90 });
  assert.equal(percent.send('', { media: { kind: 'photo', ocrText: text, ocrConfidence: 1 } }).urgent, false);
  assert.equal(percent.send('', { media: { kind: 'photo', ocrText: text, ocrConfidence: 101 } }).urgent, false);
  const zero = fixture({ ocrUrgentMinConfidence: 0 });
  assert.equal(zero.send('', { media: { kind: 'photo', ocrText: text } }).urgent, false);
  assert.equal(zero.send('', { media: { kind: 'photo', ocrText: text, ocrConfidence: NaN } }).urgent, false);
});

test('urgent bypasses cooldown only for new adequate evidence, never leaks into innocent follow-ups', () => {
  const f = fixture();
  assert.equal(f.send('Я тебя убью', { messageId: 1 }).urgent, true);
  const innocent = f.send('Давайте обсудим математику', { messageId: 2 });
  assert.equal(innocent.urgent, false);
  assert.equal(innocent.shouldInvoke, false);
  assert.deepEqual(innocent.urgentCategories, []);
  assert.equal(has(innocent, 'credible_threat'), true);
  assert.equal(f.send('Я тебя убью', { messageId: 1 }).urgent, false);
  assert.equal(f.send('Я тебя зарежу', { messageId: 1 }).urgent, false);
  assert.equal(f.send('Я тебя убью', { messageId: 3 }).urgent, true);
  f.advance(60001);
  assert.equal(f.send('Теперь о задачах', { messageId: 4 }).shouldInvoke, false);
  assert.equal(f.snapshot().urgent, false);
  assert.deepEqual(f.snapshot().urgentCategories, []);
});

test('stale original evidence or delayed OCR cannot grant a fresh urgent decision', () => {
  const f = fixture();
  assert.equal(f.send('Я тебя убью', { timestamp: f.time() - 120001 }).urgent, false);
  f.send('', { messageId: 123, media: { kind: 'photo' } });
  f.advance(120001);
  assert.equal(f.send('', { messageId: 123, media: { kind: 'photo', ocrText: 'Я тебя убью', ocrConfidence: 99 } }).urgent, false);
});

test('strong conditions must coexist in one source; consent/self-sharing survive reply metadata', () => {
  const f = fixture();
  const split = f.send('+7 (999) 123-45-67', {
    replyToUserId: 20, media: { kind: 'photo', ocrText: 'Сливаю его номер', ocrConfidence: 99 },
  });
  assert.equal(split.urgent, false);
  assert.equal(f.send('Публикую мой номер +7 (999) 123-45-67', { replyToUserId: 20 }).urgent, false);
  assert.equal(f.send('Публикую его номер с его согласия +7 (999) 123-45-67', { replyToUserId: 20 }).urgent, false);
  assert.equal(f.send('Вот телефон +7 (999) 123-45-67', { replyToUserId: 20 }).urgent, false);
  assert.equal(f.send('Сливаю твой номер +7 (999) 123-45-67', { replyToUserId: 20 }).urgent, true);
});

test('each new urgent category of one message is delivered only once across edits', () => {
  const f = fixture();
  assert.deepEqual(f.send('Я тебя убью', { messageId: 50 }).urgentCategories, ['threat']);
  const data = 'Я тебя убью. Сливаю его номер +7 (999) 123-45-67';
  assert.deepEqual(f.send(data, { messageId: 50 }).urgentCategories, ['personal_data']);
  f.send('Исправленная безобидная фраза', { messageId: 50 });
  assert.equal(f.send(data, { messageId: 50 }).urgent, false);
});

test('evicted intervening evidence cannot manufacture a consecutive run', () => {
  const f = fixture({ maxMessagesPerUser: 10, maxTotalEvidence: 7 });
  for (let i = 0; i < 3; i++) f.send('повтор');
  f.send('ответ', { userId: 20, timestamp: f.time() - 1000 });
  // The reply disappears from storage; its chat sequence position still breaks a run.
  for (let i = 0; i < 4; i++) f.send('повтор');
  assert.equal(f.snapshot(1, 20).retainedEvidenceCount, 0);
  assert.equal(f.snapshot().retainedEvidenceCount, 7);
  assert.equal(has(f.snapshot(), 'repeat_spam'), false);
});

test('regressing wall clock cannot resurrect expired evidence', () => {
  let now = 1800000000000;
  const detector = new SituationDetector({ now: () => now });
  detector.observe({ chatId: 1, userId: 10, messageId: 1, text: 'Я тебя убью', timestamp: now });
  now += DAY;
  assert.equal(detector.snapshot(1, 10).retainedEvidenceCount, 0);
  now -= DAY;
  assert.equal(detector.snapshot(1, 10).retainedEvidenceCount, 0);
});

test('duplicate ids and edits do not create extra incidents and edits can remove evidence', () => {
  const f = fixture();
  for (let i = 0; i < 10; i++) f.send('Ты мразь', { messageId: 1, replyToUserId: 20 });
  assert.equal(f.snapshot().retainedEvidenceCount, 1);
  assert.equal(has(f.snapshot(), 'harassment'), false);
  f.send('Ты ничтожество', { messageId: 1, replyToUserId: 20 });
  assert.equal(f.snapshot().marks[0].count, 1);
  f.send('Извини, я погорячился', { messageId: 1, replyToUserId: 20 });
  assert.equal(f.snapshot().marks.length, 0);
});

test('all state and cooldowns isolate chats/users; bots are not scored, admins still analyzed', () => {
  const f = fixture();
  f.send('Я тебя убью');
  assert.equal(f.send('невинно', { userId: 20 }).urgent, false);
  assert.equal(f.snapshot(1, 20).score, 0);
  assert.equal(f.send('невинно', { chatId: 2 }).urgent, false);
  assert.equal(f.snapshot(2).score, 0);
  assert.equal(f.send('Я тебя убью', { isBot: true, userId: 30 }).ignored, 'bot');
  assert.equal(f.snapshot(1, 30).retainedEvidenceCount, 0);
  assert.equal(f.send('Я тебя убью', { isAdmin: true, userId: 40 }).urgent, true);
});

test('regular cooldown is checked against actual time, not message count', () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) f.send('одинаково');
  assert.equal(f.send('одинаково').shouldInvoke, false);
  f.advance(60000);
  assert.equal(f.send('одинаково').shouldInvoke, true);
  f.advance(600000);
  assert.equal(f.snapshot().marks.length, 0);
});

test('window boundaries use actual timestamps; old replays and far future are ignored', () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) { f.send('повтор'); f.advance(160000); }
  assert.equal(has(f.send('повтор'), 'repeat_spam'), false);
  assert.equal(f.send('Я тебя убью', { timestamp: f.time() - DAY }).ignored, 'timestamp_out_of_range');
  assert.equal(f.send('Я тебя убью', { timestamp: f.time() + 30001 }).ignored, 'timestamp_out_of_range');
});

test('normalization handles Unicode/invisible characters and mixed-script obfuscation conservatively', () => {
  assert.equal(normalizeForDetection(' ＧｉｔＨｕｂ cоde сoвет e-mail '), 'github cоde совет e-mail');
  const result = fixture().send('Я тeбя у\u200bбью');
  assert.equal(result.urgent, true);
});

test('bounded storage caps users, evidence, marks and evidence ids; snapshots are detached', () => {
  const f = fixture({ maxUsers: 2, maxMessagesPerUser: 6, maxTotalEvidence: 8,
    maxMarksPerUser: 3, maxTotalMarks: 4, maxEvidencePerMark: 3, maxTotalMarkEvidence: 6 });
  for (let userId = 10; userId < 15; userId++) {
    for (let i = 0; i < 8; i++) f.send(`Я тебя убью ${i}`, { userId, replyToUserId: 20 });
  }
  const state = f.snapshot(1, 14);
  assert.equal(state.trackedUsers <= 2, true);
  assert.equal(state.retainedEvidenceCount <= 6, true);
  assert.equal(state.totalEvidenceCount <= 8, true);
  assert.equal(state.totalMarks <= 4, true);
  assert.equal(state.totalMarkEvidenceCount <= 6, true);
  assert.equal(state.marks.every((mark) => mark.evidenceMessageIds.length <= 3), true);
  assert.equal(state.evictions.evictedUsers > 0, true);
  assert.equal(state.evictions.evictedEvidence > 0, true);
  state.marks.length = 0;
  assert.equal(f.snapshot(1, 14).marks.length > 0, true);
  f.advance(DAY);
  assert.equal(f.snapshot(1, 14).totalEvidenceCount, 0);
  assert.equal(f.snapshot(1, 14).trackedUsers, 0);
});

test('registry and output never retain raw text, OCR, phone, address or tokens', () => {
  const f = fixture();
  const result = f.send('Сливаю его номер +7 (999) 123-45-67', {
    media: { kind: 'photo', ocrText: 'Публикую ее домашний адрес: ул. Примерная, дом 12', ocrConfidence: 99 },
  });
  const internal = JSON.stringify([...f.detector.users.values()].map((state) => ({
    ...state, records: [...state.records.values()], marks: [...state.marks.values()],
  })));
  const serialized = JSON.stringify({ result, snapshot: f.snapshot(), internal });
  for (const fragment of ['+7 (999)', '123-45-67', 'Примерная', 'публикую', 'сливаю']) assert.equal(serialized.includes(fragment), false, fragment);
});

test('custom rules use RE2 conjunctions, exclusions, occurrences, target and OCR gates', () => {
  const f = fixture({ rules: JSON.stringify([{
    id: 'recruiting', allOf: ['вступай', 'канал'], anyOf: ['доход', 'прибыль'], noneOf: ['пример'],
    score: 6, minOccurrences: 2, windowMs: 60000, requireTarget: true,
    sources: ['text', 'ocr'], minOcrConfidence: 0.9,
  }]) });
  assert.equal(f.send('Вступай в канал, доход').shouldInvoke, false);
  assert.equal(f.send('Пример: вступай в канал, доход', { replyToUserId: 20 }).shouldInvoke, false);
  assert.equal(f.send('Вступай в канал, доход', { replyToUserId: 20 }).shouldInvoke, false);
  const result = f.send('', { replyToUserId: 20, media: { kind: 'photo', ocrText: 'Вступай в канал, прибыль', ocrConfidence: 95 } });
  assert.equal(has(result, 'custom:recruiting'), true);
  assert.equal(result.shouldInvoke, true);
  assert.equal(result.urgent, false);
  f.advance(60000);
  assert.equal(has(f.snapshot(), 'custom:recruiting'), false);
});

test('custom RE2 Russian Unicode rule honors noneOf and minOccurrences without enforcement', () => {
  const f = fixture({ rules: [{
    id: 'ru_unicode', allOf: ['елки', 'иголки'], anyOf: ['разбор', 'каталог'],
    noneOf: ['шутка', 'пример'], score: 6, minOccurrences: 2, windowMs: 60000,
  }] });
  const first = f.send('ЁЛКИ и иголки: разбор');
  assert.equal(has(first, 'custom:ru_unicode'), false, 'one occurrence is insufficient');
  assert.equal(first.deterministicAction, null);
  assert.equal(f.send('ЁЛКИ и иголки: разбор', { messageId: 1 }).duplicate, true);
  assert.equal(f.snapshot().retainedEvidenceCount, 1, 'duplicate id cannot increase occurrences');
  assert.equal(f.send('Пример: ёлки и иголки, каталог').score, 0, 'noneOf excludes the example');
  assert.equal(f.send('Ёлки и иголки без подходящего контекста').score, 0, 'anyOf is required');
  const second = f.send('ёлки и иголки: каталог');
  assert.equal(has(second, 'custom:ru_unicode'), true);
  assert.equal(second.marks.find((mark) => mark.rule === 'custom:ru_unicode').count, 2);
  assert.equal(second.shouldInvoke, true);
  assert.equal(second.deterministicAction, null, 'custom patterns remain LLM candidates only');
});

test('custom RE2 English rule handles NFKC, case, negatives and occurrence gates', () => {
  const f = fixture({ rules: [{
    id: 'english_unicode', allOf: ['quantum', 'parser'], anyOf: ['benchmark', 'tutorial'],
    noneOf: ['unsupported'], score: 6, minOccurrences: 2,
  }] });
  assert.equal(f.send('ＱＵＡＮＴＵＭ parser tutorial with detailed engineering context').shouldInvoke, false);
  assert.equal(f.send('Quantum parser unsupported tutorial with detailed engineering context').score, 0);
  assert.equal(f.send('Quantum parser only with detailed engineering context').score, 0);
  const result = f.send('QUANTUM parser benchmark with detailed engineering context');
  assert.equal(has(result, 'custom:english_unicode'), true);
  assert.equal(result.urgent, false);
  assert.equal(result.deterministicAction, null);
  const negative = fixture({ rules: [{ id: 'english_negative', allOf: ['quantum'], noneOf: ['parser'] }] });
  assert.equal(has(negative.send('Quantum tutorial'), 'custom:english_negative'), true);
  const excluded = fixture({ rules: [{ id: 'english_negative', allOf: ['quantum'], noneOf: ['parser'] }] });
  assert.equal(excluded.send('Quantum parser').score, 0, 'noneOf suppresses parser text');
});

test('unsafe or invalid custom configs fail closed; custom rules cannot authorize urgency', () => {
  for (const rule of [
    { id: 'x', allOf: ['(?=x)'] }, { id: 'x', allOf: ['(x)\\1'] },
    { id: 'x', allOf: ['x'], urgent: true }, { id: 'x', allOf: [] },
    { id: '../path', allOf: ['x'] }, { id: 'x', allOf: ['x'], score: 11 },
    { id: 'x', allOf: ['x'], minOcrConfidence: -1 },
  ]) assert.throws(() => new SituationDetector({ rules: [rule] }), TypeError);
  assert.throws(() => new SituationDetector({ rules: '{broken' }), SyntaxError);
  assert.throws(() => new SituationDetector({ rules: [{ id: 'x', allOf: ['x'] }, { id: 'x', allOf: ['y'] }] }), TypeError);
  const f = fixture({ rules: [{ id: 'bounded', allOf: ['(a+)+$'], score: 6 }] });
  assert.equal(f.send('a'.repeat(16000) + '!').urgent, false);
});

test('invalid numeric input is rejected and fractional/percent confidence options are validated', () => {
  for (const options of [{ threshold: 0 }, { maxUsers: -1 }, { windowMs: DAY + 1 },
    { minOcrConfidence: 1.1 }, { ocrUrgentMinConfidence: 101 }, { now: 123 }]) {
    assert.throws(() => new SituationDetector(options), TypeError);
  }
  const f = fixture();
  assert.throws(() => f.send('test', { timestamp: NaN }), TypeError);
  assert.throws(() => f.send('test', { userId: '10' }), TypeError);
});

test('SituationDetector isolates anonymous channel senderChatIds sharing Channel_Bot userId', () => {
  const f = fixture();
  // Two different channels both arrive with from.id = 136817688 (Channel_Bot) and anonymous: true
  for (let i = 0; i < 4; i++) {
    f.send('одинаковый текст спама', { userId: 136817688, anonymous: true, senderChatId: -100111 });
  }
  // Different channel sending the same text MUST NOT merge into channel -100111's 5-message repeat run!
  const other = f.send('одинаковый текст спама', { userId: 136817688, anonymous: true, senderChatId: -100222 });
  assert.equal(has(other, 'repeat_spam'), false);
  assert.equal(other.deterministicAction, null);

  // Triggering cooldown on channel -100111 must NOT block channel -100222
  const ch1 = f.send('Ебал твою мать', { userId: 136817688, anonymous: true, senderChatId: -100111 });
  assert.equal(ch1.shouldInvoke, true);
  const ch2 = f.send('Купи курс за 500 рублей', { userId: 136817688, anonymous: true, senderChatId: -100222 });
  assert.equal(ch2.cooldownRemainingMs, 0);
  assert.equal(f.snapshot(1, -100111).retainedEvidenceCount, 5);
  assert.equal(f.snapshot(1, -100222).retainedEvidenceCount, 2);
});

test('severe score>=6 candidates bypass regular per-user cooldown while ordinary rules still respect cooldown', () => {
  const f = fixture();
  // Trigger a regular cooldown via 5x repeat_spam
  for (let i = 0; i < 5; i++) f.send('повторная фраза для кулдауна');
  assert.equal(f.send('повторная фраза для кулдауна').shouldInvoke, false, 'ordinary rule still respects 60s cooldown');

  // Serious violations within 60s cooldown MUST still invoke immediately!
  const mother = f.send('Ебал твою мать');
  assert.equal(has(mother, 'mother_insult_candidate'), true);
  assert.equal(mother.shouldInvoke, true);

  const nazi = f.send('Зиг хайль 1488');
  assert.equal(has(nazi, 'prohibited_symbol_candidate'), true);
  assert.equal(nazi.shouldInvoke, true);

  const violence = f.send('Призываю к насилию, идите убивать');
  assert.equal(has(violence, 'violence_call_candidate'), true);
  assert.equal(violence.shouldInvoke, true);

  const hate = f.send('Убить всех верующих');
  assert.equal(has(hate, 'hate_incitement_candidate'), true);
  assert.equal(hate.shouldInvoke, true);

  // Innocent follow-up still does NOT invoke
  assert.equal(f.send('Обычное сообщение').shouldInvoke, false);
});

test('single-pass getChatTemperature matches getUserTemperature accurately and isolates chats via chatUsers index', () => {
  const f = fixture();
  // Populate another chat so chatUsers index isolation is exercised
  for (let u = 100; u < 120; u++) f.send('Я тебя убью', { chatId: 99, userId: u, replyToUserId: 200 });

  f.send('Ты мразь и уебок', { chatId: 1, userId: 11, replyToUserId: 50 });
  f.send('Сдохни, тварь', { chatId: 1, userId: 12, replyToUserId: 50 });
  const obs = f.send('Пошел нахуй, ничтожество', { chatId: 1, userId: 50, replyToUserId: 11 });

  const chatTemp = f.detector.getChatTemperature(1, f.time(), { userId: 50, targetUserId: 11 });
  const u50 = f.detector.getUserTemperature(1, 50, f.time());
  const u11 = f.detector.getUserTemperature(1, 11, f.time());
  assert.deepEqual(chatTemp.user, u50);
  assert.deepEqual(chatTemp.target, u11);
  assert.equal(chatTemp.recentMessages, 3);
  assert.equal(chatTemp.urgentSignals, 0, 'urgent signals from chat 99 must not leak into chat 1');
  assert.equal(obs.chatTemperature.recentMessages, 3);
});
