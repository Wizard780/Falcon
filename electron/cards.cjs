// Search cards: every card (tag, cite, and the pocket/hat/block it sits under) in the .docx files of the
// folders allowed in Settings. Only changed files are read again, and the index is kept on disk, so a
// restart doesn't read everything. The page gets tags, cites and headings back, never whole files.
// A big backfile's index is a few hundred MB, so it's searched where it lies on disk (see card-search.cjs): this
// process holds an open file and a few MB, and the operating system's file cache holds the rest.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const CS = require('./card-search.cjs');

const VERSION = 1; // of an older Falcon's card-index.json
const STALE_MS = 15000; // asked again after this long: look for changed files (in the background)
const IDLE_MS = 5 * 60_000; // unused this long: let the index go (it's all on disk)
const QUIET_MS = 1000; // no search for this long (typing stopped): let go of what searching keeps between searches
const COOL_MS = 30_000; // and this long (done searching): let go of the word list and columns kept for the next search too
const SEP = '\u0001';
// kept short: a big backfile has hundreds of thousands of cards
const TAG_MAX = 250, CITE_MAX = 160;

// ---------- reading a .docx ----------

/** The named entries of a zip, inflated, as text (or as bytes, for the names in `raw`). Only what a .docx needs:
 *  stored or deflated, no zip64. */
function unzip(buf, want, raw = []) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count && buf.readUInt32LE(at) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), full = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    if (want.includes(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      // inflated in one piece of the size the zip says (its default 16 KB pieces, then a copy of them all, left a
      // 40 MB document.xml costing several times that while it was read)
      const bytes = method === 8 ? zlib.inflateRawSync(buf.subarray(start, start + size), { chunkSize: Math.max(64, Math.min(full + 1, 1 << 30)) }) : buf.subarray(start, start + size);
      out[name] = raw.includes(name) ? bytes : bytes.toString('utf8');
    }
    at += 46 + nameLen + extra + comment;
  }
  return out;
}

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e] ?? m);
const attr = (tag, name) => { const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag); return m ? decode(m[1]) : null; };
const valOf = (xml, el) => { const m = new RegExp(`<w:${el}\\b[^>]*>`).exec(xml); return m ? attr(m[0], 'w:val') : null; };

// Which outline level a paragraph style is: the same rules as src/docx/import.ts (paraStyleOf), so the
// nth card here is the nth tag or analytic Falcon shows when it opens the file.
const LEVEL_BY_ID = { heading1: 1, heading2: 2, heading3: 3, heading4: 4, analytic: 4 };
function levelByName(n) {
  if (/^analytic/.test(n)) return 4;
  if (/^undertag/.test(n)) return 0;
  const m = /^heading ?([1-4])$/.exec(n);
  if (m) return Number(m[1]);
  return { pocket: 1, hat: 2, block: 3, tag: 4 }[n] ?? null;
}
function readStyles(xml) {
  const styles = new Map();
  for (const m of (xml ?? '').matchAll(/<w:style\b([^>]*)>([\s\S]*?)<\/w:style>/g)) {
    const id = attr(m[1], 'w:styleId');
    if (!id) continue;
    const ol = valOf(m[2], 'outlineLvl');
    styles.set(id, {
      name: (valOf(m[2], 'name') ?? id).toLowerCase(),
      alias: (valOf(m[2], 'aliases') ?? '').split(',')[0].trim().toLowerCase(),
      basedOn: valOf(m[2], 'basedOn'),
      outline: ol == null ? null : Number(ol),
    });
  }
  return styles;
}
function levelOf(styles, id, ol) {
  const seen = new Set();
  for (let s; id && !seen.has(id) && (s = styles.get(id)); id = s.basedOn) {
    seen.add(id);
    const hit = LEVEL_BY_ID[id.toLowerCase()] ?? levelByName(s.name) ?? levelByName(s.alias);
    if (hit != null) return hit;
    if (s.outline != null && s.outline <= 3) return s.outline + 1;
  }
  return ol != null && Number(ol) <= 3 ? Number(ol) + 1 : 0;
}

const clean = (s) => s.replace(/\s+/g, ' ').trim();

// A big backfile's document.xml is tens of MB: as one string (two bytes a character once any isn't Latin-1) and a copy
// without its tables, a few hundred MB while it's read. So it's read as bytes, and only each paragraph made a string.
// Everything looked for is ASCII, which never shows up inside a UTF-8 character, so finding it in the bytes finds
// what the same pattern finds in the text.
const isWordByte = (b) => (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 95;
const LT = 0x3c, GT = 0x3e, SLASH = 0x2f;

/** The body without its tables (what /<(\/?)w:tbl\b[^>]*>/g with a depth count leaves): Falcon's outline (and so its
 *  card count) only has the paragraphs outside them. */
function outsideTables(x) {
  const parts = [];
  let depth = 0, from = 0, any = false;
  for (let k = x.indexOf('w:tbl'); k >= 0;) {
    const open = k >= 1 && x[k - 1] === LT, close = k >= 2 && x[k - 1] === SLASH && x[k - 2] === LT;
    const gt = (open || close) && k + 5 < x.length && !isWordByte(x[k + 5]) ? x.indexOf(GT, k + 5) : -1;
    if (gt < 0) { k = x.indexOf('w:tbl', k + 1); continue; }
    any = true;
    if (open) { if (depth++ === 0) parts.push(x.subarray(from, k - 1)); } else if (depth > 0 && --depth === 0) from = gt + 1;
    k = x.indexOf('w:tbl', gt + 1);
  }
  if (!any) return x;
  if (!depth) parts.push(x.subarray(from));
  return Buffer.concat(parts);
}

/** Each paragraph's inside as text (what /<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/g finds), in order: '' when empty. */
function* paragraphs(x) {
  for (let i = x.indexOf('<w:p'); i >= 0; i = x.indexOf('<w:p', i)) {
    if (i + 4 >= x.length) return;
    if (isWordByte(x[i + 4])) { i += 4; continue; } // <w:pPr, <w:proofErr, ...
    const gt = x.indexOf(GT, i + 4);
    if (gt < 0) return;
    if (x[gt - 1] === SLASH) { yield ''; i = gt + 1; continue; }
    const end = x.indexOf('</w:p>', gt + 1);
    if (end < 0) { i += 1; continue; }
    yield x.toString('utf8', gt + 1, end);
    i = end + 6;
  }
}

/** The cards in one .docx: [tag, cite, headings joined by SEP]. A tag or analytic starts a card; a tag's cite
 *  is the first paragraph with text under it (an analytic has none). */
function parseDocx(buf) {
  const z = unzip(buf, ['word/document.xml', 'word/styles.xml'], ['word/document.xml']);
  if (!z['word/document.xml']) throw new Error('not a .docx');
  const styles = readStyles(z['word/styles.xml']);
  const cards = [];
  const heads = ['', '', ''];
  let open = null; // the tag still waiting for its cite
  let under = ''; // the headings, joined once per change so the cards under them share the string
  for (const body of paragraphs(outsideTables(z['word/document.xml']))) {
    const ppr = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/.exec(body)?.[1] ?? '';
    const level = levelOf(styles, valOf(ppr, 'pStyle'), valOf(ppr, 'outlineLvl'));
    let text = '';
    for (const r of body.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|noBreakHyphen)\b[^>]*\/>/g)) text += r[1] != null ? decode(r[1]) : r[2] === 'noBreakHyphen' ? '‑' : ' ';
    text = clean(text);
    if (level >= 1 && level <= 3) { heads[level - 1] = text; heads.fill('', level); under = heads.filter(Boolean).join(SEP); open = null; continue; }
    if (level === 4) {
      const analytic = /analytic/.test(styles.get(valOf(ppr, 'pStyle'))?.name ?? '');
      const card = [text.slice(0, TAG_MAX), '', under];
      cards.push(card);
      open = analytic ? null : card;
      continue;
    }
    if (open && text) { open[1] = text.slice(0, CITE_MAX); open = null; }
  }
  return cards;
}

// ---------- the index ----------

const flat = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** `listFiles` gives every .docx in the allowed folders ([{ path, mtime }]); `storeFile` keeps the index (the
 *  card-index.json beside it, and a FALCONCARDS4 file in its place, are an older Falcon's, read once and replaced).
 *  The index is searched where it lies on disk (see card-search.cjs), so only an open file is kept here. `onQuiet`
 *  runs a moment after the last search, once what searching kept is let go, and `onRelease` once the index is: a quiet
 *  process may not collect the garbage for a long while on its own. */
function createCardIndex(storeFile, listFiles, { idleMs = IDLE_MS, onRelease, onQuiet, firstCommit = 5000 } = {}) {
  let ix = null; // the index file, open
  let hidden = [], hiddenFiles = null; // files and folders kept out of the search, as forward-slash paths; by file of ix
  let opened = null, scanning = null, scannedAt = 0;
  let progress = { done: 0, total: 0 };
  let idle = null, quiet = null, cool = null;
  let shown = { ix: null, cards: new Map() }; // hits lately shown, by card (see search)

  // a scan writes whatever it changed, so letting go loses nothing: the next search opens it again
  function release() {
    if (scanning) return rest();
    clearTimeout(quiet); clearTimeout(cool);
    shown = { ix: null, cards: new Map() };
    CS.close(ix); ix = null; hiddenFiles = null; opened = null;
    onRelease?.();
  }
  function rest() {
    clearTimeout(idle);
    idle = setTimeout(release, idleMs);
    idle.unref?.();
    clearTimeout(quiet);
    quiet = setTimeout(() => { CS.rest(ix); onQuiet?.(); }, QUIET_MS);
    quiet.unref?.();
    clearTimeout(cool);
    cool = setTimeout(() => { CS.rest(ix, true); shown = { ix: null, cards: new Map() }; onQuiet?.(); }, COOL_MS);
    cool.unref?.();
  }

  /** Puts a finished build in place of the index (closing the old one first: Windows won't rename over an open file). */
  async function commit(b) {
    const tmp = await b.finish();
    CS.close(ix);
    ix = null; hiddenFiles = null;
    // whether or not the rename goes through (something may hold the file on Windows), open what's there now
    try { fs.renameSync(tmp, storeFile); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } finally { ix = CS.open(storeFile); }
  }

  const legacy = storeFile.replace(/\.bin$/, '.json');
  const open = () => (opened ??= (async () => {
    await CS.clearTemps(storeFile);
    ix = CS.open(storeFile);
    if (ix) return;
    // an older Falcon's index: made into this kind once
    if (await CS.convert4(storeFile)) { ix = CS.open(storeFile); return; }
    if (legacy === storeFile) return;
    const saved = JSON.parse(await fsp.readFile(legacy, 'utf8'));
    if (saved.version !== VERSION) return;
    const b = CS.builder(storeFile, null);
    try { for (const [p, mtime, size, bad, cards] of saved.files) b.add({ path: p, mtime, size, bad }, cards); } catch (e) { b.abort(); throw e; }
    await commit(b);
    await fsp.rm(legacy, { force: true });
  })().catch(() => {}));

  async function doScan() {
    progress = { done: 0, total: 0 }; // The previous scan's total doesn't apply while listing folders.
    await open();
    const list = await listFiles();
    progress.total = list.length;
    const known = ix ? CS.fileList(ix) : [];
    const at = new Map(known.map((f, i) => [f.path, i]));
    const first = !known.length;
    // a stale index (many words no card has any more) starts over: every card read out of it again
    const from = ix, base = ix && !ix.stale ? ix : null;
    let b = null, kept = [], since = 0;
    const put = (e) => {
      if (e.keep == null) b.add(e.f, e.cards);
      else if (base) b.keep(e.f, e.keep);
      else b.add(e.f, CS.cardsOf(from, e.keep, true));
    };
    // files already looked at, into a builder started late: searches still get in every so often
    const replay = async (list) => { for (let k = 0; k < list.length; k++) { put(list[k]); if ((k & 255) === 255) await new Promise((r) => setImmediate(r)); } };
    try {
      for (const { path: p } of list) {
        let st = null;
        try { st = await fsp.stat(p); } catch { /* gone since the folder was listed */ }
        // (anything else failing, the build itself say, ends the scan: the old index stays as it was)
        if (st) {
          const i = at.get(p), old = known[i];
          if (old && old.mtime === st.mtimeMs && old.size === st.size) {
            const e = { f: old, keep: i };
            if (b) put(e); else kept.push(e);
          } else {
            let cards = [], bad = false;
            // a sync read is much faster than an async one for big files; yield after each so other requests get through
            try { cards = parseDocx(fs.readFileSync(p)); } catch { bad = true; }
            if (!b) { b = CS.builder(storeFile, base); await replay(kept); kept = null; }
            put({ f: { path: p, mtime: st.mtimeMs, size: st.size, bad }, cards });
            since += cards.length;
            await new Promise((r) => setImmediate(r));
          }
        }
        progress.done++;
        // the first time through, search what's read so far instead of nothing: every 100 files (or `firstCommit`
        // cards), but each time at least twice as many cards, so it's never much more work than building it once
        if (first && b && since && since >= (ix ? ix.N : 0) && (since >= firstCommit || progress.done % 100 === 0)) {
          await commit(b);
          b = CS.builder(storeFile, ix);
          // everything read so far, now out of the index just written
          const done = CS.fileList(ix);
          for (let k = 0; k < done.length; k++) { b.keep(done[k], k); if ((k & 255) === 255) await new Promise((r) => setImmediate(r)); }
          since = 0;
        }
      }
      // files that are gone are a change too
      if (!b && kept.length !== known.length) { b = CS.builder(storeFile, base); await replay(kept); }
      if (b) { await commit(b); b = null; }
    } finally {
      b?.abort();
    }
    scannedAt = Date.now();
  }

  function scan() {
    clearTimeout(idle);
    return (scanning ??= doScan().finally(() => { scanning = null; rest(); }));
  }

  function status() {
    return { files: ix ? ix.F : 0, cards: ix ? ix.N : 0, scanning: !!scanning, done: progress.done, total: progress.total };
  }

  return {
    scan,
    /** Matching cards, from what's indexed now. A stale index is brought up to date in the background. */
    async search(query, limit = 60, hide = []) {
      clearTimeout(idle);
      await open();
      const dirs = hide.map(flat);
      if (dirs.join('\n') !== hidden.join('\n')) { hidden = dirs; hiddenFiles = null; }
      if (!scanning && Date.now() - scannedAt > STALE_MS) scan().catch(() => {});
      let hits = [];
      if (ix) {
        if (!hiddenFiles && hidden.length) hiddenFiles = Uint8Array.from(CS.fileList(ix), (f) => { const p = flat(f.path); return hidden.some((d) => p === d || p.startsWith(`${d}/`)) ? 1 : 0; });
        // a card's text and file, read from the index once while typing keeps finding it (most hits stay hits from one
        // letter to the next); kept for this index only, and only a few hundred
        if (shown.ix !== ix) shown = { ix, cards: new Map() };
        hits = CS.query(ix, query, limit, hidden.length ? hiddenFiles : null).map(({ c, copies }) => {
          let h = shown.cards.get(c);
          if (!h) {
            const f = CS.fileOf(ix, c), [tag, cite, heads] = CS.card(ix, c), p = CS.filePath(ix, f);
            h = { path: p, ordinal: c - ix.fileFirst[f], file: path.basename(p).replace(/\.docx$/i, ''), tag, cite, headings: heads ? heads.split(SEP) : [] };
            if (shown.cards.size >= 512) shown.cards.delete(shown.cards.keys().next().value);
          } else shown.cards.delete(c);
          shown.cards.set(c, h);
          return { ...h, headings: [...h.headings], copies };
        });
      }
      rest();
      return { hits, status: status() };
    },
    status,
  };
}

module.exports = { createCardIndex, parseDocx, unzip };
