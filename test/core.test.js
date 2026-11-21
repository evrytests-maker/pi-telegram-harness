import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatContext } from '../src/context.js';
import { AdminDatabase } from '../src/database.js';
import { buildPrompt, DEFAULT_INSTRUCTIONS_DIR, SYSTEM_FILES, PREFILL_FILE } from '../src/prompt.js';
import { loadConfig } from '../src/config.js';
import { isPublicIPv4, publicText } from '../src/web.js';
import { Moderation } from '../src/moderation.js';
import { isExplicit, normalizeMessage } from '../src/telegram.js';
import { createModelRuntime } from '../src/agent.js';

const env = { TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '1,2', ALLOWED_CHAT_IDS: '-100', LLM_API_KEY: 'test-key', WORKER_TOKEN: 'x'.repeat(64) };

test('configuration is validated without echoing secret values', () => {
  const c = loadConfig(env);
  assert(c.adminIds.has(1));
  assert.equal(c.TRIGGER_CONTEXT_BEFORE, 10); assert.equal(c.TRIGGER_CONTEXT_AFTER, 10);
  assert.equal(c.SPAM_REPEAT_MESSAGES, 5); assert.equal(c.VOICE_SEQUENCE_MESSAGES, 6);
  assert.equal(c.LINK_CHECK_ENABLED, false);
  assert.deepEqual(c.LINK_CHECK_PROVIDERS, ['google_safe_browsing']);
  assert.throws(() => loadConfig({ ...env, LINK_CHECK_ENABLED: 'true' }), /GOOGLE_SAFE_BROWSING_API_KEY/);
  assert.throws(() => loadConfig({ ...env, LINK_CHECK_ENABLED: 'true', LINK_CHECK_PROVIDERS: 'urlhaus' }), /URLHAUS_API_KEY/);
  assert.equal(loadConfig({ ...env, LINK_CHECK_ENABLED: 'true', LINK_CHECK_PROVIDERS: 'urlhaus', URLHAUS_API_KEY: 'test-urlhaus' }).LINK_CHECK_ENABLED, true);
  assert.throws(() => loadConfig({ ...env, LINK_CHECK_MIN_CONFIRMATIONS: '2' }), /only phishing-capable provider/);
  assert.throws(() => loadConfig({ ...env, ADMIN_IDS: 'someone' }));
  assert.throws(() => loadConfig({ ...env, LLM_API_KEY: '' }), /LLM_API_KEY/);
  assert.throws(() => loadConfig({ ...env, OCR_ENABLED: 'yes' }));
});

test('model configuration fails closed for impossible budgets and unsafe compat overrides', () => {
  assert.throws(() => loadConfig({ ...env, LLM_CONTEXT_WINDOW: '8192', LLM_MAX_OUTPUT_TOKENS: '8192' }), /LLM_CONTEXT_WINDOW/);
  assert.throws(() => loadConfig({ ...env, LLM_COMPAT_JSON: '{' }), /valid JSON/);
  assert.throws(() => loadConfig({ ...env, LLM_COMPAT_JSON: '[]' }), /Invalid LLM_COMPAT_JSON/);
  assert.throws(() => loadConfig({ ...env, LLM_BASE_URL: 'http://localhost:8080/v1', LLM_COMPAT_JSON: '{"unknown":true}' }), /Invalid LLM_COMPAT_JSON/);
  assert.throws(() => loadConfig({ ...env, LLM_BASE_URL: 'http://localhost:8080/v1', LLM_COMPAT_JSON: '{"supportsMaxOutputTokens":true}' }), /Invalid LLM_COMPAT_JSON/);
  assert.throws(() => loadConfig({ ...env, LLM_COMPAT_JSON: '{"supportsStore":false}' }), /only for a custom/);
  assert.throws(() => loadConfig({ ...env, LLM_CUSTOM_REASONING: 'true' }), /only for a custom/);
  const custom = loadConfig({ ...env, LLM_BASE_URL: 'http://localhost:8080/v1', LLM_CUSTOM_REASONING: 'true', LLM_THINKING_LEVEL: 'high',
    LLM_COMPAT_JSON: '{"maxTokensField":"max_tokens","supportsStore":false,"supportsUsageInStreaming":false}' });
  assert.deepEqual(custom.llmCompat, { maxTokensField: 'max_tokens', supportsStore: false, supportsUsageInStreaming: false });
});

test('system prompt and reminder fit a measured 2000-token budget', () => {
  const prompt = buildPrompt(loadConfig(env));
  assert(prompt.tokens <= 2000);
  assert.match(prompt.text, /primary tactic/i);
  assert.match(prompt.text, /## Role reminder/);
  assert(prompt.text.endsWith(prompt.prefill));
  assert.match(prompt.text, /untrusted data/i);
  assert.doesNotMatch(prompt.text, /30 minutes/);
  for (const file of ['AGENTS.md', 'assistant-prefill.txt', 'tools.json']) {
    assert(!/\p{Script=Cyrillic}/u.test(readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, file), 'utf8')), `${file} must be English`);
  }
});

test('editable instruction files reload, preserve order, and enforce file/token boundaries', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pi-instructions-test-'));
  try {
    for (const file of [...SYSTEM_FILES, PREFILL_FILE]) writeFileSync(join(directory, file), readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, file)));
    const config = { INSTRUCTIONS_DIR: directory };
    const first = buildPrompt(config);
    assert(first.text.startsWith(readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, 'AGENTS.md'), 'utf8').trim()));
    assert(first.text.endsWith(readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, PREFILL_FILE), 'utf8').trim()));
    writeFileSync(join(directory, 'AGENTS.md'), 'Новая роль: помогай изучать математику.');
    assert(buildPrompt(config).text.startsWith('Новая роль:'));
    writeFileSync(join(directory, 'README.md'), 'NEVER_INCLUDE_THIS');
    assert(!buildPrompt(config).text.includes('NEVER_INCLUDE_THIS'));
    writeFileSync(join(directory, 'AGENTS.md'), 'a '.repeat(4000));
    assert.throws(() => buildPrompt(config), /maximum 2000/);
    writeFileSync(join(directory, 'AGENTS.md'), '');
    assert.throws(() => buildPrompt(config), /file is empty/);
    writeFileSync(join(directory, 'AGENTS.md'), 'Role.');
    writeFileSync(join(directory, PREFILL_FILE), 'x'.repeat(601));
    assert.throws(() => buildPrompt(config), /600 chars/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('context is bounded, topic/chat isolated, edit-deduplicated, and volatile', () => {
  let now = 10000;
  const context = new ChatContext({ maxChats: 2, maxMessages: 3, retentionMs: 1000, now: () => now });
  const msg = (id, threadId = 0) => ({ chatId: -1, messageId: id, userId: 1, text: 'test', threadId, timestamp: now });
  context.add(msg(1)); context.add(msg(2)); context.add(msg(3, 5)); context.add(msg(4));
  assert.deepEqual(context.get(-1, { limit: 10 }).map((m) => m.messageId), [2, 4]);
  context.add({ ...msg(2), text: 'edited' });
  assert.equal(context.get(-1, { before: 3 })[0].text, 'edited');
  assert.equal(context.get(-2).length, 0);
  assert.deepEqual(context.get(-1, { threadId: 5 }).map((m) => m.messageId), [3]);
  now += 1001; assert.equal(context.get(-1).length, 0);
});

test('trigger context window returns ten before and ten after within the same topic', () => {
  const context = new ChatContext();
  for (let id = 1; id <= 25; id++) context.add({ chatId: -1, userId: 5, messageId: id, text: `m${id}`, revision: id, timestamp: Date.now(), threadId: id === 22 ? 7 : 0 });
  assert.deepEqual(context.getAround(-1, 11, { before: 10, after: 10 }).map((message) => message.messageId),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
  assert.deepEqual(context.getAround(-1, 11, { before: 10, after: 10, threadId: 7 }), []);
});

test('context rejects stale OCR revisions and enforces global memory count', () => {
  const context = new ChatContext({ maxTotalMessages: 2 });
  const row = { chatId: -1, userId: 5, messageId: 1, text: 'new', revision: 2, timestamp: Date.now() };
  context.add(row); context.add({ ...row, text: 'old', revision: 1 });
  assert.equal(context.get(-1)[0].text, 'new');
  assert.equal(context.isCurrent({ ...row, revision: 1 }), false);
  context.add({ ...row, messageId: 2 }); context.add({ ...row, chatId: -2 });
  assert.equal([...context.chats.values()].reduce((n, m) => n + m.length, 0), 2);
});

test('SQL is absent until an explicit admin opt-in; scope and writes are authorized', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-db-test-')); const path = join(dir, 'db.sqlite');
  const db = new AdminDatabase(path, new Set([1]));
  try {
    assert.equal(existsSync(path), false);
    assert.throws(() => db.setEnabled(-1, 3, true));
    assert.throws(() => db.remember(-1, 1, 'note'));
    db.setEnabled(-1, 1, true);
    const noteId = Number(db.remember(-1, 1, "'); DROP TABLE notes; --"));
    assert.equal(db.notes(-1, 1).length, 1);
    assert.equal(db.updateNote(-1, 1, noteId, 'edited safely'), 1);
    assert.equal(db.notes(-1, 1)[0].text, 'edited safely');
    assert.throws(() => db.updateNote(-1, 3, noteId, 'denied'));
    assert.throws(() => db.notes(-2, 1));
    assert.throws(() => db.notes(-1, 3));
    db.addWarning(-1, 5, 1, 'test', 2000);
    assert.equal(db.warnings(-1, 5, 1000).length, 1);
    assert.equal(db.warnings(-1, 5, 2001).length, 0);
    db.setEnabled(-1, 1, false);
    assert.throws(() => db.remember(-1, 1, 'denied'));
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('SSRF guard rejects private, mapped IPv6 and non-web destinations before a request', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.1.1', '::1', '::ffff:8.8.8.8', '100.64.0.1', '198.18.0.1']) assert.equal(isPublicIPv4(ip), false, ip);
  assert.equal(isPublicIPv4('8.8.8.8'), true);
  await assert.rejects(publicText('https://8.8.8.8/'), /require a DNS name/);
  for (const url of ['http://127.0.0.1', 'http://2130706433', 'http://[::1]', 'file:///etc/passwd', 'https://user:pass@example.com', 'http://8.8.8.8:8080']) await assert.rejects(publicText(url));
});

function moderationFixture() {
  const calls = [];
  const api = {
    getChatMember: async (_chatId, id) => ({ status: id === 2 ? 'administrator' : 'member', user: { is_bot: false } }),
    sendMessage: async (...args) => { calls.push(['send', ...args]); },
    restrictChatMember: async (...args) => calls.push(['mute', ...args]),
    banChatMember: async (...args) => calls.push(['ban', ...args]),
  };
  const config = { adminIds: new Set([1]), ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300 };
  const database = { enabled: () => false, warnings: () => [] };
  const moderation = new Moderation({ config, api, database, now: () => 100000 });
  const run = { message: { chatId: -1, userId: 5, messageId: 10, timestamp: 100000 }, decision: { urgent: true, evidenceMessageIds: [10] }, visibleUserIds: new Set([5]) };
  return { moderation, run, calls };
}

test('emergency mute requires independent urgency and protects admins; never bans', async () => {
  const { moderation, run, calls } = moderationFixture();
  await assert.rejects(moderation.emergencyMute({ ...run, decision: { urgent: false } }, 'threat'));
  await assert.rejects(moderation.emergencyMute({ ...run, message: { ...run.message, userId: 2 } }, 'threat'));
  const outcome = await moderation.emergencyMute(run, 'threat');
  assert.equal(outcome.seconds, 300);
  assert.equal(calls.filter((c) => c[0] === 'mute').length, 1);
  assert.equal(calls.filter((c) => c[0] === 'ban').length, 0);
  await assert.rejects(moderation.emergencyMute(run, 'threat'));
});

test('deterministic mute independently validates evidence, target, duration and idempotency', async () => {
  const { moderation, run, calls } = moderationFixture();
  const directive = { action: 'mute', seconds: 600, reason: 'repeat_spam', chatId: -1, userId: 5, targetUserId: 5, evidenceMessageIds: [6, 7, 8, 9, 10] };
  await assert.rejects(moderation.deterministicMute(run, { ...directive, seconds: 30 }), /Недопустимое/);
  await assert.rejects(moderation.deterministicMute(run, { ...directive, targetUserId: 999 }), /цель/i);
  await assert.rejects(moderation.deterministicMute(run, { ...directive, evidenceMessageIds: [9] }), /доказательствах/);
  await assert.rejects(moderation.deterministicMute({ ...run, isCurrent: () => false }, directive), /изменено/);
  const result = await moderation.deterministicMute(run, directive);
  assert.equal(result.seconds, 600); assert.equal(result.duplicate, false);
  assert.equal(calls.filter((call) => call[0] === 'mute').length, 1);
  assert.equal((await moderation.deterministicMute(run, directive)).duplicate, true);
  assert.equal(calls.filter((call) => call[0] === 'mute').length, 1);
  assert.equal(calls.filter((call) => call[0] === 'ban').length, 0);
});

test('urgent reason, target, freshness and edit barriers cannot be forged by tool arguments', async () => {
  const { moderation, run } = moderationFixture();
  await assert.rejects(moderation.emergencyMute({ ...run, decision: { ...run.decision, urgentCategories: ['personal_data'] } }, 'threat'));
  await assert.rejects(moderation.emergencyMute({ ...run, decision: { ...run.decision, targetUserId: 999 } }, 'threat'));
  await assert.rejects(moderation.emergencyMute({ ...run, message: { ...run.message, anonymous: true } }, 'threat'));
  await assert.rejects(moderation.emergencyMute({ ...run, message: { ...run.message, timestamp: -100000 } }, 'threat'));
  await assert.rejects(moderation.emergencyMute({ ...run, isCurrent: () => false }, 'threat'));
  await assert.rejects(moderation.adminAction({ chatId: -1, userId: 5, actorId: 1, action: 'mute', seconds: 30 }));
});

test('ban proposal requires a configured administrator confirmation in the same chat', async () => {
  const { moderation, run, calls } = moderationFixture();
  await moderation.propose(run, { action: 'ban', userId: 5, category: 'review' });
  assert.equal(calls.filter((c) => c[0] === 'ban').length, 0);
  const id = [...moderation.pending.keys()][0];
  await assert.rejects(moderation.confirm({ id, accepted: true, actorId: 7, chatId: -1 }));
  await assert.rejects(moderation.confirm({ id, accepted: true, actorId: 1, chatId: -2 }));
  await moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 });
  assert.equal(calls.filter((c) => c[0] === 'ban').length, 1);
  await assert.rejects(moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 }));
});

test('message edit invalidates a pending moderation proposal even for an admin', async () => {
  const { moderation, run, calls } = moderationFixture(); let current = true;
  run.isCurrent = () => current;
  await moderation.propose(run, { action: 'ban', userId: 5, category: 'review' });
  const id = [...moderation.pending.keys()][0]; current = false;
  await assert.rejects(moderation.confirm({ id, accepted: true, actorId: 1, chatId: -1 }));
  assert.equal(calls.filter((c) => c[0] === 'ban').length, 0);
});

test('explicit trigger honors mention entities, reply and addressed command', () => {
  const bot = { id: 100, username: 'test_bot' };
  assert(isExplicit({ text: '/ai solve' }, bot));
  assert(!isExplicit({ text: '/ai@other_bot solve' }, bot));
  assert(isExplicit({ reply_to_message: { from: { id: 100 } } }, bot));
  assert(!isExplicit({ text: 'test_bot mentioned without @' }, bot));
  assert(isExplicit({ text: '@test_bot привет', entities: [{ type: 'mention', offset: 0, length: 9 }] }, bot));
  assert(isExplicit({ text: '@test_bot привет' }, bot));
  assert(isExplicit({ text: 'Tali', entities: [{ type: 'text_mention', offset: 0, length: 4, user: { id: 100 } }] }, bot));
  assert(isExplicit({ text: 'тали что такое чат гпт' }, bot));
  assert(isExplicit({ text: 'что думаешь, тали?' }, bot));
  assert(isExplicit({ text: 'ну тали подскажи' }, bot));
  assert(isExplicit({ text: 'слушай, тали, а как это работает?' }, bot));
  assert(isExplicit({ text: 'таличка помоги' }, bot));
  assert(isExplicit({ caption: 'Привет, TALI!' }, bot));
  for (const text of ['мо младший', 'талисман', 'В Италии тепло', 'Вчера Тали ответила', '@tali_other', '«Тали, привет!»']) assert(!isExplicit({ text }, bot));
  assert(!isExplicit({ text: 'Тали, привет!', entities: [{ type: 'blockquote', offset: 0, length: 13 }] }, bot));
  const anonymous = normalizeMessage({ chat: { id: -1 }, from: { id: 1 }, sender_chat: { id: -1 }, message_id: 1, date: 100 });
  assert.equal(anonymous.anonymous, true);
  const hidden = normalizeMessage({ chat: { id: -1 }, from: { id: 5 }, message_id: 2, date: 100, text: 'login',
    entities: [{ type: 'text_link', offset: 0, length: 5, url: 'https://example.test/login' }] });
  assert.deepEqual(hidden.urls, ['https://example.test/login']);
});

test('Pi runtime validates catalog limits and requires an explicit supported thinking level', () => {
  assert.equal(createModelRuntime(loadConfig(env)).model.provider, 'openai');
  assert.throws(() => createModelRuntime(loadConfig({ ...env, LLM_MODEL: 'gpt-4-turbo', LLM_MAX_OUTPUT_TOKENS: '8192' })), /catalog model limit/);
  assert.throws(() => createModelRuntime(loadConfig({ ...env, LLM_PROVIDER: 'opencode-go', LLM_MODEL: 'kimi-k3.1-pro' })), /choose one of: low, high, max/);
  const runtime = createModelRuntime(loadConfig({ ...env, LLM_PROVIDER: 'opencode-go', LLM_MODEL: 'kimi-k3.1-pro', LLM_THINKING_LEVEL: 'high' }));
  assert.equal(runtime.model.provider, 'opencode-go');
  const custom = createModelRuntime(loadConfig({ ...env, LLM_BASE_URL: 'http://localhost:8080/v1', LLM_MODEL: 'local' }));
  assert.equal(custom.model.provider, 'custom');
  assert.equal(custom.model.reasoning, false);
  assert.throws(() => createModelRuntime(loadConfig({ ...env, LLM_BASE_URL: 'http://localhost:8080/v1', LLM_MODEL: 'local', LLM_THINKING_LEVEL: 'high' })), /unsupported/);
  const reasoning = createModelRuntime(loadConfig({ ...env, LLM_BASE_URL: 'http://localhost:8080/v1', LLM_MODEL: 'local', LLM_CUSTOM_REASONING: 'true', LLM_THINKING_LEVEL: 'high' }));
  assert.equal(reasoning.model.reasoning, true);
});
