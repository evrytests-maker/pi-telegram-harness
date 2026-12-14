import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
import * as configMod from '../src/config.js';
import * as modelManagerMod from '../src/model-manager.js';
import { parseDiscoveredModels } from '../src/provider-health.js';

const { loadConfig, THINKING_LEVELS } = configMod;
const { PiModelManager } = modelManagerMod;

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
  ADMIN_IDS: '10',
  OWNER_IDS: '20',
  ALLOWED_CHAT_IDS: '-100',
  LLM_API_KEY: 'sk-test-key',
  WORKER_TOKEN: 'x'.repeat(64),
};

test('config and model-manager delegate thinking levels to Pi without hardcoded UI/map overrides', () => {
  assert.deepEqual(THINKING_LEVELS, MODEL_THINKING_LEVELS);
  assert.equal('UI_THINKING_LEVELS' in configMod, false);
  assert.equal('DEFAULT_THINKING_LEVEL_MAP' in modelManagerMod, false);
});

test('PiModelManager never injects thinkingLevelMap into models.json or .env custom provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-harness-no-inject-'));
  try {
    const modelsPath = join(dir, 'models.json');
    // Pre-existing custom reasoning model without thinkingLevelMap
    writeFileSync(modelsPath, `${JSON.stringify({
      providers: {
        proxy: {
          baseUrl: 'https://proxy.example/v1',
          api: 'openai-completions',
          apiKey: 'sk-proxy',
          models: [
            { id: 'std-reasoner', name: 'Standard Reasoner', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
            { id: 'plain-chat', name: 'Plain Chat', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
          ],
        },
      },
    }, null, 2)}\n`, { mode: 0o600 });

    const cfg = loadConfig({
      ...baseEnv,
      PI_AGENT_DIR: dir,
      LLM_BASE_URL: 'https://env.example/v1',
      LLM_MODEL: 'env-reasoner',
      LLM_CUSTOM_REASONING: 'true',
      LLM_THINKING_LEVEL: 'medium',
    });
    const mgr = await PiModelManager.create(cfg);

    // 1. Pre-existing models.json was NOT mutated to inject thinkingLevelMap
    const diskAfterCreate = JSON.parse(readFileSync(modelsPath, 'utf8'));
    assert.equal('thinkingLevelMap' in diskAfterCreate.providers.proxy.models[0], false);
    assert.equal('thinkingLevelMap' in diskAfterCreate.providers.proxy.models[1], false);

    // 2. .env custom fallback provider in runtime has no injected thinkingLevelMap
    const envCustom = mgr.runtime.getModel('custom', 'env-reasoner');
    assert(envCustom);
    assert.equal(envCustom.thinkingLevelMap, undefined);
    assert.deepEqual(getSupportedThinkingLevels(envCustom), ['off', 'minimal', 'low', 'medium', 'high']);

    // 3. upsertModel and syncDiscoveredModels never inject fake thinkingLevelMap
    await mgr.upsertModel('proxy', 'upserted-reasoner', { reasoning: true });
    await mgr.syncDiscoveredModels({
      proxy: [{ id: 'discovered-reasoner', name: 'Discovered', reasoning: true }],
    });
    await mgr.refresh();

    const diskAfterOps = JSON.parse(readFileSync(modelsPath, 'utf8'));
    for (const m of diskAfterOps.providers.proxy.models) {
      assert.equal('thinkingLevelMap' in m, false, `Expected no injected thinkingLevelMap on ${m.id}`);
    }

    // 4. Non-reasoning model exposes only ['off']
    await mgr.selectModel('proxy', 'plain-chat');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['off']);
    assert.equal(mgr.getActive().thinkingLevel, 'off');

    // 5. Standard reasoning model exposes Pi's exact ['off', 'minimal', 'low', 'medium', 'high']
    await mgr.selectModel('proxy', 'std-reasoner');
    const stdModel = mgr.getActive().model;
    const expectedStd = getSupportedThinkingLevels(stdModel);
    assert.deepEqual(expectedStd, ['off', 'minimal', 'low', 'medium', 'high']);
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), expectedStd);

    // Clamping unsupported 'max' delegates to Pi -> 'high'
    const clamped = await mgr.setThinkingLevel('max');
    assert.equal(clamped, clampThinkingLevel(stdModel, 'max'));
    assert.equal(clamped, 'high');
    assert.equal(mgr.getActive().thinkingLevel, 'high');

    // Home UI buttons match Pi's exact supported levels and split into rows of max 4 buttons
    const home = await mgr.renderHome();
    const effortRows = home.reply_markup.inline_keyboard.slice(0, -2);
    assert(effortRows.every((row) => row.length <= 4), 'Effort rows must have at most 4 buttons');
    const effortLabels = effortRows.flat().map((b) => b.text.replace(/^✓ /, ''));
    assert.deepEqual(effortLabels, expectedStd);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiModelManager exposes Pi catalog thinking levels exactly across non-reasoning, xhigh, max, and reasoning-only models', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-harness-catalog-'));
  try {
    const cfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(cfg);
    for (const pid of ['openai', 'google', 'anthropic', 'opencode-go']) {
      await mgr.runtime.setRuntimeApiKey(pid, 'sk-catalog-test');
    }

    const catalogCases = [
      ['openai', 'gpt-4.1-mini', ['off']],
      ['google', 'gemini-2.5-pro', ['off', 'minimal', 'low', 'medium', 'high']],
      ['openai', 'o3', ['low', 'medium', 'high']],
      ['openai', 'gpt-5.4', ['off', 'low', 'medium', 'high', 'xhigh']],
      ['anthropic', 'claude-opus-4-6', ['off', 'minimal', 'low', 'medium', 'high', 'max']],
      ['anthropic', 'claude-opus-4-7', ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']],
      ['opencode-go', 'kimi-k3.1-pro', ['low', 'high', 'max']],
    ];

    for (const [providerId, modelId, expectedLevels] of catalogCases) {
      const model = mgr.runtime.getModel(providerId, modelId);
      assert(model, `Expected builtin Pi catalog model ${providerId}/${modelId}`);
      assert.deepEqual(getSupportedThinkingLevels(model), expectedLevels);

      await mgr.selectModel(providerId, modelId);
      assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), expectedLevels);

      const menu = mgr.renderThinkingMenu();
      const menuLevels = menu.reply_markup.inline_keyboard
        .slice(0, -1)
        .flat()
        .map((b) => b.text.replace(/^✓ /, ''));
      assert.deepEqual(menuLevels, expectedLevels);

      const home = await mgr.renderHome();
      if (model.reasoning) {
        const homeEffortRows = home.reply_markup.inline_keyboard.slice(0, -2);
        assert(homeEffortRows.every((row) => row.length <= 4), 'Effort rows must never exceed 4 buttons');
        const homeEffort = homeEffortRows.flat().map((b) => b.text.replace(/^✓ /, ''));
        assert.deepEqual(homeEffort, expectedLevels);
      } else {
        // Non-editable non-reasoning catalog model renders no effort row
        assert.equal(home.reply_markup.inline_keyboard.length, 2);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiModelManager preserves custom models.json thinkingLevelMap, SettingsManager per-model overrides, and non-destructive model switching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-harness-custom-map-'));
  try {
    const modelsPath = join(dir, 'models.json');
    const customMap = {
      off: null,
      minimal: null,
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    };
    writeFileSync(modelsPath, `${JSON.stringify({
      providers: {
        customgw: {
          baseUrl: 'https://gw.example/v1',
          api: 'openai-completions',
          apiKey: 'sk-gw',
          models: [
            {
              id: 'pro-thinker',
              name: 'Pro Thinker',
              reasoning: true,
              thinkingLevelMap: customMap,
              input: ['text'],
              contextWindow: 200000,
              maxTokens: 32768,
            },
            {
              id: 'fast-plain',
              name: 'Fast Plain',
              reasoning: false,
              input: ['text'],
              contextWindow: 128000,
              maxTokens: 16384,
            },
          ],
        },
      },
    }, null, 2)}\n`, { mode: 0o600 });

    const cfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(cfg);

    // 1. Custom thinkingLevelMap is preserved verbatim and determines supported levels
    await mgr.selectModel('customgw', 'pro-thinker');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'medium', 'high', 'xhigh', 'max']);
    // Default .env 'off' clamps upward via Pi to 'low'
    assert.equal(mgr.getActive().thinkingLevel, 'low');

    // 2. Click 'xhigh' via /models Home callback -> persists via Pi SettingsManager
    const home = await mgr.renderHome();
    const xhighBtn = home.reply_markup.inline_keyboard.slice(0, -2).flat().find((b) => b.text === 'xhigh');
    assert(xhighBtn, 'Expected xhigh button from custom thinkingLevelMap');
    await mgr.handleCallback(xhighBtn.callback_data.slice(4), -100, 20);
    assert.equal(mgr.getActive().thinkingLevel, 'xhigh');

    // 3. Switching to non-reasoning model clamps effective level to 'off' without clobbering defaultThinkingLevel
    const swPlain = await mgr.selectModel('customgw', 'fast-plain');
    assert.equal(swPlain.thinkingLevel, 'off');
    assert.equal(mgr.getActive().thinkingLevel, 'off');
    assert.equal(mgr.settings.getDefaultThinkingLevel(), 'xhigh');

    // Switching back restores 'xhigh' automatically!
    const swBack = await mgr.selectModel('customgw', 'pro-thinker');
    assert.equal(swBack.thinkingLevel, 'xhigh');
    assert.equal(mgr.getActive().thinkingLevel, 'xhigh');

    // 4. Click 'max' -> persists and survives fresh reload without mutating models.json
    const home2 = await mgr.renderHome();
    const maxBtn = home2.reply_markup.inline_keyboard.slice(0, -2).flat().find((b) => b.text === 'max');
    assert(maxBtn, 'Expected max button from custom thinkingLevelMap');
    await mgr.handleCallback(maxBtn.callback_data.slice(4), -100, 20);
    assert.equal(mgr.getActive().thinkingLevel, 'max');

    // 5. Pi SettingsManager per-model thinkingLevel and thinkingBudgets in settings.json are honored
    const settingsPath = join(dir, 'settings.json');
    const savedSettings = JSON.parse(readFileSync(settingsPath, 'utf8'));
    assert.equal(savedSettings.defaultThinkingLevel, 'max');
    savedSettings.modelThinkingLevels = { 'customgw/pro-thinker': 'medium' };
    savedSettings.thinkingBudgets = { low: 1500, medium: 6000, high: 20000 };
    writeFileSync(settingsPath, `${JSON.stringify(savedSettings, null, 2)}\n`, { mode: 0o600 });

    const reloaded = await PiModelManager.create(cfg);
    assert.equal(reloaded.getActive().thinkingLevel, 'medium');
    assert.deepEqual(reloaded.getActive().thinkingBudgets, { low: 1500, medium: 6000, high: 20000 });

    // Updating thinking level when a per-model override exists updates it cleanly
    assert.equal(await reloaded.setThinkingLevel('high'), 'high');
    assert.equal(reloaded.getActive().thinkingLevel, 'high');
    assert.equal(reloaded.settings.getModelThinkingLevel('customgw', 'pro-thinker'), 'high');

    // Invalid thinking level clamps via Pi to first supported level ('low')
    assert.equal(await reloaded.setThinkingLevel('nonexistent-level'), 'low');
    assert.equal(reloaded.getActive().thinkingLevel, 'low');

    // models.json customMap remained untouched
    const diskModels = JSON.parse(readFileSync(modelsPath, 'utf8'));
    assert.deepEqual(diskModels.providers.customgw.models[0].thinkingLevelMap, customMap);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PiModelManager inherits Pi catalog thinkingLevelMap for proxy/custom models and parses provider discovery efforts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-harness-proxy-cat-'));
  try {
    const modelsPath = join(dir, 'models.json');
    writeFileSync(modelsPath, `${JSON.stringify({
      providers: {
        sekret: {
          baseUrl: 'https://proxy.example',
          api: 'anthropic-messages',
          apiKey: 'sk-test',
          models: [
            { id: 'gpt-6-luna', name: 'GPT-6 Luna', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
            { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', reasoning: true, input: ['text'], contextWindow: 200000, maxTokens: 16384 },
            { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
            { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
            { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
            { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: true, input: ['text'], contextWindow: 128000, maxTokens: 16384 },
          ],
        },
        'kimi-coding': {
          baseUrl: 'https://api.kimi.ai/coding/v1',
          api: 'openai-completions',
          apiKey: 'sk-kimi',
          models: [
            { id: 'k3.1-pro', name: 'K3.1 Pro', reasoning: true, input: ['text'], contextWindow: 1048576, maxTokens: 32768 },
          ],
        },
      },
    }, null, 2)}\n`, { mode: 0o600 });

    const cfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(cfg);

    // 1. sekret/gpt-6-luna inherits Pi openai/gpt-6-luna levels (incl. xhigh & max) WITHOUT spurious forceAdaptiveThinking (C10);
    //    sekret/claude-opus-4-7 DOES inherit forceAdaptiveThinking because anthropic/claude-opus-4-7 sets it in Pi catalog!
    await mgr.selectModel('sekret', 'gpt-6-luna');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['off', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.notEqual(mgr.getActive().model.compat?.forceAdaptiveThinking, true);

    await mgr.selectModel('sekret', 'claude-opus-4-7');
    assert.equal(mgr.getActive().model.compat?.forceAdaptiveThinking, true);

    // 2. sekret/gpt-6.2-sol inherits Pi openai/gpt-6.1-sol sibling levels
    await mgr.selectModel('sekret', 'gpt-6.2-sol');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'medium', 'high', 'xhigh', 'max']);

    // 3. sekret/deepseek-v4.1-flash and glm-5.3-flash inherit Pi ['low', 'high', 'max']
    await mgr.selectModel('sekret', 'deepseek-v4.1-flash');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'high', 'max']);
    await mgr.selectModel('sekret', 'glm-5.3-flash');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'high', 'max']);

    // 4. sekret/gemini-4-neon inherits Pi google/gemini-4-argon ['low', 'medium', 'high', 'xhigh']
    await mgr.selectModel('sekret', 'gemini-4-neon');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'medium', 'high', 'xhigh']);

    // 5. kimi-coding/k3.1-pro inherits Pi kimi-coding/k3.1-pro ['low', 'high', 'max']
    await mgr.selectModel('kimi-coding', 'k3.1-pro');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'high', 'max']);

    // 6. Provider /v1/models discovery parses think_efforts.valid_efforts + supports_thinking_type
    const parsed = parseDiscoveredModels({
      data: [{
        id: 'custom-discovered-model',
        supports_reasoning: true,
        supports_thinking_type: 'only',
        think_efforts: { support: true, valid_efforts: ['low', 'high', 'max'] },
        supports_image_in: true,
      }],
    });
    assert.equal(parsed.length, 1);
    assert.deepEqual(parsed[0].thinkingLevelMap, {
      off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max',
    });
    await mgr.syncDiscoveredModels({ 'kimi-coding': parsed });
    await mgr.selectModel('kimi-coding', 'custom-discovered-model');
    assert.deepEqual(mgr.getSupportedThinkingLevelsForActive(), ['low', 'high', 'max']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
