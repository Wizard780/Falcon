import type { EditorState } from 'prosemirror-state';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import type { ParaStyle } from '../editor/schema';
import { readSplit, type ReadSplit } from '../editor/outline';

const NON_ASCII = /[^\x00-\x7f]/;
const WORD_RE = /[\p{L}\p{N}]+/gu;
function countAlnumWords(s: string): number {
  if (!s) return 0;
  if (NON_ASCII.test(s)) return (s.match(WORD_RE) ?? []).length;
  let n = 0, inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const alnum = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (alnum) { if (!inWord) { n++; inWord = true; } }
    else inWord = false;
  }
  return n;
}

const ZERO_SPLIT: ReadSplit = { cards: 0, tags: 0 };
type SelResult = { style: ParaStyle; marks: Set<string>; size: number | null; selWords: number; selRead: number; selSplit: ReadSplit };
let lastRange: { doc: PMNode; from: number; to: number; res: SelResult } | null = null;

/** What the toolbar lights up: the paragraph style at the cursor and the marks the selection fully carries. */
export function selectionState(state: EditorState): SelResult {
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
    return { style, marks, size, selWords: 0, selRead: 0, selSplit: ZERO_SPLIT };
  }
  if (lastRange && lastRange.doc === doc && lastRange.from === selection.from && lastRange.to === selection.to) {
    return lastRange.res;
  }
  let first = true;
  let marks = new Set<string>();
  let size: number | null = null;
  let sizeMixed = false;
  let hasSize = false;
  doc.nodesBetween(selection.from, selection.to, (n) => {
    if (!n.isText) return true;
    const ms = n.marks;
    let pt: number | null = null;
    if (first) {
      for (let i = 0; i < ms.length; i++) {
        const name = ms[i].type.name;
        marks.add(name);
        if (name === 'size') pt = ms[i].attrs.pt ?? null;
      }
      first = false;
    } else {
      for (let i = 0; i < ms.length; i++) if (ms[i].type.name === 'size') { pt = ms[i].attrs.pt ?? null; break; }
      if (marks.size) {
        for (const m of marks) {
          let found = false;
          for (let i = 0; i < ms.length; i++) if (ms[i].type.name === m) { found = true; break; }
          if (!found) marks.delete(m);
        }
      }
    }
    if (!hasSize) { size = pt; hasSize = true; }
    else if (pt !== size) sizeMixed = true;
    return false;
  });
  if (sizeMixed) size = null;
  const selWords = countAlnumWords(doc.textBetween(selection.from, selection.to, ' '));
  const selSplit = readSplit(doc.cut(selection.from, selection.to));
  const selRead = selSplit.cards + selSplit.tags;
  const res: SelResult = { style, marks, size, selWords, selRead, selSplit };
  lastRange = { doc, from: selection.from, to: selection.to, res };
  return res;
}
