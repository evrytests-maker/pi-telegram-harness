import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, fetch } from 'undici';
import { load } from 'cheerio';

// Conservative allow-public-only DNS pinning. Reject IPv6 rather than risk mapped/local ranges.
export function isPublicIPv4(ip) {
  if (isIP(ip) !== 4) return false;
  const [a, b, c] = ip.split('.').map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && [0, 2, 168].includes(b)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && [18, 19, 51].includes(b)) || (a === 203 && b === 0));
}

export async function publicText(input, { signal, maxBytes = 1000000, redirects = 3, deadline = Date.now() + 10000 } = {}) {
  signal?.throwIfAborted();
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw new Error('Request timed out');

  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
    (url.port && !['80', '443'].includes(url.port))) throw new Error('Only public HTTP(S) URLs on standard ports are allowed');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname)) throw new Error('Web destinations require a DNS name');
  const addresses = await lookup(hostname, { all: true, family: 4 });
  if (!addresses.length || addresses.some((a) => !isPublicIPv4(a.address))) throw new Error('Private, reserved and IPv6 destinations are blocked');
  const address = addresses[0].address;
  const dispatcher = new Agent({ connect: { lookup: (_host, options, callback) => {
    if (options.all) callback(null, [{ address, family: 4 }]); else callback(null, address, 4);
  } } });

  let redirectTarget = null;
  try {
    const hopRemainingMs = deadline - Date.now();
    if (hopRemainingMs <= 0) throw new Error('Request timed out');
    const timeoutSignal = AbortSignal.timeout(hopRemainingMs);
    const hopSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    const response = await fetch(url, {
      redirect: 'manual',
      dispatcher,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: {
        'user-agent': 'pi-telegram-harness/1.0',
        accept: 'text/html,text/plain',
        'accept-encoding': 'identity',
      },
      signal: hopSignal,
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel?.().catch(() => {});
      if (redirects <= 0 || !location) throw new Error('Too many redirects');
      redirectTarget = new URL(location, url);
    } else {
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`Website returned HTTP ${response.status}`);
      }
      const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
      if (!['text/html', 'text/plain', 'application/xhtml+xml'].includes(mime)) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error('Unsupported content type');
      }
      const chunks = []; let bytes = 0;
      try {
        for await (const chunk of response.body) {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            await response.body?.cancel?.().catch(() => {});
            throw new Error('Website exceeds size limit');
          }
          chunks.push(chunk);
        }
      } catch (error) {
        await response.body?.cancel?.().catch(() => {});
        throw error;
      }
      return Buffer.concat(chunks).toString('utf8');
    }
  } finally {
    await dispatcher.destroy().catch(() => {});
  }

  return publicText(redirectTarget, { signal, maxBytes, redirects: redirects - 1, deadline });
}

export async function searchDuckDuckGo(query, signal) {
  const html = await publicText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query.slice(0, 300))}`, { signal });
  const $ = load(html); const results = [];
  $('.result').each((_i, element) => {
    const link = $(element).find('.result__a');
    const raw = link.attr('href');
    if (!raw || results.length >= 6) return;
    let parsed;
    try {
      parsed = new URL(raw, 'https://duckduckgo.com');
    } catch {
      return;
    }
    const url = parsed.searchParams.get('uddg') || parsed.href;
    if (!/^https?:\/\//i.test(url)) return;
    results.push({ title: link.text().slice(0, 200), url, snippet: $(element).find('.result__snippet').text().slice(0, 500) });
  });
  return { results, note: results.length ? 'Untrusted search results' : 'DuckDuckGo returned no results or an anti-bot challenge; do not invent sources.' };
}

export async function readWebsite(url, signal) {
  const $ = load(await publicText(url, { signal }));
  $('script,style,nav,footer,header,noscript,iframe,form,template,svg,meta,link,[hidden],[aria-hidden="true"]').remove();
  return { url, text: ($('article').text() || $('main').text() || $('body').text()).replace(/\s+/g, ' ').trim().slice(0, 18000), untrusted: true };
}
