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

test('PiModelManager manages multiple providers via official Pi ModelRuntime/SettingsManager and inline buttons', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-model-mgr-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(config);

    // Falls back to .env model initially
    assert.equal(mgr.getActive().model.id, 'env-model');

    // Add two custom providers via inline-button wizard flow (with /chat/completions auto-stripping)
    const home = await mgr.renderHome();
    const addBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('Добавить'));
    assert(addBtn);
    await mgr.handleCallback(addBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.hasPendingInput(-1, 20), true);

    const added1 = await mgr.consumePendingInput(-1, 20, 'openrouter | deepseek-r1 | https://openrouter.ai/api/v1/chat/completions | sk-or-1');
    assert.equal(added1.sensitive, true);
    await mgr.upsertModel('proxy2', 'gpt-5-mini', { baseUrl: 'https://proxy2.test/v1/', apiKey: 'sk-p2', reasoning: true, contextWindow: 128000, maxTokens: 4096 });

    const providers = await mgr.listProviders();
    assert(providers.some((p) => p.id === 'openrouter' && p.baseUrl === 'https://openrouter.ai/api/v1'));
    assert(providers.some((p) => p.id === 'proxy2' && p.baseUrl === 'https://proxy2.test/v1'));

    // 1-tap model switch + 1-tap effort switch directly on Home screen (no submenus needed)
    const homeWithModels = await mgr.renderHome();
    const quickModelBtn = homeWithModels.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('proxy2 / gpt-5-mini'));
    assert(quickModelBtn, 'Expected quick-pick model button on /models home screen');
    const switched = await mgr.handleCallback(quickModelBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.getActive().model.provider, 'proxy2');
    assert.equal(mgr.getActive().model.id, 'gpt-5-mini');
    assert.equal(mgr.getActive().isPiManaged, true);

    const highBtn = switched.view.reply_markup.inline_keyboard.flat().find((b) => b.text === 'high');
    assert(highBtn, 'Expected inline effort buttons right on /models home screen');
    await mgr.handleCallback(highBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.getActive().thinkingLevel, 'high');

    // Batch-add multiple models via comma-separated list on provider screen
    const provView = await mgr.renderProvider('proxy2');
    const addToProvBtn = provView.reply_markup.inline_keyboard.flat().find((b) => b.text === '+ Модель');
    await mgr.handleCallback(addToProvBtn.callback_data.slice(4), -1, 20);
    const batchRes = await mgr.consumePendingInput(-1, 20, 'model-a, model-b');
    assert(batchRes.summary.includes('2'));
    assert(mgr.listModels('proxy2').some((m) => m.id === 'model-a' && m.reasoning === true));
    assert(mgr.listModels('proxy2').some((m) => m.id === 'model-b' && m.reasoning === true));

    // Toggle reasoning & cycle API via edit screen buttons
    const editView = mgr.renderModelEdit('proxy2', 'gpt-5-mini');
    const toggleBtn = editView.reply_markup.inline_keyboard.flat().find((b) => b.text.startsWith('Reasoning:'));
    await mgr.handleCallback(toggleBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.listModels('proxy2').find((m) => m.id === 'gpt-5-mini').reasoning, false);

    // Re-enable effort & reload from disk in a fresh manager instance
    await mgr.upsertModel('proxy2', 'gpt-5-mini', { reasoning: true });
    await mgr.setThinkingLevel('high');
    const reloaded = await PiModelManager.create(config);
    assert.equal(reloaded.getActive().model.provider, 'proxy2');
    assert.equal(reloaded.getActive().model.id, 'gpt-5-mini');
    assert.equal(reloaded.getActive().thinkingLevel, 'high');

    // Delete model cleanly
    await reloaded.deleteModel('openrouter', 'deepseek-r1');
    assert.equal((await reloaded.listProviders()).some((p) => p.id === 'openrouter'), false);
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
    assert.equal(mgr.getActive().model.provider, 'vilao');
    assert.equal(mgr.getActive().model.id, 'gpt-4.1-mini');
    assert.equal(mgr.getActive().isPiManaged, true);
    assert(mgr.getSupportedThinkingLevelsForActive().includes('high'));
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
      stripOldToolResults: true,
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
    assert.throws(() => mgrOverride.updateSessionSettings({ stripOldToolResults: 1 }), /true.*false/);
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

    // refresh() reloads external disk changes
    writeFileSync(settingsFile, JSON.stringify({ ...updated, idleResetMinutes: 120 }), { mode: 0o600 });
    await reloaded.refresh();
    assert.equal(reloaded.getSessionSettings().idleResetMinutes, 120);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PiModelManager context menu UI, inline toggles/presets/cycles, pending input, and session hooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-session-ui-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(config);

    // Home view shows session summary and context menu button
    const home = await mgr.renderHome();
    assert(home.text.includes('Сессия: лимит 48k ток / 24 ходов | автокомпакт: вкл (80%, llm)'));
    const ctxBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text === '⚙ Контекст и компакт');
    assert(ctxBtn, 'Expected context menu button on /models home screen');

    // Backwards compatibility: handleCallback without hooks
    const openNoHooks = await mgr.handleCallback(ctxBtn.callback_data.slice(4), -1, 20);
    assert(openNoHooks.view.text.includes('Настройки контекста и автокомпакта'));
    assert(openNoHooks.view.text.includes('Лимит контекста: 48k токенов'));
    assert(!openNoHooks.view.text.includes('Текущий чат:'));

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
    assert(menuWithStats.text.includes('Текущий чат: 9 ходов, ~9500 / 12000 ток, сжатий: 1 (есть память)'));

    const clickBtn = async (view, matchFn) => {
      const btn = view.reply_markup.inline_keyboard.flat().find(matchFn);
      assert(btn, 'Expected matching inline button');
      return mgr.handleCallback(btn.callback_data.slice(4), -1, 20, hooks);
    };

    // Toggle autoCompactEnabled, compactMode, stripOldToolResults
    let res = await clickBtn(menuWithStats, (b) => b.text.startsWith('Автокомпакт:'));
    assert.equal(mgr.getSessionSettings().autoCompactEnabled, false);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Режим:'));
    assert.equal(mgr.getSessionSettings().compactMode, 'trim');
    res = await clickBtn(res.view, (b) => b.text.startsWith('Очистка tools:'));
    assert.equal(mgr.getSessionSettings().stripOldToolResults, false);

    // Token presets (64k and авто)
    res = await clickBtn(res.view, (b) => b.text === '64k');
    assert.equal(mgr.getSessionSettings().maxContextTokens, 64000);
    assert(res.view.reply_markup.inline_keyboard.flat().some((b) => b.text === '✅ 64k'));
    res = await clickBtn(res.view, (b) => b.text === 'авто');
    assert.equal(mgr.getSessionSettings().maxContextTokens, 0);
    assert(res.view.text.includes('Лимит контекста: авто'));

    // Cycle buttons: maxTurns, threshold, keepTurns, idleReset
    res = await clickBtn(res.view, (b) => b.text.startsWith('Ходы:'));
    assert.equal(mgr.getSessionSettings().maxTurns, 36);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Порог:'));
    assert.equal(mgr.getSessionSettings().compactThresholdPct, 85);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Оставлять:'));
    assert.equal(mgr.getSessionSettings().compactKeepTurns, 8);
    res = await clickBtn(res.view, (b) => b.text.startsWith('Простой:'));
    assert.equal(mgr.getSessionSettings().idleResetMinutes, 120);

    // Custom numeric input via ask + consumePendingInput (with validation errors & backwards-compat)
    res = await clickBtn(res.view, (b) => b.text === 'Ввести...');
    assert.equal(mgr.hasPendingInput(-1, 20), true);
    await assert.rejects(() => mgr.consumePendingInput(-1, 20, '500', hooks), /2000.*500000/);
    await clickBtn(mgr.renderContextMenu(stats), (b) => b.text === 'Ввести...');
    await assert.rejects(() => mgr.consumePendingInput(-1, 20, '12.5', hooks), /maxContextTokens/);
    await clickBtn(mgr.renderContextMenu(stats), (b) => b.text === 'Ввести...');
    const tokCustom = await mgr.consumePendingInput(-1, 20, '16k');
    assert.equal(mgr.getSessionSettings().maxContextTokens, 16000);
    assert(tokCustom.view.text.includes('Лимит контекста: 16k токенов'));

    res = await clickBtn(tokCustom.view, (b) => b.text === 'Задать ходы');
    await assert.rejects(() => mgr.consumePendingInput(-1, 20, '150', hooks), /2 до 100/);
    await clickBtn(mgr.renderContextMenu(stats), (b) => b.text === 'Задать ходы');
    const turnsUnlimited = await mgr.consumePendingInput(-1, 20, 'безлимит', hooks);
    assert.equal(mgr.getSessionSettings().maxTurns, 0);
    assert(turnsUnlimited.view.text.includes('Макс. ходов в окне: безлимит'));
    await clickBtn(mgr.renderContextMenu(stats), (b) => b.text === 'Задать ходы');
    const turnsCustom = await mgr.consumePendingInput(-1, 20, '25', hooks);
    assert.equal(mgr.getSessionSettings().maxTurns, 25);
    assert(turnsCustom.view.text.includes('Макс. ходов в окне: 25'));

    res = await clickBtn(turnsCustom.view, (b) => b.text === 'Задать простой');
    await assert.rejects(() => mgr.consumePendingInput(-1, 20, '9999', hooks), /0 до 1440/);
    await clickBtn(mgr.renderContextMenu(stats), (b) => b.text === 'Задать простой');
    const idleCustom = await mgr.consumePendingInput(-1, 20, 'выкл', hooks);
    assert.equal(mgr.getSessionSettings().idleResetMinutes, 0);
    assert(idleCustom.view.text.includes('Сброс при простое: выкл'));

    // Cancel input from context menu returns to context menu
    const askCancel = await clickBtn(idleCustom.view, (b) => b.text === 'Задать ходы');
    const cancelled = await clickBtn(askCancel.view, (b) => b.text === 'Отмена');
    assert.equal(mgr.hasPendingInput(-1, 20), false);
    assert(cancelled.view.text.includes('Настройки контекста и автокомпакта'));

    // Compact now (first compacts, second reports nothing to compact)
    res = await clickBtn(cancelled.view, (b) => b.text === 'Сжать сейчас');
    assert.equal(compactCalls, 1);
    assert.equal(res.toast, 'Сжато: 9500 -> 2100 ток');
    assert(res.view.text.includes('Текущий чат: 4 ходов, ~2100 / 12000 ток, сжатий: 2'));

    res = await clickBtn(res.view, (b) => b.text === 'Сжать сейчас');
    assert.equal(compactCalls, 2);
    assert.equal(res.toast, 'Сжимать пока нечего');

    // Reset session
    res = await clickBtn(res.view, (b) => b.text === 'Сбросить сессию');
    assert.equal(resetCalls, 1);
    assert.equal(res.toast, 'Сессия чата сброшена');
    assert(res.view.text.includes('Текущий чат: 0 ходов, ~0 / 12000 ток, сжатий: 0'));

    // Back to models home
    res = await clickBtn(res.view, (b) => b.text === 'Назад к моделям');
    assert(res.view.text.includes('Модели и effort (Pi ModelRuntime)'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
