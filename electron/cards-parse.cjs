// Fast .docx card extraction: random-access ZIP Central Directory range reads, content-addressed styles.xml
// memoization, and a single-pass byte-slice pull scanner with 64 KB streaming inflate for large files so card body
// XML (~92% of a debate file) is skipped in O(1) memory without UTF-8 decoding or regexes.
// Also runs as a worker_threads worker when spawned by cards.cjs for multi-file scans.
const fs = require('node:fs');
const zlib = require('node:zlib');
const { isMainThread, parentPort } = require('node:worker_threads');

const SEP = '\u0001';
// kept short: a big backfile has hundreds of thousands of cards
const TAG_MAX = 250;
const CITE_MAX = 160;

const LT = 0x3c;
const GT = 0x3e;
const SLASH = 0x2f;
const QUOT = 0x22;
const isWordByte = (b) => (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 95;
const isSpaceByte = (b) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const RE_ENT = /&(#x[0-9a-f]+|#\d+|\w+);/gi;
const decode = (s) => (s.indexOf('&') < 0 ? s : s.replace(RE_ENT, (m, e) =>
  e[0] === '#'
    ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
    : ENT[e] ?? m));
const RE_WS = /\s+/g;
const clean = (s) => s.replace(RE_WS, ' ').trim();

// Which outline level a paragraph style is: the same rules as src/docx/import.ts (paraStyleOf), so the
// nth card here is the nth tag or analytic Falcon shows when it opens the file.
// Undertag gets its own code (6): it's never a card or a heading, and never the cite under a tag either.
const UNDERTAG = 6;
const LEVEL_BY_ID = { heading1: 1, heading2: 2, heading3: 3, heading4: 4, analytic: 4, undertag: UNDERTAG };
function levelByName(n) {
  if (n.startsWith('analytic')) return 4;
  if (n.startsWith('undertag')) return UNDERTAG;
  if (n.startsWith('heading')) {
    const rest = n.charCodeAt(7) === 32 ? n.slice(8) : n.slice(7);
    if (rest.length === 1) {
      const c = rest.charCodeAt(0) - 48;
      if (c >= 1 && c <= 4) return c;
    }
  }
  if (n === 'pocket') return 1;
  if (n === 'hat') return 2;
  if (n === 'block') return 3;
  if (n === 'tag') return 4;
  return null;
}

function findByte(buf, b, lo, hi) {
  for (let i = lo; i < hi; i++) if (buf[i] === b) return i;
  return -1;
}

/** Extract `w:val="..."` inside `<w:...>` tag bytes buf[lo..gt). */
function extractValInTag(buf, lo, gt) {
  const lim = gt - 7;
  for (let i = lo; i <= lim; i++) {
    if (buf[i] === 0x77 && buf[i + 1] === 0x3a && buf[i + 2] === 0x76 && buf[i + 3] === 0x61 &&
        buf[i + 4] === 0x6c && buf[i + 5] === 0x3d && buf[i + 6] === QUOT) {
      const vs = i + 7;
      const ve = findByte(buf, QUOT, vs, gt);
      if (ve < 0) return null;
      const s = buf.toString('utf8', vs, ve);
      return s.indexOf('&') < 0 ? s : decode(s);
    }
  }
  return null;
}

/** Extract `w:styleId="..."` inside `<w:style ...>` tag bytes buf[lo..gt). */
function extractStyleId(buf, lo, gt) {
  const lim = gt - 11;
  for (let i = lo; i <= lim; i++) {
    if (buf[i] === 0x77 && buf[i + 1] === 0x3a && buf[i + 2] === 0x73 && buf[i + 3] === 0x74 &&
        buf[i + 4] === 0x79 && buf[i + 5] === 0x6c && buf[i + 6] === 0x65 && buf[i + 7] === 0x49 &&
        buf[i + 8] === 0x64 && buf[i + 9] === 0x3d && buf[i + 10] === QUOT) {
      const vs = i + 11;
      const ve = findByte(buf, QUOT, vs, gt);
      if (ve < 0) return null;
      const s = buf.toString('utf8', vs, ve);
      return s.indexOf('&') < 0 ? s : decode(s);
    }
  }
  return null;
}

const B_STYLE = Buffer.from('<w:style');
const B_STYLE_END = Buffer.from('</w:style>');
const B_RPR_END = Buffer.from('</w:rPr>');
const B_TBL = Buffer.from('w:tbl');
const B_WP = Buffer.from('<w:p');
const B_WP_END = Buffer.from('</w:p>');
const B_PPR = Buffer.from('<w:pPr');
const B_PPR_END = Buffer.from('</w:pPr>');
const B_WT_END = Buffer.from('</w:t>');

/** Pre-resolves `styles.xml` bytes into Map<styleId, code> where 1..3 = heading 1..3, 4 = tag, 5 = analytic, 6 = undertag. */
function parseStylesBytes(buf) {
  const raw = new Map();
  if (buf && buf.length) {
    const len = buf.length;
    for (let i = 0; (i = buf.indexOf(B_STYLE, i)) >= 0;) {
      if (i + 8 >= len) break;
      if (isWordByte(buf[i + 8])) { i += 8; continue; } // <w:styles
      const gt = buf.indexOf(GT, i + 8);
      if (gt < 0) break;
      const end = buf.indexOf(B_STYLE_END, gt + 1);
      if (end < 0) break;
      // Only paragraph (or untyped) styles can be referenced by <w:pStyle>
      let nonPara = false;
      for (let t = i + 8; t <= gt - 9; t++) {
        if (buf[t] === 0x77 && buf[t + 1] === 0x3a && buf[t + 2] === 0x74 && buf[t + 3] === 0x79 &&
            buf[t + 4] === 0x70 && buf[t + 5] === 0x65 && buf[t + 6] === 0x3d && buf[t + 7] === QUOT) {
          if (buf[t + 8] !== 0x70) nonPara = true;
          break;
        }
      }
      if (nonPara) { i = end + 10; continue; }
      const id = extractStyleId(buf, i + 8, gt);
      if (id) {
        let name = null, alias = '', basedOn = null, outline = null;
        let k = gt + 1;
        while (k < end) {
          const lt = findByte(buf, LT, k, end);
          if (lt < 0 || lt + 4 >= end) break;
          if (buf[lt + 1] === 0x77 && buf[lt + 2] === 0x3a) {
            const b3 = buf[lt + 3];
            // Skip <w:rPr>...</w:rPr> formatting blocks instead of scanning them byte-by-byte
            if (b3 === 0x72 && buf[lt + 4] === 0x50 && buf[lt + 5] === 0x72 && !isWordByte(buf[lt + 6])) {
              const tgt = findByte(buf, GT, lt + 6, end);
              if (tgt > 0 && buf[tgt - 1] === SLASH) { k = tgt + 1; continue; }
              const rEnd = buf.indexOf(B_RPR_END, lt + 6);
              if (rEnd >= 0 && rEnd < end) { k = rEnd + 8; continue; }
            } else if (b3 === 0x6e && buf[lt + 4] === 0x61 && buf[lt + 5] === 0x6d && buf[lt + 6] === 0x65 && !isWordByte(buf[lt + 7])) {
              const tgt = findByte(buf, GT, lt + 7, end);
              if (tgt > 0 && name === null) { name = extractValInTag(buf, lt + 7, tgt); k = tgt + 1; continue; }
            } else if (b3 === 0x61 && buf[lt + 4] === 0x6c && buf[lt + 5] === 0x69 && buf[lt + 6] === 0x61 && buf[lt + 7] === 0x73 && buf[lt + 8] === 0x65 && buf[lt + 9] === 0x73 && !isWordByte(buf[lt + 10])) {
              const tgt = findByte(buf, GT, lt + 10, end);
              if (tgt > 0 && !alias) { const v = extractValInTag(buf, lt + 10, tgt); if (v) alias = v.split(',')[0].trim().toLowerCase(); k = tgt + 1; continue; }
            } else if (b3 === 0x62 && buf[lt + 4] === 0x61 && buf[lt + 5] === 0x73 && buf[lt + 6] === 0x65 && buf[lt + 7] === 0x64 && buf[lt + 8] === 0x4f && buf[lt + 9] === 0x6e && !isWordByte(buf[lt + 10])) {
              const tgt = findByte(buf, GT, lt + 10, end);
              if (tgt > 0 && basedOn === null) { basedOn = extractValInTag(buf, lt + 10, tgt); k = tgt + 1; continue; }
            } else if (b3 === 0x6f && buf[lt + 4] === 0x75 && buf[lt + 5] === 0x74 && buf[lt + 6] === 0x6c && buf[lt + 7] === 0x69 && buf[lt + 8] === 0x6e && buf[lt + 9] === 0x65 && buf[lt + 10] === 0x4c && buf[lt + 11] === 0x76 && buf[lt + 12] === 0x6c && !isWordByte(buf[lt + 13])) {
              const tgt = findByte(buf, GT, lt + 13, end);
              if (tgt > 0 && outline === null) { const v = extractValInTag(buf, lt + 13, tgt); if (v != null) outline = Number(v); k = tgt + 1; continue; }
            }
          }
          k = lt + 1;
        }
        raw.set(id, { name: (name ?? id).toLowerCase(), alias, basedOn, outline });
      }
      i = end + 10;
    }
  }
  const resolved = new Map();
  for (const [id, firstStyle] of raw) {
    let level = 0;
    const seen = new Set();
    for (let cur = id, s; cur && !seen.has(cur) && (s = raw.get(cur)); cur = s.basedOn) {
      seen.add(cur);
      const hit = LEVEL_BY_ID[cur.toLowerCase()] ?? levelByName(s.name) ?? levelByName(s.alias);
      if (hit != null) { level = hit; break; }
      if (s.outline != null && s.outline <= 3) { level = s.outline + 1; break; }
    }
    if (level === 4 && firstStyle.name.includes('analytic')) level = 5;
    if (level !== 0) resolved.set(id, level);
  }
  return resolved;
}

// ---------- reading a .docx zip ----------

/** The named entries of a zip, inflated, as text (or as bytes, for the names in `raw`). Only what a .docx needs:
 *  stored or deflated, no zip64. */
function unzip(buf, want, raw = []) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count && at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), full = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    if (want.includes(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const bytes = method === 8 ? zlib.inflateRawSync(buf.subarray(start, start + size), { chunkSize: Math.max(64, Math.min(full + 1, 1 << 30)) }) : buf.subarray(start, start + size);
      out[name] = raw.includes(name) ? bytes : bytes.toString('utf8');
    }
    at += 46 + nameLen + extra + comment;
  }
  return out;
}

// Per-thread reusable scratch buffers and styles.xml cache (capped so memory stays flat)
const TAIL_CAP = 65557;
const SMALL_FILE_CAP = 256 * 1024;
const STREAM_INFLATE_THRESHOLD = 512 * 1024;
const STYLE_CACHE_MAX = 256;
const scratchSmall = Buffer.allocUnsafe(SMALL_FILE_CAP);
const scratchTail = Buffer.allocUnsafe(TAIL_CAP);
const scratchHdr = Buffer.allocUnsafe(30);
let scratchComp = Buffer.allocUnsafe(512 * 1024);
const styleCache = new Map();

function readAllFd(fd, dst, len, pos) {
  let got = 0;
  while (got < len) {
    const n = fs.readSync(fd, dst, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return got;
}

function readZipEntriesFromFd(fd, fileSize) {
  if (fileSize < 22) throw new Error('not a zip');
  let docComp = null, docMethod = 0, docFull = 0;
  let stylesComp = null, stylesMethod = 0, stylesFull = 0, stylesKey = null;

  // Small files: one read into reusable scratch avoids 3 separate pread syscalls
  if (fileSize <= SMALL_FILE_CAP) {
    const got = readAllFd(fd, scratchSmall, fileSize, 0);
    const buf = scratchSmall;
    let eocd = -1;
    for (let i = got - 22; i >= Math.max(0, got - TAIL_CAP); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a zip');
    const count = buf.readUInt16LE(eocd + 10);
    let at = buf.readUInt32LE(eocd + 16);
    for (let n = 0; n < count && at + 46 <= got && buf.readUInt32LE(at) === 0x02014b50; n++) {
      const method = buf.readUInt16LE(at + 10);
      const crc = buf.readUInt32LE(at + 16);
      const size = buf.readUInt32LE(at + 20);
      const full = buf.readUInt32LE(at + 24);
      const nameLen = buf.readUInt16LE(at + 28);
      const extra = buf.readUInt16LE(at + 30);
      const comment = buf.readUInt16LE(at + 32);
      const local = buf.readUInt32LE(at + 42);
      if (nameLen === 17 && buf[at + 51] === 0x64 && buf.toString('latin1', at + 46, at + 63) === 'word/document.xml') {
        if (local + 30 <= got) {
          const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
          if (start + size <= got) { docComp = buf.subarray(start, start + size); docMethod = method; docFull = full; }
        }
      } else if (nameLen === 15 && buf[at + 51] === 0x73 && buf.toString('latin1', at + 46, at + 61) === 'word/styles.xml') {
        if (local + 30 <= got) {
          const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
          if (start + size <= got) {
            stylesComp = buf.subarray(start, start + size);
            stylesMethod = method; stylesFull = full;
            stylesKey = `${crc}:${size}:${full}`;
          }
        }
      }
      at += 46 + nameLen + extra + comment;
    }
    return { docComp, docMethod, docFull, stylesComp, stylesMethod, stylesFull, stylesKey };
  }

  // Larger files: read only Central Directory + the two target XML entries, skipping embedded media/images/fonts
  const tailLen = Math.min(fileSize, TAIL_CAP);
  const tailOff = fileSize - tailLen;
  const gotTail = readAllFd(fd, scratchTail, tailLen, tailOff);
  let eocd = -1;
  for (let i = gotTail - 22; i >= 0; i--) {
    if (scratchTail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a zip');
  const count = scratchTail.readUInt16LE(eocd + 10);
  const cdSize = scratchTail.readUInt32LE(eocd + 12);
  const cdOff = scratchTail.readUInt32LE(eocd + 16);
  if (cdOff + cdSize > fileSize) throw new Error('bad zip');

  let cdBuf, cdBase;
  if (cdOff >= tailOff && cdOff + cdSize <= tailOff + gotTail) {
    cdBuf = scratchTail;
    cdBase = cdOff - tailOff;
  } else {
    cdBuf = Buffer.allocUnsafe(cdSize);
    readAllFd(fd, cdBuf, cdSize, cdOff);
    cdBase = 0;
  }

  let docLoc = -1, docSize = 0, styLoc = -1, stySize = 0;
  let at = cdBase;
  for (let n = 0; n < count && at + 46 <= cdBuf.length && cdBuf.readUInt32LE(at) === 0x02014b50; n++) {
    const method = cdBuf.readUInt16LE(at + 10);
    const crc = cdBuf.readUInt32LE(at + 16);
    const size = cdBuf.readUInt32LE(at + 20);
    const full = cdBuf.readUInt32LE(at + 24);
    const nameLen = cdBuf.readUInt16LE(at + 28);
    const extra = cdBuf.readUInt16LE(at + 30);
    const comment = cdBuf.readUInt16LE(at + 32);
    const local = cdBuf.readUInt32LE(at + 42);
    if (nameLen === 17 && cdBuf[at + 51] === 0x64 && cdBuf.toString('latin1', at + 46, at + 63) === 'word/document.xml') {
      docLoc = local; docSize = size; docMethod = method; docFull = full;
    } else if (nameLen === 15 && cdBuf[at + 51] === 0x73 && cdBuf.toString('latin1', at + 46, at + 61) === 'word/styles.xml') {
      styLoc = local; stySize = size; stylesMethod = method; stylesFull = full;
      stylesKey = `${crc}:${size}:${full}`;
    }
    at += 46 + nameLen + extra + comment;
  }

  if (docLoc >= 0 && docLoc + 30 <= fileSize) {
    readAllFd(fd, scratchHdr, 30, docLoc);
    const start = docLoc + 30 + scratchHdr.readUInt16LE(26) + scratchHdr.readUInt16LE(28);
    if (start + docSize <= fileSize) {
      if (docSize > scratchComp.length && docSize <= 2 * 1024 * 1024) scratchComp = Buffer.allocUnsafe(docSize);
      const target = docSize <= scratchComp.length ? scratchComp.subarray(0, docSize) : Buffer.allocUnsafe(docSize);
      readAllFd(fd, target, docSize, start);
      docComp = target;
    }
  }
  if (styLoc >= 0 && styLoc + 30 <= fileSize) {
    readAllFd(fd, scratchHdr, 30, styLoc);
    const start = styLoc + 30 + scratchHdr.readUInt16LE(26) + scratchHdr.readUInt16LE(28);
    if (start + stySize <= fileSize) {
      stylesComp = Buffer.allocUnsafe(stySize);
      readAllFd(fd, stylesComp, stySize, start);
    }
  }
  return { docComp, docMethod, docFull, stylesComp, stylesMethod, stylesFull, stylesKey };
}

function getStyleMap(stylesComp, stylesMethod, stylesFull, stylesKey) {
  if (!stylesComp) return new Map();
  if (stylesKey) {
    const cached = styleCache.get(stylesKey);
    if (cached && cached.comp.equals(stylesComp)) return cached.map;
  }
  const bytes = stylesMethod === 8
    ? zlib.inflateRawSync(stylesComp, { chunkSize: Math.max(64, Math.min(stylesFull + 1, 1 << 30)) })
    : stylesComp;
  const map = parseStylesBytes(bytes);
  if (stylesKey) {
    if (styleCache.size >= STYLE_CACHE_MAX) styleCache.delete(styleCache.keys().next().value);
    styleCache.set(stylesKey, { comp: Buffer.from(stylesComp), map });
  }
  return map;
}

// ---------- single-pass streaming byte scanner ----------

function levelFromPPr(x, lo, hi, styleMap) {
  let level = 0, k = lo;
  while (k < hi) {
    const lt = findByte(x, LT, k, hi);
    if (lt < 0 || lt + 5 >= hi) break;
    if (x[lt + 1] === 0x77 && x[lt + 2] === 0x3a) {
      const b3 = x[lt + 3];
      if (b3 === 0x72 && x[lt + 4] === 0x50 && x[lt + 5] === 0x72 && !isWordByte(x[lt + 6])) {
        const gt = findByte(x, GT, lt + 6, hi);
        if (gt > 0 && x[gt - 1] === SLASH) { k = gt + 1; continue; }
        const rEnd = x.indexOf(B_RPR_END, lt + 6);
        if (rEnd >= 0 && rEnd < hi) { k = rEnd + 8; continue; }
      } else if (b3 === 0x70 && x[lt + 4] === 0x53 && x[lt + 5] === 0x74 && x[lt + 6] === 0x79 &&
                 x[lt + 7] === 0x6c && x[lt + 8] === 0x65 && !isWordByte(x[lt + 9])) {
        const gt = findByte(x, GT, lt + 9, hi);
        if (gt > 0) {
          const styleId = extractValInTag(x, lt + 9, gt);
          if (styleId) { const hit = styleMap.get(styleId); if (hit) return hit; }
          k = gt + 1; continue;
        }
      } else if (b3 === 0x6f && x[lt + 4] === 0x75 && x[lt + 5] === 0x74 && x[lt + 6] === 0x6c &&
                 x[lt + 7] === 0x69 && x[lt + 8] === 0x6e && x[lt + 9] === 0x65 && x[lt + 10] === 0x4c &&
                 x[lt + 11] === 0x76 && x[lt + 12] === 0x6c && !isWordByte(x[lt + 13])) {
        const gt = findByte(x, GT, lt + 13, hi);
        if (gt > 0) {
          const ol = extractValInTag(x, lt + 13, gt);
          if (ol != null) { const n = Number(ol); if (n <= 3) level = n + 1; }
          k = gt + 1; continue;
        }
      }
    }
    k = lt + 1;
  }
  return level;
}

function extractParaText(buf, lo, hi) {
  let out = '', i = lo;
  while (i < hi) {
    const k = findByte(buf, LT, i, hi);
    if (k < 0 || k + 4 >= hi) break;
    if (buf[k + 1] === 0x77 && buf[k + 2] === 0x3a) {
      const b3 = buf[k + 3];
      if (b3 === 0x74) {
        const b4 = buf[k + 4];
        if (b4 === GT || isSpaceByte(b4)) {
          const gt = findByte(buf, GT, k + 4, hi);
          if (gt < 0) break;
          if (buf[gt - 1] !== SLASH) {
            const end = buf.indexOf(B_WT_END, gt + 1);
            if (end >= 0 && end < hi) {
              if (end > gt + 1) {
                const s = buf.toString('utf8', gt + 1, end);
                out += s.indexOf('&') < 0 ? s : decode(s);
              }
              i = end + 6; continue;
            }
          }
          i = gt + 1; continue;
        }
        if (b4 === 0x61 && buf[k + 5] === 0x62 && !isWordByte(buf[k + 6])) {
          const gt = findByte(buf, GT, k + 6, hi);
          if (gt >= 0 && buf[gt - 1] === SLASH) { out += ' '; i = gt + 1; continue; }
        }
      } else if (b3 === 0x62 && buf[k + 4] === 0x72 && !isWordByte(buf[k + 5])) {
        const gt = findByte(buf, GT, k + 5, hi);
        if (gt >= 0 && buf[gt - 1] === SLASH) { out += ' '; i = gt + 1; continue; }
      } else if (b3 === 0x6e && buf[k + 4] === 0x6f && k + 16 < hi &&
                 buf[k + 5] === 0x42 && buf.toString('latin1', k + 3, k + 16) === 'noBreakHyphen' && !isWordByte(buf[k + 16])) {
        const gt = findByte(buf, GT, k + 16, hi);
        if (gt >= 0 && buf[gt - 1] === SLASH) { out += '‑'; i = gt + 1; continue; }
      }
    }
    i = k + 1;
  }
  return clean(out);
}

function findOpenTbl(buf, lo, hi) {
  let k = lo;
  while (k < hi) {
    const lt = findByte(buf, LT, k, hi);
    if (lt < 0 || lt + 6 >= hi) return -1;
    if (buf[lt + 1] === 0x77 && buf[lt + 2] === 0x3a && buf[lt + 3] === 0x74 &&
        buf[lt + 4] === 0x62 && buf[lt + 5] === 0x6c && !isWordByte(buf[lt + 6])) {
      const gt = findByte(buf, GT, lt + 6, hi);
      if (gt >= 0) return gt;
    }
    k = lt + 1;
  }
  return -1;
}

/** Strips any rare <w:tbl>...</w:tbl> nested inside a single kept paragraph slice (e.g. a textbox). */
function stripInlineTables(x, lo, hi) {
  const sub = x.subarray(lo, hi);
  if (sub.indexOf(B_TBL) < 0) return null;
  const parts = [];
  let depth = 0, from = 0, any = false;
  for (let k = sub.indexOf(B_TBL); k >= 0;) {
    const open = k >= 1 && sub[k - 1] === LT, close = k >= 2 && sub[k - 1] === SLASH && sub[k - 2] === LT;
    const gt = (open || close) && k + 5 < sub.length && !isWordByte(sub[k + 5]) ? sub.indexOf(GT, k + 5) : -1;
    if (gt < 0) { k = sub.indexOf(B_TBL, k + 1); continue; }
    any = true;
    if (open) { if (depth++ === 0) parts.push(sub.subarray(from, k - 1)); }
    else if (depth > 0 && --depth === 0) from = gt + 1;
    k = sub.indexOf(B_TBL, gt + 1);
  }
  if (!any) return null;
  if (!depth) parts.push(sub.subarray(from));
  return Buffer.concat(parts);
}

/** Stateful streaming byte scanner: skips tables and card body paragraphs in O(1) memory across chunk boundaries. */
function createStreamScanner(styleMap) {
  const cards = [];
  const heads = ['', '', ''];
  let open = null, under = '';
  let tblDepth = 0;
  let skippingPara = false;
  let carry = Buffer.alloc(0);

  function push(chunk, final = false) {
    const x = carry.length ? (chunk.length ? Buffer.concat([carry, chunk]) : carry) : chunk;
    const len = x.length;
    let i = 0;

    while (i < len) {
      if (skippingPara) {
        const end = x.indexOf(B_WP_END, i);
        if (end < 0) {
          carry = !final && len > 5 ? Buffer.from(x.subarray(len - 5)) : final ? Buffer.alloc(0) : Buffer.from(x);
          return;
        }
        skippingPara = false;
        i = end + 6;
        continue;
      }

      if (tblDepth > 0) {
        const t = x.indexOf(B_TBL, i);
        if (t < 0) {
          carry = !final && len > 7 ? Buffer.from(x.subarray(len - 7)) : final ? Buffer.alloc(0) : Buffer.from(x);
          return;
        }
        const isOpen = t >= 1 && x[t - 1] === LT;
        const isClose = t >= 2 && x[t - 1] === SLASH && x[t - 2] === LT;
        if (t + 5 >= len) { carry = final ? Buffer.alloc(0) : Buffer.from(x.subarray(Math.max(0, t - 2))); return; }
        if ((isOpen || isClose) && !isWordByte(x[t + 5])) {
          const tgt = x.indexOf(GT, t + 5);
          if (tgt < 0) { carry = final ? Buffer.alloc(0) : Buffer.from(x.subarray(Math.max(0, t - 2))); return; }
          if (isOpen) tblDepth++;
          else tblDepth--;
          i = tgt + 1;
        } else {
          i = t + 5;
        }
        continue;
      }

      let p;
      if (i + 4 < len && x[i] === LT && x[i + 1] === 0x77 && x[i + 2] === 0x3a && x[i + 3] === 0x70 && !isWordByte(x[i + 4])) {
        p = i;
      } else {
        p = x.indexOf(B_WP, i);
        if (p < 0) {
          const tblGt = findOpenTbl(x, i, len);
          if (tblGt >= 0) { tblDepth = 1; i = tblGt + 1; continue; }
          carry = final ? Buffer.alloc(0) : len - i > 16 ? Buffer.from(x.subarray(len - 16)) : Buffer.from(x.subarray(i));
          return;
        }
        if (p > i) {
          const tblGt = findOpenTbl(x, i, p);
          if (tblGt >= 0) { tblDepth = 1; i = tblGt + 1; continue; }
        }
      }

      if (p + 4 >= len) { carry = final ? Buffer.alloc(0) : Buffer.from(x.subarray(p)); return; }
      if (isWordByte(x[p + 4])) { i = p + 4; continue; }
      const gt = x.indexOf(GT, p + 4);
      if (gt < 0) { carry = final ? Buffer.alloc(0) : Buffer.from(x.subarray(p)); return; }
      if (x[gt - 1] === SLASH) { i = gt + 1; continue; }

      // Skip leading whitespace before checking <w:pPr
      let firstChild = gt + 1;
      while (firstChild < len && isSpaceByte(x[firstChild])) firstChild++;
      if (!final && firstChild + 7 >= len) { carry = Buffer.from(x.subarray(p)); return; }

      let level = 0, bodyStart = firstChild;
      if (firstChild + 6 < len && x[firstChild] === LT && x[firstChild + 1] === 0x77 && x[firstChild + 2] === 0x3a &&
          x[firstChild + 3] === 0x70 && x[firstChild + 4] === 0x50 && x[firstChild + 5] === 0x72 && !isWordByte(x[firstChild + 6])) {
        const pprGt = findByte(x, GT, firstChild + 6, len);
        if (pprGt < 0) { carry = final ? Buffer.alloc(0) : Buffer.from(x.subarray(p)); return; }
        if (x[pprGt - 1] !== SLASH) {
          const pprEnd = x.indexOf(B_PPR_END, pprGt + 1);
          if (pprEnd < 0) { carry = final ? Buffer.alloc(0) : Buffer.from(x.subarray(p)); return; }
          level = levelFromPPr(x, pprGt + 1, pprEnd, styleMap);
          bodyStart = pprEnd + 8;
        } else {
          bodyStart = pprGt + 1;
        }
      }

      // Raw filtering: skip body paragraphs in O(1) memory without UTF-8 decoding. An undertag is skipped even under
      // an open tag: the cite is the next line after it.
      if ((level === 0 && !open) || level === UNDERTAG) {
        const end = x.indexOf(B_WP_END, bodyStart);
        if (end < 0) {
          if (final) return;
          skippingPara = true;
          carry = len - bodyStart > 5 ? Buffer.from(x.subarray(len - 5)) : Buffer.from(x.subarray(bodyStart));
          return;
        }
        i = end + 6;
        continue;
      }

      const end = x.indexOf(B_WP_END, bodyStart);
      if (end < 0) { carry = final ? Buffer.alloc(0) : Buffer.from(x.subarray(p)); return; }

      const stripped = stripInlineTables(x, bodyStart, end);
      const text = stripped ? extractParaText(stripped, 0, stripped.length) : extractParaText(x, bodyStart, end);
      if (level >= 1 && level <= 3) {
        heads[level - 1] = text; heads.fill('', level);
        under = heads.filter(Boolean).join(SEP); open = null;
      } else if (level >= 4) {
        const card = [text.slice(0, TAG_MAX), '', under];
        cards.push(card); open = level === 5 ? null : card;
      } else if (open && text) {
        open[1] = text.slice(0, CITE_MAX); open = null;
      }
      i = end + 6;
    }
    carry = Buffer.alloc(0);
  }

  return { push, cards };
}

/** The cards in one .docx Buffer: [tag, cite, headings joined by SEP]. */
function parseDocx(buf) {
  const z = unzip(buf, ['word/document.xml', 'word/styles.xml'], ['word/document.xml', 'word/styles.xml']);
  if (!z['word/document.xml']) throw new Error('not a .docx');
  const styleMap = parseStylesBytes(z['word/styles.xml']);
  const scanner = createStreamScanner(styleMap);
  scanner.push(z['word/document.xml'], true);
  return scanner.cards;
}

/** Reads and parses one .docx from disk with partial ZIP reads and 64 KB streaming inflate for large docs. */
async function parseDocxFile(filePath, fileSize) {
  const fd = fs.openSync(filePath, 'r');
  let entries;
  try {
    const size = fileSize ?? fs.fstatSync(fd).size;
    entries = readZipEntriesFromFd(fd, size);
  } finally {
    fs.closeSync(fd);
  }
  if (!entries.docComp) throw new Error('not a .docx');
  const styleMap = getStyleMap(entries.stylesComp, entries.stylesMethod, entries.stylesFull, entries.stylesKey);
  const scanner = createStreamScanner(styleMap);

  if (entries.docMethod !== 8) {
    scanner.push(entries.docComp, true);
    return scanner.cards;
  }
  if (entries.docFull <= STREAM_INFLATE_THRESHOLD) {
    const docBytes = zlib.inflateRawSync(entries.docComp, { chunkSize: Math.max(64, entries.docFull + 1) });
    scanner.push(docBytes, true);
    return scanner.cards;
  }
  await new Promise((resolve, reject) => {
    const inf = zlib.createInflateRaw({ chunkSize: 64 * 1024 });
    inf.on('data', (chunk) => scanner.push(chunk, false));
    inf.on('end', () => { scanner.push(Buffer.alloc(0), true); resolve(); });
    inf.on('error', reject);
    inf.end(entries.docComp);
  });
  return scanner.cards;
}

if (!isMainThread && parentPort) {
  parentPort.on('message', async (batch) => {
    const out = new Array(batch.length);
    for (let i = 0; i < batch.length; i++) {
      const [id, p, size] = batch[i];
      try {
        out[i] = [id, await parseDocxFile(p, size), false];
      } catch {
        out[i] = [id, [], true];
      }
    }
    parentPort.postMessage(out);
  });
}

module.exports = { parseDocx, parseDocxFile, unzip };
