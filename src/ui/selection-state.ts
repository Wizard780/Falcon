import type { EditorState } from 'prosemirror-state';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import type { ParaStyle } from '../editor/schema';
import { readSplit, type ReadSplit } from '../editor/outline';

type SelResult = { style: ParaStyle; marks: Set<string>; size: number | null };
const cache = new WeakMap<EditorState, SelResult>();
const lastRange = new WeakMap<PMNode, { from: number; to: number; res: SelResult }>(); // each doc's last range: a closed file's doc isn't held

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
    const res: SelResult = { style, marks, size };
    cache.set(state, res);
    return res;
  }
  const { from, to } = selection;
  const last = lastRange.get(doc);
  if (last && last.from === from && last.to === to) {
    cache.set(state, last.res);
    return last.res;
  }
  let first = true;
  const marks = new Set<string>();
  let hasSize = false;
  let commonSize: number | null = null;
  let multipleSizes = false;
  doc.nodesBetween(from, to, (n) => {
    // no mark and no size left in common: the rest of a big selection can't change that
    if (!first && !marks.size && multipleSizes) return false;
    if (n.isBlock) return true;
    if (!n.isText) return false;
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
    } else {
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
    return false;
  });
  const size = hasSize && !multipleSizes ? commonSize : null;
  const res: SelResult = { style, marks, size };
  lastRange.set(doc, { from, to, res });
  cache.set(state, res);
  return res;
}

/** The words read aloud in the selection. Apart from selectionState because it can walk the whole file: the status bar asks after the paint. */
export const selectionRead = ({ doc, selection: { from, to } }: EditorState): ReadSplit => readSplit(doc.cut(from, to));
