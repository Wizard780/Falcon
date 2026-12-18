/** File search (Cmd-K): what the palette lists and how a query ranks it. Pure, so it's unit tested. */

/** One row in the palette: an open document, a recent file, or a file from an indexed folder. */
export type FileHit = {
  key: string;
  name: string;
  /** the folder it's in, shown dim beside the name */
  folder: string;
  path?: string;
  /** set for a document that's open now */
  docId?: number;
  kind: 'open' | 'recent' | 'file';
  when: number;
};

const SEP = /[\\/]/;
const base = (p: string) => p.split(SEP).pop() ?? p;
export const stripDocx = (n: string) => n.replace(/\.docx$/i, '');
/** The folder a file sits in, as one name ("Aff"), not a path. */
export const parentName = (p: string) => { const parts = p.split(SEP); return parts.length > 1 ? parts[parts.length - 2] : ''; };

/** Open docs first, then recents, then indexed files; each path appears once, as its first source. */
export function collectHits(
  open: { id: number; name: string; path?: string }[],
  recents: { name: string; path?: string; folder: string; when: number }[],
  files: { path: string; mtime: number }[],
): FileHit[] {
  const seen = new Set<string>();
  const out: FileHit[] = [];
  const add = (h: FileHit) => {
    const k = h.path ? `p:${h.path}` : `n:${h.name}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(h);
  };
  for (const d of open) add({ key: `o${d.id}`, name: d.name, folder: d.path ? parentName(d.path) : '', path: d.path, docId: d.id, kind: 'open', when: Infinity });
  for (const r of recents) add({ key: `r:${r.path ?? r.name}`, name: r.name, folder: r.folder, path: r.path, kind: 'recent', when: r.when });
  for (const f of files) add({ key: `f:${f.path}`, name: stripDocx(base(f.path)), folder: parentName(f.path), path: f.path, kind: 'file', when: f.mtime });
  return out;
}

const words = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean);

/** Fast inline equivalent of `/[\s\-_.·()[\]]/` using character codes. */
function isBoundary(cc: number): boolean {
  if (cc < 128) {
    return cc <= 32
      ? (cc === 32 || (cc >= 9 && cc <= 13))
      : (cc === 45 || cc === 95 || cc === 46 || cc === 40 || cc === 41 || cc === 91 || cc === 93);
  }
  return cc === 183 || cc === 160 || cc === 0xfeff || cc === 0x1680 || (cc >= 0x2000 && cc <= 0x200a)
    || cc === 0x2028 || cc === 0x2029 || cc === 0x202f || cc === 0x205f || cc === 0x3000;
}

const lowerCache = new WeakMap<FileHit, { nameLow: string; folderLow: string }>();

/** How well one query word matches `text` (lowercase): 0 = not at all. */
function wordScore(w: string, text: string): number {
  const i = text.indexOf(w);
  if (i === 0) return 100;
  if (i > 0) {
    // the start of a word ("2ac" in "Aff---2AC"), or a run inside one
    let at = i;
    while (at >= 0 && !(at === 0 || isBoundary(text.charCodeAt(at - 1)))) at = text.indexOf(w, at + 1);
    return at >= 0 ? 80 : 55;
  }
  // abbreviations: each letter comes later in the same word ("cp" for "Counterplan") or starts a new
  // word ("cpda" for "China CP DA"), so letters scattered across words ("cap" in "China CP DA") don't count
  const wLen = w.length, tLen = text.length;
  if (wLen < 2 || tLen < wLen) return 0;
  // O(text.length) zero-allocation fast-reject: every char of w must appear in order, starting at a word start
  let wi = 0;
  let target = w.charCodeAt(0);
  for (let k = 0; k < tLen; k++) {
    const cc = text.charCodeAt(k);
    if (cc === target) {
      if (wi === 0 && (isBoundary(cc) || (k > 0 && !isBoundary(text.charCodeAt(k - 1))))) continue;
      wi++;
      if (wi === wLen) break;
      target = w.charCodeAt(wi);
    }
  }
  if (wi < wLen) return 0;

  const wordOf = new Uint16Array(tLen);
  const isStart = new Uint8Array(tLen);
  let prevB = true;
  let wordNum = 0;
  for (let k = 0; k < tLen; k++) {
    const b = isBoundary(text.charCodeAt(k));
    if (k > 0 && prevB && !b) wordNum++;
    wordOf[k] = wordNum;
    if (!b && prevB) isStart[k] = 1;
    prevB = b;
  }
  const stride = tLen + 1;
  const failed = new Uint8Array(wLen * stride); // (word letter, text position) pairs already tried: keeps it polynomial
  const from = (idx: number, prev: number): boolean => {
    if (idx === wLen) return true;
    const cell = idx * stride + prev + 1;
    if (failed[cell]) return false;
    const ch = w.charCodeAt(idx);
    const prevWord = prev >= 0 ? wordOf[prev] : -1;
    for (let k = prev + 1; k < tLen; k++) {
      if (text.charCodeAt(k) === ch && ((idx > 0 && wordOf[k] === prevWord) || isStart[k]) && from(idx + 1, k)) return true;
    }
    failed[cell] = 1;
    return false;
  };
  return from(0, -1) ? 35 : 0;
}

/** Rank `hits` against `query`: every word must match the name (or, weaker, the folder). Empty query keeps the order. */
export function rankHits(hits: FileHit[], query: string, limit = 50): FileHit[] {
  const ws = words(query);
  if (!ws.length) return hits.slice(0, limit);
  const fullQuery = ws.join(' ');
  const scored: [FileHit, number][] = [];
  for (const h of hits) {
    let low = lowerCache.get(h);
    if (!low) {
      low = { nameLow: h.name.toLowerCase(), folderLow: h.folder.toLowerCase() };
      lowerCache.set(h, low);
    }
    const name = low.nameLow, folder = low.folderLow;
    let total = 0;
    for (const w of ws) {
      const s = Math.max(wordScore(w, name), wordScore(w, folder) * 0.4);
      if (!s) { total = -1; break; }
      total += s;
    }
    if (total < 0) continue;
    // a whole-name match wins; then shorter names (less left unmatched); open docs edge out the rest
    if (name === fullQuery) total += 50;
    total -= Math.min(20, name.length / 4);
    if (h.kind === 'open') total += 8;
    scored.push([h, total]);
  }
  scored.sort((a, b) => b[1] - a[1] || b[0].when - a[0].when);
  return scored.slice(0, limit).map(([h]) => h);
}
