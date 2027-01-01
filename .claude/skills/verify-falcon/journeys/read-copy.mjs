// Copy in Read mode: a mouse drag and Cmd-C take the words on the page and none of the hidden ones, looking the way any
// Falcon copy does in an app without Falcon's CSS (a bare contenteditable stands in for Google Docs) and back in Falcon.
import { openFalcon, SEED, MOD } from '../lib/falcon.mjs';

const f = await openFalcon('read-copy');
const { page } = f;
await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: process.env.FALCON_URL });
await f.open(SEED);
for (const t of ['Temperatures rose', 'finds this line']) { await f.select(t); await page.keyboard.press('F11'); }
await page.keyboard.press('F10'); // "finds this line" is boxed too, so the copy has every look
// a screenshot pasted right after highlighted words
await f.select('Temperatures rose');
await page.keyboard.press('ArrowRight');
await page.evaluate(async () => {
  const c = document.createElement('canvas'); c.width = 120; c.height = 50; c.getContext('2d').fillRect(0, 0, 120, 50);
  const dt = new DataTransfer(); dt.items.add(new File([await new Promise((done) => c.toBlob(done))], 'Screenshot.png', { type: 'image/png' }));
  window.__falconView.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
});
const picture = page.locator('.ProseMirror .f-img img');
await picture.waitFor();

/** Where a piece of text that shows sits on the page (its left edge, or its right one). */
const spot = (text, end = false) => page.evaluate(([text, end]) => {
  const walk = document.createTreeWalker(document.querySelector('.ProseMirror'), NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode());) {
    const i = n.data.indexOf(text);
    if (i < 0) continue;
    const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + text.length);
    const b = r.getBoundingClientRect();
    if (b.width) return { x: end ? b.right - 1 : b.left + 1, y: b.top + b.height / 2 };
  }
  return null;
}, [text, end]);
const drag = async (from, to) => {
  const a = await spot(from), b = await spot(to, true);
  await page.mouse.move(a.x, a.y); await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 }); await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
};
const clip = () => page.evaluate(async () => {
  const item = (await navigator.clipboard.read())[0], get = async (t) => (item.types.includes(t) ? (await item.getType(t)).text() : '');
  return { text: await get('text/plain'), html: await get('text/html') };
});
/** Paste into a page with none of Falcon's CSS: how each piece of text looks there. */
const elsewhere = async (name) => {
  const other = await page.context().newPage();
  await other.goto(process.env.FALCON_URL);
  await other.evaluate(() => { document.open(); document.write('<!doctype html><body style="font-family:Arial;background:#fff;color:#000"><div id="ed" contenteditable="true"><p>&nbsp;</p></div></body>'); document.close(); });
  await other.click('#ed');
  await other.keyboard.press(`${MOD}+v`);
  await other.waitForTimeout(150);
  const looks = await other.evaluate(() => {
    const out = {}, ed = document.getElementById('ed'), walk = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) {
      const text = n.data.trim();
      if (!text) continue;
      const look = { bold: getComputedStyle(n.parentElement).fontWeight >= 600, size: getComputedStyle(n.parentElement).fontSize };
      for (let el = n.parentElement; el !== ed; el = el.parentElement) {
        const cs = getComputedStyle(el);
        if (cs.backgroundColor !== 'rgba(0, 0, 0, 0)') look.fill ??= cs.backgroundColor;
        if (cs.textDecorationLine !== 'none') look.line ??= cs.textDecorationLine;
        if (cs.borderTopStyle !== 'none') look.box ??= cs.borderTopStyle;
      }
      out[text] = look;
    }
    return out;
  });
  await other.screenshot({ path: `${f.out}/pasted-${name}.png` });
  await other.close();
  await page.bringToFront();
  return looks;
};

// the ordinary copy first, for its look
await page.keyboard.press(`${MOD}+a`); await page.keyboard.press(`${MOD}+c`);
const usual = await elsewhere('ordinary-copy');

const reading = async () => { await page.click('.tools [aria-label="Read mode"]'); await page.waitForSelector('.ProseMirror.f-read'); };
const apart = async () => (await spot('finds this line')).x - (await spot('Temperatures rose', true)).x - 2;
await reading();
f.want(await picture.count() === 1 && !(await picture.isVisible()) && await apart() > 2, 'Read mode hides the picture between two highlighted runs and leaves a space there');
// and one no browser can draw, as old Word files have (set up here: the seed has none)
await page.click('.tools [aria-label="Read mode"]');
await page.evaluate(() => { const v = window.__falconView; v.state.doc.descendants((n, pos) => { if (n.type.name === 'image') v.dispatch(v.state.tr.setNodeAttribute(pos, 'src', 'data:image/x-emf;base64,AQAAAA==')); }); });
await page.waitForSelector('.f-img-broken');
await reading();
f.want(!(await picture.isVisible()) && await apart() > 2, "the same for a picture that can't be drawn");
await drag('Growth is slowing', 'finds this line');
await f.shot('selected-in-read-mode');
await page.keyboard.press(`${MOD}+c`);
const got = await clip();
console.log(got.text);
f.want(got.text === 'Growth is slowing\n\nSmith 24\n\ntwo percent\n\nWarming Block\n\nWarming is real\n\nTemperatures rose finds this line', 'the copy is the words on the page');
f.want(!/Global|will fall|next year|The needle|<img/.test(got.html), 'nothing hidden is in the copied HTML either');

const look = await elsewhere('read-mode-copy');
console.log(look);
const same = (t) => JSON.stringify(look[t]) === JSON.stringify(usual[t]);
f.want(['Growth is slowing', 'Smith 24', 'two percent', 'Temperatures rose', 'finds this line'].every((t) => look[t] && same(t)), 'pasted elsewhere it looks just as an ordinary copy does');
f.want(look['two percent'].fill === 'rgb(255, 255, 0)' && look['two percent'].line === 'underline', 'highlight and underline show elsewhere');
f.want(look['finds this line'].box === 'solid' && look['finds this line'].bold, "emphasis shows its box and bold elsewhere");

// nothing selected that shows: the clipboard keeps the last copy
await f.select('Global growth');
await page.keyboard.press(`${MOD}+c`);
f.want((await clip()).text === got.text, 'copying hidden text leaves the clipboard alone');

// Option-drag is the one press on selected text that Falcon leaves to the browser. The drag would take the hidden words
// along, so none starts: the browser asks (dragstart), is told no, and there's no dragend
await page.evaluate(() => { window.__drag = []; for (const t of ['dragstart', 'dragend', 'mouseup']) addEventListener(t, (e) => window.__drag.push(e.defaultPrevented ? `${t} stopped` : t)); });
await page.keyboard.press(`${MOD}+a`);
const grip = await spot('Growth is slowing'), away = await spot('Warming is real');
await page.keyboard.down('Alt'); await page.mouse.move(grip.x + 20, grip.y); await page.mouse.down();
await page.waitForTimeout(400); // on a Mac, text drags only if the button is held still first
await page.mouse.move(away.x, away.y, { steps: 8 }); await page.mouse.up(); await page.keyboard.up('Alt');
const dragged = await page.evaluate(() => window.__drag);
console.log(dragged);
f.want(dragged.join() === 'dragstart stopped,mouseup', "an Option-drag doesn't take the hidden words out");

// the outline's Copy goes the same way
await page.click('.sb-row.ol:has-text("Warming Block")', { button: 'right' });
await page.click('.ol-menu span:text-is("Copy")');
await page.waitForTimeout(150);
f.want((await clip()).text === 'Warming Block\nWarming is real\nTemperatures rose finds this line', "the outline's Copy takes what's read under the heading");
await f.shot('outline-copy');

// several words picked with Cmd-click: each one is added, and a second Cmd-click on one drops it
const first = await spot('Growth is slowing');
await page.mouse.dblclick(first.x + 10, first.y);
await page.keyboard.down(MOD);
for (const t of ['percent', 'rose', 'finds', 'rose']) {
  await page.waitForTimeout(500); // apart from the click before, or it counts as a double-click
  const b = await spot(t);
  await page.mouse.click(b.x + 8, b.y);
}
await page.keyboard.up(MOD);
await f.shot('picked-with-cmd-click');
await page.keyboard.press(`${MOD}+c`);
console.log((await clip()).text);
f.want((await clip()).text.replace(/ +$/gm, '') === 'Growth\n\npercent\n\nfinds', 'Cmd-click adds a word and drops one again, and the copy takes those');
await page.mouse.click(first.x, first.y); // nothing selected again

// back into Falcon: a real paste into a new document
await drag('Growth is slowing', 'finds this line');
await page.keyboard.press(`${MOD}+c`);
await page.click('.tools [aria-label="Read mode"]');
await page.keyboard.press(`${MOD}+n`);
await page.waitForTimeout(300);
await page.click('.ProseMirror');
await page.keyboard.press(`${MOD}+v`);
await page.waitForTimeout(200);
const map = await f.markMap();
console.log(map);
f.want(map === ['tag: Growth is slowing', 'normal: [Smith 24]{cite}', 'normal: [two percent]{highlight:yellow+underline}', 'block: Warming Block', 'tag: Warming is real',
  'normal: [Temperatures rose]{highlight:yellow} [finds this line]{emphasis+highlight:yellow}'].join('\n'), 'pasted into a new Falcon file it keeps its styles');
await f.shot('pasted-in-falcon');
await f.done();
