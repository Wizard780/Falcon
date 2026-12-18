// Command center (Mod-Shift-Space): commands, settings with choices, headings and cites in the file,
// typed values, find, Shift-Enter to stay open, undo inside it, Tab to Settings, and .docx files (DOCX rows).
import { openFalcon, SEED, MOD } from '../lib/falcon.mjs';
const f = await openFalcon('command-center');
const p = f.page;
await f.open(SEED);

const openCC = async () => { await p.keyboard.press(`${MOD}+Shift+Space`); await p.waitForSelector('.cc input'); await p.waitForTimeout(250); };
const rows = () => p.$$eval('.cc-row .cc-nm', (r) => r.map((x) => x.textContent));
const cur = () => p.$eval('.cc-row[data-on] .cc-nm', (x) => x.textContent).catch(() => null);
const typeIn = async (t) => { await p.fill('.cc input', t); await p.waitForTimeout(80); };
const caretText = () => p.evaluate(() => window.__falconView.state.selection.$from.parent.textContent);
const open = () => p.$('.cc').then(Boolean);

await openCC();
f.want(await p.evaluate(() => document.activeElement?.closest('.cc') !== null), 'Mod-Shift-Space opens it with focus in the box');
f.want((await p.$eval('.cc-start', (x) => x.textContent)).startsWith('Type to search everything') && await p.locator('.cc-chips button').count() === 7, 'an empty box shows the prompt and the prefix chips (c s h f t q ?)');
f.want(await p.evaluate(() => { const r = document.querySelector('.cc').getBoundingClientRect(); return r.top < innerHeight * 0.2 && Math.abs((r.left + r.right) / 2 - document.querySelector('.f-scroll').getBoundingClientRect().left - document.querySelector('.f-scroll').clientWidth / 2) < 40 && document.querySelector('.cc-bar').getBoundingClientRect().bottom <= document.querySelector('.cc-list').getBoundingClientRect().top + 1; }), 'it sits high over the page, the search box above the results');
await f.shot('empty');
await typeIn('c ');
for (let i = 0; i < 12 && await p.$('.cc-more'); i++) await p.click('.cc-more');
const heads = await p.$$eval('.cc-head', (r) => r.map((x) => x.textContent));
f.want(['Cutting', 'Moving around', 'Doc tools', 'Card tools', 'Appearance', 'Speech and timers'].every((h) => heads.includes(h)), `c browses every command, toggle and cycle: ${heads.join(', ')}`);
await f.shot('browse-commands');

// a command acts on the caret's paragraph
await p.keyboard.press('Escape');
await f.select('Temperatures');
await openCC();
await typeIn('hat');
f.want(await cur() === 'Hat', `"hat" puts Hat first (got ${await cur()})`);
await f.shot('typed-hat');
await p.keyboard.press('Enter');
await p.waitForTimeout(150);
f.want(!(await open()), 'Enter runs and closes');
f.want((await f.markMap()).includes('hat: Temperatures rose again.'), 'Hat turned the line into a hat');
f.want(await p.evaluate(() => document.activeElement?.closest('.ProseMirror') !== null), 'focus is back in the editor');

// Mod-Z inside the command center undoes the document
await openCC();
await p.keyboard.press(`${MOD}+z`);
await p.waitForTimeout(100);
f.want((await f.markMap()).includes('normal: Temperatures rose again.'), 'Mod-Z in the box undid the hat');
f.want(await open(), 'and it stayed open');

// key names find commands
await typeIn('f12');
f.want(await cur() === 'Clear formatting', `"f12" finds Clear formatting (got ${await cur()})`);
await typeIn('cwp');
f.want((await rows()).includes('Condense with pilcrows'), 'initials: "cwp" finds Condense with pilcrows');

// toggles flip in place
await typeIn('bold cites');
const st = () => p.$eval('.cc-row[data-on]', (r) => r.querySelector('.cc-tog')?.getAttribute('aria-label') ?? r.querySelector('.cc-cyc')?.textContent);
f.want(await cur() === 'Toggle Bold cites' && await st() === 'On', `Toggle Bold cites shows On (got ${await cur()})`);
await p.keyboard.press('Shift+Enter');
await p.waitForTimeout(100);
f.want(await open() && await st() === 'Off', 'Shift-Enter flipped it to Off and kept the box open');
f.want(await p.evaluate(() => document.documentElement.classList.contains('cite-plain')), 'cites redraw plain');
await f.shot('toggle-off');

// a choice setting drills into its options, Esc comes back
await typeIn('theme');
f.want(await cur() === 'Cycle Theme', `Cycle Theme is first for "theme" (got ${await cur()})`);
await p.keyboard.press('Tab');
await p.waitForTimeout(80);
f.want((await p.$eval('.cc-chip', (x) => x.textContent)).startsWith('Theme') && (await rows()).includes('Light'), 'Tab lists the theme choices');
await f.shot('theme-choices');
await p.keyboard.press('Escape');
f.want(!(await p.$('.cc-chip')) && await p.$eval('.cc input', (i) => i.value) === 'theme', 'Esc goes back to the search');
await typeIn('hat underline');
await p.keyboard.press('Shift+Enter');
await p.waitForTimeout(80);
f.want(await p.evaluate(() => localStorage.getItem('falcon.hatLine')) === 'single' && await st() === 'Single→Double', 'Enter on a Cycle row steps to the next choice');
await typeIn('light');
f.want((await rows()).includes('Theme: Light'), '"light" lists Theme: Light directly');
await p.click('.cc-row:has-text("Theme: Light")');
await p.waitForTimeout(150);
f.want(await p.evaluate(() => localStorage.getItem('falcon.theme')) === 'light', 'clicking it switched to the Light theme');
await f.shot('light-theme');

// headings, and cards by their cite
await openCC();
await typeIn('h warming');
f.want(await p.$eval('.cc-chip.src', (x) => x.textContent) === 'In this file', 'h narrows to the file');
f.want((await rows()).slice(0, 2).join() === 'Warming Block,Warming is real', `h warming: ${await rows()}`);
await p.keyboard.press('Enter');
await p.waitForTimeout(400);
f.want(await caretText() === 'Warming Block', 'Enter on a heading moves there');
await openCC();
await typeIn('smith');
f.want(await cur() === 'Growth is slowing', `a cite finds its card (got ${await cur()})`);
await f.shot('cite-search');
await p.keyboard.press('Escape');
f.want(!(await open()), 'one Esc closes, like CardMirror');

// typed values
await openCC();
await typeIn('card 2');
f.want(await cur() === 'Go to card 2: Warming is real', `card 2 (got ${await cur()})`);
await typeIn('zoom 150');
await p.keyboard.press('Enter');
await p.waitForTimeout(100);
f.want(await p.$eval('.status .zoom', (x) => x.textContent) === '150%', 'zoom 150 set the zoom');
await openCC();
await typeIn('zoom in');
await p.keyboard.press('Shift+Enter');
await p.keyboard.press('Shift+Enter');
await p.waitForTimeout(300); // zoom glides now
f.want(await p.$eval('.status .zoom', (x) => x.textContent) === '170%' && await open(), 'Shift-Enter twice zooms twice and stays open');
await p.keyboard.press('Escape');

// find takes the typed text
await openCC();
await typeIn('needle');
await p.keyboard.press('ArrowUp'); // wraps to the last row: Replace, with Find above it
await p.keyboard.press('ArrowUp');
f.want(await cur() === 'Find “needle” in this file', `the rows at the end find the text (got ${await cur()})`);
await p.keyboard.press('Enter');
await p.waitForTimeout(200);
f.want(await p.$eval('.findbar input', (i) => i.value) === 'needle' && await p.$eval('.findbar .count', (x) => x.textContent) === '1/1', 'the find bar opened on it');
await p.keyboard.press('Escape');

// Tab opens the row in Settings, searched
await openCC();
await typeIn('smart paste');
await p.keyboard.press('Tab');
await p.waitForTimeout(200);
f.want(!(await open()) && await p.$eval('.st-search input', (i) => i.value) === 'Smart paste', 'Tab opened Settings searched for the row');
await f.shot('tab-settings');
await p.keyboard.press('Escape'); await p.keyboard.press('Escape');
await p.waitForTimeout(100);

// help
await openCC();
await typeIn('?');
f.want((await rows()).some((r) => r.startsWith('card 12')), '? lists what you can type');
await typeIn('search files');
f.want(!(await rows()).includes('Search files'), 'the Search files command is not a row (files are rows here)');
await p.keyboard.press(`${MOD}+Shift+Space`);
await p.waitForTimeout(100);

// files: DOCX rows next to CMD rows; Mod-Enter on one switches to it
await p.keyboard.press(`${MOD}+n`);
await p.waitForTimeout(300);
const tagged = () => p.$$eval('.cc-row', (r) => r.map((x) => `${x.querySelector('.cc-badge')?.textContent ?? ''} ${x.querySelector('.cc-nm')?.textContent}`));
await openCC();
await typeIn('un');
const mixed = (await tagged()).slice(0, 6);
f.want(mixed.includes('DOCX Untitled') && mixed.some((r) => r.startsWith('CMD Un')), `typing lists files and commands together: ${mixed.join(' | ')}`);
await f.shot('files-and-commands');
await typeIn('f ');
const browse = await tagged();
f.want(browse.length >= 2 && browse.every((r) => r.startsWith('DOCX ')) && browse.includes('DOCX seed') && browse.includes('DOCX Untitled'), `f lists the open files: ${browse.join(' | ')}`);
f.want((await p.$$eval('.cc-head', (r) => r.map((x) => x.textContent))).includes('Open'), 'under an Open head');
await f.shot('f-files');
await typeIn('seed');
f.want(await cur() === 'seed' && await p.$eval('.cc-row[data-on] .cc-badge', (b) => b.textContent) === 'DOCX', 'seed is the lit DOCX row');
await p.keyboard.press(`${MOD}+Enter`);
await p.waitForTimeout(300);
f.want(!(await open()) && await p.$eval('.doc-row[data-on] .doc-nm', (e) => e.getAttribute('aria-label')) === 'seed', 'Mod-Enter on a DOCX row switches to that file (Enter asks first, see block-search)');
await openCC();
f.want((await tagged()).includes('DOCX seed'), 'an opened file shows under Recent next time');
await f.shot('recent-file');
await p.keyboard.press(`${MOD}+Shift+Space`);
f.want(!(await open()), 'Mod-Shift-Space toggles it closed');

// arrowing onto a heading peeks at it: the page scrolls it into view under the box, not behind it.
// The seed is one screen tall, so pad its end first (last check, nothing after it reads the document)
await p.evaluate(() => { const v = window.__falconView, s = v.state.schema; v.dispatch(v.state.tr.insert(v.state.doc.content.size, Array.from({ length: 80 }, () => s.nodes.paragraph.create(null, s.text('filler'))))); });
await openCC();
await typeIn('h ');
for (let i = 0; i < 5; i++) await p.keyboard.press('ArrowDown');
await p.waitForTimeout(900);
const peek = await p.evaluate(() => {
  const name = document.querySelector('.cc-row[data-on] .cc-nm')?.textContent;
  const el = [...document.querySelectorAll('.ProseMirror > *')].find((n) => n.textContent === name);
  const box = document.querySelector('.cc').getBoundingClientRect(), r = el?.getBoundingClientRect();
  return { name, under: !!r && r.top >= box.bottom && r.bottom <= innerHeight };
});
f.want(peek.under, `a peeked heading lands under the box, in view (${peek.name})`);
await f.shot('peek');
await p.keyboard.press('Escape');
await f.done();
