// Pure validation & sanitization helpers for Continue Watching persistence.

export const AUDIO_LANG_MAX = 12;
export const AUDIO_LABEL_MAX = 24;
export const LOGO_MAX = 300;
export const MAX_CONTINUE_ITEMS = 15;

const clipStr = (v, max) => {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, max);
};

const optStr = (v, max) => {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim().slice(0, max);
  return trimmed || null;
};

const optNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Validates and sanitizes an optional HTTPS logo URL (max 300 chars).
 * Returns `{ omit: true }` when omitted/null/empty or non-https so existing stored logos are preserved,
 * `{ error }` when explicitly provided as a non-string, or `{ logo }` when valid.
 */
export function sanitizeLogoField(raw) {
  if (raw === undefined || raw === null) return { omit: true };
  if (typeof raw !== 'string') return { error: 'logo must be a string' };
  const trimmed = raw.trim();
  if (!trimmed) return { omit: true };
  if (!trimmed.startsWith('https://')) return { omit: true };
  return { logo: trimmed.slice(0, LOGO_MAX) };
}

function sanitizeStoredLogo(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('https://')) return '';
  return trimmed.slice(0, LOGO_MAX);
}

function sanitizeNext(rawNext) {
  if (!rawNext || typeof rawNext !== 'object' || Array.isArray(rawNext)) return null;
  const episode = optNum(rawNext.episode);
  if (!(episode > 0)) return null;
  return {
    season: optNum(rawNext.season) || 1,
    episode,
    epTitle: typeof rawNext.epTitle === 'string'
      ? rawNext.epTitle.trim().slice(0, 300)
      : (typeof rawNext.episodeTitle === 'string' ? rawNext.episodeTitle.trim().slice(0, 300) : null),
    still: typeof rawNext.still === 'string' ? rawNext.still.trim().slice(0, 1000) : '',
  };
}

/**
 * Validates and sanitizes audio language fields.
 * Rejects non-string audioLang/audioLabel or non-boolean multiLang when provided.
 *
 * Returns { error } on invalid types, or { hasLangUpdate, set, unset }.
 */
export function sanitizeLanguageFields(body) {
  if (!body || typeof body !== 'object') {
    return { error: 'Invalid payload' };
  }

  const hasAudioLang = Object.prototype.hasOwnProperty.call(body, 'audioLang') && body.audioLang !== undefined;
  const hasAudioLabel = Object.prototype.hasOwnProperty.call(body, 'audioLabel') && body.audioLabel !== undefined;
  const hasMultiLang = Object.prototype.hasOwnProperty.call(body, 'multiLang') && body.multiLang !== undefined;

  if (hasAudioLang && typeof body.audioLang !== 'string') {
    return { error: 'audioLang must be a string' };
  }
  if (hasAudioLabel && typeof body.audioLabel !== 'string') {
    return { error: 'audioLabel must be a string' };
  }
  if (hasMultiLang && typeof body.multiLang !== 'boolean') {
    return { error: 'multiLang must be a boolean' };
  }

  // Omitted entirely (e.g. saved before player detected language) -> preserve any stored language
  if (!hasAudioLang && !hasAudioLabel && !hasMultiLang) {
    return { hasLangUpdate: false, set: {}, unset: {} };
  }

  const audioLang = hasAudioLang ? body.audioLang.trim().slice(0, AUDIO_LANG_MAX) : '';
  const audioLabel = hasAudioLabel ? body.audioLabel.trim().slice(0, AUDIO_LABEL_MAX) : '';

  if (body.multiLang === false) {
    return {
      hasLangUpdate: true,
      set: { multiLang: false },
      unset: { audioLang: 1, audioLabel: 1 },
    };
  }

  if (!audioLang && !audioLabel) {
    // Explicit empty strings without multiLang=true: do not overwrite existing saved language
    return { hasLangUpdate: false, set: {}, unset: {} };
  }

  const set = {
    multiLang: Boolean(hasMultiLang ? body.multiLang : true),
  };
  if (audioLang) set.audioLang = audioLang;
  if (audioLabel) set.audioLabel = audioLabel;

  const unset = {};
  if (!audioLang) unset.audioLang = 1;
  if (!audioLabel) unset.audioLabel = 1;

  return { hasLangUpdate: true, set, unset };
}

/**
 * Validates and builds sanitized MongoDB update fields from a client continue-watching payload.
 */
export function buildContinueSaveUpdate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Request body must be an object' };
  }

  const slug = clipStr(String(body.slug || body.id || ''), 220);
  if (!slug) {
    return { error: 'slug or id is required' };
  }

  const langRes = sanitizeLanguageFields(body);
  if (langRes.error) {
    return { error: langRes.error };
  }

  const logoRes = sanitizeLogoField(body.logo);
  if (logoRes.error) {
    return { error: logoRes.error };
  }

  const type = (body.type || body.content_type) === 'tv' ? 'tv' : 'movie';
  const duration = Math.max(0, Math.floor(Number(body.duration) || 0));
  const nextUp = Boolean(body.nextUp);
  const time = nextUp ? 0 : Math.max(0, Math.floor(Number(body.time) || 0));

  if (!(duration > 0) && !nextUp) {
    return { error: 'duration must be positive unless nextUp is true' };
  }

  const episodeTitle =
    optStr(body.episodeTitle, 300) ?? optStr(body.epTitle, 300) ?? null;

  const setFields = {
    id: clipStr(String(body.id ?? body.tmdb_id ?? slug), 220) || slug,
    slug,
    type,
    content_type: type,
    title: clipStr(typeof body.title === 'string' ? body.title : slug, 300) || slug,
    poster: clipStr(body.poster, 1000),
    backdrop: clipStr(body.backdrop || body.cover_poster, 1000),
    still: clipStr(body.still, 1000),
    ...(logoRes.logo ? { logo: logoRes.logo } : {}),
    tmdb_id:
      typeof body.tmdb_id === 'string' || typeof body.tmdb_id === 'number'
        ? body.tmdb_id
        : null,
    imdb_id: optStr(body.imdb_id, 64) ?? null,
    source: optStr(body.source, 64) ?? null,
    mxWebUrl: optStr(body.mxWebUrl, 1000) ?? null,
    mxId: optStr(body.mxId, 120) ?? null,
    mxType: optStr(body.mxType, 32) ?? null,
    path: optStr(body.path, 1000) ?? null,
    season: optNum(body.season) ?? (type === 'tv' ? 1 : null),
    episode: optNum(body.episode),
    episodeTitle,
    epTitle: episodeTitle,
    next: sanitizeNext(body.next),
    nextUp,
    time,
    duration,
    updatedAt: Number.isFinite(Number(body.updatedAt)) && Number(body.updatedAt) > 0
      ? Number(body.updatedAt)
      : Date.now(),
    ...langRes.set,
  };

  return {
    slug,
    setFields,
    unsetFields: langRes.unset,
  };
}

/**
 * Formats a MongoDB document (including old documents lacking language fields)
 * into a safe client record.
 */
export function formatContinueDoc(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const audioLang = typeof doc.audioLang === 'string' ? doc.audioLang.trim().slice(0, AUDIO_LANG_MAX) : '';
  const audioLabel = typeof doc.audioLabel === 'string' ? doc.audioLabel.trim().slice(0, AUDIO_LABEL_MAX) : '';
  const multiLang = Boolean(doc.multiLang);

  const out = {
    id: doc.id || doc.slug,
    slug: doc.slug,
    type: doc.type === 'tv' ? 'tv' : 'movie',
    content_type: doc.content_type === 'tv' || doc.type === 'tv' ? 'tv' : 'movie',
    title: doc.title || doc.slug || 'Untitled',
    poster: doc.poster || '',
    backdrop: doc.backdrop || '',
    still: doc.still || '',
    logo: sanitizeStoredLogo(doc.logo),
    tmdb_id: doc.tmdb_id ?? null,
    imdb_id: doc.imdb_id ?? null,
    source: doc.source ?? null,
    mxWebUrl: doc.mxWebUrl ?? null,
    mxId: doc.mxId ?? null,
    mxType: doc.mxType ?? null,
    path: doc.path ?? null,
    season: doc.season ?? null,
    episode: doc.episode ?? null,
    episodeTitle: doc.episodeTitle ?? doc.epTitle ?? null,
    epTitle: doc.epTitle ?? doc.episodeTitle ?? null,
    next: doc.next ?? null,
    nextUp: Boolean(doc.nextUp),
    time: Number(doc.time) || 0,
    duration: Number(doc.duration) || 0,
    updatedAt: Number(doc.updatedAt) || 0,
    multiLang,
  };

  if (multiLang && audioLang) out.audioLang = audioLang;
  if (multiLang && audioLabel) out.audioLabel = audioLabel;

  return out;
}
