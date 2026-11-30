// Search cards' index: what lets a search over a million-plus cards answer in a few milliseconds.
// A query is split on whitespace, so each of its words can only show up inside one whitespace-split token of a card.
// So a word's matches are the distinct tokens that contain it (a few MB of text to look through, not hundreds), then
// the cards those tokens are in. Whether a word is at the start of a word, or starts the cite, is the same inside the
// token as in the whole text, so it's worked out once per token. Results are exactly what reading every card gives.
// It's all typed arrays plus one block of text, so it goes to disk as one file and comes back with one read; a file
// that changed only has its own cards read again (the rest keep their token numbers), not the whole index.
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const SPACE = /\s+/;
const HEADS_SPLIT = /[\s\u0001]+/;
const MAGIC = 'FALCONCARDS3';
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
  const byHash = new Map(), rep = [];
  ix.group = new Uint32Array(N);
  for (let i = 0; i < N; i++) {
    let k = ix.gh[i], g;
    while ((g = byHash.get(k)) !== undefined && ix.gh2[rep[g]] !== ix.gh2[i]) k++;
    if (g === undefined) { g = rep.length; rep.push(i); byHash.set(k, g); }
    ix.group[i] = g;
  }
  ix.G = rep.length;
  // scratch space for searching
  ix.tcFlag = new Uint8Array(ix.tc.n); ix.hFlag = new Uint8Array(ix.hv.n); ix.nFlag = new Uint8Array(ix.nv.n);
  ix.headScore = new Uint8Array(heads.length); ix.fileScore = new Uint8Array(F);
  ix.ws = new Uint8Array(N); ix.gAt = new Int32Array(ix.G).fill(-1);
  return ix;
}

/** Tokens joined by newlines (never inside a token), and where each starts. */
function tokenList(list) {
  const start = new Uint32Array(list.length + 1);
  let at = 0;
  for (let i = 0; i < list.length; i++) { start[i] = at; at += list[i].length + 1; }
  start[list.length] = at;
  return { text: list.join('\n') + '\n', start, n: list.length };
}

// ---------- disk ----------

const ARRAYS = [
  ['fileFirst', Uint32Array], ['hStart', Uint32Array], ['hToks', Uint32Array], ['headOf', Uint32Array], ['cite1', Int32Array],
  ['hasCite', Uint8Array], ['gh', Float64Array], ['gh2', Uint32Array], ['cardStart', Uint32Array], ['toks', Uint32Array],
  ['tcOff', Uint32Array], ['tcRows', Uint32Array], ['strOff', Uint32Array], ['blob', Uint8Array],
];

/** Writes the index to `file` (through a temp file, so a crash never leaves half of one). */
async function save(ix, file) {
  const head = Buffer.from(JSON.stringify({
    N: ix.N, files: ix.files.map((f) => [f.path, f.mtime, f.size, f.bad, f.name]), heads: ix.heads, tc: ix.tcList, hv: ix.hvList,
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
  } finally { await fh.close(); }
  await fsp.rename(tmp, file);
}

/** Reads an index written by save(), or null when there isn't one (or it's from an older Falcon, or damaged). */
async function load(file) {
  let buf;
  try { buf = await fsp.readFile(file); } catch { return null; }
  try {
    if (buf.length < 24 || buf.toString('latin1', 0, MAGIC.length) !== MAGIC) return null;
    if (buf.byteOffset % 8) buf = Buffer.from(buf); // typed arrays need aligned memory
    const hl = buf.readUInt32LE(16);
    const h = JSON.parse(buf.toString('utf8', 24, 24 + hl));
    const ix = { N: h.N, files: h.files.map(([path, mtime, size, bad, name]) => ({ path, mtime, size, bad, name })), heads: h.heads, tcList: h.tc, hvList: h.hv };
    let at = 24 + hl;
    ARRAYS.forEach(([k, T], i) => {
      at += (8 - (at % 8)) % 8;
      const n = h.lens[i];
      if (at + n * T.BYTES_PER_ELEMENT > buf.length) throw new Error('short');
      ix[k] = new T(buf.buffer, buf.byteOffset + at, n);
      at += n * T.BYTES_PER_ELEMENT;
    });
    if (ix.fileFirst.length !== ix.files.length + 1 || ix.cardStart.length !== ix.N + 1 || ix.strOff.length !== 2 * ix.N + 1) return null;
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

/** Marks every token in `v` that contains `w` (in `flag`), and gives their ids. */
function matchTokens(v, w, flag) {
  const out = [];
  const { text, start, n } = v;
  let tok = -1, end = 0;
  // a word has no newline in it, so each place it shows up is inside one token
  for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) {
    if (i >= end) {
      let lo = 0, hi = n - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (start[m] <= i) lo = m; else hi = m - 1; }
      tok = lo; end = start[lo + 1] - 1;
      out.push(tok);
      flag[tok] = HIT;
    }
    if (i === start[tok]) flag[tok] |= START | PREFIX;
    else if (!(flag[tok] & START) && !isWordAt(text, i)) flag[tok] |= START;
  }
  return out;
}

/** One query word: marks its tokens, headings and files, and how many cards walking them would touch. */
function prepWord(ix, w) {
  const tcToks = matchTokens(ix.tc, w, ix.tcFlag);
  const hToks = matchTokens(ix.hv, w, ix.hFlag);
  const nToks = matchTokens(ix.nv, w, ix.nFlag);
  let cost = 0;
  for (const t of tcToks) cost += ix.tcOff[t + 1] - ix.tcOff[t];
  const heads = [], files = [];
  for (const t of hToks) {
    const s = ix.hFlag[t] & START ? 2 : 1;
    for (let i = ix.hOff[t]; i < ix.hOff[t + 1]; i++) { const h = ix.hRows[i]; if (!ix.headScore[h]) heads.push(h); if (s > ix.headScore[h]) ix.headScore[h] = s; }
  }
  for (const h of heads) cost += ix.hcOff[h + 1] - ix.hcOff[h];
  for (const t of nToks) {
    const s = ix.nFlag[t] & START ? 2 : 1;
    for (let i = ix.nOff[t]; i < ix.nOff[t + 1]; i++) { const f = ix.nRows[i]; if (!ix.fileScore[f]) files.push(f); if (s > ix.fileScore[f]) ix.fileScore[f] = s; }
  }
  for (const f of files) cost += ix.fileFirst[f + 1] - ix.fileFirst[f];
  return { w, tcToks, hToks, nToks, heads, files, cost };
}

function clearWord(ix, p) {
  for (const t of p.tcToks) ix.tcFlag[t] = 0;
  for (const t of p.hToks) ix.hFlag[t] = 0;
  for (const t of p.nToks) ix.nFlag[t] = 0;
  for (const h of p.heads) ix.headScore[h] = 0;
  for (const f of p.files) ix.fileScore[f] = 0;
}

const bonus = (ix, c) => (ix.cite1[c] >= 0 && ix.tcFlag[ix.cite1[c]] & PREFIX ? 1 : 0);

/** Card c's score for the marked word (0: not in it): tag and cite 3, headings and file name 1, doubled at the start
 *  of a word, +1 when the cite starts with it (the author). */
function scoreOne(ix, c) {
  let best = 0;
  for (let i = ix.cardStart[c], e = ix.cardStart[c + 1]; i < e && best < 6; i++) {
    const f = ix.tcFlag[ix.toks[i]];
    if (f) best = f & START ? 6 : 3;
  }
  if (!best) best = Math.max(ix.headScore[ix.headOf[c]], ix.fileScore[ix.fileOf[c]]);
  return best && best + bonus(ix, c);
}

/** Every card with the marked word, by walking its postings: cards ascending, and their scores. */
function walk(ix, p) {
  const ws = ix.ws;
  let touched = 0;
  for (const t of p.tcToks) {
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
    for (const t of p.tcToks) for (let i = ix.tcOff[t], e = ix.tcOff[t + 1]; i < e; i++) add(ix.tcRows[i]);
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
  const order = [...times.keys()].map((w) => { const p = prepWord(ix, w); clearWord(ix, p); return p; }).sort((a, b) => a.cost - b.cost);
  let cards = null, scores = null;
  for (const { w } of order) {
    const p = prepWord(ix, w), n = times.get(w);
    if (!cards) {
      ({ cards, scores } = walk(ix, p));
      if (n > 1) for (let k = 0; k < scores.length; k++) scores[k] *= n;
    } else if (cards.length * tune.byCard < p.cost) {
      let j = 0;
      for (let k = 0; k < cards.length; k++) { const s = scoreOne(ix, cards[k]); if (s) { cards[j] = cards[k]; scores[j++] = scores[k] + s * n; } }
      cards = cards.subarray(0, j); scores = scores.subarray(0, j);
    } else {
      const o = walk(ix, p);
      let j = 0, m = 0;
      for (let k = 0; k < cards.length; k++) {
        while (m < o.cards.length && o.cards[m] < cards[k]) m++;
        if (m < o.cards.length && o.cards[m] === cards[k]) { cards[j] = cards[k]; scores[j++] = scores[k] + o.scores[m] * n; }
      }
      cards = cards.subarray(0, j); scores = scores.subarray(0, j);
    }
    clearWord(ix, p);
    if (!cards.length) return [];
  }
  // one group per card saved in several files, shown as its newest copy (cards in order, like reading them all)
  const gAt = ix.gAt, gs = [];
  for (let k = 0; k < cards.length; k++) {
    const c = cards[k], f = ix.fileOf[c];
    if (hidden && hidden[f]) continue;
    const g = ix.group[c], at = gAt[g], mtime = ix.files[f].mtime;
    if (at < 0) { gAt[g] = gs.length; gs.push({ c, mtime, score: scores[k], copies: 1, g }); }
    else { const x = gs[at]; x.copies++; if (mtime > x.mtime) { x.c = c; x.mtime = mtime; x.score = Math.max(scores[k], x.score); } }
  }
  for (const x of gs) gAt[x.g] = -1;
  const tags = new Map();
  const tag = (c) => { let t = tags.get(c); if (t === undefined) tags.set(c, (t = card(ix, c)[0].toLowerCase())); return t; };
  const cmp = (a, b) => b.score - a.score || ix.hasCite[b.c] - ix.hasCite[a.c] || b.copies - a.copies || b.mtime - a.mtime || tag(a.c).localeCompare(tag(b.c));
  return top(gs, limit, [(x) => x.score, (x) => ix.hasCite[x.c], (x) => x.copies, (x) => x.mtime]).sort(cmp).slice(0, limit);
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
