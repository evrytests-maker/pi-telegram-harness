import { Agent } from '@earendil-works/pi-agent-core';
import { get_encoding } from 'tiktoken';
import { createModels, createProvider, getSupportedThinkingLevels, normalizeContext } from '@earendil-works/pi-ai';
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
import { formatDateRu } from './util.js';
import { toolStatusLabel } from './stream.js';
import { ChatSessionManager, estimateTokens } from './chat-session.js';

const string = (maxLength = 500) => ({ type: 'string', maxLength });
const number = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const category = { type: 'string', enum: Object.keys(REASONS) };

export function createModelRuntime(config) {
  const identity = { userAgent: { custom: 'pi-telegram-harness/1.0' }, attribution: { name: 'pi-telegram-harness', url: 'https://pi.dev' } };
  let models; let model;
  if (config.LLM_BASE_URL) {
    if (config.LLM_PROVIDER === 'opencode-go') throw new Error('For opencode-go leave LLM_BASE_URL empty to preserve official session handling');
    const baseUrl = config.LLM_API === 'openai-completions'
      ? config.LLM_BASE_URL.replace(/\/+$/u, '').replace(/\/chat\/completions$/iu, '')
      : config.LLM_BASE_URL;
    models = createModels({ identity });
    model = { id: config.LLM_MODEL, name: config.LLM_MODEL, api: config.LLM_API, provider: 'custom', baseUrl,
      reasoning: config.LLM_CUSTOM_REASONING, input: ['text'], contextWindow: config.LLM_CONTEXT_WINDOW, maxTokens: config.LLM_MAX_OUTPUT_TOKENS,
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
    ? msg.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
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
  constructor({ config, prompt, context, moderation, worker, database, runtime, modelManager, chatSessions }) {
    Object.assign(this, { config, prompt, context, moderation, worker, database, modelManager });
    this.runtime = runtime || (modelManager ? null : createModelRuntime(config));
    this.chatSessions = chatSessions || new ChatSessionManager({
      config,
      getSettings: () => this.modelManager?.getSessionSettings?.(),
      summarizeFn: (params) => this._summarizeSession(params),
    });
  }

  _getActiveRuntime() {
    return this.modelManager
      ? this.modelManager.getActive()
      : { ...this.runtime, thinkingLevel: this.config.LLM_THINKING_LEVEL || 'off', isPiManaged: false };
  }

  _budgetContext() {
    const c = this.config;
    const { model } = this._getActiveRuntime();
    const contextLimit = Math.min(c.LLM_CONTEXT_WINDOW, model?.contextWindow || c.LLM_CONTEXT_WINDOW);
    const maxOut = Math.min(c.LLM_MAX_OUTPUT_TOKENS, model?.maxTokens || c.LLM_MAX_OUTPUT_TOKENS);
    return { model, contextLimit, maxOut };
  }

  getSessionStats(chatId, threadId = 0) {
    return this.chatSessions.getSessionStats(chatId, threadId, this._budgetContext());
  }

  async compactSession(chatId, threadId = 0) {
    return this.chatSessions.compactSession(chatId, threadId, this._budgetContext());
  }

  resetSession(chatId, threadId = 0) {
    return this.chatSessions.resetSession(chatId, threadId);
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
    const systemPrompt = 'Сожми историю диалога чата в краткую сводку на русском языке (строго до 400 токенов). Сохрани факты, участников, темы, договорённости и текущий контекст. Не включай HTML, JSON и технические метаданные. Отвечай только текстом сводки.';
    const ctx = normalizeContext({
      systemPrompt,
      messages: [{ role: 'user', content: [{ type: 'text', text: parts.join('\n\n') }], timestamp: Date.now() }],
    });
    const stream = models.streamSimple(targetModel, ctx, {
      ...(active.isPiManaged ? {} : { apiKey: this.config.LLM_API_KEY }),
      maxTokens,
      signal,
    });
    const result = await stream.result();
    if (result?.stopReason === 'error' || result?.stopReason === 'aborted') {
      throw new Error(result.errorMessage || 'Compaction summary failed');
    }
    const text = (result?.content || [])
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!text) throw new Error('Empty compaction summary');
    return text;
  }

  async run(run) {
    const c = this.config; let calls = 0; let turns = 0;
    const prompt = buildPrompt(c);
    const toolInstructions = loadToolInstructions(c);
    const tool = (...args) => defineTool(toolInstructions, ...args);
    const active = this._getActiveRuntime();
    const { models, model, thinkingLevel, isPiManaged } = active;
    const contextLimit = Math.min(c.LLM_CONTEXT_WINDOW, model.contextWindow || c.LLM_CONTEXT_WINDOW);
    const maxOut = Math.min(c.LLM_MAX_OUTPUT_TOKENS, model.maxTokens || c.LLM_MAX_OUTPUT_TOKENS);
    run.isCurrent = () => this.context.isCurrent(run.message);
    // 3-tier access control:
    // Level 1 (user): casual chat + web_search/read_web/read_context only (no moderation or sandbox tools on explicit /ai).
    // Level 2 (admin): + moderation tools/commands (no SQL DB or sandbox bash/files).
    // Level 3 (owner): full access including admin_database and Pi sandbox tools.
    const isOwner = !run.message.anonymous && (run.isOwner === true
      || (run.isOwner === undefined && run.isAdmin === true
        && (!c.configuredOwnerIds?.size || Boolean(c.ownerIds?.has(run.message.userId)))));
    const isAdmin = !run.message.anonymous && (isOwner || Boolean(run.isAdmin));
    const requesterRole = isOwner ? 'owner' : isAdmin ? 'admin' : 'user';
    const banUnlocked = canUnlockBan({ ...run, isAdmin }, (id) => c.adminIds.has(id) || Boolean(c.ownerIds?.has(id)));
    const tools = [
      tool('read_context', {
        limit: number(1, c.CONTEXT_MAX_MESSAGES), before: number(1, Number.MAX_SAFE_INTEGER),
      }, ['limit'], ({ limit, before }) => {
        const rows = this.context.get(run.message.chatId, { limit, before, through: run.message.messageId, threadId: run.message.threadId });
        rows.forEach((m) => run.visibleUserIds.add(m.userId));
        return { untrusted: true, messages: modelContext(rows), note: 'Only previously observed, retained messages are available' };
      }),
      tool('web_search', { query: string(300) }, ['query'],
        ({ query }, signal) => searchDuckDuckGo(query, signal)),
      tool('read_web', { url: string(2000) }, ['url'],
        ({ url }, signal) => readWebsite(url, signal)),
    ];
    // Moderation tools are available during automatic detector runs or explicit staff requests,
    // never during explicit chat requests from ordinary Level 1 users.
    // Autonomous bans are disabled at the system level: request_moderation never exposes 'ban'.
    if (!run.explicit || isAdmin) {
      tools.push(
        tool('ping_admin', { category }, ['category'],
          ({ category: reason }) => this.moderation.ping(run, reason)),
        tool('emergency_mute',
          { category: { type: 'string', enum: ['threat', 'personal_data', 'mother_insult'] } }, ['category'],
          ({ category: reason }) => this.moderation.emergencyMute(run, reason)),
        tool('request_moderation', {
          action: { type: 'string', enum: ['warn', 'mute', 'delete'] }, userId: number(1, Number.MAX_SAFE_INTEGER),
          category, seconds: number(30, 31536000),
        }, ['action', 'userId', 'category'], (args) => this.moderation.propose(run, args)),
      );
    }
    if (run.explicit && isAdmin) {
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
        }, ['action', 'userId'], (args) => this.moderation.staffModerate({ ...run, isAdmin, isOwner }, args)),
      );
    }
    if (run.explicit && isOwner) {
      if (!this.database) throw new Error('Administrator database is not configured');
      tools.push(createAdminDatabaseTool(toolInstructions, this.database, { ...run, isOwner }));
    }
    const encoder = get_encoding('cl100k_base');
    // Sandbox workspace task tools (bash/files) are restricted strictly to explicit owner requests.
    const pi = await createPiTools({ worker: this.worker, instructions: toolInstructions, allowed: (run.explicit && isOwner) ? allowedPiTools(c) : [] });
    if (pi) tools.push(...pi.tools);

    const nowMs = Date.now();
    const buildPayload = (rows) => JSON.stringify({
      trustedServerMetadata: {
        invocation: run.explicit ? 'explicit_request' : 'situation_detector',
        requesterId: run.message.userId,
        requesterRole,
        requesterIsConfiguredAdmin: isAdmin,
        requesterIsOwner: isOwner,
        banToolsUnlocked: banUnlocked,
        chatId: run.message.chatId,
        replyToUserId: Number.isSafeInteger(run.message.replyToUserId) ? run.message.replyToUserId : null,
        mentionedUserIds: run.message.mentionedUserIds || [],
        currentTimeIso: new Date(nowMs).toISOString(),
        moscowTime: formatDateRu(nowMs),
        urgentEligible: Boolean(run.decision.urgent),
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

    if (run.explicit) {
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
      sessionMessages = prepared.sessionMessages;
      userPromptText = prepared.userPromptText;
      maxSeenMessageId = prepared.maxSeenMessageId;
    } else {
      const contextRows = this.context.getAround(run.message.chatId, run.message.messageId, {
        before: c.TRIGGER_CONTEXT_BEFORE, after: c.TRIGGER_CONTEXT_AFTER, threadId: run.message.threadId,
      });
      run.visibleUserIds = new Set(contextRows.map((m) => m.userId));
      if (Number.isSafeInteger(run.message.replyToUserId)) run.visibleUserIds.add(run.message.replyToUserId);
      for (const id of run.message.mentionedUserIds || []) if (Number.isSafeInteger(id)) run.visibleUserIds.add(id);
      userPromptText = buildPayload(contextRows);
    }

    let agent;
    const timer = setTimeout(() => agent?.abort(), c.LLM_TIMEOUT_MS);
    try {
      agent = new Agent({
        initialState: {
          systemPrompt: prompt.text,
          model,
          thinkingLevel,
          tools,
          ...(sessionMessages.length ? { messages: sessionMessages } : {}),
        },
        sessionId: `telegram:${run.message.chatId}:${run.message.threadId || 0}`,
        getApiKey: async () => (isPiManaged ? undefined : c.LLM_API_KEY),
        streamFn: (m, ctx, options) => {
          const size = encoder.encode(JSON.stringify(ctx)).length;
          if (size > contextLimit - maxOut - CONTEXT_OUTPUT_RESERVE_TOKENS) {
            throw new Error('Context token budget exceeded; ask for less context');
          }
          return models.streamSimple(m, ctx, {
            ...options,
            ...(isPiManaged ? {} : { apiKey: c.LLM_API_KEY }),
            maxTokens: maxOut,
            headers: (model.provider === 'opencode-go' || c.LLM_PROVIDER === 'opencode-go') ? { 'x-opencode-session': `telegram:${run.message.chatId}:${run.message.threadId || 0}` } : undefined,
          });
        },
        toolExecution: 'sequential',
        beforeToolCall: () => {
          if (!this.context.isCurrent(run.message)) return { block: true, reason: 'Message edited or expired; a fresh evaluation is required', terminate: true };
          return ++calls > c.MAX_TOOL_CALLS ? { block: true, reason: 'Tool budget exhausted', terminate: true } : undefined;
        },
        finishTurn: () => ++turns >= c.LLM_MAX_TURNS ? { action: 'end' } : undefined,
      });
      let streamText = '';
      let thinkingEmitted = false;
      const emitProgress = (payload) => { try { run.onProgress(payload); } catch {} };
      const unsubscribe = typeof run.onProgress === 'function' ? agent.subscribe((event) => {
        if (event.type === 'tool_execution_start') {
          streamText = '';
          emitProgress({
            type: 'tool',
            toolName: event.toolName,
            args: event.args,
            label: toolStatusLabel(event.toolName, event.args),
          });
        } else if (event.type === 'tool_execution_end') {
          emitProgress({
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
            if (!thinkingEmitted) {
              thinkingEmitted = true;
              emitProgress({ type: 'thinking' });
            }
          } else if (ame?.type === 'text_delta') {
            streamText += ame.delta;
            const trimmed = streamText.trimStart();
            if (trimmed && !'SILENT'.startsWith(trimmed)) emitProgress({ type: 'text', text: trimmed });
          }
        }
      }) : null;
      try {
        await agent.prompt(userPromptText);
      } finally {
        unsubscribe?.();
      }
      const last = agent.state.messages.findLast((m) => m.role === 'assistant');
      if (last?.stopReason === 'error' || last?.stopReason === 'aborted') throw new Error('Model request failed or timed out');
      const text = last?.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() || '';
      const reply = text === 'SILENT' ? '' : text;
      if (run.explicit && reply) {
        await this.chatSessions.recordTurn({
          chatId: run.message.chatId,
          threadId: run.message.threadId || 0,
          model,
          systemPrompt: prompt.text,
          userPromptText,
          assistantMessage: last,
          lastSeenMessageId: maxSeenMessageId,
          visibleUserIds: run.visibleUserIds,
          contextLimit,
          maxOut,
        });
      }
      return reply;
    } finally {
      clearTimeout(timer); encoder.free();
      if (pi) await pi.close().catch(() => {});
    }
  }
}
