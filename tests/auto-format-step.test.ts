// Auto-Format to Verbatim in one step against what it did before: one tr.replaceWith per changed paragraph, from the
// last one back. The doc, selection, mapping, plugins, undo, redo and a replay from JSON must all come out the same.
import { describe, expect, it, vi } from 'vitest';
import { redo, undo } from 'prosemirror-history';
import { Fragment, Slice, type Mark, type Node as PMNode } from 'prosemirror-model';
import { AllSelection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { ReplaceStep, Step, type Mapping } from 'prosemirror-transform';
import { cardIndex, cardLinksKey } from '../src/editor/card-links';
import { autoFormatVerbatim, inferVerbatim } from '../src/editor/doc-tools/verbatim';
import { docOf, liveState, newBinding, seed } from '../src/collab/live-doc';
import { createState, createView } from '../src/editor/editor';
import { findInfo, replaceOne, setQuery } from '../src/editor/find';
import { undo as liveUndo } from '../src/editor/live-hooks';
import { footnotePlugin } from '../src/editor/footnotes';
import { numberMarks, outlineNumbers, toggleRole } from '../src/editor/nav/numbering';
import { forDecorations, ReplaceRangesStep } from '../src/editor/replace-ranges-step';
import { schema } from '../src/editor/schema';

const { paragraph, table, table_row, table_cell, hard_break, footnote, image } = schema.nodes;
const M = schema.marks;

/** The command as it was. */
const oldAutoFormat: Command = (state, dispatch) => {
  const doc = state.doc, sel = state.selection;
  let only: ((i: number) => boolean) | undefined;
  if (!sel.empty) { const a = doc.resolve(sel.from).index(0), b = doc.resolve(sel.to).index(0); only = (i) => i >= a && i <= b; }
  const out = inferVerbatim(doc, only);
  const tr = state.tr;
  let pos = doc.content.size;
  for (let i = doc.childCount - 1; i >= 0; i--) {
    const old = doc.child(i);
    pos -= old.nodeSize;
    if (out[i] !== old) tr.replaceWith(pos, pos + old.nodeSize, out[i]);
  }
  if (!tr.docChanged) return false;
  dispatch?.(tr.scrollIntoView());
  return true;
};

function rng(seed: number) {
  let a = seed;
  const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { int: (n: number) => Math.floor(next() * n), pick: <T,>(a: readonly T[]) => a[Math.floor(next() * a.length)] };
}
type Rng = ReturnType<typeof rng>;

const b = () => M.bold.create(), u = () => M.underline.create(), sz = (pt: number) => M.size.create({ pt });
const LINK = M.link.create({ href: 'https://example.org' });
const t = (s: string, marks: Mark[] = []) => schema.text(s, marks);
const WORDS = ['grid', 'load', 'blackouts', 'data', 'centers', 'cascade', 'warming', 'the', 'and', 'will'];
const words = (r: Rng, n: number) => Array.from({ length: n }, () => r.pick(WORDS)).join(' ');
const extras = (r: Rng): PMNode[] => {
  const k = r.int(14);
  return k === 0 ? [hard_break.create()] : k === 1 ? [footnote.create({ content: [{ type: 'text', text: 'note' }] })] : k === 2 ? [image.create({ src: 'data:image/png;base64,AA' })] : k === 3 ? [t(' see ', [LINK])] : [];
};
/** One paragraph of a Google Docs download, or one already in Verbatim styles. */
function para(r: Rng): PMNode {
  const k = r.int(10);
  if (k === 0) return paragraph.create({ style: r.pick(['pocket', 'hat', 'block', 'tag']) }, [t(words(r, 1 + r.int(4))), ...extras(r)]);
  if (k === 1) return paragraph.create({ style: 'normal' }, [t(words(r, 2 + r.int(3)) + '.', [b(), sz(r.pick([13, 16, 22]))])]); // a tag or heading by size
  if (k === 2) return paragraph.create({ style: 'normal' }, [t(`Smith ${10 + r.int(16)}.`, [b(), sz(13)]), t(' Senior Lecturer, https://example.com'), ...extras(r)]); // a cite
  if (k === 3) return paragraph.create({ style: 'normal' }, [t(words(r, 3), [b()]), ...extras(r)]); // a bold line: block or analytic
  if (k === 4) return paragraph.create();
  // card text: small, with underlining, bold underlining or bold reads
  const kids: PMNode[] = [];
  for (let i = 1 + r.int(5); i > 0; i--) {
    kids.push(t(words(r, 1 + r.int(4)) + ' ', r.pick([[sz(8)], [u()], [b(), u()], [b()], [sz(11)], [], [M.highlight.create({ color: 'cyan' }), u()]])));
    kids.push(...extras(r));
  }
  return paragraph.create({ style: 'normal' }, kids);
}
const paras = (r: Rng, n: number) => Array.from({ length: n }, () => para(r));
const cell = (r: Rng) => table_cell.create(null, paras(r, 1 + r.int(2)));
function makeDoc(r: Rng) {
  const kids = paras(r, 4 + r.int(14));
  if (r.int(2)) kids.splice(r.int(kids.length), 0, table.create(null, [0, 1].map(() => table_row.create(null, [cell(r), cell(r)]))));
  // a reference copy of one body line, at the end, that follows its source
  if (!r.int(3)) {
    const body = paragraph.create(null, t('linked words')), before = kids.reduce((n, x) => n + x.nodeSize, 0), start = before + body.nodeSize;
    const references = [{ from: before + 1, to: before + 1 + body.content.size, start, end: start + body.nodeSize, by: 0, hl: 'keep', heading: false }];
    return schema.node('doc', { references }, [...kids, body, paragraph.create(null, t('linked words')), paragraph.create(null, t('the end'))]);
  }
  return schema.node('doc', null, kids);
}

const maps = (m: Mapping, size: number) => {
  const out: unknown[] = [];
  for (let p = 0; p <= size; p++) for (const side of [-1, 1]) {
    const r = m.mapResult(p, side);
    out.push([p, side, r.pos, r.deleted, r.deletedBefore, r.deletedAfter, r.deletedAcross]);
  }
  return out;
};
const notes = (s: EditorState) => footnotePlugin.getState(s)!.decos.find().map((d) => [d.from, d.to, (d as unknown as { type: { attrs?: unknown } }).type.attrs]);
const view = (s: EditorState) => ({
  doc: s.doc.toJSON(), sel: s.selection.toJSON(), notes: notes(s), marks: [...numberMarks(s)], rows: outlineNumbers(s),
  refs: s.doc.attrs.references, cards: [...cardIndex(s.doc).cards], back: cardLinksKey.getState(s),
});
function take(state: EditorState, cmd: Command) {
  let tr: Transaction | null = null;
  expect(cmd(state, (x) => { tr = x; })).toBe(true);
  return tr! as Transaction;
}

function setup(r: Rng) {
  let state = createState(makeDoc(r));
  // number every heading the file already has
  if (r.int(2)) {
    state = state.apply(state.tr.setSelection(new AllSelection(state.doc)));
    toggleRole('number')(state, (tr) => { state = state.apply(tr); });
  }
  const size = state.doc.content.size, at = () => state.doc.resolve(r.int(size + 1));
  const k = r.int(4);
  state = state.apply(state.tr.setSelection(k === 0 ? new AllSelection(state.doc) : k === 1 ? TextSelection.between(at(), at()) : TextSelection.near(at())));
  return state;
}

describe('Auto-Format to Verbatim in one step', () => {
  // 400 documents, in parts so a slow CI machine stays inside the time limit of one test
  it.each([1, 51, 101, 151, 201, 251, 301, 351])('gives what one replace per paragraph gives: doc, selection, mapping, plugins, undo, redo, typing before and after, and JSON (from seed %i)', (first) => {
    let cases = 0;
    for (let seed = first; seed < first + 50; seed++) {
      const r = rng(seed), state = setup(r);
      const old = oldAutoFormat(state) ? take(state, oldAutoFormat) : null;
      if (!old) { expect(autoFormatVerbatim(state)).toBe(false); continue; }
      cases++;
      const now = take(state, autoFormatVerbatim), size = state.doc.content.size;
      now.doc.check();
      expect(now.steps.length).toBeLessThanOrEqual(3);
      expect(now.steps.every((s) => s instanceof ReplaceRangesStep)).toBe(true);
      expect([now.selectionSet, now.scrolledIntoView]).toEqual([old.selectionSet, old.scrolledIntoView]);
      expect(maps(now.mapping, size)).toEqual(maps(old.mapping, size));
      expect(maps(now.mapping.invert(), now.doc.content.size)).toEqual(maps(old.mapping.invert(), now.doc.content.size));
      // decorations (another person's caret), in table cells too
      const carets = DecorationSet.create(state.doc, Array.from({ length: 4 }, () => Decoration.widget(r.int(size + 1), () => document.createElement('i'), { side: r.pick([-1, 1]) })));
      const drawn = (m: Mapping) => carets.map(m, now.doc).find().map((d) => d.from).sort((x, y) => x - y);
      expect(drawn(forDecorations(now.mapping))).toEqual(drawn(old.mapping));
      // each step and its inverse, replayed from JSON (crash recovery, version history, a live peer)
      let doc = state.doc;
      for (const s of now.steps) {
        const inverse = s.invert(doc), next = s.apply(doc).doc!;
        for (const [step, from] of [[s, doc], [inverse, next]] as const) {
          const json = JSON.stringify(step), back = Step.fromJSON(schema, JSON.parse(json));
          expect(JSON.stringify(back)).toBe(json);
          expect(back.apply(from).doc!.eq(step.apply(from).doc!)).toBe(true);
        }
        // undo puts back the very paragraph objects, as doc.slice did: plugins remember headings by node (card numbers)
        const back = inverse.apply(next).doc!;
        expect(back.content.content.every((n, i) => n === doc.child(i))).toBe(true);
        doc = next;
      }
      let a = state.apply(old), c = state.apply(now);
      // typing right after, in a changed paragraph or not: it joins the format's undo, or not, the same way
      for (let k = 0; k < 3; k++) {
        const p = TextSelection.near(a.doc.resolve(r.int(a.doc.content.size + 1))).from;
        const [ta, tc] = [a.apply(a.tr.insertText('x', p)), c.apply(c.tr.insertText('x', p))];
        expect(view(tc.apply(take(tc, undo)))).toEqual(view(ta.apply(take(ta, undo))));
      }
      // and typing right before it
      for (let k = 0; k < 3; k++) {
        const p = TextSelection.near(state.doc.resolve(r.int(state.doc.content.size + 1))).from, typed = state.apply(state.tr.insertText('x', p));
        const [ta, tc] = [oldAutoFormat, autoFormatVerbatim].map((cmd) => { const s = typed.apply(take(typed, cmd)); return s.apply(take(s, undo)); });
        expect(view(tc)).toEqual(view(ta));
      }
      expect(view(c)).toEqual(view(a));
      for (const cmd of [undo, redo, undo, redo]) {
        const [ua, uc] = [take(a, cmd), take(c, cmd)];
        expect(maps(uc.mapping, c.doc.content.size)).toEqual(maps(ua.mapping, a.doc.content.size));
        a = a.apply(ua); c = c.apply(uc);
        expect(view(c)).toEqual(view(a));
        if (cmd === undo) expect(c.doc.eq(state.doc)).toBe(true);
      }
    }
    expect(cases).toBeGreaterThan(30);
  });

  it('makes one step, and no per-paragraph replace, however many paragraphs change', () => {
    const r = rng(7), kids: PMNode[] = [];
    for (let i = 0; i < 1500; i++) kids.push(paragraph.create(null, t(`Point ${i} here.`, [b(), sz(13)])), paragraph.create(null, t(`Smith ${i}.`, [b(), sz(13)])), paragraph.create(null, t(words(r, 8), [sz(8)])), paragraph.create(null, t('The report found more.', [sz(8)])));
    let s = createState(schema.node('doc', null, kids));
    const apply = vi.spyOn(ReplaceStep.prototype, 'apply'), invert = vi.spyOn(ReplaceStep.prototype, 'invert'), slice = vi.spyOn(s.doc, 'slice');
    const tr = take(s, autoFormatVerbatim);
    expect(tr.steps.length).toBe(3); // the last and the first paragraph alone, so typing beside them joins the undo as before
    expect((tr.steps[1] as ReplaceRangesStep).parts.length).toBeGreaterThan(4000);
    // undo puts back the very paragraphs, even the many that are alike
    const back = tr.steps[1].invert(tr.docs[1]).apply(tr.docs[2]).doc!;
    expect(back.content.content.every((n, i) => n === tr.docs[1].child(i))).toBe(true);
    s = s.apply(tr);
    s = s.apply(take(s, undo));
    s = s.apply(take(s, redo));
    // never one plain step per paragraph, nor the slow way round inside the step of many
    expect(apply.mock.calls.length).toBe(0);
    expect(invert.mock.calls.length).toBe(0);
    expect(slice).not.toHaveBeenCalled();
    apply.mockRestore(); invert.mockRestore(); slice.mockRestore();
  });

  it('takes whole paragraphs and text inside one together, the slow way', () => {
    const doc = schema.node('doc', null, [paragraph.create(null, t('a')), paragraph.create(null, t('bc'))]);
    const step = new ReplaceRangesStep([new ReplaceStep(0, 3, new Slice(Fragment.from(paragraph.create(null, t('x'))), 0, 0)), new ReplaceStep(4, 5, new Slice(Fragment.from(t('Z')), 0, 0))]);
    expect(step.apply(doc).doc!.eq(schema.node('doc', null, [paragraph.create(null, t('x')), paragraph.create(null, t('Zc'))]))).toBe(true);
  });

  it('ends the same on both peers of a live doc, with an edit by the other peer on the way, as before', async () => {
    Object.assign(document, { elementFromPoint: () => null });
    const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => zero as DOMRect;
    Element.prototype.scrollIntoView = () => {};
    globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
    const tick = (ms = 0) => new Promise<void>((res) => setTimeout(res, ms));
    const doc = createState(makeDoc(rng(11))).doc;
    const ends: PMNode[][] = [];
    for (const cmd of [oldAutoFormat, autoFormatVerbatim]) {
      const hb = newBinding(); hb.doc.setPeerId(1n);
      seed(hb, doc);
      const mount = (b: typeof hb, d: PMNode) => { const el = document.createElement('div'); document.body.append(el); return createView(el, () => {}, liveState(createState(d), b, { name: 'x', color: '#2563eb' })); };
      const host = mount(hb, doc), jb = newBinding(); jb.doc.setPeerId(2n);
      jb.doc.import(hb.doc.export({ mode: 'snapshot' }));
      const joiner = mount(jb, docOf(jb)!);
      const trade = async () => { for (let i = 0; i < 2; i++) { jb.doc.import(hb.doc.export({ mode: 'update', from: jb.doc.oplogVersion() })); hb.doc.import(jb.doc.export({ mode: 'update', from: hb.doc.oplogVersion() })); await tick(); } };
      await trade();
      // the other peer types while the host formats, before either hears of the other's edit
      joiner.dispatch(joiner.state.tr.insertText('typed ', 3));
      expect(cmd(host.state, host.dispatch)).toBe(true);
      await trade();
      expect(host.state.doc.eq(joiner.state.doc)).toBe(true);
      const formatted = host.state.doc;
      await tick(600); // past the undo merge time, so the format is an undo step of its own
      expect(liveUndo(host.state, host.dispatch)).toBe(true);
      await trade();
      expect(host.state.doc.eq(joiner.state.doc)).toBe(true);
      ends.push([formatted, host.state.doc]);
      host.destroy(); joiner.destroy();
      document.body.innerHTML = '';
    }
    expect(ends[0][0].eq(ends[0][1])).toBe(false); // the format did something, and undo took it back
    expect(ends[1][0].eq(ends[0][0])).toBe(true);
    expect(ends[1][1].eq(ends[0][1])).toBe(true);
  }, 60_000);

  describe('what an outside check found against the old command', () => {
    const plain = (pt: number, text = 'abc', marks: Mark[] = []) => paragraph.create(null, t(text, [sz(pt), ...marks]));
    const both = <T,>(f: (cmd: Command) => T) => [oldAutoFormat, autoFormatVerbatim].map(f);

    it('typing just before the format stays its own undo, as does typing just after', () => {
      const doc = schema.node('doc', null, [plain(10), plain(10), plain(10)]);
      for (const where of ['before', 'after'] as const) {
        const [a, c] = both((cmd) => {
          let s = createState(doc);
          if (where === 'before') s = s.apply(s.tr.insertText('X', 7));
          s = s.apply(take(s, cmd));
          if (where === 'after') s = s.apply(s.tr.insertText('X', 7));
          return s.apply(take(s, undo)).doc;
        });
        expect(c.toJSON()).toEqual(a.toJSON());
        expect(c.textContent).toContain(where === 'before' ? 'X' : 'abcabcabc');
      }
    });

    it('brings card numbers back on redo', () => {
      const doc = schema.node('doc', null, [0, 1, 2].map((i) => plain(16, `Heading ${i}`, [b()])));
      const [a, c] = both((cmd) => {
        let s = createState(doc);
        s = s.apply(take(s, cmd));
        s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
        toggleRole('number')(s, (tr) => { s = s.apply(tr); });
        const numbered = numberMarks(s).size;
        let undos = 0;
        while (!s.doc.eq(doc)) { s = s.apply(take(s, undo)); undos++; }
        for (let i = 0; i < undos; i++) s = s.apply(take(s, redo));
        return { numbered, undos, marks: [...numberMarks(s)], rows: outlineNumbers(s) };
      });
      expect(a.numbered).toBe(3);
      expect(c).toEqual(a);
    });

    it('Replace acts on the same match after the format is undone', () => {
      Element.prototype.scrollIntoView = () => {};
      const doc = schema.node('doc', null, [plain(10), plain(10), plain(10)]);
      const [a, c] = both((cmd) => {
        const view = createView(document.body.appendChild(document.createElement('div')), () => {}, doc);
        try {
          cmd(view.state, view.dispatch);
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 7)));
          setQuery(view, 'abc');
          replaceOne(view, 'Z');
          return { doc: view.state.doc.toJSON(), anchor: findInfo(view.state)!.anchor };
        } finally { view.destroy(); document.body.innerHTML = ''; }
      });
      expect(c).toEqual(a);
    });

    it('never joins Replace All\'s matches: only whole paragraphs merge', () => {
      const text = (at: number) => new ReplaceStep(at, at + 1, new Slice(Fragment.from(t('Z')), 0, 0));
      expect(new ReplaceRangesStep([text(1), text(3)]).merge(new ReplaceRangesStep([text(2)]))).toBeNull();
      const para = (at: number) => new ReplaceStep(at, at + 5, new Slice(Fragment.from(plain(10)), 0, 0));
      expect(new ReplaceRangesStep([para(0)]).merge(new ReplaceRangesStep([para(5)]))!.parts.map((p) => [p.from, p.to])).toEqual([[0, 10]]);
    });
  });
});
