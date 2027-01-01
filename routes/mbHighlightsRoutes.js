// =====================================================================
// MovieBox Sports / Cricket Highlights (moviebox26.com + TV APK CDN)
//
// Reads MovieBox Cricket highlight videos from:
//   https://h5-api.aoneroom.com/wefeed-h5api-bff/sport/highlight-video-v2?sportType=cricket
// And resolves playable CORS-open 1080p MP4 links through MovieBox TV APK's
// /wefeed-tv-bff/subject/play-info/v2 (bcdnt.hakunaymatata.com, no Referer needed,
// zero VPS bandwidth).
// =====================================================================
import express from 'express';
import { domainOf } from '../utils/siteDomains.js';
import { fetchTvSubjectResources } from './mbHlsRoutes.js';

const router = express.Router();

const H5_API = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const LIST_TTL_MS = 10 * 60_000;
const PLAY_TTL_MS = 2 * 3600_000;

const _listCache = new Map(); // sportType -> { at, items }
const _playCache = new Map(); // subjectId -> { at, data }
const _inFlight = new Map();

function singleFlight(key, fn) {
  if (_inFlight.has(key)) return _inFlight.get(key);
  const p = Promise.resolve().then(fn).finally(() => _inFlight.delete(key));
  _inFlight.set(key, p);
  return p;
}

function mbReferer() {
  try {
    const b = domainOf('movibox');
    if (b) return b.endsWith('/') ? b : `${b}/`;
  } catch { /* fallback below */ }
  return 'https://moviebox26.com/';
}

export function normalizeMovieboxHighlightList(items = [], sportType = 'cricket') {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const id = raw?.subjectId ? String(raw.subjectId) : '';
    const title = String(raw?.title || '').trim();
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    const vAddr = raw?.trailer?.videoAddress || {};
    out.push({
      subjectId: id,
      sportType: String(sportType || 'cricket'),
      title,
      description: String(raw?.description || '').trim(),
      releaseDate: String(raw?.releaseDate || ''),
      duration: Number(raw?.duration || vAddr?.duration || 0) || 0,
      genre: String(raw?.genre || ''),
      cover: String(raw?.cover?.url || raw?.trailer?.cover?.url || ''),
      detailPath: String(raw?.detailPath || ''),
      width: Number(vAddr?.width || 0) || 0,
      height: Number(vAddr?.height || 0) || 0,
      hasResource: raw?.hasResource !== false,
    });
  }
  return out;
}

export async function fetchMovieboxHighlights(sportType = 'cricket', { force = false } = {}) {
  const sport = sportType === 'football' ? 'football' : 'cricket';
  const cached = _listCache.get(sport);
  if (!force && cached && Date.now() - cached.at < LIST_TTL_MS) {
    return cached.items;
  }
  return singleFlight(`mb:hi:${sport}`, async () => {
    const again = _listCache.get(sport);
    if (!force && again && Date.now() - again.at < LIST_TTL_MS) return again.items;
    const ref = mbReferer();
    const origin = ref.replace(/\/$/, '');
    const res = await fetch(`${H5_API}/sport/highlight-video-v2?sportType=${encodeURIComponent(sport)}&page=1&perPage=100`, {
      headers: { Accept: 'application/json', 'User-Agent': UA, Origin: origin, Referer: ref },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json().catch(() => null);
    const items = normalizeMovieboxHighlightList(json?.data?.items || [], sport);
    if (items.length || !cached) {
      _listCache.set(sport, { at: Date.now(), items });
      return items;
    }
    return cached.items;
  });
}

export async function resolveMovieboxHighlightPlay(subjectId) {
  const id = String(subjectId || '').trim();
  if (!/^\d{5,30}$/.test(id)) return null;
  const hit = _playCache.get(id);
  if (hit && Date.now() - hit.at < PLAY_TTL_MS) return hit.data;

  return singleFlight(`mb:hi:play:${id}`, async () => {
    const again = _playCache.get(id);
    if (again && Date.now() - again.at < PLAY_TTL_MS) return again.data;
    const resolved = await fetchTvSubjectResources(id);
    const best = resolved?.resources?.[0] || null;
    if (!best?.url) return null;
    const data = {
      ok: true,
      subjectId: id,
      title: resolved.title,
      url: best.url,
      resolution: best.resolution || '',
      duration: best.duration || 0,
      sources: resolved.resources,
    };
    _playCache.set(id, { at: Date.now(), data });
    if (_playCache.size > 400) {
      const oldest = _playCache.keys().next().value;
      if (oldest) _playCache.delete(oldest);
    }
    return data;
  });
}

// ── HTTP Routes ──────────────────────────────────────────────────────────────

router.get('/cricket', async (req, res) => {
  try {
    const items = await fetchMovieboxHighlights('cricket', { force: req.query.refresh === '1' });
    res.set('Cache-Control', 'public, max-age=180, stale-while-revalidate=300');
    res.json({ ok: true, sport: 'cricket', count: items.length, items });
  } catch (err) {
    console.warn('[mb-highlights] /cricket error:', err.message);
    res.status(502).json({ ok: false, sport: 'cricket', count: 0, items: [], error: err.message });
  }
});

router.get('/play', async (req, res) => {
  try {
    const subjectId = String(req.query.subjectId || req.query.id || '').trim();
    if (!subjectId) return res.status(400).json({ ok: false, error: 'Missing subjectId' });
    const data = await resolveMovieboxHighlightPlay(subjectId);
    if (!data) return res.status(404).json({ ok: false, error: 'Highlight stream unavailable' });
    res.set('Cache-Control', 'public, max-age=300');
    res.json(data);
  } catch (err) {
    console.warn('[mb-highlights] /play error:', err.message);
    res.status(502).json({ ok: false, error: err.message });
  }
});

export default router;
