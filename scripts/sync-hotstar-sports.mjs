#!/usr/bin/env node
/* Sync live Hotstar sports posters from a non-datacenter connection to backend cache.
 *
 * Usage:
 *   npm run sync-hotstar-sports
 *   node scripts/sync-hotstar-sports.mjs --target=https://api.1anchormovies.buzz --ttl=360
 *
 * Auth (checked in order):
 *   1. HOTSTAR_SYNC_KEY (x-sync-key header)
 *   2. HOTSTAR_ADMIN_TOKEN or --token=... (Authorization: Bearer ...)
 *   3. Local .env MONGODB_URI + JWT_SECRET -> short-lived 5m admin JWT
 */
import "dotenv/config";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import userModel from "../models/usermodel.js";
import { scrapeHotstarSportsPosters } from "../routes/hotstarSportsRoutes.js";

const DEFAULT_TARGETS = [
  "https://api.1anchormovies.buzz",
];
const ALL_TARGETS = [
  "https://api.1anchormovies.buzz",
  "https://movies1-backend.onrender.com",
];

function argValue(prefix) {
  const hit = process.argv.find((a) => a.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1).trim() : "";
}

async function resolveAuthHeaders() {
  const syncKey = String(argValue("--key") || process.env.HOTSTAR_SYNC_KEY || "").trim();
  if (syncKey) return { "x-sync-key": syncKey };

  const tokenArg = String(argValue("--token") || process.env.HOTSTAR_ADMIN_TOKEN || "").trim();
  if (tokenArg) return { authorization: `Bearer ${tokenArg}` };

  const mongoUri = String(process.env.MONGODB_URI || "").trim();
  const secret = String(process.env.JWT_SECRET || "").trim();
  if (!mongoUri || !secret) {
    throw new Error("Set HOTSTAR_SYNC_KEY, HOTSTAR_ADMIN_TOKEN, or run with backend .env (MONGODB_URI + JWT_SECRET).");
  }

  const adminEmails = String(process.env.ADMIN_EMAILS || "sanjusanjay0444@gmail.com")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);

  await mongoose.connect(mongoUri);
  try {
    const adminUser = await userModel.findOne({ email: { $in: adminEmails } }).select("_id email").lean();
    if (!adminUser?._id) throw new Error(`No admin account found for ${adminEmails.join(", ")}`);
    const token = jwt.sign({ userId: String(adminUser._id) }, secret, { expiresIn: "5m" });
    return { authorization: `Bearer ${token}` };
  } finally {
    await mongoose.disconnect().catch(() => {});
  }
}

async function main() {
  const targetArg = argValue("--target");
  const targets = targetArg
    ? [targetArg.replace(/\/$/, "")]
    : process.argv.includes("--all")
      ? ALL_TARGETS
      : DEFAULT_TARGETS;
  const ttlMinutes = Math.min(720, Math.max(10, Number(argValue("--ttl")) || 360));

  console.log("Scraping Hotstar live sports posters...");
  const items = await scrapeHotstarSportsPosters();
  console.log(`Found ${items.length} live Hotstar sports item(s):`);
  for (const item of items) {
    console.log(`  - ${item.title} [${item.tags.join(", ") || "Live"}]`);
  }
  if (!items.length) {
    console.log("No live items returned; nothing pushed.");
    return;
  }

  const authHeaders = await resolveAuthHeaders();
  let okCount = 0;
  for (const base of targets) {
    try {
      const res = await fetch(`${base}/api/hotstar-sports`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...authHeaders,
        },
        body: JSON.stringify({ items, ttlMinutes }),
        signal: AbortSignal.timeout(15_000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok && body?.ok) {
        okCount += 1;
        console.log(`Synced ${body.count} items -> ${base} (TTL ${ttlMinutes}m)`);
      } else {
        console.error(`Failed -> ${base}: HTTP ${res.status} ${body?.error || body?.message || ""}`.trim());
      }
    } catch (err) {
      console.error(`Failed -> ${base}: ${err?.message || "request error"}`);
    }
  }
  if (!okCount) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
