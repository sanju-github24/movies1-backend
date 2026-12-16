/* Hotstar sports live posters (/in/sports).
 *
 * Fetches Hotstar's public sports BFF page for web (widescreen -i cover poster
 * and -h card thumbnail) and android (vertical/4:3 -b mobile poster) using a
 * guest session token from /freshstart. Cached in memory for 5 minutes so
 * sports pages never wait on Hotstar or spam its API.
 */
import crypto from "crypto";
import express from "express";
import { fetchHotstarViaPool } from "./hotstarProxy.js";

const router = express.Router();

const FRESHSTART_URL = "https://www.hotstar.com/api/internal/bff/v2/freshstart";
const SPORTS_PAGE_URL = "https://www.hotstar.com/api/internal/bff/v2/pages/sports";
const IMG_BASE = "https://img10.hotstar.com/image/upload";
const APP_VER = "26.12.07.0";
const APP_NUM = "261207000";
const CACHE_TTL_MS = 5 * 60_000;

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
  let directStatus = 0;
  try {
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
    if (res.ok) return res;
    directStatus = res.status;
    res.body?.cancel().catch(() => {});
  } catch {
    /* fall through to Indian proxy pool */
  }

  // Fallback through Indian proxy pool when direct host IP gets geo-404 / 403 / 47x or fails.
  const proxied = await fetchHotstarViaPool(
    url,
    options.headers,
    15_000,
    (s, r) => s >= 200 && s < 300 && /json/i.test(r?.headers?.get("content-type") || "")
  );
  if (proxied?.res?.ok) return proxied.res;
  const status = proxied?.res?.status || directStatus || 0;
  proxied?.res?.body?.cancel().catch(() => {});
  throw new Error(`Hotstar unavailable (${status})`);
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

let cache = { at: 0, data: null };
let inflight = null;

async function fetchFreshSportsPosters() {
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

async function refreshCache() {
  inflight ||= fetchFreshSportsPosters().finally(() => {
    inflight = null;
  });
  const items = await inflight;
  if (items.length || !cache.data) cache = { at: Date.now(), data: items };
  return cache.data || items;
}

// Keep Hotstar sports posters warm in the background so /sports loads instantaneously.
setTimeout(() => { refreshCache().catch(() => {}); }, 18_000).unref();
setInterval(() => { refreshCache().catch(() => {}); }, 4 * 60_000).unref();

router.get("/", async (req, res) => {
  const bypass = req.query.fresh === "1";
  if (!bypass && cache.data && Date.now() - cache.at < CACHE_TTL_MS) {
    res.set("Cache-Control", "public, max-age=120");
    return res.json({ ok: true, fetchedAt: cache.at, cached: true, items: cache.data });
  }

  try {
    const items = await refreshCache();
    res.set("Cache-Control", "public, max-age=120");
    return res.json({ ok: true, fetchedAt: cache.at, cached: false, items });
  } catch (err) {
    if (cache.data) {
      res.set("Cache-Control", "public, max-age=60");
      return res.json({ ok: true, fetchedAt: cache.at, stale: true, items: cache.data });
    }
    return res.json({ ok: false, error: err?.message || "Hotstar scrape failed", items: [] });
  }
});

export default router;
