import type { EditorState } from 'prosemirror-state';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import type { ParaStyle } from '../editor/schema';
import { readSplit, type ReadSplit } from '../editor/outline';

const ZERO_SPLIT: ReadSplit = { cards: 0, tags: 0 };
type SelResult = { style: ParaStyle; marks: Set<string>; size: number | null; selWords: number; selRead: number; selSplit: ReadSplit };
const cache = new WeakMap<EditorState, SelResult>();
let lastRange: { doc: PMNode; from: number; to: number; res: SelResult } | null = null;
const UNICODE_ALNUM = /[\p{L}\p{N}]/u;

/** What the toolbar lights up: the paragraph style at the cursor and the marks the selection fully carries. */
export function selectionState(state: EditorState): SelResult {
  const hit = cache.get(state);
  if (hit) return hit;

  const { selection, doc } = state;
  const style = selection.$from.parent.attrs.style as ParaStyle;
  if (selection.empty) {
    const ms: readonly Mark[] = state.storedMarks ?? selection.$from.marks();
    const marks = new Set<string>();
    let size: number | null = null;
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      marks.add(m.type.name);
      if (m.type.name === 'size') size = m.attrs.pt ?? null;
    }
    const res: SelResult = { style, marks, size, selWords: 0, selRead: 0, selSplit: ZERO_SPLIT };
    cache.set(state, res);
    return res;
  }
  const { from, to } = selection;
  if (lastRange && lastRange.doc === doc && lastRange.from === from && lastRange.to === to) {
    cache.set(state, lastRange.res);
    return lastRange.res;
  }
  let first = true;
  const marks = new Set<string>();
  let hasSize = false;
  let commonSize: number | null = null;
  let multipleSizes = false;
  let selWords = 0;
  let inWord = false;
  doc.nodesBetween(from, to, (n, pos) => {
    if (n.isBlock) {
      inWord = false;
      return true;
    }
    if (!n.isText) {
      // leaf nodes with leafText (image, footnote -> '\ufffc') separate words; hard_break emits ''
      if (n.type.spec.leafText) inWord = false;
      return false;
    }
    const nMarks = n.marks;
    if (first) {
      for (let i = 0; i < nMarks.length; i++) {
        const m = nMarks[i];
        const name = m.type.name;
        marks.add(name);
        if (name === 'size') { hasSize = true; commonSize = m.attrs.pt ?? null; }
      }
      if (!hasSize) { hasSize = true; commonSize = null; }
      first = false;
    } else if (marks.size > 0 || !multipleSizes) {
      if (!multipleSizes) {
        let pt: number | null = null;
        for (let i = 0; i < nMarks.length; i++) {
          if (nMarks[i].type.name === 'size') { pt = nMarks[i].attrs.pt ?? null; break; }
        }
        if (pt !== commonSize) multipleSizes = true;
      }
      if (marks.size > 0) {
        if (nMarks.length === 0) {
          marks.clear();
        } else {
          for (const name of marks) {
            let found = false;
            for (let i = 0; i < nMarks.length; i++) {
              if (nMarks[i].type.name === name) { found = true; break; }
            }
            if (!found) marks.delete(name);
          }
        }
      }
    }
    const text = n.text!;
    const start = Math.max(0, from - pos);
    const end = Math.min(text.length, to - pos);
    for (let i = start; i < end; i++) {
      const c = text.charCodeAt(i);
      if (c < 128) {
        const alnum = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
        if (alnum) { if (!inWord) { selWords++; inWord = true; } }
        else inWord = false;
      } else if (c === 0x00a0 || (c >= 0x2000 && c <= 0x206f)) {
        // NBSP and General Punctuation (curly quotes, en/em-dashes, ellipsis) are never \p{L} or \p{N}
        inWord = false;
      } else {
        const cp = c >= 0xd800 && c <= 0xdbff && i + 1 < end ? text.codePointAt(i)! : c;
        if (cp > 0xffff) i++;
        if (UNICODE_ALNUM.test(String.fromCodePoint(cp))) { if (!inWord) { selWords++; inWord = true; } }
        else inWord = false;
      }
    }
    return false;
  });
  const size = hasSize && !multipleSizes ? commonSize : null;
  const selSplit = readSplit(doc.cut(from, to));
  const selRead = selSplit.cards + selSplit.tags;
  const res: SelResult = { style, marks, size, selWords, selRead, selSplit };
  lastRange = { doc, from, to, res };
  cache.set(state, res);
  return res;
}
