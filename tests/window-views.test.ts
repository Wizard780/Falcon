// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { createState, createView, swapState } from '../src/editor/editor';
import { beforeZoom, blockRect, drawNear, startsOf, topChildAt, windowKey } from '../src/editor/window';
import { goToCard, linkBack } from '../src/editor/card-links';
import { findKey, findInfo } from '../src/editor/find';
import { numberingKey, outlineNumbers, type NumMark } from '../src/editor/nav/numbering';
import { moveReadCaret, readDecorations, readKey, toggleMarker } from '../src/editor/read';
import { PREFS_META } from '../src/editor/prefs';
import { schema } from '../src/editor/schema';

// jsdom lays nothing out, so the window stays at the first 80 paragraphs: everything past them is far
const p = (t: string, style = 'normal') => schema.nodes.paragraph.create({ style }, t ? schema.text(t) : undefined);
const cell = (t: string) => schema.nodes.table_cell.create(null, p(t));
const table = (t: string) => schema.nodes.table.create(null, schema.nodes.table_row.create(null, [cell(t), cell(`${t}b`)]));
let views: EditorView[] = [];
afterEach(() => { views.forEach((v) => v.destroy()); views = []; });
function view(doc: PMNode) {
  const mount = document.createElement('div');
  document.body.append(mount);
  const v = createView(mount, () => {}, doc);
  views.push(v);
  return v;
}
const paras = (n: number, at: (i: number) => PMNode = (i) => p(`para ${i}`)) => schema.nodes.doc.create(null, Array.from({ length: n }, (_, i) => at(i)));
const kid = (v: EditorView, i: number) => v.dom.children[i] as HTMLElement;
const isFar = (v: EditorView, i: number) => kid(v, i).classList.contains('f-far');
const caretIn = (v: EditorView, i: number) => {
  let pos = 0;
  for (let k = 0; k < i; k++) pos += v.state.doc.child(k).nodeSize;
  v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos + 1)));
};

describe('far paragraphs are empty placeholders', () => {
  it('draws the right card number in the same update as a distant heading, including in Read mode', () => {
    const doc = paras(550, i => p('paragraph ' + i, i === 300 ? 'block' : i % 10 ? 'normal' : 'tag'));
    const v = view(doc), marks = new Map<number, NumMark>();
    doc.forEach((n, pos) => {
      if (n.attrs.style === 'tag') marks.set(pos, { role: 'number' });
      if (n.attrs.style === 'block') marks.set(pos, { flip: true });
    });
    v.dispatch(v.state.tr.setMeta(numberingKey, marks));
    expect(kid(v, 310).hasAttribute('data-num')).toBe(false);
    const labels = outlineNumbers(v.state);
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 300, to: 311 }));
    expect(kid(v, 300).hasAttribute('data-num-cont')).toBe(true);
    expect(kid(v, 310).dataset.num).toBe('31.');
    v.dispatch(v.state.tr.setMeta(readKey, true));
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 490, to: 521 }));
    expect(kid(v, 310).hasAttribute('data-num')).toBe(false);
    expect(kid(v, 500).dataset.num).toBe('50.');
    caretIn(v, 310);
    expect(kid(v, 310).dataset.num).toBe('31.');
    expect(outlineNumbers(v.state)).toBe(labels);
  });

  it('shares layout boxes without losing paragraph coordinates at zoom, across edits or next to a table', () => {
    const v = view(paras(1100));
    const check = () => {
      // Simulate the browser at 150% zoom. One line is 19 CSS pixels.
      let y = 17;
      for (const el of Array.from(v.dom.children) as HTMLElement[]) {
        const height = el.classList.contains('f-folded') ? 0 : (parseFloat(el.style.height) || 19) * 1.5;
        const top = y;
        el.getBoundingClientRect = () => ({ top, bottom: top + height, height }) as DOMRect;
        y += height;
      }
      const doc = v.state.doc;
      // a far table is estimated at 26 px a row: 7 more than a line of text
      const farTable = (i: number) => doc.child(i).type.name === 'table' && isFar(v, i);
      const extra = (i: number) => (Array.from({ length: i }, (_, k) => k).some(farTable) ? 7 * 1.5 : 0);
      expect(v.dom.querySelectorAll('.f-folded').length).toBeGreaterThan(800);
      expect(y).toBe(17 + doc.childCount * 19 * 1.5 + extra(doc.childCount));
      for (const i of [0, 111, 490, 499, 500, 501, 530, 1001]) {
        const top = 17 + i * 19 * 1.5 + extra(i);
        expect(blockRect(kid(v, i))).toMatchObject({ top, bottom: top + (farTable(i) ? 26 : 19) * 1.5 });
        expect(topChildAt(v, top + 1)).toBe(startsOf(doc)[i]);
      }
    };
    check();
    caretIn(v, 500);
    expect(kid(v, 500).textContent).toBe('para 500');
    check();
    v.dispatch(v.state.tr.split(v.state.selection.from));
    check();
    caretIn(v, 0);
    const pos = startsOf(v.state.doc);
    v.dispatch(v.state.tr.replaceWith(pos[500], pos[501], table('cell')));
    expect(isFar(v, 500)).toBe(true);
    check();
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 490, to: 530 }));
    expect(kid(v, 501).textContent).toBe('para 500');
    check();
  });

  it('random edits, scrolls and caret moves leave every paragraph where a freshly opened page has it', () => {
    let seed = 11;
    const rand = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    // the browser's layout, as far as groups go: a folded box has no height, a drawn paragraph one line
    const tops = (v: EditorView) => {
      let y = 0;
      for (const el of Array.from(v.dom.children) as HTMLElement[]) {
        const height = el.classList.contains('f-folded') ? 0 : parseFloat(el.style.height) || 19, top = y;
        el.getBoundingClientRect = () => ({ top, bottom: top + height, height }) as DOMRect;
        y += height;
      }
      return Array.from({ length: v.state.doc.childCount }, (_, i) => Math.round(blockRect(kid(v, i)).top * 100) / 100);
    };
    const line = () => p('some words '.repeat(1 + rand(40)), rand(12) ? 'normal' : 'undertag');
    const v = view(paras(1400, line));
    for (let k = 0; k < 120; k++) {
      const { doc } = v.state, at = startsOf(doc), i = rand(doc.childCount - 1), j = Math.min(doc.childCount - 1, i + 1 + rand(k % 10 ? 4 : 120)), tr = v.state.tr;
      const op = rand(7);
      if (op === 0) tr.split(at[i] + 2);
      else if (op === 1 && doc.childCount > 1100) tr.delete(at[i], at[j]);
      else if (op === 2) tr.insert(at[i], Array.from({ length: j - i }, line));
      else if (op === 3) { const from = rand(doc.childCount); tr.setMeta(windowKey, { from, to: from + 60 }); }
      else if (op === 4) tr.setSelection(TextSelection.create(doc, at[i] + 1));
      else if (op === 5) tr.replaceWith(at[i], at[i + 1], table('cell'));
      else tr.addMark(at[i], at[j], schema.marks.underline.create());
      v.dispatch(tr);
      if (k % 6) continue;
      const fresh = view(v.state.doc), { from, to } = windowKey.getState(v.state)!;
      fresh.dispatch(fresh.state.tr.setSelection(TextSelection.create(fresh.state.doc, v.state.selection.anchor)).setMeta(windowKey, { from, to }));
      expect(tops(v), `after ${k}`).toEqual(tops(fresh));
      expect(v.dom.querySelectorAll('.f-folded').length).toBeGreaterThan(v.state.doc.childCount * 0.6);
      views.pop()!.destroy();
    }
  });

  it('keeps hidden Read paragraphs out of groups and releases groups when a document shrinks', () => {
    const v = view(paras(1100, (i) => p('para ' + i, i === 501 ? 'tag' : 'normal')));
    expect(kid(v, 501).classList.contains('f-folded')).toBe(true);
    v.dispatch(v.state.tr.setMeta(readKey, true));
    expect(kid(v, 500).classList.contains('f-read-hidden')).toBe(true);
    expect(kid(v, 501).classList.contains('f-folded')).toBe(false);
    v.dispatch(v.state.tr.setMeta(readKey, false));
    expect(kid(v, 501).classList.contains('f-folded')).toBe(true);
    const doc = v.state.doc;
    v.dispatch(v.state.tr.delete(startsOf(doc)[700], doc.content.size));
    expect(v.dom.querySelector('.f-folded')).toBeNull();
    expect(parseFloat(kid(v, 500).style.height)).toBe(19);
  });

  it('clips only hidden text endpoints, excluding links and markers', () => {
    const link = schema.marks.link.create({ href: 'https://example.com' });
    const linked = schema.nodes.paragraph.create(null, schema.text('link', [link]));
    const v = view(paras(140, i => i === 99 ? linked : p('para ' + i, i === 95 ? 'tag' : 'normal')));
    caretIn(v, 100);
    const original = v.state.selection.from;
    v.dispatch(v.state.tr.setMeta(readKey, true));
    expect(v.state.selection.from).toBe(original);
    expect(v.dom.querySelector('.f-read-caret')).toBe(kid(v, 100));
    expect(kid(v, 100).getAttribute('aria-hidden')).toBe('true');
    expect(kid(v, 101).hasAttribute('aria-hidden')).toBe(false);
    caretIn(v, 99);
    expect(v.dom.querySelector('.f-read-caret')).toBeNull();
    expect(kid(v, 100).hasAttribute('aria-hidden')).toBe(false);
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, original, original + 1)));
    expect(v.dom.querySelector('.f-read-caret')).toBe(kid(v, 100));
    const starts = startsOf(v.state.doc);
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, original, starts[110] + 1)));
    expect([...v.dom.querySelectorAll('.f-read-caret')]).toEqual([kid(v, 100), kid(v, 110)]);
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, original, starts[95] + 1)));
    expect([...v.dom.querySelectorAll('.f-read-caret')]).toEqual([kid(v, 100)]);
    caretIn(v, 100);
    expect(toggleMarker(v.state, v.dispatch)).toBe(true);
    expect(v.state.doc.child(100).textContent).toMatch(/^ Marked/);
    expect(kid(v, 100).classList.contains('f-read-hidden')).toBe(false);
    expect(kid(v, 100).hasAttribute('aria-hidden')).toBe(false);
  });

  it('clips the hidden paragraph without hiding a styled caret inside it', () => {
    const marks = [schema.marks.size.create({ pt: 8 }), schema.marks.underline.create(), schema.marks.bold.create()];
    const styled = schema.nodes.paragraph.create(null, schema.text('unread text', marks));
    const v = view(paras(120, i => i === 20 || i === 21 ? styled : p('para ' + i)));
    caretIn(v, 20);
    v.dispatch(v.state.tr.setMeta(readKey, true));
    expect(kid(v, 20).classList.contains('f-read-caret')).toBe(true);
    for (const selector of ['.f-size', '.f-underline', 'strong']) {
      expect(getComputedStyle(kid(v, 20).querySelector(selector)!).display).not.toBe('none');
      expect(getComputedStyle(kid(v, 21).querySelector(selector)!).display).toBe('none');
    }
  });

  it('moves a hidden Read caret straight to the next or previous readable text', () => {
    const highlight = schema.marks.highlight.create();
    const part = schema.nodes.paragraph.create(null, [
      schema.text('omit '), schema.text('shown', [highlight]), schema.text(' omit'),
    ]);
    const doc = paras(1600, i => i === 0 ? p('Card', 'tag') : i === 1 || i === 1599 ? part : p('hidden'));
    const v = view(doc), starts = startsOf(doc);
    v.setProps({ handleScrollToSelection: () => true });
    v.dispatch(v.state.tr.setMeta(readKey, true));
    const press = (key: string, shiftKey = false) => moveReadCaret(v, new KeyboardEvent('keydown', { key, shiftKey }));
    for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp']) {
      caretIn(v, 800);
      const forward = key === 'ArrowRight' || key === 'ArrowDown';
      expect(press(key)).toBe(true);
      expect(v.state.selection.head).toBe(forward ? starts[1599] + 6 : starts[1] + 11);
      expect(v.state.selection.empty).toBe(true);
      expect(v.dom.querySelector('.f-read-caret')).toBeNull();
    }
    // Native motion still handles the inside of a shown word and visual lines.
    v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, starts[1] + 8)));
    expect(press('ArrowRight')).toBeFalsy();
    v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, starts[1] + 11)));
    expect(press('ArrowDown')).toBeFalsy();
    expect(press('ArrowRight', true)).toBe(true);
    expect(v.state.selection.anchor).toBe(starts[1] + 11);
    expect(v.state.selection.head).toBe(starts[1599] + 6);
    expect(press('ArrowLeft', true)).toBe(true);
    expect(v.state.selection.empty).toBe(true);
    expect(v.state.selection.head).toBe(starts[1] + 11);
    // Extend an existing selection over the gap, including one made before
    // entering Read mode whose moving end is now hidden.
    const anchor = starts[1] + 8;
    for (const head of [starts[1] + 11, starts[800] + 3]) {
      v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, anchor, head)));
      expect(press('ArrowRight', true)).toBe(true);
      expect(v.state.selection.anchor).toBe(anchor);
      expect(v.state.selection.head).toBe(starts[1599] + 6);
      expect(v.dom.querySelector('.f-read-caret')).toBeNull();
      expect(press('ArrowLeft', true)).toBe(true);
      expect(v.state.selection.anchor).toBe(anchor);
      expect(v.state.selection.head).toBe(starts[1] + 11);
    }
    v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, starts[1599] + 6)));
    expect(press('ArrowLeft')).toBe(true);
    expect(v.state.selection.head).toBe(starts[1] + 11);
    // Native Shift movement continues from a visible edge rather than
    // starting a selection that includes hundreds of hidden paragraphs.
    caretIn(v, 800);
    expect(press('ArrowRight', true)).toBe(false);
    expect(v.state.selection.empty).toBe(true);
    expect(v.state.selection.head).toBe(starts[1599] + 6);
  });

  it('stops horizontal arrows at the only visible paragraph between unread stretches', () => {
    const doc = paras(1300, i => i === 650 ? p('Only', 'tag') : p('hidden'));
    const v = view(doc), start = startsOf(doc)[650] + 1;
    v.dispatch(v.state.tr.setMeta(readKey, true));
    for (const key of ['ArrowLeft', 'ArrowRight']) {
      const head = key === 'ArrowLeft' ? start : start + 4;
      for (const shiftKey of [false, true]) {
        v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, shiftKey ? start + 2 : head, head)));
        const before = v.state;
        expect(moveReadCaret(v, new KeyboardEvent('keydown', { key, shiftKey }))).toBe(true);
        expect(v.state).toBe(before);
      }
    }
  });

  it('enters the correct table cell across a hidden stretch and stops at the document ends', () => {
    const v = view(schema.nodes.doc.create(null, [p('before'), table('a'), p('between'), table('z'), p('after')]));
    const press = (key: string) => moveReadCaret(v, new KeyboardEvent('keydown', { key }));
    v.setProps({ handleScrollToSelection: () => true });
    expect(press('ArrowRight')).toBe(false);
    v.dispatch(v.state.tr.setMeta(readKey, true));
    caretIn(v, 2);
    expect(press('ArrowRight')).toBe(true);
    expect(v.state.selection.$head.parent.textContent).toBe('z');
    expect(v.state.selection.$head.parentOffset).toBe(0);
    caretIn(v, 2);
    expect(press('ArrowLeft')).toBe(true);
    expect(v.state.selection.$head.parent.textContent).toBe('ab');
    expect(v.state.selection.$head.parentOffset).toBe(2);
    caretIn(v, 4);
    const before = v.state;
    expect(press('ArrowDown')).toBe(true);
    expect(v.state).toBe(before);
  });

  it('draws the current card bar only on drawn blocks, including when scrolling without moving the caret', () => {
    const v = view(paras(1600, i => p('row ' + i, i === 0 || i === 1500 ? 'tag' : 'normal')));
    const marked = (i: number) => kid(v, i).classList.contains('f-cur-card');
    expect(marked(0)).toBe(true);
    expect(marked(500)).toBe(false);
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 500, to: 550 }));
    expect(marked(500)).toBe(true);
    expect(marked(50)).toBe(false);
    expect(marked(0)).toBe(true);
    v.dispatch(v.state.tr.setMeta(readKey, true));
    expect(marked(500)).toBe(false);
    expect(marked(1500)).toBe(false);
    caretIn(v, 1500);
    expect(marked(0)).toBe(false);
    expect(marked(1500)).toBe(true);
  });

  it('searches only visible Read paragraphs when thousands of hidden ones have zero rects', () => {
    const v = view(paras(2100, i => p('hit ' + i, i % 100 === 0 ? 'tag' : 'normal')));
    const sc = v.dom.parentElement!;
    sc.classList.add('f-scroll');
    sc.getBoundingClientRect = () => ({ top: 20, bottom: 120, height: 100 }) as DOMRect;
    v.dispatch(v.state.tr.setMeta(readKey, true).setMeta(findKey, { query: 'hit', index: 0 }));
    const rect = HTMLElement.prototype.getBoundingClientRect;
    let offset = 1000;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.parentElement !== v.dom || this.classList.contains('f-read-hidden')) return rect.call(this);
      const top = Array.prototype.indexOf.call(v.dom.children, this) - offset + 20;
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    };
    try {
      drawNear(v);
      expect(kid(v, 1000).querySelector('.f-find')?.textContent).toBe('hit');
      expect(isFar(v, 500)).toBe(true);
      expect(isFar(v, 999)).toBe(true);
      expect(v.dom.querySelectorAll('.f-near').length).toBeLessThan(10);
      expect(findInfo(v.state)!.matches).toHaveLength(2100);
      const starts = startsOf(v.state.doc), state = v.state;
      expect(topChildAt(v, 21)).toBe(starts[1000]);
      expect(topChildAt(v, 120)).toBe(starts[1100]);
      expect(topChildAt(v, 1200)).toBe(state.doc.content.size);
      // One row down passes 99 hidden blocks, still inside the drawn window.
      offset += 100;
      drawNear(v);
      expect(v.state).toBe(state);
      expect(topChildAt(v, 21)).toBe(starts[1100]);
      // Recomputing the visible list must keep the current screen drawn, even
      // before the animation frame after a preferences or marker change.
      v.dispatch(v.state.tr.setMeta(PREFS_META, true));
      expect(kid(v, 1000).querySelector('.f-find')?.textContent).toBe('hit');
      caretIn(v, 1000);
      expect(toggleMarker(v.state, v.dispatch)).toBe(true);
      expect(v.state.doc.child(1000).textContent).toContain('Marked');
      expect(kid(v, 1100).querySelector('.f-find')?.textContent).toBe('hit');
      v.dispatch(v.state.tr.setMeta(readKey, false));
      expect(v.dom.querySelectorAll('.f-near').length).toBeLessThan(100);
      expect(v.dom.querySelector('.f-read-hidden')).toBeNull();
    } finally { HTMLElement.prototype.getBoundingClientRect = rect; }
  });

  it('keeps a valid window when scrolled to footnotes below all visible Read paragraphs', () => {
    const v = view(paras(1000, i => p('line ' + i, i < 6 ? 'tag' : 'normal')));
    const sc = v.dom.parentElement!;
    sc.classList.add('f-scroll');
    sc.getBoundingClientRect = () => ({ top: 0, bottom: 200, height: 200 }) as DOMRect;
    v.dispatch(v.state.tr.setMeta(readKey, true));
    // All six visible blocks are above even the overscan area. The window ends at 80
    // while the document extends to 1000, with only hidden blocks after the sixth.
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.parentElement !== v.dom || !this.classList.contains('f-tag')) return rect.call(this);
      const top = -500 + Array.prototype.indexOf.call(v.dom.children, this) * 20;
      return { top, bottom: top + 20, height: 20 } as DOMRect;
    };
    try {
      drawNear(v);
      expect(windowKey.getState(v.state)).toMatchObject({ from: 1000, to: 1000, drawn: [] });
    } finally { HTMLElement.prototype.getBoundingClientRect = rect; }
    v.dispatch(v.state.tr.setMeta(readKey, false));
    v.dispatch(v.state.tr.insertText('edit', 1));
    drawNear(v);
    const win = windowKey.getState(v.state)!;
    expect(win.from).toBeLessThan(win.to);
    expect(win.drawn).toContain(6);
  });

  it('regroups a same-length move across duplicate node references, then swaps across the group threshold', () => {
    const empty = p('');
    const original = paras(1100, i => (i >= 470 && i < 530 ? empty : p(String(i))));
    const v = view(original), starts = startsOf(original);
    v.dispatch(v.state.tr.insert(starts[700], p('moved')).delete(starts[100], starts[101]));
    expect(v.state.doc.childCount).toBe(1100);
    expect(kid(v, 480).classList.contains('f-folded')).toBe(false);
    expect(kid(v, 527).classList.contains('f-folded')).toBe(true);
    for (let i = 470; i < 530; i++) expect(Number.isFinite(blockRect(kid(v, i)).top)).toBe(true);
    const state = v.state;
    swapState(v, createState(schema.nodes.doc.create(null, state.doc.content.content.slice(0, 900))));
    expect(v.dom.querySelector('.f-folded')).toBeNull();
    expect(kid(v, 490).style.height).toBe('19px');
    swapState(v, state);
    expect(v.dom.querySelectorAll('.f-folded').length).toBeGreaterThan(800);
    expect(kid(v, 490).classList.contains('f-folded')).toBe(true);
  });

  it('counts the bottom margin once when a group starts drawing at a heading', () => {
    const v = view(paras(1100, i => p('x', i === 481 ? 'pocket' : 'normal')));
    const sc = v.dom.parentElement!;
    sc.classList.add('f-scroll');
    sc.getBoundingClientRect = () => ({ top: 0, bottom: 300, height: 300 }) as DOMRect;
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 481, to: 483 }));
    Array.from(v.dom.children).forEach((el, i) => {
      const top = i * 19 + (i === 481 ? 16 : i > 481 ? 46.6 : 0);
      const height = i === 481 ? 40 : parseFloat((el as HTMLElement).style.height) || 19;
      el.getBoundingClientRect = () => ({ top, bottom: top + height, height }) as DOMRect;
    });
    drawNear(v);
    expect(isFar(v, 481)).toBe(true);
    expect(parseFloat(kid(v, 480).style.height)).toBeCloseTo(47 * 19 + 16 + 40 + 9.6);
  });

  it('draws Read spans and gaps as the window and selection move, without retaining every offscreen run', () => {
    const marks = [schema.marks.highlight.create({ color: 'yellow' })];
    const v = view(paras(300, i => i === 0 ? p('Tag', 'tag') : schema.nodes.paragraph.create(null, [
      schema.text('left', marks), schema.text('hidden'), schema.text('right', marks),
    ])));
    v.dispatch(v.state.tr.setMeta(readKey, true).setMeta(findKey, { query: 'left', index: 149 }));
    const spans = (i: number) => {
      const pos = startsOf(v.state.doc)[i];
      // Exclude the paragraph's own f-read-flow decoration.
      return readDecorations(v.state).find(pos + 1, pos + v.state.doc.child(i).nodeSize - 1).filter(d => d.from > pos);
    };
    expect(spans(150)).toHaveLength(0);
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 140, to: 160 }));
    expect(spans(150)).toHaveLength(3);
    expect(kid(v, 150).querySelector('.f-find-cur')?.textContent).toBe('left');
    expect(kid(v, 150).querySelector('.f-read-gap')?.textContent).toBe('hidden');
    expect(kid(v, 150).querySelectorAll('.f-read-shown')).toHaveLength(2);
    caretIn(v, 240);
    expect(kid(v, 240).querySelector('.f-read-gap')?.textContent).toBe('hidden');
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 230, to: 260 }));
    expect(spans(150)).toHaveLength(0);
    expect(spans(299)).toHaveLength(3);
  });

  it('keeps every Find result and draws matches in newly visible blocks, table cells and both selection ends', () => {
    const v = view(paras(300, (i) => i === 150 ? table('hit') : p('hit ' + i)));
    v.dispatch(v.state.tr.setMeta(findKey, { query: 'hit', index: 150 }));
    expect(findInfo(v.state)?.matches).toHaveLength(301);
    expect(kid(v, 1).querySelector('.f-find')?.textContent).toBe('hit');
    expect(kid(v, 150).querySelector('.f-find')).toBeNull();
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 148, to: 153 }));
    expect(kid(v, 150).querySelectorAll('td .f-find')).toHaveLength(2);
    expect(kid(v, 150).querySelector('.f-find-cur')?.textContent).toBe('hit');
    const { doc } = v.state;
    v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, doc.resolve(0).posAtIndex(30) + 1, doc.resolve(0).posAtIndex(270) + 1)));
    for (const i of [30, 148, 151, 270, 299]) expect(kid(v, i).querySelector('.f-find')?.textContent).toBe('hit');
    expect(kid(v, 120).querySelector('.f-find')).toBeNull();
  });

  it('builds the paragraphs near the screen, the caret\'s and the ends; the rest are empty, sized, and keep their tag and style', () => {
    const v = view(paras(200, (i) => p(`para ${i}`, i === 150 ? 'tag' : 'normal')));
    expect(kid(v, 10).textContent).toBe('para 10');
    expect(isFar(v, 10)).toBe(false);
    for (const i of [100, 150, 198]) {
      expect(isFar(v, i)).toBe(true);
      expect(kid(v, i).childNodes.length).toBe(0);
      expect(parseFloat(kid(v, i).style.height)).toBeGreaterThan(0);
    }
    expect(kid(v, 150).tagName).toBe('H4');
    expect(kid(v, 150).className).toContain('f-tag');
    // the browser's own moves to the doc's end need a built last paragraph
    expect(isFar(v, 199)).toBe(false);
    expect(kid(v, 199).textContent).toBe('para 199');
    expect(v.dom.children.length).toBe(200);
  });

  it('the caret\'s paragraph and the ones either side are built, and go back to placeholders when it leaves', () => {
    const v = view(paras(200));
    caretIn(v, 120);
    expect([119, 120, 121].map((i) => kid(v, i).textContent)).toEqual(['para 119', 'para 120', 'para 121']);
    expect(isFar(v, 118) || isFar(v, 122)).toBe(true);
    caretIn(v, 5);
    expect(isFar(v, 120)).toBe(true);
    expect(kid(v, 120).childNodes.length).toBe(0);
  });

  it('typing and Enter in a far paragraph the caret moved to show up', () => {
    const v = view(paras(200));
    caretIn(v, 140);
    v.dispatch(v.state.tr.insertText('X'));
    v.dispatch(v.state.tr.split(v.state.selection.from));
    expect([140, 141].map((i) => kid(v, i).textContent)).toEqual(['X', 'para 140']);
    expect(isFar(v, 141)).toBe(false);
    expect(v.dom.children.length).toBe(201);
  });

  it('a longer paragraph gets a taller placeholder', () => {
    const v = view(paras(200, (i) => p(i === 120 ? 'word '.repeat(400) : 'short')));
    expect(parseFloat(kid(v, 120).style.height)).toBeGreaterThan(5 * parseFloat(kid(v, 121).style.height));
  });

  // One far block built for real and skipped by content-visibility makes Select All quadratic (window.ts)
  it('an edit over the whole file keeps every far element, at the height a new one would get', () => {
    for (const n of [300, 1100]) {
      const doc = paras(n, (i) => p(`para ${i} `.repeat(1 + (i % 40)), i % 25 ? 'normal' : 'tag')), v = view(doc);
      const far = Array.from({ length: n }, (_, i) => i).filter((i) => isFar(v, i)), els = far.map((i) => kid(v, i));
      // smaller text and a word more in every paragraph: marks and text both change, and every far height with them
      const tr = v.state.tr, at = startsOf(doc);
      for (let i = n - 1; i >= 0; i--) tr.insert(at[i] + 1, schema.text('word '));
      tr.addMark(0, tr.doc.content.size, schema.marks.size.create({ pt: 22 }));
      v.dispatch(tr);
      expect(far.every((i, k) => kid(v, i) === els[k])).toBe(true);
      const fresh = view(v.state.doc);
      expect(Array.from(v.dom.children, (e) => (e as HTMLElement).style.height)).toEqual(Array.from(fresh.dom.children, (e) => (e as HTMLElement).style.height));
      expect(v.dom.innerHTML).toBe(fresh.dom.innerHTML);
      // near again: drawn with the new text
      v.dispatch(v.state.tr.setMeta(windowKey, { from: 200, to: 240 }));
      expect(kid(v, 210).textContent).toBe(v.state.doc.child(210).textContent);
    }
  });

  it('builds no far block, whatever it holds: tables, pictures, footnotes and breaks are placeholders too', () => {
    const n = schema.nodes, broken = n.paragraph.create(null, [schema.text('a'), n.hard_break.create(), schema.text('b')]);
    const picture = n.paragraph.create(null, n.image.create({ src: 'data:image/png;base64,AA==', width: 300, height: 200 }));
    const noted = (t: string) => n.paragraph.create(null, [schema.text(t), n.footnote.create({ content: [] })]);
    const special: Record<number, PMNode> = { 3: noted('early'), 5: table('near'), 130: table('cell'), 140: broken, 150: picture, 160: noted('late') };
    const v = view(paras(200, (i) => special[i] ?? p(`para ${i}`)));
    for (const i of [130, 140, 150, 160]) {
      expect(isFar(v, i)).toBe(true);
      expect(kid(v, i).childNodes.length).toBe(0);
      expect(parseFloat(kid(v, i).style.height)).toBeGreaterThan(0);
    }
    expect(kid(v, 130).classList.contains('tableWrapper')).toBe(true);
    // near ones are drawn, and a cell's paragraphs are never placeholders
    expect(kid(v, 5).querySelector('td p')?.textContent).toBe('near');
    expect(v.dom.querySelectorAll('td .f-far, th .f-far').length).toBe(0);
    // coming near draws them, a footnote with its number among all of them
    v.dispatch(v.state.tr.setMeta(windowKey, { from: 125, to: 165 }));
    expect(kid(v, 130).querySelector('td')?.textContent).toBe('cell');
    expect(kid(v, 140).querySelector('br')).not.toBeNull();
    expect(kid(v, 150).querySelector('img')).not.toBeNull();
    expect(kid(v, 160).querySelector('sup')?.dataset.n).toBe('2');
    expect(isFar(v, 5)).toBe(true);
  });

  it('a table keeps its element while near, through typing and an added row, and is drawn when the caret enters it', () => {
    const v = view(paras(200, (i) => (i === 5 || i === 130 ? table('cell') : p(`para ${i}`))));
    const el = kid(v, 5), pos = startsOf(v.state.doc)[5];
    v.dispatch(v.state.tr.insertText('X', pos + 4));
    const row = v.state.doc.child(5).child(0);
    v.dispatch(v.state.tr.insert(pos + 1 + row.nodeSize, row));
    expect(kid(v, 5)).toBe(el);
    expect(el.querySelectorAll('tr').length).toBe(2);
    expect(el.querySelectorAll('col').length).toBe(2);
    const far = startsOf(v.state.doc)[130];
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, far + 4)));
    expect(kid(v, 130).querySelector('td')?.textContent).toBe('cell');
    caretIn(v, 1);
    expect(isFar(v, 130)).toBe(true);
  });

  it('the document model and its clipboard text are the same whatever is drawn', () => {
    const doc = paras(200);
    const v = view(doc);
    expect(v.state.doc.eq(doc)).toBe(true);
    expect(v.state.doc.textBetween(0, v.state.doc.content.size, '\n\n')).toContain('para 150');
  });

  it('topChildAt: the paragraph at a height, the next one in the gap below a paragraph, the doc end past the last', () => {
    const v = view(paras(4));
    // laid out by hand: 20 px paragraphs with 10 px gaps
    [...v.dom.children].forEach((el, i) => { (el as HTMLElement).getBoundingClientRect = () => ({ top: i * 30, bottom: i * 30 + 20 }) as DOMRect; });
    const start = (i: number) => { let pos = 0; for (let k = 0; k < i; k++) pos += v.state.doc.child(k).nodeSize; return pos; };
    expect(topChildAt(v, 5)).toBe(start(0));
    expect(topChildAt(v, 25)).toBe(start(1));
    expect(topChildAt(v, 31)).toBe(start(1));
    expect(topChildAt(v, 110)).toBe(v.state.doc.content.size);
  });

  it('drawNear draws where a scroll just moved the page, in the same frame (no blank frames on a long jump)', () => {
    const sc = document.createElement('div');
    sc.className = 'f-scroll';
    document.body.append(sc);
    const mount = document.createElement('div');
    sc.append(mount);
    const v = createView(mount, () => {}, paras(400));
    views.push(v);
    // laid out by hand: 30 px a paragraph in a 300 px scroller, `off` px scrolled
    let off = 0;
    const own = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === sc) return { top: 0, bottom: 300, height: 300, left: 0, right: 800, width: 800 } as DOMRect;
      if (this.parentElement !== v.dom) return own.call(this);
      const i = [...v.dom.children].indexOf(this);
      return { top: i * 30 - off, bottom: i * 30 + 20 - off, height: 20 } as DOMRect;
    };
    try {
      expect(isFar(v, 300)).toBe(true);
      off = 300 * 30; // a smooth scroll's frame lands on paragraph 300
      drawNear(v);
      expect(isFar(v, 300)).toBe(false);
      expect(kid(v, 300).textContent).toBe('para 300');
      expect(isFar(v, 10)).toBe(true); // and the top it left is skipped again
    } finally { HTMLElement.prototype.getBoundingClientRect = own; sc.remove(); }
  });

  it('draws a few screens of tall paragraphs around the screen, not 48 of them; shorter ones keep one screen and step by 48', () => {
    const sc = document.createElement('div');
    sc.className = 'f-scroll';
    document.body.append(sc);
    const mount = document.createElement('div');
    sc.append(mount);
    const v = createView(mount, () => {}, paras(400));
    views.push(v);
    // laid out by hand: `tall` px a paragraph (a condensed card is one paragraph of thousands of words) in a 900 px scroller
    let off = 0, tall = 4000, screen = 900;
    const own = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === sc) return { top: 0, bottom: screen, height: screen, left: 0, right: 800, width: 800 } as DOMRect;
      if (this.parentElement !== v.dom) return own.call(this);
      const i = [...v.dom.children].indexOf(this);
      return { top: i * tall - off, bottom: (i + 1) * tall - off, height: tall } as DOMRect;
    };
    const drawn = () => windowKey.getState(v.state)!.drawn;
    try {
      off = 200 * tall + 1000; // a scrollbar drag or outline jump to the middle of card 200
      drawNear(v);
      // tall blocks: three screens above and below (199..201), snapped to a step of the 3 blocks that holds
      expect(drawn()).toEqual([198, 199, 200, 201, 202, 203]);
      // scrolling within the card redraws nothing
      const state = v.state;
      off += 500;
      drawNear(v);
      expect(v.state).toBe(state);
      // 200 px paragraphs: 14 fill the one-screen margins, so they keep them: 195..209, snapped to steps of 14
      tall = 200;
      off = 200 * tall;
      drawNear(v);
      expect(drawn()).toEqual(Array.from({ length: 28 }, (_, i) => 182 + i));
      // at the doc's end the margin runs past the last block, so only six 350 px paragraphs are in range: still not tall,
      // the one-screen margin (394..399, snapped to steps of 6)
      tall = 350;
      off = 400 * tall - 900;
      drawNear(v);
      expect(drawn()).toEqual(Array.from({ length: 10 }, (_, i) => 390 + i));
      // short paragraphs: the margins hold far more than 48, so the range still snaps to 48
      tall = 20;
      off = 200 * tall;
      drawNear(v);
      expect(drawn()[0] % 48).toBe(0);
      expect(drawn().length % 48).toBe(0);
      expect(drawn()).toContain(200);
      // a small window: 200 px paragraphs are half its height but ordinary, so they keep one screen (198..203, steps of 5)
      screen = 300;
      tall = 200;
      off = 200 * tall;
      drawNear(v);
      expect(drawn()).toEqual(Array.from({ length: 10 }, (_, i) => 195 + i));
    } finally { HTMLElement.prototype.getBoundingClientRect = own; sc.remove(); }
  });

  it('Back from a card link lands on the text it left, though a paragraph above was drawn at its real height since', () => {
    const sc = document.createElement('div');
    sc.className = 'f-scroll';
    document.body.append(sc);
    const mount = document.createElement('div');
    sc.append(mount);
    const v = createView(mount, () => {}, paras(400));
    views.push(v);
    // laid out by hand: 100 px a paragraph, in a 900 px scroller that keeps its scrollTop
    const hs = Array<number>(400).fill(100);
    let off = 0;
    Object.defineProperty(sc, 'scrollTop', { configurable: true, get: () => off, set: (y: number) => { off = Math.max(0, y); } });
    const own = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === sc) return { top: 0, bottom: 900, height: 900, left: 0, right: 800, width: 800 } as DOMRect;
      if (this.parentElement !== v.dom) return own.call(this);
      const i = [...v.dom.children].indexOf(this);
      let top = -off;
      for (let k = 0; k < i; k++) top += hs[k];
      return { top, bottom: top + hs[i], height: hs[i] } as DOMRect;
    };
    try {
      off = 300 * 100 + 40; // paragraph 300 at the top, 40 px of it above
      const at = startsOf(v.state.doc);
      goToCard(v, { pos: at[100], end: at[101], name: 'Clare 23' });
      expect(blockRect(v.dom.children[100]).top).toBe(16); // gone to the card
      hs[150] += 2000; // a picture above it, drawn at its real height since
      linkBack(v.state, v.dispatch, v);
      expect(topChildAt(v, 0)).toBe(at[300]);
      expect(blockRect(v.dom.children[300]).top).toBe(-40);
    } finally { HTMLElement.prototype.getBoundingClientRect = own; sc.remove(); }
  });

  it("a zoom keeps the drawn range: main's, drawn at the old width before it starts, so zooming back lands on the same text", () => {
    const sc = document.createElement('div');
    sc.className = 'f-scroll';
    document.body.append(sc);
    const mount = document.createElement('div');
    sc.append(mount);
    const v = createView(mount, () => {}, paras(400));
    views.push(v);
    let tall = 4000, off = 0;
    const own = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === sc) return { top: 0, bottom: 900, height: 900, left: 0, right: 800, width: 800 } as DOMRect;
      if (this.parentElement !== v.dom) return own.call(this);
      const i = [...v.dom.children].indexOf(this);
      return { top: i * tall - off, bottom: (i + 1) * tall - off, height: tall } as DOMRect;
    };
    const drawn = () => windowKey.getState(v.state)!.drawn;
    const scrollTo = (y: number) => { off = y; sc.scrollTop = y; sc.dispatchEvent(new Event('scroll')); };
    try {
      scrollTo(200 * tall + 1000);
      expect(drawn()).toEqual([198, 199, 200, 201, 202, 203]); // at rest: the few
      beforeZoom();
      const range = drawn();
      expect(range).toEqual(Array.from({ length: 48 }, (_, i) => 192 + i)); // main's range, before the width changes
      // the glide in, 10% at a time around the screen's middle (the zoom's own scrolls), and back out: nothing redrawn
      for (const k of [1.05, 1.1, 1.15, 1.2, 1.15, 1.1, 1.05, 1]) {
        const z = tall / 4000;
        tall = 4000 * k;
        scrollTo((off + 450) * (k / z) - 450);
        expect(drawn()).toBe(range);
      }
    } finally { HTMLElement.prototype.getBoundingClientRect = own; sc.remove(); }
  });

  it('while scrolling fast (a screen or more an event) draws the 48 tall paragraphs main does, and a few again after a jump', async () => {
    const sc = document.createElement('div');
    sc.className = 'f-scroll';
    document.body.append(sc);
    const mount = document.createElement('div');
    sc.append(mount);
    const v = createView(mount, () => {}, paras(400));
    views.push(v);
    const tall = 4000, screen = 900;
    let off = 0;
    const own = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === sc) return { top: 0, bottom: screen, height: screen, left: 0, right: 800, width: 800 } as DOMRect;
      if (this.parentElement !== v.dom) return own.call(this);
      const i = [...v.dom.children].indexOf(this);
      return { top: i * tall - off, bottom: (i + 1) * tall - off, height: tall } as DOMRect;
    };
    const drawn = () => windowKey.getState(v.state)!.drawn;
    const scrollTo = (y: number) => { off = y; sc.scrollTop = y; sc.dispatchEvent(new Event('scroll')); };
    try {
      // one jump (an outline click, a find): the few around it, as before
      scrollTo(100 * tall + 1000);
      expect(drawn()).toEqual([99, 100, 101, 102, 103, 104]);
      // the page's own scrolls a few screens apart (a zoom keeping its place, Find): still the few, drawn in their frame
      scrollTo(102 * tall + 1000);
      scrollTo(104 * tall + 1000);
      expect(drawn()).toEqual(Array.from({ length: 9 }, (_, i) => 99 + i)); // the near edge kept, not 48
      // a pinch or Ctrl/Cmd-wheel zooms, its own big scrolls keeping its place: still the few
      for (const at of [105, 107]) { sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true })); scrollTo(at * tall + 1000); }
      expect(drawn().length).toBeLessThan(12);
      // a jump just after a wheel's own scroll (the wheel counts for that one scroll only): still the few
      sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 200 }));
      scrollTo(107 * tall + 1200);
      scrollTo(109 * tall + 1000);
      expect(drawn().length).toBeLessThan(12);
      // a wheel that arrives after its own scroll, then the page's own jump of many screens: not the wheel's, the few
      scrollTo(109 * tall + 1250);
      sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 250 }));
      scrollTo(104 * tall + 1000);
      expect(drawn().length).toBeLessThan(12);
      await new Promise((r) => setTimeout(r, 400));
      // then a fling, a few screens each event: main's 48-snapped range from its second step, built ahead of the compositor
      sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 2000 }));
      scrollTo(109 * tall + 3000);
      sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 2000 }));
      scrollTo(110 * tall + 1000);
      expect(drawn()).toEqual(Array.from({ length: 48 }, (_, i) => 96 + i));
      // stopped: still main's range (a zoom or typing now behaves as on main), until the page's own jump lands outside it
      await new Promise((r) => setTimeout(r, 400));
      expect(drawn()).toEqual(Array.from({ length: 48 }, (_, i) => 96 + i));
      scrollTo(200 * tall + 1000);
      expect(drawn()).toEqual([198, 199, 200, 201, 202, 203]);
      scrollTo(110 * tall + 1000);
      // a press on the scrollbar whose release the page never hears, then the mouse moves with no button down: the
      // page's own jumps after aren't a drag
      sc.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      scrollTo(110 * tall + 1500);
      document.dispatchEvent(Object.assign(new Event('pointermove', { bubbles: true }), { buttons: 0 }));
      scrollTo(120 * tall + 1000);
      scrollTo(130 * tall + 1000);
      expect(drawn().length).toBeLessThan(12);
      // nor right after a key (a zoom, Find)
      sc.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      document.dispatchEvent(new Event('keydown', { bubbles: true }));
      scrollTo(140 * tall + 1000);
      scrollTo(150 * tall + 1000);
      expect(drawn().length).toBeLessThan(12);
    } finally { HTMLElement.prototype.getBoundingClientRect = own; sc.remove(); }
  });

  it('on a slow machine, where drawing the wide range takes longer than the gap between scroll events, stays fast', () => {
    const sc = document.createElement('div');
    sc.className = 'f-scroll';
    document.body.append(sc);
    const mount = document.createElement('div');
    sc.append(mount);
    const v = createView(mount, () => {}, paras(400));
    views.push(v);
    const tall = 4000, screen = 900;
    let off = 0, clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const own = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === sc) return { top: 0, bottom: screen, height: screen, left: 0, right: 800, width: 800 } as DOMRect;
      if (this.parentElement !== v.dom) return own.call(this);
      clock += 10; // each layout read costs 10 ms: drawing 48 cards takes far longer than a frame
      const i = [...v.dom.children].indexOf(this);
      return { top: i * tall - off, bottom: (i + 1) * tall - off, height: tall } as DOMRect;
    };
    const drawn = () => windowKey.getState(v.state)!.drawn;
    const scrollTo = (y: number) => { off = y; sc.scrollTop = y; sc.dispatchEvent(new Event('scroll')); clock += 30; };
    try {
      scrollTo(100 * tall + 1000);
      sc.dispatchEvent(new Event('pointerdown', { bubbles: true })); // the scrollbar's thumb, held
      scrollTo(110 * tall + 1000); // fast: wide
      expect(drawn().at(-1)).toBe(143);
      // the next step comes 30 ms after that slow measure ended: still fast, so drawn ahead to the next 48 as main
      scrollTo(150 * tall + 1000);
      expect(drawn().at(-1)).toBe(191);
      // a step 150 ms after the last (a long frame mid-drag): still fast, and the narrow range doesn't come back meanwhile
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const tick = (ms: number) => { clock += ms; vi.advanceTimersByTime(ms); };
      scrollTo(160 * tall + 1000);
      tick(150);
      scrollTo(170 * tall + 1000);
      tick(200);
      expect(drawn().at(-1)).toBe(191);
      expect(drawn()[0] % 48).toBe(0);
      // the page's own small scrolls go on (a zoom's glide): no narrowing under them, only once they stop
      for (let k = 1; k <= 8; k++) { scrollTo(170 * tall + 1000 + k * 100); tick(50); }
      expect(drawn()[0] % 48).toBe(0);
      expect(drawn().length).toBeGreaterThanOrEqual(48);
      tick(310); // still: main's range stays, until the page's own jump lands outside it
      expect(drawn().length).toBeGreaterThanOrEqual(48);
      document.dispatchEvent(new Event('pointerup', { bubbles: true }));
      scrollTo(300 * tall + 1000);
      expect(drawn().length).toBeLessThan(12);
    } finally { vi.useRealTimers(); HTMLElement.prototype.getBoundingClientRect = own; now.mockRestore(); sc.remove(); }
  });

  it('after a fast scroll keeps main\'s range through a glide and stillness, and narrows when a jump lands outside it', () => {
    const sc = document.createElement('div');
    sc.className = 'f-scroll';
    document.body.append(sc);
    const mount = document.createElement('div');
    sc.append(mount);
    const v = createView(mount, () => {}, paras(400));
    views.push(v);
    const tall = 4000, screen = 900;
    let off = 0, clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const own = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this === sc) return { top: 0, bottom: screen, height: screen, left: 0, right: 800, width: 800 } as DOMRect;
      if (this.parentElement !== v.dom) return own.call(this);
      const i = [...v.dom.children].indexOf(this);
      return { top: i * tall - off, bottom: (i + 1) * tall - off, height: tall } as DOMRect;
    };
    const drawn = () => windowKey.getState(v.state)!.drawn;
    const tick = (ms: number) => { clock += ms; vi.advanceTimersByTime(ms); };
    const scrollTo = (y: number) => { off = y; sc.scrollTop = y; sc.dispatchEvent(new Event('scroll')); };
    try {
      scrollTo(100 * tall + 1000);
      tick(20);
      sc.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      scrollTo(110 * tall + 1000);
      expect(drawn().length).toBeGreaterThanOrEqual(45); // wide
      document.dispatchEvent(new Event('pointerup', { bubbles: true }));
      // the page's own small scrolls (a zoom's glide), 200 ms apart for a second: wide all along
      for (let k = 1; k <= 5; k++) { tick(200); scrollTo(110 * tall + 1000 + k * 50); expect(drawn().length).toBeGreaterThanOrEqual(45); }
      tick(1000); // still: never narrowed on a timer, so nothing moves under a zoom's glide or typing
      expect(drawn().length).toBeGreaterThanOrEqual(45);
      scrollTo(300 * tall + 1000); // the page's own jump (an outline click, Find) outside it: narrow
      expect(drawn().length).toBeLessThan(12);
    } finally { vi.useRealTimers(); HTMLElement.prototype.getBoundingClientRect = own; now.mockRestore(); sc.remove(); }
  });

  it('swapState puts another doc in, with the DOM selection let go of first', () => {
    const v = view(paras(300));
    getSelection()!.collapse(v.dom.firstChild!.firstChild!, 1);
    const next = createState(paras(5, (i) => p(`new ${i}`)));
    swapState(v, next);
    expect(v.state).toBe(next);
    expect(v.dom.children.length).toBe(5);
    expect(kid(v, 0).textContent).toBe('new 0');
  });
});
