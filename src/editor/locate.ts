import { ResolvedPos, type Fragment, type Node as PMNode } from 'prosemirror-model';

/**
 * ProseMirror's doc.resolve, nodesBetween and textBetween, for code that makes one call per stretch of a
 * multi-selection. Each of ProseMirror's walks the doc's paragraphs one by one from the top to find where a position
 * is, so tens of thousands of stretches (Select Similar in a big file) cost stretches × paragraphs. The ones here find
 * the paragraph by halves in a list of where each one ends, made once per version of the doc, and give the same answers.
 *
 * Code asks `lookupsFor(stretches)`: with a few stretches (every ordinary selection) it gets ProseMirror's own calls,
 * exactly as before.
 */
export type Visit = (node: PMNode, pos: number, parent: PMNode | null, index: number) => boolean | void;
export type Lookups = {
  resolve(doc: PMNode, pos: number): ResolvedPos;
  nodesBetween(doc: PMNode, from: number, to: number, f: Visit): void;
  textBetween(doc: PMNode, from: number, to: number, blockSeparator?: string | null, leafText?: string | null): string;
};

/** Up to this many stretches, ProseMirror's own walks: a few walks over the file cost less than making the list. */
export const MANY = 64;
/** Nodes with fewer children than this are walked as ProseMirror walks them. */
const SMALL = 32;

export const viaProseMirror: Lookups = {
  resolve: (doc, pos) => doc.resolve(pos),
  nodesBetween: (doc, from, to, f) => doc.nodesBetween(from, to, f),
  textBetween: (doc, from, to, sep, leaf) => doc.textBetween(from, to, sep, leaf),
};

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

/** Fragment.findIndex (which ProseMirror keeps out of its public API): the child a position falls in, and where it starts. */
function findIndex(frag: Fragment, pos: number): { index: number; offset: number } {
  if (pos === 0) return { index: 0, offset: 0 };
  if (pos === frag.size) return { index: frag.childCount, offset: pos };
  if (pos > frag.size || pos < 0) throw new RangeError(`Position ${pos} outside of fragment (${frag})`);
  if (frag.childCount < SMALL) {
    for (let i = 0, cur = 0; ; i++) {
      const end = cur + frag.child(i).nodeSize;
      if (end >= pos) return end === pos ? { index: i + 1, offset: end } : { index: i, offset: cur };
      cur = end;
    }
  }
  const e = endsOf(frag), i = firstEnding(e, pos, true);
  return e[i] === pos ? { index: i + 1, offset: e[i] } : { index: i, offset: i ? e[i - 1] : 0 };
}

type Path = (PMNode | number)[];
const Resolved = ResolvedPos as unknown as new (pos: number, path: Path, parentOffset: number) => ResolvedPos;
const newResolved = (pos: number, path: Path, parentOffset: number) => new Resolved(pos, path, parentOffset);
/** null until the first use; then whether ProseMirror's private ResolvedPos constructor still builds what doc.resolve does. */
let constructorWorks: boolean | null = null;

/**
 * A ResolvedPos from its path, through ProseMirror's private constructor. If that constructor ever stops matching
 * doc.resolve (checked fully once, and its shape every time), it is doc.resolve from then on.
 */
export function resolvedFrom(doc: PMNode, pos: number, path: Path, parentOffset: number, make = newResolved): ResolvedPos {
  // a stand-in constructor (tests) never decides for the real one
  const real = make === newResolved;
  if (real && constructorWorks === false) return doc.resolve(pos);
  let r: ResolvedPos | null = null;
  try { r = make(pos, path, parentOffset); } catch { /* checked below */ }
  const depth = path.length / 3 - 1;
  const shaped = !!r && r instanceof ResolvedPos && r.pos === pos && r.parentOffset === parentOffset && r.depth === depth && r.doc === doc && r.parent === path[path.length - 3] && r.index(depth) === path[path.length - 2];
  if (shaped && (!real || constructorWorks === null)) {
    const pm = doc.resolve(pos) as unknown as { path: Path }, ours = r as unknown as { path: Path };
    const same = Array.isArray(ours.path) && ours.path.length === pm.path.length && pm.path.every((x, i) => ours.path[i] === x) && r!.textOffset === doc.resolve(pos).textOffset;
    if (real) constructorWorks = same;
    if (!same) return doc.resolve(pos);
  }
  if (!shaped) { if (real) constructorWorks = false; return doc.resolve(pos); }
  return r!;
}

/** Whether the fast ResolvedPos is in use (tests fail when a ProseMirror update turns it off). */
export const resolvedPosConstructorWorks = () => constructorWorks;

const byHalves: Lookups = {
  /** ResolvedPos.resolve, with the child at each level found by halves. */
  resolve(doc, pos) {
    if (doc.childCount < SMALL) return doc.resolve(pos);
    if (!(pos >= 0 && pos <= doc.content.size)) throw new RangeError('Position ' + pos + ' out of range');
    const path: Path = [];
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
    return resolvedFrom(doc, pos, path, parentOffset);
  },

  /** Fragment.nodesBetween: the same calls in the same order, starting at the first child that reaches past `from`. */
  nodesBetween(doc, from, to, f) {
    const frag = doc.content;
    if (frag.childCount < SMALL) return doc.nodesBetween(from, to, f);
    const e = endsOf(frag);
    for (let i = firstEnding(e, from, false), pos = i ? e[i - 1] : 0; pos < to; i++) {
      const child = frag.child(i), end = pos + child.nodeSize;
      if (end > from && f(child, pos, doc, i) !== false && child.content.size) {
        const start = pos + 1;
        child.nodesBetween(Math.max(0, from - start), Math.min(child.content.size, to - start), f, start);
      }
      pos = end;
    }
  },

  /** Fragment.textBetween over the nodesBetween above. */
  textBetween(doc, from, to, blockSeparator, leafText) {
    if (doc.childCount < SMALL) return doc.textBetween(from, to, blockSeparator, leafText);
    let text = '', first = true;
    byHalves.nodesBetween(doc, from, to, (node, pos) => {
      const nodeText = node.isText ? node.text!.slice(Math.max(from, pos) - pos, to - pos)
        : !node.isLeaf ? ''
          : leafText ? leafText
            : node.type.spec.leafText ? node.type.spec.leafText(node)
              : '';
      if (node.isBlock && ((node.isLeaf && nodeText) || node.isTextblock) && blockSeparator) {
        if (first) first = false;
        else text += blockSeparator;
      }
      text += nodeText;
    });
    return text;
  },
};

export { byHalves };

/** The lookups for code that makes one per stretch: ProseMirror's own for an ordinary selection, by halves for many stretches. */
export const lookupsFor = (stretches: number): Lookups => (stretches > MANY ? byHalves : viaProseMirror);
