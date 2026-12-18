import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  citePreviewText,
  cleanCiteMarkdown,
  filterCites,
  formatCiteForClipboard,
  formatCiteRoundMeta,
  groupCitesByRound,
  isLongTeamNote,
  isSafeHttpUrl,
  parseCiteBlocks,
  stripTrailingUrlPunct,
  tokenizeInlineText,
} from '../src/debate/scout-format';
import type { CaselistCite, CaselistRound, CaselistTeam, CaselistTeamData, DebateBridge } from '../src/debate/types';

describe('scout-format pure helpers', () => {
  it('detects long team notes by line count and character length', () => {
    expect(isLongTeamNote('')).toBe(false);
    expect(isLongTeamNote('Email: hm@example.com\nPronouns: he/him')).toBe(false);
    expect(isLongTeamNote('Line 1\nLine 2\nLine 3')).toBe(false);
    expect(isLongTeamNote('Line 1\nLine 2\nLine 3\nLine 4')).toBe(true);
    expect(isLongTeamNote('x'.repeat(181))).toBe(true);
  });

  it('strips trailing URL punctuation while preserving balanced Wikipedia parens', () => {
    expect(stripTrailingUrlPunct('https://example.com/path.')).toEqual({
      url: 'https://example.com/path',
      trailing: '.',
    });
    expect(stripTrailingUrlPunct('https://en.wikipedia.org/wiki/Carbon_tax_(US)),')).toEqual({
      url: 'https://en.wikipedia.org/wiki/Carbon_tax_(US)',
      trailing: '),',
    });
    expect(isSafeHttpUrl('https://opencaselist.com/hspf26')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
  });

  it('tokenizes plain team notes with clickable URLs and copyable emails without false splits', () => {
    const tokens = tokenizeInlineText(
      'Chain: hm.erch@gmail.com (docs at https://speechdrop.net/room1, wiki: https://user@example.com/a).',
    );
    expect(tokens).toEqual([
      { type: 'text', value: 'Chain: ' },
      { type: 'email', value: 'hm.erch@gmail.com' },
      { type: 'text', value: ' (docs at ' },
      { type: 'link', label: 'https://speechdrop.net/room1', href: 'https://speechdrop.net/room1' },
      { type: 'text', value: ', wiki: ' },
      { type: 'link', label: 'https://user@example.com/a', href: 'https://user@example.com/a' },
      { type: 'text', value: ').' },
    ]);
  });

  it('tokenizes markdown cites safely (links, bold, italic) and rejects unsafe protocols', () => {
    const tokens = tokenizeInlineText(
      '**Smith 24** (*Brookings*) [Paper](https://example.org/p) [Bad](javascript:alert(1))',
      { markdown: true },
    );
    expect(tokens).toEqual([
      { type: 'strong', value: 'Smith 24' },
      { type: 'text', value: ' (' },
      { type: 'em', value: 'Brookings' },
      { type: 'text', value: ') ' },
      { type: 'link', label: 'Paper', href: 'https://example.org/p' },
      { type: 'text', value: ' [Bad](javascript:alert(1))' },
    ]);
  });

  it('cleans Verbatim bookmark artifacts and parses headings, bullets, rules, and stacked paragraphs', () => {
    const raw = [
      '### 1AC — Economy [bookmark: _Toc123]',
      '#### **Smith 24** \\- Senior Fellow',
      'Tag line one',
      'Dr. Jane Smith, 2024',
      '',
      '- Impact A',
      '* Impact B',
      '---',
      'Final note',
    ].join('\r\n');

    expect(cleanCiteMarkdown(raw)).not.toContain('bookmark:');
    expect(parseCiteBlocks(raw)).toEqual([
      { kind: 'heading', level: 2, text: '1AC — Economy' },
      { kind: 'heading', level: 3, text: '**Smith 24** - Senior Fellow' },
      { kind: 'paragraph', text: 'Tag line one\nDr. Jane Smith, 2024' },
      { kind: 'bullet', text: 'Impact A' },
      { kind: 'bullet', text: 'Impact B' },
      { kind: 'rule' },
      { kind: 'paragraph', text: 'Final note' },
    ]);
    expect(citePreviewText(raw, 45)).toBe('1AC — Economy Smith 24 - Senior Fellow Tag l…');
  });

  it('groups cites by roundId, filters by side and query, and formats clipboard text', () => {
    const cites: CaselistCite[] = [
      {
        id: 1,
        roundId: 100,
        title: '1AC - Climate',
        cites: '### Hansen 24\nWarming accelerates.',
        side: 'A',
        tournament: 'TOC 2026',
        round: '4',
        opponent: 'Cranbrook FoZh',
        judge: 'Anthony Trufanov',
      },
      {
        id: 2,
        roundId: 100,
        title: '1AC - Economy',
        cites: 'Smith 25 growth cite',
        side: 'A',
        tournament: 'TOC 2026',
        round: '4',
      },
      {
        id: 3,
        roundId: null,
        title: '1NC - Cap K',
        cites: 'Harvey 23 capitalism critique',
        side: 'N',
        tournament: 'Glenbrooks',
        round: 'Octas',
      },
    ];

    const grouped = groupCitesByRound(cites);
    expect(grouped.get('100')?.map((c) => c.id)).toEqual([1, 2]);
    expect(grouped.size).toBe(1);

    expect(filterCites(cites, { side: 'A', query: '' }).map((c) => c.id)).toEqual([1, 2]);
    expect(filterCites(cites, { side: 'N', query: '' }).map((c) => c.id)).toEqual([3]);
    expect(filterCites(cites, { side: 'all', query: 'toc smith' }).map((c) => c.id)).toEqual([2]);
    expect(filterCites(cites, { side: 'all', query: 'trufanov' }).map((c) => c.id)).toEqual([1]);

    expect(formatCiteRoundMeta(cites[0])).toBe('TOC 2026 · Rd 4 · vs Cranbrook FoZh · Judge: Anthony Trufanov');
    expect(formatCiteRoundMeta(cites[2])).toBe('Glenbrooks · Octas');
    expect(formatCiteForClipboard(cites[0])).toBe(
      '1AC - Climate\n\nTOC 2026 · Rd 4 · vs Cranbrook FoZh · Judge: Anthony Trufanov\n\n### Hansen 24\nWarming accelerates.',
    );
  });
});

describe('DebateDrawer Scout Team Notes & Cites UI', () => {
  const flush = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));
  let container: HTMLDivElement | null = null;
  let unmountFn: (() => Promise<void>) | null = null;

  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
  });

  afterEach(async () => {
    if (unmountFn) {
      await unmountFn();
      unmountFn = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  async function mountScoutDrawer(mockDebate: Partial<DebateBridge>, scoutRequest?: { opponent: string; nonce: number }) {
    const baseBridge: DebateBridge = {
      authStatus: vi.fn().mockResolvedValue({ ok: true, loggedIn: true, email: 'test@school.edu' }),
      login: vi.fn(),
      loginWindow: vi.fn(),
      logout: vi.fn().mockResolvedValue({ ok: true }),
      getRounds: vi.fn().mockResolvedValue({ ok: true, current: false, rounds: [] }),
      getParadigm: vi.fn(),
      listCaselists: vi.fn().mockResolvedValue({ ok: true, caselists: [{ name: 'hspf26', label: 'HS PF 25-26' }] }),
      listSchools: vi.fn().mockResolvedValue({ ok: true, schools: [] }),
      listTeams: vi.fn().mockResolvedValue({ ok: true, teams: [] }),
      scout: vi.fn(),
      getTeam: vi.fn(),
      searchTeams: vi.fn().mockResolvedValue({ ok: true, teams: [] }),
      searchLocal: vi.fn().mockResolvedValue({ ok: true, hits: [], totalIndexed: 0 }),
      syncIndex: vi.fn(),
      searchWiki: vi.fn(),
      cancelSearch: vi.fn(),
      rateLimitStatus: vi.fn().mockResolvedValue({
        ok: true,
        rateLimit: {
          search: { limit: 4, remaining: 4, resetAt: null, waitMs: 0 },
          api: { limit: 1500, remaining: 1500, resetAt: null, waitMs: 0 },
          localIndexed: 0,
        },
      }),
      downloadOpenSource: vi.fn(),
      uploadRound: vi.fn(),
      onSearchProgress: vi.fn().mockReturnValue(() => {}),
      ...mockDebate,
    };

    (globalThis as unknown as { falcon?: Record<string, unknown> }).falcon = {
      platform: 'darwin',
      debate: baseBridge,
    };
    vi.resetModules();

    const { createElement } = await import('react');
    const { act } = await import('preact/test-utils');
    const { createRoot } = await import('react-dom/client');
    const { DebateDrawer } = await import('../src/ui/DebateDrawer');

    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const flash = vi.fn();

    await act(async () => {
      root.render(
        createElement(DebateDrawer, {
          open: true,
          tab: 'scout',
          onTab: vi.fn(),
          onClose: vi.fn(),
          activeRound: null,
          onSetActiveRound: vi.fn(),
          paradigm: null,
          paradigmLoading: false,
          paradigmError: null,
          onSelectJudge: vi.fn(),
          onRefreshParadigm: vi.fn(),
          stripHidden: false,
          onToggleStrip: vi.fn(),
          loggedIn: true,
          onAuthChange: vi.fn(),
          scoutRequest: scoutRequest ?? null,
          docs: [{ id: 1, name: 'Speech', dirty: false, speech: true }],
          activeDocId: 1,
          speechDocId: 1,
          getDocNode: () => null,
          onOpenBytes: vi.fn(),
          onNewSpeechDoc: vi.fn(),
          onRenameSpeechDoc: vi.fn(),
          flash,
        }),
      );
      await flush(30);
    });

    unmountFn = async () => {
      await act(async () => {
        root.unmount();
        await flush(0);
      });
    };

    return {
      el: container,
      flash,
      bridge: baseBridge,
      act: async (fn: () => unknown) => {
        await act(async () => {
          await fn();
          await flush(25);
        });
      },
    };
  }

  it('displays Team Notes above the team header with links, email copy, expand toggle, round-linked cites, and Cites subtab', async () => {
    const team: CaselistTeam = {
      school: 'HoraceMann',
      schoolLabel: 'Horace Mann School',
      team: 'ErCh',
      label: 'Horace Mann School ErCh',
      debaters: ['Ergin', 'Chang'],
      notes: 'Email chain: hm.erch@gmail.com\nWiki: https://speechdrop.net/hm\nLine 3 disclosure policy\nLine 4 extra details about triggers and speed',
    };
    const rounds: CaselistRound[] = [
      {
        id: 501,
        side: 'A',
        tournament: 'TOC 2026',
        round: '4',
        opponent: 'Cranbrook FoZh',
        judge: 'Anthony Trufanov',
        report: '1AC -- Economy\n2AR -- Economy\n[W]',
        opensource: null,
        video: null,
        updated: '2026-04-12T12:00:00Z',
        parsed: { own: ['Economy'], final: ['Economy'], result: 'W' },
      },
    ];
    const cites: CaselistCite[] = [
      {
        id: 901,
        roundId: 501,
        title: '1AC - Economy',
        cites: '### **Smith 24**\nGrowth rebounds quickly. https://example.com/smith',
        side: 'A',
        tournament: 'TOC 2026',
        round: '4',
        opponent: 'Cranbrook FoZh',
        judge: 'Anthony Trufanov',
      },
      {
        id: 902,
        roundId: 602,
        title: '1NC - Cap K',
        cites: 'Harvey 23 critiques capital accumulation.',
        side: 'N',
        tournament: 'Glenbrooks',
        round: 'Octas',
      },
    ];
    const teamData: CaselistTeamData = {
      notes: team.notes!,
      notesUpdatedBy: 'Ege Ergin',
      team,
      rounds,
      cites,
    };

    const getTeam = vi.fn().mockResolvedValue({ ok: true, ...teamData });
    const scout = vi.fn().mockResolvedValue({
      ok: true,
      caselist: { name: 'hspf26', label: 'HS PF 25-26' },
      match: team,
      candidates: [team],
      teamData,
    });

    const ui = await mountScoutDrawer({ scout, getTeam }, { opponent: 'Horace Mann ErCh', nonce: 1 });

    // Team Notes appear ABOVE the team header inside the matched team card
    const notesEl = ui.el.querySelector('.db-team-notes');
    const headEl = ui.el.querySelector('.db-team-head');
    expect(notesEl).not.toBeNull();
    expect(headEl).not.toBeNull();
    expect(notesEl!.compareDocumentPosition(headEl!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Long note starts clamped with a More/Less toggle, clickable URL, and clickable email
    const notesBody = notesEl!.querySelector('.db-team-notes-body')!;
    expect(notesBody.classList.contains('clamped')).toBe(true);
    const link = notesBody.querySelector<HTMLAnchorElement>('a.db-inline-link');
    expect(link?.getAttribute('href')).toBe('https://speechdrop.net/hm');
    const emailBtn = notesBody.querySelector<HTMLButtonElement>('button.db-inline-email');
    expect(emailBtn?.textContent).toBe('hm.erch@gmail.com');

    await ui.act(() => { emailBtn!.click(); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('hm.erch@gmail.com');

    const moreBtn = [...notesEl!.querySelectorAll<HTMLButtonElement>('button.db-note-btn')].find((b) => b.textContent?.includes('More'))!;
    await ui.act(() => { moreBtn.click(); });
    expect(notesBody.classList.contains('expanded')).toBe(true);

    // Round card exposes linked Cites (1) inline
    const roundCiteBtn = ui.el.querySelector<HTMLButtonElement>('.db-round-cite-btn')!;
    expect(roundCiteBtn.textContent).toContain('Cites (1)');
    await ui.act(() => { roundCiteBtn.click(); });
    expect(ui.el.querySelector('.db-round-cites')?.textContent).toContain('1AC - Economy');
    expect(ui.el.querySelector('.db-round-cites')?.textContent).toContain('Smith 24');

    // Switch to Cites subtab: shows side filter pills and collapsible cite cards
    const citesTab = [...ui.el.querySelectorAll<HTMLButtonElement>('.db-subtabs [role="tab"]')]
      .find((b) => b.textContent?.includes('Cites (2)'))!;
    await ui.act(() => { citesTab.click(); });
    expect(citesTab.getAttribute('aria-selected')).toBe('true');

    const citeCards = ui.el.querySelectorAll('.db-cite-card');
    expect(citeCards.length).toBe(2);

    // Filter cites to Neg only
    const negChip = [...ui.el.querySelectorAll<HTMLButtonElement>('.db-cites-bar .db-chip')]
      .find((b) => b.textContent?.includes('Neg (1)'))!;
    await ui.act(() => { negChip.click(); });
    expect(ui.el.querySelectorAll('.db-cite-card').length).toBe(1);
    expect(ui.el.querySelector('.db-cite-card')?.textContent).toContain('1NC - Cap K');
    // Single visible cite auto-expands
    expect(ui.el.querySelector('.db-cite-card .db-cite-body')?.textContent).toContain('Harvey 23');

    // Refresh button forces refresh: true and preserves the active Cites subtab
    const refreshBtn = ui.el.querySelector<HTMLButtonElement>('button[aria-label="Refresh team"]')!;
    await ui.act(() => { refreshBtn.click(); });
    expect(getTeam).toHaveBeenCalledWith({
      caselist: 'hspf26',
      school: 'HoraceMann',
      team: 'ErCh',
      refresh: true,
    });
    expect(citesTab.getAttribute('aria-selected')).toBe('true');
  });

  it('omits Team Notes cleanly when empty, fetches getTeam when scout omits teamData, and handles empty cites', async () => {
    const team: CaselistTeam = {
      school: 'Cranbrook',
      team: 'FoZh',
      label: 'Cranbrook FoZh',
      debaters: ['Fong', 'Zhou'],
    };
    const scout = vi.fn().mockResolvedValue({
      ok: true,
      caselist: { name: 'hspf26', label: 'HS PF 25-26' },
      match: team,
      candidates: [team],
      teamData: null, // e.g. 'likely' match confidence
    });
    const getTeam = vi.fn().mockResolvedValue({
      ok: true,
      notes: '',
      team,
      rounds: [],
      cites: [],
    });

    const ui = await mountScoutDrawer({ scout, getTeam }, { opponent: 'Cranbrook FZ', nonce: 1 });

    expect(getTeam).toHaveBeenCalledWith({
      caselist: 'hspf26',
      school: 'Cranbrook',
      team: 'FoZh',
    });
    expect(ui.el.querySelector('.db-team-notes')).toBeNull();
    expect(ui.el.querySelector('.db-team-name')?.textContent).toBe('Cranbrook FoZh');

    const citesTab = [...ui.el.querySelectorAll<HTMLButtonElement>('.db-subtabs [role="tab"]')]
      .find((b) => b.textContent?.includes('Cites (0)'))!;
    await ui.act(() => { citesTab.click(); });
    expect(ui.el.querySelector('.db-empty')?.textContent).toContain('No cites disclosed');
  });
});
