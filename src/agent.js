import { basename } from 'node:path';
import { InputFile } from 'grammy';
import { Agent } from '@earendil-works/pi-agent-core';
import { contentText, createModels, createProvider, clampThinkingLevel, getSupportedThinkingLevels, normalizeContext } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { modelContext } from './context.js';
import { buildPrompt } from './prompt.js';
import { loadToolInstructions, defineTool } from './tool-instructions.js';
import { REASONS, canUnlockBan } from './moderation.js';
import { searchDuckDuckGo, readWebsite } from './web.js';
import { allowedPiTools, createPiTools } from './pi-tools.js';
import { createAdminDatabaseTool } from './database-tool.js';
import { CONTEXT_OUTPUT_RESERVE_TOKENS, INSTRUCTIONS_TOKEN_LIMIT } from './config.js';
import { extractRetryAfterSec, formatDateRu } from './util.js';
import { redactSecrets, toolStatusLabel } from './stream.js';
import { streamWithRetry } from './stream-retry.js';
import { ChatSessionManager, estimateTokens } from './chat-session.js';

const string = (maxLength = 500) => ({ type: 'string', maxLength });
const number = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const category = { type: 'string', enum: Object.keys(REASONS) };

function sanitizeTelegramFilename(name, fallback = 'file') {
  const base = basename(String(name || '').replace(/\\/g, '/')).replace(/[\r\n\0/\\]+/g, '_').trim();
  return (base && base !== '.' && base !== '..' ? base : fallback).slice(0, 128);
}

export function pickEmergencyThinkingLevel(model, currentLevel = 'off') {
  if (!model) return currentLevel;
  const effective = clampThinkingLevel(model, currentLevel);
  if (['off', 'minimal', 'low'].includes(effective)) return effective;
  const supported = getSupportedThinkingLevels(model);
  if (supported.includes('low')) return 'low';
  if (supported.includes('minimal')) return 'minimal';
  if (supported.includes('off')) return 'off';
  return supported[0] || effective;
}

export function createModelRuntime(config) {
  const identity = { userAgent: { custom: 'pi-telegram-harness/1.0' }, attribution: { name: 'pi-telegram-harness', url: 'https://pi.dev' } };
  let models; let model;
  if (config.LLM_BASE_URL) {
    if (config.LLM_PROVIDER === 'opencode-go') throw new Error('For opencode-go leave LLM_BASE_URL empty to preserve official session handling');
    const trimmed = config.LLM_BASE_URL.replace(/\/+$/u, '');
    const baseUrl = config.LLM_API === 'openai-completions'
      ? trimmed.replace(/\/chat\/completions$/iu, '')
      : config.LLM_API === 'anthropic-messages'
        ? trimmed.replace(/\/v1\/messages$/iu, '').replace(/\/messages$/iu, '').replace(/\/v1$/iu, '')
        : trimmed.replace(/\/responses$/iu, '');
    models = createModels({ identity });
    model = { id: config.LLM_MODEL, name: config.LLM_MODEL, api: config.LLM_API, provider: 'custom', baseUrl,
      reasoning: config.LLM_CUSTOM_REASONING,
      input: ['text', 'image'], contextWindow: config.LLM_CONTEXT_WINDOW, maxTokens: config.LLM_MAX_OUTPUT_TOKENS,
      ...(Object.keys(config.llmCompat || {}).length ? { compat: config.llmCompat } : {}),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
    const api = { 'openai-completions': openAICompletionsApi, 'openai-responses': openAIResponsesApi, 'anthropic-messages': anthropicMessagesApi };
    models.setProvider(createProvider({ id: 'custom', models: [model], auth: { apiKey: { name: 'Explicit .env key', resolve: async () => ({ auth: { apiKey: config.LLM_API_KEY } }) } },
      api: { [config.LLM_API]: api[config.LLM_API]() } }));
  } else {
    models = builtinModels({ identity });
    model = models.getModel(config.LLM_PROVIDER, config.LLM_MODEL);
    if (!model) throw new Error('LLM_MODEL not in Pi catalog: choose a supported model or set LLM_BASE_URL and LLM_API for a custom endpoint');
    if (config.LLM_MAX_OUTPUT_TOKENS > model.maxTokens) {
      throw new Error(`LLM_MAX_OUTPUT_TOKENS exceeds the selected catalog model limit of ${model.maxTokens}`);
    }
  }
  const thinkingLevel = config.LLM_THINKING_LEVEL || 'off';
  const supportedThinkingLevels = getSupportedThinkingLevels(model);
  if (!supportedThinkingLevels.includes(thinkingLevel)) {
    throw new Error(`LLM_THINKING_LEVEL is unsupported by the selected model; choose one of: ${supportedThinkingLevels.join(', ')}`);
  }
  const effectiveContextWindow = Math.min(config.LLM_CONTEXT_WINDOW, model.contextWindow);
  if (effectiveContextWindow <= config.LLM_MAX_OUTPUT_TOKENS + CONTEXT_OUTPUT_RESERVE_TOKENS + INSTRUCTIONS_TOKEN_LIMIT) {
    throw new Error('Selected model context window is too small for output, response reserve, and the instruction budget');
  }
  return { models, model };
}

function extractReadablePromptSnippet(msg) {
  const raw = Array.isArray(msg?.content)
    ? contentText(msg.content.filter((b) => b?.type === 'text' && typeof b.text === 'string'))
    : String(msg?.content || '');
  if (msg?.role !== 'user') return raw;
  try {
    const parsed = JSON.parse(raw);
    const meta = parsed?.trustedServerMetadata;
    const rows = parsed?.untrustedTelegramData?.messages || [];
    const cur = parsed?.untrustedTelegramData?.currentMessage;
    const lines = rows.map((m) => `${m.name || m.username || m.userId}: ${m.text || ''}`);
    if (cur && !rows.some((m) => m.messageId === cur.messageId)) {
      lines.push(`${cur.name || cur.username || cur.userId}: ${cur.text || ''}`);
    }
    const roleTag = meta?.requesterRole ? `[${meta.requesterRole}] ` : '';
    return `${roleTag}${lines.join('\n')}`.trim() || raw;
  } catch {
    return raw;
  }
}

export class HarnessAgent {
  constructor({ config, prompt, context, moderation, worker, database, runtime, modelManager, chatSessions, reports = null, api, logger }) {
    Object.assign(this, { config, prompt, context, moderation, worker, database, modelManager, reports, api, logger });
    this.runtime = runtime || (modelManager ? null : createModelRuntime(config));
    this.piSessions = new Map();
    this.chatSessions = chatSessions || new ChatSessionManager({
      config,
      getSettings: () => this.modelManager?.getSessionSettings?.(),
      summarizeFn: (params) => this._summarizeSession(params),
    });
  }

  _getActiveRuntime() {
    return this.modelManager
      ? this.modelManager.getActive()
      : { ...this.runtime, thinkingLevel: clampThinkingLevel(this.runtime.model, this.config.LLM_THINKING_LEVEL || 'off'), isPiManaged: false };
  }

  _getEmergencyRuntime() {
    if (this.modelManager && typeof this.modelManager.getEmergencyActive === 'function') {
      return this.modelManager.getEmergencyActive();
    }
    const active = this._getActiveRuntime();
    return {
      ...active,
      thinkingLevel: pickEmergencyThinkingLevel(active.model, active.thinkingLevel),
      isEmergencyModel: false,
    };
  }

  _budgetContext(active = this._getActiveRuntime()) {
    const c = this.config;
    const { model, isPiManaged } = active;
    const contextLimit = isPiManaged && model?.contextWindow
      ? model.contextWindow
      : Math.min(c.LLM_CONTEXT_WINDOW, model?.contextWindow || c.LLM_CONTEXT_WINDOW);
    const maxOut = isPiManaged && model?.maxTokens
      ? Math.min(model.maxTokens, Math.max(c.LLM_MAX_OUTPUT_TOKENS, 16384))
      : Math.min(c.LLM_MAX_OUTPUT_TOKENS, model?.maxTokens || c.LLM_MAX_OUTPUT_TOKENS);
    return { model, contextLimit, maxOut };
  }

  getSessionStats(chatId, threadId = 0) {
    return this.chatSessions.getSessionStats(chatId, threadId, this._budgetContext());
  }

  async compactSession(chatId, threadId = 0) {
    return this.chatSessions.compactSession(chatId, threadId, this._budgetContext());
  }

  resetSession(chatId, threadId = 0) {
    this.closePiSession(chatId, threadId).catch(() => {});
    return this.chatSessions.resetSession(chatId, threadId);
  }

  markMessageSeen(chatId, threadId = 0, messageId) {
    this.chatSessions.markMessageSeen(chatId, threadId, messageId);
  }

  async closePiSession(chatId, threadId = 0) {
    const prefix = `${chatId}:${threadId || 0}:`;
    const exact = `${chatId}:${threadId || 0}`;
    const toClose = [];
    for (const [k, id] of [...this.piSessions.entries()]) {
      if (k === exact || k.startsWith(prefix)) {
        this.piSessions.delete(k);
        toClose.push(id);
      }
    }
    if (toClose.length && typeof this.worker?.closePiSession === 'function') {
      await Promise.allSettled(toClose.map((id) => this.worker.closePiSession(id)));
    }
  }

  async close() {
    const ids = [...this.piSessions.values()];
    this.piSessions.clear();
    if (typeof this.worker?.closePiSession === 'function') {
      await Promise.allSettled(ids.map((id) => this.worker.closePiSession(id)));
    }
  }

  async _summarizeSession({ existingSummary, messages, model, maxTokens = 400, signal }) {
    const active = this._getActiveRuntime();
    const targetModel = model || active.model;
    const models = active.models;
    if (!models?.streamSimple || !targetModel) {
      throw new Error('Model runtime unavailable for compaction');
    }
    const parts = [];
    if (existingSummary) parts.push(`Предыдущая сводка:\n${existingSummary}`);
    const transcript = (messages || [])
      .map((m) => `${m.role === 'assistant' ? 'Тали' : 'Чат'}: ${extractReadablePromptSnippet(m)}`)
      .join('\n\n');
    if (transcript) parts.push(`Новые реплики для сжатия:\n${transcript}`);
    const systemPrompt = 'Сожми историю диалога чата в краткую сводку на русском языке (строго до 800 токенов). Сохрани факты, участников, темы, договорённости и текущий контекст. Не включай HTML, JSON и технические метаданные. Отвечай только текстом сводки.';
    const ctx = normalizeContext({
      systemPrompt,
      messages: [{ role: 'user', content: [{ type: 'text', text: parts.join('\n\n') }], timestamp: Date.now() }],
    });
    const compactThinking = clampThinkingLevel(targetModel, 'low');
    const useReasoning = compactThinking && compactThinking !== 'off';
    const effectiveMaxTokens = useReasoning ? Math.max(maxTokens, 2048) : maxTokens;
    const stream = models.streamSimple(targetModel, ctx, {
      ...(active.isPiManaged ? {} : { apiKey: this.config.LLM_API_KEY }),
      ...(useReasoning ? { reasoning: compactThinking } : {}),
      maxTokens: effectiveMaxTokens,
      signal,
    });
    const result = await stream.result();
    if (result?.stopReason === 'error' || result?.stopReason === 'aborted') {
      throw new Error(result.errorMessage || 'Compaction summary failed');
    }
    const text = contentText(
      (result?.content || []).filter((b) => b?.type === 'text' && typeof b.text === 'string'),
    ).trim();
    if (!text) throw new Error('Empty compaction summary');
    return text;
  }

  async run(run) {
    const c = this.config; let calls = 0; let turns = 0;
    const prompt = buildPrompt(c);
    const toolInstructions = loadToolInstructions(c);
    const tool = (...args) => defineTool(toolInstructions, ...args);
    const emergencyMode = Boolean(run.emergencyMode);
    const active = emergencyMode ? this._getEmergencyRuntime() : this._getActiveRuntime();
    const { models, model, isPiManaged } = active;
    const thinkingLevel = emergencyMode
      ? (active.isEmergencyModel ? active.thinkingLevel : pickEmergencyThinkingLevel(model, active.thinkingLevel))
      : active.thinkingLevel;
    const { contextLimit, maxOut: baseMaxOut } = this._budgetContext(active);
    const maxOut = emergencyMode ? Math.min(baseMaxOut, thinkingLevel !== 'off' ? 4096 : 1024) : baseMaxOut;
    run.isCurrent = () => this.context.isCurrent(run.message);
    run.visibleMessageIds = new Set();
    if (Number.isSafeInteger(run.message.messageId)) run.visibleMessageIds.add(run.message.messageId);
    if (Number.isSafeInteger(run.message.replyToMessageId)) run.visibleMessageIds.add(run.message.replyToMessageId);
    run.getMessageById = (id) => this.context.getMessage(run.message.chatId, id);
    run.getChatMessages = () => (typeof this.context.getAll === 'function'
      ? this.context.getAll(run.message.chatId, { threadId: run.message.threadId || 0 })
      : this.context.get(run.message.chatId, { limit: c.MAX_MESSAGES_PER_CHAT ?? 500, threadId: run.message.threadId || 0 }));
    run.onMessagesDeleted = (ids) => this.context.removeMessages?.(run.message.chatId, ids);
    const isPrivateChat = run.message.chatType === 'private';
    // 3-tier access control (L4 removed; all participants default to L3 with isolated sandbox access):
    // Level 1 (owner): full control (moderation, /models, /context, /shadow, /db, admin_database, reports, sandbox + send_file).
    // Level 2 (admin + trusted ADMIN_SENDER_CHAT_IDS): moderation + delete_message + reports + /db & admin_database + sandbox + send_file.
    // Level 3 (default for all participants): casual chat + vision + web/context + isolated sandbox container + send_file (no moderation or SQL DB).
    const isTrustedAdminChat = Boolean(
      !run.message.isAutomaticForward
      && Number.isSafeInteger(run.message.senderChatId)
      && c.adminSenderChatIds?.has(run.message.senderChatId),
    );
    const isOwner = !run.message.anonymous && (run.isOwner === true
      || (run.isOwner === undefined && run.isAdmin === true
        && (!c.configuredOwnerIds?.size || Boolean(c.ownerIds?.has(run.message.userId)))));
    const isAdmin = isOwner || isTrustedAdminChat || (!run.message.anonymous && Boolean(run.isAdmin));
    const hasSandbox = isAdmin || !run.message.isAutomaticForward;
    const accessLevel = isOwner ? 1 : isAdmin ? 2 : 3;
    const requesterRole = isOwner ? 'owner' : isAdmin ? 'admin' : 'sandbox';
    const staffCheck = (id) => c.adminIds.has(id) || Boolean(c.ownerIds?.has(id)) || Boolean(c.adminSenderChatIds?.has(id));
    const banUnlocked = canUnlockBan({
      ...run,
      isAdmin,
      message: { ...run.message, isTrustedAdminChat },
    }, staffCheck);
    const tools = [
      tool('read_context', {
        limit: number(1, c.CONTEXT_MAX_MESSAGES), before: number(1, Number.MAX_SAFE_INTEGER),
      }, ['limit'], ({ limit, before }) => {
        const rows = this.context.get(run.message.chatId, {
          limit,
          before,
          through: emergencyMode ? Infinity : run.message.messageId,
          threadId: run.message.threadId,
        });
        rows.forEach((m) => {
          run.visibleUserIds.add(m.userId);
          if (Number.isSafeInteger(m.messageId)) run.visibleMessageIds.add(m.messageId);
        });
        return { untrusted: true, messages: modelContext(rows), note: 'Only previously observed, retained messages are available' };
      }),
    ];
    if (!emergencyMode) {
      tools.push(
        tool('web_search', { query: string(300) }, ['query'],
          ({ query }, signal) => searchDuckDuckGo(query, signal)),
        tool('read_web', { url: string(2000) }, ['url'],
          ({ url }, signal) => readWebsite(url, signal)),
      );
    }
    // Moderation tools are available during automatic detector runs or explicit staff requests
    // in group chats (never to L3/L4 users). delete_message is also available to staff in private DMs.
    // Autonomous bans are disabled at the system level: request_moderation never exposes 'ban'.
    const canGroupModerate = !isPrivateChat && (!run.explicit || isAdmin || emergencyMode || run.decision?.shouldInvoke);
    const canDeleteMessages = canGroupModerate || (isPrivateChat && !emergencyMode && run.explicit && isAdmin);
    if (canGroupModerate) {
      tools.push(
        tool('ping_admin', { category }, ['category'],
          ({ category: reason }) => this.moderation.ping(run, reason)),
        tool('emergency_mute',
          {
            category: { type: 'string', enum: ['threat', 'personal_data', 'mother_insult'] },
            deleteMessage: { type: 'boolean' },
          },
          ['category'],
          ({ category: reason, deleteMessage }) => this.moderation.emergencyMute(run, reason, { deleteMessage })),
        tool('moderate_mute',
          {
            userId: number(1, Number.MAX_SAFE_INTEGER),
            category,
            seconds: number(60, 1209600),
            deleteMessage: { type: 'boolean' },
            reason: string(240),
          },
          ['category'],
          (args) => this.moderation.llmMute(run, args)),
      );
    }
    if (canDeleteMessages) {
      tools.push(
        tool('delete_message', {
          messageId: number(1, Number.MAX_SAFE_INTEGER),
          messageIds: { type: 'array', items: number(1, Number.MAX_SAFE_INTEGER), minItems: 1, maxItems: 1000 },
          userId: number(1, Number.MAX_SAFE_INTEGER),
          all: { type: 'boolean' },
          lastCount: number(1, 1000),
          fromMessageId: number(1, Number.MAX_SAFE_INTEGER),
          toMessageId: number(1, Number.MAX_SAFE_INTEGER),
          includeCurrent: { type: 'boolean' },
          reason: string(300),
          category,
        }, [], (args) => this.moderation.deleteMessages({
          ...run,
          isAdmin,
          isOwner,
          message: { ...run.message, isTrustedAdminChat },
        }, args)),
      );
    }
    if (canGroupModerate) {
      tools.push(
        tool('request_moderation', {
          action: { type: 'string', enum: ['warn', 'mute', 'delete'] }, userId: number(1, Number.MAX_SAFE_INTEGER),
          category, seconds: number(30, 31536000),
        }, ['action', 'userId', 'category'], (args) => this.moderation.propose(run, args)),
      );
    }
    if (!isPrivateChat && !emergencyMode && run.explicit && isAdmin) {
      // Ban/unban actions unlock ONLY when a configured admin/owner explicitly orders a ban.
      const staffActions = banUnlocked
        ? ['mute', 'warn', 'ban', 'unmute', 'unban', 'clearwarns']
        : ['mute', 'warn', 'unmute', 'clearwarns'];
      tools.push(
        tool('staff_moderate', {
          action: { type: 'string', enum: staffActions },
          userId: number(1, Number.MAX_SAFE_INTEGER),
          seconds: number(30, 31536000),
          untilIso: string(64),
          reason: string(500),
        }, ['action', 'userId'], (args) => this.moderation.staffModerate({
          ...run,
          isAdmin,
          isOwner,
          message: { ...run.message, isTrustedAdminChat },
        }, args)),
      );
    }
    if (!emergencyMode && run.explicit && isAdmin && this.reports) {
      tools.push(
        tool('bot_reports', {
          action: { type: 'string', enum: ['summary', 'list', 'export_file', 'list_errors', 'read_error'] },
          chatId: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
          hours: number(0, 8760),
          mode: { type: 'string', enum: ['all', 'executed', 'shadow'] },
          limit: number(1, 200),
          reportId: string(140),
        }, ['action'], async ({ action, chatId, hours = 24, mode = 'all', limit = 30, reportId }) => {
          const filterChat = Number.isSafeInteger(chatId) ? chatId : null;
          const filterMode = mode === 'executed' || mode === 'shadow' ? mode : null;
          if (action === 'summary') {
            return this.reports.getActionSummary({ chatId: filterChat, hours, mode: filterMode, limit: Math.min(limit, 50) });
          }
          if (action === 'list') {
            const sinceMs = hours > 0 ? Date.now() - hours * 3600000 : null;
            return {
              shadowModeActive: this.reports.isShadowMode(),
              actions: this.reports.queryActions({ chatId: filterChat, mode: filterMode, sinceMs, limit }),
            };
          }
          if (action === 'export_file') {
            const reportText = this.reports.formatReportText({ chatId: filterChat, hours, mode: filterMode, limit: 500, full: true });
            if (this.api && typeof this.api.sendDocument === 'function') {
              const filename = `tali-report-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`;
              const buffer = Buffer.from(reportText, 'utf8');
              const sent = await this.api.sendDocument(run.message.chatId, new InputFile(buffer, filename), {
                ...(run.message.threadId ? { message_thread_id: run.message.threadId } : {}),
                ...(run.message.messageId ? { reply_parameters: { message_id: run.message.messageId, allow_sending_without_reply: true } } : {}),
                caption: 'Полный отчёт по действиям Тали',
              });
              run.filesSent = (run.filesSent || 0) + 1;
              return { exported: true, sentAsFile: true, filename, bytes: buffer.length, messageId: sent?.message_id ?? null };
            }
            return { exported: true, sentAsFile: false, text: reportText.slice(0, 8000) };
          }
          if (action === 'list_errors') {
            return {
              reportsDir: this.reports.reportsDir,
              reports: this.reports.listErrorReports({ chatId: filterChat, limit: Math.min(limit, 50) }),
            };
          }
          if (action === 'read_error') {
            if (!reportId) throw new Error('reportId is required for read_error.');
            const loaded = this.reports.readErrorReport(reportId);
            return {
              reportId: loaded.reportId,
              filename: loaded.filename,
              size: loaded.size,
              content: loaded.content.slice(0, 12000),
              truncated: loaded.content.length > 12000,
            };
          }
          throw new Error('Unknown bot_reports action.');
        }),
      );
    }
    if (!emergencyMode && run.explicit && isAdmin) {
      if (!this.database) throw new Error('Administrator database is not configured');
      tools.push(createAdminDatabaseTool(toolInstructions, this.database, {
        ...run,
        isAdmin,
        isOwner,
        message: { ...run.message, isTrustedAdminChat },
      }));
    }
    // Sandbox workspace task tools (bash/files/send_file) are available to explicit requests (Levels 1-3) when enabled.
    // Initialization is lazy: the worker session is created/extended only upon the first actual Pi tool or send_file call.
    const piActorId = isTrustedAdminChat ? run.message.senderChatId : (run.message.userId || run.message.senderChatId || 0);
    const chatKey = `${run.message.chatId}:${run.message.threadId || 0}:${piActorId}`;
    const allowedPi = (!emergencyMode && run.explicit && hasSandbox) ? allowedPiTools(c) : [];
    const cachedPiSessionId = allowedPi.length ? this.piSessions.get(chatKey) : undefined;
    const pi = await createPiTools({
      worker: this.worker,
      instructions: toolInstructions,
      allowed: allowedPi,
      sessionId: cachedPiSessionId,
      lazy: true,
      onSessionCreated: (id) => {
        this.piSessions.set(chatKey, id);
        while (this.piSessions.size > 32) {
          const oldestKey = this.piSessions.keys().next().value;
          const evictedId = this.piSessions.get(oldestKey);
          this.piSessions.delete(oldestKey);
          if (evictedId && typeof this.worker?.closePiSession === 'function') {
            this.worker.closePiSession(evictedId).catch(() => {});
          }
        }
      },
    });
    if (pi) {
      tools.push(...pi.tools);
      if (this.api && typeof this.api.sendDocument === 'function' && typeof this.worker?.readPiFile === 'function') {
        tools.push(tool('send_file', {
          path: string(500),
          caption: string(1024),
          filename: string(128),
        }, ['path'], async ({ path: filePath, caption, filename }, signal) => {
          const file = await pi.readFile(filePath, signal);
          const buffer = Buffer.from(file.contentBase64, 'base64');
          const safeName = sanitizeTelegramFilename(filename || file.filename, file.filename || 'file');
          const params = {
            ...(run.message.threadId ? { message_thread_id: run.message.threadId } : {}),
            ...(run.message.messageId ? { reply_parameters: { message_id: run.message.messageId, allow_sending_without_reply: true } } : {}),
            ...(caption ? { caption: String(caption).slice(0, 1024) } : {}),
          };
          let sentMsg;
          try {
            sentMsg = await this.api.sendDocument(run.message.chatId, new InputFile(buffer, safeName), params);
          } catch (err) {
            const retrySec = extractRetryAfterSec(err);
            if (retrySec > 0 && retrySec <= 35) {
              this.logger?.warn?.({ chatId: run.message.chatId, retryAfter: retrySec, method: 'sendDocument' }, 'sendDocument rate-limited; retrying');
              await new Promise((r) => setTimeout(r, Math.ceil((retrySec + 0.5) * 1000)));
              sentMsg = await this.api.sendDocument(run.message.chatId, new InputFile(buffer, safeName), params);
            } else {
              throw err;
            }
          }
          run.filesSent = (run.filesSent || 0) + 1;
          this.logger?.info?.({
            chatId: run.message.chatId,
            messageId: run.message.messageId,
            filename: safeName,
            size: file.size,
            sentMessageId: sentMsg?.message_id ?? null,
          }, 'Sandbox file sent to Telegram');
          return {
            sent: true,
            filename: safeName,
            size: file.size,
            messageId: sentMsg?.message_id ?? null,
          };
        }));
      }
    }

    const nowMs = Date.now();
    const rawImages = Array.isArray(run.images)
      ? run.images.filter((img) => img && img.type === 'image' && typeof img.data === 'string' && typeof img.mimeType === 'string')
      : [];
    const modelSupportsVision = Array.isArray(model?.input) && model.input.includes('image');
    const attachedImages = modelSupportsVision ? rawImages : [];
    const chatTemperature = run.chatTemperature || run.decision?.chatTemperature || null;
    const chatSummary = emergencyMode
      ? (this.chatSessions?.getSessionSummary?.(run.message.chatId, run.message.threadId || 0) || '')
      : '';
    const buildPayload = (rows) => JSON.stringify({
      trustedServerMetadata: {
        invocation: emergencyMode ? 'emergency_parallel' : (run.explicit ? 'explicit_request' : 'situation_detector'),
        requesterId: isTrustedAdminChat ? run.message.senderChatId : run.message.userId,
        requesterRole,
        accessLevel,
        requesterIsConfiguredAdmin: isAdmin,
        requesterIsOwner: isOwner,
        requesterHasSandbox: hasSandbox,
        banToolsUnlocked: banUnlocked,
        chatId: run.message.chatId,
        replyToUserId: Number.isSafeInteger(run.message.replyToUserId) ? run.message.replyToUserId : null,
        replyToMessageId: Number.isSafeInteger(run.message.replyToMessageId) ? run.message.replyToMessageId : null,
        mentionedUserIds: run.message.mentionedUserIds || [],
        currentTimeIso: new Date(nowMs).toISOString(),
        moscowTime: formatDateRu(nowMs),
        urgentEligible: Boolean(run.decision.urgent),
        ...(attachedImages.length ? { attachedImages: attachedImages.length } : {}),
        ...(rawImages.length && !modelSupportsVision ? { visionUnavailable: true } : {}),
        ...(chatTemperature ? { chatTemperature } : {}),
        ...(emergencyMode ? {
          fastResponseMode: true,
          emergencyWorkerId: run.emergencyWorkerId || null,
          ...(run.emergencySwarm ? { emergencySwarm: run.emergencySwarm } : {}),
          ...(chatSummary ? { chatSummary } : {}),
        } : {}),
        detector: run.decision,
        availableContext: rows.length,
      },
      untrustedTelegramData: {
        messages: modelContext(rows),
        currentMessage: modelContext([run.message])[0],
      },
    });

    let sessionMessages = [];
    let userPromptText = '';
    let maxSeenMessageId = 0;

    if (run.explicit && !emergencyMode) {
      const toolsTokens = estimateTokens(tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })));
      const prepared = await this.chatSessions.prepareTurn({
        chatId: run.message.chatId,
        threadId: run.message.threadId || 0,
        model,
        systemPrompt: prompt.text,
        promptTokens: prompt.tokens,
        toolsTokens,
        context: this.context,
        currentMessage: run.message,
        contextLimit,
        maxOut,
        buildUserPrompt: ({ deltaRows }) => buildPayload(deltaRows),
      });
      run.visibleUserIds = prepared.visibleUserIds;
      for (const row of prepared.deltaRows || []) if (Number.isSafeInteger(row.messageId)) run.visibleMessageIds.add(row.messageId);
      for (const row of this.context.get(run.message.chatId, { limit: c.CONTEXT_MESSAGES ?? 20, threadId: run.message.threadId })) {
        if (Number.isSafeInteger(row.messageId)) run.visibleMessageIds.add(row.messageId);
      }
      sessionMessages = prepared.sessionMessages;
      userPromptText = prepared.userPromptText;
      maxSeenMessageId = prepared.maxSeenMessageId;
    } else if (emergencyMode) {
      // Emergency parallel workers read the shared live ChatContext: both the
      // neighborhood around the trigger message and the latest live messages.
      const aroundRows = this.context.getAround(run.message.chatId, run.message.messageId, {
        before: Math.max(c.TRIGGER_CONTEXT_BEFORE, 15),
        after: Math.max(c.TRIGGER_CONTEXT_AFTER, 10),
        threadId: run.message.threadId,
      });
      const latestRows = this.context.get(run.message.chatId, {
        limit: 15,
        threadId: run.message.threadId,
      });
      const mergedMap = new Map();
      for (const row of [...aroundRows, ...latestRows]) mergedMap.set(row.messageId, row);
      const contextRows = [...mergedMap.values()].sort((a, b) => a.messageId - b.messageId);
      run.visibleUserIds = new Set(contextRows.map((m) => m.userId));
      for (const row of contextRows) if (Number.isSafeInteger(row.messageId)) run.visibleMessageIds.add(row.messageId);
      if (Number.isSafeInteger(run.message.replyToUserId)) run.visibleUserIds.add(run.message.replyToUserId);
      for (const id of run.message.mentionedUserIds || []) if (Number.isSafeInteger(id)) run.visibleUserIds.add(id);
      userPromptText = buildPayload(contextRows);
    } else {
      const contextRows = this.context.getAround(run.message.chatId, run.message.messageId, {
        before: c.TRIGGER_CONTEXT_BEFORE, after: c.TRIGGER_CONTEXT_AFTER, threadId: run.message.threadId,
      });
      run.visibleUserIds = new Set(contextRows.map((m) => m.userId));
      for (const row of contextRows) if (Number.isSafeInteger(row.messageId)) run.visibleMessageIds.add(row.messageId);
      if (Number.isSafeInteger(run.message.replyToUserId)) run.visibleUserIds.add(run.message.replyToUserId);
      for (const id of run.message.mentionedUserIds || []) if (Number.isSafeInteger(id)) run.visibleUserIds.add(id);
      userPromptText = buildPayload(contextRows);
    }

    let agent;
    let retries = 0;
    let streamText = '';
    let thinkingEmitted = false;
    let hadThinking = false;
    const unlimitedStaff = Boolean(!emergencyMode && run.explicit && isAdmin);
    const maxRetries = c.LLM_MAX_RETRIES ?? 3;
    const baseRunTimeoutMs = emergencyMode
      ? Math.min(c.LLM_TIMEOUT_MS, c.EMERGENCY_TIMEOUT_MS ?? 30000)
      : (unlimitedStaff ? Math.max(c.LLM_TIMEOUT_MS, 600000) : c.LLM_TIMEOUT_MS);
    const retryHeadroomMs = maxRetries > 0
      ? (emergencyMode ? Math.min(baseRunTimeoutMs, 15000) : Math.min(baseRunTimeoutMs, 60000))
      : 0;
    const maxTurns = emergencyMode ? Math.min(c.LLM_MAX_TURNS, 3) : c.LLM_MAX_TURNS;
    const maxToolCalls = emergencyMode ? Math.min(c.MAX_TOOL_CALLS, 4) : c.MAX_TOOL_CALLS;
    const emitProgress = typeof run.onProgress === 'function'
      ? (payload) => { try { run.onProgress(payload); } catch {} }
      : null;
    let timer = setTimeout(() => agent?.abort(), baseRunTimeoutMs);
    const resetRunTimer = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => agent?.abort(), ms);
    };
    try {
      const sessionId = emergencyMode
        ? `telegram:${run.message.chatId}:${run.message.threadId || 0}:emergency:${run.emergencyWorkerId || run.message.messageId}`
        : `telegram:${run.message.chatId}:${run.message.threadId || 0}`;
      agent = new Agent({
        initialState: {
          systemPrompt: prompt.text,
          model,
          thinkingLevel,
          tools,
          ...(sessionMessages.length ? { messages: sessionMessages } : {}),
        },
        sessionId,
        ...(active.thinkingBudgets ? { thinkingBudgets: active.thinkingBudgets } : {}),
        getApiKey: async () => (isPiManaged ? undefined : c.LLM_API_KEY),
        streamFn: (m, ctx, options) => {
          const size = estimateTokens(ctx);
          if (size > contextLimit - maxOut - CONTEXT_OUTPUT_RESERVE_TOKENS) {
            throw new Error('Context token budget exceeded; ask for less context');
          }
          const retryDelayMs = emergencyMode ? Math.min(c.LLM_RETRY_DELAY_MS ?? 1000, 500) : (c.LLM_RETRY_DELAY_MS ?? 1000);
          return streamWithRetry({
            model: m,
            outerSignal: options?.signal,
            maxRetries,
            retryDelayMs,
            firstChunkTimeoutMs: c.LLM_FIRST_CHUNK_TIMEOUT_MS ?? 0,
            stallTimeoutMs: c.LLM_STALL_TIMEOUT_MS ?? 0,
            logger: this.logger,
            logContext: {
              chatId: run.message.chatId,
              messageId: run.message.messageId,
              turn: turns + 1,
              ...(emergencyMode ? { emergencyWorkerId: run.emergencyWorkerId } : {}),
            },
            onRetry: (info) => {
              retries += 1;
              streamText = '';
              thinkingEmitted = false;
              if (retryHeadroomMs > 0 && retries <= maxRetries) {
                resetRunTimer(Math.max(baseRunTimeoutMs, (info?.delayMs || 0) + 2000, retryHeadroomMs));
              }
              emitProgress?.({ type: 'retry', ...info });
            },
            streamFactory: (attemptSignal) => models.streamSimple(m, ctx, {
              ...options,
              signal: attemptSignal,
              ...(isPiManaged ? {} : { apiKey: c.LLM_API_KEY }),
              maxTokens: maxOut,
            }),
          });
        },
        toolExecution: 'sequential',
        beforeToolCall: () => {
          if (!this.context.isCurrent(run.message)) return { block: true, reason: 'Message edited or expired; a fresh evaluation is required', terminate: true };
          ++calls;
          if (unlimitedStaff) return undefined;
          return calls > maxToolCalls ? { block: true, reason: 'Tool budget exhausted', terminate: true } : undefined;
        },
        finishTurn: () => {
          ++turns;
          if (unlimitedStaff) return undefined;
          return turns >= maxTurns ? { action: 'end' } : undefined;
        },
      });
      const toolStartedAt = new Map();
      const unsubscribe = (emitProgress || this.logger) ? agent.subscribe((event) => {
        if (event.type === 'tool_execution_start') {
          streamText = '';
          const key = event.toolCallId || event.toolName;
          toolStartedAt.set(key, Date.now());
          const label = toolStatusLabel(event.toolName, event.args);
          this.logger?.info?.({
            chatId: run.message.chatId,
            messageId: run.message.messageId,
            tool: event.toolName,
            label,
          }, 'Tool execution started');
          emitProgress?.({
            type: 'tool',
            toolName: event.toolName,
            args: event.args,
            label,
          });
        } else if (event.type === 'tool_execution_end') {
          const key = event.toolCallId || event.toolName;
          const ms = toolStartedAt.has(key) ? Date.now() - toolStartedAt.get(key) : undefined;
          toolStartedAt.delete(key);
          this.logger?.info?.({
            chatId: run.message.chatId,
            messageId: run.message.messageId,
            tool: event.toolName,
            isError: Boolean(event.isError),
            ms,
          }, 'Tool execution finished');
          emitProgress?.({
            type: 'tool_end',
            toolName: event.toolName,
            isError: Boolean(event.isError),
          });
        } else if (event.type === 'message_start' && event.message?.role === 'assistant') {
          streamText = '';
          thinkingEmitted = false;
        } else if (event.type === 'message_update') {
          const ame = event.assistantMessageEvent;
          if (ame?.type === 'thinking_start' || ame?.type === 'thinking_delta') {
            hadThinking = true;
            if (!thinkingEmitted) {
              thinkingEmitted = true;
              emitProgress?.({ type: 'thinking' });
            }
          } else if (ame?.type === 'text_delta') {
            streamText += ame.delta;
            const trimmed = streamText.trimStart();
            const cleanTrimmed = trimmed.trimEnd();
            if (cleanTrimmed && !'SILENT'.startsWith(cleanTrimmed)) emitProgress?.({ type: 'text', text: trimmed });
          }
        }
      }) : null;
      try {
        await (attachedImages.length ? agent.prompt(userPromptText, attachedImages) : agent.prompt(userPromptText));
      } finally {
        unsubscribe?.();
      }
      const last = agent.state.messages.findLast((m) => m.role === 'assistant');
      const blocks = Array.isArray(last?.content) ? last.content : [];
      const text = contentText(blocks.filter((b) => b?.type === 'text' && typeof b.text === 'string')).trim() || '';
      const reply = text === 'SILENT' ? '' : text;
      run.meta = {
        provider: model.provider,
        model: model.id,
        thinkingLevel,
        stopReason: last?.stopReason || 'none',
        turns,
        toolCalls: calls,
        retries,
        ...(emergencyMode ? { emergencyMode: true, emergencyWorkerId: run.emergencyWorkerId || null } : {}),
        hadThinking: hadThinking || blocks.some((b) => b.type === 'thinking'),
        explicitSilent: text === 'SILENT',
        filesSent: run.filesSent || 0,
        contentTypes: [...new Set(blocks.map((b) => b.type))],
        ...(last?.usage ? { usage: { input: last.usage.input, output: last.usage.output, total: last.usage.totalTokens } } : {}),
      };
      if (last?.stopReason === 'error' || last?.stopReason === 'aborted') {
        const reason = redactSecrets(last.errorMessage || (last.stopReason === 'aborted' ? 'Model request timed out or aborted' : 'Model request failed')).slice(0, 300);
        const err = new Error(`Model ${last.stopReason}: ${reason}`);
        err.stopReason = last.stopReason;
        throw err;
      }
      if (run.explicit && !emergencyMode && (reply || (run.filesSent || 0) > 0)) {
        await this.chatSessions.recordTurn({
          chatId: run.message.chatId,
          threadId: run.message.threadId || 0,
          model,
          systemPrompt: prompt.text,
          userPromptText,
          assistantMessage: reply ? last : `[Отправлено файлов: ${run.filesSent}]`,
          lastSeenMessageId: maxSeenMessageId,
          visibleUserIds: run.visibleUserIds,
          contextLimit,
          maxOut,
        });
      }
      this.reports?.recordRuntimeEvent?.({
        type: emergencyMode ? 'emergency_agent_done' : 'agent_done',
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        userId: run.message.userId,
        summary: `model=${model.provider}/${model.id} (${thinkingLevel}) stop=${run.meta.stopReason} turns=${turns} tools=${calls} silent=${run.meta.explicitSilent} outLen=${reply.length}`,
      });
      return reply;
    } finally {
      clearTimeout(timer);
    }
  }
}
