export function escapeHtml(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function duration(value, { permanent = false, maximum = 31536000 } = {}) {
  if (permanent && value === 'permanent') return null;
  const match = /^(\d+)(s|m|h|d)$/.exec(value || '');
  if (!match) throw new Error('Длительность: 5m, 2h, 3d или permanent (если доступно).');
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[match[2]]);
  if (!Number.isSafeInteger(seconds) || seconds < 30 || seconds > maximum) throw new Error('Длительность вне допустимых границ (от 30 секунд).');
  return seconds;
}

export async function sendText(api, chatId, text, { threadId = 0, replyTo, ...options } = {}) {
  const input = String(text).slice(0, 12000);
  const sent = [];
  for (let offset = 0; offset < input.length; offset += 3500) {
    sent.push(await api.sendMessage(chatId, input.slice(offset, offset + 3500), {
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      link_preview_options: { is_disabled: true },
      ...options,
    }));
  }
  return sent;
}

export class BoundedCooldown {
  constructor(max = 5000, now = Date.now) { this.entries = new Map(); this.max = max; this.now = now; }
  take(key, ms) {
    const now = this.now();
    for (const [k, expiry] of this.entries) if (expiry <= now) this.entries.delete(k);
    if ((this.entries.get(key) || 0) > now) return false;
    this.entries.set(key, now + ms);
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
    return true;
  }
}
