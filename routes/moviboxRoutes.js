// =====================================================================
// MoviBox — every language's streams for one title, for our own use
//
//   GET /?tmdb=<id>[&type=movie|tv][&se=1&ep=1]
//   GET /?title=<name>[&year=2026][&type=movie|tv][&se=&ep=]
//     { title, year, matched: { title, detailPath }, languages: [{
//         language, code, original, subjectId, detailPath,
//         mpd: { url, resolutions, codec, headers } | null,
//         mp4: [{ url, resolution, size, codec, headers }] }] }
//
// Not shown on the site: it is a lookup for finding a title's files, e.g.
// to paste into anchor-ingest. MoviBox posts each language of a film as its
// own title (Original Audio, Hindi dub, Tamil dub…), all listed on any one of
// them, and each with its own streams:
//   • a DASH manifest (HEVC 1080/720/480, one audio track, no DRM), which the
//     CDN serves only with the header X-MB-Token (its "signCookie") and
//     movibox.net as the Referer — on the manifest and every segment;
//   • MP4 files (h264), which need only the Referer.
// The links are signed and run out, so they are fetched when asked for.
// Every reply here lists the headers each link needs.
//
// The site's web client works without an account: its first reply hands out
// a guest token in an x-user header, used as a Bearer from then on; before
// that it sends X-Client-Token, the time and an MD5 of it reversed. The play
// request answers only with the title's own watch page as the Referer.
// =====================================================================

import express from 'express';
import crypto from 'crypto';
import { TMDB_API_KEY } from './tmdbRoutes.js';
import { domainOf } from '../utils/siteDomains.js';
import { getMovieboxSkipShort, registerAnchorConfigCacheClearer } from './anchorServerRoutes.js';
import {
  getMapping, saveMapping, updateMappingKeys, reportMappingFailure, reportMappingSuccess,
  needsRevalidation, singleFlight, makeLookupKey, isTransientError,
  isCircuitOpen, recordTransientFailure, recordTransientSuccess, normTitle,
} from '../utils/providerCache.js';

const router = express.Router();

/* MoviBox's web domain moves when it is blocked; the admin can change it on
   Admin → Source domains (site "movibox"), and it is read here each call. */
const BASE = () => domainOf('movibox');
const API = () => `${BASE()}/wefeed-h5api-bff`;
const HOST = () => { try { return new URL(BASE()).host; } catch { return 'movibox.net'; } };
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const REFERER = () => `${BASE()}/`;

const clientToken = () => {
  const t = Math.floor(Date.now() / 1000);
  return `${t},${crypto.createHash('md5').update(String(t).split('').reverse().join('')).digest('hex')}`;
};

let guest = { token: '', at: 0 };
async function mb(path, { method = 'GET', body, referer = REFERER() } = {}) {
  const headers = {
    Accept: 'application/json', 'content-type': 'application/json',
    'X-Client-Info': JSON.stringify({ timezone: 'Asia/Kolkata' }), 'X-Request-Lang': 'en',
    'User-Agent': UA, Origin: BASE(), Referer: referer,
    ...(guest.token && Date.now() - guest.at < 6 * 3600e3 ? { Authorization: `Bearer ${guest.token}` } : { 'X-Client-Token': clientToken() }),
  };
  const res = await fetch(API() + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const user = res.headers.get('x-user');
  if (user) { try { const t = JSON.parse(user).token; if (t) guest = { token: t, at: Date.now() }; } catch { /* keep the old one */ } }
  const json = await res.json().catch(() => null);
  /* A guest token MoviBox has stopped honouring ("invalid token") is dropped
     and a fresh one fetched, once — before this, every lookup failed until
     the old token was six hours old. */
  if (json && json.code !== 0 && /token/i.test(String(json.message || '')) && guest.token && !mb.retrying) {
    guest = { token: '', at: 0 };
    mb.retrying = true;
    try { await mb(`/home?host=${HOST()}`).catch(() => {}); return await mb(path, { method, body, referer }); }
    finally { mb.retrying = false; }
  }
  if (!json || json.code !== 0) throw new Error(`MoviBox ${path.split('?')[0]}: ${json?.message || res.status}`);
  return json.data;
}
// A guest token first: search refuses without one.
const ensureGuest = async () => { if (!guest.token) await mb(`/home?host=${HOST()}`).catch(() => {}); };

const norm = (s) => String(s || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').replace(/&/g, ' and ')
  .normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const yearOf = (s) => Number(String(s || '').slice(0, 4)) || 0;

async function tmdbTitle(id, type) {
  const kinds = type ? [type] : ['movie', 'tv'];
  for (const k of kinds) {
    const r = await fetch(`https://api.themoviedb.org/3/${k}/${id}?api_key=${TMDB_API_KEY}&append_to_response=alternative_titles`, { signal: AbortSignal.timeout(12000) });
    if (!r.ok) continue;
    const d = await r.json();
    /* The names MoviBox may use, as AnchorMB's lookup looks for them: TMDB's
       title, its original when in Latin letters, the alternative titles it
       lists for India, the US and the UK, and the title without a subtitle —
       TMDB's "Khalifa: The Ruler" is MoviBox's "Khalifa". */
    const main = d.title || d.name || '';
    const alts = (d.alternative_titles?.titles || d.alternative_titles?.results || [])
      .filter((a) => ['IN', 'US', 'GB'].includes(a.iso_3166_1)).map((a) => a.title);
    const latin = (t) => /^[\x00-\x7F\u00C0-\u024F]+$/.test(String(t || ''));
    const names = [main, d.original_title || d.original_name, ...alts, main.split(/:\s/)[0]].filter((t) => t && latin(t));
    return { type: k, titles: [...new Set(names)].slice(0, 6),
      year: yearOf(d.release_date || d.first_air_date), lastYear: yearOf(d.last_air_date) };
  }
  throw new Error('TMDB has no title with that id');
}

/* Manual overrides for titles MoviBox lists under a different name than
   TMDB's. Keyed by TMDB id (string). Each value is the detailPath and
   subjectId taken straight from a working MoviBox URL. When a match is
   here the search is skipped entirely — no risk of hitting the wrong one.
   Keep in sync with m3u8-player/api/movibox.js's MB_OVERRIDES. */
const MB_OVERRIDES = {
  // "Student of the Year: After Dark" (TMDB TV 334412) → "Student of the Year 3" (MoviBox)
  "334412": { detailPath: "student-of-the-year-3-Ol6BuNQgDga", subjectId: "8618161652330021112", title: "Student of the Year 3" },
};

/* The MoviBox title that is this one: the same name (any language's version
   — they all list the others) and the same year give or take one. A series
   used to skip the year, and a short name then found someone else's show —
   "#Love" (Tamil, 2026) has a US "Love" and a Korean one beside it. A
   series may be dated by a later season, so for one its year may fall
   anywhere from its first air year to its last (TMDB's), give or take one. */
async function findSubject(titles, year, type, lastYear = 0, tmdbId = '') {
  // Check manual overrides first.
  const ov = MB_OVERRIDES[String(tmdbId)];
  if (ov) return { detailPath: ov.detailPath, subjectId: ov.subjectId, title: ov.title };
  await ensureGuest();
  const want = titles.map(norm).filter(Boolean);
  const subjectType = type === 'tv' ? 2 : 1;
  for (const t of titles) {
    const d = await mb('/subject/search', { method: 'POST', body: { keyword: t, page: 1, perPage: 20, subjectType } });
    // A series is often listed with its seasons in the name ("Love S1-S3", "Love S2").
    const bare = (x) => (type === 'tv' ? norm(String(x.title || '').replace(/\s+S\d+(?:\s*-\s*S?\d+)?\s*$/i, '')) : norm(x.title));
    // Spacing differs between sites: TMDB's "The Rajasaab" is MoviBox's "The Raja Saab";
    // so do doubled letters ("TamilRockerz" / "Tamil Rockerz"), as AnchorMB's lookup allows.
    const tight = (n) => n.replace(/ /g, '').replace(/(.)\1+/g, '$1');
    // Also enforce the content type: subjectType 1 = movie, 2 = tv. Never let a
    // movie result satisfy a TV search or vice versa — a "brothers" movie should
    // not match a "Brothers and Sisters" TV series lookup.
    const named = (d.items || []).filter((x) => {
      if (x.subjectType != null && Number(x.subjectType) !== subjectType) return false;
      return want.includes(bare(x)) || want.map(tight).includes(tight(bare(x)));
    });
    const hi = type === 'tv' ? Math.max(year, lastYear || 0) : year;
    const hit = named.find((x) => !year || (yearOf(x.releaseDate) >= year - 1 && yearOf(x.releaseDate) <= hi + 1));
    if (hit) return hit;
  }
  return null;
}

const isNotice = (u) => /index_4\d\d\.m3u8/i.test(u || '')
  || /notice|warning|flonub\.com.*index_/i.test(u || '')
  || /55518dd33236404e200a606811ea4da4/i.test(u || '')
  || /(?:^|\.)aoneroom\.com\/other\//i.test(u || '')
  || (/macdn\.aoneroom\.com/i.test(u || '') && /\/other\//i.test(u || ''))
  || /\/other\/\d{4}\/\d{2}\/\d{2}\/.*\.mp4/i.test(u || '');

async function streamsFor(dub, se, ep, skipShort = false) {
  const watchPage = `${BASE()}/movies/${dub.detailPath}?id=${dub.subjectId}&type=/movie/detail&detailSe=${se || ''}&detailEp=${ep || ''}&lang=en`;
  const d = await mb(`/subject/play?subjectId=${dub.subjectId}&se=${se || 0}&ep=${ep || 0}&detailPath=${dub.detailPath}&streamSignType=1`, { referer: watchPage });
  const dash = (d.dash || [])[0];
  const signed = (x) => ({ Referer: REFERER(), ...(x?.signHeaderKey && x?.signCookie ? { [x.signHeaderKey]: x.signCookie } : {}) });
  let subtitles = [];
  try {
    const rawCaps = Array.isArray(d.captions) && d.captions.length
      ? d.captions
      : ((await mb(`/subject/caption?format=MP4&id=${d.streams?.[0]?.id || d.dash?.[0]?.id || ''}&subjectId=${dub.subjectId}&detail_path=${dub.detailPath}`, { referer: watchPage }).catch(() => null))?.captions || []);
    subtitles = rawCaps
      .filter((c) => c?.url && /^https?:\/\//i.test(String(c.url)))
      .map((c) => ({
        id: String(c.id || ''),
        lang: String(c.lan || c.lang || '').toLowerCase() === 'in_id' ? 'id' : String(c.lan || c.lang || '').toLowerCase(),
        name: String(c.lanName || c.lan || 'Subtitle').trim(),
        url: `/api/mbhls/sub?url=${encodeURIComponent(String(c.url).trim())}`,
      }));
  } catch { /* ignore caption failure */ }
  return {
    available: !!d.hasResource,
    subtitles,
    mpd: dash && (!skipShort || !isNotice(dash.url)) ? { url: dash.url, resolutions: dash.resolutions, codec: dash.codecName, size: Number(dash.size) || null, headers: signed(dash) } : null,
    mp4: (d.streams || []).filter((s) => !skipShort || (
      !isNotice(s.url)
      && (!s.duration && !s.durationSecond ? true : (Number(s.duration || s.durationSecond) >= 30))
      && (!s.size || Number(s.size) >= 10 * 1024 * 1024)
    ))
      .map((s) => ({ url: s.url, resolution: `${s.resolutions}p`, size: Number(s.size) || null, codec: s.codecName, headers: signed(s) }))
      .sort((a, b) => parseInt(b.resolution, 10) - parseInt(a.resolution, 10)),
  };
}

const cache = new Map();   // key → { at, value }
registerAnchorConfigCacheClearer(() => cache.clear());
export function clearMoviboxCache() { cache.clear(); }

export async function searchMovieboxCandidates(keyword, type = 'movie', { withDubs = true } = {}) {
  const kw = String(keyword || '').trim();
  if (!kw) return [];
  await ensureGuest();
  const subjectType = type === 'tv' ? 2 : 1;
  const d = await mb('/subject/search', { method: 'POST', body: { keyword: kw, page: 1, perPage: 20, subjectType } });
  const list = (d?.items || []).map((x) => ({
    subjectId: String(x.subjectId || ''),
    detailPath: String(x.detailPath || ''),
    title: x.title || '',
    year: yearOf(x.releaseDate) || null,
    releaseDate: x.releaseDate || '',
    type: Number(x.subjectType) === 2 ? 'tv' : 'movie',
    dubs: [],
  })).filter((x) => x.subjectId && x.detailPath);

  if (withDubs && list.length) {
    // Fetch each top candidate's dub list in parallel (capped at 6) so the admin
    // immediately sees the dub count & languages and stores them when pinning.
    await Promise.all(list.slice(0, 6).map(async (item) => {
      try {
        item.dubs = await fetchDetailDubs(item);
      } catch {
        item.dubs = [{ subjectId: item.subjectId, detailPath: item.detailPath, language: 'Original', code: '', original: true }];
      }
    }));
  }
  return list;
}

export { fetchDetailDubs };

const DUBS_TTL_MS = 7 * 86_400_000;
const isDefinitiveMbMissing = (err) => {
  const msg = String(err?.message || err || '');
  return /not found|404|no data|no such|does not exist|invalid subject/i.test(msg);
};
function scoreMatch(titles, hitTitle, year, hitYear) {
  const want = titles.map(normTitle).filter(Boolean);
  const got = normTitle(hitTitle);
  if (!got) return 0.7;
  let score = want.includes(got) ? 1 : 0.85;
  if (year && hitYear && Math.abs(year - hitYear) > 1) score -= 0.15;
  return Math.max(0.5, Math.min(1, score));
}

async function fetchDetailDubs(subject) {
  const detail = await mb(`/detail?detailPath=${encodeURIComponent(subject.detailPath)}`);
  const dubs = detail?.subject?.dubs || detail?.dubs || [];
  return (dubs.length ? dubs : [{ subjectId: subject.subjectId, detailPath: subject.detailPath, lanName: 'Original', lanCode: '', original: true }])
    .map((d) => ({
      subjectId: String(d.subjectId),
      detailPath: String(d.detailPath || subject.detailPath || ''),
      language: d.lanName || '',
      code: d.lanCode || '',
      original: !!d.original,
    }));
}

async function resolveAndStoreMoviebox({ tmdb, title, year = 0, type = '' }) {
  if (isCircuitOpen('moviebox')) throw new Error('MoviBox circuit open');
  let titles, kind = type, lastYear = 0, resolvedYear = Number(year) || 0;
  if (tmdb) ({ titles, year: resolvedYear, type: kind, lastYear } = await tmdbTitle(String(tmdb).replace(/\D/g, ''), type));
  else if (title) titles = [String(title).slice(0, 200)];
  else throw new Error('tmdb or title is required');

  const kType = kind === 'tv' ? 'tv' : 'movie';
  try {
    const subject = await findSubject(titles, resolvedYear, kType, lastYear, tmdb);
    if (!subject) {
      await reportMappingFailure({ tmdbId: tmdb, title: titles[0], year: resolvedYear, type: kType, provider: 'moviebox', reason: 'no match', definitive: true });
      recordTransientSuccess('moviebox');
      return null;
    }
    const versions = await fetchDetailDubs(subject);
    recordTransientSuccess('moviebox');
    const hitYear = yearOf(subject.releaseDate) || resolvedYear || null;
    const matchScore = scoreMatch(titles, subject.title, resolvedYear, hitYear);
    await saveMapping({
      tmdbId: tmdb || null,
      title: titles[0],
      year: resolvedYear,
      type: kType,
      provider: 'moviebox',
      keys: { subjectId: String(subject.subjectId), detailPath: String(subject.detailPath || ''), dubs: versions },
      matchedTitle: subject.title || titles[0],
      matchedYear: hitYear,
      matchScore,
      source: 'search',
      status: 'ok',
      dubsChecked: true,
    });
    return { title: subject.title || titles[0], detailPath: subject.detailPath, subjectId: String(subject.subjectId), year: resolvedYear, type: kType, versions };
  } catch (err) {
    if (isTransientError(err)) recordTransientFailure('moviebox');
    throw err;
  }
}

/* A title's language versions on MoviBox, without their streams: the
   subject ids the TV app's API plays (see mbHlsRoutes.js). Backed by L1 LRU
   + MongoDB ProviderMapping with single-flight, negative caching, and dub refresh. */
export async function moviboxDubs({ tmdb, title, year = 0, type = '', forceRefresh = false }) {
  const kType = type === 'tv' ? 'tv' : 'movie';
  const lookupKey = makeLookupKey({ tmdbId: tmdb, title, year, type: kType });
  const doc = await getMapping({ tmdbId: tmdb, title, year, type: kType, provider: 'moviebox' });

  if (doc) {
    if (!forceRefresh && doc.status === 'negative') return { negative: true };
    const keys = doc.keys || {};
    if (keys.subjectId && keys.detailPath && (!forceRefresh || doc.status === 'pinned')) {
      const hasDubs = Array.isArray(keys.dubs) && keys.dubs.length > 0;
      const dubsExpired = !doc.dubsCheckedAt || (Date.now() - new Date(doc.dubsCheckedAt).getTime() > DUBS_TTL_MS);
      let versions = keys.dubs || [];
      if (forceRefresh || !hasDubs) {
        try {
          versions = await singleFlight(`mb:dubs:${keys.subjectId}:${forceRefresh ? 'f' : 'n'}`, async () => {
            const fresh = await fetchDetailDubs({ subjectId: keys.subjectId, detailPath: keys.detailPath });
            await updateMappingKeys({ tmdbId: tmdb, title, year, type: kType, provider: 'moviebox', patchKeys: { dubs: fresh }, dubsChecked: true });
            return fresh;
          });
        } catch {
          if (!versions.length) versions = [{ subjectId: keys.subjectId, detailPath: keys.detailPath, language: 'Original', code: '', original: true }];
        }
      } else if (dubsExpired && doc.status !== 'pinned') {
        // Already have dubs in DB: serve immediately without waiting, refresh silently in background.
        singleFlight(`mb:dubs:bg:${keys.subjectId}`, async () => {
          const fresh = await fetchDetailDubs({ subjectId: keys.subjectId, detailPath: keys.detailPath });
          if (fresh?.length) await updateMappingKeys({ tmdbId: tmdb, title, year, type: kType, provider: 'moviebox', patchKeys: { dubs: fresh }, dubsChecked: true });
        }).catch(() => {});
      }
      // Background stale-while-revalidate if mapping is older than 14 days
      if (!forceRefresh && needsRevalidation(doc)) {
        singleFlight(`mb:reval:${lookupKey}`, () => resolveAndStoreMoviebox({ tmdb, title: doc.matchedTitle || title, year: doc.matchedYear || year, type: kType }).catch(() => {}));
      }
      return {
        title: doc.matchedTitle || title || '',
        detailPath: keys.detailPath,
        subjectId: keys.subjectId,
        year: doc.matchedYear || year,
        type: doc.type || kType,
        versions,
        cached: !forceRefresh,
        pinned: doc.status === 'pinned',
        lastSuccessAt: doc.lastSuccessAt || null,
      };
    }
  }

  return singleFlight(`mb:resolve:${lookupKey}`, () => resolveAndStoreMoviebox({ tmdb, title, year, type }));
}

export async function revalidateMovieboxDoc(doc) {
  if (!doc || doc.status === 'pinned') return;
  await resolveAndStoreMoviebox({ tmdb: doc.tmdbId, title: doc.matchedTitle, year: doc.matchedYear || 0, type: doc.type }).catch(() => {});
}

router.get('/', async (req, res) => {
  // Optional lock: with MOVIBOX_KEY set, the key must come with the request.
  if (process.env.MOVIBOX_KEY && req.query.key !== process.env.MOVIBOX_KEY && req.get('x-key') !== process.env.MOVIBOX_KEY) {
    return res.status(401).json({ error: 'key required' });
  }
  const type = req.query.type === 'tv' ? 'tv' : req.query.type === 'movie' ? 'movie' : '';
  const se = Number(req.query.se) || 0, ep = Number(req.query.ep) || 0;
  const tmdb = req.query.tmdb ? String(req.query.tmdb).replace(/\D/g, '') : '';
  const rawTitle = req.query.title ? String(req.query.title).slice(0, 200) : '';
  if (!tmdb && !rawTitle) return res.status(400).json({ error: 'tmdb or title is required' });

  try {
    const skipShort = await getMovieboxSkipShort();
    const year = Number(req.query.year) || 0;
    const key = `${tmdb || rawTitle}|${year}|${type}|${se}|${ep}|skip=${skipShort ? 1 : 0}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 20 * 60e3) return res.json(hit.value);

    let resolved = await moviboxDubs({ tmdb, title: rawTitle, year, type });
    if (!resolved || resolved.negative) {
      return res.status(404).json({ error: 'MoviBox has no title by that name', title: rawTitle || tmdb, year });
    }

    const fetchLanguages = async (versions) => {
      const out = [];
      let definitiveErr = null;
      for (const dub of versions) {   // one at a time: the site resets connections that come too fast
        try {
          out.push({ language: dub.language, code: dub.code, original: !!dub.original, subjectId: dub.subjectId, detailPath: dub.detailPath, ...(await streamsFor(dub, se, ep, skipShort)) });
        } catch (e) {
          if (isDefinitiveMbMissing(e)) definitiveErr = e;
          out.push({ language: dub.language, code: dub.code, original: !!dub.original, subjectId: dub.subjectId, detailPath: dub.detailPath, error: e.message });
        }
      }
      return { out, definitiveErr };
    };

    let { out: languages, definitiveErr } = await fetchLanguages(resolved.versions || []);
    // Self-heal once if a cached ID returned a definitive upstream missing error
    if (resolved.cached && !resolved.pinned && definitiveErr && !languages.some((l) => l.mp4?.length || l.mpd)) {
      await reportMappingFailure({ tmdbId: tmdb, title: rawTitle || resolved.title, year, type: resolved.type, provider: 'moviebox', reason: definitiveErr.message, definitive: true });
      const fresh = await moviboxDubs({ tmdb, title: rawTitle, year, type, forceRefresh: true }).catch(() => null);
      if (fresh && !fresh.negative && fresh.versions?.length) {
        resolved = fresh;
        ({ out: languages } = await fetchLanguages(resolved.versions));
      }
    }

    if (languages.some((l) => l.mp4?.length || l.mpd)) {
      reportMappingSuccess({ tmdbId: tmdb, title: rawTitle || resolved.title, year: resolved.year, type: resolved.type, provider: 'moviebox' }).catch(() => {});
    }

    const topSubs = languages.find((l) => Array.isArray(l.subtitles) && l.subtitles.length)?.subtitles || [];
    const value = {
      title: resolved.title || rawTitle, year: resolved.year, type: resolved.type,
      se: se || undefined, ep: ep || undefined, cached: !!resolved.cached,
      matched: { title: resolved.title, detailPath: resolved.detailPath, subjectId: resolved.subjectId },
      ...(topSubs.length ? { subtitles: topSubs } : {}),
      languages,
    };
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 200) cache.delete(cache.keys().next().value);
    res.json(value);
  } catch (e) {
    console.error(`❌ MoviBox lookup failed: ${e.message}`);
    res.status(502).json({ error: e.message });
  }
});

export default router;
