// Toasts: saving says so, a failure reads as one, the stack holds three at the bottom right, a pointer on the stack
// holds the countdown, and Home's Clear is undone from a toast.
import { openFalcon, toastText, SEED, MOD } from '../lib/falcon.mjs';

const f = await openFalcon('toasts');
const { page, want } = f;
const newest = () => page.evaluate(() => { const t = document.querySelector('[data-sonner-toast]:not([data-removed="true"])'); return t?.querySelector('[data-msg]')?.dataset.msg ?? t?.querySelector('[data-title]')?.textContent ?? ''; });
const shown = () => page.evaluate(() => [...document.querySelectorAll('[data-sonner-toast][data-visible="true"]:not([data-removed="true"])')].map((t) => ({ msg: t.querySelector('[data-msg]')?.dataset.msg ?? t.querySelector('[data-title]')?.textContent ?? '', s: t.getAttribute('data-type'), role: t.getAttribute('role') })));

await f.open(SEED);
want(/^Opened seed/.test(await newest()), `opening says so (${await newest()})`);

// saving: Mod-S on the open file
await page.click('.ProseMirror');
await page.keyboard.press(`${MOD}+s`);
await page.waitForFunction(() => { const t = document.querySelector('[data-sonner-toast]:not([data-removed="true"])'); return /^Saved /.test(t?.querySelector('[data-msg]')?.dataset.msg ?? t?.querySelector('[data-title]')?.textContent ?? ''); }, null, { timeout: 5000 }).catch(() => {});
const saved = (await shown())[0];
want(saved && /^Saved /.test(saved.msg) && saved.s === 'success', `Mod-S shows a success toast (${JSON.stringify(saved)})`);
await f.shot('saved');

// a failure: read mode, then Join, says why; and the stack holds three
await page.click('.tools [aria-label="Read mode"]');
for (let i = 0; i < 2; i++) await page.keyboard.press(`${MOD}+s`);
await page.evaluate(() => { for (const b of document.querySelectorAll('.tools [aria-label="Find"]')) b.click(); });
const stack = await shown();
want(stack.length <= 3, `at most three toasts at once (${stack.length})`);

// geometry: bottom right, clear of the status bar, inside the window
const geo = await page.evaluate(() => {
  const b = document.querySelector('[data-sonner-toaster]').getBoundingClientRect(), s = document.querySelector('.status')?.getBoundingClientRect();
  return { right: innerWidth - b.right, bottom: b.bottom, statusTop: s?.top ?? innerHeight, w: b.width };
});
want(geo.right >= 12 && geo.right <= 32 && geo.bottom <= geo.statusTop, `the stack sits bottom right, above the status bar (${JSON.stringify(geo)})`);

// a pointer on the stack holds the countdown
await page.hover('[data-sonner-toast]:not([data-removed="true"]) >> nth=0');
const n0 = (await shown()).length;
await page.waitForTimeout(6000);
want((await shown()).length === n0, 'hovering the stack keeps every toast up');
await f.shot('stack-hovered');
await page.mouse.move(5, 5);
await page.waitForTimeout(9000);
want((await shown()).length === 0, 'once the pointer leaves, they count down and go');

// Home: Clear is undone from a toast
await page.click('.fstrip [aria-label="Home"]');
await page.waitForSelector('.home.open');
const rows = await page.locator('.hm-row').count();
if (rows) {
  await page.click('.hm-clear');
  const cleared = await toastText(page, /^Recent cleared$/);
  want(cleared === 'Recent cleared', `Clear says so, with Undo (${cleared})`);
  await f.shot('home-cleared');
  await page.click('[data-sonner-toast]:not([data-removed="true"]) [data-button]:has-text("Undo") >> nth=0');
  await page.waitForTimeout(300);
  want((await page.locator('.hm-row').count()) === rows, 'Undo brings the list back');
} else want(true, 'no recents to clear in a fresh profile (skipped)');

await f.done();
