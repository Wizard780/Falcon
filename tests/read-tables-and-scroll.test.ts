// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { createView, markMap } from '../src/editor/editor';
import { P, setPref } from '../src/editor/prefs';
import { hiddenReadSelection, isReading, moveReadCaret, readKey, readView, toggleRead } from '../src/editor/read';
import { readDoc } from '../src/editor/save-modes';
import { schema } from '../src/editor/schema';
import { startsOf, windowKey } from '../src/editor/window';

const p = (t: string, style = 'normal', marks: readonly ReturnType<typeof schema.mark>[] = []) =>
  schema.nodes.paragraph.create({ style }, t ? schema.text(t, marks) : undefined);

const cell = (content: PMNode | PMNode[], attrs: Record<string, unknown> = {}, header = false) =>
  (header ? schema.nodes.table_header : schema.nodes.table_cell).create(attrs, content);

const row = (cells: PMNode[]) => schema.nodes.table_row.create(null, cells);
const tbl = (rows: PMNode[]) => schema.nodes.table.create(null, rows);

const hl = () => schema.marks.highlight.create({ color: 'green' });
const sz = (pt = 8) => schema.marks.size.create({ pt });
const ul = () => schema.marks.underline.create();
const cite = () => schema.marks.cite.create();

let views: EditorView[] = [];
afterEach(() => {
  views.forEach((v) => v.destroy());
  views = [];
  document.body.innerHTML = '';
  setPref(P.readTop, false);
  setPref(P.readShading, false);
});

function mountView(doc: PMNode, withScroller = false) {
  const host = document.createElement('div');
  if (withScroller) host.className = 'f-scroll';
  document.body.append(host);
  const v = createView(host, () => {}, doc);
  views.push(v);
  return { v, sc: host };
}

describe('read mode with tables', () => {
  it('hides unread card tables and strips table chrome + unread text from highlighted card tables so only read text shows', () => {
    const unreadTable = tbl([
      row([cell(p('Proxy'), {}, true), cell(p('Definition'), {}, true)]),
      row([cell(p('Pain', 'normal', [sz(8)])), cell(p('Aversive state', 'normal', [sz(8)]))]),
      row([cell(p('Stress', 'normal', [sz(8)])), cell(p('Cortisol response', 'normal', [sz(8)]))]),
    ]);
    const mixtureTable = tbl([
      row([cell(p('Species', 'normal', [sz(9)])), cell(p('Mean', 'normal', [sz(9)]))]),
      row([cell(p('Pigs', 'normal', [sz(9)])), cell(p('0.44', 'normal', [sz(9)]))]),
      row([cell(p('Chickens', 'normal', [sz(9)])), cell(p('0.40', 'normal', [sz(9)]))]),
      row([
        cell(schema.nodes.paragraph.create(null, [
          schema.text('Black soldier ', [ul()]),
          schema.text('flies', [ul(), hl()]),
        ])),
        cell(p('0.073', 'normal', [ul(), hl(), schema.marks.bold.create()])),
        cell(p('0.00011', 'normal', [sz(9)])),
      ]),
    ]);
    const doc = schema.nodes.doc.create(null, [
      p('They outweigh.', 'tag'),
      p('Fischer 24', 'normal', [cite()]),
      unreadTable,
      schema.nodes.paragraph.create(null, [
        schema.text('Unimportant intro ', [sz(8)]),
        schema.text('welfare range', [hl()]),
      ]),
      mixtureTable,
    ]);

    const { v } = mountView(doc);
    toggleRead(v.state, v.dispatch, v);
    expect(isReading(v.state)).toBe(true);

    const kids = Array.from(v.dom.children) as HTMLElement[];
    // Index 2 is the unread Proxy/Definition table -> hidden completely
    expect(kids[2].classList.contains('f-read-hidden')).toBe(true);
    // Index 4 is the Mixture Model table -> stripped of table chrome and flowed inline
    expect(kids[4].classList.contains('f-read-hidden')).toBe(false);
    expect(kids[4].classList.contains('f-read-table')).toBe(true);
    expect(kids[4].classList.contains('f-read-flow')).toBe(true);

    // Every row without read content (including row 0 header!) is hidden; only row 3 stays
    const trs = Array.from(kids[4].querySelectorAll('tr'));
    expect(trs).toHaveLength(4);
    expect(trs[0].classList.contains('f-read-hidden')).toBe(true);
    expect(trs[1].classList.contains('f-read-hidden')).toBe(true);
    expect(trs[2].classList.contains('f-read-hidden')).toBe(true);
    expect(trs[3].classList.contains('f-read-hidden')).toBe(false);

    // Inside row 3: only cells with read text stay; unread 3rd cell hides; only 'flies' and '0.073' are shown
    const tds = Array.from(trs[3].querySelectorAll('td'));
    expect(tds[0].classList.contains('f-read-hidden')).toBe(false);
    expect(tds[1].classList.contains('f-read-hidden')).toBe(false);
    expect(tds[2].classList.contains('f-read-hidden')).toBe(true);
    expect(Array.from(kids[4].querySelectorAll('.f-read-shown')).map((el) => el.textContent)).toEqual(['flies', '0.073']);
    // Unread text inside the kept cell ('Black soldier ') is marked f-read-hidden
    expect(tds[0].querySelector('.f-read-hidden')?.textContent).toBe('Black soldier ');
    // Highlighted spans stay visible while unread top-level spans hide
    expect(getComputedStyle(tds[0].querySelector('.f-highlight')!).display).not.toBe('none');
    expect(getComputedStyle(tds[1].querySelector('.f-highlight')!).display).not.toBe('none');
    expect(getComputedStyle(kids[3].querySelector('.f-size')!).display).toBe('none');

    // Read Doc drops completely unread card tables and keeps tables with read content
    const rd = readDoc(doc)!;
    const mm = markMap(rd);
    expect(mm).not.toContain('Proxy');
    expect(mm).toContain('Black soldier');
    expect(mm).toContain('0.073');
  });

  it('tracks per-row and per-cell read runs for card tables with merged cells', () => {
    const merged = tbl([
      row([cell(p('Year'), {}, true), cell(p('Value'), {}, true), cell(p('Notes'), {}, true)]),
      row([cell(p('2030')), cell(p('1.5', 'normal', [hl()])), cell(p('Spans two rows'), { rowspan: 2 })]),
      row([cell(p('2050')), cell(p('2.1'))]),
    ]);
    const doc = schema.nodes.doc.create(null, [p('Card', 'tag'), merged]);
    const view = readView(doc);
    expect(view[1].heading).toBe(true);
    expect(view[1].table?.rows.map((r) => r.shown)).toEqual([false, true, false]);
    expect(view[1].table?.rows[1].cells.map((c) => c.shown)).toEqual([false, true, false]);
  });

  it('keeps tables outside card tags (standalone, under block, or under analytic) whole', () => {
    const makeTbl = (label: string) => tbl([
      row([cell(p(label, 'normal', [sz(9)])), cell(p('val', 'normal', [sz(9)]))]),
      row([cell(p('row 2', 'normal', [sz(9)])), cell(p('val 2', 'normal', [sz(9)]))]),
    ]);
    const doc = schema.nodes.doc.create(null, [
      makeTbl('standalone'),
      p('Block', 'block'),
      makeTbl('under block'),
      p('Analytic point', 'analytic'),
      makeTbl('under analytic'),
    ]);
    const { v } = mountView(doc);
    toggleRead(v.state, v.dispatch, v);
    const kids = Array.from(v.dom.children) as HTMLElement[];
    for (const idx of [0, 2, 4]) {
      expect(kids[idx].classList.contains('f-read-hidden')).toBe(false);
      expect(kids[idx].classList.contains('f-read-table')).toBe(false);
      expect(kids[idx].querySelector('.f-read-hidden')).toBeNull();
      const span = kids[idx].querySelector('.f-size') as HTMLElement;
      expect(getComputedStyle(span).display).not.toBe('none');
    }
  });

  it('treats hidden tables, hidden rows, and hidden cells as hidden selections and skips them with arrow keys', () => {
    const hiddenTbl = tbl([row([cell(p('unread cell'))])]);
    const filteredTbl = tbl([
      row([cell(p('Header')), cell(p('Header 2'))]),
      row([cell(p('middle unread')), cell(p('middle 2'))]),
      row([cell(p('unread col')), cell(p('bottom read', 'normal', [hl()]))]),
    ]);
    const doc = schema.nodes.doc.create(null, [
      p('Card', 'tag'),
      hiddenTbl,
      filteredTbl,
      p('Next', 'tag'),
    ]);
    const { v } = mountView(doc);
    v.setProps({ handleScrollToSelection: () => true });
    toggleRead(v.state, v.dispatch, v);
    const cur = v.state.doc;
    const starts = startsOf(cur);

    // Caret inside hidden table -> hiddenReadSelection is true, ArrowRight jumps straight to 'bottom read'
    const hiddenCellPos = starts[1] + 4;
    v.dispatch(v.state.tr.setSelection(TextSelection.create(cur, hiddenCellPos)));
    expect(hiddenReadSelection(v.state)).toBe(true);
    expect(moveReadCaret(v, new KeyboardEvent('keydown', { key: 'ArrowRight' }))).toBe(true);
    expect(v.state.selection.$head.parent.textContent).toBe('bottom read');
    expect(hiddenReadSelection(v.state)).toBe(false);

    // Caret inside hidden middle row of visible card table -> hiddenReadSelection is true, ArrowDown jumps to 'bottom read'
    const midRowStart = starts[2] + 1 + cur.child(2).child(0).nodeSize;
    v.dispatch(v.state.tr.setSelection(TextSelection.create(cur, midRowStart + 3)));
    expect(hiddenReadSelection(v.state)).toBe(true);
    expect(moveReadCaret(v, new KeyboardEvent('keydown', { key: 'ArrowDown' }))).toBe(true);
    expect(v.state.selection.$head.parent.textContent).toBe('bottom read');
    expect(hiddenReadSelection(v.state)).toBe(false);
  });

  it('flows all card body paragraphs and table text continuously on one line, keeping only dedicated cite-only lines on their own line', () => {
    const t = tbl([row([cell(p('flies', 'normal', [hl()])), cell(p('0.073', 'normal', [hl()]))])]);
    const doc = schema.nodes.doc.create(null, [
      // Card 1: cite + highlighted body on the same paragraph -> flows continuously with paragraph 2
      p('Card with inline cite', 'tag'),
      schema.nodes.paragraph.create(null, [schema.text('McCarty 1', [cite()]), schema.text(' '), schema.text('big box stores', [hl()])]),
      p('10 billion sq ft', 'normal', [hl()]),
      // Card 2: no cite line -> first body paragraph, table, and trailing paragraph all flow continuously
      p('Card without cite line', 'tag'),
      p('Even taking fifth percentile', 'normal', [hl()]),
      t,
      p('outweighs everything', 'normal', [hl()]),
      // Card 3: dedicated cite-only line -> cite stays on its own line; body paragraphs after it flow together
      p('Card with separate cite', 'tag'),
      schema.nodes.paragraph.create(null, [schema.text('Fischer 24', [cite()]), schema.text(', Rethink Priorities')]),
      p('first body line', 'normal', [hl()]),
      p('second body line', 'normal', [hl()]),
    ]);
    const rv = readView(doc);
    // Card 1: both body paragraphs flow
    expect(rv[1].flow).toBe(true);
    expect(rv[2].flow).toBe(true);
    // Card 2: first body para, table, and trailing body para all flow
    expect(rv[4].flow).toBe(true);
    expect(rv[5].flow).toBe(true);
    expect(rv[6].flow).toBe(true);
    // Card 3: dedicated cite stays on its own line, body paras flow
    expect(rv[8].flow).toBe(false);
    expect(rv[9].flow).toBe(true);
    expect(rv[10].flow).toBe(true);
  });
});

describe('read mode preserves scroll position and card on toggle', () => {
  /** Mock vertical layout where normal paragraphs are 100px, tags 40px, and hidden paragraphs 0px. */
  function mockLayout(v: EditorView, sc: HTMLElement) {
    let scrollTop = 0;
    const viewportH = 300;
    const boxTop = 50;
    Object.defineProperty(sc, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (val: number) => {
        const total = computeTotal();
        scrollTop = Math.max(0, Math.min(Math.max(0, total - viewportH), val));
      },
    });
    sc.getBoundingClientRect = () => ({ top: boxTop, bottom: boxTop + viewportH, height: viewportH }) as DOMRect;

    const heightOfEl = (el: HTMLElement) => {
      if (el.classList.contains('f-read-hidden') && v.dom.classList.contains('f-read')) return 0;
      if (el.classList.contains('f-folded')) return 0;
      if (el.classList.contains('f-tag')) return 40;
      return 100;
    };
    const computeTotal = () => Array.from(v.dom.children).reduce((s, el) => s + heightOfEl(el as HTMLElement), 0);
    const rectOfIdx = (idx: number) => {
      let y = boxTop - scrollTop;
      for (let i = 0; i < idx; i++) y += heightOfEl(v.dom.children[i] as HTMLElement);
      const h = heightOfEl(v.dom.children[idx] as HTMLElement);
      return { top: y, bottom: y + h, height: h } as DOMRect;
    };

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.parentElement === v.dom) {
        const idx = Array.prototype.indexOf.call(v.dom.children, this);
        if (idx >= 0) return rectOfIdx(idx);
      }
      return origRect.call(this);
    };
    return {
      getScrollTop: () => scrollTop,
      setScrollTop: (val: number) => { sc.scrollTop = val; },
      rectOfIdx,
      restore: () => { HTMLElement.prototype.getBoundingClientRect = origRect; },
    };
  }

  it('exiting Read mode keeps the scrolled card at the same viewport offset and moves an off-screen empty caret there', () => {
    // 25 cards, each with 1 tag (40px) + 10 unread paragraphs (100px each) = 1040px/card in edit mode, 40px/card in Read mode
    const nodes: PMNode[] = [];
    for (let c = 0; c < 25; c++) {
      nodes.push(p(`Card ${c}`, 'tag'));
      for (let k = 0; k < 10; k++) nodes.push(p(`Card ${c} body ${k}`));
    }
    const doc = schema.nodes.doc.create(null, nodes);
    const { v, sc } = mountView(doc, true);
    const layout = mockLayout(v, sc);
    try {
      // Caret stays at top of doc (Card 0)
      toggleRead(v.state, v.dispatch, v);
      expect(isReading(v.state)).toBe(true);

      // Scroll down in Read mode so Card 18 (index 18 * 11 = 198) sits 20px below the top of the viewport
      // In Read mode each card is 40px tall, so Card 18 starts at y = 18 * 40 = 720 -> scrollTop = 700 puts it at +20px
      layout.setScrollTop(700);
      const targetIdx = 18 * 11;
      expect(layout.rectOfIdx(targetIdx).top - 50).toBe(20);

      // Exit Read mode: without the fix, scrollTop would stay at 700 (which is Card 0 in edit mode!)
      toggleRead(v.state, v.dispatch, v);
      expect(isReading(v.state)).toBe(false);

      // Card 18 must STILL sit at +20px from viewport top (scrollTop = 18 * 1040 - 20 = 18700)
      expect(layout.rectOfIdx(targetIdx).top - 50).toBe(20);
      expect(layout.getScrollTop()).toBe(18 * 1040 - 20);
      // Window is drawn around Card 18 immediately, and the off-screen empty caret moved to Card 18
      const win = windowKey.getState(v.state)!;
      expect(win.from).toBeLessThanOrEqual(targetIdx);
      expect(win.to).toBeGreaterThan(targetIdx);
      expect(v.state.selection.$head.index(0)).toBe(targetIdx);
    } finally {
      layout.restore();
    }
  });

  it('exiting Read mode anchors to the caret when the caret is visible on screen', () => {
    const nodes: PMNode[] = [];
    for (let c = 0; c < 15; c++) {
      nodes.push(p(`Card ${c}`, 'tag'));
      for (let k = 0; k < 5; k++) nodes.push(p(`Card ${c} body ${k}`));
    }
    const doc = schema.nodes.doc.create(null, nodes);
    const { v, sc } = mountView(doc, true);
    const layout = mockLayout(v, sc);
    const origCoords = v.coordsAtPos.bind(v);
    try {
      toggleRead(v.state, v.dispatch, v);
      const targetIdx = 10 * 6; // Card 10
      const targetPos = startsOf(doc)[targetIdx] + 2;
      v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, targetPos)));
      // Scroll so Card 10 is at +120px inside viewport (Card 10 starts at 400 in Read mode -> scrollTop = 280)
      layout.setScrollTop(280);
      v.coordsAtPos = (pos: number) => {
        const idx = v.state.doc.resolve(pos).index(0);
        const r = layout.rectOfIdx(idx);
        return { left: 0, right: 10, top: r.top, bottom: r.bottom };
      };

      toggleRead(v.state, v.dispatch, v);
      // Caret stays at exact same doc pos and exact same +120px viewport offset
      expect(v.state.selection.head).toBe(targetPos);
      expect(layout.rectOfIdx(targetIdx).top - 50).toBe(120);
    } finally {
      v.coordsAtPos = origCoords;
      layout.restore();
    }
  });

  it('entering Read mode from an unread paragraph inside a card lands on that same card', () => {
    const nodes: PMNode[] = [];
    for (let c = 0; c < 25; c++) {
      nodes.push(p(`Card ${c}`, 'tag'));
      for (let k = 0; k < 8; k++) nodes.push(p(`Card ${c} body ${k}`));
    }
    const doc = schema.nodes.doc.create(null, nodes);
    const { v, sc } = mountView(doc, true);
    const layout = mockLayout(v, sc);
    try {
      // Scroll in normal mode to an unread body paragraph inside Card 10 (index 10 * 9 + 4)
      // Each card in normal mode is 40 + 8 * 100 = 840px; body 4 starts at 10 * 840 + 40 + 400 = 8840
      layout.setScrollTop(8840);
      toggleRead(v.state, v.dispatch, v);
      expect(isReading(v.state)).toBe(true);
      // Card 10's tag (index 10 * 9 = 90) sits near the top of the viewport (offset 16)
      expect(layout.rectOfIdx(10 * 9).top - 50).toBe(16);
    } finally {
      layout.restore();
    }
  });

  it('still jumps to the top when Jump to the top (readTop) preference is enabled', () => {
    setPref(P.readTop, true);
    const nodes: PMNode[] = [];
    for (let c = 0; c < 10; c++) {
      nodes.push(p(`Card ${c}`, 'tag'));
      nodes.push(p(`Card ${c} body`));
    }
    const doc = schema.nodes.doc.create(null, nodes);
    const { v, sc } = mountView(doc, true);
    const layout = mockLayout(v, sc);
    try {
      v.setProps({ handleScrollToSelection: () => true });
      toggleRead(v.state, v.dispatch, v);
      const targetPos = startsOf(doc)[16] + 2;
      v.dispatch(v.state.tr.setSelection(TextSelection.create(doc, targetPos)));
      layout.setScrollTop(200);
      toggleRead(v.state, v.dispatch, v);
      expect(v.state.selection.from).toBe(1);
    } finally {
      layout.restore();
    }
  });
});
