import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import type { EditorState } from 'prosemirror-state';
import { lookupsFor } from './locate';
import { normalize, type Span } from './multi';
import { LEVEL, levelOf, schema, type ParaStyle } from './schema';
import { isMarker, readView } from './read';
import { CellSelection } from './tables';

/** The four ways Save As can write the doc. Only As-Is is the document itself; the rest are copies. */
export type SaveMode = 'asis' | 'send' | 'read' | 'marked';

const level = levelOf;
const docOf = (paras: PMNode[]) => (paras.length ? schema.node('doc', null, paras) : null);

/** Send Doc: the file for the other team, without analytics (and any text under them) and undertags. */
export function sendDoc(doc: PMNode): PMNode | null {
  const keep: PMNode[] = [];
  let inAnalytic = false;
  doc.forEach((p) => {
    if (level(p) > 0) inAnalytic = p.attrs.style === 'analytic';
    if (!inAnalytic && p.attrs.style !== 'undertag') keep.push(p);
  });
  return docOf(keep);
}

/**
 * What read mode shows of these stretches of the doc, as paragraphs. Headings stay whole; in cards only the shown runs
 * stay, with one space where hidden text sat between two of them, and the body paragraphs that flow together in read
 * mode become one paragraph under the cite.
 * Read Doc (`file`) takes a card's table whole. A copy takes just the words read in it (a tag or undertag there gets a
 * line of its own, to keep its style), and keeps a line break right after a shown run, which the page draws.
 */
function readParas(doc: PMNode, spans: readonly Span[], file = false): PMNode[] {
  const view = readView(doc), L = lookupsFor(spans.length);
  const keep: PMNode[] = [];
  // the paragraph being built; `flow` when it is a run of flowing paragraphs, which later ones join
  let prev: { attrs: Record<string, unknown> | null; content: PMNode[]; flow: boolean } | null = null;
  const flush = () => { if (prev) keep.push(schema.node('paragraph', prev.attrs, prev.content)); prev = null; };
  const glue = (into: PMNode[], next: PMNode) => {
    const last = into[into.length - 1];
    if (last?.isText && next.isText && !/\s$/.test(last.text!) && !/^\s/.test(next.text!)) into.push(schema.text(' '));
    into.push(next);
  };
  for (const { from, to } of spans) {
    /** The part of a paragraph (at `pos`) that's in the stretch and shows; no `shown` means all that Read mode draws. */
    const add = (para: PMNode, pos: number, shown: boolean[] | null, flow: boolean) => {
      const runs: PMNode[] = [];
      let gap: PMNode | null = null; // the first hidden node after a shown run
      para.forEach((n, offset, j) => {
        const a = Math.max(0, from - pos - 1 - offset), b = Math.min(n.nodeSize, to - pos - 1 - offset);
        if (a >= b) return;
        if (!shown && undrawn(n)) return;
        if (shown && !shown[j]) { if (runs.length) gap ??= n; return; }
        const run = n.isText ? n.cut(a, b) : n;
        if (!file && gap?.type === schema.nodes.hard_break) runs.push(gap, run);
        else if (gap) glue(runs, run);
        else runs.push(run);
        gap = null;
      });
      // a stretch that stops short of this line's first word takes the line break before it, and one that starts past its last word the one after
      if (!runs.length && !((shown ? shown.includes(true) : para.content.content.some((n) => n.isText)) && (from <= pos || to >= pos + para.nodeSize))) return;
      // on screen a flowing paragraph is inline: it starts a new line after the cite, and the next ones join it
      // only the paragraph boundary gets a space: runs within the paragraph already carry their own spacing
      if (flow && prev?.flow) { if (runs.length) glue(prev.content, runs[0]); prev.content.push(...runs.slice(1)); return; }
      flush();
      prev = { attrs: flow ? null : para.attrs, content: runs, flow }; // flowing text starts flush left on screen, indent or not
    };
    L.nodesBetween(doc, from, to, (node, pos, _parent, i) => {
      const { heading, shown, flow, table } = view[i];
      if (table && !file) {
        node.forEach((row, rowAt, r) => {
          if (table.keepParas) flush(); // each row is a line of its own then
          row.forEach((cell, cellAt, c) => cell.forEach((para, paraAt, k) => {
            const read = table.rows[r].cells[c].paras[k], at = pos + rowAt + cellAt + paraAt + 3;
            if (read && at < to && from < at + para.nodeSize) add(para, at, read.heading ? null : read.shown, para.attrs.style === 'normal');
          }));
        });
      } else if (heading) {
        flush();
        keep.push(node.cut(Math.max(0, from - pos - 1), Math.min(node.content.size, to - pos - 1)));
      } else add(node, pos, shown, flow);
      return false;
    });
    flush(); // separate stretches don't run together
  }
  return keep;
}

/** Read Doc: what read mode shows, as a file. */
export const readDoc = (doc: PMNode) => docOf(readParas(doc, [{ from: 0, to: doc.content.size }], true));

/** Read mode draws no pictures or footnotes, even in what it shows whole. */
const undrawn = (n: PMNode) => n.type === schema.nodes.image || n.type === schema.nodes.footnote;
function drawn(content: Fragment): Fragment {
  const out: PMNode[] = [];
  content.forEach((n) => { if (!undrawn(n)) out.push(n.isLeaf ? n : n.copy(drawn(n.content))); });
  return Fragment.from(out);
}

/** What copying these stretches takes in read mode. */
export const readCopy = (doc: PMNode, spans: readonly Span[]) => drawn(Fragment.from(readParas(doc, spans)));

/** What a copy takes in read mode: the part of the selection it shows, or nothing if there are no words in that. Where all of it shows, it's any other copy. */
export function readSlice({ doc, selection }: EditorState): Slice {
  const all = selection.content(), view = readView(doc), { ranges, $to } = selection;
  const whole = ranges.every((r) => view.slice(r.$from.index(0), r.$to.indexAfter(0)).every((p) => p.heading && !p.table));
  const cells = selection instanceof CellSelection, edge = cells ? 2 : 0; // a cell's edge and its row's: cells next to each other are one stretch, as on the page
  const spans = normalize(ranges.map((r) => ({ from: r.$from.pos - edge, to: r.$to.pos + edge })), doc.content.size);
  let took = whole ? drawn(all.content) : readCopy(doc, spans);
  if (spans.length > 1) took = Fragment.from(took.content.filter((n) => n.content.size)); // only lines with something selected, like any copy of several stretches
  if (!took.textBetween(0, took.size)) return Slice.empty; // no words, just the empty lines a hidden picture or a line's end leaves
  if (whole) return new Slice(took, all.openStart, all.openEnd);
  // a tag (or another line with its own look) is a whole line once selected text, not cells, runs on past it, even into text that isn't on the page
  const last = took.lastChild!;
  if (!cells && all.openEnd && last.isTextblock && last.attrs.style !== 'normal' && !readCopy(doc, [{ from: $to.before(), to: $to.after() }]).size) took = took.addToEnd(schema.node('paragraph'));
  // open at its ends if the selection was, so a few words still paste into a line
  const open = (n: PMNode | null, depth: number) => (n?.isTextblock ? Math.min(depth, 1) : 0);
  return new Slice(took, open(took.firstChild, all.openStart), open(took.lastChild, all.openEnd));
}

/** Red as marking counts it: #FF0000, or the marker color Settings picks. */
const isRed = (n: PMNode) => isMarker(n.marks);
/**
 * A card (a tag or analytic and the paragraphs under it) is marked when all of its text is red: marking
 * a card turns the whole thing red. A red "Marked 3:15" reading stamp in an otherwise black card is not.
 */
const isMarkedCard = (card: PMNode[]) => {
  let any = false, all = true;
  // undertags are the user's own notes: they don't decide whether the card is marked
  for (const p of card) if (p.attrs.style !== 'undertag') p.forEach((n) => { if (n.isText && n.text!.trim()) { any = true; if (!isRed(n)) all = false; } });
  return any && all;
};

/**
 * Marked Doc: only the marked cards (all their text red), under the pocket, hat and block headings they sit
 * in. Headings with no marked card below them, and anything outside a card, are left out.
 */
export function markedDoc(doc: PMNode): PMNode | null {
  const paras: PMNode[] = [];
  doc.forEach((p) => paras.push(p));
  const keep: PMNode[] = [];
  const heads: PMNode[] = []; // the pocket/hat/block path above the current spot, not yet written
  for (let i = 0; i < paras.length; i++) {
    const l = level(paras[i]);
    if (l === 0) continue; // text outside any card
    if (l < 4) {
      while (heads.length && level(heads[heads.length - 1]) >= l) heads.pop();
      heads.push(paras[i]);
      continue;
    }
    let end = i + 1;
    while (end < paras.length && level(paras[end]) === 0) end++;
    const card = paras.slice(i, end);
    if (isMarkedCard(card)) {
      // write the heading path once: heads already written are cleared from the list
      keep.push(...heads.splice(0));
      keep.push(...card);
    }
    i = end - 1;
  }
  return docOf(keep);
}

/** The name a Save As copy gets: `prefix` in front, unless the name already starts with it (saving SEND_x as a send doc again). */
export function copyName(mode: SaveMode, name: string, prefix: string): string {
  return mode === 'asis' || !prefix || name.startsWith(prefix) ? name : prefix + name;
}

export function docForMode(doc: PMNode, mode: SaveMode): PMNode | null {
  return mode === 'send' ? sendDoc(doc) : mode === 'read' ? readDoc(doc) : mode === 'marked' ? markedDoc(doc) : doc;
}
