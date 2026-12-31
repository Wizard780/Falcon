import { referencePlugin } from './card-tools/reference';
import { aiCitePlugin } from './ai-cite';
import { lineEditsPlugin } from './line-edits';
import { repeatPlugin } from './repeat';
import { baseKeymap } from 'prosemirror-commands';
import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { fixTables } from 'prosemirror-tables';
import { history } from 'prosemirror-history';
import { keymap } from 'prosemirror-keymap';
import { DOMParser as PMDOMParser, Fragment, Mark, Slice, type Node as PMNode } from 'prosemirror-model';
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from 'prosemirror-state';
import { Decoration, DecorationSet, EditorView, type NodeViewConstructor } from 'prosemirror-view';
import { pastedText, repairedText, toggleColorMark } from './commands';
import { activeColors, disarmPlainPaste, plainPasteArmed } from './host';
import { falconKeymap } from './keymap';
import { IS_MAC } from './keybinds';
import { navPlugins } from './nav-keys';
import { wordSelection } from './mouse';
import { footnoteText, levelOf, schema } from './schema';
import { P, PREFS_META, onPrefs, pref } from './prefs';
import { cleanPastedHTML } from './paste';
import { liveHooks } from './live-hooks';
import { clipboardSerializer, clipboardText } from './clipboard-styles';
import { findPlugin } from './find';
import { multiSelectionPlugin } from './multi';
import { isReading, moveReadCaret, readPlugin } from './read';
import { readSlice } from './save-modes';
import { docToolPlugins } from './doc-tools';
import { tablePlugins } from './tables';
import { imagePlugin } from './images';
import { footnotePlugin } from './footnotes';
import { NEAR, WINDOW_META, drawnBlocks, liveBlocks, startsOf, tableView, topSet, windowKey, windowPlugin } from './window';
import { smartQuotesPlugin } from './quotes';
import { cardLinksPlugin } from './card-links';
import { quickCardsPlugin } from './quick-cards/ghost';

/** Paintbrush: while armed, every mouse selection gets the active color, or loses it if it's already all that color. */
export const brushKey = new PluginKey<{ kind: 'highlight' | 'shading' | null }>('brush');
const brush = new Plugin<{ kind: 'highlight' | 'shading' | null }>({
  key: brushKey,
  state: {
    init: () => ({ kind: null }),
    apply: (tr, v) => (tr.getMeta(brushKey) !== undefined ? { kind: tr.getMeta(brushKey) } : v),
  },
  props: {
    attributes: (state): Record<string, string> => {
      const k = brushKey.getState(state)?.kind;
      return k ? { class: `f-brush f-brush-${k}` } : {};
    },
    handleDOMEvents: {
      mouseup: (view, ev) => {
        const kind = brushKey.getState(view.state)?.kind;
        if (!kind || isReading(view.state)) return false;
        const docAtDown = view.state.doc;
        // let the selection settle, then paint it
        setTimeout(() => {
          if (view.isDestroyed || view.state.doc !== docAtDown || isReading(view.state)) return;
          const { to, empty } = view.state.selection;
          if (empty) return;
          const strip = (ev as MouseEvent).altKey || (IS_MAC && (ev as MouseEvent).ctrlKey);
          const color = strip ? null : activeColors[kind];
          toggleColorMark(schema.marks[kind], color)(view.state, view.dispatch);
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, to)));
        }, 0);
        return false;
      },
    },
    handleKeyDown: (view, ev) => {
      if (ev.key === 'Escape' && brushKey.getState(view.state)?.kind) {
        view.dispatch(view.state.tr.setMeta(brushKey, null));
        return true;
      }
      return false;
    },
  },
});

/**
 * Two paragraph classes driven by the selection:
 * - f-live on the paragraphs holding the cursor, the ones either side and the doc's first and last,
 *   which are always built and laid out: window.ts leaves an off-screen paragraph an empty placeholder,
 *   and the browser's own caret moves (arrows, Mod-Up/Down to the doc's ends) skip those, so they would
 *   land paragraphs or a whole screen away;
 * - f-cur-card on the card (tag/analytic and its body) that holds the cursor, for the left bar.
 */
type SelClassState = { decos: DecorationSet };

function buildSelectionClasses(state: EditorState): SelClassState {
  const { doc, selection: sel } = state;
  const nKids = doc.childCount;
  if (!nKids) return { decos: DecorationSet.empty };
  const decos: Decoration[] = [];
  const starts = startsOf(doc);
  for (const i of liveBlocks(doc, sel)) {
    const pos = starts[i];
    decos.push(Decoration.node(pos, pos + doc.child(i).nodeSize, { class: 'f-live' }, NEAR));
  }
  // A single card can span thousands of hidden paragraphs. Only draw its bar
  // where the editor actually draws text, just like Find and numbering.
  const $h = sel.$head;
  if ($h.depth >= 1) {
    let head = $h.index(0);
    while (head >= 0 && !levelOf(doc.child(head))) head--;
    if (head >= 0 && levelOf(doc.child(head)) === 4) {
      let end = head + 1;
      while (end < nKids && !levelOf(doc.child(end))) end++;
      for (const i of drawnBlocks(state)) {
        if (i < head || i >= end) continue;
        decos.push(Decoration.node(starts[i], starts[i] + doc.child(i).nodeSize, { class: 'f-cur-card' }));
      }
    }
  }
  return { decos: topSet(decos) };
}

const selectionClassesKey = new PluginKey<SelClassState>('selectionClasses');
const selectionClasses = new Plugin<SelClassState>({
  key: selectionClassesKey,
  state: {
    init: (_, state) => buildSelectionClasses(state),
    apply(tr, prev, oldState, state) {
      if (!tr.docChanged && windowKey.getState(state) === windowKey.getState(oldState)) {
        if (!tr.selectionSet) return prev;
        const $a = state.selection.$anchor, $h = state.selection.$head;
        const $oa = oldState.selection.$anchor, $oh = oldState.selection.$head;
        if (($a.depth >= 1 ? $a.index(0) : -1) === ($oa.depth >= 1 ? $oa.index(0) : -1)
          && ($h.depth >= 1 ? $h.index(0) : -1) === ($oh.depth >= 1 ? $oh.index(0) : -1)) {
          return prev;
        }
      }
      return buildSelectionClasses(state);
    },
  },
  props: {
    handleKeyDown: moveReadCaret,
    decorations: (state) => selectionClassesKey.getState(state)?.decos ?? DecorationSet.empty,
  },
});

/**
 * A paste that's one line of text, as an open slice that drops into the line it lands on. `ends` is
 * set when it came with its line break (a triple click copies the empty start of the next line, the
 * web and plain text often end in one). Null for more than one line, or a table.
 */
function oneLine(slice: Slice): { line: Slice; ends: boolean } | null {
  const kids: PMNode[] = [];
  slice.content.forEach((n) => kids.push(n));
  let ends = false;
  while (kids.length > 1 && kids[kids.length - 1].isTextblock && !kids[kids.length - 1].content.size) { kids.pop(); ends = true; }
  if (kids.length !== 1 || !kids[0].isTextblock || !kids[0].content.size) return null;
  return { line: new Slice(Fragment.from(kids[0]), 1, 1), ends };
}

/** Does a paste here replace all of a line (or land on an empty one)? */
function fillsLine({ $from, $to }: EditorState['selection']) {
  return $from.sameParent($to) && $from.parentOffset === 0 && $to.parentOffset === $to.parent.content.size;
}

/** Mod-V after a refused F2 pastes plain; Word/web HTML is cleaned of source styling. Copies carry inline styles for Gmail, Docs and Word. */
const pastePlugin = new Plugin({
  props: {
    clipboardSerializer,
    clipboardTextSerializer: (slice) => clipboardText(slice.content, '\n\n'),
    // in Read mode a copy is the words on the page, formatted as ever, and none of the hidden ones
    handleDOMEvents: {
      copy: (view, ev) => {
        if (view.state.selection.empty || !isReading(view.state)) return false;
        ev.preventDefault();
        const slice = readSlice(view.state);
        if (!slice.size) return true; // nothing selected is showing: the clipboard keeps what it had
        const { dom, text } = view.serializeForClipboard(slice);
        ev.clipboardData?.setData('text/html', dom.innerHTML);
        ev.clipboardData?.setData('text/plain', text);
        return true;
      },
    },
    transformPastedHTML: (html) => cleanPastedHTML(html),
    transformPastedText: (text) => repairedText(text), // plain text (a PDF's): its line hyphens, ligatures, headers and page numbers
    // one line pasted into a line with words goes right in it, like typing (a few words of a tag too: they
    // take the line's style). A whole copied line pasted at a line's start still goes in as its own line
    // above, and on an empty line a pasted tag or heading keeps its style
    transformPasted: (slice, view) => {
      const sel = view.state.selection, one = fillsLine(sel) ? null : oneLine(slice);
      if (one && !(one.ends && sel.$from.parentOffset === 0)) return one.line;
      const first = slice.content.firstChild;
      if (slice.openStart > 0 && first?.isTextblock && first.attrs.style !== 'normal') return new Slice(slice.content, 0, slice.openEnd);
      return slice;
    },
    handlePaste: (view, ev) => {
      if (!plainPasteArmed) return false;
      disarmPlainPaste();
      const text = ev.clipboardData?.getData('text/plain');
      if (!text) return false;
      view.dispatch(view.state.tr.insertText(pastedText(text)));
      return true;
    },
  },
});

/** A setting changed: an empty transaction tells the plugins that draw from settings (read mode) to redraw. */
const prefsWatch = new Plugin({
  view: (view) => ({ destroy: onPrefs(() => view.dispatch(view.state.tr.setMeta(PREFS_META, true).setMeta('addToHistory', false))) }),
});

export function emptyDoc(): PMNode {
  return schema.node('doc', null, [schema.node('paragraph')]);
}

export function createState(doc: PMNode = emptyDoc()) {
  const state = EditorState.create({
    doc,
    plugins: [
      repeatPlugin, // only watches typing and pastes for Redo's repeat, so it can go ahead of everything
      readPlugin, // first, so its keyboard lock runs before the formatting keys
      quickCardsPlugin, // a live shortcut's Tab, Enter, arrows and Esc, ahead of the keymap and tables (they're Indent, New line...)
      aiCitePlugin,
      multiSelectionPlugin,
      ...navPlugins, // card numbers, dragging cards on the page
      ...tablePlugins, // before the keymap (Tab moves between cells) and mouse selection (column edges, cell drags)
      falconKeymap(),
      keymap(baseKeymap),
      lineEditsPlugin, // ahead of smart quotes: typing over whole lines has to replace the right stretch
      smartQuotesPlugin,
      history({ newGroupDelay: 500 }),
      dropCursor({ color: '#3b82f6', width: 2 }),
      brush,
      pastePlugin,
      ...docToolPlugins, // before wordSelection: Cmd/Ctrl-click on a link opens it
      referencePlugin,
      cardLinksPlugin, // before wordSelection too: a click on a card's name goes to the card
      imagePlugin,
      footnotePlugin,
      wordSelection(),
      gapCursor(),
      windowPlugin,
      selectionClasses,
      findPlugin,
      prefsWatch,
    ],
  });
  // tables from other programs can have short rows or overlapping spans: square them up once, on open
  let hasTable = false;
  for (let i = 0; i < doc.childCount; i++) {
    if (doc.child(i).type.name === 'table') { hasTable = true; break; }
  }
  const fix = hasTable ? fixTables(state) : null;
  return fix ? state.apply(fix.setMeta('addToHistory', false)) : state;
}

export function docFromHTML(html: string): PMNode {
  // an inert document: nothing in the HTML runs or loads
  const body = new DOMParser().parseFromString(html, 'text/html').body;
  return PMDOMParser.fromSchema(schema).parse(body);
}

/** An editor in `mount`, on a new state for `doc`, or on `state` as it is (a split pane keeps its undo history). */
/** Put another document in `view`. The DOM selection is let go of first: once its paragraph is gone it sits in the page
 *  itself, at a child index, and the browser then counts the children before every one removed after it, 15k old
 *  paragraphs after the new ones (~350 ms swapping out a 15k-paragraph file). ProseMirror sets it again from `state`.
 *  `mayRedraw` false when the page will be scrolled to a bare pixel offset: a redraw estimates the far paragraphs'
 *  heights again, and the same offset can then be other text. */
export function swapState(view: EditorView, state: EditorState, mayRedraw = true) {
  const sel = view.dom.ownerDocument.getSelection();
  if (sel?.rangeCount && view.dom.contains(sel.anchorNode)) sel.removeAllRanges();
  // updateState would leave the outgoing doc in the view's props, held after its tab closes
  const table = view.props.nodeViews?.table;
  view.setProps(mayRedraw && drawsAfresh(view, state) ? { state, nodeViews: { ...view.props.nodeViews, table: table === tableView ? tableViewAgain : tableView } } : { state });
}

/** Whether a tab swap should draw the incoming doc from scratch rather than compare it with the outgoing one's views.
 *  ProseMirror's compare tries only the next old view for each new paragraph, and a drawn paragraph view refuses any
 *  far one: with the two tabs drawn at different places (one scrolled down), each of 16k paragraphs got a placeholder
 *  inserted in front of the blocking view, every insert shifting the rest of a 16k-long list (~0.5 s, growing with the
 *  square of the file). Drawn from scratch it's an append. A new table node view function is ProseMirror's own cue to
 *  draw afresh (changed nodeViews: it destroys the old views and builds the doc again). Drawn at the same place (both at
 *  the top), the compare is cheap and stays; so do two states of one doc sharing paragraphs (an end paragraph kept: the
 *  compare keeps their elements) and anything unexpected (no drawn range, a view without our table view). */
function drawsAfresh(view: EditorView, state: EditorState): boolean {
  const a = windowKey.getState(view.state), b = windowKey.getState(state), table = view.props.nodeViews?.table;
  const old = view.state.doc, doc = state.doc;
  if (!a || !b || (a.from === b.from && a.to === b.to) || (table !== tableView && table !== tableViewAgain)) return false;
  return doc.firstChild !== old.firstChild && doc.lastChild !== old.lastChild && !doc.eq(old);
}
/** The table node view under another identity, swapped in turn with tableView itself (only the identity matters, above). */
const tableViewAgain: NodeViewConstructor = (...args) => tableView(...args);

/** A linked reference's positions are the doc node's `references` attribute, so an edit above a link changes the top
 *  node's attributes, and ProseMirror then draws every paragraph again (over a second per key in a 16k-paragraph file).
 *  Nothing drawn uses them: give the drawn doc the new attributes first, and ProseMirror compares the paragraphs as for
 *  any other edit. Any other difference, or a view not shaped as expected (its docView is private), draws again as before.
 *  So does a whole new doc (a restore, another file: neither end paragraph kept), which draws faster from scratch. */
export function keepDrawnDoc(view: EditorView, doc: PMNode) {
  const drawn = (view as unknown as { docView?: { node?: PMNode } }).docView, old = drawn?.node;
  if (!old || old.attrs === doc.attrs || old.type !== doc.type || old.attrs.references === doc.attrs.references) return;
  if (!Mark.sameSet(old.marks, doc.marks) || (old.firstChild !== doc.firstChild && old.lastChild !== doc.lastChild)) return;
  for (const k in doc.attrs) if (k !== 'references' && doc.attrs[k] !== old.attrs[k]) return;
  drawn.node = doc.type.create(doc.attrs, old.content, old.marks);
}

/** Whether an edit reaches across many top-level paragraphs, from the first that differs to the last. */
function changesMany(a: PMNode, b: PMNode): boolean {
  if (a === b) return false;
  let from = 0, endA = a.childCount, endB = b.childCount;
  while (from < endA && from < endB && a.child(from) === b.child(from)) from++;
  while (endA > from && endB > from && a.child(endA - 1) === b.child(endB - 1)) { endA--; endB--; }
  return Math.max(endA, endB) - from > 50;
}

export function createView(mount: HTMLElement, onChange: (view: EditorView) => void, doc?: PMNode | EditorState, onTransaction?: (tr: Transaction, view: EditorView) => void) {
  const view: EditorView = new EditorView(mount, {
    state: doc instanceof EditorState ? doc : createState(doc),
    nodeViews: { table: tableView },
    dispatchTransaction(tr) {
      // a live doc's remote change arrives as a replace of the whole doc: the hook narrows it to what changed
      const applied = liveHooks.narrow ? liveHooks.narrow(view.state, tr) : tr;
      // applyTransaction also hands back what plugins appended (Cut's empty-line cleanup, table fixes...), which the version history journals too
      const { state: next, transactions } = view.state.applyTransaction(applied);
      // The browser moves its selection past every paragraph a redraw takes out, walking the page each time: undoing a big
      // Replace All, or making a whole file tags, spent a second or more there. ProseMirror puts the selection back once it has redrawn.
      if (view.hasFocus() && changesMany(view.state.doc, next.doc)) getSelection()?.removeAllRanges();
      view.updateState(next);
      // the drawn range moved on a scroll: nothing the app shows changed
      if (!tr.getMeta(WINDOW_META)) {
        if (onTransaction) for (const t of transactions) onTransaction(t, view);
        onChange(view);
      }
    },
    // read again on every update, so the Check spelling setting applies at once; read mode is never
    // checked (no underlines while reading, and no guesses to click that would edit the locked doc)
    attributes: (state) => ({ spellcheck: pref(P.spellcheck) && !isReading(state) ? 'true' : 'false', class: 'f-page-text' }),
    // Read the page's selection before any key runs. The editor learns about a new selection from
    // the selectionchange event, and a busy page handles a key press before that event, so a format
    // key right after selecting (Shift-arrows, a drag) would format the old selection. ProseMirror's
    // own keydown flush only covers pending DOM edits, not a pending selection change.
    handleKeyDown(v) {
      (v as unknown as { domObserver: { flush(): void } }).domObserver.flush();
      return false;
    },
  });
  // every state change goes through one of these: dispatch, a live session's state, a tab switch (setProps)
  const { updateState, update } = view;
  view.updateState = (state) => { keepDrawnDoc(view, state.doc); updateState.call(view, state); };
  view.update = (props) => { keepDrawnDoc(view, props.state.doc); update.call(view, props); };
  const w = window as unknown as Record<string, unknown>;
  w.__falconView = view;
  w.__falconMarkMap = () => markMap((w.__falconView as EditorView).state.doc); // the focused editor, once files are joined
  return view;
}

/**
 * Normalized text+marks listing, the same shape the probe builds for CardMirror. Pictures show as
 * [image WxH], footnotes as [^note text], and a table as one `table` line with a line per cell paragraph
 * (`cell r0c1 2x1 normal: ...`, span shown only when it isn't 1x1).
 */
export function markMap(doc: PMNode): string {
  const out: string[] = [];
  const para = (p: PMNode, prefix = '') => {
    const runs: [string, string][] = [];
    p.forEach((n) => {
      const text = n.isText ? n.text!
        : n.type.name === 'image' ? `[image ${n.attrs.width ?? '?'}x${n.attrs.height ?? '?'}${n.attrs.crop ? ` crop ${['l', 't', 'r', 'b'].map((k) => Math.round(n.attrs.crop[k] * 1000)).join(',')}` : ''}]`
        : n.type.name === 'footnote' ? `[^${footnoteText(n.attrs.content)}]` : '';
      const mk = n.marks
        .map((m) => (m.type.name === 'highlight' ? `highlight:${m.attrs.color}` : m.type.name === 'size' ? `size:${m.attrs.pt}pt` : m.type.name))
        .sort()
        .join('+');
      const last = runs[runs.length - 1];
      if (last && last[1] === mk) last[0] += text;
      else runs.push([text, mk]);
    });
    out.push(`${prefix}${p.attrs.style}: ` + runs.map(([t, m]) => (m ? `[${t}]{${m}}` : t)).join(''));
  };
  doc.forEach((node) => {
    if (node.isTextblock) return para(node);
    out.push(`table ${node.childCount} rows${node.attrs.borders ? '' : ' no borders'}`);
    node.forEach((row, _o, r) => row.forEach((cell, _p, c) => {
      const { colspan, rowspan, background } = cell.attrs;
      const tag = `cell r${r}c${c}${colspan > 1 || rowspan > 1 ? ` ${colspan}x${rowspan}` : ''}${background ? ` bg${background}` : ''}${cell.type.name === 'table_header' ? ' head' : ''} `;
      cell.forEach((p) => para(p, tag));
    }));
  });
  return out.join('\n');
}
