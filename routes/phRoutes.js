import express from "express";
import { createTtlCache, runPythonJson } from "../utils/pyBridge.js";

const router = express.Router();
const remember = createTtlCache(400);
const runPh = (args, timeoutMs = 45000) => runPythonJson("scrapers/ph.py", args, timeoutMs);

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

// GET /api/ph/video/:id
router.get("/video/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").trim().slice(0, 120);
    if (!id) return res.status(400).json({ ok: false, error: "Video ID required" });

    const data = await remember(`video:${id}`, 5 * 60 * 1000, () =>
      runPh(["video", "--id", id], 40000)
    );
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

export default router;
