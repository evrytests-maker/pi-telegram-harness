import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { SituationDetector } from '../src/triggers/index.js';

// The user's complete lorebook expression, not a shortened approximation.
const lorebookPattern = String.raw`/(?<![\p{L}\p{N}_])(?:модерн[\s\u00A0]+тимес|контемпорари[\s\u00A0]+сеттинг|Год[\s\u00A0]+Партикле|адванкед[\s\u00A0]+скиенке|скиентифик[\s\u00A0]+дисковери|деми[-‐‑‒–—―]хуманс|хибрид[\s\u00A0]+спекиес|хуман[\s\u00A0]+коексистенке|энханкед[\s\u00A0]+рефлексес|фисикал[\s\u00A0]+супериорити|хибрид[\s\u00A0]+веакнессес|артификиал[\s\u00A0]+креатион|лаборатори[-‐‑‒–—―]креатед[\s\u00A0]+беингс|натурал[-‐‑‒–—―]борн[\s\u00A0]+деми[-‐‑‒–—―]хуманс|миксед[\s\u00A0]+линеаге|повер[\s\u00A0]+хиерарчи|оригин[-‐‑‒–—―]басед[\s\u00A0]+стренгт|аномалиес|партикле[\s\u00A0]+аномалиес|сурвивал|аномали[\s\u00A0]+хунтинг|хуман[-‐‑‒–—―]деми[-‐‑‒–—―]хуман[\s\u00A0]+аллианке|энерги[\s\u00A0]+сурге|магикал[\s\u00A0]+авакенинг|магик[\s\u00A0]+абилитиес|эмповеред[\s\u00A0]+хуманс|эмповеред[\s\u00A0]+деми[-‐‑‒–—―]хуманс|аномали[\s\u00A0]+энерги|монстер[\s\u00A0]+спавнинг[\s\u00A0]+ситес|гроунд[\s\u00A0]+рифц|хостиле[\s\u00A0]+монстерс|аггрессиве[\s\u00A0]+креатурес|корруптед[\s\u00A0]+зонес|супернатурал[\s\u00A0]+оутбреак|магик[-‐‑‒–—―]инфусед[\s\u00A0]+ворлд|ворлд)(?![\p{L}\p{N}_])/iu`;

function fixture(rules) {
  const now = 1800000000000;
  let id = 0;
  const detector = new SituationDetector({ rules, now: () => now });
  return {
    detector,
    send: (text, extra = {}) => detector.observe({
      chatId: 1, userId: 10, messageId: ++id, text, timestamp: now, replyToUserId: 20, ...extra,
    }),
  };
}
const matches = (result, id = 'lorebook') => result.marks.some((mark) => mark.rule === `custom:${id}`);

test('complete SillyTavern-style expression supports lookaround, Unicode, spaces and dash variants', () => {
  assert(lorebookPattern.length > 512);
  const roundTrip = JSON.parse(JSON.stringify([{ id: 'lorebook', anyOf: [lorebookPattern], score: 6 }]));
  for (const text of ['МОДЕРН ТИМЕС', 'контемпорари\u00a0сеттинг', 'Год\nПартикле',
    'деми—хуманс', 'натурал‑борн деми–хуманс', 'магик-инфусед ворлд', '(ворлд)!']) {
    const result = fixture(roundTrip).send(text);
    assert.equal(matches(result), true, text);
    assert.equal(result.shouldInvoke, true);
    assert.equal(result.urgent, false);
    assert.equal(result.deterministicAction, null);
  }
  for (const text of ['преворлд', 'ворлды', '_ворлд', 'ворлд_', '1ворлд', 'ворлд2', 'éворлд', '中文ворлд', 'другой мир']) {
    assert.equal(matches(fixture(roundTrip).send(text)), false, text);
  }
});

test('literal flags preserve case and spelling, and case-only edits recompute matches', () => {
  const f = fixture([{ id: 'lorebook', allOf: ['/ЁЛКИ/u'], score: 6 }]);
  assert.equal(matches(f.send('ёлки', { messageId: 1 })), false);
  assert.equal(matches(f.send('ЁЛКИ', { messageId: 1 })), true);
  assert.equal(f.send('ЁЛКИ', { messageId: 1 }).duplicate, true);
  assert.equal(matches(f.send('ёлки', { messageId: 1 })), false);
  assert.equal(matches(fixture([{ id: 'lorebook', allOf: ['/елки/iu'] }]).send('ёлки')), false,
    'JS regex does not silently replace ё with е');
  assert.equal(matches(fixture([{ id: 'lorebook', allOf: ['елки'] }]).send('ЁЛКИ')), true,
    'legacy RE2 retains normalized matching');
});

test('legacy RE2 still ignores normalized-empty sources while literals see raw whitespace', () => {
  for (const pattern of ['^$', 'a*']) {
    assert.equal(matches(fixture([{ id: 'lorebook', allOf: [pattern], score: 6 }]).send(' \u200b ')), false);
  }
  assert.equal(matches(fixture([{ id: 'lorebook', allOf: ['/^[\\s\\u200b]+$/u'] }]).send(' \u200b ')), true);
});

test('global and sticky expressions reset lastIndex on every message and OCR source', () => {
  for (const flags of ['giu', 'yiu', 'dgiu']) {
    const f = fixture([{ id: 'lorebook', allOf: [`/сигнал/${flags}`], sources: ['text', 'ocr'] }]);
    for (let i = 0; i < 3; i++) assert.equal(matches(f.send('СИГНАЛ')), true, flags);
    const ocr = fixture([{ id: 'lorebook', allOf: [`/сигнал/${flags}`], sources: ['ocr'] }]);
    assert.equal(matches(ocr.send('', { media: { kind: 'photo', ocrText: 'СИГНАЛ', ocrConfidence: 95 } })), true);
  }
});

test('literal regex supports backreferences, multiline, dotAll, escaped slashes and Unicode sets', () => {
  for (const [pattern, text] of [
    [String.raw`/(\p{L}+)\s+\1/iu`, 'эхо эхо'],
    [String.raw`/^вторая$/mu`, 'первая\nвторая'],
    [String.raw`/начало.+конец/su`, 'начало\nконец'],
    [String.raw`/https?:\/\/example[.]test/iu`, 'https://example.test'],
    [String.raw`/[\p{Script=Cyrillic}&&\p{L}]+/v`, 'слово'],
  ]) assert.equal(matches(fixture([{ id: 'lorebook', allOf: [pattern] }]).send(text)), true, pattern);
});

test('lorebook expressions honor conjunctions, exclusions, occurrences, target and OCR gates', () => {
  const f = fixture([{
    id: 'lorebook', allOf: ['/сигнал/iu', 'контекст'], anyOf: ['/срочно/iu', '/важно/iu'],
    noneOf: ['/не\\s+срочно/iu'], score: 6, minOccurrences: 2,
    requireTarget: true, sources: ['text', 'ocr'], minOcrConfidence: 0.9,
  }]);
  assert.equal(matches(f.send('сигнал контекст срочно', { replyToUserId: undefined })), false);
  assert.equal(matches(f.send('сигнал контекст не срочно')), false);
  assert.equal(matches(f.send('', { media: { kind: 'photo', ocrText: 'сигнал контекст важно', ocrConfidence: 80 } })), false);
  assert.equal(matches(f.send('сигнал контекст срочно')), false);
  const result = f.send('', { media: { kind: 'photo', ocrText: 'СИГНАЛ контекст ВАЖНО', ocrConfidence: 95 } });
  assert.equal(matches(result), true);
  assert.equal(result.shouldInvoke, true);
  assert.equal(result.urgent, false);
  assert.equal(result.deterministicAction, null);
});

test('literal rules still exclude quoted and code text, and never retain raw source', () => {
  const f = fixture([{ id: 'lorebook', allOf: ['/private-marker/iu'] }]);
  for (const text of ['«private-marker»', '"private-marker"', '`private-marker`', '```private-marker```', '> private-marker']) {
    assert.equal(matches(f.send(text)), false, text);
  }
  assert.equal(matches(f.send('private-marker')), true);
  const records = [...f.detector.users.values()].flatMap((state) => [...state.records.values()]);
  assert.equal(JSON.stringify(records).includes('private-marker'), false);
  assert.equal(JSON.stringify(f.detector.snapshot(1, 10)).includes('private-marker'), false);
});

test('invalid literals, flags, lengths and attempted script injection fail at configuration time', () => {
  for (const pattern of ['/unterminated', '/[/u', '/x/ii', '/x/z', '/x/uv', '/x/iu;process.exit()',
    'x'.repeat(8193), `/x/${'i'.repeat(8190)}`]) {
    assert.throws(() => fixture([{ id: 'lorebook', allOf: [pattern] }]), TypeError, pattern.slice(0, 60));
  }
  assert.throws(() => fixture(Array.from({ length: 9 }, (_, i) => ({
    id: `rule_${i}`, allOf: ['x'.repeat(8192)],
  }))), /Total custom pattern length/);
});

test('catastrophic backtracking is interrupted, including noneOf, without creating evidence', () => {
  const f = fixture([
    { id: 'otherwise_matching', allOf: ['/a/'], score: 6 },
    { id: 'lorebook', allOf: ['/a/'], noneOf: ['/(a+)+$/u'], score: 6 },
  ]);
  const start = performance.now();
  const result = f.send('a'.repeat(12000) + '!');
  assert(performance.now() - start < 2000, 'regex must not hang the event loop indefinitely');
  assert.equal(result.shouldInvoke, false);
  assert.equal(result.marks.length, 0, 'a timeout discards the complete custom matching pass');
  assert.equal(result.urgent, false);
  assert.equal(result.deterministicAction, null);
  assert.equal(matches(f.send('aaa')), false, 'noneOf still excludes a real match after interruption');
});

test('custom timeout does not suppress independently detected urgent threats', () => {
  const f = fixture([{ id: 'lorebook', allOf: ['/(a+)+$/u'], score: 6 }]);
  const result = f.send('a'.repeat(12000) + '! Я тебя убью');
  assert.equal(matches(result), false);
  assert.equal(result.urgent, true);
  assert.equal(result.shouldInvoke, true);
  assert.deepEqual(result.urgentCategories, ['threat']);
});
