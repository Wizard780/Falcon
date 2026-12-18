/**
 * Fast two-level diff between two ProseMirror documents (oldDoc -> newDoc):
 * 1. Top-level block diff with O(N) prefix/suffix trimming (a 15k-paragraph file with
 *    a few edited cards trims down to a handful of blocks in ~1-2ms).
 * 2. Word-level inline diff only on paired modified paragraphs.
 * Pure, zero DOM dependency.
 */
import type { Node as PMNode } from 'prosemirror-model';

export type InlineRun = { kind: 'same' | 'add' | 'del'; text: string };

export type DiffBlock =
  | { kind: 'same'; node: PMNode; oldIndex: number; newIndex: number }
  | { kind: 'added'; node: PMNode; newIndex: number }
  | { kind: 'removed'; node: PMNode; oldIndex: number }
  | { kind: 'modified'; oldNode: PMNode; newNode: PMNode; oldIndex: number; newIndex: number; runs: InlineRun[] };

export type DiffStats = {
  addedBlocks: number;
  removedBlocks: number;
  modifiedBlocks: number;
  addedWords: number;
  removedWords: number;
  totalChanges: number;
};

export type DocDiffResult = {
  blocks: DiffBlock[];
  stats: DiffStats;
};

/** Short stable hash so huge attrs (image data URLs) don't bloat signatures. */
function strHash(s: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `${s.length}#${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
}

/** Every attr, by name, with long strings hashed. */
function attrsSig(attrs: Record<string, unknown> | null | undefined): string {
  if (!attrs) return '';
  const keys = Object.keys(attrs);
  if (!keys.length) return '';
  let out = '{';
  for (const k of keys.sort()) {
    const v = attrs[k];
    if (v == null || v === '') continue;
    const s = typeof v === 'string' ? v : JSON.stringify(v);
    out += `${k}=${s.length > 64 ? strHash(s) : s};`;
  }
  return `${out}}`;
}

/** One inline child: its full mark set (type + attrs, incl. link hrefs) and its length, marked or not. */
function inlineSig(c: PMNode): string {
  let s = c.isText ? `|${c.text?.length ?? 0}` : `|${c.type.name}${attrsSig(c.attrs)}`;
  if (c.marks.length) {
    s += ':';
    for (const m of c.marks) s += `${m.type.name}${attrsSig(m.attrs)},`;
  }
  return s;
}

/** Fast signature for a top-level block so unchanged paragraphs skip diffing in O(1). */
function blockSig(n: PMNode): string {
  if (n.type.name === 'paragraph') {
    const attrs = n.attrs;
    const style = String(attrs.style ?? 'normal');
    const indent = attrs.indent ? `:${attrs.indent}` : '';
    let extra = '';
    for (const k in attrs) {
      if (k === 'style' || k === 'indent') continue;
      const v = attrs[k];
      if (v == null || v === '') continue;
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      extra += `${k}=${s.length > 64 ? strHash(s) : s};`;
    }
    if (extra) extra = `{${extra}}`;
    const cc = n.childCount;
    if (cc === 0) return `p:${style}${indent}${extra}\0\0`;
    if (cc === 1) {
      const first = n.firstChild!;
      if (first.isText && !first.marks.length) {
        const t = first.text!;
        return `p:${style}${indent}${extra}\0${t}\0|${t.length}`;
      }
    }
    // every run's length and marks, plus hard breaks / images / footnotes, so formatting-only changes are detected
    let marks = '';
    for (let i = 0; i < cc; i++) marks += inlineSig(n.child(i));
    return `p:${style}${indent}${extra}\0${n.textContent}\0${marks}`;
  }
  // tables and other blocks: the whole structure (rows, cells, their attrs and their paragraphs)
  return `${n.type.name}${attrsSig(n.attrs)}(${nodeSig(n)})`;
}

function nodeSig(n: PMNode): string {
  let out = '';
  n.forEach((c) => {
    if (c.type.name === 'paragraph') out += `[${blockSig(c)}]`;
    else if (c.isInline) out += inlineSig(c) + (c.isText ? `"${c.text}"` : '');
    else out += `${c.type.name}${attrsSig(c.attrs)}(${nodeSig(c)})`;
  });
  return out;
}

function countWords(text: string): number {
  const m = text.trim().match(/\S+/g);
  return m ? m.length : 0;
}

const MAX_LCS_CELLS = 160_000; // ~160k ops (~2ms) hard ceiling to guarantee zero UI freezes

/** Bounded LCS returning matched [oldIdx, newIdx] pairs within [0..a.length) x [0..b.length). */
function lcsMatches(a: string[], b: string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return [];

  // If the changed middle region is huge, fall back to a fast unique-line anchor matcher (O(N+M))
  if (n * m > MAX_LCS_CELLS) {
    return fastAnchorMatches(a, b);
  }
  return lcsCore(a, b);
}

/** Exact LCS (caller keeps a.length * b.length within MAX_LCS_CELLS). */
function lcsCore(a: string[], b: string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const stride = m + 1;
  const dp = new Uint32Array((n + 1) * stride);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    const ai = a[i];
    for (let j = m - 1; j >= 0; j--) {
      if (ai === b[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      i++;
    } else {
      j++;
    }
  }
  return out;
}

/**
 * Patience-style matcher for huge changed regions: tokens that occur exactly once on each side are anchors,
 * the longest increasing run of them (LIS) is kept, and the gaps between anchors are matched recursively
 * (common prefix/suffix, then exact LCS once a gap is small enough, else anchors again). Common words and
 * blank paragraphs never anchor on their own, so one deleted "the" can't throw the rest of the card away.
 */
function fastAnchorMatches(a: string[], b: string[]): [number, number][] {
  const out: [number, number][] = [];
  // explicit stack (no recursion depth limits on giant files): [aLo, aHi, bLo, bHi)
  const stack: [number, number, number, number][] = [[0, a.length, 0, b.length]];
  while (stack.length) {
    let [aLo, aHi, bLo, bHi] = stack.pop()!;
    while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) out.push([aLo++, bLo++]);
    while (aLo < aHi && bLo < bHi && a[aHi - 1] === b[bHi - 1]) out.push([--aHi, --bHi]);
    const n = aHi - aLo;
    const m = bHi - bLo;
    if (!n || !m) continue;
    if (n * m <= MAX_LCS_CELLS) {
      for (const [i, j] of lcsCore(a.slice(aLo, aHi), b.slice(bLo, bHi))) out.push([aLo + i, bLo + j]);
      continue;
    }
    // tokens unique on both sides of this gap
    const countA = new Map<string, number>();
    for (let i = aLo; i < aHi; i++) countA.set(a[i], (countA.get(a[i]) ?? 0) + 1);
    const posB = new Map<string, number>(); // -1 = seen more than once
    for (let j = bLo; j < bHi; j++) posB.set(b[j], posB.has(b[j]) ? -1 : j);
    const cand: [number, number][] = [];
    for (let i = aLo; i < aHi; i++) {
      const j = posB.get(a[i]);
      if (j !== undefined && j >= 0 && countA.get(a[i]) === 1) cand.push([i, j]);
    }
    if (!cand.length) continue; // nothing safely matches: the whole gap is a replacement
    // LIS on b-index (cand is already ordered by a-index)
    const tails: number[] = []; // index into cand
    const prevIdx = new Int32Array(cand.length).fill(-1);
    for (let k = 0; k < cand.length; k++) {
      const j = cand[k][1];
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cand[tails[mid]][1] < j) lo = mid + 1;
        else hi = mid;
      }
      if (lo > 0) prevIdx[k] = tails[lo - 1];
      tails[lo] = k;
    }
    const anchors: [number, number][] = [];
    for (let k = tails[tails.length - 1]; k >= 0; k = prevIdx[k]) anchors.push(cand[k]);
    anchors.reverse();
    let pa = aLo;
    let pb = bLo;
    for (const [i, j] of anchors) {
      if (pa < i && pb < j) stack.push([pa, i, pb, j]);
      out.push([i, j]);
      pa = i + 1;
      pb = j + 1;
    }
    if (pa < aHi && pb < bHi) stack.push([pa, aHi, pb, bHi]);
  }
  out.sort((x, y) => x[0] - y[0]);
  return out;
}

/** Word-level inline diff for two single paragraphs. */
export function diffInlineText(oldText: string, newText: string): InlineRun[] {
  if (oldText === newText) return oldText ? [{ kind: 'same', text: oldText }] : [];
  const a = oldText.match(/\S+|\s+/g) ?? [];
  const b = newText.match(/\S+|\s+/g) ?? [];

  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;

  const runs: InlineRun[] = [];
  const push = (kind: InlineRun['kind'], text: string) => {
    if (!text) return;
    const prev = runs[runs.length - 1];
    if (prev && prev.kind === kind) prev.text += text;
    else runs.push({ kind, text });
  };

  if (pre > 0) push('same', a.slice(0, pre).join(''));
  const midA = a.slice(pre, a.length - suf);
  const midB = b.slice(pre, b.length - suf);

  if (!midA.length) {
    push('add', midB.join(''));
  } else if (!midB.length) {
    push('del', midA.join(''));
  } else {
    const matches = lcsMatches(midA, midB);
    let ia = 0;
    let ib = 0;
    for (const [ma, mb] of matches) {
      if (ia < ma) push('del', midA.slice(ia, ma).join(''));
      if (ib < mb) push('add', midB.slice(ib, mb).join(''));
      push('same', midA[ma]);
      ia = ma + 1;
      ib = mb + 1;
    }
    if (ia < midA.length) push('del', midA.slice(ia).join(''));
    if (ib < midB.length) push('add', midB.slice(ib).join(''));
  }

  if (suf > 0) push('same', a.slice(a.length - suf).join(''));
  return runs;
}

/** Pair up consecutive removed + added paragraphs into `modified` blocks when they look related. */
function pairModified(
  removed: { node: PMNode; oldIndex: number }[],
  added: { node: PMNode; newIndex: number }[],
  out: DiffBlock[],
  stats: DiffStats
) {
  let ri = 0;
  let ai = 0;
  while (ri < removed.length && ai < added.length) {
    const r = removed[ri];
    const a = added[ai];
    if (r.node.type.name === 'paragraph' && a.node.type.name === 'paragraph') {
      const oldText = r.node.textContent;
      const newText = a.node.textContent;
      // Pair if same text (formatting/style change) or both non-empty with shared words or 1-to-1 edit
      const sameLengthPair = removed.length === added.length;
      const similar = oldText === newText || sameLengthPair || sharesWords(oldText, newText);
      if (similar) {
        const runs = diffInlineText(oldText, newText);
        out.push({ kind: 'modified', oldNode: r.node, newNode: a.node, oldIndex: r.oldIndex, newIndex: a.newIndex, runs });
        stats.modifiedBlocks++;
        stats.totalChanges++;
        for (const run of runs) {
          if (run.kind === 'add') stats.addedWords += countWords(run.text);
          else if (run.kind === 'del') stats.removedWords += countWords(run.text);
        }
        ri++;
        ai++;
        continue;
      }
    }
    out.push({ kind: 'removed', node: r.node, oldIndex: r.oldIndex });
    stats.removedBlocks++;
    stats.removedWords += countWords(r.node.textContent);
    stats.totalChanges++;
    ri++;
  }
  while (ri < removed.length) {
    const r = removed[ri++];
    out.push({ kind: 'removed', node: r.node, oldIndex: r.oldIndex });
    stats.removedBlocks++;
    stats.removedWords += countWords(r.node.textContent);
    stats.totalChanges++;
  }
  while (ai < added.length) {
    const a = added[ai++];
    out.push({ kind: 'added', node: a.node, newIndex: a.newIndex });
    stats.addedBlocks++;
    stats.addedWords += countWords(a.node.textContent);
    stats.totalChanges++;
  }
}

function sharesWords(a: string, b: string): boolean {
  if (!a.trim() || !b.trim()) return false;
  const wa = a.toLowerCase().match(/\w{3,}/g);
  const wb = b.toLowerCase().match(/\w{3,}/g);
  if (!wa || !wb) return false;
  const setA = new Set(wa);
  let hits = 0;
  for (const w of wb) if (setA.has(w)) hits++;
  return hits / Math.min(setA.size, wb.length) >= 0.25;
}

/**
 * Diff `oldDoc` -> `newDoc`.
 * Fast O(N) for typical edits even on 15,000-paragraph debate files.
 */
export function diffDocs(oldDoc: PMNode, newDoc: PMNode): DocDiffResult {
  const oldNodes: PMNode[] = [];
  const newNodes: PMNode[] = [];
  oldDoc.forEach((n) => oldNodes.push(n));
  newDoc.forEach((n) => newNodes.push(n));

  // O(N) common prefix & suffix trimming via ProseMirror's zero-allocation structural .eq()
  // before computing any blockSig strings on the trimmed changed middle region.
  let pre = 0;
  while (pre < oldNodes.length && pre < newNodes.length && oldNodes[pre].eq(newNodes[pre])) pre++;
  let suf = 0;
  while (
    suf < oldNodes.length - pre &&
    suf < newNodes.length - pre &&
    oldNodes[oldNodes.length - 1 - suf].eq(newNodes[newNodes.length - 1 - suf])
  ) suf++;

  const blocks: DiffBlock[] = [];
  const stats: DiffStats = {
    addedBlocks: 0,
    removedBlocks: 0,
    modifiedBlocks: 0,
    addedWords: 0,
    removedWords: 0,
    totalChanges: 0,
  };

  for (let i = 0; i < pre; i++) {
    blocks.push({ kind: 'same', node: newNodes[i], oldIndex: i, newIndex: i });
  }

  const midOldCount = oldNodes.length - pre - suf;
  const midNewCount = newNodes.length - pre - suf;
  if (midOldCount || midNewCount) {
    const midOld: string[] = new Array(midOldCount);
    for (let i = 0; i < midOldCount; i++) midOld[i] = blockSig(oldNodes[pre + i]);
    const midNew: string[] = new Array(midNewCount);
    for (let i = 0; i < midNewCount; i++) midNew[i] = blockSig(newNodes[pre + i]);
    const matches = lcsMatches(midOld, midNew);
    let io = 0;
    let inew = 0;
    const flushGap = (endO: number, endN: number) => {
      const rem: { node: PMNode; oldIndex: number }[] = [];
      const add: { node: PMNode; newIndex: number }[] = [];
      for (let k = io; k < endO; k++) rem.push({ node: oldNodes[pre + k], oldIndex: pre + k });
      for (let k = inew; k < endN; k++) add.push({ node: newNodes[pre + k], newIndex: pre + k });
      if (rem.length && add.length) pairModified(rem, add, blocks, stats);
      else {
        for (const r of rem) {
          blocks.push({ kind: 'removed', node: r.node, oldIndex: r.oldIndex });
          stats.removedBlocks++;
          stats.removedWords += countWords(r.node.textContent);
          stats.totalChanges++;
        }
        for (const a of add) {
          blocks.push({ kind: 'added', node: a.node, newIndex: a.newIndex });
          stats.addedBlocks++;
          stats.addedWords += countWords(a.node.textContent);
          stats.totalChanges++;
        }
      }
    };

    for (const [mo, mn] of matches) {
      if (io < mo || inew < mn) flushGap(mo, mn);
      blocks.push({ kind: 'same', node: newNodes[pre + mn], oldIndex: pre + mo, newIndex: pre + mn });
      io = mo + 1;
      inew = mn + 1;
    }
    if (io < midOld.length || inew < midNew.length) flushGap(midOld.length, midNew.length);
  }

  const oldTailStart = oldNodes.length - suf;
  const newTailStart = newNodes.length - suf;
  for (let i = 0; i < suf; i++) {
    blocks.push({
      kind: 'same',
      node: newNodes[newTailStart + i],
      oldIndex: oldTailStart + i,
      newIndex: newTailStart + i,
    });
  }

  return { blocks, stats };
}
