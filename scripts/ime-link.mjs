// Composes Japanese (IME) above a linked reference through the browser's real composition events. Each composition
// update moves the link, which used to draw the whole page again mid-composition: the text came out doubled.
import { chromium } from 'playwright';
const b = await chromium.launch(); const p = await b.newPage();
await p.goto(process.env.FALCON_URL || 'http://localhost:5173/'); await p.waitForSelector('.ProseMirror', { state: 'attached' }); await p.keyboard.press('Escape'); await p.waitForTimeout(400); // close Home
await p.locator('.ProseMirror').click();
// a card whose body has a linked copy below it, the caret at the end of the tag
const kept = await p.evaluate(() => {
  const v = window.__falconView, S = v.state.schema, P = (style, text) => S.node('paragraph', { style }, [S.text(text)]);
  const tag = P('tag', 'Transit'), cite = P('normal', 'Smith'), body = P('normal', 'Trips rose');
  const from = tag.nodeSize + cite.nodeSize + 1, to = from + body.content.size, start = to + 1, end = start + body.nodeSize;
  const tr = v.state.tr.replaceWith(0, v.state.doc.content.size, [tag, cite, body, P('normal', 'Trips rose')]);
  tr.setDocAttribute('references', [{ from, to, start, end, by: 0, hl: 'keep', heading: false }]);
  v.dispatch(tr.setSelection(v.state.selection.constructor.near(tr.doc.resolve(tag.nodeSize - 1))));
  v.focus();
  window.__copy = v.nodeDOM(start);
  return v.state.doc.attrs.references.length;
});
const cdp = await p.context().newCDPSession(p);
await cdp.send('Input.imeSetComposition', { text: 'か', selectionStart: 1, selectionEnd: 1 });
await cdp.send('Input.imeSetComposition', { text: 'かな', selectionStart: 2, selectionEnd: 2 });
await cdp.send('Input.insertText', { text: '仮名' });
await p.waitForTimeout(200);
const got = await p.evaluate(() => {
  const v = window.__falconView, l = v.state.doc.attrs.references[0];
  return { tag: v.state.doc.child(0).textContent, page: v.dom.firstChild.textContent, links: v.state.doc.attrs.references.length, start: l?.start, keptCopy: v.nodeDOM(l?.start) === window.__copy };
});
console.log(JSON.stringify(got));
const ok = kept === 1 && got.tag === 'Transit仮名' && got.page === 'Transit仮名' && got.links === 1 && got.start === 'Transit仮名'.length + 2 + 'Smith'.length + 2 + 'Trips rose'.length + 2 && got.keptCopy;
console.log(ok ? 'IME above a link: composed text right, link kept, page not drawn again' : 'IME ABOVE A LINK MISMATCH');
if (!ok) process.exitCode = 1;
await b.close();
