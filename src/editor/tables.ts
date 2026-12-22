import './media.css';
import { keymap } from 'prosemirror-keymap';
import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import {
  CellSelection, TableMap, addColumnAfter, columnResizingPluginKey, addColumnBefore, addRowAfter, addRowBefore, columnResizing, deleteColumn, deleteRow,
  deleteTable, findTable, goToNextCell, isInTable, mergeCells, selectedRect, setCellAttr, splitCell, toggleHeaderRow,
} from 'prosemirror-tables';
import { AddMarkStep, AttrStep, RemoveMarkStep, ReplaceAroundStep, ReplaceStep } from 'prosemirror-transform';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { READ_ALLOW_META, READ_EDIT, isReading } from './read';
import { colWidths, schema } from './schema';
import { quickTableEditing } from './table-editing';
import { topSet } from './window';

const T = schema.nodes;
const PAGE_PX = 624; // 6.5in of text width

/** A rows × cols table of empty cells, as wide as the page, put after the paragraph at the cursor. */
export function insertTable(rows = 3, cols = 3): Command {
  return (state, dispatch) => {
    if (isInTable(state)) return false;
    const w = Math.floor(PAGE_PX / cols);
    const cell = () => T.table_cell.create({ colwidth: [w] }, T.paragraph.create());
    const table = T.table.create(null, Array.from({ length: rows }, () => T.table_row.create(null, Array.from({ length: cols }, cell))));
    if (!dispatch) return true;
    const $f = state.selection.$from;
    const empty = $f.depth === 1 && $f.parent.content.size === 0;
    // an empty line becomes the table; otherwise it goes below the paragraph
    const at = empty ? $f.before(1) : $f.after(1);
    const tr = empty ? state.tr.replaceWith(at, $f.after(1), table) : state.tr.insert(at, table);
    tr.setSelection(TextSelection.near(tr.doc.resolve(at + 3)));
    dispatch(tr.scrollIntoView());
    return true;
  };
}

/** Tab in the last cell adds a row, like Word. */
const nextCellOrRow: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  if (goToNextCell(1)(state, dispatch)) return true;
  return addRowAfter(state, dispatch && ((tr) => {
    // one undo step: the new row, and the cursor in its first cell
    goToNextCell(1)(state.apply(tr), (move) => { tr.setSelection(TextSelection.create(tr.doc, move.selection.from, move.selection.to)); });
    dispatch(tr.scrollIntoView());
  }));
};

/** Every column the same width, filling the page. */
export const evenColumns: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const t = findTable(state.selection.$from);
  if (!t) return false;
  const map = TableMap.get(t.node);
  const w = Math.floor(PAGE_PX / map.width);
  if (!dispatch) return true;
  const tr = state.tr;
  const seen = new Set<number>();
  for (const rel of map.map) {
    if (seen.has(rel)) continue;
    seen.add(rel);
    const cell = t.node.nodeAt(rel)!;
    tr.setNodeMarkup(t.start + rel, null, { ...cell.attrs, colwidth: Array(cell.attrs.colspan).fill(w) });
  }
  dispatch(tr);
  return true;
};

const SHADES = [null, '#D9D9D9', '#FFF2CC', '#DEEAF6', '#E2EFD9'];
/** Cycle the selected cells' background: none, gray, yellow, blue, green. */
const cycleShade: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  const rect = selectedRect(state);
  const first = rect.table.nodeAt(rect.map.map[rect.top * rect.map.width + rect.left]);
  const next = SHADES[(SHADES.indexOf(first?.attrs.background ?? null) + 1) % SHADES.length];
  return setCellAttr('background', next)(state, dispatch);
};

type Tool = { label: string; title: string; run: Command };
const TOOLS: Tool[][] = [
  [
    { label: 'Row ↑', title: 'Insert a row above', run: addRowBefore },
    { label: 'Row ↓', title: 'Insert a row below (Tab in the last cell does this too)', run: addRowAfter },
    { label: 'Col ←', title: 'Insert a column to the left', run: addColumnBefore },
    { label: 'Col →', title: 'Insert a column to the right', run: addColumnAfter },
  ],
  [
    { label: 'Merge', title: 'Merge the selected cells (drag across cells to select them)', run: mergeCells },
    { label: 'Split', title: 'Split a merged cell back apart', run: splitCell },
    { label: 'Header', title: 'Make the first row a header row (repeats on each page in Word)', run: toggleHeaderRow },
    { label: 'Shade', title: 'Cycle the cell background: none, gray, yellow, blue, green', run: cycleShade },
    { label: 'Even', title: 'Make every column the same width', run: evenColumns },
  ],
  [
    { label: 'Del row', title: 'Delete the row', run: deleteRow },
    { label: 'Del col', title: 'Delete the column', run: deleteColumn },
    { label: 'Del table', title: 'Delete the whole table', run: deleteTable },
  ],
];

/** The table bar: a small pill above the table the cursor is in. */
class TableBar {
  dom = document.createElement('div');
  private buttons: { el: HTMLButtonElement; run: Command }[] = [];
  private frame = 0;
  constructor(private view: EditorView) {
    this.dom.className = 'f-tbar';
    this.dom.setAttribute('role', 'toolbar');
    this.dom.setAttribute('aria-label', 'Table');
    for (const group of TOOLS) {
      const g = document.createElement('span');
      g.className = 'f-tbar-g';
      for (const t of group) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = t.label;
        b.title = t.title;
        b.setAttribute('aria-label', t.title.split(' (')[0]);
        // keep the editor's selection: the bar never takes focus
        b.addEventListener('mousedown', (e) => { e.preventDefault(); if (isReading(this.view.state)) return; t.run(this.view.state, this.view.dispatch, this.view); this.view.focus(); });
        g.append(b);
        this.buttons.push({ el: b, run: t.run });
      }
      this.dom.append(g);
    }
    this.dom.hidden = true;
    document.body.append(this.dom);
    this.onScroll = this.onScroll.bind(this);
    window.addEventListener('scroll', this.onScroll, { capture: true, passive: true });
    window.addEventListener('resize', this.onScroll);
    this.update();
  }
  private onScroll() { if (!this.dom.hidden && !this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.place(); }); }
  private tableDom(): HTMLElement | null {
    const t = isInTable(this.view.state) ? findTable(this.view.state.selection.$from) : null;
    if (!t) return null;
    const dom = this.view.nodeDOM(t.pos) as HTMLElement | null;
    return dom?.querySelector?.('table') ?? (dom?.tagName === 'TABLE' ? dom : null);
  }
  private place() {
    const table = this.view.editable && !isReading(this.view.state) ? this.tableDom() : null;
    if (!table) { if (!this.dom.hidden) this.dom.hidden = true; return; } // every scroll frame: writing it again would still restyle
    const r = table.getBoundingClientRect();
    const h = this.dom.offsetHeight || 30;
    this.dom.hidden = false;
    // above the table; once its top scrolls away, pinned to the top of the page area while the table is in view
    const scroller = this.view.dom.closest('.f-scroll')?.getBoundingClientRect();
    const minTop = (scroller?.top ?? 0) + 6;
    const top = Math.min(Math.max(r.top - h - 6, minTop), r.bottom - h);
    this.dom.style.top = `${Math.round(top)}px`;
    this.dom.style.left = `${Math.round(r.left)}px`;
    this.dom.style.visibility = r.bottom < minTop + h ? 'hidden' : '';
  }
  update() {
    const { state } = this.view;
    if (isReading(state) || !isInTable(state)) {
      if (!this.dom.hidden) this.dom.hidden = true;
      return;
    }
    for (const b of this.buttons) b.el.disabled = !b.run(state, undefined, this.view);
    this.place();
  }
  destroy() {
    window.removeEventListener('scroll', this.onScroll, true);
    window.removeEventListener('resize', this.onScroll);
    if (this.frame) cancelAnimationFrame(this.frame);
    this.dom.remove();
  }
}

/** In a cell, the next and previous cell; outside tables Tab still indents. */
const tableKeys = keymap({
  Tab: nextCellOrRow,
  'Shift-Tab': (state, dispatch) => isInTable(state) && (goToNextCell(-1)(state, dispatch) || true),
});

/**
 * Dragging an inner column edge moves the edge, like Word: the column to its right gives up (or takes) the
 * width, so the table keeps its width instead of growing past the page. The last edge still widens the table.
 * Resizing only changes cell attributes, so typing (which replaces text) never gets here.
 */
const widthKey = new PluginKey('keepTableWidth');
const keepTableWidth = new Plugin({
  key: widthKey,
  appendTransaction(trs, old, state): Transaction | null {
    if (!trs.some((t) => t.docChanged) || !trs.every((t) => t.steps.every((st) => st instanceof ReplaceAroundStep))) return null;
    if (trs.some((t) => t.getMeta(widthKey))) return null;
    const tr = state.tr;
    const seen = new Set<number>();
    for (const t of trs) for (const st of t.steps) {
      const at = (st as ReplaceAroundStep).from;
      const found = findTable(state.doc.resolve(Math.min(at + 1, state.doc.content.size)));
      if (!found || seen.has(found.pos)) continue;
      seen.add(found.pos);
      const before = old.doc.nodeAt(found.pos);
      if (!before || before.type !== T.table) continue;
      const a = colWidths(before), b = colWidths(found.node);
      if (a.length !== b.length) continue;
      const changed = a.map((w, i) => (w !== b[i] ? i : -1)).filter((i) => i >= 0);
      if (changed.length !== 1) continue;
      const i = changed[0];
      if (i === a.length - 1 || a[i] === null || b[i] === null || a[i + 1] === null) continue;
      const total = a[i]! + a[i + 1]!;
      const left = Math.min(b[i]!, total - 32), right = total - left;
      const map = TableMap.get(found.node);
      const done = new Set<string>();
      for (const [col, w] of [[i, left], [i + 1, right]] as const) {
        for (let r = 0; r < map.height; r++) {
          const rel = map.map[r * map.width + col];
          if (done.has(`${rel}:${col}`)) continue; // a cell spanning rows
          done.add(`${rel}:${col}`);
          // attribute changes keep positions, so the table's own offsets hold in tr.doc
          const attrs = tr.doc.nodeAt(found.start + rel)!.attrs;
          const cw = (attrs.colwidth as number[] | null)?.slice() ?? Array(attrs.colspan).fill(0);
          cw[col - map.colCount(rel)] = w;
          tr.setNodeMarkup(found.start + rel, null, { ...attrs, colwidth: cw });
        }
      }
    }
    return tr.docChanged ? tr.setMeta(widthKey, true).setMeta(READ_EDIT, true) : null;
  },
  // while the edge is dragged, the next column shrinks with it on screen too, so what you see is what you get
  view: (view) => {
    let frame = 0;
    const preview = () => {
      frame = 0;
      const drag = columnResizingPluginKey.getState(view.state);
      if (!drag?.dragging || drag.activeHandle < 0) return;
      const $cell = view.state.doc.resolve(drag.activeHandle);
      const table = $cell.node(-1), map = TableMap.get(table);
      const col = map.colCount($cell.pos - $cell.start(-1)) + $cell.nodeAfter!.attrs.colspan - 1;
      const w = colWidths(table);
      if (col >= map.width - 1 || w[col] === null || w[col + 1] === null) return;
      let dom: Node | null = view.domAtPos($cell.start(-1)).node;
      while (dom && dom.nodeName !== 'TABLE') dom = dom.parentNode;
      const cols = (dom as HTMLTableElement | null)?.querySelector('colgroup')?.children as HTMLCollectionOf<HTMLElement> | undefined;
      if (!dom || !cols?.[col + 1]) return;
      const total = w[col]! + w[col + 1]!;
      const left = Math.min(parseFloat(cols[col].style.width) || w[col]!, total - 32);
      cols[col].style.width = `${left}px`;
      cols[col + 1].style.width = `${total - left}px`;
      (dom as HTMLElement).style.width = `${w.reduce<number>((a, x) => a + (x ?? 32), 0)}px`;
    };
    const onMove = () => {
      if (!columnResizingPluginKey.getState(view.state)?.dragging) return;
      if (!frame) frame = requestAnimationFrame(preview);
    };
    window.addEventListener('mousemove', onMove);
    return { destroy: () => { window.removeEventListener('mousemove', onMove); if (frame) cancelAnimationFrame(frame); } };
  },
});

type BorderlessState = { hasTables: boolean; decos: DecorationSet };
const borderlessKey = new PluginKey<BorderlessState>('borderless');

/** Whether a transaction inserted, replaced, or changed attributes on any table node. */
function touchesTable(tr: Transaction, oldDoc: PMNode): boolean {
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    if (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) {
      let has = false;
      step.slice.content.forEach((n) => { if (n.type === T.table) has = true; });
      if (has) return true;
      if (step.from < step.to) {
        const d = tr.docs[i];
        d.nodesBetween(step.from, step.to, (n) => { if (n.type === T.table) has = true; return !has; });
        if (has) return true;
      }
    } else if (!(step instanceof AddMarkStep || step instanceof RemoveMarkStep)) {
      // AttrStep / SetDocAttrStep etc.: check if a table exists in the doc
      let has = false;
      oldDoc.forEach((n) => { if (n.type === T.table) has = true; });
      if (has) return true;
    }
  }
  return false;
}

function scanBorderless(doc: PMNode): BorderlessState {
  let hasTables = false;
  const decos: Decoration[] = [];
  doc.forEach((n, pos) => {
    if (n.type === T.table) {
      hasTables = true;
      if (!n.attrs.borders) decos.push(Decoration.node(pos, pos + n.nodeSize, { class: 'f-noborder' }));
    }
  });
  return { hasTables, decos: topSet(decos) };
}

function stepsMayAddTable(tr: Transaction): boolean {
  for (const step of tr.steps) {
    if (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) {
      let found = false;
      step.slice.content.forEach((n) => { if (n.type === T.table) found = true; });
      if (found) return true;
    } else if (!(step instanceof AddMarkStep || step instanceof RemoveMarkStep || step instanceof AttrStep)) {
      return true;
    }
  }
  return false;
}

function isInlineOnlyEdit(tr: Transaction): boolean {
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) continue;
    if (step instanceof ReplaceStep) {
      const doc = tr.docs[i];
      const $f = doc.resolve(step.from);
      if ($f.depth < 1 || !$f.parent.isTextblock || step.to > $f.end()) return false;
      if (step.slice.openStart !== 0 || step.slice.openEnd !== 0) return false;
      let allInline = true;
      step.slice.content.forEach((n) => { if (!n.isInline) allInline = false; });
      if (!allInline) return false;
      continue;
    }
    return false;
  }
  return true;
}

/** A table Word draws without lines gets faint guide lines here (the class goes on the table's wrapper). */
const borderless = new Plugin<BorderlessState>({
  key: borderlessKey,
  state: {
    init: (_c, state) => scanBorderless(state.doc),
    apply(tr, prev, oldState) {
      if (!tr.docChanged) return prev;
      if (!prev.hasTables) return stepsMayAddTable(tr) ? scanBorderless(tr.doc) : prev;
      if (isInlineOnlyEdit(tr)) return prev.decos === DecorationSet.empty ? prev : { hasTables: true, decos: prev.decos.map(tr.mapping, tr.doc) };
      if (prev.decos === DecorationSet.empty && !touchesTable(tr, oldState.doc)) return prev;
      return scanBorderless(tr.doc);
    },
  },
  props: {
    decorations: (state) => borderlessKey.getState(state)?.decos ?? DecorationSet.empty,
  },
});

/**
 * A table is always followed by a line: at the end of the document (to keep typing on) and between two
 * tables (Word would merge them into one). Word keeps a paragraph there too.
 */
const lineAfterTable = new Plugin({
  appendTransaction(trs, _old, state) {
    if (!trs.some((t) => t.docChanged)) return null;
    if (!borderlessKey.getState(state)?.hasTables) return null;
    const doc = state.doc;
    const nKids = doc.childCount;
    if (!nKids) return null;
    const at: number[] = [];
    const checked = new Set<number>();
    const check = (idx: number, pos: number) => {
      if (idx < 0 || idx >= nKids || checked.has(idx)) return;
      checked.add(idx);
      const n = doc.child(idx);
      if (n.type !== T.table) return;
      const next = idx + 1 < nKids ? doc.child(idx + 1) : null;
      if (!next || next.type === T.table) at.push(pos + n.nodeSize);
    };
    // Check last child in O(1)
    const last = doc.lastChild!;
    if (last.type === T.table) check(nKids - 1, doc.content.size - last.nodeSize);
    // Check top-level children around every changed range across the transactions
    for (let ti = 0; ti < trs.length; ti++) {
      const tr = trs[ti];
      if (!tr.docChanged) continue;
      // Only inspect top-level boundaries around mapped edits
      let lo = Infinity, hi = -Infinity;
      // Carry the outer bounds forward once per step. Mapping every hit through every
      // later replacement is quadratic even when the document has no tables.
      for (const map of tr.mapping.maps) {
        if (lo <= hi) { lo = map.map(lo, -1); hi = map.map(hi, 1); }
        map.forEach((_a, _b, start, end) => { lo = Math.min(lo, start); hi = Math.max(hi, end); });
      }
      if (lo > hi) continue;
      for (let tj = ti + 1; tj < trs.length; tj++) {
        lo = trs[tj].mapping.map(lo, -1);
        hi = trs[tj].mapping.map(hi, 1);
      }
      const $lo = doc.resolve(Math.max(0, Math.min(lo, doc.content.size)));
      const $hi = doc.resolve(Math.max(0, Math.min(hi, doc.content.size)));
      const i0 = Math.max(0, $lo.index(0) - 1);
      const i1 = Math.min(nKids - 1, $hi.index(0) + 1);
      let pos = $lo.posAtIndex(i0, 0);
      for (let i = i0; i <= i1; i++) {
        check(i, pos);
        pos += doc.child(i).nodeSize;
      }
    }
    if (!at.length) return null;
    at.sort((a, b) => b - a);
    const tr = state.tr;
    for (const pos of at) tr.insert(pos, T.paragraph.create());
    if (trs.some((t) => t.getMeta(READ_ALLOW_META) || t.getMeta('loro-sync$'))) tr.setMeta(READ_ALLOW_META, true);
    return tr.setMeta(READ_EDIT, true);
  },
});

/** Column resizing checks only view.editable, which Read mode leaves on (the caret still moves): no edge to grab while reading. */
function readLocked(p: Plugin): Plugin {
  // Plugin's constructor binds spec.props onto p.props, so wrap p.props directly (keeping p.spec.props.nodeViews intact)
  const props = p.props;
  const on = props.handleDOMEvents;
  for (const name of ['mousemove', 'mouseleave', 'mousedown'] as const) {
    const h = on?.[name];
    if (h) on[name] = (view, ev) => (isReading(view.state) ? false : h.call(p, view, ev as MouseEvent));
  }
  const attrs = props.attributes;
  if (typeof attrs === 'function') props.attributes = (state) => (isReading(state) ? {} : attrs.call(p, state));
  const decos = props.decorations;
  if (decos) props.decorations = (state) => (isReading(state) ? DecorationSet.empty : decos.call(p, state));
  return p;
}

/**
 * Tables: drag a column's edge to resize it, drag across cells to select several (then Merge, or format
 * them all at once), Tab between cells, and the table bar for rows, columns and the rest.
 */
export const tablePlugins: Plugin[] = [
  readLocked(columnResizing({ cellMinWidth: 32, lastColumnResizable: true })),
  keepTableWidth,
  lineAfterTable,
  borderless,
  quickTableEditing(),
  tableKeys,
  new Plugin({ view: (view) => new TableBar(view) }),
];

/** Whether two positions are in different cells (a drag between them selects cells, not text). */
export function acrossCells(doc: PMNode, a: number, b: number): boolean {
  const cellOf = (p: number) => {
    const $p = doc.resolve(Math.max(0, Math.min(p, doc.content.size)));
    for (let d = $p.depth; d > 0; d--) if ($p.node(d).type.spec.tableRole === 'cell' || $p.node(d).type.spec.tableRole === 'header_cell') return $p.before(d);
    return -1;
  };
  const ca = cellOf(a), cb = cellOf(b);
  return ca >= 0 && cb >= 0 && ca !== cb;
}
export { CellSelection };
