// =====================================================================
// Site settings — global UI visibility toggles controlled by the admin
//
//   GET /   { showStories: boolean }                 anyone (30s cached)
//   PUT /   { showStories: boolean }                 the admin only
// =====================================================================

import express from 'express';
import mongoose from 'mongoose';
import { requireAdmin, emailFrom } from './serverOrderRoutes.js';

const schema = new mongoose.Schema({
  _id: { type: String, default: 'global' },
  showStories: { type: Boolean, default: true },
  updatedBy: { type: String, default: '' },
  updatedAt: { type: Date, default: Date.now },
}, { versionKey: false });

const SiteSettings = mongoose.models.siteSettings
  || mongoose.model('siteSettings', schema);

/** Pure helper: formats stored site settings document with safe defaults. */
export function formatSiteSettings(doc) {
  return {
    showStories: doc && typeof doc.showStories === 'boolean' ? doc.showStories : true,
  };
}

/** Pure helper: validates an admin site-settings update payload. */
export function sanitizeSiteSettingsPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be an object' };
  }
  const hasShowStories = Object.prototype.hasOwnProperty.call(body, 'showStories');
  if (!hasShowStories || typeof body.showStories !== 'boolean') {
    return { error: 'Provide showStories boolean' };
  }
  return {
    patch: { showStories: body.showStories },
  };
}

let cached = null; // { at: number, value: { showStories: boolean } }

const router = express.Router();

router.get('/', async (_req, res) => {
  if (cached && Date.now() - cached.at < 30_000) {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.json(cached.value);
  }
  try {
    const doc = await SiteSettings.findById('global').lean();
    const value = formatSiteSettings(doc);
    cached = { at: Date.now(), value };
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.json(value);
  } catch {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    return res.json(formatSiteSettings(null));
  }
});

router.put('/', requireAdmin, async (req, res) => {
  const checked = sanitizeSiteSettingsPatch(req.body);
  if (checked.error) {
    return res.status(400).json({ success: false, message: checked.error });
  }
  const by = String(await emailFrom(req) || '');
  const doc = await SiteSettings.findOneAndUpdate(
    { _id: 'global' },
    { ...checked.patch, updatedBy: by, updatedAt: new Date() },
    { upsert: true, new: true }
  ).lean();
  const value = formatSiteSettings(doc);
  cached = { at: Date.now(), value };
  return res.json({ success: true, ...value });
});

export default router;
