import zlib from 'node:zlib';
import { createIpRateLimiter } from './googleOAuth.js';

/** Extract client IP cleanly across Cloudflare / nginx proxies. */
export function clientIpOf(req) {
  const cfIp = req?.headers?.['cf-connecting-ip'];
  if (cfIp) return String(cfIp).split(',')[0].trim();
  const xff = req?.headers?.['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req?.ip || req?.socket?.remoteAddress || 'unknown';
}

/** Express middleware enforcing a per-IP sliding-window limit using createIpRateLimiter. */
export function rateLimitByIp({
  windowMs = 10 * 60 * 1000,
  max = 20,
  message = 'Too many attempts. Please try again later.',
  nowFn,
} = {}) {
  const limiter = createIpRateLimiter({ windowMs, max, nowFn });
  return (req, res, next) => {
    const ip = clientIpOf(req);
    const { allowed, remaining } = limiter.check(ip);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    if (!allowed) {
      return res.status(429).json({ success: false, message });
    }
    return next();
  };
}

/** Baseline HTTP security headers without restricting third-party video embeds or CORS. */
export function securityHeadersMiddleware(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
}

const COMPRESSIBLE_CT = /^(?:application\/json|application\/xml|text\/(?!event-stream))/i;

/**
 * Lightweight zero-dep gzip compression for JSON/text/XML responses >= 1 KB.
 * Skips streaming proxies (binary chunks, Range requests, SSE, or already-encoded responses).
 */
export function gzipResponseMiddleware(req, res, next) {
  const accept = String(req.headers['accept-encoding'] || '');
  if (!/\bgzip\b/i.test(accept) || req.headers.range) return next();

  const origJson = res.json.bind(res);
  const origSend = res.send.bind(res);

  const trySendGzip = (buf, contentType) => {
    if (res.headersSent || res.getHeader('Content-Encoding')) return false;
    if (buf.length < 1024) return false;
    const zipped = zlib.gzipSync(buf, { level: 6 });
    if (zipped.length >= buf.length) return false;
    if (contentType && !res.getHeader('Content-Type')) {
      res.setHeader('Content-Type', contentType);
    }
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.removeHeader('Content-Length');
    return origSend(zipped);
  };

  res.json = (body) => {
    if (res.headersSent) return origJson(body);
    try {
      const jsonStr = JSON.stringify(body);
      if (jsonStr && jsonStr.length >= 1024) {
        const out = trySendGzip(Buffer.from(jsonStr, 'utf8'), 'application/json; charset=utf-8');
        if (out) return out;
      }
    } catch { /* fall back to Express res.json */ }
    return origJson(body);
  };

  res.send = (body) => {
    if (res.headersSent || res.getHeader('Content-Encoding')) return origSend(body);
    const ct = String(res.getHeader('Content-Type') || '');
    if (typeof body === 'string') {
      const effectiveCt = ct || (body.trimStart().startsWith('<') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8');
      if (COMPRESSIBLE_CT.test(effectiveCt)) {
        const out = trySendGzip(Buffer.from(body, 'utf8'), effectiveCt);
        if (out) return out;
      }
    } else if (Buffer.isBuffer(body) && COMPRESSIBLE_CT.test(ct)) {
      const out = trySendGzip(body, ct);
      if (out) return out;
    }
    return origSend(body);
  };

  return next();
}
