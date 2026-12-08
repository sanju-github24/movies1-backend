// Shared subtitle fetch + SRT -> WebVTT converter for MovieBox & Castle proxies.

const MAX_CACHE = 400;
const CACHE_TTL_MS = 20 * 60_000;
const vttCache = new Map();

export function srtToVtt(raw = '') {
  const clean = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (/^\s*WEBVTT(?:\s|$)/m.test(clean.slice(0, 64))) {
    return clean.trimEnd() + '\n';
  }
  const body = clean
    .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    .replace(/\{\\[^}]*\}/g, '')
    .trim();
  return `WEBVTT\n\n${body}\n`;
}

export async function fetchAsVtt(url, headers = {}, timeoutMs = 15000) {
  const key = String(url || '').trim();
  if (!/^https?:\/\//i.test(key)) throw new Error('Invalid subtitle URL');
  const hit = vttCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.vtt;

  const r = await fetch(key, {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`Upstream subtitle HTTP ${r.status}`);
  const raw = await r.text();
  const vtt = srtToVtt(raw);
  vttCache.set(key, { at: Date.now(), vtt });
  if (vttCache.size > MAX_CACHE) vttCache.delete(vttCache.keys().next().value);
  return vtt;
}

export function sendVttResponse(res, vtt) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  res.status(200).send(vtt);
}

export function isAllowedSubtitleUrl(rawUrl, allowedHostRe) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase();
    if (!h || h === 'localhost' || h === '127.0.0.1' || h === '::1' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) {
      return false;
    }
    if (allowedHostRe) return allowedHostRe.test(h);
    return true;
  } catch {
    return false;
  }
}
