import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Fragment, Mark, Slice, type Node as PMNode } from 'prosemirror-model';
import { AllSelection, EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { redo, undo } from 'prosemirror-history';
import { AddMarkStep, Mapping, RemoveMarkStep, Step, StepMap, Transform } from 'prosemirror-transform';
import { createState } from '../src/editor/editor';
import { schema, PARA_STYLES } from '../src/editor/schema';
import { bulkMarks, BulkMarkStep, type MarkEdit } from '../src/editor/bulk-marks';
import { bulkAttrs, BulkAttrsStep } from '../src/editor/bulk-attrs';
import { applyEmphasis, clearFormatting, indent, regrow, setParaStyle, shrink, toggleCharMark, toggleColorMark } from '../src/editor/commands';
import { analyticsToTags, standardize } from '../src/editor/doc-tools';
import { fixFormattingGaps } from '../src/editor/doc-tools/gaps';
import { linkUrls, removeHyperlinks } from '../src/editor/doc-tools/links';
import { backgroundToHighlight, highlightToBackground, lockHighlighting } from '../src/editor/card-tools/edit';
import { setFontSize, stepFontSize } from '../src/editor/font-size';
import { P, setPref } from '../src/editor/prefs';
import { MultiSelection } from '../src/editor/multi';
import { replayJournal } from '../src/editor/version-history';
import { make, map, run, select } from './helpers';

const M = schema.marks;

/** `on`: the editor's commands run on ProseMirror's own calls, one step per run, as they did before the bulk steps. */
const library = vi.hoisted(() => ({ on: false }));
vi.mock('../src/editor/bulk-marks', async (real) => {
  const mod = await real<typeof import('../src/editor/bulk-marks')>();
  return { ...mod, bulkMarks: (tr: Transaction, edits: MarkEdit[]) => {
    if (!library.on) return mod.bulkMarks(tr, edits);
    for (const e of edits) e.add ? tr.addMark(e.from, e.to, e.mark) : tr.removeMark(e.from, e.to, e.mark);
    return tr;
  } };
});
vi.mock('../src/editor/bulk-attrs', async (real) => {
  const mod = await real<typeof import('../src/editor/bulk-attrs')>();
  return { ...mod, bulkAttrs: (tr: Transaction, edits: Parameters<typeof mod.bulkAttrs>[1]) => {
    if (!library.on) return mod.bulkAttrs(tr, edits);
    for (const e of edits) tr.setNodeMarkup(e.pos, undefined, e.attrs);
    return tr;
  } };
});

/** Repeatable random numbers. */
function rng(seed: number) {
  return (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor((seed / 2 ** 32) * n); };
}
type Rand = ReturnType<typeof rng>;
const some = <T,>(r: Rand, list: readonly T[]) => list[r(list.length)];

const POOL: Mark[] = [
  M.cite.create(), M.underline.create(), M.emphasis.create(), M.bold.create(), M.italic.create(), M.strike.create(), M.unbold.create(), M.sup.create(), M.sub.create(),
  ...[5, 8, 11].map((pt) => M.size.create({ pt })), ...['yellow', 'cyan'].map((color) => M.highlight.create({ color })),
  ...['#D9D9D9', '#FFFF00'].map((color) => M.shading.create({ color })), ...['#FF0000', '#000080'].map((color) => M.color.create({ color })),
  M.link.create({ href: 'https://a.org' }), M.link.create({ href: 'https://b.org' }),
];
const WORDS = ['war', ' ', 'plan. ', 'the bill', ', ', 'x', ' growth ', 'https://x.org/a ', '"no" '];

function randomPara(r: Rand, cell = false): PMNode {
  const kids: PMNode[] = [];
  for (let i = r(6); i > 0; i--) {
    const marks = Array.from({ length: r(4) }, () => some(r, POOL)).reduce((set, m) => m.addToSet(set), Mark.none);
    const what = r(12);
    kids.push(what === 0 ? schema.nodes.hard_break.create(null, null, marks) : what === 1 ? schema.nodes.footnote.create({ content: [{ type: 'text', text: 'n' }] }, null, marks)
      : what === 2 ? schema.nodes.image.create({ src: 'https://x.org/i.png' }, null, marks) : schema.text(some(r, WORDS), marks));
  }
  return schema.nodes.paragraph.create({ style: cell || r(3) ? 'normal' : some(r, PARA_STYLES), indent: r(4) ? 0 : r(3) }, Fragment.fromArray(kids));
}
function randomDoc(r: Rand, paras = 3 + r(25)): PMNode {
  const kids: PMNode[] = [];
  for (let i = 0; i < paras; i++) {
    if (r(9)) kids.push(randomPara(r));
    // a line between tables: the editor puts one there itself
    else kids.push(randomPara(r), schema.nodes.table.create(null, [0, 1].map(() => schema.nodes.table_row.create(null, [0, 1].map(() => schema.nodes.table_cell.create(null, [randomPara(r, true), randomPara(r, true)]))))));
  }
  return schema.nodes.doc.create(null, [...kids, randomPara(r)]);
}
function randomEdits(r: Rand, doc: PMNode): MarkEdit[] {
  return Array.from({ length: 1 + r(12) }, (): MarkEdit => {
    const a = r(doc.content.size), b = r(3) ? r(doc.content.size) : Math.min(doc.content.size - 1, a + r(6));
    const range = { from: Math.min(a, b), to: Math.max(a, b) + 1 }, mark = some(r, POOL);
    const kind = r(3);
    return kind === 0 ? { ...range, mark: mark.type, add: false } : { ...range, mark, add: kind === 1 };
  });
}
/** The library's way: one call after another. */
function plain(doc: PMNode, edits: MarkEdit[]) {
  const tr = new Transform(doc);
  for (const e of edits) e.add ? tr.addMark(e.from, e.to, e.mark) : tr.removeMark(e.from, e.to, e.mark);
  return tr;
}
const asOps = (steps: readonly Step[]) => steps.map((s) => { const m = s as AddMarkStep; return { from: m.from, to: m.to, mark: m.mark, add: s instanceof AddMarkStep }; });
/** The one step that stands for all of `tr`'s. */
const asBulk = (tr: Transform) => new BulkMarkStep(asOps(tr.steps));
const reload = (s: Step) => Step.fromJSON(schema, JSON.parse(JSON.stringify(s)));
const same = (a: PMNode | null | undefined, b: PMNode) => { if (!a?.eq(b)) expect(a?.toJSON()).toEqual(b.toJSON()); a!.check(); };
/** An edit someone else might make: text or paragraphs put in, or a stretch taken out. */
function randomChange(r: Rand, doc: PMNode) {
  const tr = new Transform(doc), a = r(doc.content.size + 1), b = Math.min(doc.content.size, a + r(12));
  if (r(2)) tr.deleteRange(a, b);
  else if (doc.resolve(a).parent.isTextblock) tr.insert(a, schema.text('new'));
  else if (doc.resolve(a).parent === doc) tr.insert(a, randomPara(r));
  return tr;
}

describe('BulkMarkStep against ProseMirror\'s own steps', () => {
  it('random docs and changes: the same doc, undone exactly, moved the same, and the same after a trip through JSON', () => {
    let bulk = 0;
    for (let seed = 1; seed <= 600; seed++) {
      const r = rng(seed), doc = randomDoc(r), edits = randomEdits(r, doc);
      const old = plain(doc, edits);
      const tr = bulkMarks(EditorState.create({ doc }).tr, edits);
      same(tr.doc, old.doc);
      // the changes themselves, not only the result: auto-bridging and version history read them
      const ops = tr.steps.length === 1 && tr.steps[0] instanceof BulkMarkStep ? tr.steps[0].ops : asOps(tr.steps);
      const str = (o: typeof ops) => o.map((x) => `${x.add ? '+' : '-'}${x.mark.type.name} ${x.from}-${x.to}`);
      expect(str(ops), edits.map((e) => `${e.add} ${'name' in e.mark ? 'all ' + e.mark.name : e.mark.type.name} ${e.from}-${e.to}`).join('; ')).toEqual(str(asOps(old.steps)));
      if (tr.steps[0] instanceof BulkMarkStep) {
        bulk++;
        // what the step remembers from being made (its result, its inverse, and theirs) against the same worked out afresh
        const made = tr.steps[0], back = made.invert(doc) as BulkMarkStep;
        same(reload(made).apply(doc).doc, tr.doc);
        same(reload(back).apply(tr.doc).doc, doc);
        same(reload(made).invert(doc).apply(tr.doc).doc, doc);
        expect(back.apply(tr.doc).doc).toBe(doc);
        expect(back.invert(tr.doc)).toBe(made);
        expect(made.apply(doc).doc).toBe(tr.doc);
        // on any other doc it works the answer out
        const copy = schema.nodeFromJSON(doc.toJSON());
        same(made.apply(copy).doc, tr.doc);
        same(made.invert(copy).apply(tr.doc).doc, doc);
      }

      const step = asBulk(old), inverse = step.invert(doc);
      same(step.apply(doc).doc, old.doc);
      same(inverse.apply(old.doc).doc, doc);
      same(inverse.invert(old.doc).apply(doc).doc, old.doc);
      same(reload(step).apply(doc).doc, old.doc);
      same(reload(inverse).apply(old.doc).doc, doc);
      expect(step.getMap()).toBe(StepMap.empty);

      // someone else's edit in between: every change lands where each of the library's would have
      const other = randomChange(r, doc), moved = step.map(other.mapping), each = new Transform(other.doc);
      for (const s of old.steps) { const m = s.map(other.mapping); if (m) each.step(m); }
      if (moved) same(moved.apply(other.doc).doc, each.doc); else expect(each.steps).toHaveLength(0);
      const after = randomChange(r, old.doc), back = inverse.map(after.mapping);
      if (back) back.apply(after.doc).doc!.check();
    }
    expect(bulk).toBeGreaterThan(200);
  });

  it('puts back sets of marks that adding one by one can\'t: underline with emphasis, two highlights on one run', () => {
    const odd = [
      [M.underline.create(), M.emphasis.create()], [M.highlight.create({ color: 'yellow' }), M.highlight.create({ color: 'cyan' }), M.bold.create()],
    ];
    for (const marks of odd) {
      const doc = schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, [schema.text('a '), schema.text('odd', marks), schema.text(' b')])]);
      const step = new BulkMarkStep(marks.map((mark) => ({ from: 0, to: doc.content.size, mark, add: false })));
      const off = step.apply(doc).doc!;
      expect(off.firstChild!.childCount).toBe(1);
      expect(step.invert(doc).apply(off).doc!.eq(doc)).toBe(true);
      expect(reload(step.invert(doc)).apply(off).doc!.eq(doc)).toBe(true);
    }
  });

  it('no changes, changes that do nothing, and ranges outside the doc never throw', () => {
    const doc = make([['normal', 'war'], ['normal', '']]).doc;
    const none = new BulkMarkStep([]);
    expect(none.apply(doc).doc).toBe(doc);
    expect(none.invert(doc).apply(doc).doc).toBe(doc);
    expect(none.map(new Mapping())).toBeNull();
    expect(reload(none).apply(doc).doc).toBe(doc);
    const idle = new BulkMarkStep([{ from: 1, to: 4, mark: M.bold.create(), add: false }, { from: 5, to: 6, mark: M.bold.create(), add: true }]);
    expect(idle.apply(doc).doc).toBe(doc);
    expect(idle.invert(doc).apply(doc).doc).toBe(doc);
    expect(new BulkMarkStep([{ from: 1, to: 400, mark: M.bold.create(), add: true }]).apply(doc).failed).toBeTruthy();
    const tr = createState(doc).tr;
    expect(bulkMarks(tr, []).docChanged).toBe(false);
    expect(bulkMarks(tr, [{ from: 0, to: doc.content.size, mark: M.bold, add: false }, { from: 2, to: 2, mark: M.bold.create(), add: true }]).docChanged).toBe(false);
    for (const bad of [{}, { marks: [], ops: [1] }, { marks: [], ops: [0, 1, 0] }, { marks: [{ type: 'bold' }], ops: [4, -2, 0] }]) {
      expect(() => Step.fromJSON(schema, { stepType: 'bulkMarks', ...bad })).toThrow(RangeError);
    }
  });

  it('never merges with a plain step, whichever comes first', () => {
    const bulk = new BulkMarkStep([{ from: 1, to: 3, mark: M.bold.create(), add: false }]), one = new RemoveMarkStep(2, 5, M.bold.create());
    expect(bulk.merge(one)).toBeNull();
    expect(one.merge(bulk)).toBeNull();
  });

  it('keeps every untouched paragraph the same object', () => {
    const doc = make(Array.from({ length: 30 }, (_, i) => ['normal', `line ${i}`])).doc;
    const from = doc.child(0).nodeSize, edits = Array.from({ length: 10 }, (_, i): MarkEdit => ({ from: from + 1 + i, to: from + 2 + i, mark: i % 2 ? M.bold.create() : M.italic.create(), add: true }));
    const after = bulkMarks(createState(doc).tr, edits).doc;
    after.forEach((n, _p, i) => { if (i !== 1 && i !== 2) expect(n).toBe(doc.child(i)); });
  });
});

describe('BulkAttrsStep against setNodeMarkup', () => {
  it('random docs: the same doc, undone exactly, the same position map, and the same after a trip through JSON', () => {
    for (let seed = 1; seed <= 300; seed++) {
      const r = rng(seed), doc = randomDoc(r), edits: { node: PMNode; pos: number; attrs: PMNode['attrs'] }[] = [];
      doc.descendants((node, pos) => { if (node.isTextblock && r(3)) edits.push({ node, pos, attrs: { style: some(r, PARA_STYLES), indent: r(3) } }); return !node.isTextblock; });
      const old = new Transform(doc);
      for (const e of edits) old.setNodeMarkup(e.pos, undefined, e.attrs);
      same(bulkAttrs(EditorState.create({ doc }).tr, edits).doc, old.doc);
      const step = new BulkAttrsStep(edits.map((e) => ({ pos: e.pos, size: e.node.nodeSize, attrs: e.attrs })));
      same(step.apply(doc).doc, old.doc);
      same(step.invert(doc).apply(old.doc).doc, doc);
      same(reload(step).apply(doc).doc, old.doc);
      // positions don't move, and a paragraph that was restyled reads as replaced
      const map = step.getMap();
      for (let p = 0; p <= doc.content.size; p++) { expect(map.map(p, 1)).toBe(p); expect(map.map(p, -1)).toBe(p); }
      doc.descendants((n, pos) => { expect(map.mapResult(pos, 1).deleted).toBe(old.mapping.mapResult(pos, 1).deleted); return !n.isTextblock; });
      const other = randomChange(r, doc), moved = step.map(other.mapping);
      if (moved) moved.apply(other.doc).doc!.check();
    }
  });
  it('a paragraph deleted meanwhile is left out, one that isn\'t there fails', () => {
    const doc = make([['tag', 'one'], ['tag', 'two'], ['tag', 'three']]).doc, tr = new Transform(doc).delete(5, 10);
    const step = new BulkAttrsStep([0, 5, 10].map((pos) => ({ pos, size: 5, attrs: { style: 'normal', indent: 0 } })));
    const moved = step.map(tr.mapping)!;
    expect((moved as BulkAttrsStep).edits.map((e) => e.pos)).toEqual([0, 5]);
    expect(moved.apply(tr.doc).doc!.child(1).attrs.style).toBe('normal');
    expect(new BulkAttrsStep([{ pos: 3, size: 5, attrs: {} }]).apply(doc).failed).toBeTruthy();
    expect(new BulkAttrsStep([]).apply(doc).doc).toBe(doc);
  });
});

describe('formatting a long selection, then undo and redo', () => {
  /** Forty paragraphs with a run of each odd kind, all selected. */
  const long = () => {
    const kids = Array.from({ length: 40 }, (_, i) => schema.nodes.paragraph.create(null, [
      schema.text(`Growth ${i} `), schema.text('slowed ', [M.underline.create()]), schema.text('again ', [M.emphasis.create(), M.highlight.create({ color: 'cyan' })]),
      schema.text('says Smith', [M.size.create({ pt: 8 }), M.color.create({ color: '#FF0000' })]),
    ]));
    const s = createState(schema.nodes.doc.create(null, kids));
    return s.apply(s.tr.setSelection(new AllSelection(s.doc)));
  };
  const bulkSteps = (s: EditorState, cmd: Command) => { let tr: Transaction | undefined; cmd(s, (t) => { tr = t; }); return tr!.steps.map((x) => x instanceof BulkMarkStep); };

  for (const [name, cmd] of [['F9', toggleCharMark(M.underline)], ['F10', applyEmphasis]] as const) {
    it(`${name} on everything and a one-word F9 right after are two undo steps, each exact`, () => {
      const s0 = long();
      expect(bulkSteps(s0, cmd)).toEqual([true]);
      const s1 = run(s0, cmd);
      const s2 = run(select(s1, 'Growth 7'), toggleCharMark(M.underline));
      expect(s2.doc.eq(s1.doc)).toBe(false);
      const u1 = run(s2, undo), u0 = run(u1, undo);
      same(u1.doc, s1.doc);
      same(u0.doc, s0.doc);
      const r1 = run(u0, redo), r2 = run(r1, redo);
      same(r1.doc, s1.doc);
      same(r2.doc, s2.doc);
    });
  }
  it('emphasis over underline puts the underline back on undo', () => {
    const s0 = long(), s1 = run(s0, applyEmphasis);
    let under = 0;
    s1.doc.descendants((n) => { if (M.underline.isInSet(n.marks)) under++; });
    expect(under).toBe(0);
    same(run(s1, undo).doc, s0.doc);
  });
  it('undo still works after someone else\'s edit moved everything', () => {
    const s0 = long(), s1 = run(s0, toggleCharMark(M.underline));
    const s2 = s1.apply(s1.tr.insert(0, schema.nodes.paragraph.create(null, schema.text('new'))).setMeta('addToHistory', false));
    const back = run(s2, undo);
    same(back.doc.copy(back.doc.content.cut(5)), s0.doc);
  });
  it('a style on many paragraphs at once undoes exactly', () => {
    const s0 = long(), s1 = run(s0, setParaStyle('undertag'));
    expect(s1.doc.child(20).attrs.style).toBe('undertag');
    same(run(s1, undo).doc, s0.doc);
    same(run(run(s1, undo), redo).doc, s1.doc);
  });
});

describe('sizes that used to hurt', () => {
  it('two quick restyles of the same lines are two undo steps, as with a few lines', () => {
    for (const n of [3, 9, 20]) {
      let s = createState(schema.nodes.doc.create(null, Array.from({ length: n }, (_, i) => schema.nodes.paragraph.create(null, schema.text(`line ${i}`)))));
      s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
      const once = run(s, indent(1)), twice = run(once, indent(1));
      same(run(twice, undo).doc, once.doc);
    }
  });
  it('one table with thousands of highlighted runs doesn\'t check every run against every other', () => {
    const line = () => schema.nodes.paragraph.create(null, Array.from({ length: 80 }, (_, i) => schema.text('war ', i % 2 ? [M.highlight.create({ color: 'yellow' })] : [])));
    const row = () => schema.nodes.table_row.create(null, [0, 1].map(() => schema.nodes.table_cell.create(null, [line()])));
    const doc = schema.nodes.doc.create(null, [schema.nodes.table.create(null, Array.from({ length: 150 }, row)), schema.nodes.paragraph.create()]);
    const s = createState(doc), t0 = performance.now();
    let tr!: Transaction;
    standardize(M.highlight, () => 'green')(s, (t) => { tr = t; });
    const step = tr.steps[0] as BulkMarkStep;
    expect(step.ops).toHaveLength(12_000);
    same(step.invert(doc).apply(tr.doc).doc, doc);
    expect(performance.now() - t0).toBeLessThan(3000); // about 0.1 s; 17 s with a range list per table
  });
});

describe('automatic gap bridging', () => {
  afterEach(() => localStorage.clear());
  it('two picked words sharing a gap: the second look sees what the first did to it', () => {
    localStorage.setItem('falcon.bridgeGaps', 'both');
    const e = [M.emphasis.create()];
    let s = createState(schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, [schema.text('war ', e), schema.text('('), schema.text('plan', e)])]));
    s = s.apply(s.tr.setSelection(MultiSelection.create(s.doc, [{ from: 1, to: 4 }, { from: 5, to: 10 }])));
    expect(map(run(s, toggleCharMark(M.cite)))).toBe('normal: [war]{cite+emphasis}[ (]{cite+underline}[plan]{cite+emphasis}');
  });
  it('still joins a word to its underlined neighbors after one bulk step', () => {
    // fifteen lines, each with a small run, so F9 is one step; the last picked word sits next to an underlined one
    const line = (last: Mark[]) => schema.nodes.paragraph.create(null, [schema.text('growth '), schema.text('slowed', [M.size.create({ pt: 8 })]), schema.text(' again', last)]);
    let s = createState(schema.nodes.doc.create(null, Array.from({ length: 15 }, () => line([])).concat(schema.nodes.paragraph.create(null, [schema.text('war '), schema.text('plan', [M.underline.create()])]))));
    s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 1, s.doc.content.size - 6)));
    let steps: readonly Step[] = [];
    toggleCharMark(M.underline)(s, (tr) => { steps = tr.steps; });
    expect(steps.map((x) => x instanceof BulkMarkStep)).toEqual([true]);
    expect(map(run(s, toggleCharMark(M.underline))).split('\n').at(-1)).toBe('normal: [war plan]{underline}');
  });
});

describe('the version-history journal', () => {
  it('replays Standardize Highlighting, a restyle and old plain steps from JSON, exactly', () => {
    const color = ['yellow', 'cyan', 'magenta'];
    let s = createState(schema.nodes.doc.create(null, Array.from({ length: 60 }, (_, i) => schema.nodes.paragraph.create(null, [
      schema.text('read ', [M.highlight.create({ color: color[i % 3] })]), schema.text('skip '), schema.text('more', [M.highlight.create({ color: color[(i + 1) % 3] })]),
    ]))));
    const base = s.doc, steps: unknown[] = [];
    const go = (cmd: Command) => cmd(s, (tr) => { const { state, transactions } = s.applyTransaction(tr); for (const t of transactions) for (const x of t.steps) steps.push(x.toJSON()); s = state; });
    const word = s.tr.addMark(1, 5, M.bold.create()).removeMark(1, 3, M.bold);
    steps.push(...word.steps.map((x) => x.toJSON())); // as an older Falcon wrote them
    s = s.apply(word);
    go(standardize(M.highlight, () => 'green'));
    s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
    go(setParaStyle('undertag'));
    go(undo);
    go(undo);
    go(redo);
    expect(steps.map((x) => (x as { stepType: string }).stepType)).toEqual(['addMark', 'removeMark', 'bulkMarks', 'replaceAround', 'bulkAttrs', 'replaceAround', 'replaceAround', 'bulkAttrs', 'replaceAround', 'bulkMarks', 'bulkMarks']);
    const back = replayJournal(base, [{ ts: 1, steps: JSON.parse(JSON.stringify(steps)) }]);
    expect(back.failedSteps).toBe(0);
    same(back.doc, s.doc);
    expect(JSON.stringify(steps[2]).length).toBeLessThan(2000);
  });
});

/**
 * Every converted command against itself with the library's own calls underneath: same doc, same "did anything
 * happen", same bridged gaps (the real plugin runs), same undo.
 */
describe('every converted command does what it did on the library\'s steps', () => {
  const commands: [string, Command][] = [
    ['F8', toggleCharMark(M.cite, { skipHeadings: true })], ['F9', toggleCharMark(M.underline)], ['bold', toggleCharMark(M.bold)], ['F10', applyEmphasis],
    ['F11', toggleColorMark(M.highlight, 'yellow')], ['shading', toggleColorMark(M.shading, '#D9D9D9')], ['no color', toggleColorMark(M.highlight, null)],
    ['F12', clearFormatting], ['tag', setParaStyle('tag')], ['analytic', setParaStyle('analytic')], ['undertag', setParaStyle('undertag')], ['normal', setParaStyle('normal')],
    ['indent', indent(1)], ['shrink', shrink], ['regrow', regrow],
    ['standardize', standardize(M.highlight, () => 'cyan')], ['standardize off', standardize(M.highlight, () => null)], ['standardize except', standardize(M.shading, () => '#FFF2CC', () => '#FFFF00')],
    ['analytics to tags', analyticsToTags(false)], ['cited analytics', analyticsToTags(true)], ['fix gaps', fixFormattingGaps], ['link', linkUrls], ['unlink', removeHyperlinks],
    ['lock', lockHighlighting], ['hl to bg', highlightToBackground], ['bg to hl', backgroundToHighlight], ['size', setFontSize(14)], ['size up', stepFontSize(1)],
  ];
  afterEach(() => { library.on = false; localStorage.clear(); });

  /** What a command leaves behind: whether it ran and changed anything, and the doc (after the plugins). Undo and redo are checked on the way. */
  function outcome(cmd: Command, doc: PMNode, spans: { from: number; to: number }[]) {
    let s = createState(doc), changed: boolean | null = null, steps = 0;
    s = s.apply(s.tr.setSelection(MultiSelection.create(s.doc, spans)));
    const ran = cmd(s, (tr) => { changed = tr.docChanged; steps = tr.steps.length; s = s.apply(tr); });
    if (changed) { const u = run(s, undo); same(u.doc, doc); same(run(u, redo).doc, s.doc); }
    return { steps, all: { ran, changed, doc: s.doc.toJSON(), sel: s.selection.toJSON() } };
  }

  it('random docs, whole and split selections, with each formatting setting both ways', () => {
    let fewer = 0;
    // The three preference cycles below repeat every 30 seeds (2 × 3 × 5).
    for (let seed = 1; seed <= 30; seed++) {
      const r = rng(seed * 7919), doc = randomDoc(r, 12 + r(12)), size = doc.content.size;
      const near = (p: number) => { const $p = doc.resolve(p); return $p.parent.isTextblock ? p : TextSelection.near($p).from; };
      const kind = r(3);
      const spans = (kind === 0 ? [{ from: 1, to: size - 1 }] : Array.from({ length: kind === 1 ? 1 : 2 + r(8) }, () => { const a = r(size - 1); return { from: a, to: a + 1 + r(kind === 1 ? size : 9) }; }))
        .map((s) => ({ from: near(s.from), to: near(Math.min(size, s.to)) })).filter((s) => s.from < s.to);
      if (!spans.length) continue;
      setPref(P.hlUnderlined, seed % 2 === 0);
      setPref(P.styleOffClears, seed % 3 !== 0);
      setPref(P.smartShrink, seed % 5 === 0);
      for (const [name, cmd] of commands) {
        library.on = false;
        const now = outcome(cmd, doc, spans);
        library.on = true;
        const was = outcome(cmd, doc, spans);
        expect(now.all, `${name}, seed ${seed}`).toEqual(was.all);
        if (now.steps < was.steps) fewer++;
      }
    }
    expect(fewer).toBeGreaterThan(200);
  });
});

it('lets go of a closed file: nothing keeps its docs once its undo history is gone', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  const docs = (() => {
    const text = (i: number) => schema.text(`line ${i}`, i % 2 ? [M.bold.create()] : []);
    let state = createState(schema.nodes.doc.create(null, Array.from({ length: 40 }, (_, i) => schema.nodes.paragraph.create(null, [text(i), text(i + 1)]))));
    const before = new WeakRef(state.doc);
    const tr = bulkMarks(state.tr, [{ from: 0, to: state.doc.content.size, mark: M.bold.create(), add: true }]);
    expect(tr.steps[0]).toBeInstanceOf(BulkMarkStep);
    state = state.apply(tr);
    return [before, new WeakRef(state.doc)];
  })();
  for (let i = 0; i < 5; i++) { await new Promise((r) => setTimeout(r, 10)); gc(); }
  expect(docs.map((d) => d.deref() === undefined)).toEqual([true, true]);
});
