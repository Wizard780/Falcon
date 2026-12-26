import { Plugin, PluginKey, type EditorState, type Transaction } from 'prosemirror-state';
import { DOMSerializer, type Node as PMNode } from 'prosemirror-model';
import { ReplaceStep } from 'prosemirror-transform';
import { isMarkStep } from './bulk-marks';
import { Decoration, DecorationSet, type EditorView, type NodeView, type NodeViewConstructor } from 'prosemirror-view';
import { GapCursor } from 'prosemirror-gapcursor';
import { TableView } from 'prosemirror-tables';
import { isReading, readKey, visibleRank } from './read';

/**
 * The paragraphs and tables near the screen, drawn; the rest skipped. The browser's own
 * `content-visibility: auto` does the same, but it watches every paragraph with an intersection observer
 * and re-checks all of them after each layout: ~18 ms a key and a scroll frame on a 15k-paragraph file.
 * Here one scroll handler picks the range.
 *
 * The range is top-level child indices [from, to), snapped to a step (the children the margins hold, at most STEP) so
 * small scrolls don't redraw.
 *
 * A skipped one isn't built at all: it is an empty element of its own tag and style (a node view with no
 * content), sized to the height it last drew at, or to an estimate from its text. Building every
 * paragraph's spans was most of the cost of a big file: 428k DOM nodes for 15k paragraphs, and every
 * style recalc, GC and tab switch walked them. None may be skipped by `content-visibility: hidden`
 * instead: while the page holds even ten such blocks, the browser takes time quadratic in the page's
 * length to select all of it (7.5 s for 20k paragraphs, 23 s with 600 tables).
 */
type Win = { from: number; to: number; first: number; drawn: number[]; decos: DecorationSet };
export const windowKey = new PluginKey<Win>('window');
const FIRST = 80; // drawn before the first measure: the top of a just-opened file
const FIRST_CHARS = 30000; // ...or fewer, once they hold this much text (a few screens; ordinary files never reach it)
const STEP = 48;
const GROUP_MIN = 1000;
const MARGIN = 1; // screens drawn above and below the visible one
const TALL = 0.5, TALL_PX = 450, TALL_MARGIN = 3; // ...or three, when the blocks there average TALL screens and TALL_PX or more
const FAST_MS = 100; // the user's scroll events a screen or more apart within this: STEP-snapped (main's range) until a jump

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

/** Spec of the decorations that make a paragraph drawn for real: f-near here, f-live (the selection's paragraphs) in editor.ts. */
export const NEAR = { near: true };
const isNear = (decos: readonly Decoration[]) => decos.some((d) => d.spec.near);

/** Heights (unzoomed CSS px, border box) of paragraphs drawn before, and the page width then. Keyed by
 *  node: an unchanged paragraph keeps its node across edits and tab switches, so a file switched back to
 *  comes back at the same heights and its scroll position lands on the same text. Estimates are kept
 *  too, for the same reason. */
const heights = new WeakMap<PMNode, { h: number; w: number; gap?: number; after?: string }>();
/** Each view's page width at its last measure (read there: reading layout while building would force it per paragraph). */
const widths = new WeakMap<EditorView, number>();
/** Per paragraph style: one line's height (px), and height × page width per character. Fitted to five real
 *  files (31k paragraphs) at the default font: the estimated page comes out within 4% of the real one. */
const EST: Record<string, { h1: number; r: number }> = {
  normal: { h1: 19, r: 130 }, undertag: { h1: 19, r: 130 }, tag: { h1: 19.9, r: 169 }, analytic: { h1: 22.5, r: 211 },
  block: { h1: 23.5, r: 260 }, hat: { h1: 32.2, r: 400 }, pocket: { h1: 56.9, r: 700 },
};

/** Characters, each scaled by its font size (a card's shrunk text fits more on a line). */
function chars(node: PMNode): number {
  let c = 0;
  node.forEach((t) => {
    const size = t.marks.find((m) => m.type.name === 'size');
    c += (t.text?.length ?? 0) * (size ? size.attrs.pt / 11 : 1);
  });
  return c;
}

function heightOf(node: PMNode, view: EditorView): number {
  const w = widths.get(view) ?? 0, known = heights.get(node);
  if (known && (!w || known.w === w)) return known.h;
  const s = EST[node.attrs.style] ?? EST.normal, width = w || 1000;
  // a table: a line of text, padding and border per row
  const h = node.isTextblock ? Math.max(s.h1, (s.r * chars(node)) / width) : node.childCount * 26;
  heights.set(node, { h, w: width });
  return h;
}

/** The page's children, child i being doc child i. A gap cursor and a quick card's preview paragraphs are widgets among
 *  them: while one shows it is left out (a copy of the list, only then). The footnote list is a widget too, but after the
 *  last paragraph. */
export function topKids(view: EditorView): ArrayLike<Element> {
  const kids = view.dom.children;
  if (!(view.state.selection instanceof GapCursor) && !view.dom.getElementsByClassName('qc-phantom').length) return kids;
  return Array.prototype.filter.call(kids, (k: Element) => !k.classList.contains('ProseMirror-gapcursor') && !k.classList.contains('qc-phantom'));
}

/** Remember the drawn heights of blocks [from, to) that are about to be skipped. */
function remember(view: EditorView, from: number, to: number, keep: { from: number; to: number }) {
  if (isReading(view.state)) return; // read mode hides most text and runs paragraphs together: its heights aren't the page's
  const doc = view.state.doc, kids = topKids(view), w = widths.get(view)!;
  // the page's CSS zoom, exactly: rect / offsetHeight is off by up to half a pixel in the whole page's height, and that
  // error over a group moves everything below a fraction of a pixel, which redraws every tile on screen
  const z = (view.dom as { currentCSSZoom?: number }).currentCSSZoom ?? (view.dom.getBoundingClientRect().height / (view.dom.offsetHeight || 1) || 1);
  let last = -2, bottom = 0;
  for (let i = from; i < Math.min(to, doc.childCount); i++) {
    if (i >= keep.from && i < keep.to) continue;
    const el = kids[i] as HTMLElement, n = doc.child(i);
    if (el.classList.contains('f-far')) continue;
    // A group includes the actual gaps between headings, including collapsed margins.
    const r = el.getBoundingClientRect();
    const after = i > 0 ? doc.child(i - 1).attrs.style : undefined;
    heights.set(n, { h: r.height / z, w, gap: last === i - 1 ? (r.top - bottom) / z : undefined, after });
    last = i;
    bottom = r.bottom;
  }
}

/** Keep a DOM node per paragraph for ProseMirror, but let a run of empty placeholders share
 *  one layout box. Otherwise the browser lays out thousands of boxes on every key. Only the
 *  groups containing rebuilt node views need updating when the viewport or selection moves. */
type Placeholder = { height: number; lead: HTMLElement; offset: number; total: number };
const placeholders = new WeakMap<Element, Placeholder>();
const dirty = new WeakMap<EditorView, Set<number>>();
const templates = new Map<string, HTMLElement>();
// Estimated top and bottom margins, before we measure a gap. Adjacent margins collapse.
const margins: Record<string, [number, number]> = { tag: [12, 2.4], analytic: [12, 2.4], block: [16, 8], hat: [20, 8], pocket: [16, 9.6] };

function placeholder(node: PMNode, view: EditorView): NodeView {
  const style = node.attrs.style;
  let el = node.attrs.indent ? undefined : templates.get(style)?.cloneNode(false) as HTMLElement | undefined;
  if (!el) {
    if (node.isTextblock) el = DOMSerializer.renderSpec(document, node.type.spec.toDOM!(node)).dom as HTMLElement;
    else { el = document.createElement('div'); el.className = 'tableWrapper'; } // the element TableView draws in
    el.classList.add('f-far', 'f-folded');
    if (!node.attrs.indent && Object.hasOwn(EST, style)) templates.set(style, el.cloneNode(false) as HTMLElement);
  }
  const height = heightOf(node, view), grouped = view.state.doc.childCount >= GROUP_MIN;
  // ProseMirror can reuse this same DOM node when crossing the grouping threshold.
  if (!grouped) { el.classList.remove('f-folded'); el.style.height = height + 'px'; }
  const p: Placeholder = { height, lead: el, offset: 0, total: grouped ? 0 : height };
  placeholders.set(el, p);
  let cur = node;
  return {
    dom: el,
    // An edit that keeps the paragraph's look (its text or marks changed) only changes the height. Building every far
    // paragraph's element again was most of the time underlining a big file, or undoing that.
    update(n, d) {
      if (isNear(d) || (n !== cur && !(n.isTextblock && n.sameMarkup(cur)))) return false;
      if (n === cur) return true;
      cur = n;
      p.height = heightOf(n, view);
      // in a big file groupPlaceholders lays out every group between the changed ends
      if (view.state.doc.childCount < GROUP_MIN) { p.total = p.height; el.style.height = p.height + 'px'; }
      return true;
    },
  };
}

/** Begin and end on body text so margins at the edges still collapse in the browser. A
 *  table, drawn paragraph or hidden Read paragraph ends the run. */
function groupPlaceholders(view: EditorView, prev?: EditorState) {
  const doc = view.state.doc, n = doc.childCount, pending = dirty.get(view)!;
  if (n < GROUP_MIN && prev && prev.doc.childCount < GROUP_MIN) return;
  const all = !prev || Math.min(prev.doc.childCount, n) < GROUP_MIN || readKey.getState(view.state) !== readKey.getState(prev);
  const ranges = all ? [[0, n]] : Array.from(pending, (i) => [i, Math.min(i + STEP, n)]);
  if (!all && prev.doc !== doc) {
    // A move can shift the DOM even across runs of identical shared paragraph nodes.
    // Rebuild every group between the changed ends, including the runs in between.
    let a = 0, b = n, d = prev.doc.childCount - n;
    while (a < b && a < b + d && doc.child(a) === prev.doc.child(a)) a++;
    while (b > a && b + d > a && doc.child(b - 1) === prev.doc.child(b + d - 1)) b--;
    ranges.push([a, Math.min(b + 1, n)]); // and the one after: its gap depends on what it follows
  }
  if (!ranges.length) return;
  const kids = topKids(view), reading = isReading(view.state);
  const body = (i: number) => !margins[doc.child(i).attrs.style];
  const available = (i: number) => doc.child(i).isTextblock && placeholders.has(kids[i]) && !(reading && kids[i].classList.contains('f-read-hidden'));
  const group = (start: number, end: number) => {
    for (let i = start; i < end; i++) {
      const lead = kids[i] as HTMLElement, first = placeholders.get(lead);
      if (!first) continue;
      let last = i;
      if (n >= GROUP_MIN && body(i) && available(i)) {
        for (let j = i + 1; j < end && available(j); j++) if (body(j)) last = j;
      }
      let total = first.height;
      first.lead = lead;
      first.offset = 0;
      for (let j = i + 1; j <= last; j++) {
        const el = kids[j], p = placeholders.get(el)!;
        if (p.total) el.classList.add('f-folded');
        p.total = 0;
        p.lead = lead;
        const node = doc.child(j), after = doc.child(j - 1).attrs.style, known = heights.get(node);
        const gap = known?.after === after ? known?.gap : undefined;
        p.offset = total + (gap ?? Math.max(margins[after]?.[1] ?? 0, margins[node.attrs.style]?.[0] ?? 0));
        total = p.offset + p.height;
      }
      if (!first.total) lead.classList.remove('f-folded');
      if (first.total !== total) lead.style.height = total + 'px';
      first.total = total;
      i = last;
    }
  };
  // Groups keep their place when paragraphs are added or removed above them (Enter would redo the whole file's), so they
  // can start anywhere: take in the whole of the ones a range cuts into, and the one before it.
  const inGroup = (i: number) => { const p = placeholders.get(kids[i]); return !!p && p.lead !== kids[i]; };
  let done = 0;
  for (let [from, to] of ranges.sort((x, y) => x[0] - y[0])) {
    if (from > done) { from--; while (from > done && inGroup(from)) from--; }
    while (to < n && inGroup(to)) to++;
    for (let i = Math.max(from, done); i < to; i += STEP) group(i, Math.min(i + STEP, to));
    done = Math.max(done, to);
  }
  pending.clear();
}

/** Client coordinates of a single paragraph, even inside a group at non-default zoom. */
export function blockRect(el: Element) {
  const p = placeholders.get(el);
  if (!p || p.total === p.height) return el.getBoundingClientRect();
  const lead = placeholders.get(p.lead);
  if (!lead?.total) return el.getBoundingClientRect();
  const r = p.lead.getBoundingClientRect(), scale = r.height / lead.total;
  return { top: r.top + p.offset * scale, bottom: r.top + (p.offset + p.height) * scale };
}

/** Top-level children's start positions, per doc: a paragraph view has to know it isn't in a table cell. */
const starts = new WeakMap<PMNode, Uint32Array>();
export function startsOf(doc: PMNode): Uint32Array {
  let s = starts.get(doc);
  if (!s) {
    s = new Uint32Array(doc.childCount);
    let p = 0;
    for (let i = 0; i < s.length; i++) { s[i] = p; p += doc.child(i).nodeSize; }
    starts.set(doc, s);
  }
  return s;
}
/** Index of a top-level child starting exactly at pos. Positions inside text or cells return -1. */
export function topIndex(doc: PMNode, pos: number): number {
  const s = startsOf(doc);
  let lo = 0, hi = s.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (s[mid] === pos) return mid;
    if (s[mid] < pos) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

/** Whether a node view being built is a top-level block's, not one inside a table cell. Its group needs updating. */
function isTop(node: PMNode, view: EditorView, getPos: () => number | undefined): boolean {
  const pos = getPos();
  const idx = pos === undefined ? -1 : topIndex(view.state.doc, pos);
  if (idx < 0 || view.state.doc.child(idx) !== node) return false;
  if (view.state.doc.childCount >= GROUP_MIN) dirty.get(view)?.add(idx - idx % STEP);
  return true;
}

/** A top-level paragraph: drawn (its own DOM, with content) while near, an empty placeholder of the same
 *  tag and classes while far. Either one gives way to the other when the near mark comes or goes. */
const paragraphView: NodeViewConstructor = (node, view, getPos, decos) => {
  // cell paragraphs draw the default way: null falls back to toDOM
  if (!isTop(node, view, getPos)) return null as unknown as NodeView;
  if (!isNear(decos)) return placeholder(node, view);
  const { dom, contentDOM } = DOMSerializer.renderSpec(document, node.type.spec.toDOM!(node));
  let cur = node;
  return { dom, contentDOM, update: (n, d) => isNear(d) && n.sameMarkup(cur) && ((cur = n), true) };
};

/** The same for a table. Set on the view itself (editor.ts), since the column resizing plugin has a table view too. */
export const tableView: NodeViewConstructor = (node, view, getPos, decos) => {
  const top = isTop(node, view, getPos);
  if (top && !isNear(decos)) return placeholder(node, view);
  const table = new TableView(node, 100); // the width columnResizing gives a column that has none
  return {
    dom: table.dom,
    contentDOM: table.contentDOM,
    update: (n, d) => (!top || isNear(d)) && table.update(n),
    ignoreMutation: (m) => m.type !== 'selection' && table.ignoreMutation(m),
  };
};

/** A top-level node decoration never belongs inside a child. For Read and Find, which also
 *  decorate text, index the child sets instead of scanning every decoration for every paragraph.
 *  Keep ProseMirror's sorted [start, end, set] triples for find(), equality and mapping. */
type Children = (number | DecorationSet)[];
class TopSet extends (DecorationSet as unknown as new (local: Decoration[], children: Children) => DecorationSet) {
  declare readonly children: Children;
  forChild(offset: number) {
    const children = this.children;
    let lo = 0, hi = children.length / 3;
    while (lo < hi) {
      const mid = (lo + hi) >> 1, pos = children[mid * 3] as number;
      if (pos === offset) return children[mid * 3 + 2] as DecorationSet;
      if (pos < offset) lo = mid + 1; else hi = mid;
    }
    return DecorationSet.empty;
  }
}
export type BlockHighlights = { pos: number; node: PMNode; inline: Decoration[] };
/** Each node decoration covers exactly one top-level child. Supply blocks in document order, with child-local spans. */
export function topSet(decos: Decoration[], blocks?: BlockHighlights[]): DecorationSet {
  const children: Children = [];
  if (blocks) for (const { pos, node, inline } of blocks) {
    const set = DecorationSet.create(node, inline);
    if (set !== DecorationSet.empty) children.push(pos, pos + node.nodeSize, set);
  }
  return decos.length || children.length ? new TopSet(decos.sort((x, y) => x.from - y.from || x.to - y.to), children) : DecorationSet.empty;
}

/** In addition to the viewport, always draw the ends and each selection endpoint with its neighbours. */
export function liveBlocks(doc: PMNode, sel: EditorState['selection']): Set<number> {
  if (!doc.childCount) return new Set();
  const live = new Set([0, doc.childCount - 1]);
  for (const $p of [sel.$anchor, sel.$head]) {
    if (!$p.depth) continue;
    const i = $p.index(0);
    live.add(i);
    if (i > 0) live.add(i - 1);
    if (i + 1 < doc.childCount) live.add(i + 1);
  }
  return live;
}

/** Top-level blocks that need inline decorations, in document order. */
export function drawnBlocks(state: EditorState): number[] {
  const { doc, selection } = state, win = windowKey.getState(state);
  if (!win) return Array.from({ length: doc.childCount }, (_, i) => i);
  const drawn = liveBlocks(doc, selection);
  win.drawn.forEach(i => drawn.add(i));
  return [...drawn].sort((a, b) => a - b);
}

/** Read can hide thousands of paragraphs between two headings. Draw only its visible
 *  blocks within the window, even when the document indices span the entire file. */
function decorate(state: EditorState, from: number, to: number): Win {
  const { doc } = state, visible = readKey.getState(state)?.visible;
  const drawn: number[] = [], decos: Decoration[] = [], starts = startsOf(doc);
  let first = from; // index into the visible list, even if the range contains only hidden paragraphs
  if (visible) {
    first = visibleRank(visible, from);
    for (let i = first; i < visible.length && visible[i] < to; i++) drawn.push(visible[i]);
  } else {
    for (let i = from; i < Math.min(to, doc.childCount); i++) drawn.push(i);
  }
  for (const i of drawn) {
    const pos = starts[i];
    decos.push(Decoration.node(pos, pos + doc.child(i).nodeSize, { class: 'f-near' }, NEAR));
  }
  return { from, to, first, drawn, decos: topSet(decos) };
}

/** Move the window edges through the edit, then rebuild only the few dozen marks in that
 *  range. Mapping and validating each old decoration resolves positions across the whole doc. */
function remark(tr: Transaction, v: Win) {
  const doc = tr.doc, old = tr.before, oldN = old.childCount, n = doc.childCount;
  // the range moves with the edit, as the marks do: kept by index, a paragraph pasted or split above it would push the
  // marks past its end and leave its first paragraph unmarked, a paragraph deleted above it the last one. The measure
  // trusts the range, so that paragraph stayed blank on screen (drawn only while the caret was on or next to it)
  const edge = (i: number, assoc: -1 | 1) => {
    if (i >= oldN) return i - oldN + n; // past the end (a range not yet clamped) stays past the end
    const $p = doc.resolve(tr.mapping.map(startsOf(old)[i], assoc));
    // landed inside a paragraph (a join across the edge): it holds the range's text, so it's in
    return $p.depth && assoc > 0 ? $p.index(0) + 1 : $p.index(0);
  };
  const from = Math.min(edge(v.from, -1), n), size = v.to - v.from;
  let to = Math.max(from, edge(v.to, 1));
  // a replace over the range (a file reloaded from disk, a long paste) would stretch it over everything inserted and
  // build all of that for real: keep its size (the measure re-aims it).
  if (to - from > size + 64) to = from + size;
  return { from, to };
}

/** Next range of top-level children, or null when the current range fits or the page isn't laid out.
 *  `top` is the first child starting on screen, kept in place when the range changes. */
function nearRange(view: EditorView, sc: HTMLElement, fast = false) {
  const doc = view.state.doc, n = doc.childCount;
  // a file of FIRST children or fewer is drawn whole, as main draws it: main's 48-snapped range never changes there
  if (n <= FIRST) fast = true;
  const kids = topKids(view);
  // the footnote list is a widget after the last paragraph; anything else extra and we can't index by DOM
  if (kids.length < n) return null;
  const box = sc.getBoundingClientRect();
  if (!box.height) return null;
  const top = box.top - box.height * MARGIN, bottom = box.bottom + box.height * MARGIN;
  // Hidden Read paragraphs have zero rects, out of order among the drawn ones.
  const visible = readKey.getState(view.state)?.visible, count = visible?.length ?? n;
  if (!count) return null;
  const block = (i: number) => visible ? visible[i] ?? n : Math.min(i, n);
  // first child whose bottom is below `top`, first child whose top is below `bottom`
  const search = (y: number, edge: 'top' | 'bottom') => {
    let lo = 0, hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const r = blockRect(kids[block(mid)]);
      if ((edge === 'bottom' ? r.bottom : r.top) < y) lo = mid + 1; else hi = mid;
    }
    return lo;
  };
  let a = search(top, 'bottom'), end = search(bottom, 'top');
  // blocks averaging half a screen and 450 px or more (condensed cards: a paragraph of thousands of words each): draw three
  // screens either side instead of one, so a scroll of a few screens at once (a fling, a fast wheel) still lands on drawn
  // text. Measured on the blocks themselves, not counted, so the doc's ends (where the margins run past the last block)
  // don't count as tall; and in px too, so ordinary paragraphs in a small window zoomed in don't. They keep one screen.
  // Not while scrolling fast: the 48-snapped range below is main's then, margins and all
  const zoom = (view.dom as { currentCSSZoom?: number }).currentCSSZoom ?? 1;
  const tall = (end - a) * Math.max(box.height * TALL, TALL_PX * zoom);
  if (!fast && !visible && end > a && blockRect(kids[end - 1]).bottom - blockRect(kids[a]).top >= tall) {
    a = search(box.top - box.height * TALL_MARGIN, 'bottom');
    end = search(box.bottom + box.height * TALL_MARGIN, 'top');
  }
  const b = Math.min(count, end + 1);
  // In Read mode a single line can cross thousands of hidden paragraphs. Count only visible ones
  // when deciding how far to overscan and when to redraw. Move each edge independently so the
  // browser needn't repaint the screen between two groups of changed paragraphs.
  // Step by about the children the margins hold, not a flat 48: a condensed card is one paragraph of thousands of words,
  // and 48 of them kept up to 180 screens of text drawn, which every jump, key and zoom then laid out. Except while
  // scrolling fast, outside Read: 48 then, as before, since the compositor moves the page before the scroll event comes
  const cur = windowKey.getState(view.state)!;
  const step = fast && !visible ? STEP : Math.min(STEP, Math.max(1, end - a));
  // a narrow range from before the fast scroll isn't kept: it would leave the next step undrawn. Once 48-snapped, as main
  const snapped = !(fast && !visible) || (cur.from % STEP === 0 && (cur.to % STEP === 0 || cur.to >= n));
  const keep = (slack: number) => snapped && slack >= 0 && slack < 2 * step;
  const left = keep(a - cur.first), right = keep(cur.first + cur.drawn.length - b);
  if (left && right) return null;
  const from = left ? cur.from : block(Math.floor(a / step) * step);
  // Past the last visible row, the left edge can jump over a hidden tail to n
  // even though the old right edge already covered every visible row.
  return {
    from,
    to: right ? Math.max(from, cur.to) : block(Math.ceil(b / step) * step),
    top: block(Math.min(search(box.top, 'top'), count - 1)),
  };
}

/** True when the screen `box` shows a top-level child outside the drawn range (outside Read mode): a jump. */
function landsOutside(view: EditorView, box: DOMRect) {
  const n = view.state.doc.childCount, kids = topKids(view), cur = windowKey.getState(view.state)!;
  if (kids.length < n || !n) return false;
  const at = (y: number) => {
    let lo = 0, hi = n;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (blockRect(kids[mid]).bottom <= y) lo = mid + 1; else hi = mid; }
    return Math.min(lo, n - 1);
  };
  return at(box.top) < cur.from || at(box.bottom) >= cur.to;
}

/** Start of the top-level child at height `y` (client px): the first one whose bottom is below it, as the browser's own
 *  hit test picks in the gap between two (where text would land, the outline wants only the paragraph). The end of the
 *  doc below the last one. Search visible blocks only. A native caret hit test in Read mode can
 *  walk thousands of hidden paragraphs. Null when children can't be indexed by DOM. */
export function topChildAt(view: EditorView, y: number): number | null {
  const doc = view.state.doc, n = doc.childCount, kids = topKids(view);
  if (kids.length < n) return null;
  const visible = readKey.getState(view.state)?.visible;
  let lo = 0, hi = visible?.length ?? n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blockRect(kids[visible ? visible[mid] : mid]).bottom <= y) lo = mid + 1; else hi = mid;
  }
  const i = visible ? visible[lo] ?? n : lo;
  return i >= n ? doc.content.size : startsOf(doc)[i];
}

export type ScrollAnchor = { pos: number; offset: number };
/** Where `sc` is scrolled to, as the paragraph at its top and how far above the top that paragraph starts. Unlike a
 *  scrollTop, it lands on the same text after paragraphs above are drawn at their real heights. Null at the very top,
 *  and in Read mode, which can flow several paragraphs onto one line (keep the scroll offset for that layout). */
export function scrollAnchor(view: EditorView, sc: HTMLElement): ScrollAnchor | null {
  if (sc.scrollTop <= 0 || isReading(view.state)) return null;
  const top = sc.getBoundingClientRect().top, pos = topChildAt(view, top);
  if (pos === null || pos >= view.state.doc.content.size) return null;
  const el = view.nodeDOM(pos);
  return el instanceof Element ? { pos, offset: blockRect(el).top - top } : null;
}

/** Scroll `sc` back to anchor `a`, then again once the paragraphs near it are drawn (their real heights move it).
 *  False when its paragraph is gone. */
export function toScrollAnchor(view: EditorView, sc: HTMLElement, a: ScrollAnchor): boolean {
  for (let k = 0; k < 2; k++) {
    const el = view.nodeDOM(a.pos);
    if (!(el instanceof Element)) return k > 0;
    sc.scrollTop += blockRect(el).top - sc.getBoundingClientRect().top - a.offset;
    if (!k) drawNear(view);
  }
  return true;
}

export const WINDOW_META = 'falcon-window';

/** True when every step is an in-paragraph edit (marks or inline text replace), so mapped .f-near node decos stay intact. */
function isInlineOnly(tr: Transaction, oldDoc: PMNode): boolean {
  if (tr.doc.childCount !== oldDoc.childCount) return false;
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    if (isMarkStep(step)) continue;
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

/** Each view's measure (the plugin's view below), for code that moves the page itself. */
const measures = new WeakMap<EditorView, () => void>();
/**
 * Draw the paragraphs near the screen now, in this frame. For code that sets the page's scrollTop in an animation
 * frame (a smooth scroll to a heading): the scroll event that would draw them comes only on the next frame, so
 * without this each frame of a long, fast scroll is painted over paragraphs still skipped, and the page shows blank.
 */
export function drawNear(view: EditorView) { measures.get(view)?.(); }

/** Each page's switch to main's range, kept until a jump (see `wide` below). */
const wideners = new Set<() => void>();
/** Call before the page zoom changes: its width changes with it, so paragraphs drawn while zoomed would come out at other
 *  heights than at the zoom before, and zooming back wouldn't land on the same text. Drawn at the old width now and held
 *  through the zoom, the range is main's, which zooms back to where it was. */
export function beforeZoom() { for (const f of wideners) f(); }

export const windowPlugin = new Plugin<Win>({
  key: windowKey,
  state: {
    // the top of the file, until the first measure: 80 children, or fewer when they're long (in a file of more than 80) (a file of condensed cards
    // would otherwise build some 25 cards there, a hundred screens of text, and drop nearly all of them at that measure)
    init: (_, state) => {
      const doc = state.doc, n = doc.childCount > FIRST ? FIRST : 0;
      let k = 0;
      for (let c = 0; k < n && c < FIRST_CHARS; k++) c += doc.child(k).textContent.length;
      return decorate(state, 0, k < n ? k : FIRST);
    },
    apply(tr, v, prev, state) {
      const w = tr.getMeta(windowKey) as { from: number; to: number } | undefined;
      if (w) return decorate(state, w.from, w.to);
      const before = readKey.getState(prev)?.visible, after = readKey.getState(state)?.visible;
      if (before === after && !tr.docChanged) return v;
      // Fast path for ordinary in-paragraph typing/marking outside Read mode: the same paragraphs stay marked. Made again,
      // not mapped: mapping gives a plain DecorationSet, which searches every mark for every paragraph of the file
      if (before === after && !after && isInlineOnly(tr, prev.doc)) return decorate(state, v.from, v.to);
      const { from, to } = tr.docChanged ? remark(tr, v) : v;
      // Don't build a sparse Read window's entire contents when leaving Read.
      return decorate(state, from, before && !after ? Math.min(to, from + FIRST) : to);
    },
  },
  props: { decorations: (state) => windowKey.getState(state)!.decos, nodeViews: { paragraph: paragraphView } },
  view(view) {
    dirty.set(view, new Set());
    groupPlaceholders(view);
    let raf = 0;
    let sc: HTMLElement | null = null;
    // fast scrolling (a scrollbar drag, a fling: steps of a screen or more, past the margin each measure leaves): the
    // compositor scrolls the page before the scroll event comes, so each step must already be drawn. From then on draw
    // main's wide range (48 children, snapped), until the page's own scroll lands outside it (a jump: an outline click,
    // Find). Never narrowed on a timer: a zoom's glide or typing after a fling then behaves exactly as on main. Only for
    // the user's own scrolling (wheel, touch, a pointer held on the scroller: its scrollbar): the page's own scrolls are
    // drawn in their frame anyway
    // A scroll is the wheel's when one came within FAST_MS and it moved no further than the wheels since the last scroll
    // said (plus a screen): a wheel can arrive after its own scroll, and the page's next jump mustn't count as it. Not
    // a Ctrl/Cmd wheel or pinch: that zooms, and the zoom's own scrolls keep its place. A touch moves with the finger
    let lastY = 0, lastT = -Infinity, wide = false, wheelAt = -Infinity, wheelPx = 0, held = false;
    const onInput = (e: Event) => {
      const w = e as WheelEvent, t = performance.now();
      if (w.ctrlKey || w.metaKey) return;
      if (t - wheelAt >= FAST_MS) wheelPx = 0;
      wheelAt = t;
      wheelPx += e.type !== 'wheel' ? Infinity : Math.abs(w.deltaY) * (w.deltaMode === 1 ? 40 : w.deltaMode === 2 ? innerHeight : 1);
    };
    // held: a press on the scroller outside the page (its scrollbar). The browser may not tell the page of its release,
    // so a move with no button down or a key lets go too
    const onDown = (e: Event) => { held = e.target instanceof Element && e.target.contains(view.dom) && !view.dom.contains(e.target); };
    const onUp = (e: Event) => { if (e.type !== 'pointermove' || !(e as PointerEvent).buttons) held = false; };
    const widen = () => { if (!wide) { wide = true; measure(); } };
    wideners.add(widen);
    const measure = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      if (view.isDestroyed || !view.dom.isConnected) return;
      if (!sc || !sc.contains(view.dom)) sc = view.dom.closest('.f-scroll') as HTMLElement | null;
      if (!sc) return;
      widths.set(view, view.dom.clientWidth);
      // real paragraphs drawn over estimates move the page, so the range is measured again until it holds, here
      // rather than on the next frame: a screen that came up short of drawn paragraphs fills in before it's shown blank
      for (let k = 0; k < 3; k++) {
        const r = nearRange(view, sc, wide);
        if (!r) return;
        const cur = windowKey.getState(view.state)!;
        const next = { from: r.from, to: r.to };
        remember(view, cur.from, cur.to, next);
        const y = blockRect(topKids(view)[r.top]).top;
        view.dispatch(view.state.tr.setMeta(windowKey, next).setMeta(WINDOW_META, true).setMeta('addToHistory', false));
        // paragraphs above the screen just changed from estimates to real heights: keep the text on screen where it was.
        // By index, since the anchor itself may have been a placeholder that got replaced (a scrollbar drag)
        const now = topKids(view)[r.top];
        const d = now ? blockRect(now).top - y : 0;
        if (Math.abs(d) >= 1) sc.scrollTop += d;
      }
    };
    measures.set(view, measure);
    const soon = () => { if (!raf) raf = requestAnimationFrame(measure); };
    // scroll events come before the frame is drawn: measuring here draws the new paragraphs in that same frame
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node && e.target.contains(view.dom))) return;
      const el = e.target instanceof Element ? e.target : document.scrollingElement;
      const y = el?.scrollTop ?? 0, h = el?.getBoundingClientRect().height ?? 0;
      // timed from the end of the last measure, not its start: on a slow machine drawing the wide range takes longer
      // than FAST_MS, and the scroll that came meanwhile would read as a pause
      const t = performance.now(), step = Math.abs(y - lastY), wheel = t - wheelAt < FAST_MS && step <= wheelPx + h;
      if (h > 0 && step >= h && (t - lastT < FAST_MS || wide) && (held || wheel)) wide = true;
      else if (wide && el && landsOutside(view, el.getBoundingClientRect())) wide = false; // a jump: drawn narrow
      wheelPx = 0;
      measure();
      lastY = el?.scrollTop ?? y; lastT = performance.now();
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    const inputs = [['wheel', onInput], ['touchmove', onInput], ['pointerdown', onDown], ['pointerup', onUp], ['pointercancel', onUp], ['pointermove', onUp], ['keydown', onUp]] as const;
    for (const [type, f] of inputs) document.addEventListener(type, f, { capture: true, passive: true });
    // the page changed height (typing, zoom, a new window width, another doc swapped in)
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon);
    ro?.observe(view.dom);
    soon();
    return {
      // ResizeObserver already triggers `soon()` when typing wraps lines and changes page height;
      // only force a re-measure here when the block count changed (Enter/Backspace/paste/doc swap) or without ResizeObserver
      update(v, prev) {
        groupPlaceholders(v, prev);
        if (readKey.getState(v.state) !== readKey.getState(prev) || (v.state.doc !== prev.doc && (!ro || v.state.doc.childCount !== prev.doc.childCount))) soon();
      },
      destroy() { cancelAnimationFrame(raf); ro?.disconnect(); dirty.delete(view); measures.delete(view); wideners.delete(widen); document.removeEventListener('scroll', onScroll, { capture: true });
        for (const [type, f] of inputs) document.removeEventListener(type, f, { capture: true });
      },
    };
  },
});
