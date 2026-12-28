// =====================================================================
// HDPlay4u (hdplay4u.tv) resolver + HLS proxy
//
//   GET /resolve?imdb=<tt...>&tmdb=<id>&title=&year=&type=movie|tv[&season=1&episode=1][&lang=][&quality=]
//       -> { ok, provider: 'hdplay4u', title, type, imdbId, tmdbId, season, episode,
//            languages, qualities, subtitles, variants, audioTracks, servers, streams, skip, seasons }
//   GET /search?q=<query>[&type=movie|tv][&lang=][&genre=][&page=1&per_page=30]
//       -> { ok, found, pages, items }
//   GET /proxy?url=<encoded CDN playlist or segment URL>
//       -> Rewrites #EXTM3U playlists (even under fake .jpg/.css/.html/.png/.js
//          extensions) and streams segments with Referer: https://hdplay4u.tv/
//
// How hdplay4u.tv serves streams:
//   - Movies live at /watch/<imdbId>, series at /series/<imdbId>/s-XX/ep-YY.
//   - HTML embeds window.__PA_PLAY__, window.__PA_SERIES__, window.__PA_SKIP__,
//     and window.__PA_SEAL_KEY__ (default "pa4u-stream-seal-v1").
//   - Stream URLs prefixed with "pa!~" are URL-safe base64 XORed with the seal key.
//   - Its CDNs (furiosamedia.vip, neopulse.vip, etc.) return 302 -> google.com
//     unless requested with Referer: https://hdplay4u.tv/, and serve playlists
//     and segments with decoy extensions (.jpg, .png, .css, .html, .js).
// =====================================================================

import express from 'express';
import crypto from 'node:crypto';
import { once } from 'node:events';
import ProviderMapping from '../models/ProviderMapping.js';
import { domainOf } from '../utils/siteDomains.js';
import { TMDB_API_KEY } from './tmdbRoutes.js';
import {
  getMapping, saveMapping, reportMappingSuccess, reportMappingFailure,
  normTitle, singleFlight, isTransientError, isCircuitOpen, recordTransientFailure, recordTransientSuccess,
} from '../utils/providerCache.js';

const router = express.Router();

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const DEFAULT_SEAL_KEY = 'pa4u-stream-seal-v1';
const UNLOCK_PEPPER = 'f7329be5140bfa12d1865b74cb5b39a310bf83344e86a977dce89065d549f926';
const RESOLVE_TTL_MS = 8 * 60_000;
const MASTER_TTL_MS = 8 * 60_000;
const TMDB_TTL_MS = 24 * 3600_000;
const MAX_PLAYLIST_BYTES = 4 * 1024 * 1024;

const baseUrl = () => {
  try { return domainOf('hdplay4u'); } catch { return (process.env.HDPLAY4U_BASE || 'https://hdplay4u.net').replace(/\/+$/, ''); }
};

class TtlMap {
  constructor(max = 2000, defaultTtlMs = RESOLVE_TTL_MS) {
    this.max = max;
    this.defaultTtlMs = defaultTtlMs;
    this.map = new Map();
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.exp) { this.map.delete(key); return undefined; }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }
  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, exp: Date.now() + Math.max(1000, ttlMs) });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
  clear() { this.map.clear(); }
}

const resolveCache = new TtlMap(2000, RESOLVE_TTL_MS);
const masterCache = new TtlMap(2000, MASTER_TTL_MS);
const masterRawCache = new TtlMap(1500, 5 * 60_000);
const vttCache = new TtlMap(500, 30 * 60_000);
const seriesCache = new TtlMap(1000, 15 * 60_000);
const tmdbCache = new TtlMap(4000, TMDB_TTL_MS);

const pad2 = (n) => String(Math.max(1, Number(n) || 1)).padStart(2, '0');
const yearOf = (v) => { const m = String(v || '').match(/\d{4}/); return m ? Number(m[0]) : 0; };

/** Decode hdplay4u "pa!~" XOR-sealed stream/subtitle/sprite URLs. */
function unsealUrl(sealed, key = DEFAULT_SEAL_KEY) {
  if (!sealed || typeof sealed !== 'string') return '';
  const raw = sealed.trim();
  if (!raw.startsWith('pa!~')) return raw;
  const k = key || DEFAULT_SEAL_KEY;
  let b64 = raw.slice(4).replace(/-/g, '+').replace(/_/g, '/');
  if (b64.length % 4) b64 += '='.repeat(4 - (b64.length % 4));
  const buf = Buffer.from(b64, 'base64');
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    out += String.fromCharCode(buf[i] ^ k.charCodeAt(i % k.length));
  }
  return /^https?:\/\/|^\//.test(out) ? out : '';
}

/**
 * Decrypt hdplay4u v2 challenge-locked payloads (`k: { v: 2, s, c, m, b }`).
 * Finds nonce n in 0..m where SHA-256(s + n) === c, derives key SHA-256(s:n:pepper),
 * decrypts 32-byte SHA-256 counter XOR stream of base64 b, and applies JSON patches onto target.
 */
function unlockPaPayload(target, k) {
  if (!target || !k || Number(k.v) !== 2 || !k.c || !k.b) return false;
  try {
    const targetDigest = Buffer.from(String(k.c), 'hex');
    if (targetDigest.length !== 32) return false;
    const salt = String(k.s || '');
    const maxNonce = Math.max(0, Math.min(1_000_000, Number(k.m) || 0));
    let solvedNonce = -1;
    for (let n = 0; n <= maxNonce; n++) {
      const h = crypto.createHash('sha256').update(`${salt}${n}`).digest();
      if (h.equals(targetDigest)) {
        solvedNonce = n;
        break;
      }
    }
    if (solvedNonce < 0) return false;

    const key = crypto
      .createHash('sha256')
      .update(`${salt}:${solvedNonce}:${UNLOCK_PEPPER}`)
      .digest();

    const cipher = Buffer.from(String(k.b), 'base64');
    const plain = Buffer.allocUnsafe(cipher.length);
    const counter = Buffer.allocUnsafe(4);
    for (let offset = 0, blk = 0; offset < cipher.length; offset += 32, blk++) {
      counter.writeUInt32BE(blk >>> 0, 0);
      const pad = crypto.createHash('sha256').update(key).update(counter).digest();
      const end = Math.min(32, cipher.length - offset);
      for (let j = 0; j < end; j++) {
        plain[offset + j] = cipher[offset + j] ^ pad[j];
      }
    }

    const patches = JSON.parse(plain.toString('utf8'));
    if (!Array.isArray(patches)) return false;
    for (const entry of patches) {
      if (!Array.isArray(entry) || entry.length < 2 || !Array.isArray(entry[0]) || !entry[0].length) continue;
      const [patchPath, val] = entry;
      let cur = target[patchPath[0]];
      if (!cur || typeof cur !== 'object') continue;
      for (let i = 1; i < patchPath.length - 1; i++) {
        const seg = patchPath[i];
        if (cur[seg] == null || typeof cur[seg] !== 'object') {
          cur[seg] = typeof patchPath[i + 1] === 'number' ? [] : {};
        }
        cur = cur[seg];
      }
      cur[patchPath[patchPath.length - 1]] = val;
    }
    return true;
  } catch (err) {
    console.warn(`[hdplay4u] unlockPaPayload error: ${err.message}`);
    return false;
  }
}

function absolutize(u, root) {
  if (!u) return '';
  try { return new URL(u, root).href; } catch { return u; }
}

/** Extract a JSON object assigned to `window.<name> = {...}` using brace matching. */
function extractWindowJson(html, varName) {
  const token = `window.${varName}`;
  const idx = html.indexOf(token);
  if (idx < 0) return null;
  const eq = html.indexOf('=', idx + token.length);
  if (eq < 0) return null;
  const start = html.indexOf('{', eq);
  if (start < 0 || start - eq > 32) return null;

  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function extractSealKey(html) {
  const m = html.match(/window\.__PA_SEAL_KEY__\s*=\s*"([^"]+)"/);
  return m?.[1] || DEFAULT_SEAL_KEY;
}

async function lookupTmdbMeta({ tmdbId, type }) {
  const cleanId = String(tmdbId || '').replace(/\D/g, '');
  if (!cleanId) return null;
  const cacheKey = `${type || 'any'}:${cleanId}`;
  const cached = tmdbCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const kinds = type === 'tv' || type === 'series' ? ['tv'] : type === 'movie' ? ['movie'] : ['movie', 'tv'];
  for (const kind of kinds) {
    try {
      const r = await fetch(
        `https://api.themoviedb.org/3/${kind}/${cleanId}?api_key=${TMDB_API_KEY}&append_to_response=external_ids`,
        { signal: AbortSignal.timeout(10000) }
      );
      if (!r.ok) continue;
      const d = await r.json();
      const title = d.title || d.name || '';
      const originalTitle = d.original_title || d.original_name || '';
      const imdbId = /^tt\d+$/i.test(d.external_ids?.imdb_id || '') ? d.external_ids.imdb_id.toLowerCase() : '';
      const year = yearOf(d.release_date || d.first_air_date);
      const out = { type: kind, tmdbId: Number(cleanId), imdbId, title, originalTitle, year };
      tmdbCache.set(cacheKey, out);
      return out;
    } catch { /* try next kind */ }
  }
  tmdbCache.set(cacheKey, null, 5 * 60_000);
  return null;
}

async function fetchSiteText(pathOrUrl, timeoutMs = 15000) {
  const rawRoot = baseUrl();
  const refParam = String(req.query.ref || '').trim();
  const root = /^https?:\/\/[^/]*hdplay4u\.[a-z]+/i.test(refParam)
    ? (() => { try { return new URL(refParam).origin; } catch { return rawRoot; } })()
    : rawRoot;
  const target = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${root}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
  const r = await fetch(target, {
    headers: { 'User-Agent': UA, Referer: `${root}/`, Accept: 'text/html,application/json,*/*' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: r.status, ok: r.ok, url: r.url || target, text: await r.text() };
}

async function searchSite({ q = '', type = '', lang = '', genre = '', industry = '', tag = '', page = 1, perPage = 30 }) {
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (type === 'tv' || type === 'series') params.set('type', 'series');
  else if (type === 'movie') params.set('type', 'movie');
  if (lang) params.set('lang', lang);
  if (genre) params.set('genre', genre);
  if (industry) params.set('industry', industry);
  if (tag) params.set('tag', tag);
  params.set('page', String(Math.max(1, Number(page) || 1)));
  params.set('per_page', String(Math.min(50, Math.max(1, Number(perPage) || 30))));

  const rawRoot = baseUrl();
  const refParam = String(req.query.ref || '').trim();
  const root = /^https?:\/\/[^/]*hdplay4u\.[a-z]+/i.test(refParam)
    ? (() => { try { return new URL(refParam).origin; } catch { return rawRoot; } })()
    : rawRoot;
  const r = await fetch(`${root}/api/search.php?${params}`, {
    headers: { 'User-Agent': UA, Referer: `${root}/`, Accept: 'application/json' },
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) return { ok: false, found: 0, pages: 0, items: [] };
  const d = await r.json().catch(() => null);
  return {
    ok: Boolean(d?.ok),
    found: Number(d?.found || 0),
    pages: Number(d?.pages || 0),
    items: Array.isArray(d?.items) ? d.items : [],
  };
}

function pickBestSearchMatch(items, { tmdbId, imdbId, title, year, type }) {
  const wantImdb = /^tt\d+$/i.test(imdbId || '') ? imdbId.toLowerCase() : '';
  const wantTmdb = Number(String(tmdbId || '').replace(/\D/g, '')) || 0;
  const wantTitle = normTitle(title);
  const wantYear = yearOf(year);
  const wantSeries = type === 'tv' || type === 'series';

  let best = null;
  let bestScore = -1;

  for (const item of items || []) {
    if (!item?.watch) continue;
    if (type) {
      const itemIsSeries = item.media_type === 'series' || /^\/series\//i.test(item.watch);
      if (wantSeries !== itemIsSeries) continue;
    }

    if (wantImdb && String(item.imdb_id || '').toLowerCase() === wantImdb) return item;
    if (wantTmdb && Number(item.tmdb_id) === wantTmdb) return item;
    if (!wantTitle) continue;

    const candTitle = normTitle(item.title);
    if (!candTitle) continue;

    let score = 0;
    if (candTitle === wantTitle) score += 100;
    else if (candTitle.startsWith(wantTitle) || wantTitle.startsWith(candTitle)) score += 60;
    else continue;

    const candYear = yearOf(item.year || item.release_date);
    if (wantYear && candYear) {
      const diff = Math.abs(candYear - wantYear);
      if (diff === 0) score += 40;
      else if (diff === 1) score += 20;
      else if (diff >= 3 && candTitle !== wantTitle) continue;
      else if (diff >= 5) score -= 40;
    }
    if (score > bestScore) { bestScore = score; best = item; }
  }
  return bestScore >= 60 ? best : null;
}

function parseExtAttributes(attrStr) {
  const out = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    out[m[1]] = m[3] !== undefined ? m[3] : (m[4] || '').trim();
  }
  return out;
}

function heightFromVariant(attrs, uri = '') {
  const idHint = `${attrs['STABLE-VARIANT-ID'] || ''} ${uri}`;
  const q = idHint.match(/\b(2160|1440|1080|720|540|480|360)p?\b/i);
  if (q) return Number(q[1]);
  if (attrs.RESOLUTION) {
    const m = attrs.RESOLUTION.match(/(\d+)x(\d+)/i);
    if (m) {
      const w = Number(m[1]) || 0;
      const h = Number(m[2]) || 0;
      // Map ultrawide/cropped resolutions (e.g. 1920x804, 1280x536) to standard vertical tier
      if (w >= 3800 || h >= 2000) return 2160;
      if (w >= 2500 || h >= 1350) return 1440;
      if (w >= 1800 || h >= 1000) return 1080;
      if (w >= 1200 || h >= 680) return 720;
      if (w >= 920 || h >= 520) return 540;
      if (w >= 760 || h >= 440) return 480;
      if (w >= 600 || h >= 320) return 360;
      return h;
    }
  }
  return 0;
}

function labelForHeight(height, attrs = {}) {
  const stable = String(attrs['STABLE-VARIANT-ID'] || '').trim();
  if (height >= 2160) return '4K';
  if (height >= 1440) return '1440p';
  if (height >= 1080) return '1080p';
  if (height >= 720) return '720p';
  if (height >= 540) return '540p';
  if (height >= 480) return '480p';
  if (height >= 360) return '360p';
  if (/^\d{3,4}p/i.test(stable)) return stable.match(/^(\d{3,4}p)/i)[1];
  return stable || 'Auto';
}

async function parseMasterPlaylist(masterUrl, forceRefresh = false) {
  const cached = !forceRefresh ? masterCache.get(masterUrl) : null;
  if (cached) return cached;

  const rawRoot = baseUrl();
  const refParam = String(req.query.ref || '').trim();
  const root = /^https?:\/\/[^/]*hdplay4u\.[a-z]+/i.test(refParam)
    ? (() => { try { return new URL(refParam).origin; } catch { return rawRoot; } })()
    : rawRoot;
  let text = '';
  let finalUrl = masterUrl;
  try {
    const r = await fetch(masterUrl, {
      headers: { 'User-Agent': UA, Referer: `${root}/`, Origin: root, Accept: '*/*' },
      signal: AbortSignal.timeout(4000),
    });
    if (r.ok && !/google\.com/i.test(r.url || '')) {
      finalUrl = r.url || masterUrl;
      text = await r.text();
    }
  } catch { /* fall back to metadata from __PA_PLAY__ */ }

  if (!text.trimStart().startsWith('#EXTM3U')) {
    return { audioTracks: [], subtitles: [], variants: [] };
  }
  masterRawCache.set(masterUrl, { rawText: text, finalUrl }, 5 * 60_000);

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const audioTracks = [];
  const subtitles = [];
  const variants = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-MEDIA:')) {
      const attrs = parseExtAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const absUri = attrs.URI ? absolutize(attrs.URI, finalUrl) : '';
      const entry = {
        type: attrs.TYPE || '',
        groupId: attrs['GROUP-ID'] || '',
        lang: (attrs.LANGUAGE || '').toLowerCase(),
        name: attrs.NAME || attrs.LANGUAGE || '',
        channels: attrs.CHANNELS || '',
        isDefault: attrs.DEFAULT === 'YES',
        autoSelect: attrs.AUTOSELECT === 'YES',
        forced: attrs.FORCED === 'YES',
        rawUrl: absUri,
      };
      if (attrs.TYPE === 'AUDIO') audioTracks.push(entry);
      else if (attrs.TYPE === 'SUBTITLES') subtitles.push(entry);
    } else if (line.startsWith('#EXT-X-STREAM-INF:') && lines[i + 1] && !lines[i + 1].startsWith('#')) {
      const attrs = parseExtAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      const rawUrl = absolutize(lines[i + 1], finalUrl);
      const height = heightFromVariant(attrs, rawUrl);
      const label = labelForHeight(height, attrs);
      variants.push({
        quality: height ? `${height}p` : label,
        label,
        height,
        resolution: attrs.RESOLUTION || '',
        bandwidth: Number(attrs.BANDWIDTH || 0) || 0,
        averageBandwidth: Number(attrs['AVERAGE-BANDWIDTH'] || 0) || 0,
        codecs: attrs.CODECS || '',
        frameRate: attrs['FRAME-RATE'] || '',
        stableVariantId: attrs['STABLE-VARIANT-ID'] || '',
        rawUrl,
      });
      i += 1;
    }
  }

  variants.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  const parsed = { audioTracks, subtitles, variants };
  masterCache.set(masterUrl, parsed);
  return parsed;
}

function mergeLanguages(metaLangs, audioTracks) {
  const byKey = new Map();
  for (const l of metaLangs || []) {
    const code = String(l.code || '').toLowerCase().trim();
    const name = String(l.name || code.toUpperCase() || '').trim();
    if (!code && !name) continue;
    byKey.set(`${code}|${name.toLowerCase()}`, { code, name, channels: '' });
  }
  for (const a of audioTracks || []) {
    const code = String(a.lang || '').toLowerCase().trim();
    const cleanName = String(a.name || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    const name = cleanName || code.toUpperCase();
    const k = `${code}|${name.toLowerCase()}`;
    const prev = byKey.get(k);
    if (!prev) byKey.set(k, { code, name, channels: a.channels || '' });
    else if (a.channels && (!prev.channels || Number(a.channels) > Number(prev.channels))) {
      prev.channels = a.channels;
    }
  }
  return [...byKey.values()];
}

function mergeQualities(metaQuals, variants) {
  const byLabel = new Map();
  for (const v of variants || []) {
    const key = String(v.label || v.quality || v.height || '').toLowerCase();
    if (!key) continue;
    const prev = byLabel.get(key);
    if (!prev || v.bandwidth > (prev.bandwidth || 0)) {
      byLabel.set(key, {
        slug: v.quality,
        label: v.label,
        height: v.height,
        resolution: v.resolution,
        bandwidth: v.bandwidth,
        codecs: v.codecs,
        rawUrl: v.rawUrl,
      });
    }
  }
  for (const q of metaQuals || []) {
    const h = Number(q.height || 0) || Number(String(q.slug || q.label || '').match(/\d+/)?.[0] || 0);
    const label = q.label || (h >= 2160 ? '4K' : h ? `${h}p` : q.slug);
    const key = String(label || q.slug || h).toLowerCase();
    if (!key || byLabel.has(key)) continue;
    byLabel.set(key, {
      slug: q.slug || (h ? `${h}p` : label),
      label,
      height: h,
      resolution: '',
      bandwidth: 0,
      codecs: '',
      rawUrl: '',
    });
  }
  return [...byLabel.values()].sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
}

function attachProxy(url, proxyBase) {
  return url && proxyBase ? `${proxyBase}?url=${encodeURIComponent(url)}` : '';
}

function seasonSummary(paSeries) {
  if (!paSeries?.seasons || typeof paSeries.seasons !== 'object') return {};
  const out = {};
  for (const [sNum, sObj] of Object.entries(paSeries.seasons)) {
    const eps = sObj?.episodes && typeof sObj.episodes === 'object'
      ? Object.keys(sObj.episodes).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
      : [];
    out[sNum] = { number: Number(sNum), name: sObj?.name || `Season ${sNum}`, episodes: eps };
  }
  return out;
}

export function clearHdplay4uCache() {
  resolveCache.clear();
  masterCache.clear();
  masterRawCache.clear();
  vttCache.clear();
  seriesCache.clear();
}

export async function searchHdplay4uCandidates(q, type = '') {
  const sr = await searchSite({ q, type, perPage: 20 });
  return (sr.items || []).map((it) => ({
    title: it.title || '',
    year: yearOf(it.year || it.release_date) || null,
    type: (it.media_type === 'series' || /^\/series\//i.test(it.watch || '')) ? 'tv' : 'movie',
    imdbId: it.imdb_id || '',
    tmdbId: Number(it.tmdb_id || 0) || null,
    watchPath: it.watch || '',
    languages: Array.isArray(it.langs) ? it.langs : [],
    qualities: Array.isArray(it.qualities) ? it.qualities : [],
  }));
}

export async function revalidateHdplay4uDoc(doc) {
  if (!doc || doc.status === 'pinned') return;
  const query = doc.keys?.imdbId || doc.matchedTitle;
  if (!query) return;
  const sr = await searchSite({ q: query, type: doc.type === 'tv' ? 'series' : 'movie', perPage: 20 }).catch(() => null);
  const match = pickBestSearchMatch(sr?.items, {
    tmdbId: doc.tmdbId,
    imdbId: doc.keys?.imdbId,
    title: doc.matchedTitle,
    year: doc.matchedYear,
    type: doc.type,
  });
  let watchPath = match?.watch ? String(match.watch).replace(/\/s-\d+\/ep-\d+$/i, '') : '';
  if (!watchPath && /^tt\d+$/i.test(doc.keys?.imdbId || '')) {
    const directPath = doc.type === 'tv'
      ? `/series/${encodeURIComponent(doc.keys.imdbId)}/s-01/ep-01`
      : `/watch/${encodeURIComponent(doc.keys.imdbId)}`;
    const directRes = await fetchSiteText(directPath).catch(() => null);
    if (directRes?.ok && directRes.text.includes('__PA_PLAY__')) {
      watchPath = directPath.replace(/\/s-\d+\/ep-\d+$/i, '');
    }
  }
  if (watchPath) {
    await saveMapping({
      tmdbId: doc.tmdbId || match?.tmdb_id || null,
      title: doc.matchedTitle || match?.title || '',
      year: doc.matchedYear || yearOf(match?.year) || 0,
      type: doc.type,
      provider: 'hdplay4u',
      keys: {
        imdbId: match?.imdb_id || doc.keys?.imdbId || '',
        watchPath,
        languages: Array.isArray(match?.langs) ? match.langs : (doc.keys?.languages || []),
        qualities: Array.isArray(match?.qualities) ? match.qualities : (doc.keys?.qualities || []),
      },
      matchedTitle: match?.title || doc.matchedTitle || '',
      matchedYear: yearOf(match?.year) || doc.matchedYear || null,
      matchScore: 1,
      source: 'search',
      status: 'ok',
    });
  }
}

/**
 * Resolve a title on hdplay4u.tv by IMDb id, TMDB id, or title+year.
 * Checks ProviderMapping (pinned / ok / negative) in MongoDB and persists matches.
 */
export async function resolveHdplay4u({ imdbId = '', tmdbId = '', title = '', year = 0, type = '', season = 1, episode = 1, lang = '', quality = '', proxyBase = '', forceRefresh = false } = {}) {
  const cleanImdb = /^tt\d+$/i.test(imdbId || '') ? imdbId.toLowerCase() : '';
  const normType = type === 'tv' || type === 'series' ? 'tv' : type === 'movie' ? 'movie' : '';
  const se = Math.max(1, Number(season) || 1);
  const ep = Math.max(1, Number(episode) || 1);

  const key = `v1:${normType || 'any'}:${cleanImdb || ''}:${tmdbId || ''}:${normTitle(title)}:${yearOf(year)}:${se}:${ep}`;

  const resolveCore = async () => {
    if (!forceRefresh) {
      const cached = resolveCache.get(key);
      if (cached) return cached;
      if (tmdbId) {
        const cleanT = String(tmdbId).replace(/\D/g, '');
        if (cleanT) {
          const tmdbHit = resolveCache.get(`v1:${normType || 'any'}::${cleanT}:::0:${se}:${ep}`)
            || (normType ? resolveCache.get(`v1:any::${cleanT}:::0:${se}:${ep}`) : undefined);
          if (tmdbHit) return tmdbHit;
        }
      }
      if (cleanImdb) {
        const imdbHit = resolveCache.get(`v1:${normType || 'any'}:${cleanImdb}:::0:${se}:${ep}`);
        if (imdbHit) return imdbHit;
      }
    }

    const reqYear = yearOf(year);
    const reqMapType = normType === 'tv' ? 'tv' : 'movie';
    const rawRoot = baseUrl();
  const refParam = String(req.query.ref || '').trim();
  const root = /^https?:\/\/[^/]*hdplay4u\.[a-z]+/i.test(refParam)
    ? (() => { try { return new URL(refParam).origin; } catch { return rawRoot; } })()
    : rawRoot;

    // Check L1 / MongoDB ProviderMapping FIRST (even before TMDB lookup) so pinned/ok titles are instant
    let mappingDoc = null;
    if (tmdbId || cleanImdb || title) {
      const hitDoc = await getMapping({ tmdbId, imdbId: cleanImdb, title, year: reqYear, type: reqMapType, provider: 'hdplay4u' });
      if (hitDoc && (!forceRefresh || hitDoc.status === 'pinned')) {
        mappingDoc = hitDoc;
        if (mappingDoc.status === 'negative' && !cleanImdb) {
          return { ok: false, provider: 'hdplay4u', reason: 'not_found', cached: true, servers: [], streams: [], languages: [], qualities: [] };
        }
      }
    }

    const isPinned = mappingDoc?.status === 'pinned';
    const hasUsablePath = Boolean(mappingDoc && (mappingDoc.status === 'pinned' || mappingDoc.status === 'ok' || mappingDoc.status === 'stale') && (mappingDoc.keys?.watchPath || mappingDoc.keys?.imdbId));
    const fromCache = Boolean(mappingDoc && (mappingDoc.status === 'pinned' || mappingDoc.status === 'ok') && (mappingDoc.keys?.watchPath || mappingDoc.keys?.imdbId));

    // Only hit TMDB when no cached/pinned mapping exists and we lack IMDb/title context
    let meta = null;
    let initialSearchPromise = null;
    if (!fromCache && !cleanImdb && tmdbId) {
      if (title) {
        initialSearchPromise = searchSite({ q: title, type: normType, perPage: 30 }).catch(() => null);
      }
      meta = await lookupTmdbMeta({ tmdbId, type: normType });
    }

    const wantImdb = cleanImdb || mappingDoc?.keys?.imdbId || meta?.imdbId || '';
    const wantType = normType || mappingDoc?.type || meta?.type || '';
    const wantTitle = title || mappingDoc?.matchedTitle || meta?.title || '';
    const wantYear = reqYear || mappingDoc?.matchedYear || meta?.year || 0;
    const mapType = wantType === 'tv' ? 'tv' : 'movie';

    if (isCircuitOpen('hdplay4u') && !fromCache) {
      return { ok: false, provider: 'hdplay4u', reason: 'circuit_open', servers: [], streams: [], languages: [], qualities: [] };
    }

    const buildWatchPath = (imdb) => (
      wantType === 'tv'
        ? `/series/${encodeURIComponent(imdb)}/s-${pad2(se)}/ep-${pad2(ep)}`
        : `/watch/${encodeURIComponent(imdb)}`
    );

    const pathFromMapping = () => {
      const wp = String(mappingDoc?.keys?.watchPath || '').trim();
      const mi = String(mappingDoc?.keys?.imdbId || '').trim();
      if (wp) {
        if (wantType === 'tv' && !/\/s-\d+/i.test(wp)) {
          return `${wp.replace(/\/+$/, '')}/s-${pad2(se)}/ep-${pad2(ep)}`;
        }
        return wp;
      }
      return mi ? buildWatchPath(mi) : '';
    };

    let pageRes = null;
    let usedMappedHit = false;
    let seriesSnap = null;
    try {
      const mappedPath = hasUsablePath ? pathFromMapping() : '';
      if (mappedPath) {
        if (mapType === 'tv' && !forceRefresh) {
          const baseSeriesPath = mappedPath.replace(/\/s-\d+\/ep-\d+$/i, '');
          const cachedSnap = seriesCache.get(baseSeriesPath);
          if (cachedSnap?.paSeries?.seasons?.[String(se)]?.episodes?.[String(ep)]) {
            seriesSnap = cachedSnap;
            usedMappedHit = true;
          }
        }
        if (!seriesSnap) {
          const candidate = await fetchSiteText(mappedPath).catch(() => null);
          if (candidate?.ok && candidate.text.includes('__PA_PLAY__')) {
            pageRes = candidate;
            usedMappedHit = true;
          } else if (!isPinned && (tmdbId || wantTitle)) {
            await reportMappingFailure({ tmdbId, title: wantTitle, year: wantYear, type: mapType, provider: 'hdplay4u', reason: 'mapped_path_missing', definitive: false }).catch(() => {});
          }
        }
      }

      // Parallelize direct IMDb watch fetch + title search when uncached so first-time lookups stay fast
      if (!seriesSnap && !pageRes) {
        const directPromise = wantImdb ? fetchSiteText(buildWatchPath(wantImdb)).catch(() => null) : Promise.resolve(null);
        if (!initialSearchPromise && wantTitle) {
          initialSearchPromise = searchSite({ q: wantTitle, type: wantType, perPage: 30 }).catch(() => null);
        }
        const [directRes, initialSr] = await Promise.all([directPromise, initialSearchPromise || Promise.resolve(null)]);
        if (directRes?.ok && directRes.text.includes('__PA_PLAY__')) {
          pageRes = directRes;
        } else if (initialSr?.items?.length) {
          const match = pickBestSearchMatch(initialSr.items, { tmdbId, imdbId: wantImdb, title: wantTitle, year: wantYear, type: wantType });
          if (match?.watch) {
            let watchPath = match.watch;
            if ((wantType === 'tv' || match.media_type === 'series') && !/\/s-\d+/i.test(watchPath)) {
              watchPath = `${watchPath.replace(/\/+$/, '')}/s-${pad2(se)}/ep-${pad2(ep)}`;
            }
            const candidate = await fetchSiteText(watchPath).catch(() => null);
            if (candidate?.ok && candidate.text.includes('__PA_PLAY__')) {
              pageRes = candidate;
            }
          }
        }
      }

      // Parallel fallback queries if still unresolved
      if (!seriesSnap && !pageRes && (wantTitle || wantImdb || tmdbId)) {
        const extraQueries = [...new Set([meta?.originalTitle, wantTitle.split(/:\s/)[0], wantImdb].filter((x) => x && x.length >= 2 && x !== wantTitle))];
        if (extraQueries.length) {
          const srList = await Promise.all(extraQueries.map((q) => searchSite({ q, type: wantType, perPage: 30 }).catch(() => null)));
          for (const sr of srList) {
            const match = pickBestSearchMatch(sr?.items, { tmdbId, imdbId: wantImdb, title: wantTitle, year: wantYear, type: wantType });
            if (match?.watch) {
              let watchPath = match.watch;
              if ((wantType === 'tv' || match.media_type === 'series') && !/\/s-\d+/i.test(watchPath)) {
                watchPath = `${watchPath.replace(/\/+$/, '')}/s-${pad2(se)}/ep-${pad2(ep)}`;
              }
              const candidate = await fetchSiteText(watchPath).catch(() => null);
              if (candidate?.ok && candidate.text.includes('__PA_PLAY__')) {
                pageRes = candidate;
                break;
              }
            }
          }
        }
      }
      if (seriesSnap || pageRes) recordTransientSuccess('hdplay4u');
    } catch (err) {
      if (isTransientError(err)) recordTransientFailure('hdplay4u');
      throw err;
    }

    if (!seriesSnap && !pageRes) {
      if (tmdbId || wantTitle) {
        reportMappingFailure({ tmdbId, title: wantTitle, year: wantYear, type: mapType, provider: 'hdplay4u', reason: 'not_found', definitive: false }).catch(() => {});
      }
      const miss = { ok: false, provider: 'hdplay4u', reason: 'not_found', servers: [], streams: [], languages: [], qualities: [] };
      resolveCache.set(key, miss, 5 * 60_000);
      return miss;
    }

    const html = pageRes ? pageRes.text : '';
    const sealKey = seriesSnap ? seriesSnap.sealKey : extractSealKey(html);
    const paPlay = seriesSnap ? seriesSnap.paPlay : extractWindowJson(html, '__PA_PLAY__');
    const paSeries = seriesSnap ? seriesSnap.paSeries : extractWindowJson(html, '__PA_SERIES__');
    const paSkip = seriesSnap ? seriesSnap.paSkip : extractWindowJson(html, '__PA_SKIP__');
    const resolvedPageUrl = seriesSnap ? seriesSnap.pageUrl : pageRes.url;
    const effectiveRoot = (() => { try { return new URL(resolvedPageUrl).origin; } catch { return root; } })();

    if (!paPlay?.item) {
      const empty = { ok: false, provider: 'hdplay4u', reason: 'no_payload', servers: [], streams: [], languages: [], qualities: [] };
      resolveCache.set(key, empty, 5 * 60_000);
      return empty;
    }

    if (paPlay.k && !seriesSnap) {
      unlockPaPayload({ p: paPlay, c: paSeries || {} }, paPlay.k);
      delete paPlay.k;
    }

    const isSeries = Boolean(paPlay.item.is_series || paSeries);
    const rawPathname = (() => { try { return new URL(resolvedPageUrl).pathname; } catch { return ''; } })();
    const canonicalWatchPath = isSeries ? rawPathname.replace(/\/s-\d+\/ep-\d+$/i, '') : rawPathname;

    let episodeRecord = null;
    if (isSeries) {
      episodeRecord = paSeries?.seasons?.[String(se)]?.episodes?.[String(ep)] || null;
      const pageMatchesRequested = Number(paPlay.item.season) === se && Number(paPlay.item.episode) === ep;
      // hdplay4u silently falls back to S01E05 (or latest episode) when an episode does not exist.
      if (!episodeRecord && !pageMatchesRequested) {
        const missEp = {
          ok: false,
          provider: 'hdplay4u',
          reason: 'episode_not_found',
          title: paSeries?.title || paPlay.item.show_title || paPlay.item.title || wantTitle,
          imdbId: paSeries?.imdb_id || paPlay.item.imdb_id || wantImdb,
          tmdbId: Number(paPlay.item.tmdb_id || tmdbId || 0) || null,
          season: se,
          episode: ep,
          seasons: seasonSummary(paSeries),
          servers: [],
          streams: [],
          languages: [],
          qualities: [],
        };
        resolveCache.set(key, missEp, 5 * 60_000);
        return missEp;
      }

      // Multi-season shows lazily omit hls for non-active seasons until ?part=1 is fetched and unlocked.
      const hasInlineStream = pageMatchesRequested && Array.isArray(paPlay.streams) && paPlay.streams.some((s) => unsealUrl(s?.m3u8_url, sealKey));
      if (!hasInlineStream && !unsealUrl(episodeRecord?.hls, sealKey) && canonicalWatchPath) {
        const epPath = `${canonicalWatchPath.replace(/\/+$/, '')}/s-${pad2(se)}/ep-${pad2(ep)}`;
        try {
          const partRes = await fetchSiteText(`${epPath}?part=1`).catch(() => null);
          if (partRes?.ok && partRes.text) {
            const partJson = JSON.parse(partRes.text);
            if (partJson?.k) unlockPaPayload({ x: partJson }, partJson.k);
            if (partJson?.e && typeof partJson.e === 'object') {
              for (const [kSep, epVal] of Object.entries(partJson.e)) {
                const [sNum, eNum] = kSep.split(':');
                const targetEp = paSeries?.seasons?.[sNum]?.episodes?.[eNum];
                if (targetEp && epVal?.hls) {
                  targetEp.hls = epVal.hls;
                  if (epVal.thumbs_vtt) targetEp.thumbs_vtt = epVal.thumbs_vtt;
                  if (epVal.thumbs_sprite) targetEp.thumbs_sprite = epVal.thumbs_sprite;
                }
              }
              episodeRecord = paSeries?.seasons?.[String(se)]?.episodes?.[String(ep)] || episodeRecord;
            }
          }
        } catch { /* fallback to full episode HTML below if needed */ }

        if (!unsealUrl(episodeRecord?.hls, sealKey)) {
          try {
            const epHtmlRes = await fetchSiteText(epPath).catch(() => null);
            if (epHtmlRes?.ok && epHtmlRes.text.includes('__PA_PLAY__')) {
              const epPlay = extractWindowJson(epHtmlRes.text, '__PA_PLAY__');
              const epSeries = extractWindowJson(epHtmlRes.text, '__PA_SERIES__');
              if (epPlay?.k) unlockPaPayload({ p: epPlay, c: epSeries || {} }, epPlay.k);
              const fetchedEp = epSeries?.seasons?.[String(se)]?.episodes?.[String(ep)];
              if (fetchedEp?.hls && episodeRecord) {
                episodeRecord.hls = fetchedEp.hls;
                episodeRecord.thumbs_vtt = fetchedEp.thumbs_vtt || episodeRecord.thumbs_vtt;
                episodeRecord.thumbs_sprite = fetchedEp.thumbs_sprite || episodeRecord.thumbs_sprite;
              } else if (Array.isArray(epPlay?.streams) && epPlay.streams[0]?.m3u8_url && episodeRecord) {
                episodeRecord.hls = epPlay.streams[0].m3u8_url;
                episodeRecord.thumbs_vtt = epPlay.streams[0].thumbs_vtt_url || episodeRecord.thumbs_vtt;
                episodeRecord.thumbs_sprite = epPlay.streams[0].thumbs_sprite_url || episodeRecord.thumbs_sprite;
              }
            }
          } catch { /* ignore */ }
        }
      }
    }

    const rawStreams = [];
    if (Array.isArray(paPlay.streams) && paPlay.streams.length && (!isSeries || (Number(paPlay.item.season) === se && Number(paPlay.item.episode) === ep))) {
      for (const s of paPlay.streams) {
        const masterUrl = unsealUrl(s?.m3u8_url, sealKey);
        if (!masterUrl) continue;
        rawStreams.push({
          id: s.id || paPlay.item.stream_id || 0,
          label: s.label || s.print_name || '',
          versionSlug: s.version_slug || '',
          printName: s.print_name || paPlay.item.print_name || '',
          hasImax: Boolean(s.has_imax),
          masterUrl: absolutize(masterUrl, effectiveRoot),
          thumbsVttUrl: absolutize(unsealUrl(s.thumbs_vtt_url, sealKey), effectiveRoot),
          thumbsSpriteUrl: absolutize(unsealUrl(s.thumbs_sprite_url, sealKey), effectiveRoot),
          languages: Array.isArray(s.languages) ? s.languages : (paPlay.item.languages || []),
          qualities: Array.isArray(s.qualities) ? s.qualities : (paPlay.item.qualities || []),
        });
      }
    }
    if (!rawStreams.length && episodeRecord?.hls) {
      const masterUrl = unsealUrl(episodeRecord.hls, sealKey);
      if (masterUrl) {
        rawStreams.push({
          id: episodeRecord.stream_id || 0,
          label: '',
          versionSlug: '',
          printName: '',
          hasImax: false,
          masterUrl: absolutize(masterUrl, effectiveRoot),
          thumbsVttUrl: absolutize(unsealUrl(episodeRecord.thumbs_vtt, sealKey), effectiveRoot),
          thumbsSpriteUrl: absolutize(unsealUrl(episodeRecord.thumbs_sprite, sealKey), effectiveRoot),
          languages: Array.isArray(episodeRecord.languages) ? episodeRecord.languages : [],
          qualities: Array.isArray(episodeRecord.qualities) ? episodeRecord.qualities : [],
        });
      }
    }

    const detailedStreams = await Promise.all(rawStreams.map(async (s) => {
      const parsed = await parseMasterPlaylist(s.masterUrl, forceRefresh);
      const languages = mergeLanguages(s.languages, parsed.audioTracks);
      const qualities = mergeQualities(s.qualities, parsed.variants);
      return {
        ...s,
        languages,
        qualities,
        audioTracks: parsed.audioTracks,
        subtitles: parsed.subtitles,
        variants: parsed.variants,
      };
    }));

    const resolvedTitle = paPlay.movie?.title || paSeries?.title || paPlay.item.show_title || paPlay.item.title || '';
    const resolvedYear = yearOf(paPlay.movie?.release_date || paPlay.item.release_date || wantYear) || null;
    const resolvedImdb = paPlay.item.imdb_id || paPlay.movie?.imdb_id || paSeries?.imdb_id || wantImdb;
    const resolvedTmdb = Number(paPlay.item.tmdb_id || paPlay.movie?.tmdb_id || tmdbId || 0) || null;

    if (isSeries && canonicalWatchPath && paSeries?.seasons && !seriesSnap) {
      seriesCache.set(canonicalWatchPath, {
        paPlay,
        paSeries,
        paSkip,
        sealKey,
        pageUrl: resolvedPageUrl,
      });
    }

    const mergedLangs = [...new Set(detailedStreams.flatMap((s) => (s.languages || []).map((l) => l.name || l.code).filter(Boolean)))];
    const mergedQuals = [...new Set(detailedStreams.flatMap((s) => (s.qualities || []).map((q) => q.label || q.slug).filter(Boolean)))];
    const seasonMap = isSeries ? seasonSummary(paSeries) : {};
    const seasonLabels = Object.values(seasonMap)
      .sort((a, b) => a.number - b.number)
      .map((s) => `S${s.number} (${s.episodes.length} eps)`);

    if (detailedStreams.length > 0 && (resolvedTmdb || resolvedTitle || wantTitle || resolvedImdb)) {
      const hasCompleteMapping = usedMappedHit && !forceRefresh
        && mappingDoc?.status !== 'stale'
        && mappingDoc?.status !== 'negative'
        && Boolean(mappingDoc?.keys?.watchPath)
        && Boolean(mappingDoc?.keys?.languages?.length)
        && (!isSeries || Boolean(mappingDoc?.keys?.seasons?.length))
        && (!resolvedTmdb || Number(mappingDoc?.tmdbId) === resolvedTmdb);
      if (hasCompleteMapping) {
        reportMappingSuccess({ tmdbId: resolvedTmdb || tmdbId, imdbId: resolvedImdb, title: wantTitle || resolvedTitle, year: resolvedYear || wantYear || 0, type: isSeries ? 'tv' : 'movie', provider: 'hdplay4u' }).catch(() => {});
      } else {
        // Admin has not pinned -> persist healthy user-resolved match as status: 'ok' for fast future requests
        // (saveMapping automatically preserves status: 'pinned' if admin already pinned this record).
        mappingDoc = await saveMapping({
          tmdbId: resolvedTmdb || tmdbId || null,
          title: wantTitle || resolvedTitle,
          year: resolvedYear || wantYear || 0,
          type: isSeries ? 'tv' : 'movie',
          provider: 'hdplay4u',
          keys: {
            imdbId: resolvedImdb || '',
            watchPath: canonicalWatchPath || '',
            languages: mergedLangs,
            qualities: mergedQuals,
            seasons: seasonLabels,
          },
          matchedTitle: resolvedTitle || wantTitle,
          matchedYear: resolvedYear,
          matchScore: 1,
          source: 'search',
          status: isPinned ? 'pinned' : 'ok',
          dubsChecked: true,
        }).catch(() => mappingDoc);
      }
    }

    const out = {
      ok: detailedStreams.length > 0,
      provider: 'hdplay4u',
      title: resolvedTitle,
      episodeTitle: episodeRecord?.title || paPlay.item.episode_title || '',
      year: resolvedYear,
      type: isSeries ? 'tv' : 'movie',
      imdbId: resolvedImdb,
      tmdbId: resolvedTmdb,
      ...(isSeries ? { season: se, episode: ep } : {}),
      watchUrl: resolvedPageUrl,
      cached: fromCache,
      pinned: isPinned,
      lastSuccessAt: mappingDoc?.lastSuccessAt || null,
      skip: Array.isArray(paSkip?.items) ? paSkip.items : [],
      ...(isSeries ? { seasons: seasonSummary(paSeries) } : {}),
      streams: detailedStreams,
    };

    if (out.ok) {
      resolveCache.set(key, out, RESOLVE_TTL_MS);
      if (resolvedTmdb) {
        resolveCache.set(`v1:${out.type}::${resolvedTmdb}:::0:${se}:${ep}`, out, RESOLVE_TTL_MS);
        resolveCache.set(`v1:any::${resolvedTmdb}:::0:${se}:${ep}`, out, RESOLVE_TTL_MS);
      }
      if (resolvedImdb) {
        resolveCache.set(`v1:${normType || 'any'}:${String(resolvedImdb).toLowerCase()}:::0:${se}:${ep}`, out, RESOLVE_TTL_MS);
      }
    }
    return out;
  };

  const baseResult = await singleFlight(`hdplay4u:${key}${forceRefresh ? ':r' : ''}`, resolveCore);
  return formatResolveResponse(baseResult, { proxyBase, lang, quality });
}

function formatResolveResponse(baseResult, { proxyBase = '', lang = '', quality = '' } = {}) {
  if (!baseResult) return { ok: false, provider: 'hdplay4u', servers: [], streams: [], languages: [], qualities: [] };

  const wantLang = String(lang || '').toLowerCase().trim();
  const wantQuality = String(quality || '').toLowerCase().trim();

  const allLangs = new Map();
  const allQuals = new Map();
  const allSubs = new Map();
  const servers = [];

  const thumbProxyBase = proxyBase ? proxyBase.replace(/\/master\.m3u8$/, '/proxy') : '';

  const streams = (baseResult.streams || []).map((s, idx) => {
    const masterProxyUrl = attachProxy(s.masterUrl, proxyBase);
    const thumbsVttProxy = attachProxy(s.thumbsVttUrl, thumbProxyBase) || s.thumbsVttUrl || '';
    const thumbsSpriteProxy = attachProxy(s.thumbsSpriteUrl, thumbProxyBase) || s.thumbsSpriteUrl || '';
    const variants = (s.variants || []).map((v) => ({ ...v, proxyUrl: attachProxy(v.rawUrl, proxyBase) }));
    const audioTracks = (s.audioTracks || []).map((a) => ({ ...a, proxyUrl: attachProxy(a.rawUrl, proxyBase) }));
    const subtitles = (s.subtitles || []).map((sub) => ({ ...sub, proxyUrl: attachProxy(sub.rawUrl, proxyBase) }));
    const qualities = (s.qualities || []).map((q) => ({ ...q, proxyUrl: attachProxy(q.rawUrl, proxyBase) }));

    for (const l of s.languages || []) {
      const k = `${l.code}|${l.name.toLowerCase()}`;
      if (!allLangs.has(k)) allLangs.set(k, l);
    }
    for (const q of qualities) {
      const k = String(q.label || q.slug || q.height || '').toLowerCase();
      if (!allQuals.has(k) || q.bandwidth > (allQuals.get(k).bandwidth || 0)) allQuals.set(k, q);
    }
    for (const sub of subtitles) {
      const k = `${sub.lang}|${sub.name}`;
      if (!allSubs.has(k)) allSubs.set(k, sub);
    }

    const langNames = (s.languages || []).map((l) => l.name || l.code).filter(Boolean);
    const topQ = qualities[0]?.label || '';
    const langMatch = !wantLang || (s.languages || []).some((l) => l.code === wantLang || l.name.toLowerCase().includes(wantLang));
    const qualMatch = !wantQuality || qualities.some((q) => String(q.slug || q.label).toLowerCase() === wantQuality);

    if (langMatch && qualMatch) {
      const variantMatch = wantQuality
        ? variants.find((v) => v.quality.toLowerCase() === wantQuality || v.label.toLowerCase() === wantQuality)
        : null;
      servers.push({
        label: s.label || langNames.join(', ') || `Stream ${idx + 1}`,
        languages: langNames,
        languageDetails: s.languages,
        quality: topQ || 'HD',
        qualities: qualities.map((q) => q.label || q.slug).filter(Boolean),
        url: variantMatch ? (variantMatch.proxyUrl || variantMatch.rawUrl) : (masterProxyUrl || s.masterUrl),
        masterUrl: masterProxyUrl || s.masterUrl,
        rawUrl: variantMatch?.rawUrl || s.masterUrl,
        kind: 'hls',
        subtitles,
        ...(thumbsVttProxy ? { thumbsVttUrl: thumbsVttProxy } : {}),
        ...(thumbsSpriteProxy ? { thumbsSpriteUrl: thumbsSpriteProxy } : {}),
        referer: `${baseUrl()}/`,
      });
    }

    return {
      id: s.id,
      label: s.label || (s.versionSlug || `Stream ${idx + 1}`),
      versionSlug: s.versionSlug,
      printName: s.printName,
      hasImax: s.hasImax,
      url: masterProxyUrl || s.masterUrl,
      rawUrl: s.masterUrl,
      referer: `${baseUrl()}/`,
      thumbsVttUrl: thumbsVttProxy,
      thumbsSpriteUrl: thumbsSpriteProxy,
      languages: s.languages,
      qualities,
      audioTracks,
      variants,
      subtitles,
    };
  });

  const languages = [...allLangs.values()];
  const qualities = [...allQuals.values()].sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bandwidth || 0) - (a.bandwidth || 0));
  const subtitles = [...allSubs.values()];

  return {
    ...baseResult,
    languages,
    qualities,
    subtitles,
    servers,
    streams,
  };
}

// ── HTTP Routes ─────────────────────────────────────────────────────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Origin, Accept, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
};

// Keep ".m3u8" in the manifest URL so VideoPlayer & native HLS always load it via HLS.
const proxyBaseOf = (req) => `${req.headers['x-forwarded-proto'] || req.protocol || 'https'}://${req.get('host')}${req.baseUrl}/master.m3u8`;

// GET /api/hdplay4u/resolve?imdb=...&tmdb=...&title=...&year=...&type=movie|tv&season=1&episode=1[&lang=][&quality=]
router.get('/resolve', async (req, res) => {
  try {
    const imdbId = String(req.query.imdb || req.query.imdbId || '').trim();
    const tmdbId = String(req.query.tmdb || req.query.tmdbId || req.query.id || '').trim();
    const title = String(req.query.title || req.query.q || '').trim();
    const year = req.query.year || '';
    const type = String(req.query.type || req.query.t || '').toLowerCase();
    const season = req.query.season || req.query.se || req.query.s || 1;
    const episode = req.query.episode || req.query.ep || req.query.e || 1;
    const lang = String(req.query.lang || '').trim();
    const quality = String(req.query.quality || '').trim();
    const forceRefresh = req.query.refresh === '1' || req.query.forceRefresh === '1';

    if (!imdbId && !tmdbId && !title) {
      return res.status(400).json({ ok: false, error: 'imdb, tmdb, or title query parameter is required' });
    }

    const out = await resolveHdplay4u({
      imdbId,
      tmdbId,
      title,
      year,
      type,
      season,
      episode,
      lang,
      quality,
      proxyBase: proxyBaseOf(req),
      forceRefresh,
    });
    res.set('Cache-Control', 'no-store');
    res.json(out);
  } catch (err) {
    res.status(502).json({ ok: false, error: String(err?.message || err) });
  }
});

// GET /api/hdplay4u/latest?pages=1 -> inspect parsed latest catalog from https://hdplay4u.tv/?cat=latest
router.get('/latest', async (req, res) => {
  try {
    const pages = Math.min(5, Math.max(1, Number(req.query.pages) || 1));
    const cards = await fetchLatestHdplay4uCards({ pages });
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ ok: true, count: cards.length, items: cards });
  } catch (err) {
    res.status(502).json({ ok: false, items: [], error: String(err?.message || err) });
  }
});

// GET /api/hdplay4u/search?q=...&type=movie|tv&lang=&genre=&page=1&per_page=30
router.get('/search', async (req, res) => {
  try {
    const out = await searchSite({
      q: String(req.query.q || req.query.query || '').trim(),
      type: String(req.query.type || req.query.t || '').toLowerCase(),
      lang: String(req.query.lang || '').trim(),
      genre: String(req.query.genre || '').trim(),
      industry: String(req.query.industry || '').trim(),
      tag: String(req.query.tag || '').trim(),
      page: req.query.page || 1,
      perPage: req.query.per_page || req.query.perPage || 30,
    });
    res.set('Cache-Control', 'public, max-age=300');
    res.json(out);
  } catch (err) {
    res.status(502).json({ ok: false, items: [], error: String(err?.message || err) });
  }
});

// ── Hourly latest catalog sync & auto-pinning (`https://hdplay4u.tv/?cat=latest`) ──
const latestSyncStatus = {
  running: false,
  lastRunAt: null,
  durationMs: 0,
  found: 0,
  pinned: 0,
  alreadyPinned: 0,
  warmed: 0,
  failed: 0,
  error: '',
};

let hdplay4uNotifier = null;
export const setHdplay4uNotifier = (fn) => {
  hdplay4uNotifier = typeof fn === 'function' ? fn : null;
};

const LANG_NAME_MAP = {
  hi: 'Hindi', hin: 'Hindi', hindi: 'Hindi',
  ta: 'Tamil', tam: 'Tamil', tamil: 'Tamil',
  te: 'Telugu', tel: 'Telugu', telugu: 'Telugu',
  ml: 'Malayalam', mal: 'Malayalam', malayalam: 'Malayalam',
  kn: 'Kannada', kan: 'Kannada', kannada: 'Kannada',
  en: 'English', eng: 'English', english: 'English',
  bn: 'Bengali', ben: 'Bengali', bengali: 'Bengali',
  mr: 'Marathi', mar: 'Marathi', marathi: 'Marathi',
  pa: 'Punjabi', pun: 'Punjabi', punjabi: 'Punjabi',
  gu: 'Gujarati', guj: 'Gujarati', gujarati: 'Gujarati',
  ko: 'Korean', kor: 'Korean', korean: 'Korean',
  ja: 'Japanese', jpn: 'Japanese', japanese: 'Japanese',
  es: 'Spanish', spa: 'Spanish', spanish: 'Spanish',
  fr: 'French', fre: 'French', french: 'French',
};

function normLangs(arr = []) {
  const out = [];
  for (const raw of Array.isArray(arr) ? arr : []) {
    const s = String(raw || '').trim();
    if (!s || /^(?:n\/a|unknown|none|null|-)$/i.test(s)) continue;
    const mapped = LANG_NAME_MAP[s.toLowerCase()] || (s.length > 2 ? s[0].toUpperCase() + s.slice(1) : s.toUpperCase());
    if (mapped && !out.includes(mapped)) out.push(mapped);
  }
  return out;
}

const HD4U_QUAL_ORDER = ['480p', '720p', '1080p', '4K'];
function normQuals(arr = []) {
  const found = new Set();
  for (const raw of Array.isArray(arr) ? arr : []) {
    const s = String(raw || '').toLowerCase();
    if (/\b480p?\b/.test(s)) found.add('480p');
    if (/\b720p?\b/.test(s)) found.add('720p');
    if (/\b1080p?\b/.test(s)) found.add('1080p');
    if (/\b(2160p|4k)\b/.test(s)) found.add('4K');
  }
  return [...found].sort((a, b) => HD4U_QUAL_ORDER.indexOf(a) - HD4U_QUAL_ORDER.indexOf(b));
}

function slugifyTitle(title = '', year = '') {
  const base = String(title || '').toLowerCase()
    .replace(/&/g, ' and ').normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const yr = String(year || '').match(/^(?:19|20)\d{2}$/) ? String(year) : '';
  return yr && !base.endsWith(`-${yr}`) ? `${base}-${yr}` : base;
}

export function getHdplay4uLatestSyncStatus() {
  return { ...latestSyncStatus };
}

function decodeHtml(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .trim();
}

function extractAttr(attrText, name) {
  const m = String(attrText || '').match(new RegExp(`${name}="([^"]*)"`, 'i'));
  return m ? decodeHtml(m[1]) : '';
}

export async function fetchLatestHdplay4uCards({ pages = 2 } = {}) {
  const totalPages = Math.min(5, Math.max(1, Number(pages) || 2));
  const seen = new Set();
  const out = [];

  for (let p = 1; p <= totalPages; p += 1) {
    const pageUrl = p === 1 ? '/?cat=latest' : `/?cat=latest&page=${p}`;
    const res = await fetchSiteText(pageUrl, 15000).catch(() => null);
    if (!res?.ok || !res.text) break;

    const cardRe = /<article\b([^>]*)>[\s\S]*?<a\b[^>]*class="poster-link"[^>]*href="(\/(?:watch|series)\/(tt\d+))"[^>]*aria-label="([^"]*)"/gi;
    let match;
    let matchedOnPage = 0;
    while ((match = cardRe.exec(res.text)) !== null) {
      matchedOnPage += 1;
      const attrs = match[1] || '';
      const rawWatchPath = match[2];
      const imdbId = match[3].toLowerCase();
      if (seen.has(imdbId)) continue;
      seen.add(imdbId);

      const type = rawWatchPath.startsWith('/series/') ? 'tv' : 'movie';
      const title = extractAttr(attrs, 'data-title') || decodeHtml(match[4] || '');
      const year = yearOf(extractAttr(attrs, 'data-year')) || 0;
      const languages = extractAttr(attrs, 'data-langs')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const qStr = extractAttr(attrs, 'data-quality');
      const qualities = qStr ? qStr.split(',').map((s) => s.trim()).filter(Boolean) : [];

      out.push({
        imdbId,
        watchPath: rawWatchPath.replace(/\/s-\d+\/ep-\d+$/i, ''),
        type,
        title,
        year,
        languages,
        qualities,
      });
    }
    if (matchedOnPage === 0) break;
  }
  return out;
}

async function findTmdbByImdb(imdbId, typeHint = '') {
  if (!/^tt\d+$/i.test(imdbId || '') || !TMDB_API_KEY) return null;
  const cleanImdb = imdbId.toLowerCase();
  const cacheKey = `find:${cleanImdb}`;
  const cached = tmdbCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const r = await fetch(
      `https://api.themoviedb.org/3/find/${cleanImdb}?api_key=${TMDB_API_KEY}&external_source=imdb_id`,
      { signal: AbortSignal.timeout(10000) }
    );
    if (!r.ok) return null;
    const d = await r.json();
    const movieHit = Array.isArray(d?.movie_results) ? d.movie_results[0] : null;
    const tvHit = Array.isArray(d?.tv_results) ? d.tv_results[0] : null;
    const pick = typeHint === 'tv' ? (tvHit || movieHit) : (typeHint === 'movie' ? (movieHit || tvHit) : (movieHit || tvHit));
    if (!pick?.id) {
      tmdbCache.set(cacheKey, null, 15 * 60_000);
      return null;
    }
    const kind = pick === tvHit ? 'tv' : 'movie';
    const out = {
      tmdbId: Number(pick.id),
      type: kind,
      title: pick.title || pick.name || '',
      year: yearOf(pick.release_date || pick.first_air_date) || 0,
    };
    tmdbCache.set(cacheKey, out, TMDB_TTL_MS);
    return out;
  } catch {
    return null;
  }
}

/**
 * Fetches latest titles from `https://hdplay4u.tv/?cat=latest`, resolves each
 * new title's TMDB ID + languages + qualities + seasons, warms caches, and pins
 * them in MongoDB (`ProviderMapping` with `status: 'pinned'`, `source: 'import'`)
 * so first-time user requests resolve without search/TMDB latency.
 */
export async function syncLatestHdplay4u({ pages = 2, warmLimit = 20, force = false } = {}) {
  return singleFlight('hdplay4u:sync-latest', async () => {
    const startedAt = Date.now();
    latestSyncStatus.running = true;
    latestSyncStatus.error = '';
    const stats = {
      ok: true,
      found: 0,
      pinned: 0,
      alreadyPinned: 0,
      warmed: 0,
      failed: 0,
      durationMs: 0,
    };

    try {
      const cards = await fetchLatestHdplay4uCards({ pages });
      stats.found = cards.length;
      if (!cards.length) {
        stats.durationMs = Date.now() - startedAt;
        Object.assign(latestSyncStatus, { ...stats, running: false, lastRunAt: new Date() });
        return stats;
      }

      const imdbIds = cards.map((c) => c.imdbId);
      const watchPaths = cards.map((c) => c.watchPath);
      const existingDocs = await ProviderMapping.find({
        provider: 'hdplay4u',
        $or: [{ 'keys.imdbId': { $in: imdbIds } }, { 'keys.watchPath': { $in: watchPaths } }],
      }).lean().catch(() => []);

      const existingByImdb = new Map();
      for (const doc of existingDocs) {
        const di = String(doc?.keys?.imdbId || '').toLowerCase();
        if (di) existingByImdb.set(di, doc);
        const wpMatch = String(doc?.keys?.watchPath || '').match(/\/(tt\d+)/i);
        if (wpMatch && !existingByImdb.has(wpMatch[1].toLowerCase())) {
          existingByImdb.set(wpMatch[1].toLowerCase(), doc);
        }
      }

      const notifyEvents = [];

      const processCard = async (card, idx) => {
        const existing = existingByImdb.get(card.imdbId);
        const isAlreadyCompletePin = Boolean(
          existing
          && existing.status === 'pinned'
          && existing.tmdbId
          && existing.keys?.watchPath
          && existing.keys?.imdbId
        );

        if (isAlreadyCompletePin && !force) {
          stats.alreadyPinned += 1;
          let warmedDoc = null;
          // Keep top fresh titles warm in resolveCache without redundant Mongo writes
          if (idx < warmLimit) {
            const warmKey = `v1:${existing.type}::${existing.tmdbId}:::0:1:1`;
            if (!resolveCache.get(warmKey)) {
              const warmed = await resolveHdplay4u({
                imdbId: card.imdbId,
                tmdbId: String(existing.tmdbId),
                title: existing.matchedTitle || card.title,
                year: existing.matchedYear || card.year || 0,
                type: existing.type || card.type,
                season: 1,
                episode: 1,
              }).catch(() => null);
              if (warmed?.ok) {
                stats.warmed += 1;
                warmedDoc = warmed;
              }
            }
          }

          // Detect newly added languages, qualities, or seasons on already-pinned titles
          const prevLangs = normLangs(existing.keys?.languages || []);
          const prevQuals = normQuals(existing.keys?.qualities || []);
          const prevSeasons = Array.isArray(existing.keys?.seasons) ? existing.keys.seasons : [];

          const nextLangs = normLangs([
            ...prevLangs,
            ...(warmedDoc?.languages?.map((l) => l.name || l.code) || []),
            ...(card.languages || []),
          ]);
          const nextQuals = normQuals([
            ...prevQuals,
            ...(warmedDoc?.qualities?.map((q) => q.label || q.slug) || []),
            ...(card.qualities || []),
          ]);
          const nextSeasons = (existing.type === 'tv' && warmedDoc?.seasons)
            ? Object.values(warmedDoc.seasons).sort((a, b) => a.number - b.number).map((s) => `S${s.number} (${s.episodes.length} eps)`)
            : prevSeasons;

          const addedLangs = nextLangs.filter((l) => !prevLangs.includes(l));
          const addedQuals = nextQuals.filter((q) => !prevQuals.includes(q));
          const addedSeasons = nextSeasons.filter((s) => !prevSeasons.includes(s));

          if (addedLangs.length || addedQuals.length || addedSeasons.length) {
            await saveMapping({
              tmdbId: existing.tmdbId,
              title: existing.matchedTitle || card.title,
              year: existing.matchedYear || card.year || 0,
              type: existing.type || card.type,
              provider: 'hdplay4u',
              keys: {
                ...existing.keys,
                languages: nextLangs,
                qualities: nextQuals,
                seasons: nextSeasons,
              },
              matchedTitle: existing.matchedTitle || card.title,
              matchedYear: existing.matchedYear || card.year || 0,
              matchScore: 1,
              source: existing.source || 'import',
              status: 'pinned',
              dubsChecked: nextLangs.length > 0,
            }).catch(() => {});

            const parts = [];
            if (addedLangs.length) parts.push(`${addedLangs.join(', ')} audio`);
            if (addedQuals.length) parts.push(addedQuals.join(', '));
            if (addedSeasons.length) parts.push(addedSeasons.slice(-2).join(', '));
            const title = existing.matchedTitle || card.title;
            const year = existing.matchedYear || card.year || '';
            notifyEvents.push({
              kind: 'update',
              changeNote: `Added: ${parts.join(' · ')}`,
              epTag: nextSeasons.length ? nextSeasons[nextSeasons.length - 1] : '',
              item: {
                title,
                year: year ? String(year) : '',
                slug: slugifyTitle(title, year),
                tmdb_id: Number(existing.tmdbId),
                content_type: existing.type || card.type || 'movie',
                languages: nextLangs,
                qualities: nextQuals,
              },
            });
          }
          return;
        }

        // Preserve manual admin pins untouched if somehow partial
        if (existing?.status === 'pinned' && existing?.source === 'admin') {
          stats.alreadyPinned += 1;
          return;
        }

        // Lookup TMDB ID & metadata from hdplay4u search DB first, falling back to TMDB find
        let tmdbId = existing?.tmdbId || null;
        let searchItem = null;
        if (!tmdbId || force) {
          const sr = await searchSite({
            q: card.imdbId,
            type: card.type === 'tv' ? 'series' : 'movie',
            perPage: 10,
          }).catch(() => null);
          searchItem = (sr?.items || []).find((it) => String(it?.imdb_id || '').toLowerCase() === card.imdbId)
            || (sr?.items || [])[0]
            || null;
          if (searchItem?.tmdb_id) tmdbId = Number(searchItem.tmdb_id) || tmdbId;
        }

        let tmdbFallback = null;
        if (!tmdbId) {
          tmdbFallback = await findTmdbByImdb(card.imdbId, card.type);
          if (tmdbFallback?.tmdbId) tmdbId = tmdbFallback.tmdbId;
        }

        const resolvedType = (searchItem?.media_type === 'series' || existing?.type === 'tv' || card.type === 'tv') ? 'tv' : 'movie';
        const hintTitle = card.title || searchItem?.title || tmdbFallback?.title || existing?.matchedTitle || '';
        const hintYear = card.year || yearOf(searchItem?.year || searchItem?.release_date) || tmdbFallback?.year || existing?.matchedYear || 0;

        const out = await resolveHdplay4u({
          imdbId: card.imdbId,
          tmdbId: tmdbId ? String(tmdbId) : '',
          title: hintTitle,
          year: hintYear,
          type: resolvedType,
          season: 1,
          episode: 1,
          forceRefresh: true,
        }).catch(() => null);

        const finalTmdb = out?.tmdbId || tmdbId || null;
        const finalTitle = out?.title || hintTitle;
        const finalYear = out?.year || hintYear || null;
        const finalType = out?.type || resolvedType;
        if (!finalTmdb && !finalTitle) {
          stats.failed += 1;
          return;
        }
        if (!out?.ok && !searchItem && !finalTmdb) {
          stats.failed += 1;
          return;
        }

        const outLangs = out?.languages?.map((l) => l.name || l.code).filter(Boolean) || [];
        const searchLangs = Array.isArray(searchItem?.langs) ? searchItem.langs : [];
        const languages = outLangs.length ? outLangs : (searchLangs.length ? searchLangs : card.languages);

        const outQuals = out?.qualities?.map((q) => q.label || q.slug).filter(Boolean) || [];
        const searchQuals = Array.isArray(searchItem?.qualities) ? searchItem.qualities : [];
        const qualities = outQuals.length ? outQuals : (searchQuals.length ? searchQuals : card.qualities);

        const seasons = finalType === 'tv' && out?.seasons
          ? Object.values(out.seasons).sort((a, b) => a.number - b.number).map((s) => `S${s.number} (${s.episodes.length} eps)`)
          : (existing?.keys?.seasons || []);

        const watchPath = (() => {
          if (out?.watchUrl) {
            try { return new URL(out.watchUrl).pathname.replace(/\/s-\d+\/ep-\d+$/i, ''); } catch { /* ignore */ }
          }
          return String(searchItem?.watch || card.watchPath).replace(/\/s-\d+\/ep-\d+$/i, '');
        })();

        await saveMapping({
          tmdbId: finalTmdb,
          title: finalTitle,
          year: finalYear || 0,
          type: finalType,
          provider: 'hdplay4u',
          keys: {
            imdbId: card.imdbId,
            watchPath,
            languages,
            qualities,
            seasons,
          },
          matchedTitle: finalTitle,
          matchedYear: finalYear,
          matchScore: 1,
          source: 'import',
          status: 'pinned',
          dubsChecked: languages.length > 0,
        });
        stats.pinned += 1;
        if (out?.ok) stats.warmed += 1;

        if (finalTmdb) {
          const normL = normLangs(languages);
          const normQ = normQuals(qualities);
          const prevL = normLangs(existing?.keys?.languages || []);
          const prevQ = normQuals(existing?.keys?.qualities || []);
          const isNewPin = !existing || existing.status !== 'pinned';
          const addedL = normL.filter((l) => !prevL.includes(l));
          const addedQ = normQ.filter((q) => !prevQ.includes(q));

          if (isNewPin || addedL.length || addedQ.length) {
            const parts = [];
            if (!isNewPin && addedL.length) parts.push(`${addedL.join(', ')} audio`);
            if (!isNewPin && addedQ.length) parts.push(addedQ.join(', '));
            notifyEvents.push({
              kind: isNewPin ? 'new' : 'update',
              changeNote: parts.length ? `Added: ${parts.join(' · ')}` : '',
              epTag: seasons.length ? seasons[seasons.length - 1] : '',
              item: {
                title: finalTitle,
                year: finalYear ? String(finalYear) : '',
                slug: slugifyTitle(finalTitle, finalYear),
                tmdb_id: Number(finalTmdb),
                content_type: finalType || 'movie',
                languages: normL,
                qualities: normQ,
              },
            });
          }
        }
      };

      // Gentle concurrency of 2 to avoid rate-limiting hdplay4u / TMDB
      let cursor = 0;
      const workers = Array.from({ length: 2 }, async () => {
        while (cursor < cards.length) {
          const i = cursor;
          cursor += 1;
          await processCard(cards[i], i).catch(() => { stats.failed += 1; });
          await new Promise((r) => setTimeout(r, 150));
        }
      });
      await Promise.all(workers);

      stats.durationMs = Date.now() - startedAt;
      Object.assign(latestSyncStatus, { ...stats, running: false, lastRunAt: new Date() });
      console.log(
        `📌 HDPlay4u latest sync: found=${stats.found}, newlyPinned=${stats.pinned}, alreadyPinned=${stats.alreadyPinned}, warmed=${stats.warmed}, failed=${stats.failed} (${stats.durationMs}ms)`
      );
      // Guard against flooding on a completely cold/empty ProviderMapping table
      const isColdBootstrap = stats.alreadyPinned === 0 && notifyEvents.length > 10;
      if (notifyEvents.length && !isColdBootstrap && hdplay4uNotifier) {
        Promise.resolve(hdplay4uNotifier(notifyEvents))
          .catch((e) => console.warn('   hdplay4uNotifier failed:', e.message));
      }
      return stats;
    } catch (err) {
      stats.ok = false;
      stats.durationMs = Date.now() - startedAt;
      Object.assign(latestSyncStatus, {
        ...stats,
        running: false,
        lastRunAt: new Date(),
        error: String(err?.message || err),
      });
      return stats;
    }
  });
}

router.options(['/proxy', '/master.m3u8', '/playlist.m3u8'], (_req, res) => {
  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));
  res.status(204).end();
});

export function rewriteHdplay4uM3u8(rawText, finalUrl, req, root) {
  const proxy = proxyBaseOf(req);
  const segProxy = proxy.replace(/\/master\.m3u8$/, '/proxy');
  // Do NOT default to jtv-proxy Worker: HDPlay4u CDNs (uprising.best) issue 403 Cloudflare
  // challenges against Cloudflare Worker IPs, which failed browser playback and marked mappings stale.
  const workerBase = (process.env.HDPLAY4U_SEGMENT_WORKER || '').trim();
  const isMaster = /#EXT-X-(?:STREAM-INF|MEDIA):/.test(rawText);
  const isSub = req.query.sub === '1';
  const hasByterange = /#EXT-X-BYTERANGE:/i.test(rawText);

  const wrapManifest = (u, extra = '') => {
    try { return `${proxy}?url=${encodeURIComponent(new URL(u, finalUrl).href)}${extra}`; } catch { return u; }
  };
  const wrapSegment = (u) => {
    try {
      const abs = new URL(u, finalUrl).href;
      if (isSub || !workerBase || hasByterange) {
        return `${segProxy}?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(`${root}/`)}`;
      }
      return `${workerBase}?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(`${root}/`)}`;
    } catch { return u; }
  };

  return rawText.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#EXT-X-MEDIA:')) {
      const tag = /TYPE=SUBTITLES/i.test(trimmed) ? '&sub=1' : '';
      return line.replace(/URI="([^"]+)"/g, (_m, u) => `URI="${wrapManifest(u, tag)}"`);
    }
    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_m, u) => `URI="${isMaster ? wrapManifest(u) : wrapSegment(u)}"`);
    }
    return isMaster ? wrapManifest(trimmed) : wrapSegment(trimmed);
  }).join('\n');
}

function rewriteHdplay4uVtt(rawText, finalUrl, req, root) {
  const proxy = proxyBaseOf(req).replace(/\/master\.m3u8$/, '/proxy');
  const workerBase = (process.env.HDPLAY4U_SEGMENT_WORKER || '').trim();
  const wrapThumb = (u) => {
    try {
      const [rawPath, frag] = String(u).split('#');
      const abs = new URL(rawPath.trim(), finalUrl).href;
      const proxied = workerBase
        ? `${workerBase}?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(`${root}/`)}`
        : `${proxy}?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(`${root}/`)}`;
      return frag ? `${proxied}#${frag}` : proxied;
    } catch { return u; }
  };

  return rawText.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (/^(?:WEBVTT\b|NOTE\b|STYLE\b|REGION\b)/i.test(trimmed)) return line;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->/.test(trimmed)) return line;
    if (/(?:#xywh=|https?:\/\/|\.(?:jpe?g|png|webp|avif|gif|css|html|js)(?:[?#]|$))/i.test(trimmed)) {
      return wrapThumb(trimmed);
    }
    return line;
  }).join('\n');
}

function sniffImageContentType(headBuf, rawCt) {
  if (headBuf.length >= 3 && headBuf[0] === 0xff && headBuf[1] === 0xd8 && headBuf[2] === 0xff) return 'image/jpeg';
  if (headBuf.length >= 4 && headBuf[0] === 0x89 && headBuf[1] === 0x50 && headBuf[2] === 0x4e && headBuf[3] === 0x47) return 'image/png';
  if (headBuf.length >= 12 && headBuf.subarray(0, 4).toString('ascii') === 'RIFF' && headBuf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return /^(video|audio|image)\//i.test(rawCt) || rawCt === 'application/octet-stream' ? rawCt : 'application/octet-stream';
}

// GET /api/hdplay4u/master.m3u8?url=<encoded> (and /playlist.m3u8, /proxy aliases)
// Injects Referer: https://hdplay4u.tv/ and inspects initial bytes so HLS
// playlists served under decoy extensions (.jpg, .png, .css, .html, .js) are
// still rewritten cleanly while media segments stream via Cloudflare Worker.
router.get(['/proxy', '/master.m3u8', '/playlist.m3u8'], async (req, res) => {
  let targetUrl = String(req.query.url || '').trim();
  try { targetUrl = decodeURIComponent(targetUrl); } catch { /* already decoded */ }
  if (!/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).json({ error: 'Missing/invalid ?url=' });
  }

  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));

  const rawRoot = baseUrl();
  const refParam = String(req.query.ref || '').trim();
  const root = /^https?:\/\/[^/]*hdplay4u\.[a-z]+/i.test(refParam)
    ? (() => { try { return new URL(refParam).origin; } catch { return rawRoot; } })()
    : rawRoot;
  // Serve recently parsed master / VOD playlists immediately from L1 memory
  const cachedRaw = masterRawCache.get(targetUrl);
  if (cachedRaw?.rawText) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Hdplay4u-Cache', 'HIT');
    return res.status(200).send(rewriteHdplay4uM3u8(cachedRaw.rawText, cachedRaw.finalUrl || targetUrl, req, root));
  }
  const cachedVtt = vttCache.get(targetUrl);
  if (cachedVtt?.rawText) {
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=1800');
    res.setHeader('X-Hdplay4u-Cache', 'HIT');
    return res.status(200).send(rewriteHdplay4uVtt(cachedVtt.rawText, cachedVtt.finalUrl || targetUrl, req, root));
  }

  const upHeaders = {
    'User-Agent': UA,
    Referer: `${root}/`,
    Origin: root,
    Accept: '*/*',
  };
  if (req.headers.range) upHeaders.Range = req.headers.range;

  try {
    const upstream = await fetch(targetUrl, {
      headers: upHeaders,
      redirect: 'follow',
      signal: AbortSignal.timeout(30000),
    });

    const finalUrl = upstream.url || targetUrl;
    if (/^https?:\/\/(www\.)?google\.com/i.test(finalUrl)) {
      upstream.body?.cancel().catch(() => {});
      return res.status(502).json({ error: 'Upstream rejected referrer' });
    }
    if (upstream.status >= 400 || !upstream.body) {
      upstream.body?.cancel().catch(() => {});
      return res.status(upstream.status || 502).end();
    }

    const reader = upstream.body.getReader();
    let aborted = false;
    req.on('close', () => {
      aborted = true;
      reader.cancel().catch(() => {});
    });

    const first = await reader.read();
    if (first.done || !first.value) {
      return res.status(upstream.status).end();
    }

    const headBuf = Buffer.from(first.value);
    const prefix = headBuf.subarray(0, Math.min(headBuf.length, 32)).toString('utf8').replace(/^\uFEFF/, '').trimStart();

    if (prefix.startsWith('#EXTM3U')) {
      const chunks = [headBuf];
      let total = headBuf.length;
      while (total < MAX_PLAYLIST_BYTES) {
        const next = await reader.read();
        if (next.done || !next.value) break;
        const b = Buffer.from(next.value);
        total += b.length;
        chunks.push(b);
      }
      const rawText = Buffer.concat(chunks).toString('utf8');
      if (/#EXT-X-(?:STREAM-INF|MEDIA|ENDLIST)/i.test(rawText)) {
        masterRawCache.set(targetUrl, { rawText, finalUrl }, 2 * 60_000);
      }
      const rewritten = rewriteHdplay4uM3u8(rawText, finalUrl, req, root);

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(rewritten);
    }

    const isVtt = prefix.startsWith('WEBVTT');
    if (isVtt) {
      const chunks = [headBuf];
      let total = headBuf.length;
      while (total < MAX_PLAYLIST_BYTES) {
        const next = await reader.read();
        if (next.done || !next.value) break;
        const b = Buffer.from(next.value);
        total += b.length;
        chunks.push(b);
      }
      const rawText = Buffer.concat(chunks).toString('utf8');
      vttCache.set(targetUrl, { rawText, finalUrl });
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=1800');
      return res.status(200).send(rewriteHdplay4uVtt(rawText, finalUrl, req, root));
    }

    const rawCt = upstream.headers.get('content-type') || '';
    const ct = sniffImageContentType(headBuf, rawCt);

    res.setHeader('Content-Type', ct);
    const cl = upstream.headers.get('content-length');
    const ar = upstream.headers.get('accept-ranges');
    const cr = upstream.headers.get('content-range');
    if (cl) res.setHeader('Content-Length', cl);
    if (ar) res.setHeader('Accept-Ranges', ar);
    if (cr) res.setHeader('Content-Range', cr);
    res.status(upstream.status);

    if (!res.write(headBuf)) await once(res, 'drain');
    while (!aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) await once(res, 'drain');
    }
    if (!aborted) res.end();
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: String(err?.message || err) });
    else res.end();
  }
});

export default router;
