import mongoose from 'mongoose';
import TelegramAnnouncement from '../models/TelegramAnnouncement.js';
import { cleanReleaseName } from './titleNames.js';

const TMDB_IMG = 'https://image.tmdb.org/t/p/';
const QUAL_ORDER = ['480p', '720p', '1080p', '4K'];
const CLEAN_PRINT = /WEB|BluRay|BDRip|HDRip|HDTV|DVDRip/i;

export const tgEscape = (t = '') => String(t)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Default MongoDB persistence store for announcement/snapshot state. */
export function createMongoAnnouncementStore(prefix = '') {
  const isReady = () => mongoose.connection?.readyState === 1;
  return {
    async loadAll(limit = 1500) {
      if (!isReady()) return [];
      const query = prefix ? { key: { $regex: `^${prefix}` } } : { key: { $not: /^(?:fresh|watch_html):/ } };
      return TelegramAnnouncement.find(query).sort({ updatedAt: -1 }).limit(limit).lean().catch(() => []);
    },
    async save(key, entry) {
      if (!isReady() || !key) return;
      const fullKey = `${prefix}${key}`;
      await TelegramAnnouncement.updateOne(
        { key: fullKey },
        {
          $set: {
            langs: [...(entry.langs || [])],
            quals: [...(entry.quals || [])],
            print: entry.print || '',
            epCount: Number(entry.epKey || entry.epCount || 0) || 0,
            epTags: [...(entry.epTags || [])],
            lastChangeNote: entry.lastChangeNote || '',
            expiresAt: new Date(Date.now() + 45 * 86400_000),
          },
        },
        { upsert: true }
      ).catch(() => {});
    },
  };
}

export function formatRuntime(val) {
  if (val == null || val === '') return '';
  if (typeof val === 'string' && /\d+\s*h|\d+\s*m/i.test(val)) return val.trim();
  const mins = Number(String(val).replace(/[^0-9]/g, ''));
  if (!Number.isFinite(mins) || mins <= 0) return '';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/**
 * Extract structured quality, print, audio language, and episode counts
 * from `watch_html` `download_links` / `episodes` / `title`.
 */
export function releaseFacets(blocks = [], fallbackName = '', episodesList = []) {
  const labels = [fallbackName];
  for (const b of blocks || []) {
    labels.push(b?.quality || '');
    for (const l of b?.links || []) labels.push(l?.name || l?.path || '');
  }
  const epArr = Array.isArray(episodesList) ? episodesList : [];
  for (const ep of epArr) {
    labels.push(ep?.title || '', ep?.direct_url || ep?.hls_url || '');
  }
  const text = labels.filter(Boolean).join(' · ');

  const quals = [];
  if (/\b480p\b/i.test(text)) quals.push('480p');
  if (/\b720p\b/i.test(text)) quals.push('720p');
  if (/\b1080p\b/i.test(text)) quals.push('1080p');
  if (/\b(2160p|4K)\b/i.test(text)) quals.push('4K');
  quals.sort((a, b) => QUAL_ORDER.indexOf(a) - QUAL_ORDER.indexOf(b));

  const srcPick = [
    ['TRUE WEB-DL', /\bTRUE\s+WEB[\s-]?DL\b/i],
    ['WEB-DL', /\bWEB[\s-]?DL\b/i],
    ['WEBRip', /\bWEB[\s-]?Rip\b/i],
    ['BluRay', /\bBluRay\b/i],
    ['HDRip', /\bHDRip\b/i],
    ['HDTV', /\bHDTV\b/i],
    ['PreDVD', /\b(HQ\s*)?PreDVD\b/i],
    ['HDTC', /\b(HQ\s*)?HDTC\b/i],
    ['HDCAM', /\bHDCAM\b/i],
  ].find(([, re]) => re.test(text));
  const print = srcPick ? srcPick[0] : '';

  const LANGS = [
    ['Hindi', /\b(Hindi|Hin)\b/i],
    ['Tamil', /\b(Tamil|Tam)\b/i],
    ['Telugu', /\b(Telugu|Tel)\b/i],
    ['Malayalam', /\b(Malayalam|Mal)\b/i],
    ['Kannada', /\b(Kannada|Kan)\b/i],
    ['English', /\b(English|Eng)\b/i],
    ['Bengali', /\b(Bengali|Ben)\b/i],
    ['Marathi', /\b(Marathi|Mar)\b/i],
    ['Punjabi', /\b(Punjabi|Pun)\b/i],
    ['Korean', /\b(Korean|Kor)\b/i],
  ];
  const langs = LANGS.filter(([, re]) => re.test(text)).map(([n]) => n);
  const dlEpisodes = Math.max(0, ...(blocks || []).map((b) => ((b?.links || []).length > 1 ? b.links.length : 0)));
  const playableEps = epArr.filter((e) => e?.html || e?.direct_url || e?.hls_url).length || epArr.length;
  const episodes = Math.max(dlEpisodes, playableEps);

  return {
    qualities: quals,
    print,
    quality: [quals.join(' · '), !quals.length ? print : ''].filter(Boolean).join(' '),
    langs,
    episodes,
  };
}

function truncateOverview(text, maxChars) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || maxChars < 40) return '';
  if (clean.length <= maxChars) return clean;
  const cut = clean.slice(0, maxChars - 1);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim()}…`;
}

/**
 * Format a Telegram HTML message matching the StreamingAlert layout:
 * clickable bold title link, optional "🆕 Added: ..." line,
 * runtime/certification/rating, genres, languages, qualities/print, and blockquote overview.
 */
export function buildTelegramCaption({
  title,
  year = '',
  url,
  changeNote = '',
  runtime = '',
  certification = '',
  rating = '',
  genres = [],
  langs = [],
  qualities = [],
  print = '',
  quality = '',
  episodes = 0,
  epTag = '',
  overview = '',
}) {
  const rawTitle = String(title || '').trim();
  const yrStr = String(year || '').trim();
  const displayTitle = (yrStr && !rawTitle.includes(`(${yrStr})`))
    ? `${rawTitle} (${yrStr})`
    : rawTitle;

  const lines = [`<b><a href="${tgEscape(url)}">${tgEscape(displayTitle)}</a></b>`];
  if (changeNote) {
    lines.push(`🆕 <b>${tgEscape(changeNote)}</b>`);
  }

  const runtimeStr = formatRuntime(runtime);
  const metaParts = [];
  if (runtimeStr) metaParts.push(`⏱️ ${tgEscape(runtimeStr)}`);
  if (certification) metaParts.push(`🏷️ ${tgEscape(certification)}`);
  else if (rating && Number(rating) > 0) metaParts.push(`⭐ ${tgEscape(String(rating))}`);

  const detailLines = [];
  if (metaParts.length) detailLines.push(metaParts.join(' • '));
  if (Array.isArray(genres) && genres.length) {
    detailLines.push(`🎭 ${tgEscape(genres.slice(0, 3).join(', '))}`);
  }
  if (Array.isArray(langs) && langs.length) {
    detailLines.push(`🔊 ${tgEscape(langs.join(', '))}`);
  }
  const qualStr = qualities.length ? qualities.join(' · ') : (quality || print || '');
  const discParts = [
    qualStr,
    epTag && !qualStr.includes(epTag) ? epTag : (episodes > 1 ? `${episodes} eps` : ''),
  ].filter(Boolean);
  if (discParts.length) detailLines.push(`💿 ${tgEscape(discParts.join(' · '))}`);

  if (detailLines.length) {
    lines.push('', ...detailLines);
  }

  const base = lines.join('\n');
  const budget = Math.min(260, Math.max(0, 960 - base.length - 30));
  const snippet = truncateOverview(overview, budget);
  if (snippet) {
    lines.push('', `<blockquote>${tgEscape(snippet)}</blockquote>`);
  }

  return lines.join('\n').slice(0, 1020);
}

function pickCertification(data, isTv) {
  const priority = ['IN', 'SG', 'US', 'GB'];
  if (!isTv && Array.isArray(data?.release_dates?.results)) {
    const byCountry = new Map(data.release_dates.results.map((r) => [r.iso_3166_1, r.release_dates || []]));
    for (const code of priority) {
      const hit = (byCountry.get(code) || []).find((x) => x.certification && x.certification.trim());
      if (hit) return hit.certification.trim();
    }
    for (const r of data.release_dates.results) {
      const hit = (r.release_dates || []).find((x) => x.certification && x.certification.trim());
      if (hit) return hit.certification.trim();
    }
  }
  if (isTv && Array.isArray(data?.content_ratings?.results)) {
    const byCountry = new Map(data.content_ratings.results.map((r) => [r.iso_3166_1, r.rating || '']));
    for (const code of priority) {
      if (byCountry.get(code)) return byCountry.get(code).trim();
    }
    const any = data.content_ratings.results.find((r) => r.rating && r.rating.trim());
    if (any) return any.rating.trim();
  }
  return '';
}

export function createTelegramNotifier({
  token = '',
  channel = '',
  tmdbKey = '',
  baseTmdbUrl = 'https://api.themoviedb.org/3/',
  siteOrigin = 'https://www.1anchormovies.buzz',
  fetchImpl = fetch,
  store = null,
}) {
  const ready = !!(token && channel);
  const metaCache = new Map();
  const announced = new Map();
  const persist = store || (store === null ? createMongoAnnouncementStore('') : null);
  let hydrated = false;
  let sendChain = Promise.resolve();
  let lastSentAt = 0;

  async function hydrate() {
    if (hydrated || !persist?.loadAll) return;
    hydrated = true;
    const rows = await persist.loadAll(1200).catch(() => []);
    for (const row of rows) {
      if (!row?.key || announced.has(row.key)) continue;
      announced.set(row.key, {
        langs: new Set(row.langs || []),
        quals: new Set(row.quals || []),
        print: row.print || '',
        epKey: row.epCount > 0 ? String(row.epCount) : '',
        at: row.updatedAt ? Date.parse(row.updatedAt) : Date.now(),
      });
    }
  }

  async function tg(method, body) {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: channel, ...body }),
      signal: AbortSignal.timeout(20000),
    });
    const out = await res.json().catch(() => ({}));
    if (!out.ok) throw new Error(out.description || `telegram ${res.status}`);
    return out.result;
  }

  async function fetchTelegramMeta({ tmdbId = null, contentType = 'movie', title = '', year = '' } = {}) {
    if (!tmdbKey) return null;
    const isTv = contentType === 'tv';
    let id = tmdbId ? String(tmdbId).trim() : '';
    let resolvedType = isTv ? 'tv' : 'movie';

    const cacheKey = id
      ? `${resolvedType}:${id}`
      : `q:${String(title).toLowerCase().trim()}:${year || ''}:${resolvedType}`;
    const hit = metaCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) return hit.value;

    try {
      const apiBase = baseTmdbUrl.endsWith('/') ? baseTmdbUrl : `${baseTmdbUrl}/`;
      if (!id && title) {
        const cleaned = cleanReleaseName(title).replace(/\(\d{4}\)/, '').trim();
        if (cleaned) {
          const su = `${apiBase}search/multi?api_key=${tmdbKey}&query=${encodeURIComponent(cleaned)}`;
          const sr = await fetchImpl(su, { signal: AbortSignal.timeout(8000) });
          if (sr.ok) {
            const sj = await sr.json();
            const candidates = (sj?.results || []).filter((x) => x.media_type === 'movie' || x.media_type === 'tv');
            const yrMatch = year
              ? candidates.find((x) => String(x.release_date || x.first_air_date || '').startsWith(String(year)))
              : null;
            const pick = yrMatch || candidates[0];
            if (pick) {
              id = String(pick.id);
              resolvedType = pick.media_type;
            }
          }
        }
      }
      if (!id) return null;

      const append = resolvedType === 'tv' ? 'content_ratings' : 'release_dates';
      const url = `${apiBase}${resolvedType}/${id}?api_key=${tmdbKey}&append_to_response=${append}`;
      const r = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return null;
      const d = await r.json();

      const runtimeMins = resolvedType === 'tv'
        ? (Array.isArray(d.episode_run_time) ? d.episode_run_time.find((n) => n > 0) : 0) || d.last_episode_to_air?.runtime || 0
        : d.runtime || 0;

      const value = {
        tmdb_id: id,
        content_type: resolvedType,
        title: d.title || d.name || '',
        year: String(d.release_date || d.first_air_date || '').slice(0, 4),
        runtime: formatRuntime(runtimeMins),
        certification: pickCertification(d, resolvedType === 'tv'),
        rating: d.vote_average ? Number(d.vote_average).toFixed(1) : '',
        genres: (d.genres || []).map((g) => g.name).filter(Boolean),
        overview: d.overview || '',
        backdrop: d.backdrop_path ? `${TMDB_IMG}w1280${d.backdrop_path}` : '',
        poster: d.poster_path ? `${TMDB_IMG}w500${d.poster_path}` : '',
      };
      if (metaCache.size > 450) metaCache.clear();
      metaCache.set(cacheKey, { expiresAt: Date.now() + 6 * 3600e3, value });
      return value;
    } catch {
      return null;
    }
  }

  function recordAndCheckDuplicate({ dedupeKey, langs = [], qualities = [], print = '', episodes = 0, changeNote = '' }) {
    const prev = announced.get(dedupeKey);
    const epKey = episodes > 0 ? String(episodes) : '';
    const normQuals = [...new Set(qualities)];
    const normLangs = [...new Set(langs)];

    if (!prev) {
      const entry = {
        langs: new Set(normLangs),
        quals: new Set(normQuals),
        print: print || '',
        epKey,
        at: Date.now(),
      };
      announced.set(dedupeKey, entry);
      if (announced.size > 1400) {
        const oldest = announced.keys().next().value;
        announced.delete(oldest);
      }
      persist?.save?.(dedupeKey, { ...entry, lastChangeNote: changeNote || '' });
      return { skip: false, computedChange: changeNote || '' };
    }

    const addedLangs = normLangs.filter((l) => !prev.langs.has(l));
    const addedQuals = normQuals.filter((q) => !prev.quals.has(q));
    const upgradedPrint = (CLEAN_PRINT.test(print) && prev.print && !CLEAN_PRINT.test(prev.print)) ? print : '';
    const addedEp = (episodes > Number(prev.epKey || 0)) ? `${episodes} eps` : '';

    normLangs.forEach((l) => prev.langs.add(l));
    normQuals.forEach((q) => prev.quals.add(q));
    if (upgradedPrint || (!prev.print && print)) prev.print = print;
    if (episodes > Number(prev.epKey || 0)) prev.epKey = epKey;
    prev.at = Date.now();

    if (changeNote) {
      persist?.save?.(dedupeKey, { ...prev, lastChangeNote: changeNote });
      return { skip: false, computedChange: changeNote };
    }
    if (!addedLangs.length && !addedQuals.length && !upgradedPrint && !addedEp) {
      return { skip: true, computedChange: '' };
    }

    const parts = [];
    if (addedLangs.length) parts.push(`${addedLangs.join(', ')} audio`);
    if (addedQuals.length) parts.push(addedQuals.join(', '));
    if (upgradedPrint) parts.push(upgradedPrint);
    if (addedEp) parts.push(addedEp);
    const computed = `Added: ${parts.join(' · ')}`;
    persist?.save?.(dedupeKey, { ...prev, lastChangeNote: computed });
    return { skip: false, computedChange: computed };
  }

  function enqueue(fn) {
    const run = sendChain.then(async () => {
      const wait = Math.max(0, 1200 - (Date.now() - lastSentAt));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const res = await fn();
      lastSentAt = Date.now();
      return res;
    });
    sendChain = run.catch(() => {});
    return run;
  }

  async function announce({
    name,
    url,
    slug = '',
    tmdbId = null,
    contentType = 'movie',
    year = '',
    poster = '',
    coverPoster = '',
    genres = [],
    rating = '',
    overview = '',
    runtime = '',
    certification = '',
    changeNote = '',
    epTag = '',
    facets = {},
    skipDedupe = false,
  }) {
    if (!ready) return { skipped: 'telegram is not configured' };
    await hydrate();

    const langs = facets.langs || [];
    const qualities = facets.qualities || [];
    const print = facets.print || '';
    const episodes = facets.episodes || 0;

    const dedupeKey = tmdbId
      ? `${contentType || 'movie'}:${tmdbId}`
      : (slug ? `slug:${slug}` : `title:${cleanReleaseName(name).toLowerCase()}`);

    let effectiveChange = changeNote;
    if (!skipDedupe) {
      const check = recordAndCheckDuplicate({ dedupeKey, langs, qualities, print, episodes, changeNote });
      if (check.skip) return { skipped: 'duplicate state already announced' };
      effectiveChange = check.computedChange;
    }

    const needTmdb = !runtime || !certification || !genres.length || !overview || !coverPoster;
    const tmdb = needTmdb
      ? await fetchTelegramMeta({ tmdbId, contentType, title: name, year })
      : null;

    const caption = buildTelegramCaption({
      title: name || tmdb?.title || slug,
      year: year || tmdb?.year || '',
      url: url || `${siteOrigin}/watch/${encodeURIComponent(slug)}`,
      changeNote: effectiveChange,
      runtime: runtime || tmdb?.runtime || '',
      certification: certification || tmdb?.certification || '',
      rating: rating || tmdb?.rating || '',
      genres: genres.length ? genres : (tmdb?.genres || []),
      langs,
      qualities,
      print,
      quality: facets.quality || '',
      episodes,
      epTag,
      overview: overview || tmdb?.overview || '',
    });

    const targetUrl = url || `${siteOrigin}/watch/${encodeURIComponent(slug)}`;
    const keyboard = { inline_keyboard: [[{ text: '▶ Watch / Download', url: targetUrl }]] };
    const mediaCandidates = [coverPoster, tmdb?.backdrop, poster, tmdb?.poster]
      .filter((u, idx, arr) => u && /^https?:\/\//i.test(u) && arr.indexOf(u) === idx);

    return enqueue(async () => {
      for (const photo of mediaCandidates) {
        try {
          await tg('sendPhoto', {
            photo,
            caption,
            parse_mode: 'HTML',
            show_caption_above_media: true,
            reply_markup: keyboard,
          });
          return { posted: 'photo', changeNote: effectiveChange || null };
        } catch (e) {
          console.warn('   telegram photo failed, trying fallback:', e.message);
        }
      }
      try {
        await tg('sendMessage', {
          text: caption,
          parse_mode: 'HTML',
          reply_markup: keyboard,
          link_preview_options: { url: targetUrl, prefer_large_media: true },
        });
        return { posted: 'text', changeNote: effectiveChange || null };
      } catch (e) {
        return { failed: e.message };
      }
    });
  }

  return {
    ready,
    hydrate,
    tg,
    announce,
    announceFreshEvents: async (events = []) => {
      if (!ready || !events.length) return [];
      const results = [];
      for (const ev of events) {
        const it = ev.item || {};
        const url = `${siteOrigin}/watch/${encodeURIComponent(it.slug)}`;
        const out = await announce({
          name: it.title,
          slug: it.slug,
          url,
          tmdbId: it.tmdb_id,
          contentType: it.content_type || 'movie',
          year: it.year || '',
          poster: it.poster || '',
          coverPoster: it.cover_poster || '',
          genres: it.genres || [],
          rating: it.imdb_rating || '',
          overview: it.description || '',
          changeNote: ev.changeNote || '',
          epTag: ev.epTag || it.epTag || '',
          facets: {
            langs: it.languages || [],
            qualities: it.qualities || [],
            print: it.print || '',
          },
        });
        console.log(`📣 telegram source "${it.title}"${ev.changeNote ? ` (${ev.changeNote})` : ''}:`, JSON.stringify(out));
        results.push(out);
      }
      return results;
    },
    seedSnapshot: (args) => {
      const key = args?.dedupeKey;
      if (!key || announced.has(key)) return;
      recordAndCheckDuplicate({ ...args, changeNote: '' });
    },
  };
}
