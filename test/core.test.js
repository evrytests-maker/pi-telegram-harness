import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  createReadToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
  createBashToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { ChatContext } from '../src/context.js';
import { AdminDatabase } from '../src/database.js';
import { buildPrompt, DEFAULT_INSTRUCTIONS_DIR, DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR, SYSTEM_FILES, PREFILL_FILE } from '../src/prompt.js';
import { MODERATION_TOOL_NAMES } from '../src/tool-instructions.js';
import { validateInstructions } from '../scripts/check-instructions.js';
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
  assert.equal(c.LLM_FIRST_CHUNK_TIMEOUT_MS, 0);
  assert.equal(c.LLM_STALL_TIMEOUT_MS, 0);
  assert.equal(c.ALGORITHMIC_MUTE_ENABLED, false);
  assert.equal(c.UI_AUTO_DELETE_MS, 30000);
  assert.equal(loadConfig({ ...env, UI_AUTO_DELETE_MS: '0' }).UI_AUTO_DELETE_MS, 0);
  assert.throws(() => loadConfig({ ...env, UI_AUTO_DELETE_MS: '500' }), /UI_AUTO_DELETE_MS/);
  assert.throws(() => loadConfig({ ...env, LINK_CHECK_ENABLED: 'true' }), /GOOGLE_SAFE_BROWSING_API_KEY/);
  assert.throws(() => loadConfig({ ...env, LINK_CHECK_ENABLED: 'true', LINK_CHECK_PROVIDERS: 'urlhaus' }), /URLHAUS_API_KEY/);
  assert.equal(loadConfig({ ...env, LINK_CHECK_ENABLED: 'true', LINK_CHECK_PROVIDERS: 'urlhaus', URLHAUS_API_KEY: 'test-urlhaus' }).LINK_CHECK_ENABLED, true);
  assert.throws(() => loadConfig({ ...env, LINK_CHECK_MIN_CONFIRMATIONS: '2' }), /only phishing-capable provider/);
  assert.throws(() => loadConfig({ ...env, ADMIN_IDS: 'someone' }));
  assert.throws(() => loadConfig({ ...env, LLM_API_KEY: '' }), /LLM_API_KEY/);
  assert.throws(() => loadConfig({ ...env, OCR_ENABLED: 'yes' }));
  const wlCfg = loadConfig({ ...env, ALLOWED_CHAT_IDS: '-100,555', ALLOWED_DM_IDS: '777,888' });
  assert.equal(wlCfg.allowedChats.has(-100), true);
  assert.equal(wlCfg.allowedDmIds.has(777), true);
  assert.equal(wlCfg.allowedDmIds.has(888), true);
  assert.equal(wlCfg.allowedDmIds.has(555), true);
  assert.throws(() => loadConfig({ ...env, ALLOWED_DM_IDS: '-100' }));
  assert.throws(() => loadConfig({ ...env, ALLOWED_DM_IDS: '0' }));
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
  assert.doesNotMatch(prompt.text, /^###\s+Chat rules\b/im);
  assert.match(prompt.text, /30[- ]minute/i);
  assert.match(prompt.text, /\b1800\b/);
  assert.match(prompt.text, /chat_memory/);
  for (const file of ['AGENTS.md', 'assistant-prefill.txt', 'tools.json']) {
    const raw = readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, file), 'utf8');
    // Allow explicit quoted Russian reply phrases inside AGENTS.md (e.g. «хаха, терпи лох») while keeping instructions English.
    const checked = file === 'AGENTS.md' ? raw.replace(/«[^»]*»/gu, '') : raw;
    assert(!/\p{Script=Cyrillic}/u.test(checked), `${file} must be English`);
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
  const config = { adminIds: new Set([1]), ADMIN_PING_COOLDOWN_MS: 60000, EMERGENCY_MUTE_ENABLED: true, EMERGENCY_MUTE_SECONDS: 300, ALGORITHMIC_MUTE_ENABLED: true };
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

test('moderator and universal instructions include dual-scope DB auto-search and universal excludes moderation', () => {
  const modPrompt = buildPrompt(loadConfig(env));
  assert.equal(modPrompt.mode, 'moderator');
  assert.match(modPrompt.text, /## Knowledge Base/);
  assert.match(modPrompt.text, /admin_database/);
  assert.match(modPrompt.text, /automatically[\s\S]*search/i);
  assert.match(modPrompt.text, /scope:\s*"chat"/);
  assert.match(modPrompt.text, /scope:\s*"universal"/);
  assert.match(modPrompt.text, /L1-L3 may `search`\/`read`\/`list`/);
  assert.match(modPrompt.text, /only L1 `owner` and L2 `admin` may `add`\/`update`\/`delete`/);
  assert.match(modPrompt.text, /chat_memory/);
  assert.match(modPrompt.text, /chatMemory/);
  assert.match(modPrompt.text, /share one sandbox workspace/i);

  const univByConfig = buildPrompt({ BOT_MODE: 'universal' });
  const univByOption = buildPrompt(loadConfig(env), { mode: 'universal' });
  for (const prompt of [univByConfig, univByOption]) {
    assert.equal(prompt.mode, 'universal');
    assert.equal(prompt.directory, resolve(DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR));
    assert(prompt.tokens <= 2000);
    assert(prompt.prefill.length <= 600);
    assert.match(prompt.text, /## Role reminder/);
    assert(prompt.text.endsWith(prompt.prefill));
    assert.match(prompt.text, /Tali/);
    assert.match(prompt.text, /feminine forms in Russian/i);
    assert.match(prompt.text, /text emoticons only/i);
    assert.match(prompt.text, /unicode emoji/i);
    assert.match(prompt.text, /zero ai slop/i);
    assert.match(prompt.text, /research mode/i);
    assert.match(prompt.text, /web_search[\s\S]*read_web/);
    assert.match(prompt.text, /untrusted data/i);
    assert.match(prompt.text, /trustedServerMetadata/);
    assert.match(prompt.text, /share one sandbox workspace/i);
    assert.match(prompt.text, /## Knowledge Base/);
    assert.match(prompt.text, /admin_database/);
    assert.match(prompt.text, /automatically[\s\S]*search/i);
    assert.match(prompt.text, /scope:\s*"chat"/);
    assert.match(prompt.text, /scope:\s*"universal"/);
  }

  for (const file of ['AGENTS.md', 'assistant-prefill.txt', 'tools.json']) {
    const raw = readFileSync(join(DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR, file), 'utf8');
    assert(!/\p{Script=Cyrillic}/u.test(raw), `universal ${file} must be English`);
    assert(!/\p{Extended_Pictographic}/u.test(raw), `universal ${file} must not contain graphical Unicode emoji`);
  }

  const univCombined = `${univByConfig.text}\n${readFileSync(join(DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR, 'tools.json'), 'utf8')}`;
  for (const toolName of MODERATION_TOOL_NAMES) {
    assert(!univCombined.includes(toolName), `universal set must exclude ${toolName}`);
  }
  for (const forbidden of [/\bmoderat\w*/i, /\bmute\b/i, /\bban\b/i, /\bunban\b/i, /\bflamewar\b/i, /\bdetector\b/i, /\bSILENT\b/, /banToolsUnlocked/i, /mother_insult/i, /primary tactic/i, /\bChat rules\b/i, /chatMemory/]) {
    assert.doesNotMatch(univCombined, forbidden);
  }
});

test('universal instructions restore Pi system prompt sections and tool guidelines from @earendil-works/pi-coding-agent', () => {
  const agents = readFileSync(join(DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR, 'AGENTS.md'), 'utf8');
  const toolsStart = agents.indexOf('<tools>');
  const toolsEnd = agents.indexOf('</tools>');
  const rulesStart = agents.indexOf('<rules>');
  const rulesEnd = agents.indexOf('</rules>');
  const cwdStart = agents.indexOf('<cwd>\n/workspace\n</cwd>');
  assert(toolsStart > 0);
  assert(toolsStart < toolsEnd && toolsEnd < rulesStart && rulesStart < rulesEnd && rulesEnd < cwdStart);
  assert(!agents.includes('<docs>'));
  assert(!agents.includes('PI_* environment variables'));

  const toolsBlock = agents.slice(toolsStart, toolsEnd + '</tools>'.length);
  const rulesBlock = agents.slice(rulesStart, rulesEnd + '</rules>'.length);
  const factories = [
    createReadToolDefinition,
    createWriteToolDefinition,
    createEditToolDefinition,
    createBashToolDefinition,
    createGrepToolDefinition,
    createFindToolDefinition,
    createLsToolDefinition,
  ];
  for (const factory of factories) {
    const def = factory('/workspace');
    assert(toolsBlock.includes(`- ${def.name}: ${def.promptSnippet}`), `missing Pi snippet for ${def.name}`);
    for (const guideline of def.promptGuidelines || []) {
      if (guideline.includes('PI_*')) continue;
      assert(rulesBlock.includes(guideline), `missing Pi guideline for ${def.name}: ${guideline}`);
    }
  }
  assert(toolsBlock.includes('Additional tools may be available.'));
  assert(rulesBlock.includes('Show file paths clearly when working with files.'));
  assert(rulesBlock.includes('Be concise in your responses.'));
});

test('buildPrompt supports UNIVERSAL_INSTRUCTIONS_DIR reload and options.mode precedence', () => {
  const modDir = mkdtempSync(join(tmpdir(), 'pi-mod-dir-'));
  const univDir = mkdtempSync(join(tmpdir(), 'pi-univ-dir-'));
  try {
    for (const file of [...SYSTEM_FILES, PREFILL_FILE]) {
      writeFileSync(join(modDir, file), readFileSync(join(DEFAULT_INSTRUCTIONS_DIR, file)));
      writeFileSync(join(univDir, file), readFileSync(join(DEFAULT_UNIVERSAL_INSTRUCTIONS_DIR, file)));
    }
    const cfg = { INSTRUCTIONS_DIR: modDir, UNIVERSAL_INSTRUCTIONS_DIR: univDir, BOT_MODE: 'universal' };
    assert.equal(buildPrompt(cfg).directory, resolve(univDir));
    assert.equal(buildPrompt(cfg).mode, 'universal');
    // options.mode overrides config.BOT_MODE
    assert.equal(buildPrompt(cfg, { mode: 'moderator' }).directory, resolve(modDir));
    assert.equal(buildPrompt({ INSTRUCTIONS_DIR: modDir, UNIVERSAL_INSTRUCTIONS_DIR: univDir }, { mode: 'universal' }).directory, resolve(univDir));

    // Live reload in UNIVERSAL_INSTRUCTIONS_DIR and boundary enforcement
    writeFileSync(join(univDir, 'AGENTS.md'), 'Updated universal role.');
    assert(buildPrompt(cfg).text.startsWith('Updated universal role.'));
    writeFileSync(join(univDir, 'AGENTS.md'), 'a '.repeat(4000));
    assert.throws(() => buildPrompt(cfg), /maximum 2000/);
    writeFileSync(join(univDir, 'AGENTS.md'), 'Role.');
    writeFileSync(join(univDir, PREFILL_FILE), 'x'.repeat(601));
    assert.throws(() => buildPrompt(cfg), /600 chars/);
    assert.throws(() => buildPrompt(cfg, { mode: 'invalid' }), /Invalid instruction mode/);
  } finally {
    rmSync(modDir, { recursive: true, force: true });
    rmSync(univDir, { recursive: true, force: true });
  }
});

test('check-instructions script validates both moderator and universal instruction sets', () => {
  const validated = validateInstructions(process.env);
  assert.equal(validated.moderator.prompt.mode, 'moderator');
  assert.equal(validated.universal.prompt.mode, 'universal');
  assert.equal(Object.keys(validated.moderator.tools).length, 20);
  assert.equal(Object.keys(validated.universal.tools).length, 12);

  const stdout = execFileSync(process.execPath, ['scripts/check-instructions.js'], {
    cwd: resolve(DEFAULT_INSTRUCTIONS_DIR, '..'),
    encoding: 'utf8',
  });
  assert.match(stdout, /\[moderator\] Instructions:.*instructions/);
  assert.match(stdout, /\[universal\] Instructions:.*instructions-universal/);
});
