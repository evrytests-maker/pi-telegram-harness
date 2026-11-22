import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderHealthMonitor, formatProviderHealthShort } from '../src/provider-health.js';
import { PiModelManager } from '../src/model-manager.js';
import { HarnessAgent } from '../src/agent.js';
import { ChatContext } from '../src/context.js';
import { loadConfig } from '../src/config.js';

const baseEnv = {
  TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz',
  ADMIN_IDS: '10',
  OWNER_IDS: '20',
  ALLOWED_CHAT_IDS: '-100',
  LLM_API_KEY: 'sk-test-secret-key',
  WORKER_TOKEN: 'x'.repeat(64),
};

test('ProviderHealthMonitor probes OpenAI and Anthropic providers, tracks transitions, and never leaks keys', async () => {
  const requests = [];
  const transitions = [];
  const logs = [];
  let failAnthropic = false;

  const fetchImpl = async (url, opts) => {
    requests.push({ url, headers: opts.headers });
    if (url.startsWith('https://openai.example/v1/models')) {
      return { status: 200, body: { cancel: async () => {} } };
    }
    if (url.startsWith('https://anthropic.example/v1/models')) {
      if (failAnthropic) throw new Error('ECONNREFUSED bearer sk-leak-1234567890');
      return { status: 200, body: { cancel: async () => {} } };
    }
    if (url.startsWith('https://authbad.example/v1/models')) {
      return { status: 401, body: { cancel: async () => {} } };
    }
    return { status: 404, body: { cancel: async () => {} } };
  };

  const modelManager = {
    readModelsJson: () => ({
      providers: {
        oai: { api: 'openai-completions', baseUrl: 'https://openai.example/v1', apiKey: 'sk-oai-key' },
        anth: { api: 'anthropic-messages', baseUrl: 'https://anthropic.example/v1', apiKey: 'sk-anth-key' },
        bad: { api: 'openai-completions', baseUrl: 'https://authbad.example/v1', apiKey: 'sk-bad-key' },
      },
    }),
    getActive: () => ({ model: { provider: 'oai', id: 'm1', api: 'openai-completions', baseUrl: 'https://openai.example/v1' }, isPiManaged: true }),
  };

  const monitor = new ProviderHealthMonitor({
    modelManager,
    fetchImpl,
    timeoutMs: 2000,
    logger: {
      info: (obj, msg) => logs.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => logs.push({ level: 'warn', obj, msg }),
    },
    onStatusChange: (pid, prev, next) => transitions.push({ pid, prevOk: prev.ok, nextOk: next.ok }),
  });

  await monitor.pingAll({ reason: 'startup' });
  assert.equal(monitor.getStatus('oai').status, 'ok');
  assert.equal(monitor.getStatus('anth').status, 'ok');
  assert.equal(monitor.getStatus('bad').status, 'auth_error');
  assert.equal(monitor.getStatus('bad').ok, false);

  const oaiReq = requests.find((r) => r.url.includes('openai.example'));
  assert.equal(oaiReq.headers.authorization, 'Bearer sk-oai-key');
  const anthReq = requests.find((r) => r.url.includes('anthropic.example'));
  assert.equal(anthReq.url, 'https://anthropic.example/v1/models');
  assert.equal(anthReq.headers['x-api-key'], 'sk-anth-key');
  assert.equal(anthReq.headers['anthropic-version'], '2023-06-01');

  // Trigger outage on anth -> transition logged, secret redacted
  failAnthropic = true;
  await monitor.pingAll({ reason: 'scheduled' });
  const anthDown = monitor.getStatus('anth');
  assert.equal(anthDown.status, 'down');
  assert.equal(anthDown.consecutiveFailures, 1);
  assert(!String(anthDown.error).includes('sk-leak-1234567890'));
  assert.deepEqual(transitions, [{ pid: 'anth', prevOk: true, nextOk: false }]);

  // Recover anth -> transition logged
  failAnthropic = false;
  await monitor.pingAll({ reason: 'scheduled' });
  assert.equal(monitor.getStatus('anth').status, 'ok');
  assert.equal(monitor.getStatus('anth').consecutiveFailures, 0);
  assert.deepEqual(transitions[1], { pid: 'anth', prevOk: false, nextOk: true });

  assert(monitor.formatSummary().includes('oai 🟢'));
  assert(monitor.formatSummary().includes('bad 🔴 auth 401'));
  assert.equal(formatProviderHealthShort({ status: 'rate_limited', latencyMs: 42 }), '🟡 429 (42ms)');
});

test('ProviderHealthMonitor schedules periodic pings, stops cleanly, and integrates with /models UI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-health-ui-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(config);
    await mgr.upsertModel('sekret', 'deepseek-v4.1-flash', {
      baseUrl: 'https://sekret.example/v1',
      api: 'anthropic-messages',
      apiKey: 'sk-test',
      contextWindow: 128000,
      maxTokens: 16384,
    });
    await mgr.selectModel('sekret', 'deepseek-v4.1-flash');

    let pingCount = 0;
    const monitor = new ProviderHealthMonitor({
      modelManager: mgr,
      intervalMs: 40,
      timeoutMs: 1000,
      fetchImpl: async () => {
        pingCount++;
        return { status: 200, body: { cancel: async () => {} } };
      },
    });
    mgr.setHealthMonitor(monitor);

    monitor.start();
    await new Promise((r) => setTimeout(r, 95));
    monitor.stop();
    const afterStop = pingCount;
    assert(afterStop >= 2, `Expected periodic pings >= 2, got ${afterStop}`);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(pingCount, afterStop, 'No pings should run after stop()');

    // /models home displays ping summary, badge, and manual ping button
    const home = await mgr.renderHome();
    assert(home.text.includes('Пинг провайдеров: sekret 🟢'));
    const pingBtn = home.reply_markup.inline_keyboard.flat().find((b) => b.text === '📡 Пинг');
    assert(pingBtn, 'Expected manual ping button on /models home');
    const cb = await mgr.handleCallback(pingBtn.callback_data.slice(4), -1, 20);
    assert(cb.toast.includes('sekret 🟢'));
    assert(pingCount > afterStop);

    // HarnessAgent respects Pi-managed model's full 128k contextWindow and 16k maxTokens instead of clamping to .env 32k/1800
    const smallEnvCfg = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir, LLM_CONTEXT_WINDOW: '32768', LLM_MAX_OUTPUT_TOKENS: '1800' });
    const agent = new HarnessAgent({ config: smallEnvCfg, context: new ChatContext(), modelManager: mgr, worker: {}, database: {}, moderation: {} });
    const budget = agent._budgetContext();
    assert.equal(budget.contextLimit, 128000);
    assert.equal(budget.maxOut, 16384);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ProviderHealthMonitor auto-discovers and syncs new models from provider /models endpoint into models.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-health-sync-'));
  try {
    const config = loadConfig({ ...baseEnv, PI_AGENT_DIR: dir });
    const mgr = await PiModelManager.create(config);
    await mgr.upsertModel('sekret', 'gemini-4-neon', {
      baseUrl: 'https://sekret.example/v1',
      api: 'anthropic-messages',
      apiKey: 'sk-test',
      contextWindow: 256000,
      maxTokens: 16384,
    });

    const monitor = new ProviderHealthMonitor({
      modelManager: mgr,
      timeoutMs: 1000,
      fetchImpl: async () => new Response(JSON.stringify({
        data: [
          { id: 'gemini-4-neon', display_name: 'gemini-4-neon', active: true, model_type: 'text' },
          { id: 'glm-5.3-flash', display_name: 'GLM 5.3 Flash', active: true, model_type: 'text', context_length: 200000 },
          { id: 'disabled-llm', active: false, model_type: 'text' },
          { id: 'flux-image', active: true, model_type: 'image' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    mgr.setHealthMonitor(monitor);

    await monitor.pingAll({ reason: 'startup' });
    assert.deepEqual(monitor.lastSyncedAdded, [{ provider: 'sekret', id: 'glm-5.3-flash' }]);

    const models = mgr.listModels('sekret');
    assert.deepEqual(models.map((m) => m.id), ['gemini-4-neon', 'glm-5.3-flash']);
    // Existing model custom contextWindow is preserved; new model gets remote context_length.
    assert.equal(models.find((m) => m.id === 'gemini-4-neon').contextWindow, 256000);
    assert.equal(models.find((m) => m.id === 'glm-5.3-flash').contextWindow, 200000);

    // Home screen displays the newly discovered model immediately.
    const home = await mgr.renderHome();
    assert(home.reply_markup.inline_keyboard.flat().some((b) => b.text === 'sekret / glm-5.3-flash'));

    // Second ping with no new models does not report duplicates.
    await monitor.pingAll({ reason: 'scheduled' });
    assert.deepEqual(monitor.lastSyncedAdded, []);

    // anthropic-messages baseUrl auto-strips /v1 so Anthropic SDK doesn't hit /v1/v1/messages,
    // and switching back to openai-completions restores /v1 cleanly.
    assert.equal(mgr.readModelsJson().providers.sekret.baseUrl, 'https://sekret.example');
    await mgr.upsertProvider('sekret', { api: 'openai-completions' });
    assert.equal(mgr.readModelsJson().providers.sekret.baseUrl, 'https://sekret.example/v1');
    await mgr.upsertProvider('sekret', { api: 'anthropic-messages' });
    assert.equal(mgr.readModelsJson().providers.sekret.baseUrl, 'https://sekret.example');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
