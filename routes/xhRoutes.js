import express from "express";
import { createTtlCache, runPythonJson } from "../utils/pyBridge.js";

const router = express.Router();
const remember = createTtlCache(400);
const runXh = (args, timeoutMs = 45000) => runPythonJson("scrapers/xh.py", args, timeoutMs);

const VALID_QUALITY = new Set(["all", "720p", "1080p", "2160p"]);
const VALID_SORT = new Set(["best", "views", "newest", "longest"]);
const VALID_DURATION = new Set(["2", "5", "10", "30", "40"]);
const VALID_DATE = new Set(["latest", "weekly", "monthly", "yearly"]);
const VALID_PROD = new Set(["studios", "creators"]);
const VALID_FPS = new Set(["30", "60"]);
const VALID_DIR_KIND = new Set(["creators", "pornstars", "channels"]);
const XH_URL_RE = /^https?:\/\/([a-z0-9-]+\.)?xhamster(?:\d*\.(?:com|desi)|\.desi|\.com)\//i;

const cleanFlag = (v) => v === "1" || v === "true" || v === true;

// GET /api/xh/search
router.get("/search", async (req, res) => {
  try {
    const query = String(req.query.query || req.query.q || "").trim().slice(0, 120);
    const category = String(req.query.category || req.query.cats || "").trim().slice(0, 120);
    const quality = VALID_QUALITY.has(req.query.quality) ? req.query.quality : "720p";
    const sort = VALID_SORT.has(req.query.sort) ? req.query.sort : "";
    const vr = cleanFlag(req.query.vr);
    const fullLength = cleanFlag(req.query.fullLength || req.query.full_length);
    const minDuration = VALID_DURATION.has(String(req.query.minDuration || req.query.min_duration || ""))
      ? String(req.query.minDuration || req.query.min_duration)
      : "";
    const date = VALID_DATE.has(req.query.date) ? req.query.date : "";
    const production = VALID_PROD.has(req.query.production) ? req.query.production : "";
    const fps = VALID_FPS.has(String(req.query.fps || "")) ? String(req.query.fps) : "";
    const page = Math.max(1, Math.min(100, parseInt(req.query.page, 10) || 1));

    const makeSearch = (p) => {
      const k = `search:${JSON.stringify([query, category, quality, sort, vr, fullLength, minDuration, date, production, fps, p])}`;
      return remember(k, 10 * 60 * 1000, () => {
        const args = [
          "search",
          "--query", query,
          "--category", category,
          "--quality", quality,
          "--sort", sort,
          "--min-duration", minDuration,
          "--date", date,
          "--production", production,
          "--fps", fps,
          "--page", String(p),
        ];
        if (vr) args.push("--vr");
        if (fullLength) args.push("--full-length");
        return runXh(args, 45000);
      });
    };

    const data = await makeSearch(page);
    if (page === 1 && data.has_more) {
      makeSearch(2).catch(() => {});
    }

    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/xh/video?url=...
router.get("/video", async (req, res) => {
  try {
    const url = String(req.query.url || "").trim();
    if (!url || !XH_URL_RE.test(url)) {
      return res.status(400).json({ ok: false, error: "Valid xhamster URL required" });
    }

    const data = await remember(`video:${url}`, 5 * 60 * 1000, () =>
      runXh(["video", "--url", url], 45000)
    );
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/xh/profile?url=...&kind=auto&tab=videos&page=1
router.get("/profile", async (req, res) => {
  try {
    const target = String(req.query.url || req.query.handle || "").trim();
    if (!target || target.length > 300) {
      return res.status(400).json({ ok: false, error: "Profile URL or handle required" });
    }
    if (/^https?:\/\//i.test(target) && !XH_URL_RE.test(target)) {
      return res.status(400).json({ ok: false, error: "Profile URL must belong to xhamster" });
    }

    const kind = ["auto", "creator", "pornstar", "channel"].includes(req.query.kind)
      ? req.query.kind
      : "auto";
    const tab = req.query.tab === "shorts" ? "shorts" : "videos";
    const page = Math.max(1, Math.min(100, parseInt(req.query.page, 10) || 1));

    const key = `profile:${target}:${kind}:${tab}:${page}`;
    const data = await remember(key, 10 * 60 * 1000, () =>
      runXh(["profile", "--url", target, "--kind", kind, "--tab", tab, "--page", String(page)], 45000)
    );
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/xh/categories
router.get("/categories", async (_req, res) => {
  try {
    const data = await remember("categories:all", 6 * 60 * 60 * 1000, () =>
      runXh(["categories"], 40000)
    );
    res.set("Cache-Control", "public, max-age=3600");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/xh/profiles?kind=creators|pornstars|channels&country=&letter=&page=1
router.get("/profiles", async (req, res) => {
  try {
    const kind = VALID_DIR_KIND.has(req.query.kind) ? req.query.kind : "creators";
    const country = String(req.query.country || "").trim().toLowerCase().replace(/[^a-z]/g, "").slice(0, 6);
    const letter = String(req.query.letter || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 2);
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));

    const loadProfiles = (p) =>
      remember(`profiles:${kind}:${country}:${letter}:${p}`, 30 * 60 * 1000, () =>
        runXh(["profiles", "--kind", kind, "--country", country, "--letter", letter, "--page", String(p)], 40000)
      );

    const data = await loadProfiles(page);
    if (page === 1 && data.has_more) {
      loadProfiles(2).catch(() => {});
    }
    res.set("Cache-Control", "public, max-age=600");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

export default router;
