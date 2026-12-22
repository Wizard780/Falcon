import { Fragment, Mark, MarkType, type Node as PMNode, type Schema } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import { AddMarkStep, RemoveMarkStep, Step, StepResult, type Mappable } from 'prosemirror-transform';

type Range = { from: number; to: number };
/** What a command asks for: add a mark over a range, or take one off it (a type takes off every mark of that type). */
export type MarkEdit = Range & ({ add: true; mark: Mark } | { add: false; mark: Mark | MarkType });
/** What a step does. `exact` (only in an inverse) puts back a whole set of marks that adding one by one can't rebuild. */
type MarkOp = Range & { mark: Mark; add: boolean; exact?: readonly Mark[] };

/** Up to this many changes go in as ProseMirror's own steps, so everyday formatting is exactly what it always was. */
const PLAIN_MAX = 8;

/**
 * One pass over the doc for any number of ranges. `visit` gets each piece of inline content under at least one range,
 * with the indexes of those ranges in order, and returns its marks. A block nothing changed in stays the same object.
 */
function sweep(doc: PMNode, ranges: readonly Range[], visit: (node: PMNode, parent: PMNode, from: number, to: number, here: number[]) => readonly Mark[]): PMNode {
  const order = ranges.map((_, i) => i).sort((a, b) => ranges[a].from - ranges[b].from || a - b);
  let next = 0, live: number[] = [];
  const walk = (parent: PMNode, start: number): PMNode => {
    let out: PMNode[] | null = null;
    for (let i = 0, pos = start; i < parent.childCount; i++) {
      const child = parent.child(i), end = pos + child.nodeSize;
      if (live.length) live = live.filter((r) => ranges[r].to > pos);
      let now: PMNode[] = [child];
      if (!child.isInline) {
        // ranges are picked up run by run, not here: a big table would check all of its ranges against every run
        if (live.length || (next < order.length && ranges[order[next]].from < end)) now = [walk(child, pos + 1)];
      } else {
        const had = live.length;
        for (; next < order.length && ranges[order[next]].from < end; next++) if (ranges[order[next]].to > pos) live.push(order[next]);
        if (live.length > had) live.sort((a, b) => a - b);
      }
      if (live.length && child.isInline && child.isAtom) {
        const cuts = [pos, end];
        if (child.isText) for (const r of live) for (const p of [ranges[r].from, ranges[r].to]) if (p > pos && p < end) cuts.push(p);
        if (cuts.length > 2) cuts.sort((a, b) => a - b);
        const pieces: PMNode[] = [];
        let changed = false;
        for (let c = 1; c < cuts.length; c++) {
          const a = cuts[c - 1], b = cuts[c];
          if (a === b) continue;
          const here = cuts.length > 2 ? live.filter((r) => ranges[r].from < b && ranges[r].to > a) : live;
          const marks = here.length ? visit(child, parent, a, b, here) : child.marks;
          if (!Mark.sameSet(marks, child.marks)) changed = true;
          pieces.push((a > pos || b < end ? child.cut(a - pos, b - pos) : child).mark(marks));
        }
        if (changed) now = pieces;
      }
      if (!out && (now.length > 1 || now[0] !== child)) { out = []; for (let k = 0; k < i; k++) out.push(parent.child(k)); }
      if (out) for (const n of now) out.push(n);
      pos = end;
    }
    return out ? parent.copy(Fragment.fromArray(out)) : parent;
  };
  return walk(doc, 0);
}

function applyOp(op: MarkOp, marks: readonly Mark[], parent: PMNode): readonly Mark[] {
  if (!op.add) return op.mark.removeFromSet(marks);
  if (!parent.type.allowsMarkType(op.mark.type)) return marks;
  return op.exact ?? op.mark.addToSet(marks);
}

/**
 * Many mark changes as one step. ProseMirror's addMark and removeMark make a step per run of text, each with its own
 * copy of the doc's list of paragraphs: over a whole block file that is gigabytes, and the page dies.
 */
export class BulkMarkStep extends Step {
  /** The stretch from the first change to the last. */
  readonly from: number;
  readonly to: number;

  constructor(readonly ops: readonly MarkOp[]) {
    super();
    let from = Infinity, to = 0;
    for (const o of ops) { from = Math.min(from, o.from); to = Math.max(to, o.to); }
    this.from = ops.length ? from : 0;
    this.to = to;
  }

  apply(doc: PMNode) {
    if (this.from < 0 || this.to > doc.content.size) return StepResult.fail('Mark change outside the document');
    return StepResult.ok(sweep(doc, this.ops, (node, parent, _a, _b, here) => here.reduce((marks, i) => applyOp(this.ops[i], marks, parent), node.marks)));
  }

  invert(doc: PMNode) {
    // all the removals, then the additions: a mark this step pushed out (underline, under emphasis) can go back in
    const off: MarkOp[] = [], on: MarkOp[] = [];
    let open: MarkOp[] = [];
    sweep(doc, this.ops, (node, parent, from, to, here) => {
      const was = node.marks, now = here.reduce((marks, i) => applyOp(this.ops[i], marks, parent), was);
      if (Mark.sameSet(was, now)) return was;
      open = open.filter((o) => o.to === from);
      const put = (list: MarkOp[], mark: Mark, add: boolean) => {
        const last = open.find((o) => o.add === add && o.mark.eq(mark));
        if (last) last.to = to; else { const op = { from, to, mark, add }; list.push(op); open.push(op); }
      };
      const gone = now.filter((m) => !m.isInSet(was)), back = was.filter((m) => !m.isInSet(now));
      const left = gone.reduce((marks, m) => m.removeFromSet(marks), now);
      if (Mark.sameSet(back.reduce((marks, m) => m.addToSet(marks), left), was)) {
        for (const m of gone) put(off, m, false);
        for (const m of back) put(on, m, true);
      } else if (was.length) on.push({ from, to, mark: was[0], add: true, exact: was });
      return was;
    });
    return new BulkMarkStep(off.concat(on));
  }

  map(mapping: Mappable) {
    const ops = this.ops.map((o) => ({ ...o, from: mapping.map(o.from, 1), to: mapping.map(o.to, -1) })).filter((o) => o.from < o.to);
    return ops.length ? new BulkMarkStep(ops) : null;
  }

  /** The marks once each, then three numbers a change: how far past the last one it starts, its length, and which mark (odd: added). */
  toJSON() {
    const marks: unknown[] = [], ops: number[] = [], byMark = new Map<Mark | readonly Mark[], number>(), byText = new Map<string, number>();
    let at = 0;
    for (const o of this.ops) {
      const key = o.exact ?? o.mark;
      let k = byMark.get(key);
      if (k === undefined) {
        const json = o.exact ? o.exact.map((m) => m.toJSON()) : o.mark.toJSON(), text = JSON.stringify(json);
        k = byText.get(text);
        if (k === undefined) { k = marks.push(json) - 1; byText.set(text, k); }
        byMark.set(key, k);
      }
      ops.push(o.from - at, o.to - o.from, k * 2 + (o.add ? 1 : 0));
      at = o.to;
    }
    return { stepType: 'bulkMarks', marks, ops };
  }

  static fromJSON(schema: Schema, json: { marks?: unknown; ops?: unknown }) {
    const { marks: list, ops: nums } = json;
    if (!Array.isArray(list) || !Array.isArray(nums) || nums.length % 3 || !nums.every(Number.isInteger)) throw new RangeError('Invalid input for BulkMarkStep.fromJSON');
    const marks = list.map((m) => (Array.isArray(m) ? m.map((x) => schema.markFromJSON(x)) : schema.markFromJSON(m)));
    const ops: MarkOp[] = [];
    let at = 0;
    for (let i = 0; i < nums.length; i += 3) {
      const from = at + nums[i], to = from + nums[i + 1], mark = marks[nums[i + 2] >> 1], add = !!(nums[i + 2] & 1);
      if (!mark || to < from) throw new RangeError('Invalid input for BulkMarkStep.fromJSON');
      ops.push(Array.isArray(mark) ? { from, to, mark: mark[0], add, exact: mark } : { from, to, mark, add });
      at = to;
    }
    return new BulkMarkStep(ops);
  }
}
try { Step.jsonID('bulkMarks', BulkMarkStep); } catch { /* this file ran twice (a test that resets its modules): the first one stays */ }

/** Whether a step only changes marks: no text, paragraph or position moves. */
export const isMarkStep = (step: Step): step is AddMarkStep | RemoveMarkStep | BulkMarkStep =>
  step instanceof AddMarkStep || step instanceof RemoveMarkStep || step instanceof BulkMarkStep;

/** The single mark changes a mark step makes. */
export const markOps = (step: AddMarkStep | RemoveMarkStep | BulkMarkStep): readonly MarkOp[] =>
  step instanceof BulkMarkStep ? step.ops : [{ from: step.from, to: step.to, mark: step.mark, add: step instanceof AddMarkStep }];

/**
 * tr.addMark and tr.removeMark for a whole list of changes, in order: the same doc and the same changes, but one step
 * when there are many. Collect every change a command makes and call this once. Adds no step when nothing changes.
 */
export function bulkMarks(tr: Transaction, edits: readonly MarkEdit[]): Transaction {
  const found = edits.map((): MarkOp[] => []);
  // the ranges ProseMirror would find: an addition runs on inside its paragraph, a removal across paragraphs too
  const open = edits.map((): { op: MarkOp; seen: number }[] => []);
  let seen = 0;
  sweep(tr.doc, edits, (node, parent, from, to, here) => {
    seen++;
    let marks = node.marks;
    for (const i of here) {
      const e = edits[i];
      if (e.add) {
        if (e.mark.isInSet(marks) || !parent.type.allowsMarkType(e.mark.type)) continue;
        const last = found[i][found[i].length - 1];
        if (last?.to === from) last.to = to; else found[i].push({ from, to, mark: e.mark, add: true });
        marks = e.mark.addToSet(marks);
      } else {
        const off = marks.filter((m) => (e.mark instanceof MarkType ? m.type === e.mark : m.eq(e.mark)));
        if (!off.length) continue;
        const was = open[i].filter((o) => o.seen === seen - 1);
        open[i] = off.map((mark) => {
          const run = was.find((o) => o.op.mark.eq(mark));
          if (run) { run.op.to = to; run.seen = seen; return run; }
          const op = { from, to, mark, add: false };
          found[i].push(op);
          return { op, seen };
        });
        marks = marks.filter((m) => !off.includes(m));
      }
    }
    return node.marks;
  });
  const ops = found.flat();
  if (ops.length > PLAIN_MAX) return tr.step(new BulkMarkStep(ops));
  for (const o of ops) tr.step(o.add ? new AddMarkStep(o.from, o.to, o.mark) : new RemoveMarkStep(o.from, o.to, o.mark));
  return tr;
}
