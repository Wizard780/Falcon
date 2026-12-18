import { beforeEach, describe, expect, it } from 'vitest';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { schema, type ParaStyle } from '../src/editor/schema';
import {
  defaultSpeechForSide,
  displayCaselistSide,
  draftRoundReportFromDoc,
  formatCaselistFilename,
  formatCaselistRound,
  formatCaselistTournament,
  formatSpeechDocName,
  isPfCaselist,
  normalizeSideCode,
  normalizeSideLabel,
  resolveCaselistFilename,
  sanitizeFilename,
  speechPresetsForSide,
} from '../src/debate/naming';
import {
  formatDebateAccountLabel,
  formatCircuitLabel,
  friendlyDebateError,
  getActiveRound,
  getDemoRound,
  getScoutCaselist,
  getWikiScope,
  setActiveRound,
  setScoutCaselist,
  setWikiScope,
} from '../src/debate/state';

const M = schema.marks;
const cite = () => M.cite.create();
type Run = string | [string, Mark[]];

const p = (style: ParaStyle, ...runs: Run[]) =>
  schema.node(
    'paragraph',
    { style },
    runs
      .filter((r) => (typeof r === 'string' ? r.length > 0 : r[0].length > 0))
      .map((r) => (typeof r === 'string' ? schema.text(r) : schema.text(r[0], r[1]))),
  );

const doc = (...paras: PMNode[]) => schema.node('doc', null, paras);

describe('side normalization and speech presets', () => {
  it('normalizes side labels while preserving Pro/Con', () => {
    expect(normalizeSideLabel('Aff')).toBe('Aff');
    expect(normalizeSideLabel('  affirmative ')).toBe('Aff');
    expect(normalizeSideLabel('a')).toBe('Aff');
    expect(normalizeSideLabel('Neg')).toBe('Neg');
    expect(normalizeSideLabel('NEGATIVE')).toBe('Neg');
    expect(normalizeSideLabel('n')).toBe('Neg');
    expect(normalizeSideLabel('Pro')).toBe('Pro');
    expect(normalizeSideLabel('p')).toBe('Pro');
    expect(normalizeSideLabel('Proposition')).toBe('Pro');
    expect(normalizeSideLabel('Con')).toBe('Con');
    expect(normalizeSideLabel('c')).toBe('Con');
    expect(normalizeSideLabel('opp')).toBe('Con');
    expect(normalizeSideLabel('')).toBe('');
    expect(normalizeSideLabel('bye')).toBe('');
  });

  it('normalizes side strings to openCaselist A/N codes', () => {
    expect(normalizeSideCode('Aff')).toBe('A');
    expect(normalizeSideCode('Pro')).toBe('A');
    expect(normalizeSideCode('affirmative')).toBe('A');
    expect(normalizeSideCode('Neg')).toBe('N');
    expect(normalizeSideCode('Con')).toBe('N');
    expect(normalizeSideCode('opposition')).toBe('N');
    expect(normalizeSideCode('')).toBe('');
    expect(normalizeSideCode('unknown')).toBe('');
  });

  it('returns ordered speech presets for Aff, Neg, Pro, Con, PF, and empty sides', () => {
    expect(speechPresetsForSide('Aff')).toEqual(['1AC', '2AC', '1AR', '2AR']);
    expect(speechPresetsForSide('Neg')).toEqual(['1NC', '2NC', '1NR', '2NR']);
    expect(speechPresetsForSide('Pro')).toEqual([
      'Pro Constructive',
      'Pro Rebuttal',
      'Pro Summary',
      'Pro Final Focus',
    ]);
    expect(speechPresetsForSide('Con')).toEqual([
      'Con Constructive',
      'Con Rebuttal',
      'Con Summary',
      'Con Final Focus',
    ]);
    expect(speechPresetsForSide('Aff', 'PF')).toEqual([
      'Pro Constructive',
      'Pro Rebuttal',
      'Pro Summary',
      'Pro Final Focus',
    ]);
    expect(speechPresetsForSide('Neg', 'hspf26')).toEqual([
      'Con Constructive',
      'Con Rebuttal',
      'Con Summary',
      'Con Final Focus',
    ]);
    expect(speechPresetsForSide('', 'Public Forum')).toEqual([
      'Pro Constructive',
      'Con Constructive',
      'Pro Rebuttal',
      'Con Rebuttal',
      'Pro Summary',
      'Con Summary',
      'Pro Final Focus',
      'Con Final Focus',
    ]);
    expect(speechPresetsForSide('')).toEqual(['1AC', '1NC', '2AC', '2NC', '1AR', '1NR', '2AR', '2NR']);
  });

  it('returns the first preset as the default speech for a side/event', () => {
    expect(defaultSpeechForSide('Aff')).toBe('1AC');
    expect(defaultSpeechForSide('Neg')).toBe('1NC');
    expect(defaultSpeechForSide('Pro')).toBe('Pro Constructive');
    expect(defaultSpeechForSide('Con')).toBe('Con Constructive');
    expect(defaultSpeechForSide('Aff', 'hspf26')).toBe('Pro Constructive');
    expect(defaultSpeechForSide('')).toBe('1AC');
  });
});

describe('sanitizeFilename', () => {
  it('strips illegal filename characters, collapses whitespace, and trims outer punctuation', () => {
    expect(sanitizeFilename('  Rd 4: Aff / Neg * "Test"? <1> | \\  ')).toBe('Rd 4 Aff Neg Test 1');
    expect(sanitizeFilename('...--- Rd 4 ---...')).toBe('Rd 4');
    expect(sanitizeFilename('\x00Rd\t4\nAff')).toBe('Rd 4 Aff');
  });

  it('caps length at 110 characters without trailing punctuation or spaces', () => {
    const long = `${'A'.repeat(109)} - ${'B'.repeat(30)}`;
    const out = sanitizeFilename(long);
    expect(out.length).toBeLessThanOrEqual(110);
    expect(out).toBe('A'.repeat(109));
  });
});

describe('formatSpeechDocName', () => {
  it('formats a full numeric round with Rd prefix', () => {
    expect(
      formatSpeechDocName(
        { round: '4', side: 'Aff', opponent: 'Horace Mann ErCh' },
        { speech: '1AC' },
      ),
    ).toBe('Rd 4 Aff vs Horace Mann ErCh - 1AC');
  });

  it('keeps elim round labels without adding Rd prefix', () => {
    expect(
      formatSpeechDocName(
        { round: 'Octas', side: 'Neg', opponent: 'Cranbrook FZ' },
        { speech: '2NR' },
      ),
    ).toBe('Octas Neg vs Cranbrook FZ - 2NR');
  });

  it('omits dangling vs when opponent is missing', () => {
    expect(formatSpeechDocName({ round: '4', side: 'Aff' }, { speech: '1AC' })).toBe('Rd 4 Aff - 1AC');
  });

  it('omits dangling dash when speech is missing', () => {
    expect(formatSpeechDocName({ round: '4', side: 'Aff', opponent: 'Cranbrook FZ' })).toBe(
      'Rd 4 Aff vs Cranbrook FZ',
    );
    expect(formatSpeechDocName({ round: '3', side: 'Con' })).toBe('Rd 3 Con');
  });

  it('supports custom templates with tournament, judge, and room tokens', () => {
    expect(
      formatSpeechDocName(
        {
          tournament: 'TOC 2026',
          round: '5',
          side: 'Pro',
          opponent: 'Oakridge KL',
          judge: 'Anthony Trufanov',
          room: 'Rm 204',
        },
        {
          speech: 'Pro Summary',
          template: '{tournament} - {ROUND} ({room}) {Side} vs {opponent} [{judge}] - {speech}',
        },
      ),
    ).toBe('TOC 2026 - Rd 5 (Rm 204) Pro vs Oakridge KL [Anthony Trufanov] - Pro Summary');

    // Empty bracketed tokens are cleaned up cleanly
    expect(
      formatSpeechDocName(
        { tournament: 'TOC 2026', round: '2' },
        { template: '{tournament} {round} ({room}) [{judge}]' },
      ),
    ).toBe('TOC 2026 Rd 2');
  });

  it('falls back to Speech when round and speech are empty', () => {
    expect(formatSpeechDocName(null)).toBe('Speech');
    expect(formatSpeechDocName({})).toBe('Speech');
  });
});

describe('openCaselist upload filename convention', () => {
  it('detects Public Forum caselists from explicit event or caselist slug', () => {
    expect(isPfCaselist('hspf26')).toBe(true);
    expect(isPfCaselist('hspf25')).toBe(true);
    expect(isPfCaselist('pf26')).toBe(true);
    expect(isPfCaselist('hsld26')).toBe(false);
    expect(isPfCaselist('hspolicy26')).toBe(false);
    expect(isPfCaselist('ndtceda26')).toBe(false);
    expect(isPfCaselist('nfald26')).toBe(false);
    expect(isPfCaselist('custom26', 'pf')).toBe(true);
    expect(isPfCaselist('custom26', 'Public Forum')).toBe(true);
    // Explicit non-PF event overrides slug heuristic
    expect(isPfCaselist('hspf26', 'cx')).toBe(false);
  });

  it('formats side labels like @speechanddebate/nsda-js-utils displaySide', () => {
    expect(displayCaselistSide('Aff', { caselist: 'hspf26' })).toBe('Pro');
    expect(displayCaselistSide('A', { event: 'pf' })).toBe('Pro');
    expect(displayCaselistSide('Neg', { caselist: 'hspf26' })).toBe('Con');
    expect(displayCaselistSide('N', { event: 'pf' })).toBe('Con');
    expect(displayCaselistSide('Pro', { caselist: 'hspolicy26', event: 'cx' })).toBe('Aff');
    expect(displayCaselistSide('Con', { caselist: 'hsld26', event: 'ld' })).toBe('Neg');
    expect(displayCaselistSide('A', { caselist: 'ndtceda26' })).toBe('Aff');
    expect(displayCaselistSide('N', { caselist: 'ndtceda26' })).toBe('Neg');
    expect(displayCaselistSide('')).toBe('');
  });

  it('formats tournament and round segments identically to openCaselist postRound', () => {
    expect(formatCaselistTournament('TOC 2026')).toBe('TOC-2026');
    expect(formatCaselistTournament('  Harvard / MIT 2026  ')).toBe('Harvard-MIT-2026');
    expect(formatCaselistTournament('A\\B Invitational')).toBe('AB-Invitational');
    expect(formatCaselistTournament('All Tournaments')).toBe('All-Tournaments');
    expect(formatCaselistTournament('')).toBe('');

    expect(formatCaselistRound('1')).toBe('Round-1');
    expect(formatCaselistRound('4')).toBe('Round-4');
    expect(formatCaselistRound('Octas')).toBe('Octas');
    expect(formatCaselistRound('Doubles')).toBe('Doubles');
    expect(formatCaselistRound('Finals')).toBe('Finals');
    expect(formatCaselistRound('All')).toBe('All-Rounds');
    expect(formatCaselistRound('Double Octas')).toBe('Double-Octas');
    expect(formatCaselistRound('Round 4')).toBe('Round-4');
    expect(formatCaselistRound('')).toBe('');
  });

  it('builds exact openCaselist filenames for complete PF, Policy, LD, elim, and All rounds', () => {
    expect(
      resolveCaselistFilename({
        caselist: 'hspf26',
        event: 'pf',
        school: 'Cranbrook',
        team: 'FoZh',
        side: 'Aff',
        tournament: 'TOC 2026',
        round: '4',
      }),
    ).toEqual({
      filename: 'Cranbrook-FoZh-Pro-TOC-2026-Round-4.docx',
      complete: true,
      missing: [],
    });

    expect(
      resolveCaselistFilename({
        caselist: 'hspolicy26',
        event: 'cx',
        school: 'HoraceMann',
        team: 'ErCh',
        side: 'Neg',
        tournament: 'Glenbrooks',
        round: 'Octas',
      }),
    ).toEqual({
      filename: 'HoraceMann-ErCh-Neg-Glenbrooks-Octas.docx',
      complete: true,
      missing: [],
    });

    expect(
      formatCaselistFilename({
        caselist: 'hsld26',
        event: 'ld',
        school: 'Greenhill',
        team: 'AB',
        side: 'A',
        tournament: 'All Tournaments',
        round: 'All',
      }),
    ).toBe('Greenhill-AB-Aff-All-Tournaments-All-Rounds.docx');

    expect(
      formatCaselistFilename({
        caselist: 'hspf26',
        school: 'Lexington',
        team: 'KL',
        side: 'N',
        tournament: 'Harvard / MIT',
        round: '2',
        extension: '.pdf',
      }),
    ).toBe('Lexington-KL-Con-Harvard-MIT-Round-2.pdf');

    // Unsupported extensions fall back to .docx
    expect(
      formatCaselistFilename({
        caselist: 'hspf26',
        school: 'Lexington',
        team: 'KL',
        side: 'A',
        tournament: 'TOC',
        round: '1',
        extension: '.exe',
      }),
    ).toBe('Lexington-KL-Pro-TOC-Round-1.docx');
  });

  it('falls back cleanly when fields are missing and reports missing fields', () => {
    expect(
      resolveCaselistFilename({
        caselist: 'hspf26',
        school: 'Cranbrook',
        team: 'FoZh',
        side: 'Aff',
        tournament: 'TOC 2026',
        round: '',
      }),
    ).toEqual({
      filename: 'Cranbrook-FoZh-Pro-TOC-2026.docx',
      complete: false,
      missing: ['round'],
    });

    expect(
      resolveCaselistFilename({
        caselist: 'hspf26',
        school: '',
        team: '',
        side: 'Aff',
        tournament: 'TOC 2026',
        round: '4',
      }),
    ).toEqual({
      filename: 'Pro-TOC-2026-Round-4.docx',
      complete: false,
      missing: ['school', 'team'],
    });

    // When only default side is present and all identifying fields are empty, fall back to doc name or Speech
    expect(
      resolveCaselistFilename({
        caselist: 'hspf26',
        school: '',
        team: '',
        side: 'Aff',
        tournament: '',
        round: '',
        fallback: 'Cutting Board.docx',
      }),
    ).toEqual({
      filename: 'Cutting Board.docx',
      complete: false,
      missing: ['school', 'team', 'tournament', 'round'],
    });

    expect(
      resolveCaselistFilename({
        caselist: 'hspf26',
        side: 'Aff',
      }),
    ).toEqual({
      filename: 'Speech.docx',
      complete: false,
      missing: ['school', 'team', 'tournament', 'round'],
    });
  });
});

describe('draftRoundReportFromDoc', () => {
  it('extracts innermost argument headings under nested pocket/hat/block structure and ignores card paragraphs', () => {
    const d = doc(
      p('pocket', '1AC'),
      p('hat', 'False Profits'),
      p('tag', 'Carbon pricing cuts emissions rapidly'),
      p('normal', ['Smith 24', [cite()]], ', Stanford Energy Review'),
      p('normal', 'Body text of the evidence card.'),
      p('hat', 'Advantages'),
      p('block', 'Warming'),
      p('tag', 'Warming causes extinction'),
      p('normal', ['Jones 25', [cite()]]),
      p('normal', 'More card body text.'),
      p('block', 'Hegemony'),
      p('tag', 'US leadership prevents conflict'),
      p('normal', 'Body paragraph'),
    );

    expect(draftRoundReportFromDoc(d)).toBe('1AC -- False Profits, Warming, Hegemony');
  });

  it('resolves speech codes from parent headings, child headings, and filename fallback', () => {
    const withParentAndChild = doc(
      p('pocket', '1NC'),
      p('hat', 'Politics DA'),
      p('hat', '2NR - Cap K'),
      p('block', 'Framework'),
    );
    expect(draftRoundReportFromDoc(withParentAndChild)).toBe(
      '1NC -- Politics DA\n2NR -- Framework',
    );

    const noParentCode = doc(
      p('pocket', 'Neg'),
      p('hat', '1NC -- Politics DA'),
      p('hat', '2NR -- Cap K'),
    );
    expect(draftRoundReportFromDoc(noParentCode)).toBe('1NC -- Politics DA\n2NR -- Cap K');

    const filenameFallback = doc(
      p('pocket', 'Aff Case'),
      p('hat', 'False Profits'),
      p('hat', "Fool's Gold"),
    );
    expect(draftRoundReportFromDoc(filenameFallback, 'Rd 4 Aff vs HM - 1AC.docx')).toBe(
      "1AC -- False Profits, Fool's Gold",
    );
    expect(draftRoundReportFromDoc(filenameFallback)).toBe("False Profits, Fool's Gold");
  });

  it('skips empty, container, and pure speech-code filler headings', () => {
    const d = doc(
      p('pocket', '1AC'),
      p('hat', ''),
      p('hat', '   '),
      p('hat', '1AC ---'),
      p('hat', 'Contention 1'),
      p('block', 'Clean Energy'),
      p('pocket', '2AR'),
      p('hat', '2AR:'),
    );

    expect(draftRoundReportFromDoc(d)).toBe('1AC -- Clean Energy');
  });

  it('deduplicates repeated headings case-insensitively per speech while keeping cross-speech extensions', () => {
    const d = doc(
      p('pocket', '1AC'),
      p('hat', 'False Profits'),
      p('hat', 'false profits'),
      p('hat', "Fool's Gold"),
      p('pocket', '2AR'),
      p('hat', 'False Profits'),
      p('hat', 'FALSE PROFITS'),
    );

    expect(draftRoundReportFromDoc(d)).toBe("1AC -- False Profits, Fool's Gold\n2AR -- False Profits");
  });
});

describe('friendlyDebateError and debate state helpers', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('maps debate IPC error codes and HTTP statuses to concise user-facing messages', () => {
    expect(friendlyDebateError('caselist_rejected: Invalid round')).toBe(
      'openCaselist rejected the request: Invalid round',
    );
    expect(friendlyDebateError('caselist_rejected:')).toBe('openCaselist rejected the request.');
    expect(friendlyDebateError('bad_login')).toBe('Incorrect Tabroom email or password.');
    expect(friendlyDebateError('not_logged_in')).toBe('Sign in to Tabroom first.');
    expect(friendlyDebateError('login_expired')).toBe('Your Tabroom session expired. Sign in again.');
    expect(friendlyDebateError('cancelled')).toBe('Sign-in was cancelled.');
    expect(friendlyDebateError('rate_limited')).toBe(
      'openCaselist rate limit reached. Wait a moment and try again.',
    );
    expect(friendlyDebateError('upload_unknown')).toContain('Upload result could not be confirmed');
    expect(friendlyDebateError('too_large')).toContain('too large');
    expect(friendlyDebateError('no_bridge')).toContain('Falcon desktop app');
    expect(friendlyDebateError('http_401')).toContain('Sign in to Tabroom again');
    expect(friendlyDebateError('http_429')).toContain('Rate limit reached');
    expect(friendlyDebateError('http_503')).toContain('server error');
    expect(friendlyDebateError('mystery_code', 'Custom fallback')).toBe('Custom fallback');
    expect(friendlyDebateError('mystery_code')).toBe('mystery_code');
    expect(friendlyDebateError('')).toBe('Something went wrong.');
  });

  it('returns a realistic demo round and persists round/caselist state', () => {
    const demo = getDemoRound();
    expect(demo.id).toBe('demo-1');
    expect(demo.tournament).toBe('TOC 2026');
    expect(demo.round).toBe('4');
    expect(demo.side).toBe('Aff');
    expect(demo.opponent).toBe('Horace Mann ErCh');
    expect(demo.judge).toBe('Anthony Trufanov');
    expect(demo.judgeId).toBe('15555');
    expect(demo.room).toBe('Rm 204');
    expect(demo.current).toBe(true);
    expect(demo.manual).toBe(true);
    expect(Number.isNaN(Date.parse(demo.startTime ?? ''))).toBe(false);

    expect(getActiveRound()).toBeNull();
    setActiveRound(demo);
    expect(getActiveRound()?.opponent).toBe('Horace Mann ErCh');
    setActiveRound(null);
    expect(getActiveRound()).toBeNull();

    expect(getScoutCaselist()).toBe('hspf26');
    setScoutCaselist('hsld26');
    expect(getScoutCaselist()).toBe('hsld26');

    // Wiki scope defaults to [scoutCaselist, 'openev'] and persists updates
    expect(getWikiScope()).toEqual(['hsld26', 'openev']);
    setWikiScope(['hspf26', 'hspolicy26', 'openev']);
    expect(getWikiScope()).toEqual(['hspf26', 'hspolicy26', 'openev']);
  });

  it('formats caselist slugs into clean, human-readable circuit labels', () => {
    expect(formatCircuitLabel('ndtceda26')).toBe('College Policy');
    expect(formatCircuitLabel('hspolicy26')).toBe('HS Policy');
    expect(formatCircuitLabel('hsld26')).toBe('HS LD');
    expect(formatCircuitLabel('hspf26')).toBe('HS PF');
    expect(formatCircuitLabel('nfald26')).toBe('NFA LD');
    expect(formatCircuitLabel('openev')).toBe('OpenEv');
    expect(formatCircuitLabel('openev-2026')).toBe('OpenEv');
    expect(formatCircuitLabel('custom26', 'Custom Circuit 25–26')).toBe('Custom Circuit');
  });

  it('formats the debate account label with display name first and clean email-prefix fallback', () => {
    expect(formatDebateAccountLabel({ name: 'Alex Kim', email: 'alex.kim@example.com' })).toBe('Alex Kim');
    expect(formatDebateAccountLabel({ name: '  Alex Kim  ', email: '' })).toBe('Alex Kim');
    expect(formatDebateAccountLabel({ name: '', email: 'alex.kim@example.com' })).toBe('alex.kim');
    expect(formatDebateAccountLabel({ name: 'alex.kim@example.com', email: 'alex.kim@example.com' })).toBe('alex.kim');
    expect(formatDebateAccountLabel({ name: '', email: '' })).toBe('Signed in');
    expect(formatDebateAccountLabel(null)).toBe('Signed in');
  });
});
