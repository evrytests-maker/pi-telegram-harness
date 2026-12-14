import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_LABELS,
  redactSecrets,
  registerRedactedSecrets,
  formatToolStatus,
  toolStatusLabel,
  TelegramLiveStream,
} from '../src/stream.js';
import { splitUtf16Safe, sendText, BoundedCooldown, formatCategoryRu, formatActionRu, formatSourceRu, formatTempLevelRu } from '../src/util.js';

function mockApi({ failDraft = false, editErrorOnce = null } = {}) {
  const calls = [];
  let nextMsgId = 100;
  let pendingEditErr = editErrorOnce;
  const api = {
    sendChatAction: async (chatId, action, opts) => {
      calls.push({ m: 'sendChatAction', chatId, action, opts });
      return true;
    },
    sendMessageDraft: async (chatId, draftId, text, opts) => {
      calls.push({ m: 'sendMessageDraft', chatId, draftId, text, opts });
      if (failDraft) throw new Error('FORUM_TOPIC_CLOSED or draft unsupported');
      return true;
    },
    sendMessage: async (chatId, text, opts) => {
      const message_id = ++nextMsgId;
      calls.push({ m: 'sendMessage', chatId, text, opts, message_id });
      return { message_id };
    },
    editMessageText: async (chatId, messageId, text, opts) => {
      calls.push({ m: 'editMessageText', chatId, messageId, text, opts });
      if (pendingEditErr) {
        const err = pendingEditErr;
        pendingEditErr = null;
        throw err;
      }
      return true;
    },
    deleteMessage: async (chatId, messageId) => {
      calls.push({ m: 'deleteMessage', chatId, messageId });
      return true;
    },
  };
  return { api, calls };
}

test('redactSecrets masks API keys, Bearer, bot tokens, env/query secrets, URL credentials, and collapses whitespace', () => {
  assert.equal(redactSecrets(null), '');
  assert.equal(redactSecrets('  hello\n\tworld  '), 'hello world');

  const input = [
    'OPENAI_API_KEY=sk-proj-1234567890abcdef',
    'AIzaSyDummyGoogleApiKey123456',
    'ghp_1234567890abcdef123456',
    'xoxb-123456-789012-abcdef',
    'Bearer my.jwt.token_value',
    'bot12345678:AAHabcdefGHIJKLMNOPQRSTUV',
    'https://alice:s3cr3t@example.com/hook?token=tokval&key=kval&api_key=akval&password=pw999&secret=sec999&auth=au999',
  ].join('\n\t');

  const redacted = redactSecrets(input);
  assert(!redacted.includes('\n'));
  assert(!redacted.includes('\t'));
  assert(!redacted.includes('sk-proj-1234567890abcdef'));
  assert(!redacted.includes('AIzaSyDummyGoogleApiKey123456'));
  assert(!redacted.includes('ghp_1234567890abcdef123456'));
  assert(!redacted.includes('xoxb-123456-789012-abcdef'));
  assert(!redacted.includes('my.jwt.token_value'));
  assert(!redacted.includes('12345678:AAHabcdefGHIJKLMNOPQRSTUV'));
  assert(!redacted.includes('alice:s3cr3t'));
  assert(!redacted.includes('tokval'));
  assert(!redacted.includes('kval'));
  assert(!redacted.includes('akval'));
  assert(!redacted.includes('pw999'));
  assert(!redacted.includes('sec999'));
  assert(!redacted.includes('au999'));
  assert(redacted.includes('Bearer ***'));
  assert(redacted.includes('https://***@example.com/hook'));
  assert(redacted.includes('token=***&key=***&api_key=***&password=***&secret=***&auth=***'));
  assert(redacted.includes('OPENAI_API_KEY=***'));
});

test('toolStatusLabel delegates to formatToolStatus and preserves base defaults without args', () => {
  assert.equal(toolStatusLabel('ping_admin'), TOOL_LABELS.ping_admin);
  assert.equal(toolStatusLabel('ping_admin'), 'зову админов...');
  assert.equal(toolStatusLabel('unknown_tool'), 'работаю с инструментом...');
  assert.equal(formatToolStatus('web_search', null), TOOL_LABELS.web_search);
  assert.equal(formatToolStatus('web_search', {}), TOOL_LABELS.web_search);
});

test('formatToolStatus formats concrete, secret-safe Russian labels for all tools', () => {
  assert.equal(
    formatToolStatus('web_search', { query: 'погода в Москве' }),
    'ищу в сети: «погода в Москве»',
  );
  const longQuery = formatToolStatus('web_search', { query: 'x'.repeat(80) });
  assert(longQuery.startsWith('ищу в сети: «'));
  assert(longQuery.length <= 'ищу в сети: «»'.length + 55);

  const webRead = formatToolStatus('read_web', {
    url: 'https://user:pass@docs.example.com/api/v2/guide?token=secret123&api_key=sk-1234567890#section',
  });
  assert.equal(webRead, 'открываю: docs.example.com/api/v2/guide');
  assert(!webRead.includes('user'));
  assert(!webRead.includes('pass'));
  assert(!webRead.includes('secret123'));
  assert(!webRead.includes('section'));

  assert.equal(
    formatToolStatus('read_web', { url: 'https://example.com/?q=1' }),
    'открываю: example.com',
  );

  assert.equal(
    formatToolStatus('read_context', { limit: 25 }),
    'читаю контекст чата (последние 25 сообщ.)',
  );

  assert.equal(
    formatToolStatus('staff_moderate', { action: 'mute', seconds: 7200 }),
    'модерация: мут на 2 ч',
  );
  assert.equal(
    formatToolStatus('staff_moderate', { action: 'ban', untilIso: '2026-11-25T18:00:00Z' }),
    'модерация: бан до 2026-11-25T18:00',
  );
  assert.equal(
    formatToolStatus('staff_moderate', { action: 'clearwarns' }),
    'модерация: снятие варнов',
  );
  assert.equal(formatToolStatus('staff_moderate', { action: 'warn' }), 'модерация: варн');
  assert.equal(formatToolStatus('staff_moderate', { action: 'unmute' }), 'модерация: размут');
  assert.equal(formatToolStatus('staff_moderate', { action: 'unban' }), 'модерация: разбан');

  assert.equal(formatToolStatus('ping_admin', { category: 'spam' }), 'зову админов (спам)');
  assert.equal(
    formatToolStatus('request_moderation', { action: 'mute' }),
    'готовлю запрос админам: мут',
  );
  assert.equal(formatToolStatus('emergency_mute', { category: 'threat' }), 'экстренный мут (угроза)');

  const dbLabel = formatToolStatus('admin_database', {
    action: 'add',
    noteId: 42,
    text: 'super secret admin note contents',
  });
  assert.equal(dbLabel, 'база данных: добавление заметки');
  assert(!dbLabel.includes('secret'));
  assert(!dbLabel.includes('42'));
  assert.equal(formatToolStatus('admin_database', { action: 'search', query: 'secret' }), 'база данных: поиск');
  assert.equal(formatToolStatus('admin_database', { action: 'read', noteId: 7 }), 'база данных: чтение записи');

  assert.equal(toolStatusLabel('chat_memory'), TOOL_LABELS.chat_memory);
  const memRemember = formatToolStatus('chat_memory', {
    action: 'remember',
    username: 'alice',
    text: 'secret user fact',
  });
  assert.equal(memRemember, 'память: сохранение факта');
  assert(!memRemember.includes('secret'));
  assert(!memRemember.includes('alice'));
  assert.equal(formatToolStatus('chat_memory', { action: 'search', query: 'coffee' }), 'память: поиск');
  assert.equal(formatToolStatus('chat_memory', { action: 'forget', memoryId: 9 }), 'память: удаление факта');
  assert.equal(formatToolStatus('chat_memory', { action: 'list' }), 'память: чтение заметок');

  const bashLabel = formatToolStatus('bash', {
    command: 'curl -H "Bearer tok123456" https://example.com/very/long/endpoint/path/that/exceeds/fifty/chars',
  });
  assert(bashLabel.startsWith('песочница: '));
  assert(!bashLabel.includes('tok123456'));
  assert(bashLabel.length <= 'песочница: '.length + 50);

  assert.equal(formatToolStatus('read', { path: 'src/stream.js' }), 'читаю файл: src/stream.js');
  assert.equal(formatToolStatus('edit', { file_path: 'src/agent.js' }), 'редактирую файл: src/agent.js');
  assert.equal(formatToolStatus('write', { path: 'README.md' }), 'записываю файл: README.md');
  assert.equal(formatToolStatus('grep', { pattern: 'token=abc123' }), 'ищу по файлам: «token=***»');
  assert.equal(formatToolStatus('find', { pattern: '*.test.js' }), 'ищу файлы: «*.test.js»');
  assert.equal(formatToolStatus('ls', { path: 'src/' }), 'смотрю папку: src/');
});

test('TelegramLiveStream uses rate-limit-friendly defaults in groups and draft animation in private chats', () => {
  const { api } = mockApi();
  const groupStream = new TelegramLiveStream({ api, chatId: -1001, chatType: 'supergroup' });
  assert.equal(groupStream.thinkingDelayMs, 400);
  assert.equal(groupStream.editIntervalMs, 2500);
  assert.equal(groupStream.animIntervalMs, 0);
  assert.equal(groupStream.animEnabled, false);

  const privateStream = new TelegramLiveStream({ api, chatId: 777, chatType: 'private' });
  assert.equal(privateStream.useDraft, true);
  assert.equal(privateStream.draftIntervalMs, 350);
  assert.equal(privateStream.animIntervalMs, 1200);
  assert.equal(privateStream.animEnabled, true);
});

test('group stream with default static status sends thinking once without dot-cycling spam', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 88, chatType: 'supergroup',
    editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 15,
  });
  stream.start();
  await new Promise((r) => setTimeout(r, 80));
  const sentBeforeFinal = calls.filter((c) => c.m === 'sendMessage');
  const editsBeforeFinal = calls.filter((c) => c.m === 'editMessageText');
  assert.equal(sentBeforeFinal.length, 1);
  assert.equal(sentBeforeFinal[0].text, '> думаю...');
  assert.equal(editsBeforeFinal.length, 0);
  await stream.finalize('Готовый ответ!');
  assert.equal(calls.filter((c) => c.m === 'editMessageText').at(-1).text, 'Готовый ответ!');
});

test('group stream coalesces rapid multi-tool bursts within editIntervalMs to avoid Telegram 429', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 90, chatType: 'supergroup',
    editIntervalMs: 120, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  stream.start();
  // Fire 10 tool starts in rapid succession (<20ms total).
  for (let i = 1; i <= 10; i++) {
    stream.onProgress({ type: 'tool', toolName: 'web_search', args: { query: `q${i}` } });
  }
  await new Promise((r) => setTimeout(r, 30));
  // Only the very first preview sendMessage should have fired; the other 9 tool updates wait for editIntervalMs.
  assert.equal(calls.filter((c) => c.m === 'sendMessage').length, 1);
  assert.equal(calls.filter((c) => c.m === 'editMessageText').length, 0);
  await stream.finalize('Готово после 10 поисков');
  assert.equal(calls.filter((c) => c.m === 'editMessageText').length, 1);
  assert.equal(stream.publishedMessageId, 101);
});

test('formatToolStatus supports send_file', () => {
  assert.equal(formatToolStatus('send_file', { path: 'out/result.pdf' }), 'отправляю файл: out/result.pdf');
  assert.equal(formatToolStatus('send_file', { path: 'out/a.bin', filename: 'report.pdf' }), 'отправляю файл: report.pdf');
  assert.equal(formatToolStatus('send_file', {}), 'отправляю файл...');
});

test('private chat uses native sendChatAction typing + Bot API sendMessageDraft streaming and finalizes via sendMessage', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: 777, replyTo: 12, chatType: 'private', draftIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  stream.start();
  stream.onProgress({ type: 'tool', toolName: 'web_search', label: 'ищу в сети...' });
  await new Promise((r) => setTimeout(r, 10));
  stream.onProgress({ type: 'text', text: 'Привет' });
  await new Promise((r) => setTimeout(r, 10));
  await stream.finalize('Привет, вот что нашла :)');

  const typing = calls.filter((c) => c.m === 'sendChatAction');
  assert.equal(typing.length, 1);
  assert.equal(typing[0].action, 'typing');

  const drafts = calls.filter((c) => c.m === 'sendMessageDraft');
  assert(drafts.length >= 2);
  assert(drafts.every((d) => Number.isInteger(d.draftId) && d.draftId > 0 && d.draftId === drafts[0].draftId));
  assert.equal(drafts[0].text, '> ищу в сети...');
  assert.equal(drafts.at(-1).text, 'Привет');

  const sent = calls.filter((c) => c.m === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'Привет, вот что нашла :)');
});

test('group chat skips sendMessageDraft, marks completed steps with ✓, edits preview in place, and avoids duplicate final messages', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, threadId: 5, replyTo: 42, chatType: 'supergroup', editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  stream.start();
  stream.onProgress({ type: 'tool', toolName: 'read_context' });
  await new Promise((r) => setTimeout(r, 10));
  stream.onProgress({ type: 'tool', toolName: 'web_search' });
  await new Promise((r) => setTimeout(r, 10));
  stream.onProgress({ type: 'text', text: 'Нашла ответ в доке' });
  await new Promise((r) => setTimeout(r, 10));
  await stream.finalize('Нашла ответ в доке :)');

  assert.equal(calls.filter((c) => c.m === 'sendMessageDraft').length, 0);
  const sent = calls.filter((c) => c.m === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '> читаю контекст чата...');

  const edits = calls.filter((c) => c.m === 'editMessageText');
  assert(edits.some((e) => e.text === '✓ читаю контекст чата\n> ищу в сети...'));
  assert.equal(edits.at(-1).text, 'Нашла ответ в доке :)');
  assert.equal(edits.at(-1).messageId, sent[0].message_id);
});

test('thinking animation renders cozy phrases after thinkingDelayMs and transitions to tool steps + final text', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 55, chatType: 'supergroup',
    editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 20, animIntervalMs: 25,
  });
  stream.start();
  await new Promise((r) => setTimeout(r, 125));
  stream.onProgress({ type: 'tool', toolName: 'web_search', args: { query: 'node test' } });
  await new Promise((r) => setTimeout(r, 15));
  await stream.finalize('Готово!');

  const sent = calls.filter((c) => c.m === 'sendMessage');
  const edits = calls.filter((c) => c.m === 'editMessageText');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '> думаю.');
  assert(edits.some((e) => e.text === '> думаю..'));
  assert(edits.some((e) => e.text === '> думаю...'));
  assert(edits.some((e) => e.text === '> обдумываю.'));
  assert(edits.some((e) => e.text === '> ищу в сети: «node test»...'));
  assert.equal(edits.at(-1).text, 'Готово!');
});

test('onProgress({ type: "thinking" }) starts thinking status immediately without waiting for thinkingDelayMs', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, chatType: 'supergroup',
    editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000, animIntervalMs: 60000,
  });
  stream.start();
  stream.onProgress({ type: 'thinking' });
  await new Promise((r) => setTimeout(r, 15));
  await stream.finalize('Быстрый ответ');

  const sent = calls.filter((c) => c.m === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, '> думаю.');
  assert.equal(calls.filter((c) => c.m === 'editMessageText').at(-1).text, 'Быстрый ответ');
});

test('tool animation cycles dots without doubling and tool_end transitions to synthesis animation', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, chatType: 'supergroup',
    editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000, animIntervalMs: 25,
  });
  stream.start();
  stream.onProgress({ type: 'tool', toolName: 'web_search' });
  await new Promise((r) => setTimeout(r, 95));
  stream.onProgress({ type: 'tool_end', toolName: 'web_search', isError: false });
  await new Promise((r) => setTimeout(r, 95));
  stream.onProgress({ type: 'tool', toolName: 'read_web', args: { url: 'https://example.com/doc' } });
  await new Promise((r) => setTimeout(r, 15));
  stream.onProgress({ type: 'tool_end', toolName: 'read_web', isError: true });
  await new Promise((r) => setTimeout(r, 15));
  await stream.finalize('Итоговый ответ');

  const previewTexts = calls
    .filter((c) => c.m === 'sendMessage' || c.m === 'editMessageText')
    .map((c) => c.text);

  assert.equal(previewTexts[0], '> ищу в сети...');
  assert(previewTexts.includes('> ищу в сети.'));
  assert(previewTexts.includes('> ищу в сети..'));
  assert(!previewTexts.some((t) => t.includes('......')));
  assert(previewTexts.includes('✓ ищу в сети\n> формулирую ответ.'));
  assert(previewTexts.includes('✓ ищу в сети\n> формулирую ответ..'));
  assert(previewTexts.some((t) => t.startsWith('✓ ищу в сети\n× открываю: example.com/doc\n> формулирую ответ')));
  assert.equal(previewTexts.at(-1), 'Итоговый ответ');
});

test('Telegram 429 retry_after pauses non-final preview edits while finalize still delivers final text', async () => {
  const rateLimitErr = Object.assign(new Error('Too Many Requests: retry after 2'), {
    parameters: { retry_after: 2 },
  });
  const { api, calls } = mockApi({ editErrorOnce: rateLimitErr });
  const stream = new TelegramLiveStream({
    api, chatId: -1001, chatType: 'supergroup',
    editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000, animIntervalMs: 20,
  });
  stream.start();
  stream.onProgress({ type: 'tool', toolName: 'read_context' });
  await new Promise((r) => setTimeout(r, 15));
  // Triggers editMessageText -> hits 429 retry_after=2s
  stream.onProgress({ type: 'tool', toolName: 'web_search' });
  await new Promise((r) => setTimeout(r, 80));

  const editsBeforeFinalize = calls.filter((c) => c.m === 'editMessageText');
  assert.equal(editsBeforeFinalize.length, 1);

  const ok = await stream.finalize('Финальный текст после 429');
  assert.equal(ok, true);
  assert.equal(calls.filter((c) => c.m === 'editMessageText').at(-1).text, 'Финальный текст после 429');
});

test('aborted, empty, or invalidated stream deletes preview message and publishes nothing', async () => {
  const { api, calls } = mockApi();
  let current = true;
  const stream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 10, chatType: 'supergroup', isCurrent: () => current, editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  stream.onProgress({ type: 'tool', toolName: 'bash' });
  await new Promise((r) => setTimeout(r, 10));
  current = false;
  const published = await stream.finalize('stale output');
  assert.equal(published, false);
  assert.equal(calls.filter((c) => c.m === 'sendMessage').length, 1);
  assert.equal(calls.filter((c) => c.m === 'deleteMessage').length, 1);

  const abortedStream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 11, chatType: 'supergroup', editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  abortedStream.onProgress({ type: 'tool', toolName: 'read' });
  await new Promise((r) => setTimeout(r, 10));
  await abortedStream.abort();
  assert.equal(calls.filter((c) => c.m === 'deleteMessage').length, 2);

  const emptyStream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 12, chatType: 'supergroup', editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  emptyStream.onProgress({ type: 'tool', toolName: 'ls' });
  await new Promise((r) => setTimeout(r, 10));
  const emptyPublished = await emptyStream.finalize('   ');
  assert.equal(emptyPublished, false);
  assert.equal(calls.filter((c) => c.m === 'deleteMessage').length, 3);
});

test('stop() clears all timers so no late preview sends occur', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, chatType: 'supergroup',
    editIntervalMs: 0, typingIntervalMs: 20, thinkingDelayMs: 20, animIntervalMs: 20,
  });
  stream.start();
  stream.stop();
  assert.equal(stream.typingTimer, null);
  assert.equal(stream.thinkingTimer, null);
  assert.equal(stream.animTimer, null);
  assert.equal(stream.flushTimer, null);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(calls.filter((c) => c.m === 'sendMessage').length, 0);
  assert.equal(calls.filter((c) => c.m === 'sendChatAction').length, 1);
});

test('falls back cleanly to sendMessage/editMessageText if sendMessageDraft rejects', async () => {
  const { api, calls } = mockApi({ failDraft: true });
  const stream = new TelegramLiveStream({
    api, chatId: 777, replyTo: 99, chatType: 'private', draftIntervalMs: 0, editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  stream.onProgress({ type: 'tool', toolName: 'web_search' });
  await new Promise((r) => setTimeout(r, 10));
  await stream.finalize('Готовый ответ :)');

  assert.equal(calls.filter((c) => c.m === 'sendMessageDraft').length, 1);
  assert.equal(calls.filter((c) => c.m === 'sendMessage').length, 1);
  assert.equal(calls.filter((c) => c.m === 'editMessageText').at(-1).text, 'Готовый ответ :)');
});

test('splitUtf16Safe and sendText never split surrogate pairs (emoji) across chunk boundaries', async () => {
  const payload = `${'a'.repeat(3499)}🚀${'b'.repeat(20)}`;
  const chunks = splitUtf16Safe(payload, 3500);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 3499);
  assert.equal(chunks[1].startsWith('🚀'), true);
  assert.equal(chunks.join(''), payload);

  const sent = [];
  const paramsList = [];
  await sendText({
    sendMessage: async (_c, text, params) => { sent.push(text); paramsList.push(params); return { message_id: sent.length }; },
  }, -1, payload, { replyTo: 77 });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].endsWith('\uD83D'), false);
  assert.equal(sent[1].startsWith('🚀'), true);
  assert.equal(paramsList[0].reply_parameters?.message_id, 77);
  assert.equal(paramsList[1].reply_parameters, undefined, 'Continuation chunks must omit reply_parameters');
});

test('splitUtf16Safe prefers paragraph, newline, and whitespace boundaries; sendText appends truncation notice cleanly', async () => {
  const paraText = `${'a'.repeat(3300)}\n\n${'b'.repeat(400)}`;
  const paraChunks = splitUtf16Safe(paraText, 3500);
  assert.equal(paraChunks.length, 2);
  assert.equal(paraChunks[0], `${'a'.repeat(3300)}\n\n`);
  assert.equal(paraChunks[1], 'b'.repeat(400));
  assert.equal(paraChunks.join(''), paraText);

  const lineText = `${'a'.repeat(3350)}\n${'b'.repeat(400)}`;
  const lineChunks = splitUtf16Safe(lineText, 3500);
  assert.equal(lineChunks[0], `${'a'.repeat(3350)}\n`);
  assert.equal(lineChunks[1], 'b'.repeat(400));

  const wordText = `${'a'.repeat(3400)} ${'b'.repeat(300)}`;
  const wordChunks = splitUtf16Safe(wordText, 3500);
  assert.equal(wordChunks[0], `${'a'.repeat(3400)} `);
  assert.equal(wordChunks[1], 'b'.repeat(300));

  const sent = [];
  await sendText(
    { sendMessage: async (_c, text) => { sent.push(text); return { message_id: sent.length }; } },
    -1,
    'x'.repeat(13500),
  );
  const full = sent.join('');
  assert(full.length <= 12000);
  assert(full.endsWith('… (ответ обрезан по лимиту длины)'));
});

test('registerRedactedSecrets scrubs exact secrets, JSON secret fields, and JWTs', () => {
  registerRedactedSecrets(['super-unique-worker-secret-9876543210', 'short']);
  const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const raw = `err super-unique-worker-secret-9876543210 {"api_key":"my-json-key","apiKey":"anotherKey","secret":"topsec"} jwt=${jwt} short`;
  const clean = redactSecrets(raw);
  assert(!clean.includes('super-unique-worker-secret-9876543210'));
  assert(!clean.includes('my-json-key'));
  assert(!clean.includes('anotherKey'));
  assert(!clean.includes('topsec'));
  assert(!clean.includes(jwt));
  assert(clean.includes('short'), 'Secrets < 8 chars must not be registered');
});

test('sendMessageDraft fallback disables animation timer and message-to-edit-not-found disables further edits', async () => {
  // 1. Draft fallback stops animTimer and disables animEnabled
  const { api, calls } = mockApi({ failDraft: true });
  const stream = new TelegramLiveStream({
    api, chatId: 777, replyTo: 99, chatType: 'private',
    draftIntervalMs: 0, editIntervalMs: 10, typingIntervalMs: 60000, thinkingDelayMs: 60000, animIntervalMs: 15,
  });
  stream.onProgress({ type: 'tool', toolName: 'web_search' });
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(stream.useDraft, false);
  assert.equal(stream.animEnabled, false);
  assert.equal(stream.animTimer, null);
  assert.equal(calls.filter((c) => c.m === 'editMessageText').length, 0);
  await stream.finalize('Ответ');

  // 2. "message to edit not found" disables preview edits and finalize falls back to sendMessage
  const missingErr = new Error('Bad Request: message to edit not found');
  const { api: api2, calls: calls2 } = mockApi({ editErrorOnce: missingErr });
  const stream2 = new TelegramLiveStream({
    api: api2, chatId: -1001, replyTo: 15, chatType: 'supergroup',
    editIntervalMs: 0, typingIntervalMs: 60000, thinkingDelayMs: 60000,
  });
  stream2.onProgress({ type: 'tool', toolName: 'read_context' });
  await new Promise((r) => setTimeout(r, 15));
  stream2.onProgress({ type: 'tool', toolName: 'web_search' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(stream2.previewMessageId, null);
  assert.equal(stream2.useGroupEdit, false);
  stream2.onProgress({ type: 'text', text: 'Промежуточный текст' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(calls2.filter((c) => c.m === 'editMessageText').length, 1);
  const ok = await stream2.finalize('Финал после удаления превью');
  assert.equal(ok, true);
  assert.equal(calls2.filter((c) => c.m === 'sendMessage').at(-1).text, 'Финал после удаления превью');
});

test('BoundedCooldown lazily expires keys and Russian label formatters translate UI values', () => {
  let now = 1000;
  const cd = new BoundedCooldown(3, () => now);
  assert.equal(cd.take('a', 500), true);
  assert.equal(cd.isCoolingDown('a'), true);
  now = 1500;
  assert.equal(cd.isCoolingDown('a'), false);
  assert.equal(cd.entries.has('a'), false);
  assert.equal(formatCategoryRu('personal_data'), 'личные данные');
  assert.equal(formatCategoryRu('mother_insult'), 'оскорбление матери');
  assert.equal(formatActionRu('emergency_mute'), 'экстренный мут');
  assert.equal(formatSourceRu('emergency_parallel'), 'экстренная модерация');
  assert.equal(formatTempLevelRu('hot'), 'напряжённо');
});
