import jwt from 'jsonwebtoken';
import { createClient } from '@supabase/supabase-js';
import userModel from '../models/usermodel.js';
import {
  GOOGLE_AUTH_URL,
  GOOGLE_HTTP_TIMEOUT_MS,
  GOOGLE_STATE_COOKIE,
  GOOGLE_TOKEN_URL,
  OAUTH_TTL_MS,
  buildGoogleCookieSettings,
  createIpRateLimiter,
  escapeRegex,
  findExistingSupabaseUserByEmail,
  pkceChallenge,
  randomBase64Url,
  resolveGoogleUserAccount,
  sanitizeReturnTo,
  signOAuthStateCookie,
  timingSafeEqualStr,
  validateGoogleEnv,
  verifyGoogleIdTokenClaims,
  verifyOAuthStateCookie,
} from '../utils/googleOAuth.js';

let _supaAdmin;
function getSupabaseAdmin() {
  if (_supaAdmin !== undefined) return _supaAdmin;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  _supaAdmin = url && key
    ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;
  return _supaAdmin;
}

const routeRateLimiter = createIpRateLimiter({ windowMs: 10 * 60 * 1000, max: 20 });

// Short-lived in-memory stores for one-time OAuth code exchange and connect tickets
const exchangeCodes = new Map(); // code -> { token, user, exp }
const linkTickets = new Map();   // ticket -> { userId, exp }

const EXCHANGE_TTL_MS = 60 * 1000;
const LINK_TICKET_TTL_MS = 2 * 60 * 1000;

function getClientIp(req) {
  const raw =
    req.headers['cf-connecting-ip'] ||
    String(req.headers['x-forwarded-for'] || '').split(',')[0] ||
    req.ip ||
    req.socket?.remoteAddress ||
    '';
  return String(raw).trim().replace(/^::ffff:/, '') || 'unknown';
}

function getCookieSecret() {
  return String(process.env.JWT_SECRET || process.env.SECRET_KEY || '').trim();
}

function cleanupExpired(map) {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (!v || v.exp <= now) map.delete(k);
  }
}

function safeUserDto(user) {
  const adminList = String(process.env.ADMIN_EMAILS || 'sanjusanjay0444@gmail.com')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  const emailLower = String(user.email || '').trim().toLowerCase();
  return {
    _id: user._id,
    name: user.name,
    email: user.email,
    avatarUrl: user.avatarUrl || '',
    googleId: user.googleId ? true : false,
    hasGoogle: Boolean(user.googleId),
    hasPassword: Boolean(user.password && user.password.length > 0),
    isAccountVerified: Boolean(user.isAccountVerified),
    isAdmin: adminList.includes(emailLower),
  };
}

const mongoUserStore = {
  findByGoogleId: (googleId) => userModel.findOne({ googleId }),
  findById: (id) => userModel.findById(id),
  findByEmail: async (email) => {
    const lower = String(email || '').trim().toLowerCase();
    if (!lower) return null;
    const exact = await userModel.findOne({ email: lower });
    if (exact) return exact;
    return userModel.findOne({ email: new RegExp(`^${escapeRegex(lower)}$`, 'i') });
  },
  save: (doc) => doc.save(),
  create: (fields) => userModel.create(fields),
};

function enforceGoogleRateLimit(req, res) {
  const { allowed } = routeRateLimiter.check(getClientIp(req));
  if (!allowed) {
    res.status(429).json({
      success: false,
      message: 'Too many authentication attempts. Please try again in a few minutes.',
    });
    return false;
  }
  return true;
}

/**
 * POST /api/auth/google/link-ticket (authenticated)
 * Issues a short-lived one-time ticket so a logged-in user can initiate
 * Google account linking from a full-page browser redirect.
 */
export const createGoogleLinkTicket = (req, res) => {
  if (!req.user?.userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }
  cleanupExpired(linkTickets);
  const ticket = randomBase64Url(24);
  linkTickets.set(ticket, {
    userId: String(req.user.userId),
    exp: Date.now() + LINK_TICKET_TTL_MS,
  });
  return res.json({ success: true, ticket });
};

/**
 * GET /api/auth/google
 * Stores state, nonce, PKCE verifier, and sanitized returnTo in a 10m httpOnly cookie,
 * then redirects to Google OAuth2 authorization endpoint.
 */
export const startGoogleAuth = (req, res) => {
  if (!enforceGoogleRateLimit(req, res)) return;

  let cfg;
  try {
    cfg = validateGoogleEnv(process.env);
  } catch (err) {
    return res.status(503).json({ success: false, message: err.message });
  }
  if (!cfg.enabled) {
    return res.status(503).json({ success: false, message: 'Google login is disabled.' });
  }

  const returnTo = sanitizeReturnTo(req.query.returnTo);
  const state = randomBase64Url(24);
  const nonce = randomBase64Url(24);
  const codeVerifier = randomBase64Url(32);

  let linkUserId = '';
  const rawLinkTicket = typeof req.query.link === 'string' ? req.query.link.trim() : '';
  if (rawLinkTicket) {
    cleanupExpired(linkTickets);
    const entry = linkTickets.get(rawLinkTicket);
    if (entry && entry.exp > Date.now()) {
      linkUserId = entry.userId;
      linkTickets.delete(rawLinkTicket);
    }
  }

  const cookieSecret = getCookieSecret();
  if (!cookieSecret) {
    return res.status(500).json({ success: false, message: 'Missing JWT_SECRET configuration' });
  }

  const { oauthStateCookie } = buildGoogleCookieSettings(cfg.callbackUrl, cfg.frontendUrl);
  const signedCookie = signOAuthStateCookie(
    {
      state,
      nonce,
      codeVerifier,
      returnTo,
      linkUserId,
      exp: Date.now() + OAUTH_TTL_MS,
    },
    cookieSecret
  );
  res.cookie(GOOGLE_STATE_COOKIE, signedCookie, oauthStateCookie);

  const authParams = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.callbackUrl,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    prompt: 'select_account',
    code_challenge: pkceChallenge(codeVerifier),
    code_challenge_method: 'S256',
  });

  return res.redirect(`${GOOGLE_AUTH_URL}?${authParams.toString()}`);
};

/**
 * GET /api/auth/google/callback
 * Verifies OAuth state & cookie, exchanges authorization code, verifies Google id_token,
 * resolves/links MongoDB user, issues session cookie + one-time frontend exchange code.
 */
export const googleAuthCallback = async (req, res) => {
  if (!enforceGoogleRateLimit(req, res)) return;

  let cfg;
  try {
    cfg = validateGoogleEnv(process.env);
  } catch (err) {
    return res.status(503).json({ success: false, message: err.message });
  }

  const failRedirect = (reason = 'google_failed') =>
    res.redirect(`${cfg.frontendUrl}/auth?error=${encodeURIComponent(reason)}`);

  const { oauthStateCookie, sessionCookie } = buildGoogleCookieSettings(cfg.callbackUrl, cfg.frontendUrl);
  const clearStateCookie = () => {
    res.clearCookie(GOOGLE_STATE_COOKIE, {
      ...oauthStateCookie,
      maxAge: undefined,
      expires: new Date(0),
    });
  };

  if (req.query.error) {
    console.warn('Google OAuth callback returned provider error:', String(req.query.error));
    clearStateCookie();
    return failRedirect('google_failed');
  }

  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  const queryState = typeof req.query.state === 'string' ? req.query.state.trim() : '';
  const rawCookie = req.cookies?.[GOOGLE_STATE_COOKIE];
  clearStateCookie();

  const cookieSecret = getCookieSecret();
  const statePayload = cookieSecret ? verifyOAuthStateCookie(rawCookie, cookieSecret) : null;

  if (!code || !queryState || !statePayload || !timingSafeEqualStr(queryState, statePayload.state)) {
    console.warn('Google OAuth callback state check failed:', {
      hasCode: Boolean(code),
      hasQueryState: Boolean(queryState),
      hasCookie: Boolean(rawCookie),
      stateValid: Boolean(statePayload),
    });
    return failRedirect('google_failed');
  }

  try {
    // 1. Exchange code for tokens with Google (8s timeout)
    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri: cfg.callbackUrl,
        grant_type: 'authorization_code',
        code_verifier: statePayload.codeVerifier,
      }).toString(),
      signal: AbortSignal.timeout(GOOGLE_HTTP_TIMEOUT_MS),
    });

    if (!tokenRes.ok) {
      const errBody = await tokenRes.json().catch(() => ({}));
      console.error('Google token exchange failed:', tokenRes.status, errBody?.error || 'unknown', errBody?.error_description || '');
      return failRedirect('google_failed');
    }
    const tokenJson = await tokenRes.json();
    const idToken = tokenJson?.id_token;
    if (!idToken) {
      return failRedirect('google_failed');
    }

    // 2. Verify Google id_token signature (JWKS), iss, aud, exp, nonce
    const claims = await verifyGoogleIdTokenClaims({
      idToken,
      expectedClientId: cfg.clientId,
      expectedNonce: statePayload.nonce,
    });

    // 3. Account resolution (sub -> explicit link -> verified email match -> create)
    const { user } = await resolveGoogleUserAccount({
      claims,
      linkUserId: statePayload.linkUserId || '',
      userStore: mongoUserStore,
    });

    // 3b. If an account with this verified email already exists in Supabase Auth,
    // mint a magic-link OTP hash so the frontend signs into that exact same Supabase account.
    let supabaseTokenHash = '';
    if (claims.email && claims.email_verified === true && !statePayload.linkUserId) {
      try {
        const supaAdmin = getSupabaseAdmin();
        if (supaAdmin) {
          const existingSupa = await findExistingSupabaseUserByEmail({
            email: claims.email,
            emailVerified: claims.email_verified,
          });
          if (existingSupa?.email) {
            const { data: linkData } = await supaAdmin.auth.admin.generateLink({
              type: 'magiclink',
              email: existingSupa.email,
            });
            supabaseTokenHash = linkData?.properties?.hashed_token || '';
          }
        }
      } catch (supaErr) {
        console.warn('Supabase existing-account lookup skipped:', supaErr?.message || 'error');
      }
    }

    // 4. Issue session matching existing auth (HS256 JWT + httpOnly cookie + one-time code)
    const jwtSecret = getCookieSecret();
    const token = jwt.sign({ userId: user._id, name: user.name }, jwtSecret, {
      expiresIn: '7d',
    });
    res.cookie('token', token, sessionCookie);

    cleanupExpired(exchangeCodes);
    const exchangeCode = randomBase64Url(24);
    exchangeCodes.set(exchangeCode, {
      token,
      user: safeUserDto(user),
      supabaseTokenHash,
      exp: Date.now() + EXCHANGE_TTL_MS,
    });

    const safeReturnTo = sanitizeReturnTo(statePayload.returnTo);
    const cbParams = new URLSearchParams({
      code: exchangeCode,
      returnTo: safeReturnTo,
    });
    return res.redirect(`${cfg.frontendUrl}/auth/callback?${cbParams.toString()}`);
  } catch (err) {
    console.error('Google OAuth callback error:', err?.code || err?.message || 'unknown_error');
    return failRedirect('google_failed');
  }
};

/**
 * POST /api/auth/google/exchange
 * Trades the short-lived one-time code for the JWT and user object (never sent in URL).
 */
export const exchangeGoogleCode = (req, res) => {
  if (!enforceGoogleRateLimit(req, res)) return;

  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!code) {
    return res.status(400).json({ success: false, message: 'Missing exchange code' });
  }

  cleanupExpired(exchangeCodes);
  const entry = exchangeCodes.get(code);
  if (!entry || entry.exp <= Date.now()) {
    exchangeCodes.delete(code);
    return res.status(401).json({ success: false, message: 'Invalid or expired login code' });
  }
  // Strictly single-use
  exchangeCodes.delete(code);

  try {
    const cfg = validateGoogleEnv(process.env);
    const { sessionCookie } = buildGoogleCookieSettings(cfg.callbackUrl, cfg.frontendUrl);
    res.cookie('token', entry.token, sessionCookie);
  } catch {
    /* cookie already set on callback if configured */
  }

  return res.json({
    success: true,
    token: entry.token,
    user: entry.user,
    ...(entry.supabaseTokenHash ? { supabaseTokenHash: entry.supabaseTokenHash } : {}),
  });
};

/**
 * POST /api/auth/google/unlink (authenticated)
 * Removes Google link only if the account has a password to sign in with.
 */
export const unlinkGoogleAccount = async (req, res) => {
  try {
    if (!req.user?.userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const user = await userModel.findById(req.user.userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    if (!user.googleId) {
      return res.status(400).json({ success: false, message: 'Google account is not connected.' });
    }
    if (!user.password || user.password.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Set a password before disconnecting Google so you still have a way to sign in.',
      });
    }

    const updated = await userModel.findByIdAndUpdate(
      user._id,
      { $unset: { googleId: 1 } },
      { new: true }
    );

    return res.json({
      success: true,
      message: 'Google account disconnected.',
      user: safeUserDto(updated),
    });
  } catch (err) {
    console.error('Google unlink error:', err?.message || 'error');
    return res.status(500).json({ success: false, message: 'Failed to disconnect Google account' });
  }
};
