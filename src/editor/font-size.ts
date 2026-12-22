import type { Command, EditorState } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from './schema';
import { selectionState } from '../ui/selection-state';
import { bulkMarks, type MarkEdit } from './bulk-marks';

const STYLE_PT: Record<string, number> = { pocket: 26, hat: 22, block: 16, tag: 13, analytic: 13 };

/** The size the font box shows: the selection's own size, else what its style or cite draws at. */
export function fontSizeOf(sel: ReturnType<typeof selectionState> | null): number | null {
  return sel?.size ?? (sel?.marks.has('cite') ? 13 : STYLE_PT[sel?.style ?? ''] ?? null);
}
export const fontSizeAt = (state: EditorState) => fontSizeOf(selectionState(state)) ?? 11;

/** Set the selection's size; with nothing selected it applies to what you type next. */
export const setFontSize = (pt: number): Command => (state, dispatch) => {
  const { from, to, empty } = state.selection;
  const mark = schema.marks.size.create({ pt: Math.max(4, Math.min(72, pt)) });
  dispatch?.(empty ? state.tr.addStoredMark(mark) : bulkMarks(state.tr, [{ from, to, mark, add: true }]));
  return true;
};

/** What a run of text draws at: its own size, else its cite's or its line style's, else 11. */
const ptOf = (node: PMNode, parent: PMNode) =>
  schema.marks.size.isInSet(node.marks)?.attrs.pt as number | undefined ?? (schema.marks.cite.isInSet(node.marks) ? 13 : STYLE_PT[parent.attrs.style as string] ?? 11);

/** A up / A down: every run in the selection goes `d` points from its own size, so mixed text keeps its proportions.
 *  With nothing selected it sets what you type next. */
export const stepFontSize = (d: number): Command => (state, dispatch) => {
  const { from, to, empty } = state.selection;
  if (empty) return setFontSize(fontSizeAt(state) + d)(state, dispatch);
  const edits: MarkEdit[] = [], size = schema.marks.size;
  state.doc.nodesBetween(from, to, (node, pos, parent) => {
    if (!node.isText || !parent) return true;
    const a = Math.max(from, pos), b = Math.min(to, pos + node.nodeSize);
    if (a < b) edits.push({ from: a, to: b, mark: size.create({ pt: Math.max(4, Math.min(72, ptOf(node, parent) + d)) }), add: true });
    return false;
  });
  dispatch?.(bulkMarks(state.tr, edits));
  return true;
};
