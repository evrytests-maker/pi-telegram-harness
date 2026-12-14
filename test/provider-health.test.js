import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderHealthMonitor, formatProviderHealthShort, parseDiscoveredModels } from '../src/provider-health.js';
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
  assert(monitor.formatSummary().includes('bad 🔴 ключ 401'));
  assert.equal(formatProviderHealthShort({ status: 'rate_limited', latencyMs: 42 }), '🟡 429 (42мс)');
  assert.equal(formatProviderHealthShort({ status: 'down', error: 'timeout' }), '🔴 таймаут');
  assert.equal(formatProviderHealthShort({ status: 'down' }), '🔴 недоступен');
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

    // /models home displays compact ping summary and manual ping button
    const home = await mgr.renderHome();
    assert(home.text.includes('📡 sekret 🟢'));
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

test('ProviderHealthMonitor checks health read-only and NEVER auto-adds models into models.json', async () => {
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
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    mgr.setHealthMonitor(monitor);

    await monitor.pingAll({ reason: 'startup' });
    assert.deepEqual(monitor.lastSyncedAdded, []);
    assert.equal(monitor.getStatus('sekret').ok, true);

    // models.json remains untouched (no auto-added glm-5.3-flash)
    const models = mgr.listModels('sekret');
    assert.deepEqual(models.map((m) => m.id), ['gemini-4-neon']);
    assert.equal(models.find((m) => m.id === 'gemini-4-neon').contextWindow, 256000);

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

test('ProviderHealthMonitor enforces redirect:error, uses runtime.getAuth, and never marks 3xx/400/402/404/405 as ok', async () => {
  const seenOpts = [];
  const fetchImpl = async (url, opts) => {
    seenOpts.push({ url, opts });
    if (url.includes('p404')) return { status: 404, body: { cancel: async () => {} } };
    if (url.includes('p402')) return { status: 402, body: { cancel: async () => {} } };
    if (url.includes('p302')) return { status: 302, body: { cancel: async () => {} } };
    return { status: 200, body: { cancel: async () => {} } };
  };
  const modelManager = {
    readModelsJson: () => ({
      providers: {
        p404: { api: 'openai-completions', baseUrl: 'https://p404.example/v1' },
        p402: { api: 'openai-completions', baseUrl: 'https://p402.example/v1' },
        p302: { api: 'openai-completions', baseUrl: 'https://p302.example/v1' },
        pAuth: { api: 'openai-completions', baseUrl: 'https://pauth.example/v1' },
      },
    }),
    runtime: {
      getAuth: async (pid) => (pid === 'pAuth' ? { auth: { apiKey: 'sk-from-runtime-auth' } } : undefined),
    },
    getActive: () => null,
  };
  const monitor = new ProviderHealthMonitor({ modelManager, fetchImpl, timeoutMs: 2000 });
  await monitor.pingAll({ reason: 'manual' });

  for (const call of seenOpts) assert.equal(call.opts.redirect, 'error');
  const authCall = seenOpts.find((c) => c.url.includes('pauth.example'));
  assert.equal(authCall.opts.headers.authorization, 'Bearer sk-from-runtime-auth');
  assert.equal(monitor.getStatus('pAuth').ok, true);
  for (const pid of ['p404', 'p402', 'p302']) {
    assert.equal(monitor.getStatus(pid).ok, false, `${pid} must not be ok`);
    assert.equal(monitor.getStatus(pid).status, 'error');
  }
});

test('ProviderHealthMonitor uses auth.headers & auth.baseUrl for OAuth/custom headers and never sends raw $ENV or !cmd literals', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url, headers: opts.headers });
    return { status: 200, body: { cancel: async () => {} } };
  };
  const modelManager = {
    readModelsJson: () => ({
      providers: {
        anthOAuth: { api: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', apiKey: '$UNSET_ANTH_VAR' },
        cmdUnresolved: { api: 'openai-completions', baseUrl: 'https://cmd.example/v1', apiKey: '!echo secret-cmd' },
        envUnresolved: { api: 'openai-completions', baseUrl: 'https://envref.example/v1', apiKey: '$MISSING_API_KEY' },
      },
    }),
    runtime: {
      getAuth: async (pid) => {
        if (pid === 'anthOAuth') {
          return {
            auth: {
              headers: { Authorization: 'Bearer oauth-access-token', 'x-custom-hdr': 'yes' },
              baseUrl: 'https://oauth-proxy.example',
            },
          };
        }
        return undefined;
      },
    },
    getActive: () => null,
  };
  const monitor = new ProviderHealthMonitor({ modelManager, fetchImpl, timeoutMs: 2000 });
  await monitor.pingAll({ reason: 'manual' });

  const oauthReq = seen.find((r) => r.url.includes('oauth-proxy.example'));
  assert(oauthReq, 'Expected auth.baseUrl override to be used');
  assert.equal(oauthReq.url, 'https://oauth-proxy.example/v1/models');
  assert.equal(oauthReq.headers.authorization, 'Bearer oauth-access-token');
  assert.equal(oauthReq.headers['x-custom-hdr'], 'yes');
  assert.equal(oauthReq.headers['anthropic-version'], '2023-06-01');
  assert.equal(oauthReq.headers['x-api-key'], undefined);

  const cmdReq = seen.find((r) => r.url.includes('cmd.example'));
  assert.equal(cmdReq.headers.authorization, undefined, 'Must never send !cmd string as literal Bearer token');
  const envReq = seen.find((r) => r.url.includes('envref.example'));
  assert.equal(envReq.headers.authorization, undefined, 'Must never send $ENV_VAR string as literal Bearer token');
});

test('parseDiscoveredModels defaults reasoning to false, filters non-chat models, and raises maxTokens cap to 262144', () => {
  const models = parseDiscoveredModels({
    data: [
      { id: 'plain-unknown-chat', model_type: 'text', max_tokens: 131072 },
      { id: 'advertised-reasoner', supports_reasoning: true, max_output_tokens: 200000 },
      { id: 'k3.1-pro', max_tokens: 131072 },
      { id: 'text-embedding-3-large' },
      { id: 'whisper-1' },
      { id: 'tts-1-hd' },
      { id: 'dall-e-3' },
      { id: 'omni-moderation-latest' },
      { id: 'cohere-rerank-3.5' },
      { id: 'gpt-4o-audio-preview' },
      { id: 'image-gen-2' },
    ],
  }, { providerId: 'kimi-coding' });

  assert.deepEqual(models.map((m) => m.id), ['plain-unknown-chat', 'advertised-reasoner', 'k3.1-pro']);
  assert.equal(models[0].reasoning, false);
  assert.equal(models[0].maxTokens, 131072);
  assert.equal(models[1].reasoning, true);
  assert.equal(models[1].maxTokens, 200000);
  // Built-in catalog match sets reasoning: true and preserves 131072 maxTokens
  assert.equal(models[2].reasoning, true);
  assert.equal(models[2].maxTokens, 131072);
});
