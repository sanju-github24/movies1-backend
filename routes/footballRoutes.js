// =====================================================================
// ESPN Football Live & Full-Time Matches + Scorecards
// =====================================================================
import express from 'express';

const router = express.Router();

const ESPN_SOCCER_PANEL = 'https://site.api.espn.com/apis/site/v2/sports/soccer/scorepanel';
const ESPN_SOCCER_ALL = 'https://site.api.espn.com/apis/site/v2/sports/soccer/all/scoreboard';
const ESPN_SOCCER_SUMMARY = 'https://site.api.espn.com/apis/site/v2/sports/soccer/all/summary';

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

function humanizeSeasonSlug(slug = '') {
  const cleaned = String(slug || '')
    .replace(/^\d{4}(?:-\d{2,4})?-/, '')
    .replace(/-/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase());
}

export function classifyFootballStatus(statusObj = {}) {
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
    period: Number(statusObj?.period || 0) || 0,
  };
}

function pickCompetitors(comp = {}) {
  const list = Array.isArray(comp?.competitors) ? comp.competitors : [];
  const homeRaw = list.find((c) => c?.homeAway === 'home') || list[0] || {};
  const awayRaw = list.find((c) => c?.homeAway === 'away') || list[1] || {};
  const shapeTeam = (c) => ({
    id: c?.id ? String(c.id) : String(c?.team?.id || ''),
    name: String(c?.team?.displayName || c?.team?.name || 'TBA'),
    shortName: String(c?.team?.shortDisplayName || c?.team?.displayName || c?.team?.name || ''),
    abbreviation: String(c?.team?.abbreviation || '').toUpperCase(),
    logo: c?.team?.logos?.[0]?.href || c?.team?.logo || null,
    color: c?.team?.color ? `#${String(c.team.color).replace(/^#/, '')}` : '',
    score: c?.score != null && c.score !== '' ? String(c.score) : null,
    winner: !!c?.winner,
    form: String(c?.form || ''),
    record: c?.records?.[0]?.summary || '',
  });
  return { home: shapeTeam(homeRaw), away: shapeTeam(awayRaw) };
}

function extractGoalLines(comp = {}, homeId = '', awayId = '') {
  const details = Array.isArray(comp?.details) ? comp.details : [];
  const out = [];
  for (const d of details) {
    if (!d?.scoringPlay) continue;
    const scorer = d?.participants?.[0]?.athlete?.displayName
      || d?.participants?.[0]?.athlete?.shortName
      || d?.athletesInvolved?.[0]?.displayName
      || d?.athletesInvolved?.[0]?.shortName
      || '';
    const clock = String(d?.clock?.displayValue || '').trim();
    const tid = d?.team?.id ? String(d.team.id) : '';
    const side = tid && tid === homeId ? 'home' : tid && tid === awayId ? 'away' : '';
    const tag = d?.ownGoal ? ' (OG)' : d?.penaltyKick ? ' (P)' : '';
    if (scorer || clock) {
      out.push({
        side,
        teamId: tid,
        scorer: scorer || 'Goal',
        clock,
        ownGoal: !!d?.ownGoal,
        penaltyKick: !!d?.penaltyKick,
        label: `${scorer || 'Goal'}${clock ? ` ${clock}` : ''}${tag}`.trim(),
      });
    }
  }
  return out;
}

export function normalizeEspnEvent(ev, leagueMeta = null) {
  if (!ev?.id) return null;
  const comp = ev.competitions?.[0] || {};
  const statusObj = ev.status || comp.status || {};
  const status = classifyFootballStatus(statusObj);
  const { home, away } = pickCompetitors(comp);
  const leagueName = String(
    leagueMeta?.name
    || ev.league?.name
    || humanizeSeasonSlug(ev.season?.slug)
    || 'Football',
  );
  const leagueSlug = String(leagueMeta?.slug || ev.league?.slug || '');
  const leagueAbbr = String(leagueMeta?.abbreviation || ev.league?.abbreviation || '');
  const venueObj = comp.venue || ev.venue || {};
  const goals = extractGoalLines(comp, home.id, away.id);
  const scoreSummary = (home.score != null && away.score != null && !status.isUpcoming)
    ? `${home.abbreviation || home.shortName} ${home.score} - ${away.score} ${away.abbreviation || away.shortName}`
    : '';

  return {
    gameId: String(ev.id),
    sport: 'football',
    name: String(ev.name || `${home.name} vs ${away.name}`),
    shortName: String(ev.shortName || `${home.abbreviation || home.name} vs ${away.abbreviation || away.name}`),
    date: String(ev.date || comp.date || ''),
    startDate: (ev.date || comp.date) ? Date.parse(ev.date || comp.date) || null : null,
    league: {
      id: leagueMeta?.id ? String(leagueMeta.id) : '',
      name: leagueName,
      slug: leagueSlug,
      abbreviation: leagueAbbr,
      logo: leagueMeta?.logos?.[0]?.href || null,
    },
    status,
    ...status,
    home,
    away,
    venue: {
      fullName: String(venueObj.fullName || ''),
      city: String(venueObj.address?.city || ''),
      country: String(venueObj.address?.country || ''),
    },
    goals,
    scoreSummary,
    espnUrl: `https://www.espn.in/football/match/_/gameId/${ev.id}`,
  };
}

export function normalizeEspnScorepanel(panel) {
  const out = [];
  for (const grp of panel?.scores || []) {
    const leagueMeta = grp?.leagues?.[0] || null;
    for (const ev of grp?.events || []) {
      const norm = normalizeEspnEvent(ev, leagueMeta);
      if (norm) out.push(norm);
    }
  }
  return out;
}

export function normalizeEspnScoreboard(sb) {
  const out = [];
  const defaultLeague = sb?.leagues?.[0] || null;
  for (const ev of sb?.events || []) {
    const slugHint = humanizeSeasonSlug(ev.season?.slug);
    const leagueMeta = ev.league || (slugHint ? { name: slugHint, slug: ev.season?.slug || '' } : defaultLeague);
    const norm = normalizeEspnEvent(ev, leagueMeta);
    if (norm) out.push(norm);
  }
  return out;
}

const STAT_META_ORDER = [
  ['possessionPct', 'Possession', '%'],
  ['totalShots', 'Total Shots', ''],
  ['shotsOnTarget', 'Shots on Target', ''],
  ['blockedShots', 'Blocked Shots', ''],
  ['wonCorners', 'Corners', ''],
  ['totalPasses', 'Passes', ''],
  ['accuratePasses', 'Accurate Passes', ''],
  ['passPct', 'Pass Accuracy', 'ratioPct'],
  ['foulsCommitted', 'Fouls Committed', ''],
  ['offsides', 'Offsides', ''],
  ['yellowCards', 'Yellow Cards', ''],
  ['redCards', 'Red Cards', ''],
  ['saves', 'Saves', ''],
  ['effectiveTackles', 'Tackles Won', ''],
  ['interceptions', 'Interceptions', ''],
  ['totalClearance', 'Clearances', ''],
];

function formatStatValue(rawStat, unitMode) {
  const dv = String(rawStat?.displayValue ?? '').trim();
  const num = Number(rawStat?.value ?? dv);
  if (unitMode === '%') {
    if (!dv) return '0%';
    return dv.endsWith('%') ? dv : `${dv}%`;
  }
  if (unitMode === 'ratioPct') {
    if (Number.isFinite(num)) {
      const pct = num > 0 && num <= 1 ? Math.round(num * 100) : Math.round(num);
      return `${pct}%`;
    }
    return dv || '0%';
  }
  return dv || (Number.isFinite(num) ? String(num) : '0');
}

function statNumeric(rawStat, unitMode) {
  const num = Number(rawStat?.value ?? rawStat?.displayValue);
  if (!Number.isFinite(num)) return 0;
  if (unitMode === 'ratioPct' && num > 0 && num <= 1) return num * 100;
  return Math.max(0, num);
}

function classifyEventKind(rawEvent = {}) {
  const typeText = String(rawEvent?.type?.type || rawEvent?.type?.text || '').toLowerCase();
  const desc = String(rawEvent?.text || rawEvent?.shortText || '').toLowerCase();
  if (rawEvent?.ownGoal || /own goal/.test(desc) || typeText.includes('own-goal')) return 'own-goal';
  if (rawEvent?.penaltyKick || typeText.includes('penalty') || /penalty\s*(goal|scored|converted)/.test(desc)) {
    return rawEvent?.scoringPlay ? 'penalty' : 'event';
  }
  if (rawEvent?.scoringPlay || typeText === 'goal' || typeText.includes('goal')) return 'goal';
  if (rawEvent?.redCard || typeText.includes('red-card') || typeText === 'red card') return 'red-card';
  if (rawEvent?.yellowCard || typeText.includes('yellow-card') || typeText === 'yellow card') return 'yellow-card';
  if (typeText.includes('substitution') || typeText === 'sub') return 'substitution';
  if (typeText.includes('kickoff')) return 'kickoff';
  if (typeText.includes('halftime') || typeText.includes('half time')) return 'halftime';
  if (typeText.includes('end') || typeText.includes('fulltime')) return 'fulltime';
  return 'event';
}

export function normalizeEspnSummary(raw, gameId) {
  if (!raw?.header?.competitions?.[0] && !raw?.boxscore?.teams?.length) return null;
  const comp = raw.header?.competitions?.[0] || {};
  const leagueRaw = raw.header?.league || {};
  const status = classifyFootballStatus(comp.status || {});
  const { home, away } = pickCompetitors(comp);
  const goals = extractGoalLines(comp, home.id, away.id);

  // Paired Team Stats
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
  for (const [key, label, unit] of STAT_META_ORDER) {
    const hs = homeStatMap.get(key);
    const as = awayStatMap.get(key);
    if (!hs && !as) continue;
    const hVal = formatStatValue(hs, unit);
    const aVal = formatStatValue(as, unit);
    const hNum = statNumeric(hs, unit);
    const aNum = statNumeric(as, unit);
    stats.push({ key, label, home: hVal, away: aVal, homeNum: hNum, awayNum: aNum });
  }

  // Timeline (Key Events)
  const rawEvents = Array.isArray(raw.keyEvents) && raw.keyEvents.length
    ? raw.keyEvents
    : (Array.isArray(comp.details) ? comp.details : []);
  const timeline = rawEvents
    .map((ev, idx) => {
      const tid = ev?.team?.id ? String(ev.team.id) : '';
      const side = tid && tid === home.id ? 'home' : tid && tid === away.id ? 'away' : '';
      const participants = Array.isArray(ev?.participants) ? ev.participants : [];
      const primary = participants[0]?.athlete?.displayName || participants[0]?.athlete?.shortName || '';
      const secondary = participants[1]?.athlete?.displayName || participants[1]?.athlete?.shortName || '';
      return {
        id: String(ev?.id || `${idx}`),
        kind: classifyEventKind(ev),
        clock: String(ev?.clock?.displayValue || '').trim(),
        clockSec: Number(ev?.clock?.value || 0) || 0,
        period: Number(ev?.period?.number || 0) || 0,
        side,
        teamId: tid,
        scoringPlay: !!ev?.scoringPlay,
        text: String(ev?.text || ev?.shortText || ''),
        shortText: String(ev?.shortText || ev?.text || ''),
        primaryPlayer: primary,
        secondaryPlayer: secondary,
      };
    })
    .filter((e) => e.shortText || e.text);

  // Rosters / Lineups
  const rawRosters = Array.isArray(raw.rosters) ? raw.rosters : [];
  const shapeRosterSide = (r, teamObj) => {
    if (!r) return null;
    const players = (Array.isArray(r.roster) ? r.roster : []).map((p) => {
      const stMap = {};
      for (const s of p?.stats || []) {
        if (s?.name) stMap[s.name] = s.value ?? s.displayValue;
      }
      const plays = Array.isArray(p?.plays) ? p.plays : [];
      const goalClocks = plays.filter((pl) => pl.scoringPlay || pl.didScore).map((pl) => pl.clock?.displayValue).filter(Boolean);
      const ycClocks = plays.filter((pl) => pl.yellowCard).map((pl) => pl.clock?.displayValue).filter(Boolean);
      const rcClocks = plays.filter((pl) => pl.redCard).map((pl) => pl.clock?.displayValue).filter(Boolean);
      const subClock = plays.find((pl) => pl.substitution)?.clock?.displayValue || '';
      return {
        id: p?.athlete?.id ? String(p.athlete.id) : '',
        name: String(p?.athlete?.displayName || p?.athlete?.shortName || ''),
        shortName: String(p?.athlete?.shortName || p?.athlete?.displayName || ''),
        jersey: String(p?.jersey || ''),
        position: String(p?.position?.abbreviation || p?.position?.name || ''),
        formationPlace: p?.formationPlace ? Number(p.formationPlace) : null,
        starter: !!p?.starter,
        subbedIn: !!p?.subbedIn,
        subbedOut: !!p?.subbedOut,
        subClock,
        subPartner: p?.subbedOutFor?.athlete?.displayName || p?.subbedInFor?.athlete?.displayName || '',
        goals: Number(stMap.totalGoals || goalClocks.length || 0),
        goalClocks,
        assists: Number(stMap.goalAssists || 0),
        yellowCards: Number(stMap.yellowCards || ycClocks.length || 0),
        redCards: Number(stMap.redCards || rcClocks.length || 0),
        shots: Number(stMap.totalShots || 0),
        shotsOnTarget: Number(stMap.shotsOnTarget || 0),
      };
    });
    return {
      teamId: teamObj.id,
      name: String(r?.team?.displayName || teamObj.name),
      shortName: String(r?.team?.shortDisplayName || teamObj.shortName),
      logo: teamObj.logo,
      formation: String(r?.formation || ''),
      starters: players.filter((p) => p.starter),
      subs: players.filter((p) => !p.starter),
    };
  };

  const rHome = rawRosters.find((r) => r?.homeAway === 'home' || String(r?.team?.id || '') === home.id) || rawRosters[0];
  const rAway = rawRosters.find((r) => r?.homeAway === 'away' || String(r?.team?.id || '') === away.id) || rawRosters[1];

  // Standings
  const standingGroups = Array.isArray(raw.standings?.groups) ? raw.standings.groups : [];
  const standings = standingGroups.map((grp) => ({
    name: String(grp?.name || leagueRaw.name || 'Standings'),
    rows: (grp?.standings?.entries || []).map((row, idx) => {
      const statVal = (k) => row?.stats?.find((s) => s.name === k || s.abbreviation === k)?.displayValue ?? '';
      const tid = row?.team?.id ? String(row.team.id) : '';
      return {
        rank: statVal('rank') || String(idx + 1),
        teamId: tid,
        teamName: String(row?.team?.displayName || row?.team?.shortDisplayName || ''),
        logo: row?.team?.logos?.[0]?.href || null,
        played: statVal('gamesPlayed') || statVal('GP'),
        won: statVal('wins') || statVal('W'),
        drawn: statVal('ties') || statVal('D'),
        lost: statVal('losses') || statVal('L'),
        gd: statVal('pointDifferential') || statVal('GD'),
        points: statVal('points') || statVal('P'),
        isMatchTeam: tid === home.id || tid === away.id,
      };
    }),
  })).filter((g) => g.rows.length > 0);

  // Recent Form (lastFiveGames)
  const formGroups = Array.isArray(raw.lastFiveGames) ? raw.lastFiveGames : [];
  const recentForm = formGroups.map((fg) => ({
    teamId: fg?.team?.id ? String(fg.team.id) : '',
    teamName: String(fg?.team?.displayName || ''),
    events: (fg?.events || []).slice(0, 5).map((e) => ({
      id: String(e?.id || ''),
      opponent: String(e?.opponent?.displayName || e?.opponent?.abbreviation || ''),
      opponentLogo: e?.opponent?.logo || null,
      score: String(e?.score || ''),
      result: String(e?.gameResult || ''),
      atVs: String(e?.atVs || ''),
      date: String(e?.gameDate || ''),
    })),
  }));

  // Commentary (trimmed latest 40 items)
  const commentary = (Array.isArray(raw.commentary) ? raw.commentary : [])
    .slice(-40)
    .reverse()
    .map((c, idx) => ({
      id: String(c?.id || idx),
      clock: String(c?.time?.displayValue || '').trim(),
      text: String(c?.text || '').trim(),
    }))
    .filter((c) => c.text);

  const venue = raw.gameInfo?.venue || comp.venue || {};
  const officials = (Array.isArray(raw.gameInfo?.officials) ? raw.gameInfo.officials : [])
    .map((o) => ({ name: String(o?.displayName || ''), role: String(o?.position?.displayName || '') }))
    .filter((o) => o.name);

  return {
    ok: true,
    available: true,
    gameId: String(gameId || comp.id || ''),
    updatedAt: Date.now(),
    league: {
      id: leagueRaw.id ? String(leagueRaw.id) : '',
      name: String(leagueRaw.name || 'Football'),
      slug: String(leagueRaw.slug || ''),
      abbreviation: String(leagueRaw.abbreviation || ''),
      logo: leagueRaw.logos?.[0]?.href || null,
    },
    status,
    ...status,
    date: String(comp.date || raw.header?.date || ''),
    home,
    away,
    goals,
    stats,
    timeline,
    lineups: {
      home: shapeRosterSide(rHome, home),
      away: shapeRosterSide(rAway, away),
    },
    standings,
    recentForm,
    commentary,
    venue: {
      fullName: String(venue.fullName || ''),
      city: String(venue.address?.city || ''),
      country: String(venue.address?.country || ''),
      attendance: Number(raw.gameInfo?.attendance || comp.attendance || 0) || 0,
    },
    officials,
    espnUrl: `https://www.espn.in/football/match/_/gameId/${gameId || comp.id}`,
  };
}

const CLUB_ALIASES = {
  manutd: 'manchester united', 'man united': 'manchester united', 'man u': 'manchester united', mun: 'manchester united',
  mancity: 'manchester city', 'man city': 'manchester city', mci: 'manchester city',
  spurs: 'tottenham hotspur', tottenham: 'tottenham hotspur', tot: 'tottenham hotspur',
  wolves: 'wolverhampton wanderers', wolverhampton: 'wolverhampton wanderers', wol: 'wolverhampton wanderers',
  newcastle: 'newcastle united', 'nufc': 'newcastle united', new: 'newcastle united',
  brighton: 'brighton hove albion', bha: 'brighton hove albion',
  'west ham': 'west ham united', whu: 'west ham united',
  'aston villa': 'aston villa', avl: 'aston villa',
  'crystal palace': 'crystal palace', cry: 'crystal palace',
  nottm: 'nottingham forest', forest: 'nottingham forest', nfo: 'nottingham forest',
  barca: 'barcelona', fcb: 'barcelona', bar: 'barcelona',
  'real madrid': 'real madrid', rma: 'real madrid',
  atletico: 'atletico madrid', 'atletico madrid': 'atletico madrid', atm: 'atletico madrid',
  psg: 'paris saint germain', 'paris sg': 'paris saint germain',
  inter: 'inter milan', internazionale: 'inter milan',
  milan: 'ac milan', 'ac milan': 'ac milan',
  juve: 'juventus', bayern: 'bayern munich', bvb: 'borussia dortmund', dortmund: 'borussia dortmund',
  ars: 'arsenal', che: 'chelsea', liv: 'liverpool', eve: 'everton', ful: 'fulham', mil: 'millwall',
  mbsg: 'mohun bagan', 'mohun bagan': 'mohun bagan super giant',
  ebfc: 'east bengal', bfc: 'bengaluru', kbfc: 'kerala blasters',
};

const FOOTBALL_STOPWORDS = new Set([
  'fc', 'cf', 'sc', 'afc', 'united', 'city', 'town', 'rovers', 'wanderers',
  'albion', 'athletic', 'sporting', 'real', 'inter', 'club', 'hotspur',
  'palace', 'villa', 'forest', 'saint', 'women', 'ladies', 'u21', 'u19',
]);

function normClubText(s) {
  const clean = String(s || '')
    .toLowerCase()
    .replace(/&amp;/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return CLUB_ALIASES[clean] || clean;
}

function clubMatches(team, sideStr) {
  if (!team || !sideStr) return false;
  const sNorm = normClubText(sideStr);
  const nNorm = normClubText(team.name);
  const shNorm = normClubText(team.shortName);
  const abNorm = normClubText(team.abbreviation);
  if (!sNorm) return false;
  if (sNorm === nNorm || (shNorm && sNorm === shNorm) || (abNorm && sNorm === abNorm)) return true;
  if (nNorm.length >= 4 && !FOOTBALL_STOPWORDS.has(nNorm) && (` ${sNorm} `.includes(` ${nNorm} `) || ` ${nNorm} `.includes(` ${sNorm} `))) return true;
  const sToks = sNorm.split(' ').filter((w) => w.length >= 3 && !FOOTBALL_STOPWORDS.has(w));
  const nToks = nNorm.split(' ').filter((w) => w.length >= 3 && !FOOTBALL_STOPWORDS.has(w));
  if (!sToks.length || !nToks.length) return false;
  const shared = sToks.filter((t) => nToks.includes(t));
  const shorter = sToks.length <= nToks.length ? sToks : nToks;
  return shared.length > 0 && shared.length === shorter.length;
}

export function matchFootballByTitle(titleOrItem, matches = []) {
  const input = typeof titleOrItem === 'string' ? { title: titleOrItem } : (titleOrItem || {});
  const raw = String(input.title || input.name || '').trim();
  if (!raw || !Array.isArray(matches) || !matches.length) return null;
  const isWomQ = /\b(?:women'?s?|woman|female|ladies|femenino)\b/i.test(raw);
  const parts = raw.split(/\s+(?:vs\.?|v)\s+/i);
  if (parts.length < 2) return null;
  const a = parts[0].replace(/^.*?:\s*/, '').trim();
  const b = parts[1].replace(/\s*[-–|:(].*$/, '').trim();

  const candidates = matches.filter((m) => {
    const mWom = /\b(?:women'?s?|woman|femenino)\b/i.test(`${m.league?.name || ''} ${m.home?.name || ''} ${m.away?.name || ''}`);
    if (isWomQ !== mWom) return false;
    return (clubMatches(m.home, a) && clubMatches(m.away, b))
      || (clubMatches(m.home, b) && clubMatches(m.away, a));
  });
  candidates.sort((x, y) => Number(y.isLive) - Number(x.isLive) || Number(y.isFinished) - Number(x.isFinished));
  return candidates[0] || null;
}

async function fetchJson(url, timeoutMs = 9000) {
  const res = await fetch(url, {
    headers: ESPN_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

export async function fetchFootballMatches({ force = false } = {}) {
  const now = Date.now();
  if (!force && _matchesCache && now - _matchesCache.at < MATCHES_TTL_MS) {
    return _matchesCache.data;
  }
  return withSingleFlight('espn:football:matches', async () => {
    if (!force && _matchesCache && Date.now() - _matchesCache.at < MATCHES_TTL_MS) {
      return _matchesCache.data;
    }

    const today = formatYmdUtc(0);
    const yesterday = formatYmdUtc(-1);
    const [panelRes, todayRes, yestRes] = await Promise.allSettled([
      fetchJson(ESPN_SOCCER_PANEL),
      fetchJson(`${ESPN_SOCCER_ALL}?dates=${today}`),
      fetchJson(`${ESPN_SOCCER_ALL}?dates=${yesterday}`),
    ]);

    const yestItems = yestRes.status === 'fulfilled' ? normalizeEspnScoreboard(yestRes.value) : [];
    const todayItems = todayRes.status === 'fulfilled' ? normalizeEspnScoreboard(todayRes.value) : [];
    const panelItems = panelRes.status === 'fulfilled' ? normalizeEspnScorepanel(panelRes.value) : [];

    // scorepanel carries exact league metadata; merge it last while preserving richer fields
    const byId = new Map();
    for (const m of [...yestItems, ...todayItems, ...panelItems]) {
      const prev = byId.get(m.gameId);
      if (!prev) {
        byId.set(m.gameId, m);
      } else {
        byId.set(m.gameId, {
          ...prev,
          ...m,
          league: (m.league?.slug || (m.league?.name && m.league.name !== 'Football')) ? m.league : prev.league,
          goals: m.goals?.length ? m.goals : prev.goals,
        });
      }
    }

    const all = [...byId.values()];
    const live = all.filter((m) => m.isLive).sort((a, b) => (b.status.period || 0) - (a.status.period || 0));
    const recent = all
      .filter((m) => m.isFinished && !m.isLive)
      .sort((a, b) => (b.startDate || 0) - (a.startDate || 0));
    const upcoming = all
      .filter((m) => m.isUpcoming && !m.isLive && !m.isFinished)
      .sort((a, b) => (a.startDate || 0) - (b.startDate || 0));

    const payload = { ok: true, updatedAt: Date.now(), live, recent, upcoming };
    if (all.length || !_matchesCache) {
      _matchesCache = { at: Date.now(), data: payload };
      return payload;
    }
    return _matchesCache.data;
  });
}

export async function fetchFootballScorecard(gameId) {
  const id = String(gameId || '').trim();
  if (!/^\d{4,12}$/.test(id)) return null;
  const cached = _summaryCache.get(id);
  if (cached && Date.now() - cached.at < cached.ttl) return cached.data;

  return withSingleFlight(`espn:football:sc:${id}`, async () => {
    const again = _summaryCache.get(id);
    if (again && Date.now() - again.at < again.ttl) return again.data;
    const raw = await fetchJson(`${ESPN_SOCCER_SUMMARY}?event=${id}`, 10_000).catch(() => null);
    const data = normalizeEspnSummary(raw, id);
    if (!data) return cached?.data || null;
    const ttl = data.isFinished ? SCORECARD_TTL_DONE_MS : SCORECARD_TTL_LIVE_MS;
    _summaryCache.set(id, { at: Date.now(), ttl, data });
    if (_summaryCache.size > 150) {
      const oldest = _summaryCache.keys().next().value;
      if (oldest) _summaryCache.delete(oldest);
    }
    return data;
  });
}

// ── HTTP Routes ──────────────────────────────────────────────────────────────

router.get('/matches', async (req, res) => {
  try {
    const data = await fetchFootballMatches({ force: req.query.refresh === '1' });
    res.set('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
    res.json(data);
  } catch (err) {
    console.warn('[football] /matches error:', err.message);
    res.status(502).json({ ok: false, live: [], recent: [], upcoming: [], error: err.message });
  }
});

router.get('/scorecard', async (req, res) => {
  try {
    let gameId = String(req.query.gameId || req.query.matchId || req.query.id || '').trim();
    if (!gameId && req.query.title) {
      const matches = await fetchFootballMatches();
      const hit = matchFootballByTitle(String(req.query.title), [
        ...(matches.live || []),
        ...(matches.recent || []),
        ...(matches.upcoming || []),
      ]);
      if (hit) gameId = hit.gameId;
    }
    if (!gameId) return res.json({ ok: true, available: false });
    const sc = await fetchFootballScorecard(gameId);
    if (!sc) return res.json({ ok: true, available: false, gameId });
    res.set('Cache-Control', sc.isFinished ? 'public, max-age=120' : 'public, max-age=15');
    res.json(sc);
  } catch (err) {
    console.warn('[football] /scorecard error:', err.message);
    res.status(502).json({ ok: false, available: false, error: err.message });
  }
});

export default router;
