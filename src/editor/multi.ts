import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { Plugin, Selection, SelectionRange, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import type { Mappable } from 'prosemirror-transform';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { lookupsFor, MANY } from './locate';

export type Span = { from: number; to: number };

/**
 * Several separate stretches selected at once (Ctrl/Cmd-click). Formatting commands act on every
 * stretch because they iterate `selection.ranges`. The browser only draws the last stretch, so
 * the others are drawn by the plugin below.
 */
export class MultiSelection extends Selection {
  constructor(ranges: SelectionRange[]) {
    const last = ranges[ranges.length - 1];
    // anchor/head follow the most recent stretch, which is the one the browser shows
    super(last.$from, last.$to, ranges);
  }

  static create(doc: PMNode, spans: Span[]): Selection {
    const clean = normalize(spans.filter((s) => s.to > s.from), doc.content.size);
    if (!clean.length) return TextSelection.create(doc, Math.min(spans[spans.length - 1]?.from ?? 1, doc.content.size));
    if (clean.length === 1) return TextSelection.create(doc, clean[0].from, clean[0].to);
    const L = lookupsFor(clean.length);
    return new MultiSelection(clean.map((s) => new SelectionRange(L.resolve(doc, s.from), L.resolve(doc, s.to))));
  }

  get spans(): Span[] {
    return this.ranges.map((r) => ({ from: r.$from.pos, to: r.$to.pos }));
  }

  map(doc: PMNode, mapping: Mappable): Selection {
    return MultiSelection.create(doc, this.spans.map((s) => ({ from: mapping.map(s.from, 1), to: mapping.map(s.to, -1) })));
  }

  eq(other: Selection): boolean {
    if (!(other instanceof MultiSelection) || other.ranges.length !== this.ranges.length) return false;
    return this.ranges.every((r, i) => r.$from.pos === other.ranges[i].$from.pos && r.$to.pos === other.ranges[i].$to.pos);
  }

  /** Copy/cut: the stretches stitched together in document order, one paragraph each. */
  content(): Slice {
    const doc = this.$anchor.doc;
    const paras: PMNode[] = [], L = lookupsFor(this.ranges.length);
    for (const s of [...this.spans].sort((a, b) => a.from - b.from)) {
      L.nodesBetween(doc, s.from, s.to, (node, pos) => {
        if (!node.isTextblock) return true;
        const a = Math.max(s.from, pos + 1) - pos - 1;
        const b = Math.min(s.to, pos + 1 + node.content.size) - pos - 1;
        if (b > a) paras.push(node.copy(node.content.cut(a, b)));
        return false;
      });
    }
    return new Slice(Fragment.from(paras), 0, 0);
  }

  /** Typing or pasting over several stretches: delete them all and put the new content at the last one. */
  replace(tr: Transaction, content = Slice.empty) {
    const spans = [...this.spans].sort((a, b) => b.from - a.from);
    const last = this.spans[this.spans.length - 1];
    for (const s of spans) if (s !== last && !(s.from === last.from && s.to === last.to)) tr.delete(s.from, s.to);
    const from = tr.mapping.map(last.from), to = tr.mapping.map(last.to);
    tr.replaceRange(from, to, content);
    // the cursor goes after the new content, searching back into it when it ends inline, as ProseMirror's own selections do
    let end: PMNode | null = content.content.lastChild, parent: PMNode | null = null;
    for (let i = 0; i < content.openEnd; i++) { parent = end; end = end?.lastChild ?? null; }
    tr.setSelection(Selection.near(tr.doc.resolve(tr.mapping.map(last.to)), (end ? end.isInline : parent?.isTextblock) ? -1 : 1));
  }

  /** Typing, F2, a footnote or a picture: ProseMirror inserts nodes through here, not `replace`. */
  replaceWith(tr: Transaction, node: PMNode) {
    this.replace(tr, new Slice(Fragment.from(node), 0, 0));
  }

  toJSON() {
    return { type: 'falcon-multi', spans: this.spans };
  }

  static fromJSON(doc: PMNode, json: { spans: Span[] }) {
    return MultiSelection.create(doc, json.spans);
  }
}
try { Selection.jsonID('falcon-multi', MultiSelection); } catch { /* this file ran twice (a test that resets its modules): the first one stays */ }

/** Sorted, merged, clamped spans. */
export function normalize(spans: Span[], size: number): Span[] {
  const s = spans.map((x) => ({ from: Math.max(0, Math.min(x.from, size)), to: Math.max(0, Math.min(x.to, size)) })).filter((x) => x.to > x.from);
  s.sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const x of s) {
    const last = out[out.length - 1];
    if (last && x.from <= last.to) last.to = Math.max(last.to, x.to);
    else out.push({ ...x });
  }
  return out;
}

/** The selection's stretches as plain spans (one for an ordinary selection). */
export function spansOf(sel: Selection): Span[] {
  return sel instanceof MultiSelection ? sel.spans : sel.empty ? [] : [{ from: sel.from, to: sel.to }];
}

const multiDeco = (from: number, to: number) => Decoration.inline(from, to, { class: 'f-multisel' });
/** How the stretches were always drawn: ProseMirror builds the set. */
const drawAll = (doc: PMNode, spans: Span[]) => DecorationSet.create(doc, spans.map((s) => multiDeco(s.from, s.to)));

type Parts = (local: Decoration[], children: (number | DecorationSet)[]) => DecorationSet;
/** ProseMirror's private DecorationSet constructor, the one DecorationSet.create ends in. */
const fromParts: Parts = (local, children) => new (DecorationSet as unknown as new (local: Decoration[], children: (number | DecorationSet)[]) => DecorationSet)(local, children);
/** null until the first big selection; then whether building from parts still gives what DecorationSet.create gives. */
let partsWork: boolean | null = null;
export const decorationPartsWork = () => partsWork;

/** What DecorationSet.create builds, paragraph by paragraph: each paragraph's set from DecorationSet.create, joined from parts. */
function byParagraph(doc: PMNode, spans: Span[], make: Parts): DecorationSet | null {
  const local: Decoration[] = [], children: (number | DecorationSet)[] = [];
  let k = 0;
  doc.forEach((child, start) => {
    const end = start + child.nodeSize, inside: Decoration[] = [];
    for (; k < spans.length && spans[k].from < end; k++) {
      const s = spans[k];
      // what lies wholly inside a node goes in its subtree, offsets from its content; the rest stays at the top
      if (!child.isLeaf && s.from > start && s.to < end) inside.push(multiDeco(s.from - start - 1, s.to - start - 1));
      else if (s.from < s.to) local.push(multiDeco(s.from, s.to));
    }
    if (inside.length) { const sub = DecorationSet.create(child, inside); if (sub !== DecorationSet.empty) children.push(start, end, sub); }
  });
  for (; k < spans.length; k++) if (spans[k].from < spans[k].to) local.push(multiDeco(spans[k].from, spans[k].to));
  local.sort((a, b) => a.from - b.from || a.to - b.to);
  if (!local.length && !children.length) return DecorationSet.empty;
  try { return make(local, children); } catch { return null; }
}

/** A set as the public API shows it: every decoration, and each top-level node's own, up to position `upTo`. */
function seen(set: DecorationSet, doc: PMNode, upTo: number): string {
  const list = (s: DecorationSet) => s.find().map((d) => `${d.from}-${d.to}`).sort().join(',');
  let out = list(set);
  doc.forEach((child, start) => { if (start <= upTo) { const sub = set.forChild(start, child); out += `|${start}:${sub instanceof DecorationSet ? list(sub) : '?'}`; } });
  return out;
}

/**
 * Draws a multi-selection: DecorationSet.create(doc, a decoration per stretch), as always, for an ordinary one. With many
 * stretches that checks every stretch against every paragraph (45k stretches in a 16k-paragraph file took a second
 * at each change), so the set is built paragraph by paragraph instead. The first time, a small case is built both ways
 * and compared; every time, the result must hold each stretch. Anything unexpected and it is DecorationSet.create again.
 */
export function drawSpans(doc: PMNode, spans: Span[], make: Parts = fromParts): DecorationSet {
  const real = make === fromParts;
  if (spans.length <= MANY || (real && partsWork === false)) return drawAll(doc, spans);
  if (!real || partsWork === null) {
    const few = spans.slice(0, MANY + 1), upTo = few[few.length - 1].to;
    const ours = byParagraph(doc, few, make);
    const same = !!ours && ours instanceof DecorationSet && seen(ours, doc, upTo) === seen(drawAll(doc, few), doc, upTo);
    if (real) partsWork = same;
    if (!same) return drawAll(doc, spans);
  }
  const set = byParagraph(doc, spans, make);
  const want = spans.filter((s) => s.from < s.to).map((s) => `${s.from}-${s.to}`).sort().join(',');
  if (!set || !(set instanceof DecorationSet) || set.find().map((d) => `${d.from}-${d.to}`).sort().join(',') !== want) {
    if (real) partsWork = false;
    return drawAll(doc, spans);
  }
  return set;
}

/** Draws every stretch of a multi-selection (the browser can only show one). */
export const multiSelectionPlugin = new Plugin({
  props: {
    decorations(state: EditorState) {
      if (!(state.selection instanceof MultiSelection)) return null;
      return drawSpans(state.doc, state.selection.spans);
    },
    handleKeyDown(view, ev) {
      const sel = view.state.selection;
      if (!(sel instanceof MultiSelection)) return false;
      if (ev.key === 'Escape' || ev.key.startsWith('Arrow') || ev.key === 'Home' || ev.key === 'End') {
        // leaving a multi-selection: collapse onto the last stretch, then let the key move from there
        const last = sel.spans[sel.spans.length - 1];
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, last.from, last.to)));
        return ev.key === 'Escape';
      }
      if (ev.key === 'Backspace' || ev.key === 'Delete') {
        const tr = view.state.tr;
        for (const s of [...sel.spans].sort((a, b) => b.from - a.from)) tr.delete(s.from, s.to);
        view.dispatch(tr.scrollIntoView());
        return true;
      }
      return false;
    },
  },
});
