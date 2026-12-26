import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Fragment, Mark, Slice, type Node as PMNode } from 'prosemirror-model';
import { AllSelection, EditorState, NodeSelection, TextSelection, type Command, type Selection, type Transaction } from 'prosemirror-state';
import { redo, undo } from 'prosemirror-history';
import { CellSelection } from 'prosemirror-tables';
import { AddMarkStep, Mapping, RemoveMarkStep, ReplaceStep, Step, StepMap, type ReplaceStep as RS } from 'prosemirror-transform';
import { createState, createView, markMap } from '../src/editor/editor';
import { replaceOne, setQuery } from '../src/editor/find';
import type { EditorView } from 'prosemirror-view';
import { redo as liveRedo, undo as liveUndo } from '../src/editor/live-hooks';
import { docOf, liveState, newBinding, seed, type Binding } from '../src/collab/live-doc';
import { schema } from '../src/editor/schema';
import { cardAround, cardAt, condense, isHeading, uncondense } from '../src/editor/commands';
import { P, pref, resetPrefs, setPref, type CondenseMode } from '../src/editor/prefs';
import { MultiSelection } from '../src/editor/multi';
import { ReplaceRangesStep } from '../src/editor/replace-ranges-step';
import { replayJournal } from '../src/editor/version-history';

const M = schema.marks;

/** `perStep` forces small chunks, so the tests reach the edges between ReplaceRangesSteps. */
const chunk = vi.hoisted(() => ({ perStep: 0, plain: 0 }));
vi.mock('../src/editor/replace-ranges-step', async (real) => {
  const mod = await real<typeof import('../src/editor/replace-ranges-step')>();
  // `plain`: fewer edits stay plain steps, so small random docs reach the one-step path too
  return { ...mod, stepGroups: (tr: Transaction, groups: readonly (readonly RS[])[]) => mod.stepGroups(tr, groups, chunk.perStep || undefined, chunk.plain || undefined) };
});
afterEach(() => { chunk.perStep = 0; chunk.plain = 0; resetPrefs(); });

// ---- Condense and uncondense as they were before the one-step change, word for word, with the helpers they used ----
type Range = { from: number; to: number };
function finish(state: EditorState, tr: Transaction, dispatch?: (tr: Transaction) => void) {
  if (dispatch) dispatch(tr.scrollIntoView());
  return true;
}
function posOfIndex(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}
const hasCite = (n: PMNode) => { let yes = false; n.forEach((c) => { if (M.cite.isInSet(c.marks)) yes = true; }); return yes; };
const isCardText = (n: PMNode) => !isHeading(n) && n.attrs.style === 'normal' && !hasCite(n);
function cardBodyRange(state: EditorState): Range | null {
  const { from, to, empty } = state.selection;
  if (!empty) {
    let text = false;
    state.doc.nodesBetween(from, to, (n, pos) => {
      if (n.isTextblock && isCardText(n) && Math.min(to, pos + 1 + n.content.size) > Math.max(from, pos + 1)) text = true;
      return !text && !n.isTextblock;
    });
    if (text) return { from, to };
  }
  const c = cardAround(state.doc, from);
  if (!c || c.start >= c.end) return null;
  return { from: posOfIndex(state.doc, c.start), to: posOfIndex(state.doc, c.end) };
}

function oldCondense(mode: CondenseMode): Command {
  return (state, dispatch) => {
    let range: Range | null;
    let citePos = -1;
    if (state.selection.empty) {
      const c = cardAround(state.doc, state.selection.from);
      if (!c || c.start >= c.end) return false;
      range = { from: posOfIndex(state.doc, c.start), to: posOfIndex(state.doc, c.end) };
      // a card's only paragraph is condensed, cite line or not
      const cite = c.end - c.start > 1 ? cardAt(state.doc, state.selection.from)?.cite : null;
      if (cite != null) citePos = posOfIndex(state.doc, cite);
    } else range = { from: state.selection.from, to: state.selection.to };

    const paras: [PMNode, number][] = [];
    state.doc.nodesBetween(range.from, range.to, (node, pos) => {
      if (node.isTextblock) { if (!isHeading(node) && pos !== citePos) paras.push([node, pos]); return false; }
      return true;
    });
    if (!paras.length) return false;
    if (!dispatch) return true; // the menus only ask if it can run

    const tr = state.tr;
    // collapse whitespace inside each paragraph; paragraphs last to first, and edits within one last to first,
    // so every offset still points at the original text (line breaks count as one placeholder char)
    for (const [node, pos] of [...paras].reverse()) {
      const text = node.textBetween(0, node.content.size, undefined, '\uFFFC');
      const edits: [number, number, string][] = [];
      for (const m of text.matchAll(/[ \t\u00a0]{2,}|\t|\u00a0/g)) edits.push([m.index!, m.index! + m[0].length, ' ']);
      const lead = text.match(/^[ \t\u00a0]+/), trail = text.match(/[ \t\u00a0]+$/);
      if (lead) { const e = edits.find((x) => x[0] === 0); if (e) e[2] = ''; else edits.push([0, lead[0].length, '']); }
      if (trail && trail.index! > 0) {
        const e = edits.find((x) => x[1] === text.length);
        if (e) e[2] = ''; else edits.push([trail.index!, text.length, '']);
      }
      edits.sort((x, y) => y[0] - x[0]);
      for (const [a, b, rep] of edits) {
        const from = pos + 1 + a, to = pos + 1 + b;
        rep ? tr.insertText(rep, from, to) : tr.delete(from, to);
      }
    }
    if (mode !== 'integrity') {
      // join consecutive paragraphs, last to first; never across a heading that sits between them
      const mapped = paras.map(([, pos]) => tr.mapping.map(pos));
      for (let i = mapped.length - 1; i > 0; i--) {
        const prevNode = tr.doc.nodeAt(mapped[i - 1]);
        const curNode = tr.doc.nodeAt(mapped[i]);
        if (!prevNode || !curNode || mapped[i - 1] + prevNode.nodeSize !== mapped[i]) continue;
        if (curNode.content.size === 0) { tr.delete(mapped[i], mapped[i] + curNode.nodeSize); continue; }
        tr.join(mapped[i]);
        const sep = mode === 'pilcrows' ? ' ¶ ' : ' ';
        if (prevNode.content.size > 0) {
          tr.insertText(sep, mapped[i] - 1);
          if (mode === 'pilcrows' && pref(P.smallPilcrows)) tr.addMark(mapped[i] - 1, mapped[i] - 1 + sep.length, M.size.create({ pt: 6 }));
        }
      }
    }
    return finish(state, tr, dispatch);
  };
}

const oldUncondense: Command = (state, dispatch) => {
  const r = cardBodyRange(state);
  if (!r) return false;
  const hits: number[] = [];
  state.doc.nodesBetween(r.from, r.to, (node, pos) => {
    if (node.isText) for (const m of node.text!.matchAll(/ ?¶ ?/g)) {
      const at = pos + m.index!;
      if (at >= r.from && at + m[0].length <= r.to) hits.push(at, m[0].length);
    }
    return true;
  });
  if (!hits.length) return false;
  const tr = state.tr;
  for (let i = hits.length - 2; i >= 0; i -= 2) {
    tr.delete(hits[i], hits[i] + hits[i + 1]);
    tr.split(hits[i]);
  }
  return finish(state, tr, dispatch);
};

// ---- random docs, heavy on whitespace, seams, empty paragraphs, headings, cites and ¶ marks ----
function rng(seed: number) {
  return (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
}
type Rand = ReturnType<typeof rng>;
const some = <T,>(r: Rand, list: readonly T[]) => list[r(list.length)];
const POOL: Mark[] = [M.underline.create(), M.emphasis.create(), M.bold.create(), M.highlight.create({ color: 'yellow' }),
  M.size.create({ pt: 8 }), M.size.create({ pt: 11 }), M.link.create({ href: 'https://a.org' }), M.link.create({ href: 'https://b.org' })];
const WORDS = ['war', ' ', '  ', '\t', '\u00a0', ' \t ', 'plan', ' ¶ ', '¶', ' ¶', '¶ ', 'x', '   ', 'growth ', ' the', 'a\u00a0b'];

function randomPara(r: Rand, style?: string): PMNode {
  const kids: PMNode[] = [];
  const cite = r(8) === 0;
  for (let i = r(4) ? r(7) : 0; i > 0; i--) {
    let marks = Array.from({ length: r(3) }, () => some(r, POOL)).reduce((set, m) => m.addToSet(set), Mark.none);
    if (cite) marks = M.cite.create().addToSet(marks);
    const what = r(16);
    kids.push(what === 0 ? schema.nodes.hard_break.create(null, null, marks) : what === 1 ? schema.nodes.footnote.create({ content: [{ type: 'text', text: 'n' }] }, null, marks)
      : what === 2 ? schema.nodes.image.create({ src: 'https://x.org/i.png' }, null, marks) : schema.text(some(r, WORDS), marks));
  }
  const s = style ?? (r(6) ? 'normal' : some(r, ['tag', 'undertag', 'analytic', 'block', 'pocket', 'hat']));
  return schema.nodes.paragraph.create({ style: s, ...(r(5) ? {} : { indent: 1 }) }, Fragment.fromArray(kids));
}
function randomDoc(r: Rand): PMNode {
  const kids: PMNode[] = [schema.nodes.paragraph.create({ style: some(r, ['tag', 'block', 'analytic']) }, schema.text('Head'))];
  for (let i = 2 + r(16); i > 0; i--) {
    if (r(12)) kids.push(randomPara(r));
    // (a paragraph after each table: the table plugin puts one between two tables)
    else kids.push(randomPara(r), schema.nodes.table.create(null, [0, 1].map(() => schema.nodes.table_row.create(null, [0, 1].map(() => schema.nodes.table_cell.create(null, [randomPara(r, 'normal'), randomPara(r, 'normal'), randomPara(r)]))))), randomPara(r));
  }
  // the table plugin puts a paragraph after a table that ends the doc, in the first transaction (undo too)
  return schema.nodes.doc.create(null, [...kids, randomPara(r, 'normal')]);
}
/** Ends often sit in whitespace and at seams between paragraphs: where the old and new orders could part. */
function spot(r: Rand, doc: PMNode): number {
  const size = doc.content.size;
  if (r(3)) return r(size + 1);
  const spots: number[] = [];
  doc.descendants((n, pos) => {
    if (n.isTextblock) spots.push(pos, pos + 1, pos + n.nodeSize - 1, pos + n.nodeSize);
    if (n.isText) for (const m of n.text!.matchAll(/[ \t\u00a0¶]/g)) spots.push(pos + m.index!, pos + m.index! + 1);
    return true;
  });
  return spots.length ? Math.min(size, some(r, spots)) : r(size + 1);
}
function randomSelection(r: Rand, doc: PMNode): Selection {
  const kind = r(9);
  if (kind === 0) return new AllSelection(doc);
  if (kind === 1) {
    const cells: number[] = [];
    doc.descendants((n, pos) => { if (n.type === schema.nodes.table_cell) cells.push(pos); return n.type !== schema.nodes.table_cell; });
    if (cells.length >= 4) return CellSelection.create(doc, cells[3], cells[r(3)]);
  }
  if (kind === 2) {
    const pics: number[] = [];
    doc.descendants((n, pos) => { if (n.type === schema.nodes.image) pics.push(pos); return true; });
    if (pics.length) return NodeSelection.create(doc, some(r, pics));
  }
  if (kind === 3) return MultiSelection.create(doc, Array.from({ length: 2 + r(3) }, () => { const a = spot(r, doc); return { from: a, to: Math.min(doc.content.size, a + 1 + r(30)) }; }));
  if (kind <= 5) return TextSelection.near(doc.resolve(spot(r, doc)));
  const a = spot(r, doc), b = spot(r, doc);
  return TextSelection.between(doc.resolve(Math.min(a, b)), doc.resolve(Math.max(a, b)));
}

const same = (a: PMNode, b: PMNode, why = '') => { if (!a.eq(b)) expect(a.toJSON(), why).toEqual(b.toJSON()); a.check(); };
const step = (s: EditorState, cmd: Command) => { let out = s; cmd(s, (t) => { out = s.apply(t); }); return out; };
const capture = (cmd: Command, s: EditorState) => { let tr: Transaction | null = null; const ok = cmd(s, (t) => { tr = t; }); return { ok, tr: tr as Transaction | null }; };
const mapped = (tr: Transaction, size: number) => {
  const out: string[] = [];
  for (let pos = 0; pos <= size; pos++) for (const assoc of [-1, 1]) {
    const m = tr.mapping.mapResult(pos, assoc);
    out.push(`${pos}${assoc}:${m.pos}${m.deleted ? 'd' : ''}${m.deletedBefore ? 'b' : ''}${m.deletedAfter ? 'a' : ''}${m.deletedAcross ? 'x' : ''}`);
  }
  return out;
};
/** Where every position of the doc goes through `cmd`'s transaction, from either side (empty when it does nothing). */
const mapsOf = (s: EditorState, cmd: Command) => {
  let tr: Transaction | null = null;
  cmd(s, (t) => { tr = t; });
  const out: number[] = [];
  if (tr) for (let pos = 0; pos <= s.doc.content.size; pos++) out.push((tr as Transaction).mapping.map(pos, -1), (tr as Transaction).mapping.map(pos, 1));
  return out;
};
const isMark = (s: Step) => s instanceof AddMarkStep || s instanceof RemoveMarkStep;

/** Everything a user or a plugin could see of `cmd` against `old` on `s0`: true if a step was made at all. */
function compare(name: string, s0: EditorState, cmd: Command, old: Command) {
  const o = capture(old, s0), n = capture(cmd, s0);
  expect(n.ok, name).toBe(o.ok);
  expect(cmd(s0), name).toBe(old(s0)); // no dispatch: only asks
  if (!o.tr) { expect(n.tr, name).toBe(null); return 'none'; }
  const t = n.tr!, ot = o.tr;
  same(t.doc, ot.doc, name);
  expect(mapped(t, s0.doc.content.size), name).toEqual(mapped(ot, s0.doc.content.size));
  expect(t.scrolledIntoView, name).toBe(true);
  const bulk = t.steps.some((x) => x instanceof ReplaceRangesStep);
  // a few edits stay the very steps it made (but the 6 pt mark rides in the separator, so its mark steps are gone)
  if (!bulk && !ot.steps.some(isMark)) expect(t.steps.map((x) => x.toJSON()), name).toEqual(ot.steps.filter((x) => !isMark(x)).map((x) => x.toJSON()));
  // undo history joins an edit to the one before by the first map of one and the last non-empty map of the other
  const ranges = (m: { forEach: (f: (a: number, b: number, c: number, d: number) => void) => void }) => { const out: number[] = []; m.forEach((a, b, c, d) => out.push(a, b, c, d)); return out; };
  const lastMap = (x: Transaction) => { for (let i = x.mapping.maps.length - 1; i >= 0; i--) { const r = ranges(x.mapping.maps[i]); if (r.length) return r; } return []; };
  if (ot.steps.length) expect(ranges(t.mapping.maps[0]), name).toEqual(ranges(ot.mapping.maps[0]));
  expect(lastMap(t), name).toEqual(lastMap(ot));
  const sNew = s0.apply(t), sOld = s0.apply(ot);
  same(sNew.doc, sOld.doc, name);
  expect(sNew.selection.toJSON(), name).toEqual(sOld.selection.toJSON());
  expect(sNew.storedMarks, name).toEqual(sOld.storedMarks);
  // every position moves through undo and redo as it did: Find's matches, carets and peers' cursors ride on this
  if (ot.docChanged) {
    expect(mapsOf(sNew, undo), `${name} undo map`).toEqual(mapsOf(sOld, undo));
    expect(mapsOf(step(sNew, undo), redo), `${name} redo map`).toEqual(mapsOf(step(sOld, undo), redo));
  }
  const uNew = step(sNew, undo), uOld = step(sOld, undo);
  same(uNew.doc, uOld.doc, name);
  same(uNew.doc, s0.doc, name);
  expect(uNew.selection.toJSON(), name).toEqual(uOld.selection.toJSON());
  const rNew = step(uNew, redo), rOld = step(uOld, redo);
  same(rNew.doc, rOld.doc, name);
  expect(rNew.selection.toJSON(), name).toEqual(rOld.selection.toJSON());
  // quick edits around it join its undo or don't, as before: press twice, type then press, press then type
  const typeAt = (s: EditorState) => s.apply(s.tr.insertText('q', s.selection.to));
  const twice = (c: Command) => (s: EditorState) => step(step(s, c), c);
  for (const [what, a, b] of [['press twice', twice(old), twice(cmd)], ['type, press', (s: EditorState) => step(typeAt(s), old), (s: EditorState) => step(typeAt(s), cmd)],
    ['press, type', (s: EditorState) => typeAt(step(s, old)), (s: EditorState) => typeAt(step(s, cmd))]] as const) {
    const x = b(s0), y = a(s0);
    same(x.doc, y.doc, `${name} ${what}`);
    const ux = step(x, undo), uy = step(y, undo);
    same(ux.doc, uy.doc, `${name} ${what} undo`);
    expect(ux.selection.toJSON(), `${name} ${what}`).toEqual(uy.selection.toJSON());
  }
  // typing just before or just after what it covers, then the command, or the other way round: one undo lands as it did
  const typeBefore = (s: EditorState) => s.apply(s.tr.insertText('q', s.selection.from));
  for (const type of [typeBefore, typeAt]) {
    for (const [o, n, what] of [[type(sOld), type(sNew), 'press, type'], [step(type(s0), old), step(type(s0), cmd), 'type, press']] as const) {
      const where = `${name} ${what} ${type === typeAt ? 'after' : 'before'}`;
      same(n.doc, o.doc, where);
      if (o.doc.eq(s0.doc) && n.doc.eq(s0.doc)) continue;
      expect(mapsOf(n, undo), where).toEqual(mapsOf(o, undo));
      const uo = step(o, undo), un = step(n, undo);
      same(un.doc, uo.doc, where);
      expect(un.selection.toJSON(), where).toEqual(uo.selection.toJSON());
    }
  }
  // the version history and crash journal replay it from JSON
  const json = JSON.parse(JSON.stringify(t.steps.map((x) => x.toJSON())));
  for (const j of json) expect(Step.fromJSON(schema, j).toJSON()).toEqual(j);
  same(replayJournal(s0.doc, [{ ts: 1, steps: json }]).doc, ot.doc, name);
  return bulk ? 'bulk' : 'plain';
}

describe('Condense in a few steps against the old one step per edit', () => {
  it('random docs, selections, modes and stored marks: the same doc, mapping, selection, undo, redo, grouping and journal', () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 600; seed++) {
      const r = rng(seed);
      chunk.perStep = seed % 3 === 0 ? 1 + r(4) : 0;
      chunk.plain = seed % 4 ? 8 : 0;
      const mode = some(r, ['integrity', 'merge', 'pilcrows'] as const);
      setPref(P.smallPilcrows, !!r(2));
      let s0 = createState(randomDoc(r));
      s0 = s0.apply(s0.tr.setSelection(randomSelection(r, s0.doc)));
      // a mark switched on at the caret: the first edit typed takes it
      if (s0.selection.empty && r(2)) s0 = s0.apply(s0.tr.setStoredMarks(some(r, POOL).addToSet([M.bold.create()])));
      const kind = compare(`seed ${seed} ${mode}`, s0, condense(mode), oldCondense(mode));
      const key = `${kind}${s0.selection.empty ? ' caret' : ''}${s0.storedMarks ? ' stored' : ''}`;
      seen[key] = (seen[key] ?? 0) + 1;
    }
    // every path came up, not only the easy ones
    for (const key of ['bulk', 'plain', 'bulk caret', 'plain caret', 'bulk caret stored']) expect(seen[key] ?? 0, `${key} in ${JSON.stringify(seen)}`).toBeGreaterThan(20);
    expect(seen.none ?? 0).toBeGreaterThan(5);
  });

  it('uncondense, the same way', () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed * 7919);
      chunk.perStep = seed % 3 === 0 ? 1 + r(4) : 0;
      chunk.plain = seed % 4 ? 8 : 0;
      let s0 = createState(randomDoc(r));
      s0 = s0.apply(s0.tr.setSelection(randomSelection(r, s0.doc)));
      const kind = compare(`seed ${seed}`, s0, uncondense, oldUncondense);
      seen[kind] = (seen[kind] ?? 0) + 1;
    }
    for (const key of ['bulk', 'plain', 'none']) expect(seen[key] ?? 0, `${key} in ${JSON.stringify(seen)}`).toBeGreaterThan(20);
  });

  it('condense with pilcrows, then uncondense, as before', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 104729);
      chunk.plain = seed % 2 ? 8 : 0;
      let s0 = createState(randomDoc(r));
      s0 = s0.apply(s0.tr.setSelection(new AllSelection(s0.doc)));
      const a = step(s0, condense('pilcrows')), b = step(s0, oldCondense('pilcrows'));
      same(a.doc, b.doc);
      // a fresh history, so its undo is only the uncondense
      const sel = (s: EditorState) => { const f = createState(s.doc); return f.apply(f.tr.setSelection(new AllSelection(f.doc))); };
      compare(`seed ${seed}`, sel(a), uncondense, oldUncondense);
    }
  });
});

// ---- the work done, counted: one pass, not one copy of the paragraph list per edit ----
const bigCard = (n: number) => schema.nodes.doc.create(null, [
  schema.nodes.paragraph.create({ style: 'tag' }, schema.text('Tag')),
  ...Array.from({ length: n }, (_, i) => schema.nodes.paragraph.create(null, [schema.text(`  line ${i}  of the`), schema.text(' pdf  text ', [M.underline.create()])])),
  schema.nodes.paragraph.create({ style: 'tag' }, schema.text('Next')),
]);
function countApplies<T>(fn: () => T): [T, number] {
  const real = ReplaceStep.prototype.apply;
  let calls = 0;
  ReplaceStep.prototype.apply = function (this: ReplaceStep, doc: PMNode) { calls++; return real.call(this, doc); };
  try { return [fn(), calls]; } finally { ReplaceStep.prototype.apply = real; }
}

/** Plain steps at either end: one edit, with the one touching it (a join and its separator, a split and its delete). */
const ENDS = 4;
describe('Condense on a big card', () => {
  for (const mode of ['merge', 'pilcrows', 'integrity'] as const) {
    it(`${mode}: undo and redo move every position as the old command's did`, () => {
      let s = createState(bigCard(300));
      s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 5)));
      const sNew = step(s, condense(mode)), sOld = step(s, oldCondense(mode));
      expect(mapsOf(sNew, undo)).toEqual(mapsOf(sOld, undo));
      expect(mapsOf(step(sNew, undo), redo)).toEqual(mapsOf(step(sOld, undo), redo));
    });
  }

  it('Find, then undo, then Replace takes the same match as with the old command', () => {
    const replaced = (press: Command, mode: CondenseMode) => {
      const view = createView(document.body.appendChild(document.createElement('div')), () => {}, createState(bigCard(60)));
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)));
      press(view.state, view.dispatch);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 9)));
      setQuery(view, mode === 'integrity' ? 'line 3' : 'the pdf');
      undo(view.state, view.dispatch);
      replaceOne(view, 'X');
      const text = view.state.doc.textContent;
      view.destroy();
      return text;
    };
    for (const mode of ['merge', 'pilcrows', 'integrity'] as const) {
      const old = replaced(oldCondense(mode), mode);
      expect(old).toContain('X');
      expect(replaced(condense(mode), mode)).toBe(old);
    }
  });

  for (const mode of ['merge', 'pilcrows', 'integrity'] as const) {
    it(`${mode}: a few steps and plain ReplaceStep applies, for it and its undo, not one per paragraph`, () => {
      let s = createState(bigCard(2000));
      s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 5)));
      const [s1, calls] = countApplies(() => step(s, condense(mode)));
      expect(calls).toBeLessThanOrEqual(ENDS);
      expect(s1.doc.childCount).toBe(mode === 'integrity' ? 2002 : 4);
      same(s1.doc, step(s, oldCondense(mode)).doc);
      const [s2, undoCalls] = countApplies(() => step(s1, undo));
      expect(undoCalls).toBeLessThanOrEqual(ENDS);
      same(s2.doc, s.doc);
      const [s3, redoCalls] = countApplies(() => step(s2, redo));
      expect(redoCalls).toBeLessThanOrEqual(ENDS);
      same(s3.doc, s1.doc);
    });
  }

  it('uncondense: the same', () => {
    const one = schema.nodes.paragraph.create(null, Array.from({ length: 2000 }, (_, i) => schema.text(`line ${i} ¶ `)));
    let s = createState(schema.nodes.doc.create(null, [schema.nodes.paragraph.create({ style: 'tag' }, schema.text('Tag')), one]));
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 8)));
    const [s1, calls] = countApplies(() => step(s, uncondense));
    expect(calls).toBeLessThanOrEqual(ENDS);
    expect(s1.doc.childCount).toBe(2002);
    same(s1.doc, step(s, oldUncondense).doc);
    const [s2, undoCalls] = countApplies(() => step(s1, undo));
    expect(undoCalls).toBeLessThanOrEqual(ENDS);
    same(s2.doc, s.doc);
  });

  it('a step that joins keeps every paragraph it skips the same object', () => {
    let s = createState(bigCard(50));
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, s.doc.child(0).nodeSize + s.doc.child(1).nodeSize + 3, s.doc.child(0).nodeSize + s.doc.child(1).nodeSize + s.doc.child(2).nodeSize + 3)));
    const s1 = step(s, condense('merge'));
    expect(s1.doc.childCount).toBe(51);
    for (let i = 3; i < 51; i++) expect(s1.doc.child(i)).toBe(s.doc.child(i + 1));
  });
});

describe('ReplaceRangesStep maps as its parts did one at a time', () => {
  it('from the last part back, from the first one on (its undo), and both inverted, where parts touch too', () => {
    const where = (m: { mapResult: (p: number, a: number) => { pos: number; deleted: boolean } }, size: number) => {
      const out: string[] = [];
      for (let pos = 0; pos <= size; pos++) for (const a of [-1, 1]) { const r = m.mapResult(pos, a); out.push(`${pos}${a}:${r.pos}${r.deleted ? 'd' : ''}`); }
      return out;
    };
    for (let seed = 1; seed <= 2000; seed++) {
      const r = rng(seed * 31);
      const parts: ReplaceStep[] = [];
      let at = r(3);
      for (let k = 1 + r(6); k > 0; k--) {
        const len = r(3), size = r(3);
        parts.push(new ReplaceStep(at, at + len, size ? new Slice(Fragment.from(schema.text('x'.repeat(size))), 0, 0) : Slice.empty));
        at += len + (r(2) ? 0 : 1 + r(2)); // half of them touch the one before
      }
      const size = at + 3;
      for (const first of [false, true]) {
        const step = new ReplaceRangesStep(parts, undefined, undefined, false, first);
        // one at a time: from the last back in the doc's own positions, or from the first on past the ones before
        const seq = new Mapping();
        if (first) { let shift = 0; for (const p of parts) { seq.appendMap(new StepMap([p.from + shift, p.to - p.from, p.slice.size])); shift += p.slice.size - (p.to - p.from); } }
        else for (let i = parts.length - 1; i >= 0; i--) seq.appendMap(new StepMap([parts[i].from, parts[i].to - parts[i].from, parts[i].slice.size]));
        const grown = parts.reduce((n, p) => n + p.slice.size - (p.to - p.from), 0);
        const why = `seed ${seed} first ${first} ${JSON.stringify(parts.map((p) => [p.from, p.to, p.slice.size]))}`;
        expect(where(step.getMap(), size), why).toEqual(where(seq, size));
        expect(where(step.getMap().invert(), size + grown), `${why} inverted`).toEqual(where(seq.invert(), size + grown));
      }
    }
  });

  it('its undo maps as the undo of one step each: a join beside the separator put in its place', () => {
    // a join, then a space where the two paragraphs met, from the last back: the undo puts the space's end back first
    const doc = schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, schema.text('ab')), schema.nodes.paragraph.create(null, schema.text('cd'))]);
    const parts = [new ReplaceStep(3, 3, new Slice(Fragment.from(schema.text(' ')), 0, 0)), new ReplaceStep(3, 5, Slice.empty, true)];
    const step = new ReplaceRangesStep(parts), back = step.invert(doc);
    const seq = new Mapping([new StepMap([3, 1, 0]), new StepMap([3, 0, 2])]); // the space out, then the paragraphs apart
    const after = step.apply(doc).doc!;
    expect(back.apply(after).doc!.eq(doc)).toBe(true);
    for (let pos = 0; pos <= after.content.size; pos++) for (const a of [-1, 1]) expect(back.getMap().map(pos, a), `${pos} ${a}`).toBe(seq.map(pos, a));
    // and back from JSON, as the version history keeps an undo
    expect((Step.fromJSON(schema, back.toJSON()) as ReplaceRangesStep).getMap().map(3, 1)).toBe(seq.map(3, 1));
  });
});

describe('ReplaceRangesStep: joins and splits in one pass give ProseMirror\'s own result', () => {
  it('random joins, splits, block inserts and deletes against one ReplaceStep at a time', () => {
    let fast = 0, refused = 0;
    for (let seed = 1; seed <= 1000; seed++) {
      const r = rng(seed * 31337);
      const doc = randomDoc(r);
      // the gaps between and inside paragraphs, in order, each made into a part of some shape
      const spots: { pos: number; inside: PMNode | null; start: number }[] = [];
      doc.descendants((n, pos) => {
        // the gap before each block too, and after the last in its parent
        spots.push({ pos, inside: null, start: pos });
        if (n.isTextblock) { for (let k = 0; k <= n.content.size; k++) spots.push({ pos: pos + 1 + k, inside: n, start: pos + 1 }); spots.push({ pos: pos + n.nodeSize, inside: null, start: pos }); return false; }
        return true;
      });
      spots.sort((x, y) => x.pos - y.pos || (x.inside ? 1 : 0) - (y.inside ? 1 : 0));
      const parts: ReplaceStep[] = [];
      let end = 0;
      for (const sp of spots) {
        if (sp.pos < end || r(5) || (!sp.inside && r(3))) continue;
        const para = sp.inside ?? schema.nodes.paragraph.create();
        // shapes PM refuses in places (blocks in text, joins with no paragraph after): now and then, so most sets still apply
        const kind = sp.inside ? (r(8) ? r(4) : 4 + r(2)) : r(3) ? 2 : 4 + r(2);
        if (kind === 4) parts.push(new ReplaceStep(sp.pos, sp.pos, new Slice(Fragment.from(randomPara(r, 'normal')), r(2), r(2))));
        else if (kind === 5) parts.push(new ReplaceStep(sp.pos, sp.pos + 2, Slice.empty, true)); // a join, if a paragraph ends here
        else if (kind === 0) parts.push(new ReplaceStep(sp.pos, sp.pos, new Slice(Fragment.from([para.copy(), schema.nodes.paragraph.create({ style: 'undertag' })]), 1, 1), true));
        else if (kind === 1) parts.push(new ReplaceStep(sp.pos, sp.pos, new Slice(Fragment.from(schema.text('¶', [some(r, POOL)])), 0, 0)));
        else {
          // to some later gap: within the paragraph, or into one after it (joining)
          // mostly gaps of the same kind (text to text, block to block), so ProseMirror takes most sets
          const later = spots.filter((x) => x.pos >= sp.pos && x.pos <= sp.pos + 30 && (!!x.inside === !!sp.inside || !r(20)));
          const to = some(r, later).pos;
          parts.push(new ReplaceStep(sp.pos, to, kind === 2 ? Slice.empty : new Slice(Fragment.from(schema.text('j')), 0, 0)));
        }
        end = parts[parts.length - 1].to;
      }
      if (!parts.length) continue;
      let slow: PMNode | null = doc;
      for (let i = parts.length - 1; i >= 0 && slow; i--) slow = parts[i].apply(slow).doc;
      const step = new ReplaceRangesStep(parts);
      const [res, calls] = countApplies(() => step.apply(doc));
      if (!slow) { expect(res.doc, `seed ${seed}`).toBe(null); refused++; continue; }
      same(res.doc!, slow, `seed ${seed}`);
      if (!calls) fast++;
      // and the undo puts it back
      same(step.invert(doc).apply(res.doc!).doc!, doc, `seed ${seed} undo`);
    }
    expect(fast).toBeGreaterThan(100);
    expect(refused).toBeGreaterThan(20);
  });

  it('a part from inside a table to after it fails as ProseMirror does, not dropping the edit in the table', () => {
    const { table, table_row, table_cell, paragraph } = schema.nodes;
    const doc = schema.nodes.doc.create(null, [table.create(null, table_row.create(null, table_cell.create(null, paragraph.create(null, schema.text('ab'))))), paragraph.create(null, schema.text('cd'))]);
    const parts = [new ReplaceStep(4, 5, Slice.empty), new ReplaceStep(5, 10, Slice.empty)];
    expect(parts[1].apply(doc).doc).toBe(null);
    expect(new ReplaceRangesStep(parts).apply(doc).doc).toBe(null);
  });
});

// ---- live: two editors bound to Loro, updates held until flush (local exchange only, no relay) ----
describe('live: Condense beside what the other person typed meanwhile', () => {
  beforeAll(() => {
    Object.assign(document, { elementFromPoint: () => null });
    const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => zero as DOMRect;
    Element.prototype.scrollIntoView = () => {};
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  });
  type Side = { b: Binding; view: EditorView; out: Uint8Array[] };
  const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));
  const views: EditorView[] = [];
  afterEach(() => { for (const v of views.splice(0)) v.destroy(); document.body.innerHTML = ''; });
  const mount = (b: Binding, doc: PMNode, name: string): Side => {
    const out: Uint8Array[] = [];
    b.doc.subscribeLocalUpdates((u) => out.push(u));
    const el = document.body.appendChild(document.createElement('div'));
    const view = createView(el, () => {}, liveState(createState(doc), b, { name, color: '#3b82f6' }));
    views.push(view);
    return { b, view, out };
  };
  const flush = async (...s: Side[]) => {
    for (let round = 0; round < 3; round++) {
      for (const from of s) { const batch = from.out.splice(0); for (const to of s) if (to !== from) for (const u of batch) to.b.doc.import(u); }
      await tick();
    }
    await tick();
  };
  const pair = async (doc: PMNode) => {
    const hb = newBinding(); hb.doc.setPeerId(1n); seed(hb, doc);
    const jb = newBinding(); jb.doc.setPeerId(2n); jb.doc.import(hb.doc.export({ mode: 'snapshot' }));
    const A = mount(hb, doc, 'Avery'), B = mount(jb, docOf(jb)!, 'Blake');
    await tick();
    await flush(A, B);
    return { A, B };
  };
  const at = (v: EditorView, text: string) => {
    let found = -1;
    v.state.doc.descendants((n, pos) => { if (found < 0 && n.isTextblock && n.textContent.includes(text)) found = pos + 1 + n.textContent.indexOf(text); return found < 0; });
    return found;
  };
  const P = (style: string, text: string) => schema.node('paragraph', { style }, text ? [schema.text(text)] : []);
  const doc = () => schema.node('doc', null, [P('tag', 'Tag'), P('normal', 'Smith 24'),
    ...Array.from({ length: 60 }, (_, i) => i % 9 === 4 ? P('normal', '') : P('normal', `  line ${i}   of  the\ttext `)), P('tag', 'Next'), P('normal', 'untouched')]);

  /** A condenses the card body while B types inside a paragraph A merges and in one A leaves alone; then undo and redo. */
  async function scene(cmd: Command, mode: 'caret' | 'select') {
    const { A, B } = await pair(doc());
    const v = A.view;
    if (mode === 'select') v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, at(v, 'line 2 ') + 2, at(v, 'line 58') + 3)));
    else v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, at(v, 'line 30') + 2)));
    cmd(v.state, v.dispatch, v);
    B.view.dispatch(B.view.state.tr.setSelection(TextSelection.create(B.view.state.doc, at(B.view, 'line 30') + 4)));
    for (const ch of ' (B)') B.view.dispatch(B.view.state.tr.insertText(ch));
    B.view.dispatch(B.view.state.tr.insertText('!', at(B.view, 'untouched') + 9));
    await flush(A, B);
    const seen = [markMap(A.view.state.doc), markMap(B.view.state.doc), JSON.stringify(B.view.state.selection.toJSON()), JSON.stringify(A.view.state.selection.toJSON())];
    for (const c of [liveUndo, liveRedo, liveUndo]) {
      c(A.view.state, A.view.dispatch, A.view);
      await tick(10);
      await flush(A, B);
      seen.push(markMap(A.view.state.doc), markMap(B.view.state.doc), JSON.stringify(B.view.state.selection.toJSON()));
    }
    return seen;
  }

  for (const mode of ['caret', 'select'] as const) {
    for (const how of ['merge', 'pilcrows', 'integrity'] as const) {
      it(`${how}, ${mode === 'caret' ? 'the card at the caret' : 'a selection'}: both sides end the same as with the old command`, async () => {
        const now = await scene(condense(how), mode), before = await scene(oldCondense(how), mode);
        expect(now).toEqual(before);
        for (const i of [0, 4, 7, 10]) expect(now[i + 1]).toBe(now[i]); // both peers agree, after it and each undo and redo
        expect(now[4]).not.toBe(now[0]);
        // (what B typed inside a paragraph the merge takes away is kept or lost just as it was: lost when merging the card at the caret)
        expect(now[0]).toContain('untouched!');
      });
    }
  }
});
