import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  buildTelegramCaption,
  createTelegramNotifier,
  formatRuntime,
  releaseFacets,
} from '../utils/telegramNotifier.js';
import { collectFreshDiffEvents } from '../routes/freshRoutes.js';
import { processWatchHtmlRows } from '../routes/notificationsRoutes.js';
import {
  gzipResponseMiddleware,
  rateLimitByIp,
  securityHeadersMiddleware,
} from '../utils/httpHardening.js';
import analyticsRouter from '../routes/analyticsRoutes.js';
import {
  parseByteRange,
  planChunkWindow,
  parseContentRange,
  MusicChunkCache,
  FIRST_MUSIC_CHUNK_BYTES,
  NEXT_MUSIC_CHUNK_BYTES,
} from '../utils/musicStreamCache.js';
import {
  extractPostScreenshots,
  isCamPrintLabel,
  isSafeShotTarget,
} from '../utils/extractScreenshots.js';
import {
  isStrictlyTamilLang,
  isTamilOnlyRequest,
  parseMoviesdaListing,
  parseMoviesdaMoviePage,
  extractMoviesdaDownloadFiles,
  pickFastbytesUrl,
} from '../routes/moviesdaRoutes.js';
import { rewriteHdplay4uM3u8, resolveHdplay4u } from '../routes/hdplay4uRoutes.js';
import {
  normalizeHdhubUrl,
  pickHubcloudLink,
  extractHubcloudNextUrl,
} from '../routes/hdhubRoutes.js';
import {
  extractBalancedJson,
  normalizeCricbuzzMatchesBlob,
  normalizeCricbuzzScheduleBlob,
  normalizeCricbuzzSeriesDirectoryBlob,
  normalizeCricbuzzSeriesMatchesBlob,
  normalizeCricbuzzPointsTableBlob,
  buildSeriesGroups,
  normalizeCricbuzzScorecard,
  parseCricinfoRssXml,
  matchCricbuzzByTitle,
} from '../routes/cricbuzzRoutes.js';
import {
  normalizeEspnEvent,
  normalizeEspnScorepanel,
  normalizeEspnSummary,
  matchFootballByTitle,
} from '../routes/footballRoutes.js';
import {
  normalizeNbaScoreboard,
  normalizeNbaSummary,
  normalizeNbaStandings,
  matchNbaByTitle,
} from '../routes/nbaRoutes.js';
import { normalizeMovieboxHighlightList } from '../routes/mbHighlightsRoutes.js';

test('formatRuntime formats minutes concisely', () => {
  assert.equal(formatRuntime(119), '1h 59m');
  assert.equal(formatRuntime(52), '52m');
  assert.equal(formatRuntime(120), '2h');
  assert.equal(formatRuntime('1h 45m'), '1h 45m');
});

test('buildTelegramCaption formats StreamingAlert initial and update cards cleanly', () => {
  const initCaption = buildTelegramCaption({
    title: 'Adhure Hum Adhure Tum',
    year: '2026',
    url: 'https://www.1anchormovies.buzz/watch/adhure-hum-adhure-tum-2026',
    runtime: '1h 59m',
    certification: 'NC16',
    genres: ['Comedy', 'Romance'],
    langs: ['Hindi'],
    qualities: ['480p', '720p', '1080p'],
    overview: 'Former cricket star Raghav Dhawan scrambles to reclaim his life.',
  });
  assert.match(initCaption, /<b><a href="https:\/\/www\.1anchormovies\.buzz\/watch\/adhure-hum-adhure-tum-2026">Adhure Hum Adhure Tum \(2026\)<\/a><\/b>/);
  assert.match(initCaption, /⏱️ 1h 59m • 🏷️ NC16/);
  assert.match(initCaption, /🎭 Comedy, Romance/);
  assert.match(initCaption, /🔊 Hindi/);
  assert.match(initCaption, /💿 480p · 720p · 1080p/);
  assert.match(initCaption, /<blockquote>Former cricket star/);
  assert.ok(!initCaption.includes('🆕'));
  assert.ok(initCaption.length <= 1024);

  const updCaption = buildTelegramCaption({
    title: 'Adhure Hum Adhure Tum',
    year: '2026',
    url: 'https://www.1anchormovies.buzz/watch/adhure-hum-adhure-tum-2026',
    changeNote: 'Added: Tamil, Telugu audio',
    runtime: 119,
    certification: 'NC16',
    genres: ['Comedy', 'Romance'],
    langs: ['Hindi', 'Tamil', 'Telugu'],
    qualities: ['480p', '720p', '1080p'],
    overview: 'Former cricket star Raghav Dhawan scrambles to reclaim his life.',
  });
  assert.match(updCaption, /🆕 <b>Added: Tamil, Telugu audio<\/b>/);
  assert.match(updCaption, /🔊 Hindi, Tamil, Telugu/);
});

test('releaseFacets extracts qualities, print, langs, and episode count', () => {
  const f = releaseFacets([
    { quality: '1080p WEB-DL Hindi + Tamil', links: [{ name: 'E01' }, { name: 'E02' }] },
    { quality: '720p 480p', links: [{ name: 'part1' }] },
  ], 'Show (2026)');
  assert.deepEqual(f.qualities, ['480p', '720p', '1080p']);
  assert.equal(f.print, 'WEB-DL');
  assert.deepEqual(f.langs, ['Hindi', 'Tamil']);
  assert.equal(f.episodes, 2);
});

test('collectFreshDiffEvents primes cleanly and persists incremental updates', () => {
  const snaps = new Map();
  const saved = new Map();
  const store = { save: (k, e) => saved.set(k, e) };
  const now = Date.now();

  assert.equal(collectFreshDiffEvents([{
    _snapKey: 'movie:100',
    _hadPrimedPost: false,
    _epTags: [],
    _primed: { langs: [], quals: [], epTags: [], print: '' },
    tmdb_id: 100, content_type: 'movie', title: 'Film', slug: 'film-2026',
    languages: ['Hindi'], qualities: ['480p', '720p', '1080p'], print: 'WEB-DL',
    first_seen: new Date(now - 1000).toISOString(),
  }], snaps, now, store).length, 0);
  assert.ok(saved.has('movie:100'));

  const evs = collectFreshDiffEvents([{
    _snapKey: 'movie:100',
    _hadPrimedPost: true,
    _epTags: [],
    _primed: { langs: ['Hindi', 'Tamil'], quals: ['480p', '720p', '1080p', '4K'], epTags: [], print: 'WEB-DL' },
    tmdb_id: 100, content_type: 'movie', title: 'Film', slug: 'film-2026',
    languages: ['Hindi', 'Tamil'], qualities: ['480p', '720p', '1080p', '4K'], print: 'WEB-DL',
    first_seen: new Date(now - 1000).toISOString(),
  }], snaps, now, store);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].kind, 'update');
  assert.equal(evs[0].changeNote, 'Added: Tamil audio · 4K');
  assert.ok(saved.get('movie:100').langs.has('Tamil'));
});

test('createTelegramNotifier hydrates persisted state across simulated restarts', async () => {
  const backingDb = new Map();
  const makeStore = () => ({
    async loadAll() { return [...backingDb.values()]; },
    async save(key, entry) {
      backingDb.set(key, {
        key,
        langs: [...entry.langs],
        quals: [...entry.quals],
        print: entry.print,
        epCount: Number(entry.epKey || 0),
      });
    },
  });

  const posted = [];
  const fetchMock = async (url, opts) => {
    if (String(url).includes('api.themoviedb.org')) {
      return {
        ok: true,
        json: async () => ({
          title: 'Adhure Hum Adhure Tum',
          release_date: '2026-04-01',
          runtime: 119,
          genres: [{ name: 'Comedy' }],
          overview: 'Overview text.',
          backdrop_path: '/bg.jpg',
          release_dates: { results: [{ iso_3166_1: 'SG', release_dates: [{ certification: 'NC16' }] }] },
        }),
      };
    }
    posted.push(JSON.parse(opts.body));
    return { ok: true, json: async () => ({ ok: true, result: { message_id: posted.length } }) };
  };

  // Process 1 announces initial Hindi release
  const n1 = createTelegramNotifier({
    token: 't', channel: '@c', tmdbKey: 'k', fetchImpl: fetchMock, store: makeStore(),
  });
  const r1 = await n1.announce({
    name: 'Adhure Hum Adhure Tum',
    slug: 'adhure-hum-adhure-tum-2026',
    url: 'https://www.1anchormovies.buzz/watch/adhure-hum-adhure-tum-2026',
    tmdbId: '999', contentType: 'movie', year: '2026',
    facets: { langs: ['Hindi'], qualities: ['480p', '720p', '1080p'], print: 'WEB-DL' },
  });
  assert.equal(r1.posted, 'photo');
  assert.equal(posted[0].show_caption_above_media, true);

  // Process 2 (fresh instance after restart) must skip exact duplicate AND emit Added update cleanly
  const n2 = createTelegramNotifier({
    token: 't', channel: '@c', tmdbKey: 'k', fetchImpl: fetchMock, store: makeStore(),
  });
  const rDup = await n2.announce({
    name: 'Adhure Hum Adhure Tum',
    slug: 'adhure-hum-adhure-tum-2026',
    url: 'https://www.1anchormovies.buzz/watch/adhure-hum-adhure-tum-2026',
    tmdbId: '999', contentType: 'movie', year: '2026',
    facets: { langs: ['Hindi'], qualities: ['480p', '720p', '1080p'], print: 'WEB-DL' },
  });
  assert.equal(rDup.skipped, 'duplicate state already announced');

  const rUpd = await n2.announce({
    name: 'Adhure Hum Adhure Tum',
    slug: 'adhure-hum-adhure-tum-2026',
    url: 'https://www.1anchormovies.buzz/watch/adhure-hum-adhure-tum-2026',
    tmdbId: '999', contentType: 'movie', year: '2026',
    facets: { langs: ['Hindi', 'Tamil', 'Telugu'], qualities: ['480p', '720p', '1080p'], print: 'WEB-DL' },
  });
  assert.equal(rUpd.posted, 'photo');
  assert.equal(rUpd.changeNote, 'Added: Tamil, Telugu audio');
});

test('processWatchHtmlRows detects newly uploaded episodes & audio incrementally', async () => {
  const snaps = new Map();
  const baseRow = [{
    slug: 'my-show-2026',
    title: 'My Show (2026)',
    tmdb_id: '555',
    content_type: 'tv',
    download_links: [{ quality: '720p Hindi', links: [{ name: 'E01' }] }],
    episodes: [{ title: 'Ep 1', direct_url: 'https://x/1' }],
    created_at: new Date().toISOString(),
  }];

  const p0 = await processWatchHtmlRows(baseRow, snaps, {
    siteOrigin: 'https://www.1anchormovies.buzz', isPrimed: false,
  });
  assert.equal(p0.length, 0);

  const updatedRow = [{
    ...baseRow[0],
    download_links: [{ quality: '720p 1080p Hindi Tamil', links: [{ name: 'E01' }, { name: 'E02' }] }],
    episodes: [{ title: 'Ep 1', direct_url: 'https://x/1' }, { title: 'Ep 2', direct_url: 'https://x/2' }],
  }];
  const p1 = await processWatchHtmlRows(updatedRow, snaps, {
    siteOrigin: 'https://www.1anchormovies.buzz', isPrimed: true,
  });
  assert.equal(p1.length, 1);
  assert.equal(p1[0].changeNote, 'Added: Tamil audio · 1080p · 2 eps');
});

test('rateLimitByIp allows requests up to max and returns 429 afterwards', () => {
  const mw = rateLimitByIp({ windowMs: 60_000, max: 2 });
  const call = (ip) => {
    let statusCode = 200;
    let jsonBody = null;
    let nextCalled = false;
    const headers = {};
    const req = { headers: { 'x-forwarded-for': ip } };
    const res = {
      setHeader(k, v) { headers[k] = v; },
      status(code) { statusCode = code; return res; },
      json(body) { jsonBody = body; return res; },
    };
    mw(req, res, () => { nextCalled = true; });
    return { statusCode, jsonBody, nextCalled, headers };
  };

  assert.equal(call('1.2.3.4').nextCalled, true);
  assert.equal(call('1.2.3.4').nextCalled, true);
  const blocked = call('1.2.3.4');
  assert.equal(blocked.nextCalled, false);
  assert.equal(blocked.statusCode, 429);
  assert.equal(blocked.jsonBody.success, false);
  assert.equal(call('5.6.7.8').nextCalled, true);
});

test('securityHeadersMiddleware sets nosniff and referrer policy headers', () => {
  const headers = {};
  let nextCalled = false;
  securityHeadersMiddleware({}, { setHeader: (k, v) => { headers[k] = v; } }, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['Referrer-Policy'], 'strict-origin-when-cross-origin');
});

test('gzipResponseMiddleware gzips >1KB JSON responses and passes small ones untouched', () => {
  const runJson = (payload) => {
    let sent = null;
    const headers = {};
    const res = {
      headersSent: false,
      setHeader(k, v) { headers[k] = v; },
      getHeader(k) { return headers[k]; },
      removeHeader(k) { delete headers[k]; },
      send(b) { sent = { via: 'send', b }; return res; },
      json(b) { sent = { via: 'json', b }; return res; },
    };
    gzipResponseMiddleware({ headers: { 'accept-encoding': 'gzip, br' } }, res, () => {});
    res.json(payload);
    return { sent, headers };
  };

  const small = runJson({ ok: true });
  assert.equal(small.sent.via, 'json');
  assert.equal(small.headers['Content-Encoding'], undefined);

  const bigData = { items: Array.from({ length: 80 }, (_, i) => ({ id: i, title: `Movie Title ${i}` })) };
  const big = runJson(bigData);
  assert.equal(big.headers['Content-Encoding'], 'gzip');
  assert.equal(big.sent.via, 'send');
  const decoded = JSON.parse(zlib.gunzipSync(big.sent.b).toString('utf8'));
  assert.equal(decoded.items.length, 80);
});

test('analyticsRouter exposes collect and admin live/watch/sessions endpoints', () => {
  const routes = analyticsRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => ({
      path: layer.route.path,
      methods: Object.keys(layer.route.methods),
    }));
  const paths = routes.map((r) => r.path);
  for (const expected of ['/collect', '/summary', '/live', '/sessions', '/watch', '/watch/title']) {
    assert.ok(paths.includes(expected), `expected route ${expected}`);
  }
});

test('musicStreamCache plans bounded 206 byte-range windows for open-ended and explicit requests', () => {
  assert.deepEqual(parseByteRange('bytes=0-'), { start: 0, end: null, openEnded: true });
  assert.deepEqual(parseByteRange('bytes=1024-2047'), { start: 1024, end: 2047, openEnded: false });
  assert.equal(parseByteRange('bytes=500-100'), null);
  assert.equal(parseByteRange('bytes=0-10, 20-30'), null);

  assert.deepEqual(planChunkWindow(parseByteRange('bytes=0-')), {
    start: 0,
    end: FIRST_MUSIC_CHUNK_BYTES - 1,
  });
  assert.deepEqual(planChunkWindow(parseByteRange('bytes=196608-')), {
    start: 196608,
    end: 196608 + NEXT_MUSIC_CHUNK_BYTES - 1,
  });
  assert.deepEqual(planChunkWindow(parseByteRange('bytes=0-1')), { start: 0, end: 1 });
  assert.deepEqual(parseContentRange('bytes 0-196607/5432100'), {
    start: 0,
    end: 196607,
    total: 5432100,
  });
});

test('MusicChunkCache stores chunks, enforces maxBytes LRU eviction, and respects TTL', () => {
  const cache = new MusicChunkCache({ maxBytes: 12, ttlMs: 1000, maxEntryBytes: 10 });
  cache.set('u1', 0, 5, { buffer: Buffer.alloc(6, 1), total: 100 }, 100);
  cache.set('u1', 6, 11, { buffer: Buffer.alloc(6, 2), total: 100 }, 110);
  // Accessing first key promotes it so adding a 3rd entry evicts key (6-11).
  assert.ok(cache.get('u1', 0, 5, 120));
  cache.set('u2', 0, 5, { buffer: Buffer.alloc(6, 3), total: 50 }, 130);
  assert.ok(cache.get('u1', 0, 5, 140));
  assert.equal(cache.get('u1', 6, 11, 140), null);
  // TTL expiry check
  assert.equal(cache.get('u1', 0, 5, 2000), null);
});

test('extractPostScreenshots extracts CAM/PreDVD shots and ignores WEB-DL and icons', () => {
  const html = `
    <div class="entry-content">
      <img src="https://image.tmdb.org/t/p/w500/poster.jpg" alt="Movie Poster" />
      <img src="https://example.org/wp-content/uploads/telegram-button.png" alt="Join Telegram" />
      <img src="https://example.org/wp-content/uploads/icon.gif" alt="spinner" />
      <a href="https://i.ibb.co/full/shot1.jpg"><img src="https://i.ibb.co/thumb/shot1.jpg" width="320" height="180" /></a>
      <img data-src="https://lookimg.com/images/2026/01/shot2.png" src="https://site.org/spacer.png" />
      <img src="https://catbox.moe/shot3.webp" />
    </div>
  `;

  // WEB-DL titles should yield no CAM screenshots
  assert.deepEqual(
    extractPostScreenshots(html, {
      baseUrl: 'https://new.example.org/movie-2026-web-dl/',
      source: 'HDHub4u',
      postTitle: 'Movie (2026) TRUE WEB-DL 1080p',
    }),
    [],
  );

  // PreDVD / HDCAM titles extract lazy images & full-size links while filtering posters/chrome
  assert.equal(isCamPrintLabel('Movie (2026) HQ PreDVD'), true);
  const shots = extractPostScreenshots(html, {
    baseUrl: 'https://new.example.org/movie-2026-predvd/',
    source: 'HDHub4u',
    postTitle: 'Movie (2026) HQ PreDVD 1080p',
  });
  assert.deepEqual(
    shots.map((s) => s.url),
    [
      'https://i.ibb.co/full/shot1.jpg',
      'https://lookimg.com/images/2026/01/shot2.png',
      'https://catbox.moe/shot3.webp',
    ],
  );
  assert.equal(shots[0].print, 'HQ PreDVD');
  assert.equal(shots[0].source, 'HDHub4u');
  assert.ok(isSafeShotTarget('https://catbox.moe/shot3.webp'));
  assert.equal(isSafeShotTarget('http://127.0.0.1/secret.png'), null);
});

test('moviesdaRoutes enforces strictly Tamil language and extracts MP4 links cleanly', () => {
  assert.equal(isStrictlyTamilLang('Tamil'), true);
  assert.equal(isStrictlyTamilLang('Tamil, Telugu'), false);
  assert.equal(isStrictlyTamilLang('Hindi'), false);
  assert.equal(isStrictlyTamilLang(''), false);

  assert.equal(isTamilOnlyRequest({ original: 'ta', languages: [] }), true);
  assert.equal(isTamilOnlyRequest({ original: 'ta', languages: ['Tamil'] }), true);
  assert.equal(isTamilOnlyRequest({ original: 'ta', languages: ['Tamil', 'Hindi'] }), false);
  assert.equal(isTamilOnlyRequest({ original: 'hi', languages: ['Hindi', 'Tamil'] }), false);
  assert.equal(isTamilOnlyRequest({ original: '', languages: ['Tamil'] }), true);
  assert.equal(isTamilOnlyRequest({ original: '', languages: [] }), false);

  const listHtml = `
    <ul class="movie-lists">
      <li class="movie-list-item">
        <a href="/irandu-vaanam-2026-tamil-movie/" class="movie-item">
          <h3 class="movie-title">Irandu Vaanam (2026)</h3>
          <span class="movie-source">HQ PreDVD</span>
        </a>
      </li>
    </ul>`;
  const listed = parseMoviesdaListing(listHtml, 'https://moviesda38.com');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].title, 'Irandu Vaanam (2026)');
  assert.equal(listed[0].year, '2026');

  const movieHtml = `
    <h1>Train (2026) Tamil Movie</h1>
    <ul class="movie-info">
      <li><strong>Language:</strong> <span>Tamil</span></li>
      <li><strong>Quality:</strong> <span>Original HD</span></li>
    </ul>
    <div class="f"><a href="/train-original-movie/">Train (Original)</a></div>`;
  const parsedMovie = parseMoviesdaMoviePage(movieHtml, 'https://moviesda38.com');
  assert.equal(parsedMovie.tamilOnly, true);
  assert.equal(parsedMovie.folders[0].url, 'https://moviesda38.com/train-original-movie/');

  const filesHtml = `
    <div class="folder"><a href="/download/train-720p/">Train 720p HD.mp4</a> File Size: 1.1 GB</div>
    <div class="folder"><a href="/download/train-1080p/">Train 1080p HD.mp4</a> File Size: 1.9 GB</div>`;
  const files = extractMoviesdaDownloadFiles(filesHtml, 'https://moviesda38.com', 'Original HD');
  assert.deepEqual(files.map((f) => f.quality), ['1080p', '720p']);
  assert.equal(
    pickFastbytesUrl('<a href="https://download.fastbytes.xyz/download.php?dl=abc&amp;stream=0">Download</a>'),
    'https://download.fastbytes.xyz/download.php?dl=abc&stream=0',
  );
});

test('rewriteHdplay4uM3u8 routes segments through /api/hdplay4u/proxy instead of blocked jtv-proxy Worker', () => {
  const playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:4.0,\nhttps://uprising.best/range/seg1.html\n';
  const mockReq = {
    headers: { 'x-forwarded-proto': 'https' },
    protocol: 'https',
    get: () => 'api.1anchormovies.buzz',
    baseUrl: '/api/hdplay4u',
    query: {},
  };
  const out = rewriteHdplay4uM3u8(playlist, 'https://uprising.best/range/var.png', mockReq, 'https://hdplay4u.net');
  assert.match(out, /https:\/\/api\.1anchormovies\.buzz\/api\/hdplay4u\/proxy\?url=/);
  assert.match(out, /ref=https%3A%2F%2Fhdplay4u\.net%2F/);
  assert.ok(!out.includes('jtv-proxy.sanjusanjay0444.workers.dev'));
});

test('resolveHdplay4u never throws ReferenceError: req is not defined during resolve/search', async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/search.php')) {
      return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  try {
    const res = await resolveHdplay4u({ imdbId: 'tt0000000', title: 'RegressionTestMovie', year: 2026, type: 'movie' });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'not_found');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('hdhubRoutes handles relative search permalinks and HubCloud /box/ links', () => {
  assert.equal(
    normalizeHdhubUrl('/irandu-vaanam-2026-hdtc-tamil-full-movie/', 'https://new19.hdhub4u.cl'),
    'https://new19.hdhub4u.cl/irandu-vaanam-2026-hdtc-tamil-full-movie/',
  );
  assert.equal(
    normalizeHdhubUrl('https://old.hdhub4u.xyz/irandu-vaanam/?id=1', 'https://new19.hdhub4u.cl'),
    'https://new19.hdhub4u.cl/irandu-vaanam/?id=1',
  );

  const hubdriveHtml = `
    <a href="https://hubdrive.blog">Home</a>
    <a href="https://hubcloud.mov/box/admin">Login</a>
    <a href="https://hubcloud.mov/box/lnw1h6tifc0vcg9">[HubCloud Server]</a>
  `;
  assert.equal(pickHubcloudLink(hubdriveHtml), 'https://hubcloud.mov/box/lnw1h6tifc0vcg9');

  const boxPageHtml = `
    <a href="https://hubcloud.mov/box/admin">Login</a>
    <a id="download" href="https://hubcloud.mov/box/lnw1h6tifc0vcg9?t=5aa61e33">Generate Direct Download Link</a>
  `;
  assert.equal(
    extractHubcloudNextUrl(boxPageHtml, 'https://hubcloud.mov/box/lnw1h6tifc0vcg9'),
    'https://hubcloud.mov/box/lnw1h6tifc0vcg9?t=5aa61e33',
  );
});

test('cricbuzzRoutes parses live/completed matches, scorecards, XML feeds, and title matches cleanly', () => {
  const matchesBlob = JSON.stringify({
    matches: [{
      matchType: 'League',
      seriesMatches: [{
        seriesAdWrapper: {
          seriesId: 12731,
          seriesName: 'Big Bash League 2026-27',
          matches: [{
            matchInfo: {
              matchId: 167571,
              seriesId: 12731,
              seriesName: 'Big Bash League 2026-27',
              matchDesc: '20th Match',
              matchFormat: 'T20',
              state: 'Complete',
              status: 'Brisbane Heat won by 8 wkts',
              team1: { teamId: 194, teamName: 'Hobart Hurricanes', teamSName: 'HBH' },
              team2: { teamId: 193, teamName: 'Brisbane Heat', teamSName: 'BRH' },
              venueInfo: { ground: 'Bellerive Oval', city: 'Hobart' },
            },
            matchScore: {
              team1Score: { inngs1: { inningsId: 1, runs: 155, wickets: 7, overs: 20 } },
              team2Score: { inngs1: { inningsId: 2, runs: 159, wickets: 2, overs: 17.4 } },
            },
          }],
        },
      }],
    }],
  });

  const list = normalizeCricbuzzMatchesBlob(matchesBlob);
  assert.equal(list.length, 1);
  assert.equal(list[0].isFinished, true);
  assert.equal(list[0].scoreSummary, 'HBH 155/7 (20) · BRH 159/2 (17.4)');
  assert.equal(matchCricbuzzByTitle('Hobart Hurricanes vs Brisbane Heat', list)?.matchId, '167571');
  assert.equal(matchCricbuzzByTitle('HBH vs BRH (BBL)', list)?.matchId, '167571');

  const scBlob = JSON.stringify({
    matchHeader: {
      matchId: 167571,
      matchDescription: '20th Match',
      matchFormat: 'T20',
      seriesName: 'Big Bash League 2026-27',
      state: 'Complete',
      status: 'Brisbane Heat won by 8 wkts',
      team1: { id: 194, name: 'Hobart Hurricanes', shortName: 'HBH' },
      team2: { id: 193, name: 'Brisbane Heat', shortName: 'BRH' },
    },
    scoreCard: [{
      inningsId: 1,
      batTeamDetails: {
        batTeamId: 194,
        batTeamName: 'Hobart Hurricanes',
        batTeamShortName: 'HBH',
        batsmenData: {
          bat_1: { batId: 10, batName: 'Shai Hope', runs: 2, balls: 5, fours: 0, sixes: 0, strikeRate: 40, outDesc: 'c x b y' },
          bat_2: { batId: 11, batName: 'Adam Zampa', runs: 0, balls: 0, fours: 0, sixes: 0, strikeRate: 0, outDesc: '' },
        },
      },
      bowlTeamDetails: {
        bowlersData: {
          bowl_1: { bowlerId: 20, bowlName: 'Xavier Bartlett', overs: 4, maidens: 0, runs: 33, wickets: 2, economy: 8.2 },
        },
      },
      scoreDetails: { runs: 155, wickets: 7, overs: 20, runRate: 7.75 },
      extrasData: { total: 5, wides: 2, noBalls: 0, byes: 1, legByes: 2, penalty: 0 },
      wicketsData: { wkt_1: { batId: 10, batName: 'Shai Hope', wktNbr: 1, wktOver: 2.2, wktRuns: 12 } },
    }],
  });
  const miniBlob = JSON.stringify({
    miniscore: {
      inningsId: 2,
      batTeam: { teamId: 193, teamScore: 159, teamWkts: 2 },
      overs: 17.4,
      recentOvsStats: '1 0 1 4',
      batsmanStriker: { id: 53786, name: 'Hugh Weibgen', runs: 76, balls: 47, fours: 6, sixes: 3, strikeRate: '161.70' },
      bowlerStriker: { id: 13794, name: 'Rishad Hossain', overs: 3, maidens: 0, runs: 29, wickets: 1, economy: 9.67 },
    },
  });

  const sc = normalizeCricbuzzScorecard(scBlob, miniBlob, '167571');
  assert.equal(sc?.ok, true);
  assert.equal(sc?.innings[0].batsmen.length, 1);
  assert.equal(sc?.innings[0].didNotBat.length, 1);
  assert.equal(sc?.innings[0].bowlers[0].wickets, 2);
  assert.equal(sc?.miniscore?.striker?.name, 'Hugh Weibgen');

  const xml = `<rss><channel><item><title>Brisbane Heat 159/2 * v Hobart Hurricanes 155/7 </title><link>http://www.cricinfo.com/ci/engine/match/1545517.html?CMP=OTC-RSS</link><description>Brisbane Heat 159/2 * v Hobart Hurricanes 155/7</description></item></channel></rss>`;
  const parsedXml = parseCricinfoRssXml(xml);
  assert.equal(parsedXml.length, 1);
  assert.equal(parsedXml[0].matchId, '1545517');
  assert.equal(extractBalancedJson('prefix{"a":[1,2]}suffix', 6), '{"a":[1,2]}');
});

test('cricbuzzRoutes parses upcoming series schedule blobs, groups active series, and prevents false mismatches', () => {
  const futureStart = Date.now() + 12 * 3600_000;
  const schedBlob = JSON.stringify({
    matchScheduleMap: [{
      scheduleAdWrapper: {
        date: 'SAT, JAN 02 2027',
        longDate: String(futureStart),
        matchScheduleList: [{
          seriesId: 13347,
          seriesName: 'Super Smash 2026-27',
          seriesCategory: 'League',
          matchInfo: [{
            matchId: 175881,
            seriesId: 13347,
            matchDesc: '7th Match',
            matchFormat: 'T20',
            startDate: String(futureStart),
            endDate: String(futureStart + 4 * 3600_000),
            team1: { teamId: 156, teamName: 'Central Stags', teamSName: 'CEN', imageId: 172223 },
            team2: { teamId: 312, teamName: 'Canterbury', teamSName: 'CNTBRY', imageId: 172362 },
            venueInfo: { ground: 'Pukekura Park', city: 'New Plymouth', country: 'New Zealand' },
          }],
        }],
      },
    }],
  });

  const scheduled = normalizeCricbuzzScheduleBlob(schedBlob);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].seriesName, 'Super Smash 2026-27');
  assert.equal(scheduled[0].scheduleDate, 'SAT, JAN 02 2027');
  assert.equal(scheduled[0].isUpcoming, true);

  const menIndiaVsSa = {
    matchId: '101',
    seriesName: 'India tour of South Africa 2026',
    matchDesc: '1st ODI',
    matchFormat: 'ODI',
    isLive: true,
    team1: { name: 'India', shortName: 'IND' },
    team2: { name: 'South Africa', shortName: 'SA' },
  };
  const womenIndiaVsSa = {
    matchId: '102',
    seriesName: 'India Women tour of South Africa 2026',
    matchDesc: '3rd T20I',
    matchFormat: 'T20',
    isLive: true,
    team1: { name: 'India Women', shortName: 'INDW' },
    team2: { name: 'South Africa Women', shortName: 'RSAW' },
  };
  const paarlVsMict = {
    matchId: '103',
    seriesName: 'SA20 2026-27',
    matchDesc: '4th Match',
    matchFormat: 'T20',
    isLive: true,
    team1: { name: 'Paarl Royals', shortName: 'PR' },
    team2: { name: 'MI Cape Town', shortName: 'MICT' },
  };
  const cskVsRr = {
    matchId: '104',
    seriesName: 'Indian Premier League 2027',
    matchDesc: '2nd Match',
    matchFormat: 'T20',
    isLive: false,
    isUpcoming: true,
    startDate: futureStart,
    team1: { name: 'Chennai Super Kings', shortName: 'CSK' },
    team2: { name: 'Rajasthan Royals', shortName: 'RR' },
  };
  const odi3 = {
    matchId: '105',
    seriesName: 'India tour of South Africa 2026',
    matchDesc: '3rd ODI',
    matchFormat: 'ODI',
    isLive: false,
    isUpcoming: true,
    startDate: futureStart,
    team1: { name: 'India', shortName: 'IND' },
    team2: { name: 'South Africa', shortName: 'SA' },
  };

  const pool = [...scheduled, menIndiaVsSa, womenIndiaVsSa, paarlVsMict, cskVsRr, odi3];
  assert.equal(matchCricbuzzByTitle('Central Stags vs Canterbury', pool)?.matchId, '175881');
  assert.equal(matchCricbuzzByTitle('CEN vs CNTBRY', pool)?.matchId, '175881');
  assert.equal(matchCricbuzzByTitle('India Women vs South Africa Women (3rd T20I)', [menIndiaVsSa]), null);
  assert.equal(matchCricbuzzByTitle('India vs South Africa', [womenIndiaVsSa]), null);
  assert.equal(matchCricbuzzByTitle('India vs South Africa 3rd ODI', [menIndiaVsSa, odi3])?.matchId, '105');
  assert.equal(matchCricbuzzByTitle('India vs South Africa 1st Test', [menIndiaVsSa, odi3]), null);
  assert.equal(matchCricbuzzByTitle('Punjab Kings vs Rajasthan Royals', [paarlVsMict, cskVsRr]), null);

  const seriesGroups = buildSeriesGroups(pool);
  assert.ok(seriesGroups.some((s) => s.seriesName === 'Super Smash 2026-27' && s.upcomingCount === 1));
  assert.ok(seriesGroups.some((s) => s.seriesName === 'SA20 2026-27' && s.liveCount === 1));
});

test('footballRoutes normalizes ESPN events, full-time scorecards, lineups, stats, and strict title matching', () => {
  const sampleEv = {
    id: '401879660',
    name: 'Wolverhampton Wanderers at Millwall',
    shortName: 'WOL @ MIL',
    date: '2027-01-01T12:30Z',
    status: { displayClock: 'FT', period: 2, type: { state: 'post', completed: true, detail: 'FT', shortDetail: 'FT', description: 'Full Time' } },
    competitions: [{
      venue: { fullName: 'The Den', address: { city: 'London', country: 'England' } },
      competitors: [
        { id: '391', homeAway: 'home', score: '2', winner: true, form: 'WLWDW', team: { id: '391', displayName: 'Millwall', abbreviation: 'MIL' } },
        { id: '380', homeAway: 'away', score: '0', winner: false, form: 'LLDLL', team: { id: '380', displayName: 'Wolverhampton Wanderers', abbreviation: 'WOL' } },
      ],
      details: [
        { scoringPlay: true, clock: { displayValue: "15'" }, team: { id: '391' }, participants: [{ athlete: { displayName: 'Mathis Servais' } }] },
        { scoringPlay: true, penaltyKick: true, clock: { displayValue: "23'" }, team: { id: '391' }, participants: [{ athlete: { displayName: 'Mathis Servais' } }] },
      ],
    }],
  };

  const panel = normalizeEspnScorepanel({
    scores: [{ leagues: [{ id: '24', name: 'English League Championship', slug: 'eng.2' }], events: [sampleEv] }],
  });
  assert.equal(panel.length, 1);
  assert.equal(panel[0].isFinished, true);
  assert.equal(panel[0].scoreSummary, 'MIL 2 - 0 WOL');
  assert.equal(panel[0].goals[1].label, "Mathis Servais 23' (P)");
  assert.equal(matchFootballByTitle('Millwall vs Wolves', panel)?.gameId, '401879660');
  assert.equal(matchFootballByTitle('Millwall Women vs Wolves Women', panel), null);

  const summary = normalizeEspnSummary({
    header: {
      league: { name: 'English League Championship', slug: 'eng.2' },
      competitions: [sampleEv.competitions[0]],
    },
    boxscore: {
      teams: [
        {
          team: { id: '391' },
          statistics: [
            { name: 'possessionPct', displayValue: '35.9', value: 35.9 },
            { name: 'passPct', displayValue: '0.6', value: 0.6 },
            { name: 'totalShots', displayValue: '10', value: 10 },
          ],
        },
        {
          team: { id: '380' },
          statistics: [
            { name: 'possessionPct', displayValue: '64.1', value: 64.1 },
            { name: 'passPct', displayValue: '0.82', value: 0.82 },
            { name: 'totalShots', displayValue: '12', value: 12 },
          ],
        },
      ],
    },
    keyEvents: [{
      id: 'k1',
      type: { type: 'goal', text: 'Goal' },
      scoringPlay: true,
      clock: { value: 842, displayValue: "15'" },
      period: { number: 1 },
      team: { id: '391' },
      shortText: 'Mathis Servais Goal',
      participants: [{ athlete: { displayName: 'Mathis Servais' } }],
    }],
    rosters: [
      {
        homeAway: 'home',
        formation: '4-2-3-1',
        team: { id: '391', displayName: 'Millwall' },
        roster: [{ starter: true, jersey: '8', position: { abbreviation: 'AM' }, athlete: { id: '1', displayName: 'Mathis Servais' }, stats: [{ name: 'totalGoals', value: 2 }] }],
      },
      {
        homeAway: 'away',
        formation: '3-4-2-1',
        team: { id: '380', displayName: 'Wolverhampton Wanderers' },
        roster: [{ starter: false, subbedIn: true, jersey: '9', position: { abbreviation: 'F' }, athlete: { id: '2', displayName: 'Jorgen Strand Larsen' }, stats: [] }],
      },
    ],
  }, '401879660');

  assert.equal(summary?.ok, true);
  assert.equal(summary?.stats.find((s) => s.key === 'possessionPct')?.home, '35.9%');
  assert.equal(summary?.stats.find((s) => s.key === 'passPct')?.home, '60%');
  assert.equal(summary?.lineups.home?.formation, '4-2-3-1');
  assert.equal(summary?.lineups.home?.starters[0].goals, 2);
  assert.equal(summary?.lineups.away?.subs[0].subbedIn, true);
  assert.equal(summary?.timeline[0].kind, 'goal');
});

test('mbHighlightsRoutes normalizes and deduplicates MovieBox cricket highlights cleanly', () => {
  const list = normalizeMovieboxHighlightList([
    {
      subjectId: '9185464841794998800',
      title: 'Brisbane Heat v Adelaide Strikers | Match 15 Highlights | #BBL16',
      description: 'BBL highlights',
      releaseDate: '2026-12-28',
      duration: 185,
      cover: { url: 'https://pbcdnw.aoneroom.com/cover.jpg' },
      trailer: { videoAddress: { width: 1920, height: 1080, duration: 185 } },
    },
    {
      subjectId: '9185464841794998800',
      title: 'Duplicate ignored',
    },
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].subjectId, '9185464841794998800');
  assert.equal(list[0].duration, 185);
});

test('cricbuzzRoutes parses series directory, full matchDetails, pointsTable, and tournament metadata', () => {
  const now = Date.now();
  const dirBlob = JSON.stringify({
    seriesScheduleData: [{
      date: 'JANUARY 2027',
      series: [
        { id: 12731, name: 'Big Bash League 2026-27', startDt: String(now - 5 * 86_400_000), endDt: String(now + 20 * 86_400_000) },
        { id: 11924, name: 'Zimbabwe tour of India, 2027', startDt: String(now + 2 * 86_400_000), endDt: String(now + 10 * 86_400_000) },
      ],
    }],
  });
  const dir = normalizeCricbuzzSeriesDirectoryBlob(dirBlob, 'League');
  assert.equal(dir.length, 2);
  assert.equal(dir[0].isTournament, true);
  assert.equal(dir[1].isTournament, false);

  const serMatchesBlob = JSON.stringify({
    matchDetails: [{
      matchDetailsMap: {
        key: 'Sat, 12 Dec 2026',
        match: [{
          matchInfo: {
            matchId: 167427,
            seriesId: 12731,
            seriesName: 'Big Bash League 2026-27',
            matchDesc: '1st Match',
            matchFormat: 'T20',
            startDate: String(now - 3600_000),
            endDate: String(now + 3600_000),
            state: 'Complete',
            status: 'Perth Scorchers won by 4 wkts',
            team1: { teamId: 195, teamName: 'Melbourne Renegades', teamSName: 'MLR', imageId: 824985 },
            team2: { teamId: 197, teamName: 'Perth Scorchers', teamSName: 'PRS', imageId: 824983 },
            venueInfo: { ground: 'Marvel Stadium', city: 'Melbourne' },
          },
          matchScore: {
            team1Score: { inngs1: { inningsId: 1, runs: 160, wickets: 7, overs: 20 } },
            team2Score: { inngs1: { inningsId: 2, runs: 164, wickets: 6, overs: 19.2 } },
          },
        }],
      },
    }],
  });
  const serMatches = normalizeCricbuzzSeriesMatchesBlob(serMatchesBlob);
  assert.equal(serMatches.length, 1);
  assert.equal(serMatches[0].isFinished, true);
  assert.equal(serMatches[0].scoreSummary, 'MLR 160/7 (20) · PRS 164/6 (19.2)');

  const ptBlob = JSON.stringify({
    pointsTable: [{
      groupName: 'Teams',
      no_of_qual: 4,
      pointsTableInfo: [{
        teamFullName: 'Brisbane Heat',
        teamName: 'BRH',
        teamId: 193,
        matchesPlayed: 6,
        matchesWon: 4,
        matchesLost: 2,
        matchesTied: 0,
        noRes: 0,
        matchesDrawn: 0,
        nrr: '-0.258',
        points: 8,
        teamMatches: [{ winner: 193, matchId: 167447, matchName: '4th Match', opponentSName: 'HBH', result: 'Won by 5 wkts' }],
      }],
    }],
  });
  const pt = normalizeCricbuzzPointsTableBlob(ptBlob);
  assert.equal(pt.length, 1);
  assert.equal(pt[0].rows[0].teamName, 'BRH');
  assert.equal(pt[0].rows[0].points, 8);
  assert.equal(pt[0].rows[0].recentMatches[0].won, true);

  const grouped = buildSeriesGroups(serMatches, dir);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].isTournament, true);
  assert.equal(grouped[1].seriesName, 'Zimbabwe tour of India, 2027');
});

test('nbaRoutes normalizes ESPN scoreboard, boxscore players, standings, and matches JSON team titles strictly', () => {
  const sampleNbaEv = {
    id: '401910236',
    name: 'Orlando Magic at Detroit Pistons',
    shortName: 'ORL @ DET',
    date: '2027-01-02T00:30Z',
    status: { displayClock: '04:12', period: 3, type: { state: 'in', completed: false, detail: '3rd Qtr 4:12', shortDetail: 'Q3 4:12', description: 'In Progress' } },
    competitions: [{
      venue: { fullName: 'Little Caesars Arena', address: { city: 'Detroit', state: 'MI' } },
      competitors: [
        { id: '8', homeAway: 'home', score: '82', winner: false, records: [{ summary: '20-13' }], linescores: [{ displayValue: '28' }, { displayValue: '27' }, { displayValue: '27' }], team: { id: '8', displayName: 'Detroit Pistons', shortDisplayName: 'Pistons', abbreviation: 'DET' } },
        { id: '19', homeAway: 'away', score: '79', winner: false, records: [{ summary: '18-15' }], linescores: [{ displayValue: '24' }, { displayValue: '30' }, { displayValue: '25' }], team: { id: '19', displayName: 'Orlando Magic', shortDisplayName: 'Magic', abbreviation: 'ORL' } },
      ],
    }],
  };

  const games = normalizeNbaScoreboard({ events: [sampleNbaEv] });
  assert.equal(games.length, 1);
  assert.equal(games[0].isLive, true);
  assert.equal(games[0].scoreSummary, 'ORL 79 - 82 DET');
  assert.equal(games[0].home.linescores.length, 3);
  assert.equal(matchNbaByTitle('Pistons vs Magic', games)?.gameId, '401910236');
  assert.equal(matchNbaByTitle('DET vs ORL', games)?.gameId, '401910236');
  assert.equal(matchNbaByTitle('Pistons vs Celtics', games), null);

  const summary = normalizeNbaSummary({
    header: { id: '401910236', competitions: [{ ...sampleNbaEv.competitions[0], status: sampleNbaEv.status }] },
    boxscore: {
      teams: [
        { team: { id: '8' }, statistics: [{ name: 'fieldGoalPct', displayValue: '49', value: 49 }, { name: 'assists', displayValue: '22', value: 22 }] },
        { team: { id: '19' }, statistics: [{ name: 'fieldGoalPct', displayValue: '45', value: 45 }, { name: 'assists', displayValue: '19', value: 19 }] },
      ],
      players: [
        {
          team: { id: '19', displayName: 'Orlando Magic', abbreviation: 'ORL' },
          statistics: [{
            keys: ['minutes', 'points', 'rebounds', 'assists', 'plusMinus'],
            labels: ['MIN', 'PTS', 'REB', 'AST', '+/-'],
            athletes: [{ starter: true, athlete: { id: 'p1', displayName: 'Paolo Banchero', jersey: '5', position: { abbreviation: 'PF' } }, stats: ['26', '24', '7', '5', '+4'] }],
          }],
        },
        {
          team: { id: '8', displayName: 'Detroit Pistons', abbreviation: 'DET' },
          statistics: [{
            keys: ['minutes', 'points', 'rebounds', 'assists', 'plusMinus'],
            labels: ['MIN', 'PTS', 'REB', 'AST', '+/-'],
            athletes: [{ starter: true, athlete: { id: 'p2', displayName: 'Cade Cunningham', jersey: '2', position: { abbreviation: 'PG' } }, stats: ['27', '26', '6', '8', '+3'] }],
          }],
        },
      ],
    },
    standings: {
      groups: [{
        header: 'Eastern Conference',
        standings: {
          entries: [{
            team: { id: '8', displayName: 'Detroit Pistons', abbreviation: 'DET' },
            stats: [{ name: 'wins', displayValue: '20' }, { name: 'losses', displayValue: '13' }, { name: 'winPercent', displayValue: '.606' }, { name: 'streak', displayValue: 'W3' }],
          }],
        },
      }],
    },
  }, '401910236');

  assert.equal(summary?.ok, true);
  assert.equal(summary?.scoreSummary, 'ORL 79 - 82 DET');
  assert.equal(summary?.stats.find((s) => s.key === 'fieldGoalPct')?.home, '49%');
  assert.equal(summary?.players.home?.starters[0].name, 'Cade Cunningham');
  assert.equal(summary?.players.away?.starters[0].points, 24);
  assert.equal(summary?.standings[0].rows[0].abbreviation, 'DET');
  assert.equal(normalizeNbaStandings({ groups: [] }).length, 0);
});
