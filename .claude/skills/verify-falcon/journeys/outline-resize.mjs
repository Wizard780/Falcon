// Three files split side by side: the line between two files' outlines drags to resize them, pushes on past a
// section at its floor, folds one dragged shut (its name bar opens it again), and a double-click evens them out.
import { openFalcon } from '../lib/falcon.mjs';

const f = await openFalcon('outline-resize', { viewport: { width: 1500, height: 820 } });
const { page, want } = f;
const big = (tag) => {
  let html = '';
  for (let b = 1; b <= 6; b++) { html += `<h3 class="f-block">${tag} block ${b}</h3>`; for (let t = 1; t <= 6; t++) html += `<h4 class="f-tag">${tag} tag ${b}.${t}</h4><p class="f-normal">text</p>`; }
  return html;
};
const paste = (html) => page.evaluate((html) => {
  const dt = new DataTransfer(); dt.setData('text/html', html); dt.setData('text/plain', 'x');
  window.__falconView.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
}, html);
const newDoc = async () => { await page.click('.tools [aria-label="New document"]'); await page.click('.crt-item button:has-text("Blank Doc")'); await page.waitForTimeout(200); };
await page.click('.ProseMirror');
await paste(big('One'));
await newDoc(); await page.click('.ProseMirror'); await paste(big('Two'));
await newDoc(); await page.click('.ProseMirror'); await paste(big('Three'));
await page.waitForTimeout(300);
const rows = page.locator('.fs-docs .doc-row');
want((await rows.count()) === 3, 'three files open');
await rows.nth(0).locator('.doc-nm').click();
await rows.nth(1).locator('.doc-nm').click({ modifiers: ['Shift'] });
await rows.nth(2).locator('.doc-nm').click({ modifiers: ['Shift'] });
await page.mouse.move(900, 700);
await page.waitForTimeout(500);
if (!(await page.$('.olp.shown'))) await page.keyboard.press('Meta+\\');

const hs = () => page.$$eval('.olp .ol-sec', (ss) => ss.map((s) => Math.round(s.getBoundingClientRect().height) + (s.hasAttribute('data-folded') ? 'F' : '')));
const num = (a) => a.map((h) => parseInt(h));
const lines = page.locator('.olp .ol-line');
want((await lines.count()) === 2, 'a line between each pair of files');
const start = await hs();
want(Math.max(...num(start)) - Math.min(...num(start)) < 12, `starts even: ${start}`);
await f.shot('even');
const dragLine = async (i, dy) => {
  const b = await lines.nth(i).boundingBox();
  await page.mouse.move(b.x + 120, b.y + b.height / 2); await page.mouse.down();
  await page.mouse.move(b.x + 120, b.y + b.height / 2 + dy, { steps: 10 }); await page.mouse.up();
  await page.waitForTimeout(400);
};
// a plain click on a line (no move) changes nothing
await lines.nth(0).click(); await page.waitForTimeout(400);
want(JSON.stringify(await hs()) === JSON.stringify(start), `a click on a line leaves the sizes alone: ${await hs()}`);
await dragLine(0, 120);
let h = await hs();
want(Math.abs(num(h)[0] - num(start)[0] - 120) <= 3 && Math.abs(num(start)[1] - num(h)[1] - 120) <= 3 && Math.abs(num(h)[2] - num(start)[2]) <= 2, `dragging the first line down 120 grows the first and shrinks the second: ${start} -> ${h}`);
await f.shot('dragged');
// the pane itself never scrolls and the sections still fill it
const fill = () => page.evaluate(() => { const p = document.querySelector('.olp .sb-scroll'); return { scrolls: p.scrollHeight > p.clientHeight + 2 }; });
want(!(await fill()).scrolls, 'the pane still fits without scrolling');
// drag the second line to the bottom: the third folds to its name bar
await dragLine(1, 900);
h = await hs();
want(h[2].endsWith('F') && !h[0].endsWith('F') && !h[1].endsWith('F'), `the last file folds when dragged shut: ${h}`);
want(await page.$eval('.olp .ol-sec:nth-of-type(3)', (s) => getComputedStyle(s.querySelector('.ol-body')).display === 'none' && !!s.querySelector('.ol-fold-ct')), 'folded: list hidden, card count shown');
await f.shot('folded');
// push through: drag the first line far up shrinks the first to its floor and doesn't touch the folded one
await dragLine(0, -2000);
h = await hs();
want(h[0].endsWith('F') && !h[1].endsWith('F'), `dragging the first line all the way up folds the first: ${h}`);
// a folded name bar opens again from the keyboard too
await page.focus('.olp .ol-sec:nth-of-type(1) .ol-head[role="button"]'); await page.keyboard.press('Enter');
await page.waitForTimeout(400);
h = await hs();
want(!h[0].endsWith('F') && num(h)[0] > 96, `Enter on a folded name opens it: ${h}`);
// click a folded name bar: it opens again
await page.click('.olp .ol-sec:nth-of-type(3) .ol-head');
await page.waitForTimeout(400);
h = await hs();
want(h.every((x) => !x.endsWith('F')) && num(h)[2] > 96, `clicking the folded name opens it: ${h}`);
// double-click a line: all even again, none folded
await lines.nth(1).dblclick();
await page.waitForTimeout(400);
h = await hs();
want(h.every((x) => !x.endsWith('F')) && Math.max(...num(h)) - Math.min(...num(h)) < 12, `double-click evens them out: ${h}`);
// keyboard: arrows nudge a focused line
await lines.nth(0).focus(); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
await page.waitForTimeout(400);
const k = await hs();
want(num(k)[0] - num(h)[0] >= 30 && num(k)[0] - num(h)[0] <= 34, `two ArrowDowns move the line 32px: ${h} -> ${k}`);
// a taller window keeps the proportions
const r0 = num(k)[0] / num(k).reduce((a, b) => a + b, 0);
await page.setViewportSize({ width: 1500, height: 1000 }); await page.waitForTimeout(300);
const t = await hs();
const r1 = num(t)[0] / num(t).reduce((a, b) => a + b, 0);
want(Math.abs(r1 - r0) < 0.03, `a taller window keeps the split: ${k} -> ${t}`);
await f.shot('taller');
// the 1-4 still works after resizing
await (await page.$('.olp .ol-sec:nth-of-type(1) .lv [data-lv="1"]')).click();
want(await page.$eval('.olp .ol-sec:nth-of-type(1) .lv [data-on]', (b) => b.dataset.lv === '1'), '1-4 still works in a resized section');
await f.done();
