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

it('Settings still takes Cmd-Q while it listens for a new shortcut, to say the key is taken', async () => {
  const app = await mountApp();
  await app.press(',', { metaKey: true });
  await app.click([...document.querySelectorAll('.st-navb')].find((b) => b.textContent === 'Keybindings') ?? null);
  const field = document.querySelector<HTMLButtonElement>('.st-keyb[aria-label^="Tag:"]')!;
  await app.act(() => { field.focus(); field.click(); });
  expect(await kept(app, 'q')).toBe(true);
  expect(document.querySelector('.st')!.textContent).toContain('⌘Q is kept for Quit');
});
