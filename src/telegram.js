import { InputFile } from 'grammy';
import { resolveBotToken } from './config.js';
import {
  duration,
  parseUntilDate,
  formatActionRu,
  formatDateRu,
  formatDurationRu,
  formatTempLevelRu,
  sendText,
  sliceUtf16Safe,
  BoundedCooldown,
  isChatTelegramAdmin,
  isLinkedSenderChat,
} from './util.js';
import { WARN_LIMIT } from './moderation.js';
import { TelegramLiveStream, redactSecrets } from './stream.js';
import { ChatRunQueue } from './chat-queue.js';
import { EmergencySwarm } from './emergency.js';
import { unquoted } from './triggers/text.js';

/**
 * Filters out Telegram's synthetic forum-topic root reply_to_message metadata
 * (forum_topic_created/closed/reopened or thread root message) so messages inside
 * a forum topic are never misattributed as replies to the topic creator.
 */
export function effectiveReply(raw) {
  const r = raw?.reply_to_message;
  if (!r || typeof r !== 'object') return null;
  if (r.forum_topic_created || r.forum_topic_closed || r.forum_topic_reopened) return null;
  if (raw.is_topic_message && Number.isSafeInteger(raw.message_thread_id) && r.message_id === raw.message_thread_id) {
    return null;
  }
  return r;
}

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
  const largestPhoto = Array.isArray(raw.photo) && raw.photo.length ? raw.photo.at(-1) : null;
  const media = raw.photo
    ? { kind: 'photo', ...(largestPhoto?.file_unique_id ? { fileUniqueId: String(largestPhoto.file_unique_id) } : {}) }
    : raw.document
      ? { kind: 'document', ...(raw.document.file_unique_id ? { fileUniqueId: String(raw.document.file_unique_id) } : {}) }
      : raw.voice ? { kind: 'voice', duration: raw.voice.duration }
      : raw.video ? { kind: 'video', duration: raw.video.duration }
      : raw.video_note ? { kind: 'video_note', duration: raw.video_note.duration }
      : raw.animation ? { kind: 'animation' }
      : raw.sticker ? { kind: 'sticker' }
      : raw.audio ? { kind: 'audio', duration: raw.audio.duration }
      : undefined;
  const replyRaw = effectiveReply(raw);
  const replyTextRaw = replyRaw ? String(replyRaw.text || replyRaw.caption || '').trim() : '';
  const replyToUserId = replyRaw && !replyRaw.sender_chat && Number.isSafeInteger(replyRaw.from?.id)
    ? replyRaw.from.id
    : undefined;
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
    replyToUserId,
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

const TALI_NAME_ALT = '(?:тали|таля|талик|таличк\\p{L}*|талюш\\p{L}*|tali)';
const TALI_ADDRESS_START_RE = new RegExp(`^\\s*(?:(?:привет|приветик|хай|ку|даров\\p{L}*|эй|ало|алло|ну|слышь?|слушай|о|а|помоги|скажи|подскажи|ответь|hey|hi|yo)[\\s,!:—-]+)?${TALI_NAME_ALT}(?=$|[^\\p{L}\\p{N}_])`, 'iu');
const TALI_ADDRESS_END_RE = new RegExp(`(?:^|[\\s,!:—-])${TALI_NAME_ALT}\\s*[?!.,)]*$`, 'iu');
const TALI_ADDRESS_MID_RE = new RegExp(`,\\s*${TALI_NAME_ALT}\\s*,`, 'iu');
const AI_COMMAND_RE = /^\/ai(?:@[a-zA-Z0-9_]+)?(?:\s|$)/i;
let cachedMentionUname = '';
let cachedMentionRe = null;

function getBotMentionRe(uname) {
  if (uname !== cachedMentionUname || !cachedMentionRe) {
    cachedMentionUname = uname;
    const escaped = uname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cachedMentionRe = new RegExp(`(?:^|[^\\p{L}\\p{N}_])@${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'iu');
  }
  return cachedMentionRe;
}

export function isExplicit(raw, botInfo) {
  if (!raw || raw.forward_origin) return false;
  const text = raw.text || raw.caption || '';
  const entities = raw.entities || raw.caption_entities || [];
  const outside = outsideQuotes(text, entities).normalize('NFKC');
  const addressedByName = TALI_ADDRESS_START_RE.test(outside)
    || TALI_ADDRESS_END_RE.test(outside)
    || TALI_ADDRESS_MID_RE.test(outside);
  if (addressedByName) return true;
  if (AI_COMMAND_RE.test(text)) {
    const command = text.split(/\s/)[0];
    return !command.includes('@') || (botInfo?.username && command.split('@')[1].toLowerCase() === botInfo.username.toLowerCase());
  }
  if (effectiveReply(raw)?.from?.id === botInfo?.id) return true;
  const uname = botInfo?.username ? String(botInfo.username).toLowerCase() : '';
  if (!uname) return false;
  if (entities.some((entity) => (entity.type === 'mention'
    && text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${uname}`)
    || (entity.type === 'text_mention' && entity.user?.id === botInfo.id))) return true;
  if (getBotMentionRe(uname).test(outside)) return true;
  return false;
}

export function commandOf(raw, botInfo) {
  if (!raw || raw.forward_origin) return null;
  const text = raw.text || '';
  const match = /^\/([a-z]+)(?:@([a-zA-Z0-9_]+))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  const botUname = botInfo?.username ? String(botInfo.username).toLowerCase() : '';
  if (!match || (match[2] && (!botUname || match[2].toLowerCase() !== botUname))) return null;
  return { name: match[1].toLowerCase(), args: match[3] || '' };
}

function mergePriorDecisions(decisions) {
  const valid = decisions.filter((d) => d && d.shouldInvoke);
  if (!valid.length) return null;
  if (valid.length === 1) return valid[0];
  const merged = { ...valid[0] };
  for (const d of valid.slice(1)) {
    if (d.urgent) merged.urgent = true;
    if (d.urgentCategories?.length) {
      merged.urgentCategories = [...new Set([...(merged.urgentCategories || []), ...d.urgentCategories])];
    }
    if (d.marks?.length) {
      merged.marks = [...(merged.marks || []), ...d.marks];
    }
    if (!merged.activation && d.activation) merged.activation = d.activation;
    if (!merged.chatEvidenceMessageIds && d.chatEvidenceMessageIds) merged.chatEvidenceMessageIds = d.chatEvidenceMessageIds;
  }
  return merged;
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

const VISION_DIRECT_MAX_BYTES = 3500000;
const SVG_HEADER_RE = /^\s*(?:<\?xml[\s\S]{0,200}?)?<svg[\s>]/i;

function isSvgMime(mime) {
  return typeof mime === 'string' && mime.toLowerCase().includes('svg');
}

function isSvgBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return false;
  const head = buffer.subarray(0, Math.min(buffer.length, 256)).toString('utf8');
  return SVG_HEADER_RE.test(head);
}

export function hasImageAttachment(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (Array.isArray(raw.photo) && raw.photo.length > 0) return true;
  if (raw.document?.mime_type?.startsWith('image/') && !isSvgMime(raw.document.mime_type)) return true;
  if (raw.sticker && !raw.sticker.is_animated && !raw.sticker.is_video && raw.sticker.file_id) return true;
  return false;
}

export function detectImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  const gif = buffer.subarray(0, 6).toString('ascii');
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  return null;
}

export async function prepareVisionImage(buffer, hintMime = '') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
  if (isSvgMime(hintMime) || isSvgBuffer(buffer)) return null;
  const detected = detectImageMime(buffer);
  const needsTranscode = !detected || buffer.length > VISION_DIRECT_MAX_BYTES;
  if (needsTranscode) {
    if (buffer.length < 32) return null;
    try {
      const { default: sharp } = await import('sharp');
      sharp.concurrency(1);
      const normalized = await sharp(buffer, { limitInputPixels: 16000000, failOn: 'error', sequentialRead: true })
        .rotate()
        .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();
      if (normalized.length > 0 && normalized.length <= VISION_DIRECT_MAX_BYTES) {
        return { type: 'image', data: normalized.toString('base64'), mimeType: 'image/jpeg' };
      }
    } catch {
      if (!detected) return null;
    }
  }
  if (!detected || buffer.length > 5000000) return null;
  return { type: 'image', data: buffer.toString('base64'), mimeType: detected };
}

export async function downloadImage(api, token, raw, maxBytes) {
  const candidate = raw?.photo?.at(-1)
    || (raw?.document?.mime_type?.startsWith('image/') && !isSvgMime(raw.document.mime_type) ? raw.document : null)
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

class BoundedRateLimits extends Map {
  constructor(max = 500) {
    super();
    this.max = max;
  }
  set(key, until) {
    const now = Date.now();
    if (this.size >= this.max) {
      for (const [k, exp] of this) if (exp <= now) this.delete(k);
    }
    super.delete(key);
    super.set(key, until);
    while (this.size > this.max) this.delete(this.keys().next().value);
    return this;
  }
  get(key) {
    const exp = super.get(key);
    if (exp !== undefined && exp <= Date.now()) {
      super.delete(key);
      return 0;
    }
    return exp;
  }
}

const MODERATOR_KNOWN_COMMANDS = ['id', 'start', 'help', 'report', 'ping', 'status', 'models', 'context', 'whitelist', 'wl', 'db', 'marks', 'reports', 'audit', 'err', 'error', 'bug', 'errors', 'shadow', 'cancel'];
const MODERATOR_STAFF_COMMANDS = ['models', 'context', 'whitelist', 'wl', 'db', 'marks', 'reports', 'audit', 'err', 'error', 'bug', 'errors', 'shadow'];
const UNIVERSAL_KNOWN_COMMANDS = ['id', 'start', 'help', 'status', 'models', 'context', 'whitelist', 'wl', 'cancel'];
const UNIVERSAL_STAFF_COMMANDS = ['models', 'context', 'whitelist', 'wl'];
const UNIVERSAL_IGNORED_COMMANDS = ['report', 'ping', 'reports', 'audit', 'err', 'error', 'bug', 'errors', 'shadow', 'marks', 'db'];

export class TelegramController {
  constructor({ bot, config, botMode, detector, context, agent, moderation, database, notesDb = null, worker, linkSafety, modelManager, healthMonitor, reports = null, logger }) {
    Object.assign(this, { bot, config, detector, context, agent, moderation, database, notesDb, worker, linkSafety, modelManager, healthMonitor, reports, logger });
    this.botMode = botMode || config?.BOT_MODE || 'moderator';
    this.isUniversal = this.botMode === 'universal';
    this.cooldown = new BoundedCooldown();
    this.queue = new ChatRunQueue({
      maxPerChat: config.CHAT_QUEUE_MAX ?? 5,
      maxConcurrent: config.MAX_CONCURRENT_RUNS ?? 2,
    });
    const maxNormal = config.MAX_CONCURRENT_RUNS ?? 2;
    this.emergencySwarm = this.isUniversal
      ? null
      : new EmergencySwarm({
        maxConcurrent: maxNormal <= 0 ? 0 : (config.EMERGENCY_MAX_CONCURRENT ?? 3),
        maxPerChat: config.EMERGENCY_PER_CHAT_MAX ?? 3,
      });
    this.running = 0; this.ocrPending = 0; this.linkPending = 0;
    this.activeReviews = new Map(); this.followUps = new Map();
    this.reacted = new Map();
    this.rateLimits = new BoundedRateLimits(500);
    this.tasks = new Set(); this.stopping = false;
    this.pendingContext = new Map();
    this.ephemeralUiMessages = new Map();
    this.uiVersions = new Map();
    this.busyOps = new Set();
    this.ocrWindows = new Map();
    this.pendingConsuming = new Set();
    this.pendingInputThreads = new Map();
    this._chatAuthCache = new Map();
    this.sequence = 0;
  }

  _resolveAccessGate(chat, from, senderChat) {
    this.modelManager?.syncAccessIfChanged?.();
    const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
    const isPrivate = chat?.type === 'private';
    const chatId = chat?.id;
    const userId = from?.id;
    const isPrivateOwner = Boolean(isPrivate && !senderChat && Number.isSafeInteger(userId) && effectiveOwners.has(userId));
    const isPrivateStaff = Boolean(
      isPrivate && !senderChat
      && (isPrivateOwner || (Number.isSafeInteger(userId) && this.config.adminIds?.has(userId))),
    );
    const isPrivateWhitelisted = Boolean(
      isPrivate && !senderChat && Number.isSafeInteger(userId)
      && (
        isPrivateStaff
        || Boolean(this.config.allowedDmIds?.has(userId))
        || (userId > 0 && Boolean(this.config.allowedChats?.has(userId)))
      ),
    );
    const isGroupAllowed = Boolean(!isPrivate && Number.isSafeInteger(chatId) && this.config.allowedChats?.has(chatId));
    return {
      effectiveOwners,
      isPrivate,
      isPrivateOwner,
      isPrivateStaff,
      isPrivateWhitelisted,
      isGroupAllowed,
      allowed: isPrivate ? isPrivateWhitelisted : isGroupAllowed,
    };
  }

  async _verifyChatAdmin(chatId, userId, isOwner = false) {
    if (isOwner) return true;
    if (!Number.isSafeInteger(userId) || userId <= 0 || !this.config.adminIds?.has(userId)) return false;
    if (!Number.isSafeInteger(chatId) || chatId >= 0) return true;
    return isChatTelegramAdmin(this.bot?.api, this._chatAuthCache, chatId, userId);
  }

  async _verifyTrustedSenderChat(chatId, senderChatId, isAutomaticForward = false) {
    if (isAutomaticForward || !Number.isSafeInteger(senderChatId) || senderChatId >= 0) return false;
    if (!this.config.adminSenderChatIds?.has(senderChatId)) return false;
    return isLinkedSenderChat(this.bot?.api, this._chatAuthCache, chatId, senderChatId);
  }

  async _getAdminChatsForUser(userId, isOwner = false) {
    if (isOwner) return null;
    const allowed = new Set();
    for (const cid of this.config.allowedChats || []) {
      if (!Number.isSafeInteger(cid) || cid >= 0) continue;
      if (await this._verifyChatAdmin(cid, userId, false)) allowed.add(cid);
    }
    return allowed;
  }

  _botToken() {
    const resolved = this.config ? resolveBotToken({ ...this.config, BOT_MODE: this.botMode }) : '';
    const botTok = typeof this.bot?.token === 'string' ? this.bot.token.trim() : '';
    return resolved || botTok || '';
  }

  _uiAutoDeleteMs() {
    const raw = this.config?.UI_AUTO_DELETE_MS;
    if (raw === 0 || raw === '0') return 0;
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? num : 30000;
  }

  _bumpUiVersion(chatId, messageId) {
    if (!Number.isSafeInteger(messageId)) return 0;
    const key = `${chatId}:${messageId}`;
    const next = (this.uiVersions.get(key) || 0) + 1;
    this.uiVersions.delete(key);
    this.uiVersions.set(key, next);
    while (this.uiVersions.size > 500) this.uiVersions.delete(this.uiVersions.keys().next().value);
    return next;
  }

  _cancelUiAutoDelete(chatId, messageId) {
    if (!Number.isSafeInteger(messageId)) return;
    const key = `${chatId}:${messageId}`;
    const entry = this.ephemeralUiMessages.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.ephemeralUiMessages.delete(key);
  }

  _scheduleUiAutoDelete(chatId, messageId, { userId = null, clearPending = true, isPrivate = false, minDelayMs = 0 } = {}) {
    if (this.stopping || !Number.isSafeInteger(messageId)) return;
    const baseMs = this._uiAutoDeleteMs();
    if (baseMs === 0 || isPrivate || (Number.isSafeInteger(chatId) && chatId > 0)) return;
    const delayMs = Math.max(baseMs, Number.isFinite(minDelayMs) && minDelayMs > 0 ? minDelayMs : 0);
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
      this._bumpUiVersion(chatId, messageId);
      this.reports?.clearPendingCommentsForMessage?.(chatId, messageId);
      this.modelManager?.clearPendingInputsForMessage?.(chatId, messageId);
      if (clearPending && Number.isSafeInteger(userId)) {
        this.modelManager?.clearPendingInput?.(chatId, userId, messageId);
        const tracked = this.pendingInputThreads.get(`${chatId}:${userId}`);
        if (tracked && (!tracked.promptMessageId || tracked.promptMessageId === messageId)) {
          this.pendingInputThreads.delete(`${chatId}:${userId}`);
        }
      }
      const del = this.bot.api.deleteMessage?.(chatId, messageId);
      if (del && typeof del.catch === 'function') {
        del.catch(() => {
          this.bot.api.editMessageReplyMarkup?.(chatId, messageId, { reply_markup: { inline_keyboard: [] } })?.catch?.(() => {});
        });
      }
    }, delayMs);
    timer.unref?.();
    this.ephemeralUiMessages.set(key, { chatId, messageId, userId, delayMs, timer });
  }

  async _deleteUiMessageNow(chatId, messageId, userId = null) {
    this._cancelUiAutoDelete(chatId, messageId);
    if (Number.isSafeInteger(messageId)) {
      this._bumpUiVersion(chatId, messageId);
      this.reports?.clearPendingCommentsForMessage?.(chatId, messageId);
      this.modelManager?.clearPendingInputsForMessage?.(chatId, messageId);
    }
    if (Number.isSafeInteger(userId)) {
      this.modelManager?.clearPendingInput?.(chatId, userId, messageId);
      const tracked = this.pendingInputThreads.get(`${chatId}:${userId}`);
      if (tracked && (!Number.isSafeInteger(messageId) || !tracked.promptMessageId || tracked.promptMessageId === messageId)) {
        this.pendingInputThreads.delete(`${chatId}:${userId}`);
      }
    }
    if (Number.isSafeInteger(messageId)) {
      let deleted = false;
      if (typeof this.bot.api.deleteMessage === 'function') {
        try {
          await this.bot.api.deleteMessage(chatId, messageId);
          deleted = true;
        } catch {
          deleted = false;
        }
      }
      if (!deleted && typeof this.bot.api.editMessageReplyMarkup === 'function') {
        await this.bot.api.editMessageReplyMarkup(chatId, messageId, { reply_markup: { inline_keyboard: [] } }).catch(() => {});
      }
    }
  }

  _takeOcrQuota(chatId, actorKey, { max = 5, windowMs = 10000 } = {}) {
    const now = Date.now();
    const key = `${chatId}:${actorKey}`;
    const prev = this.ocrWindows.get(key) || [];
    const cutoff = now - windowMs;
    const fresh = prev.filter((ts) => ts > cutoff);
    if (fresh.length >= max) {
      this.ocrWindows.set(key, fresh);
      return false;
    }
    fresh.push(now);
    this.ocrWindows.delete(key);
    this.ocrWindows.set(key, fresh);
    while (this.ocrWindows.size > 2000) this.ocrWindows.delete(this.ocrWindows.keys().next().value);
    return true;
  }

  async _prepareVisionImage(buffer, hintMime = '') {
    if (!Buffer.isBuffer(buffer) || !buffer.length) return null;
    if (isSvgMime(hintMime) || isSvgBuffer(buffer)) return null;
    if (typeof this.worker?.prepareVision === 'function') {
      try {
        const prepared = await this.worker.prepareVision(buffer, hintMime);
        if (prepared && prepared.type === 'image' && typeof prepared.data === 'string' && typeof prepared.mimeType === 'string') {
          return prepared;
        }
      } catch { /* fall back to hardened local prepareVisionImage */ }
    }
    return prepareVisionImage(buffer, hintMime);
  }

  _mergeFollowUp(messageKey, incomingRun) {
    const existing = this.followUps.get(messageKey);
    if (!existing) {
      this.followUps.set(messageKey, { ...incomingRun, explicit: false, replacesActive: false });
      return;
    }
    const prevDec = existing.decision || {};
    const nextDec = incomingRun.decision || {};
    const urgent = Boolean(prevDec.urgent || nextDec.urgent);
    const urgentCategories = [...new Set([...(prevDec.urgentCategories || []), ...(nextDec.urgentCategories || [])])];
    const reasons = [...new Set([...(prevDec.reasons || []), ...(nextDec.reasons || [])])];
    const marks = [...(prevDec.marks || []), ...(nextDec.marks || [])];
    const deterministicCandidate = nextDec.deterministicCandidate || prevDec.deterministicCandidate || null;
    const shouldInvoke = Boolean(prevDec.shouldInvoke || nextDec.shouldInvoke);
    const mergedDecision = {
      ...prevDec,
      ...nextDec,
      shouldInvoke,
      urgent,
      ...(urgentCategories.length ? { urgentCategories } : {}),
      ...(reasons.length ? { reasons } : {}),
      ...(marks.length ? { marks } : {}),
      ...(deterministicCandidate ? { deterministicCandidate } : {}),
    };
    const useNextMsg = (incomingRun.message?.revision || 0) >= (existing.message?.revision || 0);
    const mergedImages = incomingRun.images?.length ? incomingRun.images : existing.images;
    this.followUps.set(messageKey, {
      ...(useNextMsg ? incomingRun : existing),
      decision: mergedDecision,
      ...(mergedImages?.length ? { images: mergedImages } : {}),
      explicit: false,
      replacesActive: false,
    });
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
      .catch((e) => this.logger.warn?.({
        chatId: message.chatId,
        messageId: message.messageId,
        err: redactSecrets(e?.description || e?.message || String(e)).slice(0, 200),
      }, 'Reaction failed'));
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
    if (message.isOwner || !this.context.isCurrent(message)) return;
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
      const safeAnswer = (payload = {}) => {
        if (typeof ctx.answerCallbackQuery !== 'function') return Promise.resolve();
        const clean = payload && typeof payload === 'object'
          ? { ...payload, ...(payload.text !== undefined ? { text: String(payload.text).slice(0, 180) } : {}) }
          : payload;
        return Promise.resolve(ctx.answerCallbackQuery(clean)).catch(() => {});
      };
      const answerOrNotify = async (targetChatId, targetThreadId, text, showAlert = true) => {
        const msg = String(text || '').slice(0, 180);
        try {
          if (typeof ctx.answerCallbackQuery === 'function') {
            await ctx.answerCallbackQuery({ text: msg, show_alert: showAlert });
            return;
          }
        } catch { /* fall through to chat/DM notice */ }
        await sendText(this.bot.api, targetChatId, text, { threadId: targetThreadId }).catch(() => {});
      };

      const chatId = ctx.chat?.id;
      const fromId = ctx.from?.id;
      if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(fromId)) {
        return safeAnswer({ text: 'Недоступно' });
      }
      const gate = this._resolveAccessGate(ctx.chat, ctx.from, null);
      const { effectiveOwners, isPrivate } = gate;
      if (!gate.allowed) {
        return safeAnswer({ text: isPrivate ? 'Доступ к боту в ЛС ограничен белым списком' : 'Чат не разрешён' });
      }
      const isOwner = Boolean(fromId && effectiveOwners.has(fromId));
      const isAdmin = isOwner || (isPrivate
        ? Boolean(fromId && this.config.adminIds?.has(fromId))
        : await this._verifyChatAdmin(chatId, fromId, isOwner));

      // Report & Error System callbacks (`rep:<16hex>` / `rep:qe:<actionId>`) — L1 Owner & L2 Admin.
      const repMatch = /^rep:(?:qe:(\d+)|([a-f0-9]{8,16}))$/.exec(ctx.callbackQuery.data);
      if (repMatch) {
        if (this.isUniversal) return safeAnswer();
        if (!isAdmin) return safeAnswer({ text: 'Отчёты доступны только администраторам (L1/L2).', show_alert: true });
        if (!this.reports) return safeAnswer({ text: 'Система отчётов не подключена.', show_alert: true });
        const isQuickAction = Boolean(repMatch[1]);
        const tokenId = repMatch[2] || null;
        const action = isQuickAction
          ? this.reports.resolveQuickError?.(Number(repMatch[1]))
          : this.reports.resolveToken(tokenId, { chatId, userId: fromId });
        if (!action) {
          return safeAnswer({
            text: isQuickAction
              ? 'Запись о действии не найдена.'
              : 'Кнопка устарела — откройте /reports или /err заново.',
            show_alert: true,
          });
        }
        const msgId = ctx.callbackQuery?.message?.message_id;
        const threadId = ctx.callbackQuery?.message?.message_thread_id || 0;
        const userScope = isPrivate ? fromId : null;
        const allowedChatIds = isPrivate && !isOwner ? await this._getAdminChatsForUser(fromId, isOwner) : null;
        if (action.op === 'close') {
          await safeAnswer({ text: 'Закрыто' });
          await this._deleteUiMessageNow(chatId, msgId);
          return;
        }
        try {
          if (action.op === 'err_cancel_comment') {
            this.reports.clearPendingComment?.(chatId, fromId, action.threadId ?? threadId);
            await safeAnswer({ text: 'Отменено' });
            await this._deleteUiMessageNow(chatId, msgId);
            return;
          }
          if (action.op === 'err_menu') {
            const view = this.reports.renderErrorMenu({
              chatId: Number.isSafeInteger(action.chatId) ? action.chatId : chatId,
              threadId: action.threadId ?? threadId,
              targetMessageId: action.targetMessageId ?? null,
              initialComment: action.comment || '',
              userId: userScope,
            });
            await safeAnswer({ text: 'Ок' });
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          if (action.op === 'err_save' || action.op === 'quick_err') {
            const targetChatId = Number.isSafeInteger(action.chatId) ? action.chatId : chatId;
            if (allowedChatIds && Number.isSafeInteger(targetChatId) && targetChatId < 0 && !allowedChatIds.has(targetChatId)) {
              return safeAnswer({ text: 'Нет прав администратора для этого чата.', show_alert: true });
            }
            if (action.op === 'err_save' && tokenId) {
              const consumed = typeof this.reports.consumeToken === 'function'
                ? this.reports.consumeToken(tokenId, { chatId, userId: fromId })
                : action;
              if (!consumed) {
                return safeAnswer({ text: 'Отчёт уже сохранён или кнопка устарела.', show_alert: true });
              }
            }
            const dedupActionId = action.op === 'quick_err' && Number.isSafeInteger(action.actionId) ? action.actionId : null;
            if (dedupActionId !== null) {
              const existing = this.reports.getQuickErrorReport?.(dedupActionId, fromId);
              if (existing) {
                const alreadyMsg = existing.filename
                  ? `Лог уже сохранён: ${existing.filename}`
                  : 'Отчёт по этому действию уже сохраняется...';
                return safeAnswer({ text: alreadyMsg });
              }
              if (typeof this.reports.claimQuickErrorReport === 'function' && !this.reports.claimQuickErrorReport(dedupActionId, fromId)) {
                return safeAnswer({ text: 'Отчёт по этому действию уже сохраняется...' });
              }
            }
            const targetMsgId = Number.isSafeInteger(action.targetMessageId) ? action.targetMessageId
              : (Number.isSafeInteger(action.messageId) ? action.messageId : null);
            const targetMessage = targetMsgId ? this.context.getMessage(targetChatId, targetMsgId) : null;
            const targetUid = targetMessage?.userId ?? action.actionEntry?.targetUserId;
            const detectorSnapshot = Number.isSafeInteger(targetUid) && targetUid > 0 && typeof this.detector?.snapshot === 'function'
              ? this.detector.snapshot(targetChatId, targetUid)
              : null;
            const contextMessages = this.context.get(targetChatId, { limit: 30, threadId: action.threadId || 0 });
            const activeInfo = this.modelManager?.getActive?.();
            const chatTemperature = typeof this.detector?.getChatTemperature === 'function'
              ? this.detector.getChatTemperature(targetChatId)
              : null;
            let saved;
            try {
              saved = this.reports.saveErrorReport({
                chatId: targetChatId,
                threadId: action.threadId || 0,
                reporterId: fromId,
                reporterUsername: ctx.from?.username || null,
                reporterName: [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' '),
                category: action.category || 'other',
                comment: action.comment || action.note || '',
                targetMessage,
                actionId: dedupActionId,
                actionEntry: action.actionEntry || null,
                detectorSnapshot,
                contextMessages,
                activeModel: activeInfo ? `${activeInfo.model.provider}/${activeInfo.model.id}` : (this.config.LLM_MODEL || ''),
                thinkingLevel: activeInfo?.thinkingLevel || this.config.LLM_THINKING_LEVEL || '',
                chatTemperature,
                queueInfo: { running: this.running, emergencyActive: this.emergencySwarm?.activeCount?.() ?? 0 },
              });
              if (dedupActionId !== null) this.reports.completeQuickErrorReport?.(dedupActionId, fromId, saved);
            } catch (saveErr) {
              if (dedupActionId !== null) this.reports.completeQuickErrorReport?.(dedupActionId, fromId, null);
              throw saveErr;
            }
            const view = this.reports.renderErrorSaved(saved, { chatId, userId: userScope });
            await safeAnswer({ text: `Логи сохранены: ${saved.filename}` });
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
          if (action.op === 'err_dl' || action.op === 'rep_export') {
            const isErrDl = action.op === 'err_dl';
            let filename;
            let content;
            let caption;
            if (isErrDl) {
              if (allowedChatIds) {
                const reportChatId = this.reports.getErrorReportChatId?.(action.reportId);
                if (!Number.isSafeInteger(reportChatId) || !allowedChatIds.has(reportChatId)) {
                  return safeAnswer({ text: 'Нет прав администратора для этого отчёта.', show_alert: true });
                }
              }
              const loaded = this.reports.readErrorReport(action.reportId);
              filename = loaded.filename;
              content = loaded.content;
              caption = `Лог отчёта об ошибке: ${loaded.reportId}`;
            } else {
              const filterChatId = isPrivate ? null : chatId;
              content = this.reports.formatReportText({
                chatId: filterChatId, allowedChatIds, hours: action.hours ?? 24, mode: action.mode ?? null, limit: 500, full: true,
              });
              filename = `tali-report-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`;
              caption = 'Полный отчёт по действиям Тали';
            }
            const destChatId = isPrivate ? chatId : fromId;
            const destThreadId = isPrivate ? threadId : 0;
            try {
              if (typeof this.bot.api.sendDocument === 'function') {
                await this.bot.api.sendDocument(destChatId, new InputFile(Buffer.from(content, 'utf8'), filename), {
                  ...(destThreadId ? { message_thread_id: destThreadId } : {}),
                  caption,
                });
              } else {
                await sendText(this.bot.api, destChatId, content.slice(0, 11000), { threadId: destThreadId });
              }
              await safeAnswer({ text: isPrivate ? `Отправляю ${filename}` : `Файл ${filename} отправлен в ЛС` });
            } catch (sendErr) {
              const errCode = Number(sendErr?.error_code ?? sendErr?.code ?? 0);
              const errStr = String(sendErr?.description || sendErr?.message || '');
              const isDmBlocked = !isPrivate && (
                errCode === 403 || errCode === 400
                || /blocked|can't initiate|chat not found|forbidden|peer_id_invalid|user is deactivated/i.test(errStr)
              );
              const notice = isDmBlocked
                ? 'Напишите боту /start в ЛС, чтобы получать файлы отчётов приватно'
                : `Не удалось отправить файл отчёта: ${redactSecrets(errStr || 'ошибка').slice(0, 140)}`;
              await answerOrNotify(chatId, threadId, notice, true);
            }
            return;
          }
          if (action.op === 'err_ask_comment') {
            if (allowedChatIds) {
              const reportChatId = this.reports.getErrorReportChatId?.(action.reportId);
              if (!Number.isSafeInteger(reportChatId) || !allowedChatIds.has(reportChatId)) {
                return safeAnswer({ text: 'Нет прав администратора для этого отчёта.', show_alert: true });
              }
            }
            this.modelManager?.clearPendingInput?.(chatId, fromId);
            this.pendingInputThreads.delete(`${chatId}:${fromId}`);
            const promptView = typeof this.reports.renderAskCommentPrompt === 'function'
              ? this.reports.renderAskCommentPrompt({ reportId: action.reportId, chatId, threadId, userId: fromId })
              : {
                text: `💬 Отправьте текстом комментарий к отчёту ${action.reportId} (действует 5 мин; /cancel для отмены):`,
                reply_markup: undefined,
              };
            let promptMsg = null;
            try {
              promptMsg = await this.bot.api.sendMessage(chatId, promptView.text, {
                ...(threadId ? { message_thread_id: threadId } : {}),
                ...(promptView.reply_markup ? { reply_markup: promptView.reply_markup } : {}),
              });
            } catch (sendErr) {
              await safeAnswer({ text: redactSecrets(sendErr?.message || 'Не удалось открыть ввод комментария'), show_alert: true });
              return;
            }
            const promptMessageId = Number.isSafeInteger(promptMsg?.message_id) ? promptMsg.message_id : null;
            this.reports.setPendingComment(chatId, fromId, { reportId: action.reportId, promptMessageId }, threadId);
            if (promptMessageId !== null) {
              this._scheduleUiAutoDelete(chatId, promptMessageId, { userId: fromId, isPrivate, minDelayMs: 300000 });
            }
            await safeAnswer({ text: 'Отправьте комментарий следующим сообщением' });
            return;
          }
          if (action.op === 'err_list') {
            const view = this.reports.renderErrorList({
              chatId: isPrivate ? null : chatId,
              allowedChatIds,
              limit: 6,
              ret: action.ret || null,
              userId: userScope,
            });
            await safeAnswer({ text: 'Список отчётов об ошибках' });
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          if (action.op === 'rep_view') {
            const view = this.reports.renderReportsMenu({
              userId: fromId, isOwner, isPrivate, chatId, allowedChatIds, hours: action.hours ?? 24, mode: action.mode ?? null,
            });
            await safeAnswer({ text: 'Обновлено' });
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          if (action.op === 'toggle_dm') {
            const next = this.reports.setDmSubscription(fromId, !this.reports.isDmSubscribed(fromId));
            const view = this.reports.renderReportsMenu({
              userId: fromId, isOwner, isPrivate, chatId, allowedChatIds, hours: action.hours ?? 24, mode: action.mode ?? null,
            });
            await safeAnswer({ text: `Автоотчёты в ЛС: ${next ? 'включены' : 'выключены'}` });
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          if (action.op === 'toggle_shadow') {
            if (!isOwner) {
              return safeAnswer({ text: 'Переключать режим дэшки может только владелец (L1).', show_alert: true });
            }
            const next = this.reports.setShadowMode(!this.reports.isShadowMode());
            const view = this.reports.renderReportsMenu({
              userId: fromId, isOwner, isPrivate, chatId, hours: action.hours ?? 24, mode: action.mode ?? null,
            });
            await safeAnswer({ text: next ? '🧪 Дэшка (тест-режим) ВКЛЮЧЕНА' : '🛡 Боевой режим ВКЛЮЧЁН' });
            await ctx.editMessageText(view.text, { reply_markup: view.reply_markup }).catch(() => {});
            return;
          }
          await safeAnswer({ text: 'Неизвестное действие.' });
        } catch (error) {
          await safeAnswer({ text: redactSecrets(error?.message || 'Ошибка отчёта'), show_alert: true });
        }
        return;
      }

      const mdlMatch = /^mdl:([a-f0-9]{8,16})$/.exec(ctx.callbackQuery.data);
      if (mdlMatch) {
        if (!isOwner) return safeAnswer({ text: 'Редактирование Тали доступно только на уровне 1 (Владелец, OWNER_IDS)', show_alert: true });
        if (!this.modelManager) return safeAnswer({ text: 'Менеджер моделей не подключён', show_alert: true });
        const msgId = ctx.callbackQuery?.message?.message_id;
        const threadId = ctx.callbackQuery?.message?.message_thread_id || 0;
        const chatType = ctx.chat?.type || (chatId < 0 ? 'group' : 'private');
        const hooks = { ...this._sessionHooks(chatId, threadId), chatType, threadId, promptMessageId: msgId };
        const op = this.modelManager.getCallbackOp?.(mdlMatch[1], { chatId, userId: fromId });
        if (op === 'close') {
          this.modelManager.clearPendingInput?.(chatId, fromId);
          this.pendingInputThreads.delete(`${chatId}:${fromId}`);
          await safeAnswer({ text: 'Закрыто' });
          await this._deleteUiMessageNow(chatId, msgId, fromId);
          return;
        }
        if (op === 'ping_all' || op === 'refresh' || op === 'ctx_compact') {
          const busyKey = `${chatId}:${Number.isSafeInteger(msgId) ? msgId : 0}:${op}`;
          if (this.busyOps.has(busyKey)) {
            return safeAnswer({ text: 'Уже выполняется...' });
          }
          this.busyOps.add(busyKey);
          const startVersion = Number.isSafeInteger(msgId) ? this._bumpUiVersion(chatId, msgId) : 0;
          if (Number.isSafeInteger(msgId)) {
            this._scheduleUiAutoDelete(chatId, msgId, { userId: fromId, isPrivate });
          }
          const ack = op === 'ctx_compact' ? 'Сжимаю...' : op === 'ping_all' ? 'Пингую...' : 'Обновляю...';
          await safeAnswer({ text: ack });
          this.launch(async () => {
            try {
              const res = await this.modelManager.handleCallback(mdlMatch[1], chatId, fromId, hooks);
              if (Number.isSafeInteger(msgId) && this.uiVersions.get(`${chatId}:${msgId}`) !== startVersion) {
                return;
              }
              if (res?.close) {
                await this._deleteUiMessageNow(chatId, msgId, fromId);
                return;
              }
              if (res?.view) {
                const banner = res.toast ? `ℹ ${redactSecrets(res.toast).slice(0, 180)}\n\n` : '';
                const text = sliceUtf16Safe(`${banner}${res.view.text || ''}`, 4096);
                await ctx.editMessageText(text, { reply_markup: res.view.reply_markup }).catch(() => {});
                if (Number.isSafeInteger(msgId)) {
                  this._scheduleUiAutoDelete(chatId, msgId, { userId: fromId, isPrivate });
                }
              }
            } catch (error) {
              const safeErr = redactSecrets(error?.message || String(error)).slice(0, 180);
              this.logger.warn?.({ chatId, op, err: safeErr }, 'Background callback action failed');
              if (!Number.isSafeInteger(msgId) || this.uiVersions.get(`${chatId}:${msgId}`) === startVersion) {
                await sendText(this.bot.api, chatId, `⚠ Ошибка операции: ${safeErr || 'попробуйте позже'}`, { threadId }).catch(() => {});
              }
            } finally {
              this.busyOps.delete(busyKey);
            }
          });
          return;
        }
        if (Number.isSafeInteger(msgId)) {
          this._bumpUiVersion(chatId, msgId);
        }
        if (op === 'ask') {
          this.reports?.clearPendingComment?.(chatId, fromId, threadId);
        }
        if (op === 'cancel_input') {
          this.pendingInputThreads.delete(`${chatId}:${fromId}`);
        }
        try {
          const res = await this.modelManager.handleCallback(mdlMatch[1], chatId, fromId, hooks);
          if (op === 'ask') {
            this.pendingInputThreads.set(`${chatId}:${fromId}`, { threadId, promptMessageId: Number.isSafeInteger(msgId) ? msgId : null });
          }
          await safeAnswer({ text: res?.toast || 'Ок' });
          if (res?.close) {
            await this._deleteUiMessageNow(chatId, msgId, fromId);
          } else if (res?.view) {
            let editFailed = false;
            try {
              await ctx.editMessageText(res.view.text, { reply_markup: res.view.reply_markup });
            } catch (editErr) {
              if (!/message is not modified/i.test(String(editErr?.description || editErr?.message || ''))) {
                editFailed = true;
              }
            }
            if (editFailed && op === 'ask') {
              this.modelManager.clearPendingInput?.(chatId, fromId, msgId);
              this.pendingInputThreads.delete(`${chatId}:${fromId}`);
              return;
            }
            if (Number.isSafeInteger(msgId)) {
              this._scheduleUiAutoDelete(chatId, msgId, {
                userId: fromId,
                isPrivate,
                minDelayMs: op === 'ask' ? 300000 : 0,
              });
            }
          }
        } catch (error) {
          if (op === 'ask') this.pendingInputThreads.delete(`${chatId}:${fromId}`);
          await safeAnswer({ text: redactSecrets(error?.message || 'Ошибка'), show_alert: true });
        }
        return;
      }

      if (isPrivate || !this.config.allowedChats.has(chatId)) {
        return safeAnswer({ text: isPrivate ? 'Модерация работает только в группах' : 'Чат не разрешён' });
      }
      if (this.isUniversal) return safeAnswer();
      const match = /^mod:(yes|no):([a-f0-9]{24})$/.exec(ctx.callbackQuery.data);
      if (!match) return safeAnswer();
      const actorLabel = ctx.from?.username
        ? `@${ctx.from.username}`
        : ([ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') || `ID ${fromId}`);
      try {
        const result = await this.moderation.confirm({ id: match[2], accepted: match[1] === 'yes', actorId: fromId, chatId });
        await safeAnswer({ text: result.declined ? 'Отклонено' : 'Выполнено' });
        const statusLine = result.declined
          ? `\n\n❌ Отклонено (${actorLabel})`
          : `\n\n✅ Подтверждено (${actorLabel})`;
        const origText = ctx.callbackQuery?.message?.text || '';
        if (origText && typeof ctx.editMessageText === 'function') {
          const updated = sliceUtf16Safe(`${origText}${statusLine}`, 4096);
          await ctx.editMessageText(updated, { reply_markup: { inline_keyboard: [] } }).catch(async () => {
            await ctx.editMessageReplyMarkup?.({ inline_keyboard: [] })?.catch?.(() => {});
          });
        } else {
          await ctx.editMessageReplyMarkup?.({ inline_keyboard: [] })?.catch?.(() => {});
        }
      } catch (err) {
        const code = err?.code || '';
        const rawMsg = redactSecrets(err?.message || '').trim();
        const keepButtons = code === 'UNAUTHORIZED' || code === 'BUSY'
          || (!code && /права администратора|ADMIN_IDS|занят|обрабатывается/i.test(rawMsg));
        const stripButtons = code === 'NOT_FOUND' || code === 'EDITED' || code === 'EXPIRED'
          || (!code && /истёк|изменено|удалено|другому чату/i.test(rawMsg));
        let errText;
        if (code === 'UNAUTHORIZED') errText = rawMsg || 'Недостаточно прав администратора для подтверждения.';
        else if (code === 'BUSY') errText = rawMsg || 'Запрос уже обрабатывается, подождите.';
        else if (code === 'NOT_FOUND' || code === 'EXPIRED') errText = rawMsg || 'Запрос истёк или уже обработан.';
        else if (code === 'EDITED') errText = rawMsg || 'Исходное сообщение изменено; требуется новая проверка.';
        else if (rawMsg && !/https?:|token|Bearer|ETELEGRAM/i.test(rawMsg)) errText = rawMsg;
        else errText = 'Нет прав, запрос истёк или действие недоступно';
        await safeAnswer({ text: errText, show_alert: true });
        if (stripButtons && !keepButtons) {
          await ctx.editMessageReplyMarkup?.({ inline_keyboard: [] })?.catch?.(() => {});
        }
      }
    });
    this.bot.on(['message', 'edited_message'], async (ctx) => {
      const raw = ctx.message || ctx.editedMessage;
      if (!raw || !raw.from || !raw.chat) return;
      const isGroupAnonymousBot = raw.from.id === 1087968824 && raw.sender_chat?.id === raw.chat?.id;
      const isChannelSenderBot = raw.from.id === 136817688 && raw.sender_chat?.type === 'channel';
      if (raw.from.is_bot && !isGroupAnonymousBot && !isChannelSenderBot) return;
      const gate = this._resolveAccessGate(raw.chat, raw.from, raw.sender_chat);
      if (!gate.allowed) return;
      const { effectiveOwners, isPrivate, isPrivateStaff } = gate;
      if (!this.isUniversal && raw.chat?.title) this.reports?.rememberChatTitle?.(raw.chat.id, raw.chat.title);
      const message = normalizeMessage(raw);
      message.revision = ++this.sequence;
      if (raw.edit_date) {
        const activeEntry = this.activeReviews.get(`${message.chatId}:${message.messageId}`);
        if (activeEntry?.abortController && !activeEntry.abortController.signal.aborted) {
          activeEntry.abortController.abort();
        }
      }
      if (this.isUniversal && raw.sender_chat && (message.forwarded || message.isAutomaticForward)) return;
      const rawTrustedChat = Boolean(
        !message.isAutomaticForward
        && Number.isSafeInteger(message.senderChatId)
        && message.senderChatId < 0
        && this.config.adminSenderChatIds?.has(message.senderChatId),
      );
      const isTrustedAdminChat = rawTrustedChat
        ? await this._verifyTrustedSenderChat(message.chatId, message.senderChatId, message.isAutomaticForward)
        : false;
      message.isTrustedAdminChat = isTrustedAdminChat;
      message.isOwner = !message.anonymous && effectiveOwners.has(message.userId);
      const needsAdminCheck = !message.isOwner && !isTrustedAdminChat && !message.anonymous && Boolean(this.config.adminIds?.has(message.userId));
      message.isAdmin = message.isOwner || isTrustedAdminChat
        || (needsAdminCheck ? await this._verifyChatAdmin(message.chatId, message.userId, false) : false);
      message.hasSandbox = message.isAdmin || !message.isAutomaticForward;
      message.accessLevel = message.isOwner ? 1 : message.isAdmin ? 2 : 3;
      if (!this.isUniversal && isPrivateStaff && !raw.edit_date && !message.forwarded) {
        message.justSubscribedDm = Boolean(this.reports?.registerAdminDmInteraction?.(message.userId));
      }
      const isPlainTextInput = Boolean(raw.text) && !message.media && !message.forwarded && !raw.edit_date;
      // Level 1/2 pending follow-up comment for a saved error report.
      const commentLockKey = `comment:${message.chatId}:${message.threadId}:${message.userId}`;
      if (!this.isUniversal && message.isAdmin && isPlainTextInput && !message.text.startsWith('/')
        && !this.pendingConsuming.has(commentLockKey)
        && this.reports?.hasPendingComment?.(message.chatId, message.userId, message.threadId)) {
        this.pendingConsuming.add(commentLockKey);
        this.launch(async () => {
          try {
            const res = this.reports.consumePendingComment(message.chatId, message.userId, message.text, message.threadId);
            if (res) {
              if (Number.isSafeInteger(res.promptMessageId)) {
                await this._deleteUiMessageNow(message.chatId, res.promptMessageId);
              }
              await sendText(this.bot.api, message.chatId, `✅ Комментарий добавлен в ${res.filename}`, { threadId: message.threadId, replyTo: message.messageId });
            }
          } catch (error) {
            await sendText(this.bot.api, message.chatId, `Ошибка: ${redactSecrets(error?.message || 'не удалось сохранить комментарий')}`, { threadId: message.threadId, replyTo: message.messageId });
          } finally {
            this.pendingConsuming.delete(commentLockKey);
          }
        });
        return;
      }
      // Level 1 (Owner) pending input for /models & /context inline editor.
      const inputLockKey = `input:${message.chatId}:${message.threadId || 0}:${message.userId}`;
      const trackedInput = this.pendingInputThreads.get(`${message.chatId}:${message.userId}`);
      const matchesInputThread = !trackedInput || trackedInput.threadId === (message.threadId || 0);
      if (message.isOwner && isPlainTextInput && !message.text.startsWith('/')
        && matchesInputThread
        && !this.pendingConsuming.has(inputLockKey)
        && this.modelManager?.hasPendingInput?.(message.chatId, message.userId, message.threadId)) {
        const sensitivePending = Boolean(this.modelManager?.isPendingSensitive?.(message.chatId, message.userId, message.threadId));
        this.pendingConsuming.add(inputLockKey);
        this.launch(async () => {
          let res = null;
          try {
            const hooks = { ...this._sessionHooks(message.chatId, message.threadId), chatType: message.chatType, threadId: message.threadId };
            res = await this.modelManager.consumePendingInput(message.chatId, message.userId, message.text, hooks);
            this.pendingInputThreads.delete(`${message.chatId}:${message.userId}`);
            if (Number.isSafeInteger(res?.promptMessageId)) {
              await this._deleteUiMessageNow(message.chatId, res.promptMessageId);
            }
            if (res?.view) {
              const sent = await this.bot.api.sendMessage(message.chatId, `${res.summary}\n\n${res.view.text}`, {
                ...(message.threadId ? { message_thread_id: message.threadId } : {}),
                reply_markup: res.view.reply_markup,
              });
              if (Number.isSafeInteger(sent?.message_id)) {
                this._scheduleUiAutoDelete(message.chatId, sent.message_id, {
                  userId: message.userId,
                  isPrivate: message.chatType === 'private',
                });
              }
            }
          } catch (error) {
            const safeErr = redactSecrets(error?.message || 'Ошибка ввода');
            const errSent = await sendText(this.bot.api, message.chatId, `Ошибка: ${safeErr}`, { threadId: message.threadId });
            for (const item of errSent || []) {
              if (Number.isSafeInteger(item?.message_id)) {
                this._scheduleUiAutoDelete(message.chatId, item.message_id, {
                  clearPending: false,
                  isPrivate: message.chatType === 'private',
                });
              }
            }
            const promptMsgId = trackedInput?.promptMessageId;
            if (Number.isSafeInteger(promptMsgId) && this.modelManager?.hasPendingInput?.(message.chatId, message.userId, message.threadId)) {
              this._scheduleUiAutoDelete(message.chatId, promptMsgId, {
                userId: message.userId,
                isPrivate: message.chatType === 'private',
                minDelayMs: 300000,
              });
            }
          } finally {
            this.pendingConsuming.delete(inputLockKey);
            if (sensitivePending || res?.sensitive) {
              try {
                await this.bot.api.deleteMessage(message.chatId, message.messageId);
              } catch {
                await sendText(
                  this.bot.api,
                  message.chatId,
                  '⚠ Не удалось автоматически удалить сообщение с секретными данными — пожалуйста, удалите его вручную!',
                  { threadId: message.threadId },
                ).catch(() => {});
              }
            }
          }
        });
        return;
      }
      if (!this.isUniversal && !isPrivate && !message.anonymous && Number.isSafeInteger(message.userId) && message.userId > 0) {
        try {
          this.database?.recordUserActivity?.(message.chatId, {
            userId: message.userId, username: message.username, name: message.name,
            timestamp: message.timestamp, isEdit: Boolean(raw.edit_date),
          });
          const replyRaw = effectiveReply(raw);
          const replied = replyRaw?.from;
          if (replied && !replied.is_bot && !replyRaw?.sender_chat && Number.isSafeInteger(replied.id) && replied.id > 0) {
            this.database?.recordUserActivity?.(message.chatId, {
              userId: replied.id,
              username: replied.username,
              name: [replied.first_name, replied.last_name].filter(Boolean).join(' '),
              timestamp: (replyRaw.date || raw.date) * 1000,
              isEdit: true,
            });
          }
        } catch { /* Never block message processing on stats write failure */ }
      }
      const botId = this.bot.botInfo?.id;
      message.mentionedUserIds = [...new Set([...message.mentionedUserIds, ...message.mentionedUsernames
        .map((username) => this.context.resolveUsername(message.chatId, username) ?? (!this.isUniversal ? this.database?.findUserByUsername?.(message.chatId, username) : undefined))
        .filter((id) => Number.isSafeInteger(id) && id !== botId)])];
      const existingRecord = raw.edit_date ? this.context.getMessage(message.chatId, message.messageId) : null;
      let preservedOcr = false;
      if (
        !this.isUniversal
        && raw.edit_date
        && existingRecord?.media?.ocrText !== undefined
        && message.media?.fileUniqueId
        && existingRecord.media.fileUniqueId === message.media.fileUniqueId
      ) {
        message.media = {
          ...message.media,
          ocrText: existingRecord.media.ocrText,
          ocrConfidence: existingRecord.media.ocrConfidence,
        };
        preservedOcr = true;
      }
      const previousPending = this.cancelTriggerContext(message);
      const messageKey = `${message.chatId}:${message.messageId}`;
      const previousActiveEntry = this.activeReviews.get(messageKey);
      const previousActive = previousActiveEntry?.run || null;
      const previousFollowUp = this.followUps.get(messageKey) || null;
      if (raw.edit_date && previousActiveEntry?.abortController && !previousActiveEntry.abortController.signal.aborted) {
        previousActiveEntry.abortController.abort();
      }
      const command = commandOf(raw, this.bot.botInfo);
      this.context.add(message);
      if (this.isUniversal && command && UNIVERSAL_IGNORED_COMMANDS.includes(command.name)) {
        return;
      }
      const knownCommand = command && (this.isUniversal ? UNIVERSAL_KNOWN_COMMANDS : MODERATOR_KNOWN_COMMANDS).includes(command.name);
      const staffOnlyCommand = command && (this.isUniversal ? UNIVERSAL_STAFF_COMMANDS : MODERATOR_STAFF_COMMANDS).includes(command.name);
      if (knownCommand && !raw.edit_date) {
        const canRunCommand = command.name === 'cancel'
          || this.cooldown.take(`command:${message.chatId}:${message.userId}`, 1500);
        if (this.tasks.size < 50 && canRunCommand) {
          this.launch(() => this.command(ctx, raw, message, command));
        }
        if ((staffOnlyCommand && message.isAdmin) || (command.name === 'cancel' && (!command.args.trim() || message.isAdmin))) {
          return;
        }
      }
      if (isPrivate) {
        if (knownCommand || raw.edit_date || message.forwarded) return;
        const allowedReportChatIds = !this.isUniversal && isPrivateStaff && !message.isOwner
          ? await this._getAdminChatsForUser(message.userId, false)
          : null;
        const dmRun = {
          message,
          decision: { shouldInvoke: false, urgent: false },
          explicit: true,
          isAdmin: Boolean(isPrivateStaff && message.isAdmin),
          isOwner: Boolean(isPrivateStaff && message.isOwner),
          ...(allowedReportChatIds ? { allowedReportChatIds } : {}),
          hasSandbox: true,
          replacesActive: false,
          isCurrent: () => this.context.isCurrent(message),
        };
        const dmHasImages = hasImageAttachment(raw) || hasImageAttachment(effectiveReply(raw));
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
      const priorDecision = !this.isUniversal
        ? mergePriorDecisions([previousPending?.decision, previousFollowUp?.decision, previousActive?.decision])
        : null;
      const decision = (!this.isUniversal && this.detector)
        ? preservePendingReview(priorDecision, this.detector.observe(message), message.messageId, message.timestamp)
        : { shouldInvoke: false, urgent: false };
      if (!this.isUniversal && raw.edit_date && !decision.shouldInvoke && previousFollowUp) {
        this.followUps.delete(messageKey);
      }
      if (!this.isUniversal) {
        this.reports?.recordRuntimeEvent?.({
          type: 'detector_observe',
          chatId: message.chatId,
          threadId: message.threadId,
          messageId: message.messageId,
          userId: message.userId,
          username: message.username,
          summary: `explicit=${explicit && !knownCommand} invoke=${Boolean(decision.shouldInvoke)} urgent=${Boolean(decision.urgent)} det=${decision.deterministicAction?.reason || 'none'} reasons=[${(decision.reasons || []).join(',')}] userScore=${decision.userScore ?? 0} chatScore=${decision.chatScore ?? 0}`,
        });
      }
      const run = { message, decision, explicit: explicit && !knownCommand, isAdmin: message.isAdmin, isOwner: message.isOwner,
        hasSandbox: message.hasSandbox, replacesActive: Boolean(previousActive), isCurrent: () => this.context.isCurrent(message) };
      if (!this.isUniversal && decision.deterministicAction) {
        const evidence = decision.deterministicAction.evidenceMessageIds.map((id) => this.context.getMessage(message.chatId, id));
        run.isEvidenceCurrent = () => evidence.length > 0 && evidence.every((row) => row && this.context.isCurrent(row));
      }
      if (!this.isUniversal) {
        this.observeTriggerContext(message);
      }
      const hasDeterministicAction = !this.isUniversal && Boolean(decision.deterministicAction);
      const hasLinks = message.urls.length > 0 || /https?:\/\/|(?:^|\s)(?:www\.|t\.me\/)/iu.test(message.text);
      if (!this.isUniversal && !message.isOwner && this.linkSafety && hasLinks
        && this.linkPending < this.config.LINK_CHECK_MAX_QUEUE && this.tasks.size < 50) {
        this.linkPending++;
        this.launch(async () => {
          try { await this.checkLinks(message); }
          catch { this.logger.warn({ chatId: message.chatId, messageId: message.messageId }, 'Link reputation check unavailable; no sanction inferred'); }
          finally { this.linkPending--; }
        });
      }
      const explicitRequest = explicit && !knownCommand;
      const image = raw.photo || (raw.document?.mime_type?.startsWith('image/') && !isSvgMime(raw.document.mime_type));
      const hasVisionTarget = hasImageAttachment(raw) || hasImageAttachment(effectiveReply(raw));
      const ocrActorKey = Number.isSafeInteger(message.senderChatId) && !message.isAutomaticForward ? message.senderChatId : message.userId;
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
      } else if (!this.isUniversal && !message.isOwner && !preservedOcr && image && this.config.OCR_ENABLED && this.ocrPending < this.config.OCR_MAX_QUEUE
          && this._takeOcrQuota(message.chatId, ocrActorKey)) {
        this.ocrPending++;
        // Automation-only OCR: text urgency must not wait behind OCR. The image may provide a second independent decision.
        const textUrgent = decision.urgent && decision.shouldInvoke;
        const dispatched = textUrgent || hasDeterministicAction;
        const initialRules = new Set((decision.marks || []).map((m) => m.rule));
        if (dispatched) this.launch(() => this.invoke({ ...run, message: structuredClone(message), decision: structuredClone(decision) }));
        this.launch(async () => {
          let ocrEnriched = false;
          try {
            const buffer = await downloadImage(this.bot.api, this._botToken(), raw, this.config.OCR_MAX_BYTES);
            if (buffer) {
              const ocr = await this.worker.ocr(buffer);
              if (!this.context.isCurrent(message)) return;
              message.media = { ...message.media, ocrText: ocr.text, ocrConfidence: ocr.confidence };
              this.context.add(message);
              const enriched = this.detector.observe(message);
              run.decision = dispatched ? enriched : preservePendingReview(decision, enriched, message.messageId, message.timestamp);
              ocrEnriched = true;
              // Defer vision transcode until moderation review will actually invoke the LLM.
              if (run.decision.shouldInvoke || (run.decision.deterministicAction && !this.config.ALGORITHMIC_MUTE_ENABLED)) {
                const visionImg = await this._prepareVisionImage(buffer, raw.document?.mime_type || 'image/jpeg').catch(() => null);
                if (visionImg) run.images = [visionImg];
              }
            }
          } catch {
            this.logger.warn({ chatId: message.chatId, messageId: message.messageId }, 'OCR unavailable; image not considered safe or classified');
          } finally { this.ocrPending--; }
          if (!dispatched) {
            if (run.decision.shouldInvoke || run.decision.deterministicAction) await this.invoke(run);
          } else if (ocrEnriched) {
            const hasNewRule = (run.decision.marks || []).some((m) => !initialRules.has(m.rule));
            const shouldReinvoke = (
              ((run.decision.urgent || run.decision.deterministicAction) && (run.decision.shouldInvoke || run.decision.deterministicAction))
              || (run.decision.shouldInvoke && hasNewRule)
            );
            if (shouldReinvoke) await this.invoke({ ...run, explicit: false });
          }
        });
      } else if (run.explicit || (!this.isUniversal && (run.decision.shouldInvoke || run.decision.deterministicAction))) {
        this.launch(() => this.invoke(run));
      }
    });
  }

  async _collectVisionImages(raw, chatId, messageId) {
    const maxBytes = this.config.OCR_MAX_BYTES || 6000000;
    const sources = [];
    const replyRaw = effectiveReply(raw);
    if (hasImageAttachment(replyRaw)) sources.push(replyRaw);
    if (hasImageAttachment(raw)) sources.push(raw);
    const results = await Promise.all(
      sources.slice(0, 2).map(async (src) => {
        try {
          const buffer = await downloadImage(this.bot.api, this._botToken(), src, maxBytes);
          if (!buffer) return null;
          const hint = src.document?.mime_type || (src.sticker ? 'image/webp' : 'image/jpeg');
          return await this._prepareVisionImage(buffer, hint);
        } catch {
          this.logger.warn({ chatId, messageId }, 'Image download for vision unavailable');
          return null;
        }
      }),
    );
    return results.filter(Boolean);
  }

  async invoke(run) {
    const c = this.config;
    if (!this.context.isCurrent(run.message)) return;
    if (!this.isUniversal && run.decision.deterministicAction) {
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
    if (!run.explicit && (this.isUniversal || !run.decision.shouldInvoke)) return;
    // Security C1: if an L3 explicit message also triggered moderation (decision.shouldInvoke),
    // dispatch the moderation review as an isolated non-explicit moderation run (explicit: false)
    // instead of arming moderation tools inside the L3 conversational/sandbox turn.
    if (!this.isUniversal && run.explicit && !run.isAdmin && !run.isOwner && run.decision?.shouldInvoke) {
      run = { ...run, explicit: false };
    }
    const chatTemperature = this.isUniversal
      ? null
      : (run.chatTemperature
        || run.decision?.chatTemperature
        || this.detector?.getChatTemperature?.(run.message.chatId, null, {
          userId: run.message.userId,
          targetUserId: Number.isSafeInteger(run.message.replyToUserId) ? run.message.replyToUserId : null,
        })
        || null);
    run.chatTemperature = chatTemperature;
    const chatKey = `${run.message.chatId}:${run.message.threadId || 0}`;
    const messageKey = `${run.message.chatId}:${run.message.messageId}`;
    const primaryBusy = this.queue.isActive(chatKey);
    const fastTrack = !this.isUniversal && this.emergencySwarm
      ? this.emergencySwarm.shouldFastTrack(run, { primaryBusy, chatTemperature })
      : false;
    const isCriticalChat = chatTemperature?.level === 'critical' || (chatTemperature?.score ?? 0) >= 75;
    const isPileOnCrisis = (chatTemperature?.target?.attackers ?? 0) >= 2 && (chatTemperature?.target?.score ?? 0) >= 75;
    const hasDeterministicCandidate = Boolean(run.decision.deterministicCandidate);
    if (!this.isUniversal && !run.explicit && !run.decision.urgent && !fastTrack && !isCriticalChat && !isPileOnCrisis && !hasDeterministicCandidate && !run.contextReady && c.TRIGGER_CONTEXT_AFTER > 0) {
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
    const canReplaceQueued = run.explicit && !run.decision.urgent && this.queue.hasQueuedExplicit(chatKey, senderActorKey);
    if (run.explicit && !run.decision.urgent && !canReplaceQueued && !this.cooldown.take(`request:${run.message.chatId}:${senderActorKey}`, explicitCooldownMs)) {
      if (!this.isUniversal) {
        this.reports?.recordRuntimeEvent?.({
          type: 'explicit_cooldown',
          chatId: run.message.chatId,
          messageId: run.message.messageId,
          userId: run.message.userId,
          summary: `Explicit request skipped by cooldown (${explicitCooldownMs}ms)`,
        });
      }
      this.logger.info?.({ chatId: run.message.chatId, messageId: run.message.messageId, userId: run.message.userId, cooldownMs: explicitCooldownMs }, 'Explicit request skipped by cooldown');
      return;
    }

    // Parallel Emergency Tali Swarm: activate immediately without waiting behind
    // a busy primary Tali when urgent threats/doxxing or hot crisis incidents occur.
    const messageCurrentlyActive = this.activeReviews.has(messageKey) || Boolean(this.emergencySwarm?.isMessageActive(messageKey));
    if (fastTrack) {
      if (run.decision.shouldInvoke && messageCurrentlyActive) {
        this._mergeFollowUp(messageKey, run);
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
        this.cancelTriggerContext(run.message);
        this.queue.cancelByMessageId(run.message.chatId, run.message.threadId || 0, run.message.messageId);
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

    if (run.decision.shouldInvoke && (this.activeReviews.has(messageKey) || Boolean(this.emergencySwarm?.isMessageActive(messageKey)))) {
      this._mergeFollowUp(messageKey, run);
      return;
    }
    const queuedRun = fastTrack ? { ...run, explicit: false } : run;
    const enq = this.queue.enqueue(chatKey, {
      userId: senderActorKey,
      messageId: queuedRun.message.messageId,
      urgent: Boolean(queuedRun.decision.urgent || fastTrack),
      explicit: Boolean(queuedRun.explicit),
      isFollowUp: false,
      payload: queuedRun,
    });
    this.running = this.queue.runningCount();
    if (enq.status === 'run_now') {
      this.reactTriggered(queuedRun.message, '😘');
      await this._executeRun(chatKey, queuedRun);
      return;
    }
    if (enq.status === 'queued') {
      if (!this.isUniversal && enq.evicted && (!enq.evicted.explicit || enq.evicted.payload?.decision?.shouldInvoke) && enq.evicted.payload) {
        await this.moderation?.ping?.(enq.evicted.payload, 'review')?.catch?.(() => {});
      }
      if (queuedRun.explicit && !queuedRun.decision.urgent) {
        this.reactTriggered(queuedRun.message, '🫡');
      }
      this.logger.info?.({ chatId: queuedRun.message.chatId, messageId: queuedRun.message.messageId, userId: queuedRun.message.userId, position: enq.position }, 'Run queued');
      return;
    }
    if (enq.status === 'replaced') {
      if (!this.isUniversal && enq.replaced?.payload?.decision?.shouldInvoke) {
        await this.moderation?.ping?.(enq.replaced.payload, 'review')?.catch?.(() => {});
      }
      if (queuedRun.explicit && !queuedRun.decision.urgent) {
        this.reactTriggered(queuedRun.message, '🫡');
      }
      this.logger.info?.({ chatId: queuedRun.message.chatId, messageId: queuedRun.message.messageId, userId: queuedRun.message.userId, position: enq.position }, 'Queued run replaced');
      return;
    }
    if (!this.isUniversal && (!queuedRun.explicit || queuedRun.decision.urgent || queuedRun.decision.shouldInvoke)) {
      await this.moderation?.ping?.(queuedRun, 'review')?.catch?.(() => {});
    } else if (queuedRun.explicit && !queuedRun.decision.urgent) {
      this.logger.warn({ chatId: queuedRun.message.chatId, messageId: queuedRun.message.messageId, userId: queuedRun.message.userId, reason: enq.reason }, 'Explicit request dropped: chat queue full or overloaded');
    }
  }

  async _executeEmergencyRun(chatKey, run) {
    const messageKey = `${run.message.chatId}:${run.message.messageId}`;
    const startedAt = Date.now();
    const abortController = new AbortController();
    const activeEntry = { run, abortController };
    try {
      if (this.stopping || !this.context.isCurrent(run.message)) return;
      this.activeReviews.set(messageKey, activeEntry);
      run.signal = abortController.signal;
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
      if (abortController.signal.aborted && (this.stopping || !this.context.isCurrent(run.message))) {
        this.logger.info?.({ chatId: run.message.chatId, messageId: run.message.messageId, workerId: run.emergencyWorkerId }, 'Stale emergency run aborted');
        return;
      }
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
      if (this.activeReviews.get(messageKey) === activeEntry) this.activeReviews.delete(messageKey);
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
    const abortController = new AbortController();
    const activeEntry = { run, abortController };
    let stream = null;
    try {
      if (this.stopping || !this.context.isCurrent(run.message)) return;
      this.reactTriggered(run.message, '😘');
      this.activeReviews.set(messageKey, activeEntry);
      run.signal = abortController.signal;
      if (!this.isUniversal && this.emergencySwarm) {
        if (!run.onEmergencyAction) {
          run.onEmergencyAction = (action) => this.emergencySwarm.recordAction(run.message.chatId, action);
        }
        if (!run.emergencySwarm) {
          const swarmState = this.emergencySwarm.getChatState(chatKey, run.message.chatId, { primaryBusy: true });
          if (swarmState.activeEmergencyWorkers > 0 || swarmState.recentEmergencyActions.length > 0) {
            run.emergencySwarm = swarmState;
          }
        }
      }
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
      const agentRun = stream ? { ...run, signal: abortController.signal, onProgress: (ev) => stream.onProgress(ev) } : run;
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
        let published = false;
        try {
          published = await stream.finalize(finalText);
        } catch (deliveryErr) {
          this.logger.error({
            chatId: run.message.chatId,
            messageId: run.message.messageId,
            err: redactSecrets(deliveryErr?.description || deliveryErr?.message || String(deliveryErr)).slice(0, 300),
          }, 'Failed to deliver finalized Telegram response');
          await stream.abort().catch(() => {});
          return;
        }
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
        const allowClapback = Boolean(agentRun.motherInsultMuted || run.motherInsultMuted) && !run.decision.urgent;
        if (output && allowClapback && !run.decision.urgent && this.context.isCurrent(run.message)) {
          await sendText(this.bot.api, run.message.chatId, output.slice(0, 300), { threadId: run.message.threadId, replyTo: run.message.messageId }).catch((deliveryErr) => {
            this.logger.warn({
              chatId: run.message.chatId,
              messageId: run.message.messageId,
              err: redactSecrets(deliveryErr?.description || deliveryErr?.message || String(deliveryErr)).slice(0, 200),
            }, 'Failed to deliver moderation clapback');
          });
        }
      }
    } catch (error) {
      await stream?.abort();
      if (abortController.signal.aborted && (this.stopping || !this.context.isCurrent(run.message))) {
        this.logger.info?.({ chatId: run.message.chatId, messageId: run.message.messageId }, 'Stale run aborted');
        return;
      }
      const errMsg = redactSecrets(error?.description || error?.message || String(error)).slice(0, 300);
      this.logger.error({
        chatId: run.message.chatId,
        messageId: run.message.messageId,
        err: errMsg,
        ...(error?.stopReason ? { stopReason: error.stopReason } : {}),
      }, 'Agent request failed; credentials and payload omitted');
      if (!this.isUniversal && (!run.explicit || run.decision.urgent || run.decision.shouldInvoke)) {
        await this.moderation?.ping?.(run, 'review')?.catch?.(() => {});
      }
      if (run.explicit) {
        const notice = error?.isContentFilter
          ? 'Запрос отклонён фильтром контента провайдера (content_filter). Попробуйте переформулировать или сменить модель.'
          : 'Модель сейчас недоступна или превышен лимит. Попробуйте позже.';
        await sendText(this.bot.api, run.message.chatId, notice, {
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
      if (this.activeReviews.get(messageKey) === activeEntry) this.activeReviews.delete(messageKey);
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

  roleInfo(userId, { senderChatId = null, isTrustedAdminChat = false, isAdmin = undefined } = {}) {
    const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
    const isChatL2 = isTrustedAdminChat
      || (isAdmin === undefined && Number.isSafeInteger(senderChatId) && senderChatId < 0 && this.config.adminSenderChatIds?.has(senderChatId))
      || (!senderChatId && (isAdmin !== undefined ? Boolean(isAdmin) : this.config.adminIds.has(userId)));
    if (this.isUniversal) {
      if (!senderChatId && effectiveOwners.has(userId)) {
        return {
          level: 1,
          title: 'Уровень 1 — Полный контроль (Владелец)',
          rights: 'полный доступ (общение с Тали, просмотр изображений, веб-поиск, заметки БД чтение и запись, песочница + файлы, редактирование Тали /models /context)',
        };
      }
      if (isChatL2) {
        return {
          level: 2,
          title: 'Уровень 2 — Администратор + Песочница',
          rights: 'общение с Тали, просмотр изображений, веб-поиск, заметки БД (чтение и запись), песочница + файлы, /status',
        };
      }
      return {
        level: 3,
        title: 'Уровень 3 — Участник + Песочница',
        rights: 'общение с Тали, просмотр изображений, веб-поиск, поиск и чтение заметок БД, песочница (bash/файлы/send_file), /status, /help',
      };
    }
    if (!senderChatId && effectiveOwners.has(userId)) {
      return {
        level: 1,
        title: 'Уровень 1 — Полный контроль (Владелец)',
        rights: 'полный доступ (модерация через Тали, песочница + файлы, редактирование Тали /models /context /db и управление доступом ID, иммунитет от детектора и санкций)',
      };
    }
    if (isChatL2) {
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
    const role = this.roleInfo(userId, {
      senderChatId: fallback.senderChatId ?? null,
      isTrustedAdminChat: Boolean(fallback.isTrustedAdminChat),
      ...(fallback.isAdmin !== undefined ? { isAdmin: fallback.isAdmin } : {}),
    });
    const displayId = fallback.senderChatId ?? userId;
    if (this.isUniversal) {
      const name = fallback.senderChatId ? (fallback.name || `Чат/канал ${displayId}`) : (fallback.name || `Пользователь ${userId}`);
      const uname = fallback.username;
      const header = uname ? `${name} (@${uname}, ID: ${displayId})` : `${name} (ID: ${displayId})`;
      return [
        `Профиль: ${header}`,
        `Роль: ${role.title}`,
        `Права: ${role.rights}`,
        'Режим: универсальный (без модерации)',
      ].join('\n');
    }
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
        lines.push(`  • [${formatDateRu(s.created_at)}] ${formatActionRu(s.action)}${dur}: ${s.reason}`);
      }
    }
    return lines.join('\n');
  }

  async command(ctx, raw, message, { name, args }) {
    if (this.isUniversal && UNIVERSAL_IGNORED_COMMANDS.includes(name)) {
      return;
    }
    const reply = (text) => sendText(this.bot.api, message.chatId, text, { threadId: message.threadId, replyTo: message.messageId });
    const isPrivate = message.chatType === 'private';
    if (name === 'id') return reply(`ID чата: ${message.chatId}`);
    if (name === 'cancel') {
      const clearedComment = Boolean(
        !this.isUniversal && (
          this.reports?.clearPendingComment?.(message.chatId, message.userId, message.threadId)
          || this.reports?.clearPendingComment?.(message.chatId, message.userId, null)
        ),
      );
      const clearedInput = Boolean(this.modelManager?.clearPendingInput?.(message.chatId, message.userId));
      this.pendingInputThreads.delete(`${message.chatId}:${message.userId}`);
      return reply((clearedComment || clearedInput) ? 'Текущий ввод отменён.' : 'Нет активного ввода для отмены.');
    }
    if (['start', 'help'].includes(name)) {
      const uname = this.bot.botInfo?.username ? `@${this.bot.botInfo.username}` : '@username';
      if (this.isUniversal) {
        const dmHint = isPrivate
          ? '\n\nВ ЛС вы можете общаться с Тали напрямую.'
          : '';
        return reply([
          `Как позвать Тали: напишите «Тали, ...», «Tali, ...», упомяните ${uname} или ответьте на её сообщение.`,
          '',
          'Команды:',
          '/help — эта справка',
          '/ai — задать вопрос; /id — ID чата',
          '🫡 — в очереди, 😘 — взяла в работу.',
          '/status — ваш профиль, права и статистика сессии',
          '/cancel — отменить ожидаемый ввод настройки',
          '',
          'Возможности: общение, веб-поиск и чтение сайтов, просмотр изображений по явному запросу, песочница с отправкой файлов, поиск и чтение заметок из базы чата и общей универсальной базы (добавление и изменение заметок — для администраторов L1/L2).',
          `Уровень 1 (Владелец): /models — модели, effort (уровни модели), пинг и доступ ID; /whitelist — белый список групп и ЛС; /context — контекст и автокомпакт.${dmHint}`,
        ].join('\n'));
      }
      const dmHint = isPrivate && message.isAdmin
        ? '\n\nВ ЛС вы можете общаться с Тали напрямую, запросить полный отчёт по действиям («Тали, дай полный отчёт за сегодня»), открыть /reports или зафиксировать ошибку через /err.'
        : isPrivate
          ? '\n\nВ ЛС вы можете общаться с Тали напрямую.'
          : '';
      const subHint = name === 'start' && isPrivate && message.isAdmin && message.justSubscribedDm
        ? '\n\n🔔 Вы автоматически подписаны на отчёты о действиях бота в ЛС (отключить можно в /reports).'
        : '';
      return reply([
        `Как позвать Тали: напишите «Тали, ...», «Tali, ...», упомяните ${uname} или ответьте на её сообщение.`,
        '',
        'Команды:',
        '/help — эта справка',
        '/report — позвать администраторов (лучше ответом на нарушение)',
        '/status — ваш профиль, права, активные варны (лимит 3/3 -> автомут 24 ч) и статистика',
        '/cancel — отменить ожидаемый ввод комментария или настройки',
        '',
        'Администраторам (L1/L2):',
        '/reports — отчёты по действиям бота, выгрузка полного отчёта, подписка на ЛС-отчёты и режим дэшки',
        '/err [комментарий] — зафиксировать ошибку («не вышел вовремя» / «вышел не вовремя») и сохранить логи на сервере',
        '/errors — список и скачивание сохранённых логов ошибок',
        '/db on|off|status — включение и редактирование базы данных (SQL-заметки) через Тали',
        '/status [реплай/@user/ID] и приказы Тали обычным текстом («Тали, удали это / удали все сообщения / удали последние 20 сообщений / удали все сообщения @user», «Тали, замуть его на 2 часа / до 25 ноября», «дай варн», «размуть», «сними варны», «забань»).',
        `Уровень 1 (Владелец): /models — модели, effort (уровни модели), пинг и доступ ID; /whitelist — белый список групп и ЛС; /context — контекст и автокомпакт; /shadow on|off — режим дэшки (тест в бою).${dmHint}${subHint}`,
      ].join('\n'));
    }
    if (name === 'report' || name === 'ping') {
      if (isPrivate) return reply('Команда /report используется в групповых чатах. В ЛС используйте /reports или /err.');
      if (!this.cooldown.take(`ping:${message.chatId}:${message.userId}`, 60000)) {
        return reply('Жалоба уже недавно отправлена — подождите минуту перед повторным вызовом /report.');
      }
      const repliedMsg = effectiveReply(raw);
      const reportedId = repliedMsg?.message_id || message.messageId;
      const reportedUserId = repliedMsg && !repliedMsg.sender_chat && Number.isSafeInteger(repliedMsg.from?.id) && repliedMsg.from.id > 0
        ? repliedMsg.from.id
        : null;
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
      const allowedChatIds = isPrivate && !message.isOwner
        ? await this._getAdminChatsForUser(message.userId, false)
        : null;
      const view = this.reports.renderReportsMenu({
        userId: message.userId,
        isOwner: message.isOwner,
        isPrivate,
        chatId: message.chatId,
        allowedChatIds,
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
        targetMessageId: effectiveReply(raw)?.message_id || null,
        initialComment: args.trim(),
        userId: isPrivate ? message.userId : null,
      });
      return this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
    }
    if (name === 'errors') {
      if (!message.isAdmin) return reply('Список отчётов об ошибках доступен только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
      if (!this.reports) return reply('Модуль отчётов не инициализирован.');
      const allowedChatIds = isPrivate && !message.isOwner
        ? await this._getAdminChatsForUser(message.userId, false)
        : null;
      const view = this.reports.renderErrorList({
        chatId: isPrivate ? null : message.chatId,
        allowedChatIds,
        limit: 6,
        userId: isPrivate ? message.userId : null,
      });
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
        if (next) {
          const recipients = this.reports.getActiveDmRecipients?.() || [];
          const warn = recipients.length === 0
            ? '\n\n⚠ Внимание: ни один администратор пока не подписан на отчёты в ЛС! Напишите боту /start в ЛС, чтобы получать карточки дэшки.'
            : '';
          return reply(`🧪 Режим дэшки ВКЛЮЧЁН: бот не будет мутить/удалять автоматически в чатах, а пришлёт отчёт «что сделал бы» подписанным админам в ЛС.${warn}`);
        }
        return reply('🛡 Боевой режим ВКЛЮЧЁН: автомодерация работает в полную силу.');
      }
      return reply('Использование: /shadow on | off | status');
    }
    if (name === 'whitelist' || name === 'wl') {
      if (!message.isOwner) {
        return reply('Управление белыми списками (/whitelist) доступно только на уровне 1 — Владелец (OWNER_IDS).');
      }
      const rawArgs = args.trim();
      const tokens = rawArgs ? rawArgs.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean) : [];
      const sub = tokens[0]?.toLowerCase() || '';
      if (!sub || sub === 'list' || sub === 'status' || sub === 'menu') {
        if (this.modelManager?.renderWhitelistMenu) {
          const scope = { chatId: message.chatId, userId: message.userId };
          const view = this.modelManager.renderWhitelistMenu(0, scope);
          const sent = await this.bot.api.sendMessage(message.chatId, view.text, {
            ...(message.threadId ? { message_thread_id: message.threadId } : {}),
            reply_markup: view.reply_markup,
          });
          if (Number.isSafeInteger(sent?.message_id)) {
            this._scheduleUiAutoDelete(message.chatId, sent.message_id, { userId: message.userId, isPrivate });
          }
          return sent;
        }
        const groups = [...(this.config.allowedChats || [])].filter((id) => id < 0).sort((a, b) => a - b);
        const dmUsers = [...new Set([
          ...(this.config.allowedDmIds || []),
          ...[...(this.config.allowedChats || [])].filter((id) => id > 0),
        ])].sort((a, b) => a - b);
        return reply([
          '📋 Белый список:',
          `Группы: ${groups.length ? groups.join(', ') : 'нет'}`,
          `ЛС (+ L1/L2): ${dmUsers.length ? dmUsers.join(', ') : 'только L1/L2'}`,
        ].join('\n'));
      }
      const isAdd = ['add', 'allow', '+'].includes(sub);
      const isDel = ['del', 'delete', 'rm', 'remove', '-'].includes(sub);
      const usage = [
        'Использование:',
        '/whitelist — меню и текущий список',
        '/whitelist add <ID...> — добавить группу (< 0) или пользователя в ЛС (> 0)',
        '/whitelist del <ID...> — убрать ID из белого списка',
        'В группе можно написать «/whitelist add group» или ответить на сообщение пользователя «/whitelist add dm».',
      ].join('\n');
      if (!isAdd && !isDel) return reply(usage);
      if (!this.modelManager) return reply('Менеджер доступа не подключён.');

      let rest = tokens.slice(1);
      let kind = null;
      const first = rest[0]?.toLowerCase() || '';
      if (['group', 'groups', 'chat', 'chats', 'группа', 'чат', 'группу'].includes(first)) {
        kind = 'group';
        rest = rest.slice(1);
      } else if (['dm', 'user', 'users', 'private', 'лс', 'пользователь'].includes(first)) {
        kind = 'dm';
        rest = rest.slice(1);
      }

      let targetIds = [];
      if (!rest.length) {
        if (kind === 'group' && message.chatId < 0) {
          targetIds = [message.chatId];
        } else {
          const repliedMsg = effectiveReply(raw);
          const repliedUser = repliedMsg && !repliedMsg.sender_chat ? repliedMsg.from : null;
          if ((kind === 'dm' || kind === null) && repliedUser && !repliedUser.is_bot && Number.isSafeInteger(repliedUser.id) && repliedUser.id > 0) {
            kind = 'dm';
            targetIds = [repliedUser.id];
          }
        }
      } else if (rest.length === 1 && rest[0].toLowerCase() === 'this' && message.chatId < 0 && (kind === null || kind === 'group')) {
        kind = 'group';
        targetIds = [message.chatId];
      } else {
        if (rest.length > 20) return reply('Можно указать не более 20 ID за одну команду.');
        const parsed = [];
        for (const tok of rest) {
          if (!/^-?\d+$/.test(tok)) return reply(`Некорректный Telegram ID: ${tok}`);
          const id = Number(tok);
          if (!Number.isSafeInteger(id) || id === 0) return reply(`Некорректный Telegram ID: ${tok}`);
          parsed.push(id);
        }
        targetIds = [...new Set(parsed)];
      }

      if (!targetIds.length) return reply(usage);

      const lines = [];
      for (const id of targetIds) {
        const entryKind = kind || (id < 0 ? 'group' : 'dm');
        if (entryKind === 'group' && id >= 0) {
          return reply(`Для группы нужен отрицательный Chat ID (< 0), получено: ${id}`);
        }
        if (entryKind === 'dm' && id <= 0) {
          return reply(`Для ЛС нужен положительный User ID (> 0), получено: ${id}`);
        }
        try {
          if (isAdd) {
            const res = entryKind === 'group' ? this.modelManager.addWhitelistGroup(id) : this.modelManager.addWhitelistDm(id);
            const label = entryKind === 'group' ? `Группа ${id}` : `ЛС ${id}`;
            if (res.added) lines.push(`✅ ${label} добавлен(а) в белый список (для обеих Тали).`);
            else if (res.source === 'env') lines.push(`ℹ ${label} уже задан(а) в .env.`);
            else lines.push(`ℹ ${label} уже есть в белом списке.`);
          } else {
            const res = entryKind === 'group' ? this.modelManager.removeWhitelistGroup(id) : this.modelManager.removeWhitelistDm(id);
            const label = entryKind === 'group' ? `Группа ${id}` : `ЛС ${id}`;
            if (res.removed) lines.push(`🗑 ${label} убран(а) из белого списка.`);
            else lines.push(`ℹ ${label} не найден(а) в динамическом белом списке.`);
          }
        } catch (err) {
          lines.push(`⚠ ${id}: ${redactSecrets(err?.message || 'ошибка')}`);
        }
      }
      return reply(lines.join('\n'));
    }
    if (name === 'models') {
      if (!message.isOwner) return reply('Редактирование Тали доступно только на уровне 1 — Владелец (OWNER_IDS).');
      if (!this.modelManager) return reply('Менеджер моделей Pi не инициализирован.');
      const view = await this.modelManager.renderHome({ chatId: message.chatId, userId: message.userId });
      const sent = await this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
      if (Number.isSafeInteger(sent?.message_id)) {
        this._scheduleUiAutoDelete(message.chatId, sent.message_id, { userId: message.userId, isPrivate });
      }
      return sent;
    }
    if (name === 'context') {
      if (!message.isOwner) return reply('Настройки контекста доступны только на уровне 1 — Владелец (OWNER_IDS).');
      if (!this.modelManager || typeof this.modelManager.renderContextMenu !== 'function') {
        return reply('Меню контекста недоступно.');
      }
      const stats = this.agent?.getSessionStats?.(message.chatId, message.threadId) || null;
      const view = await this.modelManager.renderContextMenu(stats, { chatId: message.chatId, userId: message.userId });
      const sent = await this.bot.api.sendMessage(message.chatId, view.text, {
        ...(message.threadId ? { message_thread_id: message.threadId } : {}),
        reply_markup: view.reply_markup,
      });
      if (Number.isSafeInteger(sent?.message_id)) {
        this._scheduleUiAutoDelete(message.chatId, sent.message_id, { userId: message.userId, isPrivate });
      }
      return sent;
    }
    if (name === 'status') {
      let targetId = message.userId;
      let fallback = {
        name: message.name,
        username: message.username,
        isAdmin: message.isAdmin,
        ...(message.senderChatId ? { senderChatId: message.senderChatId, isTrustedAdminChat: message.isTrustedAdminChat } : {}),
      };
      const arg = args.trim();
      const repliedMsg = effectiveReply(raw);
      const repliedUser = repliedMsg && !repliedMsg.sender_chat ? repliedMsg.from : null;
      const wantsOther = Boolean(arg || (repliedUser && repliedUser.id !== message.userId));
      if (wantsOther) {
        if (!message.isAdmin) return reply('Просматривать статус других участников могут только администраторы (ADMIN_IDS) и владелец (OWNER_IDS). Вызовите /status без ответа, чтобы увидеть свой профиль.');
        if (arg) {
          if (/^\d+$/.test(arg)) {
            const parsedId = Number(arg);
            if (!Number.isSafeInteger(parsedId) || parsedId <= 0) {
              return reply('Некорректный ID пользователя. Укажите положительное целое число.');
            }
            targetId = parsedId;
            fallback = {};
          } else if (arg.startsWith('@')) {
            const uname = arg.slice(1).toLowerCase();
            if (!uname) return reply('Использование: /status (ответом на сообщение, @username или числовой ID).');
            const resolved = this.context.resolveUsername(message.chatId, uname) ?? (!this.isUniversal ? this.database?.findUserByUsername?.(message.chatId, uname) : undefined);
            if (!Number.isSafeInteger(resolved) || resolved <= 0) return reply(`Пользователь ${arg} не найден в истории чата.`);
            targetId = resolved;
            fallback = { username: uname };
          } else {
            return reply('Использование: /status (ответом на сообщение, @username или числовой ID).');
          }
        } else if (repliedUser && Number.isSafeInteger(repliedUser.id) && repliedUser.id > 0) {
          targetId = repliedUser.id;
          fallback = { name: [repliedUser.first_name, repliedUser.last_name].filter(Boolean).join(' '), username: repliedUser.username };
        } else {
          return reply('Не удалось определить пользователя из ответа.');
        }
        const effectiveOwners = this.config.ownerIds?.size ? this.config.ownerIds : this.config.adminIds;
        fallback.isAdmin = await this._verifyChatAdmin(message.chatId, targetId, effectiveOwners.has(targetId));
      }
      let out = this.formatUserStatus(message.chatId, targetId, fallback);
      if (!this.isUniversal && message.isAdmin && wantsOther) {
        const personTemp = this.detector?.getUserTemperature?.(message.chatId, targetId) || null;
        if (personTemp) {
          out += `\nНапряжение на участнике: ${personTemp.score}/100 (${formatTempLevelRu(personTemp.level)}; от него: ${personTemp.outgoingScore}, на него: ${personTemp.incomingScore}${personTemp.attackers ? `, атакующих: ${personTemp.attackers}` : ''}).`;
        }
      }
      if (message.isAdmin && !wantsOther) {
        const chatKey = `${message.chatId}:${message.threadId || 0}`;
        const activeInfo = this.modelManager?.getActive();
        const activeModel = activeInfo ? `${activeInfo.model.provider}/${activeInfo.model.id} (effort: ${activeInfo.thinkingLevel})` : (this.config.LLM_MODEL || this.config.LLM_PROVIDER);
        const queueDepth = this.queue.queueDepth(chatKey);
        const stats = this.agent?.getSessionStats?.(message.chatId, message.threadId) || null;
        const sessionPart = stats
          ? ` Сессия: ${stats.turns} ходов (~${stats.estimatedTokens}/${stats.maxContextTokens} ток, сжатий: ${stats.compactions}).`
          : '';
        const pingSummary = this.healthMonitor?.formatSummary?.() || '';
        const pingPart = pingSummary ? ` Провайдеры: ${pingSummary}.` : '';
        if (this.isUniversal) {
          let notesPart = '';
          if (this.notesDb && typeof this.notesDb.list === 'function') {
            try {
              const counts = this.notesDb.list({ chatId: message.chatId, scope: 'both', limit: 50 });
              notesPart = ` Заметки БД: чат ${counts.chatNotes?.length || 0}, общие ${counts.universalNotes?.length || 0}.`;
            } catch { /* ignore */ }
          }
          out += `\n\nБот: готов (универсальный режим). Задач: ${this.running}. Очередь: ${queueDepth}.${sessionPart}${notesPart} Модель: ${activeModel}.${pingPart}`;
        } else {
          const tracked = typeof this.database?.countTrackedUsers === 'function' ? this.database.countTrackedUsers(message.chatId) : 0;
          const sqlEnabled = typeof this.database?.enabled === 'function' ? this.database.enabled(message.chatId) : false;
          const temp = this.detector?.getChatTemperature?.(message.chatId, null, { userId: message.userId }) || null;
          const tempPart = temp ? ` Напряжение чата: ${temp.score}/100 (${formatTempLevelRu(temp.level)}, горячих участников: ${temp.hotUsers?.length || 0}).` : '';
          const emgInfo = this.modelManager?.getEmergencyActive?.();
          const emgModelTag = emgInfo ? ` (${emgInfo.model.provider}/${emgInfo.model.id}, ${emgInfo.thinkingLevel})` : '';
          const emgPart = ` Экстр. Тали: ${this.emergencySwarm.activeForChat(chatKey)}/${this.emergencySwarm.maxPerChat}${emgModelTag}.`;
          const shadowPart = this.reports
            ? ` Режим: ${this.reports.isShadowMode() ? '🧪 дэшка (тест)' : '🛡 боевой'}.`
            : '';
          out += `\n\nБот: готов.${shadowPart} Задач: ${this.running}. Очередь: ${queueDepth}.${emgPart}${tempPart}${sessionPart} Пользователей в базе: ${tracked}. SQL-заметки: ${sqlEnabled ? 'вкл' : 'выкл'}. OCR: ${this.config.OCR_ENABLED ? 'вкл' : 'выкл'}. Модель: ${activeModel}.${pingPart}`;
        }
      }
      return reply(out);
    }
    if (!message.isAdmin) return reply('Эта команда доступна только администраторам (ADMIN_IDS) и владельцу (OWNER_IDS).');
    try {
      if (name === 'marks') {
        const repliedMsg = effectiveReply(raw);
        const userId = (repliedMsg && !repliedMsg.sender_chat && Number.isSafeInteger(repliedMsg.from?.id) && repliedMsg.from.id > 0)
          ? repliedMsg.from.id
          : message.userId;
        return reply(JSON.stringify(this.detector.snapshot(message.chatId, userId), null, 2).slice(0, 10000));
      }
      if (name === 'db') {
        const mode = args.trim().toLowerCase();
        if (!['on', 'off', 'status'].includes(mode)) return reply('/db on|off|status');
        const actorId = message.isTrustedAdminChat ? message.senderChatId : message.userId;
        if (mode !== 'status') this.database.setEnabled(message.chatId, actorId, mode === 'on');
        return reply(`SQL-заметки: ${this.database.enabled(message.chatId) ? 'включены' : 'выключены'}. Профили и варны сохраняются постоянно.`);
      }
      return reply('Неизвестная команда. /help');
    } catch (error) {
      const cleanMsg = redactSecrets(error?.message || '').trim();
      const safe = error?.constructor === Error && cleanMsg && !/https?:|token|Bearer/i.test(error.message)
        ? cleanMsg
        : 'Действие не выполнено. Проверьте права бота и параметры команды.';
      return reply(safe);
    }
  }

  async stop() {
    this.stopping = true;
    for (const pending of this.pendingContext.values()) clearTimeout(pending.timer);
    this.pendingContext.clear();
    for (const ui of this.ephemeralUiMessages.values()) clearTimeout(ui.timer);
    this.ephemeralUiMessages.clear();
    for (const active of this.activeReviews.values()) {
      try { active?.abortController?.abort(); } catch { /* ignore */ }
    }
    this.queue.clear();
    this.emergencySwarm?.clear();
    this.running = this.queue.runningCount();
    await Promise.allSettled([...this.tasks]);
    this.activeReviews.clear();
    this.followUps.clear();
    this.reacted.clear();
    this.rateLimits.clear();
    this.uiVersions.clear();
    this.busyOps.clear();
    this.ocrWindows.clear();
    this.pendingConsuming.clear();
    this.pendingInputThreads.clear();
    this._chatAuthCache.clear();
    if (typeof this.agent?.close === 'function') {
      await this.agent.close().catch(() => {});
    }
  }
}
