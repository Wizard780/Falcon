// Cmd-K folder browsing: breadcrumb glide lands exactly, ··· collapse, scoped search, and the mid-move races. Uses a stand-in bridge listing a Dropbox.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
const URL = process.env.FALCON_URL, out = path.join(process.env.FALCON_EVIDENCE, 'folder-search');
fs.mkdirSync(out, { recursive: true });
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 });
await context.addInitScript(() => {
  const root = '/Users/me/Dropbox', d = Date.now();
  const tree = {
    'Neg/DAs': ['Elections DA', 'Midterms DA', 'Politics DA – Senate', 'Spending DA'],
    'Neg/CPs': ['Zebra Counterplan', 'States CP', 'Advantage CP'],
    'Neg/Ks': ['Cap K', 'Security K'],
    'Aff/Nezha Aff': ['1AC – Nezha v4.21', '2AC Frontlines', 'AT Ks'],
    'Topic Prep': ['Topic Overview', 'Lit Base'],
    'Topic Prep/Camp Files/DDI': ['DDI – Core Neg'],
  };
  const files = Object.entries(tree).flatMap(([dir, names], k) => names.map((n, i) => ({ path: `${root}/${dir}/${n}.docx`, root, mtime: d - (k * 3 + i) * 864e5 })));
  window.falcon = { indexFolders: async () => [{ path: root, count: files.length, missing: false }], indexedFiles: async () => files };
});
const page = await context.newPage();
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
const results = []; let step = 0;
const want = (ok, what) => { results.push(`${ok ? 'ok  ' : 'FAIL'} ${what}`); return ok; };
const shot = (name) => page.screenshot({ path: path.join(out, `${String(++step).padStart(2, '0')}-${name}.png`), clip: { x: 330, y: 80, width: 740, height: 560 } });
await page.goto(URL);
await page.waitForSelector('.ProseMirror', { state: 'attached' });
await page.keyboard.press('Escape');
await page.waitForTimeout(300);

// freeze the glide on its last frame and compare its glyph box with the text it lands on
const landing = (sel) => page.evaluate(async (sel) => {
  for (let i = 0; i < 60 && !document.querySelector('.pk-fly'); i++) await new Promise((r) => requestAnimationFrame(r));
  const g = document.querySelector('.pk-fly');
  if (!g) return null;
  const an = g.getAnimations()[0]; an.pause(); an.currentTime = 379.99;
  const t = document.querySelector(sel); const r = document.createRange();
  r.selectNodeContents(t.lastChild.nodeType === 3 ? t.lastChild : t);
  // where the text rests: a row is still mid blur-in (starting 5px low) when the glide starts
  const row = t.closest('.pk-row'); if (row) row.style.animation = 'none';
  const a = g.getBoundingClientRect(), c = r.getBoundingClientRect(); an.play();
  if (row) row.style.removeProperty('animation');
  return { dx: Math.abs(a.left - c.left), dy: Math.abs(a.top - c.top) };
}, sel);
const rows = () => page.$$eval('.pk-row .pk-nm', (els) => els.map((e) => e.textContent));
const trail = () => page.$$eval('.pk-crumb', (els) => els.map((e) => e.textContent));
const settle = () => page.waitForTimeout(700);

await page.keyboard.press(`${MOD}+k`);
await page.waitForSelector('.pk-row');
await page.waitForTimeout(300);
want((await rows()).includes('Dropbox'), 'the top lists the search folder');
await shot('top');

await page.click('.pk-row:has(.pk-nm:text-is("Dropbox"))');
await page.waitForTimeout(90); await shot('opening-mid');
let l = await landing('.pk-crumb[data-cur]');
want(l && l.dx < 0.5 && l.dy < 0.5, `Dropbox glides into the breadcrumb and lands on it (${JSON.stringify(l)})`);
await settle();
want(JSON.stringify(await trail()) === '["Files","Dropbox"]', 'breadcrumb is Files › Dropbox');
want(await page.$eval('.pk-crumb[data-cur]', (e) => getComputedStyle(e).visibility === 'visible'), 'the real crumb shows after the glide');
await shot('dropbox');

await page.click('.pk-row:has(.pk-nm:text-is("Neg"))'); await settle();
await page.click('.pk-row:has(.pk-nm:text-is("DAs"))'); await page.waitForTimeout(20);
l = await landing('.pk-crumb[data-cur]');
want(l && l.dx < 0.5 && l.dy < 0.5, `DAs lands on its crumb in a collapsed trail (${JSON.stringify(l)})`);
await settle();
want(JSON.stringify(await trail()) === '["Files","···","Neg","DAs"]', `deep trail collapses: ${await trail()}`);
want((await rows()).join() === 'Elections DA,Midterms DA,Politics DA – Senate,Spending DA', 'DAs lists its files by name');
want((await page.textContent('.pk-stat')) === '4 files', `status line counts the folder: ${await page.textContent('.pk-stat')}`);
await shot('das');
await page.click('.pk-more'); await page.waitForTimeout(250); await shot('more-menu');
want((await page.$$eval('.pk-menu button', (b) => b.map((x) => x.textContent))).join() === 'Dropbox', '··· lists the skipped folder');
await page.keyboard.press('Escape'); await page.waitForTimeout(100);

await page.keyboard.press('Backspace');
l = await landing('.pk-row[data-on] .pk-nm');
want(l && l.dx < 0.5 && l.dy < 0.5, `Backspace: DAs glides back down onto its row (${JSON.stringify(l)})`);
await settle();
want(await page.$eval('.pk-row[data-on] .pk-nm', (e) => e.textContent) === 'DAs', 'cursor lands on the folder we left');
await shot('back-up');

await page.keyboard.type('cp');
await page.waitForTimeout(200);
const found = await rows();
want(found.includes('CPs') && found.includes('Zebra Counterplan') && !found.some((n) => n.includes('Nezha')), `search stays in Neg: ${found}`);
await shot('search-in-neg');
await page.keyboard.press('Enter'); await settle();
want(JSON.stringify(await trail()) === '["Files","···","Neg","CPs"]', 'Enter on a folder hit opens it');

// races: reverse during the fade, double Enter, close mid-move, rapid clicks
const hiddenBits = () => page.evaluate(() => [...document.querySelectorAll('.pk-crumb, .pk-nm')].filter((e) => getComputedStyle(e).visibility === 'hidden').map((e) => e.textContent));
await page.keyboard.press('Escape'); await page.waitForTimeout(200);
await page.keyboard.press(`${MOD}+k`); await page.waitForSelector('.pk-row'); await page.waitForTimeout(300);
await page.click('.pk-row:has(.pk-nm:text-is("Dropbox"))'); await page.waitForTimeout(40);
await page.keyboard.press('Backspace'); await settle();
want((await hiddenBits()).length === 0 && JSON.stringify(await trail()) === '["Files"]', `reversing mid-fade leaves every name showing (${await hiddenBits()})`);
await page.click('.pk-row:has(.pk-nm:text-is("Dropbox"))'); await settle();
await page.keyboard.press('ArrowDown'); // Aff -> Neg
await page.keyboard.press('Enter'); await page.waitForTimeout(30); await page.keyboard.press('Enter'); await settle();
want(JSON.stringify(await trail()) === '["Files","Dropbox","Neg"]', `double Enter on Neg opens Neg, not a sibling (${await trail()})`);
await page.keyboard.press('Backspace'); await page.waitForTimeout(40); await page.keyboard.press('Escape'); await page.waitForTimeout(300);
await page.keyboard.press(`${MOD}+k`); await page.waitForSelector('.pk-row'); await page.waitForTimeout(600);
want(await page.$eval('.pk-row[data-on] .pk-nm', (e) => e.textContent) === 'Untitled' && await page.$$eval('.pk-fly', (e) => e.length) === 0, 'closing mid-move leaves nothing for the next Cmd-K');
for (const name of ['Dropbox', 'Neg', 'DAs']) { await page.click(`.pk-row:has(.pk-nm:text-is("${name}"))`, { timeout: 2000 }).catch(() => {}); await page.waitForTimeout(160); }
await page.keyboard.press('Backspace'); await page.waitForTimeout(60); await page.keyboard.press('Backspace');
await settle();
want((await hiddenBits()).length === 0, `rapid clicks and Backspaces leave every crumb and name showing (${await hiddenBits()})`);
want(await page.$$eval('.pk-fly', (e) => e.length) === 0, 'no gliding copies left behind');
want(!errors.length, `no page errors ${errors.join(' | ')}`);
fs.writeFileSync(path.join(out, 'results.txt'), results.join('\n') + '\n');
console.log(results.join('\n'));
await browser.close();
process.exit(results.some((r) => r.startsWith('FAIL')) ? 1 : 0);
