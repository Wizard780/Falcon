import { afterEach, describe, expect, it, vi } from 'vitest';
import { Fragment, ResolvedPos, type Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState } from 'prosemirror-state';
import { undo, redo } from 'prosemirror-history';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { createState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { falconKeys } from '../src/editor/keymap';
import { selectSimilar } from '../src/editor/doc-tools';
import { decorationPartsWork, drawSpans, MultiSelection, multiSelectionPlugin, type Span } from '../src/editor/multi';
import { byHalves, MANY, resolvedFrom, resolvedPosConstructorWorks } from '../src/editor/locate';
import { applySettings, randomDoc, rng, runScenario } from './format-scenarios';

/**
 * `main`: every caller gets ProseMirror's own doc.resolve / nodesBetween / textBetween whatever the number of stretches,
 * which is exactly what main calls on each of the lines this change touches. `fast`: how many times the lookups by
 * halves were handed out, so a test can tell which path ran.
 */
const ref = vi.hoisted(() => ({ main: false, fast: 0 }));
vi.mock('../src/editor/locate', async (real) => {
  const mod = await real<typeof import('../src/editor/locate')>();
  return { ...mod, lookupsFor: (n: number) => { const L = ref.main ? mod.viaProseMirror : mod.lookupsFor(n); if (L !== mod.viaProseMirror) ref.fast++; return L; } };
});

afterEach(() => { ref.main = false; localStorage.clear(); vi.restoreAllMocks(); });

/** Docs past the size where the lookups stop handing calls to ProseMirror, half with long and huge paragraphs and big tables. */
const docs = (count: number) => Array.from({ length: count }, (_, i) => randomDoc(rng(1000 + i), (i % 2 ? 2 : 32) + rng(2000 + i).int(120), i % 2 === 1));
/** Indexes where two lists don't hold the same things, compared by identity. */
const differ = (a: unknown[], b: unknown[]) => (a.length !== b.length ? ['length ' + a.length + ' ' + b.length] : a.flatMap((x, i) => (x === b[i] ? [] : [i])));
const path = (x: unknown) => (x as { path: unknown[] }).path;

describe('the lookups by halves give what ProseMirror gives', () => {
  it('resolve: the same path at every position, tables, pictures, footnotes, links, line breaks and empty lines included', { timeout: 60000 }, () => {
    for (const doc of docs(12)) {
      const bad: number[] = [];
      for (let pos = 0; pos <= doc.content.size; pos++) {
        const a = doc.resolve(pos), b = byHalves.resolve(doc, pos);
        if (differ(path(a), path(b)).length || a.parentOffset !== b.parentOffset || b.pos !== pos || a.textOffset !== b.textOffset) bad.push(pos);
      }
      expect(bad).toEqual([]);
      expect(() => byHalves.resolve(doc, -1)).toThrow(RangeError);
      expect(() => byHalves.resolve(doc, doc.content.size + 1)).toThrow(RangeError);
    }
    // ProseMirror's private ResolvedPos constructor still does what doc.resolve does (else this is the slow way)
    expect(resolvedPosConstructorWorks()).toBe(true);
  });

  it('nodesBetween and textBetween: the same calls and text for any two positions', { timeout: 60000 }, () => {
    const r = rng(7), bad: string[] = [];
    for (const doc of docs(12)) {
      const size = doc.content.size;
      for (let k = 0; k < 600; k++) {
        const a = r.int(size + 1), b = k % 3 ? Math.min(size, a + r.int(k % 2 ? 3 : 60)) : r.int(size + 1);
        const [from, to] = a <= b ? [a, b] : [b, a];
        const pm: unknown[] = [], ours: unknown[] = [];
        // a walk that stops descending somewhere, as callers do
        const stop = (n: PMNode) => !(n.isTextblock && n.childCount % 2);
        doc.nodesBetween(from, to, (n, pos, parent, index) => { pm.push(n, pos, parent, index); return stop(n); });
        byHalves.nodesBetween(doc, from, to, (n, pos, parent, index) => { ours.push(n, pos, parent, index); return stop(n); });
        if (differ(pm, ours).length) bad.push(`walk ${from}-${to}`);
        for (const [sep, leaf] of [['\n', '\n'], [' ', ' '], [undefined, '\n'], [undefined, undefined], ['|', null]] as const) {
          if (byHalves.textBetween(doc, from, to, sep, leaf) !== doc.textBetween(from, to, sep, leaf)) bad.push(`text ${from}-${to} ${String(sep)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

type Shape = { local: [number, number, unknown][]; children: (number | Shape)[] };
const shape = (set: DecorationSet): Shape => {
  const inner = set as unknown as { local: Decoration[]; children: (number | DecorationSet)[] };
  return { local: inner.local.map((d) => [d.from, d.to, (d as unknown as { type: { attrs: unknown } }).type.attrs]), children: inner.children.map((c) => (typeof c === 'number' ? c : shape(c))) };
};
/** main's multiSelectionPlugin.decorations, as it was. */
const drawnByMain = (doc: PMNode, spans: Span[]) => DecorationSet.create(doc, spans.map((s) => Decoration.inline(s.from, s.to, { class: 'f-multisel' })));

describe('if ProseMirror changes its private constructors, the old way runs', () => {
  const doc = randomDoc(rng(5), 80, true);
  const positions = Array.from({ length: 200 }, (_, i) => Math.floor((i / 199) * doc.content.size));

  it('a ResolvedPos constructor that throws, returns something else, or builds the wrong thing: doc.resolve', () => {
    const Real = ResolvedPos as unknown as new (...a: unknown[]) => ResolvedPos;
    const broken = [
      () => { throw new Error('gone'); },
      () => ({ pos: 1 }) as unknown as ResolvedPos,
      (pos: number, p: unknown[], off: number) => new Real(pos, p.slice(0, 3), off), // a path cut short
      (pos: number, p: unknown[], off: number) => new Real(pos, [...p.slice(0, -1), -1], off), // a wrong start
    ];
    for (const make of broken) {
      const bad: number[] = [];
      for (const pos of positions) {
        const want = doc.resolve(pos), real = path(byHalves.resolve(doc, pos)) as (PMNode | number)[];
        const got = resolvedFrom(doc, pos, [...real], want.parentOffset, make as never);
        if (differ(path(got), path(want)).length || got.pos !== pos) bad.push(pos);
      }
      expect(bad).toEqual([]);
    }
    // a stand-in never switches the real constructor off
    expect(resolvedPosConstructorWorks()).toBe(true);
  });

  it('a DecorationSet constructor that throws, drops stretches, or files them wrongly: DecorationSet.create', () => {
    const Real = DecorationSet as unknown as new (local: Decoration[], children: unknown[]) => DecorationSet;
    const sel = MultiSelection.create(doc, Array.from({ length: 300 }, (_, i) => ({ from: 1 + i * 7, to: 4 + i * 7 }))) as MultiSelection;
    const want = shape(drawnByMain(doc, sel.spans));
    const broken = [
      () => { throw new Error('gone'); },
      () => DecorationSet.empty,
      (local: Decoration[], children: unknown[]) => new Real(local.slice(1), children), // a stretch lost
      (local: Decoration[], children: unknown[]) => new Real([], children.slice(3)), // a paragraph's stretches lost
      (local: Decoration[], children: unknown[]) => new Real([...local, ...children.filter((c) => c instanceof DecorationSet).flatMap((c) => (c as DecorationSet).find())], []), // filed at the wrong level
    ];
    expect(sel.spans.length).toBeGreaterThan(MANY);
    for (const make of broken) expect(shape(drawSpans(doc, sel.spans, make as never))).toEqual(want);
    expect(decorationPartsWork()).not.toBe(false);
  });
});

describe('drawing a multi-selection', () => {
  it('builds the same decoration set as main, for few stretches and many', { timeout: 60000 }, () => {
    const r = rng(11);
    for (const doc of [...docs(15), ...Array.from({ length: 15 }, (_, i) => randomDoc(rng(3000 + i), 2 + i * 10))]) {
      const size = doc.content.size;
      for (let k = 0; k < 30; k++) {
        const raw = Array.from({ length: 1 + r.int(k % 2 ? 6 : 400) }, () => { const a = r.int(size + 1); return { from: a, to: Math.min(size, a + 1 + r.int(k % 3 ? 10 : 300)) }; });
        const sel = MultiSelection.create(doc, raw);
        const spans = sel instanceof MultiSelection ? sel.spans : [{ from: sel.from, to: sel.to }];
        const main = drawnByMain(doc, spans), ours = drawSpans(doc, spans);
        expect(shape(ours)).toEqual(shape(main));
        expect(ours === DecorationSet.empty).toBe(main === DecorationSet.empty);
      }
    }
    // ProseMirror's private DecorationSet constructor still does what DecorationSet.create does (else this is the slow way)
    expect(decorationPartsWork()).toBe(true);
  });
});

describe('formatting gives what main gives', () => {
  /** Each seed's session with main's lookups, then with this change's; the log has every doc, selection, stored marks and step map. */
  const sessions = (seeds: number[], opts?: Parameters<typeof runScenario>[1]) => {
    const bad: number[] = [];
    for (const seed of seeds) {
      ref.main = true;
      const before = runScenario(seed, opts);
      ref.main = false;
      if (runScenario(seed, opts) !== before) bad.push(seed);
    }
    expect(bad).toEqual([]);
  };
  const seeds = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

  // every formatting key, typing, pasting, deleting, Ctrl/Cmd-click, Select Similar and 65-300-stretch selections, edits
  // elsewhere, undo all the way back and redo, auto-bridge on and off, both gap settings, "highlight underlined text only"
  it('random sessions in big documents', { timeout: 120000 }, () => { ref.fast = 0; sessions(seeds(1, 250), { size: 60 }); expect(ref.fast).toBeGreaterThan(100); });
  it('random sessions in bigger documents with more steps', { timeout: 120000 }, () => { ref.fast = 0; sessions(seeds(5000, 60), { size: 200, ops: 8 }); expect(ref.fast).toBeGreaterThan(50); });
  it('random sessions with long and huge paragraphs and big tables', { timeout: 120000 }, () => { ref.fast = 0; sessions(seeds(9000, 100), { size: 60, wide: true }); expect(ref.fast).toBeGreaterThan(50); });
});

const card = () => {
  const M = schema.marks;
  const u = [M.underline.create()], h = [M.underline.create(), M.highlight.create({ color: 'yellow' })];
  return schema.node('paragraph', null, [schema.text('The plan ', u), schema.text('increases growth', h), schema.text(', and ', u), schema.text('war', h), schema.text(' never', u)]);
};

describe('ordinary selections run main\'s code', () => {
  for (const bridge of [true, false]) {
    it(`a caret, one stretch and up to ${MANY} stretches never reach the new code (auto-bridge ${bridge ? 'on' : 'off'})`, { timeout: 60000 }, () => {
      applySettings({ bridge, gaps: 'both', hlUnderlined: false });
      const base = createState(schema.node('doc', null, Array.from({ length: 1500 }, card)));
      const halves = (['resolve', 'nodesBetween', 'textBetween'] as const).map((m) => vi.spyOn(byHalves, m));
      const create = vi.spyOn(DecorationSet, 'create');
      for (const n of [0, 1, 2, 10, MANY]) {
        // stretches spread over the file, inside each card's highlighted words; n = 0 is a caret in a word
        const spans = Array.from({ length: n }, (_, i) => { const p = Math.floor(((i + 0.5) / Math.max(n, 1)) * 1499) * 39; return { from: p + 10, to: p + 26 }; });
        const sel = n ? MultiSelection.create(base.doc, spans) : TextSelection.create(base.doc, 30000);
        for (const key of ['F11', 'F9', 'F10', 'F8', 'Mod-F11', 'F12', 'F7', 'Mod-8', 'Mod-Shift-8', 'Mod-b']) {
          let s: EditorState = base.apply(base.tr.setSelection(sel));
          create.mockClear();
          if (s.selection instanceof MultiSelection) multiSelectionPlugin.props.decorations!.call(multiSelectionPlugin, s);
          // drawn as main draws it: one DecorationSet.create over the whole doc
          if (n > 1) expect(create.mock.calls.filter(([d]) => d === base.doc).length).toBe(1);
          falconKeys[key](s, (tr) => { s = s.apply(tr); });
          undo(s, (tr) => { s = s.apply(tr); });
          redo(s, (tr) => { s = s.apply(tr); });
        }
      }
      expect(halves.map((h) => h.mock.calls.length)).toEqual([0, 0, 0]);
    });
  }
});

describe('Select Similar and formatting what it picked', () => {
  /** Counts how often a ProseMirror walk starts over the doc's own paragraph list, the work that grew with stretches × paragraphs. */
  const countWalks = () => {
    let walks = 0;
    const big = (f: Fragment) => f.childCount >= 1000;
    const fi = (Fragment.prototype as unknown as { findIndex: (...a: unknown[]) => unknown }).findIndex, nb = Fragment.prototype.nodesBetween;
    vi.spyOn(Fragment.prototype as unknown as { findIndex: (...a: unknown[]) => unknown }, 'findIndex').mockImplementation(function (this: Fragment, ...a) { if (big(this)) walks++; return fi.apply(this, a); });
    vi.spyOn(Fragment.prototype, 'nodesBetween').mockImplementation(function (this: Fragment, ...a) { if (big(this)) walks++; return nb.apply(this, a); });
    return () => walks;
  };

  for (const bridge of [true, false]) {
    it(`walks the paragraph list a few times, not once per stretch (auto-bridge ${bridge ? 'on' : 'off'})`, { timeout: 60000 }, () => {
      applySettings({ bridge, gaps: 'both', hlUnderlined: false });
      const doc = schema.node('doc', null, Array.from({ length: 1500 }, card));
      let s: EditorState = createState(doc);
      s = s.apply(s.tr.setSelection(TextSelection.create(s.doc, 12)));
      const walks = countWalks();
      selectSimilar(s, (tr) => { s = s.apply(tr); });
      expect((s.selection as MultiSelection).ranges.length).toBe(3000);
      const afterSelect = walks();
      // drawing the stretches: never DecorationSet.create over the whole doc, which checks each stretch against each paragraph
      const create = vi.spyOn(DecorationSet, 'create');
      const drawn = multiSelectionPlugin.props.decorations!.call(multiSelectionPlugin, s) as DecorationSet;
      expect(create.mock.calls.filter(([d]) => d === s.doc)).toEqual([]);
      expect(drawn.find().length).toBe(3000);
      for (const key of ['F11', 'F11', 'F9', 'F10', 'F8', 'Mod-F11', 'F12', 'F7']) falconKeys[key](s, (tr) => { s = s.apply(tr); });
      undo(s, (tr) => { s = s.apply(tr); });
      redo(s, (tr) => { s = s.apply(tr); });
      // main: about 6,000 for the select and tens of thousands for the keys
      expect(afterSelect).toBeLessThan(10);
      expect(walks()).toBeLessThan(80);
    });
  }
});
