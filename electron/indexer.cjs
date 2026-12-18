// File search (Cmd-K): the folders the user allowed in Settings, and the .docx files inside them.
// Only these folders are read, and the page gets names and paths, never file contents.
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_DEPTH = 12;
const MAX_FILES = 20000; // per folder: a whole home folder stays bounded
const STALE_MS = 60000; // a list older than this is scanned again (in the background) when asked for
const WALK_CONCURRENCY = 8;
const STAT_CONCURRENCY = 32;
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
  return name.length > 5 && !name.startsWith('~$') && name.slice(-5).toLowerCase() === '.docx';
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workerCount = Math.min(limit, items.length);
  const workers = new Array(workerCount);
  for (let w = 0; w < workerCount; w++) {
    workers[w] = (async () => {
      while (next < items.length) {
        const idx = next++;
        results[idx] = await fn(items[idx], idx);
      }
    })();
  }
  await Promise.all(workers);
  return results;
}

/** Every .docx under `root`, skipping hidden folders, Word's ~$ lock files and app folders. */
async function scan(root) {
  const files = [];
  const queue = [{ dir: root, depth: 0 }];
  let cursor = 0;

  async function processDir(dir, depth) {
    if (depth > MAX_DEPTH || files.length >= MAX_FILES) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; } // no access: skip it
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const name = e.name;
      if (name.charCodeAt(0) === 46) continue; // skip hidden files & dirs fast
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP_DIRS.has(name)) {
          queue.push({ dir: path.join(dir, name), depth: depth + 1 });
        }
      } else if (e.isFile() && isDocxName(name)) {
        if (files.length >= MAX_FILES) return;
        files.push(path.join(dir, name));
      }
    }
  }

  // Process root first to seed subdirectories, then walk remaining dirs with bounded concurrency
  const first = queue[cursor++];
  await processDir(first.dir, first.depth);

  if (cursor < queue.length && files.length < MAX_FILES) {
    const workerCount = Math.min(WALK_CONCURRENCY, queue.length - cursor);
    const runners = [];
    for (let i = 0; i < workerCount; i++) {
      runners.push((async () => {
        while (cursor < queue.length && files.length < MAX_FILES) {
          const item = queue[cursor++];
          await processDir(item.dir, item.depth);
        }
      })());
    }
    await Promise.all(runners);
  }

  if (!files.length) return [];
  // modified times, for ranking newer files first among equal matches (bounded concurrency)
  return mapWithConcurrency(files, STAT_CONCURRENCY, async (p) => ({
    path: p,
    mtime: await fs.stat(p).then((s) => s.mtimeMs, () => 0),
  }));
}

/** True when `p` is `root` itself or inside it (path.relative, so /a/Docs2 is not inside /a/Docs). */
function inside(root, p) {
  const rel = path.relative(root, p);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function createIndex(storeFile) {
  let folders = null; // string[] once loaded
  let loadPromise = null;
  let cachedAllFiles = null; // memoized flat list of { path, root, mtime }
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
      c.error = ok ? null : 'missing';
      c.files = ok ? await scan(folder) : [];
      c.at = Date.now();
      c.scanning = null;
      cachedAllFiles = null;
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
      for (const raw of paths) {
        const p = path.resolve(raw);
        // a folder already covered by an allowed one adds nothing; one that covers allowed folders replaces them
        if (list.some((f) => inside(f, p))) continue;
        for (const f of list.filter((f) => inside(p, f))) { list.splice(list.indexOf(f), 1); cache.delete(f); }
        list.push(p);
      }
      cachedAllFiles = null;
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
        cachedAllFiles = list.flatMap((root) => (cache.get(root)?.files ?? []).map((f) => ({ path: f.path, root, mtime: f.mtime })));
      }
      return cachedAllFiles;
    },
    /** May the page open `p` by path? Only a .docx inside an allowed folder. */
    async allows(p) {
      return p.toLowerCase().endsWith('.docx') && (await load()).some((f) => inside(f, p));
    },
  };
}

module.exports = { createIndex, scan, inside };
