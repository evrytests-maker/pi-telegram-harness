import { z } from 'zod';

export const CONTEXT_OUTPUT_RESERVE_TOKENS = 512;
export const INSTRUCTIONS_TOKEN_LIMIT = 2000;
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const bool = (fallback) => z.enum(['true', 'false']).default(String(fallback)).transform((v) => v === 'true');
const integer = (fallback, min, max) => z.coerce.number().int().min(min).max(max).default(fallback);
const ids = (value) => value.split(',').map((v) => v.trim()).filter(Boolean).map((v) => {
  if (!/^-?\d+$/.test(v) || !Number.isSafeInteger(Number(v))) throw new Error('IDs must be safe integers');
  return Number(v);
});
const piToolNames = new Set(['read', 'write', 'edit', 'bash', 'grep', 'find', 'ls']);
const piTools = (fallback) => z.string().default(fallback).transform((value) => value.split(',').map((v) => v.trim()).filter(Boolean))
  .refine((value) => value.length <= piToolNames.size && new Set(value).size === value.length && value.every((name) => piToolNames.has(name)),
    { message: 'Expected a unique comma-separated subset of read,write,edit,bash,grep,find,ls' });
const linkProviderNames = new Set(['google_safe_browsing', 'urlhaus']);
const linkProviders = z.string().default('google_safe_browsing').transform((value) => value.split(',').map((v) => v.trim()).filter(Boolean))
  .refine((value) => new Set(value).size === value.length && value.every((name) => linkProviderNames.has(name)),
    { message: 'Expected a unique comma-separated subset of google_safe_browsing,urlhaus' });

// Explicit, protocol-scoped subset of the compat fields consumed by Pi 1.5.2.
// Unknown fields and fields for another wire protocol are rejected instead of being ignored.
const compatSchemas = {
  'openai-completions': z.strictObject({
    maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']),
    supportsStore: z.boolean(), supportsUsageInStreaming: z.boolean(), supportsFinishReason: z.boolean(),
    supportsDeveloperRole: z.boolean(), supportsReasoningEffort: z.boolean(), supportsStrictMode: z.boolean(),
    requiresToolResultName: z.boolean(), requiresAssistantAfterToolResult: z.boolean(),
    requiresNonNullAssistantContent: z.boolean(), requiresToolsWithToolHistory: z.boolean(),
    requiresThinkingAsText: z.boolean(), requiresReasoningContentOnAssistantMessages: z.boolean(),
    supportsMidConvoSystemMessages: z.boolean(), supportsMidConvoToolAdditions: z.boolean(),
    thinkingFormat: z.enum(['openai', 'openrouter', 'deepseek', 'together', 'baseten', 'zai', 'qwen', 'qwen-chat-template', 'chat-template', 'string-thinking', 'ant-ling']),
    thinkingTokenBudgetField: z.enum(['thinking_token_budget', 'thinking_budget', 'thinking_budget_tokens']),
    supportsThinkingTokenBudget: z.boolean(), promptCacheKeyMode: z.enum(['auto', 'enabled', 'disabled']),
    sendSessionAffinityHeaders: z.boolean(), supportsLongCacheRetention: z.boolean(),
  }).partial(),
  'openai-responses': z.strictObject({
    supportsDeveloperRole: z.boolean(), supportsMidConvoSystemMessages: z.boolean(),
    promptCacheKeyMode: z.enum(['auto', 'enabled', 'disabled']), supportsLongCacheRetention: z.boolean(),
    supportsStrictMode: z.boolean(), supportsOpenAIGrammarTools: z.boolean(),
    supportsAdditionalTools: z.boolean(), supportsToolSearch: z.boolean(),
    supportsExplicitPromptCacheMode: z.boolean(), supportsMidConvoEffort: z.boolean(),
    supportsMaxOutputTokens: z.boolean(),
  }).partial(),
  'anthropic-messages': z.strictObject({
    supportsEagerToolInputStreaming: z.boolean(), supportsLongCacheRetention: z.boolean(),
    sendSessionAffinityHeaders: z.boolean(), sessionAffinityFormat: z.literal('openrouter'),
    supportsCacheControlOnTools: z.boolean(), supportsTemperature: z.boolean(),
    forceAdaptiveThinking: z.boolean(), allowEmptySignature: z.boolean(), supportsStrictTools: z.boolean(),
    supportsMidConvoEffort: z.boolean(), supportsMidConvoSystemMessages: z.boolean(),
    supportsMidConvoToolChanges: z.boolean(), supportsMessageThreads: z.boolean(),
  }).partial(),
};

function parseCompat(value, api) {
  let data;
  try { data = JSON.parse(value); } catch { throw new Error('LLM_COMPAT_JSON must be valid JSON'); }
  const parsed = compatSchemas[api].safeParse(data);
  if (!parsed.success) {
    throw new Error(`Invalid LLM_COMPAT_JSON for ${api}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  return parsed.data;
}

export function loadConfig(env = process.env) {
  const schema = z.object({
    TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[\w-]{20,}$/),
    ADMIN_IDS: z.string().min(1).transform(ids).refine((v) => v.length > 0 && v.every((n) => n > 0)),
    OWNER_IDS: z.string().default('').transform(ids).refine((v) => v.every((n) => n > 0)),
    SANDBOX_IDS: z.string().default('').transform(ids).refine((v) => v.every((n) => n > 0)),
    ADMIN_SENDER_CHAT_IDS: z.string().default('').transform(ids).refine((v) => v.every((n) => n < 0)),
    ALLOWED_CHAT_IDS: z.string().min(1).transform(ids).refine((v) => v.length > 0),
    ADMIN_USERNAMES: z.string().default('Vestnik_Base,VIDGERTEST'),
    LLM_PROVIDER: z.string().min(1).default('openai'),
    LLM_MODEL: z.string().min(1).default('gpt-4.1-mini'),
    LLM_API_KEY: z.string().min(1),
    LLM_BASE_URL: z.union([z.literal(''), z.url()]).default(''),
    LLM_API: z.enum(['openai-completions', 'openai-responses', 'anthropic-messages']).default('openai-completions'),
    LLM_THINKING_LEVEL: z.enum(THINKING_LEVELS).default('off'),
    LLM_CUSTOM_REASONING: bool(false),
    LLM_COMPAT_JSON: z.string().max(16384).default('{}'),
    LLM_CONTEXT_WINDOW: integer(128000, 8192, 2000000),
    LLM_MAX_OUTPUT_TOKENS: integer(1800, 128, 32768),
    LLM_MAX_TURNS: integer(8, 1, 20),
    LLM_TIMEOUT_MS: integer(180000, 5000, 600000),
    LLM_MAX_RETRIES: integer(3, 0, 5),
    LLM_RETRY_DELAY_MS: integer(1000, 100, 15000),
    LLM_FIRST_CHUNK_TIMEOUT_MS: integer(90000, 5000, 300000),
    LLM_STALL_TIMEOUT_MS: integer(45000, 5000, 300000),
    MAX_CONCURRENT_RUNS: integer(2, 1, 8),
    MAX_TOOL_CALLS: integer(18, 1, 50),
    INSTRUCTIONS_DIR: z.string().min(1).default('./instructions'),
    TRIGGER_THRESHOLD: integer(6, 2, 100),
    TRIGGER_COOLDOWN_MS: integer(60000, 1000, 3600000),
    TRIGGER_WINDOW_MS: integer(600000, 60000, 86400000),
    TRIGGER_RETENTION_MS: integer(86400000, 600000, 604800000),
    TRIGGER_RULES_JSON: z.string().default('[]'),
    TRIGGER_CONTEXT_BEFORE: integer(10, 1, 30),
    TRIGGER_CONTEXT_AFTER: integer(10, 0, 30),
    TRIGGER_CONTEXT_WAIT_MS: integer(10000, 0, 60000),
    SPAM_REPEAT_MESSAGES: integer(5, 2, 20),
    SPAM_LADDER_MESSAGES: integer(4, 2, 20),
    VOICE_SEQUENCE_MESSAGES: integer(6, 2, 20),
    FLOOD_RATE_WINDOW_MS: integer(60000, 1000, 600000),
    FLOOD_RATE_MIN_MESSAGES: integer(11, 2, 128),
    VOLUME_WINDOW_MS: integer(60000, 1000, 600000),
    VOLUME_MIN_MESSAGES: integer(20, 2, 128),
    VOLUME_MIN_WORDS: integer(2000, 100, 100000),
    OCR_URGENT_MIN_CONFIDENCE: z.coerce.number().min(0).max(100).default(80),
    CONTEXT_MESSAGES: integer(20, 1, 60),
    CONTEXT_MAX_MESSAGES: integer(150, 10, 500),
    CONTEXT_RETENTION_MS: integer(86400000, 600000, 604800000),
    MAX_TRACKED_CHATS: integer(100, 1, 500),
    MAX_TRACKED_USERS: integer(2000, 10, 20000),
    MAX_MESSAGES_PER_CHAT: integer(500, 30, 2000),
    MAX_TOTAL_CONTEXT_MESSAGES: integer(5000, 30, 20000),
    EXPLICIT_COOLDOWN_MS: integer(15000, 1000, 600000),
    OCR_ENABLED: bool(true),
    OCR_LANGUAGES: z.string().regex(/^[a-z]{3}(\+[a-z]{3})*$/).default('rus+eng'),
    OCR_MAX_BYTES: integer(6000000, 100000, 15000000),
    OCR_TIMEOUT_MS: integer(25000, 3000, 60000),
    OCR_MAX_QUEUE: integer(6, 1, 20),
    OCR_LANG_PATH: z.string().default('/opt/tessdata'),
    WORKER_URL: z.url().default('http://sandbox:8080'),
    WORKER_TOKEN: z.string().min(32),
    SANDBOX_ENABLED: bool(true),
    SANDBOX_TIMEOUT_MS: integer(8000, 1000, 15000),
    PI_WORKER_TOOLS: piTools('read,write,edit,bash,grep,find,ls'),
    PI_SESSION_MAX: integer(4, 1, 16),
    PI_SESSION_IDLE_MS: integer(1800000, 10000, 86400000),
    PI_MAX_FILE_BYTES: integer(4194304, 1024, 10485760),
    ALGORITHMIC_MUTE_ENABLED: bool(true),
    LINK_CHECK_ENABLED: bool(false),
    LINK_CHECK_PROVIDERS: linkProviders,
    GOOGLE_SAFE_BROWSING_API_KEY: z.string().max(512).default(''),
    URLHAUS_API_KEY: z.string().max(512).default(''),
    LINK_CHECK_MIN_CONFIRMATIONS: integer(1, 1, 4),
    LINK_CHECK_TIMEOUT_MS: integer(5000, 500, 15000),
    LINK_CHECK_MAX_URLS: integer(8, 1, 32),
    LINK_CHECK_MAX_QUEUE: integer(8, 1, 32),
    LINK_CHECK_MAX_RESPONSE_BYTES: integer(65536, 1024, 1048576),
    EMERGENCY_MUTE_ENABLED: bool(true),
    EMERGENCY_MUTE_SECONDS: integer(300, 60, 900),
    EMERGENCY_MAX_CONCURRENT: integer(3, 1, 8),
    EMERGENCY_PER_CHAT_MAX: integer(3, 1, 6),
    EMERGENCY_TIMEOUT_MS: integer(30000, 5000, 120000),
    EMERGENCY_LLM_PROVIDER: z.string().default('kimi-ai'),
    EMERGENCY_LLM_MODEL: z.string().default('k3.1-pro-highspeed'),
    EMERGENCY_LLM_THINKING_LEVEL: z.enum(THINKING_LEVELS).default('low'),
    ADMIN_PING_COOLDOWN_MS: integer(300000, 10000, 3600000),
    DATABASE_PATH: z.string().default('/data/moderation.sqlite'),
    PI_AGENT_DIR: z.string().default(''),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    SESSION_MAX_CONTEXT_TOKENS: integer(48000, 2000, 500000),
    SESSION_MAX_TURNS: z.coerce.number().int().refine((v) => v === 0 || (v >= 2 && v <= 100), { message: 'Expected 0 (unlimited) or integer 2..100' }).default(24),
    SESSION_AUTO_COMPACT: bool(true),
    SESSION_COMPACT_THRESHOLD_PCT: integer(80, 50, 95),
    SESSION_COMPACT_KEEP_TURNS: integer(6, 1, 30),
    SESSION_COMPACT_MODE: z.enum(['llm', 'trim']).default('llm'),
    SESSION_IDLE_RESET_MIN: integer(60, 0, 1440),
    CHAT_QUEUE_MAX: integer(5, 1, 20),
    PROVIDER_PING_ENABLED: bool(true),
    PROVIDER_PING_INTERVAL_MS: integer(300000, 15000, 3600000),
    PROVIDER_PING_TIMEOUT_MS: integer(8000, 1000, 30000),
  });
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Never include supplied values (especially credentials) in startup errors.
    throw new Error(`Invalid .env: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const c = parsed.data;
  let triggerRules;
  try { triggerRules = JSON.parse(c.TRIGGER_RULES_JSON); } catch { throw new Error('TRIGGER_RULES_JSON must be valid JSON'); }
  if (!Array.isArray(triggerRules)) throw new Error('TRIGGER_RULES_JSON must be an array');
  if (c.CONTEXT_MAX_MESSAGES < c.CONTEXT_MESSAGES) throw new Error('CONTEXT_MAX_MESSAGES must be >= CONTEXT_MESSAGES');
  if (c.LLM_CONTEXT_WINDOW <= c.LLM_MAX_OUTPUT_TOKENS + CONTEXT_OUTPUT_RESERVE_TOKENS + INSTRUCTIONS_TOKEN_LIMIT) {
    throw new Error(`LLM_CONTEXT_WINDOW must exceed LLM_MAX_OUTPUT_TOKENS + ${CONTEXT_OUTPUT_RESERVE_TOKENS} output reserve + ${INSTRUCTIONS_TOKEN_LIMIT} instruction tokens`);
  }
  const llmCompat = parseCompat(c.LLM_COMPAT_JSON, c.LLM_API);
  if (!c.LLM_BASE_URL && Object.keys(llmCompat).length) throw new Error('LLM_COMPAT_JSON is supported only for a custom LLM_BASE_URL');
  if (!c.LLM_BASE_URL && c.LLM_CUSTOM_REASONING) throw new Error('LLM_CUSTOM_REASONING is supported only for a custom LLM_BASE_URL');
  if (c.LINK_CHECK_MIN_CONFIRMATIONS > 1) {
    throw new Error('LINK_CHECK_MIN_CONFIRMATIONS must be 1: Google Safe Browsing is the only phishing-capable provider');
  }
  if (c.LINK_CHECK_ENABLED) {
    if (!c.LINK_CHECK_PROVIDERS.length) throw new Error('LINK_CHECK_PROVIDERS must not be empty when link checks are enabled');
    if (c.LINK_CHECK_PROVIDERS.includes('google_safe_browsing') && !c.GOOGLE_SAFE_BROWSING_API_KEY) {
      throw new Error('GOOGLE_SAFE_BROWSING_API_KEY is required when google_safe_browsing is enabled');
    }
    if (c.LINK_CHECK_PROVIDERS.includes('urlhaus') && !c.URLHAUS_API_KEY) {
      throw new Error('URLHAUS_API_KEY is required when urlhaus is enabled');
    }
  }
  const ownerList = c.OWNER_IDS.length ? c.OWNER_IDS : c.ADMIN_IDS;
  return {
    ...c,
    llmCompat,
    adminIds: new Set(c.ADMIN_IDS),
    ownerIds: new Set(ownerList),
    configuredOwnerIds: new Set(c.OWNER_IDS),
    sandboxIds: new Set(c.SANDBOX_IDS),
    adminSenderChatIds: new Set(c.ADMIN_SENDER_CHAT_IDS),
    staffIds: new Set([...c.ADMIN_IDS, ...ownerList, ...c.ADMIN_SENDER_CHAT_IDS]),
    allowedChats: new Set(c.ALLOWED_CHAT_IDS),
    adminUsernames: c.ADMIN_USERNAMES.split(',').map((s) => s.trim().replace(/^@/, '')).filter((s) => /^[a-zA-Z0-9_]{5,32}$/.test(s)),
    triggerRules,
  };
}
