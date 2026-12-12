import express from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { createClient } from '@supabase/supabase-js';
import ContinueWatching from '../models/ContinueWatching.js';
import userModel from '../models/usermodel.js';
import {
  MAX_CONTINUE_ITEMS,
  buildContinueSaveUpdate,
  formatContinueDoc,
} from '../utils/continueWatchingSanitize.js';

const router = express.Router();

const supabase = process.env.SUPABASE_URL
  ? createClient(
      process.env.SUPABASE_URL,
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
        process.env.SUPABASE_ANON_KEY ||
        process.env.SUPABASE_KEY,
      { auth: { persistSession: false } }
    )
  : null;

// Short-lived token -> userId cache (60s) to avoid hitting Supabase Auth on 10s heartbeats
const tokenCache = new Map();
const TOKEN_CACHE_TTL_MS = 60_000;

function tokenKey(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function resolveUserId(req) {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : '';
  const cookieToken = typeof req.cookies?.token === 'string' ? req.cookies.token.trim() : '';

  for (const token of [bearer, cookieToken].filter(Boolean)) {
    const key = tokenKey(token);
    const cached = tokenCache.get(key);
    if (cached && Date.now() - cached.at < TOKEN_CACHE_TTL_MS) {
      return cached.userId;
    }

    if (process.env.JWT_SECRET) {
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded?.userId) {
          const exists = await userModel.exists({ _id: decoded.userId });
          if (exists) {
            const uid = `jwt:${String(decoded.userId)}`;
            tokenCache.set(key, { at: Date.now(), userId: uid });
            if (tokenCache.size > 5000) tokenCache.delete(tokenCache.keys().next().value);
            return uid;
          }
        }
      } catch {
        /* Try Supabase Auth next */
      }
    }

    if (supabase) {
      try {
        const { data } = await supabase.auth.getUser(token);
        if (data?.user?.id) {
          const uid = `supa:${String(data.user.id)}`;
          tokenCache.set(key, { at: Date.now(), userId: uid });
          if (tokenCache.size > 5000) tokenCache.delete(tokenCache.keys().next().value);
          return uid;
        }
      } catch {
        /* Try next token */
      }
    }
  }

  return '';
}

async function requireContinueAuth(req, res, next) {
  const uid = await resolveUserId(req);
  if (!uid) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  req.cwUserId = uid;
  return next();
}

// GET /api/continue-watching — return user's newest entries
router.get('/', requireContinueAuth, async (req, res) => {
  try {
    const docs = await ContinueWatching.find({ userId: req.cwUserId })
      .sort({ updatedAt: -1 })
      .limit(MAX_CONTINUE_ITEMS)
      .lean();
    const items = docs.map(formatContinueDoc).filter(Boolean);
    return res.json({ success: true, items });
  } catch (err) {
    console.error('ContinueWatching list error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to load continue watching' });
  }
});

// POST /api/continue-watching — upsert progress & language for one title/series
async function handleUpsert(req, res) {
  const built = buildContinueSaveUpdate(req.body);
  if (built.error) {
    return res.status(400).json({ success: false, message: built.error });
  }

  try {
    const updateOp = {
      $set: { userId: req.cwUserId, ...built.setFields },
    };
    if (built.unsetFields && Object.keys(built.unsetFields).length > 0) {
      updateOp.$unset = built.unsetFields;
    }

    const doc = await ContinueWatching.findOneAndUpdate(
      { userId: req.cwUserId, slug: built.slug },
      updateOp,
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    // Keep user's history bounded to MAX_CONTINUE_ITEMS
    const overflow = await ContinueWatching.find({ userId: req.cwUserId })
      .sort({ updatedAt: -1 })
      .skip(MAX_CONTINUE_ITEMS)
      .select('_id')
      .lean();
    if (overflow.length > 0) {
      await ContinueWatching.deleteMany({ _id: { $in: overflow.map((d) => d._id) } });
    }

    return res.json({ success: true, item: formatContinueDoc(doc) });
  } catch (err) {
    console.error('ContinueWatching save error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to save continue watching' });
  }
}

router.post('/', requireContinueAuth, handleUpsert);
router.put('/', requireContinueAuth, handleUpsert);

// DELETE /api/continue-watching/:slugOrId — remove or mark watched
router.delete('/:slugOrId', requireContinueAuth, async (req, res) => {
  const target = String(req.params.slugOrId || '').trim().slice(0, 220);
  if (!target) {
    return res.status(400).json({ success: false, message: 'slugOrId is required' });
  }
  try {
    await ContinueWatching.deleteMany({
      userId: req.cwUserId,
      $or: [{ slug: target }, { id: target }],
    });
    return res.json({ success: true });
  } catch (err) {
    console.error('ContinueWatching delete error:', err.message);
    return res.status(500).json({ success: false, message: 'Failed to remove item' });
  }
});

export default router;
