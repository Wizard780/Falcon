import { describe, expect, it, vi } from 'vitest';
import { Fragment, Mark, type Node as PMNode } from 'prosemirror-model';
import { AllSelection, EditorState, TextSelection, type Selection, type Transaction } from 'prosemirror-state';
import { redo, undo } from 'prosemirror-history';
import { CellSelection } from 'prosemirror-tables';
import { ReplaceStep, Step, type ReplaceStep as RS } from 'prosemirror-transform';
import { schema } from '../src/editor/schema';
import { toggleCase } from '../src/editor/commands';
import { MultiSelection } from '../src/editor/multi';
import { ReplaceRangesStep } from '../src/editor/replace-ranges-step';
import { createState, createView } from '../src/editor/editor';
import { replaceOne, setQuery } from '../src/editor/find';
import type { EditorView } from 'prosemirror-view';
import { replayJournal } from '../src/editor/version-history';

const M = schema.marks;

/** `perStep` forces small chunks, so the tests reach the edges between ReplaceRangesSteps. */
const chunk = vi.hoisted(() => ({ perStep: 0 }));
vi.mock('../src/editor/replace-ranges-step', async (real) => {
  const mod = await real<typeof import('../src/editor/replace-ranges-step')>();
  return { ...mod, replaceEach: (tr: Transaction, parts: readonly RS[]) => (chunk.perStep ? mod.replaceEach(tr, parts, chunk.perStep) : mod.replaceEach(tr, parts)) };
});

/**
 * Shift-F3 as it was before the one-step change, word for word, given the ranges it worked out (the selection's). It
 * made one replaceWith for each text node whose case changed.
 */
function oldToggleCase(state: EditorState, ranges: { from: number; to: number }[]): Transaction | null {
  const eachText = (doc: PMNode, rs: typeof ranges, fn: (node: PMNode, from: number, to: number, para: PMNode) => void) => {
    if (rs.length > 1 && rs.every((r, i) => !i || r.from >= rs[i - 1].to)) {
      let i = 0;
      doc.nodesBetween(rs[0].from, rs[rs.length - 1].to, (node, pos, parent) => {
        const end = pos + node.nodeSize;
        while (i < rs.length && rs[i].to <= pos) i++;
        if (i === rs.length || rs[i].from >= end) return false;
        if (node.isText && parent) for (let k = i; k < rs.length && rs[k].from < end; k++) fn(node, Math.max(rs[k].from, pos), Math.min(rs[k].to, end), parent);
        return true;
      });
      return;
    }
    for (const { from, to } of rs) doc.nodesBetween(from, to, (node, pos, parent) => {
      if (node.isText && parent) fn(node, Math.max(from, pos), Math.min(to, pos + node.nodeSize), parent);
      return true;
    });
  };
  const text = ranges.map((r) => state.doc.textBetween(r.from, r.to, ' ')).join(' ');
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (!letters) return null;
  const isUpper = letters === letters.toUpperCase();
  const words = text.split(/\s+/).filter((w) => /\p{L}/u.test(w));
  const isTitle = !isUpper && words.every((w) => { const f = w.match(/\p{L}/u)![0]; return f === f.toUpperCase(); });
  const conv = (c: string, wordStart: boolean) => {
    const out = isUpper ? (wordStart ? c.toUpperCase() : c.toLowerCase()) : isTitle ? c.toLowerCase() : c.toUpperCase();
    return out.length === 1 ? out : c;
  };
  const tr = state.tr;
  for (const r of ranges) {
    let prev = r.from > 0 ? state.doc.textBetween(r.from - 1, r.from, ' ', ' ') : ' ';
    let line: PMNode | null = null;
    eachText(state.doc, [r], (node, from, to, para) => {
      if (line && para !== line) prev = ' ';
      line = para;
      const piece = state.doc.textBetween(from, to);
      let out = '';
      for (const c of piece) { out += conv(c, prev === '' || /[\s\-–—"“([‘]/.test(prev)); prev = c; }
      if (out !== piece) tr.replaceWith(from, to, schema.text(out, node.marks));
    });
  }
  return tr.scrollIntoView();
}

function rng(seed: number) {
  return (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
}
type Rand = ReturnType<typeof rng>;
const some = <T,>(r: Rand, list: readonly T[]) => list[r(list.length)];

const POOL: Mark[] = [M.cite.create(), M.underline.create(), M.emphasis.create(), M.bold.create(), M.highlight.create({ color: 'yellow' }),
  M.size.create({ pt: 8 }), M.link.create({ href: 'https://a.org' }), M.link.create({ href: 'https://b.org' })];
// letters whose other case is longer (ß, İ, ŉ, ﬁ) or outside the BMP (𐐨), and every starting case
const WORDS = ['war', ' ', 'Plan. ', 'THE BILL', ', ', 'x', ' Growth ', 'straße ', 'İstanbul', 'ŉ', 'ﬁne', '𐐨𐐀', '"no" ', '(Quote) ', 'a-b', 'É', '12 ', '—the'];
const allCase = (r: Rand, w: string) => [w, w.toUpperCase(), w.toLowerCase()][r(3)];

function randomPara(r: Rand, cased: number): PMNode {
  const kids: PMNode[] = [];
  for (let i = r(7); i > 0; i--) {
    const marks = Array.from({ length: r(3) }, () => some(r, POOL)).reduce((set, m) => m.addToSet(set), Mark.none);
    const what = r(14);
    const word = some(r, WORDS);
    kids.push(what === 0 ? schema.nodes.hard_break.create(null, null, marks) : what === 1 ? schema.nodes.footnote.create({ content: [{ type: 'text', text: 'n' }] }, null, marks)
      : what === 2 ? schema.nodes.image.create({ src: 'https://x.org/i.png' }, null, marks) : schema.text(cased === 3 ? allCase(r, word) : [word, word.toUpperCase(), word.toLowerCase()][cased], marks));
  }
  return schema.nodes.paragraph.create({ style: r(4) ? 'normal' : some(r, ['tag', 'pocket', 'hat', 'block']) }, Fragment.fromArray(kids));
}
function randomDoc(r: Rand): PMNode {
  // most docs in one case throughout, so all three of lower, UPPER and Title come up; some mixed
  const cased = r(4), kids: PMNode[] = [];
  for (let i = 2 + r(20); i > 0; i--) {
    if (r(7)) kids.push(randomPara(r, cased));
    else kids.push(randomPara(r, cased), schema.nodes.table.create(null, [0, 1].map(() => schema.nodes.table_row.create(null, [0, 1].map(() => schema.nodes.table_cell.create(null, [randomPara(r, cased), randomPara(r, cased)]))))));
  }
  return schema.nodes.doc.create(null, [...kids, randomPara(r, cased)]);
}
function randomSelection(r: Rand, doc: PMNode): Selection {
  const size = doc.content.size, pick = () => r(size + 1);
  const kind = r(6);
  if (kind === 0) return new AllSelection(doc);
  if (kind === 1) {
    const cells: number[] = [];
    doc.descendants((n, pos) => { if (n.type === schema.nodes.table_cell) cells.push(pos); return n.type !== schema.nodes.table_cell; });
    // head before anchor: CellSelection lists the head cell's range first, out of document order
    if (cells.length >= 4) return CellSelection.create(doc, cells[3], cells[r(3)]);
  }
  if (kind === 2) return MultiSelection.create(doc, Array.from({ length: 2 + r(5) }, () => { const a = pick(); return { from: a, to: Math.min(size, a + 1 + r(30)) }; }));
  if (kind === 3) return TextSelection.near(doc.resolve(pick()));
  const a = pick(), b = pick();
  return TextSelection.between(doc.resolve(Math.min(a, b)), doc.resolve(Math.max(a, b)));
}

const same = (a: PMNode, b: PMNode) => { if (!a.eq(b)) expect(a.toJSON()).toEqual(b.toJSON()); a.check(); };
/** A state with the editor's every plugin and history, after `tr`: undo and redo work on it as in the app. */
const after = (s: EditorState, tr: Transaction) => s.apply(tr);
const step = (s: EditorState, cmd: typeof undo) => { let out = s; cmd(s, (t) => { out = s.apply(t); }); return out; };
/** Where every position of the doc goes through `cmd`'s transaction, from either side. */
const mapsOf = (s: EditorState, cmd: typeof undo) => {
  let tr: Transaction | null = null;
  cmd(s, (t) => { tr = t; });
  const out: number[] = [];
  for (let pos = 0; pos <= s.doc.content.size; pos++) out.push((tr! as Transaction).mapping.map(pos, -1), (tr! as Transaction).mapping.map(pos, 1));
  return out;
};

describe('Shift-F3 in one step against the old one step per text node', () => {
  it('random docs, selections and cases: the same doc, selection, marks, undo, redo and journal', () => {
    let bulk = 0, plain = 0, none = 0;
    try { for (let seed = 1; seed <= 500; seed++) {
      const r = rng(seed);
      chunk.perStep = seed % 3 === 0 ? 1 + r(4) : 0;
      const doc = randomDoc(r);
      let s0 = createState(doc);
      s0 = s0.apply(s0.tr.setSelection(randomSelection(r, s0.doc)));
      if (s0.selection.empty) continue; // the word at the caret: the same ranges code either way, covered below
      const ranges = s0.selection.ranges.map((x) => ({ from: x.$from.pos, to: x.$to.pos }));
      const oldTr = oldToggleCase(s0, ranges);
      let newTr: Transaction | null = null;
      const ok = toggleCase(s0, (t) => { newTr = t; });
      expect(ok, `seed ${seed}`).toBe(!!oldTr);
      if (!oldTr) { none++; continue; }
      const t = newTr! as Transaction;
      same(t.doc, oldTr.doc);
      if (t.steps.some((x) => x instanceof ReplaceRangesStep)) bulk++; else { plain++; expect(t.steps.map((x) => x.toJSON())).toEqual(oldTr.steps.map((x) => x.toJSON())); }
      const sNew = after(s0, t), sOld = after(s0, oldTr);
      same(sNew.doc, sOld.doc);
      expect(sNew.selection.toJSON(), `seed ${seed}`).toEqual(sOld.selection.toJSON());
      expect(sNew.storedMarks).toEqual(sOld.storedMarks);
      // undo, then redo, land in the same place
      const uNew = step(sNew, undo), uOld = step(sOld, undo);
      // every position moves through undo and redo as it did: Find's matches, carets and peers' cursors ride on this
      for (const [s, label] of t.docChanged ? [[sNew, 'undo'], [step(sNew, undo), 'redo']] as const : []) {
        const o = mapsOf(label === 'undo' ? sOld : step(sOld, undo), label === 'undo' ? undo : redo), n = mapsOf(s, label === 'undo' ? undo : redo);
        expect(n, `${label}, seed ${seed}`).toEqual(o);
      }
      same(uNew.doc, uOld.doc);
      same(uNew.doc, s0.doc);
      expect(uNew.selection.toJSON()).toEqual(uOld.selection.toJSON());
      const rNew = step(uNew, redo), rOld = step(uOld, redo);
      same(rNew.doc, rOld.doc);
      expect(rNew.selection.toJSON()).toEqual(rOld.selection.toJSON());
      // quick edits around it join or split the undo as they did: press twice, type then press, press then type
      const rangesOf = (s: EditorState) => s.selection.ranges.map((x) => ({ from: x.$from.pos, to: x.$to.pos }));
      const pressOld = (s: EditorState) => { const o = oldToggleCase(s, rangesOf(s)); return o ? s.apply(o) : s; };
      const pressNew = (s: EditorState) => { let o = s; toggleCase(s, (x) => { o = s.apply(x); }); return o; };
      const typeAt = (s: EditorState) => s.apply(s.tr.insertText('q', s.selection.to));
      const cases = [['press, press', pressOld, pressNew], ['type, press', (s: EditorState) => pressOld(typeAt(s)), (s: EditorState) => pressNew(typeAt(s))]] as const;
      // (where an edit leaves a caret, the old copy here can't find the word the command would)
      for (const [name, a, b] of cases.filter(([name]) => !(name === 'press, press' ? sOld : typeAt(s0)).selection.empty)) {
        const o = step(a(name === 'press, press' ? sOld : s0), undo), n = step(b(name === 'press, press' ? sNew : s0), undo);
        same(n.doc, o.doc);
        expect(n.selection.toJSON(), `${name}, seed ${seed}`).toEqual(o.selection.toJSON());
      }
      same(step(typeAt(sNew), undo).doc, step(typeAt(sOld), undo).doc);
      // typing just before or just after the selection, then Shift-F3, or the other way round: one undo lands as it did
      const typeBefore = (s: EditorState) => s.apply(s.tr.insertText('q', s.selection.from));
      for (const type of [typeBefore, typeAt]) {
        const pairs: [EditorState, EditorState, string][] = [[type(sOld), type(sNew), 'press, type']];
        if (!type(s0).selection.empty) pairs.push([pressOld(type(s0)), pressNew(type(s0)), 'type, press']);
        for (const [o, n, name] of pairs) {
          const where = `${name} ${type === typeAt ? 'after' : 'before'}, seed ${seed}`;
          expect(mapsOf(n, undo), where).toEqual(mapsOf(o, undo));
          const uo = step(o, undo), un = step(n, undo);
          same(un.doc, uo.doc);
          expect(un.selection.toJSON(), where).toEqual(uo.selection.toJSON());
        }
      }
      // the version history and crash journal replay it from JSON
      const json = JSON.parse(JSON.stringify(t.steps.map((x) => x.toJSON())));
      for (const j of json) expect(Step.fromJSON(schema, j).toJSON()).toEqual(j);
      same(replayJournal(s0.doc, [{ ts: 1, steps: json }]).doc, oldTr.doc);
    } } finally { chunk.perStep = 0; }
    // every path came up, not only the easy ones
    expect(bulk).toBeGreaterThan(50);
    expect(plain).toBeGreaterThan(50);
    expect(none).toBeGreaterThan(0);
  });

  it('cycles lower → UPPER → Title → lower over a long selection, as before', () => {
    const paras = Array.from({ length: 40 }, (_, i) => schema.nodes.paragraph.create(null, [schema.text(`the war ${i} `), schema.text('state plan', [M.underline.create()])]));
    let s = createState(schema.nodes.doc.create(null, paras));
    s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      const ranges = s.selection.ranges.map((x) => ({ from: x.$from.pos, to: x.$to.pos }));
      const old = oldToggleCase(s, ranges)!;
      toggleCase(s, (t) => { same(t.doc, old.doc); s = s.apply(t); });
      seen.push(s.doc.child(7).textContent);
    }
    expect(seen).toEqual(['THE WAR 7 STATE PLAN', 'The War 7 State Plan', 'the war 7 state plan', 'THE WAR 7 STATE PLAN']);
  });

  it('ß, whose capital is two letters, stays as it is and keeps UPPER from coming round, as before', () => {
    const paras = Array.from({ length: 30 }, () => schema.nodes.paragraph.create(null, [schema.text('die '), schema.text('straße', [M.bold.create()])]));
    let s = createState(schema.nodes.doc.create(null, paras));
    s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const old = oldToggleCase(s, s.selection.ranges.map((x) => ({ from: x.$from.pos, to: x.$to.pos })))!;
      toggleCase(s, (t) => { same(t.doc, old.doc); s = s.apply(t); });
      seen.push(s.doc.child(4).textContent);
    }
    expect(seen).toEqual(['DIE STRAßE', 'die straße', 'DIE STRAßE']);
  });

  it('the word at the caret still changes, in plain steps', () => {
    let s = createState(schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, [schema.text('a '), schema.text('gro', [M.bold.create()]), schema.text('wth b')])]));
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 5)));
    let tr: Transaction | null = null;
    toggleCase(s, (t) => { tr = t; });
    expect((tr! as Transaction).doc.textContent).toBe('a GROWTH b');
    expect((tr! as Transaction).steps.every((x) => x instanceof ReplaceStep)).toBe(true);
  });
});

describe('Find after Shift-F3 and undo', () => {
  it('Replace takes the same match as before: undo moves a match inside the changed text as one run, not node by node', () => {
    const b = M.bold.create();
    const doc = () => schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, Array.from({ length: 9 }, (_, i) => schema.text('abc ', i % 2 ? [b] : [])))]);
    const replaced = (press: (v: EditorView) => void) => {
      const view = createView(document.createElement('div'), () => {}, createState(doc()));
      view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
      press(view);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5))); // the caret moved after it
      setQuery(view, 'abc');
      undo(view.state, view.dispatch);
      replaceOne(view, 'X');
      const text = view.state.doc.textContent;
      view.destroy();
      return text;
    };
    const old = replaced((v) => v.dispatch(oldToggleCase(v.state, [{ from: 1, to: v.state.doc.content.size - 1 }])!));
    expect(replaced((v) => toggleCase(v.state, v.dispatch))).toBe(old);
  });
});

describe('Shift-F3 on a big selection', () => {
  it('one long paragraph of touching runs: still a few steps, and undo and redo move every position as before', () => {
    const b = M.bold.create();
    let s = createState(schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, Array.from({ length: 1000 }, (_, i) => schema.text('war ', i % 2 ? [b] : [])))]));
    s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
    let tr: Transaction | null = null;
    toggleCase(s, (t) => { tr = t; });
    const t = tr! as Transaction, old = oldToggleCase(s, [{ from: 0, to: s.doc.content.size }])!;
    same(t.doc, old.doc);
    expect(t.steps.length).toBe(3); // past 64 touching parts the run goes on in the joining step, and the last is its own
    const sNew = s.apply(t), sOld = s.apply(old);
    expect(mapsOf(sNew, undo)).toEqual(mapsOf(sOld, undo));
    expect(mapsOf(step(sNew, undo), redo)).toEqual(mapsOf(step(sOld, undo), redo));
  });
  it('makes a step or two, not one per text node, and undoes in one', () => {
    // three text nodes a paragraph, so 6,000 nodes change
    const paras = Array.from({ length: 2000 }, (_, i) => schema.nodes.paragraph.create(null, [schema.text(`line ${i} `), schema.text('of the', [M.underline.create()]), schema.text(' file')]));
    let s = createState(schema.nodes.doc.create(null, paras));
    s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
    let tr: Transaction | null = null;
    toggleCase(s, (t) => { tr = t; });
    const t = tr! as Transaction;
    const parts = t.steps.reduce((n, x) => n + (x instanceof ReplaceRangesStep ? x.parts.length : 1), 0);
    expect(parts).toBe(6000);
    expect(t.steps.length).toBe(5); // the first on its own, one for the middle, and the last paragraph's three touching parts
    const s1 = s.apply(t);
    expect(s1.doc.child(1999).textContent).toBe('LINE 1999 OF THE FILE');
    same(step(s1, undo).doc, s.doc);
  });
});
