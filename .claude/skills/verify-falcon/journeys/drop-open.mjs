// Drag a .docx onto the window: the shelf springs out of the top edge, grows when the file nears it, and the
// drop opens the file as a tab. A non-.docx shows the shelf's "Word documents only"; pictures and SpeechDrop's
// room keep their own drops. Drags are DragEvents carrying a real DataTransfer, as Chromium hands them over.
import fs from 'node:fs';
import { openFalcon, SEED } from '../lib/falcon.mjs';

const f = await openFalcon('drop-open');
const { page, want } = f;
const seed = [...fs.readFileSync(SEED)];
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

// a drag held over the window: dragenter, then dragover every 50ms at (x, y) until release() or drop()
await page.evaluate(({ seed, DOCX }) => {
  const make = (kind) => {
    const dt = new DataTransfer();
    if (kind === 'docx') dt.items.add(new File([new Uint8Array(seed)], 'Dropped Speech.docx', { type: DOCX }));
    if (kind === 'two') { for (const n of ['One.docx', 'Two.docx']) dt.items.add(new File([new Uint8Array(seed)], n, { type: DOCX })); }
    if (kind === 'pdf') dt.items.add(new File(['%PDF'], 'notes.pdf', { type: 'application/pdf' }));
    if (kind === 'png') dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'pic.png', { type: 'image/png' }));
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
}, { seed, DOCX });
const look = () => page.evaluate(() => document.querySelector('.shelf')?.className);
const size = () => page.evaluate(() => { const r = document.querySelector('.shelf').getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
const W = await page.evaluate(() => innerWidth);

want((await look()).includes('off') && (await size())[1] === 0, 'no shelf before a drag');
await f.shot('before');

await page.evaluate(([x, y]) => window.__drag.start('docx', x, y), [W / 2, 500]);
await page.waitForTimeout(700);
want((await look()).includes('open') && !(await look()).includes('near'), `dragging a .docx opens the shelf (${await look()})`);
want(JSON.stringify(await size()) === '[300,76]', `the shelf settles at 300x76 (${await size()})`);
want(await page.textContent('.shelf-tx b') === 'Drop to open', 'it says Drop to open');
await f.shot('shelf-open');

await page.evaluate(([x, y]) => window.__drag.move(x, y), [W / 2 + 40, 110]);
await page.waitForTimeout(700);
want((await look()).includes('near') && JSON.stringify(await size()) === '[340,92]', `near the shelf it grows to 340x92 (${await size()})`);
want(await page.textContent('.shelf-tx b') === 'Release to open', 'and says Release to open');
await f.shot('shelf-near');

const tabsBefore = await page.locator('.doc-row .doc-nm').count();
const taken = await page.evaluate(() => !window.__drag.drop()); // dispatchEvent is false when the drop was taken (preventDefault)
want(taken, 'the shelf takes the drop');
await page.waitForTimeout(120);
want((await look()).includes('taking'), 'the drop plays the take-in');
await f.shot('taking');
await page.locator('.doc-row .doc-nm[aria-label="Dropped Speech"]').waitFor({ timeout: 5000 }).catch(() => {});
want(await page.locator('.doc-row .doc-nm[aria-label="Dropped Speech"]').count() === 1, 'the dropped file opens as a tab named after it');
want(await page.locator('.doc-row .doc-nm').count() <= tabsBefore + 1, 'at most one tab added (a blank Untitled gives way, as with Open)');
want((await page.evaluate(() => window.__falconView.state.doc.textContent)).includes('needle'), 'the tab shows the dropped file\'s text');
await page.waitForTimeout(700);
want((await look()).includes('off') && (await size())[1] === 0, 'the shelf folds back up after the drop');
await f.shot('opened');

// two at once: both open
await page.evaluate(([x, y]) => window.__drag.start('two', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
want(await page.textContent('.shelf-tx small') === '2 documents', 'two files say 2 documents');
await page.evaluate(() => window.__drag.drop());
await page.locator('.doc-row .doc-nm[aria-label="Two"]').waitFor({ timeout: 5000 }).catch(() => {});
want(await page.locator('.doc-row .doc-nm[aria-label="One"]').count() === 1 && await page.locator('.doc-row .doc-nm[aria-label="Two"]').count() === 1, 'both dropped files open');
await page.waitForTimeout(700);

// a PDF: the shelf says no and the drop opens nothing
const n = await page.locator('.doc-row .doc-nm').count();
await page.evaluate(([x, y]) => window.__drag.start('pdf', x, y), [W / 2, 400]);
await page.waitForTimeout(500);
want((await look()).includes('reject') && await page.textContent('.shelf-tx b') === 'Falcon opens .docx files', `a PDF shows the no (${await look()})`);
await f.shot('reject');
await page.evaluate(() => window.__drag.drop());
await page.waitForTimeout(600);
want(await page.locator('.doc-row .doc-nm').count() === n && (await look()).includes('off'), 'dropping it opens nothing and the shelf closes');

// leaving the window closes the shelf
await page.evaluate(([x, y]) => window.__drag.start('docx', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
await page.evaluate(() => window.__drag.release());
await page.waitForTimeout(400);
want((await look()).includes('off'), 'dragging out of the window closes the shelf');

// a picture is the editor's (it goes into the doc): no shelf
await page.evaluate(([x, y]) => window.__drag.start('png', x, y), [W / 2, 400]);
await page.waitForTimeout(300);
want((await look()).includes('off'), 'an image drag shows no shelf');
await page.evaluate(() => window.__drag.release());

await f.done();
