import express from 'express';
import ProviderMapping from '../models/ProviderMapping.js';
import { requireAdmin } from './serverOrderRoutes.js';
import {
  saveMapping, reportMappingSuccess, reportMappingFailure,
  invalidateMappingL1, clearCachedStreamsForPrefix,
} from '../utils/providerCache.js';
import { moviboxDubs, revalidateMovieboxDoc } from './moviboxRoutes.js';
import { resolveMbHlsTitle } from './mbHlsRoutes.js';
import { resolveCastle, revalidateCastleDoc } from '../controllers/castleController.js';

// ── Public player routes (/api/anchor/...) ───────────────────────────────────
export const anchorSignalRouter = express.Router();

// Pre-warm MovieBox + Castle mappings & short-lived stream URLs when a user opens a title page
anchorSignalRouter.post('/warm', (req, res) => {
  const tmdbId = /^\d{1,9}$/.test(String(req.body?.tmdbId || '')) ? String(req.body.tmdbId) : '';
  const type = req.body?.type === 'tv' ? 'tv' : 'movie';
  const title = String(req.body?.title || '').slice(0, 200).trim();
  const year = req.body?.year ? String(req.body.year).slice(0, 4) : '';
  const se = type === 'tv' ? String(Math.max(1, parseInt(req.body?.season, 10) || 1)) : '';
  const ep = type === 'tv' ? String(Math.max(1, parseInt(req.body?.episode, 10) || 1)) : '';
  if (!tmdbId && !title) return res.status(400).json({ ok: false, error: 'tmdbId or title required' });

  // Respond immediately; warm both providers in the background
  res.json({ ok: true, warming: true });
  Promise.allSettled([
    resolveMbHlsTitle({ tmdb: tmdbId, title, year: Number(year) || 0, type, se, ep }),
    title ? resolveCastle({ tmdbId, title, year, type, season: se || null, episode: ep || null }) : Promise.resolve(null),
  ]).catch(() => {});
});

// Feedback signal from VideoPlayer / WatchPage (marks cached IDs healthy or stale)
anchorSignalRouter.post('/signal', async (req, res) => {
  const provider = req.body?.provider === 'castle' ? 'castle' : req.body?.provider === 'moviebox' ? 'moviebox' : '';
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
    const provider = ['moviebox', 'castle'].includes(req.query.provider) ? req.query.provider : '';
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

// Pin or update an admin override (replaces hardcoded MB_OVERRIDES)
adminRouter.put('/pin', requireAdmin, async (req, res) => {
  try {
    const provider = ['moviebox', 'castle'].includes(req.body?.provider) ? req.body.provider : '';
    const type = req.body?.type === 'tv' ? 'tv' : 'movie';
    const tmdbId = /^\d{1,9}$/.test(String(req.body?.tmdbId || '')) ? Number(req.body.tmdbId) : null;
    const matchedTitle = String(req.body?.matchedTitle || '').trim();
    const matchedYear = Number(req.body?.matchedYear) || null;
    if (!provider || (!tmdbId && !matchedTitle)) {
      return res.status(400).json({ success: false, message: 'provider and tmdbId (or matchedTitle) are required' });
    }

    let keys = {};
    if (provider === 'moviebox') {
      const subjectId = String(req.body?.subjectId || '').trim();
      const detailPath = String(req.body?.detailPath || '').trim();
      if (!subjectId || !detailPath) {
        return res.status(400).json({ success: false, message: 'MovieBox requires subjectId and detailPath' });
      }
      keys = { subjectId, detailPath, dubs: Array.isArray(req.body?.dubs) ? req.body.dubs : [] };
    } else {
      const movieId = String(req.body?.movieId || '').replace(/[^0-9]/g, '');
      if (!movieId) return res.status(400).json({ success: false, message: 'Castle requires numeric movieId' });
      const seasonMovieIds = (req.body?.seasonMovieIds && typeof req.body.seasonMovieIds === 'object') ? req.body.seasonMovieIds : {};
      keys = { movieId, seasonMovieIds };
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
      dubsChecked: false,
    });
    if (provider === 'castle') clearCachedStreamsForPrefix('castle:');
    res.json({ success: true, item: doc });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

// Force re-verify/re-search a single mapping
adminRouter.post('/:id/revalidate', requireAdmin, async (req, res) => {
  try {
    const doc = await ProviderMapping.findById(req.params.id).lean();
    if (!doc) return res.status(404).json({ success: false, message: 'Mapping not found' });
    invalidateMappingL1(doc.lookupKey, doc.provider);
    if (doc.provider === 'moviebox') {
      if (doc.status === 'pinned') {
        await moviboxDubs({ tmdb: doc.tmdbId, title: doc.matchedTitle, year: doc.matchedYear || 0, type: doc.type });
      } else {
        await revalidateMovieboxDoc(doc);
      }
    } else {
      clearCachedStreamsForPrefix('castle:');
      await revalidateCastleDoc(doc);
    }
    const updated = await ProviderMapping.findById(req.params.id).lean();
    res.json({ success: true, item: updated });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

adminRouter.delete('/:id', requireAdmin, async (req, res) => {
  try {
    const doc = await ProviderMapping.findByIdAndDelete(req.params.id).lean();
    if (doc) {
      invalidateMappingL1(doc.lookupKey, doc.provider);
      if (doc.provider === 'castle') clearCachedStreamsForPrefix('castle:');
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message });
  }
});

export default adminRouter;
