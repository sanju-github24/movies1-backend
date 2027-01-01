// =====================================================================
// ESPN NBA Live & Full-Time Matches + Box Scores & Standings
// =====================================================================
import express from 'express';

const router = express.Router();

const ESPN_NBA_SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard';
const ESPN_NBA_SUMMARY = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary';
const ESPN_NBA_STANDINGS = 'https://site.api.espn.com/apis/v2/sports/basketball/nba/standings';

const ESPN_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

const MATCHES_TTL_MS = 20_000;
const SCORECARD_TTL_LIVE_MS = 15_000;
const SCORECARD_TTL_DONE_MS = 120_000;

let _matchesCache = null;
const _summaryCache = new Map();
const _inFlight = new Map();

function withSingleFlight(key, fn) {
  if (_inFlight.has(key)) return _inFlight.get(key);
  const p = Promise.resolve().then(fn).finally(() => _inFlight.delete(key));
  _inFlight.set(key, p);
  return p;
}

function formatYmdUtc(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10).replace(/-/g, '');
}

function periodLabel(period = 0) {
  const p = Number(period || 0);
  if (p <= 0) return '';
  if (p <= 4) return `Q${p}`;
  return p === 5 ? 'OT' : `${p - 4}OT`;
}

export function classifyNbaStatus(statusObj = {}) {
  const state = String(statusObj?.type?.state || '').toLowerCase();
  const detail = String(statusObj?.type?.detail || '');
  const shortDetail = String(statusObj?.type?.shortDetail || '');
  const description = String(statusObj?.type?.description || '');
  const rawName = String(statusObj?.type?.name || '');
  const isPostponed = /postpon|cancel|abandon|suspend/i.test(`${rawName} ${shortDetail} ${description}`);
  const completed = !isPostponed && (!!statusObj?.type?.completed || state === 'post');
  const isLive = !isPostponed && state === 'in' && !completed;
  const isFinished = !isPostponed && (completed || state === 'post');
  const isUpcoming = !isPostponed && !isLive && !isFinished;
  const period = Number(statusObj?.period || 0) || 0;
  return {
    state: isPostponed ? 'postponed' : isFinished ? 'post' : isLive ? 'in' : 'pre',
    completed: isFinished,
    isLive,
    isFinished,
    isUpcoming,
    isPostponed,
    displayClock: String(statusObj?.displayClock || shortDetail || ''),
    detail,
    shortDetail,
    description,
    period,
    periodLabel: periodLabel(period),
  };
}

function shapeNbaTeam(c = {}, includeLinescores = true) {
  const lines = includeLinescores && Array.isArray(c?.linescores)
    ? c.linescores.map((q, idx) => ({
      period: idx + 1,
      label: idx < 4 ? `Q${idx + 1}` : (idx === 4 ? 'OT' : `${idx - 3}OT`),
      value: String(q?.displayValue ?? q?.value ?? '0'),
    }))
    : [];
  return {
    id: c?.id ? String(c.id) : String(c?.team?.id || ''),
    name: String(c?.team?.displayName || c?.team?.name || 'TBA'),
    shortName: String(c?.team?.shortDisplayName || c?.team?.displayName || c?.team?.name || ''),
    abbreviation: String(c?.team?.abbreviation || '').toUpperCase(),
    logo: c?.team?.logos?.[0]?.href || c?.team?.logo || null,
    color: c?.team?.color ? `#${String(c.team.color).replace(/^#/, '')}` : '',
    score: c?.score != null && c.score !== '' ? String(c.score) : null,
    winner: !!c?.winner,
    record: c?.records?.[0]?.summary || c?.record?.[0]?.summary || '',
    linescores: lines,
  };
}

function pickNbaCompetitors(comp = {}) {
  const list = Array.isArray(comp?.competitors) ? comp.competitors : [];
  const homeRaw = list.find((c) => c?.homeAway === 'home') || list[0] || {};
  const awayRaw = list.find((c) => c?.homeAway === 'away') || list[1] || {};
  return { home: shapeNbaTeam(homeRaw), away: shapeNbaTeam(awayRaw) };
}

export function normalizeNbaEvent(ev) {
  if (!ev?.id) return null;
  const comp = ev.competitions?.[0] || {};
  const statusObj = ev.status || comp.status || {};
  const status = classifyNbaStatus(statusObj);
  const { home, away } = pickNbaCompetitors(comp);
  const venueObj = comp.venue || ev.venue || {};
  const showScore = (home.score != null && away.score != null && !status.isUpcoming);
  const scoreSummary = showScore
    ? `${away.abbreviation || away.shortName} ${away.score} - ${home.score} ${home.abbreviation || home.shortName}`
    : '';

  return {
    gameId: String(ev.id),
    sport: 'basketball',
    league: {
      id: 'nba',
      name: 'NBA',
      slug: 'nba',
      abbreviation: 'NBA',
    },
    name: String(ev.name || `${away.name} at ${home.name}`),
    shortName: String(ev.shortName || `${away.abbreviation || away.name} @ ${home.abbreviation || home.name}`),
    date: String(ev.date || comp.date || ''),
    startDate: (ev.date || comp.date) ? Date.parse(ev.date || comp.date) || null : null,
    status,
    ...status,
    home,
    away,
    venue: {
      fullName: String(venueObj.fullName || ''),
      city: String(venueObj.address?.city || ''),
      state: String(venueObj.address?.state || ''),
    },
    scoreSummary,
    espnUrl: `https://www.espn.in/nba/game/_/gameId/${ev.id}`,
  };
}

export function normalizeNbaScoreboard(sb) {
  const out = [];
  for (const ev of sb?.events || []) {
    const norm = normalizeNbaEvent(ev);
    if (norm) out.push(norm);
  }
  return out;
}

const NBA_TEAM_STAT_ORDER = [
  ['fieldGoalsMade-fieldGoalsAttempted', 'Field Goals', ''],
  ['fieldGoalPct', 'FG %', '%'],
  ['threePointFieldGoalsMade-threePointFieldGoalsAttempted', '3-Pointers', ''],
  ['threePointFieldGoalPct', '3P %', '%'],
  ['freeThrowsMade-freeThrowsAttempted', 'Free Throws', ''],
  ['freeThrowPct', 'FT %', '%'],
  ['totalRebounds', 'Total Rebounds', ''],
  ['offensiveRebounds', 'Offensive Rebounds', ''],
  ['defensiveRebounds', 'Defensive Rebounds', ''],
  ['assists', 'Assists', ''],
  ['steals', 'Steals', ''],
  ['blocks', 'Blocks', ''],
  ['totalTurnovers', 'Turnovers', ''],
  ['pointsInPaint', 'Points in Paint', ''],
  ['fastBreakPoints', 'Fast Break Points', ''],
  ['largestLead', 'Largest Lead', ''],
  ['fouls', 'Personal Fouls', ''],
];

function formatNbaStat(rawStat, unitMode) {
  const dv = String(rawStat?.displayValue ?? '').trim();
  const num = Number(rawStat?.value ?? dv);
  if (unitMode === '%') {
    if (!dv) return '0%';
    return dv.endsWith('%') ? dv : `${dv}%`;
  }
  return dv || (Number.isFinite(num) ? String(num) : '0');
}

function nbaStatNum(rawStat) {
  const dv = String(rawStat?.displayValue ?? '').trim();
  if (dv.includes('-')) {
    const [made] = dv.split('-');
    const n = Number(made);
    if (Number.isFinite(n)) return Math.max(0, n);
  }
  const num = Number(rawStat?.value ?? dv);
  return Number.isFinite(num) ? Math.max(0, num) : 0;
}

const PLAYER_COL_SPECS = [
  ['minutes', 'MIN'],
  ['points', 'PTS'],
  ['fieldGoalsMade-fieldGoalsAttempted', 'FG'],
  ['threePointFieldGoalsMade-threePointFieldGoalsAttempted', '3PT'],
  ['freeThrowsMade-freeThrowsAttempted', 'FT'],
  ['rebounds', 'REB'],
  ['assists', 'AST'],
  ['steals', 'STL'],
  ['blocks', 'BLK'],
  ['turnovers', 'TO'],
  ['plusMinus', '+/-'],
];

function normalizePlayerBoxSide(bxSide, fallbackTeam) {
  const block = bxSide?.statistics?.[0] || {};
  const keys = Array.isArray(block.keys) ? block.keys : [];
  const rawLabels = Array.isArray(block.labels) ? block.labels : [];
  const activeCols = PLAYER_COL_SPECS.filter(([key, label]) => keys.includes(key) || rawLabels.includes(label));
  const useCols = activeCols.length ? activeCols : PLAYER_COL_SPECS;

  const mapPlayer = (row) => {
    const vals = Array.isArray(row?.stats) ? row.stats : [];
    const byKey = {};
    keys.forEach((k, idx) => { byKey[k] = vals[idx]; });
    rawLabels.forEach((lbl, idx) => { if (byKey[lbl] === undefined) byKey[lbl] = vals[idx]; });
    const cells = useCols.map(([k, lbl]) => String(byKey[k] ?? byKey[lbl] ?? (row?.didNotPlay ? '-' : '0')));
    return {
      id: row?.athlete?.id ? String(row.athlete.id) : '',
      name: String(row?.athlete?.displayName || row?.athlete?.shortName || ''),
      shortName: String(row?.athlete?.shortName || row?.athlete?.displayName || ''),
      jersey: String(row?.athlete?.jersey || ''),
      position: String(row?.athlete?.position?.abbreviation || ''),
      starter: !!row?.starter,
      didNotPlay: !!row?.didNotPlay,
      reason: String(row?.reason || ''),
      cells,
      points: Number(byKey.points ?? byKey.PTS ?? 0) || 0,
    };
  };

  const all = (Array.isArray(block.athletes) ? block.athletes : []).map(mapPlayer);
  return {
    teamId: String(bxSide?.team?.id || fallbackTeam?.id || ''),
    name: String(bxSide?.team?.displayName || fallbackTeam?.name || ''),
    shortName: String(bxSide?.team?.shortDisplayName || fallbackTeam?.shortName || ''),
    abbreviation: String(bxSide?.team?.abbreviation || fallbackTeam?.abbreviation || '').toUpperCase(),
    logo: bxSide?.team?.logo || fallbackTeam?.logo || null,
    labels: useCols.map(([, lbl]) => lbl),
    starters: all.filter((p) => p.starter),
    bench: all.filter((p) => !p.starter),
  };
}

export function normalizeNbaStandings(rawStandings) {
  const groups = Array.isArray(rawStandings?.groups)
    ? rawStandings.groups
    : (Array.isArray(rawStandings?.children) ? rawStandings.children : []);
  return groups
    .map((grp) => {
      const entries = grp?.standings?.entries || [];
      const rows = entries.map((entry, idx) => {
        const statMap = {};
        for (const s of entry?.stats || []) {
          if (s?.name) statMap[s.name] = s.displayValue ?? s.value;
          if (s?.abbreviation) statMap[s.abbreviation] = s.displayValue ?? s.value;
        }
        return {
          rank: Number(statMap.playoffSeed || idx + 1) || (idx + 1),
          teamId: String(entry?.team?.id || ''),
          name: String(entry?.team?.displayName || entry?.team?.name || ''),
          shortName: String(entry?.team?.shortDisplayName || ''),
          abbreviation: String(entry?.team?.abbreviation || '').toUpperCase(),
          logo: entry?.team?.logos?.[0]?.href || entry?.team?.logo || null,
          wins: String(statMap.wins ?? statMap.W ?? '0'),
          losses: String(statMap.losses ?? statMap.L ?? '0'),
          pct: String(statMap.winPercent ?? statMap.PCT ?? '.000'),
          gb: String(statMap.gamesBehind ?? statMap.GB ?? '-'),
          streak: String(statMap.streak ?? statMap.STRK ?? '-'),
          last10: String(statMap['Last Ten Games'] ?? statMap.L10 ?? ''),
        };
      });
      return {
        name: String(grp?.header || grp?.name || 'Conference'),
        rows,
      };
    })
    .filter((g) => g.rows.length > 0);
}

export function normalizeNbaSummary(raw, gameId) {
  if (!raw?.header?.competitions?.[0] && !raw?.boxscore?.teams?.length) return null;
  const comp = raw.header?.competitions?.[0] || {};
  const status = classifyNbaStatus(comp.status || raw.header?.status || {});
  const { home, away } = pickNbaCompetitors(comp);

  const bxTeams = Array.isArray(raw.boxscore?.teams) ? raw.boxscore.teams : [];
  const bxHome = bxTeams.find((t) => String(t?.team?.id || '') === home.id)
    || bxTeams.find((t) => t?.homeAway === 'home')
    || bxTeams[0];
  const bxAway = bxTeams.find((t) => String(t?.team?.id || '') === away.id)
    || bxTeams.find((t) => t?.homeAway === 'away')
    || bxTeams[1];

  const homeStatMap = new Map((bxHome?.statistics || []).map((s) => [s.name, s]));
  const awayStatMap = new Map((bxAway?.statistics || []).map((s) => [s.name, s]));
  const stats = [];
  for (const [key, label, unit] of NBA_TEAM_STAT_ORDER) {
    const hs = homeStatMap.get(key);
    const as = awayStatMap.get(key);
    if (!hs && !as) continue;
    stats.push({
      key,
      label,
      home: formatNbaStat(hs, unit),
      away: formatNbaStat(as, unit),
      homeNum: nbaStatNum(hs),
      awayNum: nbaStatNum(as),
    });
  }

  const bxPlayers = Array.isArray(raw.boxscore?.players) ? raw.boxscore.players : [];
  const plHome = bxPlayers.find((p) => String(p?.team?.id || '') === home.id) || bxPlayers[1];
  const plAway = bxPlayers.find((p) => String(p?.team?.id || '') === away.id) || bxPlayers[0];

  const leaders = (Array.isArray(raw.leaders) ? raw.leaders : []).map((teamBlk) => {
    const cats = (teamBlk?.leaders || []).slice(0, 3).map((cat) => {
      const top = cat?.leaders?.[0];
      return {
        category: String(cat?.displayName || cat?.shortDisplayName || cat?.name || ''),
        shortCategory: String(cat?.shortDisplayName || cat?.name || ''),
        value: String(top?.displayValue || ''),
        athlete: String(top?.athlete?.displayName || top?.athlete?.shortName || ''),
        headshot: top?.athlete?.headshot?.href || null,
        jersey: String(top?.athlete?.jersey || ''),
        position: String(top?.athlete?.position?.abbreviation || ''),
      };
    }).filter((c) => c.athlete && c.value);
    return {
      teamId: String(teamBlk?.team?.id || ''),
      abbreviation: String(teamBlk?.team?.abbreviation || '').toUpperCase(),
      name: String(teamBlk?.team?.displayName || ''),
      leaders: cats,
    };
  });

  const venueObj = raw.gameInfo?.venue || comp.venue || {};
  const attendance = raw.gameInfo?.attendance ? Number(raw.gameInfo.attendance) : null;
  const showScore = home.score != null && away.score != null && !status.isUpcoming;
  const resultText = status.isFinished
    ? (home.winner
      ? `${home.shortName || home.name} beat ${away.shortName || away.name} ${home.score}-${away.score}`
      : away.winner
        ? `${away.shortName || away.name} beat ${home.shortName || home.name} ${away.score}-${home.score}`
        : `Final ${away.score}-${home.score}`)
    : (status.isLive ? `${status.periodLabel || 'Live'} ${status.displayClock}`.trim() : status.detail);

  return {
    ok: true,
    available: true,
    gameId: String(raw.header?.id || gameId || ''),
    sport: 'basketball',
    league: {
      id: 'nba',
      name: 'NBA',
      slug: 'nba',
      abbreviation: 'NBA',
    },
    date: String(comp.date || ''),
    status,
    isLive: status.isLive,
    isFinished: status.isFinished,
    isUpcoming: status.isUpcoming,
    home,
    away,
    scoreSummary: showScore
      ? `${away.abbreviation || away.shortName} ${away.score} - ${home.score} ${home.abbreviation || home.shortName}`
      : '',
    resultText,
    stats,
    players: {
      home: plHome ? normalizePlayerBoxSide(plHome, home) : null,
      away: plAway ? normalizePlayerBoxSide(plAway, away) : null,
    },
    leaders,
    standings: normalizeNbaStandings(raw.standings),
    venue: {
      fullName: String(venueObj.fullName || ''),
      city: String(venueObj.address?.city || ''),
      state: String(venueObj.address?.state || ''),
    },
    attendance,
    espnUrl: `https://www.espn.in/nba/game/_/gameId/${raw.header?.id || gameId}`,
  };
}

const NBA_ALIASES = {
  // Eastern Conference
  atl: 'atlanta hawks', hawks: 'atlanta hawks', atlanta: 'atlanta hawks',
  bos: 'boston celtics', celtics: 'boston celtics', boston: 'boston celtics',
  bkn: 'brooklyn nets', nets: 'brooklyn nets', brooklyn: 'brooklyn nets',
  cha: 'charlotte hornets', hornets: 'charlotte hornets', charlotte: 'charlotte hornets',
  chi: 'chicago bulls', bulls: 'chicago bulls', chicago: 'chicago bulls',
  cle: 'cleveland cavaliers', cavs: 'cleveland cavaliers', cavaliers: 'cleveland cavaliers', cleveland: 'cleveland cavaliers',
  det: 'detroit pistons', pistons: 'detroit pistons', detroit: 'detroit pistons',
  ind: 'indiana pacers', pacers: 'indiana pacers', indiana: 'indiana pacers',
  mia: 'miami heat', heat: 'miami heat', miami: 'miami heat',
  mil: 'milwaukee bucks', bucks: 'milwaukee bucks', milwaukee: 'milwaukee bucks',
  ny: 'new york knicks', nyk: 'new york knicks', knicks: 'new york knicks', 'new york': 'new york knicks',
  orl: 'orlando magic', magic: 'orlando magic', orlando: 'orlando magic',
  phi: 'philadelphia 76ers', '76ers': 'philadelphia 76ers', sixers: 'philadelphia 76ers', philadelphia: 'philadelphia 76ers',
  tor: 'toronto raptors', raptors: 'toronto raptors', toronto: 'toronto raptors',
  wsh: 'washington wizards', was: 'washington wizards', wizards: 'washington wizards', washington: 'washington wizards',
  // Western Conference
  dal: 'dallas mavericks', mavs: 'dallas mavericks', mavericks: 'dallas mavericks', dallas: 'dallas mavericks',
  den: 'denver nuggets', nuggets: 'denver nuggets', denver: 'denver nuggets',
  gsw: 'golden state warriors', gs: 'golden state warriors', warriors: 'golden state warriors', 'golden state': 'golden state warriors',
  hou: 'houston rockets', rockets: 'houston rockets', houston: 'houston rockets',
  lac: 'la clippers', clippers: 'la clippers', 'los angeles clippers': 'la clippers',
  lal: 'los angeles lakers', lakers: 'los angeles lakers', 'la lakers': 'los angeles lakers',
  mem: 'memphis grizzlies', grizzlies: 'memphis grizzlies', memphis: 'memphis grizzlies',
  min: 'minnesota timberwolves', timberwolves: 'minnesota timberwolves', wolves: 'minnesota timberwolves', minnesota: 'minnesota timberwolves',
  no: 'new orleans pelicans', nop: 'new orleans pelicans', pelicans: 'new orleans pelicans', 'new orleans': 'new orleans pelicans',
  okc: 'oklahoma city thunder', thunder: 'oklahoma city thunder', 'oklahoma city': 'oklahoma city thunder',
  phx: 'phoenix suns', suns: 'phoenix suns', phoenix: 'phoenix suns',
  por: 'portland trail blazers', blazers: 'portland trail blazers', 'trail blazers': 'portland trail blazers', portland: 'portland trail blazers',
  sac: 'sacramento kings', kings: 'sacramento kings', sacramento: 'sacramento kings',
  sa: 'san antonio spurs', sas: 'san antonio spurs', spurs: 'san antonio spurs', 'san antonio': 'san antonio spurs',
  utah: 'utah jazz', uta: 'utah jazz', jazz: 'utah jazz',
};

function normNbaTeam(s) {
  const clean = String(s || '')
    .toLowerCase()
    .replace(/&amp;/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return NBA_ALIASES[clean] || clean;
}

function nbaTeamMatchesSide(team, sideStr) {
  if (!team || !sideStr) return false;
  const sNorm = normNbaTeam(sideStr);
  const nNorm = normNbaTeam(team.name);
  const shNorm = normNbaTeam(team.shortName);
  const abNorm = normNbaTeam(team.abbreviation);
  if (!sNorm || !nNorm) return false;
  if (sNorm === nNorm || (shNorm && sNorm === shNorm) || (abNorm && sNorm === abNorm)) return true;
  if (nNorm.includes(sNorm) || sNorm.includes(nNorm)) return true;
  return false;
}

export function matchNbaByTitle(title, matches = []) {
  const raw = String(title || '').trim();
  if (!raw || !Array.isArray(matches) || !matches.length) return null;
  const parts = raw.split(/\s+(?:vs\.?|v|at|@)\s+/i);
  if (parts.length < 2) return null;
  const sideA = parts[0].replace(/^.*?:\s*/, '').trim();
  const sideB = parts[1].replace(/\s*[-–|:(].*$/, '').trim();
  if (!sideA || !sideB) return null;
  const hits = matches.filter((m) => (
    (nbaTeamMatchesSide(m.home, sideA) && nbaTeamMatchesSide(m.away, sideB))
    || (nbaTeamMatchesSide(m.home, sideB) && nbaTeamMatchesSide(m.away, sideA))
  ));
  hits.sort((a, b) => Number(b.isLive) - Number(a.isLive) || Number(b.isFinished) - Number(a.isFinished));
  return hits[0] || null;
}

async function fetchJson(url) {
  const resp = await fetch(url, { headers: ESPN_HEADERS, signal: AbortSignal.timeout(10_000) });
  if (!resp.ok) throw new Error(`ESPN HTTP ${resp.status}`);
  return resp.json();
}

export async function fetchNbaMatches({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && _matchesCache && (now - _matchesCache.fetchedAt) < MATCHES_TTL_MS) {
    return _matchesCache;
  }
  return withSingleFlight('nba:matches', async () => {
    const dates = [formatYmdUtc(-1), formatYmdUtc(0), formatYmdUtc(1)];
    const [yRes, tRes, tmRes, stRes] = await Promise.allSettled([
      fetchJson(`${ESPN_NBA_SCOREBOARD}?dates=${dates[0]}`),
      fetchJson(`${ESPN_NBA_SCOREBOARD}?dates=${dates[1]}`),
      fetchJson(`${ESPN_NBA_SCOREBOARD}?dates=${dates[2]}`),
      fetchJson(ESPN_NBA_STANDINGS),
    ]);

    const map = new Map();
    for (const r of [tRes, yRes, tmRes]) {
      if (r.status !== 'fulfilled') continue;
      for (const m of normalizeNbaScoreboard(r.value)) {
        if (!map.has(m.gameId)) map.set(m.gameId, m);
      }
    }

    const all = [...map.values()];
    const live = all.filter((m) => m.isLive);
    const recent = all
      .filter((m) => m.isFinished)
      .sort((a, b) => (b.startDate || 0) - (a.startDate || 0));
    const upcoming = all
      .filter((m) => m.isUpcoming)
      .sort((a, b) => (a.startDate || 0) - (b.startDate || 0));

    const standings = stRes.status === 'fulfilled'
      ? normalizeNbaStandings({ groups: stRes.value?.children || [] })
      : [];

    const payload = {
      ok: true,
      updatedAt: new Date().toISOString(),
      live,
      recent,
      upcoming,
      standings,
    };
    if (all.length > 0 || !_matchesCache) _matchesCache = { ...payload, fetchedAt: Date.now() };
    return payload;
  });
}

export async function fetchNbaScorecard({ gameId = '', title = '', forceRefresh = false } = {}) {
  let id = String(gameId || '').trim();
  if (!id && title) {
    const list = await fetchNbaMatches().catch(() => null);
    const all = [...(list?.live || []), ...(list?.recent || []), ...(list?.upcoming || [])];
    const hit = matchNbaByTitle(title, all);
    if (hit) id = hit.gameId;
  }
  if (!id) return null;

  const cached = _summaryCache.get(id);
  const now = Date.now();
  if (!forceRefresh && cached && (now - cached.fetchedAt) < cached.ttl) {
    return cached.data;
  }

  return withSingleFlight(`nba:summary:${id}`, async () => {
    try {
      const raw = await fetchJson(`${ESPN_NBA_SUMMARY}?event=${encodeURIComponent(id)}`);
      const data = normalizeNbaSummary(raw, id);
      if (data) {
        const ttl = data.isFinished ? SCORECARD_TTL_DONE_MS : SCORECARD_TTL_LIVE_MS;
        _summaryCache.set(id, { fetchedAt: Date.now(), ttl, data });
        return data;
      }
    } catch { /* fallback below */ }

    const list = await fetchNbaMatches().catch(() => null);
    const all = [...(list?.live || []), ...(list?.recent || []), ...(list?.upcoming || [])];
    const hit = all.find((m) => m.gameId === id);
    if (!hit) return null;
    return {
      ok: true,
      available: true,
      gameId: hit.gameId,
      sport: 'basketball',
      league: hit.league,
      date: hit.date,
      status: hit.status,
      isLive: hit.isLive,
      isFinished: hit.isFinished,
      isUpcoming: hit.isUpcoming,
      home: hit.home,
      away: hit.away,
      scoreSummary: hit.scoreSummary,
      resultText: hit.status?.detail || '',
      stats: [],
      players: { home: null, away: null },
      leaders: [],
      standings: list?.standings || [],
      venue: hit.venue,
      espnUrl: hit.espnUrl,
    };
  });
}

router.get('/matches', async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const data = await fetchNbaMatches({ forceRefresh: force });
    res.set('Cache-Control', 'public, max-age=15');
    res.json(data);
  } catch (err) {
    res.status(502).json({ ok: false, error: err?.message || 'ESPN NBA feed unavailable', live: [], recent: [], upcoming: [] });
  }
});

router.get('/scorecard', async (req, res) => {
  try {
    const gameId = String(req.query.gameId || '').trim();
    const title = String(req.query.title || '').trim();
    if (!gameId && !title) {
      return res.status(400).json({ ok: false, error: 'gameId or title required' });
    }
    const sc = await fetchNbaScorecard({
      gameId,
      title,
      forceRefresh: req.query.refresh === '1',
    });
    if (!sc) {
      return res.status(404).json({ ok: false, available: false, error: 'NBA match scorecard not found' });
    }
    res.set('Cache-Control', 'public, max-age=15');
    res.json(sc);
  } catch (err) {
    res.status(502).json({ ok: false, available: false, error: err?.message || 'ESPN NBA scorecard error' });
  }
});

export default router;
