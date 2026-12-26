import { afterEach, beforeEach, expect, it } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { docxBytes, freshStorage, mountApp, tick, unmountAll } from './app-harness';

beforeEach(async () => { await freshStorage(); });
afterEach(async () => { await unmountAll(); });

// a real collection, so a WeakRef shows whether anything still holds a closed file's document
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
async function collected(ref: WeakRef<object>) {
  for (let i = 0; i < 20 && ref.deref(); i++) { await tick(100); gc(); } // timers an edit set (the outline, the save warm-up) hold its doc until they fire
  return ref.deref() === undefined;
}

it('closed files let go of their documents without another file being opened', async () => {
  const names = ['One', 'Two', 'Three'], bytes = await Promise.all(names.map((n) => docxBytes(`${n} tag`)));
  let next = 0;
  const app = await mountApp({ openFile: async () => { const i = next++; return { name: `${names[i]}.docx`, path: `/${names[i]}.docx`, data: bytes[i] }; } });
  const held: WeakRef<object>[] = [];
  for (const n of names) {
    await app.menu('open', 200);
    expect(app.text()).toBe(`${n} tag`);
    held.push(new WeakRef(app.view().state.doc)); // the tab list keeps this once another file is in front
  }
  // close the first two the way Cmd-W does, each from the editor
  for (const n of ['Two', 'One']) {
    await app.click(app.tab(n));
    expect(app.text()).toBe(`${n} tag`);
    await app.menu('close');
  }
  expect([app.tabs(), app.text()]).toEqual([['Three'], 'Three tag']);
  expect(await collected(held[1])).toBe(true);
  expect(await collected(held[0])).toBe(true);
});

it('the editor lets go of the document it was made with once that file is gone', async () => {
  const bytes = await docxBytes('One tag');
  const app = await mountApp({ openFile: async () => ({ name: 'One.docx', path: '/One.docx', data: bytes }) });
  const blank = new WeakRef(app.view().state); // the state the editor was made with
  await app.menu('open', 200);
  expect([app.tabs(), app.text()]).toEqual([['One'], 'One tag']);
  expect(await collected(blank)).toBe(true);
});

type App = Awaited<ReturnType<typeof mountApp>>;
/** The desktop app's bridge, opening `names` in turn (each a one-tag file, or `big` paragraphs), with a recovery file. */
async function opener(names: string[], big?: string[]) {
  const files = await Promise.all(names.map((n, i) => (big && i === 0 ? docxBytes(...big) : docxBytes(`${n} tag`))));
  let next = 0, disk = '';
  return {
    recovery: { read: () => disk, write: (b: Uint8Array) => { disk = new TextDecoder().decode(b); } },
    openFile: async () => { const i = next++; return { name: `${names[i]}.docx`, path: `/${names[i]}.docx`, data: files[i] }; },
  };
}
const closeAnyway = () => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Close Without Saving') ?? null;
/** Go on in the file left open: a click on its tab and a letter. Under jsdom a fired timer's handle (the outline's, kept in a
 *  variable until the next edit) still holds its callback, and the selector engine keeps the last click's target, a closed
 *  pane's button. A page drops both, so the test replaces them the way using the app does. (In Chromium a closed joined
 *  file can still wait on one old render that the + menu's animation keeps as its previous props; that isn't App's.) */
const keepWorking = async (app: App, name: string) => { await app.click(app.tab(name)); await app.type('!'); };
const shiftClick = (app: App, name: string) => app.act(() => { app.tab(name)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })); });

it('closing the last file lets go of it', async () => {
  const app = await mountApp(await opener(['One']));
  await app.menu('open', 200);
  const one = new WeakRef(app.view().state.doc);
  await app.menu('close');
  expect([app.tabs(), app.text()]).toEqual([['Untitled'], '']);
  expect(await collected(one)).toBe(true);
});

it('an edited file closed without saving lets go of its document, undo history and find', async () => {
  const app = await mountApp(await opener(['One', 'Two']));
  await app.menu('open', 200);
  await app.menu('open', 200);
  await app.type('x');
  await app.act(() => { dispatchEvent(new Event('falcon-find')); });
  await app.fill(app.el.querySelector('.findbar input'), 'tag', 300);
  const two = new WeakRef(app.view().state), doc = new WeakRef(app.view().state.doc);
  await app.menu('close');
  await app.click(closeAnyway());
  await keepWorking(app, 'One');
  expect([app.tabs(), app.text()]).toEqual([['One'], '!One tag']);
  expect(await collected(two)).toBe(true);
  expect(await collected(doc)).toBe(true);
});

it('a joined file that closes lets go of its document and its editor', async () => {
  const app = await mountApp(await opener(['One', 'Two', 'Three']));
  for (let i = 0; i < 3; i++) await app.menu('open', 200);
  await shiftClick(app, 'One');
  expect(app.el.querySelectorAll('.split .pane').length).toBe(2);
  expect(app.text()).toBe('One tag'); // the file shift-clicked in has focus
  const doc = new WeakRef(app.view().state.doc), editor = new WeakRef(app.view());
  await app.menu('close');
  expect(app.el.querySelectorAll('.split .pane').length).toBe(0);
  await keepWorking(app, 'Three');
  expect(app.text()).toBe('!Three tag');
  expect(await collected(doc)).toBe(true);
  expect(await collected(editor)).toBe(true);
});

it('a big file the desktop app backed up to its recovery file lets go of it, and of its backup bytes, once closed', async () => {
  const big = Array.from({ length: 450 }, (_, i) => `Card ${i} ${'warrant '.repeat(125)}`); // past browser storage: the recovery file holds it
  const app = await mountApp(await opener(['Big', 'Two'], big));
  await app.menu('open', 300);
  await app.type('EDIT ');
  await app.act(() => {}, 1200); // the backup runs 800 ms after typing stops
  const doc = new WeakRef(app.view().state.doc), block = new WeakRef(app.view().state.doc.child(5));
  await app.menu('open', 200);
  await app.click(app.tab('Big'));
  await app.menu('close');
  await app.click(closeAnyway());
  await keepWorking(app, 'Two');
  expect([app.tabs(), app.text()]).toEqual([['Two'], '!Two tag']);
  expect(await collected(doc)).toBe(true);
  expect(await collected(block)).toBe(true); // the backup's bytes for a block are kept only while the block is (src/editor/json-bytes.ts)
});

it('a closed file opened again comes back whole, as a tab of its own', async () => {
  const bytes = await docxBytes('One tag', 'Second line');
  const app = await mountApp({ openFile: async () => ({ name: 'One.docx', path: '/One.docx', data: bytes }) });
  await app.menu('open', 200);
  await app.menu('new');
  await app.click(app.tab('One'));
  await app.menu('close');
  expect(app.tabs()).toEqual(['Untitled']);
  await app.menu('open', 200);
  expect([app.tabs(), app.text()]).toEqual([['One'], 'One tagSecond line']); // the untouched blank makes way, as on any open
});
