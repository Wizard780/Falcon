import type { EditorState } from 'prosemirror-state';
import type { Mark } from 'prosemirror-model';
import type { ParaStyle } from '../editor/schema';

type SelectionInfo = { style: ParaStyle; marks: Set<string>; size: number | null; selWords: number };
const cache = new WeakMap<EditorState, SelectionInfo>();
const UNICODE_ALNUM = /[\p{L}\p{N}]/u;

/** What the toolbar lights up: the paragraph style at the cursor and the marks the selection fully carries. */
export function selectionState(state: EditorState): SelectionInfo {
  const hit = cache.get(state);
  if (hit) return hit;

  const { selection } = state;
  const style = selection.$from.parent.attrs.style as ParaStyle;
  let marks: Set<string>;
  let size: number | null = null;
  let selWords = 0;
  if (selection.empty) {
    const ms: readonly Mark[] = state.storedMarks ?? selection.$from.marks();
    marks = new Set(ms.map((m) => m.type.name));
    size = ms.find((m) => m.type.name === 'size')?.attrs.pt ?? null;
  } else {
    let first = true;
    marks = new Set();
    let hasSize = false;
    let commonSize: number | null = null;
    let multipleSizes = false;
    let inWord = false;
    const { from, to } = selection;
    state.doc.nodesBetween(from, to, (n, pos) => {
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
    size = hasSize && !multipleSizes ? commonSize : null;
  }
  const result: SelectionInfo = { style, marks, size, selWords };
  cache.set(state, result);
  return result;
}
