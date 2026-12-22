import { Fragment, type Attrs, type Node as PMNode, type Schema } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import { Step, StepMap, StepResult, type Mappable } from 'prosemirror-transform';

/** `size` is the block's whole length, both ends included. */
type AttrEdit = { pos: number; size: number; attrs: Attrs };

/** Up to this many paragraphs go in as ProseMirror's own steps (see bulk-marks.ts). */
const PLAIN_MAX = 8;
/** A position map can only tell 65,536 ranges apart, and a block takes two. */
const STEP_MAX = 30_000;

/** New attributes (a style, an indent) for many blocks as one step: setNodeMarkup makes one per block, each copying the whole doc's list. */
export class BulkAttrsStep extends Step {
  /** `edits` in document order, one per block. */
  constructor(readonly edits: readonly AttrEdit[]) { super(); }

  apply(doc: PMNode) {
    let next = 0;
    const walk = (parent: PMNode, start: number): PMNode => {
      let out: PMNode[] | null = null;
      for (let i = 0, pos = start; i < parent.childCount && next < this.edits.length; i++) {
        const child = parent.child(i), end = pos + child.nodeSize;
        let now = child;
        if (this.edits[next].pos === pos && child.isBlock) now = child.type.create(this.edits[next++].attrs, child.content, child.marks);
        if (!child.isTextblock && this.edits[next]?.pos < end) now = now.copy(walk(child, pos + 1).content);
        if (now !== child) { out ??= parent.content.content.slice(); out[i] = now; }
        pos = end;
      }
      return out ? parent.copy(Fragment.from(out)) : parent;
    };
    const after = walk(doc, 0);
    return next === this.edits.length ? StepResult.ok(after) : StepResult.fail("No block at attribute step's position");
  }

  /**
   * Each block's two ends are replaced, as setNodeMarkup does it: card numbers see which headings were restyled, and text
   * an AI edit holds stays locked. Where the next block follows directly, its opening says it all (a position map only
   * looks at the first range touching a position, so the end before it would hide it).
   */
  getMap() {
    return new StepMap(this.edits.flatMap((e, i) => (this.edits[i + 1]?.pos === e.pos + e.size ? [e.pos, 1, 1] : [e.pos, 1, 1, e.pos + e.size - 1, 1, 1])));
  }

  invert(doc: PMNode) {
    const starts = new Set(this.edits.map((e) => e.pos)), edits: AttrEdit[] = [];
    doc.descendants((node, pos) => { if (starts.has(pos)) edits.push({ pos, size: node.nodeSize, attrs: node.attrs }); return !node.isTextblock; });
    return new BulkAttrsStep(edits);
  }

  map(mapping: Mappable) {
    // a block still there keeps its opening and what comes after it side by side; a deleted one doesn't
    const edits = this.edits.filter((e) => mapping.map(e.pos + 1, -1) === mapping.map(e.pos, 1) + 1).map((e) => {
      const pos = mapping.map(e.pos, 1);
      return { pos, size: mapping.map(e.pos + e.size - 1, 1) + 1 - pos, attrs: e.attrs };
    });
    return edits.length ? new BulkAttrsStep(edits) : null;
  }

  /** The attributes once each, then three numbers a block: how far past the last one it starts, its size, and which attributes. */
  toJSON() {
    const attrs: Attrs[] = [], at: number[] = [], seen = new Map<string, number>();
    let last = 0;
    for (const e of this.edits) {
      const text = JSON.stringify(e.attrs);
      let k = seen.get(text);
      if (k === undefined) { k = attrs.push(e.attrs) - 1; seen.set(text, k); }
      at.push(e.pos - last, e.size, k);
      last = e.pos;
    }
    return { stepType: 'bulkAttrs', attrs, at };
  }

  static fromJSON(_schema: Schema, json: { attrs?: unknown; at?: unknown }) {
    const { attrs, at } = json;
    if (!Array.isArray(attrs) || !Array.isArray(at) || at.length % 3 || !at.every(Number.isInteger)) throw new RangeError('Invalid input for BulkAttrsStep.fromJSON');
    const edits: AttrEdit[] = [];
    let pos = 0;
    for (let i = 0; i < at.length; i += 3) {
      pos += at[i];
      if (!attrs[at[i + 2]]) throw new RangeError('Invalid input for BulkAttrsStep.fromJSON');
      edits.push({ pos, size: at[i + 1], attrs: attrs[at[i + 2]] });
    }
    return new BulkAttrsStep(edits);
  }
}
try { Step.jsonID('bulkAttrs', BulkAttrsStep); } catch { /* this file ran twice (a test that resets its modules): the first one stays */ }

/** tr.setNodeMarkup for a list of blocks in document order (each named once): the same doc, in a few steps when there are many. */
export function bulkAttrs(tr: Transaction, edits: readonly { node: PMNode; pos: number; attrs: Attrs }[]): Transaction {
  // undo joins two quick edits when the first block of one touches the last block of the other, so those two stay steps of their own
  const middle = edits.length > PLAIN_MAX ? edits.slice(1, -1).map(({ node, pos, attrs }) => ({ pos, size: node.nodeSize, attrs })) : [];
  for (const e of middle.length ? [edits[0]] : edits) tr.setNodeMarkup(e.pos, undefined, e.attrs);
  for (let i = 0; i < middle.length; i += STEP_MAX) tr.step(new BulkAttrsStep(middle.slice(i, i + STEP_MAX)));
  if (middle.length) tr.setNodeMarkup(edits[edits.length - 1].pos, undefined, edits[edits.length - 1].attrs);
  return tr;
}
