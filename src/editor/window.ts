import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { AddMarkStep, RemoveMarkStep, ReplaceStep } from 'prosemirror-transform';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';

/**
 * The paragraphs near the screen, drawn; the rest skipped (styles.css: `content-visibility: hidden`
 * unless `.f-near`). The browser's own `content-visibility: auto` does the same, but it watches every
 * paragraph with an intersection observer and re-checks all of them after each layout: ~18 ms a key
 * and a scroll frame on a 15k-paragraph file. Here one scroll handler picks the range.
 *
 * The range is top-level child indices [from, to), snapped to STEP so small scrolls don't redraw.
 * Skipped paragraphs keep the height they last drew at (contain-intrinsic-size: auto).
 */
type Win = { from: number; to: number; decos: DecorationSet };
export const windowKey = new PluginKey<Win>('window');
const FIRST = 80; // drawn before the first measure: the top of a just-opened file
const STEP = 48;
const MARGIN = 1.5; // screens drawn above and below the visible one
const GUARD = 16; // minimum buffer paragraphs before triggering a window shift

const offsetCache = new WeakMap<PMNode, Int32Array>();

/** Cached starting document positions for every top-level child (`offsets[n] === doc.content.size`). */
export function childOffsets(doc: PMNode): Int32Array {
  let offsets = offsetCache.get(doc);
  if (offsets) return offsets;
  const n = doc.childCount;
  offsets = new Int32Array(n + 1);
  let pos = 0;
  for (let i = 0; i < n; i++) {
    offsets[i] = pos;
    pos += doc.child(i).nodeSize;
  }
  offsets[n] = pos;
  offsetCache.set(doc, offsets);
  return offsets;
}

/** The visible top-level child index range [from, to) and its document positions [fromPos, toPos]. */
export function windowRange(state: EditorState): { from: number; to: number; fromPos: number; toPos: number } {
  const doc = state.doc;
  const n = doc.childCount;
  const cur = windowKey.getState(state);
  const from = cur ? Math.max(0, Math.min(cur.from, n)) : 0;
  const to = cur ? Math.max(from, Math.min(cur.to, n)) : n;
  const offsets = childOffsets(doc);
  return { from, to, fromPos: offsets[from], toPos: offsets[to] };
}

function decorate(doc: PMNode, from: number, to: number): DecorationSet {
  const n = doc.childCount;
  const start = Math.max(0, Math.min(from, n));
  const end = Math.max(start, Math.min(to, n));
  const offsets = childOffsets(doc);
  const decos: Decoration[] = [];
  for (let i = start; i < end; i++) {
    decos.push(Decoration.node(offsets[i], offsets[i + 1], { class: 'f-near' }));
  }
  return DecorationSet.create(doc, decos);
}

/** The top-level child range near the screen, or null when current window still covers the viewport comfortably. */
function nearRange(view: EditorView, sc: HTMLElement, cur: Win): { from: number; to: number } | null {
  const doc = view.state.doc, n = doc.childCount;
  const kids = view.dom.children;
  // the footnote list is a widget after the last paragraph; anything else extra and we can't index by DOM
  if (kids.length < n) return null;
  const box = sc.getBoundingClientRect();
  if (!box.height) return null;
  const search = (y: number, edge: 'top' | 'bottom') => {
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const r = (kids[mid] as HTMLElement).getBoundingClientRect();
      if ((edge === 'bottom' ? r.bottom : r.top) < y) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  // Hysteresis: if the viewport (+GUARD buffer) already sits inside [cur.from, cur.to), skip ProseMirror dispatch
  const visA = search(box.top, 'bottom'), visB = search(box.bottom, 'top');
  const needFrom = Math.max(0, visA - GUARD), needTo = Math.min(n, visB + 1 + GUARD);
  if (cur.from <= needFrom && cur.to >= needTo && (cur.to - cur.from) <= (visB - visA) + 260) {
    return null;
  }
  const top = box.top - box.height * MARGIN, bottom = box.bottom + box.height * MARGIN;
  const a = search(top, 'bottom'), b = search(bottom, 'top');
  return { from: Math.max(0, Math.floor(a / STEP) * STEP), to: Math.min(n, Math.ceil((b + 1) / STEP) * STEP) };
}

export const WINDOW_META = 'falcon-window';

/** True when every step is an in-paragraph edit (marks or inline text replace), so mapped .f-near node decos stay intact. */
function isInlineOnly(tr: Transaction, oldDoc: PMNode): boolean {
  if (tr.doc.childCount !== oldDoc.childCount) return false;
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) continue;
    if (step instanceof ReplaceStep) {
      if (step.slice.openStart !== 0 || step.slice.openEnd !== 0) return false;
      const before = tr.docs[i];
      const $from = before.resolve(step.from);
      const $to = before.resolve(step.to);
      if ($from.depth < 1 || !$from.sameParent($to) || !$from.parent.isTextblock) return false;
      continue;
    }
    return false;
  }
  return true;
}

export const windowPlugin = new Plugin<Win>({
  key: windowKey,
  state: {
    init: (_, state) => {
      const to = Math.min(FIRST, state.doc.childCount);
      return { from: 0, to, decos: decorate(state.doc, 0, to) };
    },
    apply(tr, v, oldState) {
      const w = tr.getMeta(windowKey) as { from: number; to: number } | undefined;
      if (w) return { ...w, decos: decorate(tr.doc, w.from, w.to) };
      if (!tr.docChanged) return v;
      // Fast path for ordinary in-paragraph typing: mapped node decos remain intact
      if (isInlineOnly(tr, oldState.doc)) return { ...v, decos: v.decos.map(tr.mapping, tr.doc) };
      // Structural edit (Enter/split, Backspace/join, paste, restore, alphabetize): rebuild .f-near decos
      const n = tr.doc.childCount;
      const from = Math.max(0, Math.min(v.from, n));
      const to = Math.max(from, Math.min(Math.max(v.to, FIRST), n));
      return { from, to, decos: decorate(tr.doc, from, to) };
    },
  },
  props: { decorations: (state) => windowKey.getState(state)!.decos },
  view(view) {
    let raf = 0;
    let sc: HTMLElement | null = null;
    const measure = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      if (view.isDestroyed || !view.dom.isConnected) return;
      if (!sc || !sc.isConnected) sc = view.dom.closest('.f-scroll') as HTMLElement | null;
      if (!sc) return;
      const cur = windowKey.getState(view.state)!;
      const r = nearRange(view, sc, cur);
      if (r && (r.from !== cur.from || r.to !== cur.to)) view.dispatch(view.state.tr.setMeta(windowKey, r).setMeta(WINDOW_META, true).setMeta('addToHistory', false));
    };
    const soon = () => { if (!raf) raf = requestAnimationFrame(measure); };
    // scroll events come before the frame is drawn: measuring here draws the new paragraphs in that same frame
    const onScroll = (e: Event) => { if (e.target instanceof Node && e.target.contains(view.dom)) measure(); };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    // the page changed height (typing, zoom, a new window width, another doc swapped in)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon);
    ro?.observe(view.dom);
    soon();
    return {
      update(v, prev) {
        if (v.state.doc === prev.doc) return;
        const cur = windowKey.getState(v.state)!;
        const idx = Math.min(v.state.selection.$head.index(0), v.state.doc.childCount - 1);
        if (v.state.doc.childCount !== prev.doc.childCount || idx < cur.from || idx >= cur.to) soon();
      },
      destroy() { cancelAnimationFrame(raf); ro?.disconnect(); document.removeEventListener('scroll', onScroll, { capture: true }); },
    };
  },
});
