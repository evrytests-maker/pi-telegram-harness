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
    let end = Math.min(input.length, offset + limit);
    if (end < input.length) {
      const last = input.charCodeAt(end - 1);
      const next = input.charCodeAt(end);
      if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF && end - offset > 1) {
        end -= 1;
      }
    }
    chunks.push(input.slice(offset, end));
    offset = end;
  }
  return chunks;
}

export async function sendText(api, chatId, text, { threadId = 0, replyTo, maxRetryAfterSec = 35, ...options } = {}) {
  const input = sliceUtf16Safe(text, 12000);
  const sent = [];
  for (const chunk of splitUtf16Safe(input, 3500)) {
    const params = {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      link_preview_options: { is_disabled: true },
      ...options,
    };
    try {
      sent.push(await api.sendMessage(chatId, chunk, params));
    } catch (err) {
      const retrySec = extractRetryAfterSec(err);
      if (retrySec > 0 && retrySec <= maxRetryAfterSec) {
        await new Promise((r) => setTimeout(r, Math.ceil((retrySec + 0.5) * 1000)));
        sent.push(await api.sendMessage(chatId, chunk, params));
      } else {
        throw err;
      }
    }
  }
  return sent;
}

export class BoundedCooldown {
  constructor(max = 5000, now = Date.now) { this.entries = new Map(); this.max = max; this.now = now; }
  _prune(now) {
    for (const [k, expiry] of this.entries) if (expiry <= now) this.entries.delete(k);
  }
  isCoolingDown(key) {
    const now = this.now();
    this._prune(now);
    return (this.entries.get(key) || 0) > now;
  }
  set(key, ms) {
    const now = this.now();
    this._prune(now);
    this.entries.set(key, now + ms);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
  }
  take(key, ms) {
    const now = this.now();
    this._prune(now);
    if ((this.entries.get(key) || 0) > now) return false;
    this.entries.set(key, now + ms);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    return true;
  }
}
