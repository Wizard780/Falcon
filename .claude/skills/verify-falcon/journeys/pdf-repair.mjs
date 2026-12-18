// Text copied from a PDF: a plain paste comes in with ligatures fixed and the page's running header and page
// number gone. The web build has no spelling dictionary, so a hyphenated line break loses only the break
// (eco-nomic); the desktop smoke script proves the dictionary join. With the Settings toggle off, the paste
// comes in raw, and the Card menu's Repair PDF text (from the command center) repairs it in place.
import { openFalcon, SEED, MOD } from '../lib/falcon.mjs';

const PDF = [
  'the costs of eco-',
  '214',
  'INTERNATIONAL SECURITY 45:2',
  'nomic war are high, so ﬁrms and',
  'states hold back from conﬂict',
  'because both sides know it.',
  'Leaders act on that knowledge',
  'and the record shows it again.',
  '215',
  'International Security 45:2',
  'Next page text.',
].join('\n');
const WANT = [
  'normal: the costs of eco-nomic war are high, so firms and',
  'normal: states hold back from conflict',
  'normal: because both sides know it.',
  'normal: Leaders act on that knowledge',
  'normal: and the record shows it again.',
  'normal: Next page text.',
];

async function pasteAtEnd(f) {
  const p = f.page;
  await f.open(SEED);
  // caret at the end of the last line, then Enter for a fresh line, the way a user would
  await p.evaluate(() => { const v = window.__falconView; v.dispatch(v.state.tr.setSelection(v.state.selection.constructor.atEnd(v.state.doc))); v.focus(); });
  await p.keyboard.press('Enter');
  await p.evaluate((text) => {
    const dt = new DataTransfer(); dt.setData('text/plain', text);
    window.__falconView.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, PDF);
  await p.waitForTimeout(150);
}
const tail = async (f, n) => (await f.markMap()).split('\n').slice(-n);

// 1. default: the paste is repaired
{
  const f = await openFalcon('pdf-repair');
  await pasteAtEnd(f);
  const got = await tail(f, WANT.length);
  f.want(JSON.stringify(got) === JSON.stringify(WANT), `paste comes in repaired:\n${got.join('\n')}`);
  await f.shot('pasted-repaired');
  await f.done();
}

// 2. toggle off: raw paste, then Repair PDF text from the command center
{
  const f = await openFalcon('pdf-repair-command', { storage: { 'falcon.pdfRepair': 'off' } });
  const p = f.page;
  await pasteAtEnd(f);
  const raw = await tail(f, 11);
  f.want(raw[0] === 'normal: the costs of eco-' && raw.some((l) => l.includes('ﬁrms')), `toggle off: the paste comes in raw:\n${raw.join('\n')}`);
  await f.shot('pasted-raw');
  await p.waitForTimeout(600); // past history's 500 ms grouping, so the paste and the repair are separate undo steps
  await f.select('the costs of eco-');
  await p.evaluate(() => { // extend the selection to the end of the doc (a drag would)
    const v = window.__falconView, s = v.state.selection;
    v.dispatch(v.state.tr.setSelection(s.constructor.create(v.state.doc, s.from, v.state.doc.content.size - 1)));
  });
  await p.keyboard.press(`${MOD}+Shift+Space`);
  await p.waitForSelector('.cc input');
  await p.fill('.cc input', 'repair pdf');
  await p.waitForTimeout(150);
  const top = await p.$eval('.cc-row[data-on] .cc-nm', (x) => x.textContent).catch(() => null);
  f.want(top === 'Repair PDF text', `"repair pdf" finds the command (got ${top})`);
  await f.shot('command-center');
  await p.keyboard.press('Enter');
  await p.waitForTimeout(200);
  const got = await tail(f, WANT.length);
  f.want(JSON.stringify(got) === JSON.stringify(WANT), `the command repairs it in place:\n${got.join('\n')}`);
  await f.shot('command-repaired');
  await p.keyboard.press(`${MOD}+z`);
  await p.waitForTimeout(100);
  const back = await tail(f, 11);
  f.want(back[0] === 'normal: the costs of eco-' && back.some((l) => l.includes('ﬁrms')), `one Mod-Z undoes the whole repair:\n${back.join('\n')}`);
  await f.done();
}
