// Replace All's step of many ranges against one insertText or delete per match, from the last match back: what
// Replace All did before, and still does for a few matches.
import { describe, expect, it, vi } from 'vitest';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { closeHistory, redo, undo } from 'prosemirror-history';
import { AllSelection, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { canJoin, canSplit, Step, type Mapping } from 'prosemirror-transform';
import { formatCite } from '../src/editor/ai-cite';
import { cardIndex, cardLinksKey } from '../src/editor/card-links';
import { createState } from '../src/editor/editor';
import { findInfo, replaceAll, setQuery } from '../src/editor/find';
import { footnotePlugin } from '../src/editor/footnotes';
import { bridge } from '../src/editor/host';
import { numberMarks, outlineNumbers, toggleRole } from '../src/editor/nav/numbering';
import { P, setPref } from '../src/editor/prefs';
import { forDecorations, ReplaceRangesStep, replaceRanges } from '../src/editor/replace-ranges-step';
import { schema } from '../src/editor/schema';

const { paragraph, table, table_row, table_cell, hard_break, footnote, image } = schema.nodes;
const M = schema.marks;
type Range = { from: number; to: number };

function rng(seed: number) {
  let a = seed;
  const next = () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { int: (n: number) => Math.floor(next() * n), pick: <T,>(a: readonly T[]) => a[Math.floor(next() * a.length)] };
}
type Rng = ReturnType<typeof rng>;

const LINK = M.link.create({ href: 'https://example.org' }), MARKS: Mark[][] = [[], [], [LINK], [M.bold.create()], [LINK, M.bold.create()], [M.underline.create()]];
function line(r: Rng) {
  const kids: PMNode[] = [];
  for (let i = r.int(7); i > 0; i--) {
    const k = r.int(12);
    if (k === 0) kids.push(hard_break.create());
    else if (k === 1) kids.push(footnote.create());
    else if (k === 2) kids.push(image.create({ src: 'data:image/png;base64,AA' }));
    else kids.push(schema.text(Array.from({ length: 1 + r.int(5) }, () => r.pick(['a', 'a', 'b', ' '])).join(''), r.pick(MARKS)));
  }
  return paragraph.create({ style: r.pick(['normal', 'normal', 'tag', 'block']) }, kids);
}
const lines = (r: Rng, n: number) => Array.from({ length: n }, () => line(r));
const makeDoc = (r: Rng) => schema.node('doc', null, [...lines(r, 1 + r.int(4)),
  ...(r.int(2) ? [table.create(null, [0, 1].map(() => table_row.create(null, [0, 1].map(() => table_cell.create(null, lines(r, 1 + r.int(2)))))))] : []), ...lines(r, 1 + r.int(4))]);

function find(doc: PMNode, q: string): Range[] {
  const out: Range[] = [];
  doc.descendants((p, pos) => {
    if (!p.isTextblock) return true;
    const t = p.textBetween(0, p.content.size, undefined, '\uFFFC');
    for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) out.push({ from: pos + 1 + i, to: pos + 1 + i + q.length });
    return false;
  });
  return out;
}
function oneByOne(tr: Transaction, ranges: Range[], text: string) {
  for (const { from, to } of [...ranges].reverse()) if (text) tr.insertText(text, from, to); else tr.delete(from, to);
}
const maps = (m: Mapping, size: number, skip = new Set<number>()) => {
  const out: unknown[] = [];
  for (let p = 0; p <= size; p++) for (const side of [-1, 1]) {
    const r = m.mapResult(p, side);
    if (!skip.has(p)) out.push([p, side, m.map(p, side), r.pos, r.deleted, r.deletedBefore, r.deletedAfter, r.deletedAcross]);
  }
  return out;
};
const notes = (s: EditorState) => footnotePlugin.getState(s)!.decos.find().map((d) => [d.from, d.to, (d as unknown as { type: { attrs?: unknown } }).type.attrs]);
const same = (a: EditorState, b: EditorState) => {
  expect(notes(a)).toEqual(notes(b));
  expect(a.doc.toJSON()).toEqual(b.doc.toJSON());
  expect(a.selection.toJSON()).toEqual(b.selection.toJSON());
};
function run(state: EditorState, cmd: typeof undo) {
  let tr: Transaction | null = null;
  expect(cmd(state, (t) => { tr = t; })).toBe(true);
  return tr! as Transaction;
}
const QUERIES = ['a', 'ab', 'aa', 'ba'], TEXTS = ['', 'X', 'ab', 'longer'];

const touching = (m: Range[]) => m.some((x, i) => i > 0 && m[i - 1].to >= x.from);

/** The state before a replace of every match, and the two transactions that make it. */
function setup(r: Rng) {
  let state = createState(makeDoc(r));
  const size = state.doc.content.size, at = () => state.doc.resolve(r.int(size + 1));
  state = state.apply(state.tr.setSelection(r.int(8) ? TextSelection.between(at(), at()) : new AllSelection(state.doc)));
  if (!r.int(5)) state = state.apply(state.tr.setStoredMarks([M.italic.create()]));
  return state;
}
function both(r: Rng, state: EditorState) {
  const ranges = find(state.doc, r.pick(QUERIES)), text = r.pick(TEXTS);
  if (!ranges.length) return null;
  const old = closeHistory(state.tr), now = closeHistory(state.tr);
  oneByOne(old, ranges, text);
  replaceRanges(now, ranges, text, 1 + r.int(6));
  return { ranges, text, old, now };
}

describe('a replace of many ranges in one step', () => {
  // 600 documents, in four parts so that a slow CI machine stays inside the time limit of one test
  it.each([1, 151, 301, 451])('gives what replacing each match in turn gives: doc, caret, marks, mapping, undo, redo and JSON (from seed %i)', (first) => {
    let cases = 0;
    for (let seed = first; seed < first + 150; seed++) {
      const r = rng(seed), state = setup(r), t = both(r, state);
      if (!t) continue;
      cases++;
      const { old, now, ranges, text } = t, size = state.doc.content.size;
      now.doc.check();
      expect(now.steps.slice(0, -1).every((s) => s instanceof ReplaceRangesStep)).toBe(true);
      expect([now.selectionSet, now.storedMarks]).toEqual([old.selectionSet, old.storedMarks]);
      expect(maps(now.mapping, size)).toEqual(maps(old.mapping, size));
      expect(maps(now.mapping.invert(), now.doc.content.size)).toEqual(maps(old.mapping.invert(), now.doc.content.size));
      // decorations (another person's caret), in table cells too
      const carets = DecorationSet.create(state.doc, Array.from({ length: 4 }, () => Decoration.widget(r.int(size + 1), () => document.createElement('i'), { side: r.pick([-1, 1]) })));
      const drawn = (m: Mapping) => carets.map(m, now.doc).find().map((d) => d.from).sort((x, y) => x - y);
      expect(drawn(forDecorations(now.mapping))).toEqual(drawn(old.mapping));
      // each step, and its inverse, is the same after a trip through JSON
      let doc = state.doc;
      for (const s of now.steps) {
        const inverse = s.invert(doc);
        for (const [step, from] of [[s, doc], [inverse, s.apply(doc).doc!]] as const) {
          const json = JSON.stringify(step), back = Step.fromJSON(schema, JSON.parse(json));
          expect(JSON.stringify(back)).toBe(json);
          expect(back.apply(from).doc!.toJSON()).toEqual(step.apply(from).doc!.toJSON());
          expect(String(back.getMap())).toBe(String(step.getMap()));
        }
        doc = s.apply(doc).doc!;
        expect(inverse.apply(doc).doc!.eq(now.docs[now.steps.indexOf(s)])).toBe(true);
      }
      let a = state.apply(old), b = state.apply(now);
      same(b, a);
      // the history joins the undo of matches that touch: a position inside such a run went to its edge, now to its match's
      const joined = new Set<number>();
      ranges.forEach((m, i) => {
        if (i && ranges[i - 1].to === m.from) for (let k = 1 - text.length, p = old.mapping.map(m.from, -1); k < text.length; k++) joined.add(p + k);
      });
      for (const cmd of [undo, redo, undo]) {
        const [ua, ub] = [run(a, cmd), run(b, cmd)];
        if (cmd === undo && text) expect(maps(ub.mapping, b.doc.content.size, joined)).toEqual(maps(ua.mapping, a.doc.content.size, joined));
        a = a.apply(ua); b = b.apply(ub);
        same(b, a);
        if (cmd === undo) expect(b.doc.toJSON()).toEqual(state.doc.toJSON());
      }
    }
    expect(cases).toBeGreaterThan(100);
  });

  // Matches that touch, or that such an edit brings together, are the next test: there the two differ on purpose.
  it('undoes and redoes the same around edits that undo skips', () => {
    let cases = 0;
    for (let seed = 1; seed <= 1500; seed++) {
      const r = rng(seed + 10_000);
      let state = setup(r);
      // an edit before it, inside what may become a match
      const spot = find(state.doc, 'a');
      if (!spot.length) continue;
      const at = r.pick(spot);
      state = state.apply(closeHistory(state.tr).insertText(r.pick(['a', 'ab', 'aa', 'b']), at.from, at.to));
      const t = both(r, state);
      if (!t || touching(t.ranges)) continue;
      let a = state.apply(t.old), b = state.apply(t.now), places = t.ranges;
      const follow = (tr: Transaction) => { places = places.map((m) => ({ from: tr.mapping.map(m.from, -1), to: tr.mapping.map(m.to, 1) })); return tr; };
      follow(t.old);
      cases++;
      const outside = () => {
        const size = a.doc.content.size, p = a.doc.resolve(r.int(size + 1));
        if (!p.parent.isTextblock) return;
        const kind = r.int(5), end = Math.min(p.end(), p.pos + 1 + r.int(5));
        const edit = (s: EditorState) => {
          const tr = s.tr.setMeta('addToHistory', false);
          return kind === 0 ? tr.insertText('new', p.pos) : kind === 1 && end > p.pos ? tr.delete(p.pos, end) :
            kind === 2 && canSplit(s.doc, p.pos) ? tr.split(p.pos) : kind === 3 && p.depth === 1 && canJoin(s.doc, p.after()) ? tr.join(p.after()) : tr;
        };
        b = b.apply(edit(b)); a = a.apply(follow(edit(a)));
      };
      outside(); outside();
      for (const cmd of [undo, undo, redo, redo, undo, undo]) {
        const can = cmd(a);
        expect(cmd(b)).toBe(can);
        if (!can || touching(places)) break;
        a = a.apply(follow(run(a, cmd))); b = b.apply(run(b, cmd));
        expect({ seed, doc: b.doc.toJSON() }).toEqual({ seed, doc: a.doc.toJSON() });
        if (!r.int(3)) outside();
      }
    }
    expect(cases).toBeGreaterThan(300);
  });
});

describe('beside edits that undo skips', () => {
  it('undo of matches that touch keeps what the edit did', () => {
    // a step per match brought back deleted text, and lost what was typed between two matches
    for (const [edit, want] of [
      [(tr: Transaction) => tr.insertText('new', 5), 'aanewaab'],
      [(tr: Transaction) => tr.delete(2, 6), 'aaab'],
    ] as const) {
      let s = createState(schema.node('doc', null, [paragraph.create(null, schema.text('aaaab'))]));
      const tr = closeHistory(s.tr);
      replaceRanges(tr, find(s.doc, 'a'), 'XY');
      s = s.apply(tr);
      s = s.apply(edit(s.tr.setMeta('addToHistory', false)));
      expect(s.apply(run(s, undo)).doc.textContent).toBe(want);
    }
  });

  it('typing right after, by one of the matches, is its own undo', () => {
    let s = createState(schema.node('doc', null, Array.from({ length: 10 }, () => paragraph.create(null, schema.text('the cat')))));
    const tr = closeHistory(s.tr);
    replaceRanges(tr, find(s.doc, 'the'), 'a');
    s = s.apply(tr);
    const all = s.doc;
    let at = 0;
    s.doc.forEach((_n, pos, i) => { if (i === 5) at = pos + 2; });
    s = s.apply(s.tr.insertText('!', at));
    expect(s.apply(run(s, undo)).doc.eq(all)).toBe(true);
  });
});

const text = (t: string, ...marks: Mark[]) => schema.text(t, marks);
const p = (style: string, ...kids: PMNode[]) => paragraph.create({ style }, kids);
const viewOf = (doc: PMNode) => new EditorView(document.createElement('div'), { state: createState(doc) });
const filler = (t: string, n = 250) => Array.from({ length: n }, () => p('normal', text(t)));
/** Replace All in a view beside the same replace match by match, then undo and redo both, comparing `extra` too each time. */
function beside(doc: PMNode, query: string, by: string, start = (s: EditorState) => s, extra = (_s: EditorState): unknown => null) {
  const v = viewOf(doc);
  try {
    v.updateState(start(v.state));
    setQuery(v, query);
    const { matches } = findInfo(v.state)!, tr = closeHistory(v.state.tr), before = v.state;
    let old = v.state, steps = 0;
    oneByOne(tr, matches, by);
    old = old.apply(tr);
    v.setProps({ dispatchTransaction: (t) => { steps = t.steps.length; v.updateState(v.state.apply(t)); } });
    expect(replaceAll(v, by)).toBe(matches.length);
    expect(steps).toBe(1 + Math.ceil((matches.length - 1) / 16_384)); // the case under test: not a step per match
    const after = v.state;
    const check = () => { same(v.state, old); expect(extra(v.state)).toEqual(extra(old)); };
    check();
    for (const cmd of [undo, redo, undo]) {
      old = old.apply(run(old, cmd));
      expect(cmd(v.state, v.dispatch)).toBe(true);
      check();
      if (cmd === undo) expect(v.state.doc.toJSON()).toEqual(before.doc.toJSON());
    }
    return { before, after };
  } finally { v.destroy(); }
}

describe('Replace All in a file with many matches', () => {
  it('handles more matches than one step can hold, as one undo', () => {
    const per = 'the cat and the dog '.repeat(20).trim(), n = 1750; // 70,000 matches
    const v = viewOf(schema.node('doc', null, filler(per, n)));
    try {
      setQuery(v, 'the');
      const doc = v.state.doc;
      expect(replaceAll(v, 'a')).toBe(n * 40);
      expect(v.state.doc.childCount).toBe(n);
      v.state.doc.forEach((x) => { if (x.textContent !== per.replaceAll('the', 'a')) throw new Error(x.textContent); });
      const done = v.state.doc;
      undo(v.state, v.dispatch);
      expect(v.state.doc.eq(doc)).toBe(true);
      expect(undo(v.state, v.dispatch)).toBe(false);
      redo(v.state, v.dispatch);
      expect(v.state.doc.eq(done)).toBe(true);
    } finally { v.destroy(); }
  }, 30_000);

  it('finds "aa" twice in "aaaa", and replaces both', () => {
    const doc = schema.node('doc', null, filler('aaaa'));
    expect(beside(doc, 'aa', 'b').after.doc.child(7).textContent).toBe('bb');
    expect(beside(doc, 'aa', '').after.doc.child(7).content.size).toBe(0);
  });

  it('leaves the paragraph when an empty replacement takes all of its text', () => {
    const cell = () => table_cell.create(null, p('normal', text('gone')));
    const doc = schema.node('doc', null, [p('tag', text('gone')), table.create(null, table_row.create(null, [cell(), cell()])), ...filler('gone')]);
    const { after } = beside(doc, 'gone', '');
    expect(after.doc.childCount).toBe(doc.childCount);
    expect(after.doc.textContent).toBe('');
    expect(after.doc.child(0).attrs.style).toBe('tag');
  });

  it('keeps the formatting a match starts with, and a link only where it goes on', () => {
    const bold = M.bold.create();
    const doc = schema.node('doc', null, [
      p('normal', text('ab', LINK), text(' end')), // the link ends with the match
      p('normal', text('ab more', LINK)), // the link goes on
      p('normal', text('a', bold), text('b')), p('normal', text('a', LINK), text('b', LINK, bold)), p('normal', text('abab', LINK), text('ab')),
      ...filler('ab'),
    ]);
    const { after } = beside(doc, 'ab', 'X');
    const marks = (i: number) => after.doc.child(i).children.map((n) => `${n.text}:${n.marks.map((m) => m.type.name)}`);
    expect([0, 1, 2, 3, 4].map(marks)).toEqual([['X end:'], ['X more:link'], ['X:bold'], ['X:'], ['XXX:']]);
  });

  it('keeps footnotes, numbered headings, card links and a linked reference copy right', () => {
    const cite = M.cite.create(), card = (i: number) => [
      p('tag', text(`ab claim ${i}`), ...(i % 5 ? [] : [footnote.create({ content: [{ type: 'text', text: `note ${i}` }] })])),
      p('normal', text(`Smith ${10 + i}`, cite), text(' ab University')), p('normal', text('body ab ab'), footnote.create(), text(`ab as Smith ${10 + i} says`)),
    ];
    const cards = [p('block', text('Block ab')), ...Array.from({ length: 60 }, (_, i) => card(i)).flat()];
    // a copy of one body line, at the end, that follows its source
    const body = p('normal', text('linked words')), before = cards.reduce((n, x) => n + x.nodeSize, 0);
    const start = before + body.nodeSize;
    const references = [{ from: before + 1, to: before + 1 + body.content.size, start, end: start + body.nodeSize, by: 0, hl: 'keep', heading: false }];
    const doc = schema.node('doc', { references }, [...cards, body, p('normal', text('linked words')), p('normal', text('the end'))]);
    const extra = (s: EditorState) => ({
      marks: [...numberMarks(s)], rows: outlineNumbers(s), refs: s.doc.attrs.references, cards: [...cardIndex(s.doc).cards], back: cardLinksKey.getState(s),
    });
    for (const by of ['', 'longer']) {
      const { before: was, after } = beside(doc, 'ab', by, (s) => {
        s = s.apply(s.tr.setSelection(new AllSelection(s.doc)));
        toggleRole('number')(s, (tr) => { s = s.apply(tr); });
        return s.apply(s.tr.setMeta(cardLinksKey, { push: { pos: 900, top: 5 } }));
      }, extra);
      expect(numberMarks(was).size).toBe(60);
      expect(numberMarks(after).size).toBe(60);
      expect(notes(after).length).toBe(73); // each note, and the list under the page
      const [link] = after.doc.attrs.references;
      expect(after.doc.slice(link.start, link.end).content.textBetween(0, link.end - link.start)).toBe('linked words');
      expect(after.doc.textBetween(link.from, link.to)).toBe('linked words');
    }
    // one that hits the copy itself makes it ordinary text
    expect(beside(doc, 's', 'z', undefined, extra).after.doc.attrs.references).toEqual([]);
  });

  it('changes nothing, and says so, while an AI edit holds one of the matches', async () => {
    setPref(P.aiOn, true);
    let answer!: (r: { text: string }) => void;
    const ask = bridge.aiAsk;
    bridge.aiAsk = vi.fn(() => new Promise<{ text: string }>((r) => { answer = r; }));
    const v = viewOf(schema.node('doc', null, [...filler('word ab'), p('normal', text('held ab cite')), ...filler('ab')]));
    try {
      const at = 250 * 9 + 1;
      v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, at, at + 12)));
      const job = formatCite(v, () => {});
      await vi.waitFor(() => expect(bridge.aiAsk).toHaveBeenCalled());
      setQuery(v, 'ab');
      const doc = v.state.doc;
      expect(replaceAll(v, 'X')).toBe(-1);
      expect(v.state.doc).toBe(doc);
      setQuery(v, 'word'); // none of these are held
      expect(replaceAll(v, 'X')).toBe(250);
      answer({ text: 'New cite' });
      await job;
      expect(v.state.doc.child(250).textContent).toBe('New cite');
    } finally { v.destroy(); bridge.aiAsk = ask; }
  });

  it('refuses a step from JSON that is not well formed', () => {
    const slices = [{ content: [{ type: 'text', text: 'x' }] }];
    for (const json of [{}, { slices, at: [] }, { slices, at: [1, 2] }, { slices, at: [3, 2, 0] }, { slices, at: [1, 4, 0, 3, 5, 0] }, { slices, at: [1, 2, 1] }, { slices, at: [1, '2', 0] }])
      expect(() => Step.fromJSON(schema, { stepType: 'falconReplaceRanges', ...json })).toThrow(RangeError);
  });
});
