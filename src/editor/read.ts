import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { LEVEL, levelOf, schema, type ParaStyle } from './schema';
import { cardAround } from './commands';
import { P, PREFS_META, pref } from './prefs';
import { keyOf, pressed } from './keybinds';
import { childOffsets, windowKey, windowRange } from './window';

/**
 * Read mode: only what gets read aloud stays visible (headings, tags, analytics, cites, highlighted
 * text, and red reading markers), and the keyboard is locked so nothing can be edited by accident.
 */
type ReadState = {
  on: boolean;
  decos: DecorationSet;
  nodeDecos?: DecorationSet;
  winFrom?: number;
  winTo?: number;
  extraIdx?: number;
};
export const readKey = new PluginKey<ReadState>('read');
export const READ_ALLOW_META = 'falcon-read-allow';

const LARGE_DOC = 250;
const WIN_PAD = 64;

// markers are red unless Settings picks another color; red ones still count after a change
export const isMarker = (marks: readonly { type: { name: string }; attrs: Record<string, unknown> }[]) =>
  marks.some((m) => {
    if (m.type.name !== 'color') return false;
    const c = String(m.attrs.color).toUpperCase();
    return c === '#FF0000' || c === pref(P.markerColor).toUpperCase();
  });
const MARKER_TEXT = /^ ?Marked( \d{1,2}:\d{2})? ?$/;

/** What read mode shows of one paragraph: a flag per child node, and whether it runs into the shown paragraph above. */
export type ReadPara = { heading: boolean; shown: boolean[]; flow: boolean };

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
  let inCard = false, cardHasShown = false;
  doc.forEach((para) => {
    // a table shows whole, like a heading, and doesn't change which card the text after it belongs to
    if (!para.isTextblock) { out.push({ heading: true, shown: [], flow: false }); return; }
    const level = levelOf(para);
    if (level > 0) { inCard = level === 4; cardHasShown = false; out.push({ heading: true, shown: [], flow: false }); return; }
    const shown: boolean[] = [];
    const under = para.attrs.style === 'undertag';
    // the card's cite line, shown whole: the first shown paragraph, when it has cite-marked text
    const cite = wholeCite && !cardHasShown && !under && para.content.content.some((n) => n.marks.some((m) => m.type.name === 'cite'));
    para.forEach((n) => shown.push(n.isText && inCard && (under ? undertags : cite || isRead(n))));
    const any = shown.some(Boolean);
    out.push({ heading: false, shown, flow: any && cardHasShown && !keepParas });
    if (any && !under) cardHasShown = true;
  });
  readViewCache.set(doc, { key, view: out });
  return out;
}

/**
 * Every text run gets a class: f-read-shown, or f-read-hidden (plus f-read-gap when it sits between two
 * shown runs, so the reader sees one space instead of glued words); flowing paragraphs get f-read-flow.
 */
function hideUnread(doc: PMNode): DecorationSet {
  const decos: Decoration[] = [];
  const view = readView(doc);
  doc.forEach((para, pos, idx) => {
    const { heading, shown, flow } = view[idx];
    if (heading) return;
    if (!shown.some(Boolean)) { decos.push(Decoration.node(pos, pos + para.nodeSize, { class: 'f-read-hidden' })); return; }
    if (flow) decos.push(Decoration.node(pos, pos + para.nodeSize, { class: 'f-read-flow' }));
    const lastShown = shown.lastIndexOf(true);
    para.forEach((n, off, i) => {
      const from = pos + 1 + off, to = from + n.nodeSize;
      if (shown[i]) decos.push(Decoration.inline(from, to, { class: 'f-read-shown' }));
      else decos.push(Decoration.inline(from, to, { class: i > 0 && shown[i - 1] && i < lastShown ? 'f-read-hidden f-read-gap' : 'f-read-hidden' }));
    });
  });
  return DecorationSet.create(doc, decos);
}

function buildWindowDecos(doc: PMNode, view: ReadPara[], from: number, to: number, extraIdx: number): DecorationSet {
  const offsets = childOffsets(doc);
  const decos: Decoration[] = [];
  const addPara = (idx: number) => {
    const { heading, shown, flow } = view[idx];
    if (heading) return;
    const pos = offsets[idx];
    const end = offsets[idx + 1];
    if (!shown.some(Boolean)) {
      decos.push(Decoration.node(pos, end, { class: 'f-read-hidden' }));
      return;
    }
    if (flow) decos.push(Decoration.node(pos, end, { class: 'f-read-flow' }));
    const para = doc.child(idx);
    const lastShown = shown.lastIndexOf(true);
    para.forEach((n, off, i) => {
      const a = pos + 1 + off, b = a + n.nodeSize;
      if (shown[i]) decos.push(Decoration.inline(a, b, { class: 'f-read-shown' }));
      else decos.push(Decoration.inline(a, b, { class: i > 0 && shown[i - 1] && i < lastShown ? 'f-read-hidden f-read-gap' : 'f-read-hidden' }));
    });
  };
  for (let idx = from; idx < to; idx++) addPara(idx);
  if (extraIdx >= 0 && extraIdx < doc.childCount && (extraIdx < from || extraIdx >= to)) addPara(extraIdx);
  return DecorationSet.create(doc, decos);
}

function activeWindow(tr: Transaction, oldState: EditorState): { winFrom: number; winTo: number; extraIdx: number } {
  const doc = tr.doc;
  const n = doc.childCount;
  // readPlugin runs before windowPlugin in createState, so read the incoming window meta directly when present
  const w = tr.getMeta(windowKey) as { from: number; to: number } | undefined;
  const base = w ?? windowRange(oldState);
  const winFrom = Math.max(0, Math.min(base.from, n) - WIN_PAD);
  const winTo = Math.min(n, Math.max(0, Math.min(base.to, n)) + WIN_PAD);
  const selIdx = Math.min(tr.selection.$head.index(0), n - 1);
  const extraIdx = selIdx < winFrom || selIdx >= winTo ? selIdx : -1;
  return { winFrom, winTo, extraIdx };
}

export const readPlugin = new Plugin<ReadState>({
  key: readKey,
  filterTransaction(tr, state) {
    if (isReading(state) && tr.docChanged && !tr.getMeta(READ_ALLOW_META)) return false;
    return true;
  },
  state: {
    init: () => ({ on: false, decos: DecorationSet.empty }),
    apply(tr, prev, oldState) {
      const meta = tr.getMeta(readKey) as boolean | undefined;
      const on = meta ?? prev.on;
      if (!on) return prev.on ? { on: false, decos: DecorationSet.empty } : prev;
      const doc = tr.doc;
      if (meta !== undefined || tr.docChanged || tr.getMeta(PREFS_META)) {
        if (doc.childCount <= LARGE_DOC) return { on: true, decos: hideUnread(doc) };
        const view = readView(doc);
        const { winFrom, winTo, extraIdx } = activeWindow(tr, oldState);
        return { on: true, decos: buildWindowDecos(doc, view, winFrom, winTo, extraIdx), winFrom, winTo, extraIdx };
      }
      if (doc.childCount > LARGE_DOC && (tr.getMeta(windowKey) || tr.selectionSet)) {
        const { winFrom, winTo, extraIdx } = activeWindow(tr, oldState);
        if (winFrom === prev.winFrom && winTo === prev.winTo && extraIdx === prev.extraIdx) return prev;
        return { on: true, decos: buildWindowDecos(doc, readView(doc), winFrom, winTo, extraIdx), winFrom, winTo, extraIdx };
      }
      return prev;
    },
  },
  props: {
    decorations: (state) => readKey.getState(state)?.decos,
    attributes: (state): Record<string, string> => (readKey.getState(state)?.on ? { class: 'f-read' } : {}),
    // the keyboard is locked: reading, moving, copying and finding still work; typing does nothing
    handleKeyDown(view, ev) {
      if (!readKey.getState(view.state)?.on) return false;
      const mod = ev.metaKey || ev.ctrlKey;
      if (ev.key === ' ' || ev.key === 'Enter') { toggleMarker(view.state, view.dispatch); return true; }
      if (pressed(ev, keyOf('read')) || pressed(ev, keyOf('marker'))) return false; // read mode and marker, at the keys Settings has: handled by the keymap
      if (/^(Arrow|Page|Home|End|Escape|Shift|Control|Alt|Meta)/.test(ev.key)) return false;
      if (mod && /^[ac]$/i.test(ev.key)) return false; // select all, copy (Find is the app's: it never gets here)
      return true;
    },
    handleTextInput: (view) => !!readKey.getState(view.state)?.on,
    handlePaste: (view) => !!readKey.getState(view.state)?.on,
    handleDrop: (view) => !!readKey.getState(view.state)?.on,
    // Cut from the right-click menu skips the keyboard lock; stop it before the browser deletes the text
    handleDOMEvents: { cut: (view, ev) => { if (!readKey.getState(view.state)?.on) return false; ev.preventDefault(); return true; } },
  },
});

export const isReading = (state: EditorState) => !!readKey.getState(state)?.on;

export const toggleRead: Command = (state, dispatch) => {
  if (!dispatch) return true;
  const tr = state.tr.setMeta(readKey, !isReading(state)).setMeta('addToHistory', false);
  // "Jump to the top": the cursor goes to the start and the page scrolls there
  if (pref(P.readTop)) tr.setSelection(Selection.atStart(state.doc)).scrollIntoView();
  dispatch(tr);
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
  const card = cardAround(doc, $c.pos);
  let from = $c.before(1), to = $c.after(1);
  if (card) {
    const offsets = childOffsets(doc);
    from = offsets[card.head];
    to = offsets[card.end];
  }
  const markers: { from: number; to: number }[] = [];
  doc.nodesBetween(from, to, (n, pos) => {
    if (n.isText && isMarker(n.marks) && MARKER_TEXT.test(n.text!)) markers.push({ from: pos, to: pos + n.nodeSize });
    return true;
  });
  const onMarker = markers.some((m) => $c.pos >= m.from && $c.pos <= m.to);
  if (!dispatch) return true;
  const tr = state.tr;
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
