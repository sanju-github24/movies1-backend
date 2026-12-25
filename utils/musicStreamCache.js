/**
 * Range-aware chunk planning & bounded LRU cache for proxied music tracks.
 *
 * Serves progressive audio files (.mp4/.m4a/.mp3) in small "little parts"
 * over HTTP 206 Partial Content — matching how HLS video fetches small initial
 * segments first and prefetches ahead — instead of pulling a whole 8-12 MB
 * track upfront.
 */

export const FIRST_MUSIC_CHUNK_BYTES = 192 * 1024;
export const NEXT_MUSIC_CHUNK_BYTES = 256 * 1024;
export const MAX_RANGE_SPAN_BYTES = 512 * 1024;

/**
 * Parse a single HTTP byte Range header ("bytes=start-end" or "bytes=start-").
 * Rejects suffix/multi-range headers so those fall back cleanly to passthrough.
 */
export function parseByteRange(rangeHeader) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d+)-(\d*)$/i.exec(trimmed);
  if (!match) return null;
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (!match[2]) return { start, end: null, openEnded: true };
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || end < start) return null;
  return { start, end, openEnded: false };
}

/**
 * Choose an upstream fetch byte window for a client Range request so the player
 * receives a small playable chunk immediately (192 KB at offset 0, 256 KB
 * afterwards) rather than downloading an unbounded stream.
 */
export function planChunkWindow(reqRange, {
  firstChunkBytes = FIRST_MUSIC_CHUNK_BYTES,
  chunkBytes = NEXT_MUSIC_CHUNK_BYTES,
  maxSpanBytes = MAX_RANGE_SPAN_BYTES,
} = {}) {
  if (!reqRange || !Number.isSafeInteger(reqRange.start) || reqRange.start < 0) return null;
  const chunkSize = reqRange.start === 0 ? firstChunkBytes : chunkBytes;
  if (reqRange.openEnded) {
    return { start: reqRange.start, end: reqRange.start + chunkSize - 1 };
  }
  const requestedSpan = reqRange.end - reqRange.start + 1;
  // Tiny probes (e.g. bytes=0-1 from iOS/Safari) still pass through exact requested end,
  // while oversized explicit spans are capped cleanly at maxSpanBytes.
  if (requestedSpan <= maxSpanBytes) {
    return { start: reqRange.start, end: reqRange.end };
  }
  return { start: reqRange.start, end: reqRange.start + maxSpanBytes - 1 };
}

/**
 * Parse Content-Range: bytes <start>-<end>/<total|*>
 */
export function parseContentRange(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(headerValue.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === '*' ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  return { start, end, total };
}

/**
 * Bounded LRU chunk store keyed by media URL + byte window.
 */
export class MusicChunkCache {
  constructor({ maxBytes = 48 * 1024 * 1024, ttlMs = 10 * 60_000, maxEntryBytes = 1024 * 1024 } = {}) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.maxEntryBytes = maxEntryBytes;
    this.totalBytes = 0;
    this.entries = new Map();
    this.inFlight = new Map();
  }

  _key(url, start, end) {
    return `${url}::${start}-${end}`;
  }

  _pruneExpired(now = Date.now()) {
    for (const [k, v] of this.entries) {
      if (now - v.at <= this.ttlMs) break;
      this.entries.delete(k);
      this.totalBytes -= v.buffer.length;
    }
  }

  get(url, start, end, now = Date.now()) {
    const key = this._key(url, start, end);
    const hit = this.entries.get(key);
    if (!hit) return null;
    if (now - hit.at > this.ttlMs) {
      this.entries.delete(key);
      this.totalBytes -= hit.buffer.length;
      return null;
    }
    // Promote to MRU
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  set(url, start, end, payload, now = Date.now()) {
    if (!payload?.buffer || !Buffer.isBuffer(payload.buffer)) return;
    const size = payload.buffer.length;
    if (!size || size > this.maxEntryBytes) return;

    this._pruneExpired(now);
    const key = this._key(url, start, end);
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.buffer.length;
      this.entries.delete(key);
    }

    while (this.entries.size > 0 && this.totalBytes + size > this.maxBytes) {
      const oldestKey = this.entries.keys().next().value;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.totalBytes -= oldest.buffer.length;
    }

    this.entries.set(key, {
      buffer: payload.buffer,
      contentType: payload.contentType || 'audio/mp4',
      total: Number.isSafeInteger(payload.total) ? payload.total : null,
      actualEnd: Number.isSafeInteger(payload.actualEnd) ? payload.actualEnd : start + size - 1,
      at: now,
    });
    this.totalBytes += size;
  }
}
