import express from 'express';
import ProviderMapping from '../models/ProviderMapping.js';
import { requireAdmin } from './serverOrderRoutes.js';
import { TMDB_API_KEY } from './tmdbRoutes.js';
import {
  getMapping, saveMapping, reportMappingSuccess, reportMappingFailure,
  invalidateMappingL1, clearCachedStreamsForPrefix, makeLookupKey,
} from '../utils/providerCache.js';
import {
  clearMoviboxCache, searchMovieboxCandidates, fetchDetailDubs,
  syncLatestMoviebox, getMovieboxLatestSyncStatus,
} from './moviboxRoutes.js';
import { resolveMbHlsTitle, clearMbHlsCaches } from './mbHlsRoutes.js';
import { resolveCastle, searchCastleCandidates, castleDetail } from '../controllers/castleController.js';
import {
  resolveHdplay4u, searchHdplay4uCandidates, clearHdplay4uCache,
  syncLatestHdplay4u, getHdplay4uLatestSyncStatus,
} from './hdplay4uRoutes.js';

const ALL_PROVIDERS = ['moviebox', 'castle', 'hdplay4u'];

async function tmdbMetaFor(tmdbId, type = 'movie') {
  const clean = String(tmdbId || '').replace(/\D/g, '');
  if (!clean || !TMDB_API_KEY) return { title: '', year: 0 };
  try {
    const r = await fetch(`https://api.themoviedb.org/3/${type === 'tv' ? 'tv' : 'movie'}/${clean}?api_key=${TMDB_API_KEY}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return { title: '', year: 0 };
    const d = await r.json();
    return {
      title: d.title || d.name || '',
      year: Number(String(d.release_date || d.first_air_date || '').slice(0, 4)) || 0,
    };
  } catch {
    return { title: '', year: 0 };
  }
}

async function refetchProvider({ doc = null, tmdbId = null, type = 'movie', title = '', year = 0, provider }) {
  const kType = (doc?.type || type) === 'tv' ? 'tv' : 'movie';
  const cleanTmdb = doc?.tmdbId || (Number(String(tmdbId || '').replace(/\D/g, '')) || null);
  let useTitle = String(title || doc?.matchedTitle || '').trim();
  let useYear = Number(year || doc?.matchedYear || 0);

  if (!useTitle && cleanTmdb) {
    const tm = await tmdbMetaFor(cleanTmdb, kType);
    useTitle = tm.title;
    if (!useYear) useYear = tm.year;
  }

  const lookupKey = doc?.lookupKey || makeLookupKey({ tmdbId: cleanTmdb, title: useTitle, year: useYear, type: kType });
  invalidateMappingL1(lookupKey, provider);

  if (provider === 'moviebox') {
    const oldSubIds = [
      doc?.keys?.subjectId,
      ...(doc?.keys?.dubs || []).map((d) => d.subjectId),
    ].filter(Boolean);
    clearMoviboxCache();
    clearMbHlsCaches({ tmdb: cleanTmdb ? String(cleanTmdb) : '', title: useTitle, subjectIds: oldSubIds });

    const out = await resolveMbHlsTitle({
      tmdb: cleanTmdb ? String(cleanTmdb) : '',
      title: useTitle,
      year: useYear,
      type: kType,
      se: kType === 'tv' ? '1' : '',
      ep: kType === 'tv' ? '1' : '',
      forceRefresh: true,
    });
    const updated = await ProviderMapping.findOne({ lookupKey, provider: 'moviebox' }).lean();
    const langs = updated?.keys?.dubs?.length || 0;
    const hlsCount = out?.streams?.length || 0;
    const mp4Count = out?.mp4?.length || 0;
    return {
      item: updated,
      summary: langs || hlsCount || mp4Count
        ? `MoviBox refetched — ${langs} language(s), ${hlsCount} HLS, ${mp4Count} MP4`
        : 'MoviBox refetched — no streams found upstream',
    };
  }

  if (provider === 'hdplay4u') {
    clearHdplay4uCache();
    const out = await resolveHdplay4u({
      imdbId: doc?.keys?.imdbId || '',
      tmdbId: cleanTmdb ? String(cleanTmdb) : '',
      title: useTitle,
      year: useYear || 0,
      type: kType,
      season: kType === 'tv' ? 1 : 1,
      episode: 1,
      forceRefresh: true,
    });
    const updated = await ProviderMapping.findOne({ lookupKey, provider: 'hdplay4u' }).lean();
    const langCount = out?.languages?.length || updated?.keys?.languages?.length || 0;
    const qualCount = out?.qualities?.length || updated?.keys?.qualities?.length || 0;
    return {
      item: updated,
      summary: out?.ok
        ? `HDPlay4u refetched — ${langCount} language(s), ${qualCount} quality option(s)`
        : `HDPlay4u refetched — ${out?.reason || 'no streams found upstream'}`,
    };
  }

  // Castle
  clearCachedStreamsForPrefix('castle:');
  const out = await resolveCastle({
    tmdbId: cleanTmdb ? String(cleanTmdb) : '',
    title: useTitle,
    year: useYear || null,
    type: kType,
    season: kType === 'tv' ? 1 : null,
    episode: kType === 'tv' ? 1 : null,
    forceRefresh: true,
  });
  const updated = await ProviderMapping.findOne({ lookupKey, provider: 'castle' }).lean();
  const streamCount = out?.servers?.length || 0;
  const langCount = out?.languages?.length || 0;
  return {
    item: updated,
    summary: streamCount
      ? `Castle refetched — ${streamCount} stream(s), ${langCount} language(s)`
      : `Castle refetched — ${out?.reason || 'no streams found upstream'}`,
  };
}

// ── Public player routes (/api/anchor/...) ───────────────────────────────────
export const anchorSignalRouter = express.Router();

// Pre-warm MovieBox + Castle stream URLs when a user opens a title page.
// With onlyIfCached=true (default), ONLY titles already pinned or stored in DB
// are warmed — uncached titles do zero upstream searches until Play is clicked.
anchorSignalRouter.post('/warm', async (req, res) => {
  const tmdbId = /^\d{1,9}$/.test(String(req.body?.tmdbId || '')) ? String(req.body.tmdbId) : '';
  const imdbId = /^tt\d+$/i.test(String(req.body?.imdbId || '').trim()) ? String(req.body.imdbId).trim().toLowerCase() : '';
  const type = req.body?.type === 'tv' ? 'tv' : 'movie';
  const title = String(req.body?.title || '').slice(0, 200).trim();
  const year = req.body?.year ? String(req.body.year).slice(0, 4) : '';
  const se = type === 'tv' ? String(Math.max(1, parseInt(req.body?.season, 10) || 1)) : '';
  const ep = type === 'tv' ? String(Math.max(1, parseInt(req.body?.episode, 10) || 1)) : '';
  const onlyIfCached = req.body?.onlyIfCached !== false;
  if (!tmdbId && !imdbId && !title) return res.status(400).json({ ok: false, error: 'tmdbId, imdbId or title required' });

  if (!onlyIfCached) {
    res.json({ ok: true, hasCached: true, warming: true });
    Promise.allSettled([
      resolveMbHlsTitle({ tmdb: tmdbId, title, year: Number(year) || 0, type, se, ep }),
      title ? resolveCastle({ tmdbId, title, year, type, season: se || null, episode: ep || null }) : Promise.resolve(null),
      resolveHdplay4u({ imdbId, tmdbId, title, year: Number(year) || 0, type, season: se || 1, episode: ep || 1 }),
    ]).catch(() => {});
    return;
  }

  try {
    const [mbDoc, csDoc, hdDoc] = await Promise.all([
      getMapping({ tmdbId, title, year: Number(year) || 0, type, provider: 'moviebox' }),
      getMapping({ tmdbId, title, year: Number(year) || 0, type, provider: 'castle' }),
      getMapping({ tmdbId, imdbId, title, year: Number(year) || 0, type, provider: 'hdplay4u' }),
    ]);
    const mbHit = Boolean(mbDoc && (mbDoc.status === 'pinned' || mbDoc.status === 'ok') && mbDoc.keys?.subjectId);
    const csHit = Boolean(csDoc && (csDoc.status === 'pinned' || csDoc.status === 'ok') && csDoc.keys?.movieId);
    const hdHit = Boolean(hdDoc && (hdDoc.status === 'pinned' || hdDoc.status === 'ok') && (hdDoc.keys?.watchPath || hdDoc.keys?.imdbId));
    const hasCached = mbHit || csHit || hdHit;
    const pinned = [
      mbHit && mbDoc.status === 'pinned' ? 'moviebox' : null,
      csHit && csDoc.status === 'pinned' ? 'castle' : null,
      hdHit && hdDoc.status === 'pinned' ? 'hdplay4u' : null,
    ].filter(Boolean);
    res.json({
      ok: true,
      hasCached,
      providers: [mbHit ? 'moviebox' : null, csHit ? 'castle' : null, hdHit ? 'hdplay4u' : null].filter(Boolean),
      pinned,
    });

    if (hasCached) {
      Promise.allSettled([
        mbHit ? resolveMbHlsTitle({ tmdb: tmdbId, title: mbDoc.matchedTitle || title, year: Number(year) || 0, type, se, ep }) : Promise.resolve(null),
        csHit ? resolveCastle({ tmdbId, title: csDoc.matchedTitle || title, year, type, season: se || null, episode: ep || null, movieId: csDoc.keys?.seasonMovieIds?.[se] || csDoc.keys.movieId }) : Promise.resolve(null),
        hdHit ? resolveHdplay4u({ imdbId: hdDoc.keys?.imdbId || '', tmdbId, title: hdDoc.matchedTitle || title, year: Number(year) || 0, type, season: se || 1, episode: ep || 1 }) : Promise.resolve(null),
      ]).catch(() => {});
    }
  } catch {
    res.json({ ok: true, hasCached: false, providers: [], pinned: [] });
  }
});

// Feedback signal from VideoPlayer / WatchPage (marks cached IDs healthy or stale)
anchorSignalRouter.post('/signal', async (req, res) => {
  const provider = ALL_PROVIDERS.includes(req.body?.provider) ? req.body.provider : '';
  if (!provider) return res.status(400).json({ ok: false, error: 'invalid provider' });
  const tmdbId = /^\d{1,9}$/.test(String(req.body?.tmdbId || '')) ? Number(req.body.tmdbId) : null;
  const type = req.body?.type === 'tv' ? 'tv' : 'movie';
  const title = String(req.body?.title || '').slice(0, 200);
  const year = Number(req.body?.year) || 0;
  const ok = !!req.body?.ok;
  const reason = String(req.body?.reason || '').slice(0, 200);

  if (!tmdbId && !title) return res.status(400).json({ ok: false, error: 'tmdbId or title required' });
  try {
    if (ok) {
      await reportMappingSuccess({ tmdbId, title, year, type, provider });
    } else {
      await reportMappingFailure({ tmdbId, title, year, type, provider, reason: reason || 'player_rejected', definitive: true });
    }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Admin routes (/api/provider-mappings/...) ────────────────────────────────
const adminRouter = express.Router();

adminRouter.get('/', requireAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const provider = ALL_PROVIDERS.includes(req.query.provider) ? req.query.provider : '';
    const status = ['ok', 'pinned', 'stale', 'negative'].includes(req.query.status) ? req.query.status : '';
    const limit = Math.min(100, Math.max(10, parseInt(req.query.limit, 10) || 40));

    const filter = {};
    if (provider) filter.provider = provider;
    if (status) filter.status = status;
    if (q) {
      if (/^\d+$/.test(q)) filter.tmdbId = Number(q);
      else filter.$or = [
        { matchedTitle: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
        { lookupKey: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
      ];
    }

    const [items, countsRaw] = await Promise.all([
      ProviderMapping.find(filter).sort({ updatedAt: -1 }).limit(limit).lean(),
      ProviderMapping.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
    ]);
    const counts = { ok: 0, pinned: 0, stale: 0, negative: 0, total: 0 };
    for (const c of countsRaw) {
      if (c._id in counts) counts[c._id] = c.n;
      counts.total += c.n;
    }
    res.json({ success: true, items, counts });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

adminRouter.get('/moviebox/latest-status', requireAdmin, (_req, res) => {
  res.json({ success: true, status: getMovieboxLatestSyncStatus() });
});

adminRouter.post('/moviebox/sync-latest', requireAdmin, async (req, res) => {
  try {
    const pages = Math.min(4, Math.max(1, Number(req.body?.pages) || 2));
    const warmLimit = Math.min(40, Math.max(0, Number(req.body?.warmLimit) || 20));
    const force = Boolean(req.body?.force);
    const stats = await syncLatestMoviebox({ pages, warmLimit, force });
    res.json({
      success: Boolean(stats?.ok),
      stats,
      message: `MoviBox latest synced — ${stats.found} scanned, ${stats.pinned} newly pinned, ${stats.alreadyPinned} already pinned, ${stats.warmed} warmed`,
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

adminRouter.get('/hdplay4u/latest-status', requireAdmin, (_req, res) => {
  res.json({ success: true, status: getHdplay4uLatestSyncStatus() });
});

adminRouter.post('/hdplay4u/sync-latest', requireAdmin, async (req, res) => {
  try {
    const pages = Math.min(5, Math.max(1, Number(req.body?.pages) || 2));
    const warmLimit = Math.min(40, Math.max(0, Number(req.body?.warmLimit) || 20));
    const force = Boolean(req.body?.force);
    const stats = await syncLatestHdplay4u({ pages, warmLimit, force });
    res.json({
      success: Boolean(stats?.ok),
      stats,
      message: `HDPlay4u latest synced — ${stats.found} scanned, ${stats.pinned} newly pinned, ${stats.alreadyPinned} already pinned, ${stats.warmed} warmed`,
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Search MoviBox, Castle & HDPlay4u upstream candidates by title or TMDB ID so admin can inspect/copy/pin IDs
adminRouter.get('/lookup', requireAdmin, async (req, res) => {
  try {
    const tmdbId = /^\d{1,9}$/.test(String(req.query.tmdbId || '')) ? String(req.query.tmdbId) : '';
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    const provider = ALL_PROVIDERS.includes(req.query.provider) ? req.query.provider : 'all';
    let q = String(req.query.q || '').trim();
    let year = 0;

    if (tmdbId) {
      const tm = await tmdbMetaFor(tmdbId, type);
      if (!q) q = tm.title;
      year = tm.year;
    }
    if (!q) return res.status(400).json({ success: false, message: 'Provide a title query or valid TMDB ID' });

    const [mbRes, castleRes, hdRes] = await Promise.all([
      (provider === 'all' || provider === 'moviebox')
        ? searchMovieboxCandidates(q, type).then((items) => ({ items, error: '' })).catch((e) => ({ items: [], error: e.message }))
        : Promise.resolve({ items: [], error: '' }),
      (provider === 'all' || provider === 'castle')
        ? searchCastleCandidates(q).then((items) => ({ items, error: '' })).catch((e) => ({ items: [], error: e.message }))
        : Promise.resolve({ items: [], error: '' }),
      (provider === 'all' || provider === 'hdplay4u')
        ? searchHdplay4uCandidates(q, type).then((items) => ({ items, error: '' })).catch((e) => ({ items: [], error: e.message }))
        : Promise.resolve({ items: [], error: '' }),
    ]);

    res.json({
      success: true,
      query: q,
      tmdbId: tmdbId ? Number(tmdbId) : null,
      year: year || null,
      type,
      moviebox: mbRes.items,
      movieboxError: mbRes.error || undefined,
      castle: castleRes.items,
      castleError: castleRes.error || undefined,
      hdplay4u: hdRes.items,
      hdplay4uError: hdRes.error || undefined,
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Pin or update an admin override (replaces hardcoded MB_OVERRIDES)
adminRouter.put('/pin', requireAdmin, async (req, res) => {
  try {
    const provider = ALL_PROVIDERS.includes(req.body?.provider) ? req.body.provider : '';
    const type = req.body?.type === 'tv' ? 'tv' : 'movie';
    const tmdbId = /^\d{1,9}$/.test(String(req.body?.tmdbId || '')) ? Number(req.body.tmdbId) : null;
    let matchedTitle = String(req.body?.matchedTitle || '').trim();
    let matchedYear = Number(req.body?.matchedYear) || null;
    if (!provider || (!tmdbId && !matchedTitle)) {
      return res.status(400).json({ success: false, message: 'provider and tmdbId (or matchedTitle) are required' });
    }
    if (!matchedTitle && tmdbId) {
      const tm = await tmdbMetaFor(tmdbId, type);
      matchedTitle = tm.title;
      if (!matchedYear) matchedYear = tm.year || null;
    }

    let keys = {};
    let dubsChecked = false;
    if (provider === 'moviebox') {
      const subjectId = String(req.body?.subjectId || '').trim();
      const detailPath = String(req.body?.detailPath || '').trim();
      if (!subjectId || !detailPath) {
        return res.status(400).json({ success: false, message: 'MovieBox requires subjectId and detailPath' });
      }
      let dubs = Array.isArray(req.body?.dubs) && req.body.dubs.length ? req.body.dubs : [];
      if (!dubs.length) {
        // Fetch all dubs + their subjectIds immediately so repeat access resolves from DB
        try { dubs = await fetchDetailDubs({ subjectId, detailPath }); } catch { dubs = []; }
      }
      dubsChecked = dubs.length > 0;
      keys = { subjectId, detailPath, dubs };
    } else if (provider === 'castle') {
      const movieId = String(req.body?.movieId || '').replace(/[^0-9]/g, '');
      if (!movieId) return res.status(400).json({ success: false, message: 'Castle requires numeric movieId' });
      let seasonMovieIds = (req.body?.seasonMovieIds && typeof req.body.seasonMovieIds === 'object') ? req.body.seasonMovieIds : {};
      if (type === 'tv' && !Object.keys(seasonMovieIds).length) {
        try {
          const det = await castleDetail(movieId);
          const sm = {};
          for (const s of det?.seasons || []) {
            if (s.number != null && s.movieId) sm[String(s.number)] = String(s.movieId);
          }
          seasonMovieIds = sm;
        } catch { /* non-fatal */ }
      }
      keys = { movieId, seasonMovieIds };
    } else {
      const imdbRaw = String(req.body?.imdbId || '').trim().toLowerCase();
      const imdbId = /^tt\d+$/i.test(imdbRaw) ? imdbRaw : '';
      let watchPath = String(req.body?.watchPath || '').trim();
      if (/^https?:\/\//i.test(watchPath)) {
        try { watchPath = new URL(watchPath).pathname; } catch { /* keep raw */ }
      }
      if (!watchPath && imdbId) {
        watchPath = type === 'tv' ? `/series/${imdbId}` : `/watch/${imdbId}`;
      }
      if (!watchPath && !imdbId) {
        return res.status(400).json({ success: false, message: 'HDPlay4u requires IMDb ID (e.g. tt38192494) or watchPath (e.g. /watch/tt38192494)' });
      }
      const cleanPath = String(watchPath).replace(/\/s-\d+\/ep-\d+$/i, '');
      let languages = Array.isArray(req.body?.languages) ? req.body.languages : [];
      let qualities = Array.isArray(req.body?.qualities) ? req.body.qualities : [];
      let seasons = Array.isArray(req.body?.seasons) ? req.body.seasons : [];
      if (type === 'tv' && (!seasons.length || !languages.length)) {
        try {
          const probe = await resolveHdplay4u({ imdbId, tmdbId: tmdbId ? String(tmdbId) : '', title: matchedTitle, year: matchedYear || 0, type, season: 1, episode: 1, forceRefresh: true });
          if (probe?.seasons) {
            seasons = Object.values(probe.seasons).sort((a, b) => a.number - b.number).map((s) => `S${s.number} (${s.episodes.length} eps)`);
          }
          if (!languages.length && probe?.languages?.length) languages = probe.languages.map((l) => l.name || l.code).filter(Boolean);
          if (!qualities.length && probe?.qualities?.length) qualities = probe.qualities.map((q) => q.label || q.slug).filter(Boolean);
        } catch { /* non-fatal */ }
      }
      keys = { imdbId, watchPath: cleanPath, languages, qualities, seasons };
      dubsChecked = languages.length > 0;
    }

    const doc = await saveMapping({
      tmdbId,
      title: matchedTitle,
      year: matchedYear || 0,
      type,
      provider,
      keys,
      matchedTitle,
      matchedYear,
      matchScore: 1,
      source: 'admin',
      status: 'pinned',
      dubsChecked,
    });
    if (provider === 'castle') clearCachedStreamsForPrefix('castle:');
    else if (provider === 'hdplay4u') clearHdplay4uCache();
    else { clearMoviboxCache(); clearMbHlsCaches({ tmdb: tmdbId ? String(tmdbId) : '', title: matchedTitle }); }
    res.json({ success: true, item: doc });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Deep refetch by TMDB ID / title (clears all caches & pulls latest HD/languages for MovieBox, Castle & HDPlay4u)
adminRouter.post('/refetch-title', requireAdmin, async (req, res) => {
  try {
    const tmdbId = /^\d{1,9}$/.test(String(req.body?.tmdbId || '')) ? Number(req.body.tmdbId) : null;
    const type = req.body?.type === 'tv' ? 'tv' : 'movie';
    const title = String(req.body?.title || '').trim();
    const year = Number(req.body?.year) || 0;
    const onlyProvider = ALL_PROVIDERS.includes(req.body?.provider) ? req.body.provider : '';
    if (!tmdbId && !title) {
      return res.status(400).json({ success: false, message: 'tmdbId or title is required' });
    }
    const providers = onlyProvider ? [onlyProvider] : ALL_PROVIDERS;
    const results = [];
    for (const p of providers) {
      const lookupKey = makeLookupKey({ tmdbId, title, year, type });
      const existing = await ProviderMapping.findOne({ lookupKey, provider: p }).lean().catch(() => null);
      const r = await refetchProvider({ doc: existing, tmdbId, type, title, year, provider: p }).catch((e) => ({ summary: `${p}: ${e.message}` }));
      results.push(r.summary);
    }
    res.json({ success: true, message: results.join(' | ') });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Deep refetch a specific mapping (clears L1/route/folder caches, refreshes dubs/HD streams/IDs)
async function handleRefetchById(req, res) {
  try {
    const doc = await ProviderMapping.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ success: false, message: 'Mapping not found' });
    const { item, summary } = await refetchProvider({ doc, provider: doc.provider });
    res.json({ success: true, item, message: summary });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
}
adminRouter.post('/:id/refetch', requireAdmin, handleRefetchById);
adminRouter.post('/:id/revalidate', requireAdmin, handleRefetchById);

adminRouter.delete('/:id', requireAdmin, async (req, res) => {
  try {
    const doc = await ProviderMapping.findByIdAndDelete(req.params.id).lean();
    if (doc) {
      invalidateMappingL1(doc.lookupKey, doc.provider);
      if (doc.provider === 'castle') clearCachedStreamsForPrefix('castle:');
      else if (doc.provider === 'hdplay4u') clearHdplay4uCache();
      else {
        clearMoviboxCache();
        clearMbHlsCaches({ tmdb: doc.tmdbId ? String(doc.tmdbId) : '', title: doc.matchedTitle, subjectIds: [doc.keys?.subjectId] });
      }
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

export default adminRouter;
