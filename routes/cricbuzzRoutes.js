// =====================================================================
// Cricbuzz Live & Recent Matches + Scorecards + Cricinfo XML fallback
// =====================================================================
import express from 'express';

const router = express.Router();

const CRICBUZZ_LIVE_URL = 'https://www.cricbuzz.com/cricket-match/live-scores';
const CRICBUZZ_RECENT_URL = 'https://www.cricbuzz.com/cricket-match/live-scores/recent-matches';
const CRICBUZZ_UPCOMING_URL = 'https://www.cricbuzz.com/cricket-match/live-scores/upcoming-matches';
const CRICBUZZ_SCHEDULE_ALL_URL = 'https://www.cricbuzz.com/cricket-schedule/upcoming-series/all';
const CRICBUZZ_SCHEDULE_LEAGUE_URL = 'https://www.cricbuzz.com/cricket-schedule/upcoming-series/league';
const CRICBUZZ_SCHEDULE_INTL_URL = 'https://www.cricbuzz.com/cricket-schedule/upcoming-series/international';
const CRICBUZZ_SCHEDULE_WOMEN_URL = 'https://www.cricbuzz.com/cricket-schedule/upcoming-series/women';
const CRICBUZZ_SERIES_DIR_INTL_URL = 'https://www.cricbuzz.com/cricket-schedule/series/international';
const CRICBUZZ_SERIES_DIR_LEAGUE_URL = 'https://www.cricbuzz.com/cricket-schedule/series/league';
const CRICBUZZ_SERIES_DIR_DOMESTIC_URL = 'https://www.cricbuzz.com/cricket-schedule/series/domestic';
const CRICBUZZ_SERIES_DIR_WOMEN_URL = 'https://www.cricbuzz.com/cricket-schedule/series/women';
const CRICINFO_XML_URL = 'https://static.cricinfo.com/rss/livescores.xml';

const CB_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-IN,en;q=0.9',
};

const MATCHES_TTL_LIVE_MS = 20_000;
const SCORECARD_TTL_LIVE_MS = 15_000;
const SCORECARD_TTL_DONE_MS = 120_000;
const SERIES_TTL_LIVE_MS = 45_000;
const SERIES_TTL_IDLE_MS = 300_000;

let _matchesCache = null; // { at, data }
const _scorecardCache = new Map(); // matchId -> { at, ttl, data }
const _seriesCache = new Map(); // seriesId -> { at, ttl, data }
const _inFlight = new Map();

function withSingleFlight(key, fn) {
  if (_inFlight.has(key)) return _inFlight.get(key);
  const p = Promise.resolve().then(fn).finally(() => _inFlight.delete(key));
  _inFlight.set(key, p);
  return p;
}

export function extractBalancedJson(str, startIdx) {
  if (!str || startIdx < 0 || startIdx >= str.length) return null;
  const openCh = str[startIdx];
  if (openCh !== '{' && openCh !== '[') return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return str.slice(startIdx, i + 1);
    }
  }
  return null;
}

export function extractNextFBlob(html) {
  if (!html) return '';
  const chunks = [];
  for (const m of String(html).matchAll(/self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g)) {
    try {
      chunks.push(JSON.parse(m[1]));
    } catch { /* skip malformed chunk */ }
  }
  return chunks.join('\n');
}

function findJsonAtKey(blob, keyPattern) {
  if (!blob) return null;
  const idx = blob.search(keyPattern);
  if (idx < 0) return null;
  const colonIdx = blob.indexOf(':', idx);
  if (colonIdx < 0) return null;
  let valStart = colonIdx + 1;
  while (valStart < blob.length && /\s/.test(blob[valStart])) valStart += 1;
  const jsonStr = extractBalancedJson(blob, valStart);
  if (!jsonStr) return null;
  try {
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

export function parseCricinfoRssXml(xml) {
  if (!xml) return [];
  const items = [];
  for (const m of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const tag = (name) => {
      const hit = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
      return hit ? hit[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim() : '';
    };
    const title = tag('title');
    const link = tag('link');
    const description = tag('description');
    const matchId = link.match(/\/match\/(\d+)/)?.[1] || '';
    if (title) items.push({ matchId, title, description, link });
  }
  return items;
}

function formatInningsCompact(inn) {
  if (!inn || inn.runs == null) return '';
  const wkts = inn.wickets != null ? `/${inn.wickets}` : '';
  const ov = inn.overs != null ? ` (${inn.overs})` : '';
  return `${inn.runs}${wkts}${ov}`;
}

function buildTeamInningsList(teamScore) {
  if (!teamScore || typeof teamScore !== 'object') return [];
  return Object.entries(teamScore)
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
    .map(([, inn]) => ({
      inningsId: Number(inn?.inningsId) || 1,
      runs: inn?.runs ?? null,
      wickets: inn?.wickets ?? null,
      overs: inn?.overs ?? null,
      isDeclared: !!inn?.isDeclared,
      isFollowOn: !!inn?.isFollowOn,
    }))
    .filter((x) => x.runs != null);
}

function classifyMatchState(stateRaw = '', statusRaw = '') {
  const s = String(stateRaw || '').trim().toLowerCase();
  const st = String(statusRaw || '').trim().toLowerCase();
  if (/complete|abandon|no result|drawn|tied/i.test(s) || /\bwon by\b|match tied|match drawn|no result|abandoned/i.test(st)) {
    return { isLive: false, isFinished: true, isUpcoming: false };
  }
  if (/preview|upcoming|scheduled|toss/i.test(s) && !/\b(?:need|trail|lead|opt to|chose to)\b/i.test(st)) {
    return { isLive: false, isFinished: false, isUpcoming: s === 'preview' || s === 'upcoming' || s === 'scheduled' };
  }
  if (s && s !== 'preview' && s !== 'upcoming') {
    return { isLive: true, isFinished: false, isUpcoming: false };
  }
  return { isLive: false, isFinished: false, isUpcoming: true };
}

export function normalizeCricbuzzMatchesBlob(blob) {
  const arr = findJsonAtKey(blob, /"matches"\s*:\s*\[/);
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const grp of arr) {
    const category = String(grp?.matchType || 'Cricket');
    for (const sm of grp?.seriesMatches || []) {
      const wrap = sm?.seriesAdWrapper || sm;
      const list = Array.isArray(wrap?.matches) ? wrap.matches : [];
      for (const item of list) {
        const info = item?.matchInfo;
        if (!info?.matchId) continue;
        const score = item?.matchScore || {};
        const t1Inn = buildTeamInningsList(score.team1Score);
        const t2Inn = buildTeamInningsList(score.team2Score);
        const t1Text = t1Inn.map(formatInningsCompact).filter(Boolean).join(' & ');
        const t2Text = t2Inn.map(formatInningsCompact).filter(Boolean).join(' & ');
        const flags = classifyMatchState(info.state, info.status);
        const t1Short = info.team1?.teamSName || info.team1?.teamName || '';
        const t2Short = info.team2?.teamSName || info.team2?.teamName || '';
        const scoreSummary = [
          t1Text ? `${t1Short} ${t1Text}` : '',
          t2Text ? `${t2Short} ${t2Text}` : '',
        ].filter(Boolean).join(' · ');

        out.push({
          matchId: String(info.matchId),
          seriesId: info.seriesId ? String(info.seriesId) : '',
          seriesName: String(info.seriesName || wrap?.seriesName || ''),
          category,
          matchDesc: String(info.matchDesc || ''),
          matchFormat: String(info.matchFormat || ''),
          state: String(info.state || ''),
          status: String(info.status || ''),
          ...flags,
          startDate: info.startDate ? Number(info.startDate) : null,
          endDate: info.endDate ? Number(info.endDate) : null,
          venue: {
            ground: String(info.venueInfo?.ground || ''),
            city: String(info.venueInfo?.city || ''),
          },
          team1: {
            id: info.team1?.teamId ? String(info.team1.teamId) : '',
            name: String(info.team1?.teamName || t1Short),
            shortName: String(t1Short),
            imageId: info.team1?.imageId || null,
            innings: t1Inn,
            scoreText: t1Text,
          },
          team2: {
            id: info.team2?.teamId ? String(info.team2.teamId) : '',
            name: String(info.team2?.teamName || t2Short),
            shortName: String(t2Short),
            imageId: info.team2?.imageId || null,
            innings: t2Inn,
            scoreText: t2Text,
          },
          scoreSummary,
          cricbuzzUrl: `https://www.cricbuzz.com/live-cricket-scorecard/${info.matchId}/match`,
        });
      }
    }
  }
  return out;
}

export function normalizeCricbuzzScheduleBlob(blob) {
  const arr = findJsonAtKey(blob, /"matchScheduleMap"\s*:\s*\[/);
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const dayEntry of arr) {
    const day = dayEntry?.scheduleAdWrapper || dayEntry;
    const scheduleDate = String(day?.date || '').trim();
    const groups = Array.isArray(day?.matchScheduleList) ? day.matchScheduleList : [];
    for (const grp of groups) {
      const seriesId = grp?.seriesId ? String(grp.seriesId) : '';
      const seriesName = String(grp?.seriesName || '').trim();
      const category = String(grp?.seriesCategory || 'League').trim() || 'League';
      const matches = Array.isArray(grp?.matchInfo) ? grp.matchInfo : [];
      for (const info of matches) {
        if (!info?.matchId) continue;
        const t1Short = info.team1?.teamSName || info.team1?.teamName || '';
        const t2Short = info.team2?.teamSName || info.team2?.teamName || '';
        out.push({
          matchId: String(info.matchId),
          seriesId: info.seriesId ? String(info.seriesId) : seriesId,
          seriesName,
          category,
          matchDesc: String(info.matchDesc || ''),
          matchFormat: String(info.matchFormat || ''),
          state: 'Preview',
          status: scheduleDate || 'Scheduled',
          scheduleDate,
          isLive: false,
          isFinished: false,
          isUpcoming: true,
          startDate: info.startDate ? Number(info.startDate) : null,
          endDate: info.endDate ? Number(info.endDate) : null,
          venue: {
            ground: String(info.venueInfo?.ground || ''),
            city: String(info.venueInfo?.city || ''),
            country: String(info.venueInfo?.country || ''),
          },
          team1: {
            id: info.team1?.teamId ? String(info.team1.teamId) : '',
            name: String(info.team1?.teamName || t1Short),
            shortName: String(t1Short),
            imageId: info.team1?.imageId || null,
            innings: [],
            scoreText: '',
          },
          team2: {
            id: info.team2?.teamId ? String(info.team2.teamId) : '',
            name: String(info.team2?.teamName || t2Short),
            shortName: String(t2Short),
            imageId: info.team2?.imageId || null,
            innings: [],
            scoreText: '',
          },
          scoreSummary: '',
          cricbuzzUrl: `https://www.cricbuzz.com/live-cricket-scorecard/${info.matchId}/match`,
        });
      }
    }
  }
  return out;
}

function inferSeriesIsTournament(seriesName = '', category = '', matches = []) {
  const s = `${seriesName} ${category}`.toLowerCase();
  if (/\btour of\b/.test(s) && !/\btri[- ]?series\b|\bcup\b|\btournament\b/.test(s)) return false;
  if (/league|domestic|trophy|cup|smash|premier|sa20|ilt20|bbl|wbbl|psl|cpl|bpl|hundred|shield|challenger|qualifier|tri[- ]?series|championship/i.test(s)) {
    return true;
  }
  const distinctTeams = new Set();
  for (const m of matches || []) {
    if (m?.team1?.name) distinctTeams.add(m.team1.name.toLowerCase());
    if (m?.team2?.name) distinctTeams.add(m.team2.name.toLowerCase());
  }
  return distinctTeams.size > 2;
}

function collectFeaturedSeriesTeams(matches = []) {
  const seen = new Map();
  for (const m of matches || []) {
    for (const t of [m?.team1, m?.team2]) {
      if (!t?.name && !t?.shortName) continue;
      const key = String(t.shortName || t.name).toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, {
          id: t.id || '',
          name: t.name || t.shortName,
          shortName: t.shortName || t.name,
          imageId: t.imageId || null,
        });
      }
      if (seen.size >= 4) break;
    }
    if (seen.size >= 4) break;
  }
  return [...seen.values()];
}

export function normalizeCricbuzzSeriesDirectoryBlob(blob, category = 'Cricket') {
  const arr = findJsonAtKey(blob, /"seriesScheduleData"\s*:\s*\[/);
  if (!Array.isArray(arr)) return [];
  const now = Date.now();
  const minEnd = now - 48 * 3600_000;
  const maxStart = now + 180 * 86_400_000;
  const out = [];
  for (const monthGrp of arr) {
    for (const s of Array.isArray(monthGrp?.series) ? monthGrp.series : []) {
      const id = s?.id ? String(s.id) : '';
      const name = String(s?.name || '').trim();
      const startDate = s?.startDt ? Number(s.startDt) : null;
      const endDate = s?.endDt ? Number(s.endDt) : null;
      if (!id || !name) continue;
      if (endDate && endDate < minEnd) continue;
      if (startDate && startDate > maxStart) continue;
      out.push({
        seriesId: id,
        seriesName: name,
        category: String(category || 'Cricket'),
        startDate,
        endDate,
        isTournament: inferSeriesIsTournament(name, category, []),
      });
    }
  }
  return out;
}

export function normalizeCricbuzzSeriesMatchesBlob(blob, fallbackSeriesName = '') {
  const arr = findJsonAtKey(blob, /"matchDetails"\s*:\s*\[/);
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of arr) {
    const mapObj = entry?.matchDetailsMap;
    if (!mapObj || !Array.isArray(mapObj.match)) continue;
    const scheduleDate = String(mapObj.key || '').trim();
    for (const item of mapObj.match) {
      const info = item?.matchInfo;
      if (!info?.matchId) continue;
      const mid = String(info.matchId);
      if (seen.has(mid)) continue;
      seen.add(mid);
      const score = item?.matchScore || {};
      const t1Inn = buildTeamInningsList(score.team1Score);
      const t2Inn = buildTeamInningsList(score.team2Score);
      const t1Text = t1Inn.map(formatInningsCompact).filter(Boolean).join(' & ');
      const t2Text = t2Inn.map(formatInningsCompact).filter(Boolean).join(' & ');
      const flags = classifyMatchState(info.state, info.status);
      const t1Short = info.team1?.teamSName || info.team1?.teamName || '';
      const t2Short = info.team2?.teamSName || info.team2?.teamName || '';
      const scoreSummary = [
        t1Text ? `${t1Short} ${t1Text}` : '',
        t2Text ? `${t2Short} ${t2Text}` : '',
      ].filter(Boolean).join(' · ');

      out.push({
        matchId: mid,
        seriesId: info.seriesId ? String(info.seriesId) : '',
        seriesName: String(info.seriesName || fallbackSeriesName || ''),
        category: String(info.matchFormat || 'Cricket'),
        matchDesc: String(info.matchDesc || ''),
        matchFormat: String(info.matchFormat || ''),
        state: String(info.state || ''),
        status: String(info.status || scheduleDate || ''),
        scheduleDate,
        ...flags,
        startDate: info.startDate ? Number(info.startDate) : null,
        endDate: info.endDate ? Number(info.endDate) : null,
        seriesStartDate: info.seriesStartDt ? Number(info.seriesStartDt) : null,
        seriesEndDate: info.seriesEndDt ? Number(info.seriesEndDt) : null,
        venue: {
          ground: String(info.venueInfo?.ground || ''),
          city: String(info.venueInfo?.city || ''),
          country: String(info.venueInfo?.country || ''),
        },
        team1: {
          id: info.team1?.teamId ? String(info.team1.teamId) : '',
          name: String(info.team1?.teamName || t1Short),
          shortName: String(t1Short),
          imageId: info.team1?.imageId || null,
          innings: t1Inn,
          scoreText: t1Text,
        },
        team2: {
          id: info.team2?.teamId ? String(info.team2.teamId) : '',
          name: String(info.team2?.teamName || t2Short),
          shortName: String(t2Short),
          imageId: info.team2?.imageId || null,
          innings: t2Inn,
          scoreText: t2Text,
        },
        scoreSummary,
        cricbuzzUrl: `https://www.cricbuzz.com/live-cricket-scorecard/${mid}/match`,
      });
    }
  }
  return out;
}

export function normalizeCricbuzzPointsTableBlob(blob) {
  const arr = findJsonAtKey(blob, /"pointsTable"\s*:\s*\[/);
  if (!Array.isArray(arr) || !arr.length) return [];
  return arr
    .map((grp) => {
      const rowsRaw = Array.isArray(grp?.pointsTableInfo) ? grp.pointsTableInfo : [];
      const rows = rowsRaw.map((r, idx) => ({
        rank: idx + 1,
        teamId: r?.teamId ? String(r.teamId) : '',
        teamName: String(r?.teamName || r?.teamFullName || ''),
        teamFullName: String(r?.teamFullName || r?.teamName || ''),
        teamImageId: r?.teamImageId || null,
        played: Number(r?.matchesPlayed ?? 0),
        won: Number(r?.matchesWon ?? 0),
        lost: Number(r?.matchesLost ?? 0),
        tied: Number(r?.matchesTied ?? 0),
        noRes: Number(r?.noRes ?? 0),
        drawn: Number(r?.matchesDrawn ?? 0),
        points: Number(r?.points ?? 0),
        nrr: String(r?.nrr ?? '0.000'),
        form: Array.isArray(r?.form) ? r.form.slice(-5) : [],
        recentMatches: (Array.isArray(r?.teamMatches) ? r.teamMatches : []).slice(-5).map((tm) => ({
          matchId: tm?.matchId ? String(tm.matchId) : '',
          matchName: String(tm?.matchName || ''),
          opponent: String(tm?.opponentSName || tm?.opponent || ''),
          opponentImageId: tm?.opponentImageId || null,
          result: String(tm?.result || ''),
          won: tm?.winner != null && String(tm.winner) === String(r?.teamId),
        })),
      }));
      return {
        groupName: String(grp?.groupName || 'Standings'),
        qualifierCount: Number(grp?.no_of_qual || 0) || 0,
        rows,
      };
    })
    .filter((g) => g.rows.length > 0);
}

export function buildSeriesGroups(allMatches = [], directorySeries = []) {
  const map = new Map();
  const recentCutoff = Date.now() - 48 * 3600_000;
  for (const dir of directorySeries || []) {
    if (!dir?.seriesName) continue;
    const key = dir.seriesId ? `id:${dir.seriesId}` : `name:${dir.seriesName.toLowerCase()}`;
    if (!map.has(key)) {
      map.set(key, {
        seriesId: dir.seriesId || '',
        seriesName: dir.seriesName,
        category: dir.category || 'Cricket',
        startDate: dir.startDate || null,
        endDate: dir.endDate || null,
        liveCount: 0,
        upcomingCount: 0,
        recentCount: 0,
        matches: [],
      });
    }
  }
  for (const m of allMatches) {
    if (!m?.seriesName) continue;
    const key = m.seriesId ? `id:${m.seriesId}` : `name:${m.seriesName.toLowerCase()}`;
    if (!map.has(key)) {
      map.set(key, {
        seriesId: m.seriesId || '',
        seriesName: m.seriesName,
        category: m.category || 'Cricket',
        startDate: m.startDate || null,
        endDate: m.endDate || null,
        liveCount: 0,
        upcomingCount: 0,
        recentCount: 0,
        matches: [],
      });
    }
    const entry = map.get(key);
    if (!entry.category || entry.category === 'Cricket') entry.category = m.category || entry.category;
    if (m.isLive) entry.liveCount += 1;
    else if (m.isFinished) entry.recentCount += 1;
    else entry.upcomingCount += 1;
    if (m.startDate && (!entry.startDate || m.startDate < entry.startDate)) entry.startDate = m.startDate;
    if (m.endDate && (!entry.endDate || m.endDate > entry.endDate)) entry.endDate = m.endDate;
    entry.matches.push(m);
  }

  const now = Date.now();
  return [...map.values()]
    .map((grp) => {
      grp.matches.sort((a, b) => {
        if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
        if (a.isUpcoming !== b.isUpcoming) return a.isUpcoming ? -1 : 1;
        return (a.startDate || a.endDate || 0) - (b.startDate || b.endDate || 0);
      });
      const latestMatchTs = grp.matches.reduce((mx, x) => Math.max(mx, x.endDate || x.startDate || 0), 0);
      const isActiveWindow = (grp.startDate && grp.endDate && grp.startDate <= now + 30 * 86_400_000 && grp.endDate >= recentCutoff)
        || (grp.startDate && grp.startDate >= now && grp.startDate <= now + 90 * 86_400_000);
      return {
        ...grp,
        featuredTeams: collectFeaturedSeriesTeams(grp.matches),
        isTournament: inferSeriesIsTournament(grp.seriesName, grp.category, grp.matches),
        _latestTs: Math.max(latestMatchTs, grp.endDate || grp.startDate || 0),
        _keepDir: isActiveWindow,
      };
    })
    .filter((grp) => grp.liveCount > 0 || grp.upcomingCount > 0 || (grp.matches.length > 0 && grp._latestTs >= recentCutoff) || grp._keepDir)
    .sort((a, b) => {
      if ((b.liveCount > 0) !== (a.liveCount > 0)) return b.liveCount > 0 ? 1 : -1;
      const aHasMatches = a.matches.length > 0 ? 1 : 0;
      const bHasMatches = b.matches.length > 0 ? 1 : 0;
      if (bHasMatches !== aHasMatches) return bHasMatches - aHasMatches;
      if ((b.upcomingCount > 0) !== (a.upcomingCount > 0)) return b.upcomingCount > 0 ? 1 : -1;
      const aNext = a.matches.find((m) => m.isUpcoming)?.startDate || a.startDate || a._latestTs || Number.MAX_SAFE_INTEGER;
      const bNext = b.matches.find((m) => m.isUpcoming)?.startDate || b.startDate || b._latestTs || Number.MAX_SAFE_INTEGER;
      return aNext - bNext;
    })
    .map(({ _latestTs, _keepDir, ...rest }) => rest);
}

const TEAM_ALIASES = {
  ind: 'india', aus: 'australia', eng: 'england', nz: 'new zealand',
  sa: 'south africa', rsa: 'south africa', pak: 'pakistan', sl: 'sri lanka',
  ban: 'bangladesh', afg: 'afghanistan', zim: 'zimbabwe', ire: 'ireland',
  sco: 'scotland', ned: 'netherlands', nep: 'nepal', uae: 'united arab emirates',
  usa: 'united states', oma: 'oman', can: 'canada', nam: 'namibia',
  wi: 'west indies', windies: 'west indies', png: 'papua new guinea',
  indw: 'india women', 'india w': 'india women',
  rsaw: 'south africa women', saw: 'south africa women', 'south africa w': 'south africa women',
  ausw: 'australia women', 'australia w': 'australia women',
  engw: 'england women', 'england w': 'england women',
  nzw: 'new zealand women', 'new zealand w': 'new zealand women',
  slw: 'sri lanka women', 'sri lanka w': 'sri lanka women',
  banw: 'bangladesh women', 'bangladesh w': 'bangladesh women',
  pakw: 'pakistan women', 'pakistan w': 'pakistan women',
  wiw: 'west indies women', 'west indies w': 'west indies women',
  falkw: 'falkland islands women', sthw: 'st helena women',
  // Big Bash League (BBL)
  hbh: 'hobart hurricanes', brh: 'brisbane heat',
  sys: 'sydney sixers', mlr: 'melbourne renegades',
  ads: 'adelaide strikers', mls: 'melbourne stars',
  syt: 'sydney thunder', prs: 'perth scorchers',
  // Super Smash (NZ)
  cen: 'central stags', cenh: 'central hinds',
  cntbry: 'canterbury', cntw: 'canterbury magicians',
  nd: 'northern districts', 'northern brave': 'northern districts',
  akl: 'auckland', 'auckland aces': 'auckland', aklw: 'auckland hearts',
  wel: 'wellington', 'wellington firebirds': 'wellington', welw: 'wellington blaze',
  otg: 'otago', 'otago volts': 'otago', otgw: 'otago sparks',
  // IPL & WPL
  csk: 'chennai super kings', mi: 'mumbai indians', mum: 'mumbai indians',
  rcb: 'royal challengers bengaluru', kkr: 'kolkata knight riders',
  srh: 'sunrisers hyderabad', rr: 'rajasthan royals',
  dc: 'delhi capitals', pbks: 'punjab kings',
  gt: 'gujarat titans', lsg: 'lucknow super giants',
  miw: 'mumbai indians women', mumw: 'mumbai indians women',
  dcw: 'delhi capitals women', rcbw: 'royal challengers bengaluru women',
  ggw: 'gujarat giants', upw: 'up warriorz',
  // SA20, ILT20, PSL
  mict: 'mi cape town', pr: 'paarl royals', jsk: 'joburg super kings',
  dsg: 'durban super giants', sec: 'sunrisers eastern cape', pc: 'pretoria capitals',
  adkr: 'abu dhabi knight riders', dcv: 'desert vipers', dub: 'dubai capitals',
  gug: 'gulf giants', mie: 'mi emirates', sw: 'sharjah warriorz',
  lhq: 'lahore qalandars', krk: 'karachi kings', isd: 'islamabad united',
  psz: 'peshawar zalmi', qtg: 'quetta gladiators', msz: 'multan sultans',
};

const GENERIC_TEAM_STOPWORDS = new Set([
  'cricket', 'club', 'province', 'team', 'united', 'city', 'super', 'kings',
  'royals', 'giants', 'capitals', 'riders', 'warriors', 'warriorz', 'knights',
  'strikers', 'thunder', 'stars', 'heat', 'sixers', 'hurricanes', 'scorchers',
  'renegades', 'smash', 'districts', 'central', 'northern', 'southern', 'eastern',
  'western', 'stags', 'firebirds', 'volts', 'aces', 'brave', 'hearts', 'blaze',
  'sparks', 'hinds', 'magicians', 'indians', 'chargers', 'tigers', 'lions',
  'eagles', 'falcons', 'wolves', 'panthers', 'titans', 'challengers', 'royal',
  'knight', 'sunrisers', 'state', 'xi', 'women', 'woman', 'ladies', 'female',
  'wom', 'men', 'tour', 'of', 'league', 'trophy', 'cup', 'series', 'match',
]);

function normSideText(s) {
  const clean = String(s || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return TEAM_ALIASES[clean] || clean;
}

function stripQualifiers(normStr) {
  return String(normStr || '')
    .replace(/\b(?:women|woman|female|ladies|wom|u19|under 19|u 19|w)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractQualifiers(str = '') {
  const s = String(str || '').toLowerCase();
  const isWomen = /\b(?:women'?s?|woman|female|ladies|wom)\b/i.test(s)
    || /\b(?:ind|rsa|sa|aus|eng|nz|sl|ban|pak|wi|zim|ire|sco|ned|falk|sth|cen|akl|wel|otg|mi|mum|dc|rcb|gg|up)w\b/i.test(s)
    || /\b(?:india|south africa|australia|england|new zealand|sri lanka|bangladesh|pakistan|west indies|hinds|magicians|hearts|blaze|sparks|warriorz)\s+(?:w|women)\b/i.test(s)
    || /\b(?:central hinds|canterbury magicians|auckland hearts|wellington blaze|otago sparks|up warriorz|gujarat giants)\b/i.test(s);
  const isU19 = /\b(?:u-?19s?|under[- ]?19s?)\b/i.test(s);
  const isATeam = /\b(?:india|australia|england|pakistan|south africa|new zealand|sri lanka|bangladesh|afghanistan|zimbabwe|west indies|ireland|shaheens|lions)\s+a\b/i.test(s);
  return { isWomen, isU19, isATeam };
}

function hasWholePhrase(haystack, needle) {
  if (!haystack || !needle) return false;
  const h = ` ${haystack} `;
  const n = ` ${needle} `;
  return h.includes(n);
}

function extractFormatKeyword(str = '') {
  const s = String(str || '').toLowerCase();
  if (/\b(?:test|tests)\b/.test(s)) return 'TEST';
  if (/\b(?:odi|odis|one day|list a)\b/.test(s)) return 'ODI';
  if (/\b(?:t20i?|t-?20|twenty20)\b/.test(s)) return 'T20';
  return '';
}

function extractMatchOrdinal(str = '') {
  const s = String(str || '').toLowerCase();
  const num = s.match(/\b(\d+)(?:st|nd|rd|th)\s*(?:match|t20i?|odi|test|game)?\b/);
  if (num) return num[1];
  if (/\bfinal\b/.test(s) && !/\bsemi\b/.test(s)) return 'final';
  if (/\bsemi[- ]?final\b/.test(s)) return 'semifinal';
  if (/\beliminator\b/.test(s)) return 'eliminator';
  if (/\bqualifier\b/.test(s)) return 'qualifier';
  return '';
}

function teamMatchesText(team, sideStr) {
  if (!team || !sideStr) return false;
  const sideNorm = normSideText(sideStr);
  const nameNorm = normSideText(team.name);
  const shortNorm = normSideText(team.shortName);
  if (!sideNorm || !nameNorm) return false;

  if (sideNorm === nameNorm || (shortNorm && sideNorm === shortNorm)) return true;

  const sideCore = stripQualifiers(sideNorm);
  const nameCore = stripQualifiers(nameNorm);
  const shortCore = stripQualifiers(shortNorm);
  if (!sideCore || !nameCore) return false;

  if (sideCore === nameCore || (shortCore && sideCore === shortCore)) return true;
  if (nameCore.length >= 4 && !GENERIC_TEAM_STOPWORDS.has(nameCore) && hasWholePhrase(sideCore, nameCore)) return true;
  if (sideCore.length >= 4 && !GENERIC_TEAM_STOPWORDS.has(sideCore) && hasWholePhrase(nameCore, sideCore)) return true;

  // Multi-word partial match: require distinctive (non-stopword) token match AND zero conflicting city/region nouns
  const sideTokens = sideCore.split(' ').filter((w) => w.length >= 3 && !GENERIC_TEAM_STOPWORDS.has(w));
  const nameTokens = nameCore.split(' ').filter((w) => w.length >= 3 && !GENERIC_TEAM_STOPWORDS.has(w));
  if (!sideTokens.length || !nameTokens.length) return false;
  const shared = sideTokens.filter((t) => nameTokens.includes(t));
  if (!shared.length) return false;
  const shorter = sideTokens.length <= nameTokens.length ? sideTokens : nameTokens;
  return shared.length === shorter.length;
}

export function matchCricbuzzByTitle(titleOrItem, matches = []) {
  const input = typeof titleOrItem === 'string'
    ? { title: titleOrItem }
    : (titleOrItem && typeof titleOrItem === 'object' ? titleOrItem : {});
  const raw = String(input.title || input.name || '').trim();
  const teamA = String(input.teamA || '').trim();
  const teamB = String(input.teamB || '').trim();
  const eventStr = String(input.event || input.seriesName || input.category || '').trim();
  const startMs = Number(input.startMs || 0) || 0;
  if ((!raw && (!teamA || !teamB)) || !Array.isArray(matches) || !matches.length) return null;

  const fullContext = `${raw} ${eventStr} ${teamA} ${teamB}`.trim();
  const queryQual = extractQualifiers(fullContext);
  const queryFormat = extractFormatKeyword(fullContext);
  const queryOrd = extractMatchOrdinal(fullContext);
  const eventNorm = normSideText(eventStr);
  const eventTokens = eventNorm.split(' ').filter((w) => w.length >= 4 && !GENERIC_TEAM_STOPWORDS.has(w) && !/^\d+$/.test(w));

  let sideA = teamA;
  let sideB = teamB;
  if (!sideA || !sideB) {
    const parts = raw.split(/\s+(?:vs\.?|v)\s+/i);
    if (parts.length >= 2) {
      sideA = parts[0].replace(/^.*?:\s*/, '').trim();
      sideB = parts[1].replace(/\s*[-–|:(].*$/, '').trim();
    }
  }

  const refTime = startMs || Date.now();
  const scored = [];
  for (const m of matches) {
    const mQual = extractQualifiers(`${m.seriesName || ''} ${m.team1?.name || ''} ${m.team1?.shortName || ''} ${m.team2?.name || ''} ${m.team2?.shortName || ''}`);
    if (queryQual.isWomen !== mQual.isWomen) continue;
    if (queryQual.isU19 !== mQual.isU19) continue;
    if (queryQual.isATeam !== mQual.isATeam) continue;

    let teamMatched = false;
    if (sideA && sideB) {
      teamMatched = (teamMatchesText(m.team1, sideA) && teamMatchesText(m.team2, sideB))
        || (teamMatchesText(m.team1, sideB) && teamMatchesText(m.team2, sideA));
    }
    if (!teamMatched && raw) {
      const lowCore = stripQualifiers(normSideText(raw));
      const n1 = stripQualifiers(normSideText(m.team1?.name));
      const n2 = stripQualifiers(normSideText(m.team2?.name));
      if (n1.length >= 4 && n2.length >= 4 && !GENERIC_TEAM_STOPWORDS.has(n1) && !GENERIC_TEAM_STOPWORDS.has(n2)) {
        teamMatched = hasWholePhrase(lowCore, n1) && hasWholePhrase(lowCore, n2);
      }
    }
    if (!teamMatched) continue;

    const mFormat = extractFormatKeyword(`${m.matchFormat || ''} ${m.matchDesc || ''}`);
    if (queryFormat && mFormat && queryFormat !== mFormat) continue;

    let score = 100;
    const mOrd = extractMatchOrdinal(`${m.matchDesc || ''} ${m.status || ''}`);
    if (queryOrd && mOrd) {
      if (queryOrd === mOrd) score += 60;
      else score -= 80;
    }

    if (eventTokens.length && m.seriesName) {
      const sNorm = normSideText(m.seriesName);
      const hits = eventTokens.filter((t) => hasWholePhrase(sNorm, t)).length;
      if (hits > 0) score += hits * 35;
      else score -= 15;
    }

    if (m.isLive) score += 25;
    else if (m.isFinished) score += 5;

    const ts = Number(m.startDate || m.endDate || 0);
    const diffHours = ts > 0 ? Math.abs(ts - refTime) / 3600_000 : 168;
    score -= Math.min(diffHours, 240) * 0.2;

    scored.push({ m, score, diffHours });
  }

  scored.sort((a, b) => b.score - a.score || a.diffHours - b.diffHours);
  return scored[0] && scored[0].score > 20 ? scored[0].m : null;
}

async function fetchText(url, timeoutMs = 9000) {
  const res = await fetch(url, {
    headers: CB_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

export async function fetchCricbuzzMatches({ force = false } = {}) {
  const now = Date.now();
  if (!force && _matchesCache && now - _matchesCache.at < MATCHES_TTL_LIVE_MS) {
    return _matchesCache.data;
  }

  return withSingleFlight('cricbuzz:matches', async () => {
    if (!force && _matchesCache && Date.now() - _matchesCache.at < MATCHES_TTL_LIVE_MS) {
      return _matchesCache.data;
    }

    const [
      liveHtml,
      recentHtml,
      upcomingHtml,
      schedLeagueHtml,
      schedIntlHtml,
      schedWomenHtml,
      schedAllHtml,
      dirIntlHtml,
      dirLeagueHtml,
      dirDomesticHtml,
      dirWomenHtml,
      xmlText,
    ] = await Promise.allSettled([
      fetchText(CRICBUZZ_LIVE_URL),
      fetchText(CRICBUZZ_RECENT_URL),
      fetchText(CRICBUZZ_UPCOMING_URL),
      fetchText(CRICBUZZ_SCHEDULE_LEAGUE_URL),
      fetchText(CRICBUZZ_SCHEDULE_INTL_URL),
      fetchText(CRICBUZZ_SCHEDULE_WOMEN_URL),
      fetchText(CRICBUZZ_SCHEDULE_ALL_URL),
      fetchText(CRICBUZZ_SERIES_DIR_INTL_URL),
      fetchText(CRICBUZZ_SERIES_DIR_LEAGUE_URL),
      fetchText(CRICBUZZ_SERIES_DIR_DOMESTIC_URL),
      fetchText(CRICBUZZ_SERIES_DIR_WOMEN_URL),
      fetchText(CRICINFO_XML_URL, 6000),
    ]);

    const liveItems = liveHtml.status === 'fulfilled'
      ? normalizeCricbuzzMatchesBlob(extractNextFBlob(liveHtml.value))
      : [];
    const recentItems = recentHtml.status === 'fulfilled'
      ? normalizeCricbuzzMatchesBlob(extractNextFBlob(recentHtml.value))
      : [];
    const upcomingItems = upcomingHtml.status === 'fulfilled'
      ? normalizeCricbuzzMatchesBlob(extractNextFBlob(upcomingHtml.value))
      : [];
    const scheduleItems = [schedAllHtml, schedLeagueHtml, schedIntlHtml, schedWomenHtml]
      .flatMap((res) => (res.status === 'fulfilled' ? normalizeCricbuzzScheduleBlob(extractNextFBlob(res.value)) : []));
    const directorySeries = [
      [dirIntlHtml, 'International'],
      [dirLeagueHtml, 'League'],
      [dirDomesticHtml, 'Domestic'],
      [dirWomenHtml, 'Women'],
    ].flatMap(([res, cat]) => (res.status === 'fulfilled' ? normalizeCricbuzzSeriesDirectoryBlob(extractNextFBlob(res.value), cat) : []));
    const xmlItems = xmlText.status === 'fulfilled'
      ? parseCricinfoRssXml(xmlText.value)
      : [];

    const byId = new Map();
    const mergeItem = (m) => {
      const prev = byId.get(m.matchId);
      if (!prev) {
        byId.set(m.matchId, m);
        return;
      }
      byId.set(m.matchId, {
        ...m,
        seriesId: m.seriesId || prev.seriesId || '',
        seriesName: m.seriesName || prev.seriesName || '',
        category: (m.category && m.category !== 'Cricket') ? m.category : (prev.category || m.category || 'Cricket'),
        scheduleDate: m.scheduleDate || prev.scheduleDate || '',
        startDate: m.startDate || prev.startDate || null,
        endDate: m.endDate || prev.endDate || null,
        team1: { ...prev.team1, ...m.team1, imageId: m.team1?.imageId || prev.team1?.imageId || null },
        team2: { ...prev.team2, ...m.team2, imageId: m.team2?.imageId || prev.team2?.imageId || null },
      });
    };
    for (const m of scheduleItems) mergeItem(m);
    for (const m of upcomingItems) mergeItem(m);
    for (const m of recentItems) mergeItem(m);
    for (const m of liveItems) mergeItem(m); // live view takes freshest precedence

    const all = [...byId.values()];
    const live = all.filter((m) => m.isLive);
    const recent = all
      .filter((m) => m.isFinished && !m.isLive)
      .sort((a, b) => (b.endDate || b.startDate || 0) - (a.endDate || a.startDate || 0));
    const upcoming = all
      .filter((m) => m.isUpcoming && !m.isLive && !m.isFinished)
      .sort((a, b) => (a.startDate || a.endDate || 0) - (b.startDate || b.endDate || 0));
    const series = buildSeriesGroups(all, directorySeries);

    const payload = {
      ok: true,
      updatedAt: Date.now(),
      live,
      recent,
      upcoming,
      series,
      xmlFeed: xmlItems,
    };

    if (all.length || xmlItems.length || !_matchesCache) {
      _matchesCache = { at: Date.now(), data: payload };
      return payload;
    }
    return _matchesCache.data;
  });
}

function sortNumericRecord(obj, prefix) {
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj)
    .sort(([a], [b]) => {
      const na = Number(a.replace(prefix, '')) || 0;
      const nb = Number(b.replace(prefix, '')) || 0;
      return na - nb || a.localeCompare(b);
    })
    .map(([, val]) => val);
}

export function normalizeCricbuzzScorecard(scoreBlob, miniBlob, matchId) {
  const scArr = findJsonAtKey(scoreBlob, /"scoreCard"\s*:\s*\[/);
  const matchHeader = findJsonAtKey(scoreBlob, /"matchHeader"\s*:\s*\{/)
    || findJsonAtKey(miniBlob, /"matchHeader"\s*:\s*\{/)
    || {};
  const miniscore = findJsonAtKey(miniBlob, /"miniscore"\s*:\s*\{/);
  const matchInfo = findJsonAtKey(scoreBlob, /"matchInfo"\s*:\s*\{/)
    || findJsonAtKey(miniBlob, /"matchInfo"\s*:\s*\{/)
    || {};

  if (!Array.isArray(scArr) && !miniscore && !matchHeader?.matchId) {
    return null;
  }

  const innings = (Array.isArray(scArr) ? scArr : []).map((inn, idx) => {
    const rawBats = sortNumericRecord(inn?.batTeamDetails?.batsmenData, 'bat_');
    const batted = [];
    const didNotBat = [];
    for (const b of rawBats) {
      const balls = Number(b?.balls || 0);
      const runs = Number(b?.runs || 0);
      const outDesc = String(b?.outDesc || '').trim();
      const row = {
        id: b?.batId ? String(b.batId) : '',
        name: String(b?.batName || b?.batShortName || ''),
        shortName: String(b?.batShortName || b?.batName || ''),
        isCaptain: !!b?.isCaptain,
        isKeeper: !!b?.isKeeper,
        runs,
        balls,
        fours: Number(b?.fours || 0),
        sixes: Number(b?.sixes || 0),
        strikeRate: b?.strikeRate != null ? String(b.strikeRate) : '0.0',
        outDesc: outDesc || 'not out',
        isNotOut: !outDesc || /^not out$/i.test(outDesc),
      };
      if (balls > 0 || runs > 0 || outDesc) batted.push(row);
      else didNotBat.push({ id: row.id, name: row.name, isCaptain: row.isCaptain, isKeeper: row.isKeeper });
    }

    const bowlers = sortNumericRecord(inn?.bowlTeamDetails?.bowlersData, 'bowl_')
      .filter((b) => b && (Number(b.overs || 0) > 0 || Number(b.balls || 0) > 0))
      .map((b) => ({
        id: b.bowlerId ? String(b.bowlerId) : '',
        name: String(b.bowlName || b.bowlShortName || ''),
        shortName: String(b.bowlShortName || b.bowlName || ''),
        overs: b.overs ?? 0,
        maidens: Number(b.maidens || 0),
        runs: Number(b.runs || 0),
        wickets: Number(b.wickets || 0),
        economy: b.economy != null ? String(b.economy) : '0.00',
        wides: Number(b.wides || 0),
        noBalls: Number(b.no_balls || 0),
      }));

    const wicketsData = sortNumericRecord(inn?.wicketsData, 'wkt_').map((w) => ({
      batId: w.batId ? String(w.batId) : '',
      batName: String(w.batName || ''),
      wktNbr: Number(w.wktNbr || 0),
      wktOver: w.wktOver ?? '',
      wktRuns: Number(w.wktRuns || 0),
    }));

    const ex = inn?.extrasData || {};
    const sd = inn?.scoreDetails || {};
    return {
      inningsId: Number(inn?.inningsId) || idx + 1,
      batTeamId: inn?.batTeamDetails?.batTeamId ? String(inn.batTeamDetails.batTeamId) : '',
      batTeamName: String(inn?.batTeamDetails?.batTeamName || ''),
      batTeamShortName: String(inn?.batTeamDetails?.batTeamShortName || ''),
      bowlTeamName: String(inn?.bowlTeamDetails?.bowlTeamName || ''),
      bowlTeamShortName: String(inn?.bowlTeamDetails?.bowlTeamShortName || ''),
      runs: sd.runs ?? 0,
      wickets: sd.wickets ?? 0,
      overs: sd.overs ?? 0,
      runRate: sd.runRate ?? 0,
      isDeclared: !!(sd.declared || sd.isDeclared),
      extras: {
        total: Number(ex.total || 0),
        byes: Number(ex.byes || 0),
        legByes: Number(ex.legByes || 0),
        wides: Number(ex.wides || 0),
        noBalls: Number(ex.noBalls || 0),
        penalty: Number(ex.penalty || 0),
      },
      batsmen: batted,
      didNotBat,
      bowlers,
      wicketsData,
    };
  });

  const t1Raw = matchInfo.team1 || matchHeader.team1 || {};
  const t2Raw = matchInfo.team2 || matchHeader.team2 || {};
  const t1Id = String(t1Raw.teamId || t1Raw.id || innings[0]?.batTeamId || '');
  const t2Id = String(t2Raw.teamId || t2Raw.id || innings[1]?.batTeamId || '');
  const t1Inn = innings.filter((i) => !t1Id || i.batTeamId === t1Id);
  const t2Inn = innings.filter((i) => t2Id && i.batTeamId === t2Id);

  const stateRaw = matchHeader.state || matchInfo.state || '';
  const statusRaw = miniscore?.status || matchHeader.status || matchInfo.status || '';
  const flags = classifyMatchState(stateRaw, statusRaw);
  const potmRaw = Array.isArray(matchHeader.playersOfTheMatch) ? matchHeader.playersOfTheMatch[0] : null;
  const tossRaw = matchHeader.tossResults || {};
  const tossText = tossRaw.tossWinnerName
    ? `${tossRaw.tossWinnerName} chose to ${String(tossRaw.decision || '').toLowerCase()}`
    : '';

  return {
    ok: true,
    available: true,
    matchId: String(matchId),
    updatedAt: Date.now(),
    ...flags,
    state: String(stateRaw),
    header: {
      matchDesc: String(matchHeader.matchDescription || matchInfo.matchDesc || ''),
      matchFormat: String(matchHeader.matchFormat || matchInfo.matchFormat || ''),
      seriesName: String(matchHeader.seriesName || matchInfo.seriesName || ''),
      venue: String(matchInfo.venueInfo?.ground || matchHeader.venue?.name || ''),
      city: String(matchInfo.venueInfo?.city || matchHeader.venue?.city || ''),
      status: String(statusRaw),
      toss: tossText,
      result: matchHeader.result?.winningTeam ? String(statusRaw || `${matchHeader.result.winningTeam} won`) : (flags.isFinished ? String(statusRaw) : ''),
      potm: potmRaw ? { id: String(potmRaw.id || ''), name: String(potmRaw.fullName || potmRaw.name || '') } : null,
    },
    team1: {
      id: t1Id,
      name: String(t1Raw.teamName || t1Raw.name || innings[0]?.batTeamName || 'Team A'),
      shortName: String(t1Raw.teamSName || t1Raw.shortName || innings[0]?.batTeamShortName || ''),
      scoreText: t1Inn.map((i) => `${i.runs}/${i.wickets} (${i.overs})`).join(' & '),
    },
    team2: {
      id: t2Id,
      name: String(t2Raw.teamName || t2Raw.name || innings[1]?.batTeamName || 'Team B'),
      shortName: String(t2Raw.teamSName || t2Raw.shortName || innings[1]?.batTeamShortName || ''),
      scoreText: t2Inn.map((i) => `${i.runs}/${i.wickets} (${i.overs})`).join(' & '),
    },
    miniscore: miniscore ? {
      inningsId: Number(miniscore.inningsId) || innings.length || 1,
      batTeamId: miniscore.batTeam?.teamId ? String(miniscore.batTeam.teamId) : '',
      runs: miniscore.batTeam?.teamScore ?? null,
      wickets: miniscore.batTeam?.teamWkts ?? null,
      overs: miniscore.overs ?? miniscore.batTeamScoreObj?.teamInningsArray?.[0]?.overs ?? null,
      crr: miniscore.currentRunRate ?? null,
      rrr: miniscore.requiredRunRate ?? null,
      target: miniscore.target ?? null,
      remRunsToWin: miniscore.remRunsToWin ?? null,
      recentOvsStats: String(miniscore.recentOvsStats || ''),
      lastWicket: String(miniscore.lastWicket || ''),
      partnership: miniscore.partnerShip || null,
      striker: miniscore.batsmanStriker?.name ? {
        id: String(miniscore.batsmanStriker.id || ''),
        name: String(miniscore.batsmanStriker.name || ''),
        runs: Number(miniscore.batsmanStriker.runs || 0),
        balls: Number(miniscore.batsmanStriker.balls || 0),
        fours: Number(miniscore.batsmanStriker.fours || 0),
        sixes: Number(miniscore.batsmanStriker.sixes || 0),
        sr: String(miniscore.batsmanStriker.strikeRate || '0.0'),
      } : null,
      nonStriker: miniscore.batsmanNonStriker?.name ? {
        id: String(miniscore.batsmanNonStriker.id || ''),
        name: String(miniscore.batsmanNonStriker.name || ''),
        runs: Number(miniscore.batsmanNonStriker.runs || 0),
        balls: Number(miniscore.batsmanNonStriker.balls || 0),
        fours: Number(miniscore.batsmanNonStriker.fours || 0),
        sixes: Number(miniscore.batsmanNonStriker.sixes || 0),
        sr: String(miniscore.batsmanNonStriker.strikeRate || '0.0'),
      } : null,
      bowler: miniscore.bowlerStriker?.name ? {
        id: String(miniscore.bowlerStriker.id || ''),
        name: String(miniscore.bowlerStriker.name || ''),
        overs: miniscore.bowlerStriker.overs ?? 0,
        maidens: Number(miniscore.bowlerStriker.maidens || 0),
        runs: Number(miniscore.bowlerStriker.runs || 0),
        wickets: Number(miniscore.bowlerStriker.wickets || 0),
        economy: String(miniscore.bowlerStriker.economy || '0.00'),
      } : null,
    } : null,
    innings,
  };
}

export async function fetchCricbuzzScorecard(matchId) {
  const id = String(matchId || '').trim();
  if (!/^\d{3,10}$/.test(id)) return null;
  const cached = _scorecardCache.get(id);
  if (cached && Date.now() - cached.at < cached.ttl) return cached.data;

  return withSingleFlight(`cricbuzz:sc:${id}`, async () => {
    const again = _scorecardCache.get(id);
    if (again && Date.now() - again.at < again.ttl) return again.data;

    const [scRes, miniRes] = await Promise.allSettled([
      fetchText(`https://www.cricbuzz.com/live-cricket-scorecard/${id}/match`, 10_000),
      fetchText(`https://www.cricbuzz.com/live-cricket-scores/${id}/match`, 10_000),
    ]);
    const scBlob = scRes.status === 'fulfilled' ? extractNextFBlob(scRes.value) : '';
    const miniBlob = miniRes.status === 'fulfilled' ? extractNextFBlob(miniRes.value) : '';
    const data = normalizeCricbuzzScorecard(scBlob, miniBlob, id);
    if (!data) return cached?.data || null;

    const ttl = data.isFinished ? SCORECARD_TTL_DONE_MS : SCORECARD_TTL_LIVE_MS;
    _scorecardCache.set(id, { at: Date.now(), ttl, data });
    if (_scorecardCache.size > 150) {
      const oldest = _scorecardCache.keys().next().value;
      if (oldest) _scorecardCache.delete(oldest);
    }
    return data;
  });
}

// ── HTTP Routes ──────────────────────────────────────────────────────────────

router.get('/matches', async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const data = await fetchCricbuzzMatches({ force });
    res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
    res.json(data);
  } catch (err) {
    console.warn('[cricbuzz] /matches error:', err.message);
    res.status(502).json({ ok: false, live: [], recent: [], upcoming: [], series: [], error: err.message });
  }
});

router.get('/xml-live', async (_req, res) => {
  try {
    const xml = await fetchText(CRICINFO_XML_URL, 7000);
    const items = parseCricinfoRssXml(xml);
    res.set('Cache-Control', 'public, max-age=20');
    res.json({ ok: true, count: items.length, items });
  } catch (err) {
    res.status(502).json({ ok: false, count: 0, items: [], error: err.message });
  }
});

export async function fetchCricbuzzSeriesDetails(seriesId, { force = false } = {}) {
  const id = String(seriesId || '').trim();
  if (!/^\d{3,10}$/.test(id)) return null;
  const cached = _seriesCache.get(id);
  if (!force && cached && Date.now() - cached.at < cached.ttl) return cached.data;

  return withSingleFlight(`cricbuzz:series:${id}`, async () => {
    const again = _seriesCache.get(id);
    if (!force && again && Date.now() - again.at < again.ttl) return again.data;

    const [matchesRes, ptRes] = await Promise.allSettled([
      fetchText(`https://www.cricbuzz.com/cricket-series/${id}/series/matches`, 10_000),
      fetchText(`https://www.cricbuzz.com/cricket-series/${id}/series/points-table`, 10_000),
    ]);

    const matchesBlob = matchesRes.status === 'fulfilled' ? extractNextFBlob(matchesRes.value) : '';
    const ptBlob = ptRes.status === 'fulfilled' ? extractNextFBlob(ptRes.value) : '';

    const rawMatches = normalizeCricbuzzSeriesMatchesBlob(matchesBlob);
    const pointsTable = normalizeCricbuzzPointsTableBlob(ptBlob);

    // Enrich with freshest live scores if matches fetch is already cached/available
    const liveSummary = _matchesCache?.data || null;
    const liveById = new Map([
      ...(liveSummary?.live || []),
      ...(liveSummary?.recent || []),
    ].map((x) => [x.matchId, x]));

    const mergedMatches = rawMatches.map((m) => {
      const fresh = liveById.get(m.matchId);
      if (!fresh) return m;
      return {
        ...m,
        ...fresh,
        scheduleDate: m.scheduleDate || fresh.scheduleDate || '',
      };
    });

    const live = mergedMatches.filter((m) => m.isLive);
    const upcoming = mergedMatches
      .filter((m) => m.isUpcoming && !m.isLive && !m.isFinished)
      .sort((a, b) => (a.startDate || a.endDate || 0) - (b.startDate || b.endDate || 0));
    const recent = mergedMatches
      .filter((m) => m.isFinished && !m.isLive)
      .sort((a, b) => (b.endDate || b.startDate || 0) - (a.endDate || a.startDate || 0));

    const first = mergedMatches[0] || {};
    const seriesName = first.seriesName || '';
    const data = {
      ok: true,
      available: mergedMatches.length > 0 || pointsTable.length > 0,
      seriesId: id,
      seriesName,
      updatedAt: Date.now(),
      startDate: first.seriesStartDate || first.startDate || null,
      endDate: first.seriesEndDate || first.endDate || null,
      isTournament: pointsTable.length > 0 || inferSeriesIsTournament(seriesName, '', mergedMatches),
      featuredTeams: collectFeaturedSeriesTeams(mergedMatches),
      live,
      upcoming,
      recent,
      matches: [...live, ...upcoming, ...recent],
      pointsTable,
    };

    const ttl = live.length > 0 ? SERIES_TTL_LIVE_MS : SERIES_TTL_IDLE_MS;
    if (data.available || !cached) {
      _seriesCache.set(id, { at: Date.now(), ttl, data });
      if (_seriesCache.size > 100) {
        const oldest = _seriesCache.keys().next().value;
        if (oldest) _seriesCache.delete(oldest);
      }
      return data;
    }
    return cached.data;
  });
}

router.get('/series/:seriesId', async (req, res) => {
  try {
    const data = await fetchCricbuzzSeriesDetails(req.params.seriesId, { force: req.query.refresh === '1' });
    if (!data) return res.status(400).json({ ok: false, available: false, error: 'Invalid seriesId' });
    res.set('Cache-Control', data.live?.length > 0 ? 'public, max-age=30' : 'public, max-age=180');
    res.json(data);
  } catch (err) {
    console.warn('[cricbuzz] /series error:', err.message);
    res.status(502).json({ ok: false, available: false, error: err.message });
  }
});

router.get('/scorecard', async (req, res) => {
  try {
    let matchId = String(req.query.matchId || req.query.id || '').trim();
    if (!matchId && req.query.title) {
      const matches = await fetchCricbuzzMatches();
      const hit = matchCricbuzzByTitle({
        title: String(req.query.title || ''),
        event: String(req.query.event || ''),
        teamA: String(req.query.teamA || ''),
        teamB: String(req.query.teamB || ''),
      }, [
        ...(matches.live || []),
        ...(matches.recent || []),
        ...(matches.upcoming || []),
      ]);
      if (hit) matchId = hit.matchId;
    }
    if (!matchId) {
      return res.json({ ok: true, available: false });
    }
    const sc = await fetchCricbuzzScorecard(matchId);
    if (!sc) return res.json({ ok: true, available: false, matchId });
    res.set('Cache-Control', sc.isFinished ? 'public, max-age=120' : 'public, max-age=15');
    res.json(sc);
  } catch (err) {
    console.warn('[cricbuzz] /scorecard error:', err.message);
    res.status(502).json({ ok: false, available: false, error: err.message });
  }
});

export default router;
