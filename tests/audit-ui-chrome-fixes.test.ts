// Regression tests for the UI chrome bugs in the bug audit: Settings, the tour, the timer window, tooltips and theme CSS.
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { freshStorage, mountApp, tick, unmountAll } from './app-harness';
import { exportSettings, importSettings } from '../src/ui/settings-file';

afterEach(async () => {
  await unmountAll();
  vi.restoreAllMocks();
  document.documentElement.classList.remove('reduce-motion');
});

/** A stylesheet with its comments taken out. */
const sheet = (p: string) => fs.readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The combined bodies of every rule whose selector list includes `sel` exactly. */
const rule = (css: string, sel: string) =>
  [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)].filter(([, s]) => s.split(',').map((x) => x.trim()).includes(sel)).map((m) => m[2]).join(' ');
const zOf = (css: string, sel: string) => Number(/z-index:\s*(\d+)/.exec(rule(css, sel))?.[1] ?? NaN);

describe('UISC-1: closing Settings with Reduce motion on', () => {
  it('leaves no Settings overlay behind', async () => {
    await freshStorage({ 'falcon.reduceMotion': 'on' });
    const app = await mountApp();
    document.documentElement.classList.add('reduce-motion');
    await app.press(',', { ctrlKey: true });
    expect(document.querySelector('.st-back:not(.st-out)')).not.toBeNull();
    await app.press('Escape', {}, 300);
    expect(document.querySelector('.st-back')).toBeNull();
  });
});

describe('UISC-2: app state stored beside the settings', () => {
  const STATE: Record<string, string> = {
    'falcon.starredFiles': '["/a.docx"]', 'falcon.pinnedFiles': '["/b.docx"]', 'falcon.hiddenFiles': '["/c"]',
    'falcon.sd.rooms': '[{"code":"abc","name":"R","when":1}]', 'falcon.sd.mine': '{"abc":{"1":2}}',
    'falcon.rail': '240', 'falcon.compareOpts': '{"words":true}',
  };
  it('is never exported, and an import leaves it be', async () => {
    await freshStorage({ ...STATE, 'falcon.railResize': 'on' });
    const out = exportSettings().settings;
    for (const k of Object.keys(STATE)) expect(out).not.toHaveProperty(k.slice('falcon.'.length));
    expect(out).toHaveProperty('railResize', 'on'); // a setting that starts like one of them still is one
    const r = importSettings(JSON.stringify({ app: 'Falcon', version: 1, settings: { depth: '2' } }));
    expect(r.ok).toBe(true);
    for (const [k, v] of Object.entries(STATE)) expect(localStorage.getItem(k)).toBe(v);
    expect(localStorage.getItem('falcon.railResize')).toBeNull(); // the file is the whole picture for real settings
  });
});

describe('UISC-4: File search folders changing', () => {
  it('fetches the indexed files again when a folder is added, finishes indexing, or is removed', async () => {
    await freshStorage();
    let folders: { path: string; count: number | null; missing: boolean }[] = [{ path: '/one', count: 1, missing: false }];
    const indexedFiles = vi.fn(async () => folders.filter((f) => f.count).map((f) => ({ path: `${f.path}/fresh-card.docx`, root: f.path, mtime: 0 })));
    const app = await mountApp({
      indexFolders: async () => {
        folders = folders.map((f) => (f.count === null ? { ...f, count: 1 } : f));
        return folders;
      },
      indexedFiles,
      addIndexFolder: async () => (folders = [...folders, { path: '/two', count: null, missing: false }]),
      removeIndexFolder: async (p: string) => (folders = folders.filter((f) => f.path !== p)),
    } as never);
    await app.press(',', { ctrlKey: true });
    await app.click([...document.querySelectorAll('.st-navb')].find((b) => b.textContent === 'File search') ?? null);
    const calls = indexedFiles.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    await app.click([...document.querySelectorAll('.st-btn')].find((b) => /Add folder/.test(b.textContent ?? '')) ?? null);
    // starts indexing (count: null), polls 500ms later to count: 1, and refreshes indexedFiles
    await app.act(() => {}, 650);
    await app.click(document.querySelector('[aria-label="Open two"]'));
    expect(document.body.textContent).toContain('fresh-card');
    expect(document.body.textContent).not.toContain('Nothing here yet.');
    expect(indexedFiles.mock.calls.length).toBeGreaterThanOrEqual(calls + 2);
    const beforeRemove = indexedFiles.mock.calls.length;
    await app.click(document.querySelector('[aria-label="Remove /one"]'));
    expect(indexedFiles.mock.calls.length).toBe(beforeRemove + 1);
  });
});

describe('UISC-5: tooltips over dialogs', () => {
  it('draws .tip over the command center, the palette and every dialog, under the toasts', () => {
    const styles = sheet('src/styles.css');
    const tip = zOf(styles, '.tip');
    expect(tip).toBeGreaterThan(zOf(sheet('src/ui/command-center.css'), '.cc-back'));
    expect(tip).toBeGreaterThan(zOf(sheet('src/ui/palette.css'), '.pk-back'));
    expect(tip).toBeGreaterThan(zOf(styles, '.cf-back'));
    const toastZ = Number(/\.falcon-toaster\s+\[data-sonner-toaster\][^{]*\{[^}]*z-index:\s*(\d+)/.exec(styles)?.[1]);
    expect(tip).toBeLessThan(toastZ);
  });
});

describe('UISC-7: accents on light themes', () => {
  it('use --ink-ui, not the raw highlighter', () => {
    const cc = sheet('src/ui/command-center.css'), pk = sheet('src/ui/palette.css'), st = sheet('src/styles.css');
    for (const [css, sel] of [[cc, '.cc-nm b'], [cc, '.cc-act'], [pk, '.pk-row[data-on]'], [st, '.doc-row[data-drop]::before'], [st, '.files-r[data-drop]::before']] as const) {
      expect(rule(css, sel), sel).toMatch(/var\(--ink-ui/);
      expect(rule(css, sel), sel).not.toMatch(/var\(--ink[,)]/);
    }
  });
});

describe('UISC-8: dark paper', () => {
  it('gives footnotes, the gap cursor and gray selection light colors', () => {
    const media = sheet('src/editor/media.css'), st = sheet('src/ui/settings.css');
    expect(rule(media, '.page-dark .f-notes')).toMatch(/color:\s*#c/i);
    expect(rule(media, '.page-dark .f-notes li:hover')).toMatch(/background:\s*rgba\(255, 255, 255/);
    expect(rule(media, '.page-dark .ProseMirror-gapcursor::after')).toMatch(/border-top-color:\s*#fff/);
    expect(rule(st, ':root.page-dark[data-sel="gray"] .ProseMirror ::selection')).toMatch(/rgba\(255, 255, 255/);
  });
});

describe('UISC-9: low prep time', () => {
  it('turns a running prep row\'s name and time red', () => {
    const tw = sheet('src/ui/timer-window.css');
    expect(rule(tw, '.tw-p.low .num')).toMatch(/color:\s*inherit\s*!important/);
    expect(rule(tw, '.tw-p.low .who')).toMatch(/color:\s*inherit\s*!important/);
    expect(rule(tw, '.low[data-on]')).toMatch(/#ff6b6b\s*!important/);
  });
});

describe('UISC-10: the timer window\'s accent', () => {
  it('reads the theme off .app, where the highlighter color is set', async () => {
    const w = { document: document.implementation.createHTMLDocument(''), closed: false, focus: vi.fn(), close() { w.closed = true; } };
    vi.spyOn(window, 'open').mockReturnValue(w as unknown as Window);
    const app = await mountApp();
    const cs = vi.spyOn(window, 'getComputedStyle');
    const btn = app.el.querySelector<HTMLButtonElement>('button.timer')!;
    await app.act(() => btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })));
    expect(cs.mock.calls.some(([el]) => (el as Element).classList?.contains('app'))).toBe(true);
    expect(cs.mock.calls.some(([el]) => el === document.documentElement)).toBe(false);
  });
});

describe('UISC-6: stepping Back into a finished hands-on step', () => {
  it('waits for Next instead of moving on by itself', async () => {
    const { createElement } = await import('react');
    const { act } = await import('preact/test-utils');
    const { createRoot } = await import('react-dom/client');
    const { Tutorial } = await import('../src/ui/Tutorial');
    const { STEPS } = await import('../src/ui/tutorial-steps');
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    let did = false;
    const saved = STEPS.splice(0, STEPS.length,
      { title: 'One', body: 'one' }, { title: 'Two', body: 'two', done: () => did }, { title: 'Three', body: 'three' });
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    try {
      const ctx = {} as never, gate = { current: null };
      const title = () => el.querySelector('#tour-t')?.textContent;
      const button = (t: string) => [...el.querySelectorAll('.tour-foot button')].find((b) => b.textContent === t) as HTMLButtonElement;
      await act(async () => { root.render(createElement(Tutorial, { on: true, ctx, gate, onEnd: () => {} })); await tick(50); });
      expect(title()).toBe('One');
      // (act holds renders and effects to its end, so each step's effect gets an act of its own to run in)
      await act(async () => { button('Next').click(); await tick(50); });
      expect(title()).toBe('Two');
      // doing it moves on by itself
      await act(async () => { did = true; await tick(900); });
      expect(title()).toBe('Three');
      // Back into it, already done: it stays
      await act(async () => { button('Back').click(); await tick(50); });
      expect(title()).toBe('Two');
      await act(async () => { await tick(900); });
      expect(title()).toBe('Two');
    } finally {
      await act(async () => { root.unmount(); });
      el.remove();
      STEPS.splice(0, STEPS.length, ...saved);
    }
  });
});
