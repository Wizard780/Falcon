// Search cards: every card (tag, cite, and the pocket/hat/block it sits under) in the .docx files of the
// folders allowed in Settings. Only changed files are read again, and the index is kept on disk, so a
// restart doesn't read everything. The page gets tags, cites and headings back, never whole files.
// It's only in memory while Search cards is in use: a big backfile's index is a few hundred MB, so it's read from
// disk on the first search (one read: see card-search.cjs) and let go again after a few minutes without one.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const CS = require('./card-search.cjs');

const VERSION = 1; // of an older Falcon's card-index.json
const STALE_MS = 15000; // asked again after this long: look for changed files (in the background)
const IDLE_MS = 5 * 60_000; // unused this long: let the index go (it's all on disk)
const SEP = '\u0001';
// kept short: a big backfile has hundreds of thousands of cards, and all of them stay in memory
const TAG_MAX = 250, CITE_MAX = 160;

// ---------- reading a .docx ----------

/** The named entries of a zip, inflated. Only what a .docx needs: stored or deflated, no zip64. */
function unzip(buf, want) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const out = {};
  for (let n = 0; n < count && buf.readUInt32LE(at) === 0x02014b50; n++) {
    const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    if (want.includes(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + size);
      out[name] = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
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

/** The body without its tables: Falcon's outline (and so its card count) only has the paragraphs outside them. */
function outsideTables(xml) {
  let out = '', depth = 0, from = 0;
  for (const m of xml.matchAll(/<(\/?)w:tbl\b[^>]*>/g)) {
    if (!m[1]) { if (depth++ === 0) { out += xml.slice(from, m.index); } }
    else if (depth > 0 && --depth === 0) from = m.index + m[0].length;
  }
  return depth ? out : out + xml.slice(from);
}

/** The cards in one .docx: [tag, cite, headings joined by SEP]. A tag or analytic starts a card; a tag's cite
 *  is the first paragraph with text under it (an analytic has none). */
function parseDocx(buf) {
  const z = unzip(buf, ['word/document.xml', 'word/styles.xml']);
  if (!z['word/document.xml']) throw new Error('not a .docx');
  const styles = readStyles(z['word/styles.xml']);
  const cards = [];
  const heads = ['', '', ''];
  let open = null; // the tag still waiting for its cite
  let under = ''; // the headings, joined once per change so the cards under them share the string
  for (const m of outsideTables(z['word/document.xml']).matchAll(/<w:p\b[^>]*?(?:\/>|>([\s\S]*?)<\/w:p>)/g)) {
    const body = m[1] ?? '';
    const ppr = /<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/.exec(body)?.[1] ?? '';
    const level = levelOf(styles, valOf(ppr, 'pStyle'), valOf(ppr, 'outlineLvl'));
    let text = '';
    for (const r of body.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br|noBreakHyphen)\b[^>]*\/>/g)) text += r[1] != null ? decode(r[1]) : r[2] === 'noBreakHyphen' ? '\u2011' : ' ';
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
const nameOf = (p) => path.basename(p).replace(/\.docx$/i, '').toLowerCase();

/** `listFiles` gives every .docx in the allowed folders ([{ path, mtime }]); `storeFile` keeps the index (the
 *  card-index.json beside it is an older Falcon's, read once and replaced). `onRelease` runs once it's let go: a quiet
 *  process may not collect the garbage for a long while on its own. */
function createCardIndex(storeFile, listFiles, { idleMs = IDLE_MS, onRelease } = {}) {
  // path -> { mtime, size, bad, cards } for a file read since the index was built, or { mtime, size, bad, ix, at }
  // for one whose cards are file `at` of index `ix`
  let files = new Map();
  let ix = null; // the search index of `files`, or null when it has to be built again
  let built = null; // the last index built, whose files `files` can point into
  let hidden = [], hiddenFiles = null; // files and folders kept out of the search, as forward-slash paths; by file of ix
  let loaded = null, scanning = null, scannedAt = 0;
  let progress = { done: 0, total: 0 };
  let idle = null;

  // a scan saves whatever it changed, so letting go loses nothing: the next search reads it back
  function release() {
    if (scanning) return rest();
    files = new Map(); ix = built = null; hiddenFiles = null; loaded = null;
    onRelease?.();
  }
  function rest() {
    clearTimeout(idle);
    idle = setTimeout(release, idleMs);
    idle.unref?.();
  }

  const legacy = storeFile.replace(/\.bin$/, '.json');
  const load = () => (loaded ??= (async () => {
    const got = await CS.load(storeFile);
    if (got) {
      ix = built = got;
      files = new Map(got.files.map((f, at) => [f.path, { mtime: f.mtime, size: f.size, bad: f.bad, ix: got, at }]));
      return;
    }
    // an older Falcon's index: read it once, and the first save replaces it
    if (legacy === storeFile) return;
    const saved = JSON.parse(await fsp.readFile(legacy, 'utf8'));
    if (saved.version !== VERSION) return;
    files = new Map(saved.files.map(([p, mtime, size, bad, cards]) => [p, { mtime, size, bad, cards }]));
    await save();
    await fsp.rm(legacy, { force: true });
  })().catch(() => {}));

  /** The search index, built again first when files changed since. */
  function index() {
    if (ix) return ix;
    const list = [];
    // start over (every card read out of the old index) once it's carrying a lot of words no card has any more
    const old = built && !built.stale ? built : null;
    for (const [p, f] of files) {
      const base = { path: p, mtime: f.mtime, size: f.size, bad: f.bad, name: nameOf(p) };
      if (f.cards) list.push({ ...base, cards: f.cards });
      else if (f.ix === old) list.push({ ...base, keep: f.at });
      else list.push({ ...base, cards: CS.cardsOf(f.ix, f.at) });
    }
    ix = built = CS.build(list, old);
    // the cards are in the index now: point at them there instead of keeping a second copy
    ix.files.forEach((f, at) => { const e = files.get(f.path); if (e) { delete e.cards; e.ix = ix; e.at = at; } });
    hiddenFiles = null;
    return ix;
  }

  async function save() {
    await CS.save(index(), storeFile);
  }

  async function doScan() {
    await load();
    const list = await listFiles();
    progress = { done: 0, total: list.length };
    const next = new Map();
    const first = !files.size;
    let changed = list.length !== files.size;
    for (const { path: p } of list) {
      try {
        const st = await fsp.stat(p);
        const old = files.get(p);
        if (old && old.mtime === st.mtimeMs && old.size === st.size) next.set(p, old);
        else {
          changed = true;
          let cards = [], bad = false;
          // a sync read is much faster than an async one for big files; yield after each so other requests get through
          try { cards = parseDocx(fs.readFileSync(p)); } catch { bad = true; }
          next.set(p, { mtime: st.mtimeMs, size: st.size, bad, cards });
          await new Promise((r) => setImmediate(r));
        }
      } catch { changed = true; /* gone since the folder was listed */ }
      progress.done++;
      // the first time through, search what's read so far instead of nothing
      if (first && progress.done % 100 === 0) { files = new Map(next); ix = null; }
    }
    if (changed || first) { files = next; ix = null; }
    scannedAt = Date.now();
    // build it now, not when Search cards next asks
    if (changed) await save().catch(() => {});
  }

  function scan() {
    clearTimeout(idle);
    return (scanning ??= doScan().finally(() => { scanning = null; rest(); }));
  }

  function status() {
    let cards = 0;
    for (const f of files.values()) cards += f.cards ? f.cards.length : f.ix.fileFirst[f.at + 1] - f.ix.fileFirst[f.at];
    return { files: files.size, cards, scanning: !!scanning, done: progress.done, total: progress.total };
  }

  return {
    scan,
    /** Matching cards, from what's indexed now. A stale index is brought up to date in the background. */
    async search(query, limit = 60, hide = []) {
      clearTimeout(idle);
      await load();
      const dirs = hide.map(flat);
      if (dirs.join('\n') !== hidden.join('\n')) { hidden = dirs; hiddenFiles = null; }
      if (!scanning && Date.now() - scannedAt > STALE_MS) void scan();
      const at = index();
      if (!hiddenFiles) {
        hiddenFiles = hidden.length ? new Uint8Array(at.files.length) : null;
        if (hiddenFiles) at.files.forEach((f, i) => { const p = flat(f.path); if (hidden.some((d) => p === d || p.startsWith(`${d}/`))) hiddenFiles[i] = 1; });
      }
      const hits = CS.query(at, query, limit, hiddenFiles).map(({ c, copies }) => {
        const f = at.fileOf[c], [tag, cite, heads] = CS.card(at, c), p = at.files[f].path;
        return { path: p, ordinal: c - at.fileFirst[f], file: path.basename(p).replace(/\.docx$/i, ''), tag, cite, headings: heads ? heads.split(SEP) : [], copies };
      });
      rest();
      return { hits, status: status() };
    },
    status,
  };
}

module.exports = { createCardIndex, parseDocx, unzip };
