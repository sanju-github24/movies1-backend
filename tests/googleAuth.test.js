import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import {
  buildGoogleCookieSettings,
  createIpRateLimiter,
  findExistingSupabaseUserByEmail,
  resolveGoogleUserAccount,
  sanitizeReturnTo,
  signOAuthStateCookie,
  validateGoogleEnv,
  verifyGoogleIdTokenClaims,
  verifyOAuthStateCookie,
} from '../utils/googleOAuth.js';

const FAKE_CLIENT_ID = 'test-client-id-unit';
const FAKE_SECRET = 'test-hmac-secret-unit';

test('validateGoogleEnv fails clearly when required vars are missing', () => {
  assert.throws(
    () => validateGoogleEnv({ GOOGLE_CLIENT_ID: 'x' }),
    /missing required env var\(s\): GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL, FRONTEND_URL/
  );
  const ok = validateGoogleEnv({
    GOOGLE_CLIENT_ID: FAKE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET: 'fake-secret-value',
    GOOGLE_CALLBACK_URL: 'http://localhost:5000/api/auth/google/callback',
    FRONTEND_URL: 'http://localhost:5173/',
  });
  assert.equal(ok.enabled, true);
  assert.equal(ok.frontendUrl, 'http://localhost:5173');
});

test('sanitizeReturnTo allows relative paths and rejects open redirects', () => {
  assert.equal(sanitizeReturnTo('/'), '/');
  assert.equal(sanitizeReturnTo('/party/ABC123'), '/party/ABC123');
  assert.equal(sanitizeReturnTo('/watch/dark?t=30'), '/watch/dark?t=30');
  assert.equal(sanitizeReturnTo('//evil.example/phish'), '/');
  assert.equal(sanitizeReturnTo('/\\evil.example'), '/');
  assert.equal(sanitizeReturnTo('https://evil.example'), '/');
  assert.equal(sanitizeReturnTo('javascript:alert(1)'), '/');
  assert.equal(sanitizeReturnTo('/ok\r\nSet-Cookie: bad=1'), '/');
});

test('OAuth state cookie rejects tampering, expiry, and state mismatch', () => {
  const cookie = signOAuthStateCookie(
    { state: 'state123', nonce: 'nonce456', returnTo: '/', exp: Date.now() + 60_000 },
    FAKE_SECRET
  );
  const verified = verifyOAuthStateCookie(cookie, FAKE_SECRET);
  assert.equal(verified?.state, 'state123');
  assert.equal(verifyOAuthStateCookie(`${cookie}tampered`, FAKE_SECRET), null);
  assert.equal(verifyOAuthStateCookie(cookie, 'wrong-secret'), null);

  const expired = signOAuthStateCookie(
    { state: 'state123', nonce: 'nonce456', exp: Date.now() - 1000 },
    FAKE_SECRET
  );
  assert.equal(verifyOAuthStateCookie(expired, FAKE_SECRET), null);
});

test('verifyGoogleIdTokenClaims validates signature, iss, aud, exp, and nonce', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = 'k1';
  publicJwk.use = 'sig';
  publicJwk.alg = 'RS256';
  const jwks = createLocalJWKSet({ keys: [publicJwk] });

  const signToken = (claims, exp = '5m') =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuedAt()
      .setExpirationTime(exp)
      .sign(privateKey);

  const validJwt = await signToken({
    iss: 'https://accounts.google.com',
    aud: FAKE_CLIENT_ID,
    sub: 'sub-user-1',
    email: 'Viewer@Example.com',
    email_verified: true,
    name: 'Viewer',
    picture: 'https://example.com/a.png',
    nonce: 'nonce-ok',
  });
  const claims = await verifyGoogleIdTokenClaims({
    idToken: validJwt,
    expectedClientId: FAKE_CLIENT_ID,
    expectedNonce: 'nonce-ok',
    jwks,
  });
  assert.equal(claims.sub, 'sub-user-1');
  assert.equal(claims.email, 'viewer@example.com');
  assert.equal(claims.email_verified, true);

  // Bad aud
  const badAudJwt = await signToken({
    iss: 'https://accounts.google.com',
    aud: 'wrong-audience',
    sub: 'sub-user-1',
    nonce: 'nonce-ok',
  });
  await assert.rejects(() =>
    verifyGoogleIdTokenClaims({
      idToken: badAudJwt,
      expectedClientId: FAKE_CLIENT_ID,
      expectedNonce: 'nonce-ok',
      jwks,
    })
  );

  // Bad iss
  const badIssJwt = await signToken({
    iss: 'https://evil.example.com',
    aud: FAKE_CLIENT_ID,
    sub: 'sub-user-1',
    nonce: 'nonce-ok',
  });
  await assert.rejects(() =>
    verifyGoogleIdTokenClaims({
      idToken: badIssJwt,
      expectedClientId: FAKE_CLIENT_ID,
      expectedNonce: 'nonce-ok',
      jwks,
    })
  );

  // Wrong nonce
  await assert.rejects(
    () =>
      verifyGoogleIdTokenClaims({
        idToken: validJwt,
        expectedClientId: FAKE_CLIENT_ID,
        expectedNonce: 'wrong-nonce',
        jwks,
      }),
    /Invalid nonce/
  );

  // Expired token
  const expiredJwt = await signToken(
    {
      iss: 'accounts.google.com',
      aud: FAKE_CLIENT_ID,
      sub: 'sub-user-1',
      nonce: 'nonce-ok',
    },
    Math.floor(Date.now() / 1000) - 120
  );
  await assert.rejects(() =>
    verifyGoogleIdTokenClaims({
      idToken: expiredJwt,
      expectedClientId: FAKE_CLIENT_ID,
      expectedNonce: 'nonce-ok',
      jwks,
    })
  );
});

function makeMemStore(initial = []) {
  const docs = initial.map((d) => ({ ...d }));
  return {
    docs,
    async findByGoogleId(gid) {
      return docs.find((d) => d.googleId === gid) || null;
    },
    async findById(id) {
      return docs.find((d) => String(d._id) === String(id)) || null;
    },
    async findByEmail(email) {
      const lower = String(email || '').trim().toLowerCase();
      return docs.find((d) => String(d.email || '').trim().toLowerCase() === lower) || null;
    },
    async save(doc) {
      return doc;
    },
    async create(fields) {
      const created = { _id: `u${docs.length + 1}`, ...fields };
      docs.push(created);
      return created;
    },
  };
}

test('resolveGoogleUserAccount matches googleId, links verified email, blocks unverified email, and creates new user', async () => {
  const store = makeMemStore([
    { _id: 'u1', name: 'Existing Google', email: 'g1@example.com', googleId: 'sub-1', avatarUrl: '', isAccountVerified: true },
    { _id: 'u2', name: 'Email User', email: 'existing@example.com', avatarUrl: '', isAccountVerified: false },
  ]);

  // Existing googleId logs in
  const r1 = await resolveGoogleUserAccount({
    claims: { sub: 'sub-1', email: 'g1@example.com', email_verified: true, name: 'Existing Google' },
    userStore: store,
  });
  assert.equal(r1.action, 'existing_google');
  assert.equal(r1.user._id, 'u1');

  // Unverified email NEVER auto-links
  await assert.rejects(
    () =>
      resolveGoogleUserAccount({
        claims: { sub: 'sub-evil', email: 'existing@example.com', email_verified: false, name: 'Attacker' },
        userStore: store,
      }),
    (err) => err.code === 'unverified_email'
  );
  assert.equal(store.docs[1].googleId, undefined);

  // Verified email auto-links googleId
  const r2 = await resolveGoogleUserAccount({
    claims: { sub: 'sub-2', email: 'existing@example.com', email_verified: true, picture: 'https://img/u2.png' },
    userStore: store,
  });
  assert.equal(r2.action, 'linked_verified_email');
  assert.equal(r2.user.googleId, 'sub-2');
  assert.equal(r2.user.isAccountVerified, true);
  assert.equal(r2.user.avatarUrl, 'https://img/u2.png');

  // Brand-new verified Google user creates account
  const r3 = await resolveGoogleUserAccount({
    claims: { sub: 'sub-3', email: 'brandnew@example.com', email_verified: true, name: 'New User', picture: 'https://img/u3.png' },
    userStore: store,
  });
  assert.equal(r3.action, 'created');
  assert.equal(r3.user.email, 'brandnew@example.com');
  assert.equal(r3.user.googleId, 'sub-3');
  assert.equal(r3.user.isAccountVerified, true);
});

test('buildGoogleCookieSettings sets Secure/SameSite based on callback URL & frontend origin', () => {
  const local = buildGoogleCookieSettings('http://localhost:5000/api/auth/google/callback', 'http://localhost:5173');
  assert.equal(local.oauthStateCookie.secure, false);
  assert.equal(local.sessionCookie.secure, false);
  assert.equal(local.sessionCookie.sameSite, 'lax');

  const prod = buildGoogleCookieSettings('https://api.1anchormovies.buzz/api/auth/google/callback', 'https://www.1anchormovies.buzz');
  assert.equal(prod.oauthStateCookie.secure, true);
  assert.equal(prod.sessionCookie.secure, true);
  assert.equal(prod.sessionCookie.sameSite, 'none');
});

test('createIpRateLimiter enforces 20 per 10 minutes per IP', () => {
  let t = 1_000_000;
  const lim = createIpRateLimiter({ windowMs: 600_000, max: 20, nowFn: () => t });
  for (let i = 0; i < 20; i++) {
    assert.equal(lim.check('1.2.3.4').allowed, true);
  }
  assert.equal(lim.check('1.2.3.4').allowed, false);
  assert.equal(lim.check('5.6.7.8').allowed, true);
  t += 600_001;
  assert.equal(lim.check('1.2.3.4').allowed, true);
});

test('resolveGoogleUserAccount reuses mixed-case MongoDB email without creating a duplicate', async () => {
  const store = makeMemStore([
    { _id: 'u-mixed', name: 'Mixed Case', email: 'User.Mixed@Example.com', avatarUrl: '', isAccountVerified: false },
  ]);
  const res = await resolveGoogleUserAccount({
    claims: { sub: 'sub-mixed', email: 'user.mixed@example.com', email_verified: true, picture: 'https://img/p.png' },
    userStore: store,
  });
  assert.equal(res.action, 'linked_verified_email');
  assert.equal(res.user._id, 'u-mixed');
  assert.equal(store.docs.length, 1);
  assert.equal(res.user.googleId, 'sub-mixed');
});

test('findExistingSupabaseUserByEmail requires verified email and exact case-insensitive match', async () => {
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      users: [
        { id: 's-other', email: 'other.an@example.com' },
        { id: 's-exact', email: 'An@Example.com' },
      ],
    }),
  });

  // Never matches when email_verified is false
  const unverified = await findExistingSupabaseUserByEmail({
    email: 'an@example.com',
    emailVerified: false,
    supabaseUrl: 'https://supa.example.co',
    serviceRoleKey: 'fake-service-key',
    fetchFn: mockFetch,
  });
  assert.equal(unverified, null);

  // Substring match alone is rejected; exact match succeeds
  const noExact = await findExistingSupabaseUserByEmail({
    email: 'other@example.com',
    emailVerified: true,
    supabaseUrl: 'https://supa.example.co',
    serviceRoleKey: 'fake-service-key',
    fetchFn: mockFetch,
  });
  assert.equal(noExact, null);

  const hit = await findExistingSupabaseUserByEmail({
    email: 'an@example.com',
    emailVerified: true,
    supabaseUrl: 'https://supa.example.co',
    serviceRoleKey: 'fake-service-key',
    fetchFn: mockFetch,
  });
  assert.equal(hit?.id, 's-exact');
});
