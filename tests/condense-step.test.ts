import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Fragment, Mark, Slice, type Node as PMNode } from 'prosemirror-model';
import { AllSelection, EditorState, NodeSelection, TextSelection, type Command, type Selection, type Transaction } from 'prosemirror-state';
import { redo, undo } from 'prosemirror-history';
import { CellSelection } from 'prosemirror-tables';
import { Step } from 'prosemirror-transform';
import { createState, createView, markMap } from '../src/editor/editor';
import { findInfo, replaceOne, setQuery } from '../src/editor/find';
import { cardLinksKey } from '../src/editor/card-links';
import { validReferences } from '../src/editor/card-tools/reference';
import type { DecorationSet, EditorView } from 'prosemirror-view';
import { redo as liveRedo, undo as liveUndo } from '../src/editor/live-hooks';
import { docOf, liveState, newBinding, seed, type Binding } from '../src/collab/live-doc';
import { schema } from '../src/editor/schema';
import { cardAround, cardAt, condense, isHeading, uncondense } from '../src/editor/commands';
import { P, pref, resetPrefs, setPref, type CondenseMode } from '../src/editor/prefs';
import { MultiSelection } from '../src/editor/multi';
import { replayJournal } from '../src/editor/version-history';

const M = schema.marks;

afterEach(() => { resetPrefs(); });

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
const trOf = (s: EditorState, cmd: Command) => capture(cmd, s).tr;
/** Every position of a doc of `size` goes through `n` exactly as through `o`, from either side, deleted or not. */
function sameMoves(n: Transaction | null, o: Transaction | null, size: number, why: string) {
  expect(!!n, why).toBe(!!o);
  if (n && o) expect(mapped(n, size), why).toEqual(mapped(o, size));
}
/** Every top-level block the old command left the very same object is the same object here too. */
function sameNodes(n: PMNode, o: PMNode, before: PMNode, why: string) {
  const kept = new Set<PMNode>();
  before.forEach((c) => kept.add(c));
  o.forEach((c, _, i) => { if (kept.has(c)) expect(n.child(i), `${why}: block ${i}`).toBe(c); });
}
/** Everything a user or a plugin could see of `cmd` against `old` on `s0`: true if a step was made at all. */
function compare(name: string, s0: EditorState, cmd: Command, old: Command) {
  const o = capture(old, s0), n = capture(cmd, s0);
  expect(n.ok, name).toBe(o.ok);
  expect(cmd(s0), name).toBe(old(s0)); // no dispatch: only asks
  if (!o.tr) { expect(n.tr, name).toBe(null); return 'none'; }
  const t = n.tr!, ot = o.tr;
  same(t.doc, ot.doc, name);
  sameNodes(t.doc, ot.doc, s0.doc, name);
  const bulk = t.steps.length < ot.steps.length;
  sameMoves(t, ot, s0.doc.content.size, name);
  expect(t.selectionSet, name).toBe(ot.selectionSet);
  expect(t.scrolledIntoView, name).toBe(true);
  // a few edits stay the very steps it made
  if (!bulk) expect(t.steps.map((x) => x.toJSON()), name).toEqual(ot.steps.map((x) => x.toJSON()));
  // undo history joins an edit to the one before by the first map of one and the last non-empty map of the other
  const ranges = (m: { forEach: (f: (a: number, b: number, c: number, d: number) => void) => void }) => { const out: number[] = []; m.forEach((a, b, c, d) => out.push(a, b, c, d)); return out; };
  const lastMap = (x: Transaction) => { for (let i = x.mapping.maps.length - 1; i >= 0; i--) { const r = ranges(x.mapping.maps[i]); if (r.length) return r; } return []; };
  if (ot.steps.length) expect(ranges(t.mapping.maps[0]), name).toEqual(ranges(ot.mapping.maps[0]));
  expect(lastMap(t), name).toEqual(lastMap(ot));
  const sNew = s0.apply(t), sOld = s0.apply(ot);
  same(sNew.doc, sOld.doc, name);
  expect(sNew.selection.toJSON(), name).toEqual(sOld.selection.toJSON());
  expect(sNew.storedMarks, name).toEqual(sOld.storedMarks);
  // positions move through undo and redo exactly as they did, and what neither touches stays the same object
  if (ot.docChanged) {
    sameMoves(trOf(sNew, undo), trOf(sOld, undo), sNew.doc.content.size, `${name} undo map`);
    sameMoves(trOf(step(sNew, undo), redo), trOf(step(sOld, undo), redo), s0.doc.content.size, `${name} redo map`);
  }
  const uNew = step(sNew, undo), uOld = step(sOld, undo);
  same(uNew.doc, uOld.doc, name);
  same(uNew.doc, s0.doc, name);
  sameNodes(uNew.doc, uOld.doc, sNew.doc, `${name} undo`);
  expect(uNew.selection.toJSON(), name).toEqual(uOld.selection.toJSON());
  const rNew = step(uNew, redo), rOld = step(uOld, redo);
  same(rNew.doc, rOld.doc, name);
  sameNodes(rNew.doc, rOld.doc, uNew.doc, `${name} redo`);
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
    const typed = type(s0);
    for (const [o, n, what] of [[type(sOld), type(sNew), 'press, type'], [step(typed, old), step(typed, cmd), 'type, press']] as const) {
      const where = `${name} ${what} ${type === typeAt ? 'after' : 'before'}`;
      same(n.doc, o.doc, where);
      if (o.doc.eq(s0.doc) && n.doc.eq(s0.doc)) continue;
      sameMoves(trOf(n, undo), trOf(o, undo), n.doc.content.size, where);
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

/**
 * Outside a live doc (which has no prosemirror-history), what changes the doc outside the history between the command
 * and its undo is a picture finishing its embed: the image node swapped for one with its data (and the same swap in a
 * linked copy of it). Undo and redo after it end as with the old command, and move every position the same way.
 * Returns whether there was a picture to embed.
 */
function between(name: string, s0: EditorState, cmd: Command, old: Command, r: Rand) {
  const sNew = step(s0, cmd), sOld = step(s0, old);
  if (sOld.doc.eq(s0.doc)) return false;
  const pics: number[] = [];
  sOld.doc.descendants((n, pos) => { if (n.type === schema.nodes.image) pics.push(pos); return true; });
  if (!pics.length) return false;
  // drawn once on the old command's doc (the same as the new one's), then the very same steps on both
  const made = sOld.tr;
  for (const at of r(2) ? pics : [some(r, pics)]) made.setNodeMarkup(at, null, { ...sOld.doc.nodeAt(at)!.attrs, src: 'data:image/png;base64,AAAA' });
  const replay = (s: EditorState) => { const t = s.tr.setMeta('addToHistory', false); for (const x of made.steps) t.step(x); return s.apply(t); };
  const yNew = replay(sNew), yOld = replay(sOld);
  same(yNew.doc, yOld.doc, `${name} embedded`);
  sameMoves(trOf(yNew, undo), trOf(yOld, undo), yNew.doc.content.size, `${name} embedded, undo map`);
  const uNew = step(yNew, undo), uOld = step(yOld, undo);
  same(uNew.doc, uOld.doc, `${name} embedded, undo`);
  expect(uNew.selection.toJSON(), `${name} embedded, undo`).toEqual(uOld.selection.toJSON());
  sameMoves(trOf(uNew, redo), trOf(uOld, redo), uNew.doc.content.size, `${name} embedded, redo map`);
  same(step(uNew, redo).doc, step(uOld, redo).doc, `${name} embedded, redo`);
  return true;
}

describe('Condense in a few steps against the old one step per edit: exactly the same', () => {
  it('random docs, selections, modes and stored marks: the same doc, mapping, selection, undo, redo, grouping and journal', () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 600; seed++) {
      const r = rng(seed);
      const mode = some(r, ['integrity', 'merge', 'pilcrows'] as const);
      setPref(P.smallPilcrows, !!r(2));
      let s0 = createState(randomDoc(r));
      s0 = s0.apply(s0.tr.setSelection(randomSelection(r, s0.doc)));
      // a mark switched on at the caret: the first edit typed takes it
      if (s0.selection.empty && r(2)) s0 = s0.apply(s0.tr.setStoredMarks(some(r, POOL).addToSet([M.bold.create()])));
      const kind = compare(`seed ${seed} ${mode}`, s0, condense(mode), oldCondense(mode));
      if (between(`seed ${seed} ${mode}`, s0, condense(mode), oldCondense(mode), r)) seen.embedded = (seen.embedded ?? 0) + 1;
      const key = `${kind}${s0.selection.empty ? ' caret' : ''}${s0.storedMarks ? ' stored' : ''}`;
      seen[key] = (seen[key] ?? 0) + 1;
    }
    // every path came up, not only the easy ones
    for (const key of ['bulk', 'plain', 'bulk caret', 'plain caret', 'bulk caret stored']) expect(seen[key] ?? 0, `${key} in ${JSON.stringify(seen)}`).toBeGreaterThan(20);
    expect(seen.none ?? 0).toBeGreaterThan(5);
    expect(seen.embedded ?? 0).toBeGreaterThan(100);
  }, 30_000);

  it('uncondense, the same way', () => {
    const seen: Record<string, number> = {};
    for (let seed = 1; seed <= 400; seed++) {
      const r = rng(seed * 7919);
      let s0 = createState(randomDoc(r));
      s0 = s0.apply(s0.tr.setSelection(randomSelection(r, s0.doc)));
      const kind = compare(`seed ${seed}`, s0, uncondense, oldUncondense);
      seen[kind] = (seen[kind] ?? 0) + 1;
    }
    for (const key of ['plain', 'none']) expect(seen[key] ?? 0, `${key} in ${JSON.stringify(seen)}`).toBeGreaterThan(20); // (it is the old command)
  }, 30_000);

  it('condense with pilcrows, then uncondense, as before', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 104729);
      let s0 = createState(randomDoc(r));
      s0 = s0.apply(s0.tr.setSelection(new AllSelection(s0.doc)));
      const a = step(s0, condense('pilcrows')), b = step(s0, oldCondense('pilcrows'));
      same(a.doc, b.doc);
      // a fresh history, so its undo is only the uncondense
      const sel = (s: EditorState) => { const f = createState(s.doc); return f.apply(f.tr.setSelection(new AllSelection(f.doc))); };
      compare(`seed ${seed}`, sel(a), uncondense, oldUncondense);
    }
  }, 30_000);
});

// ---- the work done, counted: one pass, not one copy of the paragraph list per edit ----
const bigCard = (n: number) => schema.nodes.doc.create(null, [
  schema.nodes.paragraph.create({ style: 'tag' }, schema.text('Tag')),
  ...Array.from({ length: n }, (_, i) => schema.nodes.paragraph.create(null, [schema.text(`  line ${i}  of the`), schema.text(' pdf  text ', [M.underline.create()])])),
  schema.nodes.paragraph.create({ style: 'tag' }, schema.text('Next')),
]);
/** The steps a command and its undo and redo make: a few, not one per edit. */
const stepsOf = (s: EditorState, cmd: Command) => trOf(s, cmd)?.steps.length ?? 0;

describe('Condense on a big card', () => {
  for (const mode of ['merge', 'pilcrows', 'integrity'] as const) {
    it(`${mode}: undo and redo move every position exactly as the old command's did`, () => {
      let s = createState(bigCard(300));
      s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 5)));
      const sNew = step(s, condense(mode)), sOld = step(s, oldCondense(mode));
      sameMoves(trOf(s, condense(mode)), trOf(s, oldCondense(mode)), s.doc.content.size, 'condense');
      sameMoves(trOf(sNew, undo), trOf(sOld, undo), sNew.doc.content.size, 'undo');
      sameMoves(trOf(step(sNew, undo), redo), trOf(step(sOld, undo), redo), s.doc.content.size, 'redo');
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
    it(`${mode}: three steps for the spaces, not one per edit (the joins stay the old command's own)`, () => {
      // the joins still take a step each, slow on a very big card: a smaller one counts the same
      const lines = mode === 'integrity' ? 2000 : 600;
      let s = createState(bigCard(lines));
      s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 5)));
      const n = trOf(s, condense(mode))!, o = trOf(s, oldCondense(mode))!;
      const spaces = trOf(s, oldCondense('integrity'))!.steps.length, joins = o.steps.length - spaces;
      expect(spaces).toBeGreaterThan(3.5 * lines);
      expect(n.steps.length).toBe(3 + joins);
      const s1 = step(s, condense(mode));
      expect(s1.doc.childCount).toBe(mode === 'integrity' ? lines + 2 : 4);
      same(s1.doc, step(s, oldCondense(mode)).doc);
      const s2 = step(s1, undo);
      same(s2.doc, s.doc);
      same(step(s2, redo).doc, s1.doc);
      if (mode === 'integrity') { expect(stepsOf(s1, undo)).toBeLessThanOrEqual(3); expect(stepsOf(s2, redo)).toBeLessThanOrEqual(3); }
    });
  }

  it('what holds a place inside the card goes where it did with the old command: Find, Back, a linked excerpt', () => {
    const line = (i: number) => schema.nodes.paragraph.create(null, [schema.text(`  line ${i}  of the`), schema.text(' pdf  text ', [M.underline.create()])]);
    const body = Array.from({ length: 60 }, (_, i) => line(i));
    const head = schema.nodes.paragraph.create({ style: 'tag' }, schema.text('Tag'));
    const source = head.nodeSize + body.slice(0, 30).reduce((n, b) => n + b.nodeSize, 0); // line 30
    const copyAt = head.nodeSize + body.reduce((n, b) => n + b.nodeSize, 0) + 6; // after the Next tag
    const link = { from: source + 1, to: source + 1 + body[30].content.size, start: copyAt, end: copyAt + body[30].nodeSize, by: 0, hl: 'keep', heading: false };
    const doc = schema.nodes.doc.create({ references: [link] }, [head, ...body, schema.nodes.paragraph.create({ style: 'tag' }, schema.text('Next')), line(30)]);
    expect(validReferences(doc, [link])).toHaveLength(1);
    const scene = (press: Command) => {
      const view = createView(document.body.appendChild(document.createElement('div')), () => {}, createState(doc));
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, source + 6)));
      setQuery(view, 'pdf'); // Find's place: the caret in line 30
      view.dispatch(view.state.tr.setMeta(cardLinksKey, { push: { pos: source + 9, top: 0 } })); // Back to inside line 30
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, source + 300)));
      press(view.state, view.dispatch);
      const out = { anchor: findInfo(view.state)!.anchor, back: cardLinksKey.getState(view.state)!.back, refs: view.state.doc.attrs.references, doc: view.state.doc.toJSON() };
      view.destroy();
      return out;
    };
    for (const mode of ['merge', 'pilcrows', 'integrity'] as const) {
      const old = scene(oldCondense(mode)), now = scene(condense(mode));
      expect(old.refs, mode).toHaveLength(1);
      expect(now, mode).toEqual(old);
    }
  });

  it('every paragraph it doesn\'t change stays the same object', () => {
    let s = createState(bigCard(50));
    const at = (i: number) => posOfIndex(s.doc, i) + 3;
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, at(2), at(20))));
    const tr = trOf(s, condense('integrity'))!;
    expect(tr.steps.length).toBe(3);
    const s1 = s.apply(tr);
    for (let i = 0; i < 52; i++) if (i < 2 || i > 20) expect(s1.doc.child(i)).toBe(s.doc.child(i));
    for (const back of [step(s1, undo)]) for (let i = 0; i < 52; i++) if (i < 2 || i > 20) expect(back.doc.child(i)).toBe(s1.doc.child(i));
  });
});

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

  /**
   * Where my screen draws the other person's caret, sitting inside the card: before, right after I condense it, a moment
   * later, and once they've heard of it; then where their own caret is, and the doc's size.
   */
  async function theirCaret(cmd: Command) {
    const { A, B } = await pair(doc());
    B.view.hasFocus = () => true; // jsdom gives it none: a caret is sent only with it
    B.view.dispatch(B.view.state.tr.setSelection(TextSelection.create(B.view.state.doc, at(B.view, 'line 30') + 4)));
    await tick();
    const v = A.view;
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, at(v, 'line 40') + 2)));
    v.dispatch(v.state.tr.insertText('!', at(v, 'untouched') + 9)); // the caret is mapped only when the last change was mine
    A.b.presence.apply(B.b.presence.encodeAll());
    await tick();
    const plugin = v.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith('loro-ephemeral-cursor$'))!;
    const drawn = () => (plugin.getState(A.view.state) as DecorationSet).find().map((d) => d.from);
    const seen = [drawn()];
    cmd(v.state, v.dispatch, v);
    seen.push(drawn());
    await tick(10);
    seen.push(drawn());
    await flush(A, B);
    A.b.presence.apply(B.b.presence.encodeAll());
    await tick(10);
    seen.push(drawn(), [B.view.state.selection.head], [A.view.state.doc.content.size]);
    return seen;
  }
  for (const how of ['merge', 'pilcrows', 'integrity'] as const) {
    it(`${how}: the other person's caret inside the card is drawn where it was with the old command, right away and later`, async () => {
      const now = await theirCaret(condense(how)), before = await theirCaret(oldCondense(how));
      expect(before[0]).toHaveLength(1);
      expect(now).toEqual(before);
      expect(now[3]).toEqual(now[4]); // once their editor hears of it, where their own caret is
    });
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

// ---- what a review found the one plain replace changed, each against the old command ----
describe('past a few dozen edits, what else holds a place sees what it saw with the old command', () => {
  const line = (i: number) => schema.nodes.paragraph.create(null, [schema.text(`  line ${i}  of the`), schema.text(' pdf  text ', [M.underline.create()])]);
  const tag = (t: string) => schema.nodes.paragraph.create({ style: 'tag' }, schema.text(t));
  const card = (mid: PMNode[] = [], n = 60) => schema.nodes.doc.create(null, [tag('Tag'), ...Array.from({ length: n }, (_, i) => line(i)).flatMap((p, i) => (i === n / 2 ? [...mid, p] : [p])), tag('Next')]);
  const viewOf = (doc: PMNode) => createView(document.body.appendChild(document.createElement('div')), () => {}, createState(doc));
  const textAt = (doc: PMNode, text: string) => { let at = -1; doc.descendants((n, pos) => { if (at < 0 && n.isText && n.text!.includes(text)) at = pos + n.text!.indexOf(text); return at < 0; }); return at; };
  const keyed = (state: EditorState, name: string) => state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith(`${name}$`))!.getState(state);
  const presses: [string, Command, Command][] = [
    ...(['merge', 'pilcrows', 'integrity'] as const).map((m) => [m, condense(m), oldCondense(m)] as [string, Command, Command]),
    ['uncondense', uncondense, oldUncondense],
  ];
  const docFor = (what: string, mid: PMNode[] = []) => {
    if (what !== 'uncondense') return card(mid);
    const s = createState(card(mid));
    return step(s.apply(s.tr.setSelection(TextSelection.create(s.doc, 5))), oldCondense('pilcrows')).doc;
  };

  it('Find, undo, Replace: the same match, wherever the caret was', () => {
    for (const [what, cmd, old] of presses) {
      for (const at of [0.25, 0.5, 0.75]) {
        const replaced = (press: Command) => {
          const view = viewOf(docFor(what));
          const caret = (d: PMNode) => TextSelection.near(d.resolve(Math.floor(d.content.size * at)));
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)));
          press(view.state, view.dispatch);
          view.dispatch(view.state.tr.setSelection(caret(view.state.doc)));
          setQuery(view, 'pdf');
          undo(view.state, view.dispatch);
          replaceOne(view, 'X');
          const out = view.state.doc.textContent;
          view.destroy();
          return out;
        };
        const before = replaced(old);
        expect(before, `${what} ${at}`).toContain('X');
        expect(replaced(cmd), `${what} ${at}`).toBe(before);
      }
    }
  });

  it('a cite the AI is still writing, on a paragraph it leaves alone, doesn\'t stop it', async () => {
    const { bridge } = await import('../src/editor/host');
    const { formatCite } = await import('../src/editor/ai-cite');
    setPref(P.aiOn, true);
    const saved = bridge.aiAsk;
    bridge.aiAsk = vi.fn(() => new Promise<{ text: string }>(() => {}));
    try {
      for (const [what, cmd, old] of presses) {
        const run = (press: Command) => {
          const doc = docFor(what, [schema.nodes.paragraph.create(null, schema.text('Plain words'))]);
          const view = viewOf(doc);
          const at = textAt(doc, 'Plain words');
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at, at + 11)));
          void formatCite(view, () => {});
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)));
          press(view.state, view.dispatch);
          const out = view.state.doc.toJSON();
          view.destroy();
          return out;
        };
        const before = run(old);
        expect(before, what).not.toEqual(docFor(what, [schema.nodes.paragraph.create(null, schema.text('Plain words'))]).toJSON());
        expect(run(cmd), what).toEqual(before);
      }
    } finally { bridge.aiAsk = saved; }
  });

  it('a picture that finished embedding after it stays embedded through undo', () => {
    for (const [what, cmd, old] of presses) {
      const run = (press: Command) => {
        const pic = schema.nodes.paragraph.create(null, [schema.text('see  '), schema.nodes.image.create({ src: 'https://x.org/i.png' }), schema.text('   it  ')]);
        const view = viewOf(docFor(what, [pic]));
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)));
        press(view.state, view.dispatch);
        let at = -1;
        view.state.doc.descendants((n, pos) => { if (n.type === schema.nodes.image) at = pos; return at < 0; });
        const n = view.state.doc.nodeAt(at)!;
        view.dispatch(view.state.tr.setNodeMarkup(at, null, { ...n.attrs, src: 'data:image/png;base64,AAAA' }).setMeta('addToHistory', false));
        undo(view.state, view.dispatch);
        const srcs: string[] = [];
        view.state.doc.descendants((x) => { if (x.type === schema.nodes.image) srcs.push(x.attrs.src); return true; });
        view.destroy();
        return srcs;
      };
      expect(run(old), what).toEqual(['data:image/png;base64,AAAA']);
      expect(run(cmd), what).toEqual(['data:image/png;base64,AAAA']);
    }
  });

  it('a Create Reference waiting to be pasted, and Back, keep their places through it and its undo', async () => {
    const { createReference } = await import('../src/editor/card-tools/reference');
    for (const [what, cmd, old] of presses) {
      const run = (press: Command) => {
        const doc = docFor(what);
        const view = viewOf(doc);
        const at = textAt(doc, 'line 30');
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at, at + 7)));
        createReference(view.state, view.dispatch);
        view.dispatch(view.state.tr.setMeta(cardLinksKey, { push: { pos: at + 3, top: 0 } }));
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5)));
        press(view.state, view.dispatch);
        const seen = [keyed(view.state, 'reference'), cardLinksKey.getState(view.state)!.back];
        undo(view.state, view.dispatch);
        seen.push(keyed(view.state, 'reference'), cardLinksKey.getState(view.state)!.back);
        view.destroy();
        return JSON.parse(JSON.stringify(seen, (k, v) => (k === 'token' ? undefined : v)));
      };
      const before = run(old);
      expect(before[2], what).toBeTruthy();
      expect(run(cmd), what).toEqual(before);
    }
  });

  it('an open footnote stays open', () => {
    for (const [what, cmd, old] of presses) {
      if (what === 'uncondense') continue; // (it needs the card's text, not one paragraph)
      // the footnote's paragraph has a few dozen spaces to collapse; the selection is the footnote itself
      const note = schema.nodes.paragraph.create(null, [...Array.from({ length: 40 }, (_, i) => schema.text(`w${i}  `)), schema.nodes.footnote.create({ content: [{ type: 'text', text: 'n' }] }), schema.text('  end')]);
      const open = (press: Command) => {
        const view = viewOf(card([note]));
        let at = -1;
        view.state.doc.descendants((n, pos) => { if (n.type === schema.nodes.footnote) at = pos; return at < 0; });
        view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, at)).setMeta('footnoteOpen', true));
        press(view.state, view.dispatch);
        const out = { open: keyed(view.state, 'footnotes').open, pos: keyed(view.state, 'footnotes').openPos, sel: view.state.selection.toJSON() };
        view.destroy();
        return out;
      };
      const before = open(old);
      expect(before.open, what).toBe(true);
      expect(open(cmd), what).toEqual(before);
    }
  });

  it('two numbered headings that are one node keep both numbers', async () => {
    const { numberingKey, numberMarks } = await import('../src/editor/nav/numbering');
    for (const [what, cmd, old] of presses) {
      if (what === 'uncondense') continue; // (it needs the card's text, not one paragraph)
      // a heading put in twice (a copy shares the node), both numbered, with the card around them selected
      const h = schema.nodes.paragraph.create({ style: 'block' }, schema.text('Block'));
      const numbers = (press: Command) => {
        const doc = schema.nodes.doc.create(null, [tag('Tag'), ...Array.from({ length: 30 }, (_, i) => line(i)), h, line(98), h, ...Array.from({ length: 30 }, (_, i) => line(i + 30))]);
        const view = viewOf(doc);
        const marks = new Map<number, { role: 'number' }>();
        doc.forEach((n, pos) => { if (n === h) marks.set(pos, { role: 'number' }); });
        view.dispatch(view.state.tr.setMeta(numberingKey, marks));
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 5, view.state.doc.content.size - 3)));
        press(view.state, view.dispatch);
        const seen = [[...numberMarks(view.state)]];
        undo(view.state, view.dispatch);
        seen.push([...numberMarks(view.state)]);
        view.destroy();
        return seen;
      };
      const was = numbers(old);
      expect(was[0], what).toHaveLength(2);
      expect(numbers(cmd), what).toEqual(was);
    }
  });
});
