import axios from 'axios';

const TRAILERDB_BASE = 'https://trailerdb.org/data';
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHE = 500;
const _cache = new Map();

const TITLE_LANG_HINTS = [
  ['hi', /\b(?:hindi|हिंदी)\b/i],
  ['ta', /\b(?:tamil|தமிழ்)\b/i],
  ['te', /\b(?:telugu|తెలుగు)\b/i],
  ['ml', /\b(?:malayalam|മലയാളം)\b/i],
  ['kn', /\b(?:kannada|ಕನ್ನಡ)\b/i],
  ['bn', /\b(?:bengali|bangla|বাংলা)\b/i],
  ['mr', /\b(?:marathi|मराठी)\b/i],
  ['pa', /\b(?:punjabi|ਪੰਜਾਬੀ)\b/i],
  ['gu', /\b(?:gujarati|ગુજરાતી)\b/i],
  ['en', /\b(?:english)\b/i],
  ['ja', /\b(?:japanese|日本語)\b/i],
  ['ko', /\b(?:korean|한국어)\b/i],
  ['es', /\b(?:spanish|español)\b/i],
  ['fr', /\b(?:french|français)\b/i],
  ['de', /\b(?:german|deutsch)\b/i],
  ['pt', /\b(?:portuguese|português)\b/i],
  ['ru', /\b(?:russian|русский)\b/i],
  ['it', /\b(?:italian|italiano)\b/i],
];

function detectExplicitTitleLang(title = '') {
  const s = String(title || '');
  for (const [code, re] of TITLE_LANG_HINTS) {
    if (re.test(s)) return code;
  }
  return null;
}

function scoreTrailerCandidate(v) {
  let score = 0;
  const type = String(v.type || '').toLowerCase();
  if (type === 'trailer') score += 100;
  else if (type === 'teaser') score += 20;
  if (v.official) score += 50;
  const name = String(v.name || '');
  if (!/\b(fan|reaction|promo|tv\s*spot|glimpse|motion\s*poster|interview|making|review|explained|parody|spoof)\b/i.test(name)) {
    score += 30;
  }
  if (/\bofficial\b/i.test(name)) score += 10;
  if (v._source === 'tmdb') score += 5;
  const views = Number(v.views || 0);
  if (views > 1_000_000) score += 8;
  else if (views > 100_000) score += 4;
  return score;
}

/**
 * Extract only trailer/teaser entries from a TrailerDB movie or series JSON payload.
 */
export function parseTrailerDbPayload(payload, originalLanguage = '') {
  if (!payload || typeof payload !== 'object') return [];
  const orig = String(payload.original_language || originalLanguage || '').toLowerCase().trim();
  const out = [];
  const seenKeys = new Set();

  const pushEntry = (raw) => {
    const key = String(raw?.youtube_id || '').trim();
    if (!key) return;
    const rawType = String(raw?.type || raw?.trailer_type || 'trailer').toLowerCase().trim();
    if (rawType !== 'trailer' && rawType !== 'teaser') return;

    const rawLang = String(raw?.language || orig || 'en').toLowerCase().trim();
    const title = String(raw?.title || '').trim();
    const titleLang = detectExplicitTitleLang(title);
    // Catch mislabeled contributors (e.g. a Hindi trailer uploaded under "ru" on TMDB/TrailerDB).
    const lang = titleLang && titleLang !== rawLang && !['en', orig].includes(rawLang)
      ? titleLang
      : (titleLang && rawLang === 'ru' && titleLang === 'hi' ? 'hi' : rawLang);

    if (seenKeys.has(`${lang}:${key}`)) return;
    seenKeys.add(`${lang}:${key}`);

    out.push({
      lang,
      name: title,
      type: rawType === 'teaser' ? 'Teaser' : 'Trailer',
      official: Boolean(raw?.is_official),
      original: Boolean(orig && lang === orig),
      site: 'YouTube',
      key,
      views: Number(raw?.views || 0),
      _source: 'trailerdb',
    });
  };

  for (const t of Array.isArray(payload.trailers) ? payload.trailers : []) {
    pushEntry(t);
  }
  for (const grp of Array.isArray(payload.trailer_groups) ? payload.trailer_groups : []) {
    const grpType = String(grp?.type || 'trailer').toLowerCase().trim();
    if (grpType !== 'trailer' && grpType !== 'teaser') continue;
    const langsObj = grp?.languages && typeof grp.languages === 'object' ? grp.languages : {};
    for (const [langCode, entry] of Object.entries(langsObj)) {
      pushEntry({ ...entry, language: langCode, type: grpType, is_official: true });
    }
  }
  return out;
}

/**
 * Fetch trailers-only data from TrailerDB (https://trailerdb.org/data/...).
 * Returns [] cleanly on 404/timeout so it never slows down or breaks /tmdb-details.
 */
export async function fetchTrailerDbTrailers({ mediaType = 'movie', tmdbId = null, imdbId = null, originalLanguage = '' } = {}) {
  const isTv = mediaType === 'tv';
  const path = isTv
    ? (tmdbId ? `/series/${tmdbId}.json` : null)
    : (imdbId && /^tt\d+$/i.test(imdbId) ? `/movie/${imdbId}.json` : null);
  if (!path) return [];

  const cacheKey = `${path}:${String(originalLanguage || '').toLowerCase()}`;
  const hit = _cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.data;

  let list = [];
  try {
    const { data } = await axios.get(`${TRAILERDB_BASE}${path}`, { timeout: 2500 });
    list = parseTrailerDbPayload(data, originalLanguage);
  } catch {
    list = [];
  }

  _cache.set(cacheKey, { ts: Date.now(), data: list });
  if (_cache.size > MAX_CACHE) {
    _cache.delete(_cache.keys().next().value);
  }
  return list;
}

/**
 * Merge TMDB raw video objects + TrailerDB normalized trailers, keeping one best
 * trailer per language sorted Original -> English -> score.
 */
export function mergeMultiLangTrailers(tmdbVideos = [], trailerDbItems = [], originalLanguage = '') {
  const orig = String(originalLanguage || '').toLowerCase().trim();
  const candidates = [];

  for (const v of Array.isArray(tmdbVideos) ? tmdbVideos : []) {
    if (!v || v.site !== 'YouTube' || !v.key) continue;
    if (v.type !== 'Trailer' && v.type !== 'Teaser') continue;
    const rawLang = String(v.iso_639_1 || orig || 'en').toLowerCase().trim();
    const titleLang = detectExplicitTitleLang(v.name || '');
    const lang = titleLang && titleLang !== rawLang && rawLang !== orig && rawLang !== 'en'
      ? titleLang
      : rawLang;
    candidates.push({
      lang,
      name: v.name || '',
      type: v.type,
      official: Boolean(v.official),
      original: Boolean(orig && lang === orig),
      site: 'YouTube',
      key: v.key,
      views: 0,
      _source: 'tmdb',
    });
  }

  for (const td of Array.isArray(trailerDbItems) ? trailerDbItems : []) {
    if (td?.key && td?.lang) {
      candidates.push({
        ...td,
        original: Boolean(td.original || (orig && td.lang === orig)),
        _source: 'trailerdb',
      });
    }
  }

  const bestByLang = new Map();
  for (const c of candidates) {
    const score = scoreTrailerCandidate(c);
    const prev = bestByLang.get(c.lang);
    if (!prev || score > prev._score) {
      bestByLang.set(c.lang, { ...c, _score: score });
    }
  }

  return Array.from(bestByLang.values())
    .sort((a, b) => {
      if (a.original !== b.original) return a.original ? -1 : 1;
      if ((a.lang === 'en') !== (b.lang === 'en')) return a.lang === 'en' ? -1 : 1;
      return b._score - a._score;
    })
    .map(({ _score, _source, views, ...rest }) => rest);
}
