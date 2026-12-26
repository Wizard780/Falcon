// File search (Cmd-K): the folders the user allowed in Settings, and the .docx files inside them.
// Only these folders are read, and the page gets names and paths, never file contents.
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_DEPTH = 12;
const MAX_FILES = 20000; // per folder: a whole home folder stays bounded
const STALE_MS = 15000; // a list older than this is scanned again (in the background) when asked for
const WALK_CONCURRENCY = 16;
const STAT_CONCURRENCY = 32;
const READ_AHEAD = 1024; // folders read past a slow one while the walk waits for it
const SKIP_DIRS = new Set([
  'node_modules',
  'Library',
  'AppData',
  '$RECYCLE.BIN',
  'System Volume Information',
  '__pycache__',
  'Photos Library.photoslibrary',
  'Virtual Machines.localized',
  'Trash',
  'Windows',
  'Program Files',
  'Program Files (x86)',
  'ProgramData',
  'venv',
  'Pods',
]);

function isDocxName(name) {
  return (
    name.length > 5 &&
    !(name.charCodeAt(0) === 126 && name.charCodeAt(1) === 36) &&
    name.slice(-5).toLowerCase() === '.docx'
  );
}

const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** Every .docx under `root`, skipping hidden folders, Word's ~$ lock files and app folders. Over the cap,
 * the same tree always gives the same files: the first MAX_FILES breadth first, each folder's entries by name. */
async function scan(root) {
  const files = [];
  // Up to WALK_CONCURRENCY reads run at once, but folders are taken strictly in walk order, so which files make the
  // cap never depends on which read came back first (a different 20,000 each time rewrites the whole card index).
  const node = (dir, depth) => ({ dir, depth, started: false, inOrder: false, names: null, kids: null });
  const order = [node(root, 0)]; // folders in walk order, as far as it has got
  order[0].inOrder = true;
  const ahead = []; // every folder found so far: read ahead while the walk waits on a slow folder
  let next = 0; // next folder in `order` to take files from
  let head = 0; // `order` before this has been started
  let aheadHead = 0;
  let found = 0; // .docx files found by every read back, taken or not
  let early = 0; // folders read ahead that aren't in walk order yet
  let active = 0;

  await new Promise((resolve) => {
    const read = (f) => {
      f.started = true;
      if (!f.inOrder) early++;
      active++;
      fs.readdir(f.dir, { withFileTypes: true }).then((entries) => entries.sort(byName), () => [] /* no access: skip it */).then((entries) => {
        f.names = [];
        f.kids = [];
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          const name = e.name;
          if (name.charCodeAt(0) === 46) continue; // '.'
          if (e.isDirectory()) {
            if (f.depth < MAX_DEPTH && !SKIP_DIRS.has(name)) {
              const kid = node(path.join(f.dir, name), f.depth + 1);
              f.kids.push(kid);
              ahead.push(kid);
            }
          } else if (e.isFile() && isDocxName(name)) {
            f.names.push(name);
            found++;
          }
        }
        active--;
        pump();
      });
    };
    const pump = () => {
      while (next < order.length && order[next].names && files.length < MAX_FILES) {
        const f = order[next++];
        for (let i = 0; i < f.names.length && files.length < MAX_FILES; i++) files.push(path.join(f.dir, f.names[i]));
        for (let i = 0; i < f.kids.length; i++) {
          const kid = f.kids[i];
          kid.inOrder = true;
          if (kid.started) early--;
          order.push(kid);
        }
        f.names = f.kids = null;
      }
      while (active < WALK_CONCURRENCY && files.length < MAX_FILES) {
        while (head < order.length && order[head].started) head++;
        while (aheadHead < ahead.length && ahead[aheadHead].started) aheadHead++;
        if (head < order.length) read(order[head]); // what the walk needs next, first
        else if (found < MAX_FILES && early < READ_AHEAD && aheadHead < ahead.length) read(ahead[aheadHead]);
        else break;
      }
      if (active === 0) resolve();
    };
    pump();
  });

  if (!files.length) return [];
  // Bounded parallel stat for modified times and sizes (avoids opening 20k concurrent stat requests)
  const out = new Array(files.length);
  let idx = 0;
  const statWorker = async () => {
    while (idx < files.length) {
      const i = idx++;
      const p = files[i];
      out[i] = await fs.stat(p).then((s) => ({ path: p, mtime: s.mtimeMs, size: s.size }), () => ({ path: p, mtime: 0 }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, files.length) }, statWorker));
  return out;
}

/** True when `p` is `root` itself or inside it (path.relative, so /a/Docs2 is not inside /a/Docs). */
function inside(root, p) {
  const rel = path.relative(root, p);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function sameFileList(a, b) {
  if (a.length !== b.length) return false;
  let sameOrder = true;
  for (let i = 0; i < a.length; i++) {
    if (a[i].path !== b[i].path || a[i].mtime !== b[i].mtime || a[i].size !== b[i].size) { sameOrder = false; break; }
  }
  if (sameOrder) return true;
  const byPath = new Map();
  for (let i = 0; i < a.length; i++) byPath.set(a[i].path, a[i]);
  for (let i = 0; i < b.length; i++) {
    const prev = byPath.get(b[i].path);
    if (!prev || prev.mtime !== b[i].mtime || prev.size !== b[i].size) return false;
  }
  return true;
}

function createIndex(storeFile) {
  let folders = null; // string[] once loaded
  let loadPromise = null;
  let cachedAllFiles = null; // memoized flat list of { path, root, mtime, size? }
  let version = 1; // bumped only when the indexed file list actually changes
  const cache = new Map(); // folder -> { files, at, scanning: Promise | null, error }

  async function load() {
    if (folders) return folders;
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try { folders = JSON.parse(await fs.readFile(storeFile, 'utf8')).filter((p) => typeof p === 'string'); }
      catch { folders = []; }
      return folders;
    })().finally(() => {
      loadPromise = null;
    });
    return loadPromise;
  }
  const store = () => fs.writeFile(storeFile, JSON.stringify(folders)).catch(() => {});

  function rescan(folder) {
    const c = cache.get(folder) ?? { files: [], at: 0, scanning: null, error: null };
    cache.set(folder, c);
    if (c.scanning) return c.scanning;
    c.scanning = (async () => {
      const ok = await fs.stat(folder).then((s) => s.isDirectory(), () => false);
      const nextError = ok ? null : 'missing';
      const nextFiles = ok ? await scan(folder) : [];
      const changed = c.at === 0 || c.error !== nextError || !sameFileList(c.files, nextFiles);
      c.error = nextError;
      if (changed) c.files = nextFiles;
      c.at = Date.now();
      c.scanning = null;
      if (changed && cache.get(folder) === c) {
        cachedAllFiles = null;
        version++;
      }
    })();
    return c.scanning;
  }

  return {
    /** The allowed folders, each with how many files it holds (null while its first scan runs). */
    async folders() {
      const list = await load();
      for (const f of list) if (!cache.get(f)?.at) void rescan(f); // after a restart: start the first scan, so the count arrives
      return list.map((p) => {
        const c = cache.get(p);
        return { path: p, count: c && c.at ? c.files.length : null, missing: c?.error === 'missing' };
      });
    },
    async add(paths) {
      const list = await load();
      let changed = false;
      for (const raw of paths) {
        const p = path.resolve(raw);
        // a folder already covered by an allowed one adds nothing; one that covers allowed folders replaces them
        if (list.some((f) => inside(f, p))) continue;
        for (const f of list.filter((f) => inside(p, f))) { list.splice(list.indexOf(f), 1); cache.delete(f); }
        list.push(p);
        changed = true;
      }
      if (changed) {
        cachedAllFiles = null;
        version++;
      }
      await store();
      await Promise.all(list.map((f) => (cache.get(f)?.at ? null : rescan(f))));
    },
    async remove(p) {
      const list = await load();
      const i = list.indexOf(p);
      if (i >= 0) {
        list.splice(i, 1);
        cache.delete(p);
        cachedAllFiles = null;
        version++;
        await store();
      }
    },
    /** Every indexed file. Answers from the last scan right away (a folder never scanned is waited for
     * once), and scans stale folders again in the background so the next ask is current. */
    async files() {
      const list = await load();
      const now = Date.now();
      let waited = false;
      await Promise.all(list.map((f) => {
        const c = cache.get(f);
        if (!c || !c.at) { waited = true; return rescan(f); }
        if (now - c.at > STALE_MS) void rescan(f);
        return null;
      }));
      if (waited || !cachedAllFiles) {
        cachedAllFiles = list.flatMap((root) =>
          (cache.get(root)?.files ?? []).map((f) => (f.size == null ? { path: f.path, root, mtime: f.mtime } : { path: f.path, root, mtime: f.mtime, size: f.size }))
        );
      }
      return cachedAllFiles;
    },
    /** Versioned snapshot: returns `{ version, files: null }` when nothing changed since `sinceVersion`,
     * avoiding structured-cloning thousands of entries across Electron IPC on every Cmd-K open. */
    async filesSince(sinceVersion) {
      const files = await this.files();
      if (typeof sinceVersion === 'number' && sinceVersion === version) return { version, files: null };
      return { version, files };
    },
    /** May the page open `p` by path? Only a .docx inside an allowed folder. */
    async allows(p) {
      return p.toLowerCase().endsWith('.docx') && (await load()).some((f) => inside(f, p));
    },
  };
}

module.exports = { createIndex, scan, inside };
