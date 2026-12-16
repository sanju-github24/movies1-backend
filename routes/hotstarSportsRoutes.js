/* Hotstar sports live posters (/in/sports).
 *
 * GET    /         Returns live Hotstar sports posters (synced snapshot in
 *                  MongoDB if unexpired, otherwise direct Hotstar BFF scrape).
 * POST   /         Admin / sync-key pushes a fresh snapshot from a non-blocked
 *                  connection, persisted in MongoDB for both VPS and Render.
 * DELETE /         Admin / sync-key clears the stored snapshot.
 */
import crypto from "crypto";
import express from "express";
import mongoose from "mongoose";
import { emailFrom, requireAdmin } from "./serverOrderRoutes.js";

const router = express.Router();

const FRESHSTART_URL = "https://www.hotstar.com/api/internal/bff/v2/freshstart";
const SPORTS_PAGE_URL = "https://www.hotstar.com/api/internal/bff/v2/pages/sports";
const IMG_BASE = "https://img10.hotstar.com/image/upload";
const APP_VER = "26.12.07.0";
const APP_NUM = "261207000";
const CACHE_TTL_MS = 5 * 60_000;
const FAIL_CACHE_MS = 2 * 60_000;
const DEFAULT_SYNC_TTL_MIN = 360; // 6 hours
const HTTPS_IMG = /^https:\/\/[^\s]+$/i;

const snapshotSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    items: { type: Array, default: [] },
    fetchedAt: { type: Number, default: 0 },
    expiresAt: { type: Number, default: 0 },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true }
);
const HotstarSportsSnapshot =
  mongoose.models.hotstarSportsSnapshot ||
  mongoose.model("hotstarSportsSnapshot", snapshotSchema);

const hsImgUrl = (src, transform) => {
  const s = String(src || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  return `${IMG_BASE}/${transform}/${s.replace(/^\/+/, "")}`;
};

function baseHeaders(platform, deviceId, token = "") {
  const os = platform === "android" ? "Android" : "macOS";
  return {
    "x-hs-platform": platform,
    "x-country-code": "in",
    "x-hs-accept-language": "eng",
    "x-hs-app": APP_NUM,
    "x-hs-device-id": deviceId,
    "x-hs-client": `platform:${platform};app_version:${APP_VER};browser:Chrome;schema_version:0.0.1918;os:${os};network_data:4g`,
    "user-agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    referer: "https://www.hotstar.com/in/sports",
    origin: "https://www.hotstar.com",
    accept: "application/json",
    ...(token ? { "x-hs-usertoken": token } : {}),
  };
}

async function hsFetch(url, options) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  if (res.ok) return res;
  const status = res.status;
  res.body?.cancel().catch(() => {});
  throw new Error(`Hotstar HTTP ${status}`);
}

function normalizeTagList(ci) {
  const raw = [...(ci?.tags || []), ...(ci?.core_meta_tags || [])];
  const seen = new Set();
  const out = [];
  for (const t of raw) {
    const v = String(t?.value || t?.text_tag?.value || "").trim();
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      out.push(v);
    }
  }
  return out;
}

function collectWidgets(pageJson, platformTag) {
  const map = new Map();
  const wrappers = pageJson?.success?.page?.spaces?.tray?.widget_wrappers || [];

  const upsert = (id, entry) => {
    const key = String(id || "").trim() || String(entry.title || "").trim().toLowerCase();
    if (!key || !entry.title) return;
    const prev = map.get(key) || {
      id: String(id || ""),
      title: "",
      tags: [],
      description: "",
      isLive: false,
      coverSrc: "",
      mobileSrc: "",
      cardSrc: "",
      logoSrc: "",
    };
    const mergedTags = [...prev.tags];
    for (const tag of entry.tags || []) {
      if (!mergedTags.some((x) => x.toLowerCase() === tag.toLowerCase())) mergedTags.push(tag);
    }
    map.set(key, {
      id: prev.id || entry.id || "",
      title: prev.title || entry.title,
      tags: mergedTags,
      description: prev.description || entry.description || "",
      isLive: prev.isLive || entry.isLive,
      coverSrc: prev.coverSrc || entry.coverSrc || "",
      mobileSrc: prev.mobileSrc || entry.mobileSrc || "",
      cardSrc: prev.cardSrc || entry.cardSrc || "",
      logoSrc: prev.logoSrc || entry.logoSrc || "",
    });
  };

  for (const w of wrappers) {
    const trayTitle = String(
      w?.widget?.data?.tray_header?.data?.header?.regular_tray_header?.title || ""
    ).trim();
    const inLiveTray = /\blive\b/i.test(trayTitle);
    const items = w?.widget?.data?.items || [];

    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const key = Object.keys(rawItem)[0];
      const d = rawItem[key]?.data;
      if (!d) continue;

      const ci = d.content_info || {};
      const title = String(ci.title || d.footer?.title || d.title || "").trim();
      if (!title) continue;

      const isLive = Boolean(inLiveTray || ci.live_info || d.live_info || d.live_badge);
      const heroSrc = d.hero_img?.src || "";
      const thumbSrc = d.thumbnail?.src || d.image?.src || "";
      const cutoutSrc = ci.title_cutout?.src || "";

      upsert(d.content_id, {
        id: d.content_id || "",
        title,
        tags: normalizeTagList(ci),
        description: String(ci.description || "").trim(),
        isLive,
        coverSrc: platformTag === "web" ? heroSrc : "",
        mobileSrc: platformTag === "android" ? heroSrc : "",
        cardSrc: thumbSrc,
        logoSrc: cutoutSrc,
      });
    }
  }

  return map;
}

export function extractHotstarSportsItems(webJson, androidJson) {
  const webMap = collectWidgets(webJson, "web");
  const androidMap = collectWidgets(androidJson, "android");

  const merged = new Map(webMap);
  for (const [key, item] of androidMap.entries()) {
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, item);
      continue;
    }
    const tags = [...prev.tags];
    for (const t of item.tags) {
      if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
    }
    merged.set(key, {
      ...prev,
      tags,
      isLive: prev.isLive || item.isLive,
      coverSrc: prev.coverSrc || item.coverSrc,
      mobileSrc: item.mobileSrc || prev.mobileSrc,
      cardSrc: prev.cardSrc || item.cardSrc,
      logoSrc: prev.logoSrc || item.logoSrc,
    });
  }

  const out = [];
  for (const entry of merged.values()) {
    if (!entry.isLive) continue;
    const coverSrc = entry.coverSrc || entry.cardSrc;
    const cardSrc = entry.cardSrc || entry.coverSrc || entry.mobileSrc;
    const mobileSrc = entry.mobileSrc || entry.cardSrc || entry.coverSrc;
    if (!coverSrc && !cardSrc && !mobileSrc) continue;

    out.push({
      id: entry.id,
      title: entry.title,
      tags: entry.tags,
      description: entry.description,
      isLive: true,
      coverPoster: hsImgUrl(coverSrc, entry.coverSrc ? "f_auto,q_90,w_1366" : "f_auto,q_90,w_1280"),
      mobilePoster: hsImgUrl(mobileSrc, entry.mobileSrc ? "f_auto,q_90,w_720" : "f_auto,q_90,w_800"),
      cardPoster: hsImgUrl(cardSrc, "f_auto,q_90,w_640"),
      titleLogo: hsImgUrl(entry.logoSrc, "f_auto,h_180"),
    });
  }
  return out;
}

export async function scrapeHotstarSportsPosters() {
  const deviceId = crypto.randomUUID();
  const webRes = await hsFetch(FRESHSTART_URL, {
    method: "POST",
    headers: {
      ...baseHeaders("web", deviceId),
      "content-type": "application/json",
    },
    body: JSON.stringify({ deeplink_url: "/in/sports", app_launch_count: 1 }),
  });
  const token = webRes.headers.get("x-hs-updatedusertoken") || "";
  const webJson = await webRes.json();

  let androidJson = null;
  if (token) {
    try {
      const andRes = await hsFetch(SPORTS_PAGE_URL, {
        method: "GET",
        headers: baseHeaders("android", deviceId, token),
      });
      androidJson = await andRes.json();
    } catch {
      /* android mobile poster is optional if web succeeded */
    }
  }

  return extractHotstarSportsItems(webJson, androidJson);
}

const cleanUrl = (u) => {
  const s = String(u || "").trim().slice(0, 600);
  return HTTPS_IMG.test(s) ? s : "";
};

export function sanitizeSnapshotItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const out = [];
  for (const raw of rawItems.slice(0, 40)) {
    if (!raw || typeof raw !== "object") continue;
    const title = String(raw.title || "").replace(/\s+/g, " ").trim().slice(0, 160);
    if (!title) continue;
    const coverPoster = cleanUrl(raw.coverPoster);
    const mobilePoster = cleanUrl(raw.mobilePoster);
    const cardPoster = cleanUrl(raw.cardPoster);
    const titleLogo = cleanUrl(raw.titleLogo);
    if (!coverPoster && !mobilePoster && !cardPoster) continue;
    const tags = Array.isArray(raw.tags)
      ? raw.tags.map((t) => String(t || "").trim().slice(0, 80)).filter(Boolean).slice(0, 8)
      : [];
    out.push({
      id: String(raw.id || "").trim().slice(0, 64),
      title,
      tags,
      description: String(raw.description || "").replace(/\s+/g, " ").trim().slice(0, 300),
      isLive: true,
      coverPoster: coverPoster || cardPoster || mobilePoster,
      mobilePoster: mobilePoster || cardPoster || coverPoster,
      cardPoster: cardPoster || coverPoster || mobilePoster,
      titleLogo,
    });
  }
  return out;
}

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

async function requireAdminOrSyncKey(req, res, next) {
  const configuredKey = String(process.env.HOTSTAR_SYNC_KEY || "").trim();
  const headerKey = String(req.headers["x-sync-key"] || "").trim();
  if (configuredKey && headerKey && timingSafeEquals(headerKey, configuredKey)) {
    req.syncActor = "sync-key";
    return next();
  }
  return requireAdmin(req, res, async () => {
    req.syncActor = (await emailFrom(req)) || "admin";
    next();
  });
}

let cache = { at: 0, expiresAt: 0, source: "", data: null };
let inflight = null;
let lastErr = { at: 0, message: "" };
let dbCheckedAt = 0;

async function loadDbSnapshot() {
  if (mongoose.connection.readyState !== 1) return null;
  if (Date.now() - dbCheckedAt < 30_000) return null;
  dbCheckedAt = Date.now();
  try {
    const doc = await HotstarSportsSnapshot.findOne({ key: "live" }).lean();
    if (!doc || !Array.isArray(doc.items) || !doc.items.length || Date.now() >= Number(doc.expiresAt || 0)) {
      return null;
    }
    cache = {
      at: Number(doc.fetchedAt || Date.now()),
      expiresAt: Number(doc.expiresAt),
      source: "sync",
      data: doc.items,
    };
    return cache;
  } catch {
    return null;
  }
}

async function refreshCache() {
  inflight ||= scrapeHotstarSportsPosters()
    .then((items) => {
      lastErr = { at: 0, message: "" };
      const now = Date.now();
      if (items.length || !cache.data) {
        cache = { at: now, expiresAt: now + CACHE_TTL_MS, source: "direct", data: items };
      }
      return cache.data || items;
    })
    .catch((err) => {
      lastErr = { at: Date.now(), message: err?.message || "Hotstar scrape failed" };
      throw err;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

router.get("/", async (req, res) => {
  const bypass = req.query.fresh === "1";
  const now = Date.now();
  const syncValid = cache.source === "sync" && cache.data?.length && now < cache.expiresAt;
  const directValid = cache.source === "direct" && cache.data && now - cache.at < CACHE_TTL_MS;

  if (!bypass && (syncValid || directValid)) {
    res.set("Cache-Control", "public, max-age=120");
    return res.json({ ok: true, source: cache.source, fetchedAt: cache.at, cached: true, items: cache.data });
  }

  if (!bypass) {
    const dbHit = await loadDbSnapshot();
    if (dbHit) {
      res.set("Cache-Control", "public, max-age=120");
      return res.json({ ok: true, source: "sync", fetchedAt: dbHit.at, cached: true, items: dbHit.data });
    }
  }

  if (!bypass && !cache.data && lastErr.at && now - lastErr.at < FAIL_CACHE_MS) {
    return res.json({ ok: false, error: lastErr.message, items: [] });
  }

  try {
    const items = await refreshCache();
    res.set("Cache-Control", "public, max-age=120");
    return res.json({ ok: true, source: "direct", fetchedAt: cache.at, cached: false, items });
  } catch (err) {
    if (cache.data) {
      res.set("Cache-Control", "public, max-age=60");
      return res.json({ ok: true, source: cache.source || "stale", fetchedAt: cache.at, stale: true, items: cache.data });
    }
    return res.json({ ok: false, error: err?.message || "Hotstar scrape failed", items: [] });
  }
});

router.post("/", requireAdminOrSyncKey, async (req, res) => {
  const rawList = Array.isArray(req.body?.items)
    ? req.body.items
    : req.body?.success?.page
      ? extractHotstarSportsItems(req.body, null)
      : [];
  const incoming = sanitizeSnapshotItems(rawList);
  if (!incoming.length) {
    return res.status(400).json({ ok: false, error: "At least one valid sports poster item is required" });
  }

  let items = incoming;
  if (req.body?.merge) {
    const existing = (cache.source === "sync" && cache.data?.length && Date.now() < cache.expiresAt)
      ? cache.data
      : ((await loadDbSnapshot())?.data || []);
    const map = new Map();
    for (const prev of existing) map.set(String(prev.title || "").toLowerCase(), prev);
    for (const next of incoming) map.set(String(next.title || "").toLowerCase(), next);
    items = [...map.values()].slice(0, 40);
  }

  const ttlMin = Math.min(720, Math.max(10, Number(req.body?.ttlMinutes) || DEFAULT_SYNC_TTL_MIN));
  const fetchedAt = Date.now();
  const expiresAt = fetchedAt + ttlMin * 60_000;
  cache = { at: fetchedAt, expiresAt, source: "sync", data: items };
  lastErr = { at: 0, message: "" };
  dbCheckedAt = fetchedAt;

  if (mongoose.connection.readyState === 1) {
    await HotstarSportsSnapshot.findOneAndUpdate(
      { key: "live" },
      { key: "live", items, fetchedAt, expiresAt, updatedBy: req.syncActor || "admin" },
      { upsert: true }
    );
  }
  return res.json({ ok: true, count: items.length, fetchedAt, expiresAt, items });
});

router.delete("/", requireAdminOrSyncKey, async (req, res) => {
  const titleTarget = String(req.query.title || "").trim().toLowerCase();
  if (titleTarget) {
    const existing = (cache.source === "sync" && cache.data?.length)
      ? cache.data
      : ((await loadDbSnapshot())?.data || []);
    const next = existing.filter((x) => String(x.title || "").trim().toLowerCase() !== titleTarget);
    if (next.length) {
      const now = Date.now();
      const expiresAt = cache.expiresAt > now ? cache.expiresAt : now + DEFAULT_SYNC_TTL_MIN * 60_000;
      cache = { at: now, expiresAt, source: "sync", data: next };
      if (mongoose.connection.readyState === 1) {
        await HotstarSportsSnapshot.findOneAndUpdate(
          { key: "live" },
          { items: next, fetchedAt: now, expiresAt, updatedBy: req.syncActor || "admin" },
          { upsert: true }
        );
      }
      return res.json({ ok: true, count: next.length, items: next });
    }
  }
  cache = { at: 0, expiresAt: 0, source: "", data: null };
  dbCheckedAt = 0;
  if (mongoose.connection.readyState === 1) {
    await HotstarSportsSnapshot.deleteOne({ key: "live" });
  }
  return res.json({ ok: true, count: 0, items: [] });
});

export default router;
