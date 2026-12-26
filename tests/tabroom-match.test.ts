// @vitest-environment node
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const tab = require('../electron/debate/tabroom.cjs');
const ref = require('./tabroom-match-reference.cjs');

// Deterministic generator, so a failure always reproduces.
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

const BASES = [
  'Glenbrooks Speech and Debate Tournament', 'Harvard National Forensics Tournament', 'University of Kentucky Season Opener',
  'UK Season Opener', 'UKSO', 'Tournament of Champions', 'TOC', 'TOC Digital', 'NSDA Nationals', 'National Speech & Debate',
  'Cal Invitational', 'UC Berkeley Invitational', 'Berkeley', 'GDS Invitational', 'Georgetown Day', 'MBA Round Robin',
  'Montgomery Bell Academy', 'NDT', 'Greenhill Fall Classic', 'Greenhill', 'Blake', 'The Blake Invitational', "Apple Valley's Invitational",
  'Emory Barkley Forum', 'Barkley Forum for High Schools', 'Stanford Invitational', 'Stanford', 'Bronx Science', 'Yale', 'Yale Invitational',
  'The Invitational', 'Open', 'Round Robin', 'Jack Howe Memorial', 'Jack Howe', 'Valley Mid America Cup', 'Durham Academy',
  'Princeton Classic', 'Penn', 'Sunvitational', '', '   ', 'a', '2025', 'X-2024-Y',
];
const ROUNDS = ['1', '2', 'Round 3', 'Rd 4', 'R5', 'Prelim 6', 'Doubles', 'Double Octas', 'Octas', 'Octofinals', 'Quarters', 'QF', 'Semis', 'Finals', 'F', '', 'Bye'];
const SIDES = ['Aff', 'Neg', 'A', 'N', 'Pro', 'Con', 'Bye', ''];
const SCHOOLS = ['Lexington', 'Greenhill', 'Cranbrook', 'Strake Jesuit', 'Harker', 'Loyola', 'Bronx Science HS', 'Plano West', ''];
const JUDGES = ['Smith, Jane', 'Jane Smith', 'Lee', 'Patel, Ravi; Kim, Mia', 'Mia Kim & Jo Chen', 'Nguyen', ''];

function makeName(r: () => number, pool = BASES) {
  let s = pool[Math.floor(r() * pool.length)];
  const roll = r();
  if (roll < 0.25) s = `${s} ${2019 + Math.floor(r() * 9)}`;
  else if (roll < 0.35) s = `${2019 + Math.floor(r() * 9)} ${s}`;
  else if (roll < 0.45) s = s.toUpperCase();
  else if (roll < 0.5) s = `  ${s.replace(/ /g, '  ')} `;
  else if (roll < 0.55) s = `${s}!`;
  return s;
}

function makeRound(r: () => number, i: number) {
  const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
  return {
    id: i,
    tournament: r() < 0.08 ? undefined : makeName(r),
    round: pick(ROUNDS),
    side: pick(SIDES),
    opponent: r() < 0.1 ? '' : `${pick(SCHOOLS)} ${String.fromCharCode(65 + Math.floor(r() * 4))}${String.fromCharCode(65 + Math.floor(r() * 4))}`,
    judge: pick(JUDGES),
    decision: r() < 0.7 ? { outcome: 'W' } : null,
  };
}

describe('Tabroom round matching with cached tournament names', () => {
  it('scores tournament names exactly as before', () => {
    const r = rng(7);
    let checked = 0;
    for (let i = 0; i < 20000; i++) {
      const a = makeName(r);
      const b = makeName(r);
      const opts = r() < 0.5 ? undefined : { seasonYear: r() < 0.5 ? null : 2020 + Math.floor(r() * 8), candidateDate: r() < 0.5 ? '' : `11/${1 + Math.floor(r() * 28)}/${2019 + Math.floor(r() * 9)}` };
      // Twice each, so both a fresh clean-up and a cached one are compared.
      for (let k = 0; k < 2; k++) {
        expect(tab.scoreTournamentName(a, b, opts)).toBe(ref.scoreTournamentName(a, b, opts));
        expect(tab.tournamentsLikelyMatch(a, b)).toBe(ref.tournamentsLikelyMatch(a, b));
        checked++;
      }
    }
    expect(checked).toBe(40000);
  });

  it('still scores correctly once the cache has dropped old names', () => {
    const r = rng(11);
    const many = Array.from({ length: 6000 }, (_, i) => `${makeName(r)} ${i}`);
    for (const name of many) expect(tab.scoreTournamentName(name, 'TOC 2025')).toBe(ref.scoreTournamentName(name, 'TOC 2025'));
    for (const name of many.slice(0, 50)) expect(tab.scoreTournamentName('UK 2024', name)).toBe(ref.scoreTournamentName('UK 2024', name));
  });

  it('picks the same Tabroom round for every caselist round as before', () => {
    const r = rng(3);
    let matched = 0;
    for (let t = 0; t < 300; t++) {
      const candidates: unknown[] = Array.from({ length: 5 + Math.floor(r() * 40) }, (_, i) => makeRound(r, i));
      if (r() < 0.1) candidates.push(null);
      for (let q = 0; q < 10; q++) {
        const target = r() < 0.5 ? { ...(candidates[Math.floor(r() * candidates.length)] || {}), side: SIDES[Math.floor(r() * SIDES.length)] } : makeRound(r, -1);
        const opts = { sameTournamentContext: r() < 0.3 };
        const got = tab.matchTabroomRoundDecision(target, candidates, opts);
        expect(got).toBe(ref.matchTabroomRoundDecision(target, candidates, opts));
        if (got) matched++;
      }
    }
    // The generator must produce real matches, or the comparison above proves little.
    expect(matched).toBeGreaterThan(500);
  });
});

describe('Tabroom round matching work', () => {
  const realReplace = String.prototype.replace;
  const RealRegExp = globalThis.RegExp;
  afterEach(() => {
    String.prototype.replace = realReplace;
    globalThis.RegExp = RealRegExp;
  });

  // Counts tournament-name clean-ups: the year-stripping regex is used only there. Counts every `new RegExp` too.
  function countWork(fn: () => void) {
    let cleanups = 0;
    let regexps = 0;
    String.prototype.replace = function (this: string, pattern: unknown, ...rest: unknown[]) {
      if (pattern instanceof RealRegExp && pattern.source === '\\b20\\d{2}\\b') cleanups++;
      return (realReplace as (...a: unknown[]) => string).call(this, pattern, ...rest);
    } as typeof String.prototype.replace;
    globalThis.RegExp = new Proxy(RealRegExp, {
      construct(target, args) {
        regexps++;
        return new target(...(args as [string]));
      },
    });
    try {
      fn();
    } finally {
      String.prototype.replace = realReplace;
      globalThis.RegExp = RealRegExp;
    }
    return { cleanups, regexps };
  }

  it('cleans each tournament name up once, not once per pair of rounds', () => {
    // 100 caselist rounds against 200 Tabroom rounds from 25 tournaments: 20,000 pairs, 50 distinct names.
    const tourns = Array.from({ length: 25 }, (_, i) => `Work Test Invitational ${i}`);
    const tabroomRounds = Array.from({ length: 200 }, (_, i) => ({ tournament: `${tourns[i % 25]} 2025`, round: String(1 + (i % 6)), side: 'Aff', opponent: 'Lexington AB', judge: 'Smith, Jane', decision: { outcome: 'W' } }));
    const caselistRounds = Array.from({ length: 100 }, (_, i) => ({ tournament: tourns[i % 25], round: String(1 + (i % 6)), side: 'A', opponent: 'Lexington AB', judge: 'Jane Smith' }));
    let matched = 0;
    const work = countWork(() => {
      for (const cr of caselistRounds) if (tab.matchTabroomRoundDecision(cr, tabroomRounds)) matched++;
    });
    expect(matched).toBe(100);
    // Before the cache: about 4 clean-ups and 9 new RegExps per pair, 80,000 and 180,000 here.
    expect(work.cleanups).toBeLessThanOrEqual(2 * 50);
    expect(work.regexps).toBe(0);
  });

  it('forgets old names past its size limit, so the main process does not grow forever', () => {
    const first = 'Forgetting Test Classic';
    expect(countWork(() => tab.scoreTournamentName(first, 'Other Forgetting Name')).cleanups).toBeGreaterThan(0);
    expect(countWork(() => tab.scoreTournamentName(first, 'Other Forgetting Name')).cleanups).toBe(0);
    // More distinct names than the cache holds (2,000) push the first one out.
    for (let i = 0; i < 2500; i++) tab.scoreTournamentName(`Filler Tournament ${i}`, 'Other Forgetting Name');
    expect(countWork(() => tab.scoreTournamentName(first, 'Other Forgetting Name')).cleanups).toBeGreaterThan(0);
  });
});
