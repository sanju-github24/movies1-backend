import crypto from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
export const GOOGLE_ALLOWED_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];
export const GOOGLE_STATE_COOKIE = 'google_oauth_state';
export const OAUTH_TTL_MS = 10 * 60 * 1000;
export const GOOGLE_HTTP_TIMEOUT_MS = 8000;

let _remoteJwks = null;
export function getGoogleJwks() {
  if (!_remoteJwks) {
    _remoteJwks = createRemoteJWKSet(new URL(GOOGLE_JWKS_URL), {
      timeoutDuration: GOOGLE_HTTP_TIMEOUT_MS,
      cooldownDuration: 30_000,
    });
  }
  return _remoteJwks;
}

/**
 * Validates required Google OAuth environment variables.
 * Throws an error naming only missing variable keys when enabled.
 */
export function validateGoogleEnv(env = process.env) {
  if (String(env.GOOGLE_AUTH_ENABLED || '').toLowerCase() === 'false') {
    return { enabled: false };
  }
  const required = [
    'GOOGLE_CLIENT_ID',
    'GOOGLE_CLIENT_SECRET',
    'GOOGLE_CALLBACK_URL',
    'FRONTEND_URL',
  ];
  const missing = required.filter((k) => !String(env[k] || '').trim());
  if (missing.length > 0) {
    throw new Error(
      `Google OAuth configuration error: missing required env var(s): ${missing.join(', ')}`
    );
  }
  return {
    enabled: true,
    clientId: String(env.GOOGLE_CLIENT_ID).trim(),
    clientSecret: String(env.GOOGLE_CLIENT_SECRET).trim(),
    callbackUrl: String(env.GOOGLE_CALLBACK_URL).trim(),
    frontendUrl: String(env.FRONTEND_URL).trim().replace(/\/+$/, ''),
  };
}

/**
 * Sanitizes returnTo so it can only redirect within the frontend origin.
 * Accepts relative paths starting with "/" (never "//" or backslashes), otherwise "/".
 */
export function sanitizeReturnTo(raw) {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return '/';
  if (/[\r\n\0]/.test(trimmed)) return '/';
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return '/';
  }
  return trimmed;
}

export function randomBase64Url(byteLen = 32) {
  return crypto.randomBytes(byteLen).toString('base64url');
}

export function pkceChallenge(verifier) {
  return crypto.createHash('sha256').update(String(verifier)).digest('base64url');
}

function hmacSign(payloadB64, secret) {
  return crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

export function signOAuthStateCookie(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = hmacSign(body, secret);
  return `${body}.${sig}`;
}

export function verifyOAuthStateCookie(cookieVal, secret, nowMs = Date.now()) {
  if (typeof cookieVal !== 'string' || !cookieVal.includes('.')) return null;
  const dot = cookieVal.indexOf('.');
  const body = cookieVal.slice(0, dot);
  const sig = cookieVal.slice(dot + 1);
  if (!body || !sig) return null;

  const expected = hmacSign(body, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.exp || Number(parsed.exp) <= nowMs) return null;
    if (typeof parsed.state !== 'string' || typeof parsed.nonce !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Environment-aware cookie settings.
 * Secure is enabled ONLY when GOOGLE_CALLBACK_URL uses https.
 * SameSite is None (with Secure) for cross-site HTTPS production, Lax otherwise.
 */
export function buildGoogleCookieSettings(callbackUrl, frontendUrl = '') {
  const isHttps = String(callbackUrl || '').trim().toLowerCase().startsWith('https://');
  let crossSite = false;
  try {
    if (callbackUrl && frontendUrl) {
      const cbHost = new URL(callbackUrl).hostname.toLowerCase();
      const feHost = new URL(frontendUrl).hostname.toLowerCase();
      crossSite = cbHost !== feHost;
    }
  } catch {
    crossSite = isHttps;
  }

  return {
    oauthStateCookie: {
      httpOnly: true,
      maxAge: OAUTH_TTL_MS,
      secure: isHttps,
      sameSite: 'lax',
      path: '/api/auth/google',
    },
    sessionCookie: {
      httpOnly: true,
      maxAge: 7 * 24 * 60 * 60 * 1000,
      secure: isHttps,
      sameSite: isHttps && crossSite ? 'none' : isHttps ? 'none' : 'lax',
      path: '/',
    },
  };
}

/**
 * Verifies Google id_token signature (JWKS), issuer, audience, expiry, and nonce.
 */
export async function verifyGoogleIdTokenClaims({
  idToken,
  expectedClientId,
  expectedNonce,
  jwks = getGoogleJwks(),
  nowDate = new Date(),
}) {
  if (typeof idToken !== 'string' || !idToken.trim()) {
    throw new Error('Missing id_token');
  }
  if (!expectedClientId) {
    throw new Error('Missing expectedClientId');
  }
  if (!expectedNonce) {
    throw new Error('Missing expectedNonce');
  }

  const { payload } = await jwtVerify(idToken, jwks, {
    issuer: GOOGLE_ALLOWED_ISSUERS,
    audience: expectedClientId,
    currentDate: nowDate,
  });

  if (!timingSafeEqualStr(payload.nonce, expectedNonce)) {
    throw new Error('Invalid nonce');
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    throw new Error('Missing sub claim');
  }

  return {
    sub: payload.sub.trim(),
    email: typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '',
    email_verified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name.trim() : '',
    picture: typeof payload.picture === 'string' ? payload.picture.trim() : '',
  };
}

/**
 * Resolves a Google-authenticated identity against the user store:
 * 1) Existing user with matching googleId ("sub")
 * 2) Explicit logged-in connect flow (linkUserId)
 * 3) Existing user with matching email AND email_verified === true (auto-link googleId)
 * 4) Otherwise create new verified user (when email is present)
 * Never auto-matches or links an unverified email.
 */
export async function resolveGoogleUserAccount({ claims, linkUserId = '', userStore }) {
  const googleId = String(claims?.sub || '').trim();
  const email = String(claims?.email || '').trim().toLowerCase();
  const emailVerified = claims?.email_verified === true;
  const picture = typeof claims?.picture === 'string' ? claims.picture.trim().slice(0, 1000) : '';
  const displayName = (typeof claims?.name === 'string' && claims.name.trim())
    || (email ? email.split('@')[0] : 'Google User');

  if (!googleId) {
    throw new Error('google_missing_sub');
  }

  // (1) User already linked to this Google sub
  const byGoogleId = await userStore.findByGoogleId(googleId);
  if (byGoogleId) {
    if (linkUserId && String(byGoogleId._id) !== String(linkUserId)) {
      const err = new Error('This Google account is already linked to another user.');
      err.code = 'google_already_linked';
      throw err;
    }
    let dirty = false;
    if (picture && !byGoogleId.avatarUrl) {
      byGoogleId.avatarUrl = picture;
      dirty = true;
    }
    if (emailVerified && !byGoogleId.isAccountVerified && byGoogleId.email === email) {
      byGoogleId.isAccountVerified = true;
      dirty = true;
    }
    if (dirty) await userStore.save(byGoogleId);
    return { user: byGoogleId, action: 'existing_google' };
  }

  // (2) Logged-in "Connect Google" explicit link flow
  if (linkUserId) {
    const linkTarget = await userStore.findById(linkUserId);
    if (linkTarget) {
      linkTarget.googleId = googleId;
      if (picture && !linkTarget.avatarUrl) linkTarget.avatarUrl = picture;
      if (emailVerified && linkTarget.email === email) linkTarget.isAccountVerified = true;
      await userStore.save(linkTarget);
      return { user: linkTarget, action: 'explicit_link' };
    }
  }

  // (3) Match existing account by email ONLY if Google verified the email
  if (email) {
    const byEmail = await userStore.findByEmail(email);
    if (byEmail) {
      if (!emailVerified) {
        const err = new Error('Google email is not verified; refusing auto-link.');
        err.code = 'unverified_email';
        throw err;
      }
      byEmail.googleId = googleId;
      byEmail.isAccountVerified = true;
      if (picture && !byEmail.avatarUrl) byEmail.avatarUrl = picture;
      if (!byEmail.name && displayName) byEmail.name = displayName;
      await userStore.save(byEmail);
      return { user: byEmail, action: 'linked_verified_email' };
    }
  }

  // (4) Create new user (requires verified email or email from OpenID profile)
  if (!email || !emailVerified) {
    const err = new Error('Verified Google email is required to create an account.');
    err.code = 'unverified_email';
    throw err;
  }

  const created = await userStore.create({
    name: displayName.slice(0, 80),
    email,
    password: '',
    googleId,
    avatarUrl: picture,
    isAccountVerified: true,
  });
  return { user: created, action: 'created' };
}

export function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Looks up an existing Supabase Auth user by exact case-insensitive email
 * WITHOUT creating a new account. Requires emailVerified === true.
 */
export async function findExistingSupabaseUserByEmail({
  email,
  emailVerified,
  supabaseUrl = process.env.SUPABASE_URL,
  serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  fetchFn = fetch,
}) {
  const lower = String(email || '').trim().toLowerCase();
  if (!lower || emailVerified !== true || !supabaseUrl || !serviceRoleKey) {
    return null;
  }

  const base = String(supabaseUrl).replace(/\/+$/, '');
  const res = await fetchFn(
    `${base}/auth/v1/admin/users?filter=${encodeURIComponent(lower)}&page=1&per_page=50`,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${serviceRoleKey}`,
        apikey: serviceRoleKey,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(GOOGLE_HTTP_TIMEOUT_MS),
    }
  );
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  const users = Array.isArray(data?.users) ? data.users : [];
  // GoTrue `filter` is substring-based, so enforce exact case-insensitive email match
  return users.find((u) => String(u?.email || '').trim().toLowerCase() === lower) || null;
}

/**
 * Simple sliding-window per-IP rate limiter (default: 20 requests / 10 minutes).
 */
export function createIpRateLimiter({ windowMs = 10 * 60 * 1000, max = 20, nowFn = () => Date.now() } = {}) {
  const hits = new Map();

  const check = (ip) => {
    const key = String(ip || 'unknown');
    const now = nowFn();
    const cutoff = now - windowMs;
    const prev = (hits.get(key) || []).filter((ts) => ts > cutoff);
    if (prev.length >= max) {
      hits.set(key, prev);
      return { allowed: false, remaining: 0 };
    }
    prev.push(now);
    hits.set(key, prev);
    if (hits.size > 5000) {
      const oldest = hits.keys().next().value;
      if (oldest) hits.delete(oldest);
    }
    return { allowed: true, remaining: max - prev.length };
  };

  return { check };
}
