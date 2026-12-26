import { afterEach, describe, expect, it, vi } from 'vitest';
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { TextSelection, type EditorState } from 'prosemirror-state';
import { undo, redo } from 'prosemirror-history';
import { createState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { falconKeys } from '../src/editor/keymap';
import { selectSimilar } from '../src/editor/doc-tools';
import { drawSpans, MultiSelection, multiSelectionPlugin } from '../src/editor/multi';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { nodesBetween, resolve, textBetween } from '../src/editor/locate';
import { applySettings, randomDoc, rng, runScenario } from './format-scenarios';

/** `naive`: locate.ts hands every call to ProseMirror's own method, which is what the editor called before it. */
const locate = vi.hoisted(() => ({ naive: false }));
vi.mock('../src/editor/locate', async (real) => {
  const mod = await real<typeof import('../src/editor/locate')>();
  return {
    resolve: (doc: PMNode, pos: number) => (locate.naive ? doc.resolve(pos) : mod.resolve(doc, pos)),
    nodesBetween: (doc: PMNode, from: number, to: number, f: Parameters<typeof mod.nodesBetween>[3]) => (locate.naive ? doc.nodesBetween(from, to, f) : mod.nodesBetween(doc, from, to, f)),
    textBetween: (doc: PMNode, from: number, to: number, sep?: string | null, leaf?: string | null) => (locate.naive ? doc.textBetween(from, to, sep, leaf) : mod.textBetween(doc, from, to, sep, leaf)),
  };
});

afterEach(() => { locate.naive = false; localStorage.clear(); });

/** Docs past the size where locate.ts stops handing calls to ProseMirror, half with long paragraphs and big tables. */
const docs = (count: number) => Array.from({ length: count }, (_, i) => randomDoc(rng(1000 + i), (i % 2 ? 2 : 32) + rng(2000 + i).int(120), i % 2 === 1));
/** Indexes where two lists don't hold the same things, compared by identity. */
const differ = (a: unknown[], b: unknown[]) => (a.length !== b.length ? ['length ' + a.length + ' ' + b.length] : a.flatMap((x, i) => (x === b[i] ? [] : [i])));

describe('locate gives what ProseMirror gives', () => {
  it('resolve: the same path at every position, tables, pictures, footnotes, line breaks and empty lines included', { timeout: 60000 }, () => {
    for (const doc of docs(12)) {
      const bad: number[] = [];
      for (let pos = 0; pos <= doc.content.size; pos++) {
        const a = doc.resolve(pos), b = resolve(doc, pos);
        const path = (x: unknown) => (x as { path: unknown[] }).path;
        if (differ(path(a), path(b)).length || a.parentOffset !== b.parentOffset || b.pos !== pos) bad.push(pos);
      }
      expect(bad).toEqual([]);
      expect(() => resolve(doc, -1)).toThrow(RangeError);
      expect(() => resolve(doc, doc.content.size + 1)).toThrow(RangeError);
    }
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
        nodesBetween(doc, from, to, (n, pos, parent, index) => { ours.push(n, pos, parent, index); return stop(n); });
        if (differ(pm, ours).length) bad.push(`walk ${from}-${to}`);
        for (const [sep, leaf] of [['\n', '\n'], [' ', ' '], [undefined, '\n'], [undefined, undefined], ['|', null], ['\n', (n: PMNode) => n.type.name]] as const) {
          if (textBetween(doc, from, to, sep, leaf as never) !== doc.textBetween(from, to, sep, leaf)) bad.push(`text ${from}-${to} ${String(sep)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('drawing a multi-selection', () => {
  type Shape = { local: [number, number, unknown][]; children: (number | Shape)[] };
  const shape = (set: DecorationSet): Shape => {
    const inner = set as unknown as { local: Decoration[]; children: (number | DecorationSet)[] };
    return { local: inner.local.map((d) => [d.from, d.to, (d as unknown as { type: { attrs: unknown } }).type.attrs]), children: inner.children.map((c) => (typeof c === 'number' ? c : shape(c))) };
  };

  it('builds the same decoration set as DecorationSet.create, stretch by stretch', { timeout: 60000 }, () => {
    const r = rng(11);
    for (const doc of [...docs(15), ...Array.from({ length: 15 }, (_, i) => randomDoc(rng(3000 + i), 2 + i))]) {
      const size = doc.content.size;
      for (let k = 0; k < 40; k++) {
        const raw = Array.from({ length: 1 + r.int(k % 2 ? 6 : 80) }, () => { const a = r.int(size + 1); return { from: a, to: Math.min(size, a + 1 + r.int(k % 3 ? 10 : 300)) }; });
        const sel = MultiSelection.create(doc, raw);
        const spans = sel instanceof MultiSelection ? sel.spans : [{ from: sel.from, to: sel.to }];
        const pm = DecorationSet.create(doc, spans.map((s) => Decoration.inline(s.from, s.to, { class: 'f-multisel' })));
        const ours = drawSpans(doc, spans);
        expect(shape(ours)).toEqual(shape(pm));
        expect(ours === DecorationSet.empty).toBe(pm === DecorationSet.empty);
      }
    }
  });
});

describe('formatting a multi-selection gives what it gave before', () => {
  const sessions = (seeds: number[], opts?: Parameters<typeof runScenario>[1]) => {
    for (const seed of seeds) {
      locate.naive = true;
      const before = runScenario(seed, opts);
      locate.naive = false;
      expect(runScenario(seed, opts)).toBe(before);
    }
  };
  const seeds = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

  // every formatting key, typing, pasting, deleting, Ctrl/Cmd-click and Select Similar selections, edits elsewhere,
  // undo all the way back and redo, with auto-bridge on and off, both gap settings and "highlight underlined text only"
  it('random sessions in big documents', () => sessions(seeds(1, 400), { size: 40 }), 120000);
  it('random sessions in bigger documents with more steps', () => sessions(seeds(5000, 80), { size: 200, ops: 8 }), 120000);
  it('random sessions with long paragraphs and big tables', () => sessions(seeds(9000, 150), { size: 40, wide: true }), 120000);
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
  afterEach(() => vi.restoreAllMocks());

  const card = () => {
    const M = schema.marks;
    const u = [M.underline.create()], h = [M.underline.create(), M.highlight.create({ color: 'yellow' })];
    return schema.node('paragraph', null, [schema.text('The plan ', u), schema.text('increases growth', h), schema.text(', and ', u), schema.text('war', h), schema.text(' never', u)]);
  };

  for (const bridge of [true, false]) {
    it(`walks the paragraph list a few times, not once per stretch (auto-bridge ${bridge ? 'on' : 'off'})`, () => {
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
      expect(drawn.find().length).toBe((s.selection as MultiSelection).ranges.length);
      for (const key of ['F11', 'F11', 'F9', 'F10', 'F8', 'Mod-F11', 'F12', 'F7']) falconKeys[key](s, (tr) => { s = s.apply(tr); });
      undo(s, (tr) => { s = s.apply(tr); });
      redo(s, (tr) => { s = s.apply(tr); });
      // before: about 6,000 for the select and tens of thousands for the keys
      expect(afterSelect).toBeLessThan(10);
      expect(walks()).toBeLessThan(80);
    }, 60000);
  }
});
