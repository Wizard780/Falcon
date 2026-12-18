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

const lastSep = (p: string, from = p.length - 1) => Math.max(p.lastIndexOf('/', from), p.lastIndexOf('\\', from));
const base = (p: string) => { const i = lastSep(p); return i >= 0 ? p.slice(i + 1) : p; };
export const stripDocx = (n: string) => (n.length >= 5 && n.slice(-5).toLowerCase() === '.docx' ? n.slice(0, -5) : n);
/** The folder a file sits in, as one name ("Aff"), not a path. */
export const parentName = (p: string) => {
  const i = lastSep(p);
  return i > 0 ? p.slice(lastSep(p, i - 1) + 1, i) : '';
};

const flat = (p: string) => {
  const s = p.includes('\\') ? p.replace(/\\/g, '/') : p;
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return end === s.length ? s : s.slice(0, end);
};
/** A test for whether a path is hidden: it's one of `hidden`, or inside a folder that is. */
export function hiddenTest(hidden: readonly string[]) {
  if (!hidden.length) return () => false;
  const dirs = hidden.map(flat);
  const prefixes = dirs.map((d) => `${d}/`);
  return (path: string) => {
    const p = flat(path);
    for (let i = 0; i < dirs.length; i++) if (p === dirs[i] || p.startsWith(prefixes[i])) return true;
    return false;
  };
}

/** Is `path` somewhere inside folder `dir` (not `dir` itself)? Either slash counts. */
export const isUnder = (path: string, dir: string) => flat(path).startsWith(`${flat(dir)}/`);
/** The folder a path sits in, as a slash-normalized path ('' at the top). */
const parentPath = (p: string) => {
  const f = flat(p);
  let i = f.lastIndexOf('/');
  while (i > 0 && f.charCodeAt(i - 1) === 47) i--;
  return i > 0 ? f.slice(0, i) : '';
};
const trimSep = (p: string) => {
  let end = p.length;
  while (end > 0) {
    const c = p.charCodeAt(end - 1);
    if (c !== 47 && c !== 92) break;
    end--;
  }
  return end === p.length ? p : p.slice(0, end);
};

/**
 * Every folder that holds an indexed file, from each search folder down, keyed by its slash-normalized path. A folder
 * counts every file under it, and its `when` is the newest of them. Hidden paths, and folders left empty by them, are out.
 */
export function folderIndex(files: readonly { path: string; mtime: number; root?: string }[], roots: readonly string[] = [], hidden: readonly string[] = []) {
  const gone = hidden.length ? hiddenTest(hidden) : null;
  const topSet = new Set<string>();
  for (let i = 0; i < roots.length; i++) if (roots[i]) topSet.add(trimSep(roots[i]));
  for (let i = 0; i < files.length; i++) { const r = files[i].root; if (r) topSet.add(trimSep(r)); }
  const tops = [...topSet]
    .sort((a, b) => b.length - a.length)
    .map((raw) => {
      const fl = flat(raw);
      return { raw, fl, prefix: `${fl}/`, stop: fl.length, source: base(raw) };
    });
  // fast O(1) root lookup when no search folder is nested inside another (the normal case)
  const nested = tops.some((a, i) => tops.some((b, j) => i !== j && a.fl.startsWith(b.prefix)));
  const byRoot = nested ? null : new Map(tops.map((t) => [t.raw, t]));
  const out = new Map<string, FileHit>();
  const parentOf = new Map<FileHit, FileHit | null>();
  for (let fi = 0; fi < files.length; fi++) {
    const f = files[fi];
    const fp = flat(f.path);
    if (gone && gone(fp)) continue;
    let top = byRoot && f.root ? byRoot.get(f.root) ?? byRoot.get(trimSep(f.root)) : undefined;
    if (!top || !fp.startsWith(top.prefix)) {
      top = undefined;
      for (let ti = 0; ti < tops.length; ti++) {
        if (fp.startsWith(tops[ti].prefix)) { top = tops[ti]; break; }
      }
    }
    if (!top) continue;
    const mtime = f.mtime, stop = top.stop;
    const leafAt = fp.lastIndexOf('/');
    if (leafAt < stop) continue;
    const leafKey = leafAt > 0 && fp.charCodeAt(leafAt - 1) === 47 ? flat(fp.slice(0, leafAt)) : fp.slice(0, leafAt);
    const existing = out.get(leafKey);
    if (existing) {
      // leaf folder and all its ancestors already exist: update counts and mtimes without slicing paths
      let cur: FileHit | null | undefined = existing;
      while (cur) {
        cur.count! += 1;
        if (mtime > cur.when) cur.when = mtime;
        cur = parentOf.get(cur);
      }
      continue;
    }
    // walk up from the file's folder to its search folder; flat() only swaps slashes, so indexes match the real path
    let child: FileHit | null = null;
    for (let at = leafAt; at >= stop; at = at > 0 ? fp.lastIndexOf('/', at - 1) : -1) {
      const k = at > 0 && fp.charCodeAt(at - 1) === 47 ? flat(fp.slice(0, at)) : fp.slice(0, at);
      const d = out.get(k);
      if (d) {
        if (child) parentOf.set(child, d);
        let cur: FileHit | null | undefined = d;
        while (cur) {
          cur.count! += 1;
          if (mtime > cur.when) cur.when = mtime;
          cur = parentOf.get(cur);
        }
        child = null;
        break;
      }
      const p = f.path.slice(0, at);
      const hit: FileHit = { key: `d:${p}`, name: base(p), folder: at === stop ? '' : parentName(p), path: p, kind: 'folder', when: mtime, count: 1, source: top.source };
      out.set(k, hit);
      if (child) parentOf.set(child, hit);
      child = hit;
    }
    if (child) parentOf.set(child, null);
  }
  return out;
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

/** What's directly inside `dir`: its folders, then its files, each by name. With no `dir`, the search folders themselves. */
export function folderChildren(index: Map<string, FileHit>, files: readonly { path: string }[], dir: string | null) {
  const d = dir === null ? null : flat(dir);
  // a search folder is the only kind with no parent name
  const folders = [...index.values()].filter((h) => (d === null ? !h.folder : parentPath(h.path!) === d)).sort(byName);
  const inside = d === null ? [] : files.filter((f) => parentPath(f.path) === d);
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
  const gone = hidden.length ? hiddenTest(hidden) : null;
  const seenPath = new Set<string>();
  const seenName = new Set<string>();
  const out: FileHit[] = [];
  const add = (h: FileHit) => {
    const s = h.path ? seenPath : seenName;
    const k = h.path ?? h.name;
    if (s.has(k)) return;
    s.add(k);
    out.push(h);
  };
  for (let i = 0; i < open.length; i++) {
    const d = open[i];
    add({ key: `o${d.id}`, name: d.name, folder: d.path ? parentName(d.path) : '', path: d.path, docId: d.id, kind: 'open', when: Infinity });
  }
  for (let i = 0; i < recents.length; i++) {
    const r = recents[i];
    if (!r.path || !gone || !gone(r.path)) add({ key: `r:${r.path ?? r.name}`, name: r.name, folder: r.folder, path: r.path, kind: 'recent', when: r.when });
  }
  const rootInfo = new Map<string, { trimmed: string; source: string }>();
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const p = f.path;
    if (gone && gone(p)) continue;
    let source: string | undefined;
    if (f.root) {
      let info = rootInfo.get(f.root);
      if (!info) {
        const trimmed = trimSep(f.root);
        info = { trimmed, source: base(trimmed) };
        rootInfo.set(f.root, info);
      }
      source = info.source;
    }
    if (seenPath.has(p)) continue;
    seenPath.add(p);
    const s1 = lastSep(p);
    const fname = s1 >= 0 ? p.slice(s1 + 1) : p;
    const folder = s1 > 0 ? p.slice(lastSep(p, s1 - 1) + 1, s1) : '';
    out.push({ key: `f:${p}`, name: stripDocx(fname), folder, path: p, kind: 'file', when: f.mtime, source });
  }
  if (!starred.length && !pinned.length) return out;
  const stars = new Set(starred), pins = new Set(pinned);
  // a copy is the same path inside another search folder (Dropbox/DA/x and Team Dropbox/DA/x), not just the same name
  const roots = [...new Set([...rootInfo.values()].map((v) => v.trimmed))].sort((a, b) => b.length - a.length);
  const rel = (p?: string) => {
    if (!p) return undefined;
    for (let i = 0; i < roots.length; i++) {
      const r = roots[i];
      if (p.startsWith(r)) {
        const ch = p.charCodeAt(r.length);
        if (ch === 47 || ch === 92) {
          const sub = p.slice(r.length + 1);
          return (sub.includes('\\') ? sub.replace(/\\/g, '/') : sub).toLowerCase();
        }
      }
    }
    return undefined;
  };
  const mark = new Map<FileHit, FileHit>();
  const byRel = new Map<string, FileHit>();
  const byRelFirst = new Set<number>();
  for (let i = 0; i < out.length; i++) {
    const h = out[i];
    if (!h.path || (!stars.has(h.path) && !pins.has(h.path))) continue;
    const m: FileHit = { ...h, starred: stars.has(h.path) || undefined, pinned: pins.has(h.path) || undefined, hidden: 0 };
    mark.set(h, m);
    const rk = rel(h.path);
    if (rk) {
      byRel.set(rk, m);
      const bi = rk.lastIndexOf('/');
      if (bi + 1 < rk.length) byRelFirst.add(rk.charCodeAt(bi + 1));
    }
  }
  const top: FileHit[] = [], rest: FileHit[] = [];
  for (let i = 0; i < out.length; i++) {
    const h = out[i];
    const m = mark.get(h);
    if (m) { (m.pinned ? top : rest).push(m); continue; }
    if (h.kind !== 'open' && h.path && byRel.size) {
      const p = h.path;
      const s1 = lastSep(p);
      const c = s1 + 1 < p.length ? p.charCodeAt(s1 + 1) : 0;
      const lc = c >= 65 && c <= 90 ? c + 32 : c;
      if (c >= 128 || byRelFirst.has(lc)) {
        const rk = rel(p);
        const twin = rk ? byRel.get(rk) : undefined;
        if (twin) { twin.hidden! += 1; continue; }
      }
    }
    rest.push(h);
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
