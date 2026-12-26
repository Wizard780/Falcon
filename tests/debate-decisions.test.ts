import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import { formatDecisionBadge } from '../src/debate/decisions';
import { DebateDrawer } from '../src/ui/DebateDrawer';
import { ParadigmStrip } from '../src/ui/ParadigmStrip';
import type { DebateBridge, TabroomRound } from '../src/debate/types';
import { bridge } from '../src/editor/host';
import { resetPrefs } from '../src/editor/prefs';

describe('formatDecisionBadge (src/debate/decisions.ts)', () => {
  it('formats Tabroom and report wins, losses, panels, byes, and splits', () => {
    expect(
      formatDecisionBadge({
        outcome: 'W',
        label: 'W',
        ballotsWon: 1,
        ballotsLost: 0,
        ballots: ['W'],
        source: 'tabroom',
      }),
    ).toEqual({
      tone: 'w',
      label: 'W',
      ariaLabel: 'Win',
      title: 'Win · Detected from Tabroom',
    });

    expect(
      formatDecisionBadge({
        outcome: 'W',
        label: 'W 2-1',
        ballotsWon: 2,
        ballotsLost: 1,
        ballots: ['W', 'W', 'L'],
        source: 'tabroom',
      }),
    ).toEqual({
      tone: 'w',
      label: 'W 2-1',
      ariaLabel: 'Win (2-1)',
      title: 'Win (2-1) · Detected from Tabroom',
    });

    expect(
      formatDecisionBadge({
        outcome: 'L',
        label: 'L 1-2',
        ballotsWon: 1,
        ballotsLost: 2,
        ballots: ['W', 'L', 'L'],
        source: 'report',
      }),
    ).toEqual({
      tone: 'l',
      label: 'L 1-2',
      ariaLabel: 'Loss (1-2)',
      title: 'Loss (1-2) · From caselist report',
    });

    expect(
      formatDecisionBadge({
        outcome: 'BYE',
        label: 'BYE',
        ballotsWon: 1,
        ballotsLost: 0,
        source: 'tabroom',
      }),
    ).toEqual({
      tone: 'bye',
      label: 'BYE',
      ariaLabel: 'Bye',
      title: 'Bye · Detected from Tabroom',
    });

    expect(
      formatDecisionBadge({
        outcome: 'SPLIT',
        label: '1-1',
        ballotsWon: 1,
        ballotsLost: 1,
        ballots: ['W', 'L'],
        source: 'tabroom',
      }),
    ).toEqual({
      tone: 'split',
      label: '1-1',
      ariaLabel: 'Split decision (1-1)',
      title: 'Split decision (1-1) · Detected from Tabroom',
    });
  });

  it('supports legacy parsed report fallback, checking state, and explicit N/A / No Decision fallbacks', () => {
    expect(formatDecisionBadge(null, { legacyResult: 'W' })).toEqual({
      tone: 'w',
      label: 'W',
      ariaLabel: 'Win',
      title: 'Win · From caselist report',
    });

    expect(formatDecisionBadge(null, { checking: true })).toEqual({
      tone: 'checking',
      label: '…',
      ariaLabel: 'Checking Tabroom for decision',
      title: 'Checking Tabroom for round decision…',
    });

    expect(formatDecisionBadge(null)).toEqual({
      tone: 'na',
      label: 'N/A',
      ariaLabel: 'No Decision',
      title: 'No Decision — unavailable on Tabroom',
    });

    expect(formatDecisionBadge(undefined, { isCurrent: true })).toEqual({
      tone: 'na',
      label: 'N/A',
      ariaLabel: 'No Decision',
      title: 'No Decision — ballot not released on Tabroom yet',
    });

    expect(formatDecisionBadge(null, { authRequired: true })).toEqual({
      tone: 'na',
      label: 'N/A',
      ariaLabel: 'No Decision',
      title: 'No Decision — sign in to Tabroom to detect decisions',
    });

    expect(formatDecisionBadge(null, { unreachable: true })).toEqual({
      tone: 'na',
      label: '?',
      ariaLabel: "Tabroom didn't answer",
      title: "Tabroom didn't answer. Reopen the team to try again.",
    });
  });
});

function makeDebateBridgeMock(overrides: Partial<DebateBridge> = {}): DebateBridge {
  return {
    authStatus: vi.fn(async () => ({
      ok: true as const,
      loggedIn: true,
      email: 'debater@example.com',
      hasTabroomCookies: true,
      hasCaselistToken: true,
    })),
    login: vi.fn(async () => ({ ok: true as const, loggedIn: true })),
    loginWindow: vi.fn(async () => ({ ok: true as const, loggedIn: true })),
    logout: vi.fn(async () => ({ ok: true as const })),
    getRounds: vi.fn(async () => ({ ok: true as const, current: false, rounds: [] })),
    resolveDecisions: vi.fn(async () => ({ ok: true as const, decisions: {}, tabroomChecked: true })),
    getParadigm: vi.fn(async () => ({ ok: false as const, error: 'not_found' })),
    listCaselists: vi.fn(async () => ({ ok: true as const, caselists: [{ name: 'hspf26', label: 'HS PF 25-26' }] })),
    listSchools: vi.fn(async () => ({ ok: true as const, schools: [] })),
    listTeams: vi.fn(async () => ({ ok: true as const, teams: [] })),
    scout: vi.fn(async () => ({ ok: true as const, caselist: null, match: null, candidates: [], teamData: null })),
    getTeam: vi.fn(async () => ({ ok: true as const, notes: '', rounds: [], cites: [] })),
    searchTeams: vi.fn(async () => ({ ok: true as const, teams: [] })),
    searchLocal: vi.fn(async () => ({ ok: true as const, hits: [], totalIndexed: 0 })),
    syncIndex: vi.fn(async () => ({ ok: true as const, recentCount: 0, openevCount: 0, totalIndexed: 0 })),
    searchWiki: vi.fn(async () => ({
      ok: true as const,
      status: 'done' as const,
      hits: [],
      localHits: [],
      rateLimit: {
        search: { limit: 4, remaining: 4, resetAt: null, waitMs: 0 },
        api: { limit: 1500, remaining: 1500, resetAt: null, waitMs: 0 },
        localIndexed: 0,
      },
      done: 1,
      total: 1,
    })),
    cancelSearch: vi.fn(async () => ({ ok: true as const })),
    rateLimitStatus: vi.fn(async () => ({
      ok: true as const,
      rateLimit: {
        search: { limit: 4, remaining: 4, resetAt: null, waitMs: 0 },
        api: { limit: 1500, remaining: 1500, resetAt: null, waitMs: 0 },
        localIndexed: 0,
      },
    })),
    downloadOpenSource: vi.fn(async () => ({ ok: false as const, error: 'not_found' })),
    uploadRound: vi.fn(async () => ({ ok: false as const, error: 'not_found' })),
    onSearchProgress: vi.fn(() => () => {}),
    ...overrides,
  };
}

describe('DebateDrawer and ParadigmStrip decision badges', () => {
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let origDebate: DebateBridge | undefined;

  beforeEach(() => {
    resetPrefs();
    localStorage.clear();
    origDebate = bridge.debate;
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    el.remove();
    bridge.debate = origDebate;
    vi.restoreAllMocks();
  });

  it('renders detected Tabroom decisions and muted N/A fallbacks in the Round tab', async () => {
    const mockDebate = makeDebateBridgeMock({
      getRounds: vi.fn(async () => ({
        ok: true as const,
        current: true,
        rounds: [
          {
            id: 'r1',
            tournament: 'TOC 2026',
            round: '4',
            side: 'Aff',
            opponent: 'Horace Mann ErCh',
            judge: 'Anthony Trufanov',
            room: 'Rm 204',
            current: true,
            decision: { outcome: 'W' as const, label: 'W', ballotsWon: 1, ballotsLost: 0, source: 'tabroom' as const },
            decisionChecked: true,
          },
          {
            id: 'r2',
            tournament: 'Glenbrooks',
            round: 'Octas',
            side: 'Neg',
            opponent: 'Lexington AB',
            judge: 'Panel',
            current: false,
            decision: { outcome: 'L' as const, label: 'L 1-2', ballotsWon: 1, ballotsLost: 2, source: 'tabroom' as const },
            decisionChecked: true,
          },
          {
            id: 'r3',
            tournament: 'TOC 2026',
            round: '5',
            side: 'Aff',
            opponent: 'Greenhill XY',
            judge: 'Jane Doe',
            current: true,
            decision: null,
            decisionChecked: true,
          },
        ],
      })),
    });
    bridge.debate = mockDebate;

    await act(async () => {
      root.render(
        createElement(DebateDrawer, {
          open: true,
          tab: 'round',
          onTab: () => {},
          onClose: () => {},
          activeRound: null,
          onSetActiveRound: () => {},
          paradigm: null,
          paradigmLoading: false,
          paradigmError: null,
          onSelectJudge: () => {},
          onRefreshParadigm: () => {},
          stripHidden: false,
          onToggleStrip: () => {},
          loggedIn: true,
          onAuthChange: () => {},
          scoutRequest: null,
          docs: [{ id: 1, name: 'Untitled', dirty: false, speech: false }],
          activeDocId: 1,
          speechDocId: null,
          getDocNode: () => null,
          onOpenBytes: async () => {},
          onNewSpeechDoc: () => {},
          onRenameSpeechDoc: () => {},
          flash: () => {},
        }),
      );
    });

    const pullBtn = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Pull Tabroom Rounds'),
    );
    expect(pullBtn).toBeTruthy();

    await act(async () => {
      pullBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(el.querySelector('.db-badge.w')?.textContent).toBe('W');
    expect(el.querySelector('.db-badge.l')?.textContent).toBe('L 1-2');
    const naBadge = el.querySelector('.db-badge.na');
    expect(naBadge?.textContent).toBe('N/A');
    expect(naBadge?.getAttribute('aria-label')).toBe('No Decision');
  });

  it('resolves Tabroom decisions for scouted Caselist rounds and displays N/A when unavailable', async () => {
    const mockDebate = makeDebateBridgeMock({
      scout: vi.fn(async () => ({
        ok: true as const,
        caselist: { name: 'hspf26', label: 'HS PF 25-26' },
        match: { school: 'Cranbrook', schoolLabel: 'Cranbrook', team: 'FoZh', label: 'Cranbrook FoZh', debaters: ['Fong', 'Zhou'] },
        candidates: [],
        teamData: {
          notes: '',
          rounds: [
            {
              id: 'sr1',
              side: 'A',
              tournament: 'Glenbrooks',
              round: 'Octas',
              opponent: 'Lexington AB',
              judge: 'Panel',
              report: '1AC -- Warming',
              opensource: null,
              video: null,
              updated: null,
              parsed: { own: ['Warming'], final: [], result: null },
              decision: null,
            },
            {
              id: 'sr2',
              side: 'N',
              tournament: 'Glenbrooks',
              round: '5',
              opponent: 'Greenhill XY',
              judge: 'Jane Doe',
              report: '1NC -- Cap K',
              opensource: null,
              video: null,
              updated: null,
              parsed: { own: ['Cap K'], final: [], result: null },
              decision: null,
            },
          ],
          cites: [],
        },
      })),
      resolveDecisions: vi.fn(async () => ({
        ok: true as const,
        tabroomChecked: true,
        authRequired: false,
        decisions: {
          sr1: { outcome: 'W' as const, label: 'W 2-1', ballotsWon: 2, ballotsLost: 1, source: 'tabroom' as const },
          sr2: null,
        },
      })),
    });
    bridge.debate = mockDebate;

    await act(async () => {
      root.render(
        createElement(DebateDrawer, {
          open: true,
          tab: 'scout',
          onTab: () => {},
          onClose: () => {},
          activeRound: null,
          onSetActiveRound: () => {},
          paradigm: null,
          paradigmLoading: false,
          paradigmError: null,
          onSelectJudge: () => {},
          onRefreshParadigm: () => {},
          stripHidden: false,
          onToggleStrip: () => {},
          loggedIn: true,
          onAuthChange: () => {},
          scoutRequest: { opponent: 'Cranbrook FZ', nonce: 1 },
          docs: [{ id: 1, name: 'Untitled', dirty: false, speech: false }],
          activeDocId: 1,
          speechDocId: null,
          getDocNode: () => null,
          onOpenBytes: async () => {},
          onNewSpeechDoc: () => {},
          onRenameSpeechDoc: () => {},
          flash: () => {},
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(mockDebate.resolveDecisions).toHaveBeenCalledTimes(1);
    expect(el.querySelector('.db-badge.w')?.textContent).toBe('W 2-1');
    const naBadge = el.querySelector('.db-badge.na');
    expect(naBadge?.textContent).toBe('N/A');
    expect(naBadge?.getAttribute('aria-label')).toBe('No Decision');
  });

  it("says Tabroom didn't answer instead of N/A when the lookup timed out, keeping decisions it found", async () => {
    const mockDebate = makeDebateBridgeMock({
      scout: vi.fn(async () => ({
        ok: true as const,
        caselist: { name: 'hspf26', label: 'HS PF 25-26' },
        match: { school: 'Cranbrook', schoolLabel: 'Cranbrook', team: 'FoZh', label: 'Cranbrook FoZh', debaters: ['Fong', 'Zhou'] },
        candidates: [],
        teamData: {
          notes: '',
          rounds: [
            {
              id: 'sr1',
              side: 'A',
              tournament: 'Glenbrooks',
              round: 'Octas',
              opponent: 'Lexington AB',
              judge: 'Panel',
              report: '1AC -- Warming',
              opensource: null,
              video: null,
              updated: null,
              parsed: { own: ['Warming'], final: [], result: null },
              decision: null,
            },
            {
              id: 'sr2',
              side: 'N',
              tournament: 'Glenbrooks',
              round: '5',
              opponent: 'Greenhill XY',
              judge: 'Jane Doe',
              report: '1NC -- Cap K',
              opensource: null,
              video: null,
              updated: null,
              parsed: { own: ['Cap K'], final: [], result: null },
              decision: null,
            },
          ],
          cites: [],
        },
      })),
      resolveDecisions: vi.fn(async () => ({
        ok: true as const,
        tabroomChecked: false,
        tabroomUnreachable: true,
        authRequired: false,
        decisions: {
          sr1: { outcome: 'W' as const, label: 'W 2-1', ballotsWon: 2, ballotsLost: 1, source: 'tabroom' as const },
          sr2: null,
        },
      })),
    });
    bridge.debate = mockDebate;

    await act(async () => {
      root.render(
        createElement(DebateDrawer, {
          open: true,
          tab: 'scout',
          onTab: () => {},
          onClose: () => {},
          activeRound: null,
          onSetActiveRound: () => {},
          paradigm: null,
          paradigmLoading: false,
          paradigmError: null,
          onSelectJudge: () => {},
          onRefreshParadigm: () => {},
          stripHidden: false,
          onToggleStrip: () => {},
          loggedIn: true,
          onAuthChange: () => {},
          scoutRequest: { opponent: 'Cranbrook FZ', nonce: 1 },
          docs: [{ id: 1, name: 'Untitled', dirty: false, speech: false }],
          activeDocId: 1,
          speechDocId: null,
          getDocNode: () => null,
          onOpenBytes: async () => {},
          onNewSpeechDoc: () => {},
          onRenameSpeechDoc: () => {},
          flash: () => {},
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });

    expect(mockDebate.resolveDecisions).toHaveBeenCalledTimes(1);
    expect(el.querySelector('.db-badge.w')?.textContent).toBe('W 2-1');
    const naBadge = el.querySelector('.db-badge.na');
    expect(naBadge?.textContent).toBe('?');
    expect(naBadge?.getAttribute('aria-label')).toBe("Tabroom didn't answer");
  });

  it('shows decision badge or muted N/A for past rounds in ParadigmStrip', async () => {
    const pastDecided: TabroomRound = {
      id: 'p1',
      tournament: 'Glenbrooks',
      round: 'Octas',
      side: 'Aff',
      opponent: 'Lexington AB',
      judge: 'Anthony Trufanov',
      current: false,
      decision: { outcome: 'W', label: 'W 2-1', ballotsWon: 2, ballotsLost: 1, source: 'tabroom' },
    };

    await act(async () => {
      root.render(
        createElement(ParadigmStrip, {
          round: pastDecided,
          paradigm: null,
          loading: false,
          error: null,
          onSelectJudge: () => {},
          onRefreshParadigm: () => {},
          onOpenDrawer: () => {},
          onScoutOpponent: () => {},
          onNewSpeechDoc: () => {},
          onRenameSpeechDoc: () => {},
          onHide: () => {},
          flash: () => {},
        }),
      );
    });
    expect(el.querySelector('.jp-round .db-badge.w')?.textContent).toBe('W 2-1');

    const pastUndecided: TabroomRound = { ...pastDecided, id: 'p2', decision: null };
    await act(async () => {
      root.render(
        createElement(ParadigmStrip, {
          round: pastUndecided,
          paradigm: null,
          loading: false,
          error: null,
          onSelectJudge: () => {},
          onRefreshParadigm: () => {},
          onOpenDrawer: () => {},
          onScoutOpponent: () => {},
          onNewSpeechDoc: () => {},
          onRenameSpeechDoc: () => {},
          onHide: () => {},
          flash: () => {},
        }),
      );
    });
    expect(el.querySelector('.jp-round .db-badge.na')?.textContent).toBe('N/A');
    expect(el.querySelector('.jp-round .db-badge.na')?.getAttribute('aria-label')).toBe('No Decision');
  });
});
