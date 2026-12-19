import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import type { DebateBridge, TabroomRound } from '../src/debate/types';
import {
  UNDATED_YEAR_KEY,
  deriveRoundYear,
  extractRoundDate,
  extractYearFromText,
  extractYearOptions,
  filterTabroomRounds,
  formatRoundLabel,
  formatTournamentDateRange,
  getDefaultExpandedKeys,
  groupTabroomRounds,
  parseCalendarDate,
  parseRoundRank,
} from '../src/debate/rounds';
import { Accordion, AccordionItem } from '../src/ui/Accordion';

const SAMPLE_ROUNDS: TabroomRound[] = [
  // 2026 — TOC Digital Series 1 (newest, reverse order from Tabroom)
  {
    id: 'r1',
    tournament: 'TOC Digital Speech and Debate Series 1',
    round: '4',
    side: 'Aff',
    opponent: 'Golden State ST',
    judge: 'Andrews',
    startTime: '2026-02-15 14:30:00',
    current: true,
  },
  {
    id: 'r2',
    tournament: 'TOC Digital Speech and Debate Series 1',
    round: '3',
    side: 'Neg',
    opponent: 'Newton North ZH',
    judge: 'Patil',
    startTime: '2026-02-15 11:00:00',
  },
  {
    id: 'r3',
    tournament: 'TOC Digital Speech and Debate Series 1',
    round: '1',
    side: 'Aff',
    opponent: 'Vista Del Lago CS',
    judge: 'Jones',
    startTime: '2026-02-14 09:00:00',
  },
  // 2026 — Older tournament in same year (Citron Series 5)
  {
    id: 'r4',
    tournament: 'Citron Debate + Speech Series 5',
    round: '2',
    side: 'Neg',
    opponent: 'Milo & Blumenthal',
    judge: 'Ohayon',
    startTime: '2026-01-20 13:00:00',
  },
  {
    id: 'r5',
    tournament: 'Citron Debate + Speech Series 5',
    round: '1',
    side: 'Pro',
    opponent: 'Boker & Gaerman',
    judge: 'Katz',
    startTime: '2026-01-20 10:00:00',
  },
  // 2025 — John Lewis SVUDL (has elims + prelims, same day midnight timestamps)
  {
    id: 'r6',
    tournament: 'John Lewis SVUDL',
    round: 'Triples',
    side: 'Aff',
    opponent: 'Horace Mann LiCh',
    judge: 'Fang,Liu,Peng',
    startTime: '2025-11-16 00:00:00',
  },
  {
    id: 'r7',
    tournament: 'John Lewis SVUDL',
    round: '6',
    side: 'Aff',
    opponent: 'Bergen SS',
    judge: 'Burke',
    startTime: '2025-11-15 00:00:00',
  },
  {
    id: 'r8',
    tournament: 'John Lewis SVUDL',
    round: '5',
    side: 'Con',
    opponent: 'Nexus SZ',
    judge: 'Chen',
    startTime: '2025-11-15 00:00:00',
  },
  // 2024 — Same tournament name in an earlier year (must separate by year!)
  {
    id: 'r9',
    tournament: 'John Lewis SVUDL',
    round: '2',
    side: 'Neg',
    opponent: 'Lexington AB',
    judge: 'Miller',
    startTime: '2024-11-10 10:00:00',
  },
  // Undated round (no year/date anywhere)
  {
    id: 'r10',
    tournament: 'Practice Scrimmage',
    round: '1',
    side: 'Aff',
    opponent: 'Local XY',
    judge: 'Coach',
    startTime: '',
  },
];

describe('round date/year derivation and formatting (src/debate/rounds.ts)', () => {
  it('parses calendar dates cleanly without local timezone year shifting', () => {
    expect(parseCalendarDate('2025-01-01 00:00:00')).toBe('2025-01-01');
    expect(parseCalendarDate('2026-02-15T00:00:00Z')).toBe('2026-02-15');
    expect(parseCalendarDate('11/22/2025')).toBe('2025-11-22');
    expect(parseCalendarDate('11/22/25')).toBe('2025-11-22');
    expect(parseCalendarDate('Nov 22, 2025 10:30 AM')).toBe('2025-11-22');
    expect(parseCalendarDate('22 Nov 2025')).toBe('2025-11-22');
    expect(parseCalendarDate(1735689600)).toBe('2025-01-01');
    expect(parseCalendarDate('2025-02-31')).toBeNull();
    expect(parseCalendarDate('10:30 AM')).toBeNull();
    expect(parseCalendarDate('')).toBeNull();
  });

  it('derives year from explicit year, date, startTime, or tournament name', () => {
    expect(extractYearFromText(2026)).toBe(2026);
    expect(extractYearFromText('2025-01-01 00:00:00')).toBe(2025);
    expect(extractYearFromText('TOC 2026')).toBe(2026);
    expect(extractYearFromText('2024 Harvard Invitational')).toBe(2024);
    expect(extractYearFromText('Citron Debate + Speech Series 5')).toBeNull();

    expect(deriveRoundYear({ tournament: 'TOC 2026', startTime: '' })).toBe(2026);
    expect(deriveRoundYear({ tournament: 'Glenbrooks', date: '2025-11-22', startTime: '' })).toBe(2025);
    expect(deriveRoundYear({ tournament: 'Glenbrooks', year: 2024, startTime: '2025-01-01' })).toBe(2024);
    expect(extractRoundDate({ date: null, startTime: '2025-10-18 09:00:00' })).toBe('2025-10-18');
  });

  it('ranks prelim and elimination rounds cleanly and formats labels & date ranges', () => {
    expect(formatRoundLabel('4')).toBe('Rd 4');
    expect(formatRoundLabel('Triples')).toBe('Triples');
    expect(formatRoundLabel('')).toBe('Round');

    expect(parseRoundRank('1')).toBeLessThan(parseRoundRank('6'));
    expect(parseRoundRank('6')).toBeLessThan(parseRoundRank('Triples'));
    expect(parseRoundRank('Triples')).toBeLessThan(parseRoundRank('Doubles'));
    expect(parseRoundRank('Doubles')).toBeLessThan(parseRoundRank('Octas'));
    expect(parseRoundRank('Octas')).toBeLessThan(parseRoundRank('Quarters'));
    expect(parseRoundRank('Quarters')).toBeLessThan(parseRoundRank('Semis'));
    expect(parseRoundRank('Semis')).toBeLessThan(parseRoundRank('Finals'));

    expect(formatTournamentDateRange('2026-02-14', '2026-02-14')).toBe('Feb 14');
    expect(formatTournamentDateRange('2026-02-14', '2026-02-15')).toBe('Feb 14–15');
    expect(formatTournamentDateRange('2025-10-31', '2025-11-02')).toBe('Oct 31 – Nov 2');
    expect(formatTournamentDateRange('2026-02-14', '2026-02-15', true)).toBe('Feb 14–15, 2026');
  });
});

describe('hierarchical grouping and filtering (src/debate/rounds.ts)', () => {
  it('groups rounds by year descending (undated last), tournament recency, and round progression', () => {
    const groups = groupTabroomRounds(SAMPLE_ROUNDS, { currentYear: 2026 });

    expect(groups.map((g) => g.key)).toEqual(['2026', '2025', '2024', UNDATED_YEAR_KEY]);
    expect(groups.map((g) => g.label)).toEqual(['2026', '2025', '2024', 'Undated']);
    expect(groups[0]).toEqual(
      expect.objectContaining({
        key: '2026',
        tournamentCount: 2,
        roundCount: 5,
        hasCurrent: true,
      }),
    );

    // 2026 tournaments sorted with live / most recent first
    expect(groups[0].tournaments.map((t) => t.tournament)).toEqual([
      'TOC Digital Speech and Debate Series 1',
      'Citron Debate + Speech Series 5',
    ]);
    expect(groups[0].tournaments[0].dateRange).toBe('Feb 14–15');
    expect(groups[0].tournaments[0].rounds.map((r) => r.round)).toEqual(['4', '3', '1']);
    expect(groups[0].tournaments[1].rounds.map((r) => r.round)).toEqual(['2', '1']);

    // 2025 John Lewis SVUDL orders Triples -> Rd 6 -> Rd 5 even with midnight timestamps
    expect(groups[1].tournaments).toHaveLength(1);
    expect(groups[1].tournaments[0].tournament).toBe('John Lewis SVUDL');
    expect(groups[1].tournaments[0].dateRange).toBe('Nov 15–16');
    expect(groups[1].tournaments[0].rounds.map((r) => r.round)).toEqual(['Triples', '6', '5']);

    // 2024 John Lewis SVUDL stays distinct from 2025 John Lewis SVUDL with unique key
    expect(groups[2].tournaments[0].tournament).toBe('John Lewis SVUDL');
    expect(groups[2].tournaments[0].key).not.toBe(groups[1].tournaments[0].key);

    // Undated round lands in Undated group at end
    expect(groups[3].tournaments[0].tournament).toBe('Practice Scrimmage');
  });

  it('propagates unambiguous tournament sibling years and assigns live undated rounds to currentYear', () => {
    const rounds: TabroomRound[] = [
      { id: 'a', tournament: 'Stanford', round: '1', side: 'Aff', opponent: 'Team A', judge: 'J1', startTime: '2025-02-08 09:00:00' },
      { id: 'b', tournament: 'Stanford', round: '2', side: 'Neg', opponent: 'Team B', judge: 'J2', startTime: '' },
      { id: 'c', tournament: 'Live Local', round: '1', side: 'Aff', opponent: 'Team C', judge: 'J3', startTime: '10:30 AM', current: true },
    ];

    const groups = groupTabroomRounds(rounds, { currentYear: 2026 });
    expect(groups.map((g) => g.key)).toEqual(['2026', '2025']);
    expect(groups[0].tournaments[0].tournament).toBe('Live Local');
    expect(groups[1].tournaments[0].rounds.map((r) => r.id)).toEqual(['b', 'a']);

    // Filtering by side keeps the undated sibling in 2025 when allRounds context is passed
    const negOnly = filterTabroomRounds(rounds, { year: '2025', side: 'neg' }, { currentYear: 2026 });
    expect(negOnly.map((r) => r.id)).toEqual(['b']);
    const negGroups = groupTabroomRounds(negOnly, { currentYear: 2026, allRounds: rounds });
    expect(negGroups.map((g) => g.key)).toEqual(['2025']);
  });

  it('extracts year filter options with accurate counts and filters by year, side, and multi-token search', () => {
    const yearOpts = extractYearOptions(SAMPLE_ROUNDS, { currentYear: 2026 });
    expect(yearOpts).toEqual([
      { key: '2026', year: 2026, label: '2026', count: 5 },
      { key: '2025', year: 2025, label: '2025', count: 3 },
      { key: '2024', year: 2024, label: '2024', count: 1 },
      { key: UNDATED_YEAR_KEY, year: null, label: 'Undated', count: 1 },
    ]);

    // Year filter
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { year: '2025' }).map((r) => r.id)).toEqual(['r6', 'r7', 'r8']);
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { year: UNDATED_YEAR_KEY }).map((r) => r.id)).toEqual(['r10']);

    // Side filter normalizes Pro -> Aff and Con -> Neg
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { side: 'aff' }).map((r) => r.id)).toEqual(['r1', 'r3', 'r5', 'r6', 'r7', 'r10']);
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { side: 'neg' }).map((r) => r.id)).toEqual(['r2', 'r4', 'r8', 'r9']);

    // Multi-token search across tournament, opponent, judge, round, year
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { query: 'horace fang' }).map((r) => r.id)).toEqual(['r6']);
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { query: 'john lewis 2024' }).map((r) => r.id)).toEqual(['r9']);
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { query: 'rd 4 andrews' }).map((r) => r.id)).toEqual(['r1']);

    // Combined filters
    expect(
      filterTabroomRounds(SAMPLE_ROUNDS, { year: '2026', side: 'neg', query: 'citron' }).map((r) => r.id),
    ).toEqual(['r4']);

    // No match
    expect(filterTabroomRounds(SAMPLE_ROUNDS, { query: 'nonexistent team' })).toEqual([]);
  });

  it('computes ergonomic default expanded keys favoring active round, then live/latest tournament', () => {
    const groups = groupTabroomRounds(SAMPLE_ROUNDS, { currentYear: 2026 });

    // No active round -> expands live/most recent tournament (2026 -> TOC Digital)
    const def = getDefaultExpandedKeys(groups, null);
    expect([...def.years]).toEqual(['2026']);
    expect([...def.tournaments]).toEqual([groups[0].tournaments[0].key]);

    // Active round in 2025 -> expands 2025 -> John Lewis SVUDL
    const withActive = getDefaultExpandedKeys(groups, 'r7');
    expect([...withActive.years]).toEqual(['2025']);
    expect([...withActive.tournaments]).toEqual([groups[1].tournaments[0].key]);
  });
});

describe('Accordion component (src/ui/Accordion.tsx)', () => {
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    el.remove();
  });

  it('toggles single/multiple expansion with proper ARIA disclosure attributes, inert panels, and variants', async () => {
    await act(async () => {
      root.render(
        createElement(
          Accordion,
          { variant: 'contained', indicator: 'plus', defaultExpandedKeys: ['one'] },
          createElement(AccordionItem, { id: 'one', title: 'First', description: 'Desc 1' }, 'Body 1'),
          createElement(AccordionItem, { id: 'two', title: 'Second', isDisabled: false }, 'Body 2'),
          createElement(AccordionItem, { id: 'three', title: 'Disabled', isDisabled: true }, 'Body 3'),
        ),
      );
    });

    const group = el.querySelector<HTMLElement>('.acc-group')!;
    expect(group.dataset.variant).toBe('contained');

    const triggers = [...el.querySelectorAll<HTMLButtonElement>('.acc-trigger')];
    const panels = [...el.querySelectorAll<HTMLElement>('[role="region"]')];
    expect(triggers).toHaveLength(3);
    expect(panels).toHaveLength(3);

    // First item expanded by default; second & third collapsed & inert
    expect(triggers[0].getAttribute('aria-expanded')).toBe('true');
    expect(triggers[0].getAttribute('aria-controls')).toBe(panels[0].id);
    expect(panels[0].getAttribute('aria-labelledby')).toBe(triggers[0].id);
    expect(panels[0].hasAttribute('inert')).toBe(false);
    expect(triggers[1].getAttribute('aria-expanded')).toBe('false');
    expect(panels[1].hasAttribute('inert')).toBe(true);

    // Single-expand mode closes 'one' when opening 'two'
    await act(async () => { triggers[1].click(); });
    expect(triggers[0].getAttribute('aria-expanded')).toBe('false');
    expect(triggers[1].getAttribute('aria-expanded')).toBe('true');
    expect(panels[0].hasAttribute('inert')).toBe(true);
    expect(panels[1].hasAttribute('inert')).toBe(false);

    // Disabled item does not toggle
    await act(async () => { triggers[2].click(); });
    expect(triggers[2].getAttribute('aria-expanded')).toBe('false');
  });
});

describe('DebateDrawer Tabroom Rounds accordions and filters UI', () => {
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let prevFalcon: unknown;

  function setInputValue(input: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function setSelectValue(select: HTMLSelectElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }

  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    prevFalcon = (globalThis as unknown as { falcon?: unknown }).falcon;
    const mockDebate: Partial<DebateBridge> = {
      authStatus: vi.fn(async () => ({ ok: true as const, loggedIn: true, email: 'debater@school.edu' })),
      rateLimitStatus: vi.fn(async () => ({
        ok: true as const,
        rateLimit: {
          search: { limit: 4, remaining: 4, resetAt: null, waitMs: 0 },
          api: { limit: 1500, remaining: 1500, resetAt: null, waitMs: 0 },
          localIndexed: 0,
        },
      })),
      listCaselists: vi.fn(async () => ({ ok: true as const, caselists: [{ name: 'hspf26', label: 'HS PF 25-26' }] })),
      getRounds: vi.fn(async () => ({ ok: true as const, current: true, rounds: SAMPLE_ROUNDS })),
      onSearchProgress: vi.fn(() => () => {}),
    };
    (globalThis as unknown as { falcon: unknown }).falcon = {
      platform: 'darwin',
      debate: mockDebate,
    };
    el = document.createElement('div');
    document.body.appendChild(el);
    root = createRoot(el);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    el.remove();
    if (prevFalcon === undefined) delete (globalThis as unknown as { falcon?: unknown }).falcon;
    else (globalThis as unknown as { falcon: unknown }).falcon = prevFalcon;
  });

  it('groups pulled Tabroom rounds into year & tournament accordions and supports year, side, search, and expand-all controls', async () => {
    const { DebateDrawer } = await import('../src/ui/DebateDrawer');
    const onSetActiveRound = vi.fn();
    const onToggleStrip = vi.fn();

    await act(async () => {
      root.render(
        createElement(DebateDrawer, {
          open: true,
          tab: 'round',
          onTab: vi.fn(),
          onClose: vi.fn(),
          activeRound: null,
          onSetActiveRound,
          paradigm: null,
          paradigmLoading: false,
          paradigmError: null,
          onSelectJudge: vi.fn(),
          onRefreshParadigm: vi.fn(),
          stripHidden: false,
          onToggleStrip,
          loggedIn: true,
          onAuthChange: vi.fn(),
          scoutRequest: null,
          docs: [{ id: 1, name: 'Untitled', dirty: false, speech: false }],
          activeDocId: 1,
          speechDocId: null,
          getDocNode: () => null,
          onOpenBytes: vi.fn(async () => {}),
          onNewSpeechDoc: vi.fn(),
          onRenameSpeechDoc: vi.fn(),
          flash: vi.fn(),
        }),
      );
      await Promise.resolve();
    });

    // Click "Pull Tabroom Rounds"
    const pullBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Pull Tabroom Rounds'),
    )!;
    expect(pullBtn).toBeTruthy();

    await act(async () => {
      pullBtn.click();
      await Promise.resolve();
    });

    // Section title shows total count (10)
    expect(el.querySelector('.db-rounds-card .db-sec-title')?.textContent).toBe('Tabroom Rounds (10)');

    // 4 year accordions: 2026, 2025, 2024, Undated; only 2026 expanded by default
    const yearItems = [...el.querySelectorAll<HTMLElement>('.db-year-acc')];
    expect(yearItems.map((n) => n.dataset.itemId)).toEqual(['2026', '2025', '2024', 'undated']);
    expect(yearItems[0].hasAttribute('data-expanded')).toBe(true);
    expect(yearItems[1].hasAttribute('data-expanded')).toBe(false);

    // Inside 2026, TOC Digital is expanded by default and Citron is collapsed
    const tourns2026 = [...yearItems[0].querySelectorAll<HTMLElement>('.db-tourn-acc')];
    expect(tourns2026).toHaveLength(2);
    expect(tourns2026[0].hasAttribute('data-expanded')).toBe(true);
    expect(tourns2026[1].hasAttribute('data-expanded')).toBe(false);

    // Year dropdown filter narrows to 2025 and auto-expands 2025 + John Lewis SVUDL
    const yearSelect = el.querySelector<HTMLSelectElement>('select[aria-label="Filter rounds by year"]')!;
    await act(async () => {
      setSelectValue(yearSelect, '2025');
    });

    expect(el.querySelector('.db-rounds-card .db-sec-title')?.textContent).toBe('Tabroom Rounds (3 / 10)');
    const visibleYears2025 = [...el.querySelectorAll<HTMLElement>('.db-year-acc')];
    expect(visibleYears2025.map((n) => n.dataset.itemId)).toEqual(['2025']);
    expect(visibleYears2025[0].hasAttribute('data-expanded')).toBe(true);
    expect(visibleYears2025[0].querySelector('.db-tourn-acc')?.hasAttribute('data-expanded')).toBe(true);

    // Side filter "Neg" within 2025 keeps only Rd 5 Con (Nexus SZ)
    const negBtn = [...el.querySelectorAll<HTMLButtonElement>('.db-side-seg button')].find(
      (b) => b.textContent === 'Neg',
    )!;
    await act(async () => {
      negBtn.click();
    });
    expect(el.querySelector('.db-rounds-card .db-sec-title')?.textContent).toBe('Tabroom Rounds (1 / 10)');
    expect(el.querySelectorAll('.db-round-row')).toHaveLength(1);
    expect(el.querySelector('.db-round-opp')?.textContent).toContain('Nexus SZ');

    // Reset filters restores all 10 rounds
    const resetBtn = [...el.querySelectorAll<HTMLButtonElement>('.db-rounds-card button')].find(
      (b) => b.textContent === 'Reset',
    )!;
    await act(async () => {
      resetBtn.click();
    });
    expect(el.querySelector('.db-rounds-card .db-sec-title')?.textContent).toBe('Tabroom Rounds (10)');

    // Search auto-expands matched year & tournament (2024 John Lewis SVUDL)
    const searchInput = el.querySelector<HTMLInputElement>('input[aria-label="Filter Tabroom rounds"]')!;
    await act(async () => {
      setInputValue(searchInput, 'Lexington');
    });
    expect(el.querySelector('.db-rounds-card .db-sec-title')?.textContent).toBe('Tabroom Rounds (1 / 10)');
    const matchedYear = el.querySelector<HTMLElement>('.db-year-acc')!;
    expect(matchedYear.dataset.itemId).toBe('2024');
    expect(matchedYear.hasAttribute('data-expanded')).toBe(true);
    expect(matchedYear.querySelector('.db-tourn-acc')?.hasAttribute('data-expanded')).toBe(true);

    // Clicking the matched round activates it
    const roundRow = el.querySelector<HTMLButtonElement>('.db-round-row')!;
    await act(async () => {
      roundRow.click();
    });
    expect(onSetActiveRound).toHaveBeenCalledWith(expect.objectContaining({ id: 'r9', opponent: 'Lexington AB' }));
    expect(onToggleStrip).toHaveBeenCalledWith(false);

    // Non-matching search displays empty state with Reset filters button
    await act(async () => {
      setInputValue(searchInput, 'zzznomatch');
    });
    expect(el.querySelector('.db-rounds-empty')?.textContent).toContain('No rounds match');
    const resetEmptyBtn = el.querySelector<HTMLButtonElement>('.db-rounds-empty button')!;
    await act(async () => {
      resetEmptyBtn.click();
    });
    expect(el.querySelector('.db-rounds-card .db-sec-title')?.textContent).toBe('Tabroom Rounds (10)');

    // Expand all / Collapse all toggles every visible year and tournament
    const toggleAllBtn = [...el.querySelectorAll<HTMLButtonElement>('.db-rounds-head-actions button')].find(
      (b) => b.textContent === 'Expand all',
    )!;
    await act(async () => {
      toggleAllBtn.click();
    });
    expect([...el.querySelectorAll<HTMLElement>('.db-year-acc')].every((n) => n.hasAttribute('data-expanded'))).toBe(true);
    expect([...el.querySelectorAll<HTMLElement>('.db-tourn-acc')].every((n) => n.hasAttribute('data-expanded'))).toBe(true);

    const collapseAllBtn = [...el.querySelectorAll<HTMLButtonElement>('.db-rounds-head-actions button')].find(
      (b) => b.textContent === 'Collapse all',
    )!;
    await act(async () => {
      collapseAllBtn.click();
    });
    expect([...el.querySelectorAll<HTMLElement>('.db-year-acc')].every((n) => !n.hasAttribute('data-expanded'))).toBe(true);
    expect([...el.querySelectorAll<HTMLElement>('.db-tourn-acc')].every((n) => !n.hasAttribute('data-expanded'))).toBe(true);
  });
});
