/** Shared TypeScript contracts for the Tabroom & openCaselist bridge (`window.falcon.debate`). */

export type DebateResult<T> = ({ ok: true } & T) | { ok: false; error: string; message?: string };

export interface DebateAuthStatus {
  loggedIn: boolean;
  email?: string;
  name?: string;
  userId?: number | null;
  expires?: string | null;
  hasTabroomCookies?: boolean;
  hasCaselistToken?: boolean;
}

export type RoundOutcome = 'W' | 'L' | 'BYE' | 'SPLIT';

export type RoundDecisionSource = 'tabroom' | 'report' | 'manual';

export interface RoundDecision {
  outcome: RoundOutcome;
  /** Compact display label, e.g. "W", "L", "W 2-1", "L 1-2", "W 3-0", "BYE", "1-1". */
  label: string;
  ballotsWon?: number;
  ballotsLost?: number;
  /** Individual judge ballot letters when known, e.g. ["W", "W", "L"]. */
  ballots?: Array<'W' | 'L'>;
  source: RoundDecisionSource;
}

export interface TabroomRound {
  id: string | number;
  tournament: string;
  round: string;
  side: string;
  opponent: string;
  judge: string;
  judgeId?: string | null;
  room?: string;
  startTime?: string | null;
  date?: string | null;
  year?: number | null;
  current?: boolean;
  manual?: boolean;
  /** Detected round decision from Tabroom, or null when unavailable / not yet released. */
  decision?: RoundDecision | null;
  /** Whether Tabroom was checked for this round's decision. */
  decisionChecked?: boolean;
}

export interface ParadigmTag {
  label: string;
  tone: 'neutral' | 'good' | 'warn';
}

export interface JudgeCandidate {
  id: string;
  first: string;
  last: string;
  name: string;
  schools: string[];
}

export interface JudgeParadigm {
  judgeId?: string | null;
  name: string;
  url?: string;
  text: string;
  blurb: string;
  emails: string[];
  tags: ParadigmTag[];
  certifications?: string[];
  cachedAt?: number;
  multiple?: false;
}

export type ParadigmLookupResult = JudgeParadigm | { multiple: true; candidates: JudgeCandidate[] };

export interface CaselistItem {
  name: string;
  label: string;
  event?: string;
  year?: number;
  archived?: boolean;
}

export interface CaselistSchool {
  name: string;
  label: string;
}

export interface CaselistTeam {
  school: string;
  schoolLabel?: string;
  team: string;
  label: string;
  debaters?: string[];
  names?: string[];
  notes?: string;
}

export interface ParsedReport {
  own: string[];
  final: string[];
  result: 'W' | 'L' | null;
}

export interface CaselistRound {
  id: string | number;
  side: string;
  tournament: string;
  round: string;
  opponent: string;
  judge: string;
  report: string;
  opensource: string | null;
  video: string | null;
  updated: string | null;
  parsed: ParsedReport;
  /** Resolved decision (prefers Tabroom ballot record, falls back to caselist report, or null if unavailable). */
  decision?: RoundDecision | null;
}

export interface ResolveDecisionsRequest {
  caselist?: string;
  school: string;
  schoolLabel?: string;
  team: string;
  teamLabel?: string;
  debaters?: string[];
  names?: string[];
  refresh?: boolean;
  rounds: Array<{
    id: string | number;
    tournament: string;
    round: string;
    side: string;
    opponent: string;
    judge: string;
    report?: string;
  }>;
}

export interface ResolveDecisionsResponse {
  decisions: Record<string, RoundDecision | null>;
  tabroomChecked: boolean;
  /** Tabroom timed out or the connection failed, so some rounds were not checked. */
  tabroomUnreachable?: boolean;
  authRequired?: boolean;
}

export interface CaselistCite {
  id: string | number;
  roundId: string | number | null;
  title: string;
  cites: string;
  side: string;
  tournament: string;
  round: string;
  opponent?: string;
  judge?: string;
  updated?: string | null;
}

export interface CaselistTeamData {
  notes: string;
  notesUpdatedBy?: string | null;
  notesUpdatedAt?: string | null;
  team?: CaselistTeam | null;
  rounds: CaselistRound[];
  cites: CaselistCite[];
}

export interface ScoutResult {
  caselist: CaselistItem | null;
  match: CaselistTeam | null;
  candidates: CaselistTeam[];
  teamData?: CaselistTeamData | null;
}

export interface WikiHit {
  id: string;
  type: 'file' | 'cite' | 'round' | 'recent' | 'openev' | 'team';
  source: 'live' | 'local';
  caselist: string;
  caselistLabel: string;
  school: string;
  team: string;
  teamLabel: string;
  title: string;
  snippet: string;
  path: string | null;
  tournament?: string;
  round?: string;
  side?: string;
  updatedAt?: string | null;
}

export interface RateLimitBucket {
  limit: number;
  remaining: number;
  resetAt: number | null;
  waitMs: number;
}

export interface RateLimitStatus {
  search: RateLimitBucket;
  api: RateLimitBucket;
  localIndexed: number;
}

export interface WikiSearchProgress {
  status: 'local' | 'waiting' | 'searching' | 'done' | 'stopped';
  hits: WikiHit[];
  localHits: WikiHit[];
  rateLimit: RateLimitStatus;
  done: number;
  total: number;
  waitingMs?: number;
  fromCache?: boolean;
  full?: boolean;
  capped?: string[];
  rateLimited?: boolean;
  waitMs?: number;
}

export interface UploadRoundPayload {
  caselist: string;
  event?: string;
  school: string;
  team: string;
  tournament: string;
  round: string;
  side: string;
  opponent: string;
  judge: string;
  report: string;
  filename: string;
  data: Uint8Array;
}

export interface CaselistTarget {
  caselist: string;
  school: string;
  team: string;
  caselistLabel?: string;
  caselistEvent?: string;
  schoolLabel?: string;
  teamLabel?: string;
}

export interface DebateBridge {
  authStatus(): Promise<DebateResult<DebateAuthStatus>>;
  login(creds: { email: string; password: string }): Promise<DebateResult<DebateAuthStatus>>;
  loginWindow(): Promise<DebateResult<DebateAuthStatus & { cancelled?: boolean }>>;
  logout(): Promise<DebateResult<{}>>;
  getRounds(opts?: { refresh?: boolean }): Promise<DebateResult<{ current: boolean; rounds: TabroomRound[] }>>;
  resolveDecisions?(opts: ResolveDecisionsRequest): Promise<DebateResult<ResolveDecisionsResponse>>;
  getParadigm(opts: { name?: string; judgeId?: string; refresh?: boolean }): Promise<DebateResult<{ paradigm: ParadigmLookupResult }>>;
  listCaselists(opts?: { archived?: boolean }): Promise<DebateResult<{ caselists: CaselistItem[] }>>;
  listSchools(caselist: string): Promise<DebateResult<{ schools: CaselistSchool[] }>>;
  listTeams(caselist: string, school: string, detailed?: boolean): Promise<DebateResult<{ teams: CaselistTeam[] }>>;
  scout(opts: { caselist?: string; opponent: string }): Promise<DebateResult<ScoutResult>>;
  getTeam(opts: { caselist: string; school: string; team: string; refresh?: boolean }): Promise<DebateResult<CaselistTeamData>>;
  searchTeams(opts: { caselist: string; query: string }): Promise<DebateResult<{ teams: CaselistTeam[] }>>;
  searchLocal(opts: { query: string; caselists?: string[]; limit?: number }): Promise<DebateResult<{ hits: WikiHit[]; totalIndexed: number }>>;
  syncIndex(opts: {
    caselist?: string;
    caselists?: string[];
    year?: number;
    enrichTeams?: boolean;
    maxEnrichTeams?: number;
    ifStale?: boolean;
    force?: boolean;
  }): Promise<DebateResult<{ recentCount: number; openevCount: number; enrichedTeams?: number; totalIndexed: number; skipped?: boolean }>>;
  searchWiki(opts: { query: string; caselists: string[]; includeLocal?: boolean; forceRefresh?: boolean }): Promise<DebateResult<WikiSearchProgress>>;
  cancelSearch(): Promise<DebateResult<{}>>;
  rateLimitStatus(): Promise<DebateResult<{ rateLimit: RateLimitStatus }>>;
  downloadOpenSource(opts: { caselist?: string; school?: string; team?: string; path: string }): Promise<DebateResult<{ filename: string; data: Uint8Array }>>;
  uploadRound(payload: UploadRoundPayload): Promise<DebateResult<{ filename: string; teamUrl: string }>>;
  onSearchProgress(fn: (p: WikiSearchProgress) => void): () => void;
}
