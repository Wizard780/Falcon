// @vitest-environment jsdom
// Switching tabs when the two docs are drawn at different places (one scrolled down) draws the incoming doc from scratch
// (swapState in editor.ts). ProseMirror's compare against the outgoing doc's views inserted a placeholder in front of a
// drawn view that refused it, once per paragraph, each insert shifting the rest of the list: quadratic in the file.
import { afterEach, describe, expect, it } from 'vitest';
import { TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { createState, createView, swapState } from '../src/editor/editor';
import { windowKey } from '../src/editor/window';
import { schema } from '../src/editor/schema';

const STYLES = ['normal', 'normal', 'normal', 'tag', 'normal', 'undertag', 'block', 'analytic'];
const p = (t: string, style = 'normal') => schema.nodes.paragraph.create({ style }, t ? schema.text(t) : undefined);
const cell = (t: string) => schema.nodes.table_cell.create(null, p(t));
const table = (t: string) => schema.nodes.table.create(null, schema.nodes.table_row.create(null, [cell(t), cell(`${t}b`)]));
/** A doc of `n` blocks opening with `first` (a different opening style per file, as real files have), some tables in it. */
const file = (name: string, n: number, first: string, rnd: () => number = () => 0.5) => schema.nodes.doc.create(null, Array.from({ length: n }, (_, i) =>
  i === 0 ? p(`${name} opening`, first) : i % 97 === 50 ? table(`${name} cell ${i}`) : p(`${name} paragraph ${i}`, STYLES[Math.floor(rnd() * STYLES.length)])));

let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; document.body.innerHTML = ''; });
function view(state: EditorState) {
  const mount = document.createElement('div');
  document.body.append(mount);
  const v = createView(mount, () => {}, state);
  views.push(v);
  return v;
}
/** `doc`'s tab as it was stashed: drawn at [from, to) (jsdom lays nothing out, so the range is set as a scroll would). */
const tab = (doc: PMNode, from = 0, to = 80, caret = from) => {
  const s = createState(doc);
  let pos = 0;
  for (let i = 0; i < Math.min(caret, doc.childCount - 1); i++) pos += doc.child(i).nodeSize;
  return s.apply(s.tr.setMeta(windowKey, { from, to }).setSelection(TextSelection.near(s.doc.resolve(pos + 1))));
};
/** List elements the swap shifts by inserting into the middle of an array (an append shifts none). */
function shifted(f: () => void) {
  const splice = Array.prototype.splice;
  let moved = 0;
  Array.prototype.splice = function (this: unknown[], start: number, del?: number, ...items: unknown[]) {
    if (items.length && !del && start >= 0 && start < this.length) moved += this.length - start;
    return (splice as (...a: unknown[]) => unknown[]).call(this, start, del, ...items);
  } as typeof splice;
  try { f(); } finally { Array.prototype.splice = splice; }
  return moved;
}

describe('a tab switch between docs drawn at different places', () => {
  it('draws the incoming doc without inserting into the middle of the outgoing views, at any file size', () => {
    const back = (n: number) => {
      const v = view(tab(file('B', n, 'hat')));
      return shifted(() => swapState(v, tab(file('A', n, 'pocket'), n / 2, n / 2 + 48)));
    };
    const n2 = back(2000), n4 = back(4000);
    // today: every one of the 2000 paragraphs went in at the front of the list, ~2000²/2 elements moved, 4x per doubling
    expect(n2).toBeLessThan(2000 * 4);
    expect(n4).toBeLessThan(4000 * 4);
  });

  it('the away direction too: leaving a scrolled-down doc for one at the top', () => {
    const v = view(tab(file('A', 3000, 'pocket'), 1500, 1548));
    expect(shifted(() => swapState(v, tab(file('B', 3000, 'hat'))))).toBeLessThan(3000 * 4);
  });

  it('the page, selection and later edits come out as drawn by the compare, over seeded random switches', () => {
    let seed = 7;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    // big files (grouped placeholders) and small ones, a scrolled-down tab, one at the top
    const docs = [file('L', 1600, 'pocket', rnd), file('M', 1100, 'hat', rnd), file('S', 300, 'block', rnd), file('T', 40, 'tag', rnd)];
    const tabsNow: EditorState[] = docs.map((d) => tab(d)), tabsWas = [...tabsNow];
    const now = view(tabsNow[0]), was = view(tabsWas[0]);
    // the reference: the swap as it was, always comparing with the outgoing views
    const oldSwap = (v: EditorView, s: EditorState) => v.setProps({ state: s });
    // Two leftovers of the compare's reuse that nobody sees: class order on a drawn paragraph, and an old height on a
    // placeholder folded into a group (display: none, its group's first element has the height)
    const html = (e: Element) => e.outerHTML.replace(/class="([^"]*)"/g, (_, c: string) => `class="${c.split(' ').filter(Boolean).sort().join(' ')}"`)
      .replace(/^(<[a-z0-9]+ class="[^"]*f-folded[^"]*"[^>]*?) style="height: [^"]*"/, '$1');
    const same = () => {
      const k = [...now.dom.children].findIndex((e, j) => !was.dom.children[j] || html(e) !== html(was.dom.children[j]));
      expect(k < 0 ? '' : `${k}: ${html(now.dom.children[k]).slice(0, 300)}`).toBe(k < 0 ? '' : `${k}: ${html(was.dom.children[k]).slice(0, 300)}`);
      expect(now.dom.children.length).toBe(was.dom.children.length);
      expect(now.state.doc.eq(was.state.doc)).toBe(true);
      expect(now.state.selection.toJSON()).toEqual(was.state.selection.toJSON());
      expect(windowKey.getState(now.state)!.drawn).toEqual(windowKey.getState(was.state)!.drawn);
      expect(now.dom.children.length).toBe(now.state.doc.childCount);
    };
    let cur = 0, afresh = 0;
    for (let step = 0; step < 60; step++) {
      // scroll the current tab somewhere, put the caret somewhere, or type, then switch
      const n = now.state.doc.childCount, r = rnd(), i = Math.floor(rnd() * n), from = Math.floor(rnd() * n / 48) * 48;
      for (const v of [now, was]) {
        let pos = 0; for (let k = 0; k < i; k++) pos += v.state.doc.child(k).nodeSize;
        if (r < 0.5) v.dispatch(v.state.tr.setMeta(windowKey, { from, to: Math.min(n, from + 96) }));
        else if (r < 0.8) v.dispatch(v.state.tr.setSelection(TextSelection.near(v.state.doc.resolve(pos + 1))));
        else v.dispatch(v.state.tr.insertText('typed '));
      }
      same();
      tabsNow[cur] = now.state;
      tabsWas[cur] = was.state;
      const next = (cur + 1 + Math.floor(rnd() * (docs.length - 1))) % docs.length;
      const table0 = now.props.nodeViews?.table;
      swapState(now, tabsNow[next]);
      oldSwap(was, tabsWas[next]);
      if (now.props.nodeViews?.table !== table0) afresh++;
      cur = next;
      same();
    }
    expect(afresh).toBeGreaterThan(10); // the from-scratch draw really ran, often
  }, 30_000);

  it('two tabs drawn at the same place still compare, as before (nothing drawn again)', () => {
    const v = view(tab(file('B', 500, 'hat')));
    const table0 = v.props.nodeViews?.table;
    swapState(v, tab(file('A', 500, 'pocket')));
    expect(v.props.nodeViews?.table).toBe(table0);
  });

  it('a tab that will be scrolled to a bare pixel offset compares, so far paragraphs keep the heights that offset was measured on', () => {
    const v = view(tab(file('B', 500, 'hat')));
    const table0 = v.props.nodeViews?.table;
    swapState(v, tab(file('A', 500, 'pocket'), 240, 288), false);
    expect(v.props.nodeViews?.table).toBe(table0);
  });

  it('two states of one doc (sharing their paragraphs) compare even when drawn at different places, keeping shared elements', () => {
    const a = tab(file('A', 3000, 'pocket'), 1500, 1548);
    const v = view(a);
    const kept = v.dom.children[2900];
    const b = a.apply(a.tr.insertText('edited ', 3).setMeta(windowKey, { from: 0, to: 96 }));
    swapState(v, b);
    expect(v.dom.children[2900]).toBe(kept);
  });

  it('after a fresh draw the view edits, draws later scrolls and swaps, and keeps its views across edits', () => {
    const big = file('A', 3000, 'pocket');
    const v = view(tab(file('B', 3000, 'hat')));
    swapState(v, tab(big, 1500, 1548, 1520));
    const kid = (i: number) => v.dom.children[i] as HTMLElement;
    expect(kid(1520).classList.contains('f-far')).toBe(false);
    expect(kid(10).classList.contains('f-far')).toBe(true);
    const far = kid(2900), drawn = kid(1530);
    v.dispatch(v.state.tr.insertText('typed here '));
    expect(kid(1520).textContent).toContain('typed here');
    expect(kid(2900)).toBe(far); // an edit compares as ever: views kept
    expect(kid(1530)).toBe(drawn);
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 96, to: 192 }));
    expect(kid(100).classList.contains('f-far')).toBe(false);
    expect(kid(1530).classList.contains('f-far')).toBe(true);
    expect(kid(2900)).toBe(far);
    // and a swap to a doc drawn at the same place compares (no second redraw)
    const table1 = v.props.nodeViews?.table;
    swapState(v, tab(file('C', 3000, 'pocket'), 96, 192));
    expect(v.props.nodeViews?.table).toBe(table1);
  });
});
