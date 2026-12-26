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
  for (let i = 0; i < 10 && ref.deref(); i++) { await tick(10); gc(); }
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
