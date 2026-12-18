import type { Node as PMNode, ResolvedPos } from 'prosemirror-model';
import { Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { DocAttrStep, ReplaceStep } from 'prosemirror-transform';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { LEVEL, levelOf, schema, type ParaStyle } from './schema';
import { cardAt } from './commands';
import { P, PREFS_META, pref } from './prefs';
import { keyOf, pressed } from './keybinds';
import { drawnBlocks, startsOf, topSet, type BlockHighlights } from './window';

/**
 * Read mode: only what gets read aloud stays visible (headings, tags, analytics, cites, highlighted
 * text, and red reading markers), and the keyboard is locked so nothing can be edited by accident.
 */
type ReadState = { on: false; visible?: undefined }
  | { on: true; nodes: Decoration[]; runs: (boolean[] | undefined)[]; visible?: number[] };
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

/** Hidden and flowing paragraphs affect the whole page's layout, even off screen. */
function hideUnread(doc: PMNode): ReadState {
  const visible: number[] = [];
  const nodes: Decoration[] = [], runs: (boolean[] | undefined)[] = [];
  const view = readView(doc);
  doc.forEach((para, pos, idx) => {
    const { heading, shown, flow } = view[idx];
    if (!heading && !shown.some(Boolean)) { nodes.push(Decoration.node(pos, pos + para.nodeSize, { class: 'f-read-hidden' })); return; }
    visible.push(idx);
    if (heading) return;
    if (flow) nodes.push(Decoration.node(pos, pos + para.nodeSize, { class: 'f-read-flow' }));
    runs[idx] = shown;
  });
  return { on: true, nodes, runs, visible: visible.length === doc.childCount ? undefined : visible };
}

function hiddenText(read: ReadState | undefined, pos: ResolvedPos) {
  return !!read?.visible && pos.depth === 1 && !read.runs[pos.index(0)] && !levelOf(pos.parent);
}

/** The selection's moving end is in a paragraph that disappears in Read mode. */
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

/** Called after the keymaps so bound commands like Next Heading keep their own
 *  behavior. Native arrows can walk thousands of display:none paragraphs, then
 *  leave the caret stuck. Cross those gaps using the same list as the viewport. */
export function moveReadCaret(view: EditorView, ev: KeyboardEvent) {
  const { state } = view, read = readKey.getState(state);
  if (!read?.visible || !/^(Arrow|Home|End|Page)/.test(ev.key)) return false;
  const { selection: sel, doc } = state;
  if (!(sel instanceof TextSelection) || sel.$head.depth !== 1) return false;
  const i = sel.$head.index(0), rank = visibleRank(read.visible, i);
  const hidden = read.visible[rank] !== i;
  const plain = !ev.metaKey && !ev.ctrlKey && !ev.altKey && ev.key.startsWith('Arrow');
  const forward = /Right$|Down$|^End$/.test(ev.key);
  const next = read.visible[forward ? (hidden ? rank : rank + 1) : rank - 1];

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
  const boundary = startsOf(doc)[next] + (forward ? 0 : node.nodeSize);
  const target = node.isTextblock ? doc.resolve(edge(next, forward))
    : Selection.findFrom(doc.resolve(boundary), forward ? 1 : -1, true)?.$head; // first or last table cell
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
    if (!shown) continue;
    const para = state.doc.child(idx), pos = starts[idx];
    const inline: Decoration[] = [];
    const lastShown = shown.lastIndexOf(true);
    para.forEach((n, off, i) => {
      const gap = i > 0 && shown[i - 1] && i < lastShown;
      const cls = shown[i] ? 'f-read-shown' : gap ? 'f-read-hidden f-read-gap' : 'f-read-hidden';
      inline.push(Decoration.inline(off, off + n.nodeSize, { class: cls }));
    });
    blocks.push({ pos, node: para, inline });
  }
  const nodes = read.nodes.slice();
  // Blink walks the hidden text on every scroll if either selection endpoint
  // is display:none. Clip just those paragraphs, never links or embedded controls.
  if (read.visible && state.selection instanceof TextSelection) {
    const { $head, $anchor } = state.selection;
    for (const p of $head.sameParent($anchor) ? [$head] : [$head, $anchor]) {
      if (hiddenText(read, p) && p.parent.content.content.every(n => n.isText && !schema.marks.link.isInSet(n.marks))) {
        nodes.push(Decoration.node(p.before(), p.after(), { class: 'f-read-caret', 'aria-hidden': 'true' }));
      }
    }
  }
  return topSet(nodes, blocks);
}

/** On-demand `:has()` rule for read mode only: keeping it out of static CSS avoids Blink's
 *  AffectedBySubjectHas invalidation on every styled run during normal editing and scrolling. */
const READ_HAS_CSS = '.f-read :is(p.f-normal, p.f-undertag):not(.f-read-caret) :is(.f-emphasis, .f-underline, .f-highlight, .f-shading, .f-cite, .f-size, strong, em):not(:has(.f-read-shown, .f-read-gap)) { display: none; }';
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
      if (ev.key === ' ' || ev.key === 'Enter') { toggleMarker(view.state, view.dispatch); return true; }
      if (pressed(ev, keyOf('read')) || pressed(ev, keyOf('marker'))) return false; // read mode and marker, at the keys Settings has: handled by the keymap
      if (pressed(ev, keyOf('cardUp')) || pressed(ev, keyOf('cardDown'))) return true; // Move card is an arrow key, but it edits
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
