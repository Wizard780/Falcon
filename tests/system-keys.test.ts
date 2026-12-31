import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// a Mac: keybinds.ts reads the platform once, as it loads
vi.hoisted(() => { Object.defineProperty(navigator, 'platform', { value: 'MacIntel', configurable: true }); });
import { freshStorage, mountApp, unmountAll } from './app-harness';

beforeEach(async () => { await freshStorage(); });
afterEach(async () => { await unmountAll(); });

type App = Awaited<ReturnType<typeof mountApp>>;
/** Press a Cmd key where the focus is: did the page keep it? The Mac's menu gets only the Cmd keys the page doesn't cancel. */
async function kept(app: App, key: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key, metaKey: true, bubbles: true, cancelable: true, ...init });
  await app.act(() => { (document.activeElement ?? document.body).dispatchEvent(e); });
  return e.defaultPrevented;
}
/** Which of the Mac's own keys the page keeps right now. */
async function keptFromMac(app: App) {
  const keys: [string, string, KeyboardEventInit?][] = [['Quit', 'q'], ['Hide', 'h'], ['Hide others', 'h', { altKey: true }], ['Minimize', 'm']];
  const out: string[] = [];
  for (const [name, key, init] of keys) if (await kept(app, key, init)) out.push(name);
  return out;
}

it('Read mode locks the keyboard but not Quit, Hide and Minimize', async () => {
  const app = await mountApp();
  await app.type('some text');
  const { toggleRead } = await import('../src/editor/read');
  await app.act(() => { toggleRead(app.view().state, app.view().dispatch); app.view().focus(); });
  expect(document.activeElement).toBe(app.view().dom);
  expect(await keptFromMac(app)).toEqual([]);
  expect(await kept(app, 'b')).toBe(true); // still locked
  expect(await kept(app, 'x', { metaKey: false })).toBe(true);
});

it('Quit, Hide and Minimize work with anything open over the page', async () => {
  const app = await mountApp();
  const over: [string, string, () => Promise<unknown>][] = [
    ['Settings', '.st-back:not(.st-out) .st-nav', () => app.press(',', { metaKey: true })],
    ['the command center', '.cc', () => app.press(' ', { metaKey: true, shiftKey: true })],
    ['Search files', '.pk-files', () => app.press('k', { metaKey: true })],
    ['Save As', '.cf.sa', () => app.menu('saveAs')],
    ['the unsaved changes question', '.cf[role="alertdialog"]', async () => { await app.type('unsaved'); await app.menu('close'); }],
  ];
  for (const [name, sel, open] of over) {
    await open();
    expect(document.querySelector(sel), `${name} is open`).not.toBeNull();
    expect(await keptFromMac(app), name).toEqual([]);
    await kept(app, 'Escape', { metaKey: false });
    expect(document.querySelector(sel), `${name} is closed`).toBeNull();
  }
});

/** The app with unsaved work, and how main.cjs says that a quit is waiting on it. */
async function quitting() {
  let ask!: (quitting: boolean) => void;
  const app = await mountApp({ onConfirmClose: (f: typeof ask) => { ask = f; return () => {}; } });
  await app.type('unsaved');
  return { app, quit: () => app.act(() => { ask(true); }) };
}
const QUIT = 'Quit Falcon without saving?';

it('the question Quit asks has the keyboard to itself, then gives it back to the dialog it came up over', async () => {
  const { app, quit } = await quitting();
  const up = () => [...document.querySelectorAll('.cf h2')].map((h) => h.textContent).sort();
  const over: [string, () => Promise<unknown>][] = [
    ['Save As', () => app.menu('saveAs')],
    ['New Speech Doc', () => app.menu('newSpeech')],
    ['Compare Text', () => app.act(() => { dispatchEvent(new CustomEvent('falcon-compare', { detail: 'unsaved' })); })],
  ];
  const heard = vi.fn(); // a dialog's own listener: they are added after the app's
  for (const [name, open] of over) {
    await open();
    const field = document.querySelector<HTMLElement>('.cf input, .cf textarea')!;
    field.focus();
    await quit();
    expect(up()).toEqual([name, QUIT].sort());
    expect(field.closest('[inert]'), 'Tab and clicks stay in the question').not.toBeNull();
    addEventListener('keydown', heard, true);
    await kept(app, 'ArrowDown', { metaKey: false });
    await kept(app, 'Escape', { metaKey: false });
    removeEventListener('keydown', heard, true);
    expect(up()).toEqual([name]);
    expect(document.activeElement?.closest('.cf')?.querySelector('h2')?.textContent, 'the dialog has the keyboard, not the file behind it').toBe(name);
    await kept(app, 'Escape', { metaKey: false });
    expect(up()).toEqual([]);
  }
  expect(heard).not.toHaveBeenCalled();
});

it('the question Quit asks can be answered from the keyboard during the tutorial', async () => {
  const { app, quit } = await quitting();
  await app.press(',', { metaKey: true });
  await app.click([...document.querySelectorAll('.st-row')].find((r) => r.textContent?.includes('Replay tutorial'))?.querySelector('button') ?? null);
  await vi.waitFor(() => { expect(document.querySelector('.tour-card')).not.toBeNull(); });
  await quit();
  expect(document.querySelector('#cf-t')?.textContent).toBe(QUIT);
  for (const key of ['Tab', 'Enter']) expect(await kept(app, key, { metaKey: false }), `${key} works in the question`).toBe(false);
  await kept(app, 'Escape', { metaKey: false });
  expect(document.querySelector('#cf-t')).toBeNull();
  expect(document.querySelector('.tour-card'), 'the tutorial is still up').not.toBeNull();
});

it('Settings still takes Cmd-Q while it listens for a new shortcut, to say the key is taken', async () => {
  const app = await mountApp();
  await app.press(',', { metaKey: true });
  await app.click([...document.querySelectorAll('.st-navb')].find((b) => b.textContent === 'Keybindings') ?? null);
  const field = document.querySelector<HTMLButtonElement>('.st-keyb[aria-label^="Tag:"]')!;
  await app.act(() => { field.focus(); field.click(); });
  expect(await kept(app, 'q')).toBe(true);
  expect(document.querySelector('.st')!.textContent).toContain('⌘Q is kept for Quit');
});
