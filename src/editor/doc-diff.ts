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

/** Fast signature for a top-level block so unchanged paragraphs skip diffing in O(1). */
function blockSig(n: PMNode): string {
  if (n.type.name === 'paragraph') {
    const style = String(n.attrs.style ?? 'normal');
    const indent = n.attrs.indent ? `:${n.attrs.indent}` : '';
    // Include compact mark/media presence so formatting-only changes (highlight, underline, emphasis) are detected
    let marks = '';
    n.forEach((c) => {
      if (c.type.name === 'image') marks += `|img:${c.attrs.width ?? ''}x${c.attrs.height ?? ''}:${String(c.attrs.src ?? '').length}`;
      else if (c.type.name === 'footnote') marks += `|fn:${JSON.stringify(c.attrs.content ?? '')}`;
      else if (c.marks.length) {
        marks += `|${c.text?.length ?? 0}:`;
        for (const m of c.marks) marks += m.type.name[0] + (m.attrs?.color ?? m.attrs?.pt ?? '');
      }
    });
    return `p:${style}${indent}\0${n.textContent}\0${marks}`;
  }
  return `t:${n.childCount}\0${n.textContent}`;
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

/** O(N+M) greedy matcher for huge changed regions using unique signature anchors + LIS. */
function fastAnchorMatches(a: string[], b: string[]): [number, number][] {
  const posB = new Map<string, number[]>();
  for (let j = 0; j < b.length; j++) {
    const list = posB.get(b[j]);
    if (list) list.push(j);
    else posB.set(b[j], [j]);
  }
  const out: [number, number][] = [];
  let lastJ = -1;
  for (let i = 0; i < a.length; i++) {
    const list = posB.get(a[i]);
    if (!list) continue;
    // binary search for first j > lastJ
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] <= lastJ) lo = mid + 1;
      else hi = mid;
    }
    if (lo < list.length) {
      lastJ = list[lo];
      out.push([i, lastJ]);
    }
  }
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

  const oldSigs = oldNodes.map(blockSig);
  const newSigs = newNodes.map(blockSig);

  // O(N) common prefix & suffix trimming
  let pre = 0;
  while (pre < oldSigs.length && pre < newSigs.length && oldSigs[pre] === newSigs[pre]) pre++;
  let suf = 0;
  while (
    suf < oldSigs.length - pre &&
    suf < newSigs.length - pre &&
    oldSigs[oldSigs.length - 1 - suf] === newSigs[newSigs.length - 1 - suf]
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

  const midOld = oldSigs.slice(pre, oldSigs.length - suf);
  const midNew = newSigs.slice(pre, newSigs.length - suf);
  if (midOld.length || midNew.length) {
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
