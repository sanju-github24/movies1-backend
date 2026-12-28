import * as cheerio from 'cheerio';

/* Matches release tags / post titles that indicate CAM / PreDVD / theatrical camera prints. */
const CAM_PRINT_RE = /\b(?:hq[\s-]*)?(?:pre[\s-]*dvd|pre[\s-]*hd|hdtc|hdts|hdcam|cam[\s-]*rip|dvdscr|s[\s-]*print|telesync|telecine)\b|\bcam\b/i;

const CAM_LABELS = [
  [/\bhq[\s-]*predvd\b/i, 'HQ PreDVD'],
  [/\bpre[\s-]*dvd\b/i, 'PreDVD'],
  [/\bhq[\s-]*hdtc\b/i, 'HQ HDTC'],
  [/\bhdtc\b/i, 'HDTC'],
  [/\bpre[\s-]*hd\b/i, 'PreHD'],
  [/\bhdts\b/i, 'HDTS'],
  [/\bhdcam\b/i, 'HDCAM'],
  [/\bcam[\s-]*rip\b/i, 'CAMRip'],
  [/\bdvdscr\b/i, 'DVDScr'],
  [/\bs[\s-]*print\b/i, 'S-Print'],
  [/\btelesync\b/i, 'TS'],
  [/\bcam\b/i, 'CAM'],
];

export const isCamPrintLabel = (text) => CAM_PRINT_RE.test(String(text || ''));

export const camPrintName = (text) => {
  const s = String(text || '');
  for (const [re, label] of CAM_LABELS) {
    if (re.test(s)) return label;
  }
  return '';
};

const DIRECT_IMG_EXT = /\.(?:jpe?g|png|webp|avif)(?:\?|$)/i;
const SKIP_IMG_EXT = /\.(?:gif|svg|ico|torrent|m3u8?|mp4|mkv)(?:\?|$)/i;
const SKIP_HOSTS = /(?:^|\.)(?:image\.tmdb\.org|media-amazon\.com|ssl-images-amazon\.com|gravatar\.com|w\.org|twemoji\.maxcdn\.com|s\.w\.org)$/i;
const CHROME_HINT = /(?:logo|favicon|avatar|emoji|smiley|emoticon|badge|button|download[-_ ]?(?:now|here|link|btn)|join[-_ ]?(?:telegram|whatsapp|us)|telegram|whatsapp|instagram|facebook|twitter|banner|flag|imdb|rating|stars?|arrow|spinner|loader|spacer|blank|placeholder|pixel|ads?[-_./]|share[-_ ]?icon|watch[-_ ]?(?:now|online)|how[-_ ]?to[-_ ]?download)/i;

const EXCLUDE_ANCESTORS = 'header, footer, nav, aside, .ipsQuote, .ipsSignature, .comment-list, #comments, .comments-area, .related-posts, .yarpp-related, .sharedaddy, .widget, .post-share, .navigation, .breadcrumb';

function resolveHttpUrl(raw, baseUrl) {
  const val = String(raw || '').trim();
  if (!val || /^data:|^blob:|^javascript:/i.test(val)) return '';
  try {
    const u = baseUrl ? new URL(val, baseUrl) : new URL(val);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.href;
  } catch {
    return '';
  }
}

function isTinyDim(raw) {
  const n = Number(String(raw || '').replace(/px$/i, '').trim());
  return Number.isFinite(n) && n > 0 && n < 90;
}

function looksLikePosterMeta(url, alt) {
  if (/\b(?:poster|cover)\b/i.test(String(alt || ''))) return true;
  try {
    const name = new URL(url).pathname.split('/').pop() || '';
    if (/(?:^|[-_])poster(?:[-_.]|$)/i.test(name)) return true;
  } catch { /* ignore */ }
  return false;
}

function pickImgCandidate($, img, baseUrl) {
  const $img = $(img);
  const parentHref = resolveHttpUrl($img.closest('a[href]').attr('href'), baseUrl);
  const fullHref = parentHref && DIRECT_IMG_EXT.test(parentHref) ? parentHref : '';

  const attrs = [
    $img.attr('data-src'),
    $img.attr('data-lazy-src'),
    $img.attr('data-original'),
    $img.attr('data-url'),
    $img.attr('data-full-url'),
    $img.attr('src'),
  ];

  // IPS / lazy plugins put a 1x1 spacer.png in `src` and real URL in `data-src`.
  const imgUrl = attrs
    .map((v) => resolveHttpUrl(v, baseUrl))
    .find((u) => u && !/spacer|blank|1x1|placeholder/i.test(u)) || '';

  const url = fullHref || imgUrl;
  if (!url) return null;

  const alt = String($img.attr('alt') || $img.attr('title') || '').trim();
  const cls = String($img.attr('class') || '');

  // If only an inline icon (tiny HTML dims) without a full-size linked image, skip it.
  if (!fullHref && (isTinyDim($img.attr('width')) || isTinyDim($img.attr('height')))) {
    return null;
  }

  try {
    const host = new URL(url).hostname;
    if (SKIP_HOSTS.test(host)) return null;
  } catch {
    return null;
  }

  if (SKIP_IMG_EXT.test(url)) return null;
  if (CHROME_HINT.test(url) || CHROME_HINT.test(alt) || CHROME_HINT.test(cls)) return null;

  return {
    url,
    posterish: looksLikePosterMeta(url, alt),
    alt,
  };
}

/**
 * Extract uploaded preview screenshots from a scraped HTML document / Cheerio instance.
 * By default (`onlyCam = true`), only returns screenshots when the post/print/files
 * belong to a CAM / PreDVD / HDTC / HDTS / HDCAM / PreHD / DVDScr release.
 */
export function extractPostScreenshots(htmlOrDoc, {
  baseUrl = '',
  source = '',
  postTitle = '',
  print = '',
  fileNames = [],
  onlyCam = true,
  max = 12,
} = {}) {
  if (!htmlOrDoc) return [];

  const signal = [print, postTitle, ...(Array.isArray(fileNames) ? fileNames : [])]
    .filter(Boolean)
    .join(' ');
  const detectedPrint = print || camPrintName(signal);
  if (onlyCam && !isCamPrintLabel(signal)) return [];

  const $ = typeof htmlOrDoc === 'function' ? htmlOrDoc : cheerio.load(String(htmlOrDoc));

  const containers = [
    '.ipsType_richText',
    '[data-role="commentContent"]',
    '.entry-content',
    'article',
  ];
  let scope = null;
  for (const sel of containers) {
    const found = $(sel).first();
    if (found.length) {
      scope = found;
      break;
    }
  }
  if (!scope) scope = $('body').length ? $('body') : $.root();

  const raw = [];
  const seen = new Set();

  scope.find('img').each((_, img) => {
    const $img = $(img);
    if ($img.closest(EXCLUDE_ANCESTORS).length) return;
    const picked = pickImgCandidate($, img, baseUrl);
    if (!picked) return;
    const key = picked.url.split('#')[0];
    if (seen.has(key)) return;
    seen.add(key);
    raw.push(picked);
  });

  // Drop likely WordPress header posters when genuine screenshot images are also present.
  const nonPosters = raw.filter((item) => !item.posterish);
  const chosen = nonPosters.length ? nonPosters : raw;

  return chosen.slice(0, max).map((item) => {
    allowShotUrl(item.url, baseUrl);
    return {
      url: item.url,
      source: source || '',
      print: detectedPrint || 'CAM',
      title: postTitle || '',
    };
  });
}

const KNOWN_SHOT_HOST_SUFFIXES = [
  'imgbb.com', 'ibb.co', 'iili.io', 'freeimage.host', 'postimg.cc', 'postimages.org',
  'imgbox.com', 'pixhost.to', 'lookimg.com', 'catbox.moe', 'imgur.com', 'imghippo.com',
  'fastpic.org', 'imagebam.com', '1tamilmv', 'india4movies', 'hdhub4u', 'bollyflix',
];

const PRIVATE_IP_RE = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1|fc00:|fd00:|fe80:)/i;

// Populated whenever extractPostScreenshots extracts shots on this process,
// so even self-hosted domains with rotating hostnames are permitted safely.
const allowedShotUrls = new Map(); // url → referer

export function allowShotUrl(url, referer = '') {
  if (!url) return;
  allowedShotUrls.set(url, referer);
  if (allowedShotUrls.size > 4000) {
    allowedShotUrls.delete(allowedShotUrls.keys().next().value);
  }
}

export function isSafeShotTarget(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (PRIVATE_IP_RE.test(u.hostname)) return null;
  if (allowedShotUrls.has(u.href)) return u;
  const host = u.hostname.toLowerCase();
  const knownHost = KNOWN_SHOT_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`) || host.includes(s));
  if (knownHost) return u;
  return null;
}

export function shotRefererFor(url) {
  return allowedShotUrls.get(url) || '';
}
