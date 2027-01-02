import { Router } from 'express';
import axios from 'axios';
import * as fs from 'fs/promises'; 
import { URL } from 'url';

const router = Router();

export const TMDB_API_KEY = process.env.TMDB_API_KEY || "452111addfd12727f394865d09a805b4";
const BASE_URL = "https://api.themoviedb.org/3/";
const IMAGE_BASE_URL = "https://image.tmdb.org/t/p/w500"; 
const BACKDROP_BASE_URL = "https://image.tmdb.org/t/p/w1280"; 
const LOGO_BASE_URL = "https://image.tmdb.org/t/p/w300";
/* Images in English, with no text, and in the Indian languages most titles
   here are in: many Indian films have a logo only in their own script. */
const IMAGE_LANGS = 'en,null,hi,kn,ta,te,ml,bn,mr,pa,gu';
const VIDEO_LANGS = 'en,hi,kn,ta,te,ml,bn,mr,pa,gu,or,as,ur,ja,ko,es,fr,de,it,pt,ru,ar,zh,tr,th,id,vi,pl,nl,sv,da,no,fi,fa,uk,he,el,null';

function _scoreTrailerVideo(v) {
  let score = 0;
  if (v.type === 'Trailer') score += 100;
  else if (v.type === 'Teaser') score += 20;
  if (v.official) score += 50;
  const name = String(v.name || '');
  if (!/\b(fan|reaction|promo|tv\s*spot|glimpse|motion\s*poster|interview|making)\b/i.test(name)) score += 30;
  if (/\bofficial\b/i.test(name)) score += 10;
  return score;
}

function _collectTrailers(videos = [], originalLanguage = '') {
  const orig = String(originalLanguage || '').toLowerCase().trim();
  const bestByLang = new Map();
  for (const v of videos) {
    if (!v || v.site !== 'YouTube' || !v.key) continue;
    if (v.type !== 'Trailer' && v.type !== 'Teaser') continue;
    const lang = String(v.iso_639_1 || orig || 'en').toLowerCase().trim();
    const score = _scoreTrailerVideo(v);
    const prev = bestByLang.get(lang);
    if (!prev || score > prev._score) {
      bestByLang.set(lang, {
        lang,
        name: v.name || '',
        type: v.type,
        official: Boolean(v.official),
        original: Boolean(orig && lang === orig),
        site: 'YouTube',
        key: v.key,
        _score: score,
      });
    }
  }
  return Array.from(bestByLang.values())
    .sort((a, b) => {
      if (a.original !== b.original) return a.original ? -1 : 1;
      if ((a.lang === 'en') !== (b.lang === 'en')) return a.lang === 'en' ? -1 : 1;
      return b._score - a._score;
    })
    .map(({ _score, ...rest }) => rest);
}
const YOUTUBE_WATCH_BASE = "https://www.youtube.com/watch?v=";
const DATA_FILE_PATH = './data/data/all_south_indian_movies.json'; 
const CASTHQ_API_BASE = 'https://casthq.to/api'; 
const DEFAULT_CASTHQ_KEY = '154lzcrtrw3lelu26zf';

// ── OMDb / IMDb real rating ───────────────────────────────────────────────────
// Free key from https://www.omdbapi.com/apikey.aspx  (1 000 req/day on free tier)
const OMDB_API_KEY = process.env.OMDB_API_KEY || '';

/** In-memory cache: imdbId → { rating, ts } — refreshed every 24 h */
const _imdbCache = new Map();
const IMDB_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 h

/**
 * Fetch the **real IMDb rating** for a given IMDb ID.
 * Strategy: OMDb API if key is set, otherwise fall back to TMDB vote_average.
 * Returns e.g. "8.7" or null.
 */
export const fetchImdbRating = async (imdbId) => {
  if (!imdbId) return null;
  const cached = _imdbCache.get(imdbId);
  if (cached && Date.now() - cached.ts < IMDB_CACHE_TTL) return cached.rating;

  let rating = null;

  // Try OMDb API (returns real IMDb rating)
  if (OMDB_API_KEY) {
    try {
      const r = await axios.get('https://www.omdbapi.com/', {
        params: { i: imdbId, apikey: OMDB_API_KEY },
        timeout: 4000,
      });
      if (r.data?.Response === 'True' && r.data.imdbRating && r.data.imdbRating !== 'N/A') {
        rating = r.data.imdbRating; // e.g. "8.7"
      }
    } catch (e) { /* OMDb down or quota exhausted — fall through */ }
  }

  // Fallback: fetch rating from TMDB's own find-by-imdb endpoint
  if (!rating) {
    try {
      const r = await axiosWithRetry({
        method: 'get',
        url: `${BASE_URL}find/${imdbId}`,
        params: { api_key: TMDB_API_KEY, external_source: 'imdb_id' },
      });
      const hit = r.data?.movie_results?.[0] || r.data?.tv_results?.[0];
      if (hit?.vote_average) rating = Number(hit.vote_average).toFixed(1);
    } catch (e) { /* silent */ }
  }

  if (rating) _imdbCache.set(imdbId, { rating, ts: Date.now() });
  return rating;
};

// ── Axios with retry + Cloudflare Worker relay fallback ───────────────────────
// On Indian VPS hosts where ISP/routing drops api.themoviedb.org (ETIMEDOUT),
// fall back transparently through the Cloudflare Worker relay and remember the
// block for 10 minutes so subsequent searches respond immediately.
const TMDB_RELAY = (process.env.TMDB_RELAY_URL || 'https://jtv-proxy.sanjusanjay0444.workers.dev/').replace(/\/?$/, '/');
const DIRECT_BLOCK_TTL = 10 * 60 * 1000;
let _tmdbDirectBlockedUntil = 0;

function buildFullUrl(rawUrl, params) {
  const u = new URL(rawUrl);
  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        u.searchParams.set(k, String(v));
      }
    }
  }
  return u.toString();
}

const axiosWithRetry = async (config, retries = 3, delay = 500) => {
  const method = String(config?.method || 'get').toLowerCase();
  const rawUrl = String(config?.url || '');
  const isTmdbGet = method === 'get' && /^https:\/\/api\.themoviedb\.org\//i.test(rawUrl);

  const viaRelay = async () => {
    const fullUrl = buildFullUrl(rawUrl, config.params);
    const relayUrl = `${TMDB_RELAY}?url=${encodeURIComponent(fullUrl)}`;
    for (let j = 0; j < 2; j++) {
      try {
        return await axios({ ...config, url: relayUrl, params: undefined, timeout: config.timeout || 10000 });
      } catch (e) {
        if (j === 1 || (e.response?.status && e.response.status < 500 && e.response.status !== 429)) throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  };

  if (isTmdbGet && Date.now() < _tmdbDirectBlockedUntil) {
    return viaRelay();
  }

  for (let i = 0; i < retries; i++) {
    try {
      return await axios({
        ...config,
        ...(isTmdbGet ? { timeout: Math.min(config.timeout || 10000, 3500) } : {}),
      });
    } catch (err) {
      const netBlocked =
        err.code === "ECONNRESET" ||
        err.code === "ECONNABORTED" ||
        err.code === "ETIMEDOUT" ||
        err.code === "ENOTFOUND" ||
        err.code === "EAI_AGAIN";

      if (isTmdbGet && netBlocked) {
        _tmdbDirectBlockedUntil = Date.now() + DIRECT_BLOCK_TTL;
        console.warn(`[TMDB] Direct ${err.code || err.message} — switching to TMDB relay for 10m`);
        return viaRelay();
      }

      const isRetryable =
        netBlocked ||
        (err.response?.status >= 500 && err.response?.status < 600) ||
        err.response?.status === 429;

      if (!isRetryable || i === retries - 1) throw err;

      const wait = delay * Math.pow(2, i); // 500ms, 1000ms, 2000ms
      console.warn(`[TMDB Retry ${i + 1}/${retries}] ${err.code || err.response?.status} — retrying in ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
    }
  }
};

// Genre ID → Name maps (so list endpoints return strings not raw IDs)
const MOVIE_GENRE_MAP = {
  28:"Action",12:"Adventure",16:"Animation",35:"Comedy",80:"Crime",
  99:"Documentary",18:"Drama",10751:"Family",14:"Fantasy",36:"History",
  27:"Horror",10402:"Music",9648:"Mystery",10749:"Romance",
  878:"Science Fiction",10770:"TV Movie",53:"Thriller",10752:"War",37:"Western"
};
const TV_GENRE_MAP = {
  10759:"Action & Adventure",16:"Animation",35:"Comedy",80:"Crime",
  99:"Documentary",18:"Drama",10751:"Family",10762:"Kids",
  9648:"Mystery",10763:"News",10764:"Reality",10765:"Sci-Fi & Fantasy",
  10766:"Soap",10767:"Talk",10768:"War & Politics",37:"Western"
};

const LANG_DISPLAY = {
  ta:"Tamil",te:"Telugu",ml:"Malayalam",kn:"Kannada",hi:"Hindi",en:"English"
};

// ── Helpers ──────────────────────────────────────────────────────────────────

const _search_title_id = async (title) => {
  try {
    const r = await axiosWithRetry({ method:"get", url:`${BASE_URL}search/multi`, params:{ api_key:TMDB_API_KEY, query:title } });
    for (const result of r.data?.results || []) {
      if (result.media_type==='movie'||result.media_type==='tv')
        return { id:result.id, name:result.title||result.name, media_type:result.media_type };
    }
  } catch(e){ console.error("TMDB Title Search:",e.message); }
  return null;
};

const _search_imdb_id = async (imdb_id) => {
  try {
    const r = await axiosWithRetry({ method:"get", url:`${BASE_URL}find/${imdb_id}`, params:{ api_key:TMDB_API_KEY, external_source:'imdb_id' } });
    const results = r.data.movie_results.length>0 ? r.data.movie_results : r.data.tv_results;
    if(results.length>0){
      const media_type = r.data.movie_results.length>0 ? 'movie' : 'tv';
      return { id:results[0].id, name:results[0].title||results[0].name, media_type };
    }
  } catch(e){ console.error("TMDB IMDb Search:",e.message); }
  return null;
};

const _get_full_details = async (tmdb_id, media_type) => {
  try {
    const r = await axiosWithRetry({ method:"get", url:`${BASE_URL}${media_type}/${tmdb_id}`,
      params:{ api_key:TMDB_API_KEY, append_to_response:'credits,external_ids,videos,release_dates,content_ratings,images', include_image_language:IMAGE_LANGS, include_video_language:VIDEO_LANGS }
    });
    return r.data;
  } catch(e){ console.error("TMDB Details:",e.message); }
  return null;
};

const _get_certification = (details, media_type) => {
  const targets = ['IN','US'];
  if(media_type==='movie' && details.release_dates){
    for(const cc of targets){
      const cd = details.release_dates.results?.find(r=>r.iso_3166_1===cc);
      if(cd){ const rwc = cd.release_dates.find(r=>r.certification); if(rwc) return rwc.certification; }
    }
  } else if(media_type==='tv' && details.content_ratings){
    for(const cc of targets){
      const cd = details.content_ratings.results?.find(r=>r.iso_3166_1===cc);
      if(cd?.rating) return cd.rating;
    }
  }
  return null;
};

async function _get_season_details(tmdb_id, season_number){
  try {
    const r = await axiosWithRetry({ method:"get", url:`${BASE_URL}tv/${tmdb_id}/season/${season_number}`, params:{ api_key:TMDB_API_KEY } });
    return r.data;
  } catch(e){ return null; }
}

// Fetch logo + trailer for one item
const _get_logo_and_trailer = async (tmdb_id, media_type) => {
  try {
    const [imgR, vidR] = await Promise.all([
      axiosWithRetry({ method:"get", url:`${BASE_URL}${media_type}/${tmdb_id}/images`, params:{ api_key:TMDB_API_KEY, include_image_language:'en,null' } }),
      axiosWithRetry({ method:"get", url:`${BASE_URL}${media_type}/${tmdb_id}/videos`, params:{ api_key:TMDB_API_KEY, include_video_language:VIDEO_LANGS } })
    ]);
    // Set default timeout for all axios calls (10 seconds)
   axios.defaults.timeout = 10000;
    const logos = imgR.data?.logos || [];
    const logo  = logos.find(l=>l.iso_639_1==='en') || logos[0];
    const title_logo = logo ? `${LOGO_BASE_URL}${logo.file_path}` : null;
    const videos = vidR.data?.results || [];
    const trailer = videos.find(v=>v.site==='YouTube'&&v.type==='Trailer') || videos.find(v=>v.site==='YouTube'&&v.type==='Teaser');
    return { title_logo, trailer_key: trailer?.key || null };
  } catch(_){ return { title_logo:null, trailer_key:null }; }
};

// Turn raw TMDB list item into unified shape with genre NAMES (not IDs)
const _normalise_list_item = (item, media_type, enrichment={}) => {
  const title = item.title||item.name||'';
  const slug  = title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'');
  const genreMap = media_type==='tv' ? TV_GENRE_MAP : MOVIE_GENRE_MAP;
  const genres   = (item.genre_ids||[]).map(id=>genreMap[id]).filter(Boolean);
  const langCode = item.original_language||'en';
  return {
    id: item.id, tmdb_id: item.id, title, slug,
    content_type:     media_type,
    description:      item.overview||'',
    year:             (item.release_date||item.first_air_date||'').substring(0,4)||null,
    release_date:     item.release_date||item.first_air_date||null,
    poster_path:      item.poster_path||null,
    backdrop_path:    item.backdrop_path||null,
    poster_url:       item.poster_path  ? `${IMAGE_BASE_URL}${item.poster_path}`    : null,
    cover_poster_url: item.backdrop_path? `${BACKDROP_BASE_URL}${item.backdrop_path}`: null,
    imdb_rating:      item.vote_average ? Number(item.vote_average).toFixed(1)       : '0.0',
    vote_count:       item.vote_count||0,
    original_language: langCode,
    language_display:  LANG_DISPLAY[langCode]||langCode.toUpperCase(),
    genres,                          // ← actual genre name strings
    trailer_key: enrichment.trailer_key||null,
    title_logo:  enrichment.title_logo||null,
  };
};

// Enrich a batch (logos + trailers) with controlled concurrency
const _enrich_batch = async (items, concurrency=6) => {
  const results = [...items];
  for(let i=0; i<results.length; i+=concurrency){
    const chunk = results.slice(i, i+concurrency);
    const enrichments = await Promise.all(
      chunk.map(item=>_get_logo_and_trailer(item.tmdb_id, item.content_type))
    );
    enrichments.forEach((e,j)=>{ results[i+j]={...results[i+j],...e}; });
  }
  return results;
};

// ── /tmdb-details ─────────────────────────────────────────────────────────────

router.get('/tmdb-details', async (req, res) => {
  const { title, imdb_id, imdbId, tmdbId, contentType } = req.query;
  const final_imdb_id = imdb_id || imdbId;

  let top_result = null;

  if (tmdbId) {
    // Direct TMDB ID — skip search entirely, fastest path
    const media_type = contentType === "tv" ? "tv" : contentType === "movie" ? "movie" : "movie";
    top_result = { id: Number(tmdbId), name: "", media_type };
  } else if (final_imdb_id) {
    top_result = await _search_imdb_id(final_imdb_id);
  } else if (title) {
    top_result = await _search_title_id(title);
  } else {
    return res.status(400).json({ success: false, message: "Must provide tmdbId, imdbId, or title." });
  }

  if (!top_result) return res.status(404).json({ success: false, error_type: "TitleNotFound", message: "No match found." });

  let { id: tmdb_id, media_type } = top_result;

  // ── Fetch full details ──
  let details = await _get_full_details(tmdb_id, media_type);

  // If we guessed "movie" from tmdbId but it's actually a TV show, retry as tv
  if (details && tmdbId && !contentType && (details.first_air_date || details.number_of_seasons != null)) {
    media_type = "tv";
    details = await _get_full_details(tmdb_id, "tv");
  }
  // If movie fetch returned nothing, try tv
  if (!details && tmdbId && media_type === "movie") {
    media_type = "tv";
    details = await _get_full_details(tmdb_id, "tv");
  }

  if (!details) return res.status(500).json({ success: false, error_type: "DetailsFetchFailed", message: "Failed to fetch details." });

  // ── Episodes for TV ──
  let episodes_list = [];
  if (media_type === 'tv' && details.seasons) {
    const validSeasons = details.seasons.filter(s => s.season_number > 0); // skip season 0 (specials)
    const seasonsData = await Promise.all(
      validSeasons.map(s => _get_season_details(tmdb_id, s.season_number))
    );
    seasonsData.forEach(season => {
      if (season?.episodes) season.episodes.forEach(ep => {
        episodes_list.push({
          season:      ep.season_number,
          episode:     ep.episode_number,
          title:       ep.name || `Episode ${ep.episode_number}`,
          overview:    ep.overview || "",
          air_date:    ep.air_date || null,
          still_path:  ep.still_path ? `${IMAGE_BASE_URL}${ep.still_path}` : null,
          runtime:     ep.runtime || null,   // minutes, for the player's episode list
        });
      });
    });
  }

  const runtime = media_type === 'movie' ? (details.runtime || 0) : (details.episode_run_time?.[0] || 0);

  // ── Theatrical release date ──
  let real_theatrical_date = null;
  if (media_type === 'movie' && details.release_dates) {
    const preferred = ['IN', 'US', 'GB'];
    const sorted = (details.release_dates.results || []).sort((a, b) => {
      return (preferred.indexOf(a.iso_3166_1) === -1 ? 99 : preferred.indexOf(a.iso_3166_1))
           - (preferred.indexOf(b.iso_3166_1) === -1 ? 99 : preferred.indexOf(b.iso_3166_1));
    });
    for (const region of sorted) {
      const t = region.release_dates.find(rd => rd.type === 3 || rd.type === 2);
      if (t) { real_theatrical_date = t.release_date; break; }
    }
    real_theatrical_date = real_theatrical_date || details.release_date;
  } else {
    real_theatrical_date = details.release_date || details.first_air_date;
  }

  // ── Trailer ──
  const videos = details.videos?.results || [];
  const trailers = _collectTrailers(videos, details.original_language);
  const trailer = trailers[0]
               || videos.find(v => v.site === 'YouTube' && v.type === 'Trailer')
               || videos.find(v => v.site === 'YouTube' && v.type === 'Teaser');
  const trailer_key = trailer?.key || null;
  const trailer_url = trailer_key ? `${YOUTUBE_WATCH_BASE}${trailer_key}` : null;

  // ── Cast ──
  // `id` is the person's TMDB id: the page links each face to /person/:id.
  const cast_list = (details.credits?.cast || []).slice(0, 10).map(m => ({
    id: m.id, name: m.name, character: m.character, profile_path: m.profile_path || null,
    profile_url: m.profile_path ? `${IMAGE_BASE_URL}${m.profile_path}` : null,
  }));

  // ── Logo ──
  // English first, then one with no language, then the title's own language.
  const logos = details.images?.logos || [];
  const logo  = logos.find(l => l.iso_639_1 === 'en') || logos.find(l => !l.iso_639_1)
             || logos.find(l => l.iso_639_1 === details.original_language) || logos[0];
  const title_logo = logo ? `${LOGO_BASE_URL}${logo.file_path}` : null;

  /* Every image TMDB has, best voted first, for the admin to choose from when
     adding a title. The single picks above stay what everything else uses. */
  const byVotes = (a, b) => (b.vote_average || 0) - (a.vote_average || 0) || (b.vote_count || 0) - (a.vote_count || 0);
  const imageList = (list, base) => [...(list || [])].sort(byVotes).slice(0, 30).map(i => ({
    url: `${base}${i.file_path}`, thumb: `https://image.tmdb.org/t/p/w300${i.file_path}`,
    lang: i.iso_639_1 || null, width: i.width, height: i.height,
  }));
  const images = {
    backdrops: imageList(details.images?.backdrops, BACKDROP_BASE_URL),
    logos:     imageList(details.images?.logos, LOGO_BASE_URL),
    posters:   imageList(details.images?.posters, IMAGE_BASE_URL),
  };

  const slug = (details.title || details.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

  res.json({
    success: true,
    data: {
      tmdb_id:          details.id,
      title:            details.title || details.name,
      slug,
      content_type:     media_type,
      description:      details.overview || 'Description not available.',
      year:             real_theatrical_date ? real_theatrical_date.substring(0, 4) : null,
      release_date:     real_theatrical_date,
      runtime,
      number_of_seasons: details.number_of_seasons || null,
      poster_url:       details.poster_path  ? `${IMAGE_BASE_URL}${details.poster_path}`    : null,
      cover_poster_url: details.backdrop_path? `${BACKDROP_BASE_URL}${details.backdrop_path}`: null,
      title_logo,
      images,
      original_language: details.original_language,
      imdb_rating:      await (async () => {
        const iid = details.external_ids?.imdb_id || details.imdb_id || null;
        const real = await fetchImdbRating(iid);
        return real || (details.vote_average ? details.vote_average.toFixed(1) : "0.0");
      })(),
      vote_count:       details.vote_count || 0,
      cast:             cast_list,
      genres:           (details.genres || []).map(g => g.name),
      imdb_id:          details.external_ids?.imdb_id || details.imdb_id || null,
      trailer_url,
      trailer_key,
      trailers,
      certification:    _get_certification(details, media_type),
      episodes:         episodes_list,
      /* A film that is part of a series of films — TMDB's own grouping, not
         ours. Only films have one; a TV detail leaves it null. The page uses
         it to offer the rest of the set. */
      collection:       details.belongs_to_collection ? {
        id:       details.belongs_to_collection.id,
        name:     details.belongs_to_collection.name,
        poster:   details.belongs_to_collection.poster_path
          ? `${IMAGE_BASE_URL}${details.belongs_to_collection.poster_path}` : null,
        backdrop: details.belongs_to_collection.backdrop_path
          ? `${BACKDROP_BASE_URL}${details.belongs_to_collection.backdrop_path}` : null,
      } : null,
    }
  });
});

// ── /tmdb-collection ──────────────────────────────────────────────────────────
// GET /api/tmdb-collection?id=86311
// Every film in one of TMDB's collections, in release order, with the art a
// page needs to list them. Nothing here is specific to what we hold — the page
// matches these against our own rows and offers the ones we have.
router.get('/tmdb-collection', async (req, res) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ success: false, message: "Must provide id." });

  try {
    const r = await axiosWithRetry({
      method: "get",
      url: `${BASE_URL}collection/${encodeURIComponent(id)}`,
      params: { api_key: TMDB_API_KEY, language: "en-US" },
    });
    const c = r?.data;
    if (!c) return res.status(404).json({ success: false, message: "Collection not found." });

    /* Released first, oldest first — a collection page that opens on the
       sequel reads as an accident. Unreleased parts keep their place at the
       end rather than being dropped, because "coming soon" is information. */
    const parts = (c.parts || [])
      .map((m) => ({
        tmdb_id:  m.id,
        title:    m.title || m.name,
        year:     (m.release_date || "").slice(0, 4) || null,
        date:     m.release_date || "",
        overview: m.overview || "",
        rating:   m.vote_average ? Number(m.vote_average).toFixed(1) : null,
        poster:   m.poster_path ? `${IMAGE_BASE_URL}${m.poster_path}` : null,
        backdrop: m.backdrop_path ? `${BACKDROP_BASE_URL}${m.backdrop_path}` : null,
      }))
      .sort((a, b) => (a.date ? 0 : 1) - (b.date ? 0 : 1) || a.date.localeCompare(b.date));

    res.json({
      success: true,
      data: {
        id: c.id,
        name: c.name,
        overview: c.overview || "",
        poster: c.poster_path ? `${IMAGE_BASE_URL}${c.poster_path}` : null,
        backdrop: c.backdrop_path ? `${BACKDROP_BASE_URL}${c.backdrop_path}` : null,
        parts,
      },
    });
  } catch (e) {
    console.error("tmdb-collection:", e.message);
    res.status(500).json({ success: false, message: "Failed to fetch collection." });
  }
});

// ── /tmdb-network ─────────────────────────────────────────────────────────────
// A "studio": the shows + movies for one streaming brand, from TMDB discover.
//   GET /api/tmdb-network?network=<id>&provider=<id>&company=<id>&region=IN&page=1
// TV comes from with_networks (a TMDB network), or with_watch_providers when a
// provider id is given; movies come from with_watch_providers, or with_companies.
// Whatever ids a studio has are used; the rest are skipped. Results merge and
// sort by popularity so the row leads with what people actually watch.
router.get('/tmdb-network', async (req, res) => {
  // Ids may be OR-lists (TMDB accepts "2303|2616"), so keep digits and pipes.
  const network  = String(req.query.network  || '').replace(/[^0-9|]/g, '');
  const provider = String(req.query.provider || '').replace(/[^0-9|]/g, '');
  // Some brands have a different provider id in India (Prime 119, Disney→JioHotstar
  // 2336). When given, it's used for the India slice; otherwise the global one is.
  const providerIn = String(req.query.providerIn || '').replace(/[^0-9|]/g, '') || provider;
  const company  = String(req.query.company  || '').replace(/[^0-9|]/g, '');
  const region   = String(req.query.region   || 'US').slice(0, 2).toUpperCase() || 'US';
  const type     = String(req.query.type || 'both').toLowerCase();   // movie | tv | both
  const page     = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), 500);
  if (!network && !provider && !company) {
    return res.status(400).json({ success: false, message: 'Pass network, provider or company.' });
  }

  const discover = async (type, params) => {
    try {
      const r = await axiosWithRetry({
        method: 'get', url: `${BASE_URL}discover/${type}`,
        params: { api_key: TMDB_API_KEY, language: 'en-US', include_adult: false,
          sort_by: 'popularity.desc', page, 'vote_count.gte': 20, ...params },
      });
      return { results: r?.data?.results || [], total_pages: r?.data?.total_pages || 1 };
    } catch { return { results: [], total_pages: 1 }; }
  };

  try {
    const tvParams    = network ? { with_networks: network }
                       : provider ? { with_watch_providers: provider, watch_region: region } : null;
    const movieParams = company ? { with_companies: company }
                       : provider ? { with_watch_providers: provider, watch_region: region } : null;

    /* TMDB popularity is global, so every studio otherwise fills with Hollywood.
       Alongside the general set we pull an India-origin set (same network/provider,
       watch_region IN, origin country IN) and interleave the two, so each studio
       shows Indian films & shows next to the global hits instead of only them. */
    // Network stays as-is (its catalogue is the brand's own); a provider slice
    // swaps to the India provider id and watch_region IN.
    const indianise = (p) => p && (p.with_networks || p.with_companies
      ? { ...p, with_origin_country: 'IN' }
      : { with_watch_providers: providerIn, watch_region: 'IN', with_origin_country: 'IN' });

    const wantTv    = type !== 'movie';
    const wantMovie = type !== 'tv';
    const none = Promise.resolve({ results: [], total_pages: 1 });
    const [tvGen, tvIn, mvGen, mvIn] = await Promise.all([
      wantTv    && tvParams    ? discover('tv', tvParams)                : none,
      wantTv    && tvParams    ? discover('tv', indianise(tvParams))     : none,
      wantMovie && movieParams ? discover('movie', movieParams)          : none,
      wantMovie && movieParams ? discover('movie', indianise(movieParams)) : none,
    ]);

    const norm = (list, mt) => list.map((x) => _normalise_list_item(x, mt)).filter((x) => x.poster_path);
    // Indian first in each pool, then interleave Indian/global so both run all the way down.
    const indian = [...norm(tvIn.results, 'tv'), ...norm(mvIn.results, 'movie')];
    const global = [...norm(tvGen.results, 'tv'), ...norm(mvGen.results, 'movie')];
    const seen = new Set();
    const items = [];
    const n = Math.max(indian.length, global.length);
    for (let i = 0; i < n; i++) {
      for (const x of [indian[i], global[i]]) {
        if (x && !seen.has(x.tmdb_id)) { seen.add(x.tmdb_id); items.push(x); }
      }
    }

    res.json({
      success: true,
      page,
      total_pages: Math.max(tvGen.total_pages, tvIn.total_pages, mvGen.total_pages, mvIn.total_pages),
      data: items,
    });
  } catch (e) {
    console.error('tmdb-network:', e.message);
    res.status(500).json({ success: false, message: 'Failed to fetch studio titles.' });
  }
});

// ── /tmdb-episodes ────────────────────────────────────────────────────────────
// GET /api/tmdb-episodes?tmdbId=12345
// GET /api/tmdb-episodes?imdbId=tt1234567
// Fetches all episodes for a TV series directly from TMDB season API

router.get('/tmdb-episodes', async (req, res) => {
  const { tmdbId, imdbId } = req.query;
  if (!tmdbId && !imdbId) return res.status(400).json({ success: false, message: "Must provide tmdbId or imdbId." });

  try {
    let final_tmdb_id = tmdbId ? Number(tmdbId) : null;

    // If only imdbId provided, resolve to tmdb_id first
    if (!final_tmdb_id && imdbId) {
      const found = await _search_imdb_id(imdbId);
      if (!found || found.media_type !== 'tv') {
        return res.status(404).json({ success: false, message: "TV series not found for this IMDb ID." });
      }
      final_tmdb_id = found.id;
    }

    // Fetch show-level details to get season count
    const showDetails = await axiosWithRetry({ method:"get", url:`${BASE_URL}tv/${final_tmdb_id}`, params:{ api_key: TMDB_API_KEY } });
    const seasons = (showDetails.data?.seasons || []).filter(s => s.season_number > 0);

    if (seasons.length === 0) {
      return res.json({ success: true, episodes: [], total_seasons: 0 });
    }

    // Fetch all seasons in parallel
    const seasonsData = await Promise.all(
      seasons.map(s => _get_season_details(final_tmdb_id, s.season_number))
    );

    const episodes = [];
    seasonsData.forEach(season => {
      if (!season?.episodes) return;
      season.episodes.forEach(ep => {
        episodes.push({
          season:                ep.season_number,
          season_number:         ep.season_number,
          episode:               ep.episode_number,
          episodeNumberInSeason: ep.episode_number,
          title:                 ep.name || `Episode ${ep.episode_number}`,
          name:                  ep.name || `Episode ${ep.episode_number}`,
          overview:              ep.overview || "",
          description:           ep.overview || "",
          air_date:              ep.air_date || null,
          still_path:            ep.still_path || null,
          thumbnail:             ep.still_path ? `${IMAGE_BASE_URL}${ep.still_path}` : null,
          runtime:               ep.runtime || null,
        });
      });
    });

    res.json({
      success:       true,
      tmdb_id:       final_tmdb_id,
      total_seasons: seasons.length,
      total_episodes: episodes.length,
      episodes,
    });
  } catch (e) {
    console.error('TMDB Episodes:', e.message);
    res.status(500).json({ success: false, message: "Failed to fetch episodes.", details: e.message });
  }
});

// ── /tmdb-trending ────────────────────────────────────────────────────────────
// GET /api/tmdb-trending?time_window=week&page=1

router.get('/tmdb-trending', async (req, res) => {
  const time_window = req.query.time_window||'week';
  const page = req.query.page||1;
  try {
    const r = await axiosWithRetry({ method:'get', url:`${BASE_URL}trending/all/${time_window}`, params:{ api_key:TMDB_API_KEY, page } });
    const items    = (r.data.results||[]).map(item=>_normalise_list_item(item, item.media_type||'movie'));
    const enriched = await _enrich_batch(items, 6);
    res.json({ success:true, page:r.data.page, total_pages:r.data.total_pages, results:enriched });
  } catch(e){
    console.error('TMDB Trending:',e.message);
    res.status(500).json({ success:false, message:'Failed to fetch trending.', details:e.message });
  }
});

// ── /tmdb-popular ─────────────────────────────────────────────────────────────
// GET /api/tmdb-popular?page=1&region=IN

router.get('/tmdb-popular', async (req, res) => {
  const page=req.query.page||1, region=req.query.region||'';
  try {
    const r = await axiosWithRetry({ method:'get', url:`${BASE_URL}movie/popular`, params:{ api_key:TMDB_API_KEY, page, region:region||undefined } });
    const items    = (r.data.results||[]).map(item=>_normalise_list_item(item,'movie'));
    const enriched = await _enrich_batch(items, 6);
    res.json({ success:true, page:r.data.page, total_pages:r.data.total_pages, results:enriched });
  } catch(e){
    console.error('TMDB Popular Movies:',e.message);
    res.status(500).json({ success:false, message:'Failed to fetch popular movies.', details:e.message });
  }
});

// ── /tmdb-popular-tv ──────────────────────────────────────────────────────────
// GET /api/tmdb-popular-tv?page=1

router.get('/tmdb-popular-tv', async (req, res) => {
  const page=req.query.page||1;
  try {
    const r = await axiosWithRetry({ method:'get', url:`${BASE_URL}tv/popular`, params:{ api_key:TMDB_API_KEY, page } });
    const items    = (r.data.results||[]).map(item=>_normalise_list_item(item,'tv'));
    const enriched = await _enrich_batch(items, 6);
    res.json({ success:true, page:r.data.page, total_pages:r.data.total_pages, results:enriched });
  } catch(e){
    console.error('TMDB Popular TV:',e.message);
    res.status(500).json({ success:false, message:'Failed to fetch popular TV.', details:e.message });
  }
});

// ── /tmdb-regional ────────────────────────────────────────────────────────────
// GET /api/tmdb-regional?lang=ta&type=movie&page=1
//   lang: ta | te | ml | kn | hi | en   (ISO 639-1)
//   type: movie | tv

router.get('/tmdb-regional', async (req, res) => {
  const lang    = req.query.lang    || 'ta';
  const type    = req.query.type    || 'movie';
  const page    = req.query.page    || 1;
  const sort_by = req.query.sort_by || 'popularity.desc';
  // min_votes: lower it (e.g. 10) to surface far more titles for smaller
  // languages like Kannada/Malayalam. enrich=0 skips the logo/trailer
  // enrichment so bulk pages come back with a single TMDB call.
  const min_votes = Math.max(parseInt(req.query.min_votes, 10) || 50, 0);
  const enrich    = req.query.enrich !== '0';
  try {
    const r = await axiosWithRetry({
      method:'get',
      url:`${BASE_URL}discover/${type}`,
      params:{ api_key:TMDB_API_KEY, with_original_language:lang, sort_by, page, include_adult:false, 'vote_count.gte':min_votes }
    });
    const items    = (r.data.results||[]).map(item=>_normalise_list_item(item, type));
    const enriched = enrich ? await _enrich_batch(items, 6) : items;
    res.json({ success:true, language:lang, language_name:LANG_DISPLAY[lang]||lang, content_type:type, page:r.data.page, total_pages:r.data.total_pages, total_results:r.data.total_results, results:enriched });
  } catch(e){
    console.error(`TMDB Regional [${lang}/${type}]:`,e.message);
    res.status(500).json({ success:false, message:`Failed to fetch ${lang} ${type}.`, details:e.message });
  }
});

// ── /tmdb-recommendations ─────────────────────────────────────────────────────
// GET /api/tmdb-recommendations?tmdbId=123&contentType=tv[&genres=Drama,Comedy][&lang=kn]
//   TMDB's own "recommendations", topped up with "similar" and — when we still
//   have room — a genre discover pass, so a title always comes back with
//   something to show. Results are normalised like every other list endpoint.

router.get('/tmdb-recommendations', async (req, res) => {
  const { tmdbId, genres, lang } = req.query;
  const type = req.query.contentType === 'tv' ? 'tv' : 'movie';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 40);
  const enrich = req.query.enrich !== '0';

  try {
    const seen = new Set();
    const out  = [];
    const push = (items) => {
      (items || []).forEach(it => {
        if (!it?.id || seen.has(it.id) || String(it.id) === String(tmdbId)) return;
        seen.add(it.id);
        out.push(_normalise_list_item(it, it.media_type === 'tv' ? 'tv' : it.media_type === 'movie' ? 'movie' : type));
      });
    };

    if (tmdbId) {
      const [recs, sim] = await Promise.all([
        axiosWithRetry({ method:'get', url:`${BASE_URL}${type}/${tmdbId}/recommendations`, params:{ api_key:TMDB_API_KEY } }).catch(() => null),
        axiosWithRetry({ method:'get', url:`${BASE_URL}${type}/${tmdbId}/similar`,         params:{ api_key:TMDB_API_KEY } }).catch(() => null),
      ]);
      push(recs?.data?.results);
      push(sim?.data?.results);
    }

    // Genre fallback/top-up — the caller sends the genre NAMES it knows about
    // (ours from Supabase, TMDB's from the detail call).
    if (out.length < limit && genres) {
      const wanted = String(genres).split(',').map(g => g.trim().toLowerCase()).filter(Boolean);
      const map = type === 'tv' ? TV_GENRE_MAP : MOVIE_GENRE_MAP;
      const ids = Object.entries(map)
        .filter(([, name]) => wanted.includes(String(name).toLowerCase()))
        .map(([id]) => id);
      if (ids.length) {
        const discover = (extra = {}) => axiosWithRetry({ method:'get', url:`${BASE_URL}discover/${type}`, params:{
          api_key: TMDB_API_KEY,
          with_genres: ids.join(','),
          sort_by: 'popularity.desc',
          include_adult: false,
          'vote_count.gte': 25,
          ...extra,
        }}).catch(() => null);

        // Language is a preference, not a filter: TMDB has very little regional
        // TV, so a lang-scoped discover often comes back empty.
        let d = lang ? await discover({ with_original_language: lang }) : null;
        if (!d?.data?.results?.length) d = await discover();
        push(d?.data?.results);
      }
    }

    /* An Indian slice too, so a global title's row isn't all Hollywood. Same
       genres, origin India; kept apart, then interleaved ~1-in-3 below. */
    const indianItems = [];
    if (req.query.indian === '1') {
      const map = type === 'tv' ? TV_GENRE_MAP : MOVIE_GENRE_MAP;
      const wanted = String(genres || '').split(',').map(g => g.trim().toLowerCase()).filter(Boolean);
      const ids = Object.entries(map).filter(([, n]) => wanted.includes(String(n).toLowerCase())).map(([id]) => id);
      const d = await axiosWithRetry({ method:'get', url:`${BASE_URL}discover/${type}`, params:{
        api_key: TMDB_API_KEY, sort_by:'popularity.desc', include_adult:false,
        with_origin_country:'IN', 'vote_count.gte':8, ...(ids.length ? { with_genres: ids.join(',') } : {}),
      }}).catch(() => null);
      (d?.data?.results || []).forEach(it => {
        if (!it?.id || seen.has(it.id) || String(it.id) === String(tmdbId)) return;
        seen.add(it.id); indianItems.push(_normalise_list_item(it, type));
      });
    }

    let sliced;
    if (indianItems.length) {
      sliced = []; let gi = 0, ii = 0;
      while (sliced.length < limit && (gi < out.length || ii < indianItems.length)) {
        if (sliced.length % 3 === 2 && ii < indianItems.length) sliced.push(indianItems[ii++]);
        else if (gi < out.length) sliced.push(out[gi++]);
        else if (ii < indianItems.length) sliced.push(indianItems[ii++]);
        else break;
      }
    } else {
      sliced = out.slice(0, limit);
    }
    const enriched = enrich ? await _enrich_batch(sliced, 6) : sliced;
    res.json({ success:true, tmdb_id: tmdbId ? Number(tmdbId) : null, content_type:type, results:enriched });
  } catch (e) {
    console.error('TMDB Recommendations:', e.message);
    res.status(500).json({ success:false, message:'Failed to fetch recommendations.', details:e.message });
  }
});

// ── /tmdb-search ──────────────────────────────────────────────────────────────
// GET /api/tmdb-search?query=...&type=movie|tv|multi&lang=ta&page=1
//   Multi-result TMDB search. type narrows to movies or TV shows; lang filters
//   results to one original language (ISO 639-1). Results are enriched with
//   logos + trailer keys.

router.get('/tmdb-search', async (req, res) => {
  const query = (req.query.query || '').trim();
  if (!query) return res.status(400).json({ success:false, message:'Must provide query.' });
  const type = ['movie','tv'].includes(req.query.type) ? req.query.type : 'multi';
  const lang = (req.query.lang || '').trim();
  const page = req.query.page || 1;
  try {
    const r = await axiosWithRetry({ method:"get", url:`${BASE_URL}search/${type}`,
      params:{ api_key:TMDB_API_KEY, query, page, include_adult:false }
    });
    let raw = r.data.results || [];
    if (type === 'multi') raw = raw.filter(it => it.media_type === 'movie' || it.media_type === 'tv');
    if (lang) raw = raw.filter(it => it.original_language === lang);
    const items = raw.slice(0, 18).map(it => _normalise_list_item(it, type === 'multi' ? it.media_type : type));
    const enriched = await _enrich_batch(items, 6);
    res.json({ success:true, query, content_type:type, language:lang || null, page:r.data.page, total_pages:r.data.total_pages, results:enriched });
  } catch(e){
    console.error(`TMDB Search [${query}]:`, e.message);
    res.status(500).json({ success:false, message:'Failed to search TMDB.', details:e.message });
  }
});

// ── /tmdb-slug ────────────────────────────────────────────────────────────────
// GET /api/tmdb-slug?slug=prince | prince-2022 | the-family-man
//   The title a /watch/<slug> address means, for one we hold nothing for —
//   typed, shared or bookmarked. TMDB's search ranks by popularity, not by
//   how exact the name is (the Tamil "Prince" is on page 4), so five raw
//   pages of films and of series are read and only a title whose own slug is
//   this one is taken; failing that, one holding every word of it in order
//   ("kantara-chapter-1" → "Kantara - A Legend: Chapter 1"). Of several, the
//   slug's year decides; else an Indian-language title, then one people have
//   voted on, then the newest. { success, result } — result null if none.

const INDIAN = new Set(['ta','te','hi','ml','kn','bn','mr','pa','gu','or','ur']);
const slugCache = new Map();
const slugify = (t) => String(t||'').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g,'')
  .replace(/&/g,' and ').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');

router.get('/tmdb-slug', async (req, res) => {
  const want = slugify(String(req.query.slug||'').replace(/-{2,}/g,'-'));
  if (!want) return res.status(400).json({ success:false, message:'Must provide slug.' });
  const hit = slugCache.get(want);
  if (hit && Date.now() - hit.at < 24*3600e3) return res.json({ success:true, result: hit.result });
  try {
    const ym = want.match(/^(.+?)-((?:19|20)\d{2})$/);
    const base = ym ? ym[1] : want, year = ym ? ym[2] : '';
    const query = base.replace(/-+/g,' ');
    const page = (type, p) => axiosWithRetry({ method:'get', url:`${BASE_URL}search/${type}`, params:{ api_key:TMDB_API_KEY, query, page:p, include_adult:false }, timeout:10000 })
      .then((r) => (r.data.results||[]).map((it) => _normalise_list_item(it, type))).catch(() => []);
    const all = (await Promise.all(['movie','tv'].flatMap((t) => [1,2,3,4,5].map((p) => page(t,p))))).flat();
    let pool = all.filter((h) => { const sl = slugify(h.title); return sl === base || sl === want; });
    if (!pool.length) {
      const words = base.split('-');
      const inOrder = (sl) => { let i = 0; for (const w of sl.split('-')) if (w === words[i]) i++; return i === words.length; };
      pool = all.filter((h) => { const sl = slugify(h.title); return inOrder(sl) && sl.split('-').length <= words.length + 3; });
    }
    if (year) { const y = pool.filter((h) => String(h.year) === year); if (y.length) pool = y; }
    const seen = (h) => (h.vote_count >= 5 ? 1 : 0);
    pool.sort((a, b) => (INDIAN.has(b.original_language) - INDIAN.has(a.original_language))
      || seen(b) - seen(a) || (Number(b.year)||0) - (Number(a.year)||0) || b.vote_count - a.vote_count);
    let result = pool[0] || null;
    if (result) result = (await _enrich_batch([result], 1))[0] || result;
    slugCache.set(want, { at: Date.now(), result });
    if (slugCache.size > 2000) slugCache.delete(slugCache.keys().next().value);
    res.json({ success:true, result });
  } catch (e) {
    res.status(500).json({ success:false, message:'Failed to find that title.', details:e.message });
  }
});

// ── /tmdb-trending-language ───────────────────────────────────────────────────
// GET /api/tmdb-trending-language?lang=ta&type=movie&limit=5
//   Top trending titles for one original language: recent releases (last 12
//   months) sorted by TMDB popularity, topped up from all-time popular if the
//   recent window is too thin. Results are enriched with logo + trailer.

router.get('/tmdb-trending-language', async (req, res) => {
  const lang  = req.query.lang || 'ta';
  const type  = req.query.type === 'tv' ? 'tv' : 'movie';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), 20);
  const dateField = type === 'tv' ? 'first_air_date' : 'primary_release_date';
  const today = new Date().toISOString().slice(0, 10);
  const from  = new Date(Date.now() - 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  try {
    const r = await axiosWithRetry({
      method: 'get',
      url: `${BASE_URL}discover/${type}`,
      params: {
        api_key: TMDB_API_KEY, with_original_language: lang, sort_by: 'popularity.desc',
        include_adult: false, 'vote_count.gte': 10,
        [`${dateField}.gte`]: from, [`${dateField}.lte`]: today,
      }
    });
    let items = (r.data.results || []).slice(0, limit).map(item => _normalise_list_item(item, type));

    if (items.length < limit) {
      const fb = await axiosWithRetry({
        method: 'get',
        url: `${BASE_URL}discover/${type}`,
        params: { api_key: TMDB_API_KEY, with_original_language: lang, sort_by: 'popularity.desc', include_adult: false, 'vote_count.gte': 50 }
      });
      const have = new Set(items.map(i => i.id));
      for (const item of fb.data.results || []) {
        if (items.length >= limit) break;
        if (!have.has(item.id)) items.push(_normalise_list_item(item, type));
      }
    }

    const enriched = await _enrich_batch(items, 5);
    res.json({ success: true, language: lang, language_name: LANG_DISPLAY[lang] || lang, content_type: type, results: enriched });
  } catch (e) {
    console.error(`TMDB Trending Language [${lang}/${type}]:`, e.message);
    res.status(500).json({ success: false, message: `Failed to fetch trending ${lang} ${type}.`, details: e.message });
  }
});

// ── /tmdb-enrich (POST) ───────────────────────────────────────────────────────
// Body: [{ tmdb_id, content_type }, ...]  → [{ tmdb_id, title_logo, trailer_key }]

router.post('/tmdb-enrich', async (req, res) => {
  const items = req.body;
  if(!Array.isArray(items)||items.length===0) return res.status(400).json({ success:false, message:'Body must be non-empty array.' });
  try {
    const enrichments = await Promise.all(
      items.map(({tmdb_id,content_type})=>_get_logo_and_trailer(tmdb_id,content_type||'movie').then(e=>({tmdb_id,...e})))
    );
    res.json({ success:true, results:enrichments });
  } catch(e){ res.status(500).json({ success:false, details:e.message }); }
});

// ── CastHQ ────────────────────────────────────────────────────────────────────

router.get('/casthq/direct-link', async (req, res) => {
  const API_KEY=req.query.key||DEFAULT_CASTHQ_KEY, FILE_CODE=req.query.file_code, QUALITY=req.query.q||'', HLS=req.query.hls||1;
  if(!FILE_CODE) return res.status(400).json({ success:false, message:'Missing file_code' });
  let hlsUrl=null;
  try {
    const apiData=(await axios.get(`${CASTHQ_API_BASE}/file/direct_link?key=${API_KEY}&file_code=${FILE_CODE}&q=${QUALITY}&hls=${HLS}`)).data;
    if(apiData.status!==200||!apiData.result?.hls_direct) return res.status(apiData.status||502).json({ success:false, error:'Failed to retrieve HLS link.', details:apiData.msg });
    hlsUrl=apiData.result.hls_direct;
  } catch(e){ return res.status(e.response?.status||500).json({ success:false, error:e.message }); }
  try {
    const streamResponse=await axios({ method:'get', url:hlsUrl, responseType:'stream', headers:{ 'Host':new URL(hlsUrl).host, 'User-Agent':'Mozilla/5.0' } });
    res.setHeader('Content-Type','application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control','no-cache, no-store, must-revalidate');
    streamResponse.data.pipe(res);
    streamResponse.data.on('error',(err)=>{ if(!res.headersSent) res.status(502).json({ success:false }); else res.end(); });
  } catch(e){ if(!res.headersSent) res.status(502).json({ success:false, message:e.message }); }
});

router.get('/casthq/file-list', async (req, res) => {
  const API_KEY=req.query.key||DEFAULT_CASTHQ_KEY, page=req.query.page||1, limit=req.query.limit||50;
  try {
    const apiData=(await axios.get(`${CASTHQ_API_BASE}/file/list?key=${API_KEY}&page=${page}&limit=${limit}`)).data;
    if(apiData.status!==200||!apiData.result) return res.status(apiData.status||502).json({ success:false, details:apiData.msg });
    res.json({ success:true, data:apiData.result });
  } catch(e){ res.status(e.response?.status||500).json({ success:false, error:e.message }); }
});

router.get('/casthq/account-info', async (req, res) => {
  const API_KEY=req.query.key||DEFAULT_CASTHQ_KEY;
  try {
    const apiData=(await axios.get(`${CASTHQ_API_BASE}/account/info?key=${API_KEY}`)).data;
    if(apiData.status!==200||!apiData.result) return res.status(apiData.status||502).json({ success:false, details:apiData.msg });
    res.json({ success:true, data:apiData.result });
  } catch(e){ res.status(e.response?.status||500).json({ success:false, error:e.message }); }
});

// ── Save metadata ──────────────────────────────────────────────────────────────

router.post('/save-movie-metadata', async (req, res) => {
  const incomingMovieData=req.body;
  if(!incomingMovieData?.title) return res.status(400).json({ success:false, message:'Invalid data.' });
  try {
    let movies=JSON.parse(await fs.readFile(DATA_FILE_PATH,'utf-8'));
    const idx=movies.findIndex(m=>m.title===incomingMovieData.title);
    if(idx!==-1) movies[idx]={...movies[idx],...incomingMovieData}; else movies.push(incomingMovieData);
    await fs.writeFile(DATA_FILE_PATH,JSON.stringify(movies,null,4));
    res.json({ success:true, message:'Saved.' });
  } catch(e){ console.error('File Write Error:',e); res.status(500).json({ success:false, message:'Write failed.' }); }
});

// ── /tmdb-person ──────────────────────────────────────────────────────────────
// GET /api/tmdb-person?id=1234   (or ?name=Chaithra J Achar when no id is known)
//   An actor's page: who they are, and everything they are credited in,
//   split by department (Acting, Directing, Writing…) and by movies / series.
//   Each title has the same shape as /tmdb-search's results, so the page opens
//   it exactly as search does. A title credited twice (two roles, or acting
//   and producing) appears once per department, with its roles joined.

const personCache = new Map();   // key -> { at, value }
router.get('/tmdb-person', async (req, res) => {
  let id = String(req.query.id || '').trim();
  const name = String(req.query.name || '').trim();
  if (!/^\d{1,10}$/.test(id) && !name) return res.status(400).json({ success:false, message:'Give an id or a name.' });
  const key = id ? `id:${id}` : `name:${name.toLowerCase()}`;
  const hit = personCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return res.json(hit.value);
  try {
    /* A cast list from before ids were kept, or a name typed somewhere: the
       most popular person by that name, which for a film's billed cast is
       almost always the one meant. */
    if (!/^\d{1,10}$/.test(id)) {
      const s = await axiosWithRetry({ method:'get', url:`${BASE_URL}search/person`, params:{ api_key:TMDB_API_KEY, query:name, include_adult:false } });
      const best = (s.data.results || []).sort((a, b) => (b.popularity || 0) - (a.popularity || 0))[0];
      if (!best) return res.status(404).json({ success:false, message:`No one called ${name} on TMDB.` });
      id = String(best.id);
    }
    const r = await axiosWithRetry({ method:'get', url:`${BASE_URL}person/${id}`,
      params:{ api_key:TMDB_API_KEY, append_to_response:'combined_credits,external_ids' } });
    const p = r.data;

    // department -> { movie: Map, tv: Map }, keyed by title id
    const depts = new Map();
    const add = (dept, c, role) => {
      const kind = c.media_type === 'tv' ? 'tv' : 'movie';
      if (!depts.has(dept)) depts.set(dept, { movie: new Map(), tv: new Map() });
      const bucket = depts.get(dept)[kind];
      const prev = bucket.get(c.id);
      if (prev) { if (role && !prev.roles.includes(role)) prev.roles.push(role); prev.episode_count += c.episode_count || 0; return; }
      bucket.set(c.id, { ..._normalise_list_item(c, kind), roles: role ? [role] : [], episode_count: c.episode_count || 0, popularity: c.popularity || 0 });
    };
    for (const c of p.combined_credits?.cast || []) {
      if (c.media_type !== 'movie' && c.media_type !== 'tv') continue;
      /* Talk shows and award nights list everyone who sat on a sofa once;
         "Self" credits are left out so the list is the person's work. */
      if (/^(self|himself|herself|themselves)\b/i.test(c.character || '')) continue;
      add('Acting', c, c.character || '');
    }
    for (const c of p.combined_credits?.crew || []) {
      if (c.media_type !== 'movie' && c.media_type !== 'tv') continue;
      add(c.department || 'Crew', c, c.job || '');
    }

    /* Newest first, and an announced title with no date yet ahead of those —
       it is the newest of all. */
    const order = (a, b) => (b.release_date || '9999').localeCompare(a.release_date || '9999') || b.popularity - a.popularity;
    const known = p.known_for_department || 'Acting';
    const departments = [...depts.entries()]
      .map(([department, v]) => ({ department, movies: [...v.movie.values()].sort(order), series: [...v.tv.values()].sort(order) }))
      .sort((a, b) => (b.department === known) - (a.department === known) || (b.movies.length + b.series.length) - (a.movies.length + a.series.length));

    const value = { success:true, person: {
      id: p.id, name: p.name, known_for_department: known,
      birthday: p.birthday || null, deathday: p.deathday || null, place_of_birth: p.place_of_birth || null,
      biography: p.biography || '', gender: p.gender || 0, also_known_as: p.also_known_as || [],
      profile_url: p.profile_path ? `${IMAGE_BASE_URL}${p.profile_path}` : null,
      imdb_id: p.external_ids?.imdb_id || p.imdb_id || null, instagram_id: p.external_ids?.instagram_id || null,
    }, departments };
    personCache.set(key, { at: Date.now(), value });
    if (personCache.size > 2000) personCache.delete(personCache.keys().next().value);
    res.json(value);
  } catch (e) {
    const status = e.response?.status === 404 ? 404 : 500;
    res.status(status).json({ success:false, message: status === 404 ? 'No such person on TMDB.' : 'Failed to load this person.', details:e.message });
  }
});

// ── /upcoming-ott ─────────────────────────────────────────────────────────────
// GET /api/upcoming-ott
// Unified chronological schedule of upcoming Indian OTT drops (movies + series
// episodes mixed together), discovered live from TMDB India release dates,
// watch providers, and streaming networks with a 2-hour memory cache.
const OTT_PROVIDER_NAME = {
  8: 'Netflix',
  175: 'Netflix',
  119: 'Prime Video',
  2100: 'Prime Video',
  2336: 'JioHotstar',
  237: 'SonyLIV',
  232: 'ZEE5',
  532: 'Aha',
  309: 'Sun NXT',
  350: 'Apple TV+',
  515: 'MX Player',
  1898: 'MX Player',
  315: 'Hoichoi',
  11: 'MUBI',
};

const OTT_NETWORK_NAME = {
  213: 'Netflix',
  1024: 'Prime Video',
  8036: 'JioHotstar',
  3919: 'JioHotstar',
  4008: 'JioHotstar',
  2532: 'JioHotstar',
  2739: 'JioHotstar',
  2646: 'SonyLIV',
  2590: 'ZEE5',
  3758: 'Aha',
  2552: 'Apple TV+',
  2964: 'MX Player',
  2139: 'Hoichoi',
};

const OTT_NOTE_PATTERNS = [
  [/netflix/i, 'Netflix'],
  [/prime\s*video|amazon\s*prime/i, 'Prime Video'],
  [/jio\s*hotstar|hotstar|disney\+|jio\s*cinema/i, 'JioHotstar'],
  [/sony\s*liv/i, 'SonyLIV'],
  [/zee\s*5/i, 'ZEE5'],
  [/\baha\b/i, 'Aha'],
  [/sun\s*nxt/i, 'Sun NXT'],
  [/apple\s*tv/i, 'Apple TV+'],
  [/mx\s*player/i, 'MX Player'],
  [/hoichoi/i, 'Hoichoi'],
  [/\bmubi\b/i, 'MUBI'],
  [/lionsgate/i, 'Lionsgate Play'],
  [/manorama/i, 'ManoramaMax'],
  [/etv\s*win/i, 'ETV Win'],
];

const _matchOttNote = (note = '') => {
  const raw = String(note || '').trim();
  if (!raw) return null;
  for (const [re, name] of OTT_NOTE_PATTERNS) {
    if (re.test(raw)) return name;
  }
  return null;
};

const _pickLogoUrl = (logos = []) => {
  if (!Array.isArray(logos) || !logos.length) return null;
  const pick =
    logos.find((l) => l.iso_639_1 === 'en') ||
    logos.find((l) => !l.iso_639_1) ||
    logos.find((l) => ['hi', 'ta', 'te', 'ml', 'kn'].includes(l.iso_639_1)) ||
    logos[0];
  return pick?.file_path ? `${LOGO_BASE_URL}${pick.file_path}` : null;
};

const _pickTrailerKey = (videos = []) => {
  const v =
    videos.find((x) => x.site === 'YouTube' && x.type === 'Trailer') ||
    videos.find((x) => x.site === 'YouTube' && x.type === 'Teaser');
  return v?.key || null;
};

const _mapConcurrently = async (items, concurrency, fn) => {
  const out = [];
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    const res = await Promise.all(chunk.map(fn));
    for (const r of res) if (r) out.push(r);
  }
  return out;
};

const UPCOMING_OTT_TTL = 2 * 60 * 60 * 1000;
let _upcomingOttCache = { day: '', at: 0, data: null };
let _upcomingOttInFlight = null;

async function _buildUpcomingOtt() {
  const istNow = new Date(Date.now() + 5.5 * 3600e3);
  const todayIst = istNow.toISOString().slice(0, 10);
  const endIst = new Date(istNow.getTime() + 35 * 86400e3).toISOString().slice(0, 10);

  const safeDiscover = async (path, params) => {
    try {
      const r = await axiosWithRetry({
        method: 'get',
        url: `${BASE_URL}${path}`,
        params: { api_key: TMDB_API_KEY, include_adult: false, sort_by: 'popularity.desc', ...params },
      });
      return r.data?.results || [];
    } catch {
      return [];
    }
  };

  const networkIds = Object.keys(OTT_NETWORK_NAME).join('|');
  const providerIdsIn = Object.keys(OTT_PROVIDER_NAME).join('|');
  const [mvP1, mvP2, mvIn, tvP1, tvP2, tvIn] = await Promise.all([
    safeDiscover('discover/movie', { region: 'IN', with_release_type: '4|6', 'release_date.gte': todayIst, 'release_date.lte': endIst, page: 1 }),
    safeDiscover('discover/movie', { region: 'IN', with_release_type: '4|6', 'release_date.gte': todayIst, 'release_date.lte': endIst, page: 2 }),
    safeDiscover('discover/movie', { region: 'IN', with_origin_country: 'IN', with_release_type: '4|6', 'release_date.gte': todayIst, 'release_date.lte': endIst, page: 1 }),
    safeDiscover('discover/tv', { with_networks: networkIds, 'air_date.gte': todayIst, 'air_date.lte': endIst, page: 1 }),
    safeDiscover('discover/tv', { with_networks: networkIds, 'air_date.gte': todayIst, 'air_date.lte': endIst, page: 2 }),
    safeDiscover('discover/tv', { watch_region: 'IN', with_watch_providers: providerIdsIn, with_origin_country: 'IN', 'air_date.gte': todayIst, 'air_date.lte': endIst, page: 1 }),
  ]);

  const mvMap = new Map();
  for (const r of [...mvIn, ...mvP1, ...mvP2]) {
    if (r?.id && !mvMap.has(r.id)) mvMap.set(r.id, r);
  }
  const tvMap = new Map();
  for (const r of [...tvIn, ...tvP1, ...tvP2]) {
    if (r?.id && !tvMap.has(r.id)) tvMap.set(r.id, r);
  }

  const mvCandidates = [...mvMap.values()].slice(0, 30);
  const tvCandidates = [...tvMap.values()].slice(0, 30);

  const movieItems = await _mapConcurrently(mvCandidates, 8, async (cand) => {
    try {
      const r = await axiosWithRetry({
        method: 'get',
        url: `${BASE_URL}movie/${cand.id}`,
        params: {
          api_key: TMDB_API_KEY,
          append_to_response: 'release_dates,watch/providers,images,videos',
          include_image_language: IMAGE_LANGS,
        },
      });
      const m = r.data;
      if (!m || (!m.backdrop_path && !m.poster_path)) return null;

      const inBlock = (m.release_dates?.results || []).find((c) => c.iso_3166_1 === 'IN');
      const digitalDates = (inBlock?.release_dates || [])
        .filter((rd) => (rd.type === 4 || rd.type === 6) && rd.release_date)
        .map((rd) => ({
          date: String(rd.release_date).slice(0, 10),
          note: String(rd.note || '').trim(),
          type: rd.type,
        }))
        .filter((rd) => rd.date >= todayIst && rd.date <= endIst)
        .sort((a, b) => a.date.localeCompare(b.date));

      if (!digitalDates.length) return null;

      const first = digitalDates[0];
      let platform = null;
      for (const rd of digitalDates) {
        platform = _matchOttNote(rd.note);
        if (platform) break;
      }
      if (!platform) {
        const flatrate = m['watch/providers']?.results?.IN?.flatrate || [];
        for (const p of flatrate) {
          if (OTT_PROVIDER_NAME[p.provider_id]) {
            platform = OTT_PROVIDER_NAME[p.provider_id];
            break;
          }
        }
      }

      const origCountry = m.production_countries?.map((c) => c.iso_3166_1) || [];
      const isIndian = origCountry.includes('IN') || ['hi', 'ta', 'te', 'ml', 'kn'].includes(m.original_language);
      // Require either a confirmed OTT platform, a note, or Indian origin + backdrop.
      if (!platform && !first.note && (!isIndian || !m.backdrop_path)) return null;

      const title = String(m.title || m.original_title || '').trim();
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || String(m.id);
      const langCode = m.original_language || 'en';
      return {
        id: `ott-movie-${m.id}`,
        tmdb_id: m.id,
        slug,
        title,
        content_type: 'movie',
        release_date: first.date,
        platform: platform || (first.note ? first.note.split(/[,/]/)[0].trim().slice(0, 24) : 'OTT Release'),
        event_tag: first.type === 6 ? 'TV Premiere' : 'OTT Premiere',
        subtitle: null,
        poster_url: m.poster_path ? `${IMAGE_BASE_URL}${m.poster_path}` : null,
        cover_poster_url: m.backdrop_path
          ? `https://image.tmdb.org/t/p/w780${m.backdrop_path}`
          : `${IMAGE_BASE_URL}${m.poster_path}`,
        title_logo: _pickLogoUrl(m.images?.logos),
        trailer_key: _pickTrailerKey(m.videos?.results),
        description: m.overview || '',
        year: first.date.slice(0, 4),
        imdb_rating: m.vote_average ? Number(m.vote_average).toFixed(1) : '0.0',
        original_language: langCode,
        language_display: LANG_DISPLAY[langCode] || langCode.toUpperCase(),
        genres: (m.genres || []).map((g) => g.name).filter(Boolean).slice(0, 3),
        popularity: Number(m.popularity || 0),
        _isIndian: isIndian,
      };
    } catch {
      return null;
    }
  });

  const tvItems = await _mapConcurrently(tvCandidates, 8, async (cand) => {
    try {
      const r = await axiosWithRetry({
        method: 'get',
        url: `${BASE_URL}tv/${cand.id}`,
        params: {
          api_key: TMDB_API_KEY,
          append_to_response: 'watch/providers,images,videos',
          include_image_language: IMAGE_LANGS,
        },
      });
      const s = r.data;
      if (!s || (!s.backdrop_path && !s.poster_path)) return null;

      const nep = s.next_episode_to_air;
      let releaseDate = null;
      let seasonNumber = null;
      let episodeNumber = null;
      let episodeName = null;
      let eventTag = 'New Episode';

      if (nep?.air_date && nep.air_date >= todayIst && nep.air_date <= endIst) {
        releaseDate = nep.air_date;
        seasonNumber = nep.season_number || 1;
        episodeNumber = nep.episode_number || 1;
        episodeName = String(nep.name || '').trim() || null;
        if (nep.episode_type === 'finale') eventTag = 'Finale';
        else if (episodeNumber === 1 && seasonNumber === 1) eventTag = 'Series Premiere';
        else if (episodeNumber === 1) eventTag = 'New Season';
      } else {
        const upcomingSeason = (s.seasons || [])
          .filter((sn) => sn.season_number >= 1 && sn.air_date && sn.air_date >= todayIst && sn.air_date <= endIst)
          .sort((a, b) => a.air_date.localeCompare(b.air_date))[0];
        if (!upcomingSeason) return null;
        releaseDate = upcomingSeason.air_date;
        seasonNumber = upcomingSeason.season_number;
        eventTag = seasonNumber === 1 ? 'Series Premiere' : 'New Season';
      }

      const flatrate = s['watch/providers']?.results?.IN?.flatrate || [];
      let platform = null;
      for (const p of flatrate) {
        if (OTT_PROVIDER_NAME[p.provider_id]) {
          platform = OTT_PROVIDER_NAME[p.provider_id];
          break;
        }
      }
      const genreNames = (s.genres || []).map((g) => g.name).filter(Boolean);
      // Exclude daily broadcast TV serials / talk shows / news bulletins.
      if (genreNames.some((g) => /\b(Soap|Talk|News)\b/i.test(g))) return null;
      if (episodeNumber && episodeNumber > 45) return null;

      const primaryNet = s.networks?.[0];
      const primaryIsOtt = !!(primaryNet && OTT_NETWORK_NAME[primaryNet.id]);
      const mappedNets = (s.networks || []).map((n) => OTT_NETWORK_NAME[n.id]).filter(Boolean);
      const isIndian = (s.origin_country || []).includes('IN') || ['hi', 'ta', 'te', 'ml', 'kn'].includes(s.original_language);

      // Require India OTT flatrate OR primary OTT network (never secondary syndication on top of foreign/local TV soaps).
      if (!primaryIsOtt && !(isIndian && platform)) return null;
      if (!platform) platform = mappedNets[0] || null;
      if (!platform) return null;

      // Clean generic TMDB episode titles like "Episode 16" so we only show named titles cleanly.
      const cleanEpName = episodeName && !/^episode\s+\d+$/i.test(episodeName) ? episodeName : null;
      const subtitle = episodeNumber
        ? `S${seasonNumber} · E${episodeNumber}${cleanEpName ? ` · ${cleanEpName}` : ''}`
        : `Season ${seasonNumber}`;

      const title = String(s.name || s.original_name || '').trim();
      const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || String(s.id);
      const langCode = s.original_language || 'en';
      return {
        id: `ott-tv-${s.id}`,
        tmdb_id: s.id,
        slug,
        title,
        content_type: 'tv',
        release_date: releaseDate,
        platform,
        event_tag: eventTag,
        subtitle,
        season_number: seasonNumber,
        episode_number: episodeNumber,
        poster_url: s.poster_path ? `${IMAGE_BASE_URL}${s.poster_path}` : null,
        cover_poster_url: s.backdrop_path
          ? `https://image.tmdb.org/t/p/w780${s.backdrop_path}`
          : `${IMAGE_BASE_URL}${s.poster_path}`,
        title_logo: _pickLogoUrl(s.images?.logos),
        trailer_key: _pickTrailerKey(s.videos?.results),
        description: s.overview || '',
        year: releaseDate.slice(0, 4),
        imdb_rating: s.vote_average ? Number(s.vote_average).toFixed(1) : '0.0',
        original_language: langCode,
        language_display: LANG_DISPLAY[langCode] || langCode.toUpperCase(),
        genres: genreNames.slice(0, 3),
        popularity: Number(s.popularity || 0),
        _isIndian: isIndian,
      };
    } catch {
      return null;
    }
  });

  const merged = [...movieItems, ...tvItems].sort((a, b) => {
    const byDate = a.release_date.localeCompare(b.release_date);
    if (byDate !== 0) return byDate;
    const score = (x) =>
      (x.platform && x.platform !== 'OTT Release' ? 1000 : 0) +
      (x._isIndian ? 200 : 0) +
      (x.title_logo ? 50 : 0) +
      Math.min(x.popularity || 0, 500);
    return score(b) - score(a);
  });

  return {
    success: true,
    todayIst,
    generatedAt: new Date().toISOString(),
    items: merged.map(({ _isIndian, ...rest }) => rest),
  };
}

router.get('/upcoming-ott', async (req, res) => {
  const todayIst = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
  if (_upcomingOttCache.data && _upcomingOttCache.day === todayIst && Date.now() - _upcomingOttCache.at < UPCOMING_OTT_TTL) {
    return res.json(_upcomingOttCache.data);
  }
  try {
    if (!_upcomingOttInFlight) {
      _upcomingOttInFlight = _buildUpcomingOtt().finally(() => { _upcomingOttInFlight = null; });
    }
    const payload = await _upcomingOttInFlight;
    _upcomingOttCache = { day: payload.todayIst, at: Date.now(), data: payload };
    return res.json(payload);
  } catch (e) {
    console.error('upcoming-ott:', e.message);
    if (_upcomingOttCache.data) return res.json(_upcomingOttCache.data);
    return res.status(500).json({ success: false, message: 'Failed to load upcoming OTT schedule.' });
  }
});

export default router;
