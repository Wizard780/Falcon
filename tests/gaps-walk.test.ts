import { strictEqual } from 'node:assert';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Fragment, type Mark, type Node as PMNode } from 'prosemirror-model';
import { TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { createState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { falconKeys } from '../src/editor/keymap';
import { fixFormattingGaps, runWalk } from '../src/editor/doc-tools/gaps';
import { applySettings, rng, runScenario } from './format-scenarios';

const M = schema.marks, N = schema.nodes;
type R = ReturnType<typeof rng>;
const over = runWalk.over;
/** main's lookup: ProseMirror's childAfter, a scan from the first run each time. */
const viaChildAfter = (para: PMNode) => (off: number) => para.childAfter(off);

afterEach(() => { vi.restoreAllMocks(); });

// Bookends of every kind the gap pattern takes: plain, accented, quoted, Hebrew and Arabic (letters, right to left),
// astral letters (two UTF-16 units each), numbers. Emoji are neither word nor gap characters.
const WORDS = ['plan', 'a', 'I', 'x', '1990', 'Économie', "don't", '“curly”', '"q"', 'שלום', 'עולם', 'مرحبا', 'سلام', '𝐀𝐁', '𐐷', '😀', 'war😀', '👍🏽'];
const SEPS = [' ', ' ', '  ', ', ', '. ', '; ', ' (', ') ', '! ', '? ', '-', ' — ', '.', ',', '\t', ' . ', ''];

function marks(r: R): readonly Mark[] {
  let set: readonly Mark[] = [];
  const add = (m: Mark) => { set = m.addToSet(set); };
  if (r.chance(0.5)) add(r.chance(0.75) ? M.underline.create() : M.emphasis.create());
  if (r.chance(0.35)) add(M.highlight.create({ color: r.pick(['yellow', 'cyan']) }));
  if (r.chance(0.1)) add(M.cite.create());
  if (r.chance(0.15)) add(M.size.create({ pt: r.pick([8, 11, 13]) }));
  if (r.chance(0.08)) add(M.bold.create());
  if (r.chance(0.1)) add(M.link.create({ href: 'https://example.com/' + r.int(3) }));
  return set;
}

/** A body paragraph: often runs of one character, leaves (pictures, footnotes, line breaks) first, last and side by side,
 *  and now and then a surrogate pair split across two runs. */
function paragraph(r: R, runs: number): PMNode {
  const palette = Array.from({ length: 2 + r.int(4) }, () => marks(r));
  const kids: PMNode[] = [];
  for (let i = 0; i < runs; i++) {
    const roll = r.next();
    if (roll < 0.05) kids.push(N.hard_break.create());
    else if (roll < 0.08) kids.push(N.footnote.create({ content: [] }, null, r.pick(palette)));
    else if (roll < 0.1) kids.push(N.image.create({ src: 'data:image/png;base64,AA==' }));
    else if (roll < 0.13) { kids.push(schema.text('\uD835', r.pick(palette)), schema.text('\uDC00', r.pick(palette))); }
    else if (roll < 0.5) kids.push(schema.text(r.pick(['a', ' ', 'x', '.', 'ש', ',', 'I']), r.pick(palette)));
    else {
      let t = '';
      for (let w = 1 + r.int(4); w > 0; w--) t += r.pick(WORDS) + r.pick(SEPS);
      kids.push(schema.text(t, r.pick(palette)));
    }
  }
  return N.paragraph.create({ style: 'normal' }, kids);
}

function randomDoc(r: R): PMNode {
  const kids = Array.from({ length: 1 + r.int(4) }, () => paragraph(r, r.chance(0.2) ? 80 + r.int(200) : 1 + r.int(20)));
  if (r.chance(0.2)) kids.push(N.paragraph.create({ style: 'normal' }));
  return N.doc.create(null, kids);
}

/** Every position inside a body paragraph: run edges, the middle of runs, the first and last character. */
function positions(doc: PMNode): number[] {
  const out: number[] = [];
  doc.forEach((p, pos) => { for (let i = 0; i <= p.content.size; i++) out.push(pos + 1 + i); });
  return out;
}

describe('runWalk gives childAfter\'s answer', () => {
  const same = (para: PMNode, offs: number[]) => {
    const walk = over(para);
    for (const off of offs) {
      const got = walk(off), want = para.childAfter(off);
      expect(got.index).toBe(want.index);
      expect(got.offset).toBe(want.offset);
      expect(got.node).toBe(want.node);
    }
  };

  it('for offsets going up, repeating, going back down, and at the paragraph\'s end', () => {
    const r = rng(7);
    for (let n = 0; n < 100; n++) {
      const para = paragraph(r, 1 + r.int(60)), size = para.content.size;
      const up: number[] = [];
      for (let off = 0; off <= size; off += r.int(4)) { up.push(off); if (r.chance(0.2)) up.push(off); }
      same(para, up);
      same(para, [...up, ...up.filter(() => r.chance(0.3)).reverse(), size, 0, size]);
    }
  });

  it('for an empty paragraph and one leaf', () => {
    same(N.paragraph.create(), [0]);
    same(N.paragraph.create(null, N.image.create({ src: 'x' })), [0, 1, 0]);
  });
});

/** The commands that run eachGap, with every lookup checked against childAfter as it happens. */
describe('every gap lookup in real commands matches childAfter', () => {
  it('Fix Formatting Gaps and the F-key bridges, both gap settings, ranges ending anywhere', { timeout: 60000 }, () => {
    const seen = { lookups: 0, first: 0, last: 0, mid: 0, edge: 0, leaf: 0, skip: 0 };
    const ranges = { mid: 0, first: 0, last: 0 };
    let bridging = false;
    vi.spyOn(runWalk, 'over').mockImplementation((para) => {
      const walk = over(para);
      let firstLeaf = -1;
      para.forEach((c, _, i) => { if (!c.isText && firstLeaf < 0) firstLeaf = i; });
      return (off) => {
        const got = walk(off), want = para.childAfter(off);
        strictEqual(got.index, want.index);
        strictEqual(got.offset, want.offset);
        strictEqual(got.node, want.node);
        seen.lookups++;
        if (off === 0) seen.first++;
        if (off === para.content.size - 1) seen.last++;
        if (off === got.offset) seen.edge++; else seen.mid++;
        if (firstLeaf >= 0 && got.index > firstLeaf) seen.leaf++; // walked past a picture, footnote or line break
        if (bridging) seen.skip++;
        return got;
      };
    });
    const r = rng(11);
    for (let n = 0; n < 1800; n++) {
      const gaps = r.chance(0.5) ? 'space' : 'both';
      applySettings({ bridge: true, gaps, hlUnderlined: false });
      let state: EditorState = createState(randomDoc(r));
      const dispatch = (tr: Transaction) => { state = state.apply(tr); };
      const pts = positions(state.doc);
      let from = r.pick(pts), to = r.pick(pts);
      if (r.chance(0.15)) from = 1;
      if (r.chance(0.15)) to = state.doc.child(0).nodeSize - 1;
      [from, to] = [Math.min(from, to), Math.max(from, to)];
      const $f = state.doc.resolve(from), $t = state.doc.resolve(to);
      if ($f.textOffset) ranges.mid++;
      if ($t.textOffset) ranges.mid++;
      if (from === 1) ranges.first++;
      if (to === $t.end()) ranges.last++;
      dispatch(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
      const cmd: Command = r.chance(0.4) ? fixFormattingGaps : falconKeys[r.pick(['F8', 'F9', 'F10', 'F11', 'F11', 'Mod-F11', 'F12'])];
      bridging = cmd !== fixFormattingGaps;
      cmd(state, dispatch);
      bridging = false;
      // and over the whole document
      fixFormattingGaps(state, dispatch);
    }
    // each kind of lookup and range actually happened
    expect(seen.lookups).toBeGreaterThan(100000);
    for (const k of ['first', 'last', 'mid', 'edge', 'leaf', 'skip'] as const) expect(seen[k], k).toBeGreaterThan(50);
    for (const k of ['mid', 'first', 'last'] as const) expect(ranges[k], k).toBeGreaterThan(30);
  });
});

describe('formatting gives what childAfter gives', () => {
  // #278's random sessions: every formatting key, typing, pasting, multi-selections, undo and redo, auto-bridge on and
  // off, both gap settings; the log holds every doc, selection and step map. Once with childAfter, once with the walk.
  const sessions = (seeds: number[], opts: Parameters<typeof runScenario>[1]) => {
    const bad: number[] = [];
    for (const seed of seeds) {
      const spy = vi.spyOn(runWalk, 'over').mockImplementation(viaChildAfter);
      const before = runScenario(seed, opts);
      spy.mockRestore();
      if (runScenario(seed, opts) !== before) bad.push(seed);
    }
    expect(bad).toEqual([]);
  };
  const seeds = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
  it('random sessions', { timeout: 120000 }, () => { sessions(seeds(20000, 40), { size: 40 }); });
  it('random sessions with long and huge paragraphs', { timeout: 120000 }, () => { sessions(seeds(30000, 20), { size: 40, wide: true }); });
});

describe('the work grows with the paragraph, not its square', () => {
  /** One long card body: `runs` runs of a few words, underlined and plain by turns, ending in a space so a whole-paragraph selection is still scanned. */
  const card = (runs: number) => N.doc.create(null, N.paragraph.create({ style: 'normal' },
    Array.from({ length: runs }, (_, i) => schema.text(`word${i} and more `, i % 2 ? [M.underline.create()] : []))));
  /** Fragment.child calls (what childAfter's scan from the first run costs, one per run passed) while `act` runs, with `sel` selected first. */
  const childCalls = (doc: PMNode, act: Command, sel?: (doc: PMNode) => [number, number]) => {
    applySettings({ bridge: true, gaps: 'space', hlUnderlined: false });
    let state = createState(doc);
    if (sel) state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, ...sel(state.doc))));
    let changed = false;
    const child = vi.spyOn(Fragment.prototype, 'child');
    act(state, (tr) => { changed = state.apply(tr).doc !== state.doc; });
    const calls = child.mock.calls.length;
    child.mockRestore();
    expect(changed).toBe(true);
    return calls;
  };
  // 80% of the card, both ends inside words
  const most = (doc: PMNode): [number, number] => { const size = doc.child(0).content.size; return [3 + Math.floor(size * 0.1), 4 + Math.floor(size * 0.9)]; };

  for (const [name, act, sel] of [['Fix Formatting Gaps', fixFormattingGaps, undefined], ['F11 on most of the card', falconKeys.F11, most], ['F9 on most of the card', falconKeys.F9, most]] as const) {
    it(`${name}: twice the runs, about twice the work`, () => {
      const small = childCalls(card(1000), act, sel), big = childCalls(card(2000), act, sel);
      // childAfter for every gap made this about 4x (and over 2 million calls at 2,000 runs)
      expect(big / small).toBeLessThan(2.5);
      expect(big).toBeLessThan(2000 * 40);
    });
  }

  it('short paragraphs take no more lookups than with childAfter', () => {
    const r = rng(3);
    const doc = N.doc.create(null, Array.from({ length: 300 }, () => paragraph(r, 1 + r.int(9))));
    const spy = vi.spyOn(runWalk, 'over').mockImplementation(viaChildAfter);
    const before = childCalls(doc, fixFormattingGaps);
    spy.mockRestore();
    const after = childCalls(doc, fixFormattingGaps);
    expect(after).toBeLessThanOrEqual(before);
  });
});
