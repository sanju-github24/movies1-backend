import mongoose from 'mongoose';
import ProviderMapping from '../models/ProviderMapping.js';

// ── L1 in-process LRU cache (no external dependency) ────────────────────────
// Maps cacheKey -> { at, ttlMs, value }. JS Map preserves insertion order, so
// delete+set on read gives O(1) LRU eviction.
class LruCache {
  constructor(max = 5000, defaultTtlMs = 20 * 60_000) {
    this.max = max;
    this.defaultTtlMs = defaultTtlMs;
    this.map = new Map();
  }
  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.exp) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }
  set(key, value, ttlMs = this.defaultTtlMs) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, exp: Date.now() + Math.max(1000, ttlMs) });
    while (this.map.size > this.max) {
      this.map.delete(this.map.keys().next().value);
    }
  }
  del(key) { this.map.delete(key); }
  clear() { this.map.clear(); }
}

const l1Mappings = new LruCache(6000, 25 * 60_000);
const l1Streams = new LruCache(2500, 15 * 60_000); // short-lived signed URLs (never saved in Mongo)
const inFlight = new Map();                          // single-flight deduplication

// ── Circuit breaker per provider (transient 5xx/network only) ───────────────
const breakers = {
  moviebox: { failures: 0, openUntil: 0 },
  castle: { failures: 0, openUntil: 0 },
  hdplay4u: { failures: 0, openUntil: 0 },
};
export function isCircuitOpen(provider) {
  const b = breakers[provider];
  return Boolean(b && Date.now() < b.openUntil);
}
export function recordTransientSuccess(provider) {
  const b = breakers[provider];
  if (b) { b.failures = 0; b.openUntil = 0; }
}
export function recordTransientFailure(provider) {
  const b = breakers[provider];
  if (!b) return;
  b.failures += 1;
  if (b.failures >= 6) b.openUntil = Date.now() + 45_000;
}

export function isTransientError(err) {
  if (!err) return false;
  const msg = String(err.message || err);
  const status = err.status || err.response?.status || 0;
  if (status === 429 || status >= 500) return true;
  if (err.name === 'AbortError' || err.name === 'TimeoutError' || err.pool) return true;
  return /timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|fetch failed|network|429|502|503|504|no live Castle host/i.test(msg);
}

// ── Helpers ─────────────────────────────────────────────────────────────────
export const normTitle = (s) => String(s || '')
  .toLowerCase()
  .replace(/\[[^\]]*\]/g, ' ')
  .replace(/\(.*?\)/g, ' ')
  .replace(/&/g, ' and ')
  .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

export function makeLookupKey({ tmdbId, title = '', year = 0, type = 'movie' }) {
  const kType = type === 'tv' ? 'tv' : 'movie';
  const cleanTmdb = String(tmdbId || '').replace(/\D/g, '');
  if (cleanTmdb) return `tmdb:${kType}:${cleanTmdb}`;
  const t = normTitle(title) || 'unknown';
  const y = Number(year) || 0;
  return `title:${kType}:${t}:${y}`;
}

const cacheKeyOf = (lookupKey, provider) => `${provider}:${lookupKey}`;
const dbReady = () => mongoose.connection?.readyState === 1;

const REVALIDATE_MS = 14 * 86_400_000; // 14 days
const PINNED_L1_TTL_MS = 65 * 60_000; // keep pinned titles warm in L1 across hourly syncs
const NEGATIVE_STEPS_MS = [6 * 3600_000, 24 * 3600_000, 7 * 86_400_000];
const negativeBackoffMs = (failCount) => NEGATIVE_STEPS_MS[Math.min(Math.max(0, failCount - 1), NEGATIVE_STEPS_MS.length - 1)];

// Seed built-in overrides once into MongoDB as `pinned` so they become editable in Admin.
let _seeded = false;
export async function ensureSeededMappings() {
  if (_seeded || !dbReady()) return;
  _seeded = true;
  try {
    const seeds = [
      {
        lookupKey: 'tmdb:tv:334412',
        tmdbId: 334412,
        type: 'tv',
        provider: 'moviebox',
        keys: { detailPath: 'student-of-the-year-3-Ol6BuNQgDga', subjectId: '8618161652330021112', dubs: [] },
        matchedTitle: 'Student of the Year 3',
        matchScore: 1,
        source: 'admin',
        status: 'pinned',
        verifiedAt: new Date(),
      },
    ];
    for (const s of seeds) {
      await ProviderMapping.updateOne(
        { lookupKey: s.lookupKey, provider: s.provider },
        { $setOnInsert: s },
        { upsert: true }
      );
    }
    // One-time cleanup: clear Castle negative entries created by the old inverted movieType (1 vs 2) check
    const migFlag = await mongoose.connection.db.collection('anchorserverconfigs')
      .findOne({ _id: 'anchorServers', castleTypeFixedV1: true }).catch(() => null);
    if (!migFlag) {
      const del = await ProviderMapping.deleteMany({ provider: 'castle', status: 'negative' }).catch(() => ({ deletedCount: 0 }));
      await mongoose.connection.db.collection('anchorserverconfigs')
        .updateOne({ _id: 'anchorServers' }, { $set: { castleTypeFixedV1: true } }, { upsert: true }).catch(() => {});
      if (del?.deletedCount) console.log(`🧹 Cleared ${del.deletedCount} stale Castle negative mappings after movieType fix`);
    }
  } catch { /* non-fatal */ }
}

// ── Single-flight helper ────────────────────────────────────────────────────
export function singleFlight(key, fn) {
  if (inFlight.has(key)) return inFlight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

// ── L1 short-term stream cache (for signed URLs, respects expiry) ───────────
export function getCachedStream(key) {
  return l1Streams.get(key);
}
export function setCachedStream(key, value, ttlMs) {
  l1Streams.set(key, value, ttlMs);
}
export function clearCachedStreamsForPrefix(prefix) {
  for (const k of l1Streams.map.keys()) {
    if (k.startsWith(prefix)) l1Streams.del(k);
  }
}

// ── Core L1 -> L2 -> Single-flight lookup & save ────────────────────────────
export async function getMapping({ tmdbId, imdbId = '', title = '', year = 0, type = 'movie', provider }) {
  const kType = type === 'tv' ? 'tv' : 'movie';
  const cleanTmdb = Number(String(tmdbId || '').replace(/\D/g, '')) || null;
  const cleanImdb = /^tt\d+$/i.test(String(imdbId || '').trim()) ? String(imdbId).trim().toLowerCase() : '';
  const hasPrimaryKey = Boolean(cleanTmdb || title);
  const lookupKey = hasPrimaryKey ? makeLookupKey({ tmdbId: cleanTmdb, title, year, type: kType }) : '';
  const cKey = lookupKey ? cacheKeyOf(lookupKey, provider) : '';
  const imdbCacheKey = cleanImdb ? `${provider}:imdb:${kType}:${cleanImdb}` : '';

  if (cKey) {
    const l1 = l1Mappings.get(cKey);
    if (l1 !== undefined) return l1;
  }
  if (imdbCacheKey) {
    const l1Imdb = l1Mappings.get(imdbCacheKey);
    if (l1Imdb !== undefined) return l1Imdb;
  }

  if (!dbReady()) return null;
  await ensureSeededMappings();

  let doc = lookupKey
    ? await ProviderMapping.findOne({ lookupKey, provider }).lean().catch(() => null)
    : null;
  // Also fallback to title key if queried by tmdbId and previously saved by title (or vice versa)
  if (!doc && cleanTmdb && title) {
    const titleKey = makeLookupKey({ tmdbId: null, title, year, type: kType });
    doc = await ProviderMapping.findOne({ lookupKey: titleKey, provider }).lean().catch(() => null);
    if (doc && doc.status !== 'negative') {
      // Promote/alias to tmdb lookupKey too for instant future lookups
      ProviderMapping.updateOne(
        { lookupKey, provider },
        { $setOnInsert: { ...doc, _id: undefined, lookupKey, tmdbId: cleanTmdb } },
        { upsert: true }
      ).catch(() => {});
    }
  }
  // Fallback by IMDb ID (e.g., HDPlay4u lookups passing only imdb=tt...)
  if (!doc && cleanImdb) {
    doc = await ProviderMapping.findOne({ provider, type: kType, 'keys.imdbId': cleanImdb }).lean().catch(() => null);
  }
  if (!doc) return null;

  if (doc.status === 'negative') {
    if (doc.negativeUntil && new Date(doc.negativeUntil).getTime() > Date.now()) {
      const ttl = Math.min(30 * 60_000, new Date(doc.negativeUntil).getTime() - Date.now());
      if (cKey) l1Mappings.set(cKey, doc, ttl);
      return doc;
    }
    return null; // backoff expired — allow re-search
  }

  if (doc.status === 'pinned') {
    if (cKey) l1Mappings.set(cKey, doc, PINNED_L1_TTL_MS);
    const docImdb = /^tt\d+$/i.test(String(doc.keys?.imdbId || '')) ? String(doc.keys.imdbId).toLowerCase() : cleanImdb;
    if (docImdb) l1Mappings.set(`${provider}:imdb:${kType}:${docImdb}`, doc, PINNED_L1_TTL_MS);
    return doc;
  }

  if (cKey) l1Mappings.set(cKey, doc);
  const docImdb = /^tt\d+$/i.test(String(doc.keys?.imdbId || '')) ? String(doc.keys.imdbId).toLowerCase() : cleanImdb;
  if (docImdb) l1Mappings.set(`${provider}:imdb:${kType}:${docImdb}`, doc);
  return doc;
}

export async function saveMapping({
  tmdbId = null, title = '', year = 0, type = 'movie', provider,
  keys, matchedTitle = '', matchedYear = null, matchScore = 1,
  source = 'search', status = 'ok', dubsChecked = false,
}) {
  const kType = type === 'tv' ? 'tv' : 'movie';
  const cleanTmdb = Number(String(tmdbId || '').replace(/\D/g, '')) || null;
  const lookupKey = makeLookupKey({ tmdbId: cleanTmdb, title, year, type: kType });
  const cKey = cacheKeyOf(lookupKey, provider);
  const docImdb = /^tt\d+$/i.test(String(keys?.imdbId || '')) ? String(keys.imdbId).toLowerCase() : '';
  const now = new Date();

  if (!dbReady()) {
    const mem = { lookupKey, tmdbId: cleanTmdb, type: kType, provider, keys, matchedTitle, matchedYear, matchScore, source, status, verifiedAt: now, dubsCheckedAt: dubsChecked ? now : null };
    l1Mappings.set(cKey, mem);
    if (docImdb) l1Mappings.set(`${provider}:imdb:${kType}:${docImdb}`, mem);
    return mem;
  }

  const existing = await ProviderMapping.findOne({ lookupKey, provider }).lean().catch(() => null);
  // Never auto-overwrite an admin-pinned mapping
  if (existing && existing.status === 'pinned' && source !== 'admin') {
    l1Mappings.set(cKey, existing);
    if (docImdb) l1Mappings.set(`${provider}:imdb:${kType}:${docImdb}`, existing);
    return existing;
  }

  const prev = existing?.keys && (existing.keys.subjectId || existing.keys.movieId || existing.keys.watchPath || existing.keys.imdbId) && existing.status !== 'negative'
    ? existing.keys
    : existing?.previous || null;

  const doc = await ProviderMapping.findOneAndUpdate(
    { lookupKey, provider },
    {
      $set: {
        ...(cleanTmdb ? { tmdbId: cleanTmdb } : {}),
        type: kType,
        keys,
        matchedTitle,
        matchedYear: matchedYear || null,
        matchScore,
        source,
        status,
        verifiedAt: now,
        ...(dubsChecked ? { dubsCheckedAt: now } : {}),
        failCount: 0,
        negativeUntil: null,
        lastError: '',
        ...(prev ? { previous: prev } : {}),
      },
    },
    { upsert: true, new: true }
  ).lean();

  const l1Ttl = doc?.status === 'pinned' ? PINNED_L1_TTL_MS : undefined;
  l1Mappings.set(cKey, doc, l1Ttl);
  if (docImdb) l1Mappings.set(`${provider}:imdb:${kType}:${docImdb}`, doc, l1Ttl);
  // Also populate title L1 alias if saved by tmdbId + matchedTitle so title-only lookups hit immediately
  if (cleanTmdb && (title || matchedTitle)) {
    const altKey = cacheKeyOf(makeLookupKey({ tmdbId: null, title: title || matchedTitle, year: year || matchedYear || 0, type: kType }), provider);
    l1Mappings.set(altKey, doc, l1Ttl);
  }
  return doc;
}

export async function updateMappingKeys({ tmdbId = null, title = '', year = 0, type = 'movie', provider, patchKeys = {}, dubsChecked = false }) {
  const kType = type === 'tv' ? 'tv' : 'movie';
  const cleanTmdb = Number(String(tmdbId || '').replace(/\D/g, '')) || null;
  const lookupKey = makeLookupKey({ tmdbId: cleanTmdb, title, year, type: kType });
  const cKey = cacheKeyOf(lookupKey, provider);
  const setObj = { verifiedAt: new Date(), failCount: 0, lastError: '' };
  if (dubsChecked) setObj.dubsCheckedAt = new Date();
  for (const [k, v] of Object.entries(patchKeys)) setObj[`keys.${k}`] = v;

  if (!dbReady()) {
    l1Mappings.del(cKey);
    return null;
  }
  const doc = await ProviderMapping.findOneAndUpdate(
    { lookupKey, provider },
    { $set: setObj },
    { new: true }
  ).lean().catch(() => null);
  if (doc) l1Mappings.set(cKey, doc);
  return doc;
}

export async function reportMappingSuccess({ tmdbId = null, title = '', year = 0, type = 'movie', provider }) {
  const kType = type === 'tv' ? 'tv' : 'movie';
  const cleanTmdb = Number(String(tmdbId || '').replace(/\D/g, '')) || null;
  const lookupKey = makeLookupKey({ tmdbId: cleanTmdb, title, year, type: kType });
  const cKey = cacheKeyOf(lookupKey, provider);
  if (!dbReady()) return;
  const doc = await ProviderMapping.findOneAndUpdate(
    { lookupKey, provider, status: { $ne: 'negative' } },
    { $set: { lastSuccessAt: new Date(), failCount: 0, lastError: '' } },
    { new: true }
  ).lean().catch(() => null);
  if (doc) l1Mappings.set(cKey, doc);
}

export async function reportMappingFailure({
  tmdbId = null, title = '', year = 0, type = 'movie', provider,
  reason = '', definitive = true,
}) {
  if (!definitive) return null; // never penalize mappings for transient network/5xx errors
  const kType = type === 'tv' ? 'tv' : 'movie';
  const cleanTmdb = Number(String(tmdbId || '').replace(/\D/g, '')) || null;
  const lookupKey = makeLookupKey({ tmdbId: cleanTmdb, title, year, type: kType });
  const cKey = cacheKeyOf(lookupKey, provider);

  if (!dbReady()) {
    l1Mappings.del(cKey);
    return null;
  }

  const existing = await ProviderMapping.findOne({ lookupKey, provider }).lean().catch(() => null);
  if (existing?.status === 'pinned') return existing; // never auto-break pinned overrides

  const nextFail = (existing?.failCount || 0) + 1;
  const becomeNegative = !existing || nextFail >= 3;
  const nextStatus = becomeNegative ? 'negative' : 'stale';
  const negativeUntil = becomeNegative ? new Date(Date.now() + negativeBackoffMs(nextFail)) : null;

  const doc = await ProviderMapping.findOneAndUpdate(
    { lookupKey, provider },
    {
      $set: {
        ...(cleanTmdb ? { tmdbId: cleanTmdb } : {}),
        type: kType,
        status: nextStatus,
        failCount: nextFail,
        negativeUntil,
        lastError: String(reason || '').slice(0, 300),
        ...(existing?.keys && existing.status !== 'negative' ? { previous: existing.keys } : {}),
      },
    },
    { upsert: true, new: true }
  ).lean().catch(() => null);

  if (becomeNegative && doc) {
    l1Mappings.set(cKey, doc, Math.min(30 * 60_000, negativeBackoffMs(nextFail)));
  } else {
    l1Mappings.del(cKey);
  }
  return doc;
}

export function needsRevalidation(doc) {
  if (!doc || doc.status === 'pinned') return false;
  if (doc.status === 'stale') return true;
  if (!doc.verifiedAt) return true;
  return Date.now() - new Date(doc.verifiedAt).getTime() > REVALIDATE_MS;
}

export function invalidateMappingL1(lookupKey, provider) {
  l1Mappings.del(cacheKeyOf(lookupKey, provider));
}

// ── Boot prewarm & periodic stale sweep ─────────────────────────────────────
export async function prewarmMappings(limit = 500) {
  if (!dbReady()) return 0;
  await ensureSeededMappings();
  try {
    const docs = await ProviderMapping.find({ status: { $in: ['ok', 'pinned'] } })
      .sort({ lastSuccessAt: -1, updatedAt: -1 })
      .limit(limit)
      .lean();
    for (const d of docs) {
      const ttl = d.status === 'pinned' ? PINNED_L1_TTL_MS : undefined;
      l1Mappings.set(cacheKeyOf(d.lookupKey, d.provider), d, ttl);
      const docImdb = /^tt\d+$/i.test(String(d.keys?.imdbId || '')) ? String(d.keys.imdbId).toLowerCase() : '';
      if (docImdb) l1Mappings.set(`${d.provider}:imdb:${d.type}:${docImdb}`, d, ttl);
      if (d.tmdbId && d.matchedTitle) {
        const altKey = cacheKeyOf(makeLookupKey({ tmdbId: null, title: d.matchedTitle, year: d.matchedYear || 0, type: d.type }), d.provider);
        l1Mappings.set(altKey, d, ttl);
      }
    }
    if (docs.length) console.log(`⚡ Prewarmed ${docs.length} provider mappings into L1 cache`);
    return docs.length;
  } catch {
    return 0;
  }
}

export async function runRevalidateSweep(handlers = {}) {
  if (!dbReady()) return;
  try {
    const cutoff = new Date(Date.now() - REVALIDATE_MS);
    const docs = await ProviderMapping.find({
      status: { $in: ['stale', 'ok'] },
      $or: [{ status: 'stale' }, { verifiedAt: { $lt: cutoff } }, { verifiedAt: null }],
    }).sort({ verifiedAt: 1 }).limit(15).lean();
    for (const doc of docs) {
      const fn = handlers[doc.provider];
      if (typeof fn === 'function') {
        await fn(doc).catch(() => {});
        await new Promise((r) => setTimeout(r, 400)); // gentle throttle
      }
    }
  } catch { /* non-fatal */ }
}
