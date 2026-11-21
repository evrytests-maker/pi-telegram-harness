import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createModelRuntime } from './agent.js';

export const SUPPORTED_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'];

export function normalizeBaseUrl(url, api = 'openai-completions') {
  const trimmed = String(url || '').trim().replace(/\/+$/u, '');
  if (!trimmed) return '';
  return api === 'openai-completions' ? trimmed.replace(/\/chat\/completions$/iu, '') : trimmed;
}

/**
 * Thin wrapper over official Pi ModelRuntime + SettingsManager.
 * Stores custom providers/models in standard Pi models.json, credentials in auth.json,
 * and active model/thinking selection in settings.json.
 */
export class PiModelManager {
  constructor({ config, dir, modelsPath, authPath, runtime, settings, fallback }) {
    Object.assign(this, { config, dir, modelsPath, authPath, runtime, settings, fallback });
    this.tokens = new Map();
    this.pendingInputs = new Map();
  }

  _tok(payload) {
    const id = randomBytes(4).toString('hex');
    this.tokens.set(id, { ...payload, ts: Date.now() });
    while (this.tokens.size > 400) this.tokens.delete(this.tokens.keys().next().value);
    return `mdl:${id}`;
  }

  _resolveTok(id) {
    const entry = this.tokens.get(id);
    if (!entry || Date.now() - entry.ts > 3600000) return null;
    return entry;
  }

  static async create(config) {
    const dir = resolve(config.PI_AGENT_DIR || join(dirname(config.DATABASE_PATH || './data/moderation.sqlite'), 'pi'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const modelsPath = join(dir, 'models.json');
    const authPath = join(dir, 'auth.json');
    const runtime = await ModelRuntime.create({ modelsPath, authPath, refreshOnCreate: false });
    const settings = SettingsManager.create(dir, dir);
    const fallback = createModelRuntime(config);
    const manager = new PiModelManager({ config, dir, modelsPath, authPath, runtime, settings, fallback });
    await manager._registerEnvFallback();
    return manager;
  }

  async _registerEnvFallback() {
    const c = this.config;
    const raw = this.readModelsJson();
    if (c.LLM_BASE_URL) {
      if (!raw.providers?.custom) {
        this.runtime.registerProvider('custom', {
          baseUrl: normalizeBaseUrl(c.LLM_BASE_URL, c.LLM_API),
          apiKey: c.LLM_API_KEY,
          api: c.LLM_API,
          models: [{
            id: c.LLM_MODEL,
            name: c.LLM_MODEL,
            reasoning: Boolean(c.LLM_CUSTOM_REASONING),
            input: ['text'],
            contextWindow: c.LLM_CONTEXT_WINDOW,
            maxTokens: c.LLM_MAX_OUTPUT_TOKENS,
            ...(Object.keys(c.llmCompat || {}).length ? { compat: c.llmCompat } : {}),
          }],
        });
      }
    } else if (c.LLM_PROVIDER && c.LLM_API_KEY && !this.runtime.hasConfiguredAuth(c.LLM_PROVIDER)) {
      await this.runtime.setRuntimeApiKey(c.LLM_PROVIDER, c.LLM_API_KEY).catch(() => {});
    }
  }

  readModelsJson() {
    if (!existsSync(this.modelsPath)) return { providers: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.modelsPath, 'utf8'));
      return parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object'
        ? parsed : { providers: {} };
    } catch { return { providers: {} }; }
  }

  async writeModelsJson(data) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(this.modelsPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    await this.runtime.refresh();
    await this._registerEnvFallback();
  }

  async refresh() {
    await this.runtime.refresh();
    await this.settings.reload();
    await this._registerEnvFallback();
  }

  getActive() {
    const providerId = this.settings.getDefaultProvider();
    const modelId = this.settings.getDefaultModel();
    const selected = providerId && modelId ? this.runtime.getModel(providerId, modelId) : undefined;
    if (selected) {
      const requested = this.settings.getDefaultThinkingLevel() || this.config.LLM_THINKING_LEVEL || 'off';
      return {
        models: this.runtime,
        model: selected,
        thinkingLevel: clampThinkingLevel(selected, requested),
        isPiManaged: true,
      };
    }
    const requested = this.settings.getDefaultThinkingLevel() || this.config.LLM_THINKING_LEVEL || 'off';
    return {
      models: this.fallback.models,
      model: this.fallback.model,
      thinkingLevel: clampThinkingLevel(this.fallback.model, requested),
      isPiManaged: false,
    };
  }

  async listProviders() {
    const raw = this.readModelsJson();
    const customIds = new Set(Object.keys(raw.providers || {}));
    const available = await this.runtime.getAvailable();
    const byProvider = new Map();
    for (const model of available) {
      if (!byProvider.has(model.provider)) byProvider.set(model.provider, []);
      byProvider.get(model.provider).push(model);
    }
    for (const pid of customIds) {
      if (!byProvider.has(pid)) byProvider.set(pid, [...this.runtime.getModels(pid)]);
    }
    return [...byProvider.entries()].map(([id, models]) => ({
      id,
      count: models.length,
      editable: customIds.has(id),
      baseUrl: raw.providers?.[id]?.baseUrl || models[0]?.baseUrl || '',
      api: raw.providers?.[id]?.api || models[0]?.api || 'openai-completions',
      hasApiKey: Boolean(raw.providers?.[id]?.apiKey || this.runtime.hasConfiguredAuth(id)),
    })).sort((a, b) => Number(b.editable) - Number(a.editable) || a.id.localeCompare(b.id));
  }

  listModels(providerId) {
    const raw = this.readModelsJson();
    const active = this.getActive().model;
    const customModels = new Set((raw.providers?.[providerId]?.models || []).map((m) => m.id));
    return this.runtime.getModels(providerId).map((m) => ({
      id: m.id,
      name: m.name || m.id,
      provider: m.provider,
      api: m.api,
      baseUrl: m.baseUrl,
      reasoning: Boolean(m.reasoning),
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      editable: customModels.has(m.id),
      active: active.provider === m.provider && active.id === m.id,
    }));
  }

  getSupportedThinkingLevelsForActive() {
    return getSupportedThinkingLevels(this.getActive().model);
  }

  async selectModel(providerId, modelId) {
    const model = this.runtime.getModel(providerId, modelId);
    if (!model) throw new Error(`Модель ${providerId}/${modelId} не найдена в Pi.`);
    this.settings.setDefaultModelAndProvider(providerId, modelId);
    const currentThinking = this.settings.getDefaultThinkingLevel() || this.config.LLM_THINKING_LEVEL || 'off';
    const clamped = clampThinkingLevel(model, currentThinking);
    this.settings.setDefaultThinkingLevel(clamped);
    await this.settings.flush();
    return { model, thinkingLevel: clamped };
  }

  async setThinkingLevel(level) {
    const { model } = this.getActive();
    const clamped = clampThinkingLevel(model, level);
    this.settings.setDefaultThinkingLevel(clamped);
    await this.settings.flush();
    return clamped;
  }

  async upsertProvider(providerId, patch) {
    const id = String(providerId || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(id)) throw new Error('ID провайдера: латиница, цифры, -, _, . (до 48 симв.).');
    const data = this.readModelsJson();
    const existing = data.providers[id] || { api: 'openai-completions', models: [] };
    const api = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : (existing.api || 'openai-completions');
    const baseUrl = patch.baseUrl !== undefined ? normalizeBaseUrl(patch.baseUrl, api) : existing.baseUrl;
    if (patch.baseUrl !== undefined && !/^https?:\/\/.+/.test(baseUrl)) throw new Error('Некорректный baseUrl (нужен http:// или https://).');
    data.providers[id] = {
      ...existing,
      ...(baseUrl ? { baseUrl } : {}),
      api,
      ...(patch.apiKey !== undefined ? { apiKey: String(patch.apiKey).trim() } : {}),
      models: Array.isArray(existing.models) ? existing.models : [],
    };
    await this.writeModelsJson(data);
    return data.providers[id];
  }

  async upsertModel(providerId, modelId, patch = {}) {
    const pid = String(providerId || '').trim().toLowerCase();
    const mid = String(modelId || '').trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,47}$/.test(pid)) throw new Error('Некорректный ID провайдера.');
    if (!mid || mid.length > 128) throw new Error('Некорректный ID модели.');
    const data = this.readModelsJson();
    if (!data.providers[pid]) {
      const api = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : 'openai-completions';
      const baseUrl = normalizeBaseUrl(patch.baseUrl || '', api);
      if (!/^https?:\/\/.+/.test(baseUrl)) throw new Error('Для нового провайдера нужен корректный baseUrl.');
      data.providers[pid] = { baseUrl, api, ...(patch.apiKey ? { apiKey: String(patch.apiKey).trim() } : {}), models: [] };
    } else if (patch.baseUrl || patch.apiKey) {
      const api = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : (data.providers[pid].api || 'openai-completions');
      if (patch.baseUrl) data.providers[pid].baseUrl = normalizeBaseUrl(patch.baseUrl, api);
      if (patch.apiKey) data.providers[pid].apiKey = String(patch.apiKey).trim();
    }
    const provider = data.providers[pid];
    provider.models ||= [];
    const idx = provider.models.findIndex((m) => m.id === mid);
    const current = idx >= 0 ? provider.models[idx] : { id: mid, name: mid, reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096 };
    const nextApi = patch.api && SUPPORTED_APIS.includes(patch.api) ? patch.api : current.api;
    const updated = {
      ...current,
      id: mid,
      ...(patch.name !== undefined ? { name: String(patch.name).trim() || mid } : {}),
      ...(nextApi ? { api: nextApi } : {}),
      ...(patch.modelBaseUrl !== undefined ? { baseUrl: normalizeBaseUrl(patch.modelBaseUrl, nextApi || provider.api) } : {}),
      ...(patch.reasoning !== undefined ? { reasoning: Boolean(patch.reasoning) } : {}),
      ...(patch.contextWindow !== undefined ? { contextWindow: Number(patch.contextWindow) } : {}),
      ...(patch.maxTokens !== undefined ? { maxTokens: Number(patch.maxTokens) } : {}),
    };
    if (!Number.isSafeInteger(updated.contextWindow) || updated.contextWindow < 4096 || updated.contextWindow > 2000000) {
      throw new Error('contextWindow: целое число от 4096 до 2000000.');
    }
    if (!Number.isSafeInteger(updated.maxTokens) || updated.maxTokens < 128 || updated.maxTokens > 65536) {
      throw new Error('maxTokens: целое число от 128 до 65536.');
    }
    if (idx >= 0) provider.models[idx] = updated;
    else provider.models.push(updated);
    await this.writeModelsJson(data);
    return updated;
  }

  async deleteModel(providerId, modelId) {
    const data = this.readModelsJson();
    const provider = data.providers[providerId];
    if (!provider?.models) return false;
    const before = provider.models.length;
    provider.models = provider.models.filter((m) => m.id !== modelId);
    if (!provider.models.length) delete data.providers[providerId];
    await this.writeModelsJson(data);
    return provider.models ? provider.models.length < before : true;
  }

  async deleteProvider(providerId) {
    const data = this.readModelsJson();
    if (!data.providers[providerId]) return false;
    delete data.providers[providerId];
    await this.writeModelsJson(data);
    return true;
  }

  async renderHome() {
    const { model, thinkingLevel } = this.getActive();
    const providers = await this.listProviders();
    const text = [
      'Модели и провайдеры (Pi ModelRuntime)',
      `Активная: ${model.provider} / ${model.id}`,
      `API: ${model.api} | Thinking: ${thinkingLevel} | Reasoning: ${model.reasoning ? 'да' : 'нет'}`,
      `Контекст: ${model.contextWindow} | MaxOut: ${model.maxTokens}`,
      `Файл: ${this.modelsPath}`,
    ].join('\n');
    const keyboard = [];
    for (let i = 0; i < providers.length; i += 2) {
      keyboard.push(providers.slice(i, i + 2).map((p) => ({
        text: `${p.id === model.provider ? '✅ ' : ''}${p.id} (${p.count})`,
        callback_data: this._tok({ op: 'prov', p: p.id }),
      })));
    }
    keyboard.push([
      { text: `Thinking: ${thinkingLevel}`, callback_data: this._tok({ op: 'think_menu' }) },
      { text: '+ Добавить модель', callback_data: this._tok({ op: 'ask', field: 'add_model' }) },
    ]);
    keyboard.push([{ text: 'Обновить models.json', callback_data: this._tok({ op: 'refresh' }) }]);
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  async renderProvider(providerId) {
    const providers = await this.listProviders();
    const info = providers.find((p) => p.id === providerId);
    if (!info) return this.renderHome();
    const models = this.listModels(providerId);
    const text = [
      `Провайдер: ${providerId}${info.editable ? ' (models.json)' : ' (встроенный / .env)'}`,
      `URL: ${info.baseUrl || 'по умолчанию Pi'}`,
      `API: ${info.api} | Ключ: ${info.hasApiKey ? 'задан' : 'нет'}`,
      'Нажмите модель для переключения:',
    ].join('\n');
    const keyboard = models.slice(0, 16).map((m) => {
      const row = [{
        text: `${m.active ? '✅ ' : ''}${m.id}`.slice(0, 48),
        callback_data: this._tok({ op: 'use', p: providerId, m: m.id }),
      }];
      if (m.editable) {
        row.push({ text: 'Ред.', callback_data: this._tok({ op: 'edit_m', p: providerId, m: m.id }) });
      }
      return row;
    });
    if (info.editable) {
      keyboard.push([
        { text: '+ Модель', callback_data: this._tok({ op: 'ask', field: 'add_to_prov', p: providerId }) },
        { text: 'URL', callback_data: this._tok({ op: 'ask', field: 'prov_url', p: providerId }) },
        { text: 'Ключ', callback_data: this._tok({ op: 'ask', field: 'prov_key', p: providerId }) },
      ]);
      keyboard.push([
        { text: `API: ${info.api}`, callback_data: this._tok({ op: 'cycle_prov_api', p: providerId }) },
        { text: 'Удалить провайдера', callback_data: this._tok({ op: 'del_p', p: providerId }) },
      ]);
    }
    keyboard.push([{ text: 'Назад', callback_data: this._tok({ op: 'home' }) }]);
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  renderModelEdit(providerId, modelId) {
    const m = this.listModels(providerId).find((item) => item.id === modelId);
    if (!m) return this.renderProvider(providerId);
    const text = [
      `Редактирование: ${providerId} / ${m.id}`,
      `Имя: ${m.name}`,
      `API: ${m.api} | Reasoning: ${m.reasoning ? 'вкл' : 'выкл'}`,
      `Context: ${m.contextWindow} | MaxOut: ${m.maxTokens}`,
      `BaseURL: ${m.baseUrl || '(от провайдера)'}`,
    ].join('\n');
    const keyboard = [
      [{ text: m.active ? '✅ Активна' : 'Сделать активной', callback_data: this._tok({ op: 'use', p: providerId, m: m.id }) }],
      [
        { text: `Reasoning: ${m.reasoning ? 'вкл' : 'выкл'}`, callback_data: this._tok({ op: 'toggle_r', p: providerId, m: m.id }) },
        { text: `API: ${m.api}`, callback_data: this._tok({ op: 'cycle_m_api', p: providerId, m: m.id }) },
      ],
      [
        { text: 'Context', callback_data: this._tok({ op: 'ask', field: 'm_ctx', p: providerId, m: m.id }) },
        { text: 'MaxOut', callback_data: this._tok({ op: 'ask', field: 'm_max', p: providerId, m: m.id }) },
        { text: 'Имя', callback_data: this._tok({ op: 'ask', field: 'm_name', p: providerId, m: m.id }) },
      ],
      [
        { text: 'Удалить модель', callback_data: this._tok({ op: 'del_m', p: providerId, m: m.id }) },
        { text: 'Назад', callback_data: this._tok({ op: 'prov', p: providerId }) },
      ],
    ];
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  renderThinkingMenu() {
    const { model, thinkingLevel } = this.getActive();
    const levels = this.getSupportedThinkingLevelsForActive();
    const text = `Уровень thinking для ${model.provider}/${model.id}\nТекущий: ${thinkingLevel}`;
    const keyboard = [
      levels.map((lvl) => ({
        text: `${lvl === thinkingLevel ? '✅ ' : ''}${lvl}`,
        callback_data: this._tok({ op: 'set_think', level: lvl }),
      })),
      [{ text: 'Назад', callback_data: this._tok({ op: 'home' }) }],
    ];
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  async handleCallback(tokenId, chatId, userId) {
    const action = this._resolveTok(tokenId);
    if (!action) throw new Error('Кнопка устарела — вызовите /models заново.');
    const key = `${chatId}:${userId}`;
    if (action.op === 'home') return { toast: 'Ок', view: await this.renderHome() };
    if (action.op === 'refresh') { await this.refresh(); return { toast: 'models.json обновлён', view: await this.renderHome() }; }
    if (action.op === 'prov') return { toast: action.p, view: await this.renderProvider(action.p) };
    if (action.op === 'edit_m') return { toast: action.m, view: await this.renderModelEdit(action.p, action.m) };
    if (action.op === 'think_menu') return { toast: 'Thinking', view: this.renderThinkingMenu() };
    if (action.op === 'set_think') {
      const lvl = await this.setThinkingLevel(action.level);
      return { toast: `Thinking: ${lvl}`, view: await this.renderHome() };
    }
    if (action.op === 'use') {
      const { model } = await this.selectModel(action.p, action.m);
      return { toast: `Выбрана ${model.provider}/${model.id}`, view: await this.renderProvider(action.p) };
    }
    if (action.op === 'toggle_r') {
      const m = this.listModels(action.p).find((item) => item.id === action.m);
      if (!m) throw new Error('Модель не найдена');
      await this.upsertModel(action.p, action.m, { reasoning: !m.reasoning });
      return { toast: `Reasoning: ${!m.reasoning ? 'вкл' : 'выкл'}`, view: await this.renderModelEdit(action.p, action.m) };
    }
    if (action.op === 'cycle_m_api') {
      const m = this.listModels(action.p).find((item) => item.id === action.m);
      if (!m) throw new Error('Модель не найдена');
      const next = SUPPORTED_APIS[(SUPPORTED_APIS.indexOf(m.api) + 1) % SUPPORTED_APIS.length];
      await this.upsertModel(action.p, action.m, { api: next });
      return { toast: `API: ${next}`, view: await this.renderModelEdit(action.p, action.m) };
    }
    if (action.op === 'cycle_prov_api') {
      const raw = this.readModelsJson();
      const cur = raw.providers[action.p]?.api || 'openai-completions';
      const next = SUPPORTED_APIS[(SUPPORTED_APIS.indexOf(cur) + 1) % SUPPORTED_APIS.length];
      await this.upsertProvider(action.p, { api: next });
      return { toast: `API: ${next}`, view: await this.renderProvider(action.p) };
    }
    if (action.op === 'del_m') {
      await this.deleteModel(action.p, action.m);
      return { toast: `Удалена ${action.m}`, view: await this.renderProvider(action.p) };
    }
    if (action.op === 'del_p') {
      await this.deleteProvider(action.p);
      return { toast: `Удалён ${action.p}`, view: await this.renderHome() };
    }
    if (action.op === 'cancel_input') {
      this.pendingInputs.delete(key);
      return { toast: 'Отменено', view: await this.renderHome() };
    }
    if (action.op === 'ask') {
      this.pendingInputs.set(key, { ...action, expires: Date.now() + 300000 });
      const prompts = {
        add_model: 'Отправьте одной строкой:\nprovider | model_id | https://endpoint/v1 | api_key\n(сообщение с ключом бот сразу попытается удалить; /chat/completions подставится автоматически)',
        add_to_prov: `Отправьте ID новой модели для провайдера "${action.p}" (или "model_id | contextWindow | maxTokens"):`,
        prov_url: `Отправьте новый baseUrl для "${action.p}" (https://.../v1):`,
        prov_key: `Отправьте новый API-ключ для "${action.p}" (сообщение бот сразу удалит):`,
        m_ctx: `Отправьте новый contextWindow для ${action.p}/${action.m} (число 4096..2000000):`,
        m_max: `Отправьте новый maxTokens для ${action.p}/${action.m} (число 128..65536):`,
        m_name: `Отправьте новое отображаемое имя для ${action.p}/${action.m}:`,
      };
      return {
        toast: 'Жду ввод',
        view: {
          text: prompts[action.field] || 'Отправьте новое значение:',
          reply_markup: { inline_keyboard: [[{ text: 'Отмена', callback_data: this._tok({ op: 'cancel_input' }) }]] },
        },
      };
    }
    throw new Error('Неизвестное действие');
  }

  hasPendingInput(chatId, userId) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingInputs.get(key);
    if (!entry) return false;
    if (entry.expires <= Date.now()) { this.pendingInputs.delete(key); return false; }
    return true;
  }

  async consumePendingInput(chatId, userId, text) {
    const key = `${chatId}:${userId}`;
    const entry = this.pendingInputs.get(key);
    if (!entry || entry.expires <= Date.now()) { this.pendingInputs.delete(key); return null; }
    this.pendingInputs.delete(key);
    const val = String(text || '').trim();
    const sensitive = entry.field === 'add_model' || entry.field === 'prov_key';
    if (entry.field === 'add_model') {
      const parts = val.split('|').map((s) => s.trim());
      if (parts.length < 3) throw new Error('Формат: provider | model_id | https://endpoint/v1 | api_key');
      const [pid, mid, baseUrl, apiKey = ''] = parts;
      await this.upsertModel(pid, mid, { baseUrl, ...(apiKey ? { apiKey } : {}) });
      return { sensitive, view: await this.renderProvider(pid.toLowerCase()), summary: `Добавлена модель ${pid.toLowerCase()}/${mid}` };
    }
    if (entry.field === 'add_to_prov') {
      const [mid, ctxStr, maxStr] = val.split('|').map((s) => s.trim());
      await this.upsertModel(entry.p, mid, {
        ...(ctxStr ? { contextWindow: Number(ctxStr) } : {}),
        ...(maxStr ? { maxTokens: Number(maxStr) } : {}),
      });
      return { sensitive: false, view: await this.renderProvider(entry.p), summary: `Добавлена модель ${entry.p}/${mid}` };
    }
    if (entry.field === 'prov_url') {
      await this.upsertProvider(entry.p, { baseUrl: val });
      return { sensitive: false, view: await this.renderProvider(entry.p), summary: `Обновлён URL для ${entry.p}` };
    }
    if (entry.field === 'prov_key') {
      await this.upsertProvider(entry.p, { apiKey: val });
      return { sensitive: true, view: await this.renderProvider(entry.p), summary: `Обновлён API-ключ для ${entry.p}` };
    }
    if (entry.field === 'm_ctx') {
      await this.upsertModel(entry.p, entry.m, { contextWindow: Number(val) });
      return { sensitive: false, view: await this.renderModelEdit(entry.p, entry.m), summary: `Обновлён contextWindow` };
    }
    if (entry.field === 'm_max') {
      await this.upsertModel(entry.p, entry.m, { maxTokens: Number(val) });
      return { sensitive: false, view: await this.renderModelEdit(entry.p, entry.m), summary: `Обновлён maxTokens` };
    }
    if (entry.field === 'm_name') {
      await this.upsertModel(entry.p, entry.m, { name: val });
      return { sensitive: false, view: await this.renderModelEdit(entry.p, entry.m), summary: `Обновлено имя` };
    }
    return null;
  }
}
