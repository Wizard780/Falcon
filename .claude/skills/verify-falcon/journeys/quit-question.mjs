// Quitting with unsaved work while something is open over the page: the question is on top of it and has the keyboard to
// itself, and Esc answers just the question. Quit is pressed twice, as people do when a dialog is in the way.
// The desktop bridge is a stand-in: main.cjs calls onConfirmClose when the page blocks a quit.
import { openFalcon, MOD } from '../lib/falcon.mjs';

const f = await openFalcon('quit-question');
const { page, want } = f;
await page.addInitScript(() => { window.falcon = { platform: 'darwin', onConfirmClose: (ask) => { window.__quit = () => ask(true); return () => {}; } }; });
await page.reload();
await page.waitForSelector('.ProseMirror', { state: 'attached' });
await page.keyboard.press('Escape');
await page.waitForTimeout(300);
await page.click('.ProseMirror');
await page.keyboard.type('unsaved');

const question = page.locator('.cf[role="alertdialog"]');
/** Is this button the thing a click there would land on? */
const reachable = (name) => question.getByRole('button', { name, exact: true }).evaluate((b) => { const r = b.getBoundingClientRect(); return b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); });
const focusIn = (sel) => page.evaluate((s) => !!document.activeElement?.closest(s), sel);
const quit = () => page.evaluate(() => window.__quit());
const relayGuide = async () => { await page.click('[aria-label="Settings sections"] button:has-text("Sharing")'); await page.click('[aria-label="How to set up a relay"]'); };
const command = async (name) => { await page.keyboard.press(`${MOD}+Shift+Space`); await page.fill('.cc input', name); await page.waitForTimeout(150); await page.keyboard.press('Enter'); };

for (const [what, sel, open] of [
  ['Save As', '.cf:has(> #sa-t)', () => page.keyboard.press(`${MOD}+Shift+s`)],
  ['New speech doc', '.cf:has(> #ns-t)', () => page.keyboard.press(`${MOD}+Shift+n`)],
  ['Compare Text', '.cf.cmp', async () => { await f.select('unsaved'); await command('compare text'); }],
  ['Find', '.findbar', () => page.keyboard.press(`${MOD}+f`)],
  ['Settings', '.st-back:not(.st-out) .st', () => page.keyboard.press(`${MOD}+,`)],
  ['the relay guide', '.cf.rg', async () => { // drawn outside the page, over Settings, with a notification beside it
    await page.keyboard.press(`${MOD}+,`);
    await page.click('.st >> text=Restore defaults');
    await page.waitForSelector('[data-sonner-toast] [data-button]');
    await relayGuide();
  }],
  ['the command center', '.cc', () => page.keyboard.press(`${MOD}+Shift+Space`)],
  ['Search files', '.pk-files', () => page.keyboard.press(`${MOD}+k`)],
  ['the tutorial', '.tour-card', () => command('replay tutorial')],
]) {
  await open();
  await page.waitForSelector(sel);
  await page.waitForTimeout(250);
  await page.evaluate(() => { window.__at = document.activeElement; });
  await quit();
  await question.waitFor();
  await page.waitForTimeout(250);
  want(await reachable('Quit Without Saving') && await reachable('Cancel'), `the question is on top of ${what}`);
  await f.shot(what.toLowerCase().replaceAll(' ', '-'));
  let kept = true;
  for (const key of ['Tab', 'Tab', 'Tab', 'Shift+Tab', 'Shift+Tab', 'Shift+Tab']) { await page.keyboard.press(key); kept &&= await focusIn('.cf-ask'); }
  const on = () => page.evaluate(() => document.activeElement?.textContent), button = await on();
  await page.keyboard.press('Control+Tab'); // the key for switching files
  want(kept && await on() === button, `Tab stays in the question over ${what}, and Ctrl-Tab on its button`);
  await quit();
  await page.waitForTimeout(100);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  const closed = async () => await question.count() === 0 && await page.locator(sel).count() === 1;
  const back = () => page.evaluate(() => window.__at !== document.body && document.activeElement === window.__at);
  let left = await closed(), at = await back();
  await quit(); // and answered with a click outside it
  await question.waitFor();
  await page.mouse.click(8, 450);
  await page.waitForTimeout(250);
  left &&= await closed(); at &&= await back();
  if (what !== 'the tutorial') want(at, `${what} has the keyboard back where it was`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  want(left && await page.locator(sel).count() === 0, `Esc or a click outside answers the question, and the next Esc closes ${what}`);
  if (what === 'the relay guide') { await page.keyboard.press('Escape'); await page.waitForTimeout(300); } // Settings, under it
}
// Settings and the relay guide over it close in one go: the file has the keyboard, not the dialog on its way out
await page.keyboard.press(`${MOD}+,`);
await page.waitForSelector('.st-back:not(.st-out) .st');
await relayGuide();
await page.keyboard.press(`${MOD}+,`);
await page.keyboard.type(' typed after');
want((await f.markMap()).includes('typed after'), 'what is typed right after Settings closes goes into the file');
await f.done();
