import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { closeHistory } from 'prosemirror-history';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { isReading } from './read';
import { childOffsets, windowKey, windowRange } from './window';

/** Where a match sits: 0 pocket/hat/block, 1 tag, 2 analytic, 3 undertag, 4 cite line, 5 anything else. */
type Match = { from: number; to: number; cat: number };
/**
 * matches are in document order (for drawing); `order` is the order Enter steps through them, and
 * `index` the place in it. Both orders start at the cursor and wrap; grouped puts headings first,
 * then tags, analytics, undertags, cites, then card text, like CardMirror.
 */
type FindState = { query: string; matches: Match[]; order: number[]; index: number; anchor: number; grouped: boolean; decos: DecorationSet };
type Meta = { query?: string; index?: number; anchor?: number; grouped?: boolean };

export const findKey = new PluginKey<FindState>('find');

// No character lowercases shorter, so equal lengths mean every character mapped one to one. 'İ' lowercases
// to two; it stays as it is, so offsets into the result are offsets into the text.
const lower = (s: string) => {
  const l = s.toLowerCase();
  return l.length === s.length ? l : s.replace(/./gsu, (c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c));
};
// case and curly-vs-straight quotes don't matter
export const norm = (s: string) => lower(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

const CAT: Record<string, number> = { pocket: 0, hat: 0, block: 0, tag: 1, analytic: 2, undertag: 3 };
function category(para: PMNode): number {
  const c = CAT[para.attrs.style as string];
  if (c !== undefined) return c;
  let cite = false;
  para.forEach((n) => { if (!cite && n.marks.some((m) => m.type.name === 'cite')) cite = true; });
  return cite ? 4 : 5;
}

/** Each line's matches (offsets into it) and category, by node: lines an edit didn't touch are the same node, so typing searches only the line it is in. */
const searched = new WeakMap<PMNode, { q: string; at: number[]; cat: number }>();

function search(doc: PMNode, query: string): Match[] {
  const q = norm(query);
  if (!q) return [];
  const out: Match[] = [];
  // every paragraph, including the ones in table cells
  doc.descendants((para, pos) => {
    if (!para.isTextblock) return true;
    let hit = searched.get(para);
    if (hit?.q !== q) {
      const text = norm(para.textBetween(0, para.content.size, undefined, '￼'));
      const at: number[] = [];
      for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + q.length)) at.push(i);
      searched.set(para, (hit = { q, at, cat: category(para) }));
    }
    for (const i of hit.at) out.push({ from: pos + 1 + i, to: pos + 1 + i + q.length, cat: hit.cat });
    return false;
  });
  return out;
}

type Span = { from: number; to: number };
const current = (st: FindState | undefined) => (st && st.index >= 0 ? st.matches[st.order[st.index]] : undefined);

/** Sort key: [category (grouped only), before the cursor?, position]. */
const keyOf = (m: Match, anchor: number, grouped: boolean) => [grouped ? m.cat : 0, m.from >= anchor ? 0 : 1, m.from];
const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** The matches sorted by keyOf: they are in document order already, so a bucket per [category, before the cursor?] does it. */
function sortOrder(matches: Match[], anchor: number, grouped: boolean): number[] {
  const buckets: number[][] = Array.from({ length: 12 }, () => []);
  matches.forEach((m, i) => buckets[(grouped ? m.cat : 0) * 2 + (m.from >= anchor ? 0 : 1)].push(i));
  return buckets.flat();
}
const clamp = (index: number, n: number) => (n ? Math.min(Math.max(index, 0), n - 1) : -1);
const deco = (m: Span, cur: boolean) => Decoration.inline(m.from, m.to, { class: cur ? 'f-find f-find-cur' : 'f-find' });

const LARGE_MATCHES = 400;
const WIN_PAD = 24;

function visiblePosRange(state: EditorState): { fromPos: number; toPos: number } {
  const doc = state.doc;
  const n = doc.childCount;
  const win = windowRange(state);
  const offsets = childOffsets(doc);
  const from = Math.max(0, win.from - WIN_PAD);
  const to = Math.min(n, win.to + WIN_PAD);
  return { fromPos: offsets[from], toPos: offsets[to] };
}

function windowedDecos(doc: PMNode, matches: Match[], curIdx: number, fromPos: number, toPos: number): DecorationSet {
  const decos: Decoration[] = [];
  let lo = 0, hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (matches[mid].to <= fromPos) lo = mid + 1; else hi = mid;
  }
  let curAdded = false;
  for (let k = lo; k < matches.length && matches[k].from < toPos; k++) {
    if (k === curIdx) curAdded = true;
    decos.push(deco(matches[k], k === curIdx));
  }
  if (curIdx >= 0 && !curAdded) decos.push(deco(matches[curIdx], true));
  return DecorationSet.create(doc, decos);
}

function build(state: EditorState, doc: PMNode, query: string, index: number, anchor: number, grouped: boolean): FindState {
  const matches = search(doc, query);
  const order = sortOrder(matches, anchor, grouped);
  const i = clamp(index, matches.length);
  const cur = i >= 0 ? order[i] : -1;
  let decos: DecorationSet;
  if (matches.length > LARGE_MATCHES) {
    const { fromPos, toPos } = visiblePosRange(state);
    decos = windowedDecos(doc, matches, cur, fromPos, toPos);
  } else {
    decos = DecorationSet.create(doc, matches.map((m, k) => deco(m, k === cur)));
  }
  return { query, matches, order, index: i, anchor, grouped, decos };
}

/** The textblocks an edit touched, whole, in the new doc, in document order. */
function touchedBlocks(tr: Transaction): Span[] {
  const out = new Map<number, Span>();
  tr.mapping.maps.forEach((map, i) => {
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_a, _b, from, to) => {
      tr.doc.nodesBetween(rest.map(from, -1), rest.map(to, 1), (n, pos) => {
        if (!n.isTextblock) return true;
        out.set(pos, { from: pos, to: pos + n.nodeSize });
        return false;
      });
    });
  });
  return [...out.values()].sort((x, y) => x.from - y.from);
}

/** Move the current-match highlight from `was` (when a match is still there) to `now`. */
function moveCurrent(decos: DecorationSet, doc: PMNode, was: Span | undefined, now: Match | undefined, win?: { fromPos: number; toPos: number }) {
  const exact = (r: Span | undefined) => (r ? decos.find(r.from, r.to).filter((d) => d.from === r.from && d.to === r.to) : []);
  const old = exact(was).filter((d) => !now || d.from !== now.from || d.to !== now.to);
  const keepOld = win ? old.filter((d) => d.to > win.fromPos && d.from < win.toPos) : old;
  return decos.remove([...old, ...exact(now)]).add(doc, [...keepOld.map((d) => deco(d, false)), ...(now ? [deco(now, true)] : [])]);
}

/**
 * Building the highlights costs every match times every paragraph (ProseMirror's DecorationSet.create), too
 * slow to redo per keystroke in a long document. So an edit carries the old highlights over and redoes only
 * the lines it touched, and stepping only moves the current one. Carrying them over costs a pass over the
 * highlighted lines per step, so an edit with many steps (Replace All) builds them afresh instead.
 */
const MAX_PATCH_STEPS = 100;

function patch(prev: FindState, tr: Transaction, oldState: EditorState, newState: EditorState, index: number, anchor: number, grouped: boolean): FindState {
  let { matches, order, decos } = prev;
  if (tr.docChanged) matches = search(tr.doc, prev.query);
  if (tr.docChanged || anchor !== prev.anchor || grouped !== prev.grouped) order = sortOrder(matches, anchor, grouped);
  const i = clamp(index, matches.length);
  const cur = i >= 0 ? order[i] : -1;
  const wasLarge = prev.matches.length > LARGE_MATCHES;
  const isLarge = matches.length > LARGE_MATCHES;
  if (wasLarge !== isLarge || (isLarge && tr.docChanged && tr.doc.childCount !== oldState.doc.childCount)) {
    if (isLarge) {
      const { fromPos, toPos } = visiblePosRange(newState);
      decos = windowedDecos(tr.doc, matches, cur, fromPos, toPos);
    } else {
      decos = DecorationSet.create(tr.doc, matches.map((m, k) => deco(m, k === cur)));
    }
    return { query: prev.query, matches, order, index: i, anchor, grouped, decos };
  }
  const win = isLarge ? visiblePosRange(newState) : undefined;
  if (tr.docChanged) {
    const blocks = touchedBlocks(tr);
    let k = 0;
    const redrawn = matches.filter((m) => {
      if (win && (m.to <= win.fromPos || m.from >= win.toPos)) return false;
      while (k < blocks.length && blocks[k].to <= m.from) k++;
      return k < blocks.length && m.from > blocks[k].from;
    });
    decos = decos.map(tr.mapping, tr.doc);
    decos = decos.remove(blocks.flatMap((r) => decos.find(r.from, r.to))).add(tr.doc, redrawn.map((m) => deco(m, false)));
  }
  const was = current(prev);
  const mapped = was && { from: tr.mapping.map(was.from, 1), to: tr.mapping.map(was.to, -1) };
  decos = moveCurrent(decos, tr.doc, mapped, cur >= 0 ? matches[cur] : undefined, win);
  return { query: prev.query, matches, order, index: i, anchor, grouped, decos };
}

export const findPlugin = new Plugin<FindState>({
  key: findKey,
  state: {
    init: () => ({ query: '', matches: [], order: [], index: -1, anchor: 0, grouped: true, decos: DecorationSet.empty }),
    apply(tr: Transaction, prev: FindState, oldState: EditorState, newState: EditorState) {
      const meta = tr.getMeta(findKey) as Meta | undefined;
      const winChanged = !!tr.getMeta(windowKey);
      const query = meta?.query ?? prev.query;
      if (!meta && !(tr.docChanged && query) && !(winChanged && query && prev.matches.length > LARGE_MATCHES)) return prev;
      if (!meta && !tr.docChanged && winChanged) {
        const cur = prev.index >= 0 ? prev.order[prev.index] : -1;
        const { fromPos, toPos } = visiblePosRange(newState);
        return { ...prev, decos: windowedDecos(tr.doc, prev.matches, cur, fromPos, toPos) };
      }
      const anchor = meta?.anchor ?? (tr.docChanged ? tr.mapping.map(prev.anchor) : prev.anchor);
      const index = meta?.index ?? prev.index, grouped = meta?.grouped ?? prev.grouped;
      if (query !== prev.query || !query || tr.steps.length > MAX_PATCH_STEPS) return build(newState, tr.doc, query, index, anchor, grouped);
      return patch(prev, tr, oldState, newState, index, anchor, grouped);
    },
  },
  props: { decorations: (state) => findKey.getState(state)?.decos },
});

/** Set the query and select the first match (the order starts at the cursor). `grouped` keeps the last choice when left out. */
export function setQuery(view: EditorView, query: string, grouped?: boolean) {
  view.dispatch(view.state.tr.setMeta(findKey, { query, index: 0, anchor: view.state.selection.from, grouped }));
  reveal(view);
}

/** Switch between grouped and position order, staying on the same match. */
export function setGrouped(view: EditorView, grouped: boolean) {
  const st = findKey.getState(view.state);
  if (!st || st.grouped === grouped) return;
  const cur = st.matches[st.order[st.index]];
  view.dispatch(view.state.tr.setMeta(findKey, { grouped }));
  const next = findKey.getState(view.state)!;
  if (cur) view.dispatch(view.state.tr.setMeta(findKey, { index: next.order.findIndex((k) => next.matches[k].from === cur.from) }));
}

export function step(view: EditorView, dir: 1 | -1) {
  const st = findKey.getState(view.state);
  if (!st || !st.matches.length) return;
  const n = st.matches.length;
  view.dispatch(view.state.tr.setMeta(findKey, { index: (st.index + dir + n) % n }));
  reveal(view);
}

function reveal(view: EditorView) {
  const m = current(findKey.getState(view.state));
  if (!m) return;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, m.from, m.to)).scrollIntoView());
  // ProseMirror skips scrollIntoView while the DOM selection is outside the editor (the caret in the find box)
  const sc = view.dom.closest('.f-scroll') as HTMLElement | null;
  if (!sc || view.hasFocus()) return;
  // off-screen paragraphs have estimated heights: re-aim until the match holds still
  for (let i = 0; i < 4; i++) {
    const r = view.coordsAtPos(m.from), box = sc.getBoundingClientRect();
    if (r.top >= box.top && r.bottom <= box.bottom) return;
    sc.scrollTop += r.top - (box.top + box.height / 3);
  }
}

/** Replace the current match and go on to the next one. */
export function replaceOne(view: EditorView, text: string) {
  const st = findKey.getState(view.state);
  const m = current(st);
  if (!st || !m || isReading(view.state)) return;
  const tr = text ? view.state.tr.insertText(text, m.from, m.to) : view.state.tr.delete(m.from, m.to);
  view.dispatch(tr);
  // the next match is the first one past the replacement, in the same order
  const now = findKey.getState(view.state)!;
  const past = keyOf({ ...m, from: m.from + text.length }, now.anchor, now.grouped);
  const i = now.order.findIndex((k) => cmp(keyOf(now.matches[k], now.anchor, now.grouped), past) >= 0);
  view.dispatch(view.state.tr.setMeta(findKey, { index: i < 0 ? 0 : i }));
  reveal(view);
}

/** Replace every match, as one undo step. Returns how many were replaced. */
export function replaceAll(view: EditorView, text: string): number {
  const st = findKey.getState(view.state);
  if (!st || !st.matches.length || isReading(view.state)) return 0;
  const before = view.state.doc;
  const tr = closeHistory(view.state.tr);
  for (const m of [...st.matches].reverse()) {
    if (text) tr.insertText(text, m.from, m.to); else tr.delete(m.from, m.to);
  }
  view.dispatch(tr.scrollIntoView());
  return view.state.doc === before ? 0 : st.matches.length;
}

export function clearFind(view: EditorView) {
  view.dispatch(view.state.tr.setMeta(findKey, { query: '', index: -1 }));
}

export const findInfo = (state: EditorState) => findKey.getState(state);

/** A key asked for the find bar: with the replace row, or in position order (read once by the bar). */
export let findRequest: { replace?: boolean; byPosition?: boolean } = {};
export function requestFind(req: { replace?: boolean; byPosition?: boolean }) {
  findRequest = { ...req };
  window.dispatchEvent(new CustomEvent('falcon-find'));
}
