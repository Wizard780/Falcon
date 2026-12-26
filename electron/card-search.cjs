// Search cards' index: what lets a search over a million-plus cards answer in a few milliseconds without holding them.
// A query is split on whitespace, so each of its words can only show up inside one whitespace-split token of a card.
// So a word's matches are the distinct tokens that contain it (a few MB of text to look through, not hundreds), then
// the cards those tokens are in. Whether a word is at the start of a word, or starts the cite, is the same inside the
// token as in the whole text, so it's worked out once per token. Results are exactly what reading every card gives.
// The index stays in its file. A search reads the pieces it needs (the word lists, the cards those words are in) with
// positional reads, so the operating system's file cache holds the data, not this process: a big backfile is ~600 MB
// on disk and a few MB here. It's built the same way: written out column by column, then turned around in passes
// that each hold a few MB, so building one never holds the whole backfile either.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const SPACE = /\s+/;
const HEADS_SPLIT = /[\s\u0001]+/;
const MAGIC = 'FALCONCARDS5';
const MAGIC4 = 'FALCONCARDS4';
const WORD = /[\p{L}\p{N}]/u;
const enc = new TextEncoder();
const NL = Buffer.from('\n');
const PROV = 0x80000000; // a token or heading number given while building, before it's matched against the old index
const NONE = 0xffffffff;
const U8 = Uint8Array, U32 = Uint32Array, I32 = Int32Array, F64 = Float64Array;

// ---------- the file ----------

// The sections, in file order. Counts: N cards, T card tokens, F files, H headings, HT heading tokens, V tokens,
// Hv heading words, Nv file name words, NT file name word postings.
const SECTIONS = [
  ['fileFirst', U32], ['mtime', F64], ['fsize', F64], ['fbad', U8], ['pathOff', U32], ['pathText', U8],
  ['cardStart', U32], ['toks', U32], ['headOf', U32], ['cite1', I32], ['citeBits', U8], ['strOff', U32], ['blob', U8],
  ['gh', F64], ['gh2', U32], ['group', U32], ['has', U32], ['starts', U32],
  ['headOff', U32], ['headText', U8], ['hStart', U32], ['hToks', U32], ['hcOff', U32], ['hcRows', U32],
  ['tcTextOff', U32], ['tcText', U8], ['tcOff', U32], ['tcRows', U32],
  ['hvTextOff', U32], ['hvText', U8], ['hOff', U32], ['hRows', U32],
  ['nvTextOff', U32], ['nvText', U8], ['nOff', U32], ['nRows', U32],
  ['pairCost', U32],
];
const COUNTS = ['N', 'G', 'F', 'H', 'V', 'Hv', 'Nv', 'stale'];
const HEAD = 16 + 8 * (COUNTS.length + SECTIONS.length);
const align = (n) => n + ((8 - (n % 8)) % 8);
// a word's cost (how many postings walking it would read, at most) by character pair or character, hashed into a table
const PAIRS = 49152;
const pairKey = (a, b) => (a < 128 && b < 128 ? (a << 7) | b : 16384 + ((Math.imul(a, 65599) + b) >>> 0) % 16384);
const charKey = (a) => 32768 + (a % 16384);

/** Where each section starts, from their lengths. */
function layout(lens) {
  const at = [];
  let o = align(HEAD);
  SECTIONS.forEach(([, T], i) => { at.push(o); o = align(o + lens[i] * T.BYTES_PER_ELEMENT); });
  return { at, end: o };
}

function readAll(fd, view, bytes, pos) {
  const u8 = view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  for (let got = 0; got < bytes;) {
    const n = fs.readSync(fd, u8, got, bytes - got, pos + got);
    if (n <= 0) throw new Error('short read');
    got += n;
  }
}
function writeAll(fd, view, bytes, pos) {
  const u8 = view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  for (let put = 0; put < bytes;) put += fs.writeSync(fd, u8, put, bytes - put, pos + put);
}

/** One section of a file, read a block at a time: get(i) for one value, each(a, b, fn) for a run of them. Reads that
 *  go up (as nearly all do) read each block once. */
class Col {
  constructor(fd, at, n, T, per = 4096) { this.fd = fd; this.at = at; this.n = n; this.T = T; this.per = per; this.a = null; this.lo = 0; this.hi = 0; }
  fill(i, want = this.per) {
    if (!(i >= 0 && i < this.n)) throw new RangeError('outside the index');
    if (!this.a) this.a = new this.T(this.per);
    const k = Math.min(this.per, Math.max(1, want), this.n - i), B = this.T.BYTES_PER_ELEMENT;
    readAll(this.fd, this.a, k * B, this.at + i * B);
    this.lo = i; this.hi = i + k;
  }
  get(i) {
    if (this.full) { if (!(i >= 0 && i < this.n)) throw new RangeError('outside the index'); return this.full[i]; }
    if (i < this.lo || i >= this.hi) this.fill(i);
    return this.a[i - this.lo];
  }
  /** The whole section, read once and kept until let go (see rest()): for what a burst of typing reads again and
   *  again, such as the word list and each card's group. */
  all() { return (this.full ??= this.slice(0, this.n)); }
  /** fn(array, from, to, at) for the values [a, b), in pieces: array[i] is value at + i. */
  each(a, b, fn) {
    if (this.full) { if (a < b) { if (!(a >= 0 && b <= this.n)) throw new RangeError('outside the index'); fn(this.full, a, b, 0); } return; }
    while (a < b) {
      if (a < this.lo || a >= this.hi) this.fill(a, b - a);
      const e = Math.min(b, this.hi);
      fn(this.a, a - this.lo, e - this.lo, this.lo);
      a = e;
    }
  }
  /** Reads [a, b) in one go when it fits, so each() over runs inside it reads nothing more. */
  cover(a, b) { if (b > a && (a < this.lo || b > this.hi) && b - a <= this.per) this.fill(a, b - a); }
  /** The values [a, b), in an array of their own. */
  slice(a, b) {
    if (!(a >= 0 && b <= this.n && a <= b)) throw new RangeError('outside the index');
    const out = new this.T(b - a);
    readAll(this.fd, out, (b - a) * this.T.BYTES_PER_ELEMENT, this.at + a * this.T.BYTES_PER_ELEMENT);
    return out;
  }
  /** The values [a, b), read into `out` (which they fit), as a view of it. */
  into(a, b, out) {
    if (!(a >= 0 && b <= this.n && a <= b && b - a <= out.length)) throw new RangeError('outside the index');
    readAll(this.fd, out, (b - a) * this.T.BYTES_PER_ELEMENT, this.at + a * this.T.BYTES_PER_ELEMENT);
    return out.subarray(0, b - a);
  }
  text(a, b) { const u = this.slice(a, b); return Buffer.from(u.buffer, u.byteOffset, u.length).toString('utf8'); }
}

/** A typed array that grows (lists made while searching stay out of the JS heap, which keeps what it grows to). */
class Grow {
  constructor(T = U32, n = 256) { this.a = new T(n); this.n = 0; }
  push(v) { if (this.n === this.a.length) { const b = new this.a.constructor(this.n * 2); b.set(this.a); this.a = b; } this.a[this.n++] = v; }
  view() { return this.a.subarray(0, this.n); }
}

/** visit(k) for each run [as[k], bs[k]) of `col` (ascending by start), reading runs that sit close together at once. */
function runs(col, as, bs, visit) {
  for (let k = 0; k < as.length;) {
    let j = k + 1, b = bs[k];
    while (j < as.length && as[j] - b < 2048 && bs[j] - as[k] <= col.per) { b = Math.max(b, bs[j]); j++; }
    col.cover(as[k], b);
    for (; k < j; k++) visit(k);
  }
}

// bigger blocks for what's read in long runs
const BLOCK = { toks: 16384, tcRows: 65536, hcRows: 65536, hRows: 16384, nRows: 16384, blob: 4096, cite1: 16384, group: 16384, citeBits: 16384, has: 16384, starts: 16384, headOf: 16384, cardStart: 16384, tcText: 1, hvText: 1, nvText: 1 };

/** An index file, open for searching, or null when there isn't one (or it's from an older Falcon, or damaged).
 *  `tail`: more may follow the index in the file (a changes index's, see openChanges). */
function open(file, tail = false) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return null; }
  try {
    const st = fs.fstatSync(fd), size = st.size;
    if (size < HEAD) throw new Error('short');
    const pre = Buffer.alloc(HEAD);
    readAll(fd, pre, HEAD, 0);
    if (pre.toString('latin1', 0, MAGIC.length) !== MAGIC) throw new Error('not one');
    const nums = new F64(pre.buffer.slice(pre.byteOffset + 16, pre.byteOffset + HEAD));
    // what tells this file from another one, for a changes index made beside it
    const ix = { fd, file, size, mtimeMs: st.mtimeMs, ino: st.ino, sum: hash(pre.toString('latin1')) };
    COUNTS.forEach((k, i) => { ix[k] = nums[i]; });
    ix.stale = !!ix.stale;
    const lens = Array.from(nums.subarray(COUNTS.length));
    const { at, end } = layout(lens);
    if (tail ? end > size : end !== size) throw new Error('size');
    ix.end = end;
    ix.c = {};
    SECTIONS.forEach(([k, T], i) => { ix.c[k] = new Col(fd, at[i], lens[i], T, BLOCK[k] ?? 1024); });
    const c = ix.c, { N, F, H, V, Hv, Nv } = ix;
    const T = c.toks.n, HT = c.hToks.n;
    const sizes = [[c.fileFirst, F + 1], [c.mtime, F], [c.fsize, F], [c.fbad, F], [c.pathOff, F + 1], [c.cardStart, N + 1], [c.headOf, N],
      [c.cite1, N], [c.citeBits, N], [c.strOff, 2 * N + 1], [c.gh, N], [c.gh2, N], [c.group, N], [c.has, N], [c.starts, N],
      [c.headOff, H + 1], [c.hStart, H + 1], [c.hcOff, H + 1], [c.hcRows, N], [c.tcTextOff, V + 1], [c.tcOff, V + 1], [c.tcRows, T],
      [c.hvTextOff, Hv + 1], [c.hOff, Hv + 1], [c.hRows, HT], [c.nvTextOff, Nv + 1], [c.nOff, Nv + 1], [c.pairCost, PAIRS]];
    if (!(ix.G >= 0) || sizes.some(([a, n]) => a.n !== n)) throw new Error('sizes');
    // every number in range and every list of offsets in order, so a search never reads outside the file
    const ends = [[c.fileFirst, N], [c.pathOff, c.pathText.n], [c.cardStart, T], [c.strOff, c.blob.n], [c.headOff, c.headText.n],
      [c.hStart, HT], [c.hcOff, N], [c.tcTextOff, c.tcText.n], [c.tcOff, T], [c.hvTextOff, c.hvText.n], [c.hOff, HT],
      [c.nvTextOff, c.nvText.n], [c.nOff, c.nRows.n]];
    for (const [col, last] of ends) if (!ascending(col) || col.get(col.n - 1) !== last) throw new Error('offsets');
    for (const [col, n] of [[c.toks, V], [c.tcRows, N], [c.headOf, H], [c.group, ix.G], [c.hToks, Hv], [c.hcRows, N], [c.hRows, H], [c.nRows, F]]) if (!below(col, n)) throw new Error('range');
    if (!citesOk(c.cite1, V)) throw new Error('range');
    // the little that's kept in memory: which cards each file has, and when it was saved
    ix.fileFirst = c.fileFirst.slice(0, F + 1);
    ix.mtime = c.mtime.slice(0, F);
    ix.pairCost = c.pairCost.slice(0, PAIRS);
    ix.T = T; ix.HT = HT;
    ix.tc = { n: V, textOff: c.tcTextOff, text: c.tcText, off: c.tcOff, rows: c.tcRows };
    ix.hv = { n: Hv, textOff: c.hvTextOff, text: c.hvText, off: c.hOff, rows: c.hRows };
    ix.nv = { n: Nv, textOff: c.nvTextOff, text: c.nvText, off: c.nOff, rows: c.nRows };
    return ix;
  } catch {
    fs.closeSync(fd);
    return null;
  }
}

function ascending(col) {
  let prev = 0, ok = true;
  col.each(0, col.n, (a, i, e) => { for (; i < e; i++) { if (a[i] < prev) { ok = false; return; } prev = a[i]; } });
  return ok;
}
function below(col, n) {
  let ok = true;
  col.each(0, col.n, (a, i, e) => { for (; i < e; i++) if (a[i] >= n) { ok = false; return; } });
  return ok;
}
function citesOk(col, n) {
  let ok = true;
  col.each(0, col.n, (a, i, e) => { for (; i < e; i++) if (a[i] >= n || a[i] < -1) { ok = false; return; } });
  return ok;
}

function close(ix) {
  if (ix?.base) { close(ix.base); close(ix.delta); return; }
  if (ix?.fd != null) { try { fs.closeSync(ix.fd); } catch { /* already */ } ix.fd = null; }
}

/** Clears the temp files a build the app was quit in the middle of leaves behind. */
async function clearTemps(file) {
  const dir = path.dirname(file), base = path.basename(file);
  for (const n of await fsp.readdir(dir).catch(() => [])) if (n.startsWith(`${base}.`) && /\.tmp(\.\w+)?$/.test(n)) await fsp.rm(path.join(dir, n), { force: true }).catch(() => {});
}

/** open(), after clearing what a build cut off left behind. */
async function load(file) {
  await clearTemps(file);
  return open(file);
}

// An index with a changes index beside it (see openChanges) numbers the big one's cards and files first, then the
// changes index's: card NB + c is its card c, file FB + f its file f.
const part = (ix, c) => (c < ix.base.N ? [ix.base, c] : [ix.delta, c - ix.base.N]);

/** The file card `c` is in. */
function fileOf(ix, c) {
  if (ix.base) return c < ix.base.N ? fileOf(ix.base, c) : ix.base.F + fileOf(ix.delta, c - ix.base.N);
  const ff = ix.fileFirst;
  let lo = 0, hi = ix.F - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (ff[m] <= c) lo = m; else hi = m - 1; }
  return lo;
}
const filePath = (ix, f) => (ix.base ? (f < ix.base.F ? filePath(ix.base, f) : filePath(ix.delta, f - ix.base.F))
  : ix.c.pathText.text(ix.c.pathOff.get(f), ix.c.pathOff.get(f + 1)));
/** Card `c`'s place in its file (0 for the first card). */
const ordinal = (ix, c) => (ix.base ? ordinal(...part(ix, c)) : c - ix.fileFirst[fileOf(ix, c)]);
/** How many cards file `f` has. */
const cardsIn = (ix, f) => (ix.base ? (f < ix.base.F ? cardsIn(ix.base, f) : cardsIn(ix.delta, f - ix.base.F)) : ix.fileFirst[f + 1] - ix.fileFirst[f]);
/** How many files and cards there are to search. */
const counts = (ix) => (ix.base ? { files: ix.files, cards: ix.cards } : { files: ix.F, cards: ix.N });
/** Every file: [{ path, mtime, size, bad, id }] in search order; id is its number (see fileOf). */
function fileList(ix) {
  if (ix.base) {
    // the big index's files still in it, with each changed file before the big one's file it was given
    const a = fileList(ix.base), b = fileList(ix.delta), FB = ix.base.F, out = [];
    for (let f = 0, k = 0; f <= FB; f++) {
      for (; k < b.length && ix.before[k] <= f; k++) out.push({ ...b[k], id: FB + k });
      if (f < FB && !ix.gone[f]) out.push(a[f]);
    }
    return out;
  }
  const c = ix.c, out = [];
  const off = c.pathOff.slice(0, ix.F + 1), text = c.pathText.slice(0, c.pathText.n), size = c.fsize.slice(0, ix.F), bad = c.fbad.slice(0, ix.F);
  const t = Buffer.from(text.buffer, text.byteOffset, text.length);
  for (let f = 0; f < ix.F; f++) out.push({ path: t.toString('utf8', off[f], off[f + 1]), mtime: ix.mtime[f], size: size[f], bad: !!bad[f], id: f });
  return out;
}
const headText = (ix, h) => ix.c.headText.text(ix.c.headOff.get(h), ix.c.headOff.get(h + 1));

/** Card `c`'s [tag, cite, headings]. */
function card(ix, c) {
  if (ix.base) return card(...part(ix, c));
  const s = ix.c.strOff, a = s.get(2 * c), m = s.get(2 * c + 1), e = s.get(2 * c + 2);
  const u = ix.c.blob.slice(a, e), b = Buffer.from(u.buffer, u.byteOffset, u.length);
  return [b.toString('utf8', 0, m - a), b.toString('utf8', m - a), headText(ix, ix.c.headOf.get(c))];
}

/** File `f`'s cards, as [[tag, cite, headings]]; with `hashes`, each with its group hashes too (the text that's
 *  saved can differ from what was hashed: a tag cut off inside an emoji), for building them into another index. */
function cardsOf(ix, f, hashes = false) {
  if (ix.base) return f < ix.base.F ? cardsOf(ix.base, f, hashes) : cardsOf(ix.delta, f - ix.base.F, hashes);
  const out = [];
  for (let c = ix.fileFirst[f]; c < ix.fileFirst[f + 1]; c++) out.push(hashes ? [...card(ix, c), ix.c.gh.get(c), ix.c.gh2.get(c)] : card(ix, c));
  return out;
}

// ---------- building ----------

/** A column written to a file of its own as it's made, read back once it's done. */
class Out {
  constructor(file, T) { this.file = file; this.fd = fs.openSync(file, 'w+'); this.T = T; this.buf = new T(65536 / T.BYTES_PER_ELEMENT); this.k = 0; this.n = 0; }
  push(v) { if (this.k === this.buf.length) this.flush(); this.buf[this.k++] = v; this.n++; }
  bytes(u8) {
    if (u8.length > this.buf.length - this.k) { this.flush(); if (u8.length > this.buf.length) { writeAll(this.fd, u8, u8.length, this.n); this.n += u8.length; return; } }
    this.buf.set(u8, this.k); this.k += u8.length; this.n += u8.length;
  }
  flush() { const B = this.T.BYTES_PER_ELEMENT; if (this.k) writeAll(this.fd, this.buf, this.k * B, (this.n - this.k) * B); this.k = 0; }
  col(per = 16384) { this.flush(); return new Col(this.fd, 0, this.n, this.T, per); }
  drop() { if (this.fd != null) { try { fs.closeSync(this.fd); } catch { /* closed */ } this.fd = null; } fs.rmSync(this.file, { force: true }); }
}

/** Writes one section of the index file, in order, from its start. */
class Put {
  constructor(fd, at, T) { this.fd = fd; this.at = at; this.T = T; this.buf = new T(65536 / T.BYTES_PER_ELEMENT); this.k = 0; this.n = 0; }
  push(v) { if (this.k === this.buf.length) this.flush(); this.buf[this.k++] = v; this.n++; }
  /** Appends a run of values (bytes, for a byte section). */
  bytes(a) { for (let i = 0; i < a.length;) { if (this.k === this.buf.length) this.flush(); const m = Math.min(a.length - i, this.buf.length - this.k); this.buf.set(a.subarray(i, i + m), this.k); this.k += m; i += m; this.n += m; } }
  flush() { const B = this.T.BYTES_PER_ELEMENT; if (this.k) writeAll(this.fd, this.buf, this.k * B, this.at + (this.n - this.k) * B); this.k = 0; }
}

/** Two independent hashes of a string: a 53-bit one to look it up by, and a 32-bit one to tell collisions apart. */
function hash(s) {
  let a = 0x811c9dc5, b = 0x9e3779b9, c = 0;
  for (let i = 0; i < s.length; i++) {
    const x = s.charCodeAt(i);
    a = Math.imul(a ^ x, 16777619);
    b = Math.imul(b ^ x, 0x5bd1e995); b ^= b >>> 15;
    c = (Math.imul(c, 31) + x) | 0;
  }
  return [(a >>> 0) * 2097152 + ((b >>> 0) >>> 11), (c ^ Math.imul(b, 0x27d4eb2d)) >>> 0];
}

const nameOf = (p) => path.basename(p).replace(/\.docx$/i, '').toLowerCase();

// A build runs in the process that answers searches: it lets them in every ~25 ms instead of holding them for seconds.
let breathAt = 0;
async function breathe() {
  if (performance.now() - breathAt < 25) return;
  await new Promise((r) => setImmediate(r));
  breathAt = performance.now();
}

/** Reads rows [0, nrows) of a list of lists (starts: where each row's values begin; null when each row is one value)
 *  a piece at a time: fn(r0, starts, vals, v0) with starts[r - r0] - v0 the row's first value in vals. */
async function rows(starts, vals, nrows, fn, buf = {}) {
  const R = 16384;
  buf.s ??= new U32(R + 1); buf.v ??= new U32(1 << 16);
  for (let r0 = 0; r0 < nrows; r0 += R) {
    const r1 = Math.min(nrows, r0 + R);
    const st = starts ? starts.into(r0, r1 + 1, buf.s) : null;
    const v0 = st ? st[0] : r0, v1 = st ? st[r1 - r0] : r1;
    if (v1 - v0 > buf.v.length) buf.v = new U32(v1 - v0);
    fn(r0, st, vals.into(v0, v1, buf.v), v0);
    await breathe();
  }
}
/** An array in memory, read like a section of the file. */
const inMemory = (arr) => ({ n: arr.length, into: (a, b, out) => { out.set(arr.subarray(a, b)); return out.subarray(0, b - a); } });

/** Turns rows -> values around into value -> rows (ascending): counts[v] rows have value v. Writes the offsets to `off`
 *  and the rows to `out`, in passes that each hold at most `budget` of them. */
async function invert(starts, vals, nrows, counts, off, out, budget = 1 << 21) {
  const V = counts.length, at = new Float64Array(V + 1);
  for (let v = 0; v < V; v++) at[v + 1] = at[v] + counts[v];
  for (let v = 0; v <= V; v++) off.push(at[v]);
  const buf = new U32(Math.min(budget, Math.max(1, at[V]))), pass = {};
  for (let lo = 0; lo < V;) {
    let hi = lo + 1;
    while (hi < V && at[hi + 1] - at[lo] <= budget) hi++;
    const base = at[lo], fill = new Float64Array(hi - lo);
    for (let v = lo; v < hi; v++) fill[v - lo] = at[v] - base;
    const big = at[hi] - base > buf.length ? new U32(at[hi] - base) : buf; // one value with more rows than the budget
    await rows(starts, vals, nrows, (r0, st, vs, v0) => {
      if (!st) { for (let k = 0; k < vs.length; k++) { const v = vs[k]; if (v >= lo && v < hi) big[fill[v - lo]++] = r0 + k; } return; }
      for (let r = 0; r + 1 < st.length; r++) for (let k = st[r] - v0, e = st[r + 1] - v0; k < e; k++) { const v = vs[k]; if (v >= lo && v < hi) big[fill[v - lo]++] = r0 + r; }
    }, pass);
    out.bytes(big.subarray(0, at[hi] - base));
    lo = hi;
  }
}

/** Makes a new index file from files given in search order: keep(file, at) for file `at` of `base` (the index this one
 *  replaces) unchanged, add(file, cards) for one read again, cards as [[tag, cite, headings]]. finish() writes it next
 *  to `file` and gives the temp file's name, for the caller to rename once it's done with `base`. */
function builder(file, base = null) {
  const tmp = `${file}.${process.pid}.tmp`;
  const out = {};
  for (const [k, T] of [['cardStart', U32], ['toks', U32], ['headOf', U32], ['cite1', U32], ['citeBits', U8], ['strOff', U32], ['blob', U8], ['gh', F64], ['gh2', U32]]) out[k] = new Out(`${tmp}.${k}`, T);
  const files = [], counts = [];
  let newTok = new Map(), newHead = new Map();
  const seen = new Set();
  const utf8Scratch = new U8(2048);
  const writeStr = (s) => {
    if (!s) return;
    if (s.length * 3 <= utf8Scratch.length) out.blob.bytes(utf8Scratch.subarray(0, enc.encodeInto(s, utf8Scratch).written));
    else out.blob.bytes(enc.encode(s));
  };
  let N = 0;

  function addText(lower, first, cite) {
    const ts = lower.split(SPACE);
    for (let k = 0; k < ts.length; k++) {
      const t = ts[k];
      if (!t) continue;
      let id = newTok.get(t);
      if (id === undefined) newTok.set(t, (id = newTok.size));
      if (first && k === 0) { cite.id = PROV + id; cite.byte = t.charCodeAt(0) < 128 ? t.charCodeAt(0) : 0; }
      if (!seen.has(t)) { seen.add(t); out.toks.push(PROV + id); }
    }
  }

  return {
    keep(f, at) {
      const a = base.fileFirst[at], e = base.fileFirst[at + 1], c = base.c;
      const shift = out.toks.n - c.cardStart.get(a);
      c.cardStart.each(a, e, (x, i, j) => { for (; i < j; i++) out.cardStart.push(x[i] + shift); });
      c.toks.each(c.cardStart.get(a), c.cardStart.get(e), (x, i, j) => { for (; i < j; i++) out.toks.push(x[i]); });
      c.headOf.each(a, e, (x, i, j) => { for (; i < j; i++) out.headOf.push(x[i]); });
      c.cite1.each(a, e, (x, i, j) => { for (; i < j; i++) out.cite1.push(x[i] < 0 ? NONE : x[i]); });
      c.citeBits.each(a, e, (x, i, j) => { for (; i < j; i++) out.citeBits.push(x[i]); });
      c.gh.each(a, e, (x, i, j) => { for (; i < j; i++) out.gh.push(x[i]); });
      c.gh2.each(a, e, (x, i, j) => { for (; i < j; i++) out.gh2.push(x[i]); });
      const s0 = c.strOff.get(2 * a), sShift = out.blob.n - s0;
      c.strOff.each(2 * a, 2 * e, (x, i, j) => { for (; i < j; i++) out.strOff.push(x[i] + sShift); });
      c.blob.each(s0, c.strOff.get(2 * e), (x, i, j) => out.blob.bytes(x.subarray(i, j)));
      files.push(f); counts.push(e - a); N += e - a;
    },
    add(f, cards) {
      for (const [tag, cite, hd, g0, g20] of cards) {
        let h = newHead.get(hd);
        if (h === undefined) newHead.set(hd, (h = newHead.size));
        out.headOf.push(PROV + h);
        const lt = tag.toLowerCase(), lc = cite.toLowerCase(), c1 = { id: NONE, byte: 0 };
        seen.clear();
        out.cardStart.push(out.toks.n);
        addText(lt, false, c1);
        // a cite that starts with a space doesn't start with any word
        addText(lc, !!lc && !/^\s/.test(lc), c1);
        // the cite's first letter, for a one-letter word, and whether there's a cite at all (the top bit)
        out.cite1.push(c1.id); out.citeBits.push(c1.byte | (cite ? 0x80 : 0));
        const [g, g2] = g0 === undefined ? hash(`${lt}\n${lc}`) : [g0, g20];
        out.gh.push(g); out.gh2.push(g2);
        out.strOff.push(out.blob.n); writeStr(tag);
        out.strOff.push(out.blob.n); writeStr(cite);
      }
      files.push(f); counts.push(cards.length); N += cards.length;
    },
    async finish() {
      try {
        return await write();
      } finally {
        for (const o of Object.values(out)) o.drop();
      }
    },
    abort() { for (const o of Object.values(out)) o.drop(); fs.rmSync(tmp, { force: true }); },
  };

  /** Numbers for what was added: the old index's where it has the same token or heading, new ones after its own. */
  async function resolve(map, vocab, n0) {
    const to = new Int32Array(map.size).fill(-1);
    if (vocab && map.size) {
      await vocab.each((t, s) => { const id = map.get(s); if (id !== undefined) to[id] = t; });
    }
    const added = [];
    let n = n0;
    for (const [s, id] of map) if (to[id] < 0) { to[id] = n++; added.push(s); }
    return { to, added, n };
  }

  async function write() {
    const cs = out.cardStart, st = out.strOff;
    cs.push(out.toks.n); st.push(out.blob.n);
    const T = out.toks.n, F = files.length;
    // tokens and headings: the old index's numbers stay, so its cards keep theirs
    const tk = await resolve(newTok, base && vocabOf(base.tc), base ? base.V : 0);
    newTok = null;
    const hd = await resolve(newHead, base && { each: (fn) => strings(base.c.headOff, base.c.headText, base.H, 0, fn) }, base ? base.H : 0);
    newHead = null;
    const V = tk.n, H = hd.n;
    // the words of each new heading
    const hvNew = new Map(), newHeadToks = [];
    for (const s of hd.added) {
      const ids = [], hs = new Set();
      for (const t of s.toLowerCase().split(HEADS_SPLIT)) if (t && !hs.has(t)) { hs.add(t); let id = hvNew.get(t); if (id === undefined) hvNew.set(t, (id = hvNew.size)); ids.push(id); }
      newHeadToks.push(ids);
    }
    const hv = await resolve(hvNew, base && vocabOf(base.hv), base ? base.Hv : 0);
    const Hv = hv.n;
    const HT = (base ? base.HT : 0) + newHeadToks.reduce((s, x) => s + x.length, 0);
    // file names, few enough to do in memory
    const nvIds = new Map(), nStart = [0], nToks = [];
    for (const f of files) { const s = new Set(); for (const t of nameOf(f.path).split(SPACE)) if (t && !s.has(t)) { s.add(t); let id = nvIds.get(t); if (id === undefined) nvIds.set(t, (id = nvIds.size)); nToks.push(id); } nStart.push(nToks.length); }
    const nvList = [...nvIds.keys()];
    const paths = files.map((f) => enc.encode(f.path));
    const textLen = (list, base0) => base0 + list.reduce((s, x) => s + Buffer.byteLength(x) + 1, 0);
    const lensOf = {
      fileFirst: F + 1, mtime: F, fsize: F, fbad: F, pathOff: F + 1, pathText: paths.reduce((s, p) => s + p.length, 0),
      cardStart: N + 1, toks: T, headOf: N, cite1: N, citeBits: N, strOff: 2 * N + 1, blob: out.blob.n,
      gh: N, gh2: N, group: N, has: N, starts: N,
      headOff: H + 1, headText: (base ? base.c.headText.n : 0) + hd.added.reduce((s, x) => s + Buffer.byteLength(x), 0), hStart: H + 1, hToks: HT, hcOff: H + 1, hcRows: N,
      tcTextOff: V + 1, tcText: textLen(tk.added, base ? base.c.tcText.n : 0), tcOff: V + 1, tcRows: T,
      hvTextOff: Hv + 1, hvText: textLen(hv.added, base ? base.c.hvText.n : 0), hOff: Hv + 1, hRows: HT,
      nvTextOff: nvList.length + 1, nvText: textLen(nvList, 0), nOff: nvList.length + 1, nRows: nToks.length,
      pairCost: PAIRS,
    };
    const lens = SECTIONS.map(([k]) => lensOf[k]);
    const { at } = layout(lens);
    const fd = fs.openSync(tmp, 'w+');
    try {
      const put = {}, sec = {};
      SECTIONS.forEach(([k, T2], i) => { put[k] = new Put(fd, at[i], T2); sec[k] = () => { put[k].flush(); return new Col(fd, at[i], lens[i], T2, 16384); }; });
      // files
      let c0 = 0;
      for (let f = 0; f < F; f++) {
        put.fileFirst.push(c0); c0 += counts[f];
        put.mtime.push(files[f].mtime); put.fsize.push(files[f].size ?? 0); put.fbad.push(files[f].bad ? 1 : 0);
        put.pathOff.push(put.pathText.n); put.pathText.bytes(paths[f]);
      }
      put.fileFirst.push(N); put.pathOff.push(put.pathText.n);
      // cards, with what was numbered while building given its real number
      const copy = async (o, p, fn = (v) => v) => {
        const col = o.col();
        for (let a = 0; a < o.n; a += 1 << 18) { col.each(a, Math.min(o.n, a + (1 << 18)), (x, i, j) => { for (; i < j; i++) p.push(fn(x[i])); }); await breathe(); }
      };
      const tcCount = new U32(V), hcount = new U32(H);
      await copy(cs, put.cardStart);
      await copy(out.toks, put.toks, (v) => { const t = v >= PROV ? tk.to[v - PROV] : v; tcCount[t]++; return t; });
      await copy(out.headOf, put.headOf, (v) => { const h = v >= PROV ? hd.to[v - PROV] : v; hcount[h]++; return h; });
      await copy(out.cite1, put.cite1, (v) => (v === NONE ? -1 : v >= PROV ? tk.to[v - PROV] : v));
      await copy(out.citeBits, put.citeBits); await copy(st, put.strOff); await copy(out.gh, put.gh); await copy(out.gh2, put.gh2);
      const blob = out.blob.col(65536);
      for (let a = 0; a < out.blob.n; a += 1 << 22) { blob.each(a, Math.min(out.blob.n, a + (1 << 22)), (x, i, j) => put.blob.bytes(x.subarray(i, j))); await breathe(); }
      // the same card saved in several files (same tag and cite, ignoring case) is one group
      const G = await groups(out.gh.col(), out.gh2.col(), N, put.group);
      // tokens: the text of each, which letters it has (and has at the start of a word), and what each pair of
      // characters costs to look up
      const tHas = new U32(V), tStart = new U32(V), cost = new Float64Array(PAIRS), stamp = new Int32Array(PAIRS).fill(-1);
      // (as text, or as bytes for a word that's all ASCII: then each byte is a character)
      const eachToken = (t, s, bytes, from, to) => {
        const len = s ? s.length : to - from, at = s ? (i) => s.charCodeAt(i) : (i) => bytes[from + i];
        let h = 0, b = 0;
        for (let i = 0; i < len; i++) {
          const a = at(i), x = a - 97;
          if (x >= 0 && x <= 25) { h |= 1 << x; if (i === 0 || !(s ? isWordAt(s, i) : isAlnum(at(i - 1)))) b |= 1 << x; }
          const k1 = charKey(a);
          if (stamp[k1] !== t) { stamp[k1] = t; cost[k1] += tcCount[t]; }
          if (i + 1 < len) { const k2 = pairKey(a, at(i + 1)); if (stamp[k2] !== t) { stamp[k2] = t; cost[k2] += tcCount[t]; } }
        }
        tHas[t] = h; tStart[t] = b;
      };
      await vocabText(base?.tc, tk.added, put.tcTextOff, put.tcText, eachToken);
      for (let k = 0; k < PAIRS; k++) put.pairCost.push(Math.min(cost[k], NONE));
      // what letters each card has, for a one-letter word
      await rows(sec.cardStart(), sec.toks(), N, (r0, s, vs, v0) => {
        for (let r = 0; r + 1 < s.length; r++) {
          let h = 0, b = 0;
          for (let k = s[r] - v0, e = s[r + 1] - v0; k < e; k++) { h |= tHas[vs[k]]; b |= tStart[vs[k]]; }
          put.has.push(h); put.starts.push(b);
        }
      });
      await invert(sec.cardStart(), sec.toks(), N, tcCount, put.tcOff, put.tcRows);
      // headings: their text and words, and their cards
      const hText = (h) => enc.encode(hd.added[h]);
      if (base) { await copyCol(base.c.headOff, base.H, put.headOff); await copyCol(base.c.headText, base.c.headText.n, put.headText); }
      for (let h = 0; h < hd.added.length; h++) { put.headOff.push(put.headText.n); put.headText.bytes(hText(h)); }
      put.headOff.push(put.headText.n);
      if (base) { await copyCol(base.c.hStart, base.H, put.hStart); await copyCol(base.c.hToks, base.HT, put.hToks); }
      for (const ids of newHeadToks) { put.hStart.push(put.hToks.n); for (const id of ids) put.hToks.push(hv.to[id]); }
      put.hStart.push(put.hToks.n);
      await invert(null, sec.headOf(), N, hcount, put.hcOff, put.hcRows);
      await vocabText(base?.hv, hv.added, put.hvTextOff, put.hvText, null);
      const hvCount = new U32(Hv);
      sec.hToks().each(0, HT, (x, i, j) => { for (; i < j; i++) hvCount[x[i]]++; });
      await invert(sec.hStart(), sec.hToks(), H, hvCount, put.hOff, put.hRows);
      // file names
      await vocabText(null, nvList, put.nvTextOff, put.nvText, null);
      const nvCount = new U32(nvList.length);
      for (const t of nToks) nvCount[t]++;
      await invert(inMemory(U32.from(nStart)), inMemory(U32.from(nToks)), F, nvCount, put.nOff, put.nRows);
      for (const p of Object.values(put)) p.flush();
      // a rebuild keeps old token and heading numbers, so ones no card has any more pile up: worth starting over when many do
      let dead = 0;
      for (let t = 0; t < V; t++) if (!tcCount[t]) dead++;
      for (let h = 0; h < H; h++) if (!hcount[h]) dead++;
      const stale = dead > (V + H) / 4 ? 1 : 0;
      const pre = Buffer.alloc(HEAD);
      pre.write(MAGIC, 0, 'latin1');
      const nums = new F64([N, G, F, H, V, Hv, nvList.length, stale, ...lens]);
      Buffer.from(nums.buffer).copy(pre, 16);
      writeAll(fd, pre, HEAD, 0);
      const end = layout(lens).end;
      fs.ftruncateSync(fd, end);
      fs.closeSync(fd);
      return tmp;
    } catch (e) {
      try { fs.closeSync(fd); } catch { /* closed */ }
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }
}

/** Groups cards by their pair of hashes, numbered in order: writes each card's group, gives how many there are. */
async function groups(gh, gh2, N, put) {
  let cap = 1 << 16, tab = new Int32Array(cap).fill(-1), rh = new F64(1024), rh2 = new U32(1024), G = 0;
  const slot = (h) => (Math.imul((h % 4294967296) ^ Math.floor(h / 4294967296), 0x9e3779b1) >>> 0) & (cap - 1);
  for (let c = 0; c < N; c++) {
    const h = gh.get(c), h2 = gh2.get(c);
    let s = slot(h), g;
    while ((g = tab[s]) >= 0 && !(rh[g] === h && rh2[g] === h2)) s = (s + 1) & (cap - 1);
    if (g < 0) {
      g = G++;
      if (g === rh.length) { const a = new F64(g * 2), b = new U32(g * 2); a.set(rh); b.set(rh2); rh = a; rh2 = b; }
      rh[g] = h; rh2[g] = h2; tab[s] = g;
      if (G * 2 > cap) {
        cap *= 2; tab = new Int32Array(cap).fill(-1);
        for (let k = 0; k < G; k++) { let q = slot(rh[k]); while (tab[q] >= 0) q = (q + 1) & (cap - 1); tab[q] = k; }
      }
    }
    put.push(g);
    if ((c & 0xffff) === 0) await breathe();
  }
  return G;
}

/** Strings [0, n) of a section of text and its offsets, a piece at a time, as fn(number, string); `sep` bytes end each. */
function strings(offs, text, n, sep, fn) {
  return spans(offs, text, n, sep, (t, b, a, e) => fn(t, b.toString('utf8', a, e)));
}
/** The same as bytes: fn(number, buffer, start, end). */
async function spans(offs, text, n, sep, fn) {
  const oBuf = new U32(16385);
  let tBuf = Buffer.alloc(1 << 16);
  for (let t0 = 0; t0 < n; t0 += 16384) {
    const t1 = Math.min(n, t0 + 16384), off = offs.into(t0, t1 + 1, oBuf), len = off[t1 - t0] - off[0];
    if (len > tBuf.length) tBuf = Buffer.alloc(len);
    const b = text.into(off[0], off[0] + len, tBuf);
    for (let t = t0; t < t1; t++) fn(t, b, off[t - t0] - off[0], off[t - t0 + 1] - off[0] - sep);
    await breathe();
  }
}
/** A word list's words, as each(fn(number, text)). */
const vocabOf = (v) => ({ each: (fn) => strings(v.textOff, v.text, v.n, 1, fn) });

/** Copies a section into `put` a MB at a time, letting searches in between. */
async function copyCol(col, n, put) {
  const buf = new col.T(Math.max(1, Math.min(n, (1 << 20) / col.T.BYTES_PER_ELEMENT)));
  for (let a = 0; a < n; a += buf.length) { put.bytes(col.into(a, Math.min(n, a + buf.length), buf)); await breathe(); }
}

/** Writes a word list: `old`'s words (when there's one), then `added`; fn(number, text) sees each. */
async function vocabText(old, added, offPut, textPut, fn) {
  let n = 0;
  if (old) {
    await copyCol(old.textOff, old.n, offPut);
    await copyCol(old.text, old.text.n, textPut);
    // a word all of whose bytes are ASCII is the same as text: looked at as bytes, without making a string of it
    if (fn) await spans(old.textOff, old.text, old.n, 1, (t, b, a, e) => { let i = a; while (i < e && b[i] < 128) i++; if (i === e) fn(t, null, b, a, e); else fn(t, b.toString('utf8', a, e)); });
    n = old.n;
  }
  for (const s of added) { offPut.push(textPut.n); textPut.bytes(enc.encode(s)); textPut.bytes(NL); fn?.(n, s); n++; }
  offPut.push(textPut.n);
}

/** Builds the index of `files` ([{ path, mtime, size, bad, cards }], or { ..., keep } for file `keep` of `base`) into
 *  `file`, and opens it. */
async function build(files, file, base = null) {
  const b = builder(file, base);
  for (const f of files) if (f.keep != null) b.keep(f, f.keep); else b.add(f, f.cards);
  fs.renameSync(await b.finish(), file);
  return open(file);
}

// ---------- changes ----------

// Writing the whole index again for one changed file means writing all of it: ~1 GB for a big backfile. So the files
// changed since it was written go into a small index of their own beside it (`<file>.changes`), and the big one's
// copies of them are skipped while searching. Only once that grows past a small part of it is the big one written again.
// What goes with it, after its own index: which of the big index's files to skip, where each changed file goes among
// them, and which of the big index's groups each of its groups is (a card in both is one card); and what the big
// index file was, so a big one written since (by a full write, or an older Falcon) leaves it unused.
// Its trailer: the name, then [the big file's size, mtime, inode, hash of its header (2), hash of its last 64 KiB,
// FB, FD, GD, hash of this whole file but that number], then those three lists.
const CHANGES = 'FALCONCHANGES2', TRAILER = 16 + 80, SUM_AT = 16 + 72;
const changesFile = (file) => `${file}.changes`;
const trailerSize = (FB, FD, GD) => TRAILER + align(FB) + align(4 * FD) + align(4 * GD);

/** What tells big index file `base` from any other: its size, time, inode, header and end. */
function idOf(base) {
  const n = Math.min(base.size, 65536), end = Buffer.alloc(n);
  readAll(base.fd, end, n, base.size - n);
  return [base.size, base.mtimeMs, base.ino, base.sum[0], base.sum[1], hash(end.toString('latin1'))[0]];
}

/** A hash of a whole changes index file (`all`), but for the number it's kept in. */
const sumOf = (all, t) => hash(all.toString('latin1', 0, t + SUM_AT) + all.toString('latin1', t + SUM_AT + 8))[0];

/** Writes the changes index for `base`, from files in search order: { base: f } file f of `base` unchanged,
 *  { ...file, cards } a file read again, { ...file, keep: f } file f of `old` (the changes index this replaces)
 *  unchanged. Gives the temp file, for the caller to rename to changesFile(base.file). */
async function writeChanges(base, old, files) {
  const reuse = old && !old.stale ? old : null;
  const b = builder(changesFile(base.file), reuse);
  const hide = new U8(base.F).fill(1), before = [];
  let tmp = null, waiting = 0;
  try {
    for (const f of files) {
      if (f.base != null) { hide[f.base] = 0; for (; waiting < before.length; waiting++) before[waiting] = f.base; continue; }
      before.push(base.F);
      if (f.cards) b.add(f, f.cards);
      else if (reuse) b.keep(f, f.keep);
      else b.add(f, cardsOf(old, f.keep, true));
    }
    tmp = await b.finish();
  } catch (e) { b.abort(); throw e; }
  const dx = open(tmp);
  try {
    if (!dx) throw new Error('changes index unreadable');
    const gmap = await sameGroups(base, dx);
    const at = dx.end, FD = dx.F, GD = dx.G;
    const buf = Buffer.alloc(trailerSize(base.F, FD, GD));
    buf.write(CHANGES, 0, 'latin1');
    Buffer.from(new F64([...idOf(base), base.F, FD, GD, 0]).buffer).copy(buf, 16);
    let o = TRAILER;
    buf.set(hide, o); o += align(base.F);
    Buffer.from(U32.from(before).buffer).copy(buf, o); o += align(4 * FD);
    Buffer.from(gmap.buffer).copy(buf, o);
    const img = Buffer.alloc(at);
    readAll(dx.fd, img, at, 0);
    close(dx);
    const all = Buffer.concat([img, buf]);
    buf.writeDoubleLE(sumOf(all, at), SUM_AT);
    const fd = fs.openSync(tmp, 'r+');
    try { writeAll(fd, buf, buf.length, at); fs.ftruncateSync(fd, at + buf.length); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return tmp;
  } catch (e) {
    close(dx);
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** For each group of `dx`, the group of `base` with the same card (by the same pair of hashes groups() goes by), or -1:
 *  one pass over the big index's hashes (looked up by the 32-bit one, which is quicker to work with). */
async function sameGroups(base, dx) {
  const GD = dx.G, gmap = new Int32Array(GD).fill(-1);
  if (!GD) return gmap;
  const rh = new F64(GD), rh2 = new U32(GD), seen = new U8(GD);
  const dg = dx.c.group.slice(0, dx.N), dh = dx.c.gh.slice(0, dx.N), dh2 = dx.c.gh2.slice(0, dx.N);
  for (let c = 0; c < dx.N; c++) if (!seen[dg[c]]) { seen[dg[c]] = 1; rh[dg[c]] = dh[c]; rh2[dg[c]] = dh2[c]; }
  let bits = 10;
  while (1 << bits < GD * 2) bits++;
  const mask = (1 << bits) - 1, tab = new Int32Array(mask + 1).fill(-1), slot = (h2) => Math.imul(h2, 0x9e3779b1) >>> (32 - bits);
  for (let g = 0; g < GD; g++) { let s = slot(rh2[g]); while (tab[s] >= 0) s = (s + 1) & mask; tab[s] = g; }
  const PER = 1 << 16, h1 = new F64(PER), h2 = new U32(PER);
  for (let a = 0; a < base.N; a += PER) {
    const e = Math.min(base.N, a + PER), y = base.c.gh2.into(a, e, h2);
    let x = null;
    for (let k = 0; k < y.length; k++) {
      for (let s = slot(y[k]), g; (g = tab[s]) >= 0; s = (s + 1) & mask) {
        if (rh2[g] !== y[k]) continue;
        x ??= base.c.gh.into(a, e, h1);
        if (rh[g] === x[k]) { if (gmap[g] < 0) gmap[g] = base.c.group.get(a + k); break; }
      }
    }
    await breathe();
  }
  return gmap;
}

/** `base` with its changes index beside it (`file`, by default the one beside it), for searching both as one (see
 *  query), or null when there isn't one, or it's damaged anywhere, or it was made for another big index file. */
function openChanges(base, file = changesFile(base.file)) {
  const dx = open(file, true);
  if (!dx) return null;
  try {
    const FB = base.F, FD = dx.F, GD = dx.G, at = dx.end;
    if (dx.size !== at + trailerSize(FB, FD, GD)) throw new Error('size');
    // the whole file, which is small: every byte of it is checked against the hash it keeps
    const all = Buffer.alloc(dx.size);
    readAll(dx.fd, all, dx.size, 0);
    const t = all.subarray(at);
    if (t.toString('latin1', 0, CHANGES.length) !== CHANGES) throw new Error('not one');
    const h = new F64(all.buffer.slice(all.byteOffset + at + 16, all.byteOffset + at + TRAILER));
    if (h[9] !== sumOf(all, at)) throw new Error('damaged');
    if (idOf(base).some((v, k) => h[k] !== v)) throw new Error('another index');
    if (h[6] !== FB || h[7] !== FD || h[8] !== GD) throw new Error('size');
    const gone = new U8(FB + FD), before = new U32(FD), gmap = new Int32Array(GD);
    let o = TRAILER;
    t.copy(gone, 0, o, o + FB); o += align(FB);
    t.copy(Buffer.from(before.buffer), 0, o, o + 4 * FD); o += align(4 * FD);
    t.copy(Buffer.from(gmap.buffer), 0, o, o + 4 * GD);
    let files = FD, cards = dx.N;
    for (let f = 0; f < FB; f++) { if (gone[f] > 1) throw new Error('range'); if (!gone[f]) { files++; cards += base.fileFirst[f + 1] - base.fileFirst[f]; } }
    for (let k = 0; k < FD; k++) if (before[k] > FB || (k && before[k] < before[k - 1])) throw new Error('range');
    for (let g = 0; g < GD; g++) if (gmap[g] < -1 || gmap[g] >= base.G) throw new Error('range');
    return { base, delta: dx, gone, before, gmap, F: FB + FD, N: base.N + dx.N, G: base.G + GD, files, cards };
  } catch {
    close(dx);
    return null;
  }
}

/** Deletes `file`'s changes index, if it can (one left behind is no harm: it's for another big index, so unused). */
function dropChanges(file) { try { fs.rmSync(changesFile(file), { force: true }); } catch { /* held open (Windows) */ } }

/** Index `file` with its changes index when it has a good one (one that isn't is deleted), or null (see open). */
function openAll(file) {
  const base = open(file);
  if (!base) return null;
  const both = openChanges(base);
  if (both) return both;
  // one that was there but can't be used: the caller reads the files it had again before answering from this one
  if (fs.existsSync(changesFile(file))) base.dropped = true;
  dropChanges(file);
  return base;
}

/** The files `hidden` (by file of `ix`, or null) and the big index's copies of the changed files, as one list. */
function hiddenOf(ix, hidden) {
  if (!hidden) return ix.gone;
  if (ix.hid?.of !== hidden) { const m = ix.gone.slice(); for (let f = 0; f < m.length; f++) m[f] |= hidden[f]; ix.hid = { of: hidden, m }; }
  return ix.hid.m;
}

/** An older Falcon's index (FALCONCARDS4) at `file`, made into this kind in its place. False when it isn't one. */
async function convert4(file) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return false; }
  let tmp = null;
  try {
    const pre = Buffer.alloc(24);
    readAll(fd, pre, 24, 0);
    if (pre.toString('latin1', 0, MAGIC4.length) !== MAGIC4) return false;
    const hl = pre.readUInt32LE(16), hb = Buffer.alloc(hl);
    readAll(fd, hb, hl, 24);
    const h = JSON.parse(hb.toString('utf8'));
    const ARRAYS4 = [['fileFirst', U32], ['hStart', U32], ['hToks', U32], ['headOf', U32], ['cite1', I32], ['hasCite', U8], ['gh', F64], ['gh2', U32],
      ['cardStart', U32], ['toks', U32], ['tcOff', U32], ['tcRows', U32], ['strOff', U32], ['group', U32], ['has', U32], ['starts', U32], ['blob', U8]];
    const c = {};
    let at = 24 + hl;
    ARRAYS4.forEach(([k, T], i) => { at = align(at); c[k] = new Col(fd, at, h.lens[i], T, 16384); at += h.lens[i] * T.BYTES_PER_ELEMENT; });
    if (at > fs.fstatSync(fd).size) return false;
    const old = { c, fileFirst: c.fileFirst.slice(0, h.files.length + 1), heads: h.heads };
    const b = builder(file, null);
    try {
      for (let f = 0; f < h.files.length; f++) {
        const [p, mtime, size, bad] = h.files[f];
        const cards = [];
        for (let k = old.fileFirst[f]; k < old.fileFirst[f + 1]; k++) {
          const a = c.strOff.get(2 * k), m = c.strOff.get(2 * k + 1), e = c.strOff.get(2 * k + 2);
          const u = c.blob.slice(a, e), s = Buffer.from(u.buffer, u.byteOffset, u.length);
          // (its group hashes kept: the text saved can differ from what they were made from, a tag cut off in an emoji)
          cards.push([s.toString('utf8', 0, m - a), s.toString('utf8', m - a), old.heads[c.headOf.get(k)], c.gh.get(k), c.gh2.get(k)]);
        }
        b.add({ path: p, mtime, size, bad }, cards);
        await breathe();
      }
      tmp = await b.finish();
    } catch (e) { b.abort(); throw e; }
    fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, file);
    return true;
  } catch {
    if (tmp) fs.rmSync(tmp, { force: true });
    return false;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

// ---------- searching ----------

const HIT = 1, START = 2, PREFIX = 4;
// a later word is checked card by card when there are this many times fewer cards so far than it has postings
// (both ways give the same answer; the tests run both). Checking a card reads its tokens from wherever they are in
// the file, while postings are read in runs, so it pays off later than it would in memory.
const tune = { byCard: 64 };
const isAlnum = (c) => (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
const isWordAt = (text, i) => {
  // is the character before position i a letter or digit? (the same test cards.cjs always used)
  let c = text.charCodeAt(i - 1);
  if (c < 128) return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
  if (c >= 0xdc00 && c <= 0xdfff && i >= 2) c = text.codePointAt(i - 2);
  return WORD.test(String.fromCodePoint(c));
};
/** The same, for the UTF-8 bytes of a token that starts at `start`. */
const isWordBefore = (b, i, start) => {
  const c = b[i - 1];
  if (c < 128) return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
  let j = i - 1;
  while (j > start && (b[j] & 0xc0) === 0x80) j--;
  return WORD.test(String.fromCodePoint(b.toString('utf8', j, i).codePointAt(0)));
};

const CH = 16384, KEEP = 8192;
/** The tokens of word list `v` that contain `w`, and for each: HIT, START (somewhere at the start of a word), PREFIX,
 *  and where its postings are. The last few words' answers are kept (with their tokens' text when there are few), so a
 *  word typed one more letter is looked for only among the tokens it had a letter ago. */
function matchTokens(ix, v, w) {
  v.cache ??= [];
  let r = v.cache.find((e) => e.w === w);
  if (!r) {
    let from = null;
    for (const e of v.cache) if (e.texts && w.includes(e.w) && (!from || e.toks.length < from.toks.length)) from = e;
    r = from ? narrow(from, w) : scan(ix, v, w);
    if (r.toks.length <= KEEP) { v.cache.push(r); if (v.cache.length > 8) v.cache.shift(); }
  }
  return r;
}

/** Flags for `w` in token text `s`, where it first shows up at `i` (>= 0). */
function flagsAt(s, w, i) {
  if (i === 0) return HIT | START | PREFIX;
  for (; i >= 0; i = s.indexOf(w, i + 1)) if (!isWordAt(s, i)) return HIT | START;
  return HIT;
}

/** A word's matches as they're found: typed lists, and the tokens' text while there are few. */
const found = (w) => ({ w, toks: new Grow(U32), flags: new Grow(U8), pa: new Grow(U32), pb: new Grow(U32), texts: [] });
const done = (r) => ({ w: r.w, toks: r.toks.view(), flags: r.flags.view(), pa: r.pa.view(), pb: r.pb.view(), texts: r.texts });

function narrow(from, w) {
  const r = found(w);
  from.toks.forEach((t, k) => {
    const s = from.texts[k], i = s.indexOf(w);
    if (i < 0) return;
    r.toks.push(t); r.flags.push(flagsAt(s, w, i)); r.pa.push(from.pa[k]); r.pb.push(from.pb[k]); r.texts.push(s);
  });
  return done(r);
}

/** Looks through the whole list, a piece at a time, as bytes (a word has no whitespace, so a match never runs from
 *  one token into the next). A piece's token offsets are only read when the word is in it. */
function scan(ix, v, w) {
  const wb = Buffer.from(w, 'utf8'), r = found(w), lone = /\p{Surrogate}/u.test(w);
  // the list is read whole once and kept while searches keep coming (see rest())
  const offs = v.textOff.all(), post = v.off.all(), u = v.text.all(), text = Buffer.from(u.buffer, u.byteOffset, u.length);
  if (lone) {
    // half of a character that takes two (typed while it was being cut): look as text, where that half exists
    for (let k = 0; k < v.n; k++) {
      const t = text.toString('utf8', offs[k], offs[k + 1] - 1), i = t.indexOf(w);
      if (i < 0) continue;
      r.toks.push(k); r.flags.push(flagsAt(t, w, i)); r.pa.push(post[k]); r.pb.push(post[k + 1]);
      if (r.texts) { if (r.texts.length < KEEP) r.texts.push(t); else r.texts = null; }
    }
    return done(r);
  }
  // each match falls in one token (a word has no whitespace); find which by walking the offsets along
  for (let p = text.indexOf(wb), k = 0; p >= 0;) {
    while (offs[k + 1] <= p) k++;
    const ts = offs[k], te = offs[k + 1] - 1;
    let f = HIT;
    if (p === ts) f |= START | PREFIX;
    else for (let q = p; q >= 0 && q < te; q = text.indexOf(wb, q + 1)) if (!isWordBefore(text, q, ts)) { f |= START; break; }
    r.toks.push(k); r.flags.push(f); r.pa.push(post[k]); r.pb.push(post[k + 1]);
    if (r.texts) { if (r.texts.length < KEEP) r.texts.push(text.toString('utf8', ts, te)); else r.texts = null; }
    p = text.indexOf(wb, te + 1);
  }
  return done(r);
}
const NO_TOKENS = { toks: new U32(0), flags: new U8(0), pa: new U32(0), pb: new U32(0), texts: [] };

/** True when `w` shows up in `text` at the start of a word. */
function atStart(text, w) {
  for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) if (i === 0 || !isWordAt(text, i)) return true;
  return false;
}

/** One query word: its tokens, and the headings and files with it and how well. Nothing is marked yet (see mark()). */
function prepWord(ix, w, n, tc = matchTokens(ix, ix.tc, w)) {
  const hv = matchTokens(ix, ix.hv, w), nv = matchTokens(ix, ix.nv, w);
  ix.hTmp ??= new U8(ix.H); ix.fTmp ??= new U8(ix.F);
  // each heading (or file) once, with its best score: kept in `tmp` while they're gathered, which is cleared after
  const best = (rowsCol, m, tmp) => {
    const list = new Grow(U32);
    runs(rowsCol, m.pa, m.pb, (k) => {
      const s = m.flags[k] & START ? 2 : 1;
      rowsCol.each(m.pa[k], m.pb[k], (x, i, e) => { for (; i < e; i++) { const r = x[i]; if (!tmp[r]) list.push(r); if (s > tmp[r]) tmp[r] = s; } });
    });
    const rows = list.view(), scores = new U8(rows.length);
    rows.forEach((r, k) => { scores[k] = tmp[r]; tmp[r] = 0; });
    return [rows, scores];
  };
  const [heads, headS] = best(ix.hv.rows, hv, ix.hTmp), [files, fileS] = best(ix.nv.rows, nv, ix.fTmp);
  return { w, n, tc, heads, headS, files, fileS };
}

/** Marks word p's tokens, headings and files in the shared arrays (on), or clears them again (off). */
function mark(ix, p, on) {
  ix.tcFlag ??= new U8(ix.V); ix.headScore ??= new U8(ix.H); ix.fileScore ??= new U8(ix.F);
  p.tc.toks.forEach((t, k) => { ix.tcFlag[t] = on ? p.tc.flags[k] : 0; });
  p.heads.forEach((h, k) => { ix.headScore[h] = on ? p.headS[k] : 0; });
  p.files.forEach((f, k) => { ix.fileScore[f] = on ? p.fileS[k] : 0; });
}

/** At most how many cards walking `w`'s postings would touch: from a table, so it's quick. */
function estimate(ix, w) {
  if (w.length === 1) return ix.pairCost[charKey(w.charCodeAt(0))];
  let cost = Infinity;
  for (let i = 0; i + 1 < w.length; i++) cost = Math.min(cost, ix.pairCost[pairKey(w.charCodeAt(i), w.charCodeAt(i + 1))]);
  return cost;
}

/** Scores cards (ascending) one at a time for word p, marked (0: not in it), looking only at the tokens, heading and
 *  file of those cards: tag and cite 3, headings and file name 1, doubled at the start of a word, +1 when the cite
 *  starts with it. */
function byCard(ix, w) {
  const c = ix.c;
  const bit = w.length === 1 && w >= 'a' && w <= 'z' ? 1 << (w.charCodeAt(0) - 97) : 0;
  // a heading or file name as one string: the same answer as its words give (only looked at for cards whose tag and
  // cite don't have the word, once each)
  const textScore = (text) => (text.includes(w) ? (atStart(text, w) ? 2 : 1) : 0);
  const head = new Map(), file = new Map();
  const other = (k) => {
    const h = c.headOf.get(k), f = fileOf(ix, k);
    let hs = head.get(h); if (hs === undefined) head.set(h, (hs = textScore(headText(ix, h).toLowerCase())));
    let fs2 = file.get(f); if (fs2 === undefined) file.set(f, (fs2 = textScore(nameOf(filePath(ix, f)))));
    return Math.max(hs, fs2);
  };
  if (bit) {
    const code = w.charCodeAt(0);
    return (k) => {
      const best = (c.starts.get(k) & bit ? 6 : c.has.get(k) & bit ? 3 : 0) || other(k);
      return best && best + ((c.citeBits.get(k) & 0x7f) === code ? 1 : 0);
    };
  }
  // each token's flags worked out the first time one of these cards has it (far fewer than every token with the word)
  const v = ix.tc, offs = v.textOff.all(), u = v.text.all(), text = Buffer.from(u.buffer, u.byteOffset, u.length);
  const wb = Buffer.from(w, 'utf8'), lone = /\p{Surrogate}/u.test(w), memo = (ix.memo ??= new Int8Array(ix.V)).fill(-1);
  const flagOf = (t) => {
    let f = memo[t];
    if (f >= 0) return f;
    const tok = text.subarray(offs[t], offs[t + 1] - 1);
    f = 0;
    if (lone) { const s = tok.toString('utf8'), i = s.indexOf(w); if (i >= 0) f = flagsAt(s, w, i); }
    else {
      const p = tok.indexOf(wb);
      if (p === 0) f = HIT | START | PREFIX;
      else if (p > 0) { f = HIT; for (let q = p; q >= 0; q = tok.indexOf(wb, q + 1)) if (!isWordBefore(tok, q, 0)) { f |= START; break; } }
    }
    return (memo[t] = f);
  };
  let best = 0;
  const look = (x, i, e) => { for (; i < e && best < 6; i++) { const f = flagOf(x[i]); if (f) best = f & START ? 6 : 3; } };
  return (k) => {
    best = 0;
    c.toks.each(c.cardStart.get(k), c.cardStart.get(k + 1), look);
    if (!best) best = other(k);
    const t = c.cite1.get(k);
    return best && best + (t >= 0 && flagOf(t) & PREFIX ? 1 : 0);
  };
}

const bonus = (ix, c) => { const t = ix.c.cite1.get(c); return t >= 0 && ix.tcFlag[t] & PREFIX ? 1 : 0; };

/** Marks every card with word p in ix.ws, at its best score before the cite bonus: tag and cite 3, headings and file
 *  name 1 (their scores are marked), doubled at the start of a word. Gives those cards, ascending, while there are
 *  few (one in 32 or fewer), else null. The arrays it uses are kept with the index, so typing doesn't pile up garbage. */
function walk(ix, p) {
  const N = ix.N, ws = scratch(ix), cap = N >> 5, c = ix.c, list = (ix.list ??= new U32(cap + 1));
  let listed = 0, touched = 0, s = 0;
  const touch = (k, sc) => {
    if (ws[k] >= sc) return;
    if (!ws[k]) { touched++; if (listed <= cap) list[listed++] = k; }
    ws[k] = sc;
  };
  // (touch() written out again here, where every posting goes: called from here, it ran about 2.5 times slower once a
  // changes index had cards to merge, for reasons inside V8, which made typing a quarter slower)
  const run = (x, i, e) => {
    for (; i < e; i++) {
      const k = x[i];
      if (ws[k] >= s) continue;
      if (!ws[k]) { touched++; if (listed <= cap) list[listed++] = k; }
      ws[k] = s;
    }
  };
  runs(c.tcRows, p.tc.pa, p.tc.pb, (k) => { s = p.tc.flags[k] & START ? 6 : 3; c.tcRows.each(p.tc.pa[k], p.tc.pb[k], run); });
  // headings in order, so their cards are read in order
  const hs = U32.from(p.heads).sort(), ha = hs.map((h) => c.hcOff.get(h)), hb = hs.map((h) => c.hcOff.get(h + 1));
  runs(c.hcRows, ha, hb, (k) => { s = ix.headScore[hs[k]]; c.hcRows.each(ha[k], hb[k], run); });
  p.files.forEach((f, k) => { for (let k2 = ix.fileFirst[f], e = ix.fileFirst[f + 1]; k2 < e; k2++) touch(k2, p.fileS[k]); });
  return { list: listed > cap ? null : list.subarray(0, listed).sort(), touched };
}

/** Each card's score for the word being looked at (0: not in it), kept with the index between searches. Its length
 *  is rounded up to whole words of four, so it can be read four cards at a time. */
const scratch = (ix) => (ix.ws ??= new U8((ix.N + 3) & ~3));

/** walk() for word `w` (whose tokens are `tc`), or the same marks from one of the last few words' (kept while small:
 *  typing a query asks for its first words again with every letter of the next). The cards it gives are only good
 *  until the next call. */
function marks(ix, w, tc) {
  const ws = scratch(ix);
  ix.walks ??= [];
  const hit = ix.walks.find((x) => x.w === w);
  if (hit) { for (let k = 0; k < hit.cards.length; k++) ws[hit.cards[k]] = hit.raw[k]; return { list: hit.cards, touched: hit.cards.length }; }
  const p = prepWord(ix, w, 1, tc), hf = { ...p, tc: NO_TOKENS };
  mark(ix, hf, true);
  const walked = walk(ix, p), list = walked.list;
  mark(ix, hf, false);
  if (list && list.length <= 1 << 15) {
    const cards = list.slice(), raw = new U8(cards.length);
    for (let k = 0; k < cards.length; k++) raw[k] = ws[cards[k]];
    ix.walks.push({ w, cards, raw });
    let total = 0;
    for (let k = ix.walks.length - 1; k >= 0; k--) if ((total += ix.walks[k].cards.length) > 1 << 17) { ix.walks.splice(0, k + 1); break; }
    if (ix.walks.length > 8) ix.walks.shift();
  }
  return walked;
}

/** Lets go of the scratch arrays searching keeps between searches (made again when needed). The last few words'
 *  answers stay: they're small, and the next words typed reuse them. `cold`: the sections read whole (see all())
 *  go too, for when searching has stopped for a while. */
function rest(ix, cold = false) {
  if (!ix) return;
  if (ix.base) { rest(ix.base, cold); rest(ix.delta, cold); ix.groups = ix.hid = undefined; return; }
  for (const k of ['ws', 'list', 'cb', 'sb', 'memo', 'groups', 'tcFlag', 'headScore', 'fileScore', 'hTmp', 'fTmp']) ix[k] = undefined;
  for (const col of Object.values(ix.c)) { col.a = null; col.lo = col.hi = 0; if (cold) col.full = null; }
}

const words = (q) => String(q ?? '').toLowerCase().split(HEADS_SPLIT).filter(Boolean);

/** The top `limit` matches for `query`: [{ c (the card to show), score, copies }]. `hidden` (by file) or null.
 *  The rules: every word has to be in the tag, cite, headings or file name; scores add up per word; the same card in
 *  several files shows once (the newest copy); ties go to cards with a cite, more copies, newer, then the tag A-Z.
 *  `ix` can be an index with a changes index beside it (see openChanges): the answer is the same as one index of
 *  all their files, in search order, gives. */
function query(ix, q, limit = 60, hidden = null) {
  const qw = words(q);
  if (qw.join('').length < 2) return [];
  // a card's score doesn't depend on any other card, so each index finds its own; what depends on the order of the
  // files (which copy is newest when two are as new, and the order ties are left in) is worked out over both at once
  const b = ix.base ?? ix, d = ix.base ? ix.delta : null;
  const A = matches(b, qw), D = d ? matches(d, qw) : NO_MATCHES;
  const count = A.cards.length + D.cards.length;
  if (!count) return [];
  const hid = ix.base ? hiddenOf(ix, hidden) : hidden;
  // one group per card saved in several files, shown as its newest copy (cards in order, like reading them all);
  // its slot is the group itself (in arrays kept with the index) when there are many cards, else found through a map
  const many = count > ix.G >> 4;
  const R = many
    ? (ix.groups ??= { at: new Int32Array(ix.G).fill(-1), score: new Uint16Array(ix.G), copies: new U32(ix.G), mt: new F64(ix.G), list: new U32(ix.G) })
    : { at: new Int32Array(count), score: new Uint16Array(count), copies: new U32(count), mt: new F64(count), list: new U32(count), map: new Map() };
  let ns = 0;
  const add = (c, sc, g, f, mt) => {
    if (hid && hid[f]) return;
    let sl = many ? (R.at[g] >= 0 ? g : -1) : R.map.get(g) ?? -1;
    if (sl < 0) {
      sl = many ? g : ns;
      if (!many) R.map.set(g, sl);
      R.list[ns++] = sl; R.at[sl] = c; R.score[sl] = sc; R.copies[sl] = 1; R.mt[sl] = mt;
    } else {
      R.copies[sl]++;
      if (mt > R.mt[sl]) { R.at[sl] = c; R.mt[sl] = mt; if (sc > R.score[sl]) R.score[sl] = sc; }
    }
  };
  const ac = A.cards, as = A.scores, na = ac.length, dc = D.cards, ds = D.scores, nd = dc.length;
  if (na > b.N >> 9) b.c.group.all();
  if (nd > (d?.N ?? 0) >> 9) d.c.group.all();
  // the two lists of cards merged in search order: a changed file goes before the big index's file `before` says,
  // so the big index's cards up to that file's first card come first
  const ff = b.fileFirst, NB = b.N, FB = b.F;
  for (let i = 0, j = 0, f = 0, e = 0; i < na || j < nd;) {
    if (j < nd) while (d.fileFirst[e + 1] <= dc[j]) e++;
    for (const stop = j < nd ? ff[ix.before[e]] : NB; i < na && ac[i] < stop; i++) {
      const c = ac[i];
      while (ff[f + 1] <= c) f++;
      add(c, as[i], b.c.group.get(c), f, b.mtime[f]);
    }
    if (j < nd) {
      const c = dc[j], g = d.c.group.get(c), m = ix.gmap[g];
      add(NB + c, ds[j], m >= 0 ? m : b.G + g, FB + e, d.mtime[e]);
      j++;
    }
  }
  // only the groups whose score can make the top `limit` become objects
  const byScore = [];
  for (let k = 0; k < ns; k++) { const sc = R.score[R.list[k]]; byScore[sc] = (byScore[sc] ?? 0) + 1; }
  let cut = byScore.length - 1;
  for (let n = 0; cut > 0; cut--) { n += byScore[cut] ?? 0; if (n >= limit) break; }
  const top0 = [];
  for (let k = 0; k < ns; k++) {
    const sl = R.list[k];
    if (R.score[sl] >= cut) top0.push({ c: R.at[sl], score: R.score[sl], copies: R.copies[sl], mtime: R.mt[sl], cite: 0 });
    if (many) R.at[sl] = -1;
  }
  // whether it has a cite (read in card order; the list keeps its own, which settles the last ties)
  for (const x of top0.slice().sort((p, r) => p.c - r.c)) { const [s, c] = ix.base ? part(ix, x.c) : [ix, x.c]; x.cite = s.c.citeBits.get(c) >> 7; }
  const tags = new Map();
  const tag = (c) => { let t = tags.get(c); if (t === undefined) tags.set(c, (t = card(ix, c)[0].toLowerCase())); return t; };
  const cmp = (p, r) => r.score - p.score || r.cite - p.cite || r.copies - p.copies || r.mtime - p.mtime || tag(p.c).localeCompare(tag(r.c));
  return top(top0, limit, [(x) => x.score, (x) => x.cite, (x) => x.copies, (x) => x.mtime]).sort(cmp).slice(0, limit)
    .map(({ c, score, copies }) => ({ c, score, copies }));
}

const NO_MATCHES = { cards: new U32(0), scores: new Uint16Array(0) };

/** Every card of one index with every word of `qw`, ascending, and its score (in arrays kept with the index: good
 *  until its next search). */
function matches(ix, qw) {
  const times = new Map();
  for (const w of qw) times.set(w, (times.get(w) ?? 0) + 1);
  // the word in the fewest cards goes first (by how many postings its tokens have; a single letter, from a table);
  // each next one is checked card by card when there are far fewer cards left than it has postings
  const tcOf = new Map(), match = (w) => { let r = tcOf.get(w); if (!r) tcOf.set(w, (r = matchTokens(ix, ix.tc, w))); return r; };
  // (two characters: the table is exact, and matching a word that short against the list is what costs)
  const costOf = (w) => { if (w.length <= 2) return estimate(ix, w); let c = 0; const m = match(w); for (let k = 0; k < m.pa.length; k++) c += m.pb[k] - m.pa[k]; return c; };
  const order = [...times].map(([w, n]) => ({ w, n, cost: costOf(w) })).sort((a, b) => a.cost - b.cost);
  // the cards so far, ascending, and their scores: in arrays kept with the index between searches, so a broad word
  // doesn't make megabytes of garbage with each letter typed
  const N = ix.N;
  const room = (k) => { if (!ix.cb || ix.cb.length < k) { ix.cb = new U32(Math.max(k, 4096)); ix.sb = new Uint16Array(ix.cb.length); } return [ix.cb.subarray(0, k), ix.sb.subarray(0, k)]; };
  let cards = null, scores = null, count = 0;
  for (const { w, n, cost } of order) {
    if (cards && count * tune.byCard < cost) {
      const one = byCard(ix, w);
      let j = 0;
      for (let k = 0; k < cards.length; k++) { const s = one(cards[k]); if (s) { cards[j] = cards[k]; scores[j++] = scores[k] + s * n; } }
      cards = cards.subarray(0, j); scores = scores.subarray(0, j); count = j;
    } else {
      const tc = match(w), only = { tc, heads: [], files: [] }, ws = scratch(ix);
      mark(ix, only, true); // for the cite bonus
      const { list, touched } = marks(ix, w, tc);
      if (touched > N >> 9) ix.c.cite1.all(); // thousands of cards' cites get looked at: read them all in one go
      const at = (c) => { const s = ws[c]; return s && (s + bonus(ix, c)) * n; };
      if (!cards) {
        [cards, scores] = room(touched);
        if (list) cards.set(list);
        else {
          // too many to have listed: every marked card in order, skipping four unmarked ones at a time
          const w4 = new U32(ws.buffer, 0, ws.length >> 2);
          for (let q = 0, j = 0; q < w4.length; q++) if (w4[q]) for (let c = q * 4, e = c + 4; c < e; c++) if (ws[c]) cards[j++] = c;
        }
        for (let k = 0; k < cards.length; k++) scores[k] = at(cards[k]);
        count = cards.length;
      } else {
        let j = 0;
        for (let k = 0; k < cards.length; k++) { const s = at(cards[k]); if (s) { cards[j] = cards[k]; scores[j++] = scores[k] + s; } }
        cards = cards.subarray(0, j); scores = scores.subarray(0, j); count = j;
      }
      if (list) for (let k = 0; k < list.length; k++) ws[list[k]] = 0; else ws.fill(0);
      mark(ix, only, false);
    }
    if (!count) return NO_MATCHES;
  }
  return { cards, scores };
}

/** The `limit` best of `xs` by `keys` (each higher is better) and then whatever breaks ties, in no order: one pass per
 *  key over only what's still in question, instead of sorting everything. */
function top(xs, limit, keys) {
  if (xs.length <= limit || !keys.length) return xs;
  const [key, ...rest] = keys;
  const by = new Map();
  for (const x of xs) { const k = key(x); const a = by.get(k); if (a) a.push(x); else by.set(k, [x]); }
  const out = [];
  for (const k of [...by.keys()].sort((a, b) => b - a)) {
    const a = by.get(k), need = limit - out.length;
    if (a.length > need) { for (const x of top(a, need, rest)) out.push(x); return out; }
    for (const x of a) out.push(x);
    if (out.length === limit) return out;
  }
  return out;
}

module.exports = { open, openAll, openChanges, changesFile, dropChanges, writeChanges, load, close, rest, build, builder, convert4, clearTemps, query, card, cardsOf, cardsIn, counts, ordinal, fileOf, filePath, fileList, hash, tune };
