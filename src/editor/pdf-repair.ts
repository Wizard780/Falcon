/**
 * Text copied out of a PDF (journals, SSRN, think-tank reports) comes with the page's typesetting baked in:
 * words hyphenated across lines, ﬁ and ﬂ ligature characters, and each page's running header and page number
 * dropped into the middle of a sentence. This undoes those three things and nothing else: lines that weren't
 * hyphenated stay separate (merging them is F3's job), and a deletion needs strong evidence, since this is evidence.
 */

/** Is this a real word? (the spelling dictionary; null when there's none, as in the web build) */
export type IsWord = ((word: string) => boolean) | null;

const LIGATURES: Record<string, string> = { '\uFB00': 'ff', '\uFB01': 'fi', '\uFB02': 'fl', '\uFB03': 'ffi', '\uFB04': 'ffl', '\uFB05': 'st', '\uFB06': 'st' };
const LIG = /[\uFB00-\uFB06]/g;
export const fixLigatures = (s: string) => s.replace(LIG, (c) => LIGATURES[c]);
export const hasLigature = (s: string) => /[\uFB00-\uFB06]/.test(s);

/** A page number alone on its line: 12, - 12 -, Page 12, 12 of 40. */
const PAGE_NO = /^\s*[-–—]?\s*(?:page\s+)?\d{1,4}(?:\s+of\s+\d{1,4})?\s*[-–—]?\s*$/i;
/** A word broken at the line's end: letters, then a hyphen (or a soft hyphen, which is only ever a break). */
const BROKEN = /(\p{L}+)([-\u00AD\u2010])\s*$/u;
const CONTINUES = /^\s*(\p{Ll}+)/u;
/** First words that make hyphenated compounds (self-defense, long-term, well-known), not words broken in two. */
const COMPOUND = /^(self|well|ex|all|half|quasi|long|short|high|low|full|cross|ill)$/i;
/** A line that can't be touched (the command's headings and cites). */
export const LOCKED = '\u0000';

/** How each line comes out: dropped, or joined onto the next kept line with its hyphen cut or kept. */
export type Plan = { drop: boolean[]; join: ('cut' | 'keep' | null)[]; next: number[] };

const blank = (s: string) => !/\S/.test(s);
const key = (s: string) => s.trim().replace(/\s+/g, ' ').replace(/\d+/g, '#').toLowerCase();
/** Short, has letters, isn't a sentence: what a running header ("International Security 45:2", "SMITH 213") looks like. */
const headerish = (s: string) => {
  const t = s.trim();
  return t.length >= 3 && t.length <= 90 && /\p{L}/u.test(t) && !t.includes(LOCKED) && !/[.!?,;]["”’)]?$/.test(t);
};
const endsSentence = (s: string) => /[.!?:]["”’)\]]?\s*$/.test(s);

/** Work out the repair for `lines` (one PDF line each, ligatures already fixed). */
export function planRepair(lines: string[], isWord: IsWord): Plan {
  const n = lines.length;
  const drop = new Array<boolean>(n).fill(false);
  // a running header: the same short line (page numbers aside) again on a later page, so at least a few lines on
  const seen = new Map<string, number[]>();
  lines.forEach((l, i) => { if (headerish(l) && !PAGE_NO.test(l)) { const k = key(l); seen.set(k, [...(seen.get(k) ?? []), i]); } });
  for (const at of seen.values()) {
    if (at.length < 2 || at.some((i, j) => j && i - at[j - 1] < 4)) continue;
    for (const i of at) drop[i] = true;
  }
  // a bare page number: when there are several, when one sits beside a header, or when it cuts a sentence in two
  const numbers = lines.map((l, i) => (PAGE_NO.test(l) && !l.includes(LOCKED) ? i : -1)).filter((i) => i >= 0);
  const near = (i: number, dir: 1 | -1) => { let j = i + dir; while (j >= 0 && j < n && blank(lines[j])) j += dir; return j; };
  for (const i of numbers) {
    const before = near(i, -1), after = near(i, 1);
    const besideHeader = (before >= 0 && drop[before]) || (after < n && drop[after]);
    const cutsSentence = before >= 0 && after < n && !endsSentence(lines[before]) && (BROKEN.test(lines[before]) || CONTINUES.test(lines[after]));
    if (numbers.length >= 2 || besideHeader || cutsSentence) drop[i] = true;
  }
  // the line after each kept line: past dropped lines, and past blank ones only where something was dropped (a page break)
  const next = new Array<number>(n).fill(-1);
  for (let i = 0; i < n; i++) {
    let j = i + 1, skipped = false;
    while (j < n && (drop[j] || blank(lines[j]))) { if (drop[j]) skipped = true; j++; }
    if (j < n && j > i + 1 && !skipped) j = i + 1; // only blank lines between: a real paragraph break
    next[i] = j < n ? j : -1;
  }
  const join = lines.map((l, i): Plan['join'][number] => {
    if (drop[i] || next[i] < 0) return null;
    const a = l.match(BROKEN), b = lines[next[i]].match(CONTINUES);
    if (!a || !b) return null;
    if (a[2] === '\u00AD') return 'cut';
    if (!isWord) return 'keep';
    // a Mac's dictionary takes selfdefense and longterm: after these, a whole word is a compound's second half
    if (COMPOUND.test(a[1]) && b[1].length >= 3 && isWord(b[1])) return 'keep';
    const word = a[1] + b[1];
    return isWord(word) || isWord(word.toLowerCase()) ? 'cut' : 'keep';
  });
  return { drop, join, next };
}

/** Repair a PDF's plain text: ligatures, hyphenated line breaks, running headers and page numbers. */
export function repairPdfText(text: string, isWord: IsWord): string {
  const lines = fixLigatures(text).replace(/\r\n?/g, '\n').split('\n');
  const { drop, join, next } = planRepair(lines, isWord);
  if (!drop.some(Boolean) && !join.some(Boolean)) return lines.join('\n').replace(/\u00AD/g, '');
  const out: string[] = [];
  const into = new Map<number, number>(); // a line joined onto an earlier one: the out line it went into
  lines.forEach((l, i) => {
    if (drop[i]) return;
    let at = into.get(i);
    if (at === undefined) { at = out.length; out.push(l); }
    else out[at] += l.trimStart();
    if (join[i]) {
      out[at] = out[at].trimEnd();
      if (join[i] === 'cut') out[at] = out[at].slice(0, -1);
      into.set(next[i], at);
      // the blank lines a joined page break skipped over go with it
      for (let k = i + 1; k < next[i]; k++) drop[k] = true;
    }
  });
  return out.join('\n').replace(/\u00AD/g, ''); // a soft hyphen mid-line is an invisible break point: it only gets in find's way
}
