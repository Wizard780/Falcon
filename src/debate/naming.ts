import type { Node as PMNode } from 'prosemirror-model';
import { docForMode, type SaveMode } from '../editor/save-modes';
import type { TabroomRound } from './types';

export const DEFAULT_SPEECH_TEMPLATE = '{round} {side} vs {opponent} - {speech}';

/** Normalize a side string into a display label, preserving Pro/Con when given. */
export function normalizeSideLabel(side: string): 'Aff' | 'Neg' | 'Pro' | 'Con' | '' {
  const s = (side ?? '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'pro' || s === 'p' || s === 'prop' || s === 'proposition' || s.startsWith('pro')) return 'Pro';
  if (s === 'con' || s === 'c' || s === 'opp' || s === 'opposition' || s.startsWith('con')) return 'Con';
  if (s === 'a' || s === 'aff' || s === 'affirmative' || s.startsWith('aff')) return 'Aff';
  if (s === 'n' || s === 'neg' || s === 'negative' || s.startsWith('neg')) return 'Neg';
  return '';
}

/** Normalize a side string into openCaselist's single-letter side code. */
export function normalizeSideCode(side: string): 'A' | 'N' | '' {
  const label = normalizeSideLabel(side);
  if (label === 'Aff' || label === 'Pro') return 'A';
  if (label === 'Neg' || label === 'Con') return 'N';
  return '';
}

const PF_PRO_SPEECHES = ['Pro Constructive', 'Pro Rebuttal', 'Pro Summary', 'Pro Final Focus'];
const PF_CON_SPEECHES = ['Con Constructive', 'Con Rebuttal', 'Con Summary', 'Con Final Focus'];
const AFF_SPEECHES = ['1AC', '2AC', '1AR', '2AR'];
const NEG_SPEECHES = ['1NC', '2NC', '1NR', '2NR'];
const ALL_SPEECHES = ['1AC', '1NC', '2AC', '2NC', '1AR', '1NR', '2AR', '2NR'];

/** Ordered speech labels for a side (and optional event such as `'pf'`). */
export function speechPresetsForSide(side: string, event?: string): string[] {
  const label = normalizeSideLabel(side);
  const ev = (event ?? '').trim().toLowerCase();
  const isPf = label === 'Pro' || label === 'Con' || ev === 'pf' || ev.includes('public forum') || ev.includes('hspf');
  if (isPf) {
    if (label === 'Pro' || label === 'Aff') return [...PF_PRO_SPEECHES];
    if (label === 'Con' || label === 'Neg') return [...PF_CON_SPEECHES];
    return [
      'Pro Constructive', 'Con Constructive',
      'Pro Rebuttal', 'Con Rebuttal',
      'Pro Summary', 'Con Summary',
      'Pro Final Focus', 'Con Final Focus',
    ];
  }
  if (label === 'Aff') return [...AFF_SPEECHES];
  if (label === 'Neg') return [...NEG_SPEECHES];
  return [...ALL_SPEECHES];
}

/** First default speech preset for a side/event. */
export function defaultSpeechForSide(side: string, event?: string): string {
  return speechPresetsForSide(side, event)[0];
}

/** Strip illegal filename characters, collapse whitespace, trim outer punctuation, and cap length at 110 chars. */
export function sanitizeFilename(name: string): string {
  let out = name
    .replace(/[\x00-\x1f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '');
  if (out.length > 110) {
    out = out.slice(0, 110).replace(/[.\-\s]+$/g, '');
  }
  return out;
}

const CASELIST_ALLOWED_EXTENSIONS = new Set(['.docx', '.doc', '.pdf', '.rtf', '.txt']);

/** Whether a caselist slug or event string represents Public Forum (`Pro`/`Con` sides on openCaselist). */
export function isPfCaselist(caselist?: string, event?: string): boolean {
  const ev = (event ?? '').trim().toLowerCase();
  if (ev) {
    return ev === 'pf' || ev === 'public forum' || ev.includes('public forum');
  }
  const cl = (caselist ?? '').trim().toLowerCase();
  return /^(?:hs|ms|college|open)?pf\d*$/.test(cl) || cl.includes('hspf');
}

/**
 * Format a side string to match `@speechanddebate/nsda-js-utils` `displaySide(side, event)`:
 * `Pro`/`Con` for Public Forum caselists, `Aff`/`Neg` otherwise.
 */
export function displayCaselistSide(
  side: string,
  opts?: { caselist?: string; event?: string },
): 'Aff' | 'Neg' | 'Pro' | 'Con' | '' {
  const code = normalizeSideCode(side);
  const pf = isPfCaselist(opts?.caselist, opts?.event);
  if (code === 'A') return pf ? 'Pro' : 'Aff';
  if (code === 'N') return pf ? 'Con' : 'Neg';
  return '';
}

/** Format a tournament name using openCaselist's exact `postRound` / `AddRound` transform. */
export function formatCaselistTournament(tournament: string): string {
  return (tournament ?? '')
    .trim()
    .replaceAll('/', '')
    .replaceAll('\\', '')
    .replaceAll('  ', ' ')
    .replaceAll(' ', '-');
}

/** Format a round identifier using openCaselist's exact `postRound` + `nsda-js-utils` `roundName` transform. */
export function formatCaselistRound(round: string): string {
  const trimmed = (round ?? '').trim().replace(/[/\\]+/g, '');
  if (!trimmed) return '';
  if (trimmed === 'All') return 'All-Rounds';
  const named = Number.parseInt(trimmed, 10) ? `Round ${trimmed}` : trimmed;
  return named.replaceAll(' ', '-');
}

function normalizeCaselistExtension(extension?: string): string {
  const raw = (extension ?? '').trim().toLowerCase();
  if (!raw) return '.docx';
  const withDot = raw.startsWith('.') ? raw : `.${raw}`;
  return CASELIST_ALLOWED_EXTENSIONS.has(withDot) ? withDot : '.docx';
}

export type CaselistFilenameMissingField = 'school' | 'team' | 'side' | 'tournament' | 'round';

export interface CaselistFilenameParams {
  caselist?: string;
  event?: string;
  school?: string;
  team?: string;
  side?: string;
  tournament?: string;
  round?: string;
  extension?: string;
  fallback?: string;
}

export interface CaselistFilenameResult {
  /** Filename matching openCaselist's `{School}-{Team}-{Side}-{Tournament}-{Round}.docx` convention (or partial/fallback when incomplete). */
  filename: string;
  /** True when school, team, side, tournament, and round are all populated. */
  complete: boolean;
  /** Required openCaselist naming fields that are currently empty. */
  missing: CaselistFilenameMissingField[];
}

/**
 * Compute openCaselist's exact open-source upload filename and completeness metadata.
 * Mirrors `ashtarcommunications/caselist` (`server/v1/controllers/rounds/postRound.js` and `client/src/team/AddRound.jsx`):
 * `${school}-${team}-${displaySide(side, event)}-${tourn}-${round === 'All' ? 'All-Rounds' : roundName(round).replaceAll(' ', '-')}.docx`.
 */
export function resolveCaselistFilename(params: CaselistFilenameParams): CaselistFilenameResult {
  const schoolPart = (params.school ?? '').trim().replace(/[/\\]+/g, '');
  const teamPart = (params.team ?? '').trim().replace(/[/\\]+/g, '');
  const sidePart = displayCaselistSide(params.side ?? '', {
    caselist: params.caselist,
    event: params.event,
  });
  const tournPart = formatCaselistTournament(params.tournament ?? '');
  const roundPart = formatCaselistRound(params.round ?? '');
  const ext = normalizeCaselistExtension(params.extension);

  const missing: CaselistFilenameMissingField[] = [];
  if (!schoolPart) missing.push('school');
  if (!teamPart) missing.push('team');
  if (!sidePart) missing.push('side');
  if (!tournPart) missing.push('tournament');
  if (!roundPart) missing.push('round');

  const complete = missing.length === 0;
  if (complete) {
    return {
      filename: `${schoolPart}-${teamPart}-${sidePart}-${tournPart}-${roundPart}${ext}`,
      complete: true,
      missing,
    };
  }

  // If at least one identifying field beyond the default side is present, build the partial Caselist name.
  if (schoolPart || teamPart || tournPart || roundPart) {
    const parts = [schoolPart, teamPart, sidePart, tournPart, roundPart].filter(Boolean);
    return {
      filename: `${parts.join('-')}${ext}`,
      complete: false,
      missing,
    };
  }

  const fallbackBase =
    sanitizeFilename((params.fallback ?? '').replace(/\.(docx|doc|pdf|rtf|txt)$/i, '')) || 'Speech';
  return {
    filename: `${fallbackBase}${ext}`,
    complete: false,
    missing,
  };
}

/** Convenience wrapper returning only the computed openCaselist upload filename. */
export function formatCaselistFilename(params: CaselistFilenameParams): string {
  return resolveCaselistFilename(params).filename;
}

function formatRoundNumber(raw?: string): string {
  const r = (raw ?? '').trim();
  if (!r) return '';
  return /^\d+$/.test(r) ? `Rd ${r}` : r;
}

/**
 * Format a speech document name from an active round and template.
 * Supports `{tournament}`, `{round}`, `{side}`, `{opponent}`, `{judge}`, `{room}`, `{speech}` (case-insensitive).
 */
export function formatSpeechDocName(
  round: Partial<TabroomRound> | null,
  opts?: { speech?: string; template?: string },
): string {
  const template = (opts?.template ?? DEFAULT_SPEECH_TEMPLATE).trim() || DEFAULT_SPEECH_TEMPLATE;
  const values: Record<string, string> = {
    tournament: (round?.tournament ?? '').trim(),
    round: formatRoundNumber(round?.round),
    side: normalizeSideLabel(round?.side ?? '') || (round?.side ?? '').trim(),
    opponent: (round?.opponent ?? '').trim(),
    judge: (round?.judge ?? '').trim(),
    room: (round?.room ?? '').trim(),
    speech: (opts?.speech ?? '').trim(),
  };

  let out = template;
  if (!values.opponent) {
    out = out.replace(/\bvs\.?\s*\{opponent\}/gi, '');
  }
  if (!values.speech) {
    out = out.replace(/\s*[-–—]\s*\{speech\}/gi, '').replace(/\{speech\}\s*[-–—]\s*/gi, '');
  }

  out = out.replace(/\{(tournament|round|side|opponent|judge|room|speech)\}/gi, (_, key: string) => {
    return values[key.toLowerCase()] ?? '';
  });

  // Clean up dangling connectors, empty brackets, and doubled dashes left by missing fields.
  out = out
    .replace(/\(\s*\)|\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/(?:^|\s)vs\.?(?=\s*(?:[-–—]|$))/gi, '')
    .replace(/\s*[-–—]\s*(?:[-–—]\s*)+/g, ' - ')
    .trim();

  const cleaned = sanitizeFilename(out);
  return cleaned || 'Speech';
}

const HEADING_LEVEL: Record<string, 1 | 2 | 3> = { pocket: 1, hat: 2, block: 3 };
const SPEECH_CODE_RE = /\b(1AC|1NC|2AC|2NC|1AR|1NR|2AR|2NR)\b/i;

function extractSpeechCode(text: string): string | null {
  const m = text.match(SPEECH_CODE_RE);
  return m ? m[1].toUpperCase() : null;
}

function stripSpeechCode(text: string): string {
  return text
    .replace(SPEECH_CODE_RE, '')
    .replace(/^[\s\-–—:/|]+|[\s\-–—:/|]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

interface HeadingNode {
  level: 1 | 2 | 3;
  text: string;
  speechCode: string | null;
  cleanText: string;
  effectiveSpeech: string;
  hasChild: boolean;
}

/**
 * Draft an openCaselist round report from a Falcon document's Pocket/Hat/Block headings.
 * Groups innermost non-container argument headings under their detected speech code
 * (e.g. `1AC -- False Profits, Fool's Gold`).
 */
export function draftRoundReportFromDoc(doc: PMNode, fileName?: string): string {
  const fallbackSpeech = fileName ? (extractSpeechCode(fileName) ?? '') : '';
  const nodes: HeadingNode[] = [];
  const stack: HeadingNode[] = [];
  let currentSpeech = fallbackSpeech;

  doc.forEach((p) => {
    if (p.type.name !== 'paragraph') return;
    const level = HEADING_LEVEL[p.attrs.style as string];
    if (!level) return;
    const text = p.textContent.replace(/\s+/g, ' ').trim();
    if (!text) return;

    while (stack.length && stack[stack.length - 1].level >= level) {
      stack.pop();
    }

    const parent = stack[stack.length - 1];
    if (parent) parent.hasChild = true;

    const speechCode = extractSpeechCode(text);
    const cleanText = speechCode ? stripSpeechCode(text) : text;
    if (speechCode) currentSpeech = speechCode;

    const effectiveSpeech = speechCode ?? parent?.effectiveSpeech ?? currentSpeech;
    const node: HeadingNode = { level, text, speechCode, cleanText, effectiveSpeech, hasChild: false };
    nodes.push(node);
    stack.push(node);
  });

  const groups = new Map<string, string[]>();
  const seenPerSpeech = new Map<string, Set<string>>();

  for (const node of nodes) {
    if (node.hasChild) continue;
    const label = node.cleanText;
    if (!label) continue;
    const key = node.effectiveSpeech;
    let list = groups.get(key);
    let seen = seenPerSpeech.get(key);
    if (!list || !seen) {
      list = [];
      seen = new Set<string>();
      groups.set(key, list);
      seenPerSpeech.set(key, seen);
    }
    const norm = label.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    list.push(label);
  }

  const lines: string[] = [];
  for (const [speech, items] of groups) {
    if (!items.length) continue;
    lines.push(speech ? `${speech} -- ${items.join(', ')}` : items.join(', '));
  }
  return lines.join('\n');
}

/**
 * Export a ProseMirror document to `.docx` bytes for openCaselist upload,
 * applying `docForMode` and dynamically importing `docToDocx` to keep `.docx` export code-split.
 */
export async function exportDocForCaselist(
  doc: PMNode,
  mode: SaveMode = 'send',
): Promise<{ bytes: Uint8Array; size: number }> {
  const out = docForMode(doc, mode);
  if (!out) {
    throw new Error(`Document has no content to export in ${mode} mode.`);
  }
  const { docToDocx } = await import('../docx/export');
  const bytes = await docToDocx(out);
  return { bytes, size: bytes.byteLength };
}
