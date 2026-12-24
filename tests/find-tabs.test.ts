import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { freshStorage, mountApp, unmountAll } from './app-harness';
import type { EditorView } from 'prosemirror-view';
import { findInfo } from '../src/editor/find';

beforeEach(async () => { await freshStorage(); });
afterEach(async () => { await unmountAll(); });

type App = Awaited<ReturnType<typeof mountApp>>;
const row = (app: App, i: number) => app.el.querySelectorAll('.fs-docs .doc-nm')[i] as HTMLElement;
const query = (v: EditorView) => findInfo(v.state)?.query ?? '';
const click = (n: HTMLElement, shiftKey = false) => n.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey }));

/** Two files that both hold "st", the second one open. */
async function two() {
  const app = await mountApp();
  await app.type('first st file');
  await app.menu('new');
  await app.type('other st file');
  return app;
}
/** Open Find, type "st", and run `then` before the search that waits for the letter's paint. */
async function findThen(app: App, then: () => void) {
  await app.act(() => { dispatchEvent(new Event('falcon-find')); });
  const input = app.el.querySelector<HTMLInputElement>('.findbar input')!;
  input.focus(); // the app's own focus timer runs before act renders the bar
  expect(document.activeElement).toBe(input);
  await app.act(() => {
    input.value = 'st';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    expect(query(app.view())).toBe(''); // still waiting
    then();
  }, 120);
  expect(app.el.querySelector('.findbar')).toBeNull();
}

it('a key that switches files right after a letter in Find searches neither file it leaves nor the one it opens', async () => {
  const app = await two();
  await findThen(app, () => click(row(app, 0)));
  expect([app.text(), query(app.view())]).toEqual(['first st file', '']);
  await app.click(row(app, 1));
  expect([app.text(), query(app.view())]).toEqual(['other st file', '']);
});

it('and one that goes to the next pane leaves no highlights in the pane it left', async () => {
  const app = await two();
  await app.act(() => click(row(app, 0), true));
  const left = app.view();
  const at = [...app.el.querySelectorAll('.split .pane .ProseMirror')].findIndex((d) => d !== left.dom);
  await findThen(app, () => click(row(app, at)));
  expect(app.view()).not.toBe(left);
  expect([query(left), query(app.view())]).toEqual(['', '']);
});

it('and one that takes its pane away never touches the editor that is gone', async () => {
  const app = await two();
  await app.act(() => click(row(app, 0), true));
  const gone = app.view(), at = [...app.el.querySelectorAll('.split .pane .ProseMirror')].indexOf(gone.dom);
  let late = 0;
  const dispatch = gone.dispatch.bind(gone);
  vi.spyOn(gone, 'dispatch').mockImplementation((tr) => { if (gone.isDestroyed) late++; else dispatch(tr); });
  await findThen(app, () => click(row(app, at), true));
  expect([gone.isDestroyed, late, query(app.view())]).toEqual([true, 0, '']);
});
