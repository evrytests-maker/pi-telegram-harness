import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent as HttpsAgent } from 'node:https';
import { Bot } from 'grammy';
import pino from 'pino';
import { loadConfig, resolveBotToken } from './config.js';
import { buildPrompt } from './prompt.js';
import { loadToolInstructions } from './tool-instructions.js';
import { ChatContext } from './context.js';
import { AdminDatabase } from './database.js';
import { NotesDatabase } from './notes-db.js';
import { SituationDetector } from './triggers/index.js';
import { Moderation } from './moderation.js';
import { HarnessAgent } from './agent.js';
import { PiModelManager } from './model-manager.js';
import { ProviderHealthMonitor } from './provider-health.js';
import { WorkerClient } from './worker-client.js';
import { TelegramController } from './telegram.js';
import { BotReportManager } from './reports.js';
import { redactSecrets, registerRedactedSecrets } from './stream.js';
import { LinkSafetyChecker, createGoogleSafeBrowsingProvider, createUrlhausProvider } from './link-safety.js';

const MODERATOR_COMMANDS = [
  { command: 'ai', description: 'Задать вопрос Тали' },
  { command: 'id', description: 'Узнать ID чата' },
  { command: 'cancel', description: 'Отменить ввод настройки' },
  { command: 'marks', description: 'Сигналы детектора (L1/L2)' },
  { command: 'help', description: 'Справка по Тали и возможностям' },
  { command: 'report', description: 'Позвать администраторов (лучше ответом)' },
  { command: 'status', description: 'Профиль, права, варны и статистика' },
  { command: 'reports', description: 'Отчёты по действиям бота и дэшка (L1/L2)' },
  { command: 'err', description: 'Сообщить об ошибке бота и сохранить логи (L1/L2)' },
  { command: 'errors', description: 'Список сохранённых отчётов об ошибках (L1/L2)' },
  { command: 'db', description: 'Управление SQL-заметками чата (L1/L2)' },
  { command: 'shadow', description: 'Режим дэшки: тест автомодерации в бою (L1)' },
  { command: 'models', description: 'Настройки Тали: модели, effort, пинг, доступ (L1)' },
  { command: 'whitelist', description: 'Белый список групп и ЛС (L1)' },
  { command: 'context', description: 'Контекст сессии и автокомпакт (L1)' },
];

const UNIVERSAL_COMMANDS = [
  { command: 'ai', description: 'Задать вопрос Тали' },
  { command: 'id', description: 'Узнать ID чата' },
  { command: 'cancel', description: 'Отменить ввод настройки' },
  { command: 'help', description: 'Справка по Тали и возможностям' },
  { command: 'status', description: 'Профиль, права и статистика сессии' },
  { command: 'models', description: 'Настройки Тали: модели, effort, пинг, доступ (L1)' },
  { command: 'whitelist', description: 'Белый список групп и ЛС (L1)' },
  { command: 'context', description: 'Контекст сессии и автокомпакт (L1)' },
];

export function parseCliArgs(argv = process.argv.slice(2)) {
  let mode = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (arg === '--mode') {
      if (i + 1 >= argv.length || !argv[i + 1] || String(argv[i + 1]).startsWith('--')) {
        throw new Error('Missing value for --mode (expected "moderator" or "universal")');
      }
      mode = String(argv[i + 1]).trim();
      i += 1;
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length).trim();
      if (!mode) {
        throw new Error('Missing value for --mode (expected "moderator" or "universal")');
      }
    }
  }
  if (mode !== null && mode !== 'moderator' && mode !== 'universal') {
    throw new Error(`Invalid --mode "${mode}": expected "moderator" or "universal"`);
  }
  return { mode };
}

function resolveRuntimeConfig(configOrEnv, deps = {}) {
  const explicitMode = deps.mode ?? null;
  if (explicitMode !== null && explicitMode !== 'moderator' && explicitMode !== 'universal') {
    throw new Error(`Invalid BOT_MODE "${explicitMode}": expected "moderator" or "universal"`);
  }
  let config;
  if (!configOrEnv) {
    const baseEnv = deps.env || process.env;
    const envWithMode = explicitMode ? { ...baseEnv, BOT_MODE: explicitMode } : baseEnv;
    config = loadConfig(envWithMode);
  } else if (configOrEnv.adminIds instanceof Set) {
    config = configOrEnv;
  } else {
    const envWithMode = explicitMode ? { ...configOrEnv, BOT_MODE: explicitMode } : configOrEnv;
    config = loadConfig(envWithMode);
  }
  const botMode = explicitMode || config.BOT_MODE || 'moderator';
  if (botMode !== 'moderator' && botMode !== 'universal') {
    throw new Error(`Invalid BOT_MODE "${botMode}": expected "moderator" or "universal"`);
  }
  const activeToken = resolveBotToken({ ...config, BOT_MODE: botMode });
  if (!activeToken) {
    throw new Error(
      botMode === 'universal'
        ? 'Invalid .env: UNIVERSAL_TELEGRAM_BOT_TOKEN or TELEGRAM_BOT_TOKEN is required when BOT_MODE=universal'
        : 'Invalid .env: TELEGRAM_BOT_TOKEN: Required',
    );
  }
  if (config.BOT_MODE !== botMode || config.activeBotToken !== activeToken) {
    config = { ...config, BOT_MODE: botMode, activeBotToken: activeToken };
  }
  return { config, botMode, activeToken };
}

export async function createBotApp(configOrEnv = null, deps = {}) {
  const { config, botMode, activeToken } = resolveRuntimeConfig(configOrEnv, deps);
  const isUniversal = botMode === 'universal';

  registerRedactedSecrets([
    config.TELEGRAM_BOT_TOKEN,
    config.UNIVERSAL_TELEGRAM_BOT_TOKEN,
    activeToken,
    config.WORKER_TOKEN,
    config.LLM_API_KEY,
    config.GOOGLE_SAFE_BROWSING_API_KEY,
    config.URLHAUS_API_KEY,
  ]);
  const logger = deps.logger || pino({
    level: config.LOG_LEVEL || 'info',
    redact: ['token', '*.token', 'apiKey', '*.apiKey', 'authorization', '*.authorization', 'password', '*.password'],
  });
  const prompt = deps.prompt || buildPrompt(config, { mode: botMode });
  if (!deps.skipToolInstructions) {
    loadToolInstructions(config, { mode: botMode });
  }
  const bot = deps.bot || new Bot(activeToken, { client: {
    timeoutSeconds: 40,
    ...(process.env.NODE_USE_ENV_PROXY === '1' ? { baseFetchConfig: { agent: new HttpsAgent({ keepAlive: true, proxyEnv: process.env }) } } : {}),
  } });
  let modelManager = null;
  let notesDb = null;
  let database = null;
  let healthMonitor = null;
  let controller = null;
  const signalCleanups = [];
  let stopPromise = null;
  const shutdown = async () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      for (const cleanup of signalCleanups.splice(0)) {
        try { cleanup(); } catch { /* ignore */ }
      }
      try {
        healthMonitor?.stop?.();
        if (bot?.isRunning?.()) await bot.stop?.();
      } finally {
        try { await controller?.stop?.(); }
        finally {
          try { await modelManager?.settleCredentialWrites?.(); }
          finally {
            try { modelManager?.close?.(); }
            finally {
              try { database?.close?.(); }
              finally { notesDb?.close?.(); }
            }
          }
        }
      }
    })();
    return stopPromise;
  };

  try {
    modelManager = deps.modelManager || await PiModelManager.create(config);
    notesDb = deps.notesDb || new NotesDatabase({
      chatDbDir: config.CHAT_DATABASE_DIR,
      universalDbPath: config.UNIVERSAL_DATABASE_PATH,
      legacyDbPath: config.DATABASE_PATH,
      ownerIds: config.ownerIds,
      staffIds: config.staffIds,
      autoMigrate: true,
    });
    if (
      deps.notesDb
      && deps.migrate !== false
      && config.DATABASE_PATH
      && config.DATABASE_PATH !== ':memory:'
      && typeof notesDb.migrateFromLegacy === 'function'
      && !notesDb.lastMigration
    ) {
      notesDb.migrateFromLegacy(config.DATABASE_PATH);
    }

    if (isUniversal) {
      database = deps.database !== undefined ? deps.database : null;
    } else {
      database = deps.database || new AdminDatabase(config.DATABASE_PATH, config.ownerIds, config.staffIds, { notesDb });
      if (deps.database && typeof deps.database.attachNotesDatabase === 'function' && !deps.database.notesDb) {
        deps.database.attachNotesDatabase(notesDb);
      }
    }

    const context = deps.context || new ChatContext({
      maxChats: config.MAX_TRACKED_CHATS,
      maxMessages: config.MAX_MESSAGES_PER_CHAT,
      maxTotalMessages: config.MAX_TOTAL_CONTEXT_MESSAGES,
      retentionMs: config.CONTEXT_RETENTION_MS,
    });

    const detector = isUniversal
      ? null
      : (deps.detector !== undefined
        ? deps.detector
        : new SituationDetector({
          threshold: config.TRIGGER_THRESHOLD,
          cooldownMs: config.TRIGGER_COOLDOWN_MS,
          windowMs: config.TRIGGER_WINDOW_MS,
          retentionMs: config.TRIGGER_RETENTION_MS,
          maxUsers: config.MAX_TRACKED_USERS,
          rules: config.triggerRules,
          ocrUrgentMinConfidence: config.OCR_URGENT_MIN_CONFIDENCE,
          repeatMinMessages: config.SPAM_REPEAT_MESSAGES,
          ladderMinMessages: config.SPAM_LADDER_MESSAGES,
          voiceSequenceMinMessages: config.VOICE_SEQUENCE_MESSAGES,
          rateWindowMs: config.FLOOD_RATE_WINDOW_MS,
          rateMinMessages: config.FLOOD_RATE_MIN_MESSAGES,
          volumeWindowMs: config.VOLUME_WINDOW_MS,
          volumeMinMessages: config.VOLUME_MIN_MESSAGES,
          volumeMinWords: config.VOLUME_MIN_WORDS,
        }));

    let linkSafety = null;
    if (!isUniversal) {
      if (deps.linkSafety !== undefined) {
        linkSafety = deps.linkSafety;
      } else {
        const linkProviders = !config.LINK_CHECK_ENABLED
          ? []
          : config.LINK_CHECK_PROVIDERS.map((name) => (name === 'google_safe_browsing'
            ? createGoogleSafeBrowsingProvider({ apiKey: config.GOOGLE_SAFE_BROWSING_API_KEY })
            : createUrlhausProvider({ apiKey: config.URLHAUS_API_KEY || undefined })));
        linkSafety = linkProviders.length
          ? new LinkSafetyChecker({
            providers: linkProviders,
            timeoutMs: config.LINK_CHECK_TIMEOUT_MS,
            maxUrls: config.LINK_CHECK_MAX_URLS,
            maxResponseBytes: config.LINK_CHECK_MAX_RESPONSE_BYTES,
            minConfirmations: config.LINK_CHECK_MIN_CONFIRMATIONS,
          })
          : null;
      }
    }

    const worker = deps.worker || new WorkerClient(config);
    healthMonitor = deps.healthMonitor || new ProviderHealthMonitor({ modelManager, config, logger });
    modelManager?.setHealthMonitor?.(healthMonitor);

    const reports = isUniversal
      ? null
      : (deps.reports !== undefined ? deps.reports : new BotReportManager({ config, database, api: bot.api, logger }));
    const moderation = isUniversal
      ? null
      : (deps.moderation !== undefined ? deps.moderation : new Moderation({ config, api: bot.api, database, reports }));

    const agent = deps.agent || new HarnessAgent({
      config,
      botMode,
      prompt,
      context,
      moderation,
      worker,
      database,
      notesDb,
      modelManager,
      reports,
      api: bot.api,
      logger,
    });
    controller = deps.controller || new TelegramController({
      bot,
      config,
      botMode,
      detector,
      context,
      agent,
      moderation,
      database,
      notesDb,
      worker,
      linkSafety,
      modelManager,
      healthMonitor,
      reports,
      logger,
    });
    controller.install?.();
    bot.catch?.(() => logger.error('Telegram update failed; sensitive payload omitted'));

    await bot.init?.();
    if (bot.botInfo?.first_name !== 'tali') {
      await bot.api?.setMyName?.('tali')?.catch?.(() => logger.warn('Could not update Telegram display name to tali'));
    }
    const commands = isUniversal ? UNIVERSAL_COMMANDS : MODERATOR_COMMANDS;
    const scopes = [{ type: 'default' }, ...[...config.allowedChats].filter(id => id < 0).map(chat_id => ({ type: 'chat', chat_id }))];
    for (const scope of scopes) {
      for (const language_code of ['', 'ru']) {
        try { await bot.api?.setMyCommands?.(commands, { scope, language_code }); }
        catch (e) { logger.warn({ code: e.error_code, scope: scope.type }, 'Telegram command menu update failed'); }
      }
    }
    if (bot.botInfo?.can_read_all_group_messages === false) {
      logger.warn('Bot privacy mode enabled: disable via BotFather /setprivacy to observe group context');
    }
    if (config.LLM_PROVIDER === 'opencode-go') {
      logger.warn('OpenCode Go targets coding-agent traffic; verify plan suitability for Telegram moderation');
    }
    if (!isUniversal) {
      if (!config.LINK_CHECK_ENABLED) logger.warn('Link reputation checks disabled; no phishing protection is claimed');
      else if (!config.LINK_CHECK_PROVIDERS.includes('google_safe_browsing')) logger.warn('URLhaus provides malware review only; no phishing-capable provider is configured');
    }
    logger.info({ botMode, promptTokens: prompt.tokens, model: config.LLM_MODEL, provider: config.LLM_PROVIDER }, 'Harness ready; awaiting Telegram updates');

    let started = false;
    const start = async ({ startPolling = deps.startPolling ?? true } = {}) => {
      if (started || stopPromise) return;
      started = true;
      healthMonitor?.start?.();
      if (startPolling !== false) {
        await bot.start?.({ allowed_updates: ['message', 'edited_message', 'callback_query'], drop_pending_updates: !isUniversal, onStart: () => logger.info({ botMode }, 'Polling started') });
      }
    };

    if (deps.startPolling === true) {
      await start({ startPolling: true });
    }

    return {
      config,
      botMode,
      logger,
      prompt,
      bot,
      modelManager,
      healthMonitor,
      notesDb,
      database,
      context,
      detector,
      linkSafety,
      worker,
      reports,
      moderation,
      agent,
      controller,
      start,
      stop: shutdown,
      shutdown,
      _registerSignalCleanup: (fn) => { signalCleanups.push(fn); },
    };
  } catch (err) {
    await shutdown().catch(() => {});
    throw err;
  }
}

export async function startBot(configOrEnv = null, deps = {}) {
  const app = await createBotApp(configOrEnv, { ...deps, startPolling: false });
  if (deps.registerSignals !== false) {
    const onSignal = () => { void app.shutdown(); };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    app._registerSignalCleanup(() => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    });
  }
  try {
    await app.start({ startPolling: deps.startPolling ?? true });
  } catch (err) {
    await app.shutdown().catch(() => {});
    throw err;
  }
  return app;
}

function isEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isEntrypoint()) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const env = cli.mode ? { ...process.env, BOT_MODE: cli.mode } : process.env;
    const config = loadConfig(env);
    await startBot(config);
  } catch (error) {
    console.error(redactSecrets(error?.message || String(error)));
    process.exit(1);
  }
}
