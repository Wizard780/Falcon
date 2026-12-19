import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import { bridge } from '../src/editor/host';
import type { DebateAuthStatus, DebateBridge } from '../src/debate/types';
import { DebateDrawer, type DebateDrawerProps } from '../src/ui/DebateDrawer';

function makeMockDebateBridge(authStatus: DebateAuthStatus): DebateBridge {
  return {
    authStatus: vi.fn(async () => ({ ok: true as const, ...authStatus })),
    login: vi.fn(async () => ({ ok: true as const, ...authStatus })),
    loginWindow: vi.fn(async () => ({ ok: true as const, ...authStatus })),
    logout: vi.fn(async () => ({ ok: true as const })),
    getRounds: vi.fn(async () => ({ ok: true as const, current: false, rounds: [] })),
    getParadigm: vi.fn(async () => ({ ok: false as const, error: 'not_found' })),
    listCaselists: vi.fn(async () => ({ ok: true as const, caselists: [] })),
    listSchools: vi.fn(async () => ({ ok: true as const, schools: [] })),
    listTeams: vi.fn(async () => ({ ok: true as const, teams: [] })),
    scout: vi.fn(async () => ({ ok: true as const, caselist: null, match: null, candidates: [] })),
    getTeam: vi.fn(async () => ({ ok: true as const, notes: '', rounds: [], cites: [] })),
    searchTeams: vi.fn(async () => ({ ok: true as const, teams: [] })),
    searchLocal: vi.fn(async () => ({ ok: true as const, hits: [], totalIndexed: 0 })),
    syncIndex: vi.fn(async () => ({ ok: true as const, recentCount: 0, openevCount: 0, totalIndexed: 0 })),
    searchWiki: vi.fn(async () => ({ ok: false as const, error: 'not_logged_in' })),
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
    uploadRound: vi.fn(async () => ({ ok: false as const, error: 'not_logged_in' })),
    onSearchProgress: vi.fn(() => () => {}),
  };
}

function makeDrawerProps(overrides: Partial<DebateDrawerProps> = {}): DebateDrawerProps {
  return {
    open: true,
    tab: 'round',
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
    scoutRequest: null,
    docs: [{ id: 1, name: 'Untitled', dirty: false, speech: false }],
    activeDocId: 1,
    speechDocId: null,
    getDocNode: () => null,
    onOpenBytes: vi.fn(async () => {}),
    onNewSpeechDoc: vi.fn(),
    onRenameSpeechDoc: vi.fn(),
    flash: vi.fn(),
    ...overrides,
  };
}

describe('DebateDrawer header account display and popover', () => {
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let prevDebate: DebateBridge | undefined;

  beforeEach(() => {
    prevDebate = bridge.debate;
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    el.remove();
    bridge.debate = prevDebate;
    vi.restoreAllMocks();
  });

  it('shows the signed-in display name instead of a raw email or search quota pill, and reveals email and sign-out in a popover', async () => {
    const auth: DebateAuthStatus = {
      loggedIn: true,
      name: 'Alex Kim',
      email: 'alex.kim@example.com',
      hasTabroomCookies: true,
      hasCaselistToken: true,
    };
    const mockDebate = makeMockDebateBridge(auth);
    bridge.debate = mockDebate;
    const onClose = vi.fn();

    await act(async () => {
      root.render(createElement(DebateDrawer, makeDrawerProps({ auth, onClose })));
    });

    // Header has no cramped Search 4/4 mini pill and displays the user's name cleanly
    expect(el.querySelector('.db-rl-mini')).toBeNull();
    const trigger = el.querySelector<HTMLButtonElement>('.db-account');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent?.trim()).toBe('Alex Kim');
    expect(trigger?.getAttribute('title')).toBe('Alex Kim (alex.kim@example.com) — Account');
    expect(trigger?.getAttribute('aria-expanded')).toBe('false');

    // Clicking opens the account popover rather than immediately logging out
    await act(async () => { trigger?.click(); });
    expect(mockDebate.logout).not.toHaveBeenCalled();
    expect(trigger?.getAttribute('aria-expanded')).toBe('true');

    const pop = el.querySelector<HTMLElement>('.db-account-pop');
    expect(pop).not.toBeNull();
    expect(pop?.querySelector('.db-account-pop-name')?.textContent).toBe('Alex Kim');
    expect(pop?.querySelector('.db-account-pop-email')?.textContent).toBe('alex.kim@example.com');
    expect(pop?.querySelector('.db-account-pop-status')?.textContent).toContain('Tabroom & Caselist connected');

    // Escape closes only the popover first without closing the drawer
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(el.querySelector('.db-account-pop')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Reopen and click Sign out
    await act(async () => { trigger?.click(); });
    const signOutBtn = el.querySelector<HTMLButtonElement>('.db-account-action');
    expect(signOutBtn?.textContent).toBe('Sign out');
    await act(async () => { signOutBtn?.click(); });
    expect(mockDebate.logout).toHaveBeenCalledTimes(1);
    expect(el.querySelector('.db-signin-btn')?.textContent).toBe('Sign in');
  });

  it('falls back cleanly to the email prefix in the header when no display name is available', async () => {
    const auth: DebateAuthStatus = {
      loggedIn: true,
      name: '',
      email: 'alex.kim@example.com',
      hasTabroomCookies: false,
      hasCaselistToken: true,
    };
    bridge.debate = makeMockDebateBridge(auth);

    await act(async () => {
      root.render(createElement(DebateDrawer, makeDrawerProps({ auth })));
    });

    const trigger = el.querySelector<HTMLButtonElement>('.db-account');
    expect(trigger?.textContent?.trim()).toBe('alex.kim');
    expect(trigger?.getAttribute('title')).toBe('alex.kim@example.com — Account');

    await act(async () => { trigger?.click(); });
    expect(el.querySelector('.db-account-pop-email')?.textContent).toBe('alex.kim@example.com');
    expect(el.querySelector('.db-account-pop-status')?.textContent).toContain('Caselist connected');
  });
});
