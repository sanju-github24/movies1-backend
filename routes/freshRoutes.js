// =====================================================================
// Fresh titles — what has just come out, for the home page's rows
//
//   GET /   { updatedAt, items: [{ tmdb_id, content_type, title, year, slug,
//             poster, cover_poster, description, imdb_rating, genres,
//             languages, print, first_seen }] }
//
// Uploads are no longer kept up with title by title, so the home page learns
// what is new from 1TamilMV's front page — its list of the latest releases —
// and shows those titles from TMDB: name, art, genres, rating. Nothing is
// saved anywhere; the list lives in memory and is read again every hour.
//
// A title appears only when TMDB has it by exactly that name (and, for a
// film, that year): a near miss would put the wrong poster on the page.
// =====================================================================

import express from 'express';
import { TMDB_API_KEY, fetchImdbRating } from './tmdbRoutes.js';
import { currentBase as hdhubBase } from './hdhubRoutes.js';
import { domainOf, domainEvents } from '../utils/siteDomains.js';
import { requireAdmin } from './serverOrderRoutes.js';
import { createMongoAnnouncementStore } from '../utils/telegramNotifier.js';
import { extractPostScreenshots, isSafeShotTarget, shotRefererFor } from '../utils/extractScreenshots.js';

const router = express.Router();

/* 1TamilMV and India4Movies move domains; the admin sets the new one on
   Admin → Source domains, and both are read fresh on every use. */
const source = () => domainOf('tamilmv');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const TMDB = 'https://api.themoviedb.org/3';
const IMG = 'https://image.tmdb.org/t/p/';
const EVERY = 15 * 60e3;
const MAX_POSTS = 150;

const QUAL_ORDER = ['480p', '720p', '1080p', '4K'];
const sortQuals = (arr) => [...new Set(arr)].sort((a, b) => QUAL_ORDER.indexOf(a) - QUAL_ORDER.indexOf(b));
const qualsOf = (s) => {
  const low = String(s || '').toLowerCase();
  const out = [];
  if (/(?:^|[^0-9a-z])480p(?:$|[^0-9a-z])/.test(low)) out.push('480p');
  if (/(?:^|[^0-9a-z])720p(?:$|[^0-9a-z])/.test(low)) out.push('720p');
  if (/(?:^|[^0-9a-z])1080p(?:$|[^0-9a-z])/.test(low)) out.push('1080p');
  if (/(?:^|[^0-9a-z])(2160p|4k)(?:$|[^0-9a-z])/.test(low)) out.push('4K');
  return out;
};
const epTagOf = (s) => {
  const txt = String(s || '');
  const m = txt.match(/(?:^|[-_\s\[])(s\d{1,2}\s*[-_]?e(?:p)?\s*\d{1,3}(?:\s*[-_]\s*e?(?:p)?\s*\d{1,3})?)(?:$|[-_\s\]])/i)
    || txt.match(/\[([^\]]*\b(?:EP|Episode)\s*0*\d+[^\]]*)\]/i)
    || txt.match(/(?:^|[-_\s\[])((?:ep|episode)[-_\s]*0*\d{1,3}(?:[-_\s]+\d{1,3})?)(?:$|[-_\s\]])/i);
  if (!m) return '';
  return m[1].replace(/[-_]+/g, ' ').replace(/\bADDED\b/gi, '').replace(/\s+/g, ' ').trim().toUpperCase();
};

const LANGS = { tamil: 'Tamil', telugu: 'Telugu', hindi: 'Hindi', malayalam: 'Malayalam', kannada: 'Kannada',
  eng: 'English', english: 'English', bengali: 'Bengali', marathi: 'Marathi', punjabi: 'Punjabi', gujarati: 'Gujarati' };

/* The print as 1TamilMV writes it in the release's name, most specific
   first ("hq-predvd" before "predvd", "true-web-dl" before "web-dl"). */
const PRINTS = [
  ['true-web-dl', 'TRUE WEB-DL'], ['web-dl', 'WEB-DL'], ['webrip', 'WEBRip'],
  ['bluray', 'BluRay'], ['bdrip', 'BDRip'], ['hdrip', 'HDRip'], ['hdtv', 'HDTV'],
  ['hq-predvd', 'HQ PreDVD'], ['predvd', 'PreDVD'], ['hq-hdtc', 'HQ HDTC'], ['hdtc', 'HDTC'],
  ['pre-hd', 'PreHD'], ['hdts', 'HDTS'], ['hdcam', 'HDCAM'], ['dvdscr', 'DVDScr'], ['dvdrip', 'DVDRip'],
];
const printOf = (rest) => (PRINTS.find(([k]) => new RegExp(`(^|-)${k}(-|$)`).test(rest)) || [, ''])[1];
const CLEAN_PRINT = /WEB|BluRay|BDRip|HDRip|HDTV|DVDRip/;

const norm = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').normalize('NFKD')
  .replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
/* TMDB names a per-language reality show "Celebrity Master Chef - Tamil";
   1TamilMV's post is just "Celebrity Master Chef", so the trailing language
   suffix must come off the title before it is searched and matched, or the
   post is never found. */
const LANG_SUFFIX = /\s*[-–:]\s*(tamil|telugu|hindi|malayalam|kannada|english|bengali|marathi|punjabi|gujarati|odia|urdu)\s*$/i;
const stripLangSuffix = (s) => String(s || '').replace(LANG_SUFFIX, '').trim();
const slugify = (s) => norm(s).replace(/ /g, '-');

/* ── 1. The front page's posts ──────────────────────────────────────────
   Each release is a link to its topic, and the topic's address spells it
   out: /topic/200127-jailer-2-rave-2026-tamil-true-web-dl-1080p-… The text
   of the link is often only "[1080p & 720p …]", so the address is read. */
/* The page has two lists: "Top releases this week", a weekly pick that
   repeats titles posted days ago, and "Recently added", the real order. So
   the order on the page is not the order of release; the topic number is —
   the forum numbers topics as they are posted — and a title listed again
   in the weekly pick is not new. A post in that pick is marked, for the
   home page's Trending row. */
function readPosts(html) {
  const lower = html.toLowerCase();
  const topAt = lower.indexOf('top releases this week');
  const recentAt = lower.indexOf('recently added');
  const inTop = (at) => topAt >= 0 && at > topAt && (recentAt < 0 || recentAt < topAt || at < recentAt);
  const posts = [], byId = new Map();
  for (const m of html.matchAll(/href="([^"]*?\/forums\/topic\/(\d+)-([^"/]+)\/?)"/g)) {
    const [, href, id, raw] = m;
    if (byId.has(id)) { if (inTop(m.index)) byId.get(id).topWeek = true; continue; }
    let slug = raw;
    try { slug = decodeURIComponent(raw); } catch { /* leave it */ }
    slug = slug.replace(/ /g, '-').toLowerCase();
    const mm = slug.match(/^(.+?)-((?:19|20)\d{2})(?:-|$)(.*)$/);
    if (!mm) continue;
    const [, name, year, rest] = mm;
    // Not a title to recommend: a daily reality-show episode.
    if (/^bigg-?boss(-|$)/.test(name)) continue;
    const series = /(^|-)s\d{1,3}(-|$)|(^|-)ep?-?\d{1,3}(-|$)|(^|-)season(-|$)|(^|-)day-\d+/.test(rest);
    const langs = [...new Set((rest.match(/tamil|telugu|hindi|malayalam|kannada|english|eng|bengali|marathi|punjabi|gujarati/g) || []).map((l) => LANGS[l]))];
    const print = printOf(rest);
    const qualities = qualsOf(rest);
    const epTag = series ? epTagOf(rest) : '';
    const post = { id: Number(id), href: href.replace(/&amp;/g, '&'), name: name.replace(/-/g, ' ').trim(), year: Number(year), series, langs, print, qualities, epTag, topWeek: inTop(m.index) };
    byId.set(id, post);
    posts.push(post);
    if (posts.length >= MAX_POSTS) break;
  }
  // Newest post first, whichever list it sat in.
  return posts.sort((a, b) => b.id - a.id);
}

// One retry: a dropped connection should not empty the list for an hour.
async function fetchRetry(url, opts) {
  try { return await fetch(url, opts()); }
  catch { await new Promise((r) => setTimeout(r, 1500)); return fetch(url, opts()); }
}

/* ── 2. TMDB, matched exactly ─────────────────────────────────────────── */
async function tmdb(path, params = {}) {
  const u = new URL(TMDB + path);
  u.searchParams.set('api_key', TMDB_API_KEY);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  const r = await fetchRetry(u, () => ({ signal: AbortSignal.timeout(12000) }));
  if (!r.ok) throw new Error(`TMDB ${r.status}`);
  return r.json();
}

let genreNames = null;   // id → name, movies and TV together
async function genres() {
  if (genreNames) return genreNames;
  const [m, t] = await Promise.all([tmdb('/genre/movie/list'), tmdb('/genre/tv/list')]);
  genreNames = new Map([...(m.genres || []), ...(t.genres || [])].map((g) => [g.id, g.name]));
  return genreNames;
}

const matches = new Map();   // "series|name|year" → TMDB result, or null for no clean match
async function matchTitle(p) {
  const key = `${p.series ? 'tv' : 'movie'}|${norm(p.name)}|${p.year}`;
  if (matches.has(key)) return matches.get(key);
  const want = norm(p.name);
  const same = (r) => norm(r.title || r.name) === want || norm(r.original_title || r.original_name) === want;
  const yearOf = (r) => Number(String(r.release_date || r.first_air_date || '').slice(0, 4)) || 0;
  let hit = null;
  if (p.series) {
    // A season is dated by the season, not by when the show began, so the
    // year only breaks ties between shows of the same name.
    const { results = [] } = await tmdb('/search/tv', { query: p.name });
    const named = results.filter(same);
    hit = named.find((r) => yearOf(r) === p.year) || named.sort((a, b) => (b.popularity || 0) - (a.popularity || 0))[0] || null;
  } else {
    const { results = [] } = await tmdb('/search/movie', { query: p.name, year: p.year });
    hit = results.filter(same).find((r) => Math.abs(yearOf(r) - p.year) <= 1) || null;
    if (!hit) {
      const { results: any = [] } = await tmdb('/search/movie', { query: p.name });
      hit = any.filter(same).find((r) => Math.abs(yearOf(r) - p.year) <= 1) || null;
    }
  }
  const value = hit ? await withLogo({ ...hit, media_type: p.series ? 'tv' : 'movie' }) : null;
  matches.set(key, value);
  if (matches.size > 3000) matches.delete(matches.keys().next().value);
  return value;
}

/* The title logo, for the hero: English first, then one with no text, then
   the title's own language — many Indian films have only that. Asked once
   per title; the match is kept. */
async function withLogo(value) {
  try {
    const im = await tmdb(`/${value.media_type}/${value.id}/images`, { include_image_language: 'en,null,hi,kn,ta,te,ml,bn,mr' });
    const logos = im.logos || [];
    const logo = logos.find((l) => l.iso_639_1 === 'en') || logos.find((l) => !l.iso_639_1)
      || logos.find((l) => l.iso_639_1 === value.original_language) || logos[0];
    return { ...value, logo_path: logo?.file_path || null };
  } catch { return value; /* a missing logo leaves the title as text */ }
}

/* A post that names its IMDb id is matched by it — exact, whatever the name
   says. */
async function matchImdb(imdb, series) {
  const key = `imdb|${imdb}`;
  if (matches.has(key)) return matches.get(key);
  const d = await tmdb(`/find/${imdb}`, { external_source: 'imdb_id' });
  const tv = (d.tv_results || [])[0], mv = (d.movie_results || [])[0];
  const hit = series ? (tv || mv) : (mv || tv);
  const value = hit ? await withLogo({ ...hit, media_type: hit === tv ? 'tv' : 'movie', imdb_id: imdb }) : null;
  matches.set(key, value);
  return value;
}

/* ── HDHub4u's newest posts ─────────────────────────────────────────────
   Its search index (the one its own search page asks) lists posts newest
   first, each with its title, the time it went up and usually its IMDb id:
     "Spider-Man: Brand New Day (2026) DS4K WEB-DL [Hindi (DD5.1) & English] 4K …"
     "The Punisher (Season 1) DS4K WEB-DL [Hindi … & English] …" */
const HDHUB_SEARCH = process.env.HDHUB_SEARCH || 'https://search.pingora.fyi/collections/post/documents/search';
async function readHdhub(pages = 2) {
  const posts = [];
  for (let page = 1; page <= pages; page++) {
    const u = new URL(HDHUB_SEARCH);
    Object.entries({ q: '*', query_by: 'post_title', sort_by: 'sort_by_date:desc', per_page: '50', page: String(page) })
      .forEach(([k, v]) => u.searchParams.set(k, v));
    const referer = `${await hdhubBase()}/`;
    const r = await fetchRetry(u.href, () => ({ headers: { 'User-Agent': UA, Referer: referer }, signal: AbortSignal.timeout(15000) }));
    if (!r.ok) throw new Error(`HDHub4u index answered ${r.status}`);
    for (const h of (await r.json()).hits || []) {
      const d = h.document || {};
      const t = String(d.post_title || '');
      const season = t.match(/^(.+?)\s*\((?:Season|S)\s*\d+\)/i);
      const film = t.match(/^(.+?)\s*\(((?:19|20)\d{2})\)/);
      const name = (season ? season[1] : film ? film[1] : '').trim();
      if (!name || /^bigg\s*boss\b/i.test(name)) continue;
      const rest = t.slice((season || film)[0].length);
      const bracket = (rest.match(/\[([^\]]+)\]/) || [])[1] || '';
      const langs = [...new Set((bracket.toLowerCase().match(/[a-z]+/g) || []).map((w) => LANGS[w]).filter(Boolean))];
      const imdb = /^tt\d+$/.test(String(d.imdb_id || '')) ? d.imdb_id : '';
      posts.push({
        source: 'hdhub', id: Number(d.sort_by_date) || 0, at: (Number(d.sort_by_date) || 0) * 1000,
        name, year: film ? Number(film[2]) : 0, series: !!season, langs,
        qualities: qualsOf(rest), epTag: season ? epTagOf(rest) : '',
        print: printOf(rest.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')), imdb,
      });
    }
  }
  return posts;
}

/* Date-range variants — scrape up to maxPages pages, stop early when every
   post on a page is older than `from`. */
async function readHdhubRange(from, to, maxPages = 20) {
  const posts = [];
  for (let page = 1; page <= maxPages; page++) {
    const u = new URL(HDHUB_SEARCH);
    Object.entries({ q: '*', query_by: 'post_title', sort_by: 'sort_by_date:desc', per_page: '50', page: String(page) })
      .forEach(([k, v]) => u.searchParams.set(k, v));
    const referer = `${await hdhubBase()}/`;
    const r = await fetchRetry(u.href, () => ({ headers: { 'User-Agent': UA, Referer: referer }, signal: AbortSignal.timeout(15000) }));
    if (!r.ok) break;
    const hits = (await r.json()).hits || [];
    if (!hits.length) break;
    let anyInRange = false;
    for (const h of hits) {
      const d = h.document || {};
      const at = (Number(d.sort_by_date) || 0) * 1000;
      if (at < from) continue;   // older than window start
      if (at > to) continue;     // newer than window end
      anyInRange = true;
      const t = String(d.post_title || '');
      const season = t.match(/^(.+?)\s*\((?:Season|S)\s*\d+\)/i);
      const film = t.match(/^(.+?)\s*\(((?:19|20)\d{2})\)/);
      const name = (season ? season[1] : film ? film[1] : '').trim();
      if (!name || /^bigg\s*boss\b/i.test(name)) continue;
      const rest = t.slice((season || film)[0].length);
      const bracket = (rest.match(/\[([^\]]+)\]/) || [])[1] || '';
      const langs = [...new Set((bracket.toLowerCase().match(/[a-z]+/g) || []).map((w) => LANGS[w]).filter(Boolean))];
      const imdb = /^tt\d+$/.test(String(d.imdb_id || '')) ? d.imdb_id : '';
      posts.push({
        source: 'hdhub', id: Number(d.sort_by_date) || 0, at,
        name, year: film ? Number(film[2]) : 0, series: !!season, langs,
        print: printOf(rest.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')), imdb,
      });
    }
    // All posts on this page are older than our window — no point going deeper.
    const oldestAt = (Number(hits[hits.length - 1]?.document?.sort_by_date) || 0) * 1000;
    if (oldestAt < from && !anyInRange) break;
  }
  return posts;
}

/* ── India4Movies' newest posts ─────────────────────────────────────────
   WordPress, so its REST API lists posts newest first with the time each
   went up. One post per language, merged below with the rest by TMDB id:
     "Street Fighter (2026) 1080p | 720p | 480p HDTC [Tamil (DD2.0)]"
     "MobLand – Season 2 (2026) WEB-HDRip [EP 05 Added] [Hindi (DDP5.1) + English]" */
const i4mBase = () => domainOf('i4m');
const unescapeHtml = (s) => String(s || '').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
async function readIndia4movies(pages = 2) {
  const posts = [];
  // 50 a page: asked for 100, the site answers with something that is not JSON.
  for (let page = 1; page <= pages; page++) {
    const u = `${i4mBase()}/wp-json/wp/v2/posts?per_page=50&page=${page}&_fields=id,date_gmt,link,title`;
    const r = await fetchRetry(u, () => ({ headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }));
    if (!r.ok) throw new Error(`India4Movies answered ${r.status}`);
    for (const d of await r.json()) {
      const t = unescapeHtml(d.title?.rendered).replace(/\s+/g, ' ').trim();
      const season = t.match(/^(.+?)\s*[–—-]\s*Season\s*\d+\s*\(((?:19|20)\d{2})\)/i);
      const film = season ? null : t.match(/^(.+?)\s*\(((?:19|20)\d{2})\)/);
      const m = season || film;
      if (!m) continue;
      const name = m[1].trim();
      if (/^bigg\s*boss\b|^wwe\b/i.test(name)) continue;
      const rest = t.slice(m[0].length);
      const words = [...rest.matchAll(/\[([^\]]+)\]/g)].map((x) => x[1]).join(' ').toLowerCase().match(/[a-z]+/g) || [];
      const at = Date.parse(`${d.date_gmt}Z`) || 0;
      posts.push({
        source: 'i4m', id: Number(d.id) || 0, at,
        name, year: Number(m[2]), series: !!season,
        langs: [...new Set(words.map((w) => LANGS[w]).filter(Boolean))],
        qualities: qualsOf(rest), epTag: season ? epTagOf(rest) : '',
        print: printOf(rest.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')), imdb: '',
      });
    }
  }
  return posts;
}

async function readIndia4moviesRange(from, to, maxPages = 20) {
  const posts = [];
  for (let page = 1; page <= maxPages; page++) {
    const u = `${i4mBase()}/wp-json/wp/v2/posts?per_page=50&page=${page}&_fields=id,date_gmt,link,title`;
    const r = await fetchRetry(u, () => ({ headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }));
    if (!r.ok) break;
    const rows = await r.json().catch(() => []);
    if (!Array.isArray(rows) || !rows.length) break;
    let allOlder = true;
    for (const d of rows) {
      const at = Date.parse(`${d.date_gmt}Z`) || 0;
      if (at > to) continue;    // too new
      if (at < from) continue;  // too old
      allOlder = false;
      const t = unescapeHtml(d.title?.rendered).replace(/\s+/g, ' ').trim();
      const season = t.match(/^(.+?)\s*[–—-]\s*Season\s*\d+\s*\(((?:19|20)\d{2})\)/i);
      const film = season ? null : t.match(/^(.+?)\s*\(((?:19|20)\d{2})\)/);
      const m = season || film;
      if (!m) continue;
      const name = m[1].trim();
      if (/^bigg\s*boss\b|^wwe\b/i.test(name)) continue;
      const rest = t.slice(m[0].length);
      const words = [...rest.matchAll(/\[([^\]]+)\]/g)].map((x) => x[1]).join(' ').toLowerCase().match(/[a-z]+/g) || [];
      posts.push({
        source: 'i4m', id: Number(d.id) || 0, at,
        name, year: Number(m[2]), series: !!season,
        langs: [...new Set(words.map((w) => LANGS[w]).filter(Boolean))],
        qualities: qualsOf(rest), epTag: season ? epTagOf(rest) : '',
        print: printOf(rest.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')), imdb: '',
      });
    }
    // If all posts on this page are older than `from`, stop going deeper.
    const oldestAt = Date.parse(`${rows[rows.length - 1]?.date_gmt}Z`) || 0;
    if (oldestAt < from && allOlder) break;
  }
  return posts;
}

/* 1TamilMV pages: the main listing has /page/N/ pagination. Each page has the
   same two sections (top-of-week + recently-added) but older content. Posts
   carry no publish date, so the topic id (monotonically increasing) is used
   as a proxy. We always read all requested pages and filter by date after
   TMDB-matching, since we cannot know without matching which date a topic id
   corresponds to. */
async function readTamilmvRange(maxPages = 10) {
  const posts = [];
  for (let page = 1; page <= maxPages; page++) {
    const url = page === 1 ? source() + '/' : `${source()}/page/${page}/`;
    const r = await fetchRetry(url, () => ({ headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) }))
      .catch(() => null);
    if (!r || !r.ok) break;
    const pagePosts = readPosts(await r.text()).map((p) => ({ ...p, source: 'tamilmv' }));
    if (!pagePosts.length) break;
    posts.push(...pagePosts);
    // Topics are numbered in posting order; a large drop between pages means we're past the range.
    // But we cannot map topic id → date without an extra request, so just collect all pages.
  }
  return posts;
}

/* ── 3. The list ──────────────────────────────────────────────────────── */
const firstSeen = new Map();   // "tv:123" → when this server first saw it, or its newest post
const newestPost = new Map();  // "tv:123" → the highest topic number seen for it
const primedSources = new Set(); // sources that have already populated their initial baseline
const prevSnapshots = new Map(); // "tv:123" → { langs: Set, quals: Set, print, epTags: Set }
const freshStore = createMongoAnnouncementStore('fresh:');
let freshHydrated = false;
async function hydrateFreshSnapshots() {
  if (freshHydrated) return;
  const docs = await freshStore.loadAll(1200).catch(() => []);
  if (!docs.length) return;
  freshHydrated = true;
  for (const d of docs) {
    const sk = String(d.key || '').replace(/^fresh:/, '');
    if (!sk || prevSnapshots.has(sk)) continue;
    prevSnapshots.set(sk, {
      langs: new Set(d.langs || []),
      quals: new Set(d.quals || []),
      print: d.print || '',
      epTags: new Set(d.epTags || []),
    });
  }
}
let freshNotifier = null;
export const setFreshNotifier = (fn) => { freshNotifier = typeof fn === 'function' ? fn : null; };

/**
 * Diff the freshly scraped batch against `snapshots`, emitting `{ kind, item, changeNote }`
 * events only for deltas originating from already-primed sources.
 */
export function collectFreshDiffEvents(items, snapshots, now = Date.now(), persistStore = null) {
  const events = [];
  for (const it of items) {
    const sk = it._snapKey || `${it.content_type}:${it.tmdb_id}`;
    const prev = snapshots.get(sk);
    const langs = it.languages || [];
    const quals = it.qualities || [];
    const epTags = it._epTags || [];
    const primed = it._primed || { langs: [], quals: [], epTags: [], print: '' };

    if (!prev) {
      const snap = {
        langs: new Set(langs),
        quals: new Set(quals),
        print: it.print || '',
        epTags: new Set(epTags),
      };
      snapshots.set(sk, snap);
      persistStore?.save?.(sk, snap);
      if (it._hadPrimedPost && (now - Date.parse(it.first_seen)) <= 24 * 60 * 60e3) {
        events.push({ kind: 'new', item: it, changeNote: '' });
      }
    } else {
      const addedLangs = primed.langs.filter((l) => !prev.langs.has(l));
      const addedQuals = primed.quals.filter((q) => !prev.quals.has(q));
      const addedEps = primed.epTags.filter((e) => !prev.epTags.has(e));
      const upgradedPrint = (CLEAN_PRINT.test(primed.print) && prev.print && !CLEAN_PRINT.test(prev.print))
        ? primed.print
        : '';

      const hadPrevLangCount = prev.langs.size;
      const hadPrevQualCount = prev.quals.size;
      const hadPrevEpCount = prev.epTags.size;
      const hadPrevPrint = prev.print;

      langs.forEach((l) => prev.langs.add(l));
      quals.forEach((q) => prev.quals.add(q));
      epTags.forEach((e) => prev.epTags.add(e));
      if (upgradedPrint || (!prev.print && it.print)) prev.print = it.print;

      if (
        prev.langs.size !== hadPrevLangCount
        || prev.quals.size !== hadPrevQualCount
        || prev.epTags.size !== hadPrevEpCount
        || prev.print !== hadPrevPrint
      ) {
        persistStore?.save?.(sk, prev);
      }

      if (it._hadPrimedPost && (addedLangs.length || addedQuals.length || addedEps.length || upgradedPrint)) {
        const parts = [];
        if (addedLangs.length) parts.push(`${addedLangs.join(', ')} audio`);
        if (addedQuals.length) parts.push(addedQuals.join(', '));
        if (upgradedPrint) parts.push(upgradedPrint);
        if (addedEps.length) parts.push(addedEps.slice(-2).join(', '));
        events.push({ kind: 'update', item: it, changeNote: `Added: ${parts.join(' · ')}` });
      }
    }
    delete it._snapKey;
    delete it._hadPrimedPost;
    delete it._epTags;
    delete it._primed;
  }
  return events;
}
let state = { updatedAt: null, items: [], error: null };

/* The current fresh titles (1TamilMV + HDHub4u + India4Movies, TMDB-matched), for other
   modules — the trending Top 10 seeds from and enriches against these. */
export const freshItems = () => state.items;
let running = null;

async function refresh() {
  if (running) return running;
  running = (async () => {
    /* Every site on its own: one being down costs only its titles. */
    const tmv = await (async () => {
      const res = await fetchRetry(source() + '/', () => ({ headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) }));
      if (!res.ok) throw new Error(`1TamilMV answered ${res.status}`);
      return readPosts(await res.text()).map((p) => ({ ...p, source: 'tamilmv' }));
    })().catch((e) => { console.warn(`⚠️ 1TamilMV not read: ${e.message}`); return []; });
    const hd = await readHdhub().catch((e) => { console.warn(`⚠️ HDHub4u not read: ${e.message}`); return []; });
    const i4m = await readIndia4movies().catch((e) => { console.warn(`⚠️ India4Movies not read: ${e.message}`); return []; });
    const posts = [...tmv, ...hd, ...i4m];
    if (!posts.length) throw new Error('no releases from any site');
    const names = await genres();

    const found = [];
    for (let i = 0; i < posts.length; i += 6) {
      const batch = await Promise.all(posts.slice(i, i + 6).map(async (p) => {
        try {
          const t = (p.imdb && await matchImdb(p.imdb, p.series)) || ((p.year || p.series) ? await matchTitle(p) : null);
          return { p, t };
        } catch { return { p, t: null }; }
      }));
      found.push(...batch);
    }

    // One entry per title; its language versions are separate posts.
    const now = Date.now();
    const byId = new Map();
    found.forEach(({ p, t }, i) => {
      if (!t) return;
      /* Reality, talk and news shows are left out: a daily Bigg Boss episode
         is not a title to recommend, and a same-named talk show is the
         likeliest wrong match for a new series. */
      if ((t.genre_ids || []).some((g) => [10763, 10764, 10767].includes(g))) return;
      const key = `${t.media_type}:${t.id}`;
      const have = byId.get(key);
      /* When this post went up. HDHub4u says; 1TamilMV does not, so its
         front-page order stands in: newest first, a title seen before keeps
         its time, and a newer topic for it (a new episode) moves it back to
         the front. A title on several sites takes the latest. */
      const tk = `${p.source}:${key}`;
      let at;
      if (p.source === 'hdhub' || p.source === 'i4m') at = p.at || now;   // they say when
      else {
        if (!firstSeen.has(tk) || p.id > (newestPost.get(tk) || 0) && newestPost.has(tk)) firstSeen.set(tk, now - i * 60e3);
        newestPost.set(tk, Math.max(p.id, newestPost.get(tk) || 0));
        at = firstSeen.get(tk);
      }
      const isSrcPrimed = primedSources.has(p.source);
      if (have) {
        have.languages = [...new Set([...have.languages, ...p.langs])];
        have.qualities = sortQuals([...(have.qualities || []), ...(p.qualities || [])]);
        if (p.epTag && !have._epTags.includes(p.epTag)) have._epTags.push(p.epTag);
        if (p.href && have.topics.length < 8) have.topics.push(p.href);
        // The best print any of its posts has.
        if ((CLEAN_PRINT.test(p.print) && !CLEAN_PRINT.test(have.print)) || !have.print) have.print = p.print;
        if (p.topWeek) have.top_week = true;
        if (!have.sources.includes(p.source)) have.sources.push(p.source);
        if (!have.imdb_id && (p.imdb || t.imdb_id)) have.imdb_id = p.imdb || t.imdb_id;
        if (at > Date.parse(have.first_seen)) have.first_seen = new Date(at).toISOString();
        if (isSrcPrimed) {
          have._hadPrimedPost = true;
          p.langs.forEach((l) => !have._primed.langs.includes(l) && have._primed.langs.push(l));
          (p.qualities || []).forEach((q) => !have._primed.quals.includes(q) && have._primed.quals.push(q));
          if (p.epTag && !have._primed.epTags.includes(p.epTag)) have._primed.epTags.push(p.epTag);
          if ((CLEAN_PRINT.test(p.print) && !CLEAN_PRINT.test(have._primed.print)) || !have._primed.print) have._primed.print = p.print;
        }
        return;
      }
      const title = t.title || t.name;
      const year = String(t.release_date || t.first_air_date || p.year).slice(0, 4);
      byId.set(key, {
        _snapKey: key,
        _hadPrimedPost: isSrcPrimed,
        _epTags: p.epTag ? [p.epTag] : [],
        _primed: isSrcPrimed
          ? { langs: [...p.langs], quals: sortQuals(p.qualities || []), epTags: p.epTag ? [p.epTag] : [], print: p.print || '' }
          : { langs: [], quals: [], epTags: [], print: '' },
        id: `fresh-${t.media_type}-${t.id}`,
        tmdb_id: t.id,
        content_type: t.media_type,
        title,
        year,
        slug: `${slugify(title)}-${year}`,
        poster: t.poster_path ? `${IMG}w500${t.poster_path}` : null,
        cover_poster: t.backdrop_path ? `${IMG}w1280${t.backdrop_path}` : null,
        title_logo: t.logo_path ? `${IMG}w500${t.logo_path}` : null,
        description: t.overview || '',
        imdb_rating: t.vote_average ? Number(t.vote_average).toFixed(1) : '',
        genres: [...new Set((t.genre_ids || []).map((g) => names.get(g)).filter(Boolean))],
        original_language: t.original_language || '',
        languages: p.langs,
        qualities: sortQuals(p.qualities || []),
        print: p.print,
        top_week: !!p.topWeek,
        topics: p.href ? [p.href] : [],
        // Lets the watch page find the HDHub4u post exactly.
        imdb_id: p.imdb || t.imdb_id || null,
        sources: [p.source],
        first_seen: new Date(at).toISOString(),
      });
    });
    const items = [...byId.values()].filter((x) => x.poster)
      .sort((a, b) => Date.parse(b.first_seen) - Date.parse(a.first_seen));

    // Batch-fetch real IMDb ratings (6 at a time, non-blocking)
    for (let i = 0; i < items.length; i += 6) {
      const chunk = items.slice(i, i + 6);
      await Promise.all(chunk.map(async (it) => {
        if (it.imdb_id) {
          const real = await fetchImdbRating(it.imdb_id);
          if (real) it.imdb_rating = real;
        }
      }));
    }

    // Hydrate persisted snapshot state from MongoDB (if connected), then diff.
    await hydrateFreshSnapshots();
    const events = collectFreshDiffEvents(items, prevSnapshots, now, freshStore);

    if (tmv.length) primedSources.add('tamilmv');
    if (hd.length) primedSources.add('hdhub');
    if (i4m.length) primedSources.add('i4m');

    state = { updatedAt: new Date(now).toISOString(), items, error: null };
    console.log(`🆕 Fresh titles: ${items.length} matched from ${tmv.length} 1TamilMV + ${hd.length} HDHub4u + ${i4m.length} India4Movies posts`);
    if (events.length && freshNotifier) {
      Promise.resolve(freshNotifier(events)).catch((e) => console.warn('   freshNotifier failed:', e.message));
    }
    return state;
  })().catch((e) => {
    state = { ...state, error: e.message };
    console.warn(`⚠️ Fresh titles not refreshed: ${e.message}`);
    return state;
  }).finally(() => { running = null; });
  return running;
}

// Read on start (once the server has settled) and every hour after.
setTimeout(refresh, 20_000).unref?.();
setInterval(refresh, EVERY).unref?.();
/* A source moved: the list built from its old domain is rebuilt now, not at
   the next hourly run. A short wait lets a burst of changes land as one. */
let soon = null;
domainEvents.on('change', () => { clearTimeout(soon); soon = setTimeout(() => refresh().catch(() => {}), 3000); });

router.get('/', async (req, res) => {
  // A server that has just started waits for its first read rather than
  // answering with nothing.
  if (!state.updatedAt) await refresh();
  res.set('Cache-Control', 'no-cache');
  res.json({ updatedAt: state.updatedAt, items: state.items.map(({ topics, ...rest }) => ({ ...rest, has_files: topics.length > 0 })) });
});

/* POST /refresh — admin-only: kick off a fresh-titles re-scrape right now,
   without waiting for the next hourly run. Returns how many titles matched. */
router.post('/refresh', requireAdmin, async (req, res) => {
  try {
    const s = await refresh();
    res.json({ success: true, updatedAt: s.updatedAt, count: s.items.length,
      message: `Refreshed: ${s.items.length} titles matched` });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

/* POST /recover — admin-only: scrape deeper pages within a date window and
   merge any missed titles into the in-memory list without replacing existing
   ones. Accepts { from: "YYYY-MM-DD", to: "YYYY-MM-DD" }. */
async function recover(fromMs, toMs) {
  if (!state.updatedAt) await refresh();   // make sure the list exists first
  const names = await genres();

  /* Collect posts from all sources within the window. 1TamilMV has no publish
     dates, so we read multiple pages and filter by first_seen after matching. */
  const [hd, i4m, tmv] = await Promise.all([
    readHdhubRange(fromMs, toMs).catch((e) => { console.warn(`⚠️ HDHub4u recover: ${e.message}`); return []; }),
    readIndia4moviesRange(fromMs, toMs).catch((e) => { console.warn(`⚠️ India4Movies recover: ${e.message}`); return []; }),
    readTamilmvRange(10).catch((e) => { console.warn(`⚠️ 1TamilMV recover: ${e.message}`); return []; }),
  ]);
  const posts = [...tmv, ...hd, ...i4m];
  if (!posts.length) return { added: 0, merged: 0, total: state.items.length };

  /* TMDB-match in batches of 6. */
  const found = [];
  for (let i = 0; i < posts.length; i += 6) {
    const batch = await Promise.all(posts.slice(i, i + 6).map(async (p) => {
      try {
        const t = (p.imdb && await matchImdb(p.imdb, p.series)) || ((p.year || p.series) ? await matchTitle(p) : null);
        return { p, t };
      } catch { return { p, t: null }; }
    }));
    found.push(...batch);
  }

  /* Build a map of what we already have by TMDB key so we can merge/add. */
  const existing = new Map(state.items.map((x) => [`${x.content_type}:${x.tmdb_id}`, x]));
  let added = 0, merged = 0;
  const now = Date.now();

  found.forEach(({ p, t }, i) => {
    if (!t) return;
    if ((t.genre_ids || []).some((g) => [10763, 10764, 10767].includes(g))) return;

    /* For 1TamilMV posts (no publish date), estimate `at` relative to window end. */
    let at;
    if (p.source === 'hdhub' || p.source === 'i4m') {
      at = p.at || now;
    } else {
      /* Rough estimate: treat topic id as a proxy. If it falls outside the
         window we still include it — recovery is better than missing things. */
      at = fromMs + Math.floor(Math.random() * (toMs - fromMs));
    }

    /* Skip if the estimated post date is completely outside the window
       (only applies to hdhub/i4m which have real dates). */
    if ((p.source === 'hdhub' || p.source === 'i4m') && (at < fromMs || at > toMs)) return;

    const key = `${t.media_type}:${t.id}`;
    const have = existing.get(key);

    if (have) {
      /* Merge language and topic info into the existing entry. */
      let changed = false;
      const newLangs = p.langs.filter((l) => !have.languages.includes(l));
      if (newLangs.length) { have.languages = [...have.languages, ...newLangs]; changed = true; }
      if (p.href && have.topics.length < 8 && !have.topics.includes(p.href)) { have.topics.push(p.href); changed = true; }
      if (!have.sources.includes(p.source)) { have.sources.push(p.source); changed = true; }
      if (!have.imdb_id && (p.imdb || t.imdb_id)) { have.imdb_id = p.imdb || t.imdb_id; changed = true; }
      if (changed) merged++;
      return;
    }

    /* Brand-new title — add it. */
    const title = t.title || t.name;
    const year = String(t.release_date || t.first_air_date || p.year).slice(0, 4);
    const poster = t.poster_path ? `${IMG}w500${t.poster_path}` : null;
    if (!poster) return;   // same filter as refresh()

    existing.set(key, {
      id: `fresh-${t.media_type}-${t.id}`,
      tmdb_id: t.id,
      content_type: t.media_type,
      title,
      year,
      slug: `${slugify(title)}-${year}`,
      poster,
      cover_poster: t.backdrop_path ? `${IMG}w1280${t.backdrop_path}` : null,
      title_logo: t.logo_path ? `${IMG}w500${t.logo_path}` : null,
      description: t.overview || '',
      imdb_rating: t.vote_average ? Number(t.vote_average).toFixed(1) : '',
      genres: [...new Set((t.genre_ids || []).map((g) => names.get(g)).filter(Boolean))],
      original_language: t.original_language || '',
      languages: p.langs,
      print: p.print,
      top_week: false,
      topics: p.href ? [p.href] : [],
      imdb_id: p.imdb || t.imdb_id || null,
      sources: [p.source],
      first_seen: new Date(at).toISOString(),
    });
    added++;
  });

  /* Write merged list back to state. */
  if (added || merged) {
    const items = [...existing.values()].sort((a, b) => Date.parse(b.first_seen) - Date.parse(a.first_seen));
    // Batch-fetch real IMDb ratings for newly added items
    const needRating = items.filter(it => it.imdb_id && (!it.imdb_rating || it.imdb_rating === '0.0'));
    for (let i = 0; i < needRating.length; i += 6) {
      const chunk = needRating.slice(i, i + 6);
      await Promise.all(chunk.map(async (it) => {
        const real = await fetchImdbRating(it.imdb_id);
        if (real) it.imdb_rating = real;
      }));
    }
    state = { ...state, updatedAt: new Date(now).toISOString(), items };
    console.log(`♻️  Recover [${new Date(fromMs).toDateString()} – ${new Date(toMs).toDateString()}]: +${added} new, ${merged} updated`);
  }
  return { added, merged, total: state.items.length };
}

router.post('/recover', requireAdmin, async (req, res) => {
  try {
    const fromRaw = String(req.body?.from || '').trim();
    const toRaw   = String(req.body?.to   || '').trim();
    if (!fromRaw || !toRaw) return res.status(400).json({ success: false, message: 'Provide both from and to dates (YYYY-MM-DD)' });
    const fromMs = Date.parse(`${fromRaw}T00:00:00Z`);
    /* Include the full `to` day by ending at 23:59:59.999. */
    const toMs   = Date.parse(`${toRaw}T23:59:59.999Z`);
    if (isNaN(fromMs) || isNaN(toMs)) return res.status(400).json({ success: false, message: 'Invalid dates' });
    if (fromMs > toMs) return res.status(400).json({ success: false, message: '"From" must be before "To"' });
    const rangeDays = Math.ceil((toMs - fromMs) / 86_400_000);
    if (rangeDays > 90) return res.status(400).json({ success: false, message: 'Date range too wide — maximum 90 days' });
    const result = await recover(fromMs, toMs);
    res.json({ success: true, ...result,
      message: result.added
        ? `Recovered ${result.added} new title${result.added > 1 ? 's' : ''}${result.merged ? ` and updated ${result.merged} existing` : ''}`
        : (result.merged ? `No new titles — ${result.merged} existing updated` : 'Nothing new to add for that date range') });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

/* ── 4. A title's files ─────────────────────────────────────────────────
   Each release's post lists its files one after another: the .torrent
   attachment (named after the file, size included), then MAGNET, then —
   on most posts, not all — DIRECT LINK, a page that leads to the file.

   GET /files?tmdb=movie:123
     { files: [{ name, quality, size, magnet, direct }] }   direct is a key for /direct, or null
   GET /direct?key=…
     { url, name, expires }

   The direct link is followed only when asked: what it leads to carries a
   token that runs out in a few hours. Only links read from a post here are
   followed, so /direct is not a general-purpose redirect follower. */
const filesCache = new Map();   // topic href → { at, files }
const directPages = new Map();  // key → { page, name }
const cleanName = (n) => String(n || '').replace(/&amp;/g, '&').replace(/&#0?39;/g, "'").replace(/&quot;/g, '"')
  .replace(/^\s*www\.1tamilmv\.[a-z]+\s*-\s*/i, '').replace(/\.torrent$/i, '').trim();

async function topicFiles(href) {
  const hit = filesCache.get(href);
  if (hit && Date.now() - hit.at < 30 * 60e3) return { files: hit.files, screenshots: hit.screenshots || [] };
  const r = await fetchRetry(href, () => ({ headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) }));
  if (!r.ok) throw new Error(`topic answered ${r.status}`);
  const html = await r.text();
  const files = [];
  const un = (h) => h.replace(/&amp;/g, '&');
  for (const m of html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)) {
    const link = un(m[1]);
    const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (/attachment\.php/.test(link) && /\.(mkv|mp4|avi)/i.test(text)) {
      files.push({ name: cleanName(text), magnet: null, page: null });
    } else if (link.startsWith('magnet:')) {
      const last = files[files.length - 1];
      if (last && !last.magnet) last.magnet = link;
      else {
        const dn = decodeURIComponent((link.match(/[?&]dn=([^&]+)/) || [])[1] || '').replace(/\+/g, ' ');
        files.push({ name: cleanName(dn), magnet: link, page: null });
      }
    } else if (/^direct\s*link$/i.test(text) && /^https?:/.test(link)) {
      const last = files[files.length - 1];
      if (last && !last.page) last.page = link;
    }
  }
  const pageTitle = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]?.replace(/\s+/g, ' ').trim() || href;
  const screenshots = extractPostScreenshots(html, {
    baseUrl: href,
    source: '1TamilMV',
    postTitle: `${pageTitle} ${href}`,
    fileNames: files.map((f) => f.name),
  });
  filesCache.set(href, { at: Date.now(), files, screenshots });
  if (filesCache.size > 300) filesCache.delete(filesCache.keys().next().value);
  return { files, screenshots };
}

/* A title not on the front page: the forum's own search, keeping only the
   posts that name exactly this title (and year, for a film) — a search for
   "Kantara" also finds its music album and a fifty-film pack. */
const searchCache = new Map();  // "type|title|year" → { at, topics }
export async function searchTopics(title, year, series) {
  title = stripLangSuffix(title);   // "Celebrity Master Chef - Tamil" → "Celebrity Master Chef"
  const key = `${series ? 'tv' : 'movie'}|${norm(title)}|${year || ''}`;
  const hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < 60 * 60e3) return hit.topics;
  const q = norm(title);
  if (!q) return [];
  const url = `${source()}/index.php?/search/&q=${encodeURIComponent(q)}&type=forums_topic&search_and_or=and&sortby=newest`;
  const r = await fetchRetry(url, () => ({ headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) }));
  if (!r.ok) throw new Error(`search answered ${r.status}`);
  const html = await r.text();
  const topics = [], seen = new Set();
  for (const m of html.matchAll(/href='([^']*?\/forums\/topic\/(\d+)-([^'\/&]+)\/?)[^']*'/g)) {
    const [, href, id, raw] = m;
    if (seen.has(id)) continue;
    seen.add(id);
    let slug = raw;
    try { slug = decodeURIComponent(raw); } catch { /* leave it */ }
    slug = slug.replace(/\u00a0/g, '-').toLowerCase();
    const mm = slug.match(/^(.+?)-((?:19|20)\d{2})(?:-|$)(.*)$/);
    if (!mm) continue;
    const [, name, y, rest] = mm;
    if (norm(name.replace(/-/g, ' ')) !== q) continue;
    if (!series && year && Math.abs(Number(y) - Number(year)) > 1) continue;
    if (/music|video-album|video-songs|songs|trailer|teaser/.test(rest)) continue;
    topics.push(href.replace(/&amp;/g, '&'));
    if (topics.length >= 12) break;
  }
  searchCache.set(key, { at: Date.now(), topics });
  if (searchCache.size > 1000) searchCache.delete(searchCache.keys().next().value);
  return topics;
}

router.get('/files', async (req, res) => {
  const [type, id] = String(req.query.tmdb || '').split(':');
  const item = state.items.find((x) => x.content_type === type && String(x.tmdb_id) === id);
  const title = String(req.query.title || '').slice(0, 200);
  const year = String(req.query.year || '').slice(0, 4);
  try {
    /* A title from the front page knows the posts listed there; any other is
       searched for. Both are searched, in fact: a film is often posted once
       per language, and the front page shows only some of those posts. */
    const found = await searchTopics(item ? item.title : title, item ? item.year : year, type === 'tv').catch(() => []);
    // One per topic, whichever address it came by.
    const byTopic = new Map();
    for (const t of [...(item ? item.topics : []), ...found]) {
      const tid = (t.match(/\/topic\/(\d+)-/) || [])[1] || t;
      if (!byTopic.has(tid)) byTopic.set(tid, t);
    }
    const topics = [...byTopic.values()].slice(0, 12);
    if (!topics.length) return res.json({ files: [], screenshots: [] });
    const lists = await Promise.all(topics.map((t) => topicFiles(t).catch(() => ({ files: [], screenshots: [] }))));
    /* Once each. A multi-language file is attached to every language's post
       — the same 4K file under the Tamil post and the Malayalam one — so a
       file is known by its torrent's hash, which is the same wherever it is
       posted, and by its name where it has no magnet. */
    const seen = new Set();
    const keyOf = (f) => ((f.magnet || '').match(/btih:([a-z0-9]+)/i) || [])[1]?.toLowerCase() || f.name.toLowerCase().replace(/\s+/g, ' ');
    const files = lists.flatMap((x) => x.files || []).filter((f) => {
      if (!f.name) return false;
      const k = keyOf(f), n = f.name.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(k) || seen.has(n)) return false;
      seen.add(k); seen.add(n);
      return true;
    }).map((f) => {
      let key = null;
      if (f.page) {
        key = Buffer.from(f.page).toString('base64url');
        directPages.set(key, { page: f.page, name: f.name });
        if (directPages.size > 3000) directPages.delete(directPages.keys().next().value);
      }
      return {
        name: f.name,
        quality: (f.name.match(/\b(2160|1080|720|480|360)p\b/i) || [])[0] || (/\b4k\b/i.test(f.name) ? '2160p' : ''),
        size: (f.name.match(/([\d.]+\s*[GM]B)\b/i) || [])[1] || '',
        magnet: f.magnet,
        direct: key,
      };
    });
    const seenShots = new Set();
    const screenshots = lists.flatMap((x) => x.screenshots || []).filter((s) => {
      if (!s?.url || seenShots.has(s.url)) return false;
      seenShots.add(s.url);
      return true;
    }).slice(0, 16);
    res.json({ files, screenshots });
  } catch (e) {
    res.status(502).json({ error: e.message, files: [], screenshots: [] });
  }
});

/* The way to the file: the link's page redirects to a ten-second wait page
   whose button, under the same session, redirects to the file host's page,
   which links the file itself. The wait is only in the browser. Cookies are
   carried by hand: fetch keeps none between requests. */
async function followDirect(page) {
  const jar = new Map();   // host → cookie string
  const take = (url, r) => {
    const set = r.headers.getSetCookie?.() || [];
    if (!set.length) return;
    const host = new URL(url).host;
    const have = new Map((jar.get(host) || '').split('; ').filter(Boolean).map((c) => [c.split('=')[0], c]));
    set.forEach((c) => { const kv = c.split(';')[0]; have.set(kv.split('=')[0], kv); });
    jar.set(host, [...have.values()].join('; '));
  };
  const go = async (url, referer) => {
    let cur = url;
    for (let i = 0; i < 8; i++) {
      const cookie = jar.get(new URL(cur).host);
      const r = await fetch(cur, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: {
        'User-Agent': UA, Accept: 'text/html', ...(referer ? { Referer: referer } : {}), ...(cookie ? { Cookie: cookie } : {}) } });
      take(cur, r);
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc) { referer = cur; cur = new URL(loc, cur).href; continue; }
      return { url: cur, html: await r.text() };
    }
    throw new Error('too many redirects');
  };
  const wait = await go(page);
  const out = (wait.html.match(/href="(https?:\/\/[^"]+\/out\?t=[^"]+)"/) || [])[1];
  if (!out) throw new Error('no way past the wait page');
  const host = await go(out.replace(/&amp;/g, '&'), wait.url);
  const file = (host.html.match(/href="(https?:\/\/[^"]+\/files\/[^"]+)"/) || [])[1];
  if (!file) throw new Error('no file on the host page');
  return file.replace(/&amp;/g, '&');
}

const directCache = new Map();  // key → { at, value }
router.get('/direct', async (req, res) => {
  const key = String(req.query.key || '');
  const known = directPages.get(key);
  if (!known) return res.status(404).json({ error: 'Open the title\'s downloads again — that link is not known here' });
  const hit = directCache.get(key);
  if (hit && Date.now() - hit.at < 30 * 60e3) return res.json(hit.value);
  try {
    const url = await followDirect(known.page);
    const exp = Number(new URL(url).searchParams.get('exp')) || 0;
    const value = { url, name: known.name, expires: exp ? new Date(exp * 1000).toISOString() : null };
    directCache.set(key, { at: Date.now(), value });
    res.json(value);
  } catch (e) {
    console.warn(`⚠️ Direct link not followed: ${e.message}`);
    res.status(502).json({ error: 'The file host is not answering right now' });
  }
});

/* The same file, for a player: a redirect to it, followed when the video
   element asks — the file's link lasts a few hours, so it is found at play
   time rather than when the title's list was made. The key is the post's
   direct-link page in base64url; one this server did not list is accepted
   only if it has that page's shape (host/l/<code>), and with several backends
   behind the site the list and the play can land on different ones. */
const DIRECT_PAGE = /^https:\/\/[a-z0-9.-]+\/l\/[A-Za-z0-9]+$/i;
router.get('/play', async (req, res) => {
  const key = String(req.query.key || '');
  let page = directPages.get(key)?.page;
  if (!page) { try { page = Buffer.from(key, 'base64url').toString(); } catch { page = ''; } }
  if (!DIRECT_PAGE.test(page)) return res.status(400).send('Not a direct link');
  try {
    const hit = directCache.get(key);
    const url = hit && Date.now() - hit.at < 30 * 60e3 ? hit.value.url : await followDirect(page);
    if (!hit) directCache.set(key, { at: Date.now(), value: { url, name: directPages.get(key)?.name || '' } });
    res.set('Cache-Control', 'no-store');
    res.redirect(302, url);
  } catch (e) {
    console.warn(`⚠️ Play link not followed: ${e.message}`);
    res.status(502).send('The file host is not answering right now');
  }
});

/* Proxy extracted sample screenshots only when direct browser loading hits
   hotlink/Referer blocking on a source's own domain. */
router.get('/shot', async (req, res) => {
  const target = isSafeShotTarget(req.query.url);
  if (!target) return res.status(400).send('Not an allowed screenshot URL');
  try {
    const referer = shotRefererFor(target.href) || target.origin;
    const upstream = await fetch(target.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
      headers: {
        'User-Agent': UA,
        Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8',
        Referer: referer,
      },
    });
    if (!upstream.ok) return res.status(upstream.status).send('Screenshot upstream error');
    const ctype = upstream.headers.get('content-type') || '';
    if (!/^image\/(jpeg|jpg|png|webp|avif)/i.test(ctype)) {
      return res.status(415).send('Not a raster screenshot image');
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.set('Content-Type', ctype.split(';')[0]);
    res.set('Cache-Control', 'public, max-age=86400');
    res.send(buf);
  } catch (e) {
    res.status(502).send('Screenshot unavailable');
  }
});

export default router;
