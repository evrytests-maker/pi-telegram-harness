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

    // Select model via callback button and persist to Pi settings.json
    const provView = await mgr.renderProvider('proxy2');
    const useBtn = provView.reply_markup.inline_keyboard.flat().find((b) => b.text.includes('gpt-5-mini'));
    await mgr.handleCallback(useBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.getActive().model.provider, 'proxy2');
    assert.equal(mgr.getActive().model.id, 'gpt-5-mini');
    assert.equal(mgr.getActive().isPiManaged, true);

    // Toggle reasoning & cycle API via edit screen buttons
    const editView = mgr.renderModelEdit('proxy2', 'gpt-5-mini');
    const toggleBtn = editView.reply_markup.inline_keyboard.flat().find((b) => b.text.startsWith('Reasoning:'));
    await mgr.handleCallback(toggleBtn.callback_data.slice(4), -1, 20);
    assert.equal(mgr.listModels('proxy2')[0].reasoning, false);

    // Set thinking level & reload from disk in a fresh manager instance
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
