// Shrink works wherever the caret is in the card: in the tag, in the cite, or in the card text. Each time it
// shrinks only the card's unread text, and the tag and cite stay as they are. Clicks put the caret, like a user.
// A word or line selected in the tag or cite (double/triple click) shrinks the card the same way.
import { openFalcon, SEED, MOD } from '../lib/falcon.mjs';

const f = await openFalcon('shrink-from-anywhere');
const { page, want } = f;
const SHRUNK = 'normal: [Global ]{size:8pt}[growth will fall to ]{underline}[two percent]{highlight:yellow+underline}[ next year.]{size:8pt}';
const click = async (text) => {
  const box = await page.evaluate((t) => {
    const v = window.__falconView; let pos = -1;
    v.state.doc.descendants((n, p) => { if (pos < 0 && n.isText && n.text.includes(t)) pos = p + n.text.indexOf(t) + 2; });
    const c = v.coordsAtPos(pos); return { x: c.left, y: (c.top + c.bottom) / 2 };
  }, text);
  await page.mouse.click(box.x, box.y);
};
const shrinkBtn = page.locator('button.b:has-text("Shrink")').first();
for (const [where, word] of [['tag', 'slowing'], ['cite', 'Smith'], ['card text', 'Global']]) {
  for (const how of ['button', 'Mod-8']) {
    await f.open(SEED);
    await click(word);
    const sel = await page.evaluate(() => { const s = window.__falconView.state.selection; return [s.empty, s.$from.parent.textContent]; });
    want(sel[0], `caret (no selection) is in the ${where}: "${sel[1]}"`);
    how === 'button' ? await shrinkBtn.click() : await page.keyboard.press(`${MOD}+8`);
    const m = (await f.markMap()).split('\n');
    want(m.includes(SHRUNK), `${how} with the caret in the ${where} shrinks the card text: ${m[5]}`);
    want(m.includes('tag: Growth is slowing') && m.includes('normal: [Smith 24]{cite}'), `${how} with the caret in the ${where}: tag and cite untouched`);
    await f.shot(`${where.replace(' ', '-')}-${how}`);
  }
}
for (const [where, text] of [['tag word', 'slowing'], ['whole tag', 'Growth is slowing'], ['cite', 'Smith 24']]) {
  await f.open(SEED);
  await f.select(text);
  await shrinkBtn.click();
  const m = (await f.markMap()).split('\n');
  want(m.includes(SHRUNK) && m.includes('tag: Growth is slowing') && m.includes('normal: [Smith 24]{cite}'), `Shrink with the ${where} selected shrinks only the card text: ${m[5]}`);
  await f.shot(`selected-${where.replace(' ', '-')}`);
}
await f.done();
