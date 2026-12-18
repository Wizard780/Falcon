import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'preact/test-utils';
import { docxBytes, freshStorage, mountApp, tick, unmountAll } from './app-harness';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

afterEach(async () => {
  await unmountAll();
  const { setLiveInfo } = await import('../src/collab/live-store');
  setLiveInfo(null);
});

describe('UI-1: diskTheirs async reload race', () => {
  it('updates stashed tab instead of overwriting a different active tab when switching mid-reload', async () => {
    await freshStorage();
    const aLocal = await docxBytes('A local');
    const aDisk = await docxBytes('A from disk');
    const bLocal = await docxBytes('B untouched');

    let aStat = { mtime: 1000, size: aLocal.byteLength };
    const reload = deferred<{ name: string; path: string; data: Uint8Array }>();

    const app = await mountApp({
      fileStat: vi.fn(async (p: string) => (p === '/a.docx' ? aStat : { mtime: 1000, size: bLocal.byteLength })),
      openPath: vi.fn(async (p: string) => (p === '/a.docx' ? reload.promise : { name: 'B.docx', path: '/b.docx', data: bLocal })),
      openFile: vi.fn()
        .mockResolvedValueOnce({ name: 'A.docx', path: '/a.docx', data: aLocal })
        .mockResolvedValueOnce({ name: 'B.docx', path: '/b.docx', data: bLocal }),
    });

    await app.menu('open');
    await app.menu('open');
    await app.click(app.tab('A'));
    expect(app.text()).toBe('A local');

    // External modification on /a.docx
    aStat = { mtime: 2000, size: aDisk.byteLength };
    await app.act(() => window.dispatchEvent(new Event('focus')), 100);
    const pill = document.querySelector<HTMLButtonElement>('button.disk');
    expect(pill?.textContent).toContain('Changed on disk');

    // Open DiskPill choice and click "Keep their changes"
    await app.click(pill);
    const keepTheirs = [...document.querySelectorAll<HTMLButtonElement>('.dk-list button')].find((b) => b.textContent?.includes('Keep their changes'));
    expect(keepTheirs).toBeTruthy();
    await app.click(keepTheirs!);

    // Switch to Tab B while openPath('/a.docx') is still pending
    await app.click(app.tab('B'));
    expect(app.text()).toBe('B untouched');

    // Now resolve the reload for Tab A
    await app.act(() => reload.resolve({ name: 'A.docx', path: '/a.docx', data: aDisk }), 100);

    // Tab B MUST NOT be overwritten
    expect(app.text()).toBe('B untouched');

    // Switching back to Tab A shows the reloaded disk content cleanly
    await app.click(app.tab('A'));
    expect(app.text()).toBe('A from disk');
  });
});

describe('UI-2: Save As (As-Is) overwriting current path settles disk stat', () => {
  it('does not trigger a false "Changed on disk" conflict after Save As overwrites the same path', async () => {
    await freshStorage();
    const initial = await docxBytes('Original');
    let stat = { mtime: 1000, size: initial.byteLength };

    const app = await mountApp({
      openFile: vi.fn(async () => ({ name: 'Case.docx', path: '/case.docx', data: initial })),
      fileStat: vi.fn(async () => stat),
      saveFile: vi.fn(async (opts: { name: string; data: Uint8Array }) => {
        stat = { mtime: 2000, size: opts.data.byteLength + 10 };
        return { name: 'Case.docx', path: '/case.docx' };
      }),
    });

    await app.menu('open');
    expect(app.text()).toBe('Original');
    await app.type(' edited');

    // Open Save As dialog and save As-Is over /case.docx
    await app.menu('saveAs');
    const saveBtn = document.querySelector<HTMLButtonElement>('.sa-mode[data-mode="asis"]');
    expect(saveBtn).toBeTruthy();
    await app.click(saveBtn!, 150);

    // Trigger useDisk focus poll
    await app.act(() => window.dispatchEvent(new Event('focus')), 100);
    const pill = document.querySelector('button.disk');
    expect(pill?.textContent ?? '').not.toContain('Changed on disk');
  });
});

describe('UI-4: Slots workspace mode preserves Home on launch and last-doc close', () => {
  it('keeps Home open on launch and after closing the last doc in Slots mode', async () => {
    await freshStorage({ 'falcon.openHome': 'on', 'falcon.slots': 'on' });
    const app = await mountApp();

    // Home stays open on launch
    expect(document.querySelector('.home.open')).not.toBeNull();

    // Dismiss Home, then close the only doc -> Home must open and stay open
    await app.press('Escape');
    expect(document.querySelector('.home.open')).toBeNull();

    await app.menu('close');
    expect(document.querySelector('.home.open')).not.toBeNull();
  });
});

describe('UI-5: Settings resets settingsPage and settingsQuery on every close path', () => {
  it('clears startQuery and startPage when closed via Mod-, or Escape', async () => {
    await freshStorage();
    const app = await mountApp();

    // Open Command Center, filter to a setting, press Tab to jump to Settings with page+query
    await app.press(' ', { ctrlKey: true, shiftKey: true });
    await app.fill(document.querySelector('.cc-input'), 's Check spelling', 50);
    await app.act(() => {
      document.querySelector('.cc-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    }, 100);

    const searchInput = () => document.querySelector<HTMLInputElement>('.st-search input');
    expect(searchInput()?.value).toBe('Check spelling');

    // Close Settings via Mod-, (not X/backdrop); flush effect + 200ms leaving transition
    await app.press(',', { ctrlKey: true }, 20);
    await app.act(() => {}, 260);
    expect(document.querySelector('.st')).toBeNull();

    // Re-open Settings via Rail button -> search query must be cleared
    const gear = document.querySelector<HTMLButtonElement>('button.gear-b');
    await app.click(gear, 100);
    expect(searchInput()?.value).toBe('');

    // Navigate to General, close via Escape -> next open stays on General (doesn't snap back to Editor)
    const generalNav = [...document.querySelectorAll<HTMLButtonElement>('.st-nav button')].find((b) => b.textContent?.includes('General'));
    await app.click(generalNav!, 50);
    await app.press('Escape', {}, 20);
    await app.act(() => {}, 260);
    expect(document.querySelector('.st')).toBeNull();

    await app.click(gear, 100);
    expect(document.querySelector('.st-crumb')?.textContent).toContain('General');
  });
});

describe('UI-6: Closing CommandCenter via Mod-Shift-Space clears ccStart and restores peek scroll', () => {
  it('clears ccStart when closed with Mod-Shift-Space', async () => {
    await freshStorage();
    const bytes = await docxBytes('First card');
    const app = await mountApp({
      openFile: vi.fn(async () => ({ name: 'Aff.docx', path: '/aff.docx', data: bytes })),
      openPath: vi.fn(async () => ({ name: 'Aff.docx', path: '/aff.docx', data: bytes })),
    });
    await app.menu('open');

    // Open Cmd-K Palette, pick Aff -> Search blocks (sets ccStart)
    await app.press('k', { ctrlKey: true }, 100);
    const pkInput = document.querySelector<HTMLInputElement>('.pk-search input');
    expect(pkInput).not.toBeNull();
    await app.act(() => pkInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })), 50);
    // On choice screen, press Enter for "Search blocks"
    await app.act(() => pkInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })), 100);
    expect(document.querySelector<HTMLInputElement>('.cc-input')?.placeholder).toContain('Search in Aff');

    // Close CommandCenter via Mod-Shift-Space
    await app.press(' ', { ctrlKey: true, shiftKey: true }, 100);
    expect(document.querySelector('.cc')).toBeNull();

    // Reopen CommandCenter via Mod-Shift-Space -> must NOT be stuck inside Search in Aff
    await app.press(' ', { ctrlKey: true, shiftKey: true }, 100);
    expect(document.querySelector<HTMLInputElement>('.cc-input')?.placeholder).toBe('Search…');
  });

  it('restores saved scroll position when closed externally after peeking', async () => {
    const { CommandCenter } = await import('../src/ui/CommandCenter');
    const { createState } = await import('../src/editor/editor');
    const { schema } = await import('../src/editor/schema');
    const { EditorView } = await import('prosemirror-view');

    const host = document.createElement('div');
    document.body.appendChild(host);
    const edMount = document.createElement('div');
    document.body.appendChild(edMount);
    const doc = schema.node('doc', null, [schema.node('paragraph', { style: 'pocket' }, [schema.text('Overview')])]);
    const view = new EditorView(edMount, { state: createState(doc) });

    const restore = vi.fn();
    const peek = vi.fn();
    const ctx = {
      view, run: () => false, app: () => {}, blocked: () => false,
      zoom: 1, setZoom: () => {}, depth: 4, setDepth: () => {}, showOutline: true, setShowOutline: () => {},
      speechMin: 8, setSpeechMin: () => {}, highlight: 'yellow', setHighlight: () => {},
      isSpeech: false, toggleSpeech: () => {}, jump: () => {}, peek,
      find: () => {}, openSettings: () => {},
    };

    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(CommandCenter, { open: true, onClose: () => {}, ctx, flash: () => {}, saveScroll: () => restore }));
        await tick(50);
      });
      // Switch to headings list (h ) so row.peek runs
      const inp = host.querySelector<HTMLInputElement>('.cc-input')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(inp, 'h ');
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { await tick(60); });
      expect(peek).toHaveBeenCalled();

      // Close from outside (what Mod-Shift-Space does in App.tsx)
      await act(async () => {
        root.render(createElement(CommandCenter, { open: false, onClose: () => {}, ctx, flash: () => {}, saveScroll: () => restore }));
        await tick(20);
      });
      expect(restore).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root.unmount(); });
      view.destroy();
      host.remove();
      edMount.remove();
    }
  });
});

describe('UI-7: CommandCenter blocks aria-disabled entries and Read mode disallowed commands / file opens', () => {
  it('refuses to run blocked app commands and file opens while in Read mode', async () => {
    await freshStorage();
    const bytes = await docxBytes('Read doc');
    const openPath = vi.fn(async () => ({ name: 'Other.docx', path: '/other.docx', data: bytes }));
    const app = await mountApp({
      openFile: vi.fn(async () => ({ name: 'Current.docx', path: '/current.docx', data: bytes })),
      openPath,
    });
    await app.menu('open');
    const { toggleRead } = await import('../src/editor/read');
    await app.act(() => toggleRead(app.view().state, app.view().dispatch));

    // Open Command Center and try blocked app command "New Document"
    await app.press(' ', { ctrlKey: true, shiftKey: true }, 50);
    await app.fill(document.querySelector('.cc-input'), 'c New Document', 50);
    const row = document.querySelector<HTMLElement>('.cc-row[aria-selected="true"]');
    expect(row?.getAttribute('aria-disabled')).toBe('true');

    const tabsBefore = app.tabs();
    await app.act(() => {
      document.querySelector('.cc-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }, 50);
    expect(app.tabs()).toEqual(tabsBefore);
    expect(app.toast()).toContain('nothing to do here');

    // Try file open (f ) in Read mode
    await app.fill(document.querySelector('.cc-input'), 'f Current', 50);
    const fileRow = document.querySelector<HTMLElement>('.cc-row[aria-selected="true"]');
    expect(fileRow?.getAttribute('aria-disabled')).toBe('true');
    await app.act(() => {
      document.querySelector('.cc-input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    }, 50);
    expect(openPath).not.toHaveBeenCalled();
  });
});

describe('UI-10: cc-sources PAGES completeness and grouping', () => {
  it('maps every setting page, fixes P.relayUrl, has no undefined groups or duplicate headers, and lists all Settings pages', async () => {
    const { PAGES, commandEntries, settingDefs, settingEntries } = await import('../src/ui/cc-sources');
    const { rank } = await import('../src/ui/command-center');
    const { P } = await import('../src/editor/prefs');

    expect(PAGES.ai).toBe('AI');
    expect(PAGES.sharing).toBe('Sharing');
    expect(PAGES.labs).toBe('Labs');
    expect(PAGES.search).toBe('File search');

    const ctx = {
      view: null, run: () => false, app: () => {}, blocked: () => false,
      zoom: 1, setZoom: () => {}, depth: 4, setDepth: () => {}, showOutline: true, setShowOutline: () => {},
      speechMin: 8, setSpeechMin: () => {}, highlight: 'yellow', setHighlight: () => {},
      isSpeech: false, toggleSpeech: () => {}, jump: () => {}, peek: () => {},
      find: () => {}, openSettings: () => {},
    };

    const defs = settingDefs(ctx);
    expect(defs.find((d) => d.id === P.relayUrl.key)?.page).toBe('sharing');

    const entries = settingEntries(ctx);
    for (const e of entries) expect(e.group).toBeTruthy();

    // Searching "undefined" must not match any setting
    expect(rank(entries, 'undefined')).toEqual([]);

    // Non-typedOnly rows must have each group header at most once
    const headers: string[] = [];
    let last = '';
    for (const e of entries) {
      if (e.typedOnly) continue;
      if (e.group !== last) { headers.push(e.group); last = e.group; }
    }
    expect(new Set(headers).size).toBe(headers.length);

    const cmds = commandEntries(ctx).map((e) => e.label);
    expect(cmds).toContain('Settings: AI');
    expect(cmds).toContain('Settings: Sharing');
    expect(cmds).toContain('Settings: File search');
    expect(cmds).toContain('Settings: Labs');
  });
});

describe('UI-11: Palette file-action choice screen', () => {
  it('exits choice on Backspace without erasing query, and clears choice when query is edited', async () => {
    const { Palette } = await import('../src/ui/Palette');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(Palette, {
          open: true, onClose: () => {}, onPick: () => {}, onSettings: () => {},
          onBlocks: () => {}, canBlocks: () => true,
          docs: [{ id: 1, name: 'Aff 1AC', path: '/aff.docx' }], recents: [],
        }));
        await tick(20);
      });
      const input = host.querySelector<HTMLInputElement>('.pk-search input')!;
      // Type query and press Enter to enter choice screen
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'aff');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await tick(20);
      });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await tick(20);
      });
      expect(host.querySelector('.pk-choice')).not.toBeNull();

      // Backspace exits choice screen while keeping query intact
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
        await tick(20);
      });
      expect(host.querySelector('.pk-choice')).toBeNull();
      expect(input.value).toBe('aff');

      // Re-enter choice screen, then edit query -> choice clears immediately
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await tick(20);
      });
      expect(host.querySelector('.pk-choice')).not.toBeNull();

      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'aff 1');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await tick(20);
      });
      expect(host.querySelector('.pk-choice')).toBeNull();
      expect(input.value).toBe('aff 1');
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});

describe('DEB-3: WhoHere resets open when session info disappears', () => {
  it('releases Escape interceptor and stays closed when returning to the live doc', async () => {
    const { WhoHere } = await import('../src/ui/Live');
    const { setLiveInfo } = await import('../src/collab/live-store');

    setLiveInfo({
      docId: 1, room: 'r1', doc: 'Aff', hosting: true, status: { kind: 'live' }, me: { name: 'Me', color: '#00f' },
      members: [{ slot: 1, name: 'Partner', color: '#f00', peer: 'p1', at: Date.now() }],
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(WhoHere, { docId: 1 })); await tick(20); });
      const btn = host.querySelector<HTMLButtonElement>('button.who')!;
      expect(btn).not.toBeNull();
      await act(async () => { btn.click(); await tick(20); });
      expect(host.querySelector('.lv-pop')).not.toBeNull();

      // Switch to another doc so i becomes null
      await act(async () => { root.render(createElement(WhoHere, { docId: 2 })); await tick(20); });
      expect(host.querySelector('.lv-pop')).toBeNull();

      // Escape must NOT be swallowed by a leaked capture listener
      let seen = false;
      const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') seen = true; };
      window.addEventListener('keydown', onEsc);
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      window.dispatchEvent(ev);
      window.removeEventListener('keydown', onEsc);
      expect(seen).toBe(true);
      expect(ev.defaultPrevented).toBe(false);

      // Switching back to doc 1 must NOT spontaneously reopen the popover
      await act(async () => { root.render(createElement(WhoHere, { docId: 1 })); await tick(20); });
      expect(host.querySelector('.lv-pop')).toBeNull();
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});

describe('DEB-1, DEB-2, DEB-7, DEB-9: SpeechDrop fixes', () => {
  function baseSdApi(overrides: Record<string, unknown> = {}) {
    return {
      room: vi.fn(async (code: string) => (code === 'rd3abc'
        ? { ok: true, value: { room: code, name: 'Round 3', files: [{ index: 0, name: '1AC.docx', ctime: Date.now() }] } }
        : code === 'rd4xyz'
          ? { ok: true, value: { room: code, name: 'Round 4', files: [] } }
          : { ok: false, error: 'no_room' })),
      make: vi.fn(async () => ({ ok: true, value: 'rd3abc' })),
      upload: vi.fn(async (_room: string, name: string) => ({ ok: true, value: { files: [{ index: 1, name, ctime: Date.now() }], index: 1 } })),
      remove: vi.fn(async () => ({ ok: true, value: [] })),
      pick: vi.fn(async () => ({ ok: true, value: [] })),
      open: vi.fn(async () => ({ ok: true, value: { path: '/dl/x.docx', docx: true } })),
      download: vi.fn(async () => ({ ok: true, value: '/dl/x' })),
      archive: vi.fn(async () => ({ ok: true, value: { path: '/dl/r.zip', count: 1, skipped: 0 } })),
      watch: vi.fn(() => () => {}),
      ...overrides,
    };
  }

  it('DEB-1: disables inputs while checking, dedups 6th char + Enter, and guards concurrent make()', async () => {
    await freshStorage({ 'falcon.sd.rooms': JSON.stringify([{ code: 'old123', name: 'Old Room', when: Date.now() }]) });
    const roomD = deferred<{ ok: boolean; error?: string; value?: unknown }>();
    const makeD = deferred<{ ok: boolean; error?: string; value?: string }>();
    const api = baseSdApi({ room: vi.fn(() => roomD.promise), make: vi.fn(() => makeD.promise) });

    const app = await mountApp({ speechdrop: api });
    await app.act(() => window.dispatchEvent(new Event('falcon:sd-show')));

    const codeInput = document.querySelector<HTMLInputElement>('input[aria-label="Room code"]')!;
    const recentBtn = document.querySelector<HTMLButtonElement>('.sd-rr')!;

    // Type 6th char + Enter immediately while room() is in flight
    await app.act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(codeInput, 'rd3abc');
      codeInput.dispatchEvent(new Event('input', { bubbles: true }));
      codeInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }, 20);

    expect(api.room).toHaveBeenCalledTimes(1);
    expect(codeInput.disabled).toBe(true);
    expect(recentBtn.disabled).toBe(true);

    await app.act(() => roomD.resolve({ ok: false, error: 'no_room' }), 20);
    expect(codeInput.disabled).toBe(false);

    // Make room form: two rapid submits only invoke api.make once
    const nameInput = document.querySelector<HTMLInputElement>('input[aria-label="New room name"]')!;
    const makeBtn = document.querySelector<HTMLButtonElement>('.sd-make button[type="submit"]')!;
    await app.fill(nameInput, 'Finals', 10);
    await app.act(() => {
      makeBtn.click();
      makeBtn.click();
      document.querySelector('.sd-make')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    }, 20);
    expect(api.make).toHaveBeenCalledTimes(1);
    expect(makeBtn.disabled).toBe(true);

    await app.act(() => makeD.resolve({ ok: false, error: 'unreachable' }), 20);
  });

  it('DEB-7: does not show "No room has that code" for network errors or failed recent clicks', async () => {
    await freshStorage({ 'falcon.sd.rooms': JSON.stringify([{ code: 'old123', name: 'Expired Room', when: Date.now() }]) });
    const api = baseSdApi({
      room: vi.fn(async (code: string) => (code === 'neterr' ? { ok: false, error: 'unreachable' } : { ok: false, error: 'no_room' })),
    });
    const app = await mountApp({ speechdrop: api });
    await app.act(() => window.dispatchEvent(new Event('falcon:sd-show')));

    const codeInput = document.querySelector<HTMLInputElement>('input[aria-label="Room code"]')!;
    // Network error on typed code
    await app.fill(codeInput, 'neterr', 50);
    expect(codeInput.hasAttribute('data-bad')).toBe(false);
    expect(document.querySelector('.sd-hint')?.textContent).not.toBe('No room has that code');

    // Clear input and click expired recent room
    await app.fill(codeInput, '', 20);
    await app.click(document.querySelector('.sd-rr'), 50);
    expect(codeInput.hasAttribute('data-bad')).toBe(false);
    expect(document.querySelector('.sd-hint')?.textContent).not.toBe('No room has that code');

    // Typed nonexistent room code DOES show "No room has that code"
    await app.fill(codeInput, 'zzzzzz', 50);
    expect(codeInput.hasAttribute('data-bad')).toBe(true);
    expect(document.querySelector('.sd-hint')?.textContent).toBe('No room has that code');
  });

  it('DEB-2: sets busy before exportDoc, blocks overlapping drops, and scopes archive/upload completion to active room', async () => {
    await freshStorage();
    const archiveD = deferred<{ ok: true; value: { path: string; count: number; skipped: number } }>();
    const uploadD = deferred<{ ok: true; value: { files: { index: number; name: string; ctime: number }[]; index: number } }>();
    let pushB: ((u: { room: string; files: { index: number; name: string; ctime: number }[]; live: boolean }) => void) | null = null;

    const api = baseSdApi({
      archive: vi.fn(() => archiveD.promise),
      upload: vi.fn(() => uploadD.promise),
      watch: vi.fn((code: string, _f: unknown, fn: typeof pushB) => {
        if (code === 'rd4xyz') pushB = fn;
        return () => { if (code === 'rd4xyz') pushB = null; };
      }),
    });

    const app = await mountApp({ speechdrop: api });
    await app.act(() => window.dispatchEvent(new Event('falcon:sd-show')));
    await app.fill(document.querySelector('input[aria-label="Room code"]'), 'rd3abc', 80);

    // Start Download all in Room A, then leave and join Room B
    const dlAll = [...document.querySelectorAll<HTMLButtonElement>('.sd-acts button')].find((b) => b.textContent?.includes('Download all'))!;
    await app.click(dlAll, 20);
    const leaveBtn = document.querySelector<HTMLButtonElement>('.sd-leave')!;
    await app.click(leaveBtn, 20);
    await app.fill(document.querySelector('input[aria-label="Room code"]'), 'rd4xyz', 80);

    // Push a fresh file into Room B
    await app.act(() => pushB?.({ room: 'rd4xyz', files: [{ index: 9, name: 'Neg.docx', ctime: Date.now() }], live: true }), 20);
    expect(document.querySelector('.sd-row[data-fresh]')).not.toBeNull();

    // Room A's archive resolves late -> must NOT clear Room B's fresh mark
    await app.act(() => archiveD.resolve({ ok: true, value: { path: '/dl/r.zip', count: 1, skipped: 0 } }), 20);
    expect(document.querySelector('.sd-row[data-fresh]')).not.toBeNull();

    // Start an upload in Room B, drop another file while busy -> blocked
    const upBtn = document.querySelector<HTMLButtonElement>('.sd-up')!;
    await app.click(upBtn, 20);
    expect(upBtn.disabled).toBe(true);

    const dropFile = new File(['hello'], 'extra.docx');
    const sec = document.querySelector('section.sd')!;
    await app.act(() => {
      const ev = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent;
      Object.defineProperty(ev, 'dataTransfer', { value: { files: [dropFile], types: ['Files'], items: [] } });
      sec.dispatchEvent(ev);
    }, 20);
    expect(api.upload).toHaveBeenCalledTimes(1);

    // Leave Room B while upload is in flight, rejoin Room A -> late upload completion must not set Room A's sent box
    await app.click(document.querySelector('.sd-leave'), 20);
    await app.fill(document.querySelector('input[aria-label="Room code"]'), 'rd3abc', 80);
    await app.act(() => uploadD.resolve({ ok: true, value: { files: [{ index: 5, name: 'Untitled.docx', ctime: Date.now() }], index: 5 } }), 30);
    expect(document.querySelector('.sd-box.sent')).toBeNull();
  });

  it('DEB-9: onDragLeave keeps drag active when crossing from .sd into .sd-in, and clears on leaving .sd', async () => {
    await freshStorage();
    const api = baseSdApi();
    const app = await mountApp({ speechdrop: api });
    await app.act(() => window.dispatchEvent(new Event('falcon:sd-show')));
    await app.fill(document.querySelector('input[aria-label="Room code"]'), 'rd3abc', 80);

    const sec = document.querySelector('section.sd')!;
    const inner = document.querySelector('.sd-in')!;

    await app.act(() => {
      const over = new Event('dragover', { bubbles: true, cancelable: true });
      Object.defineProperty(over, 'dataTransfer', { value: { types: ['Files'], items: [] } });
      sec.dispatchEvent(over);
    }, 20);
    expect(document.querySelector('.sd-box.drag')).not.toBeNull();

    // Leaving .sd outer padding into child .sd-in must NOT clear drag
    await app.act(() => {
      const leaveIn = new MouseEvent('dragleave', { bubbles: true, cancelable: true, relatedTarget: inner });
      sec.dispatchEvent(leaveIn);
    }, 20);
    expect(document.querySelector('.sd-box.drag')).not.toBeNull();

    // Leaving .sd to outside (document.body) DOES clear drag
    await app.act(() => {
      const leaveOut = new MouseEvent('dragleave', { bubbles: true, cancelable: true, relatedTarget: document.body });
      sec.dispatchEvent(leaveOut);
    }, 20);
    expect(document.querySelector('.sd-box.drag')).toBeNull();
  });
});
