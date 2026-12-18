import { normalizeSideCode, normalizeSideLabel } from './naming';
import type { TabroomRound } from './types';

export const UNDATED_YEAR_KEY = 'undated';

export type RoundSideFilter = 'all' | 'aff' | 'neg';

export interface TabroomRoundFilter {
  /** 'all', a 4-digit year string (e.g. '2026'), or 'undated'. */
  year: string;
  side: RoundSideFilter;
  query: string;
}

export interface YearFilterOption {
  key: string;
  year: number | null;
  label: string;
  count: number;
}

export interface RoundTournamentGroup {
  /** Unique across years: `${yearKey}::${normalizedTournament}`. */
  key: string;
  yearKey: string;
  year: number | null;
  tournament: string;
  roundCount: number;
  hasCurrent: boolean;
  dateRange: string;
  earliestDate: string | null;
  latestDate: string | null;
  latestTimestamp: number | null;
  rounds: TabroomRound[];
}

export interface RoundYearGroup {
  key: string;
  year: number | null;
  label: string;
  roundCount: number;
  tournamentCount: number;
  hasCurrent: boolean;
  tournaments: RoundTournamentGroup[];
}

export interface GroupRoundsOptions {
  /** Fallback year for `current: true` rounds with no date/year metadata (defaults to current calendar year). */
  currentYear?: number;
  /** Full unfiltered rounds list used for unambiguous sibling-year propagation after filtering. */
  allRounds?: readonly TabroomRound[];
}

const MONTH_MAP: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || year < 1990 || year > 2100) return false;
  if (!Number.isInteger(month) || month < 1 || month > 12) return false;
  if (!Number.isInteger(day) || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Extract a normalized YYYY-MM-DD calendar date without local-timezone day/year shifting. */
export function parseCalendarDate(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw >= 1990 && raw <= 2100) return null;
    const ms = raw > 1e12 ? raw : (raw >= 946684800 && raw <= 4102444800 ? raw * 1000 : NaN);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : formatIsoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  const s = String(raw).trim();
  if (!s) return null;

  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    const ms = s.length >= 13 ? n : n * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      const y = d.getUTCFullYear();
      if (y >= 1990 && y <= 2100) return formatIsoDate(y, d.getUTCMonth() + 1, d.getUTCDate());
    }
  }

  // YYYY-MM-DD or YYYY/MM/DD (Tabroom MySQL 'YYYY-MM-DD HH:mm:ss' & ISO-8601)
  let m = s.match(/(?:^|[^\d])((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])(?=$|[^\d])/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  // US MM/DD/YYYY or MM/DD/YY
  m = s.match(/(?:^|[^\d])(0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])[-/]((?:19|20)?\d{2})(?=$|[^\d])/);
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]);
    let y = Number(m[3]);
    if (m[3].length === 2) y += y <= 50 ? 2000 : 1900;
    if (isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  // "Nov 22, 2025" / "November 22 2025"
  m = s.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?(?:,|\s)+\s*((?:19|20)\d{2})\b/i);
  if (m) {
    const mo = MONTH_MAP[m[1].toLowerCase()];
    const d = Number(m[2]);
    const y = Number(m[3]);
    if (mo && isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  // "22 Nov 2025"
  m = s.match(/\b(0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:,|\s)+\s*((?:19|20)\d{2})\b/i);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_MAP[m[2].toLowerCase()];
    const y = Number(m[3]);
    if (mo && isValidCalendarDate(y, mo, d)) return formatIsoDate(y, mo, d);
  }

  return null;
}

/** Extract a 4-digit year (1990..2100) from a date, timestamp, numeric year, or tournament name. */
export function extractYearFromText(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const int = Math.trunc(raw);
    if (int >= 1990 && int <= 2100 && int === raw) return int;
    const cal = parseCalendarDate(raw);
    return cal ? Number(cal.slice(0, 4)) : null;
  }

  const s = String(raw).trim();
  if (!s) return null;

  const cal = parseCalendarDate(s);
  if (cal) return Number(cal.slice(0, 4));

  const m = s.match(/(?:^|[^\d])((?:199\d|20\d{2}))(?=$|[^\d])/);
  if (m) {
    const y = Number(m[1]);
    if (y >= 1990 && y <= 2100) return y;
  }
  return null;
}

/** Parse a comparable UTC timestamp (ms) from a round's startTime/date for chronological sorting. */
export function parseRoundTimestamp(round: Pick<TabroomRound, 'startTime' | 'date'>): number | null {
  const candidates = [round.startTime, round.date];
  for (const raw of candidates) {
    if (!raw) continue;
    const s = String(raw).trim();
    if (!s) continue;

    // Match YYYY-MM-DD with optional HH:mm[:ss]
    const sqlMatch = s.match(
      /^((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/,
    );
    if (sqlMatch) {
      const y = Number(sqlMatch[1]);
      const mo = Number(sqlMatch[2]);
      const d = Number(sqlMatch[3]);
      if (!isValidCalendarDate(y, mo, d)) continue;
      const hh = sqlMatch[4] != null ? Number(sqlMatch[4]) : 0;
      const mm = sqlMatch[5] != null ? Number(sqlMatch[5]) : 0;
      const ss = sqlMatch[6] != null ? Number(sqlMatch[6]) : 0;
      if (hh <= 23 && mm <= 59 && ss <= 59) {
        return Date.UTC(y, mo - 1, d, hh, mm, ss);
      }
      return Date.UTC(y, mo - 1, d);
    }

    const cal = parseCalendarDate(s);
    if (cal) {
      const [y, mo, d] = cal.split('-').map(Number);
      return Date.UTC(y, mo - 1, d);
    }
  }
  return null;
}

/** Extract normalized YYYY-MM-DD calendar date from a round. */
export function extractRoundDate(round: Pick<TabroomRound, 'date' | 'startTime'>): string | null {
  return parseCalendarDate(round.date) ?? parseCalendarDate(round.startTime);
}

/** Derive the round's calendar year from explicit metadata, date/startTime, or tournament name. */
export function deriveRoundYear(round: Pick<TabroomRound, 'year' | 'date' | 'startTime' | 'tournament'>): number | null {
  return (
    extractYearFromText(round.year)
    ?? extractYearFromText(round.date)
    ?? extractYearFromText(round.startTime)
    ?? extractYearFromText(round.tournament)
  );
}

/** Normalize a tournament name for grouping keys. */
export function normalizeTournamentKey(tournament: string | null | undefined): string {
  const clean = String(tournament ?? '').trim().replace(/\s+/g, ' ');
  return clean ? clean.toLowerCase() : '__other__';
}

/** Format a round identifier cleanly (numeric rounds get "Rd " prefix). */
export function formatRoundLabel(round: string | null | undefined): string {
  const raw = String(round ?? '').trim();
  if (!raw) return 'Round';
  return /^\d+$/.test(raw) ? `Rd ${raw}` : raw;
}

/** Rank round progression for ordering within a tournament (higher = later round). */
export function parseRoundRank(round: string | null | undefined): number {
  const raw = String(round ?? '').trim().toLowerCase();
  if (!raw) return -1;

  // Numeric prelims: "1", "Rd 4", "Round 6", "R5", "Prelim 3"
  const numMatch = raw.match(/^(?:rd\.?|round|r|prelim(?:inary)?)\s*(\d+)$/i) ?? raw.match(/^(\d+)$/);
  if (numMatch) {
    const n = Number(numMatch[1]);
    if (Number.isFinite(n)) return n;
  }

  // Standard elimination rounds (ordered from earliest elim to Finals)
  if (/\b(run[\s-]?off|play[\s-]?in|partial)\b/.test(raw)) return 90;
  if (/\b(quads?|quadruples?|r64|round\s+of\s+64)\b/.test(raw)) return 95;
  if (/\b(triples?|triple\s+octas?|r32|round\s+of\s+32)\b/.test(raw)) return 100;
  if (/\b(doubles?|double\s+octas?|r16|round\s+of\s+16)\b/.test(raw)) return 110;
  if (/\b(octas?|octos?|octafinals?|octofinals?|r8)\b/.test(raw)) return 120;
  if (/\b(quarters?|quarterfinals?|qf)\b/.test(raw)) return 130;
  if (/\b(semis?|semifinals?|sf)\b/.test(raw)) return 140;
  if (/\b(finals?|final|champ(?:ionship)?)\b/.test(raw)) return 150;

  // Fallback: any embedded number (e.g. "Flight 2 Rd 5")
  const anyNum = raw.match(/(\d+)/);
  if (anyNum) return Number(anyNum[1]);

  return 0;
}

/** Format a compact date range for a tournament (omits year when already inside a year section). */
export function formatTournamentDateRange(
  earliestIso: string | null,
  latestIso: string | null,
  includeYear = false,
): string {
  if (!earliestIso && !latestIso) return '';
  const start = earliestIso ?? latestIso!;
  const end = latestIso ?? earliestIso!;

  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  if (!sy || !sm || !sd || !ey || !em || !ed) return '';

  const sMonth = SHORT_MONTHS[sm - 1];
  const eMonth = SHORT_MONTHS[em - 1];
  if (!sMonth || !eMonth) return '';

  if (start === end) {
    return includeYear ? `${sMonth} ${sd}, ${sy}` : `${sMonth} ${sd}`;
  }
  if (sy === ey && sm === em) {
    return includeYear ? `${sMonth} ${sd}–${ed}, ${sy}` : `${sMonth} ${sd}–${ed}`;
  }
  if (sy === ey) {
    return includeYear ? `${sMonth} ${sd} – ${eMonth} ${ed}, ${sy}` : `${sMonth} ${sd} – ${eMonth} ${ed}`;
  }
  return `${sMonth} ${sd}, ${sy} – ${eMonth} ${ed}, ${ey}`;
}

/** Format a short display date/time hint for an individual round row. */
export function formatRoundDateHint(round: Pick<TabroomRound, 'date' | 'startTime'>): string {
  const iso = extractRoundDate(round);
  if (iso) {
    const [, m, d] = iso.split('-').map(Number);
    const mon = SHORT_MONTHS[(m ?? 0) - 1];
    if (mon && d) return `${mon} ${d}`;
  }
  const raw = String(round.startTime ?? '').trim();
  if (raw && raw.length <= 16) return raw;
  return '';
}

/** Resolve the effective year for every round, propagating unambiguous tournament sibling years and live-round fallback. */
function resolveYearsForList(
  rounds: readonly TabroomRound[],
  currentYear: number,
  contextRounds: readonly TabroomRound[] = rounds,
): Array<number | null> {
  // Track unique known years per normalized tournament name across full context list
  const tournYears = new Map<string, Set<number>>();
  for (const r of contextRounds) {
    const y = deriveRoundYear(r);
    if (y == null) continue;
    const key = normalizeTournamentKey(r.tournament);
    if (key === '__other__') continue;
    let set = tournYears.get(key);
    if (!set) {
      set = new Set();
      tournYears.set(key, set);
    }
    set.add(y);
  }

  return rounds.map((r) => {
    const direct = deriveRoundYear(r);
    if (direct != null) return direct;
    const key = normalizeTournamentKey(r.tournament);
    const siblings = tournYears.get(key);
    if (siblings && siblings.size === 1) {
      return siblings.values().next().value ?? null;
    }
    if (r.current) return currentYear;
    return null;
  });
}

/** Build sorted year filter options (with round counts) from the full list of rounds. */
export function extractYearOptions(
  rounds: readonly TabroomRound[],
  opts: GroupRoundsOptions = {},
): YearFilterOption[] {
  const currentYear = opts.currentYear ?? new Date().getFullYear();
  const resolved = resolveYearsForList(rounds, currentYear, opts.allRounds ?? rounds);
  const counts = new Map<string, { year: number | null; count: number }>();

  for (const y of resolved) {
    const key = y != null ? String(y) : UNDATED_YEAR_KEY;
    const prev = counts.get(key);
    if (prev) prev.count += 1;
    else counts.set(key, { year: y, count: 1 });
  }

  return Array.from(counts.entries())
    .sort(([, a], [, b]) => {
      if (a.year == null && b.year == null) return 0;
      if (a.year == null) return 1;
      if (b.year == null) return -1;
      return b.year - a.year;
    })
    .map(([key, info]) => ({
      key,
      year: info.year,
      label: info.year != null ? String(info.year) : 'Undated',
      count: info.count,
    }));
}

/** Filter rounds by year, side (Aff/Pro vs Neg/Con), and multi-token search query. */
export function filterTabroomRounds(
  rounds: readonly TabroomRound[],
  filter: Partial<TabroomRoundFilter>,
  opts: GroupRoundsOptions = {},
): TabroomRound[] {
  const yearFilter = (filter.year ?? 'all').trim().toLowerCase();
  const sideFilter: RoundSideFilter = filter.side ?? 'all';
  const tokens = (filter.query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  if (yearFilter === 'all' && sideFilter === 'all' && tokens.length === 0) {
    return [...rounds];
  }

  const currentYear = opts.currentYear ?? new Date().getFullYear();
  const resolvedYears = resolveYearsForList(rounds, currentYear, opts.allRounds ?? rounds);

  const out: TabroomRound[] = [];
  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    const resolvedYear = resolvedYears[i];
    const yearKey = resolvedYear != null ? String(resolvedYear) : UNDATED_YEAR_KEY;

    if (yearFilter && yearFilter !== 'all' && yearKey !== yearFilter) {
      continue;
    }

    if (sideFilter !== 'all') {
      const code = normalizeSideCode(r.side);
      if (sideFilter === 'aff' && code !== 'A') continue;
      if (sideFilter === 'neg' && code !== 'N') continue;
    }

    if (tokens.length > 0) {
      const rdLabel = formatRoundLabel(r.round);
      const sideLabel = normalizeSideLabel(r.side) || r.side || '';
      const haystack = [
        r.tournament,
        r.opponent,
        r.judge,
        r.round,
        rdLabel,
        sideLabel,
        r.room,
        r.date,
        r.startTime,
        resolvedYear != null ? String(resolvedYear) : '',
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      if (!tokens.every((t) => haystack.includes(t))) {
        continue;
      }
    }

    out.push(r);
  }
  return out;
}

/** Group rounds hierarchically into Years (newest first) -> Tournaments (most recent first) -> Rounds (latest first). */
export function groupTabroomRounds(
  rounds: readonly TabroomRound[],
  opts: GroupRoundsOptions = {},
): RoundYearGroup[] {
  if (!rounds.length) return [];

  const currentYear = opts.currentYear ?? new Date().getFullYear();
  const resolvedYears = resolveYearsForList(rounds, currentYear, opts.allRounds ?? rounds);

  interface InternalRound {
    round: TabroomRound;
    index: number;
    isoDate: string | null;
    timestamp: number | null;
    rank: number;
  }

  interface InternalTournament {
    key: string;
    yearKey: string;
    year: number | null;
    tournament: string;
    firstIndex: number;
    hasCurrent: boolean;
    earliestDate: string | null;
    latestDate: string | null;
    latestTimestamp: number | null;
    items: InternalRound[];
  }

  interface InternalYear {
    key: string;
    year: number | null;
    label: string;
    hasCurrent: boolean;
    tournaments: Map<string, InternalTournament>;
  }

  const yearMap = new Map<string, InternalYear>();

  for (let i = 0; i < rounds.length; i++) {
    const r = rounds[i];
    const year = resolvedYears[i];
    const yearKey = year != null ? String(year) : UNDATED_YEAR_KEY;

    let yearBucket = yearMap.get(yearKey);
    if (!yearBucket) {
      yearBucket = {
        key: yearKey,
        year,
        label: year != null ? String(year) : 'Undated',
        hasCurrent: false,
        tournaments: new Map(),
      };
      yearMap.set(yearKey, yearBucket);
    }
    if (r.current) yearBucket.hasCurrent = true;

    const tournNorm = normalizeTournamentKey(r.tournament);
    const tournKey = `${yearKey}::${tournNorm}`;
    let tournBucket = yearBucket.tournaments.get(tournKey);
    if (!tournBucket) {
      tournBucket = {
        key: tournKey,
        yearKey,
        year,
        tournament: String(r.tournament ?? '').trim() || 'Other Rounds',
        firstIndex: i,
        hasCurrent: false,
        earliestDate: null,
        latestDate: null,
        latestTimestamp: null,
        items: [],
      };
      yearBucket.tournaments.set(tournKey, tournBucket);
    }

    const isoDate = extractRoundDate(r);
    const timestamp = parseRoundTimestamp(r);
    const rank = parseRoundRank(r.round);

    if (r.current) tournBucket.hasCurrent = true;
    if (isoDate) {
      if (!tournBucket.earliestDate || isoDate < tournBucket.earliestDate) tournBucket.earliestDate = isoDate;
      if (!tournBucket.latestDate || isoDate > tournBucket.latestDate) tournBucket.latestDate = isoDate;
    }
    if (timestamp != null && (tournBucket.latestTimestamp == null || timestamp > tournBucket.latestTimestamp)) {
      tournBucket.latestTimestamp = timestamp;
    }

    tournBucket.items.push({ round: r, index: i, isoDate, timestamp, rank });
  }

  const sortedYears = Array.from(yearMap.values()).sort((a, b) => {
    if (a.year == null && b.year == null) return 0;
    if (a.year == null) return 1;
    if (b.year == null) return -1;
    return b.year - a.year;
  });

  return sortedYears.map((y) => {
    const tournaments: RoundTournamentGroup[] = Array.from(y.tournaments.values())
      .sort((a, b) => {
        if (a.hasCurrent !== b.hasCurrent) return a.hasCurrent ? -1 : 1;
        if (a.latestTimestamp != null && b.latestTimestamp != null && a.latestTimestamp !== b.latestTimestamp) {
          return b.latestTimestamp - a.latestTimestamp;
        }
        if (a.latestTimestamp != null && b.latestTimestamp == null) return -1;
        if (a.latestTimestamp == null && b.latestTimestamp != null) return 1;
        return a.firstIndex - b.firstIndex;
      })
      .map((t) => {
        const sortedItems = [...t.items].sort((a, b) => {
          if (Boolean(a.round.current) !== Boolean(b.round.current)) {
            return a.round.current ? -1 : 1;
          }
          if (a.timestamp != null && b.timestamp != null && a.timestamp !== b.timestamp) {
            return b.timestamp - a.timestamp;
          }
          if (a.rank !== b.rank) return b.rank - a.rank;
          return a.index - b.index;
        });

        return {
          key: t.key,
          yearKey: t.yearKey,
          year: t.year,
          tournament: t.tournament,
          roundCount: sortedItems.length,
          hasCurrent: t.hasCurrent,
          dateRange: formatTournamentDateRange(t.earliestDate, t.latestDate, false),
          earliestDate: t.earliestDate,
          latestDate: t.latestDate,
          latestTimestamp: t.latestTimestamp,
          rounds: sortedItems.map((item) => item.round),
        };
      });

    const roundCount = tournaments.reduce((sum, t) => sum + t.roundCount, 0);
    return {
      key: y.key,
      year: y.year,
      label: y.label,
      roundCount,
      tournamentCount: tournaments.length,
      hasCurrent: y.hasCurrent,
      tournaments,
    };
  });
}

/** Pick ergonomic default expanded keys: active round's year/tournament if present, else the most recent tournament. */
export function getDefaultExpandedKeys(
  groups: readonly RoundYearGroup[],
  activeRoundId?: string | number | null,
): { years: Set<string>; tournaments: Set<string> } {
  const years = new Set<string>();
  const tournaments = new Set<string>();
  if (!groups.length) return { years, tournaments };

  if (activeRoundId != null) {
    const targetId = String(activeRoundId);
    for (const y of groups) {
      for (const t of y.tournaments) {
        if (t.rounds.some((r) => String(r.id) === targetId)) {
          years.add(y.key);
          tournaments.add(t.key);
          return { years, tournaments };
        }
      }
    }
  }

  // Otherwise expand the live tournament if any, else the most recent year + its most recent tournament
  for (const y of groups) {
    const live = y.tournaments.find((t) => t.hasCurrent);
    if (live) {
      years.add(y.key);
      tournaments.add(live.key);
      return { years, tournaments };
    }
  }

  const firstYear = groups[0];
  years.add(firstYear.key);
  if (firstYear.tournaments[0]) {
    tournaments.add(firstYear.tournaments[0].key);
  }
  return { years, tournaments };
}
