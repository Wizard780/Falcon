// Pasting one line into a line with words puts it right there, not on a new line: a few words of a tag,
// a triple-clicked line, a web snippet ending in <br>. A whole tag line pasted at a line's start is
// still its own tag line, and two lines still paste as two.
import { openFalcon, SEED } from '../lib/falcon.mjs';

const f = await openFalcon('paste-inline');
const { page, want } = f;
await f.open(SEED);
const lines = (await f.markMap()).split('\n');
const tagLine = lines.find((l) => l.startsWith('tag: '));
const normal = lines.find((l) => l.startsWith('normal: ') && !l.includes('[') && l.length > 40);
want(tagLine && normal, `seed has a tag and a plain line: ${tagLine} / ${normal}`);
const tagText = tagLine.slice(5), normText = normal.slice(8);
const words = tagText.split(' ').slice(0, 2).join(' ');
const at = normText.split(' ').slice(0, 3).join(' ') + ' ';

// copy with the browser's real copy command, the way Mod-C does
const copy = () => page.evaluate(() => {
  const out = {};
  const grab = (e) => { out.html = e.clipboardData.getData('text/html'); out.text = e.clipboardData.getData('text/plain'); };
  document.addEventListener('copy', grab);
  document.execCommand('copy');
  document.removeEventListener('copy', grab);
  return out;
});
const paste = (c) => page.evaluate((c) => {
  const dt = new DataTransfer(); if (c.html) dt.setData('text/html', c.html); dt.setData('text/plain', c.text);
  window.__falconView.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}, c);
const caretAfter = (text) => page.evaluate((text) => {
  const v = window.__falconView; let pos = -1;
  v.state.doc.descendants((n, p) => { if (pos < 0 && n.isTextblock) { const i = n.textContent.indexOf(text); if (i >= 0) pos = p + 1 + i + text.length; } return pos < 0; });
  v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(pos))));
  v.focus();
}, text);
const count = async () => (await f.markMap()).split('\n').length;
const lineWith = async (s) => (await f.markMap()).split('\n').find((l) => l.includes(s));
const undo = () => page.keyboard.press('Meta+z');

const n0 = await count();
// 1. two words of a tag, into the middle of a card's text
await f.select(words);
const tagWords = await copy();
await caretAfter(at);
await paste(tagWords);
want(await count() === n0, `tag words: no new line (${n0} -> ${await count()})`);
const l1 = await lineWith(at + words);
want(l1?.startsWith('normal: '), `tag words sit in the line, as its text: ${l1?.slice(0, 120)}`);
await f.shot('tag-words');
await undo();

// 2. the whole tag line, triple-click style (its line break comes too), mid-line
await page.evaluate((t) => {
  const v = window.__falconView; let a = -1, b = -1;
  v.state.doc.forEach((n, p) => { if (a < 0 && n.textContent === t) { a = p + 1; b = p + n.nodeSize + 1; } });
  v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.create(v.state.doc, a, b)));
}, tagText);
const tripled = await copy();
await caretAfter(at);
await paste(tripled);
want(await count() === n0, `triple-clicked tag line mid-line: no new line (${n0} -> ${await count()})`);
await undo();

// 3. at the start of a line it's still its own tag line, above
await caretAfter('');
await page.evaluate((t) => { const v = window.__falconView; let pos = -1; v.state.doc.forEach((n, p) => { if (pos < 0 && n.textContent.startsWith(t)) pos = p + 1; }); v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.doc.resolve(pos)))); }, normText.slice(0, 20));
await paste(tripled);
const m3 = (await f.markMap()).split('\n'), i3 = m3.findIndex((l) => l.includes(normText.slice(0, 20)));
want(await count() === n0 + 1 && m3[i3 - 1] === tagLine, `at a line's start: a tag line above it (${m3[i3 - 1]?.slice(0, 80)})`);
await undo();

// 4. a web snippet that ends in a line break
await caretAfter(at);
await paste({ html: '<meta charset="utf-8"><div style="color:#222">from the web</div><br>', text: 'from the web\n' });
want(await count() === n0 && (await lineWith(at + 'from the web'))?.startsWith('normal: '), 'web snippet with a trailing break: same line');
await undo();

// 5. two lines are still two lines
await caretAfter(at);
await paste({ text: 'one line\nanother line' });
want(await count() === n0 + 1, 'two lines of text still paste as two lines');
await f.done();
