// Search cards' index: what lets a search over a million-plus cards answer in a few milliseconds.
// A query is split on whitespace, so each of its words can only show up inside one whitespace-split token of a card.
// So a word's matches are the distinct tokens that contain it (a few MB of text to look through, not hundreds), then
// the cards those tokens are in. Whether a word is at the start of a word, or starts the cite, is the same inside the
// token as in the whole text, so it's worked out once per token. Results are exactly what reading every card gives.
// It's all typed arrays plus one block of text, so it goes to disk as one file and comes back with one read; a file
// that changed only has its own cards read again (the rest keep their token numbers), not the whole index.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const SPACE = /\s+/;
const HEADS_SPLIT = /[\s\u0001]+/;
const MAGIC = 'FALCONCARDS4';
const WORD = /[\p{L}\p{N}]/u;
const enc = new TextEncoder();

// ---------- building ----------

/** A typed array that grows. */
class Grow {
  constructor(T = Uint32Array, n = 1 << 16) { this.T = T; this.a = new T(n); this.n = 0; }
  push(v) { if (this.n === this.a.length) this.room(1); this.a[this.n++] = v; }
  room(k) { if (this.n + k <= this.a.length) return; let m = this.a.length * 2; while (m < this.n + k) m *= 2; const b = new this.T(m); b.set(this.a.subarray(0, this.n)); this.a = b; }
  append(src) { this.room(src.length); this.a.set(src, this.n); this.n += src.length; }
  done() { return this.a.slice(0, this.n); }
}

/** Distinct tokens, numbered in the order first seen. A rebuild starts from the old list, so old numbers stay. */
class Vocab {
  constructor(list = []) { this.list = list; this.ids = null; }
  id(t) {
    if (!this.ids) { this.ids = new Map(); this.list.forEach((x, i) => this.ids.set(x, i)); }
    let k = this.ids.get(t);
    if (k === undefined) { k = this.list.length; this.ids.set(t, k); this.list.push(t); }
    return k;
  }
}

/** Rows -> the tokens in each (rowStart/toks), turned around into token -> rows (ascending). */
function invert(rowStart, toks, ntok) {
  const off = new Uint32Array(ntok + 1);
  for (let i = 0; i < toks.length; i++) off[toks[i] + 1]++;
  for (let t = 0; t < ntok; t++) off[t + 1] += off[t];
  const fill = off.slice(0, ntok), rows = new Uint32Array(toks.length);
  for (let r = 0; r + 1 < rowStart.length; r++) for (let i = rowStart[r], e = rowStart[r + 1]; i < e; i++) rows[fill[toks[i]]++] = r;
  return { off, rows };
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

/** The index of `files`, in search order: [{ path, mtime, size, bad, name, cards: [[tag, cite, heads]] }], or
 *  { ..., keep } for a file whose cards are the same as file `keep` of `old` (the index this one replaces). */
function build(files, old = null) {
  const tc = new Vocab(old ? old.tcList.slice() : []);
  const hv = new Vocab(old ? old.hvList.slice() : []);
  const heads = old ? old.heads.slice() : [];
  const headIds = new Map(heads.map((h, i) => [h, i]));
  const hStart = new Grow(Uint32Array, heads.length + 1024), hToks = new Grow(Uint32Array, 1 << 16);
  if (old) { hStart.append(old.hStart); hToks.append(old.hToks); } else hStart.push(0);
  let N = 0;
  for (const f of files) N += f.keep != null ? old.fileFirst[f.keep + 1] - old.fileFirst[f.keep] : f.cards.length;
  const cardStart = new Uint32Array(N + 1), toks = new Grow(Uint32Array, old ? old.toks.length + (1 << 20) : 1 << 22);
  const headOf = new Uint32Array(N), cite1 = new Int32Array(N).fill(-1), hasCite = new Uint8Array(N);
  const gh = new Float64Array(N), gh2 = new Uint32Array(N);
  const strOff = new Uint32Array(2 * N + 1), blob = new Grow(Uint8Array, old ? old.blob.length + (1 << 20) : 1 << 24);
  const fileFirst = new Uint32Array(files.length + 1);
  let stamp = new Int32Array(Math.max(1 << 16, tc.list.length * 2)).fill(-1);
  let c = 0;
  const addText = (lower, first) => {
    const ts = lower.split(SPACE);
    for (let k = 0; k < ts.length; k++) {
      if (!ts[k]) continue;
      const id = tc.id(ts[k]);
      if (id >= stamp.length) { const s = new Int32Array(stamp.length * 2).fill(-1); s.set(stamp); stamp = s; }
      if (first && k === 0) cite1[c] = id;
      if (stamp[id] !== c) { stamp[id] = c; toks.push(id); }
    }
  };
  const addStr = (s) => { const b = enc.encode(s); blob.append(b); };
  files.forEach((f, fi) => {
    fileFirst[fi] = c;
    if (f.keep != null) {
      const a = old.fileFirst[f.keep], e = old.fileFirst[f.keep + 1];
      const shift = toks.n - old.cardStart[a];
      toks.append(old.toks.subarray(old.cardStart[a], old.cardStart[e]));
      for (let i = a; i < e; i++) cardStart[c + i - a] = old.cardStart[i] + shift;
      headOf.set(old.headOf.subarray(a, e), c); cite1.set(old.cite1.subarray(a, e), c); hasCite.set(old.hasCite.subarray(a, e), c);
      gh.set(old.gh.subarray(a, e), c); gh2.set(old.gh2.subarray(a, e), c);
      const sShift = blob.n - old.strOff[2 * a];
      blob.append(old.blob.subarray(old.strOff[2 * a], old.strOff[2 * e]));
      for (let i = 2 * a; i < 2 * e; i++) strOff[2 * c + i - 2 * a] = old.strOff[i] + sShift;
      c += e - a;
      return;
    }
    for (const [tag, cite, hd] of f.cards) {
      let h = headIds.get(hd);
      if (h === undefined) {
        h = heads.length; headIds.set(hd, h); heads.push(hd);
        const hs = new Set();
        for (const t of hd.toLowerCase().split(HEADS_SPLIT)) if (t && !hs.has(t)) { hs.add(t); hToks.push(hv.id(t)); }
        hStart.push(hToks.n);
      }
      headOf[c] = h;
      const lt = tag.toLowerCase(), lc = cite.toLowerCase();
      cardStart[c] = toks.n;
      addText(lt, false);
      // a cite that starts with a space doesn't start with any word
      addText(lc, !!lc && !/^\s/.test(lc));
      hasCite[c] = cite ? 1 : 0;
      [gh[c], gh2[c]] = hash(`${lt}\n${lc}`);
      strOff[2 * c] = blob.n; addStr(tag);
      strOff[2 * c + 1] = blob.n; addStr(cite);
      c++;
    }
  });
  cardStart[N] = toks.n; strOff[2 * N] = blob.n; fileFirst[files.length] = N;
  const ix = {
    N, files: files.map((f) => ({ path: f.path, mtime: f.mtime, size: f.size, bad: !!f.bad, name: f.name })), fileFirst,
    heads, hStart: hStart.done(), hToks: hToks.done(), headOf, cite1, hasCite, gh, gh2, cardStart, toks: toks.done(),
    strOff, blob: blob.done(), tcList: tc.list, hvList: hv.list,
  };
  const inv = invert(ix.cardStart, ix.toks, tc.list.length);
  ix.tcOff = inv.off; ix.tcRows = inv.rows;
  return finish(ix);
}

/** What a search needs that's quick to work out from the rest (after a build, or a read from disk). */
function finish(ix) {
  const { N, fileFirst, headOf, heads } = ix;
  const F = ix.files.length;
  ix.fileOf = new Uint32Array(N);
  for (let f = 0; f < F; f++) ix.fileOf.fill(f, fileFirst[f], fileFirst[f + 1]);
  // heading -> its cards
  const hc = new Uint32Array(heads.length + 1);
  for (let i = 0; i < N; i++) hc[headOf[i] + 1]++;
  for (let h = 0; h < heads.length; h++) hc[h + 1] += hc[h];
  const fill = hc.slice(0, heads.length), hcRows = new Uint32Array(N);
  for (let i = 0; i < N; i++) hcRows[fill[headOf[i]]++] = i;
  ix.hcOff = hc; ix.hcRows = hcRows;
  const hInv = invert(ix.hStart, ix.hToks, ix.hvList.length);
  ix.hOff = hInv.off; ix.hRows = hInv.rows;
  // file names: few enough to tokenize every time
  const nv = new Vocab(), nStart = new Uint32Array(F + 1), nToks = [];
  ix.files.forEach((f, i) => { const s = new Set(); for (const t of f.name.split(SPACE)) if (t && !s.has(t)) { s.add(t); nToks.push(nv.id(t)); } nStart[i + 1] = nToks.length; });
  const nInv = invert(nStart, Uint32Array.from(nToks), nv.list.length);
  ix.nOff = nInv.off; ix.nRows = nInv.rows;
  ix.tc = tokenList(ix.tcList); ix.hv = tokenList(ix.hvList); ix.nv = tokenList(nv.list);
  // the same card saved in several files (same tag and cite, ignoring case) is one group
  // (worked out when the index is built, and kept on disk with it)
  if (!ix.group) {
    const byHash = new Map(), rep = [];
    ix.group = new Uint32Array(N);
    for (let i = 0; i < N; i++) {
      let k = ix.gh[i], g;
      while ((g = byHash.get(k)) !== undefined && ix.gh2[rep[g]] !== ix.gh2[i]) k++;
      if (g === undefined) { g = rep.length; rep.push(i); byHash.set(k, g); }
      ix.group[i] = g;
    }
    ix.G = rep.length;
  }
  // for a word of one letter (typed as the next word starts): which letters each card's tag and cite have, and which
  // start a word, as bits, so checking a card is one test instead of reading its tokens
  ix.tFirst = new Uint16Array(ix.tc.n);
  ix.tcList.forEach((t, k) => { ix.tFirst[k] = t.charCodeAt(0); });
  if (!ix.has) {
    const tHas = new Uint32Array(ix.tc.n), tStart = new Uint32Array(ix.tc.n);
    ix.tcList.forEach((t, k) => {
      for (let i = 0; i < t.length; i++) {
        const b = t.charCodeAt(i) - 97;
        if (b < 0 || b > 25) continue;
        tHas[k] |= 1 << b;
        if (i === 0 || !isWordAt(t, i)) tStart[k] |= 1 << b;
      }
    });
    ix.has = new Uint32Array(N); ix.starts = new Uint32Array(N);
    for (let c = 0; c < N; c++) {
      let h = 0, st = 0;
      for (let i = ix.cardStart[c], e = ix.cardStart[c + 1]; i < e; i++) { h |= tHas[ix.toks[i]]; st |= tStart[ix.toks[i]]; }
      ix.has[c] = h; ix.starts[c] = st;
    }
  }
  // a rebuild keeps old token and heading numbers, so ones no card has any more pile up: worth starting over when many do
  let dead = 0;
  for (let t = 0; t < ix.tc.n; t++) if (ix.tcOff[t + 1] === ix.tcOff[t]) dead++;
  for (let h = 0; h < heads.length; h++) if (hc[h + 1] === hc[h]) dead++;
  ix.stale = dead > (ix.tc.n + heads.length) / 4;
  // scratch space for searching
  ix.tcFlag = new Uint8Array(ix.tc.n);
  ix.headScore = new Uint8Array(heads.length); ix.fileScore = new Uint8Array(F);
  ix.ws = new Uint8Array(N);
  ix.gAt = new Int32Array(ix.G).fill(-1); ix.gScore = new Uint16Array(ix.G); ix.gCopies = new Uint32Array(ix.G); ix.gMtime = new Float64Array(ix.G);
  return ix;
}

/** A token list, and for each character and each pair of characters next to each other, the tokens that have it:
 *  a word's tokens are all among the tokens with its rarest pair, so only those are looked at. */
function tokenList(list) {
  const n = list.length;
  // pairs of ascii characters (nearly all of them) are counted in a table; the rest in a map
  const uniN = new Uint32Array(65537), biN = new Uint32Array(16385), other = new Map();
  const uniS = new Int32Array(65536).fill(-1), biS = new Int32Array(16384).fill(-1);
  const each = (t, s, uni, bi, more) => {
    for (let i = 0; i < s.length; i++) {
      const a = s.charCodeAt(i);
      if (uniS[a] !== t) { uniS[a] = t; uni(a); }
      if (i + 1 < s.length) {
        const b = s.charCodeAt(i + 1);
        if (a < 128 && b < 128) { const k = (a << 7) | b; if (biS[k] !== t) { biS[k] = t; bi(k); } } else more(a * 65536 + b);
      }
    }
  };
  for (let t = 0; t < n; t++) each(t, list[t], (a) => uniN[a + 1]++, (k) => biN[k + 1]++, (k) => { const o = other.get(k); if (!o) other.set(k, { last: t, n: 1 }); else if (o.last !== t) { o.last = t; o.n++; } });
  for (let i = 0; i < 65536; i++) uniN[i + 1] += uniN[i];
  for (let i = 0; i < 16384; i++) biN[i + 1] += biN[i];
  const uni = new Uint32Array(uniN[65536]), bi = new Uint32Array(biN[16384]);
  const uf = uniN.slice(0, 65536), bf = biN.slice(0, 16384);
  for (const o of other.values()) { o.rows = new Uint32Array(o.n); o.n = 0; o.last = -1; }
  uniS.fill(-1); biS.fill(-1);
  for (let t = 0; t < n; t++) each(t, list[t], (a) => { uni[uf[a]++] = t; }, (k) => { bi[bf[k]++] = t; }, (k) => { const o = other.get(k); if (o.last !== t) { o.last = t; o.rows[o.n++] = t; } });
  return { list, n, uniOff: uniN, uni, biOff: biN, bi, other };
}

const NONE = new Uint32Array(0);
/** The tokens that could have `w` in them: those with its rarest character pair (or its one character). */
function candidates(v, w) {
  if (w.length === 1) { const a = w.charCodeAt(0); return v.uni.subarray(v.uniOff[a], v.uniOff[a + 1]); }
  let best = null;
  for (let i = 0; i + 1 < w.length; i++) {
    const a = w.charCodeAt(i), b = w.charCodeAt(i + 1);
    let rows;
    if (a < 128 && b < 128) { const k = (a << 7) | b; rows = v.bi.subarray(v.biOff[k], v.biOff[k + 1]); } else rows = v.other.get(a * 65536 + b)?.rows ?? NONE;
    if (!best || rows.length < best.length) best = rows;
    if (!best.length) break;
  }
  return best;
}

// ---------- disk ----------

const ARRAYS = [
  ['fileFirst', Uint32Array], ['hStart', Uint32Array], ['hToks', Uint32Array], ['headOf', Uint32Array], ['cite1', Int32Array],
  ['hasCite', Uint8Array], ['gh', Float64Array], ['gh2', Uint32Array], ['cardStart', Uint32Array], ['toks', Uint32Array],
  ['tcOff', Uint32Array], ['tcRows', Uint32Array], ['strOff', Uint32Array], ['group', Uint32Array], ['has', Uint32Array],
  ['starts', Uint32Array], ['blob', Uint8Array],
];

/** Writes the index to `file` (through a temp file, so a crash never leaves half of one). */
async function save(ix, file) {
  const head = Buffer.from(JSON.stringify({
    N: ix.N, G: ix.G, files: ix.files.map((f) => [f.path, f.mtime, f.size, f.bad, f.name]), heads: ix.heads, tc: ix.tcList, hv: ix.hvList,
    lens: ARRAYS.map(([k]) => ix[k].length),
  }));
  const pre = Buffer.alloc(24);
  pre.write(MAGIC, 0, 'latin1'); pre.writeUInt32LE(head.length, 16);
  const tmp = `${file}.${process.pid}.tmp`;
  const fh = await fsp.open(tmp, 'w');
  try {
    let at = 0;
    const put = async (b) => { await fh.write(b); at += b.length; };
    await put(pre); await put(head);
    for (const [k] of ARRAYS) {
      await put(Buffer.alloc((8 - (at % 8)) % 8));
      const a = ix[k];
      await put(Buffer.from(a.buffer, a.byteOffset, a.byteLength));
    }
    await fh.close();
    await fsp.rename(tmp, file);
  } catch (e) {
    await fh.close().catch(() => {});
    await fsp.rm(tmp, { force: true });
    throw e;
  }
}

/** Reads an index written by save(), or null when there isn't one (or it's from an older Falcon, or damaged). */
async function load(file) {
  // a save the app was quit in the middle of leaves its temp file behind
  const dir = path.dirname(file), base = path.basename(file);
  for (const n of await fsp.readdir(dir).catch(() => [])) if (n.startsWith(`${base}.`) && n.endsWith('.tmp')) await fsp.rm(path.join(dir, n), { force: true }).catch(() => {});
  let buf;
  try { buf = await fsp.readFile(file); } catch { return null; }
  try {
    if (buf.length < 24 || buf.toString('latin1', 0, MAGIC.length) !== MAGIC) return null;
    if (buf.byteOffset % 8) buf = Buffer.from(buf); // typed arrays need aligned memory
    const hl = buf.readUInt32LE(16);
    const h = JSON.parse(buf.toString('utf8', 24, 24 + hl));
    const ix = { N: h.N, G: h.G, files: h.files.map(([path, mtime, size, bad, name]) => ({ path, mtime, size, bad, name })), heads: h.heads, tcList: h.tc, hvList: h.hv };
    let at = 24 + hl;
    ARRAYS.forEach(([k, T], i) => {
      at += (8 - (at % 8)) % 8;
      const n = h.lens[i];
      if (at + n * T.BYTES_PER_ELEMENT > buf.length) throw new Error('short');
      ix[k] = new T(buf.buffer, buf.byteOffset + at, n);
      at += n * T.BYTES_PER_ELEMENT;
    });
    // every array the size the rest says it is, and the numbers in them in range: otherwise it's not used
    const { N, G } = ix, T = ix.toks.length, F = ix.files.length, H = ix.heads.length, V = ix.tcList.length;
    const sizes = [[ix.fileFirst, F + 1], [ix.hStart, H + 1], [ix.headOf, N], [ix.cite1, N], [ix.hasCite, N], [ix.gh, N], [ix.gh2, N],
      [ix.cardStart, N + 1], [ix.tcOff, V + 1], [ix.tcRows, T], [ix.strOff, 2 * N + 1], [ix.group, N], [ix.has, N], [ix.starts, N]];
    if (!(G >= 0) || sizes.some(([a, n]) => a.length !== n)) return null;
    const below = (a, n) => { for (let i = 0; i < a.length; i++) if (a[i] >= n) return false; return true; };
    if (ix.fileFirst[F] !== N || ix.cardStart[N] !== T || ix.tcOff[V] !== T || ix.hStart[H] !== ix.hToks.length || ix.strOff[2 * N] !== ix.blob.length) return null;
    if (!below(ix.toks, V) || !below(ix.tcRows, N) || !below(ix.headOf, H) || !below(ix.group, G) || !below(ix.hToks, ix.hvList.length)) return null;
    return finish(ix);
  } catch { return null; }
}

/** Card `c`'s [tag, cite, headings]. */
function card(ix, c) {
  const s = ix.strOff, b = ix.blob;
  return [Buffer.from(b.buffer, b.byteOffset + s[2 * c], s[2 * c + 1] - s[2 * c]).toString('utf8'),
    Buffer.from(b.buffer, b.byteOffset + s[2 * c + 1], s[2 * c + 2] - s[2 * c + 1]).toString('utf8'), ix.heads[ix.headOf[c]]];
}

/** File `f`'s cards, as [[tag, cite, headings]]. */
function cardsOf(ix, f) {
  const out = [];
  for (let c = ix.fileFirst[f]; c < ix.fileFirst[f + 1]; c++) out.push(card(ix, c));
  return out;
}

// ---------- searching ----------

const HIT = 1, START = 2, PREFIX = 4;
// a later word is checked card by card when there are this many times fewer cards so far than it has postings
// (both ways give the same answer; the tests run both)
const tune = { byCard: 16 };
const isWordAt = (text, i) => {
  // is the character before position i a letter or digit? (the same test cards.cjs always used)
  let c = text.charCodeAt(i - 1);
  if (c < 128) return (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || (c >= 65 && c <= 90);
  if (c >= 0xdc00 && c <= 0xdfff && i >= 2) c = text.codePointAt(i - 2);
  return WORD.test(String.fromCodePoint(c));
};

/** The tokens of `v` that contain `w`, and for each: HIT, START (somewhere at the start of a word), PREFIX. */
function matchTokens(v, w) {
  const toks = [], flags = [];
  for (const t of candidates(v, w)) {
    const s = v.list[t];
    let i = s.indexOf(w);
    if (i < 0) continue;
    let f = HIT;
    if (i === 0) f |= START | PREFIX;
    else for (; i >= 0; i = s.indexOf(w, i + 1)) if (!isWordAt(s, i)) { f |= START; break; }
    toks.push(t); flags.push(f);
  }
  return { toks, flags };
}

/** One query word: its tokens, the headings and files with it and how well, and how many cards walking them all
 *  would touch. Nothing is marked yet (see mark()). */
function prepWord(ix, w, n) {
  const tc = matchTokens(ix.tc, w), hv = matchTokens(ix.hv, w), nv = matchTokens(ix.nv, w);
  let cost = 0;
  for (const t of tc.toks) cost += ix.tcOff[t + 1] - ix.tcOff[t];
  const heads = [], headS = [], files = [], fileS = [];
  const best = (rows, off, list, scores, toks, flags) => {
    const at = new Map();
    toks.forEach((t, k) => {
      const s = flags[k] & START ? 2 : 1;
      for (let i = off[t]; i < off[t + 1]; i++) { const r = rows[i], j = at.get(r); if (j === undefined) { at.set(r, list.length); list.push(r); scores.push(s); } else if (s > scores[j]) scores[j] = s; }
    });
  };
  best(ix.hRows, ix.hOff, heads, headS, hv.toks, hv.flags);
  best(ix.nRows, ix.nOff, files, fileS, nv.toks, nv.flags);
  for (const h of heads) cost += ix.hcOff[h + 1] - ix.hcOff[h];
  for (const f of files) cost += ix.fileFirst[f + 1] - ix.fileFirst[f];
  return { w, n, tc, heads, headS, files, fileS, cost };
}

/** Marks word p's tokens, headings and files in the shared arrays (on), or clears them again (off). */
function mark(ix, p, on) {
  p.tc.toks.forEach((t, k) => { ix.tcFlag[t] = on ? p.tc.flags[k] : 0; });
  p.heads.forEach((h, k) => { ix.headScore[h] = on ? p.headS[k] : 0; });
  p.files.forEach((f, k) => { ix.fileScore[f] = on ? p.fileS[k] : 0; });
}

const bonus = (ix, c) => (ix.cite1[c] >= 0 && ix.tcFlag[ix.cite1[c]] & PREFIX ? 1 : 0);

/** At most how many cards walking `w`'s postings would touch: no token is checked, so it's quick. */
function estimate(ix, w) {
  let cost = 0;
  for (const t of candidates(ix.tc, w)) cost += ix.tcOff[t + 1] - ix.tcOff[t];
  return cost;
}

/** Scores cards one at a time for `w` (0: not in it), looking only at the tokens, heading and file of those cards:
 *  tag and cite 3, headings and file name 1, doubled at the start of a word, +1 when the cite starts with it. */
function byCard(ix, w) {
  const tok = new Int8Array(ix.tc.n).fill(-1), head = new Map(), file = new Map();
  const flagOf = (t) => {
    if (tok[t] < 0) {
      const s = ix.tc.list[t];
      let i = s.indexOf(w), f = 0;
      if (i === 0) f = HIT | START | PREFIX;
      else if (i > 0) { f = HIT; for (; i >= 0; i = s.indexOf(w, i + 1)) if (!isWordAt(s, i)) { f |= START; break; } }
      tok[t] = f;
    }
    return tok[t];
  };
  // a heading or file name as one string: the same answer as its tokens give
  const textScore = (text) => (text.includes(w) ? (atStart(text, w) ? 2 : 1) : 0);
  const bit = w.length === 1 && w >= 'a' && w <= 'z' ? 1 << (w.charCodeAt(0) - 97) : 0;
  if (bit) return (c) => {
    let best = ix.starts[c] & bit ? 6 : ix.has[c] & bit ? 3 : 0;
    if (!best) {
      const h = ix.headOf[c], f = ix.fileOf[c];
      let hs = head.get(h); if (hs === undefined) head.set(h, (hs = textScore(ix.heads[h].toLowerCase())));
      let fs = file.get(f); if (fs === undefined) file.set(f, (fs = textScore(ix.files[f].name)));
      best = Math.max(hs, fs);
    }
    return best && best + (ix.cite1[c] >= 0 && ix.tFirst[ix.cite1[c]] === w.charCodeAt(0) ? 1 : 0);
  };
  return (c) => {
    let best = 0;
    for (let i = ix.cardStart[c], e = ix.cardStart[c + 1]; i < e && best < 6; i++) {
      const f = flagOf(ix.toks[i]);
      if (f) best = f & START ? 6 : 3;
    }
    if (!best) {
      const h = ix.headOf[c], f = ix.fileOf[c];
      let hs = head.get(h); if (hs === undefined) head.set(h, (hs = textScore(ix.heads[h].toLowerCase())));
      let fs = file.get(f); if (fs === undefined) file.set(f, (fs = textScore(ix.files[f].name)));
      best = Math.max(hs, fs);
    }
    return best && best + (ix.cite1[c] >= 0 && flagOf(ix.cite1[c]) & PREFIX ? 1 : 0);
  };
}

/** True when `w` shows up in `text` at the start of a word. */
function atStart(text, w) {
  for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) if (i === 0 || !isWordAt(text, i)) return true;
  return false;
}

/** Every card with the marked word, by walking its postings: cards ascending, and their scores. */
function walk(ix, p) {
  const ws = ix.ws;
  let touched = 0;
  for (const t of p.tc.toks) {
    const s = ix.tcFlag[t] & START ? 6 : 3;
    for (let i = ix.tcOff[t], e = ix.tcOff[t + 1]; i < e; i++) { const c = ix.tcRows[i]; if (ws[c] < s) { if (!ws[c]) touched++; ws[c] = s; } }
  }
  for (const h of p.heads) {
    const s = ix.headScore[h];
    for (let i = ix.hcOff[h], e = ix.hcOff[h + 1]; i < e; i++) { const c = ix.hcRows[i]; if (ws[c] < s) { if (!ws[c]) touched++; ws[c] = s; } }
  }
  for (const f of p.files) {
    const s = ix.fileScore[f];
    for (let c = ix.fileFirst[f], e = ix.fileFirst[f + 1]; c < e; c++) if (ws[c] < s) { if (!ws[c]) touched++; ws[c] = s; }
  }
  const cards = new Uint32Array(touched), scores = new Uint16Array(touched);
  if (touched > ix.N >> 5) {
    // most cards: one pass over all of them is quicker than sorting
    for (let c = 0, k = 0; k < touched; c++) if (ws[c]) { cards[k] = c; scores[k++] = ws[c] + bonus(ix, c); ws[c] = 0; }
  } else {
    // fewer: list each once (the high bit marks it listed), then sort
    let k = 0;
    const add = (c) => { if (!(ws[c] & 0x80)) { cards[k++] = c; ws[c] |= 0x80; } };
    for (const t of p.tc.toks) for (let i = ix.tcOff[t], e = ix.tcOff[t + 1]; i < e; i++) add(ix.tcRows[i]);
    for (const h of p.heads) for (let i = ix.hcOff[h], e = ix.hcOff[h + 1]; i < e; i++) add(ix.hcRows[i]);
    for (const f of p.files) for (let c = ix.fileFirst[f], e = ix.fileFirst[f + 1]; c < e; c++) add(c);
    cards.sort();
    for (let j = 0; j < touched; j++) { const c = cards[j]; scores[j] = (ws[c] & 0x7f) + bonus(ix, c); ws[c] = 0; }
  }
  return { cards, scores };
}

const words = (q) => String(q ?? '').toLowerCase().split(HEADS_SPLIT).filter(Boolean);

/** The top `limit` matches for `query`: [{ c (the card to show), score, copies }]. `hidden` (by file) or null.
 *  The rules: every word has to be in the tag, cite, headings or file name; scores add up per word; the same card in
 *  several files shows once (the newest copy); ties go to cards with a cite, more copies, newer, then the tag A-Z. */
function query(ix, q, limit = 60, hidden = null) {
  const ws = words(q);
  if (ws.join('').length < 2) return [];
  const times = new Map();
  for (const w of ws) times.set(w, (times.get(w) ?? 0) + 1);
  // the word in the fewest cards goes first; each next one is checked card by card when that's cheaper
  // the word in the fewest cards goes first (by a quick upper bound: the postings of every token that might have it);
  // each next one is checked card by card when there are far fewer cards left than it has postings
  const order = [...times].map(([w, n]) => ({ w, n, cost: estimate(ix, w) })).sort((a, b) => a.cost - b.cost);
  let cards = null, scores = null;
  for (const { w, n, cost } of order) {
    if (cards && cards.length * tune.byCard < cost) {
      const one = byCard(ix, w);
      let j = 0;
      for (let k = 0; k < cards.length; k++) { const s = one(cards[k]); if (s) { cards[j] = cards[k]; scores[j++] = scores[k] + s * n; } }
      cards = cards.subarray(0, j); scores = scores.subarray(0, j);
      if (!cards.length) return [];
      continue;
    }
    const p = prepWord(ix, w, n);
    mark(ix, p, true);
    if (!cards) {
      ({ cards, scores } = walk(ix, p));
      if (n > 1) for (let k = 0; k < scores.length; k++) scores[k] *= n;
    } else {
      const o = walk(ix, p);
      let j = 0, m = 0;
      for (let k = 0; k < cards.length; k++) {
        while (m < o.cards.length && o.cards[m] < cards[k]) m++;
        if (m < o.cards.length && o.cards[m] === cards[k]) { cards[j] = cards[k]; scores[j++] = scores[k] + o.scores[m] * n; }
      }
      cards = cards.subarray(0, j); scores = scores.subarray(0, j);
    }
    mark(ix, p, false);
    if (!cards.length) return [];
  }
  // one group per card saved in several files, shown as its newest copy (cards in order, like reading them all)
  const { gAt, gScore, gCopies, gMtime } = ix, gs = new Grow(Uint32Array, 1 << 10);
  for (let k = 0; k < cards.length; k++) {
    const c = cards[k], f = ix.fileOf[c];
    if (hidden && hidden[f]) continue;
    const g = ix.group[c], mtime = ix.files[f].mtime;
    if (gAt[g] < 0) { gAt[g] = c; gScore[g] = scores[k]; gCopies[g] = 1; gMtime[g] = mtime; gs.push(g); }
    else { gCopies[g]++; if (mtime > gMtime[g]) { gAt[g] = c; gMtime[g] = mtime; if (scores[k] > gScore[g]) gScore[g] = scores[k]; } }
  }
  // only the groups whose score can make the top `limit` become objects
  const count = [];
  for (let i = 0; i < gs.n; i++) count[gScore[gs.a[i]]] = (count[gScore[gs.a[i]]] ?? 0) + 1;
  let cut = count.length - 1;
  for (let n = 0; cut > 0; cut--) { n += count[cut] ?? 0; if (n >= limit) break; }
  const top0 = [];
  for (let i = 0; i < gs.n; i++) { const g = gs.a[i]; if (gScore[g] >= cut) top0.push({ c: gAt[g], score: gScore[g], copies: gCopies[g], mtime: gMtime[g] }); gAt[g] = -1; }
  const tags = new Map();
  const tag = (c) => { let t = tags.get(c); if (t === undefined) tags.set(c, (t = card(ix, c)[0].toLowerCase())); return t; };
  const cmp = (a, b) => b.score - a.score || ix.hasCite[b.c] - ix.hasCite[a.c] || b.copies - a.copies || b.mtime - a.mtime || tag(a.c).localeCompare(tag(b.c));
  return top(top0, limit, [(x) => x.score, (x) => ix.hasCite[x.c], (x) => x.copies, (x) => x.mtime]).sort(cmp).slice(0, limit);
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

module.exports = { build, load, save, query, card, cardsOf, tune };
