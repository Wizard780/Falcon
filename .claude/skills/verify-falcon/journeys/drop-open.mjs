// Drag a .docx onto the window: a drop zone covers the editor, closes its edge to solid once the file is over
// it, and the drop opens the file as a tab. A PDF opens to read, and Edit as document gives it Verbatim styles; anything else shows "Word documents
// and PDFs only"; pictures and SpeechDrop's room keep their own drops. Drags are DragEvents carrying a real DataTransfer, as Chromium hands them over.
import fs from 'node:fs';
import { editPdfAsDocument, openFalcon, SEED } from '../lib/falcon.mjs';

const pdf = [...fs.readFileSync(new URL('../../../../tests/fixtures/pdf/card-tagged.pdf', import.meta.url))];

const f = await openFalcon('drop-open');
const { page, want } = f;
const seed = [...fs.readFileSync(SEED)];
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// a drag held over the window: dragenter, then dragover every 50ms at (x, y) until release() or drop()
await page.evaluate(({ seed, pdf, DOCX }) => {
  const make = (kind) => {
    const dt = new DataTransfer();
    if (kind === 'docx') dt.items.add(new File([new Uint8Array(seed)], 'Dropped Speech.docx', { type: DOCX }));
    if (kind === 'two') { for (const n of ['One.docx', 'Two.docx']) dt.items.add(new File([new Uint8Array(seed)], n, { type: DOCX })); }
    if (kind === 'pdf') dt.items.add(new File([new Uint8Array(pdf)], 'Grid Card.pdf', { type: 'application/pdf' }));
    if (kind === 'txt') dt.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
    if (kind === 'png' || kind === 'png+pdf') dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'pic.png', { type: 'image/png' }));
    if (kind === 'png+txt') dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'pic.png', { type: 'image/png' }));
    if (kind === 'png+txt') dt.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
    if (kind === 'untyped') dt.items.add(new File([new Uint8Array(seed)], 'No Type.docx'));
    return dt;
  };
  let drag = null;
  const fire = (type, x, y, target = document.elementFromPoint(x, y) ?? document.body) =>
    target.dispatchEvent(new DragEvent(type, { dataTransfer: drag.dt, clientX: x, clientY: y, bubbles: true, cancelable: true }));
  window.__drag = {
    start(kind, x, y) { drag = { dt: make(kind), x, y }; fire('dragenter', x, y); drag.timer = setInterval(() => fire('dragover', drag.x, drag.y), 50); },
    move(x, y) { drag.x = x; drag.y = y; },
    release() { clearInterval(drag.timer); fire('dragleave', drag.x, drag.y, document.documentElement); },
    drop() { clearInterval(drag.timer); return fire('drop', drag.x, drag.y); },
  };
}, { seed, pdf, DOCX });
const look = () => page.evaluate(() => document.querySelector('.dropzone')?.className);
const shown = () => page.evaluate(() => getComputedStyle(document.querySelector('.dropzone')).visibility === 'visible');
const covers = () => page.evaluate(() => { const a = document.querySelector('.dropzone').getBoundingClientRect(), b = document.querySelector('.f-main').getBoundingClientRect(); return [a.x, a.y, a.width, a.height].map(Math.round).join() === [b.x, b.y, b.width, b.height].map(Math.round).join(); });
const W = await page.evaluate(() => innerWidth);

want((await look()).includes('off') && !(await shown()), 'no drop zone before a drag');
await f.shot('before');

// over the toolbar first: the zone is up but the file isn't over it yet
await page.evaluate(([x, y]) => window.__drag.start('docx', x, y), [W / 2, 40]);
await page.waitForTimeout(700);
want((await look()).includes('open') && !(await look()).includes('inside') && await shown(), `dragging a .docx shows the drop zone (${await look()})`);
want(await covers(), 'the zone covers the whole editor');
want(await page.textContent('.dz-mid b') === 'Drop a .docx or PDF to open', 'it says Drop a .docx or PDF to open');
await f.shot('zone-open');

await page.evaluate(([x, y]) => window.__drag.move(x, y), [W / 2 + 120, 420]);
await page.waitForTimeout(700);
want((await look()).includes('inside'), `over the editor the zone is armed (${await look()})`);
want(await page.textContent('.dz-mid b') === 'Drop to open', 'and says Drop to open');
// the dithered spotlight: lit cells under the pointer, none far from it
const litNear = (cx, cy) => page.evaluate(([cx, cy]) => {
  const c = document.querySelector('.dropzone canvas'), r = c.getBoundingClientRect(), k = c.width / r.width;
  const d = c.getContext('2d').getImageData((cx - r.left - 40) * k, (cy - r.top - 40) * k, 80 * k, 80 * k).data;
  let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 180 && d[i + 3] > 200) n++;
  return n;
}, [cx, cy]);
const near = await litNear(W / 2 + 120, 420), far = await litNear(W / 2 - 300, 780);
want(near > 500 && far < 50, `the dithered spotlight sits under the pointer (lit px near ${near}, far ${far})`);
await f.shot('zone-inside');

const tabsBefore = await page.locator('.doc-row .doc-nm').count();
const taken = await page.evaluate(() => !window.__drag.drop()); // dispatchEvent is false when the drop was taken (preventDefault)
want(taken, 'the zone takes the drop');
await page.waitForTimeout(300);
want((await look()).includes('taking'), 'the drop plays the reveal');
await f.shot('taking');
await page.locator('.doc-row .doc-nm[aria-label="Dropped Speech"]').waitFor({ timeout: 5000 }).catch(() => {});
want(await page.locator('.doc-row .doc-nm[aria-label="Dropped Speech"]').count() === 1, 'the dropped file opens as a tab named after it');
want(await page.locator('.doc-row .doc-nm').count() <= tabsBefore + 1, 'at most one tab added (a blank Untitled gives way, as with Open)');
want((await page.evaluate(() => window.__falconView.state.doc.textContent)).includes('needle'), 'the tab shows the dropped file\'s text');
await page.waitForTimeout(1100);
want((await look()).includes('off') && !(await shown()), 'the zone is gone after the drop');
await f.shot('opened');

// two at once: both open
await page.evaluate(([x, y]) => window.__drag.start('two', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
want(await page.textContent('.dz-mid small') === '2 documents', 'two files say 2 documents');
await page.evaluate(() => window.__drag.drop());
await page.locator('.doc-row .doc-nm[aria-label="Two"]').waitFor({ timeout: 5000 }).catch(() => {});
want(await page.locator('.doc-row .doc-nm[aria-label="One"]').count() === 1 && await page.locator('.doc-row .doc-nm[aria-label="Two"]').count() === 1, 'both dropped files open');
await page.waitForTimeout(1100);

// a PDF: offered, and the drop opens it to read; Edit as document makes it a file in Verbatim styles
await page.evaluate(([x, y]) => window.__drag.start('pdf', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
want((await look()).includes('open'), `a PDF is offered the zone (${await look()})`);
await page.evaluate(() => window.__drag.drop());
await page.waitForSelector('.pdfv.open .pv-page', { timeout: 15000 }).catch(() => {});
want(await page.locator('.sd-tab .doc-nm[aria-label^="PDF: Grid Card"]').count() === 1, 'the dropped PDF opens to read, in a tab of its own');
await editPdfAsDocument(page, 'Grid Card');
want(await page.locator('.doc-row .doc-nm[aria-label="Grid Card"]').count() === 1, 'Edit as document adds it to the rail');
want(/^hat: 1AC---Grid\ntag: Data centers strain the grid now\./.test(await page.evaluate(() => window.__falconMarkMap())), 'in Verbatim styles');
await f.shot('pdf-opened');
await page.waitForTimeout(1100);

// any other file: the zone says no and the drop opens nothing
const n = await page.locator('.doc-row .doc-nm').count();
await page.evaluate(([x, y]) => window.__drag.start('txt', x, y), [W / 2, 400]);
await page.waitForTimeout(500);
want((await look()).includes('reject') && await page.textContent('.dz-mid b') === 'Falcon opens .docx and PDF files', `a .txt shows the no (${await look()})`);
await f.shot('reject');
await page.evaluate(() => window.__drag.drop());
await page.waitForTimeout(600);
want(await page.locator('.doc-row .doc-nm').count() === n && (await look()).includes('off'), 'dropping it opens nothing and the zone closes');

// leaving the window closes the zone
await page.evaluate(([x, y]) => window.__drag.start('docx', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
await page.evaluate(() => window.__drag.release());
await page.waitForTimeout(400);
want((await look()).includes('off'), 'dragging out of the window closes the zone');

// a picture is the editor's (it goes into the doc): no drop zone
await page.evaluate(([x, y]) => window.__drag.start('png', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
want((await look()).includes('off'), `an image drag shows no drop zone (${await look()})`);
await page.evaluate(() => window.__drag.release());
await page.evaluate(([x, y]) => window.__drag.start('png+txt', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
want((await look()).includes('off'), 'a picture with a file Falcon can\'t open is left to the editor too (it inserts the picture)');
await page.evaluate(() => window.__drag.release());
await page.waitForTimeout(500);

// a .docx the OS gave no MIME type (a Windows registry quirk): offered, and the drop goes by its name
await page.evaluate(([x, y]) => window.__drag.start('untyped', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
want((await look()).includes('open'), `an untyped file is offered the zone (${await look()})`);
await page.evaluate(() => window.__drag.drop());
await page.locator('.doc-row .doc-nm[aria-label="No Type"]').waitFor({ timeout: 5000 }).catch(() => {});
want(await page.locator('.doc-row .doc-nm[aria-label="No Type"]').count() === 1, 'and its drop opens it');

await f.done();
