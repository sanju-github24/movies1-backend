// =====================================================================
// MoviBox as one multi-audio HLS stream, played straight off its CDN
//
//   GET /title?tmdb=<id>&type=movie|tv[&se=&ep=]   (or ?title=&year=)
//        { streams: [{ url, languages: [{ name, code }], height }],
//          mp4: [{ name, code, resolution, url, inStream }] }   H.264, signed, CORS
//   GET /<key>/master.m3u8                         every language as an audio track
//   GET /<key>/v/<rep>.m3u8   GET /<key>/a/<n>.m3u8  one quality / one language
//
// MoviBox posts a title once per language (Original, Hindi dub, Tamil dub…),
// each as DASH: HEVC 1080/720/480 and one AAC track, in a folder on
// sacdn.hakunaymatata.com. Its TV app's API (tv.aoneroom.com, wefeed-tv-bff)
// hands out each folder with a CloudFront signature as cookies — Policy,
// Signature, Key-Pair-Id, good for the whole folder for about a week — and
// CloudFront takes the same three as query parameters. Written into the
// URLs, the manifest and every segment load in a viewer's browser straight
// from MoviBox (CORS *, no Referer wanted): nothing but these playlists
// passes through here.
//
// Languages are combined where they are the same cut: versions whose running
// time agrees (within a second and a half) share the video of one of them
// and each add an audio track, so switching language does not reload. A
// version cut differently — Coolie's Hindi and Tamil dubs are 3½ minutes
// shorter than its original — would drift out of sync laid over that video,
// so it becomes a stream of its own, with any others of its length.
//
// The TV API signs every request (x-tr-signature: HMAC-MD5 over the method,
// headers, time, body hash and sorted path) with a key from its app, as
// documented publicly (github.com/solo12345689/moviebox-internal-api). If
// MoviBox changes it, this stops answering and AnchorHD moves on.
// =====================================================================

import express from 'express';
import crypto from 'crypto';
import { moviboxDubs } from './moviboxRoutes.js';
import { getMovieboxSkipShort, registerAnchorConfigCacheClearer } from './anchorServerRoutes.js';
import {
    getMapping, saveMapping, reportMappingSuccess, reportMappingFailure,
    singleFlight, isCircuitOpen,
} from '../utils/providerCache.js';
import { domainOf } from '../utils/siteDomains.js';
import { fetchAsVtt, sendVttResponse, isAllowedSubtitleUrl } from '../utils/subtitleVtt.js';
import { TMDB_API_KEY } from './tmdbRoutes.js';

const router = express.Router();

const TV = 'https://tv.aoneroom.com';
const HOST_Q = 'api6.aoneroom.com';
const KEY = Buffer.from(process.env.MB_TV_SECRET || '76iRl07s0xSN9jqmEWAt79EBJZulIQIsV64FZr2O', 'base64');
const DEVICE = crypto.randomBytes(8).toString('hex');   // one per process, as an app install would have

// ── The TV app's API ───────────────────────────────────────────────────
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const encQuery = (p) => Object.keys(p).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]))}`).join('&');
const sortedQuery = (q) => q.split('&').filter(Boolean).map((x) => {
    const i = x.indexOf('=');
    return [decodeURIComponent(x.slice(0, i)), decodeURIComponent(x.slice(i + 1))];
}).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('&');

let tvToken = '', tvTokenExp = 0;
async function tv(path, { method = 'GET', params = {}, data } = {}) {
    const q = encQuery({ host: HOST_Q, ...params });
    const body = data !== undefined ? JSON.stringify(data) : '';
    const ts = Date.now();
    const toSign = [method, 'application/json', 'application/json', body ? String(Buffer.byteLength(body)) : '',
        String(ts), body ? md5(body) : '', `${path}?${sortedQuery(q)}`].join('\n');
    const t = String(Date.now());
    const headers = {
        'User-Agent': 'okhttp/4.12.0', Accept: 'application/json', 'Content-Type': 'application/json',
        'x-tr-signature': `${ts}|1|${crypto.createHmac('md5', KEY).update(toSign).digest('base64')}`,
        'X-Client-Token': `${t},${md5(t.split('').reverse().join(''))}`,
        'X-Client-Info': JSON.stringify({
            package_name: 'com.movieboxtv.app', version_name: '1.1.9.0820.03', version_code: 1010908203,
            os: 'android', os_version: '14', device_id: DEVICE, brand: 'samsung', model: 'SM-S918B',
            system_language: 'en', net: 'wifi', region: 'IN', timezone: 'Asia/Kolkata', sp_code: 'IN',
        }),
        'X-Client-Status': '1',
        ...(tvToken ? { Authorization: `Bearer ${tvToken}` } : {}),
    };
    const r = await fetch(`${TV}${path}?${q}`, { method, headers, body: method === 'GET' ? undefined : body, signal: AbortSignal.timeout(20000) });
    return r.json().catch(() => ({ code: r.status }));
}
async function ensureToken() {
    if (tvToken && Date.now() < tvTokenExp - 60e3) return;
    tvToken = '';
    const d = await tv('/wefeed-tv-bff/user/visitor-login', { method: 'POST', data: {} });
    if (d.code !== 0 || !d.data?.token) throw new Error(`MoviBox TV login: ${d.message || d.code}`);
    tvToken = d.data.token;
    try { tvTokenExp = JSON.parse(Buffer.from(tvToken.split('.')[1], 'base64url').toString()).exp * 1000; }
    catch { tvTokenExp = Date.now() + 6 * 3600e3; }
}

/* One language version's signed DASH folder: { base, q, expMs }, or null
   when the TV API has no DASH for it (some dubs are MP4 only). */
const folders = new Map();   // "subjectId|se|ep" → { at, value }
async function signedFolder(subjectId, se, ep, forceRefresh = false) {
    const k = `${subjectId}|${se}|${ep}`;
    const hit = folders.get(k);
    if (!forceRefresh && hit && (!hit.value || Date.now() < hit.value.expMs - 3600e3) && Date.now() - hit.at < 24 * 3600e3) return hit.value;
    await ensureToken();
    let d = await tv('/wefeed-tv-bff/subject/play-info/v2', { params: { subjectId, vipLevel: '2', ...(se ? { se, ep } : {}) } });
    if (d.code === 401 || /jwt|token/i.test(String(d.message || ''))) { tvToken = ''; await ensureToken(); d = await tv('/wefeed-tv-bff/subject/play-info/v2', { params: { subjectId, vipLevel: '2', ...(se ? { se, ep } : {}) } }); }
    const isNotice = (u) => /index_4\d\d\.m3u8/i.test(u || '')
        || /notice|warning|flonub\.com/i.test(u || '')
        || /hls_mps\/[a-f0-9]{20,}\//i.test(u || '')
        || /55518dd33236404e200a606811ea4da4/i.test(u || '')
        || /(?:^|\.)aoneroom\.com\/other\//i.test(u || '')
        || (/macdn\.aoneroom\.com/i.test(u || '') && /\/other\//i.test(u || ''))
        || /\/other\/\d{4}\/\d{2}\/\d{2}\/.*\.mp4/i.test(u || '');
    const mpdCandidates = (d.data?.streams || [])
        .filter((x) => /\.mpd(\?|$)/.test(x.url || '') && x.signCookie);
    const s = mpdCandidates.find((x) => !isNotice(x.url)) || mpdCandidates[0] || null;
    /* The H.264 MP4s beside it, signed in their URLs and served with CORS:
       what a dub without DASH has, and what a browser without HEVC plays.
       Duration/notice filtering is applied in buildTitle so toggling the admin
       setting takes effect immediately without stale folder cache entries. */
    const mp4 = (d.data?.resources || []).map((x) => ({
        url: x.url || x.resourceLink,
        resolution: parseInt(x.resolution, 10) || 0,
        codec: String(x.codec || ''),
        duration: Number(x.duration || x.durationSecond || x.duration_second || 0),
        size: Number(x.size || 0),
        isNotice: isNotice(x.url || x.resourceLink),
    }))
        .filter((x) => /^https:/.test(x.url || '') && !/hevc|h265/i.test(x.codec))
        .sort((a, b) => b.resolution - a.resolution);
    let value = null;
    if (s) {
        const c = Object.fromEntries(String(s.signCookie).split(';').map((x) => x.trim()).filter(Boolean)
            .map((x) => [x.slice(0, x.indexOf('=')), x.slice(x.indexOf('=') + 1)]));
        if (c['CloudFront-Policy'] && c['CloudFront-Signature'] && c['CloudFront-Key-Pair-Id']) {
            let expMs = Date.now() + 24 * 3600e3;
            try {
                const pol = JSON.parse(Buffer.from(c['CloudFront-Policy'].replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/'), 'base64').toString());
                expMs = pol.Statement[0].Condition.DateLessThan['AWS:EpochTime'] * 1000;
            } catch { /* a day, then */ }
            value = {
                mp4,
                mpd: s.url,
                mpdIsNotice: isNotice(s.url),
                base: s.url.replace(/[^/]+$/, ''),
                q: `Policy=${c['CloudFront-Policy']}&Signature=${c['CloudFront-Signature']}&Key-Pair-Id=${c['CloudFront-Key-Pair-Id']}`,
                expMs,
                streamId: String(s.id || d.data?.resources?.[0]?.resourceId || ''),
            };
        }
    }
    if (!value && mp4.length) {
        value = {
            mp4,
            mpd: null,
            expMs: Date.now() + 6 * 3600e3,
            streamId: String(d.data?.streams?.[0]?.id || d.data?.resources?.[0]?.resourceId || ''),
        };
    }
    folders.set(k, { at: Date.now(), value });
    if (folders.size > 3000) folders.delete(folders.keys().next().value);
    return value;
}

// ── MovieBox captions (H5 API -> .srt -> WebVTT) ────────────────────────
const MB_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const mbCaptionsCache = new Map(); // "subjectId|se|ep|streamId" -> { at, list }
const mbGuestByOrigin = new Map(); // origin -> { token, at }

const mbClientToken = () => {
    const t = Math.floor(Date.now() / 1000);
    return `${t},${crypto.createHash('md5').update(String(t).split('').reverse().join('')).digest('hex')}`;
};

let mbWorkingH5Origin = '';
function mbH5Origins() {
    let fromDomain = '';
    try { fromDomain = domainOf('movibox'); } catch { /* ignore */ }
    return [...new Set([mbWorkingH5Origin, 'https://moviebox.ph', fromDomain, 'https://movibox.net', 'https://h5.aoneroom.com'].filter(Boolean))];
}

function normalizeCaptionLang(code = '') {
    const low = String(code || '').toLowerCase().trim();
    if (!low) return 'und';
    if (low === 'in_id') return 'id';
    if (low === 'fil') return 'tl';
    return low;
}

export async function fetchMovieboxCaptions({ subjectId, detailPath = '', streamId = '', se = '', ep = '' }) {
    if (!subjectId) return [];
    const ck = `${subjectId}|${se || 0}|${ep || 0}|${streamId || ''}`;
    const hit = mbCaptionsCache.get(ck);
    if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.list;

    return singleFlight(`mb:cap:${ck}`, async () => {
        let caps = [];
        for (const base of mbH5Origins()) {
            try {
                const host = new URL(base).host;
                let g = mbGuestByOrigin.get(base);
                if (!g?.token || Date.now() - g.at > 4 * 3600e3) {
                    const hr = await fetch(`${base}/wefeed-h5api-bff/home?host=${encodeURIComponent(host)}`, {
                        headers: {
                            Accept: 'application/json',
                            'User-Agent': MB_UA,
                            'X-Client-Info': JSON.stringify({ timezone: 'Asia/Kolkata' }),
                            'X-Request-Lang': 'en',
                            Origin: base,
                            Referer: `${base}/`,
                            'X-Client-Token': mbClientToken(),
                        },
                        signal: AbortSignal.timeout(5000),
                    });
                    const xUser = hr.headers.get('x-user');
                    if (xUser) {
                        try {
                            const t = JSON.parse(xUser).token;
                            if (t) { g = { token: t, at: Date.now() }; mbGuestByOrigin.set(base, g); }
                        } catch { /* ignore */ }
                    }
                }
                const refPath = detailPath ? `/movies/${detailPath}?id=${subjectId}` : '/';
                const hdrs = {
                    Accept: 'application/json',
                    'User-Agent': MB_UA,
                    'X-Client-Info': JSON.stringify({ timezone: 'Asia/Kolkata' }),
                    'X-Request-Lang': 'en',
                    Origin: base,
                    Referer: `${base}${refPath}`,
                    ...(g?.token ? { Authorization: `Bearer ${g.token}` } : { 'X-Client-Token': mbClientToken() }),
                };

                const askCaption = async (idVal) => {
                    if (!idVal) return null;
                    const qs = new URLSearchParams({
                        format: 'MP4',
                        id: String(idVal),
                        subjectId: String(subjectId),
                        ...(detailPath ? { detail_path: String(detailPath) } : {}),
                    });
                    return fetch(`${base}/wefeed-h5api-bff/subject/caption?${qs}`, {
                        headers: hdrs,
                        signal: AbortSignal.timeout(6000),
                    }).then((r) => r.json()).catch(() => null);
                };

                let cr = streamId ? await askCaption(streamId) : null;
                if (!cr || cr.code !== 0 || !cr?.data?.captions?.length) {
                    // H5 caption endpoint requires H5 /subject/play stream id (TV API id may differ or yield empty list)
                    const pr = await fetch(
                        `${base}/wefeed-h5api-bff/subject/play?subjectId=${encodeURIComponent(subjectId)}&se=${se || 0}&ep=${ep || 0}&detailPath=${encodeURIComponent(detailPath || '')}&streamSignType=1`,
                        { headers: hdrs, signal: AbortSignal.timeout(6000) }
                    ).then((r) => r.json()).catch(() => null);
                    if (Array.isArray(pr?.data?.captions) && pr.data.captions.length) {
                        caps = pr.data.captions;
                        mbWorkingH5Origin = base;
                        break;
                    }
                    const h5Id = String(pr?.data?.streams?.[0]?.id || pr?.data?.dash?.[0]?.id || pr?.data?.hls?.[0]?.id || '');
                    if (h5Id && h5Id !== String(streamId)) {
                        cr = await askCaption(h5Id);
                    }
                }
                if (cr?.code === 0 && cr?.data?.captions?.length) {
                    caps = cr.data.captions;
                    mbWorkingH5Origin = base;
                    break;
                }
            } catch { /* try next H5 origin */ }
        }

        const seen = new Set();
        const out = [];
        for (const c of caps || []) {
            if (!c?.url || !/^https?:\/\//i.test(String(c.url))) continue;
            const lang = normalizeCaptionLang(c.lan || c.lang || '');
            const name = String(c.lanName || LANG[lang] || ISO1[lang] || lang.toUpperCase() || 'Subtitle').trim();
            const k = `${lang}|${name.toLowerCase()}`;
            if (seen.has(k)) continue;
            seen.add(k);
            out.push({
                id: String(c.id || ''),
                lang,
                name,
                url: String(c.url).trim(),
            });
        }
        // Put English first when available
        out.sort((a, b) => Number(b.lang === 'en') - Number(a.lang === 'en'));

        mbCaptionsCache.set(ck, { at: Date.now(), list: out });
        if (mbCaptionsCache.size > 2000) mbCaptionsCache.delete(mbCaptionsCache.keys().next().value);
        return out;
    }).catch(() => []);
}

// ── DASH → segment lists ───────────────────────────────────────────────
const attr = (s, name) => (s.match(new RegExp(`\\b${name}="([^"]*)"`)) || [])[1];
const isoSeconds = (d) => {
    const m = /PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?/.exec(d || '');
    return m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
};
const fill = (tpl, id, n, t) => tpl.replace(/\$RepresentationID\$/g, id)
    .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, w) => String(n).padStart(Number(w || 0), '0'))
    .replace(/\$Time\$/g, String(t));

/* The two shapes MoviBox writes: a fixed segment duration, or a timeline of
   each segment's length. Each Representation carries its own template. */
function parseMpd(xml) {
    const total = isoSeconds(attr(xml, 'mediaPresentationDuration'));
    const reps = [];
    for (const set of xml.matchAll(/<AdaptationSet([^>]*)>([\s\S]*?)<\/AdaptationSet>/g)) {
        const setHead = set[1];
        for (const rep of set[2].matchAll(/<Representation([^>]*)>([\s\S]*?)<\/Representation>/g)) {
            const head = rep[1], inner = rep[2];
            const type = (attr(setHead, 'contentType') || attr(head, 'mimeType') || '').split('/')[0];
            const tpl = (inner.match(/<SegmentTemplate([^>]*)>/) || [])[1];
            if (!tpl || !/^(video|audio)$/.test(type)) continue;
            const id = attr(head, 'id');
            const ts = Number(attr(tpl, 'timescale') || 1);
            const start = Number(attr(tpl, 'startNumber') || 1);
            const media = attr(tpl, 'media'), init = attr(tpl, 'initialization');
            const segs = [];
            const tl = (inner.match(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/) || [])[1];
            if (tl) {
                let t = 0, n = start;
                for (const s of tl.matchAll(/<S\s([^>]*?)\/?>/g)) {
                    if (attr(s[1], 't') !== undefined) t = Number(attr(s[1], 't'));
                    const d = Number(attr(s[1], 'd')), r = Number(attr(s[1], 'r') || 0);
                    for (let i = 0; i <= r; i++) { segs.push({ uri: fill(media, id, n++, t), dur: d / ts }); t += d; }
                }
            } else {
                const d = Number(attr(tpl, 'duration')) / ts;
                const count = Math.ceil(total / d - 1e-6);
                for (let i = 0; i < count; i++) segs.push({ uri: fill(media, id, start + i, i * d * ts), dur: Math.min(d, total - i * d) });
            }
            reps.push({
                type, id, segs, start,
                init: init ? fill(init, id, start, 0) : '',
                codecs: attr(head, 'codecs') || '', bandwidth: Number(attr(head, 'bandwidth') || 0),
                width: Number(attr(head, 'width') || 0), height: Number(attr(head, 'height') || 0),
                lang: attr(setHead, 'lang') || '',
                channels: Number((inner.match(/AudioChannelConfiguration[^>]*value="(\d+)"/) || [])[1] || 2),
            });
        }
    }
    const segTotal = reps.find((r) => r.type === 'video')?.segs?.reduce((sum, s) => sum + (s.dur || 0), 0) || 0;
    const finalTotal = total || segTotal;
    return { total: finalTotal, video: reps.filter((r) => r.type === 'video').sort((a, b) => b.height - a.height), audio: reps.filter((r) => r.type === 'audio') };
}

// ── Titles → streams ───────────────────────────────────────────────────
const LANG = { hin: 'Hindi', tam: 'Tamil', tel: 'Telugu', kan: 'Kannada', mal: 'Malayalam', eng: 'English', ben: 'Bengali',
    mar: 'Marathi', pan: 'Punjabi', guj: 'Gujarati', urd: 'Urdu', jpn: 'Japanese', kor: 'Korean', chi: 'Chinese', zho: 'Chinese',
    spa: 'Spanish', fre: 'French', fra: 'French', rus: 'Russian', ara: 'Arabic', ind: 'Indonesian', tha: 'Thai' };
/* The original's language is TMDB's, not the tag on MoviBox's audio: the
   Tamil film "29" has its original track tagged English, which listed the
   Tamil audio as "English" and Tamil again from the dub. */
const ISO1 = { ta: 'Tamil', te: 'Telugu', hi: 'Hindi', ml: 'Malayalam', kn: 'Kannada', en: 'English', bn: 'Bengali', mr: 'Marathi',
    pa: 'Punjabi', gu: 'Gujarati', ur: 'Urdu', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', cn: 'Chinese', es: 'Spanish',
    fr: 'French', ru: 'Russian', ar: 'Arabic', id: 'Indonesian', th: 'Thai', de: 'German', it: 'Italian', pt: 'Portuguese', tr: 'Turkish' };
const CODE_OF = Object.fromEntries(Object.entries(LANG).map(([c, n]) => [n, c]));
const nameFrom = (version, mpdLang, origName = '') => {
    const own = String(version.language || '').replace(/\s*dub$/i, '').trim();
    if (own && !/^original/i.test(own)) return own;
    return origName || LANG[mpdLang] || (mpdLang && mpdLang !== 'und' ? mpdLang : 'Original');
};
const origLang = new Map();   // "movie:123" → "Tamil" | ''
async function tmdbOriginal(type, tmdb) {
    if (!tmdb) return '';
    const k = `${type}:${tmdb}`;
    if (origLang.has(k)) return origLang.get(k);
    let name = '';
    try {
        const r = await fetch(`https://api.themoviedb.org/3/${type}/${tmdb}?api_key=${TMDB_API_KEY}`, { signal: AbortSignal.timeout(10000) });
        if (r.ok) name = ISO1[(await r.json()).original_language] || '';
    } catch { /* the tag on the audio, then */ }
    origLang.set(k, name);
    if (origLang.size > 5000) origLang.delete(origLang.keys().next().value);
    return name;
}

/* The title and its language versions: check our L1/MongoDB ProviderMapping
   first so already-seen titles skip the external Mumbai lookup entirely.
   On a miss, ask ANCHOR_MB (Vercel Mumbai) or moviboxDubs and save the
   resolved keys into MongoDB for instant recovery next time. */
const ANCHOR_MB = process.env.ANCHOR_MB_LOOKUP || 'https://m3u8-player-orcin.vercel.app/api/movibox';
const DUBS_TTL_MS = 7 * 86_400_000;
async function findVersions({ tmdb, title, year, type, forceRefresh = false }) {
    const doc = await getMapping({ tmdbId: tmdb, title, year, type, provider: 'moviebox' });
    if (doc) {
        if (!forceRefresh && doc.status === 'negative') return null;
        const dubs = doc.keys?.dubs || [];
        if (doc.status === 'pinned') {
            if (!forceRefresh && dubs.length) {
                return {
                    title: doc.matchedTitle || title,
                    versions: dubs.map((d) => ({
                        subjectId: String(d.subjectId),
                        detailPath: String(d.detailPath || doc.keys?.detailPath || ''),
                        language: d.language || '',
                        code: d.code || '',
                        original: !!d.original,
                    })),
                    cached: true,
                    pinned: true,
                    lastSuccessAt: doc.lastSuccessAt || null,
                };
            }
            const mb = await moviboxDubs({ tmdb, title: doc.matchedTitle || title, year: doc.matchedYear || year, type, forceRefresh });
            return mb && !mb.negative ? mb : null;
        }
        if (!forceRefresh && dubs.length) {
            // Serve saved dubs immediately from DB without re-searching every time.
            // If dubsCheckedAt is old (>7d), refresh dubs in the background without blocking playback.
            const expired = !doc.dubsCheckedAt || (Date.now() - new Date(doc.dubsCheckedAt).getTime() > DUBS_TTL_MS);
            if (expired && doc.keys?.subjectId && doc.keys?.detailPath) {
                moviboxDubs({ tmdb, title: doc.matchedTitle || title, year: doc.matchedYear || year, type, forceRefresh: true }).catch(() => {});
            }
            return {
                title: doc.matchedTitle || title,
                versions: dubs.map((d) => ({
                    subjectId: String(d.subjectId),
                    detailPath: String(d.detailPath || doc.keys?.detailPath || ''),
                    language: d.language || '',
                    code: d.code || '',
                    original: !!d.original,
                })),
                cached: true,
                lastSuccessAt: doc.lastSuccessAt || null,
            };
        }
        // Saved subjectId/detailPath exists but dubs array was empty: fetch dubs directly via moviboxDubs
        if (!forceRefresh && doc.keys?.subjectId && doc.keys?.detailPath) {
            const mb = await moviboxDubs({ tmdb, title: doc.matchedTitle || title, year: doc.matchedYear || year, type });
            if (mb && !mb.negative) return mb;
        }
    }
    if (tmdb && !isCircuitOpen('moviebox')) {
        try {
            const r = await fetch(`${ANCHOR_MB}?tmdb=${tmdb}&type=${type}`, { signal: AbortSignal.timeout(25000) });
            if (r.status === 404) {
                await reportMappingFailure({ tmdbId: tmdb, title, year, type, provider: 'moviebox', reason: '404 from lookup', definitive: true });
                return null;
            }
            if (r.ok) {
                const d = await r.json();
                if (Array.isArray(d.languages) && d.languages.length) {
                    const versions = d.languages.map((l) => {
                        let detailPath = '';
                        try { detailPath = new URL(l.url).pathname.replace(/^\/movies\//, ''); } catch {}
                        return { subjectId: String(l.subjectId), detailPath, language: l.language || '', code: l.code || '', original: !!l.original };
                    });
                    const lead = versions.find((v) => v.original) || versions[0];
                    await saveMapping({
                        tmdbId: tmdb,
                        title: d.title || title,
                        year: d.year || year || null,
                        type,
                        provider: 'moviebox',
                        keys: { subjectId: lead.subjectId, detailPath: lead.detailPath, dubs: versions },
                        matchedTitle: d.title || title,
                        matchedYear: d.year || year || null,
                        matchScore: 1,
                        source: 'search',
                        status: 'ok',
                        dubsChecked: true,
                    });
                    return { title: d.title, versions, cached: false, lastSuccessAt: null };
                }
            }
        } catch { /* fall back */ }
    }
    const mb = await moviboxDubs({ tmdb, title, year, type, forceRefresh });
    if (!mb || mb.negative) return null;
    return mb;
}

const streams = new Map();   // key → { at, expMs, members: [{ name, code, base, q, mpd }] }
const titles = new Map();    // title key → { at, expMs, value }
registerAnchorConfigCacheClearer(() => { titles.clear(); });
export function clearMbHlsCaches({ tmdb = '', title = '', subjectIds = [] } = {}) {
    const idSet = new Set((subjectIds || []).map(String).filter(Boolean));
    for (const k of folders.keys()) {
        const sid = k.split('|')[0];
        if (!idSet.size || idSet.has(sid)) folders.delete(k);
    }
    const tLow = String(title || '').toLowerCase();
    for (const k of titles.keys()) {
        if ((!tmdb && !tLow) || (tmdb && k.startsWith(`${tmdb}|`)) || (tLow && k.startsWith(`${tLow}|`))) {
            titles.delete(k);
        }
    }
}
const SAME_CUT = 1.5;        // seconds

async function mapLimit(list, n, fn) {
    const out = new Array(list.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
        while (i < list.length) { const k = i++; out[k] = await fn(list[k]).catch(() => null); }
    }));
    return out;
}

async function buildTitle({ tmdb, title, year, type, se, ep, skipShort = false, forceRefresh = false }) {
    const [dubs, origName] = await Promise.all([findVersions({ tmdb, title, year, type, forceRefresh }), tmdbOriginal(type, tmdb)]);
    if (!dubs) return { streams: [], mp4: [], cached: false };
    // A subtitled copy ("Arabic sub") has the original's audio: nothing to add.
    const versions = dubs.versions.filter((v) => !/\bsub\b/i.test(v.language));
    const mp4 = [];   // { name, code, resolution, url } — every version's, the player picks
    let capTarget = null;
    const read = await mapLimit(versions, 3, async (v) => {
        const f = await signedFolder(v.subjectId, se, ep, forceRefresh);
        if (!f) return null;
        if (!capTarget && (f.streamId || v.detailPath)) {
            capTarget = { subjectId: v.subjectId, detailPath: v.detailPath || '', streamId: f.streamId || '', original: !!v.original };
        } else if (v.original && (f.streamId || v.detailPath)) {
            capTarget = { subjectId: v.subjectId, detailPath: v.detailPath || '', streamId: f.streamId || '', original: true };
        }
        for (const x of f.mp4 || []) {
            if (skipShort && (x.isNotice || (x.duration && x.duration < 30) || (x.size && x.size < 10 * 1024 * 1024))) continue;
            mp4.push({ subjectId: v.subjectId, name: nameFrom(v, '', origName), code: v.code || '', resolution: x.resolution, url: x.url, original: v.original });
        }
        if (!f.mpd || (skipShort && f.mpdIsNotice)) return null;
        const r = await fetch(`${f.mpd}?${f.q}`, { signal: AbortSignal.timeout(20000) });
        if (!r.ok) return null;
        const mpd = parseMpd(await r.text());
        if (!mpd.video.length || !mpd.audio.length || (skipShort && mpd.total > 0 && mpd.total < 30)) return null;
        const name = nameFrom(v, mpd.audio[0].lang, origName);
        return { v, f, mpd, name, code: CODE_OF[name] || mpd.audio[0].lang || v.code || 'und' };
    });
    const ok = read.filter(Boolean);
    const captions = capTarget
        ? await fetchMovieboxCaptions({ subjectId: capTarget.subjectId, detailPath: capTarget.detailPath, streamId: capTarget.streamId, se, ep })
        : (versions[0]?.subjectId ? await fetchMovieboxCaptions({ subjectId: versions[0].subjectId, detailPath: versions[0].detailPath || '', se, ep }) : []);
    // Same cut, same stream. The original leads its group; else the best video.
    const groups = [];
    for (const m of ok.sort((a, b) => Number(b.v.original) - Number(a.v.original) || b.mpd.video[0].height - a.mpd.video[0].height)) {
        const g = groups.find((x) => Math.abs(x[0].mpd.total - m.mpd.total) <= SAME_CUT);
        if (g) { if (!g.some((x) => x.name === m.name)) g.push(m); } else groups.push([m]);
    }
    const out = groups.map((g) => {
        const key = md5(g.map((m) => `${m.v.subjectId}|${se}|${ep}`).join(',')).slice(0, 16);
        const expMs = Math.min(...g.map((m) => m.f.expMs));
        const subUrls = captions.map((c, idx) => ({ id: c.id, lang: c.lang, name: c.name, isDefault: c.lang === 'en', url: `/api/mbhls/${key}/sub/${idx}.vtt` }));
        streams.set(key, {
            at: Date.now(),
            expMs,
            duration: Math.round(g[0]?.mpd?.total || 0),
            members: g.map((m) => ({ name: m.name, code: m.code, base: m.f.base, q: m.f.q, mpd: m.mpd })),
            subtitles: captions,
        });
        return {
            url: `/api/mbhls/${key}/master.m3u8`,
            languages: g.map((m) => ({ name: m.name, code: m.code })),
            height: g[0].mpd.video[0].height,
            codecs: g[0].mpd.video[0].codecs,
            ...(subUrls.length ? { subtitles: subUrls } : {}),
        };
    });
    if (streams.size > 2000) streams.delete(streams.keys().next().value);
    const fallbackSubs = captions.map((c) => ({ id: c.id, lang: c.lang, name: c.name, isDefault: c.lang === 'en', url: `/api/mbhls/sub?url=${encodeURIComponent(c.url)}` }));
    const titleSubtitles = out[0]?.subtitles?.length ? out[0].subtitles : fallbackSubs;
    // An original's MP4 takes the language its DASH audio is tagged with ("Original" → "Telugu").
    for (const x of mp4) { const r = ok.find((m) => m.v.subjectId === x.subjectId); if (r) { x.name = r.name; x.code = r.code; } }
    // One MP4 per language and resolution, the original first.
    const seenMp4 = new Set();
    const mp4s = mp4.sort((a, b) => Number(b.original) - Number(a.original) || b.resolution - a.resolution)
        .filter((x) => { const k = `${x.name}|${x.resolution}`; if (seenMp4.has(k)) return false; seenMp4.add(k); return true; })
        .map(({ original, subjectId, ...x }) => ({ ...x, inStream: out.some((st) => st.languages.some((l) => l.name === x.name)) }));
    if (out.length || mp4s.length) {
        reportMappingSuccess({ tmdbId: tmdb, title: dubs.title || title, year, type, provider: 'moviebox' }).catch(() => {});
    }
    return {
        title: dubs.title,
        streams: out,
        mp4: mp4s,
        ...(titleSubtitles.length ? { subtitles: titleSubtitles } : {}),
        cached: !!dubs.cached,
        pinned: !!dubs.pinned,
        lastSuccessAt: dubs.lastSuccessAt || null,
        expMs: Math.min(...ok.map((m) => m.f.expMs), Date.now() + 6 * 3600e3),
    };
}

export async function resolveMbHlsTitle({ tmdb = '', title = '', year = 0, type = 'movie', se = '', ep = '', forceRefresh = false }) {
    const skipShort = await getMovieboxSkipShort();
    const k = `${tmdb || String(title).toLowerCase()}|${year || ''}|${type}|${se}|${ep}|skip=${skipShort ? 1 : 0}`;
    const hit = titles.get(k);
    if (!forceRefresh && hit && Date.now() < hit.expMs - 3600e3 && Date.now() - hit.at < 12 * 3600e3
        && hit.value.streams.every((s) => streams.has(s.url.split('/')[3]))) {
        return hit.value;
    }
    return singleFlight(`mbhls:${k}:${forceRefresh ? 'f' : 'n'}`, async () => {
        const value = await buildTitle({ tmdb, title, year: Number(year) || 0, type, se, ep, skipShort, forceRefresh });
        titles.set(k, { at: Date.now(), expMs: value.expMs || Date.now() + 3600e3, value });
        if (titles.size > 1000) titles.delete(titles.keys().next().value);
        return value;
    });
}

router.get('/title', async (req, res) => {
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    const se = type === 'tv' ? String(Math.max(1, parseInt(req.query.se, 10) || 1)) : '';
    const ep = type === 'tv' ? String(Math.max(1, parseInt(req.query.ep, 10) || 1)) : '';
    const tmdb = /^\d{1,9}$/.test(String(req.query.tmdb || '')) ? String(req.query.tmdb) : '';
    const title = String(req.query.title || '').slice(0, 200);
    const forceRefresh = req.query.refresh === '1' || req.query.forceRefresh === '1';
    if (!tmdb && !title) return res.status(400).json({ error: 'tmdb or title is required', streams: [] });
    try {
        const value = await resolveMbHlsTitle({ tmdb, title, year: Number(req.query.year) || 0, type, se, ep, forceRefresh });
        res.json(value);
    } catch (e) {
        res.status(502).json({ error: `MoviBox is not answering: ${e.message}`, streams: [] });
    }
});

// ── Playlists ──────────────────────────────────────────────────────────
function playlistHeaders(res) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Content-Type', 'application/vnd.apple.mpegurl');
    // The same for every viewer until the signatures change: let Cloudflare keep it.
    res.set('Cache-Control', 'public, max-age=600, s-maxage=21600');
}
const live = (key, res) => {
    const s = streams.get(key);
    if (!s || Date.now() > s.expMs - 120e3) { res.status(410).send('Open the title again'); return null; }
    return s;
};
const iso2 = { hin: 'hi', tam: 'ta', tel: 'te', kan: 'kn', mal: 'ml', eng: 'en', ben: 'bn', mar: 'mr', pan: 'pa', guj: 'gu', urd: 'ur' };

const MB_SUB_HOST_RE = /(?:^|\.)(?:hakunaymatata\.com|aoneroom\.com|movibox\.net|moviebox\.ph)$/i;

router.get('/sub', async (req, res) => {
    const rawUrl = String(req.query.url || '').trim();
    if (!isAllowedSubtitleUrl(rawUrl, MB_SUB_HOST_RE)) {
        return res.status(400).send('Invalid subtitle URL');
    }
    try {
        const vtt = await fetchAsVtt(rawUrl);
        sendVttResponse(res, vtt);
    } catch (e) {
        res.status(502).send(`Subtitle fetch failed: ${e.message}`);
    }
});

router.get('/:key/master.m3u8', (req, res) => {
    const s = live(req.params.key, res); if (!s) return;
    const lead = s.members[0].mpd;
    const audBw = Math.max(...s.members.map((m) => m.mpd.audio[0].bandwidth || 128000));
    const subs = Array.isArray(s.subtitles) ? s.subtitles : [];
    const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
    s.members.forEach((m, i) => {
        const a = m.mpd.audio[0];
        lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="${m.name.replace(/"/g, '')}",LANGUAGE="${iso2[m.code] || m.code}",`
            + `DEFAULT=${i === 0 ? 'YES' : 'NO'},AUTOSELECT=YES,CHANNELS="${a.channels || 2}",URI="a/${i}.m3u8"`);
    });
    subs.forEach((sub, i) => {
        const cleanName = String(sub.name || sub.lang || `Subtitle ${i + 1}`).replace(/"/g, '');
        const subLang = iso2[sub.lang] || sub.lang || 'en';
        const isDef = sub.lang === 'en' ? 'YES' : 'NO';
        lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${cleanName}",LANGUAGE="${subLang}",DEFAULT=${isDef},AUTOSELECT=YES,FORCED=NO,URI="sub/${i}.m3u8"`);
    });
    const subAttr = subs.length ? ',SUBTITLES="subs"' : '';
    for (const v of lead.video) {
        lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${v.bandwidth + audBw},RESOLUTION=${v.width}x${v.height},CODECS="${v.codecs},${s.members[0].mpd.audio[0].codecs || 'mp4a.40.2'}",AUDIO="aud"${subAttr}`);
        lines.push(`v/${encodeURIComponent(v.id)}.m3u8`);
    }
    playlistHeaders(res);
    res.send(lines.join('\n') + '\n');
});

function mediaPlaylist(member, rep) {
    const abs = (u) => `${member.base}${u}?${member.q}`;
    const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...rep.segs.map((x) => x.dur)))}`,
        `#EXT-X-MEDIA-SEQUENCE:${rep.start}`, '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS'];
    if (rep.init) lines.push(`#EXT-X-MAP:URI="${abs(rep.init)}"`);
    for (const x of rep.segs) lines.push(`#EXTINF:${x.dur.toFixed(3)},`, abs(x.uri));
    lines.push('#EXT-X-ENDLIST');
    return lines.join('\n') + '\n';
}

router.get('/:key/v/:rep.m3u8', (req, res) => {
    const s = live(req.params.key, res); if (!s) return;
    const lead = s.members[0];
    const rep = lead.mpd.video.find((v) => v.id === req.params.rep);
    if (!rep) return res.status(404).send('No such quality');
    playlistHeaders(res);
    res.send(mediaPlaylist(lead, rep));
});

router.get('/:key/a/:n.m3u8', (req, res) => {
    const s = live(req.params.key, res); if (!s) return;
    const m = s.members[Number(req.params.n)];
    if (!m) return res.status(404).send('No such language');
    playlistHeaders(res);
    res.send(mediaPlaylist(m, m.mpd.audio[0]));
});

router.get('/:key/sub/:idx.m3u8', (req, res) => {
    const s = live(req.params.key, res); if (!s) return;
    const idx = Number(req.params.idx);
    const sub = Number.isInteger(idx) ? s.subtitles?.[idx] : null;
    if (!sub) return res.status(404).send('No such subtitle');
    const dur = Math.max(60, Number(s.duration) || 7200);
    playlistHeaders(res);
    res.send([
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        `#EXT-X-TARGETDURATION:${Math.ceil(dur)}`,
        '#EXT-X-MEDIA-SEQUENCE:0',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        `#EXTINF:${dur.toFixed(3)},`,
        `${idx}.vtt`,
        '#EXT-X-ENDLIST',
        '',
    ].join('\n'));
});

router.get('/:key/sub/:idx.vtt', async (req, res) => {
    const s = live(req.params.key, res); if (!s) return;
    const idx = Number(req.params.idx);
    const sub = Number.isInteger(idx) ? s.subtitles?.[idx] : null;
    if (!sub?.url) return res.status(404).send('No such subtitle');
    try {
        const vtt = await fetchAsVtt(sub.url);
        sendVttResponse(res, vtt);
    } catch (e) {
        res.status(502).send(`Subtitle fetch failed: ${e.message}`);
    }
});

export async function fetchTvSubjectResources(subjectId) {
    const id = String(subjectId || '').trim();
    if (!/^\d{5,30}$/.test(id)) return null;
    await ensureToken();
    let d = await tv('/wefeed-tv-bff/subject/play-info/v2', { params: { subjectId: id, vipLevel: '2' } });
    if (d.code === 401 || /jwt|token/i.test(String(d.message || ''))) {
        tvToken = '';
        await ensureToken();
        d = await tv('/wefeed-tv-bff/subject/play-info/v2', { params: { subjectId: id, vipLevel: '2' } });
    }
    const resources = (Array.isArray(d?.data?.resources) ? d.data.resources : [])
        .filter((x) => /^https:\/\//i.test(x?.url || ''))
        .sort((a, b) => (parseInt(b.resolution, 10) || 0) - (parseInt(a.resolution, 10) || 0));
    return {
        subjectId: id,
        title: String(d?.data?.title || ''),
        resources: resources.map((x) => ({
            url: x.url,
            resolution: String(x.resolution || ''),
            codec: String(x.codec || ''),
            duration: Number(x.duration || 0),
        })),
    };
}

export default router;
