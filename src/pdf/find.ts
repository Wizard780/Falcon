/**
 * Find in a PDF being read: a page's text runs (pdf.js text items, one span each in the text layer) joined into one
 * string, a line end read as a space, so a phrase broken across two lines is still found.
 */

export type Run = { str: string; hasEOL?: boolean };
/** A spot in a page's text: run `run`, `off` characters in. */
export type Spot = { run: number; off: number };
export type Hit = { from: Spot; to: Spot };

/** Where every match of `query` is in the runs: case-insensitive, any run of spaces matching any other. */
export function findInRuns(runs: Run[], query: string): Hit[] {
  const q = query.trim();
  if (!q) return [];
  let text = '';
  const starts: number[] = [];
  for (const r of runs) {
    starts.push(text.length);
    text += r.str;
    if (r.hasEOL && !/\s$/.test(r.str)) text += ' ';
  }
  const at = (p: number, end: boolean): Spot => {
    // the last run starting at or before p (for an end, strictly before, so a match ending a run stays in it)
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (end ? starts[mid] < p : starts[mid] <= p) lo = mid; else hi = mid - 1;
    }
    return { run: lo, off: Math.min(p - starts[lo], runs[lo].str.length) };
  };
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'), 'gi');
  const hits: Hit[] = [];
  for (const m of text.matchAll(re)) hits.push({ from: at(m.index, false), to: at(m.index + m[0].length, true) });
  return hits;
}
