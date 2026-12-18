import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import type { DebateBridge, UploadRoundPayload } from '../src/debate/types';
import { schema } from '../src/editor/schema';

const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

const fakeFalcon: Record<string, unknown> = {};
(globalThis as unknown as { falcon: Record<string, unknown> }).falcon = fakeFalcon;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeMockDebateBridge(uploadSpy: ReturnType<typeof vi.fn>): DebateBridge {
  return {
    authStatus: vi.fn(async () => ({ ok: true as const, loggedIn: true, email: 'debater@school.edu' })),
    login: vi.fn(async () => ({ ok: true as const, loggedIn: true })),
    loginWindow: vi.fn(async () => ({ ok: true as const, loggedIn: true })),
    logout: vi.fn(async () => ({ ok: true as const })),
    getRounds: vi.fn(async () => ({ ok: true as const, current: false, rounds: [] })),
    getParadigm: vi.fn(async () => ({ ok: false as const, error: 'not_found' })),
    listCaselists: vi.fn(async () => ({
      ok: true as const,
      caselists: [
        { name: 'hspf26', label: 'HS Public Forum 25–26', event: 'pf' },
        { name: 'hspolicy26', label: 'HS Policy 25–26', event: 'cx' },
        { name: 'hsld26', label: 'HS Lincoln-Douglas 25–26', event: 'ld' },
      ],
    })),
    listSchools: vi.fn(async () => ({
      ok: true as const,
      schools: [
        { name: 'Cranbrook', label: 'Cranbrook' },
        { name: 'HoraceMann', label: 'Horace Mann' },
      ],
    })),
    listTeams: vi.fn(async (_cl: string, school: string) => ({
      ok: true as const,
      teams: school === 'Cranbrook'
        ? [{ school: 'Cranbrook', team: 'FoZh', label: 'Cranbrook FoZh' }]
        : [{ school: 'HoraceMann', team: 'ErCh', label: 'Horace Mann ErCh' }],
    })),
    scout: vi.fn(async () => ({ ok: true as const, caselist: null, match: null, candidates: [] })),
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
    uploadRound: uploadSpy as unknown as DebateBridge['uploadRound'],
    onSearchProgress: vi.fn(() => () => {}),
  };
}

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  el.value = value;
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

describe('DebateDrawer Disclose filename & rename warning', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
        await tick(0);
      });
      root = null;
    }
    host.remove();
    delete fakeFalcon.debate;
    vi.restoreAllMocks();
  });

  it('auto-formats the upload filename using openCaselist convention, shows rename warning, and updates live', async () => {
    const uploadSpy = vi.fn(async (payload: UploadRoundPayload) => ({
      ok: true as const,
      filename: payload.filename,
      teamUrl: `https://opencaselist.com/${payload.caselist}/${payload.school}/${payload.team}`,
    }));
    fakeFalcon.debate = makeMockDebateBridge(uploadSpy);

    const { DebateDrawer } = await import('../src/ui/DebateDrawer');
    const pmDoc = schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('Carbon tax cuts emissions')]),
    ]);

    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(DebateDrawer, {
          open: true,
          tab: 'disclose',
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
          docs: [{ id: 1, name: 'Cutting Board', dirty: false, speech: false }],
          activeDocId: 1,
          speechDocId: null,
          getDocNode: () => pmDoc,
          onOpenBytes: async () => {},
          onNewSpeechDoc: () => {},
          onRenameSpeechDoc: () => {},
          flash: () => {},
        }),
      );
    });
    // Flush async authStatus / listCaselists / listSchools effects
    await act(async () => {
      await tick(20);
    });

    const fnInput = host.querySelector<HTMLInputElement>('#db-dis-fn')!;
    const warnBanner = () => host.querySelector<HTMLElement>('.db-rename-warn')!;
    expect(fnInput).toBeTruthy();
    expect(fnInput.readOnly).toBe(true);
    // Incomplete state falls back to doc name and warns about automatic openCaselist renaming
    expect(fnInput.value).toBe('Cutting Board.docx');
    expect(warnBanner().textContent).toContain('openCaselist automatically renames uploaded files');
    expect(warnBanner().textContent).toContain('school, team, tournament, and round');

    // Select school and wait for listTeams effect to populate team options
    const schoolSelect = host.querySelector<HTMLSelectElement>('select[aria-label="School"]')!;
    await act(async () => {
      setInputValue(schoolSelect, 'Cranbrook');
    });
    await act(async () => {
      await tick(20);
    });
    const teamSelect = host.querySelector<HTMLSelectElement>('#db-dis-team')!;
    await act(async () => {
      setInputValue(teamSelect, 'FoZh');
    });

    // Partial Caselist filename appears once school & team are chosen
    expect(fnInput.value).toBe('Cranbrook-FoZh-Pro.docx');
    expect(warnBanner().textContent).toContain('tournament and round');

    // Fill tournament and round -> exact openCaselist PF filename & "File will be renamed:" warning
    const tournInput = host.querySelector<HTMLInputElement>('#db-dis-tourn')!;
    const roundInput = host.querySelector<HTMLInputElement>('#db-dis-rd')!;
    await act(async () => {
      setInputValue(tournInput, 'TOC 2026');
      setInputValue(roundInput, '4');
      await tick(20);
    });

    expect(fnInput.value).toBe('Cranbrook-FoZh-Pro-TOC-2026-Round-4.docx');
    expect(warnBanner().textContent).toContain('File will be renamed: Cranbrook-FoZh-Pro-TOC-2026-Round-4.docx');

    // Side buttons show Pro / Con for PF; switching to Con updates filename live
    const sideBtns = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Round side"] button')];
    expect(sideBtns.map((b) => b.textContent)).toEqual(['Pro', 'Con']);
    await act(async () => {
      sideBtns[1].click();
      await tick(20);
    });
    expect(fnInput.value).toBe('Cranbrook-FoZh-Con-TOC-2026-Round-4.docx');
    expect(warnBanner().textContent).toContain('File will be renamed: Cranbrook-FoZh-Con-TOC-2026-Round-4.docx');

    // Switching round to an elim round updates cleanly without "Round-" prefix
    await act(async () => {
      setInputValue(roundInput, 'Octas');
      await tick(20);
    });
    expect(fnInput.value).toBe('Cranbrook-FoZh-Con-TOC-2026-Octas.docx');

    // Upload sends the openCaselist filename and event
    const uploadBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('Upload to Caselist'),
    )!;
    expect(uploadBtn.disabled).toBe(false);
    await act(async () => {
      uploadBtn.click();
      await tick(60);
    });

    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        caselist: 'hspf26',
        event: 'pf',
        school: 'Cranbrook',
        team: 'FoZh',
        side: 'N',
        tournament: 'TOC 2026',
        round: 'Octas',
        filename: 'Cranbrook-FoZh-Con-TOC-2026-Octas.docx',
      }),
    );

    // Switching caselist to HS Policy switches side labels to Aff / Neg and updates filename convention
    const caselistSelect = host.querySelector<HTMLSelectElement>('#db-dis-cl')!;
    await act(async () => {
      setInputValue(caselistSelect, 'hspolicy26');
    });
    await act(async () => {
      await tick(20);
    });
    const policySideBtns = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Round side"] button')];
    expect(policySideBtns.map((b) => b.textContent)).toEqual(['Aff', 'Neg']);

    await act(async () => {
      setInputValue(schoolSelect, 'HoraceMann');
    });
    await act(async () => {
      await tick(20);
    });
    await act(async () => {
      setInputValue(teamSelect, 'ErCh');
    });
    expect(fnInput.value).toBe('HoraceMann-ErCh-Neg-TOC-2026-Octas.docx');
    expect(warnBanner().textContent).toContain('File will be renamed: HoraceMann-ErCh-Neg-TOC-2026-Octas.docx');
  });
});
