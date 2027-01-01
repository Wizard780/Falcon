import type { Node as PMNode, ResolvedPos } from 'prosemirror-model';
import { Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { DocAttrStep, ReplaceStep } from 'prosemirror-transform';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { LEVEL, levelOf, schema, type ParaStyle } from './schema';
import { cardAt } from './commands';
import { P, PREFS_META, pref } from './prefs';
import { keyOf, pressed, pressedId } from './keybinds';
import { blockRect, drawNear, drawnBlocks, startsOf, topKids, topSet, windowKey, type BlockHighlights } from './window';

/**
 * Read mode: only what gets read aloud stays visible (headings, tags, analytics, cites, highlighted
 * text, and red reading markers), and the keyboard is locked so nothing can be edited by accident.
 */
type TableCellRead = { shown: boolean; paras: ({ heading: boolean; shown: boolean[] } | null)[] };
type TableRowRead = { shown: boolean; cells: TableCellRead[] };
type TableRead = { rows: TableRowRead[]; keepParas: boolean };

type ReadState = { on: false; visible?: undefined }
  | { on: true; nodes: Decoration[]; runs: (boolean[] | undefined)[]; tables: Map<number, TableRead>; visible?: number[] };
export const readKey = new PluginKey<ReadState>('read');
/** Meta for an edit Read mode allows (its own reading markers). Anything else that changes the doc is refused while reading. */
export const READ_EDIT = 'falcon.readEdit';
export const READ_ALLOW_META = 'falcon-read-allow';
/**
 * Doc changes that still go through in Read mode: leaving Read mode, its own markers (and structural table fixups),
 * live-session remote updates (loro-prosemirror's sync key, by name since live collab loads on demand), full-doc
 * disk reloads (`closeHistory` replacing the whole doc), `fixTables`, and `referencePlugin` offset updates.
 */
const isLoroRemote = (tr: Transaction) => {
  const t = (tr.getMeta('loro-sync$') as { type?: string } | undefined)?.type;
  return t === 'non-local-updates' || t === 'update-state';
};
const isDiskReload = (tr: Transaction, state: EditorState) => !!tr.getMeta('closeHistory$')
  && tr.steps.length === 1 && tr.steps[0] instanceof ReplaceStep
  && tr.steps[0].from === 0 && tr.steps[0].to === state.doc.content.size;
const readAllowed = (tr: Transaction, state: EditorState) => tr.getMeta(readKey) === false || !!tr.getMeta(READ_EDIT) || !!tr.getMeta(READ_ALLOW_META)
  || isLoroRemote(tr) || isDiskReload(tr, state) || !!tr.getMeta('fix-tables$')
  || tr.steps.some((s) => s instanceof DocAttrStep && s.attr === 'references');

// markers are red unless Settings picks another color; red ones still count after a change
export const isMarker = (marks: readonly { type: { name: string }; attrs: Record<string, unknown> }[]) =>
  marks.some((m) => {
    if (m.type.name !== 'color') return false;
    const c = String(m.attrs.color).toUpperCase();
    return c === '#FF0000' || c === pref(P.markerColor).toUpperCase();
  });
const MARKER_TEXT = /^ ?Marked( \d{1,2}:\d{2})? ?$/;

/** What read mode shows of one top-level block: for paragraphs, a flag per child node and whether it
 *  runs into the shown paragraph above; for tables in cards, per-cell read runs so only read text shows. */
export type ReadPara = { heading: boolean; shown: boolean[]; flow: boolean; table?: TableRead };

const readViewCache = new WeakMap<PMNode, { key: string; view: ReadPara[] }>();

/**
 * The read-mode view of the doc, one entry per paragraph. Headings show whole. In a card, cites,
 * highlighted text and red reading markers show; the rest hides. After a card's first shown paragraph
 * (its cite), shown paragraphs flow together the way CardMirror's read mode does, unless Settings keeps
 * paragraphs apart. Settings can also show undertags, whole cites and background color.
 * The on-screen read mode and the Read Doc export both come from this, so they never disagree.
 */
export function readView(doc: PMNode): ReadPara[] {
  const keepParas = pref(P.readParas), wholeCite = pref(P.readWholeCite), undertags = pref(P.readUndertags), shading = pref(P.readShading), markerCol = pref(P.markerColor).toUpperCase();
  const key = `${keepParas ? 1 : 0}${wholeCite ? 1 : 0}${undertags ? 1 : 0}${shading ? 1 : 0}:${markerCol}`;
  const hit = readViewCache.get(doc);
  if (hit && hit.key === key) return hit.view;

  const out: ReadPara[] = [];
  const isRead = (n: PMNode) => {
    let hasMarkerColor = false;
    for (let i = 0; i < n.marks.length; i++) {
      const m = n.marks[i];
      const name = m.type.name;
      if (name === 'highlight' || name === 'cite' || (shading && name === 'shading')) return true;
      if (name === 'color') {
        const c = String(m.attrs.color).toUpperCase();
        if (c === '#FF0000') return true;
        if (c === markerCol) hasMarkerColor = true;
      }
    }
    return hasMarkerColor && MARKER_TEXT.test(n.text ?? '');
  };
  let inCard = false, inTag = false, cardHasShown = false;
  doc.forEach((para) => {
    if (!para.isTextblock) {
      // Tables outside card tags (standalone, under pocket/hat/block/analytic) stay whole.
      // Inside a card tag, strip table chrome and show only read text (or hide the whole table if unread).
      if (!inTag || para.type.name !== 'table') {
        out.push({ heading: true, shown: [], flow: false });
        return;
      }
      const rows: TableRowRead[] = [];
      let anyRead = false;
      para.forEach((row) => {
        const cells: TableCellRead[] = [];
        let rowShown = false;
        row.forEach((cell) => {
          const paras: ({ heading: boolean; shown: boolean[] } | null)[] = [];
          let cellShown = false;
          cell.forEach((p) => {
            if (!p.isTextblock) { paras.push(null); return; }
            if (levelOf(p) > 0) { paras.push({ heading: true, shown: [] }); cellShown = true; return; }
            const shown: boolean[] = [];
            const under = p.attrs.style === 'undertag';
            const cite = wholeCite && !cardHasShown && !anyRead && !under
              && p.content.content.some((n) => n.marks.some((m) => m.type.name === 'cite'));
            p.forEach((n) => shown.push(n.isText && (under ? undertags : cite || isRead(n))));
            if (shown.some(Boolean)) { paras.push({ heading: false, shown }); cellShown = true; }
            else paras.push(null);
          });
          if (cellShown) rowShown = true;
          cells.push({ shown: cellShown, paras });
        });
        if (rowShown) anyRead = true;
        rows.push({ shown: rowShown, cells });
      });
      if (!anyRead) {
        out.push({ heading: false, shown: [], flow: false });
        return;
      }
      out.push({ heading: true, shown: [], flow: !keepParas, table: { rows, keepParas } });
      cardHasShown = true;
      return;
    }
    const level = levelOf(para);
    if (level > 0) {
      inCard = level === 4;
      inTag = para.attrs.style === 'tag';
      cardHasShown = false;
      out.push({ heading: true, shown: [], flow: false });
      return;
    }
    const shown: boolean[] = [];
    const under = para.attrs.style === 'undertag';
    const hasCite = para.content.content.some((n) => n.marks.some((m) => m.type.name === 'cite'));
    const hasNonCiteRead = para.content.content.some((n) => n.isText && !n.marks.some((m) => m.type.name === 'cite') && isRead(n));
    // the card's cite line, shown whole: the first shown paragraph, when it has cite-marked text
    const cite = wholeCite && !cardHasShown && !under && hasCite;
    para.forEach((n) => shown.push(n.isText && inCard && (under ? undertags : cite || isRead(n))));
    const any = shown.some(Boolean);
    // Only a dedicated cite-only line (or undertag) stays on its own line; all body paragraphs flow together continuously.
    const isCiteLine = !cardHasShown && !under && hasCite && !hasNonCiteRead;
    out.push({ heading: false, shown, flow: any && !under && !isCiteLine && !keepParas });
    if (any && !under) cardHasShown = true;
  });
  readViewCache.set(doc, { key, view: out });
  return out;
}

/** Hidden and flowing paragraphs affect the whole page's layout, even off screen. */
function hideUnread(doc: PMNode): ReadState {
  const visible: number[] = [];
  const nodes: Decoration[] = [], runs: (boolean[] | undefined)[] = [];
  const tables = new Map<number, TableRead>();
  const view = readView(doc);
  doc.forEach((para, pos, idx) => {
    const { heading, shown, flow, table } = view[idx];
    if (!heading && !shown.some(Boolean)) { nodes.push(Decoration.node(pos, pos + para.nodeSize, { class: 'f-read-hidden' })); return; }
    visible.push(idx);
    if (table) {
      tables.set(idx, table);
      const cls = flow ? 'f-read-table f-read-flow' : table.keepParas ? 'f-read-table f-read-table-paras' : 'f-read-table';
      nodes.push(Decoration.node(pos, pos + para.nodeSize, { class: cls }));
      return;
    }
    if (heading) return;
    if (flow) nodes.push(Decoration.node(pos, pos + para.nodeSize, { class: 'f-read-flow' }));
    runs[idx] = shown;
  });
  return { on: true, nodes, runs, tables, visible: visible.length === doc.childCount ? undefined : visible };
}

function isHiddenBlock(read: ReadState, idx: number) {
  return !!read.visible && read.visible[visibleRank(read.visible, idx)] !== idx;
}

function hiddenText(read: ReadState | undefined, pos: ResolvedPos) {
  if (!read?.on || pos.depth < 1) return false;
  const idx = pos.index(0);
  if (isHiddenBlock(read, idx)) return true;
  if (pos.depth < 2) return false;
  const tbl = read.tables.get(idx);
  if (!tbl) return false;
  const row = tbl.rows[pos.index(1)];
  if (!row?.shown) return true;
  if (pos.depth < 3) return false;
  const cell = row.cells[pos.index(2)];
  if (!cell?.shown) return true;
  if (pos.depth < 4) return false;
  return !cell.paras[pos.index(3)];
}

/** The selection's moving end is in a paragraph, table, cell, or row that disappears in Read mode. */
export function hiddenReadSelection(state: EditorState) {
  return state.selection instanceof TextSelection && hiddenText(readKey.getState(state), state.selection.$head);
}

/** First visible block at or after a document index, as a rank in the Read list. */
export function visibleRank(visible: number[], index: number) {
  let lo = 0, hi = visible.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (visible[mid] < index) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function tableVisibleEdge(doc: PMNode, idx: number, tbl: TableRead | undefined, forward: boolean, afterPos?: number) {
  const table = doc.child(idx), start = startsOf(doc)[idx];
  if (!tbl) {
    const boundary = start + (forward ? 0 : table.nodeSize);
    return Selection.findFrom(doc.resolve(boundary), forward ? 1 : -1, true)?.$head;
  }
  let best: number | null = null;
  let rowPos = start + 1;
  for (let r = 0; r < tbl.rows.length; r++) {
    const rowNode = table.child(r), rowRead = tbl.rows[r];
    if (rowRead.shown) {
      let cellPos = rowPos + 1;
      for (let c = 0; c < rowRead.cells.length; c++) {
        const cellNode = rowNode.child(c), cellRead = rowRead.cells[c];
        if (cellRead.shown) {
          let pPos = cellPos + 1;
          for (let k = 0; k < cellRead.paras.length; k++) {
            const pNode = cellNode.child(k), pr = cellRead.paras[k];
            if (pr) {
              const pContent = pPos + 1;
              const edgePos = pr.heading
                ? (forward ? pContent : pContent + pNode.content.size)
                : doc.resolve(pContent).posAtIndex(forward ? pr.shown.indexOf(true) : pr.shown.lastIndexOf(true) + 1);
              if (afterPos === undefined || (forward ? edgePos > afterPos : edgePos < afterPos)) {
                if (forward) return doc.resolve(edgePos);
                best = edgePos;
              }
            }
            pPos += pNode.nodeSize;
          }
        }
        cellPos += cellNode.nodeSize;
      }
    }
    rowPos += rowNode.nodeSize;
  }
  return best === null ? undefined : doc.resolve(best);
}

/** Called after the keymaps so bound commands like Next Heading keep their own
 *  behavior. Native arrows can walk thousands of display:none paragraphs, then
 *  leave the caret stuck. Cross those gaps using the same list as the viewport. */
export function moveReadCaret(view: EditorView, ev: KeyboardEvent) {
  const { state } = view, read = readKey.getState(state);
  if (!read?.on || (!read.visible && !read.tables.size) || !/^(Arrow|Home|End|Page)/.test(ev.key)) return false;
  const { selection: sel, doc } = state;
  if (!(sel instanceof TextSelection) || sel.$head.depth < 1) return false;
  const i = sel.$head.index(0);
  const blockHidden = isHiddenBlock(read, i);
  const insideHidden = !blockHidden && hiddenText(read, sel.$head);
  const hidden = blockHidden || insideHidden;
  if (sel.$head.depth > 1 && !hidden) return false;

  const plain = !ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key.startsWith('Arrow');
  const forward = /Right$|Down$|^End$/.test(ev.key);

  // If the caret is inside a hidden row/cell/paragraph of a visible card table, jump to the next/previous visible run in it first.
  if (insideHidden) {
    const tbl = read.tables.get(i);
    const sameTable = tableVisibleEdge(doc, i, tbl, forward, sel.head);
    if (sameTable) {
      const extend = ev.shiftKey && !sel.$head.sameParent(sel.$anchor);
      view.dispatch(state.tr.setSelection(new TextSelection(extend ? sel.$anchor : sameTable, sameTable)).scrollIntoView());
      return plain && (!ev.shiftKey || extend);
    }
  }

  const visible = read.visible;
  const rank = visible ? visibleRank(visible, i) : i;
  const next = visible
    ? visible[forward ? (blockHidden ? rank : rank + 1) : rank - 1]
    : (forward ? (i + 1 < doc.childCount ? i + 1 : undefined) : (i > 0 ? i - 1 : undefined));

  // A visible paragraph can still have hidden words at either end.
  const edge = (index: number, start: boolean) => {
    const shown = read.runs[index], pos = startsOf(doc)[index] + 1;
    if (!shown) return start ? pos : pos + doc.child(index).content.size;
    return doc.resolve(pos).posAtIndex(start ? shown.indexOf(true) : shown.lastIndexOf(true) + 1);
  };
  if (!hidden) {
    // Let native word and line motion keep the browser's platform shortcuts and x position.
    if (!plain || (!sel.empty && !ev.shiftKey) || sel.$head.textOffset || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')) return false;
    if (next === i + (forward ? 1 : -1) || sel.head !== edge(i, !forward)) return false;
  }
  if (next === undefined) return true;
  const node = doc.child(next);
  const target = node.isTextblock ? doc.resolve(edge(next, forward))
    : tableVisibleEdge(doc, next, read.tables.get(next), forward);
  if (!target) return false;
  // Preserve an existing selection across paragraphs. For a caret or Find hit
  // entirely inside hidden text, start a new Shift selection at the readable edge.
  const extend = ev.shiftKey && (!hidden || !sel.$head.sameParent(sel.$anchor));
  view.dispatch(state.tr.setSelection(new TextSelection(extend ? sel.$anchor : target, target)).scrollIntoView());
  return !hidden || (plain && (!ev.shiftKey || extend));
}

/** Only drawn paragraphs need word-level spans. A hidden stretch between
 *  two shown runs gets one space so their words don't run together. */
export function readDecorations(state: EditorState): DecorationSet {
  const read = readKey.getState(state);
  if (!read?.on) return DecorationSet.empty;
  const starts = startsOf(state.doc), blocks: BlockHighlights[] = [];
  for (const idx of drawnBlocks(state)) {
    const shown = read.runs[idx];
    if (shown) {
      const para = state.doc.child(idx), pos = starts[idx];
      const inline: Decoration[] = [];
      const lastShown = shown.lastIndexOf(true);
      para.forEach((n, off, i) => {
        const gap = i > 0 && shown[i - 1] && i < lastShown;
        const cls = shown[i] ? 'f-read-shown' : gap ? 'f-read-hidden f-read-gap' : 'f-read-hidden';
        inline.push(Decoration.inline(off, off + n.nodeSize, { class: cls }));
      });
      blocks.push({ pos, node: para, inline });
      continue;
    }
    const tbl = read.tables.get(idx);
    if (tbl) {
      const table = state.doc.child(idx), pos = starts[idx];
      const decos: Decoration[] = [];
      table.forEach((row, rowOff, r) => {
        const rowRead = tbl.rows[r];
        if (!rowRead?.shown) { decos.push(Decoration.node(rowOff, rowOff + row.nodeSize, { class: 'f-read-hidden' })); return; }
        row.forEach((cell, cellOff, c) => {
          const cellPos = rowOff + 1 + cellOff, cellRead = rowRead.cells[c];
          if (!cellRead?.shown) { decos.push(Decoration.node(cellPos, cellPos + cell.nodeSize, { class: 'f-read-hidden' })); return; }
          cell.forEach((p, pOff, k) => {
            const pPos = cellPos + 1 + pOff, pr = cellRead.paras[k];
            if (!pr) { decos.push(Decoration.node(pPos, pPos + p.nodeSize, { class: 'f-read-hidden' })); return; }
            decos.push(Decoration.node(pPos, pPos + p.nodeSize, { class: 'f-read-cell-p' }));
            if (pr.heading) return;
            const lastShown = pr.shown.lastIndexOf(true);
            p.forEach((n, nOff, ni) => {
              const gap = ni > 0 && pr.shown[ni - 1] && ni < lastShown;
              const cls = pr.shown[ni] ? 'f-read-shown' : gap ? 'f-read-hidden f-read-gap' : 'f-read-hidden';
              decos.push(Decoration.inline(pPos + 1 + nOff, pPos + 1 + nOff + n.nodeSize, { class: cls }));
            });
          });
        });
      });
      if (decos.length) blocks.push({ pos, node: table, inline: decos });
    }
  }
  const nodes = read.nodes.slice();
  // Blink walks the hidden text on every scroll if either selection endpoint
  // is display:none. Clip just those paragraphs, never links or embedded controls.
  if (read.visible && state.selection instanceof TextSelection) {
    const { $head, $anchor } = state.selection;
    for (const p of $head.sameParent($anchor) ? [$head] : [$head, $anchor]) {
      if (p.depth === 1 && hiddenText(read, p) && p.parent.content.content.every(n => n.isText && !schema.marks.link.isInSet(n.marks))) {
        nodes.push(Decoration.node(p.before(), p.after(), { class: 'f-read-caret', 'aria-hidden': 'true' }));
      }
    }
  }
  return topSet(nodes, blocks);
}

/** On-demand `:has()` rule for read mode only: keeping it out of static CSS avoids Blink's
 *  AffectedBySubjectHas invalidation on every styled run during normal editing and scrolling.
 *  Scoped to top-level paragraphs and card tables (.f-read-table) so standalone tables keep their text. */
const READ_HAS_CSS = '.f-read > :is(p.f-normal, p.f-undertag):not(.f-read-caret) :is(.f-emphasis, .f-underline, .f-highlight, .f-shading, .f-cite, .f-size, strong, em):not(:has(.f-read-shown, .f-read-gap)), .f-read > .tableWrapper.f-read-table :is(p.f-normal, p.f-undertag) :is(.f-emphasis, .f-underline, .f-highlight, .f-shading, .f-cite, .f-size, strong, em):not(:has(.f-read-shown, .f-read-gap)) { display: none; }';
let readStyleCount = 0;
let readStyleEl: HTMLStyleElement | null = null;
function setReadCss(on: boolean) {
  if (typeof document === 'undefined') return;
  readStyleCount = Math.max(0, readStyleCount + (on ? 1 : -1));
  if (readStyleCount > 0 && !readStyleEl) {
    readStyleEl = document.createElement('style');
    readStyleEl.id = 'f-read-has-style';
    readStyleEl.textContent = READ_HAS_CSS;
    document.head.appendChild(readStyleEl);
  } else if (readStyleCount === 0 && readStyleEl) {
    readStyleEl.remove();
    readStyleEl = null;
  }
}

/** For what the browser would do to the page or the selection by itself: not while reading. */
const stopped = (view: EditorView, ev: Event) => { if (!isReading(view.state)) return false; ev.preventDefault(); return true; };

export const readPlugin = new Plugin<ReadState>({
  key: readKey,
  state: {
    init: () => ({ on: false }),
    apply(tr, prev) {
      const meta = tr.getMeta(readKey) as boolean | undefined;
      const on = meta ?? prev.on;
      if (!on) return prev.on ? { on: false } : prev;
      if (meta !== undefined || tr.docChanged || tr.getMeta(PREFS_META)) return hideUnread(tr.doc);
      return prev;
    },
  },
  // the lock holds for every way in (Outline, Command Center, card-move keys), not just the keyboard
  filterTransaction: (tr, state) => !tr.docChanged || !isReading(state) || readAllowed(tr, state),
  view(view) {
    let wasOn = isReading(view.state);
    if (wasOn) setReadCss(true);
    return {
      update(v) {
        const nowOn = isReading(v.state);
        if (nowOn !== wasOn) { wasOn = nowOn; setReadCss(nowOn); }
      },
      destroy() {
        if (wasOn) { wasOn = false; setReadCss(false); }
      },
    };
  },
  props: {
    decorations: readDecorations,
    attributes: (state): Record<string, string> => (readKey.getState(state)?.on ? { class: 'f-read' } : {}),
    // the keyboard is locked: reading, moving, copying and finding still work; typing does nothing
    handleKeyDown(view, ev) {
      if (!readKey.getState(view.state)?.on) return false;
      const mod = ev.metaKey || ev.ctrlKey;
      if (pressedId(ev, ['read', 'marker', 'selectSection', 'copySection'])) return false; // read mode, marker, and select or copy this card, at the keys Settings has: handled by the keymap
      if (ev.key === ' ' || ev.key === 'Enter') { toggleMarker(view.state, view.dispatch); return true; }
      if (pressed(ev, keyOf('cardUp')) || pressed(ev, keyOf('cardDown'))) return true; // Move card is an arrow key, but it edits
      if (/^(Arrow|Page|Home|End|Escape|Shift|Control|Alt|Meta)/.test(ev.key)) return false;
      if (mod && /^[ac]$/i.test(ev.key)) return false; // select all, copy (Find is the app's: it never gets here)
      return true;
    },
    handleTextInput: (view) => !!readKey.getState(view.state)?.on,
    handlePaste: (view) => !!readKey.getState(view.state)?.on,
    handleDrop: (view) => !!readKey.getState(view.state)?.on,
    // Cut from the right-click menu skips the keyboard lock; stop it before the browser deletes the text.
    // Dragging the selection out (Option-drag, the one press mouse.ts lets through) would take the hidden words along.
    handleDOMEvents: { cut: stopped, dragstart: stopped },
  },
});

export const isReading = (state: EditorState) => !!readKey.getState(state)?.on;

type ReadAnchor =
  | { kind: 'caret'; pos: number; idx: number; offset: number }
  | { kind: 'block'; idx: number; offset: number };

function captureReadAnchor(view: EditorView, sc: HTMLElement): ReadAnchor | null {
  const { state } = view, { doc, selection } = state;
  if (!doc.childCount) return null;
  const box = sc.getBoundingClientRect();
  if (!box.height) return null;

  // If the caret is visible on screen (and not in hidden Read text), keep that exact spot in place.
  const $head = selection.$head;
  if ($head.depth >= 1 && !hiddenReadSelection(state)) {
    try {
      const c = view.coordsAtPos(selection.head);
      if (c && c.bottom > box.top && c.top < box.bottom) {
        return {
          kind: 'caret',
          pos: selection.head,
          idx: $head.index(0),
          offset: Math.max(0, Math.min(box.height - 24, c.top - box.top)),
        };
      }
    } catch { /* ignore unlaid-out coords */ }
  }

  // Otherwise anchor to what's on screen: the first visible block starting inside the viewport,
  // or the visible block covering the top edge if a single tall block fills the viewport.
  const kids = topKids(view);
  if (kids.length < doc.childCount) return null;
  const visible = readKey.getState(state)?.visible;
  const count = visible?.length ?? doc.childCount;
  if (!count) return null;
  const block = (i: number) => (visible ? visible[i] : i);

  let lo = 0, hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blockRect(kids[block(mid)]).bottom <= box.top) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= count) {
    const idx = block(count - 1);
    return { kind: 'block', idx, offset: Math.max(0, blockRect(kids[idx]).top - box.top) };
  }
  let idx = block(lo);
  let r = blockRect(kids[idx]);
  // If that first block is partially clipped at the top edge, prefer the first block starting fully in view
  // so expanding a clipped paragraph from the previous card doesn't push the current card off screen.
  if (r.top < box.top) {
    for (let k = lo + 1; k < count; k++) {
      const nextIdx = block(k);
      const nextR = blockRect(kids[nextIdx]);
      if (nextR.top >= box.top) {
        if (nextR.top < box.bottom) { idx = nextIdx; r = nextR; }
        break;
      }
    }
  }
  return { kind: 'block', idx, offset: Math.max(0, r.top - box.top) };
}

export const toggleRead: Command = (state, dispatch, view) => {
  if (!dispatch) return true;
  const entering = !isReading(state);
  const tr = state.tr.setMeta(readKey, entering).setMeta('addToHistory', false);
  // "Jump to the top": the cursor goes to the start and the page scrolls there
  if (pref(P.readTop)) {
    tr.setSelection(Selection.atStart(state.doc)).scrollIntoView();
    dispatch(tr);
    return true;
  }

  const sc = view?.dom.closest('.f-scroll') as HTMLElement | null;
  const anchor = view && sc ? captureReadAnchor(view, sc) : null;

  // When exiting Read mode, immediately draw the window around the anchor block so we don't flash
  // placeholders or jump to a stale window. If the caret was off-screen and empty, move it to the
  // anchor block so the outline and subsequent keys stay in the same card.
  if (anchor && !entering) {
    const n = state.doc.childCount;
    tr.setMeta(windowKey, { from: Math.max(0, anchor.idx - 40), to: Math.min(n, anchor.idx + 40) });
    if (anchor.kind === 'block' && state.selection.empty) {
      const targetPos = startsOf(state.doc)[anchor.idx];
      const node = state.doc.child(anchor.idx);
      const sel = node.isTextblock
        ? Selection.near(state.doc.resolve(targetPos + 1))
        : Selection.findFrom(state.doc.resolve(targetPos), 1, true);
      if (sel) tr.setSelection(sel);
    }
  }

  dispatch(tr);

  if (anchor && view && sc && !view.isDestroyed) {
    let targetIdx = anchor.idx;
    let targetOffset = anchor.offset;
    // When entering Read mode, the anchored block may now be hidden; land on the nearest visible
    // block at or before it (typically the same card's cite/tag or last highlighted line).
    if (entering) {
      const nextRead = readKey.getState(view.state);
      if (nextRead?.visible) {
        const rank = visibleRank(nextRead.visible, targetIdx);
        if (nextRead.visible[rank] !== targetIdx) {
          const fallback = rank > 0 ? nextRead.visible[rank - 1] : nextRead.visible[0];
          if (fallback !== undefined) {
            targetIdx = fallback;
            targetOffset = 16;
          }
        }
      }
    }
    const useCaret = !entering && anchor.kind === 'caret';
    for (let i = 0; i < 4; i++) {
      const boxNow = sc.getBoundingClientRect();
      let topNow: number | null = null;
      if (useCaret) {
        try { topNow = view.coordsAtPos(anchor.pos).top; } catch { topNow = null; }
      }
      if (topNow === null) {
        const el = topKids(view)[targetIdx];
        if (el) topNow = blockRect(el).top;
      }
      if (topNow === null) break;
      const d = topNow - (boxNow.top + targetOffset);
      const beforeScroll = sc.scrollTop;
      if (Math.abs(d) >= 1) sc.scrollTop += d;
      drawNear(view);
      if (Math.abs(d) < 1 || (sc.scrollTop === beforeScroll && i > 0)) break;
    }
  }
  return true;
};

/**
 * Mod-Shift-D (and Space/Enter in read mode): drop a red "Marked h:mm" at the cursor, replacing any
 * other marker in the card; on an existing marker, remove it.
 */
export const toggleMarker: Command = (state, dispatch) => {
  const doc = state.doc;
  const $c = state.selection.$from;
  if ($c.depth < 1) return false;
  // markers in this card (or this paragraph when it's not in a card)
  const card = cardAt(doc, $c.pos);
  // a pocket, hat or block heading isn't a card: clearing "its" markers would take every card's under it
  if (!card && levelOf(doc.child($c.index(0))) > 0) return false;
  let from = $c.before(1), to = $c.after(1);
  if (card) {
    const s = startsOf(doc);
    from = s[card.head];
    to = card.end < doc.childCount ? s[card.end] : doc.content.size;
  }
  const markers: { from: number; to: number }[] = [];
  doc.nodesBetween(from, to, (n, pos) => {
    if (n.isText && isMarker(n.marks) && MARKER_TEXT.test(n.text!)) markers.push({ from: pos, to: pos + n.nodeSize });
    return true;
  });
  const onMarker = markers.some((m) => $c.pos >= m.from && $c.pos <= m.to);
  if (!dispatch) return true;
  const tr = state.tr.setMeta(READ_EDIT, true);
  for (const m of [...markers].sort((a, b) => b.from - a.from)) tr.delete(m.from, m.to);
  if (!onMarker) {
    const now = new Date();
    const text = pref(P.markerTime) ? ` Marked ${now.getHours() % 12 || 12}:${String(now.getMinutes()).padStart(2, '0')} ` : ' Marked ';
    const at = tr.mapping.map($c.pos);
    tr.insert(at, schema.text(text, [schema.marks.color.create({ color: pref(P.markerColor) })]));
    tr.setSelection(TextSelection.create(tr.doc, at + text.length)).setStoredMarks([]);
  }
  dispatch(tr.setMeta(READ_ALLOW_META, true).scrollIntoView());
  return true;
};
