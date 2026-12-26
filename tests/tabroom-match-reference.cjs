// Tabroom round matching exactly as it was before tournament names were cleaned up once and cached
// (copied verbatim from electron/debate/tabroom.cjs at 901f84bc). tests/tabroom-match.test.ts checks the
// cached matcher picks the same rounds as this one. Unchanged helpers come from the live module.
const { normalizeRoundName, normalizeDisplaySide } = require('../electron/debate/tabroom.cjs');

const TOURN_STOP_WORDS = new Set([
  'the', 'of', 'at', 'and', 'for', 'in', 'to', 'a', 'an',
  'tournament', 'invitational', 'classic', 'speech', 'debate', 'forensics', 'forensic',
  'national', 'nationals', 'annual', 'high', 'school', 'hs', 'open', 'championship', 'championships',
  'memorial', 'cup', 'round', 'robin',
]);

const TOURN_ALIASES = [
  ['toc', 'tournament of champions'],
  ['uk', 'university of kentucky'],
  ['ukso', 'uk season opener'],
  ['nsda', 'national speech debate'],
  ['cal', 'berkeley'],
  ['uc berkeley', 'berkeley'],
  ['gds', 'georgetown day'],
  ['mba', 'montgomery bell'],
  ['ndt', 'national debate tournament'],
];

function extractYearFromText(str) {
  const m = /\b(20\d{2})\b/.exec(String(str || ''));
  return m ? Number(m[1]) : null;
}

function expandTournamentText(raw) {
  let s = String(raw || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/\b20\d{2}\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  for (const [shortForm, longForm] of TOURN_ALIASES) {
    const re = new RegExp(`\\b${shortForm.replace(/\s+/g, '\\s+')}\\b`, 'g');
    if (re.test(s) && !s.includes(longForm)) {
      s = `${s} ${longForm}`;
    }
  }
  return s.replace(/\s+/g, ' ').trim();
}

function tournamentCoreTokens(raw) {
  const expanded = expandTournamentText(raw);
  const toks = expanded.split(/\s+/).filter(Boolean);
  const core = toks.filter((t) => !TOURN_STOP_WORDS.has(t) && t.length >= 2);
  return core.length ? Array.from(new Set(core)) : Array.from(new Set(toks));
}

function scoreTournamentName(query, candidate, { seasonYear = null, candidateDate = '' } = {}) {
  const rawQ = String(query || '').trim();
  const rawC = String(candidate || '').trim();
  if (!rawQ || !rawC) return 0;

  const qYear = extractYearFromText(rawQ);
  const cYear = extractYearFromText(rawC) || extractYearFromText(candidateDate);

  // Explicit conflicting years (e.g. "TOC 2026" vs "TOC 2024")
  if (qYear && cYear && Math.abs(qYear - cYear) > 1) return 0;

  const qClean = rawQ.toLowerCase().replace(/\b20\d{2}\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const cClean = rawC.toLowerCase().replace(/\b20\d{2}\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

  let score = 0;
  if (qClean && cClean && qClean === cClean) {
    score = 100;
  } else {
    const qToks = tournamentCoreTokens(rawQ);
    const cToks = tournamentCoreTokens(rawC);
    if (!qToks.length || !cToks.length) return 0;

    const qJoined = qToks.join(' ');
    const cJoined = cToks.join(' ');
    if (qJoined === cJoined) {
      score = 96;
    } else if (qJoined.length >= 4 && cJoined.includes(qJoined)) {
      score = 86;
    } else if (cJoined.length >= 4 && qJoined.includes(cJoined)) {
      score = 84;
    } else {
      let matched = 0;
      for (const qt of qToks) {
        let best = 0;
        for (const ct of cToks) {
          if (qt === ct) { best = 1; break; }
          if (qt.length >= 4 && ct.length >= 4 && (ct.startsWith(qt) || qt.startsWith(ct))) {
            if (0.8 > best) best = 0.8;
          }
        }
        matched += best;
      }
      if (matched === 0) return 0;
      const recall = matched / qToks.length;
      const precision = matched / cToks.length;
      const f1 = (2 * recall * precision) / (recall + precision);
      score = Math.round(Math.max(recall * 78, f1 * 85));
    }
  }

  // Year / season bonus or penalty
  if (qYear && cYear) {
    if (qYear === cYear) score += 15;
    else score -= 30;
  } else if (seasonYear && cYear) {
    // Debate season e.g. hspf26 runs Aug 2025 – Jul 2026
    if (cYear === seasonYear || cYear === seasonYear - 1) score += 10;
    else score -= Math.min(40, Math.abs(cYear - seasonYear) * 15);
  }

  return Math.max(0, score);
}

function tournamentsLikelyMatch(a, b) {
  return scoreTournamentName(a, b) >= 55;
}

const ENTRY_SCHOOL_STOP = new Set([
  'the', 'of', 'at', 'and', 'for', 'in',
  'hs', 'high', 'school', 'prep', 'preparatory', 'academy', 'college', 'university', 'univ',
  'debate', 'team', 'speech', 'forensics', 'senior', 'sr', 'charter', 'day', 'country',
  'public', 'regional', 'area', 'central', 'community',
]);

function normSchoolTokens(raw) {
  const toks = String(raw || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const core = toks.filter((t) => !ENTRY_SCHOOL_STOP.has(t));
  return core.length ? core : toks;
}

function quickSchoolScore(a, b) {
  const ta = normSchoolTokens(a);
  const tb = normSchoolTokens(b);
  if (!ta.length || !tb.length) return 0;
  const ja = ta.join(' ');
  const jb = tb.join(' ');
  if (ja === jb) return 100;
  const ca = ta.join('');
  const cb = tb.join('');
  if (ca === cb) return 96;
  if (ja.length >= 4 && jb.includes(ja)) return 85;
  if (jb.length >= 4 && ja.includes(jb)) return 83;
  let hits = 0;
  for (const x of ta) {
    if (tb.some((y) => x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x))))) hits++;
  }
  if (!hits) return 0;
  return Math.round(((2 * hits) / (ta.length + tb.length)) * 80);
}

function judgeLastNames(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const parts = s.split(/\s*(?:,|;|\/|\band\b|&)\s*/i).map((p) => p.trim()).filter(Boolean);
  const out = new Set();
  for (const p of parts) {
    const toks = p.replace(/[^a-z\s'-]/gi, ' ').trim().split(/\s+/).filter(Boolean);
    if (!toks.length) continue;
    // Include both first and last tokens since Tabroom uses "Last, First" while Caselist uses "First Last"
    for (const tok of [toks[0], toks[toks.length - 1]]) {
      const clean = tok.toLowerCase();
      if (clean.length >= 3) out.add(clean);
    }
  }
  return Array.from(out);
}

function opponentOverlap(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  if (!sa || !sb) return 0;
  const na = sa.toLowerCase().replace(/[^a-z0-9]/g, '');
  const nb = sb.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!na || !nb) return 0;
  if (na === nb) return 60;
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return 45;
  const sScore = quickSchoolScore(sa, sb);
  if (sScore >= 75) return 35;
  return 0;
}

function matchTabroomRoundDecision(targetRound, tabroomRounds, { sameTournamentContext = false } = {}) {
  if (!targetRound || !Array.isArray(tabroomRounds) || !tabroomRounds.length) return null;

  const targetRd = normalizeRoundName(targetRound.round);
  const targetSide = normalizeDisplaySide(targetRound.side);
  const targetJudges = judgeLastNames(targetRound.judge);

  let best = null;
  let bestScore = 0;

  for (const cand of tabroomRounds) {
    if (!cand) continue;

    // 1. Tournament check: if both have tournament names, they MUST match
    if (targetRound.tournament && cand.tournament) {
      if (!tournamentsLikelyMatch(targetRound.tournament, cand.tournament)) continue;
    }

    // 2. Round check: if both have round names, normalized round MUST match
    const candRd = normalizeRoundName(cand.round);
    if (targetRd && candRd && targetRd !== candRd) continue;
    if (!targetRd && !candRd) continue;

    let score = 0;
    if (targetRd && candRd && targetRd === candRd) score += 40;

    // 3. Side check
    const candSide = normalizeDisplaySide(cand.side);
    if (targetSide && candSide && targetSide !== 'Bye' && candSide !== 'Bye') {
      if (targetSide === candSide) score += 20;
      else score -= 25;
    }

    // 4. Opponent check
    const oppScore = opponentOverlap(targetRound.opponent, cand.opponent);
    score += oppScore;

    // 5. Judge overlap check
    const candJudges = judgeLastNames(cand.judge);
    if (targetJudges.length && candJudges.length) {
      const judgeHit = targetJudges.some((tj) => candJudges.includes(tj));
      if (judgeHit) score += 30;
    }

    // 6. Tournament match bonus
    if (targetRound.tournament && cand.tournament && tournamentsLikelyMatch(targetRound.tournament, cand.tournament)) {
      score += 20;
    } else if (sameTournamentContext) {
      score += 15;
    }

    // Prefer candidates that actually carry a decision when scores tie
    if (cand.decision) score += 5;

    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  // Require confident match: at least round + tournament/context (55+) or round + corroboration (60+)
  return bestScore >= 55 ? best : null;
}

module.exports = { scoreTournamentName, tournamentsLikelyMatch, matchTabroomRoundDecision };
