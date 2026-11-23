import { Bot } from 'grammy';
import pino from 'pino';
import { loadConfig } from './config.js';
import { buildPrompt } from './prompt.js';
import { loadToolInstructions } from './tool-instructions.js';
import { ChatContext } from './context.js';
import { AdminDatabase } from './database.js';
import { SituationDetector } from './triggers/index.js';
import { Moderation } from './moderation.js';
import { HarnessAgent } from './agent.js';
import { PiModelManager } from './model-manager.js';
import { ProviderHealthMonitor } from './provider-health.js';
import { WorkerClient } from './worker-client.js';
import { TelegramController } from './telegram.js';
import { BotReportManager } from './reports.js';
import { LinkSafetyChecker, createGoogleSafeBrowsingProvider, createUrlhausProvider } from './link-safety.js';

const config = loadConfig();
const logger = pino({ level: config.LOG_LEVEL, redact: ['token', 'apiKey', 'authorization', 'password'] });
const prompt = buildPrompt(config);
loadToolInstructions(config);
const bot = new Bot(config.TELEGRAM_BOT_TOKEN, { client: { timeoutSeconds: 35 } });
const modelManager = await PiModelManager.create(config);
const database = new AdminDatabase(config.DATABASE_PATH, config.ownerIds, config.staffIds);
const context = new ChatContext({ maxChats: config.MAX_TRACKED_CHATS, maxMessages: config.MAX_MESSAGES_PER_CHAT,
  maxTotalMessages: config.MAX_TOTAL_CONTEXT_MESSAGES, retentionMs: config.CONTEXT_RETENTION_MS });
const detector = new SituationDetector({ threshold: config.TRIGGER_THRESHOLD, cooldownMs: config.TRIGGER_COOLDOWN_MS,
  windowMs: config.TRIGGER_WINDOW_MS, retentionMs: config.TRIGGER_RETENTION_MS, maxUsers: config.MAX_TRACKED_USERS,
  rules: config.triggerRules, ocrUrgentMinConfidence: config.OCR_URGENT_MIN_CONFIDENCE,
  repeatMinMessages: config.SPAM_REPEAT_MESSAGES, ladderMinMessages: config.SPAM_LADDER_MESSAGES,
  voiceSequenceMinMessages: config.VOICE_SEQUENCE_MESSAGES,
  rateWindowMs: config.FLOOD_RATE_WINDOW_MS, rateMinMessages: config.FLOOD_RATE_MIN_MESSAGES,
  volumeWindowMs: config.VOLUME_WINDOW_MS, volumeMinMessages: config.VOLUME_MIN_MESSAGES,
  volumeMinWords: config.VOLUME_MIN_WORDS });
const linkProviders = !config.LINK_CHECK_ENABLED ? [] : config.LINK_CHECK_PROVIDERS.map((name) => name === 'google_safe_browsing'
  ? createGoogleSafeBrowsingProvider({ apiKey: config.GOOGLE_SAFE_BROWSING_API_KEY })
  : createUrlhausProvider({ apiKey: config.URLHAUS_API_KEY || undefined }));
const linkSafety = linkProviders.length ? new LinkSafetyChecker({ providers: linkProviders,
  timeoutMs: config.LINK_CHECK_TIMEOUT_MS, maxUrls: config.LINK_CHECK_MAX_URLS,
  maxResponseBytes: config.LINK_CHECK_MAX_RESPONSE_BYTES, minConfirmations: config.LINK_CHECK_MIN_CONFIRMATIONS }) : null;
const worker = new WorkerClient(config);
const healthMonitor = new ProviderHealthMonitor({ modelManager, config, logger });
modelManager.setHealthMonitor(healthMonitor);
const reports = new BotReportManager({ config, database, api: bot.api, logger });
const moderation = new Moderation({ config, api: bot.api, database, reports });
const agent = new HarnessAgent({ config, prompt, context, moderation, worker, database, modelManager, reports, api: bot.api, logger });
const controller = new TelegramController({ bot, config, detector, context, agent, moderation, database, worker, linkSafety, modelManager, healthMonitor, reports, logger });
controller.install();
bot.catch(() => logger.error('Telegram update failed; sensitive payload omitted'));
let stopping = false;
const shutdown = async () => {
  if (stopping) return; stopping = true;
  try {
    healthMonitor.stop();
    if (bot.isRunning()) await bot.stop();
  } finally {
    try { await controller.stop(); } finally { database.close(); }
  }
};
process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
await bot.init();
if (bot.botInfo.first_name !== 'tali') {
  await bot.api.setMyName('tali').catch(() => logger.warn('Could not update Telegram display name to tali'));
}
await bot.api.setMyCommands([
  { command: 'help', description: 'Справка по Тали и возможностям' },
  { command: 'report', description: 'Позвать администраторов (лучше ответом)' },
  { command: 'status', description: 'Профиль, права, варны и статистика' },
  { command: 'reports', description: 'Отчёты по действиям бота и дэшка (L1/L2)' },
  { command: 'err', description: 'Сообщить об ошибке бота и сохранить логи (L1/L2)' },
  { command: 'errors', description: 'Список сохранённых отчётов об ошибках (L1/L2)' },
  { command: 'models', description: 'Настройки Тали: модели, effort, пинг, доступ (L1)' },
  { command: 'context', description: 'Контекст сессии и автокомпакт (L1)' },
]).catch(() => {});
if (bot.botInfo.can_read_all_group_messages === false) logger.warn('Bot privacy mode enabled: disable via BotFather /setprivacy to observe group context');
if (config.LLM_PROVIDER === 'opencode-go') logger.warn('OpenCode Go targets coding-agent traffic; verify plan suitability for Telegram moderation');
if (!config.LINK_CHECK_ENABLED) logger.warn('Link reputation checks disabled; no phishing protection is claimed');
else if (!config.LINK_CHECK_PROVIDERS.includes('google_safe_browsing')) logger.warn('URLhaus provides malware review only; no phishing-capable provider is configured');
logger.info({ promptTokens: prompt.tokens, model: config.LLM_MODEL, provider: config.LLM_PROVIDER }, 'Harness ready; awaiting Telegram updates');
healthMonitor.start();
await bot.start({ allowed_updates: ['message', 'edited_message', 'callback_query'], drop_pending_updates: true });
