import crypto from "crypto";
import express from "express";
import { createTtlCache, runPythonJson } from "../utils/pyBridge.js";

const router = express.Router();
const remember = createTtlCache(400);
const runPh = (args, timeoutMs = 45000) => runPythonJson("scrapers/ph.py", args, timeoutMs);
const CF_WORKER = "https://jtv-proxy.sanjusanjay0444.workers.dev/";
const PH_REF = "https://www.pornhub.org/";
const toCfWorkerUrl = (u) =>
  `${CF_WORKER}?url=${encodeURIComponent(u)}&ref=${encodeURIComponent(PH_REF)}`;

const SHORTIES_CURSOR_TTL = 20 * 60 * 1000;
const shortiesCursors = new Map();

function saveShortiesCursor(sessionState) {
  if (!sessionState || !sessionState.token) return "";
  const id = crypto.randomBytes(9).toString("base64url");
  const now = Date.now();
  for (const [k, v] of shortiesCursors) {
    if (now - v.ts > SHORTIES_CURSOR_TTL) shortiesCursors.delete(k);
  }
  if (shortiesCursors.size >= 250) {
    const oldest = shortiesCursors.keys().next().value;
    if (oldest) shortiesCursors.delete(oldest);
  }
  shortiesCursors.set(id, { state: sessionState, ts: now });
  return id;
}

function takeShortiesCursor(id) {
  if (!id) return null;
  const hit = shortiesCursors.get(String(id));
  if (!hit) return null;
  if (Date.now() - hit.ts > SHORTIES_CURSOR_TTL) {
    shortiesCursors.delete(String(id));
    return null;
  }
  return hit.state;
}

const VALID_SORTS = new Set(["mv", "mr", "tr", "lg"]);
const VALID_TIME = new Set(["t", "w", "m", "y"]);

// GET /api/ph/
router.get("/", (_req, res) => {
  res.json({ ok: true, message: "Welcome to the Unofficial Pornhub API (p-api)" });
});

// POST & GET /api/ph/status
const statusHandler = (_req, res) => {
  res.json({
    ok: true,
    status: "online",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
};
router.post("/status", statusHandler);
router.get("/status", statusHandler);

// GET /api/ph/trending (also supports ?q= / ?search=, ?sort=, ?t=, ?hd=1, ?page=)
async function handleList(req, res) {
  try {
    const query = String(req.query.q || req.query.search || req.query.query || "").trim().slice(0, 120);
    const sort = VALID_SORTS.has(req.query.sort) ? req.query.sort : "";
    const time = VALID_TIME.has(req.query.t) ? req.query.t : "";
    const hd = req.query.hd === "1" || req.query.hd === "true";
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));

    const loadList = (p) =>
      remember(`trending:${JSON.stringify([query, sort, time, hd, p])}`, 10 * 60 * 1000, () => {
        const args = ["trending", "--query", query, "--sort", sort, "--time", time, "--page", String(p)];
        if (hd) args.push("--hd");
        return runPh(args, 45000);
      });
    const data = await loadList(page);
    if (page === 1 && data.has_more) loadList(2).catch(() => {});
    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
}

router.get("/trending", handleList);
router.get("/search", handleList);

// GET /api/ph/random
router.get("/random", async (_req, res) => {
  try {
    const data = await runPh(["random"], 40000);
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/ph/categories
router.get("/categories", async (_req, res) => {
  try {
    const data = await remember("categories:all", 6 * 60 * 60 * 1000, () =>
      runPh(["categories"], 40000)
    );
    res.set("Cache-Control", "public, max-age=3600");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/ph/category/:name
router.get("/category/:name", async (req, res) => {
  try {
    const name = String(req.params.name || "").trim().slice(0, 120);
    if (!name) return res.status(400).json({ ok: false, error: "Category name required" });
    const sort = VALID_SORTS.has(req.query.sort) ? req.query.sort : "";
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));

    const loadCat = (p) =>
      remember(`category:${name}:${sort}:${p}`, 10 * 60 * 1000, () =>
        runPh(["category", "--name", name, "--sort", sort, "--page", String(p)], 45000)
      );
    const data = await loadCat(page);
    if (page === 1 && data.has_more) loadCat(2).catch(() => {});
    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/ph/studios
router.get("/studios", async (req, res) => {
  try {
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));
    const loadStudios = (p) =>
      remember(`studios:${p}`, 30 * 60 * 1000, () =>
        runPh(["studios", "--page", String(p)], 40000)
      );
    const data = await loadStudios(page);
    if (page === 1 && data.has_more) loadStudios(2).catch(() => {});
    res.set("Cache-Control", "public, max-age=600");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/ph/studio/:name
router.get("/studio/:name", async (req, res) => {
  try {
    const name = String(req.params.name || "").trim().slice(0, 160);
    if (!name) return res.status(400).json({ ok: false, error: "Studio name required" });
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));

    const data = await remember(`studio:${name}:${page}`, 10 * 60 * 1000, () =>
      runPh(["studio", "--name", name, "--page", String(page)], 45000)
    );
    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/ph/pornstar/:name? & GET /api/ph/pornstars
router.get(["/pornstars", "/pornstar"], async (req, res) => {
  try {
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));
    const loadPs = (p) =>
      remember(`pornstars:${p}`, 30 * 60 * 1000, () =>
        runPh(["pornstars", "--page", String(p)], 40000)
      );
    const data = await loadPs(page);
    if (page === 1 && data.has_more) loadPs(2).catch(() => {});
    res.set("Cache-Control", "public, max-age=600");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

router.get("/pornstar/:name", async (req, res) => {
  try {
    const name = String(req.params.name || "").trim().slice(0, 160);
    if (!name) return res.status(400).json({ ok: false, error: "Pornstar name required" });
    const page = Math.max(1, Math.min(50, parseInt(req.query.page, 10) || 1));

    const data = await remember(`pornstar:${name}:${page}`, 10 * 60 * 1000, () =>
      runPh(["pornstar", "--name", name, "--page", String(page)], 45000)
    );
    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/ph/shorties/profile?id=...&type=Mpp
router.get("/shorties/profile", async (req, res) => {
  try {
    const entityId = String(req.query.id || req.query.entity_id || "").trim().slice(0, 60);
    const entityType = String(req.query.type || req.query.entity_type || "Mpp").trim().slice(0, 30);
    if (!/^\d+$/.test(entityId)) {
      return res.status(400).json({ ok: false, error: "Valid profile entity id required" });
    }
    const data = await remember(`shorties-profile:${entityId}:${entityType}`, 10 * 60 * 1000, () =>
      runPh(["shorties-profile", "--entity-id", entityId, "--entity-type", entityType], 40000)
    );
    res.set("Cache-Control", "public, max-age=300");
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// GET /api/ph/shorties/video/:vkey
router.get("/shorties/video/:vkey", async (req, res) => {
  try {
    const vkey = String(req.params.vkey || "").trim().slice(0, 80);
    if (!vkey) return res.status(400).json({ ok: false, error: "Shortie vkey required" });
    const orientation = req.query.orientation === "gay" ? "gay" : "straight";
    const ttl = req.query.refresh === "1" ? 0 : 5 * 60 * 1000;
    const data = await remember(`shorties-video:${orientation}:${vkey}`, ttl, () =>
      runPh(["shorties-video", "--vkey", vkey, "--orientation", orientation], 40000)
    );
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

async function handleShortiesFeed(req, res) {
  try {
    const orientation = req.query.orientation === "gay" ? "gay" : "straight";
    const slug = String(req.params.slug || req.query.tag || req.query.category || req.query.q || "").trim().slice(0, 80);
    const kind = req.query.kind === "tag" ? "tag" : "category";
    const cursor = String(req.query.cursor || "").trim();
    const batches = Math.max(1, Math.min(5, parseInt(req.query.batches, 10) || 3));
    const cursorState = takeShortiesCursor(cursor);

    const runFeed = async () => {
      const args = slug
        ? ["shorties-tag", "--slug", slug, "--kind", kind, "--orientation", orientation]
        : ["shorties", "--orientation", orientation, "--batches", String(batches)];
      if (cursorState) {
        args.push("--state", JSON.stringify(cursorState));
      }
      return runPh(args, 45000);
    };

    // Cache fresh initial requests briefly (skip cache on explicit cursor or refresh=1)
    const canCache = !cursorState && req.query.refresh !== "1";
    const raw = canCache
      ? await remember(`shorties:${orientation}:${slug}:${kind}:${batches}`, 3 * 60 * 1000, runFeed)
      : await runFeed();

    const { session_state: nextState, ...clean } = raw || {};
    const next_cursor = nextState ? saveShortiesCursor(nextState) : "";
    res.set("Cache-Control", canCache ? "public, max-age=120" : "no-store");
    res.json({ ...clean, next_cursor });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
}

router.get("/shorties/tag/:slug", handleShortiesFeed);
router.get("/shorties", handleShortiesFeed);

// GET /api/ph/master/:mode/:id.m3u8 (adaptive multi-bitrate HLS master combining 1080p/720p/480p/240p)
router.get("/master/:mode/:id", async (req, res) => {
  try {
    const mode = req.params.mode === "direct" ? "direct" : "cf";
    const rawId = String(req.params.id || "").trim().replace(/\.m3u8$/i, "").slice(0, 120);
    if (!rawId) return res.status(400).send("Video ID required");

    const ttl = req.query.refresh === "1" ? 0 : 5 * 60 * 1000;
    const data = await remember(`video:${rawId}`, ttl, () =>
      runPh(["video", "--id", rawId], 40000)
    );
    const variants = Array.isArray(data?.adaptive_variants) ? data.adaptive_variants.filter((v) => v?.url) : [];
    if (!variants.length) {
      return res.status(404).send("No adaptive variants available");
    }

    const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
    for (const v of variants) {
      const attrs = [`BANDWIDTH=${Math.max(100000, Number(v.bandwidth) || 1200000)}`];
      if (v.resolution) attrs.push(`RESOLUTION=${v.resolution}`);
      if (v.codecs) attrs.push(`CODECS="${v.codecs}"`);
      lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`);
      lines.push(mode === "cf" ? toCfWorkerUrl(v.url) : v.url);
    }

    res.set("Access-Control-Allow-Origin", "*");
    res.set("Content-Type", "application/vnd.apple.mpegurl");
    res.set("Cache-Control", "no-store");
    res.send(lines.join("\n") + "\n");
  } catch (err) {
    res.status(502).send(err.message || "Master generation failed");
  }
});

// GET /api/ph/video/:id
router.get("/video/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").trim().slice(0, 120);
    if (!id) return res.status(400).json({ ok: false, error: "Video ID required" });

    const ttl = req.query.refresh === "1" ? 0 : 5 * 60 * 1000;
    const data = await remember(`video:${id}`, ttl, () =>
      runPh(["video", "--id", id], 40000)
    );
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

export default router;
