import { normTitle } from './providerCache.js';

const LANG_TAG_MAP = {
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

const PRINT_RE = /\b(cam|camrip|hdcam|predvd|dvdscr|hdts|telesync)\b/i;

const tightNorm = (s) => normTitle(s).replace(/ /g, '').replace(/(.)\1+/g, '$1');

export const yearOfDate = (s) => {
  const m = String(s || '').match(/\b((?:19|20)\d{2})\b/);
  return m ? Number(m[1]) : 0;
};

/**
 * Strip MoviBox bracket/season tags ("[Hindi]", "[CAM]", "S1-S3") for TMDB matching
 * while extracting any language or CAM print hints carried in the brackets.
 */
export function cleanMovieboxTitle(rawTitle = '', type = 'movie') {
  const str = String(rawTitle || '').trim();
  const langs = [];
  const prints = [];

  for (const m of str.matchAll(/\[([^\]]+)\]/g)) {
    const inner = String(m[1] || '').trim();
    const low = inner.toLowerCase();
    if (LANG_TAG_MAP[low]) {
      const lang = LANG_TAG_MAP[low];
      if (!langs.includes(lang)) langs.push(lang);
      continue;
    }
    const baseLang = low.replace(/\s+dub(?:bed)?$/i, '').trim();
    if (LANG_TAG_MAP[baseLang]) {
      const lang = LANG_TAG_MAP[baseLang];
      if (!langs.includes(lang)) langs.push(lang);
      continue;
    }
    if (PRINT_RE.test(inner)) {
      const pm = inner.match(PRINT_RE)[1].toUpperCase();
      if (!prints.includes(pm)) prints.push(pm);
    }
  }

  let cleaned = str
    .replace(/\s*\[[^\]]*\]/g, ' ')
    .replace(/\s*\((?:19|20)\d{2}\)\s*$/g, ' ')
    .trim();

  if (type === 'tv') {
    cleaned = cleaned
      .replace(/\s+S\d+(?:\s*-\s*S?\d+)?\s*$/i, '')
      .replace(/\s+Season\s+\d+(?:\s*-\s*\d+)?\s*$/i, '')
      .trim();
  }

  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  return {
    title: cleaned || str,
    langs,
    print: prints[0] || '',
    hasDubTag: /\[\s*[^\]]+\s*\]/.test(str),
  };
}

/** Normalize MoviBox dub entries into human language names for comparisons and Telegram captions. */
export function extractMovieboxDubLangs(dubs = [], extraLangs = []) {
  const out = [];
  const push = (raw) => {
    const s = String(raw || '').trim();
    if (!s || /^(?:original(?:\s+audio)?|n\/a|unknown|none|null|-)$/i.test(s)) return;
    const low = s.toLowerCase().replace(/\s+dub(?:bed)?$/i, '').trim();
    const mapped = LANG_TAG_MAP[low] || (s.length > 2 ? s[0].toUpperCase() + s.slice(1) : '');
    if (mapped && !out.includes(mapped)) out.push(mapped);
  };

  for (const d of Array.isArray(dubs) ? dubs : []) {
    const code = String(d?.code || d?.lanCode || '').toLowerCase().trim();
    if (code && LANG_TAG_MAP[code]) {
      push(LANG_TAG_MAP[code]);
    }
    push(d?.lanName || d?.language || '');
  }
  for (const l of Array.isArray(extraLangs) ? extraLangs : []) push(l);
  return out;
}

/** Deduplicate raw MoviBox home/filter/trending items and collapse separate dub cards into one entry per title. */
export function dedupeMovieboxCatalogCards(rawItems = [], { maxYear = new Date().getFullYear() + 1 } = {}) {
  const byTitleKey = new Map();
  const seenSubjectIds = new Set();

  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    const st = Number(raw?.subjectType);
    if (st !== 1 && st !== 2) continue; // only Movies (1) and TV Series (2)
    if (raw?.hasResource === false || raw?.isPornographic) continue;

    const subjectId = String(raw?.subjectId || '').trim();
    const detailPath = String(raw?.detailPath || '').trim();
    if (!subjectId || !detailPath || seenSubjectIds.has(subjectId)) continue;
    seenSubjectIds.add(subjectId);

    const type = st === 2 ? 'tv' : 'movie';
    const year = yearOfDate(raw?.releaseDate);
    if (year && year > maxYear) continue;

    const cleaned = cleanMovieboxTitle(raw?.title || '', type);
    const nTitle = normTitle(cleaned.title);
    if (!nTitle) continue;

    const groupKey = `${type}:${nTitle}:${year || 0}`;
    const cardLangs = extractMovieboxDubLangs(raw?.dubs || [], cleaned.langs);
    const prev = byTitleKey.get(groupKey);
    if (prev) {
      for (const l of cardLangs) {
        if (!prev.languages.includes(l)) prev.languages.push(l);
      }
      if (!prev.print && cleaned.print) prev.print = cleaned.print;
      if (!prev.allSubjectIds.includes(subjectId)) prev.allSubjectIds.push(subjectId);
      // Prefer the untagged/original card over a "[Hindi]" dub card as representative
      if (prev.hasDubTag && !cleaned.hasDubTag) {
        prev.subjectId = subjectId;
        prev.detailPath = detailPath;
        prev.rawTitle = raw.title || prev.rawTitle;
        prev.hasDubTag = false;
      }
      continue;
    }

    byTitleKey.set(groupKey, {
      subjectId,
      allSubjectIds: [subjectId],
      detailPath,
      type,
      title: cleaned.title,
      rawTitle: String(raw?.title || cleaned.title),
      year,
      hasDubTag: cleaned.hasDubTag,
      print: cleaned.print,
      languages: cardLangs,
      dubs: Array.isArray(raw?.dubs) ? raw.dubs : [],
      originalCode: (Array.isArray(raw?.dubs) ? raw.dubs.find((d) => d?.original)?.lanCode : '') || '',
    });
  }

  return [...byTitleKey.values()];
}

/** Score a TMDB search result against a MoviBox catalog card (returns 0 on mismatch). */
export function scoreMovieboxTmdbMatch(card, tmdbCand, { currentYear = new Date().getFullYear() } = {}) {
  if (!tmdbCand?.id || !card?.title) return 0;
  const want = normTitle(card.title);
  const wantTight = tightNorm(card.title);
  if (!want) return 0;

  const candNames = [
    tmdbCand.title,
    tmdbCand.name,
    tmdbCand.original_title,
    tmdbCand.original_name,
  ].filter(Boolean);

  let titleScore = 0;
  for (const name of candNames) {
    const got = normTitle(name);
    if (!got) continue;
    if (got === want) {
      titleScore = Math.max(titleScore, 1);
    } else if (tightNorm(name) === wantTight) {
      titleScore = Math.max(titleScore, 0.94);
    }
  }
  if (!titleScore) return 0;

  const cardYear = Number(card.year) || 0;
  const candYear = yearOfDate(tmdbCand.release_date || tmdbCand.first_air_date);

  if (card.type === 'tv') {
    if (cardYear && candYear) {
      if (candYear > cardYear + 1) return 0;
      if (candYear >= cardYear - 1) titleScore += 0.06;
      else if (cardYear <= currentYear + 1 && candYear >= 1980) titleScore -= 0.02;
      else return 0;
    }
  } else if (cardYear && candYear) {
    const diff = Math.abs(cardYear - candYear);
    if (diff > 1) return 0;
    titleScore += diff === 0 ? 0.08 : 0.02;
  } else if (!cardYear || !candYear) {
    titleScore -= 0.05;
  }

  if (card.originalCode && tmdbCand.original_language && String(card.originalCode).toLowerCase() === String(tmdbCand.original_language).toLowerCase()) {
    titleScore += 0.05;
  }

  const minThreshold = cardYear ? 0.88 : 0.94;
  return titleScore >= minThreshold ? Number(titleScore.toFixed(4)) : 0;
}

/** Merge updated dubs from MoviBox detail into existing ones and return any newly added language names. */
export function mergeMovieboxDubLists(prevDubs = [], nextDubs = []) {
  const prevLangs = extractMovieboxDubLangs(prevDubs);
  const nextLangs = extractMovieboxDubLangs(nextDubs);
  const addedLangs = nextLangs.filter((l) => !prevLangs.includes(l));

  const mergedMap = new Map();
  for (const d of [...(Array.isArray(prevDubs) ? prevDubs : []), ...(Array.isArray(nextDubs) ? nextDubs : [])]) {
    const id = String(d?.subjectId || '').trim();
    if (!id) continue;
    const old = mergedMap.get(id) || {};
    mergedMap.set(id, { ...old, ...d, subjectId: id });
  }

  return {
    dubs: [...mergedMap.values()],
    prevLangs,
    nextLangs,
    addedLangs,
  };
}

export function slugifyMovieboxTitle(title = '', year = '') {
  const base = String(title || '').toLowerCase()
    .replace(/&/g, ' and ').normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const yr = String(year || '').match(/^(?:19|20)\d{2}$/) ? String(year) : '';
  return yr && !base.endsWith(`-${yr}`) ? `${base}-${yr}` : base;
}
