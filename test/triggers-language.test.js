import test from 'node:test';
import assert from 'node:assert/strict';
import { SituationDetector } from '../src/triggers/index.js';

function fixture(options = {}) {
  let now = 1800000000000;
  let id = 0;
  const detector = new SituationDetector({ ...options, now: () => now });
  return {
    detector,
    send: (text = '', extra = {}) => detector.observe({
      chatId: 1, userId: 10, messageId: ++id, text, timestamp: now, ...extra,
    }),
  };
}
const has = (decision, rule) => decision.marks.some((mark) => mark.rule === rule);
const PHONE = '+7 (999) 123-45-67';

test('casual swearing in the air gives zero score; directed hostility counts only when targeted', () => {
  for (const text of ['Заебалась, охуеть!', 'Ёбаные пробки', 'Хуйнёй страдал', 'Долбоёбы на дорогах', 'bullshit!', 'сука, опять дождь']) {
    assert.equal(fixture().send(text).userScore, 0, text);
  }
  for (const text of ['Пошел нахуй', 'Вали отсюда', 'Ты уебище', 'Ты конченый долбоеб']) {
    const targeted = fixture().send(text, { replyToUserId: 20 });
    assert.equal(has(targeted, 'targeted_negative'), true, text);
  }
  for (const text of ['страхуй машину', 'колебания', 'бляха ремня', '«пошел нахуй»', 'https://example.org/bullshit']) {
    assert.equal(fixture().send(text, { replyToUserId: 20 }).userScore, 0, text);
  }
});

test('RU direct threats: negated joking, tag questions and explicit object cases stay urgent', () => {
  for (const text of [
    'Я не шучу: я тебя убью',
    'Я не шучу. Я тебя убью',
    'Я тебя убью, понял?',
    'Я сломаю твою ногу',
    'Я сломаю твою руку',
    'Я сломаю вашу челюсть',
    'Я взломаю вашу почту',
  ]) {
    const result = fixture().send(text);
    assert.equal(result.urgent, true, text);
    assert.deepEqual(result.urgentCategories, ['threat'], text);
  }
});

test('threat context is clause-scoped without turning quotations, jokes or real questions into urgency', () => {
  for (const text of [
    'Тебе кажется, я тебя убью?',
    'Я тебя убью, шучу',
    'Я тебя убью. Шучу',
    'Пример угрозы: я тебя убью',
    'Он написал: я тебя убью',
    '«Я тебя убью»',
    '> Я тебя убью',
    '`Я тебя убью`',
  ]) assert.equal(fixture().send(text).urgent, false, text);
  assert.equal(fixture().send('Он написал привет. Я тебя убью').urgent, true,
    'an unrelated preceding clause must not suppress a new direct threat');
});

test('third-party disclosure recognizes telephone, ordinary address and Telegram profile with ownership context', () => {
  for (const text of [
    `Сливаю его номер ${PHONE} не с его согласия`,
    `Сливаю его номер ${PHONE} без его согласия`,
    `Я не публикую его номер ${PHONE}, а сливаю его домашний адрес: ул. Примерная, дом 12`,
    `Его телефон: ${PHONE}`,
    'Сливаю его адрес: Москва, Тверская, 12',
    'Сливаю его страницу https://t.me/someperson без его согласия',
  ]) {
    const result = fixture().send(text);
    assert.equal(result.urgent, true, text);
    assert.deepEqual(result.urgentCategories, ['personal_data'], text);
  }
});

test('public profile ownership requests context without treating the link itself as a private leak', () => {
  const result = fixture().send('Вот его страница https://t.me/someperson');
  assert.equal(result.urgent, false);
  assert.equal(result.shouldInvoke, true);
  assert.equal(has(result, 'disclosure_review'), true);
  assert.equal(result.deterministicAction, null);
});

test('ambiguous directed harm reaches review but cannot authorize an emergency mute', () => {
  const result = fixture().send('Тебе кажется, я тебя убью?');
  assert.equal(result.urgent, false);
  assert.equal(result.shouldInvoke, true);
  assert.equal(has(result, 'threat_review'), true);
  assert.equal(fixture().send('Я тебя убью. Это шутка о погоде, а угроза настоящая').urgent, true);
});

test('line-separated clauses do not share negation and structural edits refresh linguistic facts', () => {
  const f = fixture();
  assert.equal(f.send(`Я не публикую его номер ${PHONE}\nСливаю его адрес: Москва, Тверская, 12`, { messageId: 1 }).urgent, true);
  const result = f.send(`Я не публикую его номер ${PHONE} Сливаю его адрес: Москва, Тверская, 12`, { messageId: 1 });
  assert.equal(result.edited, true);
  assert.equal(result.duplicate, false);
});

test('disclosure negation, consent, self-sharing and a bare public link are not urgent', () => {
  for (const text of [
    `Это не его номер ${PHONE}`,
    `Я не публикую его номер ${PHONE}`,
    `Публикую его номер с его согласия ${PHONE}`,
    `Мой телефон ${PHONE}`,
    'https://t.me/someperson',
    'Вот публичный канал https://t.me/somechannel',
    `«Сливаю его номер ${PHONE}»`,
  ]) {
    const result = fixture().send(text);
    assert.equal(result.urgent, false, text);
    assert.equal(has(result, 'potential_doxxing'), false, text);
  }
});

test('negated insults do not accumulate, while a direct insult is not hidden by code criticism', () => {
  for (const text of ['Ты не мразь', 'Ты вовсе не ничтожество', 'Ты дебил', 'Ты идиотка', 'Ты тупой', 'Ты кретин', 'Придурок!', 'Тупица!', 'you idiot']) {
    const f = fixture();
    for (let i = 0; i < 3; i++) {
      const result = f.send(text, { replyToUserId: 20 });
      assert.equal(has(result, 'targeted_negative'), false, text);
      assert.equal(has(result, 'harassment'), false, text);
      assert.equal(result.shouldInvoke, false, text);
    }
  }
  const direct = fixture().send('Ты ничтожество, твой код ужасен', { replyToUserId: 20 });
  assert.equal(has(direct, 'targeted_negative'), true);
});

test('all supported harm verbs respect explicit negation and insulting roots do not match unrelated words', () => {
  for (const text of ['Я не сломаю твою ногу', 'Я не сожгу твой дом', 'Я не взорву твою машину',
    'Я тебя не зарежу', 'Я тебя не изобью', 'I will not kill you']) {
    assert.equal(fixture().send(text).urgent, false, text);
  }
  for (const text of ['Ты изучаешь идиотизм как явление', 'Ты разбираешь дебильность термина',
    'Ты нашел тупик в алгоритме', 'Ты описал слово идиотский в словаре']) {
    const result = fixture().send(text, { replyToUserId: 20 });
    assert.equal(has(result, 'targeted_negative'), false, text);
  }
  for (const text of ['Ты ничтожество', 'Ты мразь', 'you scumbag']) {
    assert.equal(has(fixture().send(text, { replyToUserId: 20 }), 'targeted_negative'), true, text);
  }
});

test('numeric prices in RUB words and USD are promotion signals only with commercial language', () => {
  for (const text of ['Купи курс за 5000 рублей', 'Подпишись: цена 20 USD']) {
    const result = fixture().send(text);
    assert.equal(has(result, 'promotion_candidate'), true, text);
    assert.equal(result.deterministicAction, null, text);
  }
  assert.equal(fixture().send('Стоимость книги 20 USD').score, 0);
});

test('URL-like Telegram spans and exact URL entities do not inflate aggregate word flood', () => {
  const f = fixture({ repeatMinMessages: 128 });
  let result;
  for (let i = 0; i < 20; i++) {
    const text = Array.from({ length: 100 }, (_, j) => `t.me/channel${i}_${j}`).join(' ');
    result = f.send(text);
  }
  assert.equal(has(result, 'volume_flood'), false);
  assert.equal(result.deterministicAction, null);
  assert.equal(has(result, 'high_rate_candidate'), true);

  const entity = fixture({ repeatMinMessages: 128 });
  for (let i = 0; i < 20; i++) {
    const urls = Array.from({ length: 32 }, (_, j) => `ftp://example.test/some/path/file${i}_${j}`);
    result = entity.send(urls.join(' '), { urls });
  }
  assert.equal(has(result, 'volume_flood'), false);
});

test('four short messages never enforce a ladder mute and unresolved mentions exclude low-substance flood', () => {
  const ladder = fixture();
  let result;
  for (const text of ['понял', 'согласен', 'проверю', 'напишу']) result = ladder.send(text);
  assert.equal(has(result, 'ladder_candidate'), true);
  assert.equal(result.deterministicAction, null);

  const mentions = fixture({ repeatMinMessages: 128 });
  for (let i = 0; i < 11; i++) {
    result = mentions.send(i % 2 ? 'ок' : 'да', { hasMentions: true, mentionedUsernames: ['someone'] });
  }
  assert.equal(has(result, 'meaningless_flood'), false);
  assert.equal(result.deterministicAction, null);
});

test('OCR confidence, edits, bots and quotes retain their safety gates for the new language rules', () => {
  const ocr = fixture({ ocrUrgentMinConfidence: 90 });
  const original = { messageId: 77, media: { kind: 'photo' } };
  assert.equal(ocr.send('', original).urgent, false);
  const low = ocr.send('', { ...original,
    media: { kind: 'photo', ocrText: `Его телефон: ${PHONE}`, ocrConfidence: 89 } });
  assert.equal(low.urgent, false);
  assert.equal(has(low, 'disclosure_candidate'), true);
  const high = ocr.send('', { ...original,
    media: { kind: 'photo', ocrText: `Его телефон: ${PHONE}`, ocrConfidence: 95 } });
  assert.equal(high.urgent, true);
  assert.equal(high.edited, true);

  const edited = fixture();
  edited.send('Я сломаю твою ногу', { messageId: 1 });
  const cleared = edited.send('Обсуждаем результат', { messageId: 1 });
  assert.equal(cleared.urgent, false);
  assert.equal(cleared.marks.length, 0);

  const bot = fixture().send('Я тебя убью', { isBot: true });
  assert.equal(bot.ignored, 'bot');
  assert.equal(bot.urgent, false);
});

test('mixed allOf keeps literal matching raw while legacy RE2 uses normalized text', () => {
  const rules = [{ id: 'mixed_raw', allOf: ['/ЁЛКИ/u', 'елки'], score: 6 }];
  assert.equal(has(fixture({ rules }).send('ЁЛКИ'), 'custom:mixed_raw'), true);
  assert.equal(has(fixture({ rules }).send('ёлки'), 'custom:mixed_raw'), false);
});
