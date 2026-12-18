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
  /** a folder is browsed into, never opened */
  kind: 'open' | 'recent' | 'file' | 'folder';
  when: number;
  /** a folder: how many files are anywhere under it */
  count?: number;
  /** the search folder it came from ("Dropbox", "Team Dropbox"), so same-named files can be told apart */
  source?: string;
  /** starred: first among what matches a search, and its copies in other search folders are hidden */
  starred?: boolean;
  /** pinned: like starred, and it also always shows, first, with the box empty */
  pinned?: boolean;
  /** how many copies this starred or pinned one hides */
  hidden?: number;
};

const SEP = /[\\/]/;
const base = (p: string) => p.split(SEP).pop() ?? p;
export const stripDocx = (n: string) => n.replace(/\.docx$/i, '');
/** The folder a file sits in, as one name ("Aff"), not a path. */
export const parentName = (p: string) => { const parts = p.split(SEP); return parts.length > 1 ? parts[parts.length - 2] : ''; };

const flat = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
/** A test for whether a path is hidden: it's one of `hidden`, or inside a folder that is. */
export function hiddenTest(hidden: readonly string[]) {
  const dirs = hidden.map(flat);
  return (path: string) => { const p = flat(path); return dirs.some((d) => p === d || p.startsWith(`${d}/`)); };
}

/** Is `path` somewhere inside folder `dir` (not `dir` itself)? Either slash counts. */
export const isUnder = (path: string, dir: string) => flat(path).startsWith(`${flat(dir)}/`);
/** The folder a path sits in, as a path ('' at the top). */
const parentPath = (p: string) => p.slice(0, Math.max(0, flat(p).lastIndexOf('/')));
const trimSep = (p: string) => p.replace(/[\\/]+$/, '');

/**
 * Every folder that holds an indexed file, from each search folder down, keyed by its slash-normalized path. A folder
 * counts every file under it, and its `when` is the newest of them. Hidden paths, and folders left empty by them, are out.
 */
export function folderIndex(files: readonly { path: string; mtime: number; root?: string }[], roots: readonly string[] = [], hidden: readonly string[] = []) {
  const gone = hiddenTest(hidden);
  const tops = [...new Set([...roots, ...files.map((f) => f.root ?? '')].filter(Boolean).map(trimSep))].sort((a, b) => b.length - a.length);
  const out = new Map<string, FileHit>();
  for (const f of files) {
    if (gone(f.path)) continue;
    const top = tops.find((r) => isUnder(f.path, r));
    if (!top) continue;
    const source = base(top), stop = flat(top).length, fp = flat(f.path);
    // walk up from the file's folder to its search folder; flat() only swaps slashes, so indexes match the real path
    for (let at = fp.lastIndexOf('/'); at >= stop; at = fp.lastIndexOf('/', at - 1)) {
      const p = f.path.slice(0, at), k = flat(p);
      const d = out.get(k);
      if (d) { d.count! += 1; d.when = Math.max(d.when, f.mtime); continue; }
      out.set(k, { key: `d:${p}`, name: base(p), folder: at === stop ? '' : parentName(p), path: p, kind: 'folder', when: f.mtime, count: 1, source });
    }
  }
  return out;
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/** What's directly inside `dir`: its folders, then its files, each by name. With no `dir`, the search folders themselves. */
export function folderChildren(index: Map<string, FileHit>, files: readonly { path: string }[], dir: string | null) {
  const d = dir === null ? null : flat(dir);
  // a search folder is the only kind with no parent name
  const folders = [...index.values()].filter((h) => (d === null ? !h.folder : flat(parentPath(h.path!)) === d)).sort(byName);
  const inside = d === null ? [] : files.filter((f) => flat(parentPath(f.path)) === d);
  return { folders, files: inside };
}

/** The breadcrumb for `dir`: the top ("Files"), its search folder, then each folder down to it. */
export function folderTrail(index: Map<string, FileHit>, dir: string | null): { name: string; path: string | null }[] {
  const trail: { name: string; path: string | null }[] = [];
  for (let p = dir; p; p = parentPath(p)) {
    const h = index.get(flat(p));
    if (!h) break;
    trail.unshift({ name: h.name, path: h.path! });
    if (!h.folder) break; // a search folder: nothing above it is browsable
  }
  return [{ name: 'Files', path: null }, ...trail];
}

/** A file's date as the list shows it: Today, Yesterday, a weekday this week, "Oct 28" this year, else with the year. */
export function shortDate(ms: number, now = Date.now()) {
  if (!ms) return '';
  const day = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  const days = Math.round((day(now) - day(ms)) / 864e5);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  const d = new Date(ms);
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, d.getFullYear() === new Date(now).getFullYear() ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * Pinned files first, then open docs, recents and indexed files; each path appears once, as its first source.
 * Starred files keep their place (a search puts them on top). A starred or pinned file hides its copies: the same
 * path inside another search folder (an open one stays: it's open). Hidden paths are left out, unless they're open.
 */
export function collectHits(
  open: { id: number; name: string; path?: string }[],
  recents: { name: string; path?: string; folder: string; when: number }[],
  files: { path: string; mtime: number; root?: string }[],
  starred: readonly string[] = [],
  pinned: readonly string[] = [],
  hidden: readonly string[] = [],
): FileHit[] {
  const gone = hiddenTest(hidden);
  const seen = new Set<string>();
  const out: FileHit[] = [];
  const add = (h: FileHit) => {
    const k = h.path ? `p:${h.path}` : `n:${h.name}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(h);
  };
  for (const d of open) add({ key: `o${d.id}`, name: d.name, folder: d.path ? parentName(d.path) : '', path: d.path, docId: d.id, kind: 'open', when: Infinity });
  for (const r of recents) if (!r.path || !gone(r.path)) add({ key: `r:${r.path ?? r.name}`, name: r.name, folder: r.folder, path: r.path, kind: 'recent', when: r.when });
  for (const f of files) if (!gone(f.path)) add({ key: `f:${f.path}`, name: stripDocx(base(f.path)), folder: parentName(f.path), path: f.path, kind: 'file', when: f.mtime, source: f.root ? base(f.root.replace(/[\\/]+$/, '')) : undefined });
  if (!starred.length && !pinned.length) return out;
  const stars = new Set(starred), pins = new Set(pinned);
  const marked = (h: FileHit) => !!h.path && (stars.has(h.path) || pins.has(h.path));
  // a copy is the same path inside another search folder (Dropbox/DA/x and Team Dropbox/DA/x), not just the same name
  const roots = [...new Set(files.map((f) => f.root?.replace(/[\\/]+$/, '')).filter((r): r is string => !!r))].sort((a, b) => b.length - a.length);
  const rel = (p?: string) => {
    const r = p && roots.find((r) => p.startsWith(r) && SEP.test(p[r.length] ?? ''));
    return r ? p.slice(r.length + 1).replace(/\\/g, '/').toLowerCase() : undefined;
  };
  const mark = new Map(out.filter(marked).map((h) => [h, { ...h, starred: stars.has(h.path!) || undefined, pinned: pins.has(h.path!) || undefined, hidden: 0 }]));
  const byRel = new Map([...mark.values()].flatMap((h) => { const k = rel(h.path); return k ? [[k, h] as const] : []; }));
  const top: FileHit[] = [], rest: FileHit[] = [];
  for (const h of out) {
    const m = mark.get(h);
    if (m) { (m.pinned ? top : rest).push(m); continue; }
    const k = h.kind !== 'open' ? rel(h.path) : undefined;
    const twin = k ? byRel.get(k) : undefined;
    if (twin) twin.hidden! += 1; else rest.push(h);
  }
  return [...top, ...rest];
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

type Indexed = { lower: string; wordOf: Uint16Array | null; isStart: Uint8Array | null };
const hitCache = new WeakMap<FileHit, { name: Indexed; folder: Indexed }>();

function prep(s: string): Indexed {
  return { lower: s.toLowerCase(), wordOf: null, isStart: null };
}
function ensureBounds(ix: Indexed) {
  if (ix.wordOf) return;
  const text = ix.lower, len = text.length;
  const wordOf = new Uint16Array(len);
  const isStart = new Uint8Array(len);
  let prevB = true, n = 0;
  for (let k = 0; k < len; k++) {
    const b = isBoundary(text.charCodeAt(k));
    if (!b && prevB) {
      if (k > 0) n++;
      isStart[k] = 1;
    }
    wordOf[k] = n;
    prevB = b;
  }
  ix.wordOf = wordOf;
  ix.isStart = isStart;
}

/** How well one query word matches `ix` (lowercase): 0 = not at all. */
function wordScore(w: string, ix: Indexed): number {
  const text = ix.lower;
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
  const wlen = w.length;
  if (wlen < 2 || text.length < wlen) return 0;
  // Quick character-presence filter (first char must start a word) before allocating/walking boundary arrays
  for (let wi = 0, p = 0; wi < wlen; wi++) {
    p = text.indexOf(w[wi], p);
    if (wi === 0) {
      while (p >= 0 && (isBoundary(text.charCodeAt(p)) || (p > 0 && !isBoundary(text.charCodeAt(p - 1))))) {
        p = text.indexOf(w[0], p + 1);
      }
    }
    if (p < 0) return 0;
    p++;
  }
  ensureBounds(ix);
  const wordOf = ix.wordOf!, isStart = ix.isStart!, tlen = text.length;
  const stride = tlen + 1;
  const failed = new Uint8Array(wlen * stride);
  const from = (wi: number, prev: number): boolean => {
    if (wi === wlen) return true;
    const key = wi * stride + prev + 1;
    if (failed[key]) return false;
    const ch = w.charCodeAt(wi);
    const prevWord = prev >= 0 ? wordOf[prev] : -1;
    for (let k = prev + 1; k < tlen; k++) {
      if (text.charCodeAt(k) === ch && ((wi > 0 && wordOf[k] === prevWord) || isStart[k]) && from(wi + 1, k)) return true;
    }
    failed[key] = 1;
    return false;
  };
  return from(0, -1) ? 35 : 0;
}

/** Rank `hits` against `query`: every word must match the name (or, weaker, the folder). Empty query keeps the order. */
export function rankHits(hits: FileHit[], query: string, limit = 50): FileHit[] {
  const ws = words(query);
  if (!ws.length) return hits.slice(0, limit);
  const joined = ws.join(' ');
  const scored: [FileHit, number][] = [];
  for (let hi = 0; hi < hits.length; hi++) {
    const h = hits[hi];
    let c = hitCache.get(h);
    if (!c) hitCache.set(h, (c = { name: prep(h.name), folder: prep(h.folder) }));
    const name = c.name, folder = c.folder;
    let total = 0;
    for (let wi = 0; wi < ws.length; wi++) {
      const w = ws[wi];
      const sn = wordScore(w, name);
      const s = sn >= 40 ? sn : Math.max(sn, wordScore(w, folder) * 0.4);
      if (!s) { total = -1; break; }
      total += s;
    }
    if (total < 0) continue;
    // a whole-name match wins; then shorter names (less left unmatched); open docs edge out the rest
    if (name.lower === joined) total += 50;
    total -= Math.min(20, name.lower.length / 4);
    if (h.kind === 'open') total += 8;
    if (h.starred || h.pinned) total += 120; // starred and pinned files go to the very top of what matches
    scored.push([h, total]);
  }
  scored.sort((a, b) => b[1] - a[1] || b[0].when - a[0].when);
  return scored.slice(0, limit).map(([h]) => h);
}
