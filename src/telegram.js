import { InputFile } from 'grammy';
import { duration, parseUntilDate, formatDateRu, formatDurationRu, sendText, BoundedCooldown } from './util.js';
import { WARN_LIMIT } from './moderation.js';
import { TelegramLiveStream, redactSecrets } from './stream.js';
import { ChatRunQueue } from './chat-queue.js';
import { EmergencySwarm } from './emergency.js';
import { unquoted } from './triggers/text.js';

// Telegram offsets and JS slice both use UTF-16 code units. Preserve the actual
// message for context, but do not attribute a formatted quotation to its sender.
function outsideQuotes(text, entities) {
  const ranges = entities.filter((e) => ['blockquote', 'expandable_blockquote', 'code', 'pre'].includes(e.type))
    .sort((a, b) => a.offset - b.offset);
  if (!ranges.length) return text;
  let result = '', end = 0;
  for (const { offset, length } of ranges) {
    if (offset > end) result += text.slice(end, offset);
    result += '\n'; end = Math.max(end, offset + length);
  }
  return result + text.slice(end);
}

export function normalizeMessage(raw) {
  const text = raw.text || raw.caption || '';
  const entities = raw.entities || raw.caption_entities || [];
  const mentions = entities.filter((e) => e.type === 'text_mention').map((e) => e.user.id);
  const mentionedUsernames = entities.filter((e) => e.type === 'mention')
    .map((e) => text.slice(e.offset, e.offset + e.length).replace(/^@/u, '').toLowerCase()).slice(0, 100);
  const urls = entities.flatMap((entity) => {
    if (entity.type === 'text_link' && typeof entity.url === 'string') return [entity.url];
    if (entity.type === 'url') return [text.slice(entity.offset, entity.offset + entity.length)];
    return [];
  }).slice(0, 32);
  const media = raw.photo ? { kind: 'photo' }
    : raw.document ? { kind: 'document' }
    : raw.voice ? { kind: 'voice', duration: raw.voice.duration }
    : raw.video ? { kind: 'video', duration: raw.video.duration }
    : raw.video_note ? { kind: 'video_note', duration: raw.video_note.duration }
    : raw.animation ? { kind: 'animation' }
    : raw.sticker ? { kind: 'sticker' }
    : raw.audio ? { kind: 'audio', duration: raw.audio.duration }
    : undefined;
  const replyRaw = raw.reply_to_message;
  const replyTextRaw = replyRaw ? String(replyRaw.text || replyRaw.caption || '').trim() : '';
  const senderChatId = Number.isSafeInteger(raw.sender_chat?.id) ? raw.sender_chat.id : null;
  const displayName = raw.sender_chat?.title
    ? String(raw.sender_chat.title).slice(0, 100)
    : [raw.from?.first_name, raw.from?.last_name].filter(Boolean).join(' ').slice(0, 100);
  const displayUsername = (raw.sender_chat?.username || raw.from?.username)?.slice(0, 32);
  const isGroupAnonymousBot = raw.from?.id === 1087968824 && raw.sender_chat?.id === raw.chat?.id;
  const isChannelSenderBot = raw.from?.id === 136817688 && raw.sender_chat?.type === 'channel';
  return {
    chatId: raw.chat.id, chatType: raw.chat?.type || 'group',
    ...(raw.chat?.title ? { chatTitle: String(raw.chat.title).slice(0, 120) } : {}),
    userId: raw.from?.id || 0, messageId: raw.message_id,
    threadId: raw.message_thread_id || 0, timestamp: raw.date * 1000, editedAt: raw.edit_date ? raw.edit_date * 1000 : undefined,
    text: text.slice(0, 12000), name: displayName,
    replyToUserId: replyRaw?.from?.id,
    ...(Number.isSafeInteger(replyRaw?.message_id) ? { replyToMessageId: replyRaw.message_id } : {}),
    ...(replyTextRaw ? { replyToText: replyTextRaw.slice(0, 600) } : {}),
    username: displayUsername,
    mentionedUserIds: mentions, mentionedUsernames, hasMentions: mentions.length > 0 || mentionedUsernames.length > 0,
    urls, media, forwarded: Boolean(raw.forward_origin), authoredText: outsideQuotes(text, entities).slice(0, 12000),
    // Never mark channel/anonymous-admin proxy senders as bots so they cannot bypass SituationDetector.
    isBot: Boolean(raw.from?.is_bot && !isChannelSenderBot && !isGroupAnonymousBot),
    // Anonymous/sender-chat messages must never borrow privileges from from.id.
    // Trusted chat/channel IDs are verified explicitly against ADMIN_SENDER_CHAT_IDS.
    anonymous: Boolean(raw.sender_chat),
    ...(senderChatId !== null ? { senderChatId } : {}),
    ...(raw.is_automatic_forward ? { isAutomaticForward: true } : {}),
  };
}

export function isExplicit(raw, botInfo) {
  const text = raw.text || raw.caption || '';
  const entities = raw.entities || raw.caption_entities || [];
  const outside = outsideQuotes(text, entities).normalize('NFKC');
  const nameAlt = '(?:тали|таля|талик|таличк\\p{L}*|талюш\\p{L}*|tali)';
  const addressedByName = !raw.forward_origin && (
    new RegExp(`^\\s*(?:(?:привет|приветик|хай|ку|даров\\p{L}*|эй|ало|алло|ну|слышь?|слушай|о|а|помоги|скажи|подскажи|ответь|hey|hi|yo)[\\s,!:—-]+)?${nameAlt}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(outside)
    || new RegExp(`(?:^|[\\s,!:—-])${nameAlt}\\s*[?!.,)]*$`, 'iu').test(outside)
    || new RegExp(`,\\s*${nameAlt}\\s*,`, 'iu').test(outside)
  );
  if (addressedByName) return true;
  if (/^\/ai(?:@[a-zA-Z0-9_]+)?(?:\s|$)/i.test(text)) {
    const command = text.split(/\s/)[0];
    return !command.includes('@') || (botInfo?.username && command.split('@')[1].toLowerCase() === botInfo.username.toLowerCase());
  }
  if (raw.reply_to_message?.from?.id === botInfo.id) return true;
  const uname = botInfo?.username ? String(botInfo.username).toLowerCase() : '';
  if (!uname) return false;
  if (entities.some((entity) => (entity.type === 'mention'
    && text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${uname}`)
    || (entity.type === 'text_mention' && entity.user?.id === botInfo.id))) return true;
  if (!raw.forward_origin) {
    const escaped = uname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(?:^|[^\\p{L}\\p{N}_])@${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(outside)) return true;
  }
  return false;
}

export function commandOf(raw, botInfo) {
  const text = raw.text || '';
  const match = /^\/([a-z]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  const botUname = botInfo?.username ? String(botInfo.username).toLowerCase() : '';
  if (!match || (match[2] && (!botUname || match[2].toLowerCase() !== botUname))) return null;
  return { name: match[1].toLowerCase(), args: match[3] || '' };
}

function preservePendingReview(previous, current, messageId, timestamp) {
  if (!previous?.shouldInvoke) return current;
  if (previous.urgent && Date.now() - timestamp <= 120000) {
    const rules = { threat: 'credible_threat', personal_data: 'potential_doxxing' };
    const categories = (previous.urgentCategories || []).filter((category) => (current.marks || [])
      .some((mark) => mark.rule === rules[category] && mark.urgent && mark.evidenceMessageIds?.includes(messageId)));
    if (categories.length) return { ...current, shouldInvoke: true, urgent: true,
      urgentCategories: [...new Set([...(current.urgentCategories || []), ...categories])], urgentEvidenceMessageIds: [messageId] };
  }
  if (current.shouldInvoke) return current;
  const previousRules = new Set((previous.marks || []).filter((mark) => mark.evidenceMessageIds?.includes(messageId)).map((mark) => mark.rule));
  const stillRelevant = (current.marks || []).some((mark) => previousRules.has(mark.rule) && mark.evidenceMessageIds?.includes(messageId));
  return stillRelevant ? { ...current, shouldInvoke: true, activation: previous.activation,
    ...(previous.activation === 'chat' ? { chatEvidenceMessageIds: previous.chatEvidenceMessageIds } : {}) } : current;
}

const VISION_SUPPORTED_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const VISION_DIRECT_MAX_BYTES = 3500000;

export function hasImageAttachment(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (Array.isArray(raw.photo) && raw.photo.length > 0) return true;
  if (raw.document?.mime_type?.startsWith('image/')) return true;
  if (raw.sticker && !raw.sticker.is_animated && !raw.sticker.is_video && raw.sticker.file_id) return true;
  return false;
}

export function detectImageMime(buffer, fallbackMime = 'image/jpeg') {
  if (Buffer.isBuffer(buffer) && buffer.length >= 12) {
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    const gif = buffer.subarray(0, 6).toString('ascii');
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  }
  const clean = typeof fallbackMime === 'string' ? fallbackMime.split(';')[0].trim().toLowerCase() : '';
  return VISION_SUPPORTED_MIMES.has(clean) ? clean : 'image/jpeg';
}

export async function prepareVisionImage(buffer, hintMime = 'image/jpeg') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  const detected = detectImageMime(buffer, '');
  const mime = VISION_SUPPORTED_MIMES.has(detected) ? detected : detectImageMime(null, hintMime);
  const needsTranscode = !VISION_SUPPORTED_MIMES.has(detected) || buffer.length > VISION_DIRECT_MAX_BYTES;
  if (needsTranscode && buffer.length >= 32) {
    try {
      const { default: sharp } = await import('sharp');
      const normalized = await sharp(buffer)
        .rotate()
        .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();
      if (normalized.length > 0 && normalized.length <= VISION_DIRECT_MAX_BYTES) {
        return { type: 'image', data: normalized.toString('base64'), mimeType: 'image/jpeg' };
      }
    } catch { /* fall back to raw bytes below */ }
  }
  if (buffer.length > 5000000) return null;
  return { type: 'image', data: buffer.toString('base64'), mimeType: mime };
}

export async function downloadImage(api, token, raw, maxBytes) {
  const candidate = raw?.photo?.at(-1)
    || (raw?.document?.mime_type?.startsWith('image/') ? raw.document : null)
    || (raw?.sticker && !raw.sticker.is_animated && !raw.sticker.is_video && raw.sticker.file_id ? raw.sticker : null);
  if (!candidate) return null;
  if (candidate.file_size > maxBytes) throw new Error('Image too large');
  const file = await api.getFile(candidate.file_id);
  if (!file.file_path || file.file_size > maxBytes) throw new Error('Image unavailable or too large');
  // Never log this URL: it contains the Telegram credential.
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path.split('/').map(encodeURIComponent).join('/')}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok) throw new Error('Telegram download failed');
  const chunks = []; let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('Image too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const RU_MONTHS = {
  январ: 1, феврал: 2, март: 3, апрел: 4, ма: 5, июн: 6, июл: 7, август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12,
};

const DIRECT_ORDER_DISQUALIFY_RE = /\?|(?:^|[^\p{L}\p{N}_])(?:не|нет|ненадо|не\s+надо|передумал\p{L}*|отмена|не\s+стоит|не\s+нужно|если|разве|ли|почему|зачем|можно\s+ли|стоит\s+ли|положен\p{L}*)(?=$|[^\p{L}\p{N}_])/iu;
const DIRECT_ORDER_UNPARSED_DURATION_RE = /(?:^|\s)(?:до\s+\S|на\s+(?:пар\p{L}*|нескольк\p{L}*|пол\p{L}*|сут\p{L}*|ден\p{L}*|дн\p{L}*|час\p{L}*|мин\p{L}*|сек\p{L}*|недел\p{L}*|месяц\p{L}*|год\p{L}*|\d+\s*\S))/iu;

/**
 * Deterministic code fast-path for direct admin/owner moderation orders to Tali
 * (e.g. "Тали, замуть этого чела на 2 часа / до 25 ноября / до 25.11.2026 18:00").
 * Strictly rejects questions, negations, ambiguous durations, and never fast-paths `ban`
 * (bans always go through LLM + system-level `canUnlockBan` gate).
 * Returns null if phrasing is complex/ambiguous so the LLM handles it via staff_moderate.
 */
export function parseDirectStaffOrder(text, { targetId = null, replyToMessageId = null, now = Date.now(), tzOffsetMinutes = 180, botUsername = null } = {}) {
  const s = unquoted(String(text || '')).trim();
  if (!s || DIRECT_ORDER_DISQUALIFY_RE.test(s)) return null;
  const botTag = botUsername ? `|@${String(botUsername).replace(/^@/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` : '|@[a-z0-9_]+';
  const body = s
    .replace(new RegExp(`^\\s*(?:(?:привет|эй|слушай|hey|hi)[\\s,!:—-]+)?(?:тали|таля|талик|таличк\\p{L}*|талюш\\p{L}*|tali${botTag})[\\s,!:—-]*`, 'iu'), '')
    .replace(/^(?:(?:пожалуйста|пж|плиз|давай|быстро|срочно)[\s,!:—-]+)+/iu, '')
    .trim();
  if (!body) return null;
  const hasCompoundMod = /(?:^|[^\p{L}\p{N}_])(?:замуть|замутить|мут|заварн\p{L}*|варн|забан\p{L}*|бан|бань|размуть|разбан\p{L}*)(?=$|[^\p{L}\p{N}_])/iu.test(body);
  if (!hasCompoundMod) {
    const reasonMatch = /(?:^|\s)за\s+([^,.!?\n]{2,120})/iu.exec(body);
    const deleteReason = reasonMatch ? reasonMatch[1].trim() : 'По решению администратора';
    // 1. Delete last N messages ("удали последние 20 сообщений", "снеси 10 последних", "удали последнее сообщение")
    const lastNum = /^(?:удал(?:и|ить)|снес(?:и|ти)|убер(?:и|ать)|очист(?:и|ить)|почист(?:и|ить))\s+(?:последн\p{L}*\s+(\d+)|(\d+)\s+последн\p{L}*)(?:\s+(?:сообщ\p{L}*|пост\p{L}*))?(?=$|[\s,.!])/iu.exec(body);
    if (lastNum) {
      const n = Number(lastNum[1] || lastNum[2]);
      if (Number.isInteger(n) && n >= 1 && n <= 1000) {
        return { action: 'delete', lastCount: n, reason: deleteReason };
      }
      return null;
    }
    if (!replyToMessageId && /^(?:удал(?:и|ить)|снес(?:и|ти)|убер(?:и|ать))\s+последн(?:ее|ий)\s+(?:сообщение|пост)(?=$|[\s,.!])/iu.test(body)) {
      return { action: 'delete', lastCount: 1, reason: deleteReason };
    }
    // 2. Delete all messages of a specific user ("удали все его сообщения", "удали все сообщения этого чела / @user")
    const userBulk = /^(?:удал(?:и|ить)|снес(?:и|ти)|убер(?:и|ать)|очист(?:и|ить)|почист(?:и|ить))\s+(?:(?:все|всё)\s+(?:его|её|ее|их)\s+(?:сообщ\p{L}*|пост\p{L}*)|(?:все|всё)\s+(?:сообщ\p{L}*|пост\p{L}*)\s+(?:этого|этой|данного|пользовател\p{L}*|участник\p{L}*|чел\p{L}*|юзер\p{L}*|спамер\p{L}*|от\s+\S+|@[a-z0-9_]+)|(?:его|её|ее|их)\s+сообщения|сообщения\s+(?:этого|этой|данного|пользовател\p{L}*|участник\p{L}*|чел\p{L}*|юзер\p{L}*|спамер\p{L}*|@[a-z0-9_]+))(?=$|[\s,.!])/iu.test(body);
    if (userBulk) {
      if (Number.isSafeInteger(targetId) && targetId > 0) {
        return { action: 'delete', userId: targetId, reason: deleteReason };
      }
      return null; // User-scoped order without resolved target -> let LLM inspect context/clarify, never wipe whole chat.
    }
    // 3. Delete ALL messages in the chat/topic ("удали все сообщения", "удали всё", "очисти чат")
    const allChatMatch = /^(?:(?:удал(?:и|ить)|снес(?:и|ти)|убер(?:и|ать)|очист(?:и|ить)|почист(?:и|ить))\s+(?:все\s+(?:сообщения|сообщ\p{L}*|посты)|всё|все)(?:\s+(?:в\s+(?:этом\s+)?(?:чате|топике|теме|переписке)|тут|здесь))?|(?:очист(?:и|ить)|почист(?:и|ить))\s+(?:весь\s+|всю\s+)?(?:чат|топик|тему|историю|переписку))(?=$|[\s,.!])/iu.exec(body);
    if (allChatMatch) {
      const rest = body.slice(allChatMatch[0].length);
      if (!/@[a-z0-9_]+|(?:^|[^\p{L}\p{N}_])(?:его|её|ее|их|этого|этой|пользовател\p{L}*|участник\p{L}*|чел\p{L}*|юзер\p{L}*|спамер\p{L}*|от\s+)(?=$|[^\p{L}\p{N}_])/iu.test(rest)) {
        return { action: 'delete', all: true, reason: deleteReason };
      }
      return null;
    }
    // 4. Delete single replied-to message ("удали это сообщение", "удали")
    if (Number.isSafeInteger(replyToMessageId) && replyToMessageId > 0
      && /^(?:удал(?:и|ить)|снес(?:и|ти)|убер(?:и|ать))(?:\s+(?:это|его|её|сообщение|это\s+сообщение|пост|спам|рекламу))?(?=$|[\s,.!])/iu.test(body)) {
      return {
        action: 'delete',
        messageId: replyToMessageId,
        userId: Number.isSafeInteger(targetId) && targetId > 0 ? targetId : null,
        seconds: null,
        reason: deleteReason,
      };
    }
  }
  if (!Number.isSafeInteger(targetId) || targetId <= 0) return null;
  let action = null;
  if (/^(?:сними|очисти|убери)\s+варн\p{L}*(?=$|[\s,.!])/iu.test(body)) action = 'clearwarns';
  else if (/^(?:размуть|размутить|анмут|сними\s+мут)(?=$|[\s,.!])/iu.test(body)) action = 'unmute';
  else if (/^(?:разбань|разбанить|анбан)(?=$|[\s,.!])/iu.test(body)) action = 'unban';
  else if (/^(?:замуть|замутить|заткни)(?=$|[\s,.!])/iu.test(body)) action = 'mute';
  else if (/^(?:выдай\s+варн|дай\s+варн|заварн\p{L}*)(?=$|[\s,.!])/iu.test(body)) action = 'warn';
  if (!action) return null;

  if (['clearwarns', 'unmute', 'unban'].includes(action)) {
    return { action, userId: targetId, seconds: null, reason: 'По решению администратора' };
  }

  let seconds = null;
  const reasonMatch = /(?:^|\s)за\s+([^,.!?\n]{2,120})/iu.exec(body);
  const reason = reasonMatch ? reasonMatch[1].trim() : 'По решению администратора';

  const relRu = /(?:^|\s)(?:на\s+)?(\d+)\s*(сек\p{L}*|мин\p{L}*|час\p{L}*|ч\.?|дн\p{L}*|ден\p{L}*|сут\p{L}*|недел\p{L}*)/iu.exec(body);
  const relShort = /(?:^|\s)(\d+)(s|m|h|d)(?=$|[\s,.!?])/i.exec(body);
  const untilNum = /(?:^|\s)до\s+(\d{1,2}\.\d{1,2}(?:\.\d{2,4})?(?:\s+\d{1,2}:\d{2})?)/iu.exec(body);
  const untilRuMonth = /(?:^|\s)до\s+(\d{1,2})\s+(январ\p{L}*|феврал\p{L}*|март\p{L}*|апрел\p{L}*|ма[яй]\p{L}*|июн\p{L}*|июл\p{L}*|август\p{L}*|сентябр\p{L}*|октябр\p{L}*|ноябр\p{L}*|декабр\p{L}*)(?:\s+(\d{4}))?(?:\s+(?:в\s+)?(\d{1,2}):(\d{2}))?/iu.exec(body);
  const untilTomorrow = /(?:^|\s)до\s+завтра(?:\s+(?:в\s+|до\s+)?(\d{1,2}):(\d{2}))?/iu.exec(body);

  try {
    if (untilNum) {
      seconds = parseUntilDate(untilNum[1], { now, minimum: action === 'warn' ? 30 : 60, tzOffsetMinutes }).seconds;
    } else if (untilRuMonth) {
      const day = Number(untilRuMonth[1]);
      const monthWord = untilRuMonth[2].toLowerCase();
      const month = Object.entries(RU_MONTHS).find(([stem]) => monthWord.startsWith(stem))?.[1];
      if (!month) return null;
      const dateStr = `${day}.${month}${untilRuMonth[3] ? `.${untilRuMonth[3]}` : ''}${untilRuMonth[4] ? ` ${untilRuMonth[4]}:${untilRuMonth[5]}` : ''}`;
      seconds = parseUntilDate(dateStr, { now, minimum: action === 'warn' ? 30 : 60, tzOffsetMinutes }).seconds;
    } else if (untilTomorrow) {
      const localTomorrow = new Date(now + tzOffsetMinutes * 60000 + 86400000);
      const y = localTomorrow.getUTCFullYear();
      const mo = localTomorrow.getUTCMonth() + 1;
      const d = localTomorrow.getUTCDate();
      const time = untilTomorrow[1] ? ` ${untilTomorrow[1]}:${untilTomorrow[2]}` : ' 00:00';
      seconds = parseUntilDate(`${d}.${mo}.${y}${time}`, { now, minimum: action === 'warn' ? 30 : 60, tzOffsetMinutes }).seconds;
    } else if (relRu) {
      const n = Number(relRu[1]);
      const u = relRu[2].toLowerCase();
      const mult = u.startsWith('сек') ? 1 : u.startsWith('мин') ? 60 : u.startsWith('ч') ? 3600 : u.startsWith('недел') ? 604800 : 86400;
      seconds = n * mult;
    } else if (relShort) {
      seconds = duration(`${relShort[1]}${relShort[2]}`);
    } else if (action === 'mute' || DIRECT_ORDER_UNPARSED_DURATION_RE.test(body)) {
      return null; // Never fall back to permanent/null duration when a duration phrase could not be parsed.
    }
  } catch {
    return null;
  }
  if (action === 'mute' && (!Number.isInteger(seconds) || seconds < 60 || seconds > 31536000)) return null;
  if (action === 'warn' && seconds !== null && (!Number.isInteger(seconds) || seconds < 30 || seconds > 31536000)) return null;
  return { action, userId: targetId, seconds, reason };
}

export class TelegramController {
  constructor({ bot, config, detector, context, agent, moderation, database, worker, linkSafety, modelManager, healthMonitor, reports = null, logger }) {
    Object.assign(this, { bot, config, detector, context, agent, moderation, database, worker, linkSafety, modelManager, healthMonitor, reports, logger });
    this.cooldown = new BoundedCooldown();
    this.queue = new ChatRunQueue({
      maxPerChat: config.CHAT_QUEUE_MAX ?? 5,
      maxConcurrent: config.MAX_CONCURRENT_RUNS ?? 2,
    });
    const maxNormal = config.MAX_CONCURRENT_RUNS ?? 2;
    this.emergencySwarm = new EmergencySwarm({
      maxConcurrent: maxNormal <= 0 ? 0 : (config.EMERGENCY_MAX_CONCURRENT ?? 3),
      maxPerChat: config.EMERGENCY_PER_CHAT_MAX ?? 3,
    });
    this.running = 0; this.ocrPending = 0; this.linkPending = 0;
    this.activeReviews = new Map(); this.followUps = new Map();
    this.reacted = new Map();
    this.rateLimits = new Map();
    this.tasks = new Set(); this.stopping = false;
    this.pendingContext = new Map();
    this.ephemeralUiMessages = new Map();
    this.sequence = 0;
  }

  _uiAutoDeleteMs() {
    const raw = Number(this.config?.UI_AUTO_DELETE_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 30000;
  }

  _cancelUiAutoDelete(chatId, messageId) {
    if (!Number.isSafeInteger(messageId)) return;
    const key = `${chatId}:${messageId}`;
    const entry = this.ephemeralUiMessages.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.ephemeralUiMessages.delete(key);
  }

  _scheduleUiAutoDelete(chatId, messageId, { userId = null, clearPending = true } = {}) {
    if (this.stopping || !Number.isSafeInteger(messageId)) return;
    const key = `${chatId}:${messageId}`;
    this._cancelUiAutoDelete(chatId, messageId);
    while (this.ephemeralUiMessages.size >= 64) {
      const oldestKey = this.ephemeralUiMessages.keys().next().value;
      const oldest = this.ephemeralUiMessages.get(oldestKey);
      if (oldest) clearTimeout(oldest.timer);
      this.ephemeralUiMessages.delete(oldestKey);
    }
    const timer = setTimeout(() => {
      this.ephemeralUiMessages.delete(key);
      if (clearPending && Number.isSafeInteger(userId)) {
        this.modelManager?.clearPendingInput?.(chatId, userId, messageId);
      }
      this.bot.api.deleteMessage?.(chatId, messageId)?.catch?.(() => {});
    }, this._uiAutoDeleteMs());
    timer.unref?.();
    this.ephemeralUiMessages.set(key, { chatId, messageId, userId, timer });
  }

  async _deleteUiMessageNow(chatId, messageId, userId = null) {
    this._cancelUiAutoDelete(chatId, messageId);
    if (Number.isSafeInteger(userId)) {
      this.modelManager?.clearPendingInput?.(chatId, userId, messageId);
    }
    if (Number.isSafeInteger(messageId)) {
      await this.bot.api.deleteMessage?.(chatId, messageId)?.catch?.(() => {});
    }
  }

  _sessionHooks(chatId, threadId = 0) {
    return {
      getSessionStats: () => this.agent?.getSessionStats?.(chatId, threadId) || null,
      compactSession: async () => this.agent?.compactSession?.(chatId, threadId),
      resetSession: () => this.agent?.resetSession?.(chatId, threadId),
    };
  }

  launch(task) {
    if (this.stopping) return;
    const promise = Promise.resolve().then(task).catch((err) => this.logger.warn(
      { err: redactSecrets(err?.description || err?.message || String(err)).slice(0, 240) },
      'Background task failed; sensitive details omitted',
    ));
    this.tasks.add(promise);
    promise.finally(() => this.tasks.delete(promise));
  }

  reactTriggered(message, emoji = '😘') {
    if (!message || typeof this.bot?.api?.setMessageReaction !== 'function') return;
    const key = `${message.chatId}:${message.messageId}`;
    const prev = this.reacted.get(key);
    if (prev === emoji || (prev === '😘' && emoji === '🫡')) return;
    this.reacted.delete(key);
    this.reacted.set(key, emoji);
    while (this.reacted.size > 2000) this.reacted.delete(this.reacted.keys().next().value);
    this.bot.api.setMessageReaction(message.chatId, message.messageId, [{ type: 'emoji', emoji }])
      .catch((e) => this.logger.warn?.({ chatId: message.chatId, messageId: message.messageId, err: e?.description || e?.message }, 'Reaction failed'));
  }

  flushTriggerContext(key) {
    const pending = this.pendingContext.get(key);
    if (!pending) return;
    clearTimeout(pending.timer); this.pendingContext.delete(key);
    pending.run.contextReady = true;
    this.launch(() => this.invoke(pending.run));
  }

  scheduleTriggerContext(run) {
    const key = `${run.message.chatId}:${run.message.threadId || 0}:${run.message.messageId}`;
    if (this.pendingContext.has(key)) return;
    if (this.pendingContext.size >= 16) this.flushTriggerContext(this.pendingContext.keys().next().value);
    const pending = { run, observed: new Set(), timer: null };
    this.pendingContext.set(key, pending);
    // Cap total wait relative to original message timestamp so repeated edits cannot starve review indefinitely.
    const maxWait = Math.max(0, (run.message.timestamp + this.config.TRIGGER_CONTEXT_WAIT_MS * 2) - Date.now());
    const waitMs = Math.min(this.config.TRIGGER_CONTEXT_WAIT_MS, maxWait);
    pending.timer = setTimeout(() => this.flushTriggerContext(key), waitMs);
    pending.timer.unref();
    // OCR may have delayed scheduling while the conversation continued.
    const rows = this.context.getAround(run.message.chatId, run.message.messageId, {
      before: 0, after: this.config.TRIGGER_CONTEXT_AFTER, threadId: run.message.threadId,
    });
    for (const row of rows) if (row.messageId > run.message.messageId) pending.observed.add(row.messageId);
    if (pending.observed.size >= this.config.TRIGGER_CONTEXT_AFTER) this.flushTriggerContext(key);
  }

  cancelTriggerContext(message) {
    const key = `${message.chatId}:${message.threadId || 0}:${message.messageId}`;
    const pending = this.pendingContext.get(key);
    if (pending) { clearTimeout(pending.timer); this.pendingContext.delete(key); }
    return pending?.run;
  }

  observeTriggerContext(message) {
    for (const [key, pending] of this.pendingContext) {
      if (pending.run.message.chatId !== message.chatId || (pending.run.message.threadId || 0) !== (message.threadId || 0)
        || message.messageId <= pending.run.message.messageId) continue;
      pending.observed.add(message.messageId);
      if (pending.observed.size >= this.config.TRIGGER_CONTEXT_AFTER) this.flushTriggerContext(key);
    }
  }

  async checkLinks(message) {
    if (!this.context.isCurrent(message)) return;
    const report = await this.linkSafety.checkMessage(message);
    if (!this.context.isCurrent(message)) return;
    if (!report.deterministicAction) {
      if (report.adminAlert?.required) await this.moderation.ping({
        message, decision: { evidenceMessageIds: report.adminAlert.evidenceMessageIds || [message.messageId] },
      }, 'unsafe_link');
      return;
    }
    const decision = {
      chatId: message.chatId, userId: message.userId, targetUserId: message.userId,
      evidenceMessageIds: report.deterministicAction.evidenceMessageIds,
    };
    if (!this.config.ALGORITHMIC_MUTE_ENABLED) {
      const llmDecision = {
        ...decision,
        shouldInvoke: true,
        urgent: false,
        urgentCategories: [],
        reasons: ['confirmed_phishing'],
        marks: [{
          rule: 'confirmed_phishing',
          score: 10,
          evidenceMessageIds: report.deterministicAction.evidenceMessageIds || [message.messageId],
          evidenceTypes: report.evidenceIds || [],
        }],
        deterministicAction: null,
        deterministicCandidate: { ...report.deterministicAction, category: report.adminAlert?.category || 'unsafe_link' },
      };
      await this.invoke({
        message,
        decision: llmDecision,
        explicit: false,
        isAdmin: message.isAdmin,
        isOwner: message.isOwner,
        hasSandbox: message.hasSandbox,
        contextReady: true,
        isCurrent: () => this.context.isCurrent(message),
      });
      return;
    }
    try {
      await this.moderation.deterministicMute({
        message, decision, isAdmin: message.isAdmin, isCurrent: () => this.context.isCurrent(message),
      }, { ...report.deterministicAction, category: report.adminAlert?.category || 'unsafe_link' });
    } catch {
      // A protected/already restricted member must not suppress a real link alert.
      await this.moderation.ping({ message, decision }, 'unsafe_link');
    }
  }

  install() {
    this.bot.on('callback_query:data', async (ctx) => {
      const chatId = ctx.chat?.id;
      const fromId = ctx.from?.id;
      if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(fromId)) {
        return ctx.answerCallbackQuery({ text: 'Недоступно' }).catch(() => {});
      }
      const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
      const isOwner = Boolean(fromId && effectiveOwners.has(fromId));
      const isAdmin = isOwner || Boolean(fromId && this.config.adminIds?.has(fromId));
      const isPrivate = ctx.chat?.type === 'private';

      // Report & Error System callbacks (`rep:<8hex>`) — available to L1 Owner & L2 Admin in DMs and allowed chats.
      const repMatch = /^rep:([a-f0-9]{8})$/.exec(ctx.callbackQuery.data);
      if (repMatch) {
        if (!isAdmin) return ctx.answerCallbackQuery({ text: 'Отчёты доступны только администраторам (L1/L2).', show_alert: true });
        if (!this.reports) return ctx.answerCallbackQuery({ text: 'Система отчётов не подключена.', show_alert: true });
        const action = this.reports.resolveToken(repMatch[1]);
        if (!action) return ctx.answerCallbackQuery({ text: 'Кнопка устарела — откройте /reports или /err заново.', show_alert: true });
        const msgId = ctx.callbackQuery?.message?.message_id;
        const threadId = ctx.callbackQuery?.message?.message_thread_id || 0;
        if (action.op === 'close') {
          await ctx.answerCallbackQuery({ text: 'Закрыто' }).catch(() => {});
          await this._deleteUiMessageNow(chatId, msgId);
          return;
        }
        try {
          if (action.op === 'err_save' || action.op === 'quick_err') {
            const targetChatId = Number.isSafeInteger(action.chatId) ? action.chatId : chatId;
            const targetMsgId = Number.isSafeInteger(action.targetMessageId) ? action.targetMessageId
              : (Number.isSafeInteger(action.messageId) ? action.messageId : null);
            const targetMessage = targetMsgId ? this.context.getMessage(targetChatId, targetMsgId) : null;
            const targetUid = targetMessage?.userId;
            const detectorSnapshot = Number.isSafeInteger(targetUid) && targetUid > 0 && typeof this.detector?.snapshot === 'function'
              ? this.detector.snapshot(targetChatId, targetUid)
              : null;
            const contextMessages = this.context.get(targetChatId, { limit: 30, threadId: action.threadId || 0 });
            const activeInfo = this.modelManager?.getActive?.();
            const chatTemperature = typeof this.detector?.getChatTemperature === 'function'
              ? this.detector.getChatTemperature(targetChatId)
              : null;
            const saved = this.reports.saveErrorReport({
              chatId: targetChatId,
              threadId: action.threadId || 0,
              reporterId: fromId,
              reporterUsername: ctx.from?.username || null,
              reporterName: [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' '),
              category: action.category || 'other',
              comment: action.comment || action.note || '',
              targetMessage,
              detectorSnapshot,
              contextMessages,
              activeModel: activeInfo ? `${activeInfo.model.provider}/${activeInfo.model.id}` : (this.config.LLM_MODEL || ''),
              thinkingLevel: activeInfo?.thinkingLevel || this.config.LLM_THINKING_LEVEL || '',
              chatTemperature,
              queueInfo: { running: this.running, emergencyActive: this.emergencySwarm.activeCount() },
            });
            const view = this.reports.renderErrorSaved(saved);
            await ctx.answerCallbackQuery({ text: `Логи сохранены: ${saved.filename}`.slice(0, 180) }).catch(() => {});
            if (action.op === 'quick_err') {
              await this.bot.api.sendMessage(chatId, view.text, {
                ...(threadId ? { message_thread_id: threadId } : {}),
                reply_markup: view.reply_markup,
              }).catch(() => {});
            } else {
              await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            }
            return;
          }
          if (action.op === 'err_dl') {
            const loaded = this.reports.readErrorReport(action.reportId);
            await ctx.answerCallbackQuery({ text: `Отправляю ${loaded.filename}` }).catch(() => {});
            if (typeof this.bot.api.sendDocument === 'function') {
              await this.bot.api.sendDocument(chatId, new InputFile(Buffer.from(loaded.content, 'utf8'), loaded.filename), {
                ...(threadId ? { message_thread_id: threadId } : {}),
                caption: `Лог отчёта об ошибке: ${loaded.reportId}`,
              });
            } else {
              await sendText(this.bot.api, chatId, loaded.content.slice(0, 11000), { threadId });
            }
            return;
          }
          if (action.op === 'err_ask_comment') {
            this.reports.setPendingComment(chatId, fromId, { reportId: action.reportId });
            await ctx.answerCallbackQuery({ text: 'Отправьте комментарий следующим сообщением' }).catch(() => {});
            await sendText(this.bot.api, chatId, `💬 Отправьте текстом комментарий к отчёту ${action.reportId} (действует 5 мин):`, { threadId });
            return;
          }
          if (action.op === 'err_list') {
            const view = this.reports.renderErrorList(8);
            await ctx.answerCallbackQuery({ text: 'Список отчётов об ошибках' }).catch(() => {});
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          if (action.op === 'rep_view') {
            const view = this.reports.renderReportsMenu({
              userId: fromId, isOwner, isPrivate, chatId, hours: action.hours ?? 24, mode: action.mode ?? null,
            });
            await ctx.answerCallbackQuery({ text: 'Обновлено' }).catch(() => {});
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          if (action.op === 'rep_export') {
            const filterChatId = isPrivate ? null : chatId;
            const reportText = this.reports.formatReportText({
              chatId: filterChatId, hours: action.hours ?? 24, mode: action.mode ?? null, limit: 500, full: true,
            });
            const filename = `tali-report-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`;
            await ctx.answerCallbackQuery({ text: 'Формирую полный файл отчёта...' }).catch(() => {});
            if (typeof this.bot.api.sendDocument === 'function') {
              await this.bot.api.sendDocument(chatId, new InputFile(Buffer.from(reportText, 'utf8'), filename), {
                ...(threadId ? { message_thread_id: threadId } : {}),
                caption: 'Полный отчёт по действиям Тали',
              });
            } else {
              await sendText(this.bot.api, chatId, reportText.slice(0, 11000), { threadId });
            }
            return;
          }
          if (action.op === 'toggle_dm') {
            const next = this.reports.setDmSubscription(fromId, !this.reports.isDmSubscribed(fromId));
            const view = this.reports.renderReportsMenu({
              userId: fromId, isOwner, isPrivate, chatId, hours: action.hours ?? 24, mode: action.mode ?? null,
            });
            await ctx.answerCallbackQuery({ text: `Автоотчёты в ЛС: ${next ? 'включены' : 'выключены'}` }).catch(() => {});
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          if (action.op === 'toggle_shadow') {
            if (!isOwner) {
              return ctx.answerCallbackQuery({ text: 'Переключать режим дэшки может только владелец (L1).', show_alert: true });
            }
            const next = this.reports.setShadowMode(!this.reports.isShadowMode());
            const view = this.reports.renderReportsMenu({
              userId: fromId, isOwner, isPrivate, chatId, hours: action.hours ?? 24, mode: action.mode ?? null,
            });
            await ctx.answerCallbackQuery({ text: next ? '🧪 Дэшка (тест-режим) ВКЛЮЧЕНА' : '🛡 Боевой режим ВКЛЮЧЁН' }).catch(() => {});
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
        } catch (error) {
          await ctx.answerCallbackQuery({ text: redactSecrets(error?.message || 'Ошибка отчёта').slice(0, 180), show_alert: true }).catch(() => {});
        }
        return;
      }

      const mdlMatch = /^mdl:([a-f0-9]{8})$/.exec(ctx.callbackQuery.data);
      if (mdlMatch) {
        if (!isOwner) return ctx.answerCallbackQuery({ text: 'Редактирование Тали доступно только на уровне 1 (Владелец, OWNER_IDS)', show_alert: true });
        if (!this.modelManager) return ctx.answerCallbackQuery({ text: 'Менеджер моделей не подключён', show_alert: true });
        const msgId = ctx.callbackQuery?.message?.message_id;
        const threadId = ctx.callbackQuery?.message?.message_thread_id || 0;
        const chatType = ctx.chat?.type || (chatId < 0 ? 'group' : 'private');
        const hooks = { ...this._sessionHooks(chatId, threadId), chatType, promptMessageId: msgId };
        const op = this.modelManager.getCallbackOp?.(mdlMatch[1]);
        if (op === 'close') {
          this.modelManager.clearPendingInput?.(chatId, fromId);
          await ctx.answerCallbackQuery({ text: 'Закрыто' }).catch(() => {});
          await this._deleteUiMessageNow(chatId, msgId, fromId);
          return;
        }
        if (Number.isSafeInteger(msgId)) {
          this._scheduleUiAutoDelete(chatId, msgId, { userId: fromId });
        }
        if (op === 'ping_all' || op === 'refresh' || op === 'ctx_compact') {
          const ack = op === 'ctx_compact' ? 'Сжимаю...' : op === 'ping_all' ? 'Пингую...' : 'Обновляю...';
          await ctx.answerCallbackQuery({ text: ack }).catch(() => {});
          this.launch(async () => {
            try {
              const res = await this.modelManager.handleCallback(mdlMatch[1], chatId, fromId, hooks);
              if (res?.close) {
                await this._deleteUiMessageNow(chatId, msgId, fromId);
                return;
              }
              if (res?.view) {
                await ctx.editMessageText(res.view.text, { reply_markup: res.view.reply_markup }).catch(() => {});
                if (Number.isSafeInteger(msgId)) this._scheduleUiAutoDelete(chatId, msgId, { userId: fromId });
              }
            } catch (error) {
              this.logger.warn?.({ chatId, op, err: redactSecrets(error?.message || String(error)).slice(0, 180) }, 'Background callback action failed');
            }
          });
          return;
        }
        try {
          const res = await this.modelManager.handleCallback(mdlMatch[1], chatId, fromId, hooks);
          await ctx.answerCallbackQuery({ text: res?.toast || 'Ок' });
          if (res?.close) {
            await this._deleteUiMessageNow(chatId, msgId, fromId);
          } else if (res?.view) {
            await ctx.editMessageText(res.view.text, { reply_markup: res.view.reply_markup }).catch(() => {});
            if (Number.isSafeInteger(msgId)) this._scheduleUiAutoDelete(chatId, msgId, { userId: fromId });
          }
        } catch (error) {
          await ctx.answerCallbackQuery({ text: redactSecrets(error?.message || 'Ошибка').slice(0, 180), show_alert: true });
        }
        return;
      }
      if (!this.config.allowedChats.has(chatId)) return ctx.answerCallbackQuery({ text: 'Чат не разрешён' });
      const match = /^mod:(yes|no):([a-f0-9]{24})$/.exec(ctx.callbackQuery.data);
      if (!match) return ctx.answerCallbackQuery();
      try {
        const result = await this.moderation.confirm({ id: match[2], accepted: match[1] === 'yes', actorId: fromId, chatId });
        await ctx.answerCallbackQuery({ text: result.declined ? 'Отклонено' : 'Выполнено' }).catch(() => {});
        await ctx.editMessageReplyMarkup({ inline_keyboard: [] }).catch(() => {});
      } catch {
        await ctx.answerCallbackQuery({ text: 'Нет прав, запрос истёк или действие недоступно', show_alert: true }).catch(() => {});
      }
    });
    this.bot.on(['message', 'edited_message'], async (ctx) => {
      const raw = ctx.message || ctx.editedMessage;
      const isGroupAnonymousBot = raw.from?.id === 1087968824 && raw.sender_chat?.id === raw.chat?.id;
      const isChannelSenderBot = raw.from?.id === 136817688 && raw.sender_chat?.type === 'channel';
      if (!raw.from || (raw.from.is_bot && !isGroupAnonymousBot && !isChannelSenderBot)) return;
      const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
      const isPrivateOwner = raw.chat.type === 'private' && !raw.sender_chat && effectiveOwners.has(raw.from.id);
      const isPrivateStaff = raw.chat.type === 'private' && !raw.sender_chat
        && (isPrivateOwner || Boolean(this.config.adminIds?.has(raw.from.id)));
      if (!this.config.allowedChats.has(raw.chat.id) && !isPrivateStaff) return;
      if (raw.chat?.title) this.reports?.rememberChatTitle?.(raw.chat.id, raw.chat.title);
      const message = normalizeMessage(raw);
      message.revision = ++this.sequence;
      const isTrustedAdminChat = Boolean(
        !message.isAutomaticForward
        && Number.isSafeInteger(message.senderChatId)
        && this.config.adminSenderChatIds?.has(message.senderChatId),
      );
      message.isTrustedAdminChat = isTrustedAdminChat;
      message.isOwner = !message.anonymous && effectiveOwners.has(message.userId);
      message.isAdmin = message.isOwner || isTrustedAdminChat || (!message.anonymous && this.config.adminIds.has(message.userId));
      message.hasSandbox = message.isAdmin || !message.isAutomaticForward;
      message.accessLevel = message.isOwner ? 1 : message.isAdmin ? 2 : 3;
      if (isPrivateStaff && !raw.edit_date) {
        this.reports?.registerAdminDmInteraction?.(message.userId);
      }
      // Level 1/2 pending follow-up comment for a saved error report.
      if (message.isAdmin && !raw.edit_date && message.text && !message.text.startsWith('/')
        && this.reports?.hasPendingComment?.(message.chatId, message.userId)) {
        this.launch(async () => {
          try {
            const res = this.reports.consumePendingComment(message.chatId, message.userId, message.text);
            if (res) {
              await sendText(this.bot.api, message.chatId, `✅ Комментарий добавлен в ${res.filename}`, { threadId: message.threadId, replyTo: message.messageId });
            }
          } catch (error) {
            await sendText(this.bot.api, message.chatId, `Ошибка: ${redactSecrets(error?.message || 'не удалось сохранить комментарий')}`, { threadId: message.threadId, replyTo: message.messageId });
          }
        });
        return;
      }
      // Level 1 (Owner) pending input for /models & /context inline editor (auto-deletes UI after 30s).
      if (message.isOwner && !raw.edit_date && message.text && this.modelManager?.hasPendingInput?.(message.chatId, message.userId) && !message.text.startsWith('/')) {
        const sensitivePending = Boolean(this.modelManager?.isPendingSensitive?.(message.chatId, message.userId));
        this.launch(async () => {
          let res = null;
          try {
            const hooks = { ...this._sessionHooks(message.chatId, message.threadId), chatType: message.chatType };
            res = await this.modelManager.consumePendingInput(message.chatId, message.userId, message.text, hooks);
            if (Number.isSafeInteger(res?.promptMessageId)) {
              await this._deleteUiMessageNow(message.chatId, res.promptMessageId);
            }
            if (res?.view) {
              const sent = await this.bot.api.sendMessage(message.chatId, `${res.summary}\n\n${res.view.text}`, {
                ...(message.threadId ? { message_thread_id: message.threadId } : {}),
                reply_markup: res.view.reply_markup,
              });
              if (Number.isSafeInteger(sent?.message_id)) {
                this._scheduleUiAutoDelete(message.chatId, sent.message_id, { userId: message.userId });
              }
            }
          } catch (error) {
            const safeErr = redactSecrets(error?.message || 'Ошибка ввода');
            const errSent = await sendText(this.bot.api, message.chatId, `Ошибка: ${safeErr}`, { threadId: message.threadId });
            for (const item of errSent || []) {
              if (Number.isSafeInteger(item?.message_id)) {
                this._scheduleUiAutoDelete(message.chatId, item.message_id, { clearPending: false });
              }
            }
          } finally {
            if (sensitivePending || res?.sensitive) {
              await this.bot.api.deleteMessage(message.chatId, message.messageId).catch(() => {});
            }
          }
        });
        return;
      }
      if (!isPrivateStaff && !message.anonymous && Number.isSafeInteger(message.userId) && message.userId > 0) {
        try {
          this.database?.recordUserActivity?.(message.chatId, {
            userId: message.userId, username: message.username, name: message.name,
            timestamp: message.timestamp, isEdit: Boolean(raw.edit_date),
          });
          const replied = raw.reply_to_message?.from;
          if (replied && !replied.is_bot && !raw.reply_to_message?.sender_chat && Number.isSafeInteger(replied.id) && replied.id > 0) {
            this.database?.recordUserActivity?.(message.chatId, {
              userId: replied.id,
              username: replied.username,
              name: [replied.first_name, replied.last_name].filter(Boolean).join(' '),
              timestamp: (raw.reply_to_message.date || raw.date) * 1000,
              isEdit: true,
            });
          }
        } catch { /* Never block message processing on stats write failure */ }
      }
      const botId = this.bot.botInfo?.id;
      message.mentionedUserIds = [...new Set([...message.mentionedUserIds, ...message.mentionedUsernames
        .map((username) => this.context.resolveUsername(message.chatId, username) ?? this.database?.findUserByUsername?.(message.chatId, username))
        .filter((id) => Number.isSafeInteger(id) && id !== botId)])];
      const previousPending = this.cancelTriggerContext(message);
      const messageKey = `${message.chatId}:${message.messageId}`;
      const previousActive = this.activeReviews.get(messageKey);
      const command = commandOf(raw, this.bot.botInfo);
      this.context.add(message);
      const knownCommand = command && ['start', 'help', 'report', 'ping', 'status', 'models', 'context', 'db', 'marks', 'reports', 'audit', 'err', 'error', 'bug', 'errors', 'shadow'].includes(command.name);
      if (knownCommand && !raw.edit_date && this.tasks.size < 50 && this.cooldown.take(`command:${message.chatId}:${message.userId}`, 1500)) {
        this.launch(() => this.command(ctx, raw, message, command));
      }
      if (isPrivateStaff) {
        if (knownCommand || raw.edit_date) return;
        const dmDeleteOrder = parseDirectStaffOrder(message.authoredText, {
          targetId: null,
          replyToMessageId: message.replyToMessageId,
          botUsername: this.bot.botInfo?.username,
        });
        if (dmDeleteOrder?.action === 'delete' && typeof this.moderation?.deleteMessages === 'function') {
          this.reactTriggered(message);
          this.launch(() => this._executeDirectDelete(message, dmDeleteOrder));
          return;
        }
        const dmRun = {
          message,
          decision: { shouldInvoke: false, urgent: false },
          explicit: true,
          isAdmin: true,
          isOwner: message.isOwner,
          hasSandbox: true,
          replacesActive: false,
          isCurrent: () => this.context.isCurrent(message),
        };
        const dmHasImages = hasImageAttachment(raw) || hasImageAttachment(raw.reply_to_message);
        if (dmHasImages) {
          this.launch(async () => {
            const images = await this._collectVisionImages(raw, message.chatId, message.messageId);
            if (!this.context.isCurrent(message)) return;
            if (images.length) dmRun.images = images;
            await this.invoke(dmRun);
          });
          return;
        }
        this.launch(() => this.invoke(dmRun));
        return;
      }
      const explicit = isExplicit(raw, this.bot.botInfo);
      // Code-level fast-path for direct admin/owner orders to Tali ("Тали, замуть его на 2 часа / до 25 ноября / удали это сообщение") — 0 LLM tokens!
      if (explicit && !knownCommand && message.isAdmin && !raw.edit_date) {
        const replyTarget = Number.isSafeInteger(message.replyToUserId) && message.replyToUserId !== message.userId && message.replyToUserId !== botId
          ? message.replyToUserId
          : null;
        const directTarget = replyTarget ?? (message.mentionedUserIds.length === 1 ? message.mentionedUserIds[0] : null);
        const directOrder = parseDirectStaffOrder(message.authoredText, {
          targetId: directTarget,
          replyToMessageId: message.replyToMessageId,
          botUsername: this.bot.botInfo?.username,
        });
        if (directOrder?.action === 'delete' && typeof this.moderation?.deleteMessages === 'function') {
          this.reactTriggered(message);
          this.launch(() => this._executeDirectDelete(message, directOrder));
          return;
        }
        if (directOrder && directOrder.action !== 'delete' && typeof this.moderation?.staffModerate === 'function') {
          this.reactTriggered(message);
          this.launch(async () => {
            try {
              const runObj = { message, explicit: true, isAdmin: true, isOwner: message.isOwner,
                visibleUserIds: new Set([directTarget]), isCurrent: () => this.context.isCurrent(message) };
              const res = await this.moderation.staffModerate(runObj, directOrder);
              const reply = (txt) => sendText(this.bot.api, message.chatId, txt, { threadId: message.threadId, replyTo: message.messageId });
              if (directOrder.action === 'mute') return reply(`Готово, мут на ${formatDurationRu(res.seconds)} (до ${res.untilFormatted}) :)`);
              if (directOrder.action === 'unmute') return reply('Размутила, пусть живёт :)');
              if (directOrder.action === 'warn') return reply(`Варн${res.warningId ? ` #${res.warningId}` : ''} выдан (${res.activeWarnings}/${res.warnLimit})${res.autoMuted ? ' — лимит достигнут, автомут на 24 ч!' : ' :)'}`);
              if (directOrder.action === 'clearwarns') return reply(`Сняла варнов: ${res.count} :)`);
              if (directOrder.action === 'ban') return reply(`Забанен${res.seconds ? ` на ${formatDurationRu(res.seconds)}` : ' навсегда'} :)`);
              if (directOrder.action === 'unban') return reply('Разбанила :)');
            } catch (error) {
              const safe = error.constructor === Error && !/https?:|token|Bearer/i.test(error.message) ? error.message : 'Не удалось выполнить команду модерации.';
              await sendText(this.bot.api, message.chatId, safe, { threadId: message.threadId, replyTo: message.messageId });
            }
          });
          return;
        }
      }
      const decision = preservePendingReview(previousPending?.decision || previousActive?.decision,
        this.detector.observe(message), message.messageId, message.timestamp);
      this.reports?.recordRuntimeEvent?.({
        type: 'detector_observe',
        chatId: message.chatId,
        threadId: message.threadId,
        messageId: message.messageId,
        userId: message.userId,
        username: message.username,
        summary: `explicit=${explicit && !knownCommand} invoke=${Boolean(decision.shouldInvoke)} urgent=${Boolean(decision.urgent)} det=${decision.deterministicAction?.reason || 'none'} reasons=[${(decision.reasons || []).join(',')}] userScore=${decision.userScore ?? 0} chatScore=${decision.chatScore ?? 0}`,
      });
      const run = { message, decision, explicit: explicit && !knownCommand, isAdmin: message.isAdmin, isOwner: message.isOwner,
        hasSandbox: message.hasSandbox, replacesActive: Boolean(previousActive), isCurrent: () => this.context.isCurrent(message) };
      if (decision.deterministicAction) {
        const evidence = decision.deterministicAction.evidenceMessageIds.map((id) => this.context.getMessage(message.chatId, id));
        run.isEvidenceCurrent = () => evidence.length > 0 && evidence.every((row) => row && this.context.isCurrent(row));
      }
      this.observeTriggerContext(message);
      const hasDeterministicAction = Boolean(decision.deterministicAction);
      const hasLinks = message.urls.length > 0 || /https?:\/\/|(?:^|\s)(?:www\.|t\.me\/)/iu.test(message.text);
      if (this.linkSafety && hasLinks
        && this.linkPending < this.config.LINK_CHECK_MAX_QUEUE && this.tasks.size < 50) {
        this.linkPending++;
        this.launch(async () => {
          try { await this.checkLinks(message); }
          catch { this.logger.warn({ chatId: message.chatId, messageId: message.messageId }, 'Link reputation check unavailable; no sanction inferred'); }
          finally { this.linkPending--; }
        });
      }
      const explicitRequest = explicit && !knownCommand;
      const image = raw.photo || raw.document?.mime_type?.startsWith('image/');
      const hasVisionTarget = hasImageAttachment(raw) || hasImageAttachment(raw.reply_to_message);
      if (explicitRequest) {
        // Explicit user/admin requests view images directly via multimodal vision — OCR is reserved for automation only.
        if (hasVisionTarget) {
          this.launch(async () => {
            const images = await this._collectVisionImages(raw, message.chatId, message.messageId);
            if (!this.context.isCurrent(message)) return;
            if (images.length) run.images = images;
            await this.invoke(run);
          });
        } else {
          this.launch(() => this.invoke(run));
        }
      } else if (image && this.config.OCR_ENABLED && this.ocrPending < this.config.OCR_MAX_QUEUE &&
          this.cooldown.take(`ocr:${message.chatId}:${message.userId}`, 1500)) {
        this.ocrPending++;
        // Automation-only OCR: text urgency must not wait behind OCR. The image may provide a second independent decision.
        const textUrgent = decision.urgent && decision.shouldInvoke;
        const dispatched = textUrgent || hasDeterministicAction;
        if (dispatched) this.launch(() => this.invoke({ ...run, message: structuredClone(message), decision: structuredClone(decision) }));
        this.launch(async () => {
          let ocrEnriched = false;
          try {
            const buffer = await downloadImage(this.bot.api, this.config.TELEGRAM_BOT_TOKEN, raw, this.config.OCR_MAX_BYTES);
            if (buffer) {
              const visionImg = await prepareVisionImage(buffer, raw.document?.mime_type || 'image/jpeg').catch(() => null);
              if (visionImg) run.images = [visionImg];
              const ocr = await this.worker.ocr(buffer);
              if (!this.context.isCurrent(message)) return;
              message.media = { ...message.media, ocrText: ocr.text, ocrConfidence: ocr.confidence };
              this.context.add(message);
              const enriched = this.detector.observe(message);
              run.decision = dispatched ? enriched : preservePendingReview(decision, enriched, message.messageId, message.timestamp);
              ocrEnriched = true;
            }
          } catch {
            this.logger.warn({ chatId: message.chatId, messageId: message.messageId }, 'OCR unavailable; image not considered safe or classified');
          } finally { this.ocrPending--; }
          if (!dispatched) await this.invoke(run);
          else if (ocrEnriched && (run.decision.urgent || run.decision.deterministicAction) && (run.decision.shouldInvoke || run.decision.deterministicAction)) {
            await this.invoke({ ...run, explicit: false });
          }
        });
      } else this.launch(() => this.invoke(run));
    });
  }

  async _collectVisionImages(raw, chatId, messageId) {
    const maxBytes = this.config.OCR_MAX_BYTES || 6000000;
    const sources = [];
    if (hasImageAttachment(raw?.reply_to_message)) sources.push(raw.reply_to_message);
    if (hasImageAttachment(raw)) sources.push(raw);
    const images = [];
    for (const src of sources.slice(0, 2)) {
      try {
        const buffer = await downloadImage(this.bot.api, this.config.TELEGRAM_BOT_TOKEN, src, maxBytes);
        if (!buffer) continue;
        const hint = src.document?.mime_type || (src.sticker ? 'image/webp' : 'image/jpeg');
        const prepared = await prepareVisionImage(buffer, hint);
        if (prepared) images.push(prepared);
      } catch {
        this.logger.warn({ chatId, messageId }, 'Image download for vision unavailable');
      }
    }
    return images;
  }

  async _executeDirectDelete(message, directOrder) {
    try {
      const runObj = {
        message, explicit: true, isAdmin: true, isOwner: message.isOwner, fastPath: true,
        visibleMessageIds: new Set([directOrder.messageId, message.messageId].filter((id) => Number.isSafeInteger(id))),
        getMessageById: (id) => this.context.getMessage(message.chatId, id),
        getChatMessages: () => this.context.getAll(message.chatId, { threadId: message.threadId || 0 }),
        onMessagesDeleted: (ids) => this.context.removeMessages(message.chatId, ids),
        isCurrent: () => this.context.isCurrent(message),
      };
      const deleteArgs = directOrder.messageId
        ? { messageId: directOrder.messageId, reason: directOrder.reason }
        : {
          ...(directOrder.all ? { all: true } : {}),
          ...(directOrder.lastCount ? { lastCount: directOrder.lastCount } : {}),
          ...(directOrder.userId ? { userId: directOrder.userId } : {}),
          reason: directOrder.reason,
        };
      const res = await this.moderation.deleteMessages(runObj, deleteArgs);
      const reply = (txt) => sendText(this.bot.api, message.chatId, txt, { threadId: message.threadId, replyTo: message.messageId });
      if (directOrder.messageId) {
        return reply(res.deleted ? 'Удалила :)' : 'Не получилось удалить это сообщение (возможно, оно уже удалено или не хватает прав).');
      }
      if (res.deleted) {
        if (res.sweptHistory) {
          return reply(`Готово, почистила чат (обработано ${res.deletedCount} сообщ.${res.hasMoreOlder ? '; если нужно очистить ещё более старые — скажи' : ''}) :)`);
        }
        return reply(`Готово, удалила сообщений: ${res.deletedCount}${res.failedCount ? ` (не удалось: ${res.failedCount})` : ''} :)`);
      }
      return reply(res.note || (res.permissionError
        ? 'Не хватает прав администратора на удаление сообщений.'
        : 'Не получилось удалить сообщения (возможно, они уже удалены или не хватает прав).'));
    } catch (error) {
      const safe = error.constructor === Error && !/https?:|token|Bearer/i.test(error.message) ? error.message : 'Не удалось удалить сообщения.';
      await sendText(this.bot.api, message.chatId, safe, { threadId: message.threadId, replyTo: message.messageId });
    }
  }

  async invoke(run) {
    const c = this.config;
    if (!this.context.isCurrent(run.message)) return;
    if (run.decision.deterministicAction) {
      this.reactTriggered(run.message);
      if (c.ALGORITHMIC_MUTE_ENABLED) {
        try {
          await this.moderation.deterministicMute(run, run.decision.deterministicAction);
        } catch {
          this.logger.warn('Algorithmic action unavailable; independent review is preserved');
          await this.moderation.ping(run, 'review').catch(() => {});
        }
        // Spam/flamewar enforcement and urgent/mother-insult semantic review are independent decisions.
        const hasMotherCandidate = (run.decision.marks || []).some((m) => m.rule === 'mother_insult_candidate');
        if (!run.explicit && !run.decision.urgent && !hasMotherCandidate) return;
        run = { ...run, decision: { ...run.decision, deterministicAction: null } };
      } else {
        // Delegate mute/delete decision to the LLM instead of algorithmic enforcement.
        run = {
          ...run,
          decision: {
            ...run.decision,
            shouldInvoke: true,
            deterministicCandidate: run.decision.deterministicAction,
            deterministicAction: null,
          },
        };
      }
    }
    if (!run.explicit && !run.decision.shouldInvoke) return;
    const chatTemperature = run.chatTemperature
      || run.decision?.chatTemperature
      || this.detector?.getChatTemperature?.(run.message.chatId, null, {
        userId: run.message.userId,
        targetUserId: Number.isSafeInteger(run.message.replyToUserId) ? run.message.replyToUserId : null,
      })
      || null;
    run.chatTemperature = chatTemperature;
    const chatKey = `${run.message.chatId}:${run.message.threadId || 0}`;
    const messageKey = `${run.message.chatId}:${run.message.messageId}`;
    const primaryBusy = this.queue.isActive(chatKey);
    const fastTrack = this.emergencySwarm.shouldFastTrack(run, { primaryBusy, chatTemperature });
    const isCriticalChat = chatTemperature?.level === 'critical' || (chatTemperature?.score ?? 0) >= 75;
    const isPileOnCrisis = (chatTemperature?.target?.attackers ?? 0) >= 2 && (chatTemperature?.target?.score ?? 0) >= 75;
    const hasDeterministicCandidate = Boolean(run.decision.deterministicCandidate);
    if (!run.explicit && !run.decision.urgent && !fastTrack && !isCriticalChat && !isPileOnCrisis && !hasDeterministicCandidate && !run.contextReady && c.TRIGGER_CONTEXT_AFTER > 0) {
      this.reactTriggered(run.message);
      this.reports?.recordRuntimeEvent?.({
        type: 'trigger_context_wait',
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        userId: run.message.userId,
        summary: `Waiting for follow-up context (${c.TRIGGER_CONTEXT_AFTER} msgs / ${c.TRIGGER_CONTEXT_WAIT_MS}ms)`,
      });
      this.scheduleTriggerContext(run);
      return;
    }
    const explicitCooldownMs = (run.isAdmin || run.isOwner) ? Math.min(c.EXPLICIT_COOLDOWN_MS, 2000) : c.EXPLICIT_COOLDOWN_MS;
    const senderActorKey = Number.isSafeInteger(run.message.senderChatId) && !run.message.isAutomaticForward ? run.message.senderChatId : run.message.userId;
    const canReplaceQueued = run.explicit && !run.decision.urgent && this.queue.hasQueuedExplicit(chatKey, run.message.userId);
    if (run.explicit && !run.decision.urgent && !canReplaceQueued && !this.cooldown.take(`request:${run.message.chatId}:${senderActorKey}`, explicitCooldownMs)) {
      this.reports?.recordRuntimeEvent?.({
        type: 'explicit_cooldown',
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        userId: run.message.userId,
        summary: `Explicit request skipped by cooldown (${explicitCooldownMs}ms)`,
      });
      this.logger.info?.({ chatId: run.message.chatId, messageId: run.message.messageId, userId: run.message.userId, cooldownMs: explicitCooldownMs }, 'Explicit request skipped by cooldown');
      return;
    }

    // Parallel Emergency Tali Swarm: activate immediately without waiting behind
    // a busy primary Tali when urgent threats/doxxing or hot crisis incidents occur.
    const messageCurrentlyActive = this.activeReviews.has(messageKey) || this.emergencySwarm.isMessageActive(messageKey);
    if (fastTrack) {
      if (run.decision.shouldInvoke && messageCurrentlyActive) {
        this.followUps.set(messageKey, { ...run, explicit: false, replacesActive: false });
        return;
      }
      const categories = run.decision.urgentCategories?.length
        ? run.decision.urgentCategories
        : (run.decision.reasons || []);
      const acq = this.emergencySwarm.acquire(chatKey, {
        chatId: run.message.chatId,
        threadId: run.message.threadId || 0,
        messageId: run.message.messageId,
        userId: run.message.userId,
        categories,
        reason: run.decision.urgent ? 'urgent' : (chatTemperature?.level || 'hot'),
      });
      if (acq.acquired) {
        this.reactTriggered(run.message, '😘');
        const emergencyRun = {
          ...run,
          explicit: false,
          emergencyMode: true,
          emergencyWorkerId: acq.workerId,
          chatTemperature,
          emergencySwarm: this.emergencySwarm.getChatState(chatKey, run.message.chatId, {
            primaryBusy,
            excludeWorkerId: acq.workerId,
          }),
          onEmergencyAction: (action) => this.emergencySwarm.recordAction(run.message.chatId, action),
        };
        this.logger.info?.({
          chatId: run.message.chatId,
          messageId: run.message.messageId,
          userId: run.message.userId,
          workerId: acq.workerId,
          activeInChat: acq.activeInChat,
          activeTotal: acq.activeTotal,
          primaryBusy,
          urgent: Boolean(run.decision.urgent),
          categories,
          chatTemp: chatTemperature?.score ?? null,
          chatTempLevel: chatTemperature?.level ?? null,
          userTemp: chatTemperature?.user?.score ?? null,
          targetTemp: chatTemperature?.target?.score ?? null,
        }, 'Emergency parallel Tali activated');
        await this._executeEmergencyRun(chatKey, emergencyRun);
        return;
      }
      this.logger.warn?.({
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        reason: acq.reason,
        activeEmergency: this.emergencySwarm.activeCount(),
      }, 'Emergency swarm saturated; falling back to urgent queue');
    }

    if (run.decision.shouldInvoke && (this.activeReviews.has(messageKey) || this.emergencySwarm.isMessageActive(messageKey))) {
      this.followUps.set(messageKey, { ...run, explicit: false, replacesActive: false });
      return;
    }
    const enq = this.queue.enqueue(chatKey, {
      userId: run.message.userId,
      messageId: run.message.messageId,
      urgent: Boolean(run.decision.urgent || fastTrack),
      explicit: Boolean(run.explicit),
      isFollowUp: false,
      payload: run,
    });
    this.running = this.queue.runningCount();
    if (enq.status === 'run_now') {
      this.reactTriggered(run.message, '😘');
      await this._executeRun(chatKey, run);
      return;
    }
    if (enq.status === 'queued') {
      if (enq.evicted && !enq.evicted.explicit && enq.evicted.payload) {
        await this.moderation.ping(enq.evicted.payload, 'review').catch(() => {});
      }
      if (run.explicit && !run.decision.urgent) {
        this.reactTriggered(run.message, '🫡');
      }
      this.logger.info?.({ chatId: run.message.chatId, messageId: run.message.messageId, userId: run.message.userId, position: enq.position }, 'Run queued');
      return;
    }
    if (enq.status === 'replaced') {
      if (run.explicit && !run.decision.urgent) {
        this.reactTriggered(run.message, '🫡');
      }
      this.logger.info?.({ chatId: run.message.chatId, messageId: run.message.messageId, userId: run.message.userId, position: enq.position }, 'Queued run replaced');
      return;
    }
    if (!run.explicit || run.decision.urgent) {
      await this.moderation.ping(run, 'review');
    } else if (run.explicit && !run.decision.urgent) {
      this.logger.warn({ chatId: run.message.chatId, messageId: run.message.messageId, userId: run.message.userId, reason: enq.reason }, 'Explicit request dropped: chat queue full or overloaded');
    }
  }

  async _executeEmergencyRun(chatKey, run) {
    const messageKey = `${run.message.chatId}:${run.message.messageId}`;
    const startedAt = Date.now();
    try {
      if (this.stopping || !this.context.isCurrent(run.message)) return;
      this.activeReviews.set(messageKey, run);
      const output = await this.agent.run(run);
      const meta = run.meta || null;
      this.logger.info?.({
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        workerId: run.emergencyWorkerId,
        ms: Date.now() - startedAt,
        ...(meta ? {
          model: `${meta.provider}/${meta.model}`,
          thinkingLevel: meta.thinkingLevel,
          stopReason: meta.stopReason,
          turns: meta.turns,
          toolCalls: meta.toolCalls,
        } : {}),
      }, 'Emergency parallel Tali finished');
      // Emergency/automatic moderation only speaks through fixed templates,
      // except for a brief clapback after a confirmed personal mother-insult mute.
      const allowClapback = Boolean(run.motherInsultMuted) && !run.decision.urgent;
      if (output && allowClapback && !run.decision.urgent && this.context.isCurrent(run.message)) {
        await sendText(this.bot.api, run.message.chatId, output.slice(0, 300), {
          threadId: run.message.threadId,
          replyTo: run.message.messageId,
        });
      }
    } catch (error) {
      const errMsg = redactSecrets(error?.description || error?.message || String(error)).slice(0, 300);
      this.logger.error({
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        workerId: run.emergencyWorkerId,
        err: errMsg,
        ...(error?.stopReason ? { stopReason: error.stopReason } : {}),
      }, 'Emergency parallel Tali failed; alerting administrators');
      const fallbackCategory = run.decision?.urgentCategories?.[0] || 'review';
      await this.moderation.ping(run, fallbackCategory, Boolean(run.decision?.urgent)).catch(() => {});
    } finally {
      if (this.activeReviews.get(messageKey) === run) this.activeReviews.delete(messageKey);
      this.emergencySwarm.release(run.emergencyWorkerId);
      const followUp = this.followUps.get(messageKey);
      if (followUp) this.followUps.delete(messageKey);
      if (followUp && !this.stopping && this.context.isCurrent(followUp.message)) {
        this.launch(() => this.invoke({ ...followUp, contextReady: true }));
      }
    }
  }

  async _executeRun(chatKey, run) {
    const messageKey = `${run.message.chatId}:${run.message.messageId}`;
    let stream = null;
    try {
      if (this.stopping || !this.context.isCurrent(run.message)) return;
      this.reactTriggered(run.message, '😘');
      this.activeReviews.set(messageKey, run);
      stream = run.explicit && !run.decision.urgent ? new TelegramLiveStream({
        api: this.bot.api,
        chatId: run.message.chatId,
        threadId: run.message.threadId,
        replyTo: run.message.messageId,
        chatType: run.message.chatType,
        isCurrent: () => this.context.isCurrent(run.message),
        rateLimits: this.rateLimits,
        logger: this.logger,
      }) : null;
      const activeInfo = this.modelManager?.getActive?.();
      if (run.explicit) {
        this.logger.info?.({
          chatId: run.message.chatId,
          messageId: run.message.messageId,
          userId: run.message.userId,
          chatType: run.message.chatType,
          isOwner: Boolean(run.isOwner),
          isAdmin: Boolean(run.isAdmin),
          ...(activeInfo ? { model: `${activeInfo.model.provider}/${activeInfo.model.id}`, thinkingLevel: activeInfo.thinkingLevel } : {}),
        }, 'Explicit run started');
      }
      const startedAt = Date.now();
      stream?.start();
      const agentRun = stream ? { ...run, onProgress: (ev) => stream.onProgress(ev) } : run;
      const output = await this.agent.run(agentRun);
      const meta = agentRun.meta || run.meta || null;
      const filesSent = agentRun.filesSent || meta?.filesSent || 0;
      if (stream) {
        let finalText = output && this.context.isCurrent(run.message) ? output : '';
        if (!finalText && this.context.isCurrent(run.message) && meta && !meta.explicitSilent && filesSent === 0) {
          this.logger.warn?.({
            chatId: run.message.chatId,
            messageId: run.message.messageId,
            ms: Date.now() - startedAt,
            stopReason: meta.stopReason,
            model: `${meta.provider}/${meta.model}`,
            thinkingLevel: meta.thinkingLevel,
            turns: meta.turns,
            toolCalls: meta.toolCalls,
            contentTypes: meta.contentTypes,
          }, 'Explicit run produced empty text without SILENT or files');
          finalText = meta.stopReason === 'length'
            ? 'Ой, я слишком долго думала и не уложилась в лимит ответа — спроси ещё раз или чуть короче :)'
            : (meta.stopReason === 'toolUse' || (meta.turns >= (this.config.LLM_MAX_TURNS ?? 8) && meta.toolCalls > 0))
              ? 'Не хватило шагов, чтобы закончить — уточни или попроси продолжить :)'
              : 'Модель вернула пустой ответ — попробуй переспросить :(';
        }
        const published = await stream.finalize(finalText);
        if (published && Number.isSafeInteger(stream.publishedMessageId) && stream.publishedMessageId > 0) {
          this.context.add({
            chatId: run.message.chatId,
            chatType: run.message.chatType,
            userId: this.bot.botInfo?.id || 0,
            messageId: stream.publishedMessageId,
            threadId: run.message.threadId || 0,
            timestamp: Date.now(),
            revision: ++this.sequence,
            text: finalText.slice(0, 12000),
            name: this.bot.botInfo?.first_name || 'tali',
            username: this.bot.botInfo?.username,
            replyToUserId: run.message.userId,
            replyToMessageId: run.message.messageId,
            mentionedUserIds: [],
            mentionedUsernames: [],
            hasMentions: false,
            urls: [],
            forwarded: false,
            authoredText: finalText.slice(0, 12000),
            isBot: true,
            anonymous: false,
          });
          this.agent?.markMessageSeen?.(run.message.chatId, run.message.threadId, stream.publishedMessageId);
        }
        this.logger.info?.({
          chatId: run.message.chatId,
          messageId: run.message.messageId,
          ms: Date.now() - startedAt,
          outputLen: finalText.length,
          filesSent,
          published,
          ...(meta ? {
            model: `${meta.provider}/${meta.model}`,
            thinkingLevel: meta.thinkingLevel,
            stopReason: meta.stopReason,
            turns: meta.turns,
            toolCalls: meta.toolCalls,
            ...(meta.retries ? { retries: meta.retries } : {}),
            ...(meta.usage ? { usage: meta.usage } : {}),
          } : {}),
        }, 'Explicit run finished');
      } else {
        // Automatic moderation only speaks through fixed templates, except for a
        // brief clapback after a confirmed personal mother-insult mute.
        const allowClapback = Boolean(run.motherInsultMuted) && !run.decision.urgent;
        if (output && allowClapback && !run.decision.urgent && this.context.isCurrent(run.message)) {
          await sendText(this.bot.api, run.message.chatId, output.slice(0, 300), { threadId: run.message.threadId, replyTo: run.message.messageId });
        }
      }
    } catch (error) {
      await stream?.abort();
      const errMsg = redactSecrets(error?.description || error?.message || String(error)).slice(0, 300);
      this.logger.error({
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        err: errMsg,
        ...(error?.stopReason ? { stopReason: error.stopReason } : {}),
      }, 'Agent request failed; credentials and payload omitted');
      if (!run.explicit || run.decision.urgent) await this.moderation.ping(run, 'review');
      if (run.explicit) {
        await sendText(this.bot.api, run.message.chatId, 'Модель сейчас недоступна или превышен лимит. Попробуйте позже.', {
          threadId: run.message.threadId,
          replyTo: run.message.messageId,
        }).catch((sendErr) => {
          this.logger.warn({
            chatId: run.message.chatId,
            messageId: run.message.messageId,
            err: redactSecrets(sendErr?.description || sendErr?.message || String(sendErr)).slice(0, 200),
          }, 'Failed to deliver error notice to Telegram');
        });
      }
    } finally {
      stream?.stop();
      if (this.activeReviews.get(messageKey) === run) this.activeReviews.delete(messageKey);
      const followUp = this.followUps.get(messageKey);
      if (followUp) this.followUps.delete(messageKey);
      const nextList = this.queue.complete(chatKey);
      this.running = this.queue.runningCount();
      if (!this.stopping) {
        for (const next of nextList) {
          this.launch(() => this._executeRun(next.chatKey, next.item.payload));
        }
        if (followUp && this.context.isCurrent(followUp.message)) {
          this.launch(() => this.invoke({ ...followUp, contextReady: true }));
        }
      }
    }
  }

  roleInfo(userId, { senderChatId = null, isTrustedAdminChat = false } = {}) {
    const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
    if (!senderChatId && effectiveOwners.has(userId)) {
      return {
        level: 1,
        title: 'Уровень 1 — Полный контроль (Владелец)',
        rights: 'полный доступ (модерация через Тали, песочница + файлы, редактирование Тали /models /context /db и управление доступом ID, иммунитет от детектора и санкций)',
      };
    }
    if (isTrustedAdminChat || (Number.isSafeInteger(senderChatId) && this.config.adminSenderChatIds?.has(senderChatId)) || (!senderChatId && this.config.adminIds.has(userId))) {
      return {
        level: 2,
        title: 'Уровень 2 — Администратор + Песочница',
        rights: 'модерация участников и удаление сообщений через Тали (мут/варн/бан/размут), редактирование базы данных (/db и заметки), отчёты (/reports, /err), песочница + файлы, подтверждение санкций, /status, /marks, защита от автомутов',
      };
    }
    return {
      level: 3,
      title: 'Уровень 3 — Участник + Песочница',
      rights: 'общение с Тали, просмотр изображений, веб-поиск, песочница (bash/файлы/send_file), /status (свой профиль), /report, /help',
    };
  }

  formatUserStatus(chatId, userId, fallback = {}) {
    const role = this.roleInfo(userId, { senderChatId: fallback.senderChatId ?? null, isTrustedAdminChat: Boolean(fallback.isTrustedAdminChat) });
    const displayId = fallback.senderChatId ?? userId;
    const profile = typeof this.database?.getUserProfile === 'function'
      ? this.database.getUserProfile(chatId, userId)
      : { userId, username: null, displayName: null, firstSeen: null, lastSeen: null, messageCount: 0, totalWarns: 0, totalMutes: 0, totalBans: 0, mutedUntil: null, activeWarnings: [], recentSanctions: [] };
    const warnings = typeof this.moderation?.warnings === 'function'
      ? this.moderation.warnings(chatId, userId)
      : (profile.activeWarnings || []);
    const name = fallback.senderChatId ? (fallback.name || `Чат/канал ${displayId}`) : (profile.displayName || fallback.name || `Пользователь ${userId}`);
    const uname = fallback.senderChatId ? fallback.username : (profile.username || fallback.username);
    const header = uname ? `${name} (@${uname}, ID: ${displayId})` : `${name} (ID: ${displayId})`;
    const statusLine = profile.mutedUntil ? `Мут до ${formatDateRu(profile.mutedUntil)}` : 'Активен';
    const lines = [
      `Профиль: ${header}`,
      `Роль: ${role.title}`,
      `Права: ${role.rights}`,
      `Статус: ${statusLine}`,
      `Активные варны: ${warnings.length} / ${WARN_LIMIT} (всего за всё время: ${Math.max(profile.totalWarns, warnings.length)})`,
    ];
    if (warnings.length) {
      for (const w of warnings.slice(0, 5)) {
        const exp = w.expires_at ?? w.expiresAt;
        const idTag = w.id ? `#${w.id} ` : '';
        lines.push(`  • ${idTag}${w.reason} (${exp ? `до ${formatDateRu(exp)}` : 'бессрочно'})`);
      }
    }
    lines.push(`Статистика: сообщений ${profile.messageCount}, мутов ${profile.totalMutes}, банов ${profile.totalBans}`);
    if (profile.firstSeen) {
      lines.push(`В чате с: ${formatDateRu(profile.firstSeen)} | Последняя активность: ${formatDateRu(profile.lastSeen)}`);
    }
    if (profile.recentSanctions?.length) {
      lines.push('Последние санкции:');
      for (const s of profile.recentSanctions.slice(0, 3)) {
        const dur = s.seconds ? ` (${formatDurationRu(s.seconds)})` : '';
        lines.push(`  • [${formatDateRu(s.created_at)}] ${s.action}${dur}: ${s.reason}`);
      }
    }
    return lines.join('\n');
  }

  async command(ctx, raw, message, { name, args }) {
    const reply = (text) => sendText(this.bot.api, message.chatId, text, { threadId: message.threadId, replyTo: message.messageId });
    if (['start', 'help'].includes(name)) {
      const uname = this.bot.botInfo?.username ? `@${this.bot.botInfo.username}` : '@username';
      const dmHint = message.chatType === 'private' && message.isAdmin
        ? '\n\nВ ЛС вы можете общаться с Тали напрямую, запросить полный отчёт по действиям («Тали, дай полный отчёт за сегодня»), открыть /reports или зафиксировать ошибку через /err.'
        : '';
      return reply([
        `Как позвать Тали: напишите «Тали, ...», «Tali, ...», упомяните ${uname} или ответьте на её сообщение.`,
        '',
        'Команды:',
        '/help — эта справка',
        '/report — позвать администраторов (лучше ответом на нарушение)',
        '/status — ваш профиль, права, активные варны (лимит 3/3 -> автомут 24 ч) и статистика',
        '',
        'Администраторам (L1/L2):',
        '/reports — отчёты по действиям бота, выгрузка полного отчёта, подписка на ЛС-отчёты и режим дэшки',
        '/err [комментарий] — зафиксировать ошибку («не вышел вовремя» / «вышел не вовремя») и сохранить логи на сервере',
        '/errors — список и скачивание сохранённых логов ошибок',
        '/db on|off|status — включение и редактирование базы данных (SQL-заметки) через Тали',
        '/status [реплай/@user/ID] и приказы Тали обычным текстом («Тали, удали это / удали все сообщения / удали последние 20 сообщений / удали все сообщения @user», «Тали, замуть его на 2 часа / до 25 ноября», «дай варн», «размуть», «сними варны», «забань»).',
        'Уровень 1 (Владелец): /models — модели, effort (уровни модели), пинг и доступ ID; /context — контекст и автокомпакт; /shadow on|off — режим дэшки (тест в бою).' + dmHint,
      ].join('\n'));
    }
    if (name === 'report' || name === 'ping') {
      if (message.chatType === 'private') return reply('Команда /report используется в групповых чатах. В ЛС используйте /reports или /err.');
      if (!this.cooldown.take(`ping:${message.chatId}:${message.userId}`, 60000)) return;
      const repliedMsg = raw.reply_to_message;
      const reportedId = repliedMsg?.message_id || message.messageId;
      const reportedUserId = Number.isSafeInteger(repliedMsg?.from?.id) && repliedMsg.from.id > 0 ? repliedMsg.from.id : null;
      return this.moderation.ping({
        message,
        decision: {
          evidenceMessageIds: [reportedId],
          ...(reportedUserId ? { reportedUserId, reportedByUserId: message.userId } : {}),
        },
      }, 'review');
    }
    if (name === 'reports' || name === 'audit') {
      if (!message.isAdmin) return reply('Отчёты по действиям бота доступны только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
      if (!this.reports) return reply('Модуль отчётов не инициализирован.');
      const view = this.reports.renderReportsMenu({
        userId: message.userId,
        isOwner: message.isOwner,
        isPrivate: message.chatType === 'private',
        chatId: message.chatId,
        hours: 24,
        mode: null,
      });
      return this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
    }
    if (name === 'err' || name === 'error' || name === 'bug') {
      if (!message.isAdmin) return reply('Система ошибок доступна только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
      if (!this.reports) return reply('Модуль отчётов не инициализирован.');
      const view = this.reports.renderErrorMenu({
        chatId: message.chatId,
        threadId: message.threadId,
        targetMessageId: raw.reply_to_message?.message_id || null,
        initialComment: args.trim(),
      });
      return this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
    }
    if (name === 'errors') {
      if (!message.isAdmin) return reply('Список отчётов об ошибках доступен только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
      if (!this.reports) return reply('Модуль отчётов не инициализирован.');
      const view = this.reports.renderErrorList(8);
      return this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
    }
    if (name === 'shadow') {
      if (!message.isOwner) return reply('Режим дэшки (/shadow) доступен только на уровне 1 — Владелец (OWNER_IDS).');
      if (!this.reports) return reply('Модуль отчётов не инициализирован.');
      const mode = args.trim().toLowerCase();
      if (!mode || mode === 'status') {
        return reply(`Режим дэшки (тест в бою): ${this.reports.isShadowMode() ? '🧪 ВКЛЮЧЁН (автомодерация шлёт отчёты админам в ЛС без реальных мутов/удалений)' : '🛡 ВЫКЛЮЧЕН (боевой режим)'}. Используйте /shadow on или /shadow off.`);
      }
      if (mode === 'on' || mode === 'off') {
        const next = this.reports.setShadowMode(mode === 'on');
        return reply(next
          ? '🧪 Режим дэшки ВКЛЮЧЁН: бот не будет мутить/удалять автоматически в чатах, а пришлёт отчёт «что сделал бы» подписанным админам в ЛС.'
          : '🛡 Боевой режим ВКЛЮЧЁН: автомодерация работает в полную силу.');
      }
      return reply('Использование: /shadow on | off | status');
    }
    if (name === 'models') {
      if (!message.isOwner) return reply('Редактирование Тали доступно только на уровне 1 — Владелец (OWNER_IDS).');
      if (!this.modelManager) return reply('Менеджер моделей Pi не инициализирован.');
      const view = await this.modelManager.renderHome();
      const sent = await this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
      if (Number.isSafeInteger(sent?.message_id)) {
        this._scheduleUiAutoDelete(message.chatId, sent.message_id, { userId: message.userId });
      }
      return sent;
    }
    if (name === 'context') {
      if (!message.isOwner) return reply('Настройки контекста доступны только на уровне 1 — Владелец (OWNER_IDS).');
      if (!this.modelManager || typeof this.modelManager.renderContextMenu !== 'function') {
        return reply('Меню контекста недоступно.');
      }
      const stats = this.agent?.getSessionStats?.(message.chatId, message.threadId) || null;
      const view = await this.modelManager.renderContextMenu(stats);
      const sent = await this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
      if (Number.isSafeInteger(sent?.message_id)) {
        this._scheduleUiAutoDelete(message.chatId, sent.message_id, { userId: message.userId });
      }
      return sent;
    }
    if (name === 'status') {
      let targetId = message.userId;
      let fallback = {
        name: message.name,
        username: message.username,
        ...(message.senderChatId ? { senderChatId: message.senderChatId, isTrustedAdminChat: message.isTrustedAdminChat } : {}),
      };
      const arg = args.trim();
      const repliedUser = raw.reply_to_message?.from;
      const wantsOther = Boolean((repliedUser && !raw.reply_to_message?.sender_chat && repliedUser.id !== message.userId) || arg);
      if (wantsOther) {
        if (!message.isAdmin) return reply('Просматривать статус других участников могут только администраторы (ADMIN_IDS) и владелец (OWNER_IDS). Вызовите /status без ответа, чтобы увидеть свой профиль.');
        if (repliedUser && !raw.reply_to_message?.sender_chat) {
          targetId = repliedUser.id;
          fallback = { name: [repliedUser.first_name, repliedUser.last_name].filter(Boolean).join(' '), username: repliedUser.username };
        } else if (/^\d+$/.test(arg)) {
          targetId = Number(arg);
          fallback = {};
        } else if (arg.startsWith('@')) {
          const uname = arg.slice(1).toLowerCase();
          const resolved = this.context.resolveUsername(message.chatId, uname) ?? this.database?.findUserByUsername?.(message.chatId, uname);
          if (!Number.isSafeInteger(resolved)) return reply(`Пользователь ${arg} не найден в истории чата.`);
          targetId = resolved;
          fallback = { username: uname };
        } else {
          return reply('Использование: /status (ответом на сообщение, @username или числовой ID).');
        }
      }
      let out = this.formatUserStatus(message.chatId, targetId, fallback);
      if (message.isAdmin && wantsOther) {
        const personTemp = this.detector?.getUserTemperature?.(message.chatId, targetId) || null;
        if (personTemp) {
          out += `\nНапряжение на участнике: ${personTemp.score}/100 (${personTemp.level}; от него: ${personTemp.outgoingScore}, на него: ${personTemp.incomingScore}${personTemp.attackers ? `, атакующих: ${personTemp.attackers}` : ''}).`;
        }
      }
      if (message.isAdmin && !wantsOther) {
        const chatKey = `${message.chatId}:${message.threadId || 0}`;
        const tracked = typeof this.database?.countTrackedUsers === 'function' ? this.database.countTrackedUsers(message.chatId) : 0;
        const sqlEnabled = typeof this.database?.enabled === 'function' ? this.database.enabled(message.chatId) : false;
        const activeInfo = this.modelManager?.getActive();
        const activeModel = activeInfo ? `${activeInfo.model.provider}/${activeInfo.model.id} (effort: ${activeInfo.thinkingLevel})` : (this.config.LLM_MODEL || this.config.LLM_PROVIDER);
        const queueDepth = this.queue.queueDepth(chatKey);
        const stats = this.agent?.getSessionStats?.(message.chatId, message.threadId) || null;
        const sessionPart = stats
          ? ` Сессия: ${stats.turns} ходов (~${stats.estimatedTokens}/${stats.maxContextTokens} ток, сжатий: ${stats.compactions}).`
          : '';
        const pingSummary = this.healthMonitor?.formatSummary?.() || '';
        const pingPart = pingSummary ? ` Провайдеры: ${pingSummary}.` : '';
        const temp = this.detector?.getChatTemperature?.(message.chatId, null, { userId: message.userId }) || null;
        const tempPart = temp ? ` Напряжение чата: ${temp.score}/100 (${temp.level}, горячих участников: ${temp.hotUsers?.length || 0}).` : '';
        const emgInfo = this.modelManager?.getEmergencyActive?.();
        const emgModelTag = emgInfo ? ` (${emgInfo.model.provider}/${emgInfo.model.id}, ${emgInfo.thinkingLevel})` : '';
        const emgPart = ` Экстр. Тали: ${this.emergencySwarm.activeForChat(chatKey)}/${this.emergencySwarm.maxPerChat}${emgModelTag}.`;
        out += `\n\nБот: готов. Задач: ${this.running}. Очередь: ${queueDepth}.${emgPart}${tempPart}${sessionPart} Пользователей в базе: ${tracked}. SQL-заметки: ${sqlEnabled ? 'вкл' : 'выкл'}. OCR: ${this.config.OCR_ENABLED ? 'вкл' : 'выкл'}. Модель: ${activeModel}.${pingPart}`;
      }
      return reply(out);
    }
    if (!message.isAdmin) return reply('Эта команда доступна только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
    try {
      if (name === 'marks') {
        const userId = raw.reply_to_message?.from?.id || message.userId;
        return reply(JSON.stringify(this.detector.snapshot(message.chatId, userId), null, 2).slice(0, 10000));
      }
      if (name === 'db') {
        const mode = args.trim();
        if (!['on', 'off', 'status'].includes(mode)) return reply('/db on|off|status');
        const actorId = message.isTrustedAdminChat ? message.senderChatId : message.userId;
        if (mode !== 'status') this.database.setEnabled(message.chatId, actorId, mode === 'on');
        return reply(`SQL-заметки: ${this.database.enabled(message.chatId) ? 'включены' : 'выключены'}. Профили и варны сохраняются постоянно.`);
      }
      return reply('Неизвестная команда. /help');
    } catch (error) {
      const safe = error.constructor === Error && !/https?:|token|Bearer/i.test(error.message) ? error.message : 'Действие не выполнено. Проверьте права бота и параметры команды.';
      return reply(safe);
    }
  }

  async stop() {
    this.stopping = true;
    for (const pending of this.pendingContext.values()) clearTimeout(pending.timer);
    this.pendingContext.clear();
    for (const ui of this.ephemeralUiMessages.values()) clearTimeout(ui.timer);
    this.ephemeralUiMessages.clear();
    this.queue.clear();
    this.emergencySwarm.clear();
    this.running = this.queue.runningCount();
    await Promise.allSettled([...this.tasks]);
    if (typeof this.agent?.close === 'function') {
      await this.agent.close().catch(() => {});
    }
  }
}
