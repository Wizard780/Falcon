// The outline while headings change above the lit row: rows are keyed by heading, so a heading typed in or deleted
// above leaves exactly one lit row, the right one, and a multi-selection and the row names stay right.
import { openFalcon, SEED } from '../lib/falcon.mjs';

const f = await openFalcon('outline-edit-above');
const { page, want } = f;
await f.open(SEED);
await page.click('[aria-label="Show down to tags"]');
await page.waitForTimeout(300);
const names = () => page.$$eval('.sb-row.ol', (r) => r.map((x) => x.querySelector('.nm').textContent.trim()));
const lit = () => page.$$eval('.sb-row.ol[data-on]', (r) => r.map((x) => x.querySelector('.nm').textContent.trim()));
await page.click('.sb-row.ol:has-text("Warming is real")');
await page.waitForTimeout(700);
want(JSON.stringify(await lit()) === '["Warming is real"]', `lit before: ${JSON.stringify(await lit())}`);

// type a new tag at the end of "Growth is slowing"'s card (above the lit row), then come back to the lit heading
await f.select('next year.');
await page.keyboard.press('End');
await page.keyboard.press('Enter');
await page.keyboard.type('Inserted above');
await page.keyboard.press('F7');
await page.waitForTimeout(900);
const after = await names();
want(after.includes('Inserted above') && after.indexOf('Inserted above') < after.indexOf('Warming is real'), `the new tag shows above: ${JSON.stringify(after)}`);
await page.click('.sb-row.ol:has-text("Warming is real")');
await page.waitForTimeout(700);
want(JSON.stringify(await lit()) === '["Warming is real"]', `one lit row, the right one, after an insert above: ${JSON.stringify(await lit())}`);
await f.shot('inserted-above');

// shift-click selects a range of rows by their headings
await page.click('.sb-row.ol:has-text("Growth is slowing")');
await page.click('.sb-row.ol:has-text("Warming is real")', { modifiers: ['Shift'] });
await page.waitForTimeout(300);
const sel = await page.$$eval('.sb-row.ol[aria-selected="true"]', (r) => r.map((x) => x.querySelector('.nm').textContent.trim()));
want(sel.includes('Inserted above') && sel.includes('Growth is slowing') && sel.includes('Warming is real'), `a range selection after the insert covers the right rows: ${JSON.stringify(sel)}`);
await page.keyboard.press('Escape');

// delete the inserted heading again
await f.select('Inserted above');
await page.keyboard.press('Backspace');
await page.keyboard.press('Backspace');
await page.waitForTimeout(900);
const gone = await names();
want(!gone.includes('Inserted above') && gone.includes('Warming is real'), `the deleted tag leaves the outline: ${JSON.stringify(gone)}`);
await page.click('.sb-row.ol:has-text("Warming is real")');
await page.waitForTimeout(700);
want(JSON.stringify(await lit()) === '["Warming is real"]', `one lit row, the right one, after a delete above: ${JSON.stringify(await lit())}`);
want((await page.$$('.sb-row.ol[data-on]')).length === 1, 'never two lit rows');
await f.shot('deleted-above');
await f.done();
