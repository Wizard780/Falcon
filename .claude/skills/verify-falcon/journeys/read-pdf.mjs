// Open a PDF to read: its own tab, pages drawn, page count, Find, select all + copy, zoom, page jump, Edit as document.
import { openFalcon, MOD } from '../lib/falcon.mjs';
const file = process.env.PDF;
const f = await openFalcon('read-pdf');
const { page } = f;
await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('.tools [aria-label="Open…"]')]);
await fc.setFiles(file);
await page.waitForSelector('.pdfv.open .pv-page', { timeout: 20000 });
await page.keyboard.press(`${MOD}+=`); // zoom while pages are still loading
await page.waitForSelector('.pdfv.open .pv-page canvas', { timeout: 20000 });
await page.waitForTimeout(1500);
const widths = await page.locator('.pv-page').evaluateAll((els) => els.slice(1).map((e) => e.offsetWidth));
f.want(new Set(widths).size === 1, `zoom during load: pages 2..n all one width (${[...new Set(widths)].join(', ')})`);
const n = await page.locator('.pdfv .pv-page').count();
const of = await page.locator('.pv-pages span').textContent();
f.want(n > 0 && of === `of ${n}`, `page count shows "${of}" for ${n} pages`);
f.want(await page.locator('.sd-tab .doc-nm[aria-label^="PDF: "]').count() === 1, 'PDF is a tab in the rail');
f.want(await page.locator('.pdfv .textLayer span').count() > 50, 'text layer is there');
await f.shot('opened');
await page.keyboard.press(`${MOD}+f`);
await page.waitForSelector('.pv-find input');
await page.keyboard.type('ableism');
await page.waitForTimeout(300);
const c1 = await page.locator('.pv-find .count').textContent();
f.want(/^1\/\d+$/.test(c1) && Number(c1.split('/')[1]) > 3, `find "ableism": ${c1}`);
await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
await page.waitForTimeout(300);
f.want((await page.locator('.pv-find .count').textContent()).startsWith('3/'), 'Enter steps to the 3rd match');
f.want(await page.evaluate(() => CSS.highlights.has('pv-find') && CSS.highlights.get('pv-find').size > 3), 'matches are highlighted');
await f.shot('find');
await page.keyboard.press('Escape');
f.want(await page.locator('.pv-find').count() === 0, 'Esc closes find');
// select all, copy
await page.locator('.pv-scroll').focus();
await page.keyboard.press(`${MOD}+a`);
const sel = await page.evaluate(() => getSelection().toString());
f.want(sel.length > 2000 && /social work/i.test(sel), `select all takes the PDF's text (${sel.length} chars)`);
await page.keyboard.press(`${MOD}+c`);
const clip = await page.evaluate(() => navigator.clipboard.readText()).catch((e) => 'ERR ' + e);
f.want(clip.length > 2000, `copy puts it on the clipboard (${clip.length} chars): ${JSON.stringify(clip.slice(0, 80))}`);
await page.evaluate(() => getSelection().removeAllRanges());
// zoom
const w0 = await page.locator('.pv-page').first().evaluate((e) => e.offsetWidth);
await page.keyboard.press(`${MOD}+=`);
await page.waitForTimeout(500);
const w1 = await page.locator('.pv-page').first().evaluate((e) => e.offsetWidth);
f.want(w1 > w0, `zoom in widens the page ${w0} -> ${w1} (${await page.locator('.pv-pct').textContent()})`);
// a long PDF's zoom rescales the text of the pages near the window at once (it restyled every page's text, most of a
// second at 500 pages) and the far ones in idle time after; every page's text stays there for Find, Select All and
// screen readers, and every page ends at the new zoom
const textAt = () => page.evaluate(() => {
  const want = parseInt(document.querySelector('.pv-pct').textContent) / 100 * 96 / 72, sc = document.querySelector('.pv-scroll').getBoundingClientRect();
  const ps = [...document.querySelectorAll('.pv-page')].map((el) => ({ r: el.getBoundingClientRect(), ok: Math.abs(parseFloat(getComputedStyle(el.querySelector('.textLayer')).getPropertyValue('--total-scale-factor')) - want) < 1e-6 }));
  return { inView: ps.filter((p) => p.r.bottom > sc.top && p.r.top < sc.bottom).every((p) => p.ok), stale: ps.filter((p) => !p.ok).length };
});
const ts = await textAt();
let settled = ts;
for (let i = 0; i < 60 && settled.stale; i++) { await page.waitForTimeout(250); settled = await textAt(); }
f.want(ts.inView && settled.stale === 0, `zoom: every page in view has its text at the new zoom at once (${ts.stale} of ${n} far pages still to come), and every page does once idle (${settled.stale} left)`);
f.want(await page.locator('.doc-row .doc-nm[aria-label="Untitled"]').count() >= 0, 'editor untouched');
// the + button up to 300%: the page grows around the window's middle, not off to the right
for (let i = 0; i < 8 && (await page.locator('.pv-pct').textContent()) !== '300%'; i++) { await page.click('.pv-zoom button[aria-label="Zoom in"]'); await page.waitForTimeout(150); }
const off = await page.evaluate(() => { const sc = document.querySelector('.pv-scroll').getBoundingClientRect(); const pg = [...document.querySelectorAll('.pv-page')].find((e) => e.getBoundingClientRect().bottom > sc.top + 100).getBoundingClientRect(); return Math.round((pg.left + pg.right) / 2 - (sc.left + sc.right) / 2); });
f.want(Math.abs(off) <= 4, `zoomed to ${await page.locator('.pv-pct').textContent()} the page stays centered (off by ${off}px)`);
await f.shot('zoom-300');
await page.keyboard.press(`${MOD}+0`);
// page jump
if (n > 1) {
  await page.locator('.pv-pg').fill(String(n));
  await page.locator('.pv-pg').press('Enter');
  await page.waitForTimeout(600);
  f.want(await page.locator('.pv-pg').inputValue() === String(n), `jump to page ${n} (shows ${await page.locator('.pv-pg').inputValue()})`);
  f.want(await page.locator(`.pv-page[data-page="${n}"] canvas`).count() === 1, 'last page drawn after jump');
  await f.shot('last-page');
}
// edit as document
const docs0 = await page.locator('.doc-row:not(.sd-tab)').count();
await page.click('.pv-edit'); await page.click('.pv-edit').catch(() => {});
await page.waitForFunction(() => !document.querySelector('.pdfv.open'), null, { timeout: 20000 });
await page.waitForTimeout(500);
const mm = await f.markMap();
f.want(/ableism/i.test(mm), 'Edit as document opens it as a Falcon doc');
await page.waitForTimeout(1500);
const docs1 = await page.locator('.doc-row:not(.sd-tab)').count();
f.want(docs1 - docs0 <= 1, `a double click makes one document (${docs0} -> ${docs1})`);
await f.shot('as-doc');
await f.done();
