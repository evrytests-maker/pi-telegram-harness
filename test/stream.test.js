import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramLiveStream } from '../src/stream.js';

function mockApi({ failDraft = false } = {}) {
  const calls = [];
  let nextMsgId = 100;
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
      return true;
    },
    deleteMessage: async (chatId, messageId) => {
      calls.push({ m: 'deleteMessage', chatId, messageId });
      return true;
    },
  };
  return { api, calls };
}

test('private chat uses native sendChatAction typing + Bot API sendMessageDraft streaming and finalizes via sendMessage', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: 777, replyTo: 12, chatType: 'private', draftIntervalMs: 0, typingIntervalMs: 60000,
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

test('group chat skips sendMessageDraft, shows tool actions, edits preview in place, and avoids duplicate final messages', async () => {
  const { api, calls } = mockApi();
  const stream = new TelegramLiveStream({
    api, chatId: -1001, threadId: 5, replyTo: 42, chatType: 'supergroup', editIntervalMs: 0, typingIntervalMs: 60000,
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
  assert(edits.some((e) => e.text === '> читаю контекст чата...\n> ищу в сети...'));
  assert.equal(edits.at(-1).text, 'Нашла ответ в доке :)');
  assert.equal(edits.at(-1).messageId, sent[0].message_id);
});

test('aborted or invalidated stream deletes preview message and publishes nothing', async () => {
  const { api, calls } = mockApi();
  let current = true;
  const stream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 10, chatType: 'supergroup', isCurrent: () => current, editIntervalMs: 0, typingIntervalMs: 60000,
  });
  stream.onProgress({ type: 'tool', toolName: 'bash' });
  await new Promise((r) => setTimeout(r, 10));
  current = false;
  const published = await stream.finalize('stale output');
  assert.equal(published, false);
  assert.equal(calls.filter((c) => c.m === 'sendMessage').length, 1);
  assert.equal(calls.filter((c) => c.m === 'deleteMessage').length, 1);

  const abortedStream = new TelegramLiveStream({
    api, chatId: -1001, replyTo: 11, chatType: 'supergroup', editIntervalMs: 0, typingIntervalMs: 60000,
  });
  abortedStream.onProgress({ type: 'tool', toolName: 'read' });
  await new Promise((r) => setTimeout(r, 10));
  await abortedStream.abort();
  assert.equal(calls.filter((c) => c.m === 'deleteMessage').length, 2);
});

test('falls back cleanly to sendMessage/editMessageText if sendMessageDraft rejects', async () => {
  const { api, calls } = mockApi({ failDraft: true });
  const stream = new TelegramLiveStream({
    api, chatId: 777, replyTo: 99, chatType: 'private', draftIntervalMs: 0, editIntervalMs: 0, typingIntervalMs: 60000,
  });
  stream.onProgress({ type: 'tool', toolName: 'web_search' });
  await new Promise((r) => setTimeout(r, 10));
  await stream.finalize('Готовый ответ :)');

  assert.equal(calls.filter((c) => c.m === 'sendMessageDraft').length, 1);
  assert.equal(calls.filter((c) => c.m === 'sendMessage').length, 1);
  assert.equal(calls.filter((c) => c.m === 'editMessageText').at(-1).text, 'Готовый ответ :)');
});
