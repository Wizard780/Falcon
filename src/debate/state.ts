import { readJson, safeSet } from '../ui/storage';
import type { CaselistTarget, DebateAuthStatus, TabroomRound } from './types';

const ACTIVE_ROUND_KEY = 'falcon.debate.activeRound';
const CASELIST_TARGET_KEY = 'falcon.debate.caselistTarget';
const SCOUT_CASELIST_KEY = 'falcon.debate.scoutCaselist';
const WIKI_SCOPE_KEY = 'falcon.debate.wikiScope';
const PARADIGM_STRIP_HIDDEN_KEY = 'falcon.debate.paradigmStripHidden';
const DEFAULT_SCOUT_CASELIST = 'hspf26';

function safeRemove(key: string) {
  try { localStorage.removeItem(key); } catch { /* storage turned off */ }
}

function safeGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function getActiveRound(): TabroomRound | null {
  return readJson<TabroomRound | null>(ACTIVE_ROUND_KEY, null);
}

export function setActiveRound(r: TabroomRound | null): void {
  if (r === null) safeRemove(ACTIVE_ROUND_KEY);
  else safeSet(ACTIVE_ROUND_KEY, JSON.stringify(r));
}

export function getCaselistTarget(): CaselistTarget | null {
  return readJson<CaselistTarget | null>(CASELIST_TARGET_KEY, null);
}

export function setCaselistTarget(t: CaselistTarget | null): void {
  if (t === null) safeRemove(CASELIST_TARGET_KEY);
  else safeSet(CASELIST_TARGET_KEY, JSON.stringify(t));
}

export function getScoutCaselist(): string {
  return safeGet(SCOUT_CASELIST_KEY) || DEFAULT_SCOUT_CASELIST;
}

export function setScoutCaselist(c: string): void {
  const v = c.trim();
  if (!v) safeRemove(SCOUT_CASELIST_KEY);
  else safeSet(SCOUT_CASELIST_KEY, v);
}

export function getWikiScope(): string[] {
  const saved = readJson<unknown>(WIKI_SCOPE_KEY, null);
  if (Array.isArray(saved)) {
    const clean = Array.from(new Set(saved.map((x) => String(x || '').trim()).filter(Boolean)));
    if (clean.length) return clean;
  }
  const primary = getScoutCaselist();
  return primary === 'openev' ? ['openev'] : [primary, 'openev'];
}

export function setWikiScope(scope: string[]): void {
  const clean = Array.from(new Set(scope.map((x) => String(x || '').trim()).filter(Boolean)));
  if (!clean.length) safeRemove(WIKI_SCOPE_KEY);
  else safeSet(WIKI_SCOPE_KEY, JSON.stringify(clean));
}

/** Human-readable circuit label for caselist slugs (e.g. `ndtceda26` -> `College Policy`). */
export function formatCircuitLabel(name: string, fallbackLabel?: string): string {
  const raw = String(name || '').trim();
  const low = raw.toLowerCase();
  if (!low) return fallbackLabel?.trim() || '';
  if (/^openev(?:[-_]?\d*)?$/.test(low)) return 'OpenEv';
  if (/^ndtceda\d*$/.test(low)) return 'College Policy';
  if (/^hspolicy\d*$/.test(low)) return 'HS Policy';
  if (/^hsld\d*$/.test(low)) return 'HS LD';
  if (/^hspf\d*$/.test(low)) return 'HS PF';
  if (/^nfald\d*$/.test(low)) return 'NFA LD';
  const fb = (fallbackLabel ?? '').trim();
  if (fb && fb.toLowerCase() !== low) {
    return fb.replace(/\s+(?:20\d{2}(?:\s*[-–]\s*(?:20)?\d{2})?|\d{2}\s*[-–]\s*\d{2})$/, '').trim() || fb;
  }
  return raw;
}

export function getParadigmStripHidden(): boolean {
  return safeGet(PARADIGM_STRIP_HIDDEN_KEY) === 'on';
}

export function setParadigmStripHidden(h: boolean): void {
  safeSet(PARADIGM_STRIP_HIDDEN_KEY, h ? 'on' : 'off');
}

/** Derive a clean display label for the signed-in Tabroom/Caselist account. */
export function formatDebateAccountLabel(
  auth: Pick<DebateAuthStatus, 'name' | 'email'> | null | undefined,
): string {
  const rawName = (auth?.name ?? '').trim();
  if (rawName && !rawName.includes('@')) return rawName;
  const rawEmail = (auth?.email ?? '').trim();
  if (rawEmail) {
    const at = rawEmail.indexOf('@');
    const local = (at > 0 ? rawEmail.slice(0, at) : rawEmail).trim();
    if (local) return local;
  }
  return 'Signed in';
}

/** Realistic demo round that resolves against live Tabroom paradigms and live openCaselist teams. */
export function getDemoRound(): TabroomRound {
  return {
    id: 'demo-1',
    tournament: 'TOC 2026',
    round: '4',
    side: 'Aff',
    opponent: 'Horace Mann ErCh',
    judge: 'Anthony Trufanov',
    judgeId: '15555',
    room: 'Rm 204',
    startTime: new Date().toISOString(),
    current: true,
    manual: true,
    decision: null,
  };
}

/** Map debate IPC error codes to concise, user-facing messages. */
export function friendlyDebateError(code: string, fallback?: string): string {
  const raw = (code ?? '').trim();
  if (raw.startsWith('caselist_rejected:')) {
    const detail = raw.slice('caselist_rejected:'.length).trim();
    return detail ? `openCaselist rejected the request: ${detail}` : 'openCaselist rejected the request.';
  }

  switch (raw) {
    case 'bad_login':
      return 'Incorrect Tabroom email or password.';
    case 'not_logged_in':
      return 'Sign in to Tabroom first.';
    case 'login_expired':
      return 'Your Tabroom session expired. Sign in again.';
    case 'login_cancelled':
    case 'cancelled':
      return 'Sign-in was cancelled.';
    case 'no_caselist_token':
      return 'Could not connect your Tabroom account to openCaselist. Sign in again.';
    case 'rate_limited':
      return 'openCaselist rate limit reached. Wait a moment and try again.';
    case 'upload_unknown':
      return 'Upload result could not be confirmed. Check your openCaselist team page before retrying.';
    case 'too_large':
      return 'That file is too large for openCaselist. Try Send Doc mode or trim images.';
    case 'bad_round':
      return 'Round details are incomplete. Fill in the tournament, round, and side.';
    case 'no_team':
      return 'Select your caselist, school, and team before uploading.';
    case 'no_opponent':
      return 'Enter an opponent team name to scout.';
    case 'no_judge':
      return 'Enter a judge name to look up a paradigm.';
    case 'not_found':
      return 'No matching record was found.';
    case 'unreachable':
    case 'network':
    case 'offline':
      return 'Could not reach Tabroom or openCaselist. Check your internet connection.';
    case 'timeout':
      return 'The request timed out. Try again in a moment.';
    case 'tabroom_unreachable':
      return "Tabroom didn't answer. Try again in a minute.";
    case 'no_bridge':
    case 'unsupported':
      return 'Tabroom and openCaselist features are only available in the Falcon desktop app.';
    default: {
      if (raw.startsWith('http_')) {
        const status = Number(raw.slice(5));
        if (status === 401 || status === 403) return 'Session unauthorized or forbidden. Sign in to Tabroom again.';
        if (status === 429) return 'Rate limit reached. Wait a moment and try again.';
        if (status >= 500) return 'Tabroom or openCaselist returned a server error. Try again shortly.';
      }
      return fallback?.trim() || raw || 'Something went wrong.';
    }
  }
}
