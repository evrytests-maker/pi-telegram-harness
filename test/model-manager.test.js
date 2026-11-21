import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { PiModelManager } from '../src/model-manager.js';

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
