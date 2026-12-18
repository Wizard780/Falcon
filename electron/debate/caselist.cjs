// openCaselist v1 API client: header-driven rate limiting, zero-quota team scouting,
// local index seeding (/recent + /openev + visited teams), adaptive shard search, download & upload.
const path = require('node:path');
const {
  TABROOM_STUDENT_URL,
  buildRoundDecision,
  decisionFromCounts,
  fetchStudentHistory,
  fetchTabroomPage,
  isTabroomLoginWall,
  matchTabroomRoundDecision,
  normalizeRoundName,
  parseDecisionText,
  parseStudentRoundsHtml,
  stripHtml,
  tournamentsLikelyMatch,
} = require('./tabroom.cjs');

const CASELIST_BASE = 'https://api.opencaselist.com/v1';
const CASELIST_WEB_BASE = 'https://opencaselist.com';
const USER_AGENT = 'Falcon/0.1 (Debate Evidence Editor; polite-client)';
const SEARCH_WINDOW_MS = 60_500;
const SEARCH_ROW_CAP = 100;
const MAX_SHARDS_PER_GROUP = 6;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const SCHOOL_NORM_CACHE_MAX = 8000;

// ---- Header-driven Rate-Limit Tracker ----

function makeInitialBuckets() {
  return {
    api: { limit: 1500, remaining: 1500, resetAt: 0, updatedAt: 0 },
    search: { limit: 4, remaining: 4, resetAt: 0, updatedAt: 0 },
  };
}

let rateBuckets = makeInitialBuckets();
let recentSearches = []; // epoch ms timestamps of recent /v1/search requests

function resetRateLimiter() {
  rateBuckets = makeInitialBuckets();
  recentSearches = [];
}

function parseResetHeader(raw, now = Date.now()) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return 0;
  if (num > 1e12) return Math.round(num); // epoch ms
  if (num > 1e9) return Math.round(num * 1000); // epoch sec
  return now + Math.round(num * 1000); // relative delta sec
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function updateRateLimitFromHeaders(bucketName, headers, status = 200, now = Date.now()) {
  const bucket = rateBuckets[bucketName === 'search' ? 'search' : 'api'];
  const limitRaw = readHeader(headers, 'x-ratelimit-limit');
  const remRaw = readHeader(headers, 'x-ratelimit-remaining');
  const resetRaw = readHeader(headers, 'x-ratelimit-reset');
  const retryAfterRaw = readHeader(headers, 'retry-after');

  const limit = Number(limitRaw);
  const remaining = Number(remRaw);
  const resetAt = parseResetHeader(resetRaw, now);

  if (Number.isFinite(limit) && limit > 0) bucket.limit = limit;
  if (Number.isFinite(remaining) && remaining >= 0) bucket.remaining = remaining;
  if (resetAt > 0) bucket.resetAt = resetAt;
  if (status === 429) {
    bucket.remaining = 0;
    const retrySec = Number(retryAfterRaw);
    const retryReset = Number.isFinite(retrySec) && retrySec > 0
      ? now + Math.ceil(retrySec * 1000)
      : now + (bucketName === 'search' ? SEARCH_WINDOW_MS : 15_000);
    bucket.resetAt = Math.max(bucket.resetAt || 0, retryReset);
  }
  bucket.updatedAt = now;
}

function pruneRecentSearches(now = Date.now()) {
  const cutoff = now - SEARCH_WINDOW_MS;
  recentSearches = recentSearches.filter((ts) => ts > cutoff);
}

function getSearchWaitMs(now = Date.now()) {
  pruneRecentSearches(now);
  const s = rateBuckets.search;
  const maxPerWindow = Math.min(4, s.limit || 4);
  let wait = 0;

  if (recentSearches.length >= maxPerWindow) {
    const oldest = recentSearches[0];
    wait = Math.max(wait, oldest + SEARCH_WINDOW_MS - now);
  }
  if (s.remaining <= 0 && s.resetAt > now) {
    wait = Math.max(wait, s.resetAt - now);
  }
  return Math.max(0, Math.ceil(wait));
}

function getRateLimitStatus(now = Date.now()) {
  pruneRecentSearches(now);
  const s = rateBuckets.search;
  const maxPerWindow = Math.min(4, s.limit || 4);
  const localRemaining = Math.max(0, maxPerWindow - recentSearches.length);
  const serverRemaining = s.resetAt && s.resetAt <= now ? (s.limit || 4) : s.remaining;
  const effectiveRemaining = Math.min(localRemaining, serverRemaining);
  return {
    api: {
      limit: rateBuckets.api.limit,
      remaining: rateBuckets.api.remaining,
      resetAt: rateBuckets.api.resetAt,
    },
    search: {
      limit: s.limit,
      remaining: effectiveRemaining,
      resetAt: s.resetAt,
      localUsed: recentSearches.length,
      waitMs: getSearchWaitMs(now),
    },
  };
}

// ---- Pure Scouting & Report-Parsing Helpers ----

const SCHOOL_STOP_WORDS = new Set([
  'the', 'of', 'at', 'and', 'for', 'in',
  'hs', 'high', 'school', 'prep', 'preparatory', 'academy', 'college', 'university', 'univ',
  'debate', 'team', 'speech', 'forensics', 'senior', 'sr', 'charter', 'day', 'country',
  'public', 'regional', 'area', 'central', 'community',
]);

const SCHOOL_SYNONYMS = {
  st: 'saint',
  mt: 'mount',
  ft: 'fort',
  n: 'north',
  s: 'south',
  e: 'east',
  w: 'west',
  sci: 'science',
  tech: 'technology',
  intl: 'international',
};

function normalizeSide(side) {
  if (side == null) return null;
  const s = String(side).trim().toLowerCase();
  if (!s) return null;
  if (s === 'a' || s === 'aff' || s === 'affirmative' || s === 'pro' || s === 'gov' || s === 'proposition') return 'A';
  if (s === 'n' || s === 'neg' || s === 'negative' || s === 'con' || s === 'opp' || s === 'opposition') return 'N';
  return null;
}

function cleanAlphaTokens(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => SCHOOL_SYNONYMS[t] || t);
}

function parseOpponent(opponent) {
  const raw = String(opponent || '').trim();
  if (!raw || /^(bye|fft|forfeit|none|tbd|unknown|-+)$/i.test(raw)) {
    return { raw, school: '', code: '', names: [], isBye: true };
  }

  let working = raw;
  const names = [];

  // Extract parenthetical names e.g. "Bronx Science KL (Kim & Lee)" or "Lexington (Smith / Jones)"
  const parenMatch = working.match(/\(([^)]+)\)\s*$/);
  if (parenMatch) {
    const inside = parenMatch[1].trim();
    working = working.slice(0, parenMatch.index).trim();
    const parts = inside.split(/\s*(?:&|\/|and|,)\s*/i).map((p) => p.trim()).filter(Boolean);
    for (const p of parts) {
      const toks = p.split(/\s+/).filter(Boolean);
      names.push(toks[toks.length - 1]);
    }
  }

  // Extract dash-separated names e.g. "College Prep - Jane Smith & John Doe"
  const dashMatch = working.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch && !names.length && /(&|\/|\band\b)/i.test(dashMatch[2])) {
    working = dashMatch[1].trim();
    const parts = dashMatch[2].split(/\s*(?:&|\/|\band\b)\s*/i).map((p) => p.trim()).filter(Boolean);
    for (const p of parts) {
      const toks = p.split(/\s+/).filter(Boolean);
      names.push(toks[toks.length - 1]);
    }
  }

  // Extract slash-paired last names at end e.g. "Oakridge Kim/Lee"
  const slashMatch = working.match(/^(.+?)\s+([A-Za-z][a-zA-Z'-]+)\s*\/\s*([A-Za-z][a-zA-Z'-]+)$/);
  if (slashMatch) {
    working = slashMatch[1].trim();
    if (!names.length) names.push(slashMatch[2], slashMatch[3]);
  }

  // Extract trailing team code (e.g. "AB", "KL", "AZ1", "A", "MM", "ChLe")
  let code = '';
  const tokens = working.split(/\s+/).filter(Boolean);
  if (tokens.length >= 2) {
    const last = tokens[tokens.length - 1];
    const isShortUpperCode = /^[A-Z]{1,4}\d?$/.test(last) && !/^(HS|MS|US|UK|II|III|IV|ST|MT|NO)$/.test(last);
    const isCamelInitials = /^[A-Z][a-z][A-Z][a-z]$/.test(last);
    if (isShortUpperCode || isCamelInitials) {
      code = last;
      tokens.pop();
    }
  }

  const school = tokens.join(' ').trim();
  if (!code && names.length >= 2) {
    code = (names[0][0] + names[1][0]).toUpperCase();
  } else if (!code && names.length === 1 && names[0].length >= 2) {
    code = names[0].slice(0, 2).toUpperCase();
  }

  return { raw, school, code, names, isBye: false };
}

function getTeamDebaters(team) {
  if (!team || typeof team !== 'object') return [];
  const list = [];
  const add = (first, last) => {
    const f = String(first || '').trim();
    const l = String(last || '').trim();
    if (f || l) list.push({ first: f, last: l });
  };
  add(team.debater1_first, team.debater1_last);
  add(team.debater2_first, team.debater2_last);
  add(team.debater3_first, team.debater3_last);
  add(team.debater4_first, team.debater4_last);
  return list;
}

// Bounded caches for precomputed school & team normalization (avoids re-running regexes per keystroke)
const schoolNormCache = new Map();

function getNormalizedSchool(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const cached = schoolNormCache.get(s);
  if (cached !== undefined) return cached;

  const lower = s.toLowerCase();
  const norm = lower.replace(/[^a-z0-9]+/g, ' ').trim();
  if (!norm) {
    if (schoolNormCache.size >= SCHOOL_NORM_CACHE_MAX) schoolNormCache.clear();
    schoolNormCache.set(s, null);
    return null;
  }

  const compact = norm.replace(/\s+/g, '');
  const toks = cleanAlphaTokens(s);
  const core = toks.filter((t) => !SCHOOL_STOP_WORDS.has(t));
  const use = core.length ? core : toks;
  const joinedCore = use.join(' ');
  const acr = toks.map((t) => t[0]).join('');
  const coreAcr = use.map((t) => t[0]).join('');

  const entry = { lower, norm, compact, toks, use, joinedCore, acr, coreAcr };
  if (schoolNormCache.size >= SCHOOL_NORM_CACHE_MAX) {
    schoolNormCache.clear();
  }
  schoolNormCache.set(s, entry);
  return entry;
}

function scoreNormalizedSchools(a, b) {
  if (!a || !b) return 0;
  if (a.norm === b.norm) return 100;
  if (a.compact === b.compact) return 98;
  if (a.joinedCore === b.joinedCore) return 95;

  // Acronym check: e.g. "MBA" <-> "Montgomery Bell Academy"
  if (
    (a.compact.length >= 2 && a.compact.length <= 5 && (a.compact === b.acr || a.compact === b.coreAcr)) ||
    (b.compact.length >= 2 && b.compact.length <= 5 && (b.compact === a.acr || b.compact === a.coreAcr))
  ) {
    return 86;
  }

  // Containment check
  if (a.joinedCore.length >= 4 && b.joinedCore.includes(a.joinedCore)) return 84;
  if (b.joinedCore.length >= 4 && a.joinedCore.includes(b.joinedCore)) return 82;

  // Token overlap + prefix scoring
  let matched = 0;
  for (let i = 0; i < a.use.length; i++) {
    const ta = a.use[i];
    let best = 0;
    for (let j = 0; j < b.use.length; j++) {
      const tb = b.use[j];
      if (ta === tb) { best = 1; break; }
      if (ta.length >= 3 && tb.length >= 3 && (tb.startsWith(ta) || ta.startsWith(tb))) {
        if (0.78 > best) best = 0.78;
      }
    }
    matched += best;
  }
  const unionSize = Math.max(a.use.length, b.use.length);
  if (matched === 0 || unionSize === 0) return 0;

  const recall = matched / a.use.length;
  const precision = matched / b.use.length;
  const f1 = (2 * recall * precision) / (recall + precision);
  return Math.round(f1 * 80);
}

function getNormalizedTeam(team) {
  const teamNameRaw = String(team.name || team.code || '');
  const teamNameLower = teamNameRaw.toLowerCase();
  const teamNameClean = teamNameLower.replace(/[^a-z0-9]/g, '');
  const display = String(team.display_name || team.displayName || '').trim();
  let displayLastClean = '';
  if (display) {
    const parts = display.split(/\s+/).filter(Boolean);
    displayLastClean = (parts[parts.length - 1] || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  }

  const debaters = getTeamDebaters(team);
  const debaterLastsLower = debaters.map((d) => d.last.toLowerCase()).filter(Boolean);
  const schoolLabel = team.school_display_name || team.schoolLabel || team.school_name || team.school || '';
  const hay = [
    team.schoolLabel,
    team.school,
    team.display_name,
    team.name,
    team.debater1_first,
    team.debater1_last,
    team.debater2_first,
    team.debater2_last,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return {
    teamNameLower,
    teamNameClean,
    displayLastClean,
    debaters,
    debaterLastsLower,
    schoolLabel,
    schoolNorm: getNormalizedSchool(schoolLabel),
    hay,
  };
}

function codeMatchesClean(cleanCode, team, precomputed) {
  if (!cleanCode || !team) return false;

  if (typeof team === 'string') {
    const normTeam = team.replace(/[^a-z0-9]/gi, '').toLowerCase();
    return normTeam === cleanCode || normTeam.endsWith(cleanCode);
  }
  if (typeof team !== 'object') return false;

  const nt = precomputed || getNormalizedTeam(team);
  if (nt.teamNameClean && nt.teamNameClean === cleanCode) return true;
  if (nt.displayLastClean && nt.displayLastClean === cleanCode) return true;

  // Check debater initials (forward & reversed order for 2-person teams; first+last or 2-letter last for 1-person)
  const debaters = nt.debaters;
  if (debaters.length >= 2) {
    const l1 = debaters[0].last.toLowerCase();
    const l2 = debaters[1].last.toLowerCase();
    if (l1 && l2) {
      const fwd = l1[0] + l2[0];
      const rev = l2[0] + l1[0];
      if (cleanCode === fwd || cleanCode === rev) return true;
      const twoFwd = l1.slice(0, 2) + l2.slice(0, 2);
      const twoRev = l2.slice(0, 2) + l1.slice(0, 2);
      if (cleanCode === twoFwd || cleanCode === twoRev) return true;
      if (cleanCode === `${l1}${l2}` || cleanCode === `${l2}${l1}`) return true;
    }
  } else if (debaters.length === 1) {
    const f1 = debaters[0].first.toLowerCase();
    const l1 = debaters[0].last.toLowerCase();
    if (f1 && l1 && (cleanCode === f1[0] + l1[0] || cleanCode === l1[0] + f1[0])) return true;
    if (l1 && (cleanCode === l1.slice(0, 2) || cleanCode === l1)) return true;
  }

  return false;
}

function codeMatches(code, team) {
  const cleanCode = String(code || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  return codeMatchesClean(cleanCode, team);
}

function schoolScore(tabSchool, schoolLabel) {
  return scoreNormalizedSchools(getNormalizedSchool(tabSchool), getNormalizedSchool(schoolLabel));
}

function pickTeam(opponent, teams) {
  const parsed = typeof opponent === 'string' ? parseOpponent(opponent) : (opponent || parseOpponent(''));
  if (!parsed || parsed.isBye || !Array.isArray(teams) || teams.length === 0) {
    return { best: null, candidates: [], confidence: 'none' };
  }

  const normParsedSchool = parsed.school ? getNormalizedSchool(parsed.school) : null;
  const cleanParsedCode = parsed.code ? String(parsed.code).replace(/[^a-z0-9]/gi, '').toLowerCase() : '';
  const parsedCodeLower = parsed.code ? parsed.code.toLowerCase() : '';
  const parsedNamesLower = parsed.names && parsed.names.length
    ? parsed.names.map((n) => n.toLowerCase())
    : null;

  const scored = [];
  for (const team of teams) {
    const nt = getNormalizedTeam(team);
    const sScore = normParsedSchool ? scoreNormalizedSchools(normParsedSchool, nt.schoolNorm) : 0;
    const codeOk = cleanParsedCode ? codeMatchesClean(cleanParsedCode, team, nt) : false;

    // Check debater last-name overlap if opponent had explicit names
    let nameMatches = 0;
    if (parsedNamesLower) {
      const teamLasts = nt.debaterLastsLower;
      for (const low of parsedNamesLower) {
        if (teamLasts.some((tl) => tl === low || (low.length >= 3 && tl.startsWith(low)))) nameMatches++;
      }
    }

    // Exact code match on team.name vs fallback initials match
    const exactNameCode = Boolean(parsedCodeLower && String(team.name || '').toLowerCase() === parsedCodeLower);
    let total = sScore;
    if (exactNameCode) total += 65;
    else if (codeOk) total += 55;
    if (nameMatches > 0) total += nameMatches * 35;

    if (total >= 40) {
      scored.push({
        team,
        score: total,
        schoolScore: sScore,
        codeMatch: codeOk,
        nameMatches,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || b.schoolScore - a.schoolScore);
  const top = scored[0] || null;
  let confidence = 'none';
  if (top) {
    if ((top.schoolScore >= 75 && (top.codeMatch || top.nameMatches > 0)) || top.score >= 130) {
      confidence = 'exact';
    } else if (top.score >= 90 || (top.schoolScore >= 55 && top.codeMatch)) {
      confidence = 'likely';
    } else if (top.score >= 45) {
      confidence = 'guess';
    }
  }

  return {
    best: top ? top.team : null,
    candidates: scored.slice(0, 8).map((s) => ({
      ...s.team,
      _score: s.score,
      _schoolScore: s.schoolScore,
      _codeMatch: s.codeMatch,
    })),
    confidence,
  };
}

// ---- Report Parsing (matches Card-Mirror plugin's report.mjs shape) ----

const REPORT_SPEECH_RE = /^\s*([12])\s*(AC|NC|AR|NR)\s*(?:--+|[-–—:])\s*(.*)$/i;
const REPORT_FILLER_RE = /^(all( down)?|same( as .*)?|everything else.*|x|-+)$/i;

function splitReportItems(text) {
  return String(text || '')
    .split(/,(?![^(]*\))/)
    .map((s) => s.replace(/\s+/g, ' ').trim().replace(/[.;:]+$/, '').trim())
    .filter((s) => s && !REPORT_FILLER_RE.test(s));
}

function parseReportResultLine(line) {
  const m = /^\[?([WL]{1,3})\]?(?![a-z/&'])/i.exec(String(line || '').trim());
  if (!m) return null;
  const letters = m[1].toUpperCase();
  const w = [...letters].filter((c) => c === 'W').length;
  return w * 2 > letters.length ? 'W' : 'L';
}

function decisionFromReport(report, side) {
  const text = stripHtml(report || '', { preserveNewlines: true }).replace(/\r\n?/g, '\n').trim();
  if (!text) return null;
  const lines = text.split('\n');
  for (const line of lines) {
    if (REPORT_SPEECH_RE.test(line)) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Match bracketed/standalone report decision lines: [W], [L], [WWL], [WLL], [WL], [BYE], W 2-1, L 1-2
    const bracketed = /^\[([^\]]+)\]\s*$/.exec(trimmed);
    const candidate = bracketed ? bracketed[1].trim() : trimmed;
    // Restrict unbracketed lines strictly so argument names aren't mistaken for decisions
    if (
      bracketed ||
      /^(?:[WL]{1,7}|W\s*\d+[-–]\d+|L\s*\d+[-–]\d+|\d+[-–]\d+\s*[WL]|BYE|W\s*\(?BYE\)?|W\s*\(?FFT\)?|L\s*\(?FFT\)?)$/i.test(candidate)
    ) {
      const dec = parseDecisionText(candidate, { side, source: 'report' });
      if (dec) return dec;
    }
  }
  return null;
}

function parseReport(report, side) {
  const out = { own: [], final: [], result: null };
  const text = stripHtml(report || '', { preserveNewlines: true }).replace(/\r\n?/g, '\n').trim();
  if (!text) return out;
  const normSide = normalizeSide(side);
  const mine = normSide === 'A' ? ['AC', 'AR'] : normSide === 'N' ? ['NC', 'NR'] : [];
  const lines = text.split('\n');
  for (const line of lines) {
    const m = REPORT_SPEECH_RE.exec(line);
    if (m) {
      const kind = m[2].toUpperCase();
      if (m[1] === '1' && kind === mine[0]) out.own.push(...splitReportItems(m[3]));
      if (m[1] === '2' && kind === mine[1]) out.final.push(...splitReportItems(m[3]));
    } else if (!out.result) {
      out.result = parseReportResultLine(line);
    }
  }
  return out;
}

// ---- Core HTTP Helper ----

function createFetchTimeout(externalSignal, timeoutMs = FETCH_TIMEOUT_MS) {
  if (!(timeoutMs > 0)) {
    return { signal: externalSignal, cleanup: () => {} };
  }
  if (!externalSignal && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(timeoutMs), cleanup: () => {} };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  const onExternalAbort = () => controller.abort(externalSignal.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason);
    } else if (typeof externalSignal.addEventListener === 'function') {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

async function caselistFetch(
  token,
  endpoint,
  {
    method = 'GET',
    body,
    headers = {},
    bucket = 'api',
    redirect = 'follow',
    fetchImpl = fetch,
    signal,
    timeoutMs,
  } = {}
) {
  if (!token) throw new Error('not_logged_in');
  const url = endpoint.startsWith('http') ? endpoint : `${CASELIST_BASE}${endpoint}`;
  const reqHeaders = {
    Accept: 'application/json',
    Cookie: `caselist_token=${token}`,
    Authorization: `Bearer ${token}`,
    'User-Agent': USER_AGENT,
    ...headers,
  };

  // Apply 20s timeout to read/GET/search calls; never time out POST/upload mutations
  const effectiveTimeout = timeoutMs !== undefined
    ? timeoutMs
    : (String(method).toUpperCase() === 'GET' ? FETCH_TIMEOUT_MS : 0);
  const { signal: effectiveSignal, cleanup } = createFetchTimeout(signal, effectiveTimeout);

  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: reqHeaders,
      body,
      redirect,
      signal: effectiveSignal,
    });
  } finally {
    cleanup();
  }

  updateRateLimitFromHeaders(bucket, res.headers, res.status);

  if (res.status === 401 || res.status === 403) {
    throw new Error('login_expired');
  }
  if (res.status === 429) {
    const err = new Error('rate_limited');
    err.waitMs = bucket === 'search' ? getSearchWaitMs() : 15_000;
    throw err;
  }

  return res;
}

async function caselistJson(token, endpoint, opts = {}) {
  const res = await caselistFetch(token, endpoint, opts);
  if (!res.ok) {
    throw new Error(`caselist_http_${res.status}`);
  }
  return res.json();
}

// ---- Rounds (API + Tabroom HTML Enrichment) ----

function normalizeApiRoundDecision(r, side) {
  if (!r || typeof r !== 'object') return null;
  if (r.decision && typeof r.decision === 'object' && r.decision.outcome) {
    return buildRoundDecision({ ...r.decision, source: r.decision.source || 'tabroom' });
  }
  const rawStr = r.decision ?? r.result ?? r.decision_str ?? r.outcome ?? r.ballot ?? '';
  if (typeof rawStr === 'string' && rawStr.trim()) {
    const parsed = parseDecisionText(rawStr, { side, source: 'tabroom' });
    if (parsed) return parsed;
  }
  if (typeof r.win === 'boolean') {
    return buildRoundDecision({
      outcome: r.win ? 'W' : 'L',
      ballotsWon: r.win ? 1 : 0,
      ballotsLost: r.win ? 0 : 1,
      ballots: [r.win ? 'W' : 'L'],
      source: 'tabroom',
    });
  }
  if (r.ballots_won != null && r.ballots_lost != null) {
    return decisionFromCounts(r.ballots_won, r.ballots_lost, { source: 'tabroom' });
  }
  if (/^bye$/i.test(String(r.side || '').trim()) || /^bye$/i.test(String(r.opponent || '').trim())) {
    return buildRoundDecision({ outcome: 'BYE', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' });
  }
  return null;
}

function normalizeApiRound(r, idx = 0) {
  const tournament = String(r.tournament || r.tourn_name || r.tourn || '').trim();
  const round = String(r.round || r.round_name || r.label || '').trim();
  const sideNorm = normalizeSide(r.side);
  const side = sideNorm === 'A' ? 'Aff' : sideNorm === 'N' ? 'Neg' : String(r.side || '').trim();
  const opponent = String(r.opponent || r.opp || r.opponent_code || '').trim();
  const judge = String(r.judge || r.judge_name || r.panel || '').trim();
  const judgeId = r.judge_person_id != null
    ? String(r.judge_person_id)
    : (r.judgeId != null ? String(r.judgeId) : null);
  const room = String(r.room || r.room_name || '').trim();
  const startTime = String(r.start_time || r.startTime || r.time || r.date || '').trim();
  const id = String(r.id || r.round_id || `cl:${tournament}|${round}|${opponent}|${idx}`);
  const decision = normalizeApiRoundDecision(r, side);
  return {
    id,
    tournament,
    round,
    side,
    opponent,
    judge,
    judgeId,
    room,
    startTime,
    current: Boolean(r.current),
    decision,
    decisionChecked: Boolean(decision),
  };
}

function roundMatchKey(r) {
  const t = String(r.tournament || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const rd = normalizeRoundName(r.round);
  const opp = String(r.opponent || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return { t, rd, opp };
}

function roundsLikelyMatch(a, b) {
  if (!a || !b) return false;
  if (a.tournament && b.tournament && !tournamentsLikelyMatch(a.tournament, b.tournament)) {
    return false;
  }
  const ka = roundMatchKey(a);
  const kb = roundMatchKey(b);
  if (ka.rd && kb.rd && ka.rd !== kb.rd) return false;
  if (ka.opp && kb.opp && (ka.opp === kb.opp || ka.opp.includes(kb.opp) || kb.opp.includes(ka.opp))) {
    return true;
  }
  if (a.tournament && b.tournament && tournamentsLikelyMatch(a.tournament, b.tournament) && ka.rd && kb.rd && ka.rd === kb.rd) {
    return true;
  }
  if (matchTabroomRoundDecision(a, [b])) {
    return true;
  }
  return false;
}

async function getRounds(
  auth,
  { store, fetchImpl = fetch, minGapMs = 350, retryBackoffMs = 900, maxHistoryFetches = 6, refresh = false } = {}
) {
  if (!auth || (!auth.caselistToken && !auth.tabroomCookies)) {
    throw new Error('not_logged_in');
  }

  let apiRounds = [];
  if (auth.caselistToken) {
    try {
      const data = await caselistJson(auth.caselistToken, '/tabroom/rounds?current=true', { fetchImpl });
      const list = Array.isArray(data) ? data : (Array.isArray(data?.rounds) ? data.rounds : []);
      apiRounds = list.map((r, i) => normalizeApiRound({ ...r, current: r.current ?? true }, i));
    } catch (err) {
      if (err.message === 'login_expired') throw err;
      apiRounds = [];
    }

    if (!apiRounds.length) {
      try {
        const data = await caselistJson(auth.caselistToken, '/tabroom/rounds', { fetchImpl });
        const list = Array.isArray(data) ? data : (Array.isArray(data?.rounds) ? data.rounds : []);
        apiRounds = list.map((r, i) => normalizeApiRound(r, i));
      } catch (err) {
        if (err.message === 'login_expired' && !auth.tabroomCookies) throw err;
      }
    }
  }

  // Enrich with Tabroom student HTML (room, judgeId, decisions, and past tournament history.mhtml records)
  let tabroomChecked = false;
  if (auth.tabroomCookies) {
    try {
      const res = await fetchTabroomPage(TABROOM_STUDENT_URL, {
        cookies: auth.tabroomCookies,
        fetchImpl,
        minGapMs,
        retryBackoffMs,
      });
      if (res.ok) {
        const html = await res.text();
        if (!isTabroomLoginWall(html, res.url || TABROOM_STUDENT_URL)) {
          tabroomChecked = true;
          const parsed = parseStudentRoundsHtml(html);

          for (const hr of parsed.rounds) {
            const match = apiRounds.find((ar) => roundsLikelyMatch(ar, hr));
            if (match) {
              if (!match.room && hr.room) match.room = hr.room;
              if (!match.judgeId && hr.judgeId) match.judgeId = hr.judgeId;
              if (!match.judge && hr.judge) match.judge = hr.judge;
              if (!match.startTime && hr.startTime) match.startTime = hr.startTime;
              if (!match.side && hr.side) match.side = hr.side;
              if (!match.decision && hr.decision) match.decision = hr.decision;
              if (hr.current) match.current = true;
              match.decisionChecked = true;
            } else if (hr.current || !apiRounds.length) {
              apiRounds.push({ ...hr, decision: hr.decision ?? null, decisionChecked: true });
            }
          }

          // For any rounds still without a decision, politely check matching past tournament history pages
          const undecidedRounds = apiRounds.filter((r) => !r.decision && r.tournament);
          if (undecidedRounds.length > 0 && Array.isArray(parsed.historyLinks) && parsed.historyLinks.length > 0) {
            const matchedLinks = [];
            const seenUrls = new Set();
            for (const ur of undecidedRounds) {
              const link = parsed.historyLinks.find(
                (hl) => hl.tournament && tournamentsLikelyMatch(ur.tournament, hl.tournament),
              );
              if (link && !seenUrls.has(link.url)) {
                seenUrls.add(link.url);
                matchedLinks.push(link);
              }
              if (matchedLinks.length >= maxHistoryFetches) break;
            }

            for (const link of matchedLinks) {
              try {
                const hist = await fetchStudentHistory(link, {
                  auth,
                  store,
                  fetchImpl,
                  minGapMs,
                  retryBackoffMs,
                  refresh,
                });
                if (!hist?.rounds?.length) continue;
                for (const ar of apiRounds) {
                  if (ar.decision) continue;
                  if (ar.tournament && link.tournament && !tournamentsLikelyMatch(ar.tournament, link.tournament)) {
                    continue;
                  }
                  const hit = matchTabroomRoundDecision(ar, hist.rounds, { sameTournamentContext: true });
                  if (hit) {
                    if (hit.decision) ar.decision = hit.decision;
                    if (!ar.room && hit.room) ar.room = hit.room;
                    if (!ar.judgeId && hit.judgeId) ar.judgeId = hit.judgeId;
                    if (!ar.judge && hit.judge) ar.judge = hit.judge;
                    if (!ar.side && hit.side) ar.side = hit.side;
                    ar.decisionChecked = true;
                  }
                }
              } catch (err) {
                if (err && (err.message === 'login_expired' || err.message === 'rate_limited')) {
                  break;
                }
              }
            }
          }
        }
      }
    } catch { /* Tabroom HTML enrichment is best-effort */ }
  }

  for (const r of apiRounds) {
    if (r.decision === undefined) r.decision = null;
    if (tabroomChecked) r.decisionChecked = true;
    else if (r.decisionChecked === undefined) r.decisionChecked = Boolean(r.decision);
  }

  const current = apiRounds.some((r) => r.current);
  return { current, rounds: apiRounds };
}

// ---- Caselists, Schools, Teams (1,500/15m bucket, cached on disk) ----

async function listCaselists(token, { archived = false } = {}, { store, fetchImpl = fetch } = {}) {
  const key = `caselists:${archived ? 'archived' : 'open'}`;
  if (store) {
    const cached = await store.getCache('meta', key);
    if (cached) return cached;
  }
  const data = await caselistJson(token, `/caselists?archived=${archived ? 'true' : 'false'}`, { fetchImpl });
  const list = Array.isArray(data) ? data : [];
  if (store) await store.setCache('meta', key, list);
  return list;
}

async function listSchools(token, caselist, { store, fetchImpl = fetch } = {}) {
  const c = String(caselist || '').trim();
  if (!c) throw new Error('missing_caselist');
  if (store) {
    const cached = await store.getCache('schools', c);
    if (cached) return cached;
  }
  const data = await caselistJson(token, `/caselists/${encodeURIComponent(c)}/schools`, { fetchImpl });
  const list = Array.isArray(data) ? data : [];
  if (store) await store.setCache('schools', c, list);
  return list;
}

async function listTeams(token, caselist, school, { store, fetchImpl = fetch } = {}) {
  const c = String(caselist || '').trim();
  const s = String(school || '').trim();
  if (!c || !s) throw new Error('missing_school');
  const key = `${c}/${s}`;
  if (store) {
    const cached = await store.getCache('teams', key);
    if (cached) return cached;
  }
  const data = await caselistJson(
    token,
    `/caselists/${encodeURIComponent(c)}/schools/${encodeURIComponent(s)}/teams`,
    { fetchImpl }
  );
  const list = Array.isArray(data) ? data : [];
  if (store) await store.setCache('teams', key, list);
  return list;
}

async function listTeamsDetailed(token, caselist, school, opts = {}) {
  const teams = await listTeams(token, caselist, school, opts);
  const schoolLabel = opts.schoolLabel || '';
  return teams.map((t) => ({
    ...t,
    caselist: t.caselist_name || t.caselist || caselist,
    school: t.school_name || t.school || school,
    schoolLabel: t.school_display_name || schoolLabel || t.school_name || school,
    teamLabel: t.display_name || t.name || '',
  }));
}

// ---- Zero-Search-Quota Team Search & Opponent Scout ----

async function searchTeamsZeroQuota(token, caselist, query, { store, fetchImpl = fetch, maxSchools = 6 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { teams: [], searchedSchools: 0, zeroQuota: true };

  const schools = await listSchools(token, caselist, { store, fetchImpl });
  const qLow = q.toLowerCase();
  const qTokens = qLow.split(/\s+/).filter(Boolean);

  // Score every school in memory (handles "Lexington AB" by also scoring without trailing code)
  const parsed = parseOpponent(q);
  const schoolPart = parsed.school || q;
  const normQ = getNormalizedSchool(q);
  const normSchoolPart = schoolPart === q ? normQ : getNormalizedSchool(schoolPart);
  const cleanParsedCode = parsed.code ? String(parsed.code).replace(/[^a-z0-9]/gi, '').toLowerCase() : '';

  const rankedSchools = [];
  for (const sc of schools) {
    const label = sc.display_name || sc.name || '';
    const slug = sc.name || '';
    const normLabel = getNormalizedSchool(label);
    let score = normQ ? scoreNormalizedSchools(normQ, normLabel) : 0;
    if (normSchoolPart && normSchoolPart !== normQ) {
      const partScore = scoreNormalizedSchools(normSchoolPart, normLabel);
      if (partScore > score) score = partScore;
    }
    const lowLabel = normLabel ? normLabel.lower : label.toLowerCase();
    const lowSlug = slug === label ? lowLabel : slug.toLowerCase();
    if (lowLabel.includes(qLow) || lowSlug.includes(qLow)) score = Math.max(score, 90);
    for (const tok of qTokens) {
      if (tok.length >= 2 && (lowLabel.includes(tok) || lowSlug.includes(tok))) {
        score = Math.max(score, 45);
      }
    }
    if (score > 0) rankedSchools.push({ sc, label, score });
  }
  rankedSchools.sort((a, b) => b.score - a.score);
  const topRankedSchools = rankedSchools.slice(0, maxSchools);

  const teamLists = await Promise.all(
    topRankedSchools.map(({ sc, label }) =>
      listTeamsDetailed(token, caselist, sc.name, { store, fetchImpl, schoolLabel: label }).catch(() => [])
    )
  );

  const allTeams = teamLists.flat();
  const scoredTeams = allTeams
    .map((t) => {
      const nt = getNormalizedTeam(t);
      let score = normSchoolPart ? scoreNormalizedSchools(normSchoolPart, getNormalizedSchool(t.schoolLabel)) : 0;
      if (nt.hay.includes(qLow)) score += 60;
      if (cleanParsedCode && codeMatchesClean(cleanParsedCode, t, nt)) score += 65;

      let tokHits = 0;
      for (const tok of qTokens) {
        if (nt.hay.includes(tok)) tokHits++;
      }
      score += tokHits * 20;
      if (qTokens.length > 1 && tokHits === qTokens.length) score += 35;

      return { team: t, score, tokHits };
    })
    .filter((x) => x.score >= 35 || x.tokHits > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 40)
    .map((x) => x.team);

  return {
    teams: scoredTeams,
    searchedSchools: topRankedSchools.length,
    zeroQuota: true,
  };
}

async function scoutOpponent(
  token,
  { caselist, opponent, includeTeam = false } = {},
  { store, fetchImpl = fetch, maxSchools = 6 } = {}
) {
  const parsed = parseOpponent(opponent);
  if (parsed.isBye || !parsed.school) {
    return { parsed, best: null, candidates: [], confidence: 'none', team: null, zeroQuota: true };
  }

  let targetCaselists = [];
  if (caselist && String(caselist).trim()) {
    targetCaselists = [String(caselist).trim()];
  } else {
    const open = await listCaselists(token, { archived: false }, { store, fetchImpl });
    targetCaselists = open
      .map((c) => c.name || c.caselist_name)
      .filter(Boolean)
      .slice(0, 6);
  }

  // Gather candidate schools across target caselists and rank globally
  const normTargetSchool = getNormalizedSchool(parsed.school);
  const schoolCandidates = [];
  await Promise.all(
    targetCaselists.map(async (cl) => {
      try {
        const schools = await listSchools(token, cl, { store, fetchImpl });
        for (const sc of schools) {
          const label = sc.display_name || sc.name || '';
          const score = scoreNormalizedSchools(normTargetSchool, getNormalizedSchool(label));
          if (score >= 35) {
            schoolCandidates.push({ caselist: cl, school: sc.name, schoolLabel: label, score });
          }
        }
      } catch { /* skip inaccessible caselist */ }
    })
  );

  schoolCandidates.sort((a, b) => b.score - a.score);
  const topSchools = schoolCandidates.slice(0, maxSchools);

  const teamLists = await Promise.all(
    topSchools.map((sc) =>
      listTeamsDetailed(token, sc.caselist, sc.school, {
        store,
        fetchImpl,
        schoolLabel: sc.schoolLabel,
      }).catch(() => [])
    )
  );

  const allTeams = teamLists.flat();
  const picked = pickTeam(parsed, allTeams);

  let fullTeam = null;
  if (includeTeam && picked.best && picked.confidence === 'exact') {
    try {
      fullTeam = await getTeam(token, picked.best.caselist, picked.best.school, picked.best.name, {
        store,
        fetchImpl,
        fallbackTeam: picked.best,
      });
    } catch {
      fullTeam = null;
    }
  }

  return {
    parsed,
    best: picked.best,
    candidates: picked.candidates,
    confidence: picked.confidence,
    team: fullTeam,
    zeroQuota: true,
  };
}

// ---- Team Details (Notes + Rounds + Cites) & Local Index Population ----

function normalizeTeamNotes(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n?/g, '\n').trim();
}

// Matches openCaselist's GET .../rounds SQL ordering (server/v1/controllers/rounds/getRounds.js):
// tournament ascending (case-insensitive UCA), then round stage (prelims -> quads -> triples ->
// doubles -> octas -> quarters -> semis -> finals -> other), then extracted unsigned round number
// (with non-numeric rounds first, matching MySQL NULLS FIRST), then round label ascending.
const CASELIST_COLLATOR = new Intl.Collator('en', { sensitivity: 'base' });

function roundRecencyValue(r) {
  const ts = Date.parse(r.updated_at || r.created_at || r.date || '');
  if (Number.isFinite(ts)) return ts;
  const idNum = Number(r.round_id || r.id || 0);
  return Number.isFinite(idNum) ? idNum : 0;
}

function caselistRoundStageRank(roundStr) {
  const s = String(roundStr ?? '').trim().toLowerCase();
  if (/^(r|rd|round)?[ .#-]*[0-9]+$/.test(s)) return 1;
  if (/quad/.test(s)) return 2;
  if (/trip/.test(s)) return 3;
  if (/doub|dbl|^do$/.test(s)) return 4;
  if (/oct|^of$/.test(s)) return 5;
  if (/quar|qtr|^qf$/.test(s)) return 6;
  if (/semi|^sf$/.test(s)) return 7;
  if (/final|^f$/.test(s)) return 8;
  return 9;
}

function caselistRoundNumber(roundStr) {
  const m = String(roundStr ?? '').match(/[0-9]+/);
  return m ? Number(m[0]) : null;
}

function compareCaselistRounds(a, b) {
  const tournA = String(a?.tournament ?? '');
  const tournB = String(b?.tournament ?? '');
  const tCmp = CASELIST_COLLATOR.compare(tournA, tournB);
  if (tCmp !== 0) return tCmp;

  const roundA = String(a?.round ?? '');
  const roundB = String(b?.round ?? '');
  const stageDiff = caselistRoundStageRank(roundA) - caselistRoundStageRank(roundB);
  if (stageDiff !== 0) return stageDiff;

  const numA = caselistRoundNumber(roundA);
  const numB = caselistRoundNumber(roundB);
  if (numA !== numB) {
    if (numA === null) return -1;
    if (numB === null) return 1;
    return numA - numB;
  }

  return CASELIST_COLLATOR.compare(roundA, roundB);
}

function sortCaselistRounds(rounds) {
  if (!Array.isArray(rounds)) return [];
  return rounds.slice().sort(compareCaselistRounds);
}

async function getTeam(
  token,
  caselist,
  school,
  team,
  { store, fetchImpl = fetch, refresh = false, fallbackTeam = null } = {}
) {
  const c = String(caselist || '').trim();
  const s = String(school || '').trim();
  const t = String(team || '').trim();
  if (!c || !s || !t) throw new Error('missing_team_params');

  const cacheKey = `${c.toLowerCase()}/${s.toLowerCase()}/${t.toLowerCase()}`;
  if (!refresh && store && typeof store.getCache === 'function') {
    const cached = await store.getCache('team', cacheKey);
    if (cached && Array.isArray(cached.rounds) && Array.isArray(cached.cites)) {
      return cached;
    }
  }

  const base = `/caselists/${encodeURIComponent(c)}/schools/${encodeURIComponent(s)}/teams/${encodeURIComponent(t)}`;
  const catchNonAuth = (fallback) => (err) => {
    if (err && (err.message === 'login_expired' || err.message === 'not_logged_in')) throw err;
    return fallback;
  };

  let teamOk = false;
  let roundsOk = false;
  let citesOk = false;

  const [rawTeam, rawRounds, rawCites] = await Promise.all([
    caselistJson(token, base, { fetchImpl })
      .then((res) => { teamOk = true; return res; })
      .catch(catchNonAuth(null)),
    caselistJson(token, `${base}/rounds`, { fetchImpl })
      .then((res) => { roundsOk = true; return res; })
      .catch(catchNonAuth([])),
    caselistJson(token, `${base}/cites`, { fetchImpl })
      .then((res) => { citesOk = true; return res; })
      .catch(catchNonAuth([])),
  ]);

  const rawTeamObj = rawTeam && typeof rawTeam === 'object' && !Array.isArray(rawTeam) ? rawTeam : null;
  let teamInfo = rawTeamObj;
  if (rawTeamObj && fallbackTeam && typeof fallbackTeam === 'object') {
    teamInfo = {
      ...fallbackTeam,
      ...rawTeamObj,
      // Live team record is authoritative for notes even when cleared or archived
      notes: rawTeamObj.notes ?? '',
    };
  } else if (!teamInfo && fallbackTeam && typeof fallbackTeam === 'object') {
    teamInfo = fallbackTeam;
  }
  if (!teamInfo && store && typeof store.getCache === 'function') {
    const cachedSchoolTeams = await store.getCache('teams', `${c}/${s}`).catch(() => null);
    if (Array.isArray(cachedSchoolTeams)) {
      const low = t.toLowerCase();
      teamInfo = cachedSchoolTeams.find((item) => String(item?.name || item?.team || '').toLowerCase() === low) || null;
    }
  }

  const notes = normalizeTeamNotes(teamInfo?.notes);
  const roundsList = Array.isArray(rawRounds) ? rawRounds : [];
  const citesList = Array.isArray(rawCites) ? rawCites : [];

  const rounds = roundsList
    .map((r) => ({
      ...r,
      parsedReport: parseReport(r.report, r.side),
      decision: decisionFromReport(r.report, r.side),
    }))
    .sort(compareCaselistRounds);

  // Index rounds and cites into local searchable wiki index
  if (store && typeof store.upsertLocalEntries === 'function') {
    const entries = [];
    for (const r of rounds) {
      const rid = r.round_id || r.id || `${r.tournament || ''}_${r.round || ''}_${r.side || ''}`;
      entries.push({
        id: `round:${c}/${s}/${t}/${rid}`,
        kind: 'round',
        caselist: c,
        caselistLabel: r.caselist_display_name || c,
        school: s,
        schoolLabel: r.school_display_name || s,
        team: t,
        teamLabel: r.team_display_name || `${s} ${t}`,
        title: `${r.tournament || 'Round'} ${r.round || ''} (${r.side || ''})`.replace(/\s+/g, ' ').trim(),
        snippet: (r.parsedReport?.own?.length ? r.parsedReport.own.join(', ') : '') || stripHtml(r.report || ''),
        opponent: r.opponent || '',
        judge: r.judge || '',
        side: r.side || '',
        tournament: r.tournament || '',
        round: r.round || '',
        path: r.opensource || r.path || '',
        updatedAt: roundRecencyValue(r) || Date.now(),
      });
    }
    for (const ci of citesList) {
      const cid = ci.cite_id || ci.id || `${ci.title || ''}_${ci.round_id || ''}`;
      entries.push({
        id: `cite:${c}/${s}/${t}/${cid}`,
        kind: 'cite',
        caselist: c,
        caselistLabel: ci.caselist_display_name || c,
        school: s,
        schoolLabel: ci.school_display_name || s,
        team: t,
        teamLabel: ci.team_display_name || `${s} ${t}`,
        title: ci.title || 'Cite',
        snippet: stripHtml(ci.cites || ci.text || ''),
        opponent: ci.opponent || '',
        judge: ci.judge || '',
        side: ci.side || '',
        tournament: ci.tournament || '',
        round: ci.round || '',
        path: ci.opensource || ci.path || '',
        updatedAt: Date.parse(ci.updated_at || ci.created_at || '') || Date.now(),
      });
    }
    if (entries.length) await store.upsertLocalEntries(entries);
  }

  const result = {
    caselist: c,
    school: s,
    team: t,
    notes,
    teamInfo,
    rounds,
    cites: citesList,
  };

  if ((teamOk || roundsOk || citesOk) && store && typeof store.setCache === 'function') {
    await store.setCache('team', cacheKey, result);
  }

  return result;
}

// ---- Sync /recent + /openev into Local Index (1,500/15m bucket!) ----

async function syncRecentAndOpenEv(token, { caselist, year } = {}, { store, fetchImpl = fetch } = {}) {
  const entries = [];
  let recentCount = 0;
  let openevCount = 0;

  const tasks = [];
  if (caselist && String(caselist).trim()) {
    const c = String(caselist).trim();
    tasks.push(
      caselistJson(token, `/caselists/${encodeURIComponent(c)}/recent`, { fetchImpl })
        .then((data) => {
          const list = Array.isArray(data) ? data : [];
          recentCount = list.length;
          for (const r of list) {
            const school = r.school_name || r.school || '';
            const team = r.team_name || r.team || '';
            const rid = r.round_id || r.id || `${school}_${team}_${r.tournament || ''}_${r.round || ''}`;
            entries.push({
              id: `recent:${c}/${rid}`,
              kind: 'recent',
              caselist: c,
              caselistLabel: r.caselist_display_name || c,
              school,
              schoolLabel: r.school_display_name || school,
              team,
              teamLabel: r.team_display_name || `${r.school_display_name || school} ${team}`.trim(),
              title: r.title || `${r.tournament || 'Recent'} ${r.round || ''} (${r.side || ''})`.replace(/\s+/g, ' ').trim(),
              snippet: stripHtml(r.report || r.cites || ''),
              opponent: r.opponent || '',
              judge: r.judge || '',
              side: r.side || '',
              tournament: r.tournament || '',
              round: r.round || '',
              path: r.opensource || r.path || '',
              updatedAt: Date.parse(r.updated_at || r.created_at || '') || Date.now(),
            });
          }
        })
        .catch(() => {})
    );
  }

  const openEvEndpoint = year ? `/openev?year=${encodeURIComponent(String(year))}` : '/openev';
  tasks.push(
    caselistJson(token, openEvEndpoint, { fetchImpl })
      .then((data) => {
        const list = Array.isArray(data) ? data : [];
        openevCount = list.length;
        for (const ev of list) {
          const eid = ev.openev_id || ev.id || ev.path || ev.name || Math.random().toString(36).slice(2);
          entries.push({
            id: `openev:${eid}`,
            kind: 'openev',
            caselist: 'openev',
            caselistLabel: `OpenEv ${ev.year || year || ''}`.trim(),
            school: ev.camp || '',
            schoolLabel: ev.camp || 'OpenEv',
            team: ev.lab || '',
            teamLabel: ev.camp ? `${ev.camp}${ev.lab ? ` (${ev.lab})` : ''}` : 'OpenEv',
            title: ev.name || ev.title || path.basename(ev.path || 'OpenEv File'),
            snippet: [ev.tags, ev.camp, ev.lab, ev.year].filter(Boolean).join(' · '),
            opponent: '',
            judge: '',
            side: '',
            tournament: ev.camp || '',
            round: '',
            path: ev.path || '',
            updatedAt: Date.parse(ev.updated_at || ev.created_at || '') || Date.now(),
          });
        }
      })
      .catch(() => {})
  );

  await Promise.all(tasks);

  let totalIndexed = 0;
  if (store && typeof store.upsertLocalEntries === 'function') {
    const res = await store.upsertLocalEntries(entries);
    totalIndexed = res.total;
  }

  return { recentCount, openevCount, totalIndexed };
}

// ---- Rate-Limit-Proof Live Wiki Search ----

function formatSearchQuery(query) {
  const trimmed = String(query || '').trim();
  if (!trimmed) return '';
  // Respect explicit Solr operators: quotes, wildcards, field queries, grouping, boolean operators
  if (/["*~():]/.test(trimmed) || /\b(?:AND|OR|NOT)\b/.test(trimmed)) {
    return trimmed;
  }
  if (/\s+/.test(trimmed)) {
    return `"${trimmed}"`;
  }
  return trimmed;
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(true); return; }
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(true);
    };
    const cleanup = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function cleanSnippet(s) {
  return stripHtml(String(s || ''))
    .replace(/\[bookmark: [^\]]*\]/g, '')
    .replace(/\\([^\s\w])/g, '$1')
    .replace(/(^|\s)#+(?=\s)|\*+/g, '$1')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,;:]+/, '')
    .trim();
}

function normalizeSearchHit(raw, idx = 0) {
  const type = raw.type === 'cite' ? 'cite' : 'file';
  const downloadPath = type === 'file'
    ? String(raw.download_path || raw.download_url || raw.opensource || '').trim()
    : '';
  const where = String(raw.download_path || raw.path || '').split('/')[0];
  const caselist = String(raw.caselist || raw.shard || raw.caselist_name || where || '').trim();
  const caselistLabel = String(raw.caselist_display_name || caselist).trim();
  const school = String(raw.school || raw.school_name || '').trim();
  const team = String(raw.team || raw.team_name || '').trim();
  const teamLabel = String(raw.team_display_name || `${raw.school_display_name || school} ${team}`.trim()).trim();
  const title = cleanSnippet(raw.title || raw.name || (downloadPath ? path.basename(downloadPath) : '') || 'Match');
  const snippet = cleanSnippet(raw.snippet || raw.highlight || raw.content || raw.text || '');
  const id = String(
    (type === 'file' ? downloadPath : (raw.path || raw.cite_id)) ||
    raw.id ||
    `${type}:${caselist}/${school}/${team}/${title}:${idx}`
  );
  return {
    id,
    type,
    source: 'live',
    caselist,
    caselistLabel,
    school,
    team,
    teamLabel,
    title,
    snippet,
    path: downloadPath || null,
  };
}

let activeSearchController = null;

function cancelSearch() {
  if (activeSearchController) {
    activeSearchController.abort();
    activeSearchController = null;
    return true;
  }
  return false;
}

async function searchWiki(
  token,
  { query, caselists = [], includeLocal = true, onProgress, signal } = {},
  { store, fetchImpl = fetch } = {}
) {
  const rawQuery = String(query || '').trim();
  if (!rawQuery) {
    return {
      hits: [],
      localHits: [],
      fromCache: false,
      full: true,
      capped: false,
      rateLimit: getRateLimitStatus(),
      stopped: false,
    };
  }

  const caselistList = Array.from(
    new Set((Array.isArray(caselists) ? caselists : []).map((c) => String(c || '').trim()).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  // 1. Instant zero-quota local index hits
  let localHits = [];
  if (includeLocal && store && typeof store.searchLocalIndex === 'function') {
    const localRes = await store.searchLocalIndex({ query: rawQuery, caselists: caselistList });
    localHits = localRes.hits || [];
  }

  const formatted = formatSearchQuery(rawQuery);
  const cacheKey = `${formatted.toLowerCase()}::${caselistList.map((c) => c.toLowerCase()).join(',')}`;

  // 2. Check 30m disk cache first -> 0 quota!
  if (store && typeof store.getCache === 'function') {
    const cached = await store.getCache('search', cacheKey);
    if (cached && Array.isArray(cached.hits)) {
      const rateLimit = getRateLimitStatus();
      onProgress?.({
        status: 'done',
        hits: cached.hits,
        localHits,
        fromCache: true,
        rateLimit,
        done: 1,
        total: 1,
        waitingMs: 0,
      });
      return {
        hits: cached.hits,
        localHits,
        fromCache: true,
        full: cached.full !== false,
        capped: Boolean(cached.capped),
        rateLimit,
        stopped: false,
      };
    }
  }

  // Prepare abort controller linked to cancelSearch() and optional external signal
  if (activeSearchController) activeSearchController.abort();
  const controller = new AbortController();
  activeSearchController = controller;
  const externalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', externalAbort, { once: true });
  }

  // Build shard groups: multi-shard OR reduces 4/min calls dramatically
  const queue = [];
  if (caselistList.length === 0) {
    queue.push([]); // global search (no shard param)
  } else {
    for (let i = 0; i < caselistList.length; i += MAX_SHARDS_PER_GROUP) {
      queue.push(caselistList.slice(i, i + MAX_SHARDS_PER_GROUP));
    }
  }

  const hits = [];
  const seenKeys = new Set();
  let done = 0;
  let total = queue.length;
  let capped = false;
  let stopped = false;

  const emit = (status, waitingMs = 0) => {
    onProgress?.({
      status,
      hits: hits.slice(),
      localHits,
      rateLimit: getRateLimitStatus(),
      done,
      total,
      waitingMs,
    });
  };

  emit('searching', 0);

  try {
    while (queue.length > 0) {
      if (controller.signal.aborted) {
        stopped = true;
        break;
      }

      const group = queue.shift();

      // Wait cleanly for rate-limit slot before firing
      let waitMs = getSearchWaitMs();
      if (waitMs > 0) {
        emit('waiting', waitMs);
        const aborted = await sleepAbortable(waitMs, controller.signal);
        if (aborted) {
          stopped = true;
          break;
        }
      }

      const shardExpr = group.length === 0
        ? ''
        : group.length === 1
          ? group[0]
          : `(${group.join(' OR ')})`;

      const qs = new URLSearchParams({ q: formatted });
      if (shardExpr) qs.set('shard', shardExpr);
      const endpoint = `/search?${qs.toString()}`;

      let rows = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        recentSearches.push(Date.now());
        try {
          const data = await caselistJson(token, endpoint, {
            bucket: 'search',
            fetchImpl,
            signal: controller.signal,
          });
          rows = Array.isArray(data)
            ? data
            : Array.isArray(data?.docs)
              ? data.docs
              : Array.isArray(data?.results)
                ? data.results
                : [];
          break;
        } catch (err) {
          if (controller.signal.aborted || err.name === 'AbortError') {
            stopped = true;
            break;
          }
          if (err.message === 'rate_limited' && attempt === 0) {
            const backoff = err.waitMs || getSearchWaitMs() || 15_000;
            emit('waiting', backoff);
            const aborted = await sleepAbortable(backoff, controller.signal);
            if (aborted) {
              stopped = true;
              break;
            }
            continue;
          }
          throw err;
        }
      }

      if (stopped || rows === null) break;

      // Adaptive heavy-shard splitting: if a multi-shard group hit Solr's 100-row cap, split in half
      if (rows.length >= SEARCH_ROW_CAP && group.length > 1) {
        const mid = Math.ceil(group.length / 2);
        const left = group.slice(0, mid);
        const right = group.slice(mid);
        queue.unshift(left, right);
        total += 1; // replacing 1 group with 2 -> net +1
        emit('splitting', 0);
        continue;
      }

      if (rows.length >= SEARCH_ROW_CAP) {
        capped = true;
      }

      for (let i = 0; i < rows.length; i++) {
        const norm = normalizeSearchHit(rows[i], hits.length + i);
        const dedupKey = norm.path
          ? `p:${norm.path.toLowerCase()}`
          : `k:${norm.caselist}|${norm.school}|${norm.team}|${norm.title}|${norm.snippet.slice(0, 80)}`.toLowerCase();
        if (!seenKeys.has(dedupKey)) {
          seenKeys.add(dedupKey);
          hits.push(norm);
        }
      }

      done++;
      emit(queue.length > 0 ? 'searching' : 'done', 0);
    }
  } finally {
    if (activeSearchController === controller) activeSearchController = null;
    if (signal) signal.removeEventListener('abort', externalAbort);
  }

  const full = !stopped && !capped;
  if (!stopped && store && typeof store.setCache === 'function') {
    await store.setCache('search', cacheKey, { hits, full, capped });
  }

  const rateLimit = getRateLimitStatus();
  if (stopped) emit('cancelled', 0);
  else emit('done', 0);

  return {
    hits,
    localHits,
    fromCache: false,
    full,
    capped,
    rateLimit,
    stopped,
  };
}

// ---- Download & Upload ----

function validateDownloadPath(filePath) {
  const p = String(filePath || '').trim();
  if (!p) throw new Error('bad_download_path');
  if (p.includes('\0')) throw new Error('bad_download_path');
  const segments = p.replace(/\\/g, '/').split('/');
  if (segments.some((seg) => seg === '..')) throw new Error('bad_download_path');
  return p;
}

function filenameFromDisposition(header, fallbackPath) {
  if (header) {
    const starMatch = header.match(/filename\*=UTF-8''([^;\r\n]+)/i);
    if (starMatch) {
      try { return path.basename(decodeURIComponent(starMatch[1].trim())); } catch { /* fallback */ }
    }
    const plainMatch = header.match(/filename=["']?([^"';\r\n]+)["']?/i);
    if (plainMatch) return path.basename(plainMatch[1].trim());
  }
  const base = path.basename(String(fallbackPath || '').replace(/\\/g, '/'));
  return base || 'download.docx';
}

async function downloadOpenSource(token, filePath, { fetchImpl = fetch } = {}) {
  const cleanPath = validateDownloadPath(filePath);
  const res = await caselistFetch(token, `/download?path=${encodeURIComponent(cleanPath)}`, {
    headers: { Accept: 'application/octet-stream, */*' },
    fetchImpl,
  });
  if (!res.ok) {
    throw new Error(`download_http_${res.status}`);
  }
  const filename = filenameFromDisposition(readHeader(res.headers, 'content-disposition'), cleanPath);
  const buf = await res.arrayBuffer();
  return { filename, data: new Uint8Array(buf) };
}

const ALLOWED_UPLOAD_EXTENSIONS = new Set(['.docx', '.doc', '.pdf', '.rtf', '.txt']);

function isPfEvent(caselist, event) {
  const ev = String(event || '').trim().toLowerCase();
  if (ev) return ev === 'pf' || ev === 'public forum' || ev.includes('public forum');
  const cl = String(caselist || '').trim().toLowerCase();
  return /^(?:hs|ms|college|open)?pf\d*$/.test(cl) || cl.includes('hspf');
}

function displayCaselistSide(side, { caselist, event } = {}) {
  const norm = normalizeSide(side);
  const pf = isPfEvent(caselist, event);
  if (norm === 'A') return pf ? 'Pro' : 'Aff';
  if (norm === 'N') return pf ? 'Con' : 'Neg';
  return String(side || '').trim();
}

function formatCaselistRoundName(round) {
  const rd = String(round || '').trim().replace(/[/\\]+/g, '');
  if (!rd) return '';
  if (rd === 'All') return 'All-Rounds';
  const named = Number.parseInt(rd, 10) ? `Round ${rd}` : rd;
  return named.replaceAll(' ', '-');
}

function extractAllowedExtension(filename, fallback = '.docx') {
  const raw = path.basename(String(filename || '').replace(/\\/g, '/')).trim();
  const ext = path.extname(raw).toLowerCase();
  if (ALLOWED_UPLOAD_EXTENSIONS.has(ext)) return ext;
  return fallback;
}

/**
 * Build openCaselist's exact server-side open-source filename (matching `postRound.js`):
 * `${school}-${team}-${displaySide(side, event)}-${tourn}-${roundPart}${ext}`.
 */
function formatCaselistFilename({ caselist, event, school, team, side, tournament, round, filename } = {}) {
  const s = String(school || '').trim().replace(/[/\\]+/g, '');
  const t = String(team || '').trim().replace(/[/\\]+/g, '');
  const sideLabel = displayCaselistSide(side, { caselist, event });
  const tourn = String(tournament || '')
    .trim()
    .replaceAll('/', '')
    .replaceAll('\\', '')
    .replaceAll('  ', ' ')
    .replaceAll(' ', '-');
  const rd = formatCaselistRoundName(round);
  const ext = extractAllowedExtension(filename, '.docx');
  const parts = [s, t, sideLabel, tourn, rd].filter(Boolean);
  if (parts.length === 0) return `round${ext}`;
  return `${parts.join('-')}${ext}`;
}

async function uploadRound(
  token,
  { caselist, event, school, team, tournament, round, side, opponent, judge, report, filename, data } = {},
  { fetchImpl = fetch } = {}
) {
  const c = String(caselist || '').trim();
  const s = String(school || '').trim();
  const t = String(team || '').trim();
  const tourn = String(tournament || '').trim();
  const rd = String(round || '').trim();
  const normSide = normalizeSide(side);

  if (!c || !s || !t || !tourn || !rd || !normSide) {
    throw new Error('bad_upload_request');
  }

  let bytes = null;
  let safeFilename = '';
  if (data != null) {
    if (data instanceof Uint8Array) bytes = data;
    else if (Buffer.isBuffer(data)) bytes = new Uint8Array(data);
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else throw new Error('bad_upload_request');

    if (bytes.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error('file_too_large');
    }
    safeFilename = formatCaselistFilename({
      caselist: c,
      event,
      school: s,
      team: t,
      side: normSide,
      tournament: tourn,
      round: rd,
      filename,
    });
  }

  const body = {
    tournament: tourn,
    side: normSide,
    round: rd,
    opponent: String(opponent || '').trim(),
    judge: String(judge || '').trim(),
    report: String(report || '').trim(),
  };
  if (bytes) {
    body.opensource = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    body.filename = safeFilename;
  }

  const endpoint = `/caselists/${encodeURIComponent(c)}/schools/${encodeURIComponent(s)}/teams/${encodeURIComponent(t)}/rounds`;
  let res;
  try {
    res = await caselistFetch(token, endpoint, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/plain, */*' },
      redirect: 'manual',
      fetchImpl,
      timeoutMs: 0, // Never time out or retry disclosure uploads
    });
  } catch (err) {
    if (err && (err.message === 'login_expired' || err.message === 'not_logged_in')) throw err;
    throw new Error('upload_unknown');
  }

  if (res.status >= 200 && res.status < 300) {
    return {
      ok: true,
      filename: safeFilename,
      teamUrl: `${CASELIST_WEB_BASE}/${encodeURIComponent(c)}/${encodeURIComponent(s)}/${encodeURIComponent(t)}`,
    };
  }

  if (res.status >= 500 || (res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
    throw new Error('upload_unknown');
  }

  let reason = `http_${res.status}`;
  try {
    const txt = await res.text();
    try {
      const parsed = JSON.parse(txt);
      reason = parsed.message || parsed.error || txt || reason;
    } catch {
      reason = txt || reason;
    }
  } catch { /* keep http_status */ }
  throw new Error(`caselist_rejected:${String(reason).slice(0, 200)}`);
}

module.exports = {
  CASELIST_BASE,
  SEARCH_WINDOW_MS,
  MAX_UPLOAD_BYTES,
  getRateLimitStatus,
  resetRateLimiter,
  updateRateLimitFromHeaders,
  normalizeSide,
  parseOpponent,
  codeMatches,
  schoolScore,
  pickTeam,
  parseReport,
  decisionFromReport,
  roundsLikelyMatch,
  caselistRoundStageRank,
  compareCaselistRounds,
  sortCaselistRounds,
  formatSearchQuery,
  getRounds,
  listCaselists,
  listSchools,
  listTeams,
  listTeamsDetailed,
  searchTeamsZeroQuota,
  scoutOpponent,
  getTeam,
  syncRecentAndOpenEv,
  searchWiki,
  cancelSearch,
  downloadOpenSource,
  formatCaselistFilename,
  uploadRound,
};
