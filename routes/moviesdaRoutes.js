// =====================================================================
// Moviesda — direct Tamil MP4 streams & downloads for strictly Tamil-only titles
//
//   GET /resolve?title=&year=&original=&languages=&type=movie|tv&season=1&episode=1
//   GET /play?url=<encoded download page url>   → 302 redirect to direct R2 MP4
//
// Only serves titles whose language is strictly Tamil (no multi-audio or
// non-Tamil original/dubbed mixes), matching the Moviesda page itself too.
// =====================================================================

import express from 'express';
import * as cheerio from 'cheerio';
import { domainOf, domainEvents } from '../utils/siteDomains.js';
import { getMoviesdaTamilOnly } from './anchorServerRoutes.js';

const router = express.Router();

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const TAMIL_ONLY_CODE = /^ta(?:m|mil)?$/i;
const OTHER_LANG_RE = /\b(?:hindi|telugu|malayalam|kannada|english|bengali|marathi|punjabi|gujarati|odia|urdu|korean|japanese|chinese|spanish|french|multi|dual)\b/i;
const CAM_PRINT_RE = /pre-?dvd|pre-?hd|hdtc|hdts|hdcam|camrip|dvdscr|\bcam\b/i;
const QUAL_RANK = { '2160p': 4, '4k': 4, '1080p': 3, '720p': 2, '480p': 1, '360p': 0 };
const PRIVATE_IP_RE = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|::1|fc00:|fd00:|fe80:)/i;

const base = () => domainOf('moviesda').replace(/\/+$/, '');
const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

const cache = new Map();
domainEvents.on('change', (site) => { if (site === 'moviesda') cache.clear(); });
const remember = async (key, ttlMs, fn) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = await fn();
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 800) cache.delete(cache.keys().next().value);
    return value;
};

async function getHtml(url, referer = base()) {
    const res = await fetch(url, {
        headers: {
            'User-Agent': UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            ...(referer ? { Referer: referer } : {}),
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`Moviesda answered ${res.status}`);
    return { url: res.url, html: await res.text() };
}

export function isStrictlyTamilLang(langText) {
    const s = clean(langText);
    if (!s || !/\btamil\b/i.test(s)) return false;
    return !OTHER_LANG_RE.test(s);
}

export function isTamilOnlyRequest({ original = '', languages = [] } = {}) {
    const orig = clean(original);
    const list = (Array.isArray(languages)
        ? languages
        : String(languages || '').split(/[,/|·+]+/))
        .map((x) => clean(x))
        .filter(Boolean);

    if (orig && !TAMIL_ONLY_CODE.test(orig)) return false;
    if (list.length > 0 && !list.every((l) => TAMIL_ONLY_CODE.test(l))) return false;
    return Boolean(TAMIL_ONLY_CODE.test(orig) || (list.length > 0 && list.every((l) => TAMIL_ONLY_CODE.test(l))));
}

export function normMoviesdaTitle(raw) {
    return String(raw || '')
        .toLowerCase()
        .replace(/\(\s*(?:19|20)\d{2}\s*\)/g, ' ')
        .replace(/\b(?:tamil|movie|moviesda|web\s*series|original|hq|predvd|hdrip|hd)\b/gi, ' ')
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function titleVariantsForMatch(title) {
    const full = normMoviesdaTitle(title);
    const noParens = normMoviesdaTitle(String(title || '').replace(/\([^)]*\)/g, ' '));
    return [...new Set([full, noParens].filter(Boolean))];
}

function yearOf(text) {
    const m = String(text || '').match(/\(\s*((?:19|20)\d{2})\s*\)|\b((?:19|20)\d{2})\b/);
    return m ? (m[1] || m[2] || '') : '';
}

export function parseMoviesdaListing(html, baseUrl = 'https://moviesda38.com') {
    const $ = cheerio.load(String(html || ''));
    const out = [];
    const seen = new Set();

    const add = (href, title, quality = '') => {
        const cleanTitle = clean(title);
        if (!href || !cleanTitle || !/^\/[^/]+\/?$/.test(href)) return;
        if (/^\/tamil-movies\/|^\/moviesda-/i.test(href)) return;
        let abs;
        try { abs = new URL(href, baseUrl).href; } catch { return; }
        if (seen.has(abs)) return;
        seen.add(abs);
        out.push({
            title: cleanTitle,
            year: yearOf(cleanTitle) || yearOf(href),
            quality: clean(quality),
            url: abs,
        });
    };

    $('li.movie-list-item a.movie-item').each((_, a) => {
        const $a = $(a);
        const title = $a.find('.movie-title').first().text() || $a.attr('aria-label')?.replace(/^Watch\s+/i, '') || $a.text();
        const quality = $a.find('.movie-source').first().text();
        add($a.attr('href'), title, quality);
    });

    $('div.f a[href]').each((_, a) => {
        const $a = $(a);
        add($a.attr('href'), $a.text());
    });

    return out;
}

export function parseMoviesdaMoviePage(html, baseUrl = 'https://moviesda38.com') {
    const $ = cheerio.load(String(html || ''));
    const info = {};
    $('ul.movie-info li').each((_, li) => {
        const label = clean($(li).find('strong').first().text()).replace(/:$/, '').toLowerCase();
        const val = clean($(li).find('span').first().text()) || clean($(li).text().replace(/^[^:]+:/, ''));
        if (label && val) info[label] = val;
    });

    const title = clean($('h1').first().text()) || clean(info.movie);
    const language = info.language || '';
    const quality = info.quality || '';
    const folders = [];
    $('div.f a[href]').each((_, a) => {
        const href = $(a).attr('href');
        const text = clean($(a).text());
        if (!href || !text) return;
        try {
            folders.push({ title: text, url: new URL(href, baseUrl).href });
        } catch { /* ignore malformed href */ }
    });

    return {
        title,
        language,
        tamilOnly: isStrictlyTamilLang(language),
        quality,
        folders,
    };
}

export function extractMoviesdaDownloadFiles(html, baseUrl = 'https://moviesda38.com', fallbackPrint = '') {
    const $ = cheerio.load(String(html || ''));
    const files = [];
    const seen = new Set();

    $('div.folder').each((_, box) => {
        const $a = $(box).find('a[href*="/download/"]').first();
        const href = $a.attr('href');
        if (!href) return;
        let abs;
        try { abs = new URL(href, baseUrl).href; } catch { return; }
        if (seen.has(abs)) return;
        seen.add(abs);

        const name = clean($a.text());
        const metaText = clean($(box).text());
        const sizeMatch = metaText.match(/File Size:\s*([\d.]+\s*[GM]B)/i);
        const qualMatch = name.match(/\b(2160p|1080p|720p|480p|360p|4K)\b/i)
            || metaText.match(/\b(2160p|1080p|720p|480p|360p|4K)\b/i);
        const quality = qualMatch ? qualMatch[1].toLowerCase() : '';
        const qNorm = quality === '4k' ? '2160p' : quality;

        files.push({
            name: name || `Moviesda ${qNorm || 'HD'}.mp4`,
            downloadUrl: abs,
            quality: qNorm,
            size: sizeMatch ? sizeMatch[1] : '',
            print: fallbackPrint,
        });
    });

    return files.sort((a, b) => (QUAL_RANK[b.quality] ?? -1) - (QUAL_RANK[a.quality] ?? -1));
}

export function pickFastbytesUrl(html) {
    const match = String(html || '').match(/https?:\/\/[^"'\s<>]*fastbytes\.xyz\/download\.php\?[^"'\s<>]+/i);
    if (!match) return '';
    return match[0].replace(/&amp;/g, '&');
}

function isAllowedPlayTarget(rawUrl) {
    let u;
    try { u = new URL(String(rawUrl || '').trim()); } catch { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (PRIVATE_IP_RE.test(u.hostname)) return null;
    const activeHost = (() => { try { return new URL(base()).hostname.toLowerCase(); } catch { return ''; } })();
    const host = u.hostname.toLowerCase();
    const okHost = host === activeHost || /^moviesda\d*\.(?:com|net|mobi|io)$/i.test(host);
    if (!okHost || !u.pathname.startsWith('/download/')) return null;
    return u.href;
}

async function fetchListingPage(path) {
    const origin = base();
    return remember(`list:${origin}${path}`, 30 * 60e3, async () => {
        try {
            const { html } = await getHtml(`${origin}${path}`, origin);
            return parseMoviesdaListing(html, origin);
        } catch {
            return [];
        }
    });
}

function bestListingMatch(items, wants, wantYear) {
    let best = null;
    let bestScore = 0;
    for (const item of items) {
        const have = titleVariantsForMatch(item.title);
        const exact = have.some((h) => wants.includes(h));
        const slugWants = wants.map((w) => w.replace(/\s+/g, '-'));
        const slugExact = slugWants.some((sw) => item.url.toLowerCase().includes(`/${sw}-`));
        if (!exact && !slugExact) continue;

        let score = exact ? 10 : 6;
        if (wantYear && item.year) {
            if (item.year === String(wantYear)) score += 5;
            else score -= 8;
        }
        if (score > bestScore) {
            bestScore = score;
            best = item;
        }
    }
    return best;
}

async function findMoviesdaTitle(title, year = '') {
    const wants = titleVariantsForMatch(title);
    if (!wants.length) return null;

    const yr = Number(year) || new Date().getFullYear();
    const recentPaths = [
        `/moviesda-tamil-movies-${yr}/`,
        `/moviesda-tamil-movies-${yr}/?page=2`,
        `/moviesda-tamil-movies-${yr}/?page=3`,
    ];
    if (yr !== 2026) recentPaths.push('/moviesda-tamil-movies-2026/');

    const pages = await Promise.all(recentPaths.map(fetchListingPage));
    const recentHit = bestListingMatch(pages.flat(), wants, year);
    if (recentHit) return recentHit;

    const firstChar = wants[0]?.[0] || '';
    const letter = /[a-z]/.test(firstChar) ? firstChar : /[0-9]/.test(firstChar) ? '0-9' : '';
    if (!letter) return null;

    for (const p of [1, 2, 3]) {
        const suffix = p === 1 ? '' : `?page=${p}`;
        const items = await fetchListingPage(`/tamil-movies/${letter}/${suffix}`);
        const hit = bestListingMatch(items, wants, year);
        if (hit) return hit;
        if (!items.length) break;
    }
    return null;
}

function qualityFolderScore(text) {
    const low = String(text || '').toLowerCase();
    if (/2160p|4k/.test(low)) return 50;
    if (/1080p/.test(low)) return 40;
    if (/720p/.test(low)) return 30;
    if (/480p/.test(low)) return 20;
    if (/360p/.test(low)) return 10;
    return 0;
}

function printFolderScore(text) {
    const low = String(text || '').toLowerCase();
    if (/original|bluray|web-?dl|hdrip/.test(low)) return 100;
    if (CAM_PRINT_RE.test(low)) return 20;
    return 60;
}

async function collectDownloadFiles(pageUrl, { tv = false, season = 1, episode = 1 } = {}) {
    const origin = base();
    const rootHtml = (await getHtml(pageUrl, origin)).html;
    const meta = parseMoviesdaMoviePage(rootHtml, pageUrl);
    if (!meta.tamilOnly) return { meta, files: [] };

    const directOnRoot = extractMoviesdaDownloadFiles(rootHtml, pageUrl, meta.quality);
    if (directOnRoot.length) return { meta, files: directOnRoot };

    let branchFolders = meta.folders;
    if (tv && branchFolders.length) {
        const wantSeason = new RegExp(`season\\s*0*${Number(season) || 1}\\b`, 'i');
        const seasonHit = branchFolders.find((f) => wantSeason.test(f.title));
        if (seasonHit) {
            const sHtml = (await getHtml(seasonHit.url, pageUrl)).html;
            const sFiles = extractMoviesdaDownloadFiles(sHtml, seasonHit.url, meta.quality);
            if (sFiles.length) return { meta, files: sFiles };
            branchFolders = parseMoviesdaMoviePage(sHtml, seasonHit.url).folders;
        }
    }

    const sortedPrintFolders = [...branchFolders]
        .sort((a, b) => printFolderScore(b.title) - printFolderScore(a.title))
        .slice(0, 2);

    const allFiles = [];
    for (const pf of sortedPrintFolders) {
        const pfHtml = (await getHtml(pf.url, pageUrl)).html;
        const pfDirect = extractMoviesdaDownloadFiles(pfHtml, pf.url, pf.title || meta.quality);
        if (pfDirect.length) {
            allFiles.push(...pfDirect);
            continue;
        }
        let qFolders = parseMoviesdaMoviePage(pfHtml, pf.url).folders;
        if (tv && qFolders.length) {
            const wantEp = new RegExp(`\\b(?:ep|episode)\\s*0*${Number(episode) || 1}\\b`, 'i');
            const epFolders = qFolders.filter((q) => wantEp.test(q.title));
            if (epFolders.length) qFolders = epFolders;
        }
        qFolders = [...qFolders]
            .sort((a, b) => qualityFolderScore(b.title) - qualityFolderScore(a.title))
            .slice(0, 3);

        const qPages = await Promise.all(
            qFolders.map((qf) => getHtml(qf.url, pf.url).then((r) => ({ qf, html: r.html })).catch(() => null)),
        );
        for (const page of qPages) {
            if (!page) continue;
            allFiles.push(...extractMoviesdaDownloadFiles(page.html, page.qf.url, pf.title || meta.quality));
        }
        if (allFiles.length) break;
    }

    const deduped = [];
    const seen = new Set();
    for (const f of allFiles) {
        if (!f.downloadUrl || seen.has(f.downloadUrl)) continue;
        seen.add(f.downloadUrl);
        deduped.push(f);
    }
    deduped.sort((a, b) => (QUAL_RANK[b.quality] ?? -1) - (QUAL_RANK[a.quality] ?? -1));
    return { meta, files: deduped };
}

export async function resolveDirectMp4Url(downloadPageUrl) {
    const safeUrl = isAllowedPlayTarget(downloadPageUrl);
    if (!safeUrl) throw new Error('Invalid Moviesda download URL');

    return remember(`mp4:${safeUrl}`, 2 * 3600e3, async () => {
        const d1 = await getHtml(safeUrl, base());
        const $1 = cheerio.load(d1.html);
        const hop1 = $1('a[href*="kollyview"], a[href*="/open/file/"]').first().attr('href')
            || pickFastbytesUrl(d1.html);
        if (!hop1) throw new Error('No intermediate mirror found on download page');
        if (/fastbytes\.xyz\/download\.php/i.test(hop1)) {
            const direct = await resolveFastbytesLocation(hop1, safeUrl);
            if (direct) return direct;
        }

        const hop1Abs = new URL(hop1, safeUrl).href;
        const d2 = await getHtml(hop1Abs, safeUrl);
        const $2 = cheerio.load(d2.html);
        const hop2 = $2('a[href*="kollydown"], a[href*="/download/page/"]').first().attr('href')
            || pickFastbytesUrl(d2.html);
        if (!hop2) throw new Error('No server page found on kollyview');

        const hop2Abs = new URL(hop2, hop1Abs).href;
        let fastbytesUrl = /fastbytes\.xyz/i.test(hop2Abs) ? hop2Abs : '';
        let fastRef = hop2Abs;
        if (!fastbytesUrl) {
            const d3 = await getHtml(hop2Abs, hop1Abs);
            fastbytesUrl = pickFastbytesUrl(d3.html);
            if (!fastbytesUrl) {
                const $3 = cheerio.load(d3.html);
                const streamHref = $3('a[href*="onestream"], a[href*="/stream/page/"]').first().attr('href');
                if (streamHref) {
                    const streamAbs = new URL(streamHref, hop2Abs).href;
                    const ps = await getHtml(streamAbs, hop2Abs);
                    fastbytesUrl = pickFastbytesUrl(ps.html);
                    fastRef = streamAbs;
                }
            }
        }
        if (!fastbytesUrl) throw new Error('No direct fastbytes URL found');

        const direct = await resolveFastbytesLocation(fastbytesUrl, fastRef);
        if (!direct) throw new Error('Fastbytes returned no redirect URL');
        return direct;
    });
}

async function resolveFastbytesLocation(fastbytesUrl, referer) {
    const res = await fetch(fastbytesUrl, {
        headers: { 'User-Agent': UA, Referer: referer },
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
    });
    const loc = res.headers.get('location');
    if (!loc) return '';
    try {
        const u = new URL(loc, fastbytesUrl);
        if (u.protocol !== 'https:' || PRIVATE_IP_RE.test(u.hostname)) return '';
        return u.href;
    } catch {
        return '';
    }
}

router.get('/resolve', async (req, res) => {
    const title = clean(req.query.title || req.query.q).slice(0, 200);
    const year = clean(req.query.year).slice(0, 4);
    const original = clean(req.query.original);
    const languages = clean(req.query.languages);
    const tv = req.query.type === 'tv';
    const season = Number(req.query.season) || 1;
    const episode = Number(req.query.episode) || 1;
    const isDownloadOnly = req.query.purpose === 'download';

    if (!title) return res.status(400).json({ error: 'title is required', streams: [] });
    if (!isDownloadOnly && req.query.force !== '1' && !(await getMoviesdaTamilOnly())) {
        return res.json({ skipped: true, reason: 'disabled', streams: [] });
    }
    if (!isTamilOnlyRequest({ original, languages })) {
        return res.json({ skipped: true, reason: 'not_tamil_only', streams: [] });
    }

    try {
        const result = await remember(
            `res:${base()}|${tv ? `tv:${season}x${episode}` : 'm'}|${title.toLowerCase()}|${year}`,
            30 * 60e3,
            async () => {
                const hit = await findMoviesdaTitle(title, year);
                if (!hit) return { matched: null, streams: [] };
                const { meta, files } = await collectDownloadFiles(hit.url, { tv, season, episode });
                if (!meta.tamilOnly || !files.length) return { matched: null, streams: [] };

                const topFiles = files.slice(0, 6);
                // Pre-resolve the top 2 qualities in parallel so playback & Back/Resume start immediately.
                const directUrls = await Promise.all(
                    topFiles.slice(0, 2).map((f) => resolveDirectMp4Url(f.downloadUrl).catch(() => '')),
                );
                const streams = topFiles.map((f, idx) => ({
                    name: `Moviesda • Tamil ${f.quality || 'HD'}${f.print ? ` · ${f.print}` : ''}`.replace(/\s+/g, ' ').trim(),
                    fileName: f.name,
                    quality: f.quality || 'HD',
                    size: f.size,
                    print: f.print,
                    lang: 'Tamil',
                    playPath: `/api/moviesda/play?url=${encodeURIComponent(f.downloadUrl)}`,
                    ...(directUrls[idx] ? { directUrl: directUrls[idx] } : {}),
                }));
                return {
                    matched: {
                        title: meta.title || hit.title,
                        url: hit.url,
                        quality: meta.quality || hit.quality,
                        language: meta.language || 'Tamil',
                    },
                    streams,
                };
            },
        );
        res.json(result);
    } catch (e) {
        console.warn(`⚠️ Moviesda resolve failed for "${title}": ${e.message}`);
        res.status(502).json({ error: 'Moviesda is not answering right now', streams: [] });
    }
});

router.get('/play', async (req, res) => {
    const rawUrl = clean(req.query.url);
    if (!isAllowedPlayTarget(rawUrl)) {
        return res.status(400).send('Invalid Moviesda URL');
    }
    try {
        const directUrl = await resolveDirectMp4Url(rawUrl);
        res.set('Cache-Control', 'no-store');
        res.redirect(302, directUrl);
    } catch (e) {
        console.warn(`⚠️ Moviesda play redirect failed (${rawUrl}): ${e.message}`);
        res.status(502).send('Moviesda stream is unavailable right now');
    }
});

export default router;
