/**
 * Where a quick card lands, and the transaction that puts it there.
 * - One paragraph is a text snippet: its words go in at the caret ({cursor} is where the caret ends, {date} today).
 * - More is a card: it replaces the line when the line holds nothing but the shortcut; otherwise it goes after the
 *   card or section the caret is in (down to the next heading), never splitting it.
 * The typed shortcut comes out. The history group is closed first and after, so one Mod-Z takes just the card back
 * out and leaves the shortcut there.
 */
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { Selection, TextSelection, type EditorState, type Transaction } from 'prosemirror-state';
import { closeHistory } from 'prosemirror-history';
import { levelOf, schema } from '../schema';
import { cardContent, type QuickCard } from './store';

/** Transaction meta: what to wash with the accent for a moment ([from, to), whole blocks or inline). */
export const WASH_META = 'qcWash';
export type Wash = { from: number; to: number; inline: boolean };

/** Today as the snippet's {date}: "Nov 30, 2026". */
export const today = (d = new Date()) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** Where a card goes after the section child `i` sits in: before the next heading (or the doc's end), and before the
 *  blank lines that end the section, so the card follows its last words and the blank stays below it. */
export function sectionEnd(doc: PMNode, i: number): number {
  let end = i + 1;
  while (end < doc.childCount && !levelOf(doc.child(end))) end++;
  while (end > i + 1 && isBlank(doc.child(end - 1))) end--;
  return end;
}
const isBlank = (n: PMNode) => n.type === schema.nodes.paragraph && !n.content.size;

/** The card's content with {date} filled in, and where {cursor} was (an offset into its first paragraph's content), when it was there. */
function filled(card: QuickCard): { content: Fragment; cursor: number | null } | null {
  const f = cardContent(card);
  if (!f) return null;
  let cursor: number | null = null;
  const date = today();
  const fix = (para: PMNode, first: boolean): PMNode => {
    const kids: PMNode[] = [];
    let off = 0;
    para.forEach((n) => {
      if (!n.isText) { kids.push(n); off += n.nodeSize; return; }
      let t = n.text!.replace(/\{date\}/g, date);
      const c = t.indexOf('{cursor}');
      if (c >= 0) { if (first && cursor === null) cursor = off + c; t = t.replace(/\{cursor\}/g, ''); }
      if (t) { kids.push(schema.text(t, n.marks)); off += t.length; }
    });
    return para.type === schema.nodes.paragraph ? para.copy(Fragment.from(kids)) : para;
  };
  const out: PMNode[] = [];
  f.forEach((n, _o, i) => out.push(n.isTextblock ? fix(n, f.childCount === 1 && i === 0) : n));
  return { content: Fragment.from(out), cursor };
}

/** Is it a text snippet (one paragraph, whose words go in at the caret)? */
export const isSnippet = (card: QuickCard) => { const f = cardContent(card); return !!f && f.childCount === 1 && f.child(0).type === schema.nodes.paragraph; };

/**
 * Where a card (not a snippet) would land with the shortcut [from, to) taken out:
 * `replace` the line at `pos` (it holds nothing else), or go in `after` the section, at top-level position `pos`.
 */
export function landing(state: EditorState, from: number, to: number): { kind: 'replace' | 'after'; pos: number } {
  const { doc } = state;
  const $f = doc.resolve(from), para = $f.parent;
  const i = $f.index(0);
  const a = from - $f.start(), b = to - $f.start();
  const rest = para.textBetween(0, a, undefined, ' ') + para.textBetween(b, para.content.size, undefined, ' ');
  // nothing else on the line: no other words, and no picture or footnote either
  if ($f.depth === 1 && !rest.trim() && para.content.size === to - from) return { kind: 'replace', pos: $f.before(1) };
  // counted from the caret's own block, not the doc's start: this runs on every keystroke while the ghost shows
  const end = sectionEnd(doc, i);
  let pos = $f.after(1);
  for (let k = i + 1; k < end; k++) pos += doc.child(k).nodeSize;
  return { kind: 'after', pos };
}

/** Put `card` in for the shortcut at [from, to) (from === to: no shortcut, the command center's insert at the caret).
 *  `space`: it came from typing space after the shortcut, which a snippet keeps after its words. */
export function landCard(state: EditorState, card: QuickCard, from: number, to: number, space = false): Transaction | null {
  const fill = filled(card);
  if (!fill) return null;
  const { content, cursor } = fill;
  // its own undo step, and nothing typed after it joins that step: prevTime 0 starts a new group for the next edit
  const tr = closeHistory(state.tr).setTime(0);
  const $f = state.doc.resolve(from);
  if (!$f.parent.isTextblock) return null;
  if (isSnippet(card)) {
    const line = content.child(0);
    const emptied = $f.parent.content.size === to - from && $f.parent.type === schema.nodes.paragraph;
    tr.replaceWith(from, to, line.content);
    let end = from + line.content.size;
    if (space && cursor === null) { tr.insertText(' ', end); end += 1; }
    // a styled line (a tag, an analytic) typed on an empty line takes its style
    if (emptied && line.attrs.style !== 'normal') tr.setNodeMarkup($f.before(), undefined, { ...$f.parent.attrs, style: line.attrs.style, indent: line.attrs.indent });
    tr.setSelection(TextSelection.create(tr.doc, cursor === null ? end : from + cursor));
    return tr.setMeta(WASH_META, { from, to: from + line.content.size, inline: true } satisfies Wash).scrollIntoView();
  }
  const land = landing(state, from, to);
  let at: number;
  if (land.kind === 'replace') {
    tr.replaceWith(land.pos, land.pos + state.doc.nodeAt(land.pos)!.nodeSize, content);
    at = land.pos;
  } else {
    // the shortcut out, and the space it leaves doubled with it
    const para = $f.parent, start = $f.start();
    const before = from > start ? para.textBetween(from - start - 1, from - start) : '';
    const after = to - start < para.content.size ? para.textBetween(to - start, to - start + 1) : '';
    if (to > from) tr.delete(before === ' ' && (after === ' ' || after === '') ? from - 1 : from, to);
    at = tr.mapping.map(land.pos);
    tr.insert(at, content);
  }
  const end = at + content.size;
  // a line to keep typing on after a card that ends the file
  if (end === tr.doc.content.size) tr.insert(end, schema.nodes.paragraph.create());
  tr.setSelection(Selection.near(tr.doc.resolve(end), -1));
  return tr.setMeta(WASH_META, { from: at, to: end, inline: false } satisfies Wash).scrollIntoView();
}
