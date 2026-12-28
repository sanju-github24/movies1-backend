import { Router } from 'express';
import crypto from 'crypto';
import webpush from 'web-push';
import { createClient } from '@supabase/supabase-js';
import { createMongoAnnouncementStore, createTelegramNotifier, releaseFacets } from '../utils/telegramNotifier.js';
import { cleanReleaseName } from '../utils/titleNames.js';

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;

/**
 * Diff `watch_html` rows against `snapshots` map, persisting updates via `store`
 * so server restarts continue tracking incremental audio/quality/episode upgrades.
 */
export async function processWatchHtmlRows(rows, snapshots, { notifier, store, siteOrigin, now = Date.now(), isPrimed = true }) {
  const announcements = [];
  for (const r of rows) {
    if (!r?.slug) continue;
    const facets = releaseFacets(r.download_links, r.title || '', r.episodes);
    const isTv = r.content_type === 'tv' || (Array.isArray(r.episodes) && r.episodes.length > 0);
    const ctype = isTv ? 'tv' : (r.content_type || 'movie');
    const dedupeKey = r.tmdb_id ? `${ctype}:${r.tmdb_id}` : `slug:${r.slug}`;
    const prev = snapshots.get(r.slug);

    if (!isPrimed) {
      if (!prev) {
        const entry = {
          langs: new Set(facets.langs),
          quals: new Set(facets.qualities),
          print: facets.print || '',
          episodes: facets.episodes || 0,
        };
        snapshots.set(r.slug, entry);
        store?.save?.(r.slug, { ...entry, epCount: entry.episodes });
        notifier?.seedSnapshot?.({
          dedupeKey,
          langs: facets.langs,
          qualities: facets.qualities,
          print: facets.print || '',
          episodes: facets.episodes || 0,
        });
      }
      continue;
    }

    if (!prev) {
      const entry = {
        langs: new Set(facets.langs),
        quals: new Set(facets.qualities),
        print: facets.print || '',
        episodes: facets.episodes || 0,
      };
      snapshots.set(r.slug, entry);
      store?.save?.(r.slug, { ...entry, epCount: entry.episodes });
      const ageMs = r.created_at ? (now - Date.parse(r.created_at)) : 0;
      if (ageMs <= 24 * 60 * 60e3 && (facets.qualities.length || facets.langs.length || facets.episodes > 0)) {
        const name = cleanReleaseName(r.title || r.slug);
        const yearMatch = String(r.title || '').match(/\(((?:19|20)\d{2})\)/)?.[1] || '';
        const url = `${siteOrigin}/watch/${encodeURIComponent(r.slug)}`;
        announcements.push({
          name, slug: r.slug, url,
          tmdbId: r.tmdb_id || null, contentType: ctype, year: yearMatch,
          poster: r.poster || '', coverPoster: r.cover_poster || '',
          genres: Array.isArray(r.genres) ? r.genres : [], rating: r.imdb_rating || '',
          facets,
        });
      }
      continue;
    }

    const addedLangs = facets.langs.filter((l) => !prev.langs.has(l));
    const addedQuals = facets.qualities.filter((q) => !prev.quals.has(q));
    const upgradedPrint = (/WEB|BluRay|BDRip|HDRip|HDTV|DVDRip/i.test(facets.print) && prev.print && !/WEB|BluRay|BDRip|HDRip|HDTV|DVDRip/i.test(prev.print))
      ? facets.print
      : '';
    const addedEps = (facets.episodes > prev.episodes) ? `${facets.episodes} eps` : '';

    facets.langs.forEach((l) => prev.langs.add(l));
    facets.qualities.forEach((q) => prev.quals.add(q));
    if (upgradedPrint || (!prev.print && facets.print)) prev.print = facets.print;
    if (facets.episodes > prev.episodes) prev.episodes = facets.episodes;

    if (addedLangs.length || addedQuals.length || upgradedPrint || addedEps) {
      store?.save?.(r.slug, { ...prev, epCount: prev.episodes });
      const parts = [];
      if (addedLangs.length) parts.push(`${addedLangs.join(', ')} audio`);
      if (addedQuals.length) parts.push(addedQuals.join(', '));
      if (upgradedPrint) parts.push(upgradedPrint);
      if (addedEps) parts.push(addedEps);
      const name = cleanReleaseName(r.title || r.slug);
      const yearMatch = String(r.title || '').match(/\(((?:19|20)\d{2})\)/)?.[1] || '';
      const url = `${siteOrigin}/watch/${encodeURIComponent(r.slug)}`;
      announcements.push({
        name, slug: r.slug, url,
        tmdbId: r.tmdb_id || null, contentType: ctype, year: yearMatch,
        poster: r.poster || '', coverPoster: r.cover_poster || '',
        genres: Array.isArray(r.genres) ? r.genres : [], rating: r.imdb_rating || '',
        changeNote: `Added: ${parts.join(' · ')}`,
        facets,
      });
    }
  }
  return announcements;
}

export function createNotificationsModule({
  supabase,
  isPrimary,
  siteOrigin,
  baseTmdbUrl,
  tmdbKey,
  setFreshNotifier,
  setHdplay4uNotifier,
  setMovieboxNotifier,
}) {
  const router = Router();

  const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
  const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
  const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const supabaseAdmin = SERVICE_KEY
    ? createClient(process.env.SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } })
    : null;

  const pushReady = !!(VAPID_PUBLIC && VAPID_PRIVATE && supabaseAdmin);
  if (pushReady) {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || siteOrigin, VAPID_PUBLIC, VAPID_PRIVATE);
  } else {
    console.warn('⚠️  push notifications are off — need VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY'
      + ' and SUPABASE_SERVICE_ROLE_KEY'
      + ` (have: ${[VAPID_PUBLIC && 'vapid-public', VAPID_PRIVATE && 'vapid-private',
        supabaseAdmin && 'service-key'].filter(Boolean).join(', ') || 'none'})`);
  }

  const TELEGRAM_TOKEN = process.env.BOT_TOKEN || '';
  const TELEGRAM_CHANNEL = process.env.TELEGRAM_CHANNEL || '';
  const telegramReady = !!(TELEGRAM_TOKEN && TELEGRAM_CHANNEL);
  if (!telegramReady) {
    console.warn('⚠️  Telegram announcements are off — set TELEGRAM_CHANNEL'
      + `${TELEGRAM_TOKEN ? '' : ' and BOT_TOKEN'}`);
  }

  const telegramNotifier = createTelegramNotifier({
    token: TELEGRAM_TOKEN,
    channel: TELEGRAM_CHANNEL,
    tmdbKey,
    baseTmdbUrl,
    siteOrigin,
  });

  const watchHtmlStore = createMongoAnnouncementStore('watch_html:');
  const watchHtmlSnapshots = new Map();
  let watchHtmlHydrated = false;
  let watchHtmlPrimed = false;

  async function hydrateWatchHtml() {
    if (watchHtmlHydrated) return;
    watchHtmlHydrated = true;
    const docs = await watchHtmlStore.loadAll(1200).catch(() => []);
    for (const d of docs) {
      const slug = String(d.key || '').replace(/^watch_html:/, '');
      if (!slug || watchHtmlSnapshots.has(slug)) continue;
      watchHtmlSnapshots.set(slug, {
        langs: new Set(d.langs || []),
        quals: new Set(d.quals || []),
        print: d.print || '',
        episodes: Number(d.epCount || 0) || 0,
      });
    }
    if (watchHtmlSnapshots.size) watchHtmlPrimed = true;
  }

  async function checkWatchHtmlUpdates() {
    if (!telegramReady) return;
    try {
      await Promise.all([hydrateWatchHtml(), telegramNotifier.hydrate()]);
      const { data: rows, error } = await supabase
        .from('watch_html')
        .select('slug, title, poster, cover_poster, genres, imdb_rating, tmdb_id, content_type, download_links, episodes, created_at')
        .order('created_at', { ascending: false })
        .limit(80);
      if (error) {
        console.warn('   watch_html telegram query error:', error.message);
        return;
      }
      if (!Array.isArray(rows)) return;

      const announcements = await processWatchHtmlRows(rows, watchHtmlSnapshots, {
        notifier: telegramNotifier,
        store: watchHtmlStore,
        siteOrigin,
        isPrimed: watchHtmlPrimed,
      });

      for (const payload of announcements) {
        await telegramNotifier.announce(payload);
      }

      if (!watchHtmlPrimed) {
        watchHtmlPrimed = true;
        console.log(`📺 Telegram watch_html alerts primed (${watchHtmlSnapshots.size} titles)`);
      }
    } catch (e) {
      console.warn('   watch_html telegram poll failed:', e.message);
    }
  }

  if (isPrimary && telegramReady) {
    setFreshNotifier?.((events) => telegramNotifier.announceFreshEvents(events));
    setHdplay4uNotifier?.((events) => telegramNotifier.announceFreshEvents(events));
    setMovieboxNotifier?.((events) => telegramNotifier.announceFreshEvents(events));
    setTimeout(checkWatchHtmlUpdates, 30_000).unref?.();
    setInterval(checkWatchHtmlUpdates, 5 * 60e3).unref?.();
  }

  async function pushToAll({ title, body, url, image, dryRun }) {
    if (!pushReady) return { skipped: 'push is not configured' };
    const { data, error } = await supabaseAdmin
      .from('push_subscriptions').select('endpoint, p256dh, auth, created_at').limit(20000);
    if (error) throw error;

    if (dryRun) {
      const hosts = {};
      for (const r of data || []) {
        let h = 'unparseable';
        try { h = new URL(r.endpoint).hostname; } catch { /* ignore */ }
        hosts[h] = (hosts[h] || 0) + 1;
      }
      return { dryRun: true, total: (data || []).length, hosts };
    }

    const payload = JSON.stringify({ title, body, url, image });
    let sent = 0; const dead = [];
    await Promise.all((data || []).map(async (row) => {
      try {
        await webpush.sendNotification(
          { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload);
        sent += 1;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) dead.push(row.endpoint);
      }
    }));
    if (dead.length) await supabaseAdmin.from('push_subscriptions').delete().in('endpoint', dead);
    return { sent, pruned: dead.length, total: (data || []).length };
  }

  router.get('/api/push/key', (req, res) =>
    res.json({ enabled: pushReady, key: VAPID_PUBLIC }));

  router.post('/api/push/subscribe', async (req, res) => {
    if (!pushReady) return res.status(503).json({ success: false, error: 'notifications are not configured' });
    const sub = req.body?.subscription;
    if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
      return res.status(400).json({ success: false, error: 'not a push subscription' });
    }
    try {
      const { error } = await supabaseAdmin.from('push_subscriptions').upsert({
        endpoint: sub.endpoint,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        user_agent: String(req.get('user-agent') || '').slice(0, 300),
        created_at: new Date().toISOString(),
      }, { onConflict: 'endpoint' });
      if (error) throw error;
      res.json({ success: true });
    } catch (e) {
      console.error('❌ push subscribe:', e.message);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  router.post('/api/push/unsubscribe', async (req, res) => {
    if (!pushReady) return res.status(503).json({ success: false, error: 'notifications are not configured' });
    const endpoint = String(req.body?.endpoint || '');
    if (!endpoint) return res.status(400).json({ success: false, error: 'endpoint required' });
    try {
      await supabaseAdmin.from('push_subscriptions').delete().eq('endpoint', endpoint);
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  router.post('/api/push/broadcast', async (req, res) => {
    const slug = String(req.body?.slug || '').trim();
    const given = String(req.get('x-publish-sig') || '');
    const secret = process.env.SIGNING_SECRET || '';
    if (!slug || !secret) return res.status(400).json({ success: false, error: 'slug required' });

    const want = crypto.createHmac('sha256', secret).update(slug).digest('hex');
    const a = Buffer.from(given), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ success: false, error: 'bad signature' });
    }

    try {
      const { data } = await supabase
        .from('watch_html')
        .select('title, poster, cover_poster, genres, imdb_rating, tmdb_id, content_type, download_links, episodes')
        .eq('slug', slug)
        .single();
      const name = cleanReleaseName(data?.title || slug);
      const yearMatch = String(data?.title || '').match(/\(((?:19|20)\d{2})\)/)?.[1] || '';
      const url = `${siteOrigin}/watch/${encodeURIComponent(slug)}`;
      const dryRun = req.body?.dryRun === true;

      const out = await pushToAll({
        title: 'New on AnchorMovies', body: name, url, image: data?.poster || undefined, dryRun,
      });
      console.log(`🔔 push "${name}":`, JSON.stringify(out));

      let telegram = { skipped: 'dry run' };
      if (!dryRun) {
        const facets = releaseFacets(data?.download_links, data?.title || '', data?.episodes);
        const isTv = data?.content_type === 'tv' || (Array.isArray(data?.episodes) && data.episodes.length > 0);
        telegram = await telegramNotifier.announce({
          name,
          slug,
          url,
          tmdbId: data?.tmdb_id || null,
          contentType: isTv ? 'tv' : (data?.content_type || 'movie'),
          year: yearMatch,
          poster: data?.poster || '',
          coverPoster: data?.cover_poster || '',
          genres: Array.isArray(data?.genres) ? data.genres : [],
          rating: data?.imdb_rating || '',
          facets,
        });
        console.log(`📣 telegram "${name}":`, JSON.stringify(telegram));
      }
      res.json({ success: true, ...out, telegram });
    } catch (e) {
      console.error('❌ push broadcast:', e.message);
      res.status(500).json({ success: false, error: e.message });
    }
  });

  router.post('/api/push/prune-host', async (req, res) => {
    const host = String(req.body?.host || '').trim().toLowerCase();
    const given = String(req.get('x-publish-sig') || '');
    const secret = process.env.SIGNING_SECRET || '';
    if (!pushReady) return res.status(503).json({ success: false, error: 'notifications are not configured' });
    if (!host || !secret) return res.status(400).json({ success: false, error: 'host required' });

    const want = crypto.createHmac('sha256', secret).update(host).digest('hex');
    const a = Buffer.from(given), b = Buffer.from(want);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ success: false, error: 'bad signature' });
    }
    try {
      const { data } = await supabaseAdmin.from('push_subscriptions').select('endpoint').limit(20000);
      const doomed = (data || []).filter((r) => {
        try { return new URL(r.endpoint).hostname.toLowerCase() === host; } catch { return false; }
      }).map((r) => r.endpoint);
      if (doomed.length) await supabaseAdmin.from('push_subscriptions').delete().in('endpoint', doomed);
      console.log(`🧹 pruned ${doomed.length} subscription(s) on ${host}`);
      res.json({ success: true, pruned: doomed.length });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  });

  let channelLink = null;
  router.get('/api/telegram/channel', async (req, res) => {
    if (!telegramReady) return res.json({ enabled: false });
    if (channelLink === null) {
      if (TELEGRAM_CHANNEL.startsWith('@')) {
        channelLink = `https://t.me/${TELEGRAM_CHANNEL.slice(1)}`;
      } else {
        try {
          const chat = await telegramNotifier.tg('getChat', {});
          channelLink = chat?.username ? `https://t.me/${chat.username}` : '';
        } catch (e) {
          console.warn('   telegram getChat failed:', e.message);
          channelLink = '';
        }
      }
    }
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ enabled: !!channelLink, url: channelLink || undefined });
  });

  const INDEXNOW_KEY = process.env.INDEXNOW_KEY || '090e2fa0c278580e7080d0e8f0210344';

  async function submitIndexNow(slugs = []) {
    const clean = [...new Set(slugs.map(String).filter((x) => SLUG_RE.test(x)))].slice(0, 1000);
    if (!clean.length) return { ok: false, skipped: 'no valid slugs' };
    const host = new URL(siteOrigin).host;
    const urlList = clean.map((slug) => `${siteOrigin}/watch/${encodeURIComponent(slug)}`);
    const res = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host, key: INDEXNOW_KEY, keyLocation: `${siteOrigin}/${INDEXNOW_KEY}.txt`, urlList }),
      signal: AbortSignal.timeout(15000),
    });
    return { ok: res.status === 200 || res.status === 202, status: res.status, submitted: urlList.length };
  }

  router.post('/api/index-now', async (req, res) => {
    const raw = req.body?.slugs || req.body?.slug || [];
    const slugs = Array.isArray(raw) ? raw : [raw];
    try {
      const out = await submitIndexNow(slugs);
      if (out.skipped) return res.status(400).json({ success: false, error: out.skipped });
      console.log(`🔔 IndexNow: ${out.submitted} url(s) → ${out.status}`);
      return res.json({ success: out.ok, ...out });
    } catch (e) {
      console.error('❌ IndexNow:', e.message);
      return res.status(502).json({ success: false, error: e.message });
    }
  });

  router.get(`/${INDEXNOW_KEY}.txt`, (req, res) => {
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.send(INDEXNOW_KEY);
  });

  router.get('/robots.txt', (req, res) => {
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.send(`User-agent: *\nAllow: /\n\nSitemap: ${siteOrigin}/sitemap.xml\n`);
  });

  return { router, pushReady, telegramReady, pushToAll };
}
