// =====================================================================
// AnchorHD server order — which sources the main player tries, and in what
// order. The frontend (utils/anchorTmdb.js) reads GET / and builds its provider
// list from it; the admin sets it with PUT /.
//
//   GET  /         { order:[key,...], movieboxSkipShort:boolean, moviesdaTamilOnly:boolean }   public
//   PUT  /         { order?:[key,...], movieboxSkipShort?:boolean, moviesdaTamilOnly?:boolean } admin only
//
// Keys: own, castle, moviebox, hdplay4u, languages, singularity, bingr, filmu.
// =====================================================================
import express from 'express';
import mongoose from 'mongoose';
import { requireAdmin, emailFrom } from './serverOrderRoutes.js';

export const SERVER_KEYS = ['own', 'moviebox', 'castle', 'hdplay4u', 'languages', 'singularity', 'bingr', 'filmu'];
// Built-in order — MoviBox and Castle first (zero VPS segment bandwidth), then HDPlay4u fallback.
const DEFAULT_ORDER = ['own', 'moviebox', 'castle', 'hdplay4u', 'languages', 'singularity', 'bingr', 'filmu'];

const schema = new mongoose.Schema({
  _id: { type: String, default: 'anchorServers' },
  order: { type: [String], default: [] },
  disabled: { type: [String], default: [] },
  movieboxSkipShort: { type: Boolean, default: false },
  moviesdaTamilOnly: { type: Boolean, default: false },
  updatedBy: { type: String, default: '' },
  updatedAt: { type: Date, default: Date.now },
}, { versionKey: false });
const AnchorServerConfig = mongoose.models.anchorServerConfig
  || mongoose.model('anchorServerConfig', schema);

// Merge newly added SERVER_KEYS (neither enabled nor explicitly disabled in DB)
// next to their predecessor in DEFAULT_ORDER (e.g. hdplay4u right after moviebox).
export function effectiveOrder(doc) {
  if (!doc?.order?.length) return [...DEFAULT_ORDER];
  const order = [...new Set(doc.order.filter((k) => SERVER_KEYS.includes(k)))];
  const disabled = new Set(Array.isArray(doc.disabled) ? doc.disabled : []);
  for (let i = 0; i < DEFAULT_ORDER.length; i += 1) {
    const key = DEFAULT_ORDER[i];
    if (order.includes(key) || disabled.has(key)) continue;
    const prev = DEFAULT_ORDER[i - 1];
    const prevIdx = prev ? order.indexOf(prev) : -1;
    if (prevIdx >= 0) order.splice(prevIdx + 1, 0, key);
    else order.push(key);
  }
  return order.length ? order : [...DEFAULT_ORDER];
}

// Short in-memory cache so resolvers don't hit MongoDB on every request,
// invalidated immediately when the admin updates the setting.
let _skipShortCache = null; // { value: boolean, at: number }
let _moviesdaTamilOnlyCache = null; // { value: boolean, at: number }
const _cacheClearers = new Set();
export function registerAnchorConfigCacheClearer(fn) {
  if (typeof fn === 'function') _cacheClearers.add(fn);
}
export async function getMovieboxSkipShort() {
  if (_skipShortCache && Date.now() - _skipShortCache.at < 30_000) return _skipShortCache.value;
  try {
    const doc = await AnchorServerConfig.findById('anchorServers').lean();
    const val = !!doc?.movieboxSkipShort;
    _skipShortCache = { value: val, at: Date.now() };
    return val;
  } catch {
    return false;
  }
}
export async function getMoviesdaTamilOnly() {
  if (_moviesdaTamilOnlyCache && Date.now() - _moviesdaTamilOnlyCache.at < 30_000) return _moviesdaTamilOnlyCache.value;
  try {
    const doc = await AnchorServerConfig.findById('anchorServers').lean();
    const val = !!doc?.moviesdaTamilOnly;
    _moviesdaTamilOnlyCache = { value: val, at: Date.now() };
    return val;
  } catch {
    return false;
  }
}

const router = express.Router();

router.get('/', async (_req, res) => {
  const doc = await AnchorServerConfig.findById('anchorServers').lean().catch(() => null);
  const movieboxSkipShort = !!doc?.movieboxSkipShort;
  const moviesdaTamilOnly = !!doc?.moviesdaTamilOnly;
  _skipShortCache = { value: movieboxSkipShort, at: Date.now() };
  _moviesdaTamilOnlyCache = { value: moviesdaTamilOnly, at: Date.now() };
  res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    order: effectiveOrder(doc),
    keys: SERVER_KEYS,
    default: DEFAULT_ORDER,
    movieboxSkipShort,
    moviesdaTamilOnly,
  });
});

router.put('/', requireAdmin, async (req, res) => {
  const hasOrder = Array.isArray(req.body?.order);
  const hasSkip = typeof req.body?.movieboxSkipShort === 'boolean';
  const hasMoviesda = typeof req.body?.moviesdaTamilOnly === 'boolean';
  if (!hasOrder && !hasSkip && !hasMoviesda) {
    return res.status(400).json({ success: false, message: 'Provide order array and/or toggle booleans' });
  }
  const by = String(await emailFrom(req) || '');
  const update = { updatedBy: by, updatedAt: new Date() };
  if (hasOrder) {
    // keep only known keys, no duplicates, and remember explicitly disabled ones
    update.order = [...new Set(req.body.order.filter((k) => SERVER_KEYS.includes(k)))];
    update.disabled = SERVER_KEYS.filter((k) => !update.order.includes(k));
  }
  if (hasSkip) {
    update.movieboxSkipShort = req.body.movieboxSkipShort;
  }
  if (hasMoviesda) {
    update.moviesdaTamilOnly = req.body.moviesdaTamilOnly;
  }
  const doc = await AnchorServerConfig.findByIdAndUpdate(
    'anchorServers',
    { $set: update },
    { upsert: true, new: true }
  ).lean();
  const order = effectiveOrder(doc);
  const movieboxSkipShort = !!doc?.movieboxSkipShort;
  const moviesdaTamilOnly = !!doc?.moviesdaTamilOnly;
  _skipShortCache = { value: movieboxSkipShort, at: Date.now() };
  _moviesdaTamilOnlyCache = { value: moviesdaTamilOnly, at: Date.now() };
  for (const fn of _cacheClearers) { try { fn(); } catch {} }
  console.log(`🎬 AnchorHD config → order:[${order.join(', ')}] movieboxSkipShort:${movieboxSkipShort} moviesdaTamilOnly:${moviesdaTamilOnly} by ${by || 'admin'}`);
  res.json({ success: true, order, movieboxSkipShort, moviesdaTamilOnly });
});

export default router;
