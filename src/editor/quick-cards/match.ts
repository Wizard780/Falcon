/** Quick cards: the shortcut word at the caret, and which cards it matches. Pure, so it's unit tested. */
import type { EditorState } from 'prosemirror-state';
import { P, pref } from '../prefs';
import { cardText, type QuickCard } from './store';

/** The prefix that opens the ghost: Settings' value when it's 1 to 3 characters with no whitespace, else `!`. */
export function qcPrefix(): string {
  const p = pref(P.qcPrefix);
  return p.length >= 1 && p.length <= 3 && !/\s/.test(p) ? p : '!';
}

/** The word right before the caret, from the paragraph's start or the last whitespace: [from, to) in the doc. */
export function wordBefore(state: EditorState): { from: number; to: number; word: string; after: boolean } | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const $p = selection.$from;
  if (!$p.parent.isTextblock) return null;
  // the text before the caret; pictures and footnotes count as a word break
  const before = $p.parent.textBetween(0, $p.parentOffset, undefined, ' ');
  const m = /\S*$/.exec(before)!;
  if (!m[0]) return null;
  const word = m[0];
  return { from: $p.pos - word.length, to: $p.pos, word, after: $p.parentOffset < $p.parent.content.size };
}

/** A live trigger word: one that starts with `prefix` at the start of a word (`war!` mid-word never is). */
export function triggerWord(state: EditorState, prefix: string) {
  const w = wordBefore(state);
  return w && w.word.startsWith(prefix) ? w : null;
}

const texts = new WeakMap<QuickCard, string>();
const textOf = (c: QuickCard) => { let t = texts.get(c); if (t === undefined) { t = cardText(c).toLowerCase(); texts.set(c, t); } return t; };

/**
 * The cards `word` matches, best first: the exact shortcut, then shortcuts it starts (shorter first), then cards
 * whose name or tags hold every word typed after the prefix, then cards whose text does. Ties: most recently updated.
 */
export function rankCards(cards: QuickCard[], word: string, prefix: string): QuickCard[] {
  const q = word.toLowerCase();
  const rest = (q.startsWith(prefix.toLowerCase()) ? q.slice(prefix.length) : q).trim();
  const scored: [number, QuickCard][] = [];
  for (const c of cards) {
    const k = c.key.toLowerCase();
    let s = -1;
    if (k && k === q) s = 1000;
    else if (!rest) s = 10; // just the prefix: everything, newest first
    else if (k.startsWith(q)) s = 800 - (k.length - q.length);
    else if (c.name.toLowerCase().includes(rest) || c.tags.some((t) => t.toLowerCase().includes(rest))) s = 50;
    else if (textOf(c).includes(rest)) s = 20;
    if (s >= 0) scored.push([s, c]);
  }
  return scored.sort((a, b) => b[0] - a[0] || b[1].updatedAt - a[1].updatedAt).map(([, c]) => c);
}

/** The card whose whole shortcut is `word`, ignoring case. */
export const exactCard = (cards: QuickCard[], word: string) => cards.find((c) => c.key && c.key.toLowerCase() === word.toLowerCase());
