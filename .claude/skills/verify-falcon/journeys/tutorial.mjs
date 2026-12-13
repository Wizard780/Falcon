// The first-run tutorial: a fresh profile starts it by itself, each step's glow ring sits on its target, each
// hands-on step moves on from the real key, Done, Skip and Esc end it and put back what was showing, the seen
// flag stops a second start, and Replay from Settings or the command center leaves an open document exactly as
// it was (content, unsaved dot, undo). The sample stays out of recents and crash recovery.
// Saves one screenshot per step (dark, 1440x900) and a video of the whole tour; SHOTS=<dir> copies them there.
//
// Tests and the drive scripts never see the tour start by itself: it doesn't when navigator.webdriver is set
// (any Playwright browser or Electron). This journey turns that off to be a person on a fresh profile.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const URL = process.env.FALCON_URL;
const out = path.join(process.env.FALCON_EVIDENCE, 'tutorial');
const SEED = path.join(process.env.FALCON_SKILL ?? '', 'fixtures/seed.docx');
const SHOTS = process.env.SHOTS;
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
fs.mkdirSync(out, { recursive: true });
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const results = [];
const want = (ok, what) => { results.push(`${ok ? 'ok  ' : 'FAIL'} ${what}`); return ok; };
const errors = [];
const browser = await chromium.launch();
const human = () => Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false });
async function context(opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...opts });
  await ctx.addInitScript(human);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  return { ctx, page };
}
const title = (page) => page.evaluate(() => document.querySelector('.tour-card h2')?.textContent ?? null);
const touring = (page) => page.evaluate(() => !!document.querySelector('.tour'));
const waitTitle = (page, t, timeout = 4000) => page.waitForFunction((t) => document.querySelector('.tour-card h2')?.textContent === t, t, { timeout }).then(() => true, () => false);
const shot = async (page, name) => {
  await page.screenshot({ path: path.join(out, `${name}.png`) });
  if (SHOTS) fs.copyFileSync(path.join(out, `${name}.png`), path.join(SHOTS, `${name}.png`));
};
const depthNow = (page) => page.evaluate(() => document.querySelector('.olp .lv [data-on]')?.textContent ?? localStorage.getItem('falcon.depth'));
const docNames = (page) => page.evaluate(() => [...document.querySelectorAll('.doc-row .doc-nm')].map((b) => b.getAttribute('aria-label')));
const stored = (page) => page.evaluate(() => ({ autosave: localStorage.getItem('falcon.autosave.v2') ?? '', recents: localStorage.getItem('falcon.recents.v1') ?? '', seen: localStorage.getItem('falcon.tourSeen') }));

// Where each step's ring must sit (the target's box, as the page draws it), and the key a hands-on step takes.
const P = (n) => () => document.querySelector(`.ProseMirror > :nth-child(${n})`);
const TARGETS = {
  'Home': ['.fstrip .sb-logo'],
  'Your open files': ['.fstrip .fs-docs'],
  'Make a tag': [{ p: 'Rural broadband' }, '[data-tour="tag"]'],
  'Mark the cite': [{ p: 'Rivera 24' }, '[data-tour="cite"]'],
  'Underline': [{ p: 'Counties that gained' }, '[data-tour="underline"]'],
  'Emphasis': [{ p: 'Counties that gained' }, '[data-tour="emphasis"]'],
  'Highlight': [{ p: 'Counties that gained' }, '[data-tour="highlight"]'],
  'Shrink': [{ p: 'Counties that gained' }, '[data-tour="shrink"]'],
  'Colors': ['.toolbar [data-pop="highlight"]'],
  'The Card menu': ['.toolbar [data-pop="card"]'],
  'The Doc menu': ['.toolbar [data-pop="doc"]'],
  'Headings': ['[data-tour="styles"]'],
  'The outline': ['.olp.shown'],
  'Search the outline': ['.olp.shown [aria-label="Search the outline"]'],
  'Read mode': ['.tools [aria-label="Read mode"]'],
  'The status bar': ['footer.status'],
  'Save a copy': ['.tools [aria-label="Save As…"]'],
  'The timer': ['.timer.clock'],
  'Speech and timers': ['.st .st-body section'],
  'Your folders': ['.st .st-body section'],
  'Templates': ['.st .st-body section'],
  'Quick cards': ['.st .st-body section'],
  'Keybindings': ['.st .st-body section'],
  'Bring your settings': [{ sec: 'Transfer' }],
  'Sharing': ['.fstrip .share-b'],
  'The command center': ['.cc'],
  'Search': ['.tools [aria-label="Find"]'],
  'Send to speech': ['.tools [aria-label="Speech doc"]'],
  'Settings': ['.fstrip [aria-label="Settings"]'],
};
// the Settings page each settings step opens, as its header names it
const PAGES = { 'Speech and timers': 'Speech and timers', 'Your folders': 'File search', 'Templates': 'Templates', 'Quick cards': 'Quick cards', 'Keybindings': 'Keybindings', 'Bring your settings': 'General' };
const KEYS = { 'Make a tag': 'F7', 'Mark the cite': 'F8', 'Underline': 'F9', 'Emphasis': 'F10', 'Highlight': 'F11', 'Shrink': `${MOD}+8`, 'The command center': `${MOD}+Shift+Space` };
const NAMES = ['welcome', 'home', 'files', 'tag', 'cite', 'underline', 'emphasis', 'highlight', 'shrink', 'colors', 'card-menu', 'doc-menu', 'headings', 'outline', 'outline-search', 'read-mode', 'status-bar', 'search', 'command-center', 'send', 'save-as', 'timer', 'speech-settings', 'folders', 'templates', 'quick-cards', 'keybindings', 'transfer', 'sharing', 'settings'];
const STEP_COUNT = NAMES.length;
/** Ring boxes against the targets' boxes, and the card inside the window and off the rings. A button's ring is padded 6 px
 * (kept 4 px inside the window). A paragraph's ring, with its edge as drawn, must stay off the paragraphs before and after it
 * and still cover its own text (2 px of the line's leading aside). */
const geometry = (page, sels) => page.evaluate((sels) => {
  const vw = innerWidth, vh = innerHeight;
  const para = (t) => [...document.querySelectorAll('.ProseMirror:not(.hm-doc) > *')].find((e) => e.textContent.startsWith(t));
  const sec = (t) => [...document.querySelectorAll('.st .st-body section')].find((e) => e.querySelector('h3')?.textContent === t);
  const els = sels.map((s) => (typeof s === 'object' ? (s.p ? para(s.p) : sec(s.sec)) : document.querySelector(s)));
  const want = els.map((e) => e?.getBoundingClientRect())
    .map((r) => r && { left: Math.max(4, r.left - 6), top: Math.max(4, r.top - 6), right: Math.min(vw - 4, r.right + 6), bottom: Math.min(vh - 4, r.bottom + 6) });
  const rings = [...document.querySelectorAll('.tour-ring')].map((e) => e.getBoundingClientRect());
  const lines = [];
  sels.forEach((s, i) => {
    if (typeof s !== 'object' || !s.p || !els[i] || !rings[i]) return;
    const p = els[i].getBoundingClientRect(), r = rings[i], w = parseFloat(getComputedStyle(document.querySelectorAll('.tour-ring')[i]).boxShadow.match(/0px 0px 0px ([\d.]+)px/)?.[1] ?? '2');
    const edge = { left: r.left - w, top: r.top - w, right: r.right + w, bottom: r.bottom + w }; // the edge as drawn, outside the box
    const near = [els[i].previousElementSibling, els[i].nextElementSibling].filter(Boolean).map((e) => e.getBoundingClientRect());
    lines.push({ clear: !near.some((n) => edge.left < n.right && n.left < edge.right && edge.top < n.bottom && n.top < edge.bottom), covers: r.top <= p.top + 2 && r.bottom >= p.bottom - 2 && r.left <= p.left && r.right >= p.right, neighbours: near.length });
    want[i] = { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; // checked above instead of against the 6 px pad
  });
  const card = document.querySelector('.tour-card').getBoundingClientRect();
  const off = (a, b) => Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.right - b.right), Math.abs(a.bottom - b.bottom));
  const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  return {
    found: want.every(Boolean), count: rings.length === want.length,
    worst: want.every(Boolean) && rings.length === want.length ? Math.max(...want.map((w, i) => off(w, rings[i]))) : 999,
    inside: card.left >= 0 && card.top >= 0 && card.right <= vw && card.bottom <= vh,
    clear: !rings.some((r) => hit(r, card)),
    lines,
    // the gap between the card and the nearest ring
    gap: Math.min(...rings.map((r) => Math.hypot(Math.max(0, r.left - card.right, card.left - r.right), Math.max(0, r.top - card.bottom, card.top - r.bottom)))),
  };
}, sels);

// ---------- 1. a fresh profile: the tour starts by itself, and every step works ----------
const video = path.join(out, 'video');
let { ctx, page } = await context({ recordVideo: { dir: video, size: { width: 1440, height: 900 } } });
await page.goto(URL);
want(await page.waitForSelector('.tour-card', { timeout: 8000 }).then(() => true, () => false), 'a fresh profile starts the tour by itself (after the falcon lands)');
const depth0 = await depthNow(page);
want(await title(page) === 'Welcome to Falcon', 'it starts on the welcome step');
want((await docNames(page)).includes('Tutorial'), 'it opened its sample document in the rail');
want(!(await page.evaluate(() => document.querySelector('.home')?.classList.contains('open'))), 'Home is out of the way while the tour runs');
want((await stored(page)).seen === 'on', 'the seen flag is stored as soon as it starts');
const sample0 = await page.evaluate(() => window.__falconMarkMap());
want(sample0.startsWith('pocket: Welcome to Falcon\n') && sample0.includes('\nblock: Practice card\nnormal: Rural broadband raises small business growth\nnormal: Rivera 24 (Dana Rivera, fellow at the Center for Regional Economics, "Connected Counties," Journal of Rural Policy, March 2024)\nnormal: Counties that gained fast internet between 2015 and 2022 saw new business filings rise faster than similar counties that did not. The effect was largest for firms with fewer than ten employees, which used the connection to reach customers outside their region. These gains held after controlling for population, income and existing industry.\nhat: '),
  'the sample is the Falcon guide, with the practice card unformatted under its block (tag line, cite line, body)');
for (const h of ['hat: Build a speech', 'hat: Find your evidence', 'hat: Work with your team', 'tag: Each card starts with a tag', 'analytic: ', 'undertag: ']) want(sample0.includes(h), `the guide has "${h.trim()}"`);
// a click outside the ring is held back: Settings doesn't open behind the welcome card
await page.mouse.click(20, 880);
await page.keyboard.press(`${MOD}+s`).catch(() => {});
want(!(await page.evaluate(() => !!document.querySelector('.st-back:not(.st-out)'))) && await title(page) === 'Welcome to Falcon', 'a click on the dim and a stray Mod-S do nothing');

let n = 0;
for (;;) {
  const t = await title(page);
  if (!t) break;
  n++;
  const name = `${String(n).padStart(2, '0')}-${NAMES[n - 1] ?? 'step'}`;
  await page.waitForTimeout(450); // the ring glides from the last step
  if (TARGETS[t] && t !== 'The command center') {
    const g = await geometry(page, TARGETS[t]);
    want(g.found && g.count && g.worst <= 2, `${t}: the ring sits on its target (worst edge ${g.worst.toFixed?.(1) ?? g.worst} px)`);
    want(g.inside && g.clear && g.gap <= 100, `${t}: the card is inside the window, off the ring and beside it (${Math.round(g.gap)} px away)`);
    for (const l of g.lines) want(l.clear && l.covers && l.neighbours >= 1, `${t}: the ring around the paragraph stays off the paragraphs before and after it, and covers its own (${l.neighbours} neighbours)`);
  }
  if (PAGES[t]) {
    const page_ = await page.evaluate(() => document.querySelector('.st .st-crumb b')?.textContent);
    want(page_ === PAGES[t], `${t}: Settings is open at ${page_}`);
  }
  if (t === 'Bring your settings') {
    const seen = await page.evaluate(() => { const s = [...document.querySelectorAll('.st .st-body section')].find((e) => e.querySelector('h3')?.textContent === 'Transfer'), b = document.querySelector('.st .st-body'); if (!s || !b) return false; const r = s.getBoundingClientRect(), v = b.getBoundingClientRect(); return r.top >= v.top - 1 && r.bottom <= v.bottom + 1; });
    want(seen, 'Bring your settings: Settings scrolled the Transfer section into view');
  }
  if (t === 'Sharing' || t === 'Settings') want(!(await page.evaluate(() => !!document.querySelector('.st-back:not(.st-out)'))), `${t}: the settings steps closed Settings behind them`);
  if (['Home', 'Your open files', 'The Card menu', 'Send to speech', 'Settings'].includes(t)) {
    // a look step: a click on its target is held back (Home doesn't open, the menu doesn't drop, the mic doesn't take the sample)
    const sel = TARGETS[t][0];
    const before = await page.evaluate(() => ({ home: document.querySelector('.home')?.classList.contains('open') ?? false, pop: !!document.querySelector('.pop'), speech: !!document.querySelector('.doc-row i.spk'), st: !!document.querySelector('.st-back:not(.st-out)') }));
    const b = await page.locator(sel).first().boundingBox();
    if (b) await page.mouse.click(b.x + Math.min(b.width / 2, 20), b.y + Math.min(b.height / 2, 14));
    await page.waitForTimeout(200);
    const after = await page.evaluate(() => ({ home: document.querySelector('.home')?.classList.contains('open') ?? false, pop: !!document.querySelector('.pop'), speech: !!document.querySelector('.doc-row i.spk'), st: !!document.querySelector('.st-back:not(.st-out)') }));
    want(JSON.stringify(before) === JSON.stringify(after) && await title(page) === t, `${t}: a click on the target does nothing while the step shows`);
  }
  if (t === 'Read mode') {
    const b = await page.locator('.tools [aria-label="Read mode"]').boundingBox();
    await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    await page.waitForTimeout(200);
    want(!(await page.evaluate(() => !!document.querySelector('.f-read'))) && await title(page) === 'Read mode', 'Read mode: the step shows the button, and a click on it does nothing');
  }
  if (t === 'The outline') {
    const rows = await page.evaluate(() => [...document.querySelectorAll('.olp .sb-row.ol')].map((r) => r.className.match(/\bl(\d)\b/)?.[1] + ':' + r.textContent.trim()));
    want(rows.some((r) => r.startsWith('1:') && r.includes('Welcome to Falcon')) && rows.some((r) => r.startsWith('3:') && r.includes('Practice card')), `The outline: it lists the guide's headings, the practice block among them (${rows.length} rows)`);
    want(rows.some((r) => r.startsWith('4:') && r.includes('Rural broadband')) && await depthNow(page) === '4', 'The outline: the depth is 4, so the tag made in step 4 shows under the block');
  }
  await shot(page, name);
  if (KEYS[t]) {
    const before = await page.evaluate(() => window.__falconMarkMap());
    await page.keyboard.press(KEYS[t]);
    if (t === 'The command center') {
      want(await page.waitForSelector('.cc', { timeout: 2000 }).then(() => true, () => false), 'the command center key opens it during its step');
      await page.waitForTimeout(260); // its own opening animation
      const g = await geometry(page, TARGETS[t]);
      want(g.found && g.count && g.worst <= 2 && g.inside, `The command center: the ring moves onto it once it opens (worst edge ${g.worst} px)`);
      await shot(page, name);
    }
    const moved = await page.waitForFunction((t) => document.querySelector('.tour-card h2')?.textContent !== t, t, { timeout: 3000 }).then(() => true, () => false);
    want(moved, `${t}: ${KEYS[t]} moves the tour on by itself`);
    const after = await page.evaluate(() => window.__falconMarkMap());
    if (t !== 'The command center') want(after !== before, `${t}: ${KEYS[t]} formatted the sample`);
    else want(!(await page.evaluate(() => !!document.querySelector('.cc'))), 'leaving the step closed the command center');
    continue;
  }
  await page.click('.tour-next');
}
want(n === STEP_COUNT, `the tour showed all ${STEP_COUNT} steps (${n})`);
want(await depthNow(page) === depth0, `the outline depth after the tour is the one before it (${depth0})`);
const sampleEnd = await page.evaluate(() => window.__falconMarkMap?.());
want(!(await touring(page)), 'Done ends the tour');
want(!(await docNames(page)).includes('Tutorial'), 'the sample document is closed, with no question asked');
want(!(await page.evaluate(() => !!document.querySelector('.cf-back, [role="alertdialog"]'))), 'no "save changes?" prompt');
want(await page.evaluate(() => document.querySelector('.home')?.classList.contains('open')), 'Home is back, as it was before the tour');
await page.waitForTimeout(1500); // the crash-recovery copy is written when the page is idle
let s = await stored(page);
want(!s.autosave.includes('Rivera') && !s.recents.includes('Tutorial') && !s.recents.includes('Rivera'), 'the sample is in neither crash recovery nor recents');
want(!sampleEnd.includes('Rivera'), 'the editor holds the doc it had before, not the sample');
await ctx.close(); // writes the video
const webm = fs.readdirSync(video).find((f) => f.endsWith('.webm'));
if (webm) { fs.renameSync(path.join(video, webm), path.join(out, 'tour.webm')); if (SHOTS) fs.copyFileSync(path.join(out, 'tour.webm'), path.join(SHOTS, 'tour.webm')); }
want(!!webm, 'the whole tour was recorded');

// ---------- 2. the seen flag: the next launch doesn't start it ----------
({ ctx, page } = await context());
await page.goto(URL);
want(await page.waitForSelector('.tour-card', { timeout: 8000 }).then(() => true, () => false), 'a second fresh profile starts it too');
await page.keyboard.press('Escape');
want(!(await touring(page)), 'Esc on the first step ends it');
await page.reload();
await page.waitForSelector('.ProseMirror', { state: 'attached' });
await page.waitForTimeout(4000); // past the falcon's flight, when a first run would start
want(!(await touring(page)), 'with the seen flag stored, a reload doesn\'t start it');
await ctx.close();
// a profile that already has Falcon's things (an update from before the tutorial) without the seen flag doesn't start it either
({ ctx, page } = await context());
await page.goto(URL);
await page.evaluate(() => { localStorage.clear(); localStorage.setItem('falcon.recents.v1', '[]'); localStorage.setItem('falcon.outline', 'on'); });
await page.reload();
await page.waitForSelector('.ProseMirror', { state: 'attached' });
await page.waitForTimeout(4000);
want(!(await touring(page)) && (await stored(page)).seen === null, 'an existing profile (Falcon state but no seen flag) doesn\'t start it');

// ---------- 3. Replay with a real document open: it comes back exactly as it was ----------
await page.keyboard.press('Escape'); // Home
const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('.tools [aria-label="Open…"]')]);
await fc.setFiles(SEED);
await page.waitForFunction(() => [...document.querySelectorAll('.doc-row .doc-nm')].some((b) => b.getAttribute('aria-label') === 'seed'));
await page.waitForTimeout(300);
await page.evaluate(() => { const v = window.__falconView; const S = v.state.selection.constructor; v.dispatch(v.state.tr.setSelection(S.atEnd(v.state.doc))); v.focus(); });
await page.keyboard.type(' edited');
await page.waitForTimeout(300);
const real = { map: await page.evaluate(() => window.__falconMarkMap()), dirty: await page.evaluate(() => !!document.querySelector('.doc-row .doc-nm[aria-label="seed"] i[aria-label="unsaved"]')) };
want(real.map.includes('edited') && real.dirty, 'the seed is open, edited and unsaved');
const replayCheck = async (how) => {
  await page.waitForTimeout(600);
  const map = await page.evaluate(() => window.__falconMarkMap());
  const dirty = await page.evaluate(() => !!document.querySelector('.doc-row .doc-nm[aria-label="seed"] i[aria-label="unsaved"]'));
  const on = await page.evaluate(() => document.querySelector('.doc-row[data-on] .doc-nm')?.getAttribute('aria-label'));
  want(on === 'seed' && map === real.map && dirty, `${how}: the seed is in front again, same content, still unsaved`);
  want(!(await docNames(page)).includes('Tutorial'), `${how}: the sample is gone from the rail`);
};
// from Settings > General
await page.click('.fstrip [aria-label="Settings"]');
await page.waitForSelector('.st-back');
await page.click('.st-row:has-text("Replay tutorial") button');
want(await waitTitle(page, 'Welcome to Falcon') && !(await page.evaluate(() => !!document.querySelector('.st-back:not(.st-out)'))), 'Replay in Settings closes Settings and starts on step one');
for (let k = 0; k < 3; k++) await page.click('.tour-next');
want(await title(page) === 'Make a tag', 'Next walks to the tag step');
await page.keyboard.press('F7');
await waitTitle(page, 'Mark the cite');
await page.keyboard.press('Escape');
want(!(await touring(page)), 'Esc ends it partway');
await replayCheck('Replay from Settings, then Esc');
// from the command center, then Skip
await page.keyboard.press(`${MOD}+Shift+Space`);
await page.waitForSelector('.cc');
await page.keyboard.type('Replay tutorial');
await page.waitForTimeout(200);
await page.keyboard.press('Enter');
want(await waitTitle(page, 'Welcome to Falcon'), 'the command center\'s Replay tutorial starts it');
await page.click('.tour-next');
await page.click('.tour-skip');
want(!(await touring(page)), 'Skip ends it');
await replayCheck('Replay from the command center, then Skip');
// your own depth (2 here) comes back when you skip during the outline step
await page.click('[aria-label="Show down to hats"]');
await page.keyboard.press(`${MOD}+Shift+Space`);
await page.waitForSelector('.cc');
await page.keyboard.type('Replay tutorial');
await page.waitForTimeout(200);
await page.keyboard.press('Enter');
await waitTitle(page, 'Welcome to Falcon');
for (let k = 0; k < NAMES.indexOf('outline'); k++) { await page.click('.tour-next'); await page.waitForTimeout(80); }
want(await waitTitle(page, 'The outline') && await depthNow(page) === '4', 'Next walks to the outline step, which shows down to tags');
await page.click('.tour-skip');
await page.waitForTimeout(300);
want(!(await touring(page)) && await depthNow(page) === '2' && await page.evaluate(() => localStorage.getItem('falcon.depth')) === '2', 'Skip on the outline step puts the depth back to 2, stored too');
await replayCheck('Replay, then Skip on the outline step');
// undo still has the edit made before the tours
await page.keyboard.press(`${MOD}+z`);
await page.waitForTimeout(200);
want(!(await page.evaluate(() => window.__falconMarkMap())).includes('edited'), 'Mod-Z in the seed still undoes the edit from before the tours');
await page.waitForTimeout(1500);
s = await stored(page);
want(s.autosave.includes('seed') && !s.autosave.includes('Rivera') && !s.recents.includes('Tutorial'), 'crash recovery has the seed and not the sample; recents have no sample');
await ctx.close();

// ---------- 4. the light theme (Replay, since a stored theme isn't a fresh profile) ----------
({ ctx, page } = await context());
await page.goto(URL);
await page.evaluate(() => { localStorage.clear(); localStorage.setItem('falcon.theme', 'light'); localStorage.setItem('falcon.tourSeen', 'on'); });
await page.reload();
await page.waitForSelector('.ProseMirror', { state: 'attached' });
await page.keyboard.press('Escape');
await page.keyboard.press(`${MOD}+Shift+Space`);
await page.waitForSelector('.cc');
await page.keyboard.type('Replay tutorial');
await page.waitForTimeout(200);
await page.keyboard.press('Enter');
await waitTitle(page, 'Welcome to Falcon');
for (let k = 0; k < 3; k++) { await page.click('.tour-next'); await page.waitForTimeout(450); }
await shot(page, 'light-04');
await page.keyboard.press('F7'); await waitTitle(page, 'Mark the cite');
await page.keyboard.press('F8'); await waitTitle(page, 'Underline');
await page.keyboard.press('F9'); await waitTitle(page, 'Emphasis');
await page.keyboard.press('F10'); await waitTitle(page, 'Highlight');
await page.keyboard.press('F11'); await waitTitle(page, 'Shrink');
await page.keyboard.press(`${MOD}+8`); await waitTitle(page, 'Colors');
await page.waitForTimeout(450);
await shot(page, 'light-colors');
for (let k = NAMES.indexOf('colors'); k < NAMES.indexOf('command-center'); k++) { await page.click('.tour-next'); await page.waitForTimeout(450); }
await waitTitle(page, 'The command center');
await page.waitForTimeout(450);
await page.keyboard.press(`${MOD}+Shift+Space`);
await page.waitForSelector('.cc');
await page.waitForTimeout(260);
await shot(page, 'light-command-center');
want(await page.evaluate(() => document.documentElement.dataset.theme === 'light' || getComputedStyle(document.body).backgroundColor !== 'rgb(15, 15, 16)'), 'the light run is in the light theme');
await ctx.close();

// ---------- 5. the guide on its own: Settings > General > Falcon guide opens it as a file that stays ----------
({ ctx, page } = await context());
await page.goto(URL);
await page.evaluate(() => { localStorage.clear(); localStorage.setItem('falcon.tourSeen', 'on'); });
await page.reload();
await page.waitForSelector('.ProseMirror', { state: 'attached' });
await page.keyboard.press('Escape');
await page.click('.fstrip [aria-label="Settings"]');
await page.waitForSelector('.st-back');
await page.click('.st-row:has-text("Falcon guide") button');
want(await page.waitForFunction(() => [...document.querySelectorAll('.doc-row .doc-nm')].some((b) => b.getAttribute('aria-label') === 'Falcon guide'), null, { timeout: 4000 }).then(() => true, () => false), 'Falcon guide in Settings opens the guide in the rail');
await page.waitForTimeout(300);
const g = await page.evaluate(() => window.__falconMarkMap());
want(!(await page.evaluate(() => !!document.querySelector('.st-back:not(.st-out)'))) && !(await touring(page)), 'Settings closed, and no tour started');
want(g.startsWith('pocket: Welcome to Falcon\n') && g.includes('hat: Moving around') && g.includes('hat: Cutting from articles and PDFs'), 'the open file is the whole guide');
await shot(page, 'guide-open');
// the command center finds it too
await page.keyboard.press(`${MOD}+Shift+Space`);
await page.waitForSelector('.cc');
await page.keyboard.type('Open Falcon guide');
await page.waitForTimeout(250);
await page.keyboard.press('Enter');
want(await page.waitForFunction(() => [...document.querySelectorAll('.doc-row .doc-nm')].filter((b) => b.getAttribute('aria-label') === 'Falcon guide').length === 2, null, { timeout: 4000 }).then(() => true, () => false), 'Open Falcon guide in the command center opens another copy');
await ctx.close();

if (errors.length) results.push(`FAIL page errors: ${errors.join(' | ')}`);
const text = results.join('\n');
fs.writeFileSync(path.join(out, 'results.txt'), text + '\n');
console.log(text + `\nevidence: ${out}`);
await browser.close();
if (results.some((r) => r.startsWith('FAIL'))) process.exitCode = 1;
