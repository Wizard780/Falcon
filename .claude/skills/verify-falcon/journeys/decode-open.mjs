// Labs > Decode on open: a file opened through Open… decodes in over the page (a canvas.decode-in for ~1.5s),
// it's off by default, a key finishes it at once, switching tabs never plays it, with Slots on it plays over the slot the file went
// into, and turning the Labs toggle off stops it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openFalcon, SEED } from '../lib/falcon.mjs';

const f = await openFalcon('decode-open', { viewport: { width: 1440, height: 900 } });
const { page, want } = f;
const copy = (name) => { const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'decode-')), name); fs.copyFileSync(SEED, p); return p; };

// every time the overlay comes or goes, with its time since the open was clicked
await page.evaluate(() => {
  window.__dl = [];
  new MutationObserver((ms) => { for (const m of ms) for (const [list, ev] of [[m.addedNodes, 'in'], [m.removedNodes, 'out']]) for (const n of list) if (n.classList?.contains('decode-in')) window.__dl.push([ev, Math.round(performance.now() - window.__t0)]); })
    .observe(document.body, { childList: true });
});
const openFile = async (file) => {
  await page.evaluate(() => { window.__dl = []; window.__t0 = performance.now(); });
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('.tools [aria-label="Open…"]')]);
  await fc.setFiles(file);
};
const log = () => page.evaluate(() => window.__dl);
const live = () => page.locator('canvas.decode-in').count();

// 0. off by default: an open plays nothing until Labs > Decode on open is turned on
await openFile(copy('Zero File.docx'));
await page.waitForFunction(() => [...document.querySelectorAll('.doc-row .doc-nm')].some((b) => b.getAttribute('aria-label') === 'Zero File'));
await page.waitForTimeout(600);
want((await log()).length === 0, 'off by default: opening a file plays nothing');
await page.click('.fstrip [aria-label="Settings"]');
await page.click('[aria-label="Settings sections"] button:has-text("Labs")');
const sw0 = page.locator('[role=switch][aria-label="Decode on open"]');
want(await sw0.getAttribute('aria-checked') === 'false', 'Decode on open starts off');
await sw0.click();
want(await page.evaluate(() => localStorage.getItem('falcon.decodeOpen')) === 'on', 'turning it on is stored');
await page.click('[aria-label="Close settings"]');

// 1. a plain open plays it once, over the page, and it clears itself
await openFile(copy('First File.docx'));
await page.waitForSelector('canvas.decode-in', { timeout: 3000 });
const box = await page.evaluate(() => { const a = document.querySelector('canvas.decode-in').getBoundingClientRect(), b = document.querySelector('.f-main').getBoundingClientRect(); return [a, b].map((r) => [r.x, r.y, r.width, r.height].map(Math.round).join()); });
want(box[0] === box[1], `the overlay covers the page exactly (${box[0]} vs ${box[1]})`);
await page.waitForTimeout(450); await f.shot('mid-decode');
await page.waitForTimeout(1600);
const l1 = await log();
want(await live() === 0, 'the overlay is gone after the decode');
want(l1.length === 2 && l1[0][0] === 'in' && l1[1][0] === 'out', `in once, out once (${JSON.stringify(l1)})`);
const ran = l1[1]?.[1] - l1[0]?.[1];
want(ran > 1300 && ran < 1900, `it runs about 1.5s (${ran}ms)`);
await f.shot('decoded');

// 2. a key finishes it at once
await openFile(copy('Second File.docx'));
await page.waitForSelector('canvas.decode-in', { timeout: 3000 });
await page.waitForTimeout(200);
await page.keyboard.press('ArrowDown');
want(await live() === 0, 'a key removes the overlay at once');

// 3. switching back to the first file doesn't play it
await page.evaluate(() => { window.__dl = []; window.__t0 = performance.now(); });
await page.click('.doc-row .doc-nm[aria-label="First File"]');
await page.waitForTimeout(600);
want((await log()).length === 0, 'switching tabs plays nothing');

// 4. Labs > Decode on open off: an open plays nothing, and the setting is stored
await page.click('.fstrip [aria-label="Settings"]');
await page.click('[aria-label="Settings sections"] button:has-text("Labs")');
await f.shot('labs-page');
const sw = page.locator('[role=switch][aria-label="Decode on open"]');
want(await sw.getAttribute('aria-checked') === 'true', 'Decode on open is on after turning it on');
await sw.click();
want(await page.evaluate(() => localStorage.getItem('falcon.decodeOpen')) === 'off', 'turning it off is stored');
await page.click('[aria-label="Close settings"]');
await openFile(copy('Third File.docx'));
await page.waitForFunction(() => [...document.querySelectorAll('.doc-row .doc-nm')].some((b) => b.getAttribute('aria-label') === 'Third File'));
await page.waitForTimeout(600);
want((await log()).length === 0, 'with it off, opening a file plays nothing');

// 5. Slots on: the file shows in a slot's pane (the main page is hidden), so it decodes over that pane
const s = await openFalcon('decode-open-slots', { viewport: { width: 1440, height: 900 }, storage: { 'falcon.slots': 'on', 'falcon.decodeOpen': 'on' } });
await s.page.evaluate(() => {
  window.__dl = [];
  new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.classList?.contains('decode-in')) { const r = n.getBoundingClientRect(); window.__dl.push([r.x, r.y, r.width, r.height].map(Math.round).join()); } })
    .observe(document.body, { childList: true });
});
const slotOpen = async (name, slot) => {
  await s.page.evaluate(() => { window.__dl = []; });
  const [fc] = await Promise.all([s.page.waitForEvent('filechooser'), s.page.click('.tools [aria-label="Open…"]')]);
  await fc.setFiles(copy(name));
  if (slot) { await s.page.waitForSelector('.slot-ask'); await s.page.keyboard.press(String(slot)); }
  await s.page.waitForSelector('canvas.decode-in', { timeout: 3000 }).catch(() => {});
  return s.page.evaluate(() => window.__dl);
};
const one = await slotOpen('Slot One.docx');
s.want(one.length === 1, `Slots: the first file decodes (${JSON.stringify(one)})`);
await s.page.waitForTimeout(1700);
const two = await slotOpen('Slot Two.docx', 2);
await s.page.waitForTimeout(400); await s.shot('slot-2-mid-decode');
const right = await s.page.evaluate(() => Math.max(...[...document.querySelectorAll('.f-scroll')].filter((e) => e.getBoundingClientRect().width > 0).map((e) => Math.round(e.getBoundingClientRect().x))));
s.want(two.length === 1 && +two[0].split(',')[0] === right, `Slots: a file opened into slot 2 decodes over slot 2's pane (${JSON.stringify(two)}, pane x ${right})`);
await s.done();

await f.done();
