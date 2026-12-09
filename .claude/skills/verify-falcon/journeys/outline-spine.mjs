// The outline's spine: a line down the list's left edge bends out (in the ink color) beside the lit row. Clicking
// another row straightens the bend, slides it there and bends it out again; hovering a row leans the line a little;
// with less motion asked for, the bend jumps straight to the new row.
import { openFalcon, SEED } from '../lib/falcon.mjs';

const f = await openFalcon('outline-spine');
const { page, want } = f;
await f.open(SEED);
await page.click('[aria-label="Show down to tags"]');
await page.waitForTimeout(400);

// where the ink bend is, against the rows: its center, how far out it bends, and which row it sits beside
const ink = () => page.evaluate(() => {
  const p = document.querySelector('.ol-spine-ink'), base = document.querySelector('.ol-spine-base');
  if (!p || !base) return null;
  const b = p.getBoundingClientRect(), bb = base.getBoundingClientRect();
  const mid = b.top + b.height / 2;
  const row = [...document.querySelectorAll('.sb-row.ol')].find((r) => { const q = r.getBoundingClientRect(); return mid >= q.top && mid < q.bottom; });
  return { mid, bend: b.width, op: Number(getComputedStyle(p).opacity), beside: row?.querySelector('.nm').textContent.trim() ?? null,
    lit: document.querySelector('.sb-row.ol[data-on] .nm')?.textContent.trim() ?? null, bumps: (base.getAttribute('d').match(/C/g) || []).length / 2, baseTall: bb.height };
});

await page.click('.sb-row.ol:has-text("Growth is slowing")');
await page.waitForTimeout(900);
let s = await ink();
want(!!s && s.baseTall > 100, `the spine runs down the list (${s?.baseTall}px)`);
want(s?.beside === 'Growth is slowing' && s?.lit === 'Growth is slowing', `the ink bend sits beside the lit row (${s?.beside} / ${s?.lit})`);
want(s?.bend > 4 && s?.op === 1, `it bends out (${s?.bend?.toFixed(1)}px) at full ink (${s?.op})`);
await f.shot('lit-growth');

// the glide: mid-way the bend is straight and between the rows; then it lands bent beside the new row
const from = s.mid;
await page.click('.sb-row.ol:has-text("Warming is real")');
await page.waitForTimeout(200);
const mid = await ink();
await f.shot('mid-glide');
want(mid.bend < 3, `mid-glide the bend is straight (${mid.bend.toFixed(1)}px)`);
await page.waitForTimeout(800);
s = await ink();
want(s.beside === 'Warming is real' && s.bend > 4, `then it lands bent beside the new row (${s.beside}, ${s.bend.toFixed(1)}px)`);
want(mid.mid > Math.min(from, s.mid) && mid.mid < Math.max(from, s.mid), `on the way it was between the two rows (${from.toFixed(0)} < ${mid.mid.toFixed(0)} < ${s.mid.toFixed(0)})`);
await f.shot('landed-warming');

// hover leans the line at the hovered row, and lets go when the pointer leaves
const b = await page.locator('.sb-row.ol:has-text("Economy Block")').boundingBox();
await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
await page.waitForTimeout(400);
s = await ink();
want(s.bumps === 2, `hovering another row leans the line there too (${s.bumps} bends)`);
await f.shot('hover-economy');
await page.mouse.move(b.x + b.width + 400, b.y);
await page.waitForTimeout(400);
s = await ink();
want(s.bumps === 1, `leaving the list lets the lean go (${s.bumps} bend)`);

// the row right above the lit one leans too (the bends meet, they don't merge)
const nb = await page.locator('.sb-row.ol:has-text("Warming Block")').boundingBox();
await page.mouse.move(nb.x + nb.width / 2, nb.y + nb.height / 2);
await page.waitForTimeout(400);
s = await ink();
want(s.bumps === 2, `hovering the lit row's neighbour leans the line there too (${s.bumps} bends)`);
await page.mouse.move(nb.x + nb.width + 400, nb.y);
await page.waitForTimeout(300);

// less motion: the bend is at the new row on the next frame, no glide
await page.emulateMedia({ reducedMotion: 'reduce' });
await page.click('.sb-row.ol:has-text("Seed Pocket")');
await page.waitForTimeout(60);
s = await ink();
want(s.beside === 'Seed Pocket' && s.bend > 4, `with reduced motion it jumps straight there (${s.beside}, ${s.bend.toFixed(1)}px)`);
await page.emulateMedia({ reducedMotion: 'no-preference' });

// the old lit pill is gone
want(!(await page.$('.sb-act')), 'no lit pill');
await f.done();
