import express from "express";
import { createTtlCache, runPythonJson } from "../utils/pyBridge.js";

const router = express.Router();
const remember = createTtlCache(400);
const runDropmms = (args, timeoutMs = 45000) => runPythonJson("scrapers/dropmms.py", args, timeoutMs);

const VALID_FORUMS = new Set([
  "2-desi-new-videoz-hd-sd",
  "4-desi-new-semi-nude-masked-no-face-videos-pics",
  "5-overseas-desi-videos-pics",
  "6-desi-models-webcam-girls-lust-web-movies-here",
  "21-live-streams-tango-instagram-onlyfans",
  "31-desi-old-videos-hd-sd",
  "20-onlyfans-exclusive-leaks",
  "28-lesbian-porn-videos-section",
]);
const VALID_SORTS = new Set(["last_post", "start_date", "views", "posts"]);
const DROPMMS_TOPIC_RE = /^https?:\/\/(?:www\.)?dropmms\.(?:com|net)\/topic\/\d+/i;

// GET /api/dropmms/list?forum=...&sort=last_post&page=1
router.get("/list", async (req, res) => {
  try {
    const forum = VALID_FORUMS.has(String(req.query.forum || ""))
      ? String(req.query.forum)
      : "2-desi-new-videoz-hd-sd";
    const sort = VALID_SORTS.has(String(req.query.sort || ""))
      ? String(req.query.sort)
      : "last_post";
    const page = Math.max(1, Math.min(500, parseInt(req.query.page, 10) || 1));

    const fetchPage = (p) =>
      remember(`list:${forum}:${sort}:${p}`, 5 * 60 * 1000, () =>
        runDropmms(["list", "--forum", forum, "--sort", sort, "--page", String(p)], 45000)
      );

    const data = await fetchPage(page);
    if (page === 1 && data.hasMore) {
      fetchPage(2).catch(() => {});
    }

    res.set("Cache-Control", "public, max-age=180");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/dropmms/search?q=...&forum=...&page=1
router.get("/search", async (req, res) => {
  try {
    const q = String(req.query.q || req.query.query || "").trim().slice(0, 120);
    const forum = VALID_FORUMS.has(String(req.query.forum || ""))
      ? String(req.query.forum)
      : "2-desi-new-videoz-hd-sd";
    const page = Math.max(1, Math.min(100, parseInt(req.query.page, 10) || 1));

    if (!q) {
      const data = await remember(`list:${forum}:last_post:${page}`, 5 * 60 * 1000, () =>
        runDropmms(["list", "--forum", forum, "--sort", "last_post", "--page", String(page)], 45000)
      );
      return res.json(data);
    }

    const data = await remember(`search:${forum}:${q}:${page}`, 5 * 60 * 1000, () =>
      runDropmms(["search", "--query", q, "--forum", forum, "--page", String(page)], 45000)
    );
    res.set("Cache-Control", "public, max-age=180");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/dropmms/topic?url=...
router.get("/topic", async (req, res) => {
  try {
    const url = String(req.query.url || "").trim();
    if (!url || !DROPMMS_TOPIC_RE.test(url)) {
      return res.status(400).json({ ok: false, error: "Valid DropMMS topic URL required" });
    }

    const data = await remember(`topic:${url}`, 10 * 60 * 1000, () =>
      runDropmms(["topic", "--url", url], 45000)
    );
    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

export default router;
