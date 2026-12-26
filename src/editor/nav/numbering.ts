import type { Node as PMNode } from 'prosemirror-model';
import { Plugin, PluginKey, type Command, type EditorState, type Transaction } from 'prosemirror-state';
import { AttrStep, ReplaceStep } from 'prosemirror-transform';
import { isMarkStep } from '../bulk-marks';
import { ReplaceRangesStep } from '../replace-ranges-step';
import { Decoration, DecorationSet } from 'prosemirror-view';
import { headAtCursor, levelOf } from './sections';
import { drawnBlocks, startsOf, topIndex, topSet } from '../window';

/**
 * Card numbering, display only: the numbers are drawn next to the tags (and in the outline) and never
 * become text, so they're not in the saved file. What a card carries (a number, a sub-letter, a
 * restart) lives in this plugin's state, keyed by the heading's position and carried along through
 * edits and moves. It isn't saved with the file and isn't part of undo.
 *
 * Counting, like CardMirror: a numbered card counts 1, 2, 3; a sub card counts a, b, c under the
 * last number. Cards with neither are skipped without breaking the run. The count starts over at
 * every pocket, hat and block, unless a block is set to continue from the one above; a card set
 * to restart starts over at itself.
 */
export type Role = 'number' | 'sub';
export type NumMark = { role?: Role; flip?: boolean };
/** A page label per numbered block index. The empty string marks a continuing block. */
type NumState = { marks: Map<number, NumMark>; page: Map<number, string>; outline: string[] };

export const numberingKey = new PluginKey<NumState>('numbering');

/** 1 → a, 26 → z, 27 → aa */
export function letters(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(97 + ((x - 1) % 26)) + s;
  return s;
}

/** Count across the whole document so scrolling past a restart never changes a label. */
export function compute(doc: PMNode, marks: Map<number, NumMark>, prev: string[] = []): NumState {
  const page = new Map<number, string>();
  if (!marks.size) return { marks, page, outline: prev.length ? [] : prev };
  const outline: string[] = [];
  const used = new Map<number, NumMark>();
  let num = 0, sub = 0;
  doc.forEach((node, pos, i) => {
    const lv = levelOf(node);
    if (!lv) return;
    const m = marks.get(pos);
    if (m) used.set(pos, m);
    let label = '';
    if (lv <= 2) num = sub = 0;
    else if (lv === 3) {
      if (m?.flip) page.set(i, '');
      else num = sub = 0;
    } else {
      if (m?.flip) num = sub = 0;
      if (m?.role === 'number') { num++; sub = 0; label = `${num}.`; }
      else if (m?.role === 'sub') { sub++; label = `${letters(sub)}.`; }
      if (label) page.set(i, label);
    }
    outline.push(label);
  });
  // the outline re-renders only when a label actually changed
  const same = outline.length === prev.length && outline.every((l, i) => l === prev[i]);
  // marks whose heading stopped being one are dropped
  const kept = used.size === marks.size ? marks : used;
  return { marks: kept, page, outline: same ? prev : outline };
}

/** Use the same drawn paragraphs as Find and Read. No second scroll listener or
 *  caret hit tests, and a number appears in the same frame as its heading. */
function numberDecorations(state: EditorState) {
  const numbers = numberingKey.getState(state);
  if (!numbers?.page.size) return DecorationSet.empty;
  const starts = startsOf(state.doc), decos: Decoration[] = [];
  for (const i of drawnBlocks(state)) {
    const label = numbers.page.get(i);
    if (label === undefined) continue;
    const pos = starts[i], end = pos + state.doc.child(i).nodeSize;
    if (!label) decos.push(Decoration.node(pos, end, { 'data-num-cont': '' }));
    else decos.push(Decoration.node(pos, end, { 'data-num': label, class: numbers.marks.get(pos)?.role === 'sub' ? 'f-num-sub' : 'f-num' }));
  }
  return topSet(decos);
}

// Typing changes a node but preserves its mark. Undoing a move can bring back
// the earlier node. Only match it if that same mark is moving now.
const moved = new WeakMap<PMNode, NumMark>();

/** Carry each mark to where its heading went. A moved heading (cut out and put back in) is the same
 *  node object, so it's found again by identity; a restyled one by its level and text. */
function remap(marks: Map<number, NumMark>, tr: Transaction, oldDoc: PMNode): { marks: Map<number, NumMark>; shifted: boolean } {
  const out = new Map<number, NumMark>();
  const lost = new Map<NumMark, PMNode>();
  const doc = tr.doc;
  let shifted = true;
  for (const [pos, m] of marks) {
    const r = tr.mapping.mapResult(pos, 1);
    if (!r.deleted) { out.set(r.pos, m); continue; } // the usual case, typing: no lookups
    shifted = false;
    const oldIndex = topIndex(oldDoc, pos);
    if (oldIndex < 0) continue;
    const old = oldDoc.child(oldIndex), index = topIndex(doc, r.pos);
    const node = index < 0 ? null : doc.child(index);
    // A restyle replaces the wrapper but leaves the start of its content in
    // place. A cut can leave another heading with exactly the same title here.
    if (node && tr.mapping.map(pos + 1, -1) === r.pos + 1 && levelOf(node) === levelOf(old) && node.textContent === old.textContent) out.set(r.pos, m);
    else { lost.set(m, old); moved.set(old, m); }
  }
  if (lost.size) {
    // Copies can share a node. Only a newly inserted occurrence is a move.
    const back = tr.mapping.invert();
    doc.forEach((n, p) => {
      const m = moved.get(n);
      if (m && lost.has(m) && !out.has(p) && back.mapResult(p, 1).deleted) { out.set(p, m); lost.delete(m); }
    });
  }
  // what's still missing was deleted: remember it by node, so undo brings the number back (a moved
  // heading isn't remembered, or undoing the move would bring back a number removed since)
  for (const [m, n] of lost) ghosts.set(n, m);
  if (revive(tr, out)) shifted = false;
  return { marks: out, shifted };
}

/** Deleted headings, by node: putting the same node back (undo) restores its mark. */
const ghosts = new WeakMap<PMNode, NumMark>();
/** Look for remembered headings among the whole paragraphs this transaction inserted. Cheap: only
 *  the inserted paragraphs are looked at. */
function revive(tr: Transaction, out: Map<number, NumMark>): boolean {
  let found = false;
  tr.steps.forEach((step, i) => {
    // undoing or redoing Auto-Format puts many paragraphs back in one step
    const parts = step instanceof ReplaceRangesStep ? step.parts : step instanceof ReplaceStep ? [step] : [];
    let shift = 0; // where the parts before this one in the same step moved it
    for (const part of parts) {
      const from = part.from + shift;
      shift += part.slice.size - (part.to - part.from);
      if (part.slice.openStart || !part.slice.content.childCount) continue;
      part.slice.content.forEach((n, o) => {
        const m = ghosts.get(n);
        if (!m) return;
        const p = tr.mapping.slice(i + 1).map(from + o, 1);
        const index = topIndex(tr.doc, p);
        if (index >= 0 && tr.doc.child(index) === n && !out.has(p)) { out.set(p, m); ghosts.delete(n); found = true; } // spent: a number removed after this stays removed
      });
    }
  });
  return found;
}

/** Whether every touched top-level block kept the same outline level (and no ReplaceAroundStep/structural split happened). */
function levelsUnchanged(tr: Transaction): boolean {
  for (let i = 0; i < tr.steps.length; i++) {
    const step = tr.steps[i];
    if (isMarkStep(step)) continue;
    const prevDoc = tr.docs[i];
    const nextDoc = i + 1 < tr.docs.length ? tr.docs[i + 1] : tr.doc;
    if (step instanceof AttrStep) {
      const $p = prevDoc.resolve(step.pos);
      if ($p.depth === 0) {
        const a = prevDoc.nodeAt(step.pos), b = nextDoc.nodeAt(step.pos);
        if (!a || !b || levelOf(a) !== levelOf(b)) return false;
      }
      continue;
    }
    if (!(step instanceof ReplaceStep) || prevDoc.childCount !== nextDoc.childCount) return false;
    let same = true;
    step.getMap().forEach((oldFrom, oldTo, newFrom, newTo) => {
      if (!same) return;
      const n = prevDoc.childCount;
      const lo = Math.min(prevDoc.resolve(oldFrom).index(0), nextDoc.resolve(newFrom).index(0));
      const hi = Math.min(n - 1, Math.max(prevDoc.resolve(oldTo).index(0), nextDoc.resolve(newTo).index(0)));
      for (let k = lo; k <= hi; k++) {
        if (levelOf(prevDoc.child(k)) !== levelOf(nextDoc.child(k))) { same = false; return; }
      }
    });
    if (!same) return false;
  }
  return true;
}

export const numberingPlugin = new Plugin<NumState>({
  key: numberingKey,
  state: {
    init: () => ({ marks: new Map(), page: new Map(), outline: [] }),
    apply(tr, prev, oldState) {
      const meta = tr.getMeta(numberingKey);
      if (meta instanceof Map) return compute(tr.doc, meta, prev.outline);
      if (!tr.docChanged) return prev;
      if (!prev.marks.size) {
        const back = new Map<number, NumMark>();
        return revive(tr, back) ? compute(tr.doc, back, prev.outline) : prev;
      }
      const { marks, shifted } = remap(prev.marks, tr, oldState.doc);
      // Fast path for in-place typing/marking: block indices and heading levels didn't change, so page & outline labels still hold
      if (shifted && tr.doc.childCount === oldState.doc.childCount && levelsUnchanged(tr)) {
        return { marks, page: prev.page, outline: prev.outline };
      }
      return compute(tr.doc, marks, prev.outline);
    },
  },
  props: { decorations: numberDecorations },
});

/** The number shown on each outline row (by row index), '' for none. */
export const outlineNumbers = (state: EditorState): string[] => numberingKey.getState(state)?.outline ?? [];
export const numberMarks = (state: EditorState) => numberingKey.getState(state)?.marks ?? new Map<number, NumMark>();

// the outline's multi-selection, when there is one, is what the numbering keys act on
let navScope: () => number[] = () => [];
export function setNavScope(f: () => number[]) { navScope = f; }
export const getNavScope = () => navScope;
/** Let go of the scope only if `f` still holds it (another outline section may have taken it since). */
export function clearNavScope(f: () => number[]) { if (navScope === f) navScope = () => []; }

/** Headings the numbering commands act on: the outline's selection, else the headings in the
 *  selection, else the card (or block) at the cursor. */
function scope(state: EditorState, want: (level: number) => boolean): number[] {
  const doc = state.doc;
  const ok = (p: number) => { const i = topIndex(doc, p); return i >= 0 && want(levelOf(doc.child(i))); };
  const nav = navScope().filter(ok);
  if (nav.length) return nav;
  const sel = state.selection;
  if (!sel.empty) {
    const out: number[] = [];
    // This walk already visits exactly the selected top-level nodes.
    doc.nodesBetween(sel.from, sel.to, (n, p) => { if (want(levelOf(n))) out.push(p); return false; });
    if (out.length) return out;
  }
  const h = headAtCursor(state);
  return h !== null && ok(h) ? [h] : [];
}

function setMarks(state: EditorState, heads: number[], change: (m: NumMark) => NumMark, dispatch?: (tr: Transaction) => void) {
  if (!heads.length) return false;
  if (dispatch) {
    const marks = new Map(numberMarks(state));
    for (const h of heads) {
      const m = change({ ...marks.get(h) });
      if (m.role || m.flip) marks.set(h, m); else marks.delete(h);
    }
    dispatch(state.tr.setMeta(numberingKey, marks).setMeta('addToHistory', false));
  }
  return true;
}

/** Number (or sub-letter) the cards in scope; if they all have it already, take it off. */
export function toggleRole(role: Role): Command {
  return (state, dispatch) => {
    const heads = scope(state, (l) => l === 4);
    const all = heads.every((h) => numberMarks(state).get(h)?.role === role);
    return setMarks(state, heads, (m) => ({ ...m, role: all ? undefined : role }), dispatch);
  };
}

/** Blocks in scope: continue the count from the block above (or go back to restarting).
 *  Cards: restart the count at this card (or stop). */
export const toggleRestart: Command = (state, dispatch) => {
  const blocks = scope(state, (l) => l === 3);
  const heads = blocks.length ? blocks : scope(state, (l) => l === 4);
  const all = heads.every((h) => numberMarks(state).get(h)?.flip);
  return setMarks(state, heads, (m) => ({ ...m, flip: !all }), dispatch);
};
