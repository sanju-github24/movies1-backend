// =====================================================================
// Cricbuzz Live & Recent Matches + Scorecards + Cricinfo XML fallback
// =====================================================================
import express from 'express';

const router = express.Router();

const CRICBUZZ_LIVE_URL = 'https://www.cricbuzz.com/cricket-match/live-scores';
const CRICBUZZ_RECENT_URL = 'https://www.cricbuzz.com/cricket-match/live-scores/recent-matches';
const CRICBUZZ_UPCOMING_URL = 'https://www.cricbuzz.com/cricket-match/live-scores/upcoming-matches';
const CRICINFO_XML_URL = 'https://static.cricinfo.com/rss/livescores.xml';

const CB_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-IN,en;q=0.9',
};

const MATCHES_TTL_LIVE_MS = 20_000;
const SCORECARD_TTL_LIVE_MS = 15_000;
const SCORECARD_TTL_DONE_MS = 120_000;

let _matchesCache = null; // { at, data }
const _scorecardCache = new Map(); // matchId -> { at, ttl, data }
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

const TEAM_ALIASES = {
  sa: 'south africa', rsa: 'south africa',
  wi: 'west indies', windies: 'west indies',
  indw: 'india women', 'india w': 'india women',
  rsaw: 'south africa women', 'south africa w': 'south africa women',
  ausw: 'australia women', 'australia w': 'australia women',
  engw: 'england women', 'england w': 'england women',
  nzw: 'new zealand women', 'new zealand w': 'new zealand women',
  slw: 'sri lanka women', 'sri lanka w': 'sri lanka women',
  uae: 'united arab emirates', usa: 'united states',
  hbh: 'hobart hurricanes', brh: 'brisbane heat',
  sys: 'sydney sixers', mlr: 'melbourne renegades',
  ads: 'adelaide strikers', mls: 'melbourne stars',
  syt: 'sydney thunder', prs: 'perth scorchers',
  csk: 'chennai super kings', mi: 'mumbai indians',
  rcb: 'royal challengers bengaluru', kkr: 'kolkata knight riders',
  srh: 'sunrisers hyderabad', rr: 'rajasthan royals',
  dc: 'delhi capitals', pbks: 'punjab kings',
  gt: 'gujarat titans', lsg: 'lucknow super giants',
};

function normSideText(s) {
  const clean = String(s || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return TEAM_ALIASES[clean] || clean;
}

function teamMatchesText(team, sideStr) {
  if (!team || !sideStr) return false;
  const sideNorm = normSideText(sideStr);
  const nameNorm = normSideText(team.name);
  const shortNorm = normSideText(team.shortName);
  if (!sideNorm) return false;
  if (sideNorm === nameNorm || sideNorm === shortNorm) return true;
  if (nameNorm.length >= 4 && (sideNorm.includes(nameNorm) || nameNorm.includes(sideNorm))) return true;
  const tokens = nameNorm.split(' ').filter((w) => w.length >= 4);
  if (tokens.some((tok) => sideNorm.split(' ').includes(tok))) return true;
  return false;
}

export function matchCricbuzzByTitle(title, matches = []) {
  const raw = String(title || '').trim();
  if (!raw || !Array.isArray(matches) || !matches.length) return null;
  const now = Date.now();
  const proximity = (m) => {
    if (m.isLive) return -1;
    const ts = Number(m.endDate || m.startDate || 0);
    if (ts > 0) return Math.abs(ts - now);
    return m.isFinished ? 1e12 : 2e12;
  };
  const parts = raw.split(/\s+(?:vs\.?|v)\s+/i);
  if (parts.length >= 2) {
    const a = parts[0].replace(/^.*?:\s*/, '').trim();
    const b = parts[1].replace(/\s*[-–|:(].*$/, '').trim();
    const ranked = matches
      .filter((m) => (
        (teamMatchesText(m.team1, a) && teamMatchesText(m.team2, b))
        || (teamMatchesText(m.team1, b) && teamMatchesText(m.team2, a))
      ))
      .sort((x, y) => proximity(x) - proximity(y));
    if (ranked[0]) return ranked[0];
  }
  const low = normSideText(raw);
  const direct = matches.filter((m) => {
    const n1 = normSideText(m.team1?.name);
    const n2 = normSideText(m.team2?.name);
    return n1.length >= 4 && n2.length >= 4 && low.includes(n1) && low.includes(n2);
  }).sort((x, y) => proximity(x) - proximity(y));
  return direct[0] || null;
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

    const [liveHtml, recentHtml, upcomingHtml, xmlText] = await Promise.allSettled([
      fetchText(CRICBUZZ_LIVE_URL),
      fetchText(CRICBUZZ_RECENT_URL),
      fetchText(CRICBUZZ_UPCOMING_URL),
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
    const xmlItems = xmlText.status === 'fulfilled'
      ? parseCricinfoRssXml(xmlText.value)
      : [];

    const byId = new Map();
    for (const m of upcomingItems) byId.set(m.matchId, m);
    for (const m of recentItems) byId.set(m.matchId, m);
    for (const m of liveItems) byId.set(m.matchId, m); // live view takes freshest precedence

    const all = [...byId.values()];
    const live = all.filter((m) => m.isLive);
    const recent = all
      .filter((m) => m.isFinished && !m.isLive)
      .sort((a, b) => (b.endDate || b.startDate || 0) - (a.endDate || a.startDate || 0));
    const upcoming = all.filter((m) => m.isUpcoming && !m.isLive && !m.isFinished);

    const payload = {
      ok: true,
      updatedAt: Date.now(),
      live,
      recent,
      upcoming,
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
    res.status(502).json({ ok: false, live: [], recent: [], upcoming: [], error: err.message });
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

router.get('/scorecard', async (req, res) => {
  try {
    let matchId = String(req.query.matchId || req.query.id || '').trim();
    if (!matchId && req.query.title) {
      const matches = await fetchCricbuzzMatches();
      const hit = matchCricbuzzByTitle(String(req.query.title), [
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
