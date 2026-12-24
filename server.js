import express from 'express';
import webpush from 'web-push';
import cors from 'cors';
import 'dotenv/config';
import { delimiter as pathDelimiter, resolve as resolvePath } from 'path';

// The scrapers' Python packages are installed into .pydeps at build time (see
// scripts/install-python.sh); the python3 processes started below inherit this.
process.env.PYTHONPATH = [resolvePath('.pydeps'), process.env.PYTHONPATH].filter(Boolean).join(pathDelimiter);
import cookieParser from 'cookie-parser';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import { spawn } from 'child_process';
import { Readable } from 'stream';

import authRouter from './routes/authRoutes.js';
import userRouter from './routes/userRoutes.js';
import movieRouter from './routes/movieRoutes.js';
import popadsRoute from './routes/popadsRoute.js';
import { connectDBs } from './config/mongodb.js';
import prerender from 'prerender-node';

import { createClient } from "@supabase/supabase-js";
import puppeteer from "puppeteer";

import bunnyRoutes from "./routes/bunnyRoutes.js";
import bmsRouter from "./routes/bms.js";
import tmdbRouter from './routes/tmdbRoutes.js';
import geminiRoutes from './routes/geminiRoutes.js';
import autofillRouter from './routes/autofill.js';
import saavnRouter, { searchSongs } from './routes/saavnRoutes.js';
import radioRouter from './routes/radioRoutes.js';
import xhRouter from './routes/xhRoutes.js';
import phRouter from './routes/phRoutes.js';
import dropmmsRouter from './routes/dropmmsRoutes.js';
import trendingRouter from './routes/trendingRoutes.js';
import { events as cricfyEvents } from './controllers/cricfyController.js';
import { resolve as netmirrorResolve } from './controllers/netmirrorController.js';
import { resolve as castleResolve, revalidateCastleDoc, subtitleProxy as castleSubtitle } from './controllers/castleController.js';
import bollyflixRouter from './routes/bollyflixRoutes.js';
import hdhubRouter from './routes/hdhubRoutes.js';
import freshRouter, { freshItems, setFreshNotifier } from './routes/freshRoutes.js';
import { createTelegramNotifier, releaseFacets } from './utils/telegramNotifier.js';
import { cleanReleaseName } from './utils/titleNames.js';
import moviboxRouter, { revalidateMovieboxDoc } from './routes/moviboxRoutes.js';
import india4moviesRouter from './routes/india4moviesRoutes.js';
import skipRouter from './routes/skipRoutes.js';
import subsRouter from './routes/subsRoutes.js';
import liveNowRouter from './routes/liveNowRoutes.js';
import bingrRouter from './routes/bingrRoutes.js';
import mbHlsRouter from './routes/mbHlsRoutes.js';
import hdplay4uRouter, { revalidateHdplay4uDoc, syncLatestHdplay4u, setHdplay4uNotifier } from './routes/hdplay4uRoutes.js';
import serverOrderRouter from './routes/serverOrderRoutes.js';
import siteDomainRouter from './routes/siteDomainRoutes.js';
import anchorServerRouter from './routes/anchorServerRoutes.js';
import providerMappingRouter, { anchorSignalRouter } from './routes/providerMappingRoutes.js';
import { prewarmMappings, runRevalidateSweep } from './utils/providerCache.js';
import iptvRouter from './routes/iptvRoutes.js';
import tblastersRouter from './routes/tblastersRoutes.js';
import analyticsRouter from './routes/analyticsRoutes.js';
import qrLoginRouter from './routes/qrLoginRoutes.js';
import hotstarProxy from './routes/hotstarProxy.js';
import hsDirect from './routes/hsDirect.js';
import hotstarSportsRouter from './routes/hotstarSportsRoutes.js';
import continueWatchingRouter from './routes/continueWatchingRoutes.js';
import siteSettingsRouter from './routes/siteSettingsRoutes.js';
import { validateGoogleEnv } from './utils/googleOAuth.js';

import { generateSignedUrl } from "./utils/signUrl.js";
import crypto from "crypto";

// ── FilmiBeat RSS proxy ───────────────────────────────────────────────────────
import rssProxy from './routes/rssProxy.js';
// ─────────────────────────────────────────────────────────────────────────────

import { execSync } from 'child_process';
import fetch from 'node-fetch';
import { tavily } from "@tavily/core";
import { GoogleGenAI, Type } from "@google/genai";

// =====================================
// 🔑 ICC UUID HELPER
// crypto.randomUUID() works fine in Node 18+ but ICC's entitlement API is
// strict about the Data field format. We generate proper v4 UUIDs manually
// to guarantee the exact format ICC expects.
// =====================================
function makeUUID() {
  const h = () => Math.floor(Math.random() * 16).toString(16);
  const s = (n) => Array.from({ length: n }, h).join('');
  const variant = ['8', '9', 'a', 'b'][Math.floor(Math.random() * 4)];
  return `${s(8)}-${s(4)}-4${s(3)}-${variant}${s(3)}-${s(12)}`;
}

// Locate a Chrome for Puppeteer. /app/pw-browsers only existed in the old Docker
// image, so on the native runtime this finds nothing and returns null — which is
// correct: Puppeteer then uses its own bundled download. Deliberately does NOT
// look in PLAYWRIGHT_BROWSERS_PATH; Playwright's Chromium is a different build
// (often headless_shell) and handing it to Puppeteer is not reliable.
const getChromiumPath = () => {
  for (const root of ['/app/pw-browsers', process.env.PUPPETEER_CACHE_DIR].filter(Boolean)) {
    try {
      if (!fs.existsSync(root)) continue;
      const found = execSync(`find ${root} -name chrome -type f | head -n 1`).toString().trim();
      if (found) return found;
    } catch (e) { /* try the next root */ }
  }
  return null;
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const TAVILY_API_KEY = process.env.TAVILY_API_KEY;

const app = express();

/* Cloudflare, in front of this server, replaces a 502 or 504 from it with its
   own "error code: 502" page — without our CORS headers. The browser then
   saw a CORS failure, the site took that for this server being down, and the
   rest of the visit went to the standby. Our routes answer 502 when the site
   they ask fails (BollyFlix, HDHub4u…), which is not this server being down:
   such answers go out as 500, which Cloudflare passes through untouched. A
   real outage still reaches the browser as Cloudflare's own error. */
app.use((req, res, next) => {
  const swap = (code) => (code === 502 || code === 504 ? 500 : code);
  const status = res.status.bind(res), sendStatus = res.sendStatus.bind(res);
  res.status = (code) => status(swap(code));
  res.sendStatus = (code) => sendStatus(swap(code));
  next();
});
const port = process.env.PORT || 4000;

await connectDBs();
validateGoogleEnv();
/* Two copies of this server can run side by side (the site spreads visitors
   across them). Set INSTANCE_ROLE=secondary on every copy but one: the jobs
   that must happen once — the live-match alerts (push and the Telegram
   channel) and the ICC harvest — run only on the primary, or each would
   happen twice. */
const isPrimary = process.env.INSTANCE_ROLE !== 'secondary';
console.log(`🧭 Instance role: ${isPrimary ? 'primary' : 'secondary (alerts and harvest off)'}`);

// -------------------- LOAD CLEANED MOVIE DATA --------------------
const dataPath = path.join(__dirname, 'data', 'all_south_indian_movies.json');
let cleanedMovieData = [];

try {
  const rawData = fs.readFileSync(dataPath, 'utf-8');
  cleanedMovieData = JSON.parse(rawData);
  console.log(`✅ Cleaned movie data loaded: ${cleanedMovieData.length} movies.`);
} catch (error) {
  console.error("❌ ERROR: Failed to load cleaned movie data.", error.message);
}

// -------------------- CORS --------------------
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:8080',
  'http://127.0.0.1:8080',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://[::]:8080',
  'https://auth-2407.netlify.app',
  'https://movies1-frontend.vercel.app',
  'https://1anchormovies.vercel.app',
  'https://www.1anchormovies.buzz',
  'https://1anchormovies.buzz',
  'https://www.1anchormovies.live',
  'https://stream.1anchormovies.live',
  ...(process.env.FRONTEND_URL ? [String(process.env.FRONTEND_URL).trim().replace(/\/+$/, '')] : []),
  /* The player asks us whether a title is ours before it asks anyone else.
     Without its origin here that request is refused and the answer is always
     "not ours" — silently, because a blocked fetch looks exactly like a
     provider having nothing. */
  'https://m3u8-player-orcin.vercel.app',
];

/* The two CORS layers below disagreed: this one refused any localhost origin
   while the header pass further down allowed them, so a dev build got a
   rejection from the first and permissive headers from the second. */
const isLocalOrigin = (o) =>
  /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(o || ""));

const corsOptions = {
  origin: function (origin, callback) {
    console.log('Incoming Request Origin:', origin);
    if (!origin) return callback(null, true);
    // Allow any localhost / 127.0.0.1 origin in development
    if (
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:')
    ) {
      return callback(null, true);
    }
    if (allowedOrigins.includes(origin) || isLocalOrigin(origin)) {
      callback(null, true);
    } else {
      console.error(`CORS Block: Origin ${origin} not allowed.`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
};

/* Ahead of the CORS layer: a player fetches every segment from whatever page
   embeds it, and this route answers any origin itself. */
app.use('/api/hs-proxy', hotstarProxy);
app.use('/api/hs-direct', hsDirect);   // Hotstar live CDN, served from this box itself

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.use((req, res, next) => {
  const origin = req.headers.origin;

  if (req.path.startsWith('/api/live-stream-proxy')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, Authorization');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Type');
    return next();
  }

  if (
    origin && (
      allowedOrigins.includes(origin) ||
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:')
    )
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }

  next();
});

app.use(express.json());
app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));
app.use("/api", bunnyRoutes);
app.use("/api/gemini", geminiRoutes);
app.use("/api", autofillRouter);
app.use("/public", express.static("public"));

if (process.env.PRERENDER_TOKEN) {
  app.use(prerender.set('prerenderToken', process.env.PRERENDER_TOKEN));
}

/* Writes here (the ICC and BCCI highlight caches) are the server acting as
   itself, not on behalf of a visitor, so they need the service-role key to get
   past row-level security. Falls back to the anon key so nothing changes until
   SUPABASE_SERVICE_ROLE_KEY is set — but once RLS is switched on, these writes
   fail silently without it. */
/* A last line of defence. Node makes an unhandled promise rejection fatal, so
   a single third-party API answering with an HTML error page could — and did —
   take the whole site down. Every route is guarded individually; this catches
   whatever is added later and forgotten. Logged loudly rather than swallowed
   silently, so it still gets fixed at the source. */
process.on("unhandledRejection", (reason) => {
  console.error("🔴 Unhandled promise rejection (server kept alive):", reason);
});
process.on("uncaughtException", (err) => {
  console.error("🔴 Uncaught exception (server kept alive):", err);
});

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY,
  { auth: { persistSession: false } }
);
if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.warn("⚠️  SUPABASE_SERVICE_ROLE_KEY is not set — server-side Supabase writes use the anon key and will be refused once RLS is enabled.");
}

// =====================================
// 🎬 FILMIBEAT RSS PROXY
// =====================================
app.use('/api', rssProxy);

// =====================================
// 🔍 TORRENT SEARCH
// =====================================
app.options('/search', cors(corsOptions));
app.get('/search', (req, res) => {
  const movie = req.query.movie || "777 Charlie";
  const lang = req.query.lang || "Kannada";
  const source = req.query.source || "both";

  console.log(`🔍 Torrent search: movie="${movie}" lang="${lang}" source="${source}"`);

  const pythonProcess = spawn('python3', ['./scrapers/scraper.py', movie, lang, source]);

  let output = "";
  let errorOutput = "";

  pythonProcess.stdout.on('data', (data) => { output += data.toString(); });
  pythonProcess.stderr.on('data', (data) => { errorOutput += data.toString(); });

  pythonProcess.on('close', (code) => {
    if (errorOutput) console.error("🐍 Python stderr:", errorOutput);
    try {
      const results = JSON.parse(output);
      res.json(results);
    } catch (e) {
      console.error("❌ JSON parse failed:", output);
      res.status(500).json({ error: "Scraping failed", detail: output });
    }
  });
});

// -------------------- Cleaned Movies --------------------
app.get('/api/cleaned-movies', (req, res) => {
  res.json(cleanedMovieData);
});

// =====================================
// ✅ ICC PROXY — v4 — DEBUG + axios text-mangling fix
//
// Replace your current /api/live-stream-proxy block with this version.
//
// Two changes from v3:
//   1. transformResponse: [(d) => d]  — stops axios from running its default
//      JSON.parse-then-fallback logic on the response body, which can subtly
//      alter XML/text content in some axios versions/configs.
//   2. Extensive console.log of status, content-type, and body preview so we
//      can see EXACTLY what Akamai returned the moment Shaka fails again.
// =====================================

/* Headers taken from the target itself.

   ICC's are fine for ICC, but the Jio Hotstar streams — Star Sports Digital,
   the Bigg Boss 24/7 feeds, TATA IPL — answer 403 to anything that does not
   present Hotstar's own User-Agent, Referer, Origin and an hdntl cookie. Those
   four are exactly the headers a browser refuses to let a page set on a
   cross-origin request, which is why those channels cannot play without a
   proxy doing it server-side.

   The playlists put them in the URL's own query string
   (?user-agent=&referer=&origin=&cookie=), so the right identity can be read
   off the target rather than guessed per host, and anything that says nothing
   keeps the ICC defaults this was written with. */
function proxyHeadersFor(target) {
  const base = { ...ICC_PROXY_HEADERS };
  let u;
  try { u = new URL(target); } catch { return base; }

  const q = u.searchParams;
  const ua = q.get('user-agent');
  const rf = q.get('referer');
  const og = q.get('origin');
  const ck = q.get('cookie');
  if (!ua && !rf && !og && !ck) {
    // Segment URLs inherit the manifest's identity even when they carry no
    // params of their own.
    if (/hotstar\.com$/i.test(u.hostname) || /\.hotstar\.com$/i.test(u.hostname)) {
      return {
        ...base,
        'User-Agent': 'Virat Kohli',
        'Referer': 'https://www.hotstar.com/',
        'Origin': 'https://www.hotstar.com',
      };
    }
    return base;
  }

  const h = { Accept: '*/*' };
  if (ua) h['User-Agent'] = ua;
  if (rf) h['Referer'] = rf;
  if (og) h['Origin'] = og;
  if (ck) h['Cookie'] = ck;
  return h;
}

const ICC_PROXY_HEADERS = {
  'Referer': 'https://www.icc-cricket.com/',
  'Origin': 'https://www.icc-cricket.com',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Accept': '*/*',
  'Accept-Language': 'en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
};

app.head('/api/live-stream-proxy', (req, res) => {
  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));
  res.status(200).end();
});

app.options('/api/live-stream-proxy', (req, res) => {
  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));
  res.status(204).end();
});

app.get('/api/live-stream-proxy', async (req, res) => {
  let targetUrl = req.query.url || '';
  try { targetUrl = decodeURIComponent(targetUrl); } catch { }
  if (!targetUrl) return res.status(400).json({ error: 'Missing ?url=' });

  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));

  const isMpd = /\.mpd($|\?)/i.test(targetUrl) || targetUrl.includes('manifest.mpd');
  const isM3u8 = /\.m3u8($|\?)/i.test(targetUrl);
  const isText = isMpd || isM3u8;

  console.log(`\n[Proxy] ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
  console.log(`[Proxy] Type: ${isMpd ? 'MPD' : isM3u8 ? 'M3U8' : 'SEGMENT'}`);
  console.log(`[Proxy] Target: ${targetUrl}`);

  try {
    const upstream = await axios({
      method: 'GET',
      url: targetUrl,
      responseType: isText ? 'text' : 'stream',
      // ── CRITICAL FIX ──────────────────────────────────────────────────────
      // Without this, axios's default transformResponse tries JSON.parse on
      // every text response before falling back to the raw string. This can
      // interact badly with certain axios versions / interceptors and has
      // been observed to alter XML payloads. Force pass-through instead.
      transformResponse: isText ? [(data) => data] : undefined,
      headers: proxyHeadersFor(targetUrl),
      timeout: 30000,
      maxRedirects: 5,
      validateStatus: () => true, // never throw — we want to log+inspect ALL statuses
    });

    console.log(`[Proxy] Upstream status: ${upstream.status}`);
    console.log(`[Proxy] Upstream content-type: ${upstream.headers['content-type']}`);

    if (isText) {
      const body = upstream.data;
      const bodyStr = typeof body === 'string' ? body : JSON.stringify(body);
      console.log(`[Proxy] Body length: ${bodyStr.length} chars`);
      console.log(`[Proxy] Body preview (first 300 chars):\n${bodyStr.slice(0, 300)}`);
      console.log(`[Proxy] Body preview (last 200 chars):\n${bodyStr.slice(-200)}`);

      if (upstream.status >= 400) {
        console.log(`[Proxy] ⚠️  Upstream returned ERROR status ${upstream.status} — this is why Shaka sees invalid XML!`);
        return res.status(upstream.status).send(bodyStr);
      }

      const looksLikeXml = bodyStr.trim().startsWith('<?xml') || bodyStr.trim().startsWith('<MPD');
      const looksLikeM3u8 = bodyStr.trim().startsWith('#EXTM3U');
      if (isMpd && !looksLikeXml) {
        console.log(`[Proxy] ⚠️  Expected MPD XML but body doesn't start with <?xml or <MPD!`);
      }
      if (isM3u8 && !looksLikeM3u8) {
        console.log(`[Proxy] ⚠️  Expected M3U8 but body doesn't start with #EXTM3U!`);
      }

      res.setHeader('Content-Type', isMpd ? 'application/dash+xml' : 'application/x-mpegURL');
      res.setHeader('Cache-Control', 'no-store');
      console.log(`[Proxy] ✅ Sending ${bodyStr.length} chars back to client\n`);
      return res.send(bodyStr);
    }

    // ── Binary segment pass-through ───────────────────────────────────────
    if (upstream.status >= 400) {
      console.log(`[Proxy] ⚠️  Segment upstream error ${upstream.status}`);
      return res.status(upstream.status).end();
    }

    const ct = upstream.headers['content-type'];
    const cl = upstream.headers['content-length'];
    if (ct) res.setHeader('Content-Type', ct);
    if (cl) res.setHeader('Content-Length', cl);
    if (upstream.headers['accept-ranges']) {
      res.setHeader('Accept-Ranges', upstream.headers['accept-ranges']);
    }

    upstream.data.pipe(res);
    upstream.data.on('error', err => {
      console.error('[Proxy] Pipe error:', err.message);
      if (!res.headersSent) res.status(500).end('Segment pipe failed');
    });

  } catch (err) {
    const status = err.response?.status || 500;
    console.error(`[Proxy] ❌ EXCEPTION ${status}: ${err.message}`);
    console.error(`[Proxy] URL was: ${targetUrl.slice(0, 150)}`);
    if (!res.headersSent) res.status(status).json({ error: err.message, url: targetUrl.slice(0, 150) });
  }
});

// =====================================
// 🎬 Generic HLS CORS proxy — for third-party Direct-server links that lack
// CORS headers (hls.js needs CORS on the manifest AND every segment). Fetches
// upstream with a spoofed Referer/UA (defaults to the target's own origin, or
// ?ref=), adds CORS, and REWRITES every child playlist / audio rendition /
// segment / key URL to route back through this proxy so the whole ladder loads.
// Binary segments stream through (Range forwarded for seeking).
//   GET /api/hls-proxy?url=<encoded m3u8 or segment>[&ref=<encoded referer>]
// =====================================
const HLS_PROXY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
const hlsProxyBase = (req) => `${req.headers['x-forwarded-proto'] || req.protocol || 'https'}://${req.get('host')}/api/hls-proxy`;

app.options('/api/hls-proxy', (req, res) => {
  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));
  res.status(204).end();
});

app.get('/api/hls-proxy', async (req, res) => {
  let targetUrl = req.query.url || '';
  try { targetUrl = decodeURIComponent(targetUrl); } catch { }
  if (!/^https?:\/\//i.test(targetUrl)) return res.status(400).json({ error: 'Missing/invalid ?url=' });

  let ref = req.query.ref || '';
  try { ref = decodeURIComponent(ref); } catch { }
  let referer = ref, origin = '';
  try { const o = new URL(ref || targetUrl); referer = ref || `${o.origin}/`; origin = o.origin; } catch { }

  Object.entries(CORS_HEADERS).forEach(([k, v]) => res.setHeader(k, v));

  // .m3u8 URLs, plus HLS playlists served without that extension (e.g.
  // "…/load-playlist?…") so their child segments get rewritten through here.
  const isM3u8 = /\.m3u8($|\?)/i.test(targetUrl) || /load-?playlist|\/playlist(\/|\?|$)/i.test(targetUrl);
  const upHeaders = {
    'User-Agent': HLS_PROXY_UA,
    'Accept': '*/*',
    'Accept-Language': 'en-US,en;q=0.9',
    ...(referer ? { 'Referer': referer } : {}),
    ...(origin ? { 'Origin': origin } : {}),
  };
  if (req.headers.range) upHeaders['Range'] = req.headers.range;   // segment seeking

  try {
    const upstream = await axios({
      method: 'GET',
      url: targetUrl,
      responseType: isM3u8 ? 'text' : 'stream',
      transformResponse: isM3u8 ? [(d) => d] : undefined,
      headers: upHeaders,
      timeout: 30000,
      maxRedirects: 5,
      validateStatus: () => true,
    });

    if (upstream.status >= 400) {
      return isM3u8
        ? res.status(upstream.status).send(typeof upstream.data === 'string' ? upstream.data : '')
        : res.status(upstream.status).end();
    }

    if (isM3u8) {
      // Resolve children against the FINAL url (after redirects, e.g. net51→net52).
      const baseUrl = upstream.request?.res?.responseUrl || targetUrl;
      const proxy = hlsProxyBase(req);
      const refQ = ref ? `&ref=${encodeURIComponent(ref)}` : '';
      const wrap = (u) => { try { return `${proxy}?url=${encodeURIComponent(new URL(u, baseUrl).href)}${refQ}`; } catch { return u; } };
      const body = String(upstream.data)
        .replace(/URI="([^"]+)"/g, (_m, u) => `URI="${wrap(u)}"`)          // renditions + keys
        .replace(/^([^#\r\n][^\r\n]*)\s*$/gm, (_m, u) => wrap(u.trim()));  // variant playlists + segments
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(body);
    }

    const ct = upstream.headers['content-type'];
    const cl = upstream.headers['content-length'];
    if (ct) res.setHeader('Content-Type', ct);
    if (cl) res.setHeader('Content-Length', cl);
    if (upstream.headers['accept-ranges']) res.setHeader('Accept-Ranges', upstream.headers['accept-ranges']);
    if (upstream.headers['content-range']) res.setHeader('Content-Range', upstream.headers['content-range']);
    res.status(upstream.status);   // 200 or 206
    upstream.data.pipe(res);
    upstream.data.on('error', () => { if (!res.headersSent) res.status(502).end(); });
  } catch (err) {
    if (!res.headersSent) res.status(err.response?.status || 502).json({ error: err.message });
  }
});

// =====================================
// 🎬 ICC VIDEO METADATA — add this to server.js
// Returns the full video JSON (sources[], title, etc.) from the ICC feed
// =====================================
app.get('/api/icc/video/:videoId', async (req, res) => {
  const { videoId } = req.params;
  // Basic UUID validation
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(videoId)) {
    return res.status(400).json({ success: false, error: 'Invalid videoId format' });
  }
  try {
    const r = await fetch(
      `https://feedpublisher-icc.akamaized.net/divauni/ICC/fe/video/videodata/v2/${videoId}`,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
          'Referer': 'https://www.icc-cricket.com/',
          'Origin': 'https://www.icc-cricket.com',
          'Accept': 'application/json',
        },
      }
    );
    if (!r.ok) return res.status(r.status).json({ success: false, error: `ICC feed ${r.status}` });
    const data = await r.json();
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =====================================
// 🏏 ICC HIGHLIGHTS — mint + proxy (Path A)
//
// Flow (all server-side, so the Akamai token is bound to THIS server's IP):
//   1. videoData(uuid) → base DASH source URL
//   2. POST entitlement (AuthType:Open, no DRM/PAL/login) → ContentUrl (hdnts, ~40s)
//   3. follow the 302 → final hdntl URL (8h token as a path prefix, covers
//      the manifest AND all relative segments)
//   4. cache that base; serve manifest + segments through /api/icc/vod/* so the
//      viewer's browser only ever talks to us (CORS added, IP always ours).
// =====================================
const ICC_HDRS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36',
  'Referer': 'https://www.icc-cricket.com/',
  'Origin': 'https://www.icc-cricket.com',
};
const ICC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const _iccBaseCache = new Map(); // videoId -> { base, exp }

async function iccResolveBase(videoId) {
  const cached = _iccBaseCache.get(videoId);
  if (cached && cached.exp > Date.now() + 60000) return cached.base;

  // 1. videoData → base DASH source
  const vd = await fetch(`https://feedpublisher-icc.akamaized.net/divauni/ICC/fe/video/videodata/v2/${videoId}`,
    { headers: { ...ICC_HDRS, Accept: 'application/json' } }).then(r => r.json());
  const sources = vd.sources || [];
  const dash = sources.find(s => s.format === 'DASH' && /Desktop-DASH/i.test(s.name)) || sources.find(s => s.format === 'DASH');
  if (!dash) throw new Error('No DASH source in videoData');

  // 2. entitlement → ContentUrl (hdnts, short-lived)
  const g = (globalThis.crypto?.randomUUID?.() || (Date.now() + '-' + Math.random().toString(36).slice(2)));
  const body = {
    Type: 1, VideoId: videoId, VideoSource: dash.uri, VideoKind: 'vod', AssetState: '3',
    PlayerType: 'HTML5', VideoSourceFormat: 'DASH', VideoSourceName: 'Desktop-DASH',
    DRMType: '', AuthType: 'Open', ContentKeyData: '',
    SessionId: g, PlaybackSessionId: g, Other: `${g}|HTML5`, VideoOfferType: 'Free', User: '',
  };
  const ent = await fetch('https://prd-api.icc-volt.com/api/entitlement/api/v2/icc/videos',
    { method: 'POST', headers: { ...ICC_HDRS, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
  ).then(r => r.json());
  if (ent.Response !== 'OK' || !ent.ContentUrl) throw new Error('Entitlement failed: ' + (ent.Message || ent.Response));

  // 3. follow redirect → final hdntl base
  const resp = await fetch(ent.ContentUrl, { headers: ICC_HDRS, redirect: 'follow' });
  const finalUrl = resp.url || ent.ContentUrl;
  const base = finalUrl.replace(/\/manifest\.mpd.*$/i, '');
  const m = /exp=(\d+)/.exec(base);
  const exp = m ? parseInt(m[1], 10) * 1000 : Date.now() + 7 * 3600 * 1000;
  _iccBaseCache.set(videoId, { base, exp });
  return base;
}

// Returns { manifestUrl } — a proxied DASH manifest the frontend hands to Shaka.
app.get('/api/icc/play', async (req, res) => {
  const videoId = String(req.query.videoId || '');
  if (!ICC_UUID_RE.test(videoId)) return res.status(400).json({ success: false, error: 'Invalid videoId' });
  try {
    const base = await iccResolveBase(videoId);            // https://host/Content/.../hdntl=.../
    const proxied = base.replace(/^https:\/\//i, '');       // host/Content/.../hdntl=.../
    // Force https for any hosted (non-localhost) backend so the manifest URL is
    // never blocked as mixed content on an https site. req.protocol is http behind
    // Render's proxy, so we can't trust it.
    const host = req.get('host') || '';
    const proto = /^(localhost|127\.0\.0\.1)(:|$)/.test(host) ? 'http' : 'https';
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, manifestUrl: `${proto}://${host}/api/icc/vod/${proxied}/manifest.mpd` });
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

// Path-based media proxy. Relative DASH segments resolve against this URL, so
// the manifest needs no rewriting — everything flows back through us.
async function iccVodProxy(req, res) {
  const marker = '/api/icc/vod/';
  const raw = req.originalUrl.slice(req.originalUrl.indexOf(marker) + marker.length); // host/path...token/file
  if (!raw) return res.status(400).end('missing path');
  const target = 'https://' + raw;
  const isText = /\.mpd(\?|$)/i.test(raw) || /\.m3u8(\?|$)/i.test(raw);
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Type',
  };
  Object.entries(cors).forEach(([k, v]) => res.setHeader(k, v));
  try {
    const upstream = await axios({
      method: 'GET', url: target, responseType: isText ? 'text' : 'stream',
      transformResponse: isText ? [(d) => d] : undefined,
      headers: ICC_HDRS, timeout: 30000, maxRedirects: 5, validateStatus: () => true,
    });
    if (upstream.status >= 400) return res.status(upstream.status).end();
    if (isText) {
      res.setHeader('Content-Type', /\.mpd/i.test(raw) ? 'application/dash+xml' : 'application/x-mpegURL');
      res.setHeader('Cache-Control', 'no-store');
      return res.send(upstream.data);
    }
    if (upstream.headers['content-type']) res.setHeader('Content-Type', upstream.headers['content-type']);
    if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
    if (upstream.headers['accept-ranges']) res.setHeader('Accept-Ranges', upstream.headers['accept-ranges']);
    upstream.data.pipe(res);
    upstream.data.on('error', () => { if (!res.headersSent) res.status(502).end(); });
  } catch (err) {
    if (!res.headersSent) res.status(502).json({ error: err.message });
  }
}
app.options('/api/icc/vod/*', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.status(204).end();
});
app.get('/api/icc/vod/*', iccVodProxy);

// ICC highlights list. Served INSTANTLY from a seed of real Men's T20 WC 2026
// highlight uuids; a background harvester refreshes it hourly from the ICC site.
// Each item: { uuid, title, image, duration }. Frontend plays a uuid via /api/icc/play.
const ICC_HL_IMG = (u) => `https://feedpublisher-icc.akamaized.net/divauni/ICC/fe/images/${u}/${u}-thumbnail.png`;
const ICC_SEED = [
  { uuid: 'eb697574-68f4-4c06-abdd-e6537fc19b1a', title: 'India clinch a landmark win in style | Final | Match Highlights | T20WC 2026' },
  { uuid: 'fe0c6673-4e7b-4050-b5c5-4808c0c46a3e', title: 'Bumrah runs the show in Ahmedabad | Final | POTM | T20WC 2026' },
  { uuid: '38d21b6a-89b4-4725-a650-b9f0be1a07ce', title: 'India edge a run-fest to make the Final | Match Highlights | T20WC 2026' },
  { uuid: 'f5fafa5c-de6c-4f78-8071-8c73fc05f522', title: 'New Zealand dominate to book Final spot | Match Highlights | T20WC 2026' },
  { uuid: 'c43aad4d-f50c-4923-8bd8-40c9aefe5f9b', title: 'Clinical India power into the last four | Match Highlights | T20WC 2026' },
  { uuid: '9ea71a42-9bf6-44cc-ad2c-70ff5436eeb9', title: "Recovery ensures South Africa's perfect run | Match Highlights | T20WC 2026" },
  { uuid: 'dbb62fbf-1b31-4c48-a3d9-c0891556d577', title: 'Pakistan win a blockbuster contest in Kandy | Match Highlights | T20WC 2026' },
].map(s => ({ ...s, image: ICC_HL_IMG(s.uuid), duration: 0 }));

// Persist highlights in Supabase (table `icc_highlights`: uuid text PK, title
// text, image text, sort int, created_at timestamptz default now()). Harvest once
// → stored → served paginated for Load More. No re-harvest on every request.
async function iccUpsert(list) {
  if (!list || !list.length) return;
  try {
    await supabase.from('icc_highlights').upsert(
      list.map((v, i) => ({ uuid: v.uuid, title: v.title, image: v.image || ICC_HL_IMG(v.uuid), sort: v.sort ?? i })),
      { onConflict: 'uuid', ignoreDuplicates: false }
    );
  } catch (e) { console.warn('[icc] upsert failed (create table?):', e.message); }
}
// Best-effort seed of the known highlights on boot.
iccUpsert(ICC_SEED.map((v, i) => ({ ...v, sort: i })));

let _iccHarvesting = false;
/* Once per process was once per deploy: a long-running instance kept serving
   whatever it harvested at boot, however old. Re-harvested on demand after six
   hours instead, in the background, so a request is never made to wait for it. */
let _iccHarvestedAt = 0;
let _iccHarvestError = null;
let _iccPhase = 'idle';   // where the harvest has got to, for the status endpoint
const ICC_HARVEST_TTL = 6 * 60 * 60 * 1000;
/* Harvest ICC highlights over plain HTTP — no browser.
 *
 * The Puppeteer version never worked in production. It failed to launch at all
 * for want of a Chrome, and once that was fixed it captured nothing: on a small
 * shared instance the player never got far enough to request its video data
 * inside the wait, so 24 pages yielded 0. It is not an IP block — ICC answers
 * a datacenter perfectly well, which is the whole basis for this rewrite.
 *
 * ICC publishes sitemap-video.xml: 100 newest videos with titles, thumbnails
 * and publication dates, updated daily. That is the listing. Each video page
 * then carries a handful of candidate ids in its HTML — its own plus whatever
 * is being promoted alongside it — and the right one is identified by asking
 * the video API for each candidate's title and keeping the best match against
 * the title the sitemap already gave us.
 *
 * Matching is best-of rather than exact: ICC calls the same fixture "Czechia v
 * Bulgaria" in the sitemap and "Czech Republic v Bulgaria" in the video title,
 * so equality throws away good rows. Verified across the eight newest videos:
 * all eight resolved, all distinct.
 */
const ICC_SITEMAP = 'https://www.icc-cricket.com/sitemap-video.xml';
const ICC_VIDEODATA = 'https://feedpublisher-icc.akamaized.net/divauni/ICC/fe/video/videodata/v2';
const ICC_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
  'Referer': 'https://www.icc-cricket.com/',
  'Accept-Language': 'en',
};

const iccUnescape = (s = '') => String(s)
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;|&rsquo;|&#8217;/g, "'");

function iccNorm(s = '') {
  return iccUnescape(s).toLowerCase()
    .replace(/czech republic/g, 'czechia')            // ICC uses both spellings
    .replace(/[^a-z0-9]+/g, ' ').trim();
}
const iccHead = (s = '') => iccNorm(s).split(' match highlights')[0].split(' | ')[0];

/** Similarity of two titles, on the whole string and on the fixture alone. */
function iccScore(a, b) {
  const ratio = (x, y) => {
    if (!x || !y) return 0;
    if (x === y) return 1;
    const [long, short] = x.length >= y.length ? [x, y] : [y, x];
    let hits = 0;
    for (const w of new Set(short.split(' '))) if (w.length > 2 && long.includes(w)) hits += w.length;
    return hits / long.length;
  };
  return Math.max(ratio(iccNorm(a), iccNorm(b)), ratio(iccHead(a), iccHead(b)));
}

async function iccGet(url, timeout = 20000) {
  const r = await fetch(url, { headers: ICC_FETCH_HEADERS, signal: AbortSignal.timeout(timeout) });
  return r.ok ? r.text() : '';
}

async function iccHarvestHighlights(limit = 14) {
  if (_iccHarvesting) return 0;
  _iccHarvesting = true;
  try {
    _iccPhase = 'sitemap';
    const xml = await iccGet(ICC_SITEMAP, 25000);
    const blocks = xml.match(/<url>[\s\S]*?<\/url>/g) || [];
    if (!blocks.length) throw new Error('video sitemap returned nothing');

    /* The seed is a fallback for an empty table, not something that should
       outrank live content, so it goes behind whatever we harvest. */
    await iccUpsert(ICC_SEED.map((v, i) => ({ ...v, sort: 1000 + i })));

    const titleCache = new Map();
    let sort = 0, stored = 0, n = 0;
    for (const b of blocks.slice(0, limit)) {
      n += 1;
      _iccPhase = `videos: ${n}/${Math.min(limit, blocks.length)}, stored ${stored}`;
      const loc = /<loc>([^<]+)<\/loc>/.exec(b);
      const ttl = /<video:title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/video:title>/.exec(b);
      const thumb = /<video:thumbnail_loc>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/video:thumbnail_loc>/.exec(b);
      if (!loc || !ttl) continue;
      const title = iccUnescape(ttl[1].trim());

      const page = await iccGet(iccUnescape(loc[1].trim()), 20000).catch(() => '');
      if (!page) continue;
      const cands = [...new Set([...page.matchAll(/videoId\\?":\\?"([0-9a-f-]{36})/g)].map((m) => m[1]))].slice(0, 10);

      let best = null, score = 0;
      for (const uid of cands) {
        if (!titleCache.has(uid)) {
          let meta = null;
          try { meta = JSON.parse(await iccGet(`${ICC_VIDEODATA}/${uid}`, 15000) || 'null'); } catch { /* not json */ }
          titleCache.set(uid, meta);
        }
        const meta = titleCache.get(uid);
        if (!meta || !(meta.sources || []).length) continue;
        const sc = iccScore(meta.title, title);
        if (sc > score) { best = uid; score = sc; }
      }
      if (!best || score < 0.6) continue;

      await iccUpsert([{
        uuid: best, title,
        image: (thumb && iccUnescape(thumb[1].trim())) || ICC_HL_IMG(best),
        sort: sort++,
      }]);
      stored += 1;
    }
    _iccPhase = `done, stored ${stored}`;
    return stored;
  } finally {
    _iccHarvesting = false;
  }
}

// Paginated highlights: ?offset=0&limit=8. Reads from Supabase; falls back to the
// in-memory seed if the table isn't set up yet. Kicks a one-time background harvest
// to fill the full list.
app.get('/api/icc/highlights', async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 8, 1), 40);
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  try {
    const { data, count, error } = await supabase
      .from('icc_highlights')
      .select('uuid,title,image', { count: 'exact' })
      .order('sort', { ascending: true })
      .range(offset, offset + limit - 1);
    if (!error && data && data.length) {
      const total = count ?? data.length;
      res.json({ success: true, videos: data, total, hasMore: offset + data.length < total });
      if (isPrimary && Date.now() - _iccHarvestedAt > ICC_HARVEST_TTL) {
        _iccHarvestedAt = Date.now();
        /* Do not swallow the reason. This ran, failed silently and left the
           page serving a finished tournament's videos, with the timestamp
           already stamped so nothing retried for six hours. A failure now says
           what went wrong and comes back in ten minutes instead. */
        /* A ceiling on the whole run, not just the video loop. The first
           attempt sat "running" for a quarter of an hour with no error, which
           on a small instance means a Chromium holding memory indefinitely —
           a background job needs a stopping condition it cannot talk its way
           out of. */
        Promise.race([
          iccHarvestHighlights(),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`timed out after 6 min at phase: ${_iccPhase}`)), 6 * 60 * 1000)),
        ])
          .then((n) => { _iccHarvestError = null; console.log(`[icc] harvest stored ${n} video(s)`); })
          .catch((e) => {
            _iccHarvestError = e.message || String(e);
            _iccHarvestedAt = Date.now() - ICC_HARVEST_TTL + 10 * 60 * 1000;
            console.error('[icc] harvest failed:', _iccHarvestError);
          });
      }
      return;
    }
  } catch { }
  // Fallback: seed only (table missing / empty)
  const slice = ICC_SEED.slice(offset, offset + limit);
  res.json({ success: true, videos: slice, total: ICC_SEED.length, hasMore: offset + slice.length < ICC_SEED.length });
});

// -------------------- Routes --------------------
app.use("/api/bms", bmsRouter);
app.use('/api/auth', authRouter);
app.use('/api/user', userRouter);
app.use('/api/movies', movieRouter);
app.use('/api', popadsRoute);
app.use('/api', tmdbRouter);
// The music pages' only data source — a port of github.com/anxkhn/jiosaavn-api.
app.use('/api/saavn', saavnRouter);
app.use('/api/radio', radioRouter);
app.use('/api/trending', trendingRouter);
app.use('/api/bollyflix', bollyflixRouter);   // download sources for the download page
app.use('/api/hdhub', hdhubRouter);           // more of them, wait pages skipped
app.use('/api/fresh', freshRouter);           // what has just come out, matched to TMDB
app.use('/api/movibox', moviboxRouter);       // a title's per-language MPD/MP4 links, by TMDB id or name
app.use('/api/i4m', india4moviesRouter);      // India4Movies: downloads, and AnchorHD's last fallback
app.use('/api/live-now', liveNowRouter);      // admin-added lives, and the nightly shows' times
app.get('/api/cricfy/events', cricfyEvents);  // Cricfy live match events for the /sports page
app.get('/api/netmirror/:tmdbId', netmirrorResolve);  // NetMirror (net27) top-2 mp4 fallback for the movie player
app.get('/api/castle/resolve', castleResolve);  // Castle (IndiaA) CDN-direct HLS fallback for the movie player
app.get('/api/castle/sub', castleSubtitle);     // CORS-safe WebVTT proxy for Castle subtitle files
app.use('/api/subs', subsRouter);             // subtitles searched online (SubDL), as VTT for the player
app.use('/api/skip', skipRouter);             // intro / recap / credits timings, for Skip Intro and Next Episode
app.use('/api/bingr', bingrRouter);           // bingr's direct servers, for AnchorHD after Singularity
app.use('/api/mbhls', mbHlsRouter);           // MoviBox as one multi-audio HLS, segments straight off its CDN
app.use('/api/hdplay4u', hdplay4uRouter);     // HDPlay4u (hdplay4u.tv): multi-language/quality HLS + proxy
app.use('/api/server-order', serverOrderRouter); // a title's server order, arranged by the admin
app.use('/api/site-domains', siteDomainRouter); // 1TamilMV / HDHub4u / India4Movies domains, changed by the admin
app.use('/api/anchor-servers', anchorServerRouter); // AnchorHD player source order, changed by the admin
app.use('/api/anchor', anchorSignalRouter);         // warm + player feedback signals for AnchorHD
app.use('/api/provider-mappings', providerMappingRouter); // admin inspection & pinned MovieBox/Castle overrides
app.get('/health', (_req, res) => res.json({ ok: true, uptime: Math.round(process.uptime()) }));
app.use('/api/analytics', analyticsRouter);
app.use('/api/qr-login', qrLoginRouter);       // scan to sign in: a signed-in phone approves a new browser
app.use('/api/iptv', iptvRouter);                // open IPTV channels from the darkbyteprojects feed (no DRM)
app.use('/api/tblasters', tblastersRouter);     // 1TamilBlasters: direct .mkv downloads + playable source
app.use('/api/xh', xhRouter);                   // xHamster: search, categories, profiles, shorts, video streams
app.use('/api/ph', phRouter);                   // Pornhub (p-api): trending, random, categories, studios, pornstars, video streams      // our own visitor tracking, read on Admin → Analytics
app.use('/api/dropmms', dropmmsRouter);         // DropMMS: Desi MMS forum browser & multi-iframe topic resolver
app.use('/api/continue-watching', continueWatchingRouter); // cross-device Continue Watching + audio language memory
app.use('/api/site-settings', siteSettingsRouter); // admin-controlled site visibility toggles (e.g. Stories rail)
app.use('/api/hotstar-sports', hotstarSportsRouter); // Live Hotstar sports cover & mobile posters

async function fetchBCCI(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error(`BCCI status ${r.status}`);
  const text = await r.text();
  const jsonStr = text.replace(/^[a-zA-Z0-9_]+\s*\(/, '').replace(/\);?$/, '');
  return JSON.parse(jsonStr);
}

app.get('/api/bcci/match/:id/summary', async (req, res) => {
  try {
    const data = await fetchBCCI(`https://scores.bcci.tv/ipl/feeds/${req.params.id}-matchsummary.js`);
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/bcci/match/:id/squad', async (req, res) => {
  try {
    const data = await fetchBCCI(`https://scores.bcci.tv/ipl/feeds/${req.params.id}-squads.js`);
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// -------------------- Stream URL (Signed) --------------------
app.get("/api/stream-url", (req, res) => {
  try {
    const { path } = req.query;
    if (!path) return res.status(400).json({ success: false, error: "Neural link path is required" });
    const signedUrl = generateSignedUrl(path, 86400);
    res.json({ success: true, url: signedUrl });
  } catch (error) {
    console.error("Signing Engine Error:", error);
    res.status(500).json({ success: false, error: "Internal Secure Node Failure" });
  }
});

// -------------------- BMS route using Puppeteer --------------------
app.get("/api/bms", async (req, res) => {
  const { slug } = req.query;
  if (!slug) return res.status(400).json({ success: false, message: "No slug provided" });

  try {
    const { data, error } = await supabase
      .from("watch_html")
      .select("title")
      .eq("slug", slug)
      .single();

    if (error || !data) return res.status(404).json({ success: false, message: "Movie not found in DB" });

    const browser = await puppeteer.launch({
      headless: true,
      executablePath: findChromeExecutable() || undefined,   // same reason as the ICC harvester
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--single-process']
    });
    const page = await browser.newPage();
    await page.goto(`https://in.bookmyshow.com/bengaluru/movies?q=${encodeURIComponent(data.title)}`, { waitUntil: "networkidle2" });

    const movie = await page.evaluate(() => {
      const card = document.querySelector("a[data-testid='card']");
      if (!card) return null;
      return {
        title: card.querySelector("[data-testid='movie-name']")?.innerText || "N/A",
        language: card.querySelector("[data-testid='movie-language']")?.innerText || "N/A",
        releaseDate: card.querySelector("[data-testid='release-date']")?.innerText || "N/A",
        rating: card.querySelector("[data-testid='rating']")?.innerText || "N/A",
        poster: card.querySelector("img")?.src || null,
      };
    });

    await browser.close();
    if (!movie) return res.status(404).json({ success: false, message: "Movie not found on BMS" });
    res.json({ success: true, movie });

  } catch (err) {
    console.error("BMS Puppeteer error:", err);
    res.status(500).json({ success: false, error: "Server error" });
  }
});

// =====================================
// 🏏 IPL PROXY — scores.iplt20.com
// =====================================
const IPL_BASE = "https://scores.iplt20.com/ipl/feeds";
const IPL_LOGO_BASE = "https://scores.iplt20.com/ipl/teamlogos";
const IPL_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
  "Referer": "https://www.iplt20.com/",
  "Origin": "https://www.iplt20.com",
};

const FIRST_MATCH_ID = 2485;

const TEAM_CODE_MAP = {
  "Chennai Super Kings": "CSK",
  "Mumbai Indians": "MI",
  "Royal Challengers Bengaluru": "RCB",
  "Royal Challengers Bangalore": "RCB",
  "Kolkata Knight Riders": "KKR",
  "Delhi Capitals": "DC",
  "Punjab Kings": "PBKS",
  "Rajasthan Royals": "RR",
  "Sunrisers Hyderabad": "SRH",
  "Gujarat Titans": "GT",
  "Lucknow Super Giants": "LSG",
};

function toTeamCode(name = "") {
  return TEAM_CODE_MAP[name.trim()] || name.trim().toUpperCase().slice(0, 4);
}

function todayIST() {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 3600 * 1000);
  return ist.toISOString().split("T")[0];
}

function parseISTDateTime(dateStr = "", timeStr = "19:30") {
  try {
    const cleanDate = dateStr.replace(/^[A-Za-z]+,\s*/, "").trim();
    const d = new Date(`${cleanDate} ${timeStr} GMT+0530`);
    return isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

function toISTTimeStr(d) {
  if (!d) return "";
  return d.toLocaleTimeString("en-IN", {
    hour: "2-digit", minute: "2-digit",
    hour12: false, timeZone: "Asia/Kolkata",
  });
}

async function fetchIPL(filePath) {
  const url = `${IPL_BASE}/${filePath}`;
  const res = await fetch(url, { headers: IPL_HEADERS });
  if (!res.ok) throw new Error(`IPL API responded with ${res.status}`);
  let text = await res.text();
  text = text
    .trim()
    .replace(/^[a-zA-Z_][a-zA-Z0-9_]*\s*\(/, "")
    .replace(/\);?\s*$/, "")
    .replace(/^var\s+\w+\s*=\s*/, "")
    .replace(/;$/, "")
    .trim();
  return JSON.parse(text);
}

app.get("/api/match/:id/summary", async (req, res) => {
  try {
    const data = await fetchIPL(`${req.params.id}-matchsummary.js`);
    res.json({ ok: true, data });
  } catch (e) {
    console.error(`❌ IPL summary error [${req.params.id}]:`, e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/match/:id/innings/:num", async (req, res) => {
  try {
    const data = await fetchIPL(`${req.params.id}-Innings${req.params.num}.js`);
    res.json({ ok: true, data });
  } catch (e) {
    console.error(`❌ IPL innings error [${req.params.id}]:`, e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/match/:id", async (req, res) => {
  try {
    const summary = await fetchIPL(`${req.params.id}-matchsummary.js`);
    let ms = summary?.MatchSummary || {};
    if (Array.isArray(ms)) ms = ms[0] || {};
    const curInn = String(ms.CurrentInnings || "1");
    let innings = null;
    try { innings = await fetchIPL(`${req.params.id}-Innings${curInn}.js`); } catch (_) { }
    res.json({ ok: true, data: { summary, innings, currentInnings: curInn } });
  } catch (e) {
    console.error(`❌ IPL match error [${req.params.id}]:`, e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// =====================================
// 📅 IPL SCHEDULE
// =====================================
// IPL Season match-ID ranges (smMatchId in the scores feed)
// Confirmed by user: 2008 → 1000–1058, 2026 → 2417–2538
// For other years the S3 JSON feed (ipl-{year}-matches.json) is tried first.
const IPL_SEASON_CONFIG = {
  2008: { first: 1000, last: 1058 },
  2009: { first: 1059, last: 1122 },
  2010: { first: 1123, last: 1186 },
  2011: { first: 1187, last: 1250 },
  2012: { first: 1251, last: 1320 },
  2013: { first: 1321, last: 1390 },
  2014: { first: 1391, last: 1455 },
  2015: { first: 1456, last: 1515 },
  2016: { first: 1516, last: 1590 },
  2017: { first: 1591, last: 1655 },
  2018: { first: 1656, last: 1720 },
  2019: { first: 1721, last: 1790 },
  2020: { first: 1791, last: 1856 },
  2021: { first: 1857, last: 1930 },
  2022: { first: 1931, last: 2020 },
  2023: { first: 2021, last: 2110 },
  2024: { first: 2111, last: 2220 },
  2025: { first: 2221, last: 2416 },
  2026: { first: 2417, last: 2538 },
};
const IPL_2026_FIRST_SM_MATCH_ID = IPL_SEASON_CONFIG[2026].first;
const IPL_2026_LAST_SM_MATCH_ID = IPL_SEASON_CONFIG[2026].last;

app.get("/api/ipl/schedule", async (req, res) => {
  const targetDate = req.query.date || todayIST();
  try {
    const response = await fetch(IPL_SCHEDULE_URL, { headers: IPL_HEADERS });
    if (!response.ok) throw new Error(`Schedule feed: ${response.status}`);
    const raw = await response.json();
    const allMatches = raw?.Matchsummary || raw?.matches || [];
    if (!Array.isArray(allMatches) || allMatches.length === 0) throw new Error("Empty schedule feed");

    const now = new Date();
    const todayMatches = allMatches
      .filter((m) => {
        const d = parseISTDateTime(m.MatchDate || m.StartDate || "", m.MatchTime || m.StartTime || "19:30");
        if (!d) return false;
        const matchDateIST = new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().split("T")[0];
        return matchDateIST === targetDate;
      })
      .sort((a, b) => {
        const ta = parseISTDateTime(a.MatchDate || "", a.MatchTime || "");
        const tb = parseISTDateTime(b.MatchDate || "", b.MatchTime || "");
        return (ta?.getTime() || 0) - (tb?.getTime() || 0);
      })
      .map((m) => {
        const matchNum = parseInt(m.MatchNumber || m.MatchNo || m.MatchOrder || "1", 10);
        const matchId = FIRST_MATCH_ID + (matchNum - 1);
        const team1Code = toTeamCode(m.HomeTeam || m.Team1 || "");
        const team2Code = toTeamCode(m.AwayTeam || m.Team2 || "");
        const startTime = parseISTDateTime(m.MatchDate || m.StartDate || "", m.MatchTime || m.StartTime || "19:30");
        let status = "upcoming";
        const isDone = String(m.IsMatchComplete) === "1" || String(m.MatchStatus) === "2" || String(m.MatchStatus) === "complete";
        if (isDone) status = "completed";
        else if (startTime && now >= startTime) status = "live";
        return {
          matchId, matchNum,
          team1: team1Code, team2: team2Code,
          team1Logo: `${IPL_LOGO_BASE}/${team1Code}.png`,
          team2Logo: `${IPL_LOGO_BASE}/${team2Code}.png`,
          time: startTime ? toISTTimeStr(startTime) : (m.MatchTime || "19:30"),
          venue: m.VenueName || m.Venue || m.GroundName || "",
          status,
          score1: m.HomeScore || m.Team1Score || "",
          score2: m.AwayScore || m.Team2Score || "",
          result: m.MatchResult || m.WinningTeam || "",
        };
      });

    console.log(`📅 IPL Schedule for ${targetDate}: ${todayMatches.length} match(es)`);
    return res.json({ ok: true, data: todayMatches, date: targetDate });
  } catch (err) {
    console.error("❌ IPL Schedule error:", err.message);
    const seasonStart = new Date("2025-03-22T00:00:00+05:30");
    const target = new Date(`${targetDate}T00:00:00+05:30`);
    const dayOffset = Math.max(0, Math.floor((target - seasonStart) / 86400000));
    const fallbackId = FIRST_MATCH_ID + dayOffset;
    return res.json({
      ok: true,
      data: [{ matchId: fallbackId, matchNum: dayOffset + 1, team1: "TBD", team2: "TBD", team1Logo: "", team2Logo: "", time: "19:30", venue: "", status: "upcoming", score1: "", score2: "", result: "" }],
      date: targetDate, fallback: true, error: err.message,
    });
  }
});

// =====================================
// 📅 IPL 2026 — ALL MATCHES
// Strategy: try MatchSchedule.js → Matchsummary.js →
//           parallel individual {id}-matchsummary.js (always works)
// =====================================

// Helper: parse a raw Matchsummary array into the shape the frontend needs
function _parseIplMatchRow(m) {
  const now = new Date();
  const smMatchId = m.MatchID;
  // RowNo and MatchRow both exist in some feeds
  const matchNum = parseInt(m.RowNo || m.MatchRow || "0", 10);
  // Cast broadly — individual files use "Post", schedule uses "2", flags use "1"
  const isDone = m.MatchStatus === "Post" ||
    String(m.MatchStatus) === "2" ||
    String(m.MatchStatus) === "3" ||
    String(m.IsMatchComplete) === "1" ||
    m.MatchStatus === "complete" ||
    // If result/winner text is set the match is obviously over
    !!(m.Comments || m.Commentss || m.WinningTeamID) ||
    // CurrentInnings "2" and 2FallScore set means innings 2 is done
    (String(m.CurrentInnings) === "2" && !!m["2FallScore"] && !!m["2FallWickets"]);
  const startTime = parseISTDateTime(
    m.MatchDateNew || m.MatchDate || "",
    m.MatchTime || "19:30"
  );
  const isLive = !isDone && !!startTime && now >= startTime;
  return {
    matchNum, smMatchId,
    team1: toTeamCode(m.HomeTeamName || m.Team1 || ""),
    team2: toTeamCode(m.AwayTeamName || m.Team2 || ""),
    team1Logo: m.MatchHomeTeamLogo || m.HomeTeamLogo || `${IPL_LOGO_BASE}/${toTeamCode(m.HomeTeamName || m.Team1 || "?")}.png`,
    team2Logo: m.MatchAwayTeamLogo || m.AwayTeamLogo || `${IPL_LOGO_BASE}/${toTeamCode(m.AwayTeamName || m.Team2 || "?")}.png`,
    matchDate: m.MatchDateNew || m.MatchDate || "",
    time: startTime ? toISTTimeStr(startTime) : (m.MatchTime || "19:30"),
    venue: m.GroundName || m.city || "",
    score1: m["1FallScore"] ? `${m["1FallScore"]}/${m["1FallWickets"]} (${m["1FallOvers"]} ov)` : m.FirstBattingSummary || m["1Summary"] || "",
    score2: m["2FallScore"] ? `${m["2FallScore"]}/${m["2FallWickets"]} (${m["2FallOvers"]} ov)` : m.SecondBattingSummary || m["2Summary"] || "",
    result: m.Comments || m.Commentss || "",
    matchLabel: String(m.MatchOrder || ""),
    status: isDone ? "completed" : isLive ? "live" : "upcoming",
  };
}



// ── Generic: /api/ipl/:year/all-matches ──────────────────────────────────────
if (!app._iplSeasonCache) app._iplSeasonCache = {};

app.get("/api/ipl/:year/all-matches", async (req, res) => {
  const year = parseInt(req.params.year, 10);
  if (!IPL_SEASON_CONFIG[year]) {
    return res.status(404).json({ ok: false, error: `IPL ${year} not supported` });
  }
  const cacheKey = `ipl_season_${year}`;
  const cached = app._iplSeasonCache[cacheKey];
  if (cached && Date.now() - cached.ts < 600000) return res.json(cached.data);

  const yearStr = String(year);

  // Helper: filter + verify a match belongs to this season
  const matchBelongsToYear = (m) => {
    if (!m || !m.MatchID) return false;
    const cn = (m.CompetitionName || "").toLowerCase();
    // Must mention the year, OR have no competition name (let it through)
    if (cn && !cn.includes(yearStr.slice(-2)) && !cn.includes(yearStr)) return false;
    return true;
  };

  // ── Strategy 1: S3 JSON feed (ipl-{year}-matches.json)
  const s3Url = `https://ipl-stats-sports-mechanic.s3.ap-south-1.amazonaws.com/ipl/feeds/ipl-${year}-matches.json`;
  try {
    const r = await fetch(s3Url, { headers: IPL_HEADERS, signal: AbortSignal.timeout(8000) });
    if (r.ok) {
      const raw = await r.json();
      const arr = raw?.Matchsummary || raw?.MatchSummary || raw?.matches || [];
      if (Array.isArray(arr) && arr.length) {
        const matches = arr.map(_parseIplMatchRow).filter(m => m.matchNum > 0);
        const payload = { ok: true, matches, source: `s3:${year}` };
        app._iplSeasonCache[cacheKey] = { data: payload, ts: Date.now() };
        console.log(`✅ IPL ${year} (S3 JSON): ${matches.length} matches`);
        return res.json(payload);
      }
    }
  } catch (_) { }

  // ── Strategy 2: MatchSchedule.js / Matchsummary.js JSONP (current-season feeds)
  for (const file of ["MatchSchedule.js", "Matchsummary.js"]) {
    try {
      const raw = await fetchIPL(file);
      const arr = raw?.Matchsummary || raw?.MatchSummary || raw?.matchsummary || [];
      if (Array.isArray(arr) && arr.length) {
        const matches = arr
          .filter(m => matchBelongsToYear(m))
          .map(_parseIplMatchRow)
          .filter(m => m.matchNum > 0);
        if (matches.length) {
          const payload = { ok: true, matches, source: file };
          app._iplSeasonCache[cacheKey] = { data: payload, ts: Date.now() };
          console.log(`✅ IPL ${year} (${file}): ${matches.length} matches`);
          return res.json(payload);
        }
      }
    } catch (_) { }
  }

  // ── Strategy 3: Parallel individual match ID scan using known ranges
  const cfg = IPL_SEASON_CONFIG[year];
  console.log(`⚠️  IPL ${year}: falling back to individual scan (${cfg.first}–${cfg.last})`);
  try {
    const ids = Array.from({ length: cfg.last - cfg.first + 1 }, (_, i) => cfg.first + i);
    const results = await Promise.allSettled(ids.map(id => fetchIPL(`${id}-matchsummary.js`)));
    const matches = [];
    results.forEach(r => {
      if (r.status !== "fulfilled") return;
      const ms = r.value?.MatchSummary || r.value?.Matchsummary;
      const m = Array.isArray(ms) ? ms[0] : ms;
      if (!m || !m.MatchID) return;
      // For confirmed ranges (2008, 2026) all IDs should be IPL; for others trust CompetitionName
      if (year !== 2008 && year !== 2026 && !matchBelongsToYear(m)) return;
      matches.push(_parseIplMatchRow(m));
    });
    matches.sort((a, b) => a.matchNum - b.matchNum);
    const payload = { ok: true, matches, source: "individual" };
    app._iplSeasonCache[cacheKey] = { data: payload, ts: Date.now() };
    console.log(`✅ IPL ${year} (individual): ${matches.length} matches`);
    return res.json(payload);
  } catch (err) {
    console.error(`❌ IPL ${year} error:`, err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// =====================================
// 🎬 IPL 2026 — MATCH HIGHLIGHT VIDEOS
// Real API: https://apiipl.iplt20.com/api/v1/pages/getcontentbymatchid
// Returns: thumbnail_image, mediaId, short_code, titleUrlSegment
// =====================================
const BC_ACCOUNT_ID = "3588749423001";
// Real policy key, read from the account's own Brightcove player bundle
// (players.brightcove.net/<account>/default_default/index.min.js). The previous
// value was a placeholder: every Playback API call came back 401
// INVALID_POLICY_KEY, so /api/ipl/stream always fell through to "Stream not found".
const BC_POLICY_KEY = "BCpkADawqM1HAZVeYx6iS1Oqr12hCyvC8IGQSuDaTfRbJK_pYnfZoexbte9KOmx0moKY-9kcDMp-YPmJaBTdmZi_SYqnWJs-qANYeAOvpjncLe86hNPaG5XEdSCTTFk-ktvWxZhbK4Yel9UX";
const BC_PLAYBACK_BASE = `https://edge.api.brightcove.com/playback/v1/accounts/${BC_ACCOUNT_ID}`;
const IPL_API_BASE = "https://apiipl.iplt20.com/api/v1/pages";

function smMatchIdToMatchNum(smMatchId) {
  return parseInt(smMatchId, 10) - IPL_2026_FIRST_SM_MATCH_ID + 1;
}

app.get("/api/ipl/highlight-videos", async (req, res) => {
  const smMatchId = req.query.smMatchId;
  if (!smMatchId) return res.status(400).json({ ok: false, error: "smMatchId required" });

  try {
    const url = `${IPL_API_BASE}/getcontentbymatchid?smMatchId=${smMatchId}&type=video`;
    const r = await fetch(url, {
      headers: {
        "User-Agent": IPL_HEADERS["User-Agent"],
        "Referer": "https://www.iplt20.com/",
        "Origin": "https://www.iplt20.com",
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`apiipl responded ${r.status}`);
    const json = await r.json();
    const raw = json?.data || [];
    if (!Array.isArray(raw) || !raw.length) return res.json({ ok: true, videos: [] });

    const videos = raw.map(v => ({
      id: String(v.id || v.ID || ""),
      title: v.title || "Untitled",
      thumbnail: v.thumbnail_image || v.imageBackup || v.imageUrl || null,
      duration: v.duration || 0,
      views: v.views_count || v.views || 0,
      mediaId: String(v.mediaId || ""),          // Brightcove video ID → direct stream
      shortCode: v.short_code || null,             // fallback ref: lookup
      titleUrlSegment: v.titleUrlSegment || null,
    }));

    return res.json({ ok: true, videos, source: "apiipl" });
  } catch (err) {
    console.error("❌ IPL highlight-videos:", err.message);
    return res.json({ ok: true, videos: [] });
  }
});

// =====================================
// ▶ IPL VIDEO STREAM — direct Brightcove lookup by mediaId
// Bypasses page scraping. Used by the IPL highlights row on click.
// GET /api/ipl/stream?mediaId=6396950799112&shortCode=kg8RgG9N
// =====================================
// Brightcove lists each manifest under both http and https. The player runs on
// an https page, so picking the http one gets blocked as mixed content.
function pickBrightcoveM3u8(sources = []) {
  const srcs = sources.map(s => s?.src).filter(Boolean);
  const masters = srcs.filter(s => s.includes("master.m3u8") && !s.includes("rendition"));
  const renditions = srcs.filter(s => s.includes("rendition.m3u8"));
  for (const group of [masters, renditions]) {
    if (!group.length) continue;
    return group.find(s => s.startsWith("https://")) || group[0];
  }
  return null;
}

app.get("/api/ipl/stream", async (req, res) => {
  const { mediaId, shortCode } = req.query;
  if (!mediaId && !shortCode) return res.status(400).json({ ok: false, error: "mediaId or shortCode required" });

  // Try mediaId first (fastest — direct Brightcove lookup, no page fetch)
  if (mediaId) {
    try {
      const url = `${BC_PLAYBACK_BASE}/videos/${mediaId}`;
      const r = await fetch(url, {
        headers: { "Accept": `application/json;pk=${BC_POLICY_KEY}` },
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) {
        const data = await r.json();
        const m3u8 = pickBrightcoveM3u8(data.sources);
        if (m3u8) return res.json({ ok: true, url: m3u8, source: "bc:mediaId" });
      }
    } catch (_) { }
  }

  // Fall back to ref:{shortCode}
  if (shortCode) {
    try {
      const url = `${BC_PLAYBACK_BASE}/videos/ref:${shortCode}`;
      const r = await fetch(url, {
        headers: { "Accept": `application/json;pk=${BC_POLICY_KEY}` },
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) {
        const data = await r.json();
        const m3u8 = pickBrightcoveM3u8(data.sources);
        if (m3u8) return res.json({ ok: true, url: m3u8, source: "bc:shortCode" });
      }
    } catch (_) { }
  }

  return res.status(502).json({ ok: false, error: "Stream not found" });
});

// =====================================
// 📊 IPL POINTS TABLE
// =====================================
const POINTS_TABLE_URL =
  "https://ipl-stats-sports-mechanic.s3.ap-south-1.amazonaws.com/ipl/feeds/stats/284-groupstandings.js";

app.get("/api/ipl/points-table", async (req, res) => {
  try {
    const response = await fetch(POINTS_TABLE_URL, { headers: IPL_HEADERS });
    if (!response.ok) throw new Error(`Points table feed responded with ${response.status}`);
    let text = await response.text();
    const cleanedJson = text.trim().replace(/^[a-zA-Z_][a-zA-Z0-9_]*\s*\(/, "").replace(/\);?\s*$/, "").replace(/^var\s+\w+\s*=\s*/, "").trim();
    const data = JSON.parse(cleanedJson);
    res.json({ ok: true, data: data.points || [] });
  } catch (e) {
    console.error(`❌ IPL Points Table Error:`, e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// =====================================
// 📊 IPL TOP RUN SCORERS
// =====================================
const TOP_RUNS_URL =
  "https://ipl-stats-sports-mechanic.s3.ap-south-1.amazonaws.com/ipl/feeds/stats/284-toprunsscorers.js";

app.get("/api/ipl/top-run-scorers", async (req, res) => {
  try {
    const response = await fetch(`${TOP_RUNS_URL}?callback=ontoprunsscorers&_=${Date.now()}`, { headers: IPL_HEADERS });
    if (!response.ok) throw new Error(`Top run scorers feed responded with ${response.status}`);
    let text = await response.text();
    const cleanedJson = text.trim().replace(/^[a-zA-Z_][a-zA-Z0-9_]*\s*\(/, "").replace(/\);?\s*$/, "").replace(/^var\s+\w+\s*=\s*/, "").trim();
    const data = JSON.parse(cleanedJson);
    const scorers = (data.toprunsscorers || []).slice(0, 10).map((p) => ({
      name: p.StrikerName || "", team: p.TeamCode || "", matches: p.Matches || 0,
      innings: p.Innings || 0, runs: p.TotalRuns || 0, balls: p.Balls || 0,
      fours: p.Fours || 0, sixes: p.Sixes || 0, strikeRate: p.StrikeRate || "0",
      average: p.BattingAverage || "0", highScore: p.HighestScore || "0",
      fifties: p.FiftyPlusRuns || 0, hundreds: p.Centuries || 0,
    }));
    res.json({ ok: true, data: scorers });
  } catch (e) {
    console.error("❌ IPL Top Run Scorers Error:", e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// =====================================
// 📊 IPL MOST WICKETS
// =====================================
const MOST_WICKETS_URL =
  "https://ipl-stats-sports-mechanic.s3.ap-south-1.amazonaws.com/ipl/feeds/stats/284-mostwickets.js";

app.get("/api/ipl/most-wickets", async (req, res) => {
  try {
    const response = await fetch(`${MOST_WICKETS_URL}?callback=onmostwickets&_=${Date.now()}`, { headers: IPL_HEADERS });
    if (!response.ok) throw new Error(`Most wickets feed responded with ${response.status}`);
    let text = await response.text();
    const cleanedJson = text.trim().replace(/^[a-zA-Z_][a-zA-Z0-9_]*\s*\(/, "").replace(/\);?\s*$/, "").replace(/^var\s+\w+\s*=\s*/, "").trim();
    const data = JSON.parse(cleanedJson);
    const bowlers = (data.mostwickets || []).slice(0, 10).map((p) => ({
      name: p.BowlerName || "", team: p.TeamCode || "", matches: p.Matches || 0,
      innings: p.Innings || 0, wickets: p.Wickets || 0, overs: p.OversBowled || 0,
      runs: p.TotalRunsConceded || 0, economy: p.EconomyRate || "0",
      average: p.BowlingAverage || "0", strikeRate: p.BowlingSR || "0",
      bestInnings: p.BBIW || "-", fiveWickets: p.FiveWickets || 0,
    }));
    res.json({ ok: true, data: bowlers });
  } catch (e) {
    console.error("❌ IPL Most Wickets Error:", e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// =====================================
// 🏏 FULL MATCH CENTER
// =====================================
app.get("/api/match/:id/full", async (req, res) => {
  try {
    const matchId = req.params.id;
    const summaryData = await fetchIPL(`${matchId}-matchsummary.js`);
    let ms = summaryData?.MatchSummary || {};
    if (Array.isArray(ms)) ms = ms[0] || {};
    const curInnNum = String(ms.CurrentInnings || "1");
    const inningsData = await fetchIPL(`${matchId}-Innings${curInnNum}.js`);
    const inn = inningsData?.[`Innings${curInnNum}`] || {};

    const battingCard = (inn.BattingCard || []).map(player => ({
      name: player.PlayerName.trim(), outDesc: player.OutDesc,
      runs: player.Runs, balls: player.Balls, fours: player.Fours,
      sixes: player.Sixes, sr: player.StrikeRate, isBatting: player.OutDesc === "not out"
    }));
    const bowlingCard = (inn.BowlingCard || []).map(bowler => ({
      name: bowler.PlayerName, overs: bowler.Overs, maidens: bowler.Maidens,
      runs: bowler.Runs, wickets: bowler.Wickets, economy: bowler.Economy
    }));
    const ballByBall = (inn.OverHistory || []).slice(0, 12).map(ball => ({
      over: ball.BallName, striker: ball.BatsManName, bowler: ball.BowlerName,
      runs: ball.Runs, event: ball.NewCommentry,
      isWicket: ball.IsWicket === "1", isBoundary: ball.IsFour === "1" || ball.IsSix === "1"
    }));

    res.json({
      ok: true, matchName: ms.MatchName,
      status: ms.IsMatchEnd === 1 ? "Completed" : "Live",
      score: ms[`${curInnNum}Summary`],
      data: { batting: battingCard, bowling: bowlingCard, commentary: ballByBall, recentBalls: inn.BallsInCurrentOver || [] }
    });
  } catch (e) {
    console.error(`❌ IPL Full Match Center error [${req.params.id}]:`, e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// =====================================
// 🏏 WT20 PROXY ROUTES
// =====================================
const WT20_CLIENT_ID = "tPZJbRgIub3Vua93/DWtyQ==";
const WT20_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Referer": "https://www.icc-cricket.com/",
  "Origin": "https://www.icc-cricket.com",
  "Accept-Language": "en-US,en;q=0.9",
};

app.get("/api/wt20/scorecard", async (req, res) => {
  const { game_id } = req.query;
  if (!game_id) return res.status(400).json({ ok: false, error: "game_id is required" });
  try {
    const params = new URLSearchParams({ client_id: WT20_CLIENT_ID, feed_format: "json", game_id, lang: "en" });
    const url = `https://assets-icc.sportz.io/cricket/v1/game/scorecard?${params}`;
    const response = await fetch(url, { headers: WT20_HEADERS });
    const text = await response.text();
    if (!response.ok) return res.status(502).json({ ok: false, error: `Upstream ${response.status}` });
    res.json(JSON.parse(text));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/wt20/schedule", async (req, res) => {
  const { series_ids = "12672", game_count = "10", is_live = "true", is_recent = "true", is_upcoming = "true" } = req.query;
  try {
    const params = new URLSearchParams({ client_id: WT20_CLIENT_ID, feed_format: "json", game_count, is_deleted: "false", is_live, is_recent, is_upcoming, lang: "en", league_ids: "1,9,10,35", pagination: "false", series_ids, timezone: "0530" });
    const url = `https://assets-icc.sportz.io/cricket/v1/schedule?${params}`;
    const response = await fetch(url, { headers: WT20_HEADERS });
    const text = await response.text();
    if (!response.ok) return res.status(502).json({ ok: false, error: `Upstream ${response.status}` });
    res.json(JSON.parse(text));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get("/api/wt20/commentary", async (req, res) => {
  const { game_id, inning = "1", page_number = "1", page_size = "20" } = req.query;
  if (!game_id) return res.status(400).json({ ok: false, error: "game_id is required" });
  try {
    const params = new URLSearchParams({ client_id: WT20_CLIENT_ID, feed_format: "json", game_id, inning, key_event: "true", lang: "en", page_number, page_size });
    const url = `https://assets-icc.sportz.io/cricket/v1/game/commentary?${params}`;
    const response = await fetch(url, { headers: WT20_HEADERS });
    const text = await response.text();
    if (!response.ok) return res.status(502).json({ ok: false, error: `Upstream ${response.status}` });
    res.json(JSON.parse(text));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// =====================================
// 🇮🇳 BCCI PROXY ROUTES
// =====================================
// ─────────────────────────────────────────────────────────────────────
// 🔐 R2 signed playback — mints a 24h token for our own HLS on the Worker.
// Matches worker.js HMAC: sig = HMAC-SHA256(SIGNING_SECRET, "movies/<slug>:<exp>").
// Store the permanent path (movies/<slug>/master.m3u8) in Supabase; the site
// calls this on Play to get a fresh, expiring URL — never store the signed URL.
//   GET /api/movie-stream?path=movies/<slug>/master.m3u8[&hours=24]
// ─────────────────────────────────────────────────────────────────────
app.get("/api/movie-stream", (req, res) => {
  let p = String(req.query.path || "").trim().replace(/^\/+/, "");
  const hours = Math.min(Math.max(parseInt(req.query.hours) || 24, 1), 168);
  const base = (process.env.R2_WORKER_BASE || "").replace(/\/$/, "");
  const secret = process.env.SIGNING_SECRET || "";
  if (!base || !secret) return res.status(500).json({ success: false, error: "streaming not configured" });
  // accept a bare slug, a full path, or a full URL — normalise to movies/<slug>/master.m3u8
  if (/^https?:\/\//i.test(p)) { try { p = new URL(p).pathname.replace(/^\/+/, ""); } catch { } }
  if (!p.includes("/")) p = `movies/${p}/master.m3u8`;
  else if (!p.endsWith(".m3u8")) p = `${p.replace(/\/+$/, "")}/master.m3u8`;
  // "b2/movies/<slug>/..." routes to Backblaze on the Worker, but the token is
  // scoped to movies/<slug> on BOTH backends — so sign without the b2/ prefix
  // while keeping it in the URL.
  const routed = p.startsWith("b2/");
  const objPath = routed ? p.slice(3) : p;
  const prefix = objPath.split("/").slice(0, 2).join("/"); // movies/<slug>
  const exp = Math.floor(Date.now() / 1000) + hours * 3600;
  const sig = crypto.createHmac("sha256", secret).update(`${prefix}:${exp}`).digest("hex");
  const url = `${base.startsWith("http") ? base : "https://" + base}/${p}?t=${exp}.${sig}`;
  res.json({ success: true, url, expiresAt: exp * 1000 });
});

// ─────────────────────────────────────────────────────────────────────
// 🏠 OWN STREAM — "do we host this TMDB title ourselves?"
//
// The player's TMDB tab goes out to a third party for a manifest. For the 133
// titles we host there is no reason to: our own copy is on our own CDN, it is
// the quality we uploaded, and it does not stop working when somebody else
// changes their mind. This answers by TMDB id so the player can ask before it
// asks anyone else, and falls silent (success:false) when we have nothing —
// the caller then carries on exactly as it did.
//
//   GET /api/own-stream?tmdbId=550[&type=tv&season=1&episode=3]
// ─────────────────────────────────────────────────────────────────────
function signOwnPath(p, hours = 24) {
  const base = (process.env.R2_WORKER_BASE || "").replace(/\/$/, "");
  const secret = process.env.SIGNING_SECRET || "";
  if (!base || !secret) return null;
  let path = String(p || "").trim().replace(/^\/+/, "");
  if (!path) return null;

  /* Ours, or nothing. Plenty of uploaded rows carry a direct_url pointing at
     somebody else's host — net51.cc and the like — and handing one of those
     back here would be the opposite of the point: the caller asked whether WE
     have the stream. A foreign URL is not an answer, it is the fallback the
     caller already has. */
  if (/^https?:\/\//i.test(path)) {
    let host = "";
    try { host = new URL(path).hostname.toLowerCase(); } catch { return null; }
    const base = (process.env.R2_WORKER_BASE || "").replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
    const ours = host === base || /(^|\.)1anchormovies\.(buzz|live)$/.test(host) || /\.r2\.dev$/.test(host);
    return ours ? path : null;
  }
  if (!path.includes("/")) path = `movies/${path}/master.m3u8`;
  else if (!path.endsWith(".m3u8")) path = `${path.replace(/\/+$/, "")}/master.m3u8`;
  const objPath = path.startsWith("b2/") ? path.slice(3) : path;
  const prefix = objPath.split("/").slice(0, 2).join("/");
  const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(hours, 1), 168) * 3600;
  const sig = crypto.createHmac("sha256", secret).update(`${prefix}:${exp}`).digest("hex");
  return `${base.startsWith("http") ? base : "https://" + base}/${path}?t=${exp}.${sig}`;
}

app.get("/api/own-stream", async (req, res) => {
  const tmdbId = String(req.query.tmdbId || "").trim();
  if (!tmdbId) return res.status(400).json({ success: false, error: "tmdbId required" });
  const wantSeason = parseInt(req.query.season, 10) || 1;
  const wantEpisode = parseInt(req.query.episode, 10) || 1;

  try {
    const { data } = await supabase
      .from("watch_html")
      .select("slug,title,poster,content_type,hls_url,video_url,episodes")
      .eq("tmdb_id", tmdbId)
      .limit(1);
    const row = data?.[0];
    if (!row) return res.json({ success: false, reason: "not in our library" });

    const eps = Array.isArray(row.episodes) ? row.episodes : [];

    /* An uploaded episode often carries a season and a label ("EP06") but no
       episode number, so position inside its season is the fallback — the same
       rule the watch page uses, kept in step with it deliberately. */
    if (eps.length) {
      const pos = {};
      const numbered = eps.map((e) => {
        const season = String(e.season || 1);
        pos[season] = (pos[season] || 0) + 1;
        const label = String(e.title || "").match(/(?:^|[^0-9])e(?:p|pisode)?\s*[-. ]?(\d{1,3})(?!\d)/i);
        const n = Number(e.episodeNumberInSeason ?? e.episode) || (label ? Number(label[1]) : 0) || pos[season];
        return { e, season, n };
      });
      const hit = numbered.find((x) => x.season === String(wantSeason) && x.n === wantEpisode);
      const link = hit && (hit.e.direct_url || hit.e.hls_url);
      if (link) {
        const url = signOwnPath(link);
        if (url) return res.json({
          success: true, url, kind: "episode", slug: row.slug,
          title: row.title, poster: row.poster || null,
          season: wantSeason, episode: wantEpisode,
        });
      }
      return res.json({ success: false, reason: "episode not uploaded" });
    }

    const link = row.hls_url || row.video_url;
    if (!link) return res.json({ success: false, reason: "no stream of our own" });
    const url = signOwnPath(link);
    if (!url) return res.json({ success: false, reason: "streaming not configured" });
    res.json({ success: true, url, kind: "movie", slug: row.slug, title: row.title, poster: row.poster || null });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ─────────────────────────────────────────────────────────────────────
// ⬇️  DOWNLOAD LINK — a fresh Cloudflare-signed URL for a stored file.
//   GET /api/download-link?path=downloads/<slug>/<file.mkv>[&hours=24]
//
// Same token the worker already validates for streaming — HMAC over the first
// two path segments plus an expiry — but for a whole file rather than a
// playlist. Minted per request so the page always hands out a live link, and
// the bytes come off Cloudflare rather than through us.
// ─────────────────────────────────────────────────────────────────────
app.get("/api/download-link", (req, res) => {
  let p = String(req.query.path || "").trim().replace(/^\/+/, "");
  const hours = Math.min(Math.max(parseInt(req.query.hours) || 24, 1), 168);
  const base = (process.env.R2_WORKER_BASE || "").replace(/\/$/, "");
  const secret = process.env.SIGNING_SECRET || "";
  if (!base || !secret) return res.status(500).json({ success: false, error: "downloads not configured" });

  // A full URL is accepted too, so a stored link can be re-signed as it stands.
  if (/^https?:\/\//i.test(p)) { try { p = new URL(p).pathname.replace(/^\/+/, ""); } catch { } }
  if (!p || p.includes("..") || !p.includes("/")) {
    return res.status(400).json({ success: false, error: "path must look like <prefix>/<slug>/<file>" });
  }

  const routed = p.startsWith("b2/");
  const objPath = routed ? p.slice(3) : p;
  const prefix = objPath.split("/").slice(0, 2).join("/");
  const exp = Math.floor(Date.now() / 1000) + hours * 3600;
  const sig = crypto.createHmac("sha256", secret).update(`${prefix}:${exp}`).digest("hex");
  const url = `${base.startsWith("http") ? base : "https://" + base}/${p.split("/").map(encodeURIComponent).join("/")}?t=${exp}.${sig}`;
  res.json({ success: true, url, expiresAt: exp * 1000 });
});

const BCCI_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36",
  "Accept": "application/json, text/plain, */*",
  "Referer": "https://www.bcci.tv/",
  "Origin": "https://www.bcci.tv",
};

// ─────────────────────────────────────────────────────────────────────
// 🎬 BCCI HIGHLIGHTS LISTING — the full men's-international highlights feed
// (bcci.tv/international/men/videos/highlights). This is the SAME endpoint the
// site's own "Load More" button hits (found in /js/video.js):
//   GET /videoslist?slug=highlights&page=N&platform=international&type=men
//     → { status, total_results, entries_per_page:20, videoData:<HTML cards> }
// Each card is a plain .mp4 (data-video-url) — no player scrape needed. We parse
// the cards, persist them to Supabase, and serve ONE page per Load More click so
// the frontend can keep loading until the last page (page === totalPages).
//
// Supabase table `bcci_highlights`:
//   id text primary key, title text, image text, video_url text, share text,
//   date text, duration text, views text, sort int,
//   created_at timestamptz default now()
// ─────────────────────────────────────────────────────────────────────
/* BCCI rebuilt bcci.tv. The old feed this parser was written for —
   /videoslist?slug=highlights&page=N, which answered JSON with a blob of card
   HTML — now 404s, and the per-match endpoint (api.bcci.tv
   /pages/getcontentbymatchid) answers 503 with an HTML error page. Both had
   been dead long enough that no highlight had rendered on the site in a while;
   the 503's "<HTML>" body was also what crashed this process on an unguarded
   r.json().

   The new site is Next.js over Contentful, with video hosted by StayLive. It
   server-renders its video cards, so they can still be read without a browser:

     <a href="/videos/{slug}" data-analytics-element-text="{title}" ...>
       <img src="https://video-images-cdn.staylive.tv/{id}/thumbnail.jpg?...">

   ?page=N is ignored by the new site — it loads more over the wire as you
   scroll — so one request returns the whole server-rendered set and this
   paginates over that locally, keeping the route's existing contract. */
const BCCI_HL_URL = "https://www.bcci.tv/videos?tags=men";
const BCCI_HL_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

function bcciParseHighlightCards(html) {
  const out = [];
  if (!html) return out;
  const seen = new Set();

  /* Anchored on the href and scanning forward, rather than matching the whole
     <a>...</a>: the closing tag sits about 3,000 characters past the opening
     one in this markup, so a tidier "match the element" regex silently found
     nothing at all. */
  const re = /href="(\/videos\/[a-z0-9][a-z0-9-]{8,})"/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const href = m[1];
    if (seen.has(href)) continue;

    const win = html.slice(m.index, m.index + 4000);
    const img = win.match(/src="(https:\/\/video-images-cdn\.staylive\.tv\/([a-z0-9]+)\/thumbnail\.jpg[^"]*)"/i);
    if (!img) continue;                      // a text link in a nav, not a card

    const t = win.match(/data-analytics-element-text="([^"]*)"/i) || win.match(/alt="([^"]*)"/i);
    const title = decodeEntities(t?.[1] || "").trim();
    if (!title) continue;

    seen.add(href);
    out.push({
      id: img[2],                                    // StayLive asset id
      title,
      image: img[1].split("?")[0],       // drop the resize query
      // The page, not a media file: playback is resolved on click through the
      // stream extractor, the same way the hero opens a highlight.
      video_url: `https://www.bcci.tv${href}`,
      share: `https://www.bcci.tv${href}`,
      slug: href.replace("/videos/", ""),
      date: "",
      duration: "",
      views: "",
    });
  }
  return out;
}

function decodeEntities(str) {
  return String(str)
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#(\d+);/g, (_, d) => String.fromCharCode(d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&apos;|&#39;/g, "'").replace(/&nbsp;/g, " ");
}

/* Match highlights only.

   bcci.tv offers ?category=highlights, but the filter is applied in the
   browser: the server renders the same "latest videos" set whatever the query
   says, and the RSC payload for the filtered route carries the identical 16
   ids. So the category cannot be asked for over HTTP — it has to be recognised
   from what comes back.

   Their highlight clips are titled to a house style that says so outright:
   "IND vs AFG 2026, 3rd ODI: Match Highlights". Interviews, press conferences
   and dressing-room clips never are. Matching on that keeps the row to actual
   match highlights and drops the rest. */
const looksLikeHighlight = (title) => /\bhighlights?\b/i.test(String(title || ""));

let _bcciHlCache = { ts: 0, items: [] };
async function bcciFetchAllHighlights() {
  if (Date.now() - _bcciHlCache.ts < 5 * 60 * 1000 && _bcciHlCache.items.length) {
    return _bcciHlCache.items;
  }
  const r = await withTimeout(fetch(BCCI_HL_URL, {
    headers: { "User-Agent": BCCI_HL_UA, Accept: "text/html" },
    redirect: "follow",
  }), 15000);
  if (!r.ok) return _bcciHlCache.items;          // keep whatever we last had
  const items = bcciParseHighlightCards(await r.text()).filter(v => looksLikeHighlight(v.title));
  _bcciHlCache = { ts: Date.now(), items };
  return items;
}

async function bcciUpsertHighlights(items, baseSort) {
  if (!items || !items.length) return;
  try {
    await supabase.from("bcci_highlights").upsert(
      items.map((v, i) => ({
        id: v.id, title: v.title, image: v.image, video_url: v.video_url,
        share: v.share, date: v.date, duration: v.duration, views: v.views,
        sort: baseSort + i,
      })),
      { onConflict: "id", ignoreDuplicates: false }
    );
  } catch (e) { console.warn("[bcci] highlights upsert failed (create table?):", e.message); }
}

/* One Load More click = one page. bcci.tv now returns its whole server-rendered
   list in a single response, so this fetches that once (cached) and slices it,
   rather than asking upstream per page. Supabase keeps a copy so the row still
   fills if bcci.tv is unreachable — which, on this integration's history, is
   worth assuming will happen again. */
app.get("/api/bcci/highlights", async (req, res) => {
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const PER = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 50);
  const from = (page - 1) * PER;

  /* Top up the stored catalogue with anything new BCCI has published, then
     serve the catalogue. Failing to reach bcci.tv is not an error here — it
     only means no new clips this time. */
  if (page === 1) {
    try {
      const fresh = await bcciFetchAllHighlights();
      // Negative sort puts new clips ahead of the existing rows, which run 0..n.
      if (fresh.length) await bcciUpsertHighlights(fresh, -1000);
    } catch (e) {
      console.warn("[bcci] highlights refresh skipped:", e.message);
    }
  }

  try {
    const { data, count } = await supabase
      .from("bcci_highlights")
      .select("id,title,image,video_url,share,date,duration,views", { count: "exact" })
      .order("sort", { ascending: true })
      .range(from, from + PER - 1);
    if (data && data.length) {
      const total = count ?? data.length;
      return res.json({
        success: true, videos: data, page, total,
        totalPages: Math.max(1, Math.ceil(total / PER)),
        hasMore: from + data.length < total,
      });
    }
  } catch (e) {
    console.error("[bcci] highlights read failed:", e.message);
  }
  return res.json({ success: true, videos: [], page, total: 0, totalPages: 1, hasMore: false });
});

/* ─────────────────────────────────────────────────────────────────────
   BCCI moved. scores2.bcci.tv answers 503 for every request — its DNS entry
   is dead at the CDN, not merely quiet — so the live/upcoming/recent feeds had
   been returning empty lists for as long as that has been true. bcciProxy
   degrades to an empty list rather than an error, which is good behaviour and
   is exactly why this looked like "no matches today" instead of an outage.

   The site now reads stats.bcci.tv:
     /match/fixtures/?team_id=6   forthcoming (newest first)
     /match/results/?team_id=6    completed, already newest first
     /match/live_scores/          in progress; unparameterised, so it is small
   team_id 6 is India men (2295 is India Women, 1597 India A).

   The field names are entirely different, so responses are mapped back to the
   old scores2 shape the frontend already reads. That keeps this fix on one
   side of the wire — nothing on the page had to change.
   ───────────────────────────────────────────────────────────────────── */
const BCCI_STATS = 'https://stats.bcci.tv/match';
const BCCI_INDIA_MEN = '6';

function bcciStatsToLegacy(m) {
  const utc = String(m.start_datetime_utc || '');
  const order = m.match_round
    || (m.tournament_match_number ? `Match ${m.tournament_match_number}` : '')
    || (m.match_short_name || '').split(',')[1]?.trim() || '';
  /* The live feed is not shaped like fixtures/results: it identifies a match by
     `gid` and carries no match_id or start_date at all. Falling back keeps a
     live match from being filtered out for want of an id — which is the one
     time the sports page most needs it. */
  const date = m.start_date || (utc ? utc.split(' ')[0] : '');
  return {
    MatchID: String(m.match_id ?? m.gid ?? ''),
    MatchName: m.match_short_name || m.name || '',
    CompetitionID: String(m.comp_id ?? ''),
    CompetitionName: m.comp_name || m.alt_comp_name || '',
    MatchOrder: order,
    MatchDate: date,
    MatchDateNew: date,
    MatchTime: utc.includes(' ') ? utc.split(' ')[1].slice(0, 5) : '',
    MatchType: (Array.isArray(m.class) && m.class[0]?.name) || m.comp_type || '',
    GroundName: m.ground_name || m.ground_short_name || '',
    HomeTeamName: m.team1_name || '',
    AwayTeamName: m.team2_name || '',
    FirstBattingTeamName: m.team1_name || '',
    SecondBattingTeamName: m.team2_name || '',
    FirstBattingTeamCode: m.team1_abbreviation || (m.team1_name || '').slice(0, 3).toUpperCase(),
    SecondBattingTeamCode: m.team2_abbreviation || (m.team2_name || '').slice(0, 3).toUpperCase(),
    FirstBattingTeamID: String(m.team1_id ?? ''),
    SecondBattingTeamID: String(m.team2_id ?? ''),
    MatchStatus: m.match_status || '',
    MatchResult: m.result_string || '',
    GroundCity: m.ground_city || '',
    StartDateTimeUTC: utc,
    /* The scorecard endpoint is keyed on the uuid, not the numeric id. */
    GID: String(m.gid ?? ''),
  };
}

/* One fetch, mapped, with the same "empty rather than error" contract the old
   proxy had — a dead upstream must not turn the sports page into a stack of
   console errors. */
async function bcciStats(res, path, emptyKey, pick = (j) => j.match || []) {
  try {
    const r = await fetch(`${BCCI_STATS}/${path}`, {
      headers: BCCI_HEADERS, signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return res.json({ [emptyKey]: [], upstreamUnavailable: true, upstreamStatus: r.status });
    const j = await r.json();
    const list = (pick(j) || []).map(bcciStatsToLegacy).filter((m) => m.MatchID && m.HomeTeamName);
    res.json({ [emptyKey]: list });
  } catch (e) {
    res.json({ [emptyKey]: [], upstreamUnavailable: true, error: e.message });
  }
}

// When BCCI's scores2 API is down (503, common in the off-season) or unreachable,
// return 200 with an EMPTY list of the expected shape instead of 502/500. The
// frontend reads `liveMatches`/`upcomingMatches`/`recentMatches` and degrades to
// "no matches" cleanly, with no console errors — and auto-recovers when BCCI is back.
async function bcciProxy(res, url, emptyKey) {
  try {
    const response = await fetch(url, { headers: BCCI_HEADERS });
    const text = await response.text();
    if (!response.ok) return res.json({ [emptyKey]: [], upstreamUnavailable: true, upstreamStatus: response.status });
    res.json(JSON.parse(text));
  } catch (e) {
    res.json({ [emptyKey]: [], upstreamUnavailable: true, error: e.message });
  }
}

/* Live is deliberately NOT filtered by team: the feed is small, and the page
   applies its own India filter — asking for team_id=6 would hide a live match
   the moment BCCI files it under a different team id. */
app.get("/api/bcci/live", (req, res) =>
  bcciStats(res, "live_scores/", "liveMatches", (j) => j.live_scores || []));

app.get("/api/bcci/upcoming", (req, res) =>
  bcciStats(res, `fixtures/?team_id=${BCCI_INDIA_MEN}`, "upcomingMatches"));

app.get("/api/bcci/recent", (req, res) =>
  // results/ comes back newest first, so page one is what "recent" means.
  bcciStats(res, `results/?team_id=${BCCI_INDIA_MEN}`, "recentMatches"));

// ─── FanCode scorecard (public score DATA only — NOT the video stream) ─────────
// FanCode renders the full cricket scorecard into `window.__INIT_STATE__` on the
// public match page (no login/token). It routes by the trailing matchId alone, so
// any slug works. We fetch that page, extract the JSON blob, and normalise it to
// the same shape the scorecard UI already uses for BCCI/ICC/IPL. This touches only
// public match statistics — the paid video stream is not involved here.
const FC_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36";
function fcExtractInitState(html) {
  let i = html.indexOf("window.__INIT_STATE__");
  if (i < 0) return null;
  i = html.indexOf("{", i);
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let k = i; k < html.length; k++) {
    const c = html[k];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; }
    else { if (c === '"') inStr = true; else if (c === "{") depth++; else if (c === "}") { depth--; if (depth === 0) { end = k + 1; break; } } }
  }
  if (end < 0) return null;
  try { return JSON.parse(html.slice(i, end)); } catch { return null; }
}
const fcInnings = (inn) => ({
  number: inn.number, desc: inn.inningDescription, team: inn.battingTeamShortName,
  runs: inn.runs, wickets: inn.wickets, overs: inn.overs, balls: inn.balls,
  runRate: inn.runRate, status: inn.status, extras: inn.extras, fallOfWickets: inn.fow || [],
  batsmen: (inn.batsmen || []).map((b) => ({
    name: b.name, shortName: b.shortName, img: b.avatar?.src || "",
    runs: b.attributes?.runs, balls: b.attributes?.balls, fours: b.attributes?.fours,
    sixes: b.attributes?.sixes, sr: b.attributes?.strikeRate,
    dismissal: b.description || "", out: b.status === "OUT",
  })),
  bowlers: (inn.bowlers || []).map((b) => ({
    name: b.name, shortName: b.shortName, img: b.avatar?.src || "",
    overs: b.attributes?.overs, maidens: b.attributes?.maiden, runs: b.attributes?.runs,
    wickets: b.attributes?.wickets, econ: b.attributes?.econ,
    wides: b.attributes?.wides, noBalls: b.attributes?.noBall,
  })),
});

app.get("/api/fancode/scorecard", async (req, res) => {
  const matchId = String(req.query.matchId || "").replace(/\D/g, "");
  if (!matchId) return res.status(400).json({ ok: false, error: "matchId required" });
  try {
    const url = `https://www.fancode.com/cricket/tour/x/matches/x-${matchId}/scorecard`;
    const r = await withTimeout(fetch(url, { headers: { "User-Agent": FC_UA, "Accept": "text/html" } }), 12000);
    const html = await r.text();
    const state = fcExtractInitState(html);
    const cs = state?.[`match-detail/${matchId}/CricketScorecard`]?.matchWithScore?.scorecard?.cricketScore;
    if (!cs || !Array.isArray(cs.innings)) return res.json({ ok: true, available: false, innings: [] });
    res.set("Cache-Control", "public, max-age=30, s-maxage=30");
    res.json({
      ok: true, available: true, matchId: Number(matchId),
      description: cs.description || "",
      currentRunRate: cs.currentRunRate, requiredRunRate: cs.requiredRunRate,
      innings: cs.innings.map(fcInnings),
    });
  } catch (e) {
    res.json({ ok: true, available: false, innings: [], error: e.message });
  }
});

app.get("/api/bcci/match", async (req, res) => {
  const { competitionID, matchID, matchOrder, seriesName } = req.query;
  if (!competitionID || !matchID) return res.status(400).json({ ok: false, error: "competitionID and matchID are required" });
  try {
    const params = new URLSearchParams({ competitionID, matchID, SERIES_ID: competitionID, widgetType: "international", ...(matchOrder && { matchOrder }), ...(seriesName && { seriesName }) });
    const url = `https://scores2.bcci.tv/getMatchCenterDetails?${params}`;
    const response = await fetch(url, { headers: BCCI_HEADERS });
    const text = await response.text();
    if (!response.ok) return res.status(502).json({ ok: false, error: `Upstream ${response.status}` });
    res.json(JSON.parse(text));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── INNINGS / SCORECARD / BALL-BY-BALL ───────────────────────────────────────
// The match centre used to read its scorecard out of getMatchCenterDetails.
// That endpoint now answers 200 with a zero-byte body, so JSON.parse threw, the
// scorecard tab fell back to "not available", and the frontend's own retry hit
// the same dead URL. This serves the scoring feed instead, which is the source
// the site itself reads and is alive.
//
// One call returns every innings: the tab needs them all to offer a selector,
// and four small fetches beat four round trips from the browser.
//
// URL: /api/cricket/innings?type=bcci&id=2119[&test=1]
const BALL_FIELDS = [
  'OverNo', 'BallNo', 'ActualBallNo', 'Runs', 'BallRuns', 'ActualRuns',
  'IsDotball', 'IsFour', 'IsSix', 'IsWicket', 'WicketType', 'Wickets',
  'IsWide', 'IsNoBall', 'IsBye', 'IsLegBye', 'IsExtra', 'Extras', 'IsMaiden',
  'BatsManName', 'BowlerName', 'CommentOver', 'TotalRuns', 'TotalWickets',
  'IsFifty', 'IsHundred', 'Commentry', 'NewCommentry',
];

// The raw innings is ~600 KB and the per-ball commentary is nearly all of it:
// a full ODI trims to 424 KB with commentary and about 20 KB without. So the
// scorecard and the commentary are served separately — opening a match should
// not download half a megabyte of prose to draw two tables. Ball-by-ball is
// fetched per innings, only when that tab is actually opened.
function trimScorecard(inn) {
  if (!inn) return null;
  return {
    Extras: inn.Extras || [],
    BattingCard: inn.BattingCard || [],
    BowlingCard: inn.BowlingCard || [],
    FallOfWickets: inn.FallOfWickets || [],
    PartnershipScores: inn.PartnershipScores || [],
    /* The innings totals, when the source has them. Without these the page can
       list every batter and still not be able to say "India 287/6 (50 ov)". */
    Total: inn.Total, Wickets: inn.Wickets, Overs: inn.Overs, RunRate: inn.RunRate,
    BattingTeamID: inn.BattingTeamID, BowlingTeamID: inn.BowlingTeamID,
    ballCount: inn.ballCount ?? (inn.OverHistory || []).length,
  };
}

function validType(t) { return t === 'bcci' || t === 'ipl'; }

app.get('/api/cricket/innings', async (req, res) => {
  const { type = 'bcci', id } = req.query;
  if (!id) return res.status(400).json({ ok: false, error: 'id is required' });
  if (!validType(type)) return res.status(400).json({ ok: false, error: 'type must be bcci or ipl' });
  try {
    // Only Tests reach a third innings; asking for 3 and 4 on every T20 doubles
    // the upstream traffic to discover two empties.
    const wanted = req.query.test === '1' ? [1, 2, 3, 4] : [1, 2];
    const raw = await Promise.all(wanted.map(n => fetchInnings(type, id, n)));
    const innings = raw
      .map((inn, i) => (inn ? { number: wanted[i], ...trimScorecard(inn) } : null))
      .filter(Boolean);
    // Live scores move; let a proxy hold this only briefly.
    res.set('Cache-Control', 'public, max-age=20, s-maxage=20');
    res.json({ ok: true, innings });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Ball-by-ball for one innings, newest over first — the order a reader wants
// when a match is in progress.
// URL: /api/cricket/balls?type=bcci&id=2119&inning=2
app.get('/api/cricket/balls', async (req, res) => {
  const { type = 'bcci', id, inning = '1' } = req.query;
  if (!id) return res.status(400).json({ ok: false, error: 'id is required' });
  if (!validType(type)) return res.status(400).json({ ok: false, error: 'type must be bcci or ipl' });
  const n = Number(inning);
  if (!Number.isInteger(n) || n < 1 || n > 4) {
    return res.status(400).json({ ok: false, error: 'inning must be 1-4' });
  }
  try {
    const inn = await fetchInnings(type, id, n);
    if (!inn) return res.json({ ok: true, overs: [] });

    // Group into overs. The feed is a flat ball list and an over's balls can
    // exceed six (wides and no-balls don't count), so group by OverNo rather
    // than slicing every six rows — that would drift after the first wide.
    const byOver = new Map();
    for (const b of inn.OverHistory || []) {
      // The IPL feed closes each over with a sentinel row — BallNo 99, every
      // other field blank. Left in, it counts as a legal delivery (its IsWide
      // isn't "1"), so overs report seven balls, and because it sorts last it
      // makes the end-of-over score read "/" instead of the real total.
      if (String(b.BallNo) === '99' || !String(b.ActualBallNo || '').trim()) continue;
      const o = {};
      for (const k of BALL_FIELDS) if (b[k] !== undefined) o[k] = b[k];
      const key = Number(b.OverNo);
      if (!byOver.has(key)) byOver.set(key, []);
      byOver.get(key).push(o);
    }

    const overs = [...byOver.entries()]
      .sort((a, b) => b[0] - a[0])     // newest over first
      .map(([overNo, balls]) => {
        const legal = balls.filter(b => b.IsWide !== '1' && b.IsNoBall !== '1');
        return {
          overNo,
          balls,
          runs: balls.reduce((s, b) => s + (Number(b.ActualRuns) || 0) + (Number(b.Extras) || 0), 0),
          wickets: balls.filter(b => b.IsWicket === '1').length,
          legalBalls: legal.length,
          bowler: balls[0]?.BowlerName || '',
          // Running score after the last ball of the over, straight from the
          // feed rather than accumulated here — a mid-over refetch would make
          // any total we computed ourselves disagree with the header.
          scoreAfter: balls[balls.length - 1]
            ? `${balls[balls.length - 1].TotalRuns}/${balls[balls.length - 1].TotalWickets}`
            : '',
        };
      });

    res.set('Cache-Control', 'public, max-age=20, s-maxage=20');
    res.json({ ok: true, inning: n, overs });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message });
  }
});

// ─── BCCI SQUAD ───────────────────────────────────────────────────────────────
// Fetches the JSONP squad feed from scores.bcci.tv, strips the callback wrapper,
// and returns plain JSON.  URL: /api/bcci/squad?matchID=2112
app.get("/api/bcci/squad", async (req, res) => {
  const { matchID } = req.query;
  if (!matchID) return res.status(400).json({ ok: false, error: "matchID required" });
  try {
    const url = `https://scores.bcci.tv/feeds-international/scoringfeeds/squads/${matchID}-squad.js?callback=onsquadFixture&_=${Date.now()}`;
    const response = await fetch(url, {
      headers: { ...BCCI_HEADERS, "Referer": "https://scores.bcci.tv/", "Origin": "https://scores.bcci.tv" },
    });
    if (!response.ok) return res.status(502).json({ ok: false, error: `Upstream ${response.status}` });
    const text = await response.text();
    const m = text.match(/^[a-zA-Z_$][a-zA-Z0-9_$]*\s*\((.+)\)\s*;?\s*$/s);
    if (!m) return res.status(502).json({ ok: false, error: "Unexpected JSONP format", raw: text.slice(0, 200) });
    res.json(JSON.parse(m[1]));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ─── BCCI MATCH SUMMARY ───────────────────────────────────────────────────────
// Fetches match-summary JSONP from scores.bcci.tv, strips callback, returns JSON.
// URL: /api/bcci/matchsummary?matchID=2415
app.get("/api/bcci/matchsummary", async (req, res) => {
  const { matchID } = req.query;
  if (!matchID) return res.status(400).json({ ok: false, error: "matchID required" });
  try {
    const url = `https://scores.bcci.tv/feeds-international/scoringfeeds/${matchID}-matchsummary.js?_=${Date.now()}`;
    const response = await fetch(url, {
      headers: { ...BCCI_HEADERS, "Referer": "https://scores.bcci.tv/", "Origin": "https://scores.bcci.tv" },
    });
    if (!response.ok) return res.status(502).json({ ok: false, error: `Upstream ${response.status}` });
    const text = await response.text();
    const cbMatch = text.match(/^[a-zA-Z_$][a-zA-Z0-9_$]*\s*\((.+)\)\s*;?\s*$/s);
    res.json(cbMatch ? JSON.parse(cbMatch[1]) : JSON.parse(text));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// =====================================
// 🖼️ IMAGE SEARCH (Tavily + Gemini)
// =====================================
const STATIC_EMERGENCY_FALLBACKS = {
  cricket: ["https://images.unsplash.com/photo-1531415074968-036ba1b575da?q=80&w=1200&auto=format&fit=crop"],
  football: ["https://images.unsplash.com/photo-1508098682722-e99c43a406b2?q=80&w=1200&auto=format&fit=crop"],
};

function detectSport(query) {
  const q = query.toLowerCase();
  return (q.includes("football") || q.includes("fifa") || q.includes("soccer")) ? "football" : "cricket";
}

async function optimizeQueryWithGemini(rawQuery) {
  if (!process.env.GEMINI_API_KEY) return rawQuery;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `Convert this raw sports match query into a precise, search-optimized phrase (max 10 words). Expand team abbreviations to full country/team names. Include tournament name and year. Output ONLY the search phrase, nothing else.\n\nRaw query: "${rawQuery}"` }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 30 }
        }),
      }
    );
    const json = await res.json();
    const optimized = json?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return optimized?.length > 5 ? optimized : rawQuery;
  } catch (e) {
    return rawQuery;
  }
}

async function searchViaTavily(query, count = 5) {
  if (!TAVILY_API_KEY) return [];
  try {
    const res = await fetch("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${TAVILY_API_KEY}` },
      body: JSON.stringify({ query, search_depth: "basic", include_images: true, include_image_descriptions: false, max_results: count, topic: "news" }),
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json.images || []).filter(url => url?.startsWith("http") && !url.endsWith(".svg") && !url.endsWith(".gif") && !url.includes("logo") && !url.includes("icon") && !url.includes("pixel"));
  } catch (e) {
    return [];
  }
}

app.get('/api/search-image', async (req, res) => {
  try {
    const rawQuery = req.query.q;
    if (!rawQuery) return res.status(400).json({ error: "Missing query" });
    const decoded = decodeURIComponent(rawQuery).trim();
    const sportType = detectSport(decoded);
    const optimizedQuery = await optimizeQueryWithGemini(decoded);
    const images = await searchViaTavily(optimizedQuery);
    if (images.length === 0) return res.json({ images: STATIC_EMERGENCY_FALLBACKS[sportType] });
    return res.json({ images });
  } catch (err) {
    return res.json({ images: ["https://images.unsplash.com/photo-1508098682722-e99c43a406b2?q=80&w=1200&auto=format&fit=crop"] });
  }
});

// =====================================
// ✅ ICC ENTITLEMENT API
// =====================================
app.post("/api/icc/play", async (req, res) => {
  try {
    const {
      VideoId,
      VideoSource,
      VideoKind = "vod",
      VideoSourceFormat = "DASH",
      VideoSourceName = "Desktop-DASH",
    } = req.body;

    if (!VideoId || !VideoSource) {
      return res.status(400).json({ success: false, error: "VideoId and VideoSource are required" });
    }

    const sessionId = crypto.randomUUID();
    const playbackSessionId = crypto.randomUUID().toUpperCase();

    console.log('[ICC] Requesting entitlement — VideoId:', VideoId);
    console.log('[ICC] SessionId:', sessionId);

    const payload = {
      Type: 1,
      VideoId,
      VideoSource: VideoSource.split('?')[0],  // always strip any old token
      VideoKind,
      AssetState: "3",
      PlayerType: "HTML5",
      VideoSourceFormat,
      VideoSourceName,
      DRMType: "",
      AuthType: "Open",
      ContentKeyData: "",
      SessionId: sessionId,
      PlaybackSessionId: playbackSessionId,
      Other: `${sessionId}|HTML5`,
      VideoOfferType: "Free",
      User: ""
    };

    console.log('[ICC] Full payload:', JSON.stringify(payload));

    const response = await axios.post(
      "https://prd-api.icc-volt.com/api/entitlement/api/v2/icc/videos",
      payload,
      {
        headers: {
          "Content-Type": "application/json",
          "Origin": "https://www.icc-cricket.com",
          "Referer": "https://www.icc-cricket.com/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36",
          "Accept": "*/*",
          "Accept-Language": "en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7",
        },
        timeout: 15000,
      }
    );

    const data = response.data;
    console.log('[ICC] ResponseCode:', data.ResponseCode, '| Message:', data.Message);

    if (data.ResponseCode !== 1 || !data.ContentUrl) {
      return res.status(502).json({
        success: false,
        error: data.Message || "Entitlement failed",
        responseCode: data.ResponseCode,
        raw: data
      });
    }

    console.log('[ICC] ✅ ContentUrl obtained');
    res.json({ success: true, ContentUrl: data.ContentUrl, raw: data });

  } catch (err) {
    console.error('[ICC] Error status:', err.response?.status);
    console.error('[ICC] Error body:', JSON.stringify(err.response?.data));
    console.error('[ICC] Error message:', err.message);
    res.status(502).json({
      success: false,
      error: err.message,
      status: err.response?.status,
      detail: err.response?.data,
    });
  }
});

app.use(express.static("public"));

// ─── MATCH PHOTO ──────────────────────────────────────────────────────────────
// The hero has no image of its own, so it uses a match photo from the same
// content API the highlights come from.
//
// The feed returns newest first, and the newest photo mid-match is whatever
// was shot minutes ago — a fielder mid-throw, a crowd cutaway. The earliest
// upload is the pre-match set (teams, toss, ground), which is what actually
// reads as a match thumbnail. So take the oldest.
//
// Picked by created_date rather than by taking the last element: the array
// arrives close to sorted but not exactly (uploads share timestamps), and
// position would stop meaning anything if BCCI ever flipped the order.
// URL: /api/cricket/photo?smMatchId=2119
app.get('/api/cricket/photo', async (req, res) => {
  const { smMatchId, tournament = 'international' } = req.query;
  if (!smMatchId) return res.status(400).json({ ok: false, error: 'smMatchId is required' });
  try {
    const url = `https://api.bcci.tv/api/v1/pages/getcontentbymatchid`
      + `?smMatchId=${encodeURIComponent(smMatchId)}&type=photo`
      + `&tournament_type=${encodeURIComponent(tournament)}`;
    const r = await withTimeout(fetch(url, { headers: BCCI_HEADERS }), 8000);
    if (!r.ok) return res.json({ ok: true, photo: null, count: 0, upstreamUnavailable: true });
    const json = await r.json();
    const photos = (json?.data || []).filter(p => p?.imageUrl);
    if (!photos.length) return res.json({ ok: true, photo: null, count: 0 });

    const pick = photos.reduce((a, b) =>
      (Number(b.created_date) || Infinity) < (Number(a.created_date) || Infinity) ? b : a);

    // Photos for a finished match don't change; a live one gains a few an hour.
    res.set('Cache-Control', 'public, max-age=600, s-maxage=600');
    res.json({
      ok: true,
      count: photos.length,
      photo: { url: pick.imageUrl, title: pick.title || '', description: pick.description || '' },
    });
  } catch (e) {
    res.json({ ok: true, photo: null, count: 0, upstreamUnavailable: true, error: e.message });
  }
});

// International only. IPL video comes from apiipl.iplt20.com instead, via
// /api/ipl/highlight-videos above — this API has no IPL library.
app.get("/api/bcci/highlight", async (req, res) => {
  /* Guarded, unlike before. BCCI answers with an HTML error page when it is
     unhappy, r.json() throws on the "<HTML>", and an unhandled rejection in an
     async Express handler takes the whole process down in Node 18+ — one
     upstream hiccup was killing the server. */
  try {
    const { smMatchId } = req.query;
    const r = await fetch(`https://api.bcci.tv/api/v1/pages/getcontentbymatchid?smMatchId=${smMatchId}&type=video&tournament_type=international`);
    if (!r.ok) return res.json({ ok: false, upstreamUnavailable: true, status: r.status });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); }
    catch { return res.json({ ok: false, upstreamUnavailable: true, error: "upstream returned non-JSON" }); }
    res.json(json);
  } catch (e) {
    res.json({ ok: false, upstreamUnavailable: true, error: e.message });
  }
});


// =====================================
// 🎵 SONGS & MUSIC SCRA-P-ER ROUTES
// =====================================
// MX Player manifest resolver — Playwright (like the cricket flows). Given an MX
// item's web URL, a real browser captures the CloudFront manifest + a worker playUrl.
// NOTE: only returns a stream if this backend egresses from a residential Indian IP;
// from a datacenter MX blanks the stream and this responds success:false.
app.get('/api/mx/resolve', (req, res) => {
  const webUrl = req.query.url || '';
  if (!/^https?:\/\/(www\.)?mxplayer\.in\//.test(webUrl)) {
    return res.status(400).json({ success: false, error: 'Missing/invalid MX ?url=' });
  }
  console.log(`🎬 MX resolve requested for: ${webUrl}`);
  const pythonProcess = spawn('python3', ['./scrapers/index.py', '--mx', webUrl]);
  let output = '', errorOutput = '';
  pythonProcess.stdout.on('data', (d) => { output += d.toString(); });
  pythonProcess.stderr.on('data', (d) => { errorOutput += d.toString(); });
  pythonProcess.on('close', (code) => {
    try {
      const data = JSON.parse(output.trim());
      return res.json(data);
    } catch (e) {
      console.error(`❌ MX resolve failed (code ${code}). Stderr: ${errorOutput.slice(0, 300)}`);
      return res.status(502).json({ success: false, error: 'MX resolve failed', details: errorOutput.slice(0, 300) });
    }
  });
});

// ── MX Player detail/episodes (residential fetch; returns empty from datacenter) ──
const MX_API_BASE = 'https://api.mxplayer.in/v1/web';
const MX_CDN = 'https://d3sgzbosmwirao.cloudfront.net/';
const MX_STREAM_WORKER = 'https://silent-scene-b9bb.sanjusanjay0444.workers.dev';
const MX_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0 Safari/537.36',
  'Referer': 'https://www.mxplayer.in/', 'Origin': 'https://www.mxplayer.in',
};
// MX serves streams/pages only to residential Indian IPs. Locally (home Jio) a
// direct fetch works; from a datacenter (Render) it returns an empty shell. To
// make it work in the cloud, route through a residential-Indian scraping proxy
// when MX_SCRAPER_KEY is set (ScraperAPI-style: fetches the URL from an in-country
// residential IP and returns the raw response). Falls back to a direct fetch.
/* MX only serves stream details to Indian IPs, so requests go out through
   something that has one. Two supported shapes, checked in this order:

     MX_PROXY_URL   a real proxy — http://user:pass@host:port
                    or socks5://user:pass@host:port   (cheapest per request)
     MX_SCRAPER_KEY a scraping API that takes the URL as a parameter
                    (ScraperAPI-style; billed per request)

   Neither set → straight to MX, which works for search but returns empty
   stream details from datacenter IPs. */
/* `route` picks a path deliberately: 'auto' takes whichever is configured,
   'scraper' and 'direct' name one. mxApi uses that to try the next route when
   one answers with something that is not MX — without it, a broken proxy is
   indistinguishable from MX saying no. */
async function mxFetch(url, route = 'auto') {
  const proxyUrl = route === 'auto' ? process.env.MX_PROXY_URL : '';
  if (proxyUrl) {
    /* This file is an ES module, where require() does not exist — so the whole
       proxy branch threw "require is not defined" the first time anyone set
       MX_PROXY_URL, which is to say the first time it was ever used. Loaded
       dynamically instead, and only when a proxy is actually configured, so a
       deployment without one never pays for the import. */
    const socks = /^socks/i.test(proxyUrl);
    const agent = socks
      ? new (await import('socks-proxy-agent')).SocksProxyAgent(proxyUrl)
      : new (await import('https-proxy-agent')).HttpsProxyAgent(proxyUrl);
    const r = await axios.get(url, {
      httpAgent: agent, httpsAgent: agent, proxy: false,
      headers: MX_FETCH_HEADERS,
      timeout: 45000,
      responseType: 'text',
      transformResponse: [(d) => d],       // keep the raw body; mxApi parses it
      validateStatus: () => true,
    });
    return { text: async () => r.data, status: r.status };
  }

  const key = route === 'direct' ? '' : process.env.MX_SCRAPER_KEY;
  if (key) {
    // ScraperAPI-style: country_code=in + premium=true = RESIDENTIAL Indian IP
    // (MX blocks datacenter Indian IPs too). No render — __mxs__ is in the HTML.
    // Override the whole param template via MX_SCRAPER_BASE if using another service.
    const provider = process.env.MX_SCRAPER_BASE || 'http://api.scraperapi.com/';
    const proxied = `${provider}?api_key=${key}&country_code=in&premium=true&url=${encodeURIComponent(url)}`;
    return fetch(proxied, { headers: { 'Accept': '*/*' }, signal: AbortSignal.timeout(70000) });
  }
  return fetch(url, { headers: MX_FETCH_HEADERS });
}
/* The scraper proxy answers in PLAIN TEXT when something is wrong with the
   account — "You have exceeded your monthly request limit" and friends. That
   used to hit JSON.parse and surface as a 502 with a cryptic parse error, so we
   detect it, retry once straight to MX (works for some titles even though MX
   thins out datacenter IPs), and otherwise throw a labelled error the route can
   turn into a clean "MX unavailable" instead of a hard failure. */
class MxUnavailable extends Error {
  constructor(reason) { super(reason); this.name = 'MxUnavailable'; this.mxReason = reason; }
}
async function mxApi(path) {
  const url = `${MX_API_BASE}${path}${path.includes('?') ? '&' : '?'}device-density=2`;
  const parse = (txt) => { try { return JSON.parse(txt); } catch { return null; } };

  /* Try each configured route in turn, best first, and say which ones failed.
     This used to be one attempt plus a bare direct fetch, and the direct fetch
     is the one route that CANNOT see region-locked titles — so a misbehaving
     proxy quietly became "not available in your region", which is a true
     sentence about the wrong request and sent us looking in the wrong place
     for an hour. */
  const routes = [
    ['configured', 'auto'],
    ...(process.env.MX_PROXY_URL && process.env.MX_SCRAPER_KEY ? [['scraper', 'scraper']] : []),
    ['direct', 'direct'],
  ];
  const tried = [];
  for (const [name, route] of routes) {
    try {
      const body = await (await mxFetch(url, route)).text();
      const json = parse(body);
      if (json) {
        if (name !== 'configured') console.warn(`   MX: fell back to the ${name} route`);
        return json;
      }
      tried.push(`${name}: not JSON (${body.trim().slice(0, 40).replace(/\s+/g, ' ')}…)`);
    } catch (e) {
      tried.push(`${name}: ${e.message.slice(0, 60)}`);
    }
  }
  throw new MxUnavailable(`no route to MX returned JSON — ${tried.join('; ')}`);
}
function mxExtractBlob(html, key) {
  const i = html.indexOf(key); if (i < 0) return null;
  const s = html.indexOf('{', i); if (s < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let j = s; j < html.length; j++) {
    const c = html[j];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; }
    else if (c === '"') inStr = true; else if (c === '{') depth++;
    else if (c === '}') { if (--depth === 0) return html.slice(s, j + 1); }
  }
  return null;
}
function mxImg(item, prefs) {
  const infos = [item.imageInfo, item.titleContentImageInfo].filter(Boolean).flat();
  for (const t of prefs) { const m = infos.find((i) => i && i.type === t && i.url); if (m) return 'https://qqcdnpictest.mxplay.com/' + m.url; }
  const any = infos.find((i) => i && i.url); return any ? 'https://qqcdnpictest.mxplay.com/' + any.url : null;
}
/* MX returns a playable stream in one of two shapes, and we only ever read one
   of them — so every title served by an outside provider looked to us like a
   title with no stream at all, and came back "No stream" / "No episodes found".
   Sita Ramam is one: not DRM-protected, freely playable, just described
   differently.

     own catalogue   → stream.hls.high
     outside provider→ stream.thirdParty.hlsUrl   (provider: "thirdParty")

   Quality keys are tried in order because a title occasionally carries only a
   lower one. Anything genuinely protected has no HLS in either shape and is
   still reported as having no stream, which is correct. */
function mxHls(node) {
  const st = node && node.stream;
  if (!st) return '';
  const own = st.hls && (st.hls.high || st.hls.medium || st.hls.low);
  if (own) return own;
  const tp = st.thirdParty || {};
  return tp.webHlsUrl || tp.hlsUrl || '';
}

function mxPlayUrl(hlsPath) {
  const manifest = hlsPath.startsWith('http') ? hlsPath : MX_CDN + hlsPath;
  return `${MX_STREAM_WORKER}/hls/index.m3u8?url=${encodeURIComponent(manifest)}`;
}
async function mxShowEpisodes(webUrl) {
  const path = webUrl.replace(/^https?:\/\/[^/]+/, '');
  const res = await mxFetch('https://www.mxplayer.in' + path);
  const blob = mxExtractBlob(await res.text(), 'window.__mxs__');
  if (!blob) throw new Error('No SSR state (residential IP required)');
  const ent = (JSON.parse(blob).entities) || {};
  const idm = /-([0-9a-f]{24,})(?:$|[/?])/i.exec(path);
  const item = (idm && ent[idm[1]]) || Object.values(ent).find((v) => v && v.title && v.type);
  if (!item) throw new MxUnavailable('not available from this server\u2019s region');
  const base = {
    title: item.title,
    poster: mxImg(item, ['portrait_large', 'portrait', 'landscape', 'bigpic']),
    backdrop: mxImg(item, ['banner_and_static_bg_desktop', 'bigpic', 'landscape']),
    logo: mxImg(item, ['title_desktop']),
    description: item.description || '', genres: item.genres || [],
    year: item.releaseDate ? new Date(item.releaseDate).getFullYear() : null,
  };
  const inline = mxHls(item);
  if (inline) return { type: 'movie', ...base, playUrl: mxPlayUrl(inline) };

  // Seasons: the show page SSR lists them under the EPISODES tab's `containers`.
  const epTab = (item.tabs || []).find((t) => /episode/i.test(t.type || ''));
  let seasonConts = (epTab && epTab.containers) || [];
  if (!seasonConts.length) {
    // Single-season fallback: resolve the season via firstVideo → detail/video.
    const fv = item.firstVideo && item.firstVideo.id;
    if (!fv) {
      /* No seasons and no first video: this is a film whose SSR entry carries
         no stream. Ask the detail API for it by id rather than reporting it as
         a series with no episodes, which is what it used to do — a wrong and
         very confusing answer for a movie. */
      const mid = (idm && idm[1]) || item.id;
      if (mid && /movie/i.test(item.type || 'movie')) {
        const dv = await mxApi(`/detail/video?type=movie&id=${encodeURIComponent(mid)}`);
        const direct = mxHls(dv);
        if (direct) return { type: 'movie', ...base, playUrl: mxPlayUrl(direct) };
      }
      throw new Error('No playable stream for this title');
    }
    const dv = await mxApi(`/detail/video?type=episode&id=${fv}`);
    const tab = (dv.tabs || []).find((t) => /episode/i.test(t.type || '') && (t.aroundApi || t.api));
    const ref = tab && (tab.aroundApi || tab.api);
    const sm = ref && /[?&]id=([0-9a-f]+)/i.exec(ref);
    const seasonId = sm ? sm[1] : (dv.container && dv.container.id);
    if (!seasonId) throw new Error('No season resolved');
    seasonConts = [{ id: seasonId, sequence: 1, title: 'Season 1' }];
  }
  seasonConts = seasonConts.slice().sort((a, b) => (a.sequence || 0) - (b.sequence || 0)); // S1 → Sn

  const eps = [];
  for (const sc of seasonConts) {
    let next = '', pages = 0;
    do {
      const d = await mxApi(`/detail/tab/tvshowepisodes?type=season&id=${sc.id}${next ? '&' + next : ''}`);
      (d.items || []).forEach((it) => {
        const h = mxHls(it);
        if (h) eps.push({
          epId: it.id, season: sc.sequence || 1, number: it.sequence || 1,
          title: it.title || `Episode ${it.sequence || ''}`,
          poster: mxImg(it, ['landscape', 'bigpic', 'portrait_large']),
          description: it.description || '', playUrl: mxPlayUrl(h),
        });
      });
      next = d.next || ''; pages++;
    } while (next && pages < 6);
  }
  const seasons = seasonConts.map((s) => ({ number: s.sequence || 1, title: s.title, episodesCount: s.episodesCount || null }));
  return { type: 'show', ...base, seasonCount: seasons.length, seasons, episodes: eps };
}
// Resolve a movie/episode directly by MX content id (for items that lack a webUrl).
async function mxResolveById(id, type) {
  const d = await mxApi(`/detail/video?type=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`);
  const hls = mxHls(d);
  if (!hls) {
    /* MX answers a request from outside India for a region-licensed title with
       no title and no stream at all — the same shape as a title that does not
       exist. This server is in the US and the audience is in India, so this is
       the common case, not an error in our code: verified by asking MX for the
       same id from an Indian and a US address and getting a stream only from
       the first. Reported as unavailable so the page can say so plainly rather
       than showing a failure the viewer cannot act on.
       Set MX_PROXY_URL or MX_SCRAPER_KEY (country_code=in) to resolve these. */
    if (!d || !d.title) throw new MxUnavailable('not available from this server\u2019s region');
    throw new Error('No stream for ' + id);
  }
  return {
    type: 'movie',
    title: d.title,
    poster: mxImg(d, ['portrait_large', 'portrait', 'landscape', 'bigpic']),
    backdrop: mxImg(d, ['banner_and_static_bg_desktop', 'bigpic', 'landscape']),
    logo: mxImg(d, ['title_desktop']),
    description: d.description || '', genres: d.genres || [],
    year: d.releaseDate ? new Date(d.releaseDate).getFullYear() : null,
    playUrl: mxPlayUrl(hls),
  };
}
// MX Player homepage hero/spotlight slides (title, genres, language, backdrop,
// logo, trailer manifest). Residential fetch of the homepage SSR banner.
async function mxHero() {
  const res = await mxFetch('https://www.mxplayer.in/');
  const html = await res.text();
  if (/^\s*You have /i.test(html)) throw new MxUnavailable(html.slice(0, 120));
  const blob = mxExtractBlob(html, 'window.__mxs__');
  if (!blob) throw new Error('No SSR state (residential IP required)');
  const state = JSON.parse(blob);
  const banner = (((state.homepage || {}).home || {}).banner) || [];
  const slides = banner
    .filter((b) => b && b.title)
    .map((b) => {
      const th = b.trailer && b.trailer.hls && b.trailer.hls.high;
      return {
        title: b.title,
        subTitle: b.subTitle || null,
        type: b.type || null,
        mxId: b.id || null,
        mxType: b.type || null,
        genres: b.genres || [],
        languages: b.languages || [],
        rating: b.rating || null,
        backdrop: mxImg(b, ['desktop_banner_and_featured_card_bg', 'banner_and_static_bg_desktop', 'bigpic']),
        logo: mxImg(b, ['title_desktop']),
        poster: mxImg(b, ['bigpic', 'desktop_banner_and_featured_card_bg']),
        trailer: th ? (th.startsWith('http') ? th : MX_CDN + th) : null,
        webUrl: b.webUrl ? `https://www.mxplayer.in${b.webUrl}` : null,
      };
    })
    .slice(0, 6);
  return { slides };
}
/* ── /api/netflix/trailer ─────────────────────────────────────────────────
   Netflix's public title page carries a promotional MP4 (clear, no DRM, served
   with Access-Control-Allow-Origin: *) plus JSON-LD naming the title. Given a
   Netflix title id we hand back that MP4 so the site can play it in a bare
   <video> — no player chrome, no proxy, nothing stored.

   Caveats worth knowing: the URL carries an ~11h token, so resolve on demand,
   and the asset is a single audio track (multi-audio lives behind Netflix's MSL
   layer, which we deliberately don't touch).

   Netflix search is login-gated, so the id can't be looked up from a name —
   pass ?netflixId=, optionally with ?title= to verify the page matches.        */
// TMDB lookups for this route (the rest of the TMDB surface lives in routes/tmdbRoutes.js).
const BASE_URL_TMDB = 'https://api.themoviedb.org/3/';
const TMDB_KEY = process.env.TMDB_API_KEY || '452111addfd12727f394865d09a805b4';

/* TMDB doesn't carry Netflix ids and Netflix's own search is login-gated, but
   Wikidata publishes them (P1874) against the IMDb id (P345). So:
     tmdbId → imdb_id (TMDB) → Netflix id (Wikidata) → trailer (title page).
   Coverage is partial — mostly Netflix originals — so callers fall back to the
   YouTube trailer when this misses. Results are memoised for the process. */
const nfIdCache = new Map();     // imdbId → netflix id | null
const nfMissCache = new Set();  // tmdbIds with no Netflix id — don't look twice
const nfHitCache = new Map();   // netflix id → { url, name, expiresAt } while the token lives

/* Note: TMDB's watch/providers is NOT a usable pre-filter here. It carries no
   data at all for brand-new releases (checked: "The Last House", 2 days old,
   zero regions listed) — precisely the titles a trailer matters for. Wikidata
   knew its Netflix id when TMDB knew nothing, so Wikidata is the authority and
   a miss is cached instead. */
async function netflixIdFromImdb(imdbId) {
  if (!imdbId) return null;
  if (nfIdCache.has(imdbId)) return nfIdCache.get(imdbId);
  try {
    const q = `SELECT ?nf WHERE { ?f wdt:P345 "${imdbId}" . ?f wdt:P1874 ?nf . }`;
    const r = await fetch(`https://query.wikidata.org/sparql?query=${encodeURIComponent(q)}`, {
      headers: { Accept: 'application/sparql-results+json', 'User-Agent': '1anchormovies/1.0 (trailer resolver)' },
      signal: AbortSignal.timeout(6000),   // the caller is blocking a trailer — fail fast
    });
    const j = await r.json();
    const hit = j?.results?.bindings?.[0]?.nf?.value || null;
    nfIdCache.set(imdbId, hit);
    return hit;
  } catch { return null; }
}

app.get('/api/netflix/trailer', async (req, res) => {
  let id = String(req.query.netflixId || '').replace(/\D/g, '');
  const want = String(req.query.title || '').trim().toLowerCase();

  /* No explicit id? Derive it. Most titles aren't on Netflix at all, so check
     TMDB's providers first — that turns the common case into one cached call
     instead of a TMDB + Wikidata round trip. Misses answer 200 with success:false
     rather than 404, so the browser console stays clean: "not on Netflix" is a
     normal outcome here, not an error. */
  if (!id && req.query.tmdbId) {
    const tmdbId = String(req.query.tmdbId);
    const kind = req.query.contentType === 'tv' ? 'tv' : 'movie';
    const cacheKey = `${kind}:${tmdbId}`;
    if (nfMissCache.has(cacheKey)) {
      return res.json({ success: false, reason: 'no-netflix-id', cached: true });
    }
    try {
      const ext = await fetch(`${BASE_URL_TMDB}${kind}/${tmdbId}/external_ids?api_key=${TMDB_KEY}`,
        { signal: AbortSignal.timeout(6000) }).then((r) => r.json());
      id = (await netflixIdFromImdb(ext?.imdb_id)) || '';
    } catch { /* handled below */ }
    if (!id) {
      nfMissCache.add(cacheKey);
      return res.json({ success: false, reason: 'no-netflix-id' });
    }
  }
  if (!id) return res.json({ success: false, reason: 'pass ?netflixId= or ?tmdbId=' });
  // The asset URL is good until its own token expires (~12h) — reuse it rather
  // than re-scraping the page on every view.
  const cached = nfHitCache.get(id);
  if (cached && cached.expiresAt - 60000 > Date.now()) {
    return res.json({ success: true, ...cached, netflixId: id, cached: true });
  }

  try {
    const r = await fetch(`https://www.netflix.com/in/title/${id}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/137.0 Safari/537.36',
        'Accept-Language': 'en-IN,en;q=0.9',
      },
      signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return res.status(502).json({ success: false, error: `netflix ${r.status}` });
    const html = await r.text();

    const urls = [...html.matchAll(/https:\/\/occ[^"\\ ]+?\.mp4[^"\\ ]*/g)]
      .map((m) => m[0].replace(/&amp;/g, '&'));
    const url = urls[0] || null;
    const name = (html.match(/"name"\s*:\s*"([^"]{2,80})"/) || [])[1] || '';

    if (!url) return res.status(404).json({ success: false, error: 'no trailer asset on that page' });
    // Guard against a wrong id quietly serving the wrong film.
    if (want && name && !name.toLowerCase().includes(want) && !want.includes(name.toLowerCase())) {
      return res.status(409).json({ success: false, error: `id ${id} is "${name}", expected "${req.query.title}"` });
    }
    const exp = Number((url.match(/[?&]e=(\d+)/) || [])[1] || 0);
    const payload = { url, name, expiresAt: exp ? exp * 1000 : null };
    if (payload.expiresAt) nfHitCache.set(id, payload);
    res.json({ success: true, ...payload, netflixId: id });
  } catch (e) {
    res.status(502).json({ success: false, error: e.message });
  }
});

/* ── /api/imdb/trailer ────────────────────────────────────────────────────
   IMDb hosts a clean MP4 of the official trailer for nearly every title, and
   its public GraphQL endpoint hands the playback URLs over without a key. That
   makes it a far wider net than Netflix (which only covers its own originals),
   so it's tried first and Netflix stays as the fallback.

   Same caveats as the Netflix route: the CloudFront URL carries an ~expiry
   token (?Expires=), so resolve on demand and cache only while it lives. The
   asset has no CORS header, which is fine for a bare <video src> — just don't
   set crossOrigin on the element or try to canvas it.                        */
const imdbGqlCache = new Map();   // imdbId → { url, name, videoId, expiresAt }
const imdbMissCache = new Set();  // imdbId with no trailer — don't ask twice
const imdbIdCache = new Map();    // `${kind}:${tmdbId}` → imdb id | null

const IMDB_VIDEO_QUERY = `query($id:ID!){
  title(id:$id){
    titleText{ text }
    primaryVideos(first:10){ edges{ node{
      id
      name{ value }
      contentType{ displayName{ value } }
      thumbnail{ url }
      runtime{ value }
      playbackURLs{ url videoMimeType videoDefinition }
    } } }
  }
}`;

/* Prefer 720p: 1080p trailers run 100 MB+ and this only ever plays muted in a
   hero tile. HLS is skipped so the <video> needs no player library.

   ?def=480 asks for the light ladder instead. These are progressive MP4s with
   no adaptive switching, so on a phone a 720p file can run the buffer dry and
   leave the trailer sitting there paused — at that size 480p is no visible
   loss and it keeps playing. */
const IMDB_DEF_RANK = { DEF_720p: 0, DEF_1080p: 1, DEF_480p: 2, DEF_SD: 3 };
const IMDB_DEF_RANK_LIGHT = { DEF_480p: 0, DEF_SD: 1, DEF_720p: 2, DEF_1080p: 3 };

async function tmdbImdbId(tmdbId, kind) {
  const key = `${kind}:${tmdbId}`;
  if (imdbIdCache.has(key)) return imdbIdCache.get(key);
  let id = null;
  try {
    const ext = await fetch(`${BASE_URL_TMDB}${kind}/${tmdbId}/external_ids?api_key=${TMDB_KEY}`,
      { signal: AbortSignal.timeout(6000) }).then((r) => r.json());
    id = ext?.imdb_id || null;
  } catch { /* leave null — the caller answers success:false */ }
  imdbIdCache.set(key, id);
  return id;
}

app.get('/api/imdb/trailer', async (req, res) => {
  let imdbId = String(req.query.imdbId || '').trim();
  const want = String(req.query.title || '').trim().toLowerCase();
  const light = String(req.query.def || '') === '480';
  const rank = light ? IMDB_DEF_RANK_LIGHT : IMDB_DEF_RANK;

  if (!imdbId && req.query.tmdbId) {
    const kind = req.query.contentType === 'tv' ? 'tv' : 'movie';
    imdbId = (await tmdbImdbId(String(req.query.tmdbId), kind)) || '';
  }
  if (!/^tt\d+$/.test(imdbId)) {
    return res.json({ success: false, reason: 'pass ?imdbId=tt… or ?tmdbId=' });
  }
  // "No trailer on IMDb" is a normal outcome, not an error — answer 200 with
  // success:false so the browser console stays clean and the caller falls back.
  if (imdbMissCache.has(imdbId)) {
    return res.json({ success: false, reason: 'no-imdb-trailer', cached: true });
  }
  const cacheKey = light ? `${imdbId}:480` : imdbId;
  /* Guard against a wrong id quietly serving the wrong film — on the cached
     answer too, since the id, not the title, is what we keyed on. Compared
     loosely: IMDb writes "Spider-Man: No Way Home" where our rows may hold
     "Spider Man No Way Home", and that's the same film. */
  const loose = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const mismatched = (name) => {
    if (!want || !name) return false;
    const [a, b] = [loose(name), loose(want)];
    return !a.includes(b) && !b.includes(a);
  };

  const cached = imdbGqlCache.get(cacheKey);
  if (cached && cached.expiresAt - 60000 > Date.now()) {
    if (mismatched(cached.name)) {
      return res.status(409).json({ success: false, error: `${imdbId} is "${cached.name}", expected "${req.query.title}"` });
    }
    return res.json({ success: true, ...cached, imdbId, cached: true });
  }

  try {
    const r = await fetch('https://api.graphql.imdb.com/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // IMDb's gateway rejects the request outright without a client name.
        'x-imdb-client-name': 'imdb-web-next',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/137.0 Safari/537.36',
      },
      body: JSON.stringify({ query: IMDB_VIDEO_QUERY, variables: { id: imdbId } }),
      signal: AbortSignal.timeout(10000),   // a trailer is blocking on this — fail fast
    });
    if (!r.ok) return res.status(502).json({ success: false, error: `imdb ${r.status}` });
    const j = await r.json();
    const title = j?.data?.title;
    if (!title) return res.json({ success: false, reason: 'unknown-imdb-id' });

    const name = title.titleText?.text || '';
    if (mismatched(name)) {
      return res.status(409).json({ success: false, error: `${imdbId} is "${name}", expected "${req.query.title}"` });
    }

    // primaryVideos mixes trailers with interviews and clips — keep trailers
    // (and teasers), and prefer one that actually says "official".
    const vids = (title.primaryVideos?.edges || []).map((e) => e.node).filter(Boolean);
    const trailers = vids.filter((v) => /trailer|teaser/i.test(v.contentType?.displayName?.value || ''));
    const pool = trailers.length ? trailers : [];
    const node = pool.find((v) => /official/i.test(v.name?.value || '')) || pool[0];

    const pick = (node?.playbackURLs || [])
      .filter((p) => p.videoMimeType === 'MP4' && p.url)
      .sort((a, b) => (rank[a.videoDefinition] ?? 9) - (rank[b.videoDefinition] ?? 9))[0];

    if (!pick) {
      imdbMissCache.add(imdbId);
      return res.json({ success: false, reason: 'no-imdb-trailer' });
    }

    console.log(`🎬 IMDb trailer ${imdbId} → "${name}" (${node.name?.value || 'trailer'}, ${pick.videoDefinition})`);
    const exp = Number((pick.url.match(/[?&]Expires=(\d+)/) || [])[1] || 0);
    const payload = {
      url: pick.url,
      name,
      videoName: node.name?.value || '',
      videoId: node.id,
      definition: pick.videoDefinition,
      thumbnail: node.thumbnail?.url || null,
      runtime: node.runtime?.value || null,
      expiresAt: exp ? exp * 1000 : null,
    };
    if (payload.expiresAt) imdbGqlCache.set(cacheKey, payload);
    res.json({ success: true, ...payload, imdbId });
  } catch (e) {
    res.status(502).json({ success: false, error: e.message });
  }
});

app.get('/api/mx/hero', async (req, res) => {
  console.log('🎬 MX hero requested');
  try {
    res.json({ success: true, ...(await mxHero()) });
  } catch (e) {
    if (e.name === 'MxUnavailable' || /No SSR state/.test(e.message)) {
      console.warn(`⚠️ MX hero unavailable: ${e.message}`);
      return res.status(503).json({ success: false, unavailable: true, reason: e.message, slides: [] });
    }
    console.error(`❌ MX hero failed: ${e.message}`);
    res.status(502).json({ success: false, error: e.message });
  }
});

app.get('/api/mx/episodes', async (req, res) => {
  const url = req.query.url || '';
  const id = req.query.id || '';
  const type = req.query.type || 'movie';
  if (!url && !id) return res.status(400).json({ success: false, error: 'Pass ?url= or ?id=&type=' });
  console.log(`🎬 MX episodes/detail requested for: ${url || id + '/' + type}`);
  try {
    const data = url
      ? await mxShowEpisodes(url)
      : await mxResolveById(id, type === 'tvshow' || type === 'show' ? 'episode' : type);
    res.json({ success: true, ...data });
  } catch (e) {
    // A dead scraper quota is an availability problem, not a server fault —
    // answer 503 with a reason the frontend can use to just hide MX.
    if (e.name === 'MxUnavailable') {
      console.warn(`⚠️ MX unavailable: ${e.mxReason}`);
      return res.status(503).json({ success: false, unavailable: true, reason: e.mxReason });
    }
    console.error(`❌ MX episodes failed: ${e.message}`);
    res.status(502).json({ success: false, error: e.message });
  }
});

/* A browse/category page as a shelf — e.g. Korean dramas or Anime — in MX's own
   on-page order, which is to say how MX is trending them right now. MX serves
   these SSR pages only to Indian residential IPs (same wall as the hero), so it
   rides mxFetch. Returns lightweight cards; clicking one opens /mx-watch and the
   Playwright resolver turns its webUrl into a real stream, exactly like search. */
function mxMapCard(it) {
  const rel = it.webUrl ? it.webUrl.replace(/^https?:\/\/[^/]+/, '') : null;
  return {
    id: it.id,
    title: it.title,
    type: it.type,                                  // movie | tvshow | episode
    webUrl: rel ? 'https://www.mxplayer.in' + rel : null,
    poster: mxImg(it, ['portrait_large', 'portrait', 'landscape', 'bigpic']),
    thumb: mxImg(it, ['landscape', 'bigpic', 'banner_and_static_bg_desktop', 'portrait_large']),
    year: it.releaseDate ? new Date(it.releaseDate).getFullYear() : null,
    languages: (it.languages || []).map((l) => (typeof l === 'string' ? l : (l && (l.name || l.title || l.language)) || '')).filter(Boolean),
    genres: (it.genres || []).map((g) => (typeof g === 'string' ? g : (g && (g.name || g.title)) || '')).filter(Boolean),
    seasons: it.childCount || it.seasons || null,
  };
}

async function mxBrowse(pathSlug) {
  const clean = String(pathSlug).replace(/^\/+/, '');
  const res = await mxFetch('https://www.mxplayer.in/' + clean);
  const html = await res.text();
  if (/^\s*You have /i.test(html)) throw new MxUnavailable(html.slice(0, 120));
  const blob = mxExtractBlob(html, 'window.__mxs__');
  if (!blob) throw new Error('No SSR state (residential IP required)');
  const state = JSON.parse(blob);
  const ent = state.entities || {};
  const browse = state.browse || {};
  // The browse container is keyed by the page path; fall back to the first one.
  const keys = Object.keys(browse);
  const key = keys.find((k) => k === '/' + clean || k === clean || k.includes(clean)) || keys[0];
  const cont = (key && browse[key]) || {};
  const raw = cont.items || cont.list || cont.contentItems || [];
  const resolve = (x) => {
    if (!x) return null;
    if (typeof x === 'string') return ent[x] || null;
    if (x.id && ent[x.id]) return ent[x.id];
    return x.title ? x : null;
  };
  let items = raw.map(resolve).filter((it) => it && it.title && it.type);
  // Layout shuffle fallback: no container found → take titled film/show entities.
  if (!items.length) items = Object.values(ent).filter((v) => v && v.title && /movie|tvshow/i.test(v.type || ''));
  return { style: cont.style || null, total: cont.total || items.length, items: items.map(mxMapCard) };
}

app.get('/api/mx/shelf', async (req, res) => {
  const pathSlug = String(req.query.path || '').trim();
  if (!pathSlug) return res.status(400).json({ success: false, error: 'Pass ?path=' });
  const lang = String(req.query.lang || '').trim().toLowerCase();
  const limit = Math.min(Number(req.query.limit) || 24, 60);
  console.log(`🎬 MX shelf requested: ${pathSlug}${lang ? ` (${lang})` : ''}`);
  try {
    const data = await mxBrowse(pathSlug);
    let items = data.items;
    if (lang) {
      const hit = items.filter((it) => (it.languages || []).some((l) => l.toLowerCase().includes(lang)));
      if (hit.length) items = hit;          // keep the full list if nothing matches — better than an empty row
    }
    res.json({ success: true, style: data.style, items: items.slice(0, limit) });
  } catch (e) {
    if (e.name === 'MxUnavailable' || /No SSR state/.test(e.message)) {
      console.warn(`⚠️ MX shelf unavailable: ${e.message}`);
      return res.status(503).json({ success: false, unavailable: true, reason: e.message, items: [] });
    }
    console.error(`❌ MX shelf failed: ${e.message}`);
    res.status(502).json({ success: false, error: e.message, items: [] });
  }
});


// =====================================
// 🗃️  YOUTUBE RESULT CACHE — conserve the daily Search-API quota
// The YouTube Data API allows only ~100 searches/day per project (each
// search_list call costs 100 units of the 10k daily budget). Song→video and
// singer→songs mappings are stable, so we cache successful lookups for a week
// and empty results for an hour. This turns repeated identical lookups (same
// song reopened, same artist across tracks, many users) into zero-cost hits.
// =====================================
const ytCache = new Map(); // key -> { value, expires }
const YT_TTL_HIT = 7 * 24 * 60 * 60 * 1000; // 7 days for real results
const YT_TTL_EMPTY = 60 * 60 * 1000;          // 1 hour for "no match"
const YT_CACHE_MAX = 5000;

function ytCacheGet(key) {
  const e = ytCache.get(key);
  if (!e) return undefined;
  if (Date.now() > e.expires) { ytCache.delete(key); return undefined; }
  ytCache.delete(key); ytCache.set(key, e); // refresh LRU recency
  return e.value;
}
function ytCacheSet(key, value, ttl) {
  if (ytCache.size >= YT_CACHE_MAX) {
    const oldest = ytCache.keys().next().value;
    if (oldest !== undefined) ytCache.delete(oldest);
  }
  ytCache.set(key, { value, expires: Date.now() + ttl });
}


// =====================================
// 🎬 YOUTUBE PREVIEW — music video lookup
// Returns { videoId, startSeconds, ytTitle } for the MiniYouTubePlayer
// =====================================
app.get('/api/songs/youtube-preview', async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Missing q parameter' });

  // Serve from cache when possible — no quota spent.
  const cacheKey = `preview:${q.toLowerCase()}`;
  const cached = ytCacheGet(cacheKey);
  if (cached !== undefined) return res.json(cached);

  const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY;
  if (!YOUTUBE_API_KEY) {
    console.error('❌ YOUTUBE_API_KEY not set in environment');
    return res.status(503).json({ error: 'YouTube API not configured' });
  }

  try {
    // Bias the query toward the official upload and fetch enough
    // candidates to score them properly.
    const searchUrl = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoCategoryId=10&maxResults=10&q=${encodeURIComponent(q + ' official video')}&key=${YOUTUBE_API_KEY}`;
    const ytRes = await fetch(searchUrl);
    if (!ytRes.ok) {
      const errText = await ytRes.text();
      console.error(`❌ YouTube API error ${ytRes.status}: ${errText}`);
      // Degrade gracefully (no background video) and DON'T cache a quota
      // error, so it recovers automatically once the quota resets.
      return res.json({ videoId: null });
    }
    const data = await ytRes.json();
    const items = (data.items || []).filter(i => i.id?.videoId && i.snippet?.title);
    if (!items.length) {
      const empty = { videoId: null };
      ytCacheSet(cacheKey, empty, YT_TTL_EMPTY);
      return res.json(empty);
    }

    // ── Score candidates so the real official music video wins ──
    const qTokens = q.toLowerCase().split(/\s+/).filter(w => w.length > 2);
    const scoreItem = (item) => {
      const title = (item.snippet.title || '').toLowerCase();
      const channel = (item.snippet.channelTitle || '').toLowerCase();
      let score = 0;

      // Strong signals of the official upload
      if (/official\s*(music\s*)?video/.test(title)) score += 50;
      else if (/\bofficial\b/.test(title)) score += 30;
      if (/\b(full\s*video|video\s*song)\b/.test(title)) score += 15;
      if (/\bofficial\b/.test(channel)
        || /\b(records|music|series|films|audio)\b/.test(channel)) score += 10;

      // Auto-generated "Topic" channels are audio-only album art —
      // a static image makes a poor background video.
      if (channel.endsWith(' - topic')) score -= 25;

      // Fan uploads / derivatives are not the official video
      if (/\b(cover|remix|slowed|reverb|8d|16d|live|concert|reaction|shorts|status|mashup|karaoke|instrumental|teaser|trailer|dance|choreo|tutorial|ringtone|whatsapp|bgm)\b/.test(title)) score -= 40;
      // Lyric videos are acceptable but rank below the real video
      if (/\b(lyrics?|lyrical)\b/.test(title)) score -= 10;

      // Reward overlap with the actual song title / artist tokens
      qTokens.forEach(t => {
        if (title.includes(t)) score += 4;
        if (channel.includes(t)) score += 3;
      });
      return score;
    };

    const best = items
      .map(i => [scoreItem(i), i])
      .sort((a, b) => b[0] - a[0])[0][1];

    const result = {
      videoId: best.id.videoId,
      ytTitle: best.snippet?.title || q,
      startSeconds: 60,   // skip intro, land near first chorus
    };
    ytCacheSet(cacheKey, result, YT_TTL_HIT);
    return res.json(result);
  } catch (err) {
    console.error('❌ YouTube preview fetch error:', err);
    return res.status(500).json({ error: 'Internal error fetching YouTube preview' });
  }
});


// =====================================
// 🎤 ARTIST RECOMMENDATIONS — more songs by the same singer
// Sourced from the JioSaavn API port, so every card carries a real song id that
// the track page can resolve and play. (This used to slugify YouTube titles into
// Pendujatt-style ids, which only resolved while that scraper existed.)
// =====================================
app.get('/api/songs/singer', async (req, res) => {
  const singerName = (req.query.name || '').trim();
  if (!singerName) return res.status(400).json({ songs: [], error: 'Missing name parameter' });

  // The artist→songs mapping is stable, so reuse the existing result cache.
  const cacheKey = `singer:${singerName.toLowerCase()}`;
  const cached = ytCacheGet(cacheKey);
  if (cached !== undefined) return res.json(cached);

  try {
    // songdata=false: the autocomplete rows carry title, artwork and artists,
    // which is everything a card shows — no per-song lookup needed.
    const results = await searchSongs(singerName, { fullData: false });
    // The same recording comes back once per pressing (the single, the
    // album, a compilation), each with its own id, so deduping on id alone
    // still leaves the card repeated three times. Key on the title instead.
    const seen = new Set();
    const songs = results.filter(s => {
      const key = (s.song || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map(s => ({
      id: s.id,
      title: s.song,
      poster: s.image,
      // A single's album is its own title; repeating it on the card says
      // nothing, so fall back to the artists.
      label: s.album && s.album !== s.song ? s.album : (s.primary_artists || singerName),
      artist: s.primary_artists || s.singers || singerName,
    }));

    console.log(`🎵 Singer recs for "${singerName}": ${songs.length} results`);
    const result = { songs };
    ytCacheSet(cacheKey, result, songs.length ? YT_TTL_HIT : YT_TTL_EMPTY);
    return res.json(result);
  } catch (err) {
    console.error(`❌ Singer recommendations failed for "${singerName}": ${err.message}`);
    return res.status(500).json({ songs: [], error: 'Internal error fetching recommendations' });
  }
});


// =====================================
// 🎧 MUSIC STREAM PROXY — makes JioSaavn audio play in the browser
// saavncdn answers 403 to a request without a jiosaavn.com Referer, and a
// browser can't set one. So the audio is fetched server-side with the right
// headers and re-served same-origin with CORS. A JioSaavn track is a plain
// .mp4 audio file, passed through byte-for-byte with Range support so seeking
// works; the HLS branch remains for any manifest that comes through.
// =====================================
// Pipe a fetch response body to the client, whichever kind of stream it is.
// node-fetch hands back a Node stream while undici/global fetch hands back a
// web one, and Readable.fromWeb() throws ERR_INVALID_ARG_TYPE on the former.
// This file imports fetch from 'node-fetch', so every segment request was
// dying in the catch and answering 502 — no audio or video ever loaded.
function pipeBody(body, res) {
  if (typeof body.pipe === 'function') return body.pipe(res);
  return Readable.fromWeb(body).pipe(res);
}

// saavncdn only serves a request that looks like it came from the JioSaavn site.
const MUSIC_PROXY_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Referer': 'https://www.jiosaavn.com/',
  'Origin': 'https://www.jiosaavn.com',
  'Accept': '*/*',
};

// ?download=<name> turns a stream request into a save. The page normally
// downloads by fetching the bytes and handing the browser a blob, which names
// the file itself; this is for the fallback that just opens the URL, and it is
// what makes that open save the track instead of playing it in a new tab.
// The name is rebuilt from scratch rather than trimmed — a header this ends up
// in must not carry CR/LF or a quote from the query string.
function attachmentName(raw) {
  const cleaned = String(raw || '')
    .normalize('NFKD')
    .replace(/[^\w\s.()-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned || 'track.m4a';
}

// Range-aware byte passthrough — used for segments and for whole audio files.
async function proxyPassthrough(url, req, res) {
  const headers = { ...MUSIC_PROXY_HEADERS };
  if (req.headers.range) headers['Range'] = req.headers.range;
  const r = await fetch(url, { headers });

  res.status(r.status);
  res.set('Access-Control-Allow-Origin', '*');
  if (req.query.download) {
    res.set('Content-Disposition', `attachment; filename="${attachmentName(req.query.download)}"`);
  }
  for (const h of ['content-type', 'content-range', 'accept-ranges']) {
    const v = r.headers.get(h);
    if (v) res.set(h, v);
  }
  // fetch already decompressed the body, so upstream's Content-Length describes
  // the *compressed* bytes. Forwarding it truncates the response at that many
  // bytes — a gzipped page arrives cut off mid-way. Only pass it through when
  // the body was not encoded (media files, which is where seeking needs it).
  if (!r.headers.get('content-encoding')) {
    const cl = r.headers.get('content-length');
    if (cl) res.set('Content-Length', cl);
  }
  if (!r.headers.get('accept-ranges')) res.set('Accept-Ranges', 'bytes');
  res.set('Cache-Control', 'no-store');
  if (!r.body) return res.end();
  return pipeBody(r.body, res);
}

// Only allow proxying JioSaavn's own hosts — never an open relay. Exact host or
// subdomain only; a substring test would also match an attacker-controlled host
// like saavncdn.evil.com.
const MUSIC_PROXY_HOSTS = ['jiosaavn.com', 'saavn.com', 'saavncdn.com'];
function musicProxyAllowed(u) {
  try {
    const host = new URL(u).hostname.toLowerCase();
    return MUSIC_PROXY_HOSTS.some(d => host === d || host.endsWith('.' + d));
  } catch (_) {
    return false;
  }
}

// Rewrite every child URI in an HLS manifest to route back through this proxy.
// /api/gaana/* is the path this lived at while Gaana was a source; it stays as
// an alias so stream URLs already cached in a browser keep playing.
app.get(['/api/music/stream', '/api/gaana/hls'], async (req, res) => {
  const url = req.query.url;
  if (!url || !musicProxyAllowed(url)) return res.status(400).send('Invalid or disallowed url');
  try {
    // The frontend routes every music stream through here, but a JioSaavn
    // track is a plain audio file, not a manifest. Rewriting its bytes as
    // playlist lines would corrupt it, so pass it through byte-for-byte with
    // Range support (seeking needs it).
    if (!/\.m3u8(\?|$)/i.test(url)) return await proxyPassthrough(url, req, res);

    const r = await fetch(url, { headers: MUSIC_PROXY_HEADERS });
    if (!r.ok) {
      console.error(`❌ Music stream proxy upstream ${r.status} for ${url}`);
      return res.status(r.status).send(`Upstream ${r.status}`);
    }
    const text = await r.text();
    const base = new URL(url);

    const rewritten = text.split('\n').map(line => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        // Rewrite URI="..." inside tags like EXT-X-KEY / EXT-X-MAP.
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
          const abs = new URL(uri, base).href;
          return `URI="/api/music/seg?url=${encodeURIComponent(abs)}"`;
        });
      }
      // A media segment or a child playlist line.
      const abs = new URL(t, base).href;
      const isChildManifest = /\.m3u8(\?|$)/i.test(abs);
      const proxyPath = isChildManifest ? '/api/music/stream' : '/api/music/seg';
      return `${proxyPath}?url=${encodeURIComponent(abs)}`;
    }).join('\n');

    res.set('Access-Control-Allow-Origin', '*');
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');
    return res.send(rewritten);
  } catch (e) {
    console.error('❌ Music stream proxy error:', e.message);
    return res.status(502).send('Proxy error');
  }
});

// Stream a single segment (or key / init) through, forwarding Range for byte-range requests.
app.get(['/api/music/seg', '/api/gaana/seg'], async (req, res) => {
  const url = req.query.url;
  if (!url || !musicProxyAllowed(url)) return res.status(400).send('Invalid or disallowed url');
  try {
    await proxyPassthrough(url, req, res);
  } catch (e) {
    console.error('❌ Music segment proxy error:', e.message);
    if (!res.headersSent) return res.status(502).send('Proxy error');
    return res.end();
  }
});


// =====================================
// 🎬 MUX HLS PROXY (StayLive / IPL video)
// Mux enforces a playback restriction on these tokens: the manifest returns
// 200 to a server with no Referer (or an iplt20.com one) and 403 to a browser
// on our domain, which always sends Origin/Referer. So the stream can never be
// played direct from the page — proxy it with the headers Mux accepts and
// re-serve same-origin with CORS.
// =====================================
const MUX_PROXY_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Referer': 'https://www.iplt20.com/',
  'Origin': 'https://www.iplt20.com',
  'Accept': '*/*',
};

// Only Mux hosts — never an open relay. Manifests redirect to *.fastly.mux.com.
function muxProxyAllowed(u) {
  try {
    const host = new URL(u).hostname.toLowerCase();
    return host === 'mux.com' || host.endsWith('.mux.com');
  } catch (_) {
    return false;
  }
}

app.get('/api/mux/hls', async (req, res) => {
  const url = req.query.url;
  if (!url || !muxProxyAllowed(url)) return res.status(400).send('Invalid or disallowed url');
  try {
    const r = await fetch(url, { headers: MUX_PROXY_HEADERS });
    if (!r.ok) {
      console.error(`❌ Mux HLS proxy upstream ${r.status} for ${url}`);
      return res.status(r.status).send(`Upstream ${r.status}`);
    }
    const text = await r.text();
    // Mux redirects the master to a regional host; resolve children against
    // the final URL, not the requested one, or the relative paths break.
    const base = new URL(r.url || url);

    const rewritten = text.split('\n').map(line => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => {
          const abs = new URL(uri, base).href;
          return `URI="/api/mux/seg?url=${encodeURIComponent(abs)}"`;
        });
      }
      const abs = new URL(t, base).href;
      const isChildManifest = /\.m3u8(\?|$)/i.test(abs);
      const proxyPath = isChildManifest ? '/api/mux/hls' : '/api/mux/seg';
      return `${proxyPath}?url=${encodeURIComponent(abs)}`;
    }).join('\n');

    res.set('Access-Control-Allow-Origin', '*');
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    res.set('Cache-Control', 'no-store');
    return res.send(rewritten);
  } catch (e) {
    console.error('❌ Mux HLS proxy error:', e.message);
    return res.status(502).send('Proxy error');
  }
});

app.get('/api/mux/seg', async (req, res) => {
  const url = req.query.url;
  if (!url || !muxProxyAllowed(url)) return res.status(400).send('Invalid or disallowed url');
  try {
    const headers = { ...MUX_PROXY_HEADERS };
    if (req.headers.range) headers['Range'] = req.headers.range;
    const r = await fetch(url, { headers });

    res.status(r.status);
    res.set('Access-Control-Allow-Origin', '*');
    const ct = r.headers.get('content-type');
    if (ct) res.set('Content-Type', ct);
    const cr = r.headers.get('content-range');
    if (cr) res.set('Content-Range', cr);
    const cl = r.headers.get('content-length');
    if (cl) res.set('Content-Length', cl);
    res.set('Accept-Ranges', 'bytes');

    // Stream through instead of buffering the segment in memory.
    if (!r.body) return res.end();
    pipeBody(r.body, res);
  } catch (e) {
    console.error('❌ Mux segment proxy error:', e.message);
    if (!res.headersSent) return res.status(502).send('Proxy error');
    return res.end();
  }
});

// Wrap a Mux URL so the browser fetches it through our proxy instead of direct.
// Absolute, because the player runs on the frontend's origin, not this one.
function toMuxProxyUrl(req, m3u8) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  return `${proto}://${req.get('host')}/api/mux/hls?url=${encodeURIComponent(m3u8)}`;
}

// =====================================
// 📡 DYNAMIC M3U8 STREAM EXTRACTOR
// Runs the stealth Playwright scraper behind the scenes
// without spawning desktop frames on Render.
// =====================================
// BCCI video pages serve the file directly now: the main player is a plain
// <video id="mypagePlayers"> with a <source> pointing at an S3 mp4. The
// Playwright scraper still looks for a Brightcove id in JSON — "mediaId": "…" —
// which the page stopped emitting; it's data-mediaId="…" on the playlist items
// today. So extraction found nothing and every BCCI clip failed with the
// scraper's catch-all "Stream extraction timed out", which is what it prints
// whenever it comes back empty, timeout or not.
//
// Read the page and take the <source>. No browser, no policy key: a GET and a
// regex, in about a second. The scraper stays as the fallback for everything
// else, and for BCCI pages that don't match this shape.
/* The rebuilt bcci.tv hosts its video on Mux. A video page server-renders
   the player's props, playbackUrl among them — an HLS master at
   stream.mux.com with a signed token good for about a day — so it reads
   straight out of the HTML: no browser, about a second. Kept a while, well
   inside the token's life. */
const _bcciPlayCache = new Map();   // page → { at, url }
async function bcciPlaybackUrl(pageUrl) {
  const hit = _bcciPlayCache.get(pageUrl);
  if (hit && Date.now() - hit.at < 3 * 3600e3) return hit.url;
  const r = await fetch(pageUrl, { headers: { 'User-Agent': BCCI_HL_UA, Accept: 'text/html' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`bcci.tv answered ${r.status}`);
  const html = await r.text();
  const m = html.match(/\\?"playbackUrl\\?"\s*:\s*\\?"(https:\/\/stream\.mux\.com\/[^"\\]+)/)
    || html.match(/(https:\/\/stream\.mux\.com\/[A-Za-z0-9]+\.m3u8\?token=[A-Za-z0-9._-]+)/);
  const url = m ? m[1].replace(/\\u0026/g, '&') : null;
  if (url) {
    _bcciPlayCache.set(pageUrl, { at: Date.now(), url });
    if (_bcciPlayCache.size > 500) _bcciPlayCache.delete(_bcciPlayCache.keys().next().value);
  }
  return url;
}

/* A BCCI video page → its stream, for the highlight players. Only bcci.tv
   video pages: this is not a general fetcher. */
app.get('/api/bcci/play', async (req, res) => {
  const page = String(req.query.url || '');
  let ok = false;
  try { const u = new URL(page); ok = /(^|\.)bcci\.tv$/i.test(u.hostname) && /^\/videos\//.test(u.pathname); } catch { ok = false; }
  if (!ok) return res.status(400).json({ success: false, error: 'Not a bcci.tv video page' });
  try {
    const url = await bcciPlaybackUrl(page);
    if (!url) return res.status(404).json({ success: false, error: 'No stream on that page' });
    res.json({ success: true, url });
  } catch (e) {
    console.warn('[bcci] play failed:', e.message);
    res.status(502).json({ success: false, error: e.message });
  }
});

async function bcciDirectMp4(pageUrl) {
  const r = await withTimeout(fetch(pageUrl, {
    redirect: 'follow',            // /bccilink/videos/<code> → /video/<id>/<slug>
    headers: { 'User-Agent': BCCI_HEADERS['User-Agent'], 'Referer': 'https://www.bcci.tv/' },
  }), 12000);
  if (!r.ok) return null;
  const html = await r.text();

  // The page also lists related clips, each with its own mp4 — so anchor on
  // the main player rather than taking the first mp4 on the page, or every
  // video resolves to whatever happens to be top of the sidebar.
  const player = html.indexOf('id="mypagePlayers"');
  if (player !== -1) {
    const m = html.slice(player).match(/<source\s+src="([^"]+\.mp4[^"]*)"/i);
    if (m) return m[1];
  }
  // Fall back to the poster, which embeds the same media id:
  // .../output/input/<mediaId>-<ts>.jpg
  const poster = html.match(/poster="[^"]*\/(\d{10,})-\d+\.jpg"/i);
  if (poster) {
    return `https://brightcove-videos-bcci-ipl.s3.ap-south-1.amazonaws.com/videos-BCCI/${poster[1]}.mp4`;
  }
  return null;
}

app.get('/api/get-stream', async (req, res) => {
  let targetUrl = req.query.url || '';
  try { targetUrl = decodeURIComponent(targetUrl).trim(); } catch { }

  if (!targetUrl) {
    return res.status(400).json({ success: false, error: 'Missing ?url= parameter' });
  }

  console.log(`📡 Stream extraction requested for: ${targetUrl}`);

  if (/(^|\.)bcci\.tv$/i.test((() => { try { return new URL(targetUrl).hostname; } catch { return ''; } })())) {
    try {
      // The rebuilt site: its Mux stream, read from the page.
      const mux = await bcciPlaybackUrl(targetUrl).catch(() => null);
      if (mux) return res.json({ success: true, url: mux, source: 'bcci:mux' });
      const mp4 = await bcciDirectMp4(targetUrl);
      if (mp4) {
        console.log(`✅ bcci direct mp4: ${mp4}`);
        return res.json({ success: true, url: mp4, source: 'bcci:source-tag' });
      }
      console.warn('⚠️  bcci page had no <source> mp4, falling back to scraper');
    } catch (e) {
      console.warn('⚠️  bcci direct extraction failed, falling back:', e.message);
    }
  }

  // Adjusting target to look into your scrapers folder ('./scrapers/index.py')
  const pythonProcess = spawn('python3', ['./scrapers/index.py', targetUrl]);

  let output = '';
  let errorOutput = '';

  pythonProcess.stdout.on('data', (data) => { output += data.toString(); });
  pythonProcess.stderr.on('data', (data) => { errorOutput += data.toString(); });

  pythonProcess.on('close', (code) => {
    const cleanOutput = output.trim();

    if (code !== 0 || !cleanOutput || cleanOutput.toLowerCase().includes('error')) {
      console.error(`❌ Scraper script failed with exit code ${code}`);
      if (errorOutput) console.error(`🐍 Python stderr layout:\n${errorOutput}`);
      return res.status(502).json({
        success: false,
        error: 'Could not extract dynamic streaming manifest link behind compliance walls.',
        details: errorOutput || cleanOutput
      });
    }

    // Mux tokens are domain-restricted, so hand back the proxied URL — the
    // raw one 403s in the browser. Everything else plays direct.
    const finalUrl = muxProxyAllowed(cleanOutput)
      ? toMuxProxyUrl(req, cleanOutput)
      : cleanOutput;

    console.log(`✅ Successfully extracted fresh token manifest: ${finalUrl}`);
    return res.json({ success: true, url: finalUrl });
  });
});

// -------------------- Test route --------------------
// =====================================
// 🖨️  SELF-HOSTED PRERENDER
// Crawlers don't run our JS, so they'd see index.html's empty <div>. Render the
// page here with the Chromium this box already has and hand back finished HTML.
// This replaces prerender.io — same job, no subscription.
//
// Only ever renders our own site: this endpoint is public, and a renderer that
// fetches arbitrary URLs is an open proxy into anything the host can reach,
// including Render's internal network.
// =====================================
const RENDER_ALLOWED_ORIGINS = [
  (process.env.SITE_ORIGIN || 'https://www.1anchormovies.buzz').replace(/\/$/, ''),
  'https://www.1anchormovies.buzz',
  'https://1anchormovies.buzz',
];

// Third parties that only add latency to a render a crawler will read as text,
// and that keep the connection count up so the page never looks "idle".
const AD_ANALYTICS_HOSTS = /doubleclick\.net|googlesyndication\.com|google-analytics\.com|googletagmanager\.com|adservice\.google|facebook\.net|connect\.facebook|popads|popcash|adsystem|amazon-adsystem|taboola|outbrain|hotjar|clarity\.ms|sentry\.io/i;

function renderTargetAllowed(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    return RENDER_ALLOWED_ORIGINS.includes(url.origin);
  } catch (_) {
    return false;
  }
}

// One browser, reused. Launching Chromium per request would blow the memory
// budget on a 512 MB host; closing it when idle gives the RAM back between the
// bursts of crawling this actually sees.
let _renderBrowser = null;
let _renderIdleTimer = null;
let _rendersInFlight = 0;
const RENDER_IDLE_MS = 5 * 60 * 1000;
const RENDER_MAX_CONCURRENT = 2;

function _touchRenderBrowser() {
  clearTimeout(_renderIdleTimer);
  _renderIdleTimer = setTimeout(async () => {
    if (_rendersInFlight > 0) return _touchRenderBrowser();
    const b = _renderBrowser;
    _renderBrowser = null;
    try { await b?.close(); } catch (_) { }
    console.log('🖨️  prerender browser closed (idle)');
  }, RENDER_IDLE_MS);
}

// Find a Chrome this host actually has.
//
// Puppeteer downloads its own during build into ~/.cache/puppeteer, but Render
// doesn't carry that directory into the runtime container, so at request time
// it's gone and launch() fails with "Could not find Chrome". Playwright's copy
// does survive, because PLAYWRIGHT_BROWSERS_PATH points inside the project — so
// fall back to that. It's an ordinary Chrome build; Puppeteer can drive it.
let _chromePathCache;
function findChromeExecutable() {
  if (_chromePathCache !== undefined) return _chromePathCache;

  const candidates = [];
  const own = getChromiumPath();          // /app/pw-browsers or PUPPETEER_CACHE_DIR
  if (own) candidates.push(own);

  const pw = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (pw) {
    try {
      // chromium-<rev>/chrome-linux/chrome — prefer full Chrome over
      // headless_shell, which Puppeteer can't drive the same way.
      const found = execSync(
        `find ${pw} -type f -name chrome -path '*chrome-linux*' 2>/dev/null | head -n 1`
      ).toString().trim();
      if (found) candidates.push(found);
    } catch (_) { /* nothing there */ }
  }

  _chromePathCache = candidates.find(p => { try { return fs.existsSync(p); } catch { return false; } }) || null;
  console.log(`🖨️  chrome executable: ${_chromePathCache || 'puppeteer default (bundled)'}`);
  return _chromePathCache;
}

async function getRenderBrowser() {
  if (_renderBrowser && _renderBrowser.isConnected()) {
    _touchRenderBrowser();
    return _renderBrowser;
  }
  _renderBrowser = await puppeteer.launch({
    headless: true,
    executablePath: findChromeExecutable() || undefined,
    // Same args the BookMyShow scrape already runs with on this host.
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--single-process'],
  });
  _touchRenderBrowser();
  console.log('🖨️  prerender browser launched');
  return _renderBrowser;
}

// Rendering is slow — tens of seconds cold, and the caller can only wait so long
// before it gives up and serves the crawler an empty shell. Keep finished HTML
// briefly so the second crawl of a page is instant instead of paying again.
// Small on purpose: this shares 512 MB with everything else.
const _renderCache = new Map();   // url -> { html, ts }
const RENDER_CACHE_MS = 5 * 60 * 1000;
const RENDER_CACHE_MAX = 60;

function renderCacheGet(url) {
  const hit = _renderCache.get(url);
  if (!hit) return null;
  if (Date.now() - hit.ts > RENDER_CACHE_MS) { _renderCache.delete(url); return null; }
  return hit.html;
}

function renderCacheSet(url, html) {
  if (_renderCache.size >= RENDER_CACHE_MAX) {
    // Oldest first — Map keeps insertion order.
    _renderCache.delete(_renderCache.keys().next().value);
  }
  _renderCache.set(url, { html, ts: Date.now() });
}

// =====================================
// 📋 SCORECARD FOR THE SNAPSHOT
// The snapshot used to carry a correct <title> and JSON-LD over ~200 characters
// of body text: nav plus the word "Advertisement". The scorecard is fetched by
// the client and paints after we've already taken the picture, and waiting for
// it is a bad trade — it's the slowest thing on the page, and on a cold instance
// it may never arrive inside the timeout.
//
// So fetch the same feed the page fetches, server-side, and write it into the
// snapshot as markup. Note this is the *same data the user sees* once the client
// finishes; we're making the crawler's copy match the reader's, which is the
// line that separates dynamic rendering from cloaking. Don't put anything here
// that the page itself wouldn't show.
// =====================================
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

// IPL and international live in different namespaces, and the ids collide:
// 2417 is RCB v SRH on the IPL feed and an unrelated domestic fixture on
// scores.bcci.tv/feeds. Always pair an id with the source it came from.
// A slow feed must not hold the render open: the caller times out long before
// these would. fetchIPL takes no abort signal, so bound both paths from outside
// rather than only the one whose fetch we own.
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('feed timeout')), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/* One request returns the whole match — every innings, both squads — where the
   old endpoint took one innings at a time. Cached briefly so asking for four
   innings does not fetch the same document four times. */
const _scorecardCache = new Map();
async function bcciScorecard(gid) {
  const hit = _scorecardCache.get(gid);
  if (hit && Date.now() - hit.ts < 15000) return hit.data;
  const r = await withTimeout(fetch(`${BCCI_STATS}/${encodeURIComponent(gid)}/scorecard`,
    { headers: BCCI_HEADERS }), 12000);
  if (!r.ok) return null;
  const data = await r.json();
  _scorecardCache.set(gid, { data, ts: Date.now() });
  if (_scorecardCache.size > 200) _scorecardCache.delete(_scorecardCache.keys().next().value);
  return data;
}

/* stats.bcci.tv gives ids where the page wants names, and snake_case where the
   page reads PascalCase — so an innings is translated into the card shape the
   match centre already renders, rather than rewriting the match centre. */
function bcciInningsToCard(inn, playersById) {
  const nameOf = (id) => {
    const p = playersById.get(String(id));
    return p ? (p.known_as || p.name || p.short_name || '') : '';
  };
  return {
    Extras: [{
      Byes: inn.byes ?? 0, LegByes: inn.legbyes ?? 0, Wides: inn.wides ?? 0,
      NoBalls: inn.noballs ?? 0, Penalty: inn.penalties ?? 0, Total: inn.extras ?? 0,
    }],
    Total: inn.runs ?? 0,
    Wickets: inn.wickets ?? 0,
    Overs: inn.overs ?? '',
    RunRate: inn.run_rate ?? '',
    BattingTeamID: String(inn.batting_team_id ?? ''),
    BowlingTeamID: String(inn.bowling_team_id ?? ''),
    BattingCard: (inn.batting || []).map((b) => ({
      PlayerName: nameOf(b.player_id),
      BatsmanName: nameOf(b.player_id),
      PlayerID: String(b.player_id ?? ''),
      Runs: b.runs ?? '0', Balls: b.balls_faced ?? '0',
      Fours: b.fours ?? '0', Sixes: b.sixes ?? '0',
      StrikeRate: b.strike_rate ?? '',
      // "b Fernando", "c Mendis b Asitha" — already formatted upstream.
      OutDesc: b.dismissal_str || (b.is_out === '1' ? b.dismissal_name || 'out' : 'not out'),
      HowOut: b.dismissal_str || (b.is_out === '1' ? b.dismissal_name || 'out' : 'not out'),
      IsOut: b.is_out === '1',
      BattingOrder: b.batting_position ?? '',
      Batted: b.batted === 'yes',
    })),
    BowlingCard: (inn.bowling || []).map((b) => ({
      PlayerName: nameOf(b.player_id),
      BowlerName: nameOf(b.player_id),
      PlayerID: String(b.player_id ?? ''),
      Overs: b.overs ?? '', Maidens: b.maidens ?? '0',
      Runs: b.conceded ?? '0', Wickets: b.wickets ?? '0',
      Economy: b.bowling_economy_rate ?? '',
      Wides: b.wides ?? '0', NoBalls: b.noballs ?? '0',
    })),
    FallOfWickets: (inn.fow || []).map((f) => ({
      Runs: f.fow_runs ?? '', Wickets: f.fow_wickets ?? '',
      Overs: f.fow_overs ?? '', PlayerName: nameOf(f.out_player_id),
    })),
    PartnershipScores: [],
    ballCount: Number(inn.balls_bowled ?? 0),
  };
}

async function fetchInnings(type, id, n) {
  try {
    if (type === 'ipl') {
      const data = await withTimeout(fetchIPL(`${id}-Innings${n}.js`), 8000);
      return data?.[`Innings${n}`]?.BattingCard ? data[`Innings${n}`] : null;
    }
    /* bcci.tv/fetch-inning now 404s — the scorecard moved to stats.bcci.tv with
       the rest of the feeds, so the match centre had no data at all. */
    const doc = await bcciScorecard(id);
    const inn = (doc?.innings || []).find((x) => Number(x.innings_number) === Number(n));
    if (!inn || !(inn.batting || []).length) return null;
    const playersById = new Map();
    for (const t of doc.team || []) for (const pl of t.player || []) playersById.set(String(pl.player_id), pl);
    return bcciInningsToCard(inn, playersById);
  } catch (_) {
    return null;
  }
}

function inningsHtml(inn, n) {
  const ex = (inn.Extras || [])[0] || {};
  const bat = (inn.BattingCard || []).filter(b => b.PlayingOrder != null || Number(b.Balls) > 0);
  const bowl = (inn.BowlingCard || []).filter(b => Number(b.TotalLegalBallsBowled) > 0 || Number(b.Overs) > 0);
  const fow = inn.FallOfWickets || [];

  const rows = bat.map(b => `<tr><td>${esc(b.PlayerName).trim()}</td><td>${esc(b.OutDesc || 'not out')}</td>`
    + `<td>${esc(b.Runs)}</td><td>${esc(b.Balls)}</td><td>${esc(b.Fours)}</td>`
    + `<td>${esc(b.Sixes)}</td><td>${esc(b.StrikeRate)}</td></tr>`).join('');

  const bowlRows = bowl.map(b => `<tr><td>${esc(b.PlayerName).trim()}</td><td>${esc(b.Overs)}</td>`
    + `<td>${esc(b.Maidens)}</td><td>${esc(b.Runs)}</td><td>${esc(b.Wickets)}</td>`
    + `<td>${esc(b.Economy)}</td></tr>`).join('');

  const fowText = fow.map(w => `${esc(w.Score)} ${esc(w.PlayerName)}`).join(', ');

  return `<section class="seo-innings">`
    + `<h2>${esc(ex.BattingTeamName || `Innings ${n}`)} innings${ex.Total ? ` — ${esc(ex.Total)}` : ''}</h2>`
    + (ex.BowlingTeamName ? `<p>${esc(ex.BattingTeamName)} batting, ${esc(ex.BowlingTeamName)} bowling.`
      + ` Run rate ${esc(ex.CurrentRunRate)}. Extras ${esc(ex.TotalExtras)}`
      + ` (b ${esc(ex.Byes)}, lb ${esc(ex.LegByes)}, w ${esc(ex.Wides)}, nb ${esc(ex.NoBalls)}).</p>` : '')
    + `<h3>Batting</h3><table><thead><tr><th>Batter</th><th>Dismissal</th><th>R</th>`
    + `<th>B</th><th>4s</th><th>6s</th><th>SR</th></tr></thead><tbody>${rows}</tbody></table>`
    + `<h3>Bowling</h3><table><thead><tr><th>Bowler</th><th>O</th><th>M</th><th>R</th>`
    + `<th>W</th><th>Econ</th></tr></thead><tbody>${bowlRows}</tbody></table>`
    + (fowText ? `<h3>Fall of wickets</h3><p>${fowText}</p>` : '')
    + `</section>`;
}

async function buildScorecardHtml(type, id, slug = '') {
  // Only Tests have a third and fourth innings, and every limited-overs match
  // has a second — so "fetch 3 and 4 if 2 exists" would mean four requests for
  // every IPL game to find two empties. The slug already says the format.
  const isTest = /-test-/.test(slug);
  const innings = await Promise.all(
    (isTest ? [1, 2, 3, 4] : [1, 2]).map(n => fetchInnings(type, id, n)),
  );
  const parts = innings.map((inn, i) => (inn ? inningsHtml(inn, i + 1) : '')).filter(Boolean);
  if (!parts.length) return '';
  return `<div id="seo-scorecard">${parts.join('')}</div>`;
}

app.get('/api/render', async (req, res) => {
  const target = req.query.url;
  if (!target || !renderTargetAllowed(target)) {
    return res.status(400).send('Invalid or disallowed url');
  }

  const cached = renderCacheGet(target);
  if (cached) {
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('X-Render-Cache', 'HIT');
    res.set('Cache-Control', 'public, max-age=0, s-maxage=120, stale-while-revalidate=600');
    return res.send(cached);
  }

  if (_rendersInFlight >= RENDER_MAX_CONCURRENT) {
    // Shed load rather than OOM the box; the caller falls back to the SPA.
    return res.status(503).send('Renderer busy');
  }

  _rendersInFlight++;
  let page;
  try {
    const browser = await getRenderBrowser();
    page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (compatible; SelfHostedPrerender/1.0)');
    await page.setViewport({ width: 1280, height: 900 });

    // Images and fonts cost time and memory and never reach a crawler anyway —
    // it reads markup. Stylesheets are dropped for the same reason. Ads and
    // analytics are dropped too: they're pure latency here, and they're a big
    // part of why the network never falls quiet on these pages.
    await page.setRequestInterception(true);
    page.on('request', r => {
      const type = r.resourceType();
      if (type === 'image' || type === 'font' || type === 'media' || type === 'stylesheet') return r.abort();
      if (AD_ANALYTICS_HOSTS.test(r.url())) return r.abort();
      return r.continue();
    });

    // Not networkidle2: these pages poll live scores on a timer, so the network
    // never goes quiet and navigation just times out. Wait for the DOM, then for
    // the app to actually put text on the page — that's the thing we're here for.
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 20000 });

    // Wait for the page's own <link rel="canonical">, not merely for text.
    //
    // "Has text" was satisfied by the word "Loading match…", so the snapshot was
    // taken mid-fetch: the crawler got a spinner, the site-wide default title and
    // no structured data. Every page we publish for search sets a canonical
    // through Helmet, and the match page's loading branch returns before that —
    // so its presence means the real page has rendered, not a placeholder.
    await page.waitForFunction(
      () => {
        if (!document.querySelector('link[rel="canonical"]')) return false;
        /* A page that fetches a list sets this while it is still fetching. Both
           tests below pass on its first paint — canonical present, root has the
           word "Loading" in it — so without this the crawler was handed an empty
           collection page. Pages that never set the flag are unaffected. */
        if (document.documentElement.dataset.prerender === 'loading') return false;
        const root = document.querySelector('#root, #app');
        return !!root && root.innerText.trim().length > 0;
      },
      { timeout: 15000, polling: 300 },
    ).catch(() => {
      // Return whatever rendered rather than 502 — but say so, because this
      // means the crawler is getting a page we didn't intend to publish.
      console.warn('⚠️  prerender: no canonical after 15s (placeholder?):', target);
    });
    // Small settle so data arriving just after first paint makes the snapshot.
    await new Promise(r => setTimeout(r, 700));

    let html = await page.content();

    // If this is a match page, make sure the snapshot actually contains the
    // scorecard rather than whatever had painted by the time we looked. Only
    // inject when the client hasn't already rendered one, so a fast render
    // stays the source of truth and we never publish it twice.
    const slugMatch = new URL(target).pathname.match(/^\/match\/(.+)$/);
    const parsed = slugMatch ? parseMatchSlug(slugMatch[1]) : null;
    if (parsed && !/id=["']seo-scorecard["']/.test(html)) {
      try {
        const card = await buildScorecardHtml(parsed.type, parsed.id, slugMatch[1]);
        if (card && html.includes('</body>')) {
          html = html.replace('</body>', `${card}</body>`);
        } else if (card) {
          html += card;
        }
      } catch (e) {
        // A missing scorecard is worse SEO, not a broken page — serve the rest.
        console.warn('⚠️  prerender: scorecard injection failed:', e.message);
      }
    }

    // A snapshot with no canonical is a placeholder — a spinner still carrying
    // index.html's site-wide title. Serving that is worse than serving nothing:
    // the crawler would index a loading screen under the wrong title, where the
    // shell at least lets Google render the page itself. Don't return it, and
    // don't cache it for the next five minutes either.
    if (!/rel=["']canonical["']/.test(html)) {
      console.warn('⚠️  prerender: incomplete render, not serving:', target);
      return res.status(502).type('text/plain').send('Render incomplete: page did not finish loading');
    }

    renderCacheSet(target, html);
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('X-Render-Cache', 'MISS');
    // Short: a live scorecard goes stale in minutes, but repeat crawls in the
    // same burst shouldn't each cost a render.
    res.set('Cache-Control', 'public, max-age=0, s-maxage=120, stale-while-revalidate=600');
    return res.send(html);
  } catch (e) {
    console.error('❌ prerender:', e.message);
    // Say why. A bare "Render failed" is indistinguishable between "Chrome isn't
    // installed", "the page timed out" and "the site is down", and the caller
    // (edge middleware) only ever sees this response, never the log.
    _renderBrowser = null;   // A dead browser shouldn't be handed to the next request.
    return res.status(502).type('text/plain').send(`Render failed: ${e.message}`);
  } finally {
    try { await page?.close(); } catch (_) { }
    _rendersInFlight--;
  }
});

// =====================================
// 🔗 MATCH SLUGS
// Match pages used to be /match-center/<base64 of the whole match object>. That
// URL says nothing to a reader or to Google, and it changes whenever any field
// in the payload does — a new URL for the same match every time a score moves,
// which is duplicate content and wasted crawl budget. A slug is stable for the
// life of the fixture and reads as what it is.
// =====================================
function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// The id is last so it can be read back without ambiguity, whatever the teams
// are called: england-vs-india-3rd-odi-19-jul-2026-bcci-2119
function buildMatchSlug({ home, away, extra, date, type, id }) {
  return [slugify(home), 'vs', slugify(away), slugify(extra), slugify(date), type, id]
    .filter(Boolean).join('-');
}

function parseMatchSlug(slug) {
  const m = String(slug || '').match(/-(ipl|bcci)-(\d+)$/);
  return m ? { type: m[1], id: m[2] } : null;
}

// Normalise one BCCI row into the slug + the payload the match page renders.
function bcciMatchEntry(m) {
  const home = m.HomeTeamName || m.FirstBattingTeamName || '';
  const away = m.AwayTeamName || m.SecondBattingTeamName || '';
  if (!m.MatchID || !home || !away) return null;
  return {
    slug: buildMatchSlug({
      home, away, extra: m.MatchOrder, date: m.MatchDateNew || m.MatchDate,
      type: 'bcci', id: m.MatchID,
    }),
    lastmod: m.MatchDate || null,
    status: m.MatchStatus || '',
    payload: {
      sport: 'cricket',
      type: 'bcci',
      matchId: String(m.MatchID),
      homeCode: m.FirstBattingTeamCode || home.slice(0, 3).toUpperCase(),
      awayCode: m.SecondBattingTeamCode || away.slice(0, 3).toUpperCase(),
      leagueLabel: m.CompetitionName || 'India Cricket',
      matchData: {
        MatchID: m.MatchID, CompetitionID: m.CompetitionID,
        CompetitionName: m.CompetitionName, MatchOrder: m.MatchOrder,
        MatchDate: m.MatchDate, MatchTime: m.MatchTime, MatchType: m.MatchType,
        GroundName: m.GroundName, HomeTeamName: home, AwayTeamName: away,
      },
    },
  };
}

function iplMatchEntry(m) {
  if (!m.smMatchId || !m.team1 || !m.team2) return null;
  return {
    slug: buildMatchSlug({
      home: m.team1, away: m.team2,
      extra: m.matchNum ? `match-${m.matchNum}` : '',
      date: m.matchDate, type: 'ipl', id: m.smMatchId,
    }),
    lastmod: null,
    status: m.status || '',
    payload: {
      sport: 'cricket',
      type: 'ipl',
      matchId: String(m.smMatchId),
      homeCode: m.team1,
      awayCode: m.team2,
      leagueLabel: 'Indian Premier League 2026',
      matchData: {
        MatchID: m.smMatchId, CompetitionName: 'Indian Premier League 2026',
        MatchOrder: m.matchNum ? `Match ${m.matchNum}` : '',
        MatchDate: m.matchDate, MatchTime: m.time,
        GroundName: m.venue, HomeTeamName: m.team1, AwayTeamName: m.team2,
      },
    },
  };
}

// Fixtures barely change, and gathering them is expensive — the IPL route can
// degrade to scanning a whole season of match ids one by one. Cache per source
// so a page render never waits on that twice.
const _matchEntriesCache = new Map();   // 'bcci' | 'ipl' -> { data, ts }
const MATCH_ENTRIES_TTL = 10 * 60 * 1000;

async function bcciEntries() {
  const out = [];
  /* Same move as the routes above: scores2 is gone, stats.bcci.tv replaces it.
     This is why the sitemap listed no matches at all — every fixture URL we
     publish for search comes through here. */
  const feeds = [
    ['live_scores/', 'live_scores'],
    [`fixtures/?team_id=${BCCI_INDIA_MEN}`, 'match'],
    [`results/?team_id=${BCCI_INDIA_MEN}`, 'match'],
  ];
  await Promise.all(feeds.map(async ([path, key]) => {
    try {
      const url = `${BCCI_STATS}/${path}`;
      const r = await fetch(url, { headers: BCCI_HEADERS, signal: AbortSignal.timeout(20000) });
      if (!r.ok) return;
      const j = await r.json();
      for (const raw of (j?.[key] || [])) {
        const row = bcciStatsToLegacy(raw);
        const e = bcciMatchEntry(row);
        if (e) out.push(e);
      }
    } catch (e) {
      console.error(`❌ match entries bcci/${path}:`, e.message);
    }
  }));
  return out;
}

async function iplEntries() {
  const out = [];
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/ipl/2026/all-matches`, {
      signal: AbortSignal.timeout(25000),
    });
    if (!r.ok) throw new Error(`self-fetch responded ${r.status}`);
    const j = await r.json();
    const rows = j?.matches || [];
    if (!rows.length) console.warn('⚠️  match entries ipl: route returned no matches');
    for (const row of rows) {
      const e = iplMatchEntry(row);
      if (e) out.push(e);
    }
  } catch (e) {
    console.error('❌ match entries ipl:', e.message);
  }
  return out;
}

// `types` narrows which feeds are touched. Resolving one match should never cost
// a sweep of every fixture in both competitions — a slug already says which one
// it belongs to, and the IPL sweep alone can mean 100+ upstream requests.
async function collectMatchEntries(types = ['bcci', 'ipl']) {
  const fetchers = { bcci: bcciEntries, ipl: iplEntries };
  const lists = await Promise.all(types.map(async (t) => {
    const hit = _matchEntriesCache.get(t);
    if (hit && Date.now() - hit.ts < MATCH_ENTRIES_TTL) return hit.data;
    const data = await fetchers[t]();
    // Don't cache an empty result — that's an upstream failure, not "no
    // fixtures", and caching it would keep the page broken for ten minutes.
    if (data.length) _matchEntriesCache.set(t, { data, ts: Date.now() });
    return data;
  }));

  // Same fixture can appear in more than one feed (live and recent, say).
  const seen = new Set();
  return lists.flat().filter(e => !seen.has(e.slug) && seen.add(e.slug));
}

// Resolve a slug back to the payload the match page needs.
// Deliberately not /api/match/resolve: "/api/match/:id" is registered far above
// and Express matches in order, so that path resolves as id="resolve" and hits
// the scores feed instead of this handler.
app.get('/api/match-resolve', async (req, res) => {
  const parsed = req.query.slug ? parseMatchSlug(req.query.slug)
    : (req.query.type && req.query.id ? { type: req.query.type, id: String(req.query.id) } : null);
  if (!parsed) return res.status(400).json({ ok: false, error: 'slug, or type and id, required' });

  try {
    // Only the competition the slug names — an IPL sweep to answer a BCCI
    // lookup is what left the match page loading until the renderer gave up.
    const entries = await collectMatchEntries([parsed.type]);
    const hit = entries.find(e => e.payload.type === parsed.type && e.payload.matchId === String(parsed.id));
    if (!hit) return res.status(404).json({ ok: false, error: 'Match not found' });
    res.set('Cache-Control', 'public, max-age=0, s-maxage=300, stale-while-revalidate=600');
    return res.json({ ok: true, slug: hit.slug, payload: hit.payload, status: hit.status });
  } catch (e) {
    console.error('❌ match resolve:', e.message);
    return res.status(502).json({ ok: false, error: 'Could not resolve match' });
  }
});

// =====================================
// 🔎 DYNAMIC SITEMAP
// Served on the site's own domain via a Vercel rewrite (see vercel.json) —
// a sitemap has to live on the host whose URLs it lists.
//
// Generated per request rather than committed as a file: fixtures and posts
// appear the moment they exist, and <lastmod> tells Google what actually
// changed. The static public/sitemap.xml it replaces still pointed at
// 1anchormovies.live and was last touched by hand in 2025.
// =====================================
const SITE_ORIGIN = (process.env.SITE_ORIGIN || 'https://www.1anchormovies.buzz').replace(/\/$/, '');

function xmlEscape(s) {
  return String(s).replace(/[<>&'"]/g, c => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]
  ));
}

function urlEntry({ loc, lastmod, changefreq, priority, image }) {
  return [
    '  <url>',
    `    <loc>${xmlEscape(loc)}</loc>`,
    lastmod ? `    <lastmod>${lastmod}</lastmod>` : '',
    changefreq ? `    <changefreq>${changefreq}</changefreq>` : '',
    priority ? `    <priority>${priority}</priority>` : '',
    /* The poster, so a result can carry the artwork instead of being a line of
       blue text. Only an absolute URL is valid here; a relative one is dropped
       rather than emitted as something a crawler cannot resolve. */
    image && /^https?:\/\//i.test(image)
      ? `    <image:image><image:loc>${xmlEscape(image)}</image:loc></image:image>` : '',
    '  </url>',
  ].filter(Boolean).join('\n');
}

app.get('/sitemap.xml', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    { loc: `${SITE_ORIGIN}/sports`, changefreq: 'hourly', priority: '0.9', lastmod: today },
    { loc: `${SITE_ORIGIN}/blogs`, changefreq: 'daily', priority: '0.8', lastmod: today },
    { loc: `${SITE_ORIGIN}/music`, changefreq: 'daily', priority: '0.7', lastmod: today },
  ];

  // ── Blog posts (original writing — the pages most worth indexing) ──
  try {
    const { data, error } = await supabase
      .from('blogs')
      .select('slug, created_at, updated_at')
      .order('created_at', { ascending: false })
      .limit(1000);
    if (error) throw error;
    for (const b of data || []) {
      if (!b.slug) continue;
      const changed = b.updated_at || b.created_at;
      urls.push({
        loc: `${SITE_ORIGIN}/blogs/${encodeURIComponent(b.slug)}`,
        lastmod: changed ? new Date(changed).toISOString().slice(0, 10) : undefined,
        changefreq: 'weekly',
        priority: '0.7',
      });
    }
  } catch (e) {
    // A sitemap missing a section beats a 500 that tells Google nothing.
    console.error('❌ sitemap blogs:', e.message);
  }

  /* ── Language collections ──
     Six pages that gather the catalogue by language. They rank for the queries
     a person actually types when they have no particular film in mind
     ("kannada movies 2026"), and they give the crawler a path into the 1700
     title pages below, which otherwise hang off nothing. */
  for (const lang of ['Hindi', 'Telugu', 'Tamil', 'Kannada', 'Malayalam', 'English']) {
    urls.push({
      loc: `${SITE_ORIGIN}/category/${encodeURIComponent(lang)}`,
      lastmod: today, changefreq: 'daily', priority: '0.8',
    });
  }

  // ── Download pages (the movies table) ──
  try {
    const { data, error } = await supabase
      .from('movies')
      .select('slug, poster, created_at')
      .order('created_at', { ascending: false })
      .limit(5000);
    if (error) throw error;
    for (const m of data || []) {
      if (!m.slug) continue;
      urls.push({
        loc: `${SITE_ORIGIN}/movie/${encodeURIComponent(m.slug)}`,
        lastmod: m.created_at ? new Date(m.created_at).toISOString().slice(0, 10) : undefined,
        changefreq: 'weekly',
        priority: '0.6',
        image: m.poster || undefined,
      });
    }
  } catch (e) {
    console.error('❌ sitemap movie pages:', e.message);
  }

  // ── Title pages (every watch page in the library) ──
  // These were never listed, so nothing in the catalogue was discoverable from
  // search at all: a title existed only for someone who already knew the slug.
  // Newest first, because that is what a crawl budget should reach soonest.
  try {
    const { data, error } = await supabase
      .from('watch_html')
      // No updated_at on this table — asking for one 400s and drops the whole
      // section, which is how a sitemap silently loses every title page.
      .select('slug, poster, created_at')
      .order('created_at', { ascending: false })
      .limit(5000);
    if (error) throw error;
    for (const w of data || []) {
      if (!w.slug) continue;
      const changed = w.created_at;
      urls.push({
        loc: `${SITE_ORIGIN}/watch/${encodeURIComponent(w.slug)}`,
        lastmod: changed ? new Date(changed).toISOString().slice(0, 10) : undefined,
        // A series gains episodes; a film is finished. Weekly is the honest
        // middle without claiming a freshness we cannot back up.
        changefreq: 'weekly',
        priority: '0.7',
        image: w.poster || undefined,
      });
    }
  } catch (e) {
    console.error('❌ sitemap watch pages:', e.message);
  }

  /* ── Fresh releases streamed from other sites ──
     Titles we do not host ourselves but render and play from the providers
     (1TamilMV, HDHub4u, India4Movies), matched to TMDB. Their /watch/<slug>
     pages are real, watchable and worth indexing — without this, only our own
     uploads were in the sitemap and these ranked nowhere. Deduped below
     against the title pages already listed. */
  try {
    for (const f of freshItems()) {
      if (!f.slug) continue;
      urls.push({
        loc: `${SITE_ORIGIN}/watch/${encodeURIComponent(f.slug)}`,
        lastmod: today,
        changefreq: 'weekly',
        priority: '0.6',
        image: f.poster || undefined,
      });
    }
  } catch (e) {
    console.error('❌ sitemap fresh releases:', e.message);
  }

  // ── Matches (IPL + India/international) ──
  // The point of generating this per request: a fixture is listed the moment the
  // feed knows about it, so a live match is discoverable while it's still on.
  try {
    for (const e of await collectMatchEntries()) {
      const live = /live|progress/i.test(e.status);
      urls.push({
        loc: `${SITE_ORIGIN}/match/${e.slug}`,
        lastmod: e.lastmod || today,
        // A live scorecard changes by the minute; a finished one never will.
        changefreq: live ? 'hourly' : /complete|result|abandon/i.test(e.status) ? 'monthly' : 'daily',
        priority: live ? '0.9' : '0.6',
      });
    }
  } catch (e) {
    console.error('❌ sitemap matches:', e.message);
  }

  /* A title in both the movies and watch_html tables was listed at /movie/<slug>
     AND /watch/<slug> — the same content under two URLs, which Google reports as
     "Duplicate without user-selected canonical". The watch page is the primary
     one (player + full metadata + JSON-LD), so drop the /movie/ twin when a
     /watch/ exists for that slug. */
  // A /watch/<slug> can now come from both watch_html and fresh releases; keep each once.
  {
    // Keep the FIRST of a slug (watch_html, our own upload, listed before the
    // fresh releases); drop a later fresh duplicate of it.
    const seenWatch = new Set();
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i];
      if (!u.loc.includes('/watch/')) continue;
      let slug = u.loc.split('/watch/')[1];
      try { slug = decodeURIComponent(slug); } catch { /* raw */ }
      if (seenWatch.has(slug)) { urls.splice(i, 1); i--; } else seenWatch.add(slug);
    }
  }
  const watchSlugs = new Set(
    urls.filter((u) => u.loc.includes('/watch/'))
      .map((u) => { try { return decodeURIComponent(u.loc.split('/watch/')[1]); } catch { return u.loc.split('/watch/')[1]; } })
  );
  const deduped = urls.filter((u) => {
    if (!u.loc.includes('/movie/')) return true;
    let slug = u.loc.split('/movie/')[1];
    try { slug = decodeURIComponent(slug); } catch { /* keep raw */ }
    return !watchSlugs.has(slug);
  });

  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"'
    + ' xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    ...deduped.map(urlEntry),
    '</urlset>',
  ].join('\n');

  res.set('Content-Type', 'application/xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=0, s-maxage=900, stale-while-revalidate=3600');
  return res.send(body);
});

/* ─────────────────────────────────────────────────────────────────────
   New-upload notifications.

   Search is a slow and, for this catalogue, unreliable way to be found. A
   visitor who agrees to be told when something lands comes back on every
   upload without anyone's ranking algorithm in the way — which is the only
   audience that is really ours.

   Note this deliberately does NOT use public/service-worker.js: that file is
   an ad network's push script, and registering it would hand our visitors'
   push subscriptions to them. Ours lives at /push-sw.js.
   ───────────────────────────────────────────────────────────────────── */
const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';

/* A subscription is a credential: endpoint plus keys is everything needed to
   push to that device. The rest of this server runs on the anon key, which is
   the key the browser holds too — so storing subscriptions under it would mean
   anyone could list them, or delete every one. This table is therefore reached
   only with the service role, and RLS is left on with no policies so the anon
   key cannot touch it at all. No service key, no push: refusing to start the
   feature is better than running it wide open. */
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabaseAdmin = SERVICE_KEY
  ? createClient(process.env.SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } })
  : null;

const pushReady = !!(VAPID_PUBLIC && VAPID_PRIVATE && supabaseAdmin);
if (pushReady) {
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || SITE_ORIGIN, VAPID_PUBLIC, VAPID_PRIVATE);
} else {
  console.warn('⚠️  push notifications are off — need VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY'
    + ' and SUPABASE_SERVICE_ROLE_KEY'
    + ` (have: ${[VAPID_PUBLIC && 'vapid-public', VAPID_PRIVATE && 'vapid-private',
    supabaseAdmin && 'service-key'].filter(Boolean).join(', ') || 'none'})`);
}

/* The browser needs the public key to subscribe. Served rather than baked into
   the bundle, so rotating the pair does not need a frontend deploy. */
app.get('/api/push/key', (req, res) =>
  res.json({ enabled: pushReady, key: VAPID_PUBLIC }));

app.post('/api/push/subscribe', async (req, res) => {
  if (!pushReady) return res.status(503).json({ success: false, error: 'notifications are not configured' });
  const sub = req.body?.subscription;
  if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
    return res.status(400).json({ success: false, error: 'not a push subscription' });
  }
  try {
    /* Keyed on the endpoint, which is what the browser hands out and what
       identifies the device — re-subscribing must update, never duplicate. */
    const { error } = await supabaseAdmin.from('push_subscriptions').upsert({
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      user_agent: String(req.get('user-agent') || '').slice(0, 300),
      created_at: new Date().toISOString(),
    }, { onConflict: 'endpoint' });
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error('❌ push subscribe:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/api/push/unsubscribe', async (req, res) => {
  if (!pushReady) return res.status(503).json({ success: false, error: 'notifications are not configured' });
  const endpoint = String(req.body?.endpoint || '');
  if (!endpoint) return res.status(400).json({ success: false, error: 'endpoint required' });
  try {
    await supabaseAdmin.from('push_subscriptions').delete().eq('endpoint', endpoint);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

/* Send to everyone, dropping the subscriptions the browser vendor tells us are
   dead. 404/410 means the user uninstalled or revoked; keeping those forever
   turns a broadcast into thousands of pointless requests. */
async function pushToAll({ title, body, url, image, dryRun }) {
  if (!pushReady) return { skipped: 'push is not configured' };
  const { data, error } = await supabaseAdmin
    .from('push_subscriptions').select('endpoint, p256dh, auth, created_at').limit(20000);
  if (error) throw error;

  /* A dry run answers "who would this reach, and are they real?" without
     waking anyone up. Hosts only — an endpoint plus its keys is a credential,
     and this response should never be the thing that leaks one. */
  if (dryRun) {
    const hosts = {};
    for (const r of data || []) {
      let h = 'unparseable';
      try { h = new URL(r.endpoint).hostname; } catch { /* keep the placeholder */ }
      hosts[h] = (hosts[h] || 0) + 1;
    }
    return { dryRun: true, total: (data || []).length, hosts };
  }

  const payload = JSON.stringify({ title, body, url, image });
  let sent = 0; const dead = [];
  await Promise.all((data || []).map(async (row) => {
    try {
      await webpush.sendNotification(
        { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload);
      sent += 1;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) dead.push(row.endpoint);
    }
  }));
  if (dead.length) await supabaseAdmin.from('push_subscriptions').delete().in('endpoint', dead);
  return { sent, pruned: dead.length, total: (data || []).length };
}

/* Fired by the ingest box the moment a title is published. Authenticated with
   an HMAC of the slug under the secret the box and this server already share
   for signing links — an unauthenticated broadcast endpoint would let anyone
   push a notification to every subscriber we have. */
app.post('/api/push/broadcast', async (req, res) => {
  const slug = String(req.body?.slug || '').trim();
  const given = String(req.get('x-publish-sig') || '');
  const secret = process.env.SIGNING_SECRET || '';
  if (!slug || !secret) return res.status(400).json({ success: false, error: 'slug required' });

  const want = crypto.createHmac('sha256', secret).update(slug).digest('hex');
  const a = Buffer.from(given), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, error: 'bad signature' });
  }

  try {
    const { data } = await supabase
      .from('watch_html')
      .select('title, poster, cover_poster, genres, imdb_rating, tmdb_id, content_type, download_links, episodes')
      .eq('slug', slug)
      .single();
    const name = cleanReleaseName(data?.title || slug);
    const yearMatch = String(data?.title || '').match(/\(((?:19|20)\d{2})\)/)?.[1] || '';
    const url = `${SITE_ORIGIN}/watch/${encodeURIComponent(slug)}`;
    const dryRun = req.body?.dryRun === true;

    const out = await pushToAll({
      title: 'New on AnchorMovies', body: name, url, image: data?.poster || undefined, dryRun,
    });
    console.log(`🔔 push "${name}":`, JSON.stringify(out));

    /* One hook, two channels: the people who subscribed in a browser and the
       ones who follow the channel. Telegram is skipped on a dry run — a dry
       run must never be the thing that posts publicly. */
    let telegram = { skipped: 'dry run' };
    if (!dryRun) {
      const facets = releaseFacets(data?.download_links, data?.title || '', data?.episodes);
      const isTv = data?.content_type === 'tv' || (Array.isArray(data?.episodes) && data.episodes.length > 0);
      telegram = await telegramNotifier.announce({
        name,
        slug,
        url,
        tmdbId: data?.tmdb_id || null,
        contentType: isTv ? 'tv' : (data?.content_type || 'movie'),
        year: yearMatch,
        poster: data?.poster || '',
        coverPoster: data?.cover_poster || '',
        genres: Array.isArray(data?.genres) ? data.genres : [],
        rating: data?.imdb_rating || '',
        facets,
      });
      console.log(`📣 telegram "${name}":`, JSON.stringify(telegram));
    }
    res.json({ success: true, ...out, telegram });
  } catch (e) {
    console.error('❌ push broadcast:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

/* Drop subscriptions by endpoint host. A test row, or a push service that has
   gone away for good, cannot be pruned by the 404/410 path — a host that does
   not resolve raises a network error, which is exactly what a transient outage
   looks like, and deleting real subscribers on one of those would be
   unforgivable. So it is done deliberately, signed, and never automatically. */
app.post('/api/push/prune-host', async (req, res) => {
  const host = String(req.body?.host || '').trim().toLowerCase();
  const given = String(req.get('x-publish-sig') || '');
  const secret = process.env.SIGNING_SECRET || '';
  if (!pushReady) return res.status(503).json({ success: false, error: 'notifications are not configured' });
  if (!host || !secret) return res.status(400).json({ success: false, error: 'host required' });

  const want = crypto.createHmac('sha256', secret).update(host).digest('hex');
  const a = Buffer.from(given), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, error: 'bad signature' });
  }
  try {
    const { data } = await supabaseAdmin.from('push_subscriptions').select('endpoint').limit(20000);
    const doomed = (data || []).filter((r) => {
      try { return new URL(r.endpoint).hostname.toLowerCase() === host; } catch { return false; }
    }).map((r) => r.endpoint);
    if (doomed.length) await supabaseAdmin.from('push_subscriptions').delete().in('endpoint', doomed);
    console.log(`🧹 pruned ${doomed.length} subscription(s) on ${host}`);
    res.json({ success: true, pruned: doomed.length });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

/* ─────────────────────────────────────────────────────────────────────
   Telegram channel announcements.

   This is where this audience already is. A channel post reaches every
   subscriber the moment it is made, it is forwardable, and no ranking
   algorithm sits between us and them — which makes it worth more than the
   search work, honestly, and it costs one API call per upload.

   Posts through the bot's token (BOT_TOKEN) only — nothing polls it. Set TELEGRAM_CHANNEL
   to the channel (@name, or the -100… id for a private one) and add the bot
   as an administrator with "post messages". Unset, this does nothing.
   ───────────────────────────────────────────────────────────────────── */
const TELEGRAM_TOKEN = process.env.BOT_TOKEN || '';
const TELEGRAM_CHANNEL = process.env.TELEGRAM_CHANNEL || '';
const telegramReady = !!(TELEGRAM_TOKEN && TELEGRAM_CHANNEL);
if (!telegramReady) {
  console.warn('⚠️  Telegram announcements are off — set TELEGRAM_CHANNEL'
    + `${TELEGRAM_TOKEN ? '' : ' and BOT_TOKEN'}`);
}

const telegramNotifier = createTelegramNotifier({
  token: TELEGRAM_TOKEN,
  channel: TELEGRAM_CHANNEL,
  tmdbKey: TMDB_KEY,
  baseTmdbUrl: BASE_URL_TMDB,
  siteOrigin: SITE_ORIGIN,
});

const watchHtmlSnapshots = new Map();
let watchHtmlPrimed = false;

async function checkWatchHtmlUpdates() {
  if (!telegramReady) return;
  try {
    const { data: rows, error } = await supabase
      .from('watch_html')
      .select('slug, title, poster, cover_poster, genres, imdb_rating, tmdb_id, content_type, download_links, episodes, created_at')
      .order('created_at', { ascending: false })
      .limit(80);
    if (error) {
      console.warn('   watch_html telegram query error:', error.message);
      return;
    }
    if (!Array.isArray(rows)) return;

    const now = Date.now();
    for (const r of rows) {
      if (!r?.slug) continue;
      const facets = releaseFacets(r.download_links, r.title || '', r.episodes);
      const isTv = r.content_type === 'tv' || (Array.isArray(r.episodes) && r.episodes.length > 0);
      const ctype = isTv ? 'tv' : (r.content_type || 'movie');
      const dedupeKey = r.tmdb_id ? `${ctype}:${r.tmdb_id}` : `slug:${r.slug}`;
      const prev = watchHtmlSnapshots.get(r.slug);

      if (!watchHtmlPrimed) {
        watchHtmlSnapshots.set(r.slug, {
          langs: new Set(facets.langs),
          quals: new Set(facets.qualities),
          print: facets.print || '',
          episodes: facets.episodes || 0,
        });
        telegramNotifier.seedSnapshot({
          dedupeKey,
          langs: facets.langs,
          qualities: facets.qualities,
          print: facets.print || '',
          episodes: facets.episodes || 0,
        });
        continue;
      }

      if (!prev) {
        watchHtmlSnapshots.set(r.slug, {
          langs: new Set(facets.langs),
          quals: new Set(facets.qualities),
          print: facets.print || '',
          episodes: facets.episodes || 0,
        });
        const ageMs = r.created_at ? (now - Date.parse(r.created_at)) : 0;
        if (ageMs <= 24 * 60 * 60e3 && (facets.qualities.length || facets.langs.length || facets.episodes > 0)) {
          const name = cleanReleaseName(r.title || r.slug);
          const yearMatch = String(r.title || '').match(/\(((?:19|20)\d{2})\)/)?.[1] || '';
          const url = `${SITE_ORIGIN}/watch/${encodeURIComponent(r.slug)}`;
          await telegramNotifier.announce({
            name,
            slug: r.slug,
            url,
            tmdbId: r.tmdb_id || null,
            contentType: ctype,
            year: yearMatch,
            poster: r.poster || '',
            coverPoster: r.cover_poster || '',
            genres: Array.isArray(r.genres) ? r.genres : [],
            rating: r.imdb_rating || '',
            facets,
          });
        }
        continue;
      }

      const addedLangs = facets.langs.filter((l) => !prev.langs.has(l));
      const addedQuals = facets.qualities.filter((q) => !prev.quals.has(q));
      const upgradedPrint = (/WEB|BluRay|BDRip|HDRip|HDTV|DVDRip/i.test(facets.print) && prev.print && !/WEB|BluRay|BDRip|HDRip|HDTV|DVDRip/i.test(prev.print))
        ? facets.print
        : '';
      const addedEps = (facets.episodes > prev.episodes) ? `${facets.episodes} eps` : '';

      facets.langs.forEach((l) => prev.langs.add(l));
      facets.qualities.forEach((q) => prev.quals.add(q));
      if (upgradedPrint || (!prev.print && facets.print)) prev.print = facets.print;
      if (facets.episodes > prev.episodes) prev.episodes = facets.episodes;

      if (addedLangs.length || addedQuals.length || upgradedPrint || addedEps) {
        const parts = [];
        if (addedLangs.length) parts.push(`${addedLangs.join(', ')} audio`);
        if (addedQuals.length) parts.push(addedQuals.join(', '));
        if (upgradedPrint) parts.push(upgradedPrint);
        if (addedEps) parts.push(addedEps);
        const name = cleanReleaseName(r.title || r.slug);
        const yearMatch = String(r.title || '').match(/\(((?:19|20)\d{2})\)/)?.[1] || '';
        const url = `${SITE_ORIGIN}/watch/${encodeURIComponent(r.slug)}`;
        await telegramNotifier.announce({
          name,
          slug: r.slug,
          url,
          tmdbId: r.tmdb_id || null,
          contentType: ctype,
          year: yearMatch,
          poster: r.poster || '',
          coverPoster: r.cover_poster || '',
          genres: Array.isArray(r.genres) ? r.genres : [],
          rating: r.imdb_rating || '',
          changeNote: `Added: ${parts.join(' · ')}`,
          facets,
        });
      }
    }

    if (!watchHtmlPrimed) {
      watchHtmlPrimed = true;
      console.log(`📺 Telegram watch_html alerts primed (${watchHtmlSnapshots.size} titles)`);
    }
  } catch (e) {
    console.warn('   watch_html telegram poll failed:', e.message);
  }
}

if (isPrimary && telegramReady) {
  setFreshNotifier((events) => telegramNotifier.announceFreshEvents(events));
  setHdplay4uNotifier((events) => telegramNotifier.announceFreshEvents(events));
  setTimeout(checkWatchHtmlUpdates, 30_000).unref?.();
  setInterval(checkWatchHtmlUpdates, 5 * 60e3).unref?.();
}

/* What address does MX actually see us coming from?

   "Set a proxy and it still says region-blocked" has two very different causes
   — the proxy is not in the path at all, or it is and MX blocks it anyway —
   and they need opposite fixes. This asks an echo service the same way mxFetch
   asks MX, so the answer is the egress the MX calls really use.

   Signed, because the egress address of a server is not something to hand to
   anyone who finds the URL. */
app.get('/api/mx/egress', async (req, res) => {
  const given = String(req.get('x-publish-sig') || '');
  const secret = process.env.SIGNING_SECRET || '';
  const want = secret ? crypto.createHmac('sha256', secret).update('egress').digest('hex') : '';
  const a = Buffer.from(given), b = Buffer.from(want);
  if (!want || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ success: false, error: 'bad signature' });
  }
  const started = Date.now();
  try {
    const r = await mxFetch('https://api.ipify.org?format=json');
    const body = (await r.text()).slice(0, 200);
    res.json({
      success: true,
      proxyConfigured: !!process.env.MX_PROXY_URL,
      scraperConfigured: !!process.env.MX_SCRAPER_KEY,
      ms: Date.now() - started,
      egress: body,
    });
  } catch (e) {
    res.json({
      success: false,
      proxyConfigured: !!process.env.MX_PROXY_URL,
      ms: Date.now() - started,
      error: e.message.slice(0, 200),
    });
  }
});

/* What the ICC harvester last did. It runs in the background behind a
   catch, so without this a failure is invisible from outside the box. */
app.get('/api/icc/harvest-status', (req, res) => {
  res.json({
    lastRunAt: _iccHarvestedAt ? new Date(_iccHarvestedAt).toISOString() : null,
    running: _iccHarvesting,
    phase: _iccPhase,
    lastError: _iccHarvestError,
  });
});

/* Where to send a visitor who wants the channel.
   Served rather than hardcoded in the frontend: the link then always matches
   whatever TELEGRAM_CHANNEL is actually set to, and changing channels needs no
   site deploy. A private channel (-100…) has no public link, so the bot is
   asked for its username once and the answer is kept. */
let channelLink = null;      // null = not resolved yet, '' = none available
app.get('/api/telegram/channel', async (req, res) => {
  if (!telegramReady) return res.json({ enabled: false });
  if (channelLink === null) {
    if (TELEGRAM_CHANNEL.startsWith('@')) {
      channelLink = `https://t.me/${TELEGRAM_CHANNEL.slice(1)}`;
    } else {
      try {
        const chat = await telegramNotifier.tg('getChat', {});
        channelLink = chat?.username ? `https://t.me/${chat.username}` : '';
      } catch (e) {
        console.warn('   telegram getChat failed:', e.message);
        channelLink = '';
      }
    }
  }
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ enabled: !!channelLink, url: channelLink || undefined });
});

/* cleanReleaseName is shared from ./utils/titleNames.js */

/* ─────────────────────────────────────────────────────────────────────
   IndexNow — tell search engines about a page the moment it exists.

   The sitemap is generated per request, so a new upload is listed the instant
   its row is written; what it does not do is make anyone come and look. This
   pushes the URL instead of waiting to be crawled.

   Honest about the reach: IndexNow is Bing, Yandex, Seznam and Naver. Google
   does not take part — it dropped its own sitemap ping in 2023 — so for Google
   the sitemap's <lastmod> and Search Console remain the route. That is worth
   having anyway rather than nothing.

   The key is public by design: it is proved by serving it at the site root, so
   there is nothing here to keep secret.
   ───────────────────────────────────────────────────────────────────── */
const INDEXNOW_KEY = process.env.INDEXNOW_KEY || '090e2fa0c278580e7080d0e8f0210344';
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

async function submitIndexNow(slugs = []) {
  const clean = [...new Set(slugs.map(String).filter((x) => SLUG_RE.test(x)))].slice(0, 1000);
  if (!clean.length) return { ok: false, skipped: 'no valid slugs' };

  /* URLs are BUILT here from a slug, never accepted whole from the caller —
     an endpoint that forwards arbitrary URLs is an open relay for someone
     else's spam, submitted under our host's key. */
  const host = new URL(SITE_ORIGIN).host;
  const urlList = clean.map((slug) => `${SITE_ORIGIN}/watch/${encodeURIComponent(slug)}`);

  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host, key: INDEXNOW_KEY, keyLocation: `${SITE_ORIGIN}/${INDEXNOW_KEY}.txt`, urlList }),
    signal: AbortSignal.timeout(15000),
  });
  // 200 accepted, 202 accepted but the key is still being verified.
  return { ok: res.status === 200 || res.status === 202, status: res.status, submitted: urlList.length };
}

/* Called by the ingest box after it publishes, and by the studio editor after
   a save. Unauthenticated on purpose: the worst anyone can do with it is ask
   Bing to re-crawl a page of ours that is already public. */
app.post('/api/index-now', async (req, res) => {
  const raw = req.body?.slugs || req.body?.slug || [];
  const slugs = Array.isArray(raw) ? raw : [raw];
  try {
    const out = await submitIndexNow(slugs);
    if (out.skipped) return res.status(400).json({ success: false, error: out.skipped });
    console.log(`🔔 IndexNow: ${out.submitted} url(s) → ${out.status}`);
    return res.json({ success: out.ok, ...out });
  } catch (e) {
    // Never fail an upload because a search engine was unreachable.
    console.error('❌ IndexNow:', e.message);
    return res.status(502).json({ success: false, error: e.message });
  }
});

/* The key file, proving to IndexNow that this host is ours to submit. Served
   from here so it cannot drift out of sync with the key the code sends. */
app.get(`/${INDEXNOW_KEY}.txt`, (req, res) => {
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.send(INDEXNOW_KEY);
});

app.get('/robots.txt', (req, res) => {
  res.set('Content-Type', 'text/plain; charset=utf-8');
  res.send(`User-agent: *\nAllow: /\n\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`);
});

app.get('/', (req, res) => res.send('✅ API is live'));

/* ── Live match alerts ────────────────────────────────────────────────────────
   An upload notifies the people who asked to hear about uploads. A match going
   live is the other thing they came here for, and until now nothing said so:
   you had to already be on the site to find out a game had started.

   Every live match is announced, whoever is playing.

   Not repeating ourselves matters more here than anywhere else, because this
   fires on a timer rather than on something a person did. Two guards:

   1. A match is announced once, on the first poll that sees it live. BCCI's
      feed lists a match for its whole duration, not just at the toss.
   2. Whatever is ALREADY live when this process starts is recorded as
      announced without sending anything. Render restarts this server on its
      own, and without that a cold start at tea would re-announce a match that
      has been running two hours. Missing an alert is recoverable; sending the
      same one four times is what makes people turn notifications off. */
const LIVE_ALERT_MS = 3 * 60 * 1000;
const announcedMatches = new Set();
let liveAlertsPrimed = false;

/* The three publisher feeds the player already reads, normalised by the same
   worker into { live, upcoming } — so nothing here needs to know how SonyLIV,
   FanCode or Prime's Willow describe a fixture. */
const LIVE_FEEDS = [
  { name: 'SonyLIV', url: 'https://jtv-proxy.sanjusanjay0444.workers.dev/?feed=sonyliv' },
  { name: 'FanCode', url: 'https://jtv-proxy.sanjusanjay0444.workers.dev/?feed=fancode' },
  { name: 'Prime', url: 'https://jtv-proxy.sanjusanjay0444.workers.dev/?feed=willow' },
];

/* One fixture, however many rows carry it.

   SonyLIV lists a match once per commentary language — 1090541371_ENG, _HIN,
   _TAM are the same game — and a match on both Sony and FanCode is still one
   match. Keying on the fixture name rather than the id is what stops three
   notifications for one toss. */
function fixtureKey(title = '') {
  let t = String(title).toLowerCase();
  /* Publishers tack the round and date onto the name — "… - Quarter-Final -
     18 Sep 2026" — and one of them lists the sides the other way round. Cut
     the trailing detail, then sort the two sides, so "India Women vs Japan
     Women - Quarter-Final" and "Japan Women vs India Women" are one fixture
     and one notification. */
  t = t.split(/\s+-\s+/)[0];
  t = t.replace(/[^a-z0-9]+/g, ' ').trim();
  const sides = t.split(/\s+\bvs?\b\s+/).map((x) => x.trim()).filter(Boolean);
  return sides.length === 2 ? sides.sort().join(' v ') : t;
}

async function feedLive({ name, url }) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.live || []).map((it) => ({
      source: name,
      title: it.name || '',
      sub: it.event || it.category || '',
      poster: it.poster || undefined,
    })).filter((x) => x.title);
  } catch (e) {
    console.warn(`🏏 ${name} feed failed:`, e.message);
    return [];
  }
}

async function bcciLive() {
  try {
    const r = await fetch(`${BCCI_STATS}/live_scores/`, {
      headers: BCCI_HEADERS, signal: AbortSignal.timeout(20000),
    });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.live_scores || [])
      .map(bcciStatsToLegacy)
      .filter((m) => m.MatchID && m.HomeTeamName)
      .map((m) => {
        const home = m.HomeTeamName || m.FirstBattingTeamCode || '';
        const away = m.AwayTeamName || m.SecondBattingTeamCode || '';
        return {
          source: 'BCCI',
          title: away ? `${home} vs ${away}` : home,
          sub: m.CompetitionName || '',
        };
      })
      .filter((x) => x.title);
  } catch (e) {
    console.warn('🏏 BCCI live failed:', e.message);
    return [];
  }
}

/* Everything on air right now, across every source, one row per fixture. */
async function liveMatchesNow() {
  const lists = await Promise.all([bcciLive(), ...LIVE_FEEDS.map(feedLive)]);
  const byFixture = new Map();
  for (const item of lists.flat()) {
    const key = fixtureKey(item.title);
    if (!key) continue;
    const seen = byFixture.get(key);
    if (!seen) { byFixture.set(key, { ...item, sources: [item.source] }); continue; }
    // A fixture carried by several publishers keeps the first row, and records
    // the rest — useful in the status endpoint, invisible in the notification.
    if (!seen.sources.includes(item.source)) seen.sources.push(item.source);
    if (!seen.poster && item.poster) seen.poster = item.poster;
    if (!seen.sub && item.sub) seen.sub = item.sub;
  }
  return [...byFixture.values()].map((m) => ({ ...m, key: fixtureKey(m.title) }));
}

async function checkLiveMatches() {
  const matches = await liveMatchesNow();

  if (!liveAlertsPrimed) {
    matches.forEach((m) => announcedMatches.add(m.key));
    liveAlertsPrimed = true;
    if (matches.length) console.log(`🏏 ${matches.length} fixture(s) already live at boot — not announcing`);
    return;
  }

  for (const m of matches) {
    if (announcedMatches.has(m.key)) continue;
    announcedMatches.add(m.key);

    const url = `${SITE_ORIGIN}/sports`;
    const body = [m.title, m.sub].filter(Boolean).join(' · ').slice(0, 120);

    try {
      const out = await pushToAll({ title: '🔴 Live now', body, url, image: m.poster });
      console.log(`🔔 live "${m.title}" [${m.sources.join(', ')}]:`, JSON.stringify(out));
    } catch (e) {
      console.error('❌ live push:', e.message);
    }
  }
}

/* Only where web push is actually configured, so a local run stays quiet.
   Sports match alerts are no longer sent to Telegram. */
if (isPrimary && pushReady) {
  setTimeout(checkLiveMatches, 15_000).unref?.();
  setInterval(checkLiveMatches, LIVE_ALERT_MS).unref?.();
}

/* Same check, on demand — for testing without waiting for the poll, and for
   seeing what an alert would cover before one fires. */
app.get('/api/sports/live-check', async (req, res) => {
  try {
    const matches = await liveMatchesNow();
    res.json({
      success: true,
      primed: liveAlertsPrimed,
      announcedCount: announcedMatches.size,
      live: matches.map((m) => ({
        fixture: m.title,
        event: m.sub || null,
        sources: m.sources,
        alreadyAnnounced: announcedMatches.has(m.key),
      })),
    });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// -------------------- Start server --------------------
app.listen(port, () => {
  console.log(`🚀 Server running on port ${port}`);
  console.log(`🎬 FilmiBeat RSS proxy → http://localhost:${port}/api/rss?feed=all`);
  // Prewarm recent/popular MovieBox, Castle & HDPlay4u mappings into L1 on boot
  prewarmMappings(500).catch(() => {});
  // Fetch & pin latest HDPlay4u catalog (`https://hdplay4u.tv/?cat=latest`) on primary every 1 hour
  if (isPrimary) {
    setTimeout(() => {
      syncLatestHdplay4u({ pages: 2, warmLimit: 20 }).catch(() => {});
    }, 10_000).unref?.();
    setInterval(() => {
      syncLatestHdplay4u({ pages: 2, warmLimit: 20 }).catch(() => {});
    }, 60 * 60_000).unref?.();
  } else {
    // Keep secondary instance L1 cache in sync with hourly primary pins
    setInterval(() => {
      prewarmMappings(500).catch(() => {});
    }, 60 * 60_000).unref?.();
  }
  // Periodic background sweep for stale or old (>14d) mappings
  setInterval(() => {
    runRevalidateSweep({ moviebox: revalidateMovieboxDoc, castle: revalidateCastleDoc, hdplay4u: revalidateHdplay4uDoc }).catch(() => {});
  }, 6 * 3600_000).unref?.();
});
