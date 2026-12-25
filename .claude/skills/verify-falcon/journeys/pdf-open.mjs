// Open a PDF through Open…: it opens to read, and Edit as document brings it in with Verbatim styles; save it (a .docx download) and reopen that.
// Then open a .docx with no Verbatim styles (tags and cites only in bold, the way Google Docs downloads one), take
// the toast's Auto-Format, and check the result and that Undo brings the file back.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { editPdfAsDocument, openFalcon, MOD } from '../lib/falcon.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PDF = path.join(repo, 'tests/fixtures/pdf/card-tagged.pdf');
const UNSTYLED = path.join(repo, '.claude/skills/verify-falcon/fixtures/unstyled.docx');

// Open… and wait for the file's tab (the lib's open() names a file by its .docx name)
async function open(f, file) {
  const name = path.basename(file).replace(/\.(docx|pdf)$/i, '');
  const [fc] = await Promise.all([f.page.waitForEvent('filechooser'), f.page.click('.tools [aria-label="Open…"]')]);
  await fc.setFiles(file);
  await f.page.waitForSelector(`.doc-row .doc-nm[aria-label="${name}"]`, { timeout: 30000 }).catch(async () => { await f.shot('open-failed'); throw new Error(`${name} didn't open: ${await f.page.evaluate(() => { const t = document.querySelector('[data-sonner-toast]:not([data-removed="true"])'); return t?.querySelector('[data-msg]')?.dataset.msg ?? t?.querySelector('[data-title]')?.textContent ?? ''; }).catch(() => '')}`); });
  await f.page.waitForTimeout(400);
}

const f = await openFalcon('pdf-open');
const { page, want } = f;
{
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.click('.tools [aria-label="Open…"]')]);
  await fc.setFiles(PDF);
}
await page.waitForSelector('.pdfv.open .pv-page', { timeout: 15000 });
want(await page.locator('.sd-tab .doc-nm[aria-label^="PDF: card-tagged"]').count() === 1, 'the PDF opens to read, in a tab of its own');
await editPdfAsDocument(page, 'card-tagged');
want(await page.locator('.doc-row .doc-nm[aria-label="card-tagged"]').count() === 1, 'Edit as document adds "card-tagged" to the rail');
const map = await f.markMap();
fs.writeFileSync(`${f.out}/pdf.markmap.txt`, map + '\n');
const lines = map.split('\n');
want(/^hat: .*1AC---Grid/.test(lines[0]), `first line is a hat (${lines[0]})`);
want(/^tag: .*Data centers strain the grid now\./.test(lines[1]), `second line is a tag (${lines[1]})`);
want(/Smith 24 ?\]?\{[^}]*cite/.test(lines[2]) || /\[Smith 24 ?\]\{cite/.test(lines[2]), `cite marked (${lines[2].slice(0, 80)})`);
want(/data centers will double\]\{[^}]*underline[^}]*highlight|data centers will double\]\{[^}]*highlight[^}]*underline/.test(lines[3]), `underline + highlight kept (${lines[3].slice(0, 140)})`);
want(/blackouts follow\]\{[^}]*emphasis/.test(lines[3]), 'emphasis kept');
want(/^tag: .*Blackouts cause cascading failure\./.test(lines[4]), 'bold line over a cite became a tag');
await f.shot('pdf-opened');

const [dl] = await Promise.all([page.waitForEvent('download'), page.keyboard.press(`${MOD}+s`)]);
want(dl.suggestedFilename() === 'card-tagged.docx', `Save gives a .docx (${dl.suggestedFilename()})`);
const saved = `${f.out}/card-tagged.docx`;
await dl.saveAs(saved);

await open(f, UNSTYLED);
await page.locator('[data-sonner-toast]:not([data-removed="true"])').first().waitFor({ state: 'visible' });
const toastText = await page.evaluate(() => { const t = document.querySelector('[data-sonner-toast]:not([data-removed="true"])'); return t?.querySelector('[data-msg]')?.dataset.msg ?? t?.querySelector('[data-title]')?.textContent ?? ''; });
want(/no Verbatim styles/.test(toastText), `opening an unstyled .docx offers Auto-Format ("${toastText}")`);
const beforeFix = await f.markMap();
fs.writeFileSync(`${f.out}/unstyled-before.markmap.txt`, beforeFix + '\n');
want(!/^tag:/m.test(beforeFix), 'the unstyled file opens with no tags');
await f.shot('unstyled-opened');
await page.locator('[data-sonner-toast]:not([data-removed="true"]) [data-button]', { hasText: 'Auto-Format' }).first().click();
await page.waitForTimeout(300);
const afterFix = await f.markMap();
fs.writeFileSync(`${f.out}/unstyled-after.markmap.txt`, afterFix + '\n');
want((afterFix.match(/^tag:/gm) ?? []).length === 2, 'Auto-Format made the two bold lines tags');
want((afterFix.match(/\{[^}]*cite/g) ?? []).length === 2, 'and marked both cites');
await f.shot('unstyled-fixed');
await page.click('.ProseMirror');
await page.keyboard.press(`${MOD}+z`);
await page.waitForTimeout(300);
want(await f.markMap() === beforeFix, 'one Undo brings the file back as it was');
await f.done();

const g = await openFalcon('pdf-open/reopen');
await open(g, saved);
const reopened = await g.markMap();
g.want(reopened === map, 'the saved .docx reopens with the same styles and marks');
await g.done();
