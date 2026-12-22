import { Fragment, type Mark, type MarkType, type Node as PMNode } from 'prosemirror-model';
import { EditorState, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import { cardAround, cardAt, condense, dictionary, isHeading, shrink } from '../commands';
import { fixLigatures, LOCKED as NO_TOUCH, planRepair } from '../pdf-repair';
import { HIGHLIGHTS, schema } from '../schema';
import { P, pref } from '../prefs';
import { readSetting, type SettingSpec } from '../tools';
import { bodySelection, editing, posOf } from './scope';
import { bulkMarks, type MarkEdit } from '../bulk-marks';

const M = schema.marks;
const para = (style: string, text: string) => schema.nodes.paragraph.create({ style }, text ? schema.text(text) : null);

/** Run `cmd` on `doc` with `from`..`to` selected, adding its steps to `tr` (so a composed tool is one undo step). */
function replay(cmd: Command, doc: PMNode, from: number, to: number, tr: Transaction) {
  const s = EditorState.create({ doc, selection: TextSelection.create(doc, from, to) });
  return cmd(s, (t) => t.steps.forEach((step) => tr.step(step)));
}

// Settings can change both lines (CardMirror's condense markers), and a blank box means the default
const marker = (p: typeof P.condensePause) => pref(p).trim() || p.default;

/**
 * Condense With Warning: merge the body paragraphs the selection touches into one, between plain
 * pause and resume lines, so a reader knows the break was cut. With `andShrink`, the merged text's
 * unread words also shrink (the markers stay full size, so they stay readable).
 */
export function condenseWithWarning(andShrink: boolean): Command {
  return editing((state, dispatch) => {
    const b = bodySelection(state);
    if (!b) return false;
    if (!dispatch) return true;
    const a = posOf(state.doc, b.first), z = posOf(state.doc, b.last + 1);
    const tr = state.tr;
    replay(condense('merge'), state.doc, a + 1, z - 1, tr);
    const from = tr.mapping.map(a), to = tr.mapping.map(z);
    if (andShrink && to - from > 2) replay(shrink, tr.doc, from + 1, to - 1, tr);
    tr.insert(to, para('normal', marker(P.condenseResume))).insert(from, para('normal', marker(P.condensePause)));
    dispatch(tr);
    return true;
  });
}

export const undertagQuotes: SettingSpec = {
  section: 'Card tools', kind: 'toggle', default: false, key: 'falcon.extractUndertag.quotes',
  label: 'Extract Undertag wraps the text in quotes',
};

/** Extract Undertag: the selected text, on one line, becomes a new undertag under the tag (below any others). */
export const extractUndertag: Command = editing((state, dispatch) => {
  const sel = state.selection;
  if (sel.empty || sel.$from.depth < 1) return false;
  const card = cardAt(state.doc, sel.from);
  if (!card || state.doc.child(card.head).attrs.style !== 'tag' || sel.to > posOf(state.doc, card.end)) return false;
  const raw = state.doc.textBetween(sel.from, sel.to, ' ', ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  if (!dispatch) return true;
  let after = card.head;
  for (let i = card.start; i < card.end; i++) if (state.doc.child(i).attrs.style === 'undertag') after = i;
  const at = posOf(state.doc, after + 1);
  const node = para('undertag', readSetting(undertagQuotes) ? `"${raw}"` : raw);
  const tr = state.tr.insert(at, node);
  dispatch(tr.setSelection(TextSelection.create(tr.doc, at + node.nodeSize - 1)).scrollIntoView());
  return true;
});

/**
 * Alt-Shift-F8, Extract Card: the selected body text, under copies of the card's tag and cite, as a new card
 * right below this one. The source card, the selection and the scroll position all stay as they were.
 */
export const extractCard: Command = editing((state, dispatch) => {
  const b = bodySelection(state);
  if (!b) return false;
  if (!dispatch) return true;
  const { doc, selection: sel } = state;
  const nodes = [doc.child(b.card.head)];
  if (b.card.cite !== null) nodes.push(doc.child(b.card.cite));
  for (let i = b.first; i <= b.last; i++) {
    const p = doc.child(i), start = posOf(doc, i) + 1;
    const cut = p.copy(p.content.cut(Math.max(0, sel.from - start), Math.min(p.content.size, sel.to - start)));
    if (cut.content.size) nodes.push(cut);
  }
  const tr = state.tr.insert(posOf(doc, b.card.end), Fragment.fromArray(nodes));
  dispatch(tr.setSelection(sel.map(tr.doc, tr.mapping)));
  return true;
});

/** Swap one color mark for another over a range, run by run. Null when nothing in the range had `type`. */
function convert(state: EditorState, from: number, to: number, type: MarkType, swap: (m: Mark, marks: readonly Mark[]) => Mark | null) {
  const edits: MarkEdit[] = [];
  state.doc.nodesBetween(from, to, (node, pos) => {
    const m = node.isText ? type.isInSet(node.marks) : undefined;
    if (!m) return true;
    const run = { from: Math.max(from, pos), to: Math.min(to, pos + node.nodeSize) };
    edits.push({ ...run, mark: type, add: false });
    const next = swap(m, node.marks);
    if (next) edits.push({ ...run, mark: next, add: true });
    return true;
  });
  const tr = bulkMarks(state.tr, edits);
  return tr.docChanged ? tr : null;
}

/** The light gray that locked and referenced highlighting turns into. */
export const LOCKED = '#C0C0C0';

/**
 * Lock Highlighting: highlights become a light-gray background, in place, freeing the highlight layer for a
 * new pass. No selection locks the card at the cursor, never a whole pocket, hat or block. A background
 * already there stays.
 */
export const lockHighlighting: Command = editing((state, dispatch) => {
  let { from, to } = state.selection;
  if (state.selection.empty) {
    const c = cardAt(state.doc, from);
    if (!c) return false;
    from = posOf(state.doc, c.head);
    to = posOf(state.doc, c.end);
  }
  const tr = convert(state, from, to, M.highlight, (_m, marks) => (M.shading.isInSet(marks) ? null : M.shading.create({ color: LOCKED })));
  if (!tr) return false;
  dispatch?.(tr);
  return true;
});

/** Highlight to Background: the selection's highlights become a background of the same color. */
export const highlightToBackground: Command = editing((state, dispatch) => {
  const { from, to, empty } = state.selection;
  const tr = !empty && convert(state, from, to, M.highlight, (m) => M.shading.create({ color: HIGHLIGHTS[m.attrs.color] ?? HIGHLIGHTS.yellow }));
  if (!tr) return false;
  dispatch?.(tr);
  return true;
});

const rgb = (hex: string) => {
  const h = /^#?([0-9a-f]{6})$/i.exec(hex)?.[1] ?? 'D9D9D9';
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
};
/** The Word highlight color closest to a background color (highlights only come in Word's 15). */
export function nearestHighlight(hex: string): string {
  const [r, g, b] = rgb(hex);
  let best = 'yellow', bestD = Infinity;
  for (const [name, css] of Object.entries(HIGHLIGHTS)) {
    const [r2, g2, b2] = rgb(css);
    const d = (r - r2) ** 2 + (g - g2) ** 2 + (b - b2) ** 2;
    if (d < bestD) { best = name; bestD = d; }
  }
  return best;
}

/** Background to Highlight: the selection's backgrounds become the nearest highlight color. */
export const backgroundToHighlight: Command = editing((state, dispatch) => {
  const { from, to, empty } = state.selection;
  const tr = !empty && convert(state, from, to, M.shading, (m) => M.highlight.create({ color: nearestHighlight(m.attrs.color) }));
  if (!tr) return false;
  dispatch?.(tr);
  return true;
});

/**
 * Repair PDF text: in the selection's paragraphs (or the card's, or the lines before the first heading), join the
 * words a PDF hyphenated across lines, take out its running headers and page numbers, and turn ﬁ and ﬂ into letters.
 * Each paragraph is a PDF line (a plain paste makes one per line). Edits go in place, so formatting stays on the words.
 */
export const repairPdf: Command = (state, dispatch) => {
  const doc = state.doc, sel = state.selection;
  let first: number, end: number;
  if (!sel.empty) {
    first = doc.resolve(sel.from).index(0);
    end = Math.min(doc.resolve(sel.to).index(0) + 1, doc.childCount);
  } else {
    const c = cardAround(doc, sel.from);
    if (c) [first, end] = [c.start, c.end];
    else { first = 0; end = 0; while (end < doc.childCount && !isHeading(doc.child(end))) end++; }
  }
  const raw: string[] = [], pos: number[] = [];
  for (let i = first; i < end; i++) {
    const n = doc.child(i);
    pos.push(posOf(doc, i));
    // every card's cite stays as it is (the range can span cards)
    raw.push(n.isTextblock && !isHeading(n) && cardAt(doc, pos[pos.length - 1] + 1)?.cite !== i ? n.textBetween(0, n.content.size, undefined, '\uFFFC') : NO_TOUCH);
  }
  const { drop, join, next } = planRepair(raw.map(fixLigatures), dictionary());
  const tr = state.tr;
  // last to first: an index's own position is still the original one; later ones go through the mapping
  for (let i = raw.length - 1; i >= 0; i--) {
    const node = doc.child(first + i);
    if (drop[i]) { tr.delete(pos[i], pos[i] + node.nodeSize); continue; }
    if (!join[i]) continue;
    const j = next[i], lead = raw[j].length - raw[j].trimStart().length;
    const from = pos[i] + 1 + raw[i].trimEnd().length - (join[i] === 'cut' ? 1 : 0);
    tr.delete(from, tr.mapping.map(pos[j]) + 1 + lead);
  }
  // ligatures and stray soft hyphens, in what's left of the range
  const to = tr.mapping.map(pos[pos.length - 1] + doc.child(end - 1).nodeSize), at = tr.mapping.map(pos[0]);
  const fixes: [number, string][] = [];
  tr.doc.nodesBetween(at, to, (n, p) => {
    if (n.isText) for (const m of n.text!.matchAll(/[\uFB00-\uFB06\u00AD]/g)) fixes.push([p + m.index!, fixLigatures(m[0]).replace('\u00AD', '')]);
  });
  for (const [p, rep] of fixes.reverse()) rep ? tr.insertText(rep, p, p + 1) : tr.delete(p, p + 1);
  if (!tr.docChanged) return false;
  if (dispatch) dispatch(tr.scrollIntoView());
  return true;
};
