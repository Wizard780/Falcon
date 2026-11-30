// The toolbar's Shrink only shrinks card text nobody reads (not underlined, emphasized or highlighted, and never
// the cite line), while A up / A down move everything selected a point from its own size, whatever its format.
import { openFalcon, SEED, MOD } from '../lib/falcon.mjs';

const f = await openFalcon('shrink-and-size');
const { page, want } = f;
await f.open(SEED);
const btn = (t) => page.locator(`button.b:has-text("${t}")`).first();

await f.select('Global');
await page.evaluate(() => { const v = window.__falconView; v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.near(v.state.selection.$from))); });
await btn('Shrink').click();
let m = (await f.markMap()).split('\n');
want(m.includes('normal: [Global ]{size:8pt}[growth will fall to ]{underline}[two percent]{highlight:yellow+underline}[ next year.]{size:8pt}'), `Shrink: only the unread words: ${m[5]}`);
want(m.includes('normal: [Smith 24]{cite}') && m.includes('tag: Growth is slowing'), 'Shrink: cite and tag untouched');
await f.shot('shrink');

// select everything and step down: each run goes one point down from its own size
await page.keyboard.press(`${MOD}+a`);
const down = page.locator('button.b.sz').nth(1), up = page.locator('button.b.sz').nth(0);
await down.click();
m = (await f.markMap()).split('\n');
want(m.includes('tag: [Growth is slowing]{size:12pt}') && m.includes('normal: [Smith 24]{cite+size:12pt}'), `A down: tag and cite 13 -> 12: ${m[3]} / ${m[4]}`);
want(m.includes('normal: [Global ]{size:7pt}[growth will fall to ]{size:10pt+underline}[two percent]{highlight:yellow+size:10pt+underline}[ next year.]{size:7pt}'), `A down: shrunk 8 -> 7, card 11 -> 10: ${m[5]}`);
await up.click(); await up.click();
m = (await f.markMap()).split('\n');
want(m.includes('normal: [Global ]{size:9pt}[growth will fall to ]{size:12pt+underline}[two percent]{highlight:yellow+size:12pt+underline}[ next year.]{size:9pt}'), `A up twice: 9 and 12: ${m[5]}`);
await f.shot('a-up');
await f.done();
