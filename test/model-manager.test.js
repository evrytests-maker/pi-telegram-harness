import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { DEFAULT_SESSION_SETTINGS, PiModelManager } from '../src/model-manager.js';

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
  ADMIN_IDS: '10', OWNER_IDS: '20', ALLOWED_CHAT_IDS: '-1',
  LLM_API_KEY: 'env-key', LLM_BASE_URL: 'https://env.example/v1', LLM_MODEL: 'env-model',
  WORKER_TOKEN: 'x'.repeat(64),
};

test('PiModelManager minimalist UI switches/edits models & effort without provider registration via bot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-mgr-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(config);

    // Falls back to .env model initially
    assert.equal(mgr.getActive().model.id, 'env-model');

    // Models/providers are configured in models.json (not registered via bot UI)
    await mgr.upsertModel('openrouter', 'deepseek-r1', { baseUrl: 'https://openrouter.ai/api/v1/chat/completions', apiKey: 'sk-or-1' });
    await mgr.upsertModel('proxy2', 'gpt-5-mini', { baseUrl: 'https://proxy2.test/v1/', apiKey: 'sk-p2', reasoning: true, contextWindow: 128000, maxTokens: 4096 });

    const providers = await mgr.listProviders();
    assert(providers.some((p) => p.id === 'openrouter' && p.baseUrl === 'https://openrouter.ai/api/v1'));
    assert(providers.some((p) => p.id === 'proxy2' && p.baseUrl === 'https://proxy2.test/v1'));

    // Minimalist Home screen: compact text & <= 3 button rows, no provider-add / URL / key buttons
    const home = await mgr.renderHome();
    assert(home.text.includes('⚙ Тали · L1'));
    assert(home.reply_markup.inline_keyboard.length <= 3);
    const homeButtons = home.reply_markup.inline_keyboard.flat().map((b) => b.text);
    assert(!homeButtons.some((t) => /добавить модель|ключ|url|удалить/i.test(t)));
    assert(homeButtons.includes('🤖 Модели'));
    assert(homeButtons.includes('🧠 Контекст'));
    assert(homeButtons.includes('🛡 Доступ'));
    assert(homeButtons.includes('✖'));

    // Open Models screen -> 1-tap switch only (NO ✏ edit / add buttons; models managed on server)
    const modelsBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text === '🤖 Модели');
    const modelsRes = await mgr.handleCallback(modelsBtn.callback_data.slice(4), -1, 20);
    const modelButtons = modelsRes.view.reply_markup.inline_keyboard.flat();
    assert(!modelButtons.some((b) => b.text === '✏' || /добавить|удалить/i.test(b.text)), 'Models screen must be read-only (no add/edit buttons)');
    const pickBtn = modelButtons.find((b) => b.text.includes('proxy2/gpt-5-mini'));
    assert(pickBtn, 'Expected proxy2/gpt-5-mini on Models screen');
    await mgr.handleCallback(pickBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.getActive().model.provider, 'proxy2');
    assert.equal(mgr.getActive().model.id, 'gpt-5-mini');
    assert.equal(mgr.getActive().isPiManaged, true);

    // 1-tap effort switch on Home screen
    const homeAfterSwitch = await mgr.renderHome();
    const highBtn = homeAfterSwitch.reply_markup.inline_keyboard.flat().find((b) => b.text === 'high');
    assert(highBtn, 'Expected inline effort buttons right on Home screen');
    await mgr.handleCallback(highBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.getActive().thinkingLevel, 'high');

    // Forged model edit/add callbacks fail closed
    for (const op of ['edit_m', 'use_edit', 'enable_effort', 'toggle_r', 'cycle_m_api']) {
      const tok = mgr._tok({ op, p: 'proxy2', m: 'gpt-5-mini', page: 0 }).slice(4);
      await assert.rejects(() => mgr.handleCallback(tok, -1, 20), /отключено/i);
    }
    for (const field of ['m_ctx', 'm_max', 'm_name', 'add_model', 'add_to_prov']) {
      const tok = mgr._tok({ op: 'ask', field, p: 'proxy2', m: 'gpt-5-mini' }).slice(4);
      await assert.rejects(() => mgr.handleCallback(tok, -1, 20), /отключено/i);
    }

    // Reload from disk in a fresh manager instance preserves selected model & thinking level
    const reloaded = await PiModelManager.create(config);
    assert.equal(reloaded.getActive().model.provider, 'proxy2');
    assert.equal(reloaded.getActive().model.id, 'gpt-5-mini');
    assert.equal(reloaded.getActive().thinkingLevel, 'high');

    // Close button clears pending input and returns close=true
    const closeBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text === '✖');
    const closeRes = await mgr.handleCallback(closeBtn.callback_data.slice(4), -1, 20);
    assert.equal(closeRes.close, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager inherits .env API key for matching models.json provider baseUrl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-envkey-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir, LLM_BASE_URL: 'https://api.vilao.ai/v1', LLM_MODEL: 'gpt-4.1-mini', LLM_API_KEY: 'sk-vilao-env' });
    const mgr = await PiModelManager.create(config);
    await mgr.writeModelsJson({
      providers: {
        vilao: {
          baseUrl: 'https://api.vilao.ai/v1',
          api: 'openai-completions',
          models: [{ id: 'gpt-4.1-mini', name: 'gpt-4.1-mini', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 }],
        },
      },
    });
    const providers = await mgr.listProviders();
    const vilao = providers.find((p) => p.id === 'vilao');
    assert(vilao);
    assert.equal(vilao.hasApiKey, true);
    assert.equal(providers.some((p) => p.id === 'custom'), false);
    assert.equal(mgr.getActive().model.provider, 'vilao');
    assert.equal(mgr.getActive().model.id, 'gpt-4.1-mini');
    assert.equal(mgr.getActive().isPiManaged, true);
    assert(mgr.getSupportedThinkingLevelsForActive().includes('high'));

    // Also matches anthropic-messages provider without /v1 suffix against .env /v1 URL (no ghost custom provider)
    await mgr.writeModelsJson({
      providers: {
        sekret: {
          baseUrl: 'https://api.vilao.ai',
          api: 'anthropic-messages',
          models: [{ id: 'gpt-4.1-mini', name: 'gpt-4.1-mini', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 }],
        },
      },
    });
    const providersAnthropic = await mgr.listProviders();
    assert.equal(providersAnthropic.some((p) => p.id === 'custom'), false);
    assert.equal(mgr.getActive().model.provider, 'sekret');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager loads default and config-overridden session settings and persists 0o600 updates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-session-settings-'));
  try {
    const baseCfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgrDefault = await PiModelManager.create(baseCfg);
    assert.deepEqual(mgrDefault.getSessionSettings(), DEFAULT_SESSION_SETTINGS);

    // Config overrides (including clamping compactKeepTurns <= maxTurns)
    const overrideCfg = {
      ...baseCfg,
      SESSION_MAX_CONTEXT_TOKENS: 16000,
      SESSION_MAX_TURNS: 3,
      SESSION_AUTO_COMPACT: false,
      SESSION_COMPACT_THRESHOLD_PCT: 75,
      SESSION_COMPACT_KEEP_TURNS: 8,
      SESSION_COMPACT_MODE: 'trim',
      SESSION_IDLE_RESET_MIN: 60,
    };
    const mgrOverride = await PiModelManager.create(overrideCfg);
    assert.deepEqual(mgrOverride.getSessionSettings(), {
      maxContextTokens: 16000,
      maxTurns: 3,
      autoCompactEnabled: false,
      compactThresholdPct: 75,
      compactKeepTurns: 3,
      compactMode: 'trim',
      idleResetMinutes: 60,
    });

    // Strict validation errors (Russian)
    assert.throws(() => mgrOverride.updateSessionSettings({ maxContextTokens: 1000 }), /2000.*500000/);
    assert.throws(() => mgrOverride.updateSessionSettings({ maxContextTokens: 12000.5 }), /maxContextTokens/);
    assert.throws(() => mgrOverride.updateSessionSettings({ maxTurns: 1 }), /2 до 100/);
    assert.throws(() => mgrOverride.updateSessionSettings({ maxTurns: 101 }), /2 до 100/);
    assert.throws(() => mgrOverride.updateSessionSettings({ autoCompactEnabled: 'yes' }), /boolean|true|false/i);
    assert.throws(() => mgrOverride.updateSessionSettings({ compactThresholdPct: 45 }), /50 до 95/);
    assert.throws(() => mgrOverride.updateSessionSettings({ compactKeepTurns: 0 }), /1 до 30/);
    assert.throws(() => mgrOverride.updateSessionSettings({ compactMode: 'invalid' }), /llm.*trim/);
    assert.throws(() => mgrOverride.updateSessionSettings({ idleResetMinutes: 2000 }), /0 до 1440/);

    // Persist update with 0o600 mode and clamp compactKeepTurns <= maxTurns
    const updated = mgrOverride.updateSessionSettings({
      maxContextTokens: 32000,
      maxTurns: 10,
      compactKeepTurns: 15,
      autoCompactEnabled: true,
      compactMode: 'llm',
    });
    assert.equal(updated.compactKeepTurns, 10);
    const settingsFile = join(dir, 'session-settings.json');
    assert.equal(statSync(settingsFile).mode & 0o777, 0o600);
    const onDisk = JSON.parse(readFileSync(settingsFile, 'utf8'));
    assert.equal(onDisk.maxContextTokens, 32000);
    assert.equal(onDisk.compactKeepTurns, 10);

    // Reload in a fresh PiModelManager instance
    const reloaded = await PiModelManager.create(overrideCfg);
    assert.deepEqual(reloaded.getSessionSettings(), updated);

    // refresh() reloads external disk changes and safely ignores legacy stripOldToolResults field
    writeFileSync(settingsFile, JSON.stringify({ ...updated, idleResetMinutes: 120, stripOldToolResults: false }), { mode: 0o600 });
    await reloaded.refresh();
    assert.equal(reloaded.getSessionSettings().idleResetMinutes, 120);
    assert.equal('stripOldToolResults' in reloaded.getSessionSettings(), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager minimalist context menu UI, inline toggles/cycles, pending input, and session hooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-session-ui-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(config);

    // Home view shows compact session summary and context menu button
    const home = await mgr.renderHome();
    assert(home.text.includes('🧠 48k/24х · компакт: 80% llm'));
    const ctxBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text === '🧠 Контекст');
    assert(ctxBtn, 'Expected context menu button on /models home screen');

    // Backwards compatibility: handleCallback without hooks
    const openNoHooks = await mgr.handleCallback(ctxBtn.callback_data.slice(4), -1, 20);
    assert(openNoHooks.view.text.includes('🧠 Контекст'));
    assert(openNoHooks.view.text.includes('Лимит: 48k'));
    assert(!openNoHooks.view.text.includes('Чат:'));

    // With live stats and hooks
    let stats = { turns: 9, estimatedTokens: 9500, maxContextTokens: 12000, compactions: 1, hasSummary: true };
    let compactCalls = 0;
    let resetCalls = 0;
    const hooks = {
      getSessionStats: () => stats,
      compactSession: async () => {
        compactCalls++;
        if (stats.turns > 4) {
          stats = { turns: 4, estimatedTokens: 2100, maxContextTokens: 12000, compactions: 2, hasSummary: true };
          return { compacted: true, beforeTokens: 9500, afterTokens: 2100, beforeTurns: 9, afterTurns: 4, mode: 'llm' };
        }
        return { compacted: false, beforeTokens: 2100, afterTokens: 2100, beforeTurns: 4, afterTurns: 4, mode: 'llm' };
      },
      resetSession: () => {
        resetCalls++;
        stats = { turns: 0, estimatedTokens: 0, maxContextTokens: 12000, compactions: 0, hasSummary: false };
        return true;
      },
    };

    const menuWithStats = mgr.renderContextMenu(stats);
    assert(menuWithStats.text.includes('Чат: 9х · ~9500/12000 · сжатий 1 · память'));

    const clickBtn = async (view, matchFn) => {
      const btn = view.reply_markup.inline_keyboard.flat().find(matchFn);
      assert(btn, 'Expected matching inline button');
      return mgr.handleCallback(btn.callback_data.slice(4), -1, 20, hooks);
    };

    // Toggle autoCompactEnabled and compactMode
    let res = await clickBtn(menuWithStats, (b) => b.text.startsWith('Компакт:'));
    assert.equal(mgr.getSessionSettings().autoCompactEnabled, false);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Режим:'));
    assert.equal(mgr.getSessionSettings().compactMode, 'trim');

    // Cycle token limit (48k -> 64k -> 128k -> авто)
    res = await clickBtn(res.view, (b) => b.text.startsWith('Лимит:'));
    assert.equal(mgr.getSessionSettings().maxContextTokens, 64000);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Лимит:'));
    assert.equal(mgr.getSessionSettings().maxContextTokens, 128000);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Лимит:'));
    assert.equal(mgr.getSessionSettings().maxContextTokens, 0);
    assert(res.view.text.includes('Лимит: авто'));

    // Cycle buttons: maxTurns, threshold, keepTurns, idleReset
    res = await clickBtn(res.view, (b) => b.text.startsWith('Ходы:'));
    assert.equal(mgr.getSessionSettings().maxTurns, 36);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Порог:'));
    assert.equal(mgr.getSessionSettings().compactThresholdPct, 85);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Ост.:'));
    assert.equal(mgr.getSessionSettings().compactKeepTurns, 8);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Простой:'));
    assert.equal(mgr.getSessionSettings().idleResetMinutes, 120);

    // Custom numeric input via ✏ Лимит + consumePendingInput (with validation errors)
    res = await clickBtn(res.view, (b) => b.text === '✏ Лимит');
    assert.equal(mgr.hasPendingInput(-1, 20), true);
    await assert.rejects(() => mgr.consumePendingInput(-1, 20, '500', hooks), /2000.*500000/);
    await assert.rejects(() => mgr.consumePendingInput(-1, 20, '12.5', hooks), /maxContextTokens/);
    const tokCustom = await mgr.consumePendingInput(-1, 20, '16k');
    assert.equal(mgr.getSessionSettings().maxContextTokens, 16000);
    assert(tokCustom.view.text.includes('Лимит: 16k'));

    // Cancel input from context menu returns to context menu
    const askCancel = await clickBtn(tokCustom.view, (b) => b.text === '✏ Лимит');
    const cancelled = await clickBtn(askCancel.view, (b) => b.text === 'Отмена');
    assert.equal(mgr.hasPendingInput(-1, 20), false);
    assert(cancelled.view.text.includes('🧠 Контекст'));

    // Compact now (first compacts, second reports nothing to compact)
    res = await clickBtn(cancelled.view, (b) => b.text === 'Сжать');
    assert.equal(compactCalls, 1);
    assert.equal(res.toast, 'Сжато: 9500 -> 2100 ток');
    assert(res.view.text.includes('Чат: 4х · ~2100/12000 · сжатий 2'));

    res = await clickBtn(res.view, (b) => b.text === 'Сжать');
    assert.equal(compactCalls, 2);
    assert.equal(res.toast, 'Сжимать пока нечего');

    // Reset session requires confirmation screen (ctx_reset_confirm -> Да, сбросить / Отмена)
    res = await clickBtn(res.view, (b) => b.text === 'Сбросить');
    assert.equal(resetCalls, 0, 'Clicking Сбросить must open confirmation without resetting immediately');
    assert(res.view.text.includes('Сбросить сессию'));
    // Cancel returns to context menu without resetting
    res = await clickBtn(res.view, (b) => b.text === 'Отмена');
    assert.equal(resetCalls, 0);
    assert(res.view.text.includes('🧠 Контекст'));
    // Confirm performs the reset
    res = await clickBtn(res.view, (b) => b.text === 'Сбросить');
    res = await clickBtn(res.view, (b) => b.text === 'Да, сбросить');
    assert.equal(resetCalls, 1);
    assert.equal(res.toast, 'Сессия сброшена');
    assert(res.view.text.includes('Чат: 0х · ~0/12000 · сжатий 0'));

    // Back to home
    res = await clickBtn(res.view, (b) => b.text === '← Назад');
    assert(res.view.text.includes('⚙ Тали · L1'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager disables provider registration/editing via bot, manages dynamic access IDs with persistence, and serializes writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-access-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(config);

    // Disallowed model/provider-registration & deletion operations fail closed even if forged
    for (const field of ['add_model', 'add_to_prov', 'prov_url', 'prov_key', 'm_ctx', 'm_max', 'm_name']) {
      const tok = mgr._tok({ op: 'ask', field, p: 'p1' }).slice(4);
      await assert.rejects(() => mgr.handleCallback(tok, 20, 20), /отключено/i);
    }
    for (const op of ['del_p', 'del_m', 'cycle_prov_api', 'prov']) {
      const tok = mgr._tok({ op, p: 'p1', m: 'm1' }).slice(4);
      await assert.rejects(() => mgr.handleCallback(tok, 20, 20), /недоступно/i);
    }

    // Access management UI flow: Home -> Доступ -> + ID -> pick L2 -> submit ID
    const home = await mgr.renderHome();
    const accessBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text === '🛡 Доступ');
    const accessView = await mgr.handleCallback(accessBtn.callback_data.slice(4), 20, 20);
    assert(accessView.view.text.includes('.env: L1:1 · L2:1 · L3: все'));

    const addIdBtn = accessView.view.reply_markup.inline_keyboard.flat().find((b) => b.text === '+ ID');
    const pickView = await mgr.handleCallback(addIdBtn.callback_data.slice(4), 20, 20);
    const l2Btn = pickView.view.reply_markup.inline_keyboard.flat().find((b) => b.text === 'L2 Админ');
    await mgr.handleCallback(l2Btn.callback_data.slice(4), 20, 20, { promptMessageId: 777 });
    assert.equal(mgr.hasPendingInput(20, 20), true);

    // Invalid ID rejected while keeping pending input active
    await assert.rejects(() => mgr.consumePendingInput(20, 20, 'not-an-id'), /Некорректный ID/);
    assert.equal(mgr.hasPendingInput(20, 20), true);

    // Register both positive user ID and negative channel ID at L2
    const addedL2 = await mgr.consumePendingInput(20, 20, '555, -100123456');
    assert.equal(addedL2.promptMessageId, 777);
    assert.equal(config.adminIds.has(555), true);
    assert.equal(config.staffIds.has(555), true);
    assert.equal(config.adminSenderChatIds.has(-100123456), true);
    assert.equal(config.staffIds.has(-100123456), true);

    // Negative channel ID rejected for L1; add 777 at L2 then promote to L1 via edit screen
    const l1Tok = mgr._tok({ op: 'ask', field: 'add_access', level: 1 }).slice(4);
    await mgr.handleCallback(l1Tok, 20, 20);
    await assert.rejects(() => mgr.consumePendingInput(20, 20, '-100999'), /User ID \(> 0\)/);
    const l2Tok = mgr._tok({ op: 'ask', field: 'add_access', level: 2 }).slice(4);
    await mgr.handleCallback(l2Tok, 20, 20);
    await mgr.consumePendingInput(20, 20, '777');
    assert.equal(config.adminIds.has(777), true);

    // Promote 777 to L1 via edit screen
    const editBtn = mgr.renderAccessMenu(0).reply_markup.inline_keyboard.flat().find((b) => b.text === 'L2 · 777');
    assert(editBtn);
    const editRes = await mgr.handleCallback(editBtn.callback_data.slice(4), 20, 20);
    const setL1Btn = editRes.view.reply_markup.inline_keyboard.flat().find((b) => b.text === 'L1');
    const promoted = await mgr.handleCallback(setL1Btn.callback_data.slice(4), 20, 20);
    assert.equal(config.ownerIds.has(777), true);
    assert.equal(config.staffIds.has(777), true);

    // Dynamic L1 cannot demote or remove itself through UI
    const selfDelTok = mgr._tok({ op: 'access_del', id: 777, page: 0 }).slice(4);
    await assert.rejects(() => mgr.handleCallback(selfDelTok, 20, 777), /собственный доступ/);

    // Persisted to access-ids.json (0o600) and reloaded on startup
    const accessFile = join(dir, 'access-ids.json');
    assert.equal(statSync(accessFile).mode & 0o777, 0o600);
    const freshCfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const reloaded = await PiModelManager.create(freshCfg);
    assert.equal(freshCfg.ownerIds.has(777), true);
    assert.equal(freshCfg.adminIds.has(555), true);
    assert.equal(freshCfg.adminSenderChatIds.has(-100123456), true);

    // Remove dynamic entry via UI -> immediately removed from config Sets
    const delBtn = promoted.view.reply_markup.inline_keyboard.flat().find((b) => b.text === '🗑 Снять');
    await mgr.handleCallback(delBtn.callback_data.slice(4), 20, 20);
    assert.equal(config.ownerIds.has(777), false);

    // Base .env owner cannot be removed via bot
    assert.throws(() => reloaded.removeAccessEntry(20), /\.env/);

    // Concurrent writes to models.json serialize without losing updates
    await mgr.upsertModel('p1', 'm1', { baseUrl: 'https://p1.example/v1', apiKey: 'sk-1' });
    await Promise.all([
      mgr.upsertModel('p1', 'm2'),
      mgr.syncDiscoveredModels({ p1: [{ id: 'm3', name: 'M3' }] }),
    ]);
    const ids = mgr.listModels('p1').map((m) => m.id).sort();
    assert.deepEqual(ids, ['m1', 'm2', 'm3']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager protects built-in catalog models (C1), verifies auth (C5), parses JSONC & refuses silent wipe (C6), scopes tokens/pendingInputs, and sanitizes m_name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-hardening-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const warnings = [];
    const mgr = await PiModelManager.create(config, {
      logger: { warn: (...args) => warnings.push(args) },
    });

    // C1: syncDiscoveredModels skips built-in Pi catalog models and upsertModel refuses to overwrite them
    await mgr.upsertProvider('kimi-coding', { baseUrl: 'https://api.kimi.com/coding/v1', api: 'openai-completions', apiKey: 'sk-kimi-1' });
    const syncRes = await mgr.syncDiscoveredModels({
      'kimi-coding': [
        { id: 'k3.1-pro', name: 'Overwritten', maxTokens: 16384 },
        { id: 'brand-new-kimi-model', name: 'Brand New', reasoning: true, maxTokens: 131072 },
      ],
    });
    assert.deepEqual(syncRes.added, [{ provider: 'kimi-coding', id: 'brand-new-kimi-model' }]);
    const rawDisk = mgr.readModelsJson();
    assert.equal(rawDisk.providers['kimi-coding'].models.some((m) => m.id === 'k3.1-pro'), false, 'Built-in k3.1-pro must NEVER be written into models[]');
    const builtinKimi = mgr.runtime.getModel('kimi-coding', 'k3.1-pro');
    assert.equal(builtinKimi.maxTokens, getBuiltinModel('kimi-coding','k3.1-pro').maxTokens, 'Built-in catalog maxTokens & compat must stay intact');
    assert(builtinKimi.cost && builtinKimi.cost.input > 0, 'Built-in catalog cost must stay intact');
    await assert.rejects(() => mgr.upsertModel('kimi-coding', 'k3.1-pro', { name: 'Hacked' }), /встроенный каталог/i);

    // C5: selectModel rejects provider without configured auth, and getActive falls back cleanly if default loses auth
    await assert.rejects(() => mgr.selectModel('anthropic', 'claude-opus-4-7'), /авторизация/i);
    await mgr.upsertModel('unsetenvprov', 'm-env', {
      baseUrl: 'https://unset.example/v1',
      apiKey: '$DEFINITELY_UNSET_ENV_KEY_XYZ',
    });
    const provs = await mgr.listProviders();
    assert.equal(provs.find((p) => p.id === 'unsetenvprov').hasApiKey, false, 'Unset $ENV_VAR must NOT report hasApiKey: true');
    await assert.rejects(() => mgr.selectModel('unsetenvprov', 'm-env'), /авторизация/i);

    // C13.2: getEmergencyActive scans getAvailableSnapshot() and includes thinkingBudgets
    const settingsPath = join(dir, 'settings.json');
    await mgr.selectModel('kimi-coding', 'k3.1-pro');
    const savedSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    savedSettings.thinkingBudgets = { low: 2048, high: 16384 };
    writeFileSync(settingsPath, `${JSON.stringify(savedSettings, null, 2)}\n`, { mode: 0o600 });
    await mgr.refresh();
    mgr.config.EMERGENCY_LLM_PROVIDER = '';
    mgr.config.EMERGENCY_LLM_MODEL = 'k3.1-pro';
    const emg = mgr.getEmergencyActive();
    assert.equal(emg.isEmergencyModel, true);
    assert.equal(emg.model.id, 'k3.1-pro');
    assert.deepEqual(emg.thinkingBudgets, { low: 2048, high: 16384 });
    await mgr.settleCredentialWrites();

    // C6: JSONC with UTF-8 BOM, // comments (keeping https:// URLs intact), /* */ block comments, and trailing commas
    const modelsPath = join(dir, 'models.json');
    writeFileSync(
      modelsPath,
      `\uFEFF// Leading comment\n{\n  /* block comment */\n  "providers": {\n    "jsoncp": {\n      "baseUrl": "https://jsonc.example/v1",\n      "api": "openai-completions",\n      "apiKey": "sk-jsonc",\n      "models": [\n        { "id": "j1", "name": "J1", "reasoning": false, "input": ["text"], "contextWindow": 32768, "maxTokens": 4096, },\n      ],\n    },\n  },\n}\n`,
      { mode: 0o600 },
    );
    const parsedJsonc = mgr.readModelsJson();
    assert.equal(parsedJsonc.providers.jsoncp.baseUrl, 'https://jsonc.example/v1');
    assert.equal(parsedJsonc.providers.jsoncp.models[0].id, 'j1');

    // Malformed non-empty models.json must THROW instead of silently returning { providers: {} } and wiping file!
    const brokenContent = '{ "providers": { "broken": ';
    writeFileSync(modelsPath, brokenContent, { mode: 0o600 });
    assert.throws(() => mgr.readModelsJson(), /Failed to parse models\.json/);
    await assert.rejects(() => mgr.upsertProvider('other', { baseUrl: 'https://other.example/v1' }), /Failed to parse models\.json/);
    assert.equal(readFileSync(modelsPath, 'utf8'), brokenContent, 'Broken models.json must NOT be silently wiped');

    // Restore valid models.json for UX token / pendingInputs / m_name tests
    writeFileSync(modelsPath, JSON.stringify({
      providers: {
        uxp: {
          baseUrl: 'https://ux.example/v1',
          api: 'openai-completions',
          apiKey: 'sk-ux',
          models: [{ id: 'u1', name: 'U1', reasoning: true, input: ['text', 'image'], contextWindow: 128000, maxTokens: 16384 }],
        },
      },
    }), { mode: 0o600 });
    await mgr.refresh();

    // Token entropy is 16 hex chars and bound tokens reject cross-user / cross-chat replay
    const scopedHome = await mgr.renderHome({ chatId: -10, userId: 20 });
    const btn = scopedHome.reply_markup.inline_keyboard.flat().find((b) => b.text === '🤖 Модели');
    assert.match(btn.callback_data, /^mdl:[a-f0-9]{16}$/);
    const tokId = btn.callback_data.slice(4);
    await assert.rejects(() => mgr.handleCallback(tokId, -10, 999), /устарела/i);
    await assert.rejects(() => mgr.handleCallback(tokId, -999, 20), /устарела/i);
    const okRes = await mgr.handleCallback(tokId, -10, 20);
    assert(okRes.view.text.includes('Модели'));

    // pendingInputs topic isolation, setPendingPromptMessage, and clearPendingInputsForMessage (via /context ✏ Лимит)
    const ctxView = mgr.renderContextMenu(null, { chatId: -10, userId: 20 });
    const limitBtn = ctxView.reply_markup.inline_keyboard.flat().find((b) => b.text === '✏ Лимит');
    await mgr.handleCallback(limitBtn.callback_data.slice(4), -10, 20, { threadId: 7 });
    assert.equal(mgr.hasPendingInput(-10, 20, 7), true);
    assert.equal(mgr.hasPendingInput(-10, 20, 0), false);
    assert.equal(mgr.setPendingPromptMessage(-10, 20, 7, 4242), true);
    const updatedCtx = await mgr.consumePendingInput(-10, 20, '64k', { threadId: 7 });
    assert.equal(updatedCtx.promptMessageId, 4242);
    assert.equal(mgr.getSessionSettings().maxContextTokens, 64000);

    // clearPendingInputsForMessage clears any owner's pending input bound to that prompt message
    await mgr.handleCallback(limitBtn.callback_data.slice(4), -10, 20, { threadId: 9, promptMessageId: 5555 });
    assert.equal(mgr.hasPendingInput(-10, 20, 9), true);
    assert.equal(mgr.clearPendingInputsForMessage(-10, 5555), 1);
    assert.equal(mgr.hasPendingInput(-10, 20, 9), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager persists UI callback tokens across restarts with 7-day sliding TTL and isolates universal mode tokens', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-tokens-'));
  try {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const modCfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir, BOT_MODE: 'moderator' });
    const uniCfg = loadConfig({
      ...baseEnv,
      PI_AGENT_DIR: dir,
      BOT_MODE: 'universal',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_secret_token_value_12345',
    });

    const mgr1 = await PiModelManager.create(modCfg, { now });
    const home = await mgr1.renderHome({ chatId: -10, userId: 20 });
    const modelsBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text === '🤖 Модели');
    const tokId = modelsBtn.callback_data.slice(4);
    mgr1.flushTokens();

    const tokensFile = join(dir, 'ui-tokens.json');
    assert.equal(statSync(tokensFile).mode & 0o777, 0o600);

    // Universal bot stores its tokens separately and cannot replay moderator tokens
    const uniMgr = await PiModelManager.create(uniCfg, { now });
    await assert.rejects(() => uniMgr.handleCallback(tokId, -10, 20), /устарела/i);
    const uniHome = await uniMgr.renderHome({ chatId: -10, userId: 20 });
    const uniTokId = uniHome.reply_markup.inline_keyboard.flat().find((b) => b.text === '🤖 Модели').callback_data.slice(4);
    uniMgr.flushTokens();
    assert.equal(statSync(join(dir, 'ui-tokens-universal.json')).mode & 0o777, 0o600);
    uniMgr.close();
    mgr1.close();

    // Advance 6 days (well past old 1-hour TTL) and restart moderator PiModelManager -> button still works!
    clock += 6 * 24 * 60 * 60 * 1000;
    const mgr2 = await PiModelManager.create(modCfg, { now });
    await assert.rejects(() => mgr2.handleCallback(tokId, -10, 999), /устарела/i);
    await assert.rejects(() => mgr2.handleCallback(tokId, -999, 20), /устарела/i);
    const res = await mgr2.handleCallback(tokId, -10, 20);
    assert(res.view.text.includes('Модели'));
    mgr2.flushTokens();
    mgr2.close();

    // Valid click refreshed sliding TTL -> another 6 days later it is STILL alive!
    clock += 6 * 24 * 60 * 60 * 1000;
    const mgr3 = await PiModelManager.create(modCfg, { now });
    const res2 = await mgr3.handleCallback(tokId, -10, 20);
    assert(res2.view.text.includes('Модели'));

    // Universal token also survives restart independently (within 7 days from creation? No, 12 days passed -> expired!)
    const uniMgr2 = await PiModelManager.create(uniCfg, { now });
    await assert.rejects(() => uniMgr2.handleCallback(uniTokId, -10, 20), /устарела/i);

    // Idle past 7 full days expires cleanly
    clock += 7 * 24 * 60 * 60 * 1000 + 1;
    await assert.rejects(() => mgr3.handleCallback(tokId, -10, 20), /устарела/i);
    mgr3.close();
    uniMgr2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager manages shared group & DM whitelists, validates IDs, drives Белый список UI, and live-syncs across instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-wl-mgr-'));
  try {
    const envShared = {
      ...baseEnv,
      ALLOWED_CHAT_IDS: '-1,-2',
      ALLOWED_DM_IDS: '111',
      PI_AGENT_DIR: dir,
    };
    const modCfg = loadConfig({ ...envShared, BOT_MODE: 'moderator' });
    const uniCfg = loadConfig({
      ...envShared,
      BOT_MODE: 'universal',
      UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_secret_token_value_12345',
    });

    const modMgr = await PiModelManager.create(modCfg);
    const uniMgr = await PiModelManager.create(uniCfg);

    assert.equal(modCfg.allowedDmIds.has(111), true);
    assert.equal(uniCfg.allowedDmIds.has(111), true);

    // Programmatic validation & add/remove
    assert.throws(() => modMgr.addWhitelistGroup(123), /отрицательный/i);
    assert.throws(() => modMgr.addWhitelistDm(-100), /положительный/i);
    assert.throws(() => modMgr.removeWhitelistGroup(-1), /\.env/);
    assert.throws(() => modMgr.removeWhitelistDm(111), /\.env/);

    const addG = modMgr.addWhitelistGroup(-100555);
    assert.deepEqual(addG, { id: -100555, added: true, source: 'dynamic' });
    const addDm = modMgr.addWhitelistDm(888);
    assert.deepEqual(addDm, { id: 888, added: true, source: 'dynamic' });
    assert.equal(modCfg.allowedChats.has(-100555), true);
    assert.equal(modCfg.allowedDmIds.has(888), true);

    // Cross-instance live sync picks up disk changes without restart
    assert.equal(uniCfg.allowedChats.has(-100555), false);
    assert.equal(uniMgr.syncAccessIfChanged(), true);
    assert.equal(uniMgr.syncAccessIfChanged(), false);
    assert.equal(uniCfg.allowedChats.has(-100555), true);
    assert.equal(uniCfg.allowedDmIds.has(888), true);

    // Inline UI flow: Access menu -> 📋 Белый список -> + Группа / + ЛС -> edit -> del
    const accessMenu = modMgr.renderAccessMenu(0, { chatId: -1, userId: 20 });
    assert(accessMenu.text.includes('Белый список: групп 3 · ЛС 2 (+L1/L2)'));
    const wlBtn = accessMenu.reply_markup.inline_keyboard.flat().find((b) => b.text === '📋 Белый список');
    assert(wlBtn);
    const wlRes = await modMgr.handleCallback(wlBtn.callback_data.slice(4), -1, 20);
    assert(wlRes.view.text.includes('📋 Белый список'));

    const addGroupBtn = wlRes.view.reply_markup.inline_keyboard.flat().find((b) => b.text === '+ Группа');
    await modMgr.handleCallback(addGroupBtn.callback_data.slice(4), -1, 20, { promptMessageId: 501 });
    assert.equal(modMgr.hasPendingInput(-1, 20), true);
    await assert.rejects(() => modMgr.consumePendingInput(-1, 20, '999'), /отрицательный/i);
    const afterAddGroup = await modMgr.consumePendingInput(-1, 20, '-100777');
    assert.equal(modCfg.allowedChats.has(-100777), true);

    const addDmBtn = afterAddGroup.view.reply_markup.inline_keyboard.flat().find((b) => b.text === '+ ЛС (ID)');
    await modMgr.handleCallback(addDmBtn.callback_data.slice(4), -1, 20, { promptMessageId: 502 });
    const afterAddDm = await modMgr.consumePendingInput(-1, 20, '999');
    assert.equal(modCfg.allowedDmIds.has(999), true);

    // Delete dynamic entry through UI
    const edit999Btn = afterAddDm.view.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('999'));
    assert(edit999Btn);
    const editRes = await modMgr.handleCallback(edit999Btn.callback_data.slice(4), -1, 20);
    const delBtn = editRes.view.reply_markup.inline_keyboard.flat().find((b) => b.text === '🗑 Убрать');
    assert(delBtn);
    await modMgr.handleCallback(delBtn.callback_data.slice(4), -1, 20);
    assert.equal(modCfg.allowedDmIds.has(999), false);

    // .env entry shows no 🗑 Убрать button on edit screen
    const editEnvGroup = modMgr.renderWhitelistEdit('group', -1, 0, { chatId: -1, userId: 20 });
    assert(!editEnvGroup.reply_markup.inline_keyboard.flat().some((b) => b.text === '🗑 Убрать'));

    // Universal instance detects updates on next syncAccessIfChanged() and reloads cleanly on restart
    assert.equal(uniMgr.syncAccessIfChanged(), true);
    assert.equal(uniCfg.allowedChats.has(-100777), true);
    assert.equal(uniCfg.allowedDmIds.has(999), false);

    const freshCfg = loadConfig({ ...envShared, BOT_MODE: 'universal', UNIVERSAL_TELEGRAM_BOT_TOKEN: '222222:universal_secret_token_value_12345' });
    const reloaded = await PiModelManager.create(freshCfg);
    assert.equal(freshCfg.allowedChats.has(-100777), true);
    assert.equal(freshCfg.allowedDmIds.has(888), true);
    assert.equal(freshCfg.allowedDmIds.has(999), false);

    reloaded.close();
    modMgr.close();
    uniMgr.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('free-only router filters discovery, selection and fallback; non-router models remain usable', async () => {
  const config = loadConfig({ ...baseEnv, DATABASE_PATH: ':memory:', OPENROUTER_FREE_ONLY:'true',
    LLM_FALLBACK_MODELS:'router/acme/demo,router/acme/demo:free,router/acme/demo:free' });
  const mgr = await PiModelManager.create(config);
  try {
    await mgr.upsertModel('router','acme/demo',{baseUrl:'https://openrouter.ai/api/v1',apiKey:'test-key'});
    await mgr.syncDiscoveredModels({router:[{id:'acme/demo:free'},{id:'acme/other'},{id:'openrouter/free'}]});
    assert.deepEqual(mgr.listModels('router').map(m=>m.id),['acme/demo:free']);
    assert.deepEqual(mgr.getFallbacks(mgr.getActive().model).map(r=>r.model.id),['acme/demo:free']);
    await assert.rejects(mgr.selectModel('router','acme/demo'),/:free/);
    await mgr.selectModel('router','acme/demo:free');
    assert.equal(mgr.getActive().model.id,'acme/demo:free');
    assert.equal(mgr.modelAllowed({provider:'openrouter',id:'openrouter/free'}),false);
  } finally { mgr.close(); }
});
