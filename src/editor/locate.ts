import { ResolvedPos, type Fragment, type Node as PMNode } from 'prosemirror-model';

/**
 * ProseMirror's doc.resolve, nodesBetween and textBetween, giving the same answers, for code that makes one call per
 * stretch of a multi-selection. Each of ProseMirror's walks the doc's paragraphs one by one from the top to find
 * where a position is, so tens of thousands of stretches (Select Similar in a big file) cost stretches × paragraphs.
 * These find the paragraph by halves in a list of where each one ends, made once per version of the doc.
 */

/** Fragments with fewer children than this are walked as ProseMirror walks them: the list isn't worth making. */
const SMALL = 32;
const ends = new WeakMap<Fragment, number[]>();

function endsOf(frag: Fragment): number[] {
  let e = ends.get(frag);
  if (!e) {
    const list: number[] = [];
    let pos = 0;
    frag.forEach((c) => { list.push((pos += c.nodeSize)); });
    ends.set(frag, (e = list));
  }
  return e;
}

/** The first child whose end is past `pos` (at or past it with `orAt`). */
function firstEnding(e: number[], pos: number, orAt: boolean): number {
  let lo = 0, hi = e.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (orAt ? e[mid] >= pos : e[mid] > pos) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

type Found = { index: number; offset: number };

/** Fragment.findIndex (not in ProseMirror's types either). */
function findIndex(frag: Fragment, pos: number): Found {
  if (frag.childCount < SMALL || pos <= 0 || pos >= frag.size) return (frag as unknown as { findIndex(pos: number): Found }).findIndex(pos);
  const e = endsOf(frag), i = firstEnding(e, pos, true);
  return e[i] === pos ? { index: i + 1, offset: e[i] } : { index: i, offset: i ? e[i - 1] : 0 };
}

/** doc.resolve(pos): ResolvedPos.resolve with the child at each level found by halves. */
export function resolve(doc: PMNode, pos: number): ResolvedPos {
  if (doc.childCount < SMALL) return doc.resolve(pos);
  if (!(pos >= 0 && pos <= doc.content.size)) throw new RangeError('Position ' + pos + ' out of range');
  const path: (PMNode | number)[] = [];
  let start = 0, parentOffset = pos;
  for (let node = doc; ;) {
    const { index, offset } = findIndex(node.content, parentOffset);
    const rem = parentOffset - offset;
    path.push(node, index, start + offset);
    if (!rem) break;
    node = node.child(index);
    if (node.isText) break;
    parentOffset = rem - 1;
    start += offset + 1;
  }
  // the constructor isn't in ProseMirror's types; tests/locate.test.ts checks the result against doc.resolve
  return new (ResolvedPos as unknown as new (pos: number, path: (PMNode | number)[], parentOffset: number) => ResolvedPos)(pos, path, parentOffset);
}

type Visit = (node: PMNode, pos: number, parent: PMNode | null, index: number) => boolean | void;

/** doc.nodesBetween(from, to, f): the same calls in the same order, starting at the first child that reaches past `from`. */
export function nodesBetween(doc: PMNode, from: number, to: number, f: Visit) {
  const frag = doc.content;
  if (frag.childCount < SMALL) return doc.nodesBetween(from, to, f);
  const e = endsOf(frag);
  // Fragment.nodesBetween passes over every child that ends at or before `from` without calling f
  for (let i = firstEnding(e, from, false), pos = i ? e[i - 1] : 0; pos < to; i++) {
    const child = frag.content[i], end = pos + child.nodeSize;
    if (end > from && f(child, pos, doc, i) !== false && child.content.size) {
      const start = pos + 1;
      child.nodesBetween(Math.max(0, from - start), Math.min(child.content.size, to - start), f, start);
    }
    pos = end;
  }
}

/** doc.textBetween(from, to, blockSeparator, leafText): Fragment.textBetween over the nodesBetween above. */
export function textBetween(doc: PMNode, from: number, to: number, blockSeparator?: string | null, leafText?: string | null | ((leaf: PMNode) => string)): string {
  if (doc.childCount < SMALL) return doc.textBetween(from, to, blockSeparator, leafText);
  let text = '', first = true;
  nodesBetween(doc, from, to, (node, pos) => {
    const nodeText = node.isText ? node.text!.slice(Math.max(from, pos) - pos, to - pos)
      : !node.isLeaf ? ''
        : leafText ? (typeof leafText === 'function' ? leafText(node) : leafText)
          : node.type.spec.leafText ? node.type.spec.leafText(node)
            : '';
    if (node.isBlock && ((node.isLeaf && nodeText) || node.isTextblock) && blockSeparator) {
      if (first) first = false;
      else text += blockSeparator;
    }
    text += nodeText;
  });
  return text;
}
