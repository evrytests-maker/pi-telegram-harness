export function escapeHtml(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function duration(value, { permanent = false, maximum = 31536000 } = {}) {
  if (permanent && value === 'permanent') return null;
  const match = /^(\d+)(s|m|h|d)$/.exec(value || '');
  if (!match) throw new Error('Длительность: 5m, 2h, 3d, «до ДД.ММ.ГГГГ [ЧЧ:ММ]» или permanent (если доступно).');
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[match[2]]);
  if (!Number.isSafeInteger(seconds) || seconds < 30 || seconds > maximum) throw new Error('Длительность вне допустимых границ (от 30 секунд).');
  return seconds;
}

export function parseUntilDate(value, { now = Date.now(), minimum = 60, maximum = 31536000, tzOffsetMinutes = 180 } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('Укажите дату окончания (например, 25.11.2026 18:00 или ISO-8601).');
  let targetMs = NaN;
  const ru = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?(?:[ T](\d{1,2}):(\d{2}))?$/.exec(raw);
  if (ru) {
    const day = Number(ru[1]);
    const month = Number(ru[2]);
    const nowLocal = new Date(now + tzOffsetMinutes * 60000);
    let year = ru[3] ? Number(ru[3].length === 2 ? `20${ru[3]}` : ru[3]) : nowLocal.getUTCFullYear();
    const hour = ru[4] !== undefined ? Number(ru[4]) : 0;
    const minute = ru[5] !== undefined ? Number(ru[5]) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
      throw new Error('Некорректная дата или время.');
    }
    const build = (y) => {
      const check = new Date(Date.UTC(y, month - 1, day, hour, minute, 0));
      if (check.getUTCFullYear() !== y || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
        throw new Error('Некорректная календарная дата.');
      }
      return check.getTime() - tzOffsetMinutes * 60000;
    };
    targetMs = build(year);
    if (!ru[3] && targetMs <= now) targetMs = build(year + 1);
  } else {
    const isoNoTz = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw);
    if (isoNoTz) {
      const [, y, mo, d, h = '0', mi = '0', s = '0'] = isoNoTz;
      const check = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
      if (check.getUTCFullYear() !== Number(y) || check.getUTCMonth() !== Number(mo) - 1 || check.getUTCDate() !== Number(d)) {
        throw new Error('Некорректная календарная дата.');
      }
      targetMs = check.getTime() - tzOffsetMinutes * 60000;
    } else {
      targetMs = Date.parse(raw);
    }
  }
  if (!Number.isFinite(targetMs)) throw new Error('Не удалось распознать дату. Используйте ДД.ММ.ГГГГ [ЧЧ:ММ] или ISO-8601.');
  const seconds = Math.round((targetMs - now) / 1000);
  if (seconds < minimum) throw new Error(`Указанная дата уже прошла или ближе ${minimum} секунд.`);
  if (seconds > maximum) throw new Error('Срок не может превышать 365 дней.');
  return { seconds, untilMs: targetMs };
}

export function formatDateRu(ms, tzOffsetMinutes = 180) {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms + tzOffsetMinutes * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} МСК`;
}

export function formatDurationRu(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'бессрочно';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const parts = [];
  if (days) parts.push(`${days} дн`);
  if (hours) parts.push(`${hours} ч`);
  if (mins && !days) parts.push(`${mins} мин`);
  return parts.join(' ') || `${seconds} сек`;
}

const CATEGORY_LABELS_RU = Object.freeze({
  threat: 'угроза',
  personal_data: 'личные данные',
  harassment: 'травля',
  flamewar: 'срач',
  mother_insult: 'оскорбление матери',
  spam: 'спам',
  advertising: 'реклама',
  prohibited_media: 'запрещённый контент',
  unsafe_link: 'опасная ссылка',
  provocation: 'провокация',
  review: 'проверка',
});

const ACTION_LABELS_RU_MAP = Object.freeze({
  auto_mute: 'автомут',
  emergency_mute: 'экстренный мут',
  emergency_delete: 'экстренное удаление',
  mute: 'мут',
  delete: 'удаление сообщения',
  warn: 'варн',
  ban: 'бан',
  unmute: 'размут',
  unban: 'разбан',
  clearwarns: 'снятие варнов',
  ping_admin: 'вызов админов',
  propose: 'запрос на модерацию',
  scam_mute_delete: 'антискам: мут + удаление',
  review: 'проверка',
});

const SOURCE_LABELS_RU = Object.freeze({
  moderation_llm: 'ИИ-модерация',
  emergency_llm: 'экстренная модерация',
  emergency_parallel: 'экстренная модерация',
  staff_fast_path: 'команда админа',
  staff_llm: 'приказ админа',
  deterministic: 'авто-фильтр',
  scam_filter: 'авто-фильтр',
  algorithm: 'авто-фильтр',
  link_safety: 'проверка ссылок',
  admin_confirm: 'подтверждение админа',
  confirm_button: 'подтверждение админа',
  command: 'команда',
  user_report: 'жалоба участника',
});

const TEMP_LEVEL_LABELS_RU = Object.freeze({
  calm: 'спокойно',
  warm: 'оживлённо',
  hot: 'напряжённо',
  critical: 'критически',
});

export function formatCategoryRu(category) {
  const key = String(category ?? '').trim().toLowerCase();
  return CATEGORY_LABELS_RU[key] || (key || 'проверка');
}

export function formatActionRu(action) {
  const key = String(action ?? '').trim().toLowerCase();
  return ACTION_LABELS_RU_MAP[key] || (key || 'действие');
}

export function formatSourceRu(source) {
  const key = String(source ?? '').trim().toLowerCase();
  return SOURCE_LABELS_RU[key] || (key || 'система');
}

export function formatTempLevelRu(level) {
  const key = String(level ?? '').trim().toLowerCase();
  return TEMP_LEVEL_LABELS_RU[key] || (key || 'спокойно');
}

export const TEXT_TRUNCATION_NOTICE = '\n\n… (ответ обрезан по лимиту длины)';

export function clampTelegramText(text, maxLen = 12000) {
  const input = String(text ?? '');
  if (input.length <= maxLen) return input;
  if (maxLen <= TEXT_TRUNCATION_NOTICE.length) return sliceUtf16Safe(input, maxLen);
  return `${sliceUtf16Safe(input, maxLen - TEXT_TRUNCATION_NOTICE.length)}${TEXT_TRUNCATION_NOTICE}`;
}

export function extractRetryAfterSec(err) {
  const param = Number(err?.parameters?.retry_after ?? err?.error?.parameters?.retry_after);
  if (Number.isFinite(param) && param > 0) return param;
  const msg = String(err?.description || err?.message || '');
  const match = /retry after (\d+(?:\.\d+)?)/i.exec(msg);
  if (match) {
    const sec = Number(match[1]);
    if (Number.isFinite(sec) && sec > 0) return sec;
  }
  return 0;
}

export function sliceUtf16Safe(text, maxLen) {
  const input = String(text ?? '');
  if (input.length <= maxLen) return input;
  if (maxLen <= 0) return '';
  let end = maxLen;
  const last = input.charCodeAt(end - 1);
  const next = input.charCodeAt(end);
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF && end > 1) {
    end -= 1;
  }
  return input.slice(0, end);
}

export function splitUtf16Safe(text, maxLen = 3500) {
  const input = String(text ?? '');
  if (!input) return [];
  const limit = Math.max(2, Math.floor(maxLen));
  const chunks = [];
  let offset = 0;
  while (offset < input.length) {
    let hardEnd = Math.min(input.length, offset + limit);
    let end = hardEnd;
    if (hardEnd < input.length) {
      const last = input.charCodeAt(hardEnd - 1);
      const next = input.charCodeAt(hardEnd);
      if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF && hardEnd - offset > 1) {
        hardEnd -= 1;
        end = hardEnd;
      }
      const windowSize = Math.min(400, Math.floor(limit / 2));
      const searchStart = Math.max(offset + 1, hardEnd - windowSize);
      const doubleNl = hardEnd - 2 >= searchStart ? input.lastIndexOf('\n\n', hardEnd - 2) : -1;
      if (doubleNl >= searchStart) {
        end = doubleNl + 2;
      } else {
        const singleNl = input.lastIndexOf('\n', hardEnd - 1);
        if (singleNl >= searchStart) {
          end = singleNl + 1;
        } else {
          for (let i = hardEnd - 1; i >= searchStart; i -= 1) {
            if (/\s/.test(input[i])) {
              end = i + 1;
              break;
            }
          }
        }
      }
    }
    if (end <= offset) end = Math.min(input.length, offset + 1);
    chunks.push(input.slice(offset, end));
    offset = end;
  }
  return chunks;
}

export async function sendText(api, chatId, text, { threadId = 0, replyTo, maxRetryAfterSec = 35, ...options } = {}) {
  const input = clampTelegramText(text, 12000);
  const sent = [];
  const chunks = splitUtf16Safe(input, 3500);
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i];
    const params = {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(i === 0 && replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      link_preview_options: { is_disabled: true },
      ...options,
    };
    try {
      sent.push(await api.sendMessage(chatId, chunk, params));
    } catch (err) {
      const retrySec = extractRetryAfterSec(err);
      if (retrySec > 0 && retrySec <= maxRetryAfterSec) {
        await new Promise((r) => {
          const timer = setTimeout(r, Math.ceil((retrySec + 0.5) * 1000));
          timer.unref?.();
        });
        sent.push(await api.sendMessage(chatId, chunk, params));
      } else {
        throw err;
      }
    }
  }
  return sent;
}

export class BoundedCooldown {
  constructor(max = 5000, now = Date.now) {
    this.entries = new Map();
    this.max = max;
    this.now = now;
    this._writesSincePrune = 0;
  }
  _prune(now) {
    for (const [k, expiry] of this.entries) if (expiry <= now) this.entries.delete(k);
    this._writesSincePrune = 0;
  }
  _maybePrune(now) {
    this._writesSincePrune += 1;
    if (this._writesSincePrune >= 64 || this.entries.size >= this.max) {
      this._prune(now);
    }
  }
  _getAlive(key, now) {
    const expiry = this.entries.get(key);
    if (expiry === undefined) return 0;
    if (expiry <= now) {
      this.entries.delete(key);
      return 0;
    }
    return expiry;
  }
  isCoolingDown(key) {
    const now = this.now();
    return this._getAlive(key, now) > now;
  }
  set(key, ms) {
    const now = this.now();
    this._maybePrune(now);
    this.entries.delete(key);
    this.entries.set(key, now + ms);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
  }
  take(key, ms) {
    const now = this.now();
    if (this._getAlive(key, now) > now) return false;
    this._maybePrune(now);
    this.entries.set(key, now + ms);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    return true;
  }
}

function setBoundedCache(cache, key, value, expiresAt, max = 500) {
  if (!cache) return;
  cache.delete(key);
  cache.set(key, { value, expiresAt });
  while (cache.size > max) cache.delete(cache.keys().next().value);
}

export async function isChatTelegramAdmin(api, cache, chatId, userId, { ttlMs = 60000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(chatId) || chatId >= 0) return true;
  if (!Number.isSafeInteger(userId) || userId <= 0) return false;
  if (typeof api?.getChatMember !== 'function') return true;
  const ts = now();
  const key = `adm:${chatId}:${userId}`;
  const hit = cache?.get(key);
  if (hit && hit.expiresAt > ts) return hit.value;
  try {
    const member = await api.getChatMember(chatId, userId);
    const ok = ['creator', 'administrator'].includes(member?.status);
    setBoundedCache(cache, key, ok, ts + ttlMs);
    return ok;
  } catch {
    setBoundedCache(cache, key, false, ts + 5000);
    return false;
  }
}

export async function isLinkedSenderChat(api, cache, chatId, senderChatId, { ttlMs = 300000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(senderChatId) || senderChatId >= 0) return false;
  if (senderChatId === chatId) return true;
  if (!Number.isSafeInteger(chatId) || chatId >= 0) return false;
  if (typeof api?.getChat !== 'function') return true;
  const ts = now();
  const key = `lnk:${chatId}`;
  const hit = cache?.get(key);
  if (hit && hit.expiresAt > ts) return hit.value === senderChatId;
  try {
    const chat = await api.getChat(chatId);
    const linked = Number.isSafeInteger(chat?.linked_chat_id) ? chat.linked_chat_id : null;
    setBoundedCache(cache, key, linked, ts + ttlMs, 200);
    return linked === senderChatId;
  } catch {
    setBoundedCache(cache, key, null, ts + 5000, 200);
    return false;
  }
}

export async function getChatAdminSet(api, cache, chatId, { ttlMs = 60000, now = Date.now } = {}) {
  if (!Number.isSafeInteger(chatId) || chatId >= 0 || typeof api?.getChatAdministrators !== 'function') return null;
  const ts = now();
  const key = `adms:${chatId}`;
  const hit = cache?.get(key);
  if (hit && hit.expiresAt > ts) return hit.value;
  try {
    const members = await api.getChatAdministrators(chatId);
    if (!Array.isArray(members)) return null;
    const ids = new Set();
    const usernames = new Set();
    for (const m of members) {
      if (m?.user?.is_bot) continue;
      if (Number.isSafeInteger(m?.user?.id) && m.user.id > 0) ids.add(m.user.id);
      if (typeof m?.user?.username === 'string' && m.user.username) usernames.add(m.user.username.toLowerCase());
    }
    const result = { ids, usernames };
    setBoundedCache(cache, key, result, ts + ttlMs, 200);
    return result;
  } catch {
    return null;
  }
}
