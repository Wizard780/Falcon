// File search folder walk (electron/indexer.cjs scan): over the 20,000-file cap the same tree must give the
// same files every time, or each rescan swaps files in and out and the card index rewrites itself whole.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { scan, createIndex } = req('../electron/indexer.cjs') as {
  scan: (root: string) => Promise<{ path: string; mtime: number; size?: number }[]>;
  createIndex: (store: string) => { add: (p: string[]) => Promise<void>; files: () => Promise<{ path: string; root: string }[]> };
};
const nodeFsp = req('node:fs/promises') as { readdir: typeof readdir };
const realReaddir = nodeFsp.readdir;

const MAX_FILES = 20000, MAX_DEPTH = 12;
const SKIP = new Set(['node_modules', 'Library', 'AppData', '$RECYCLE.BIN', 'System Volume Information', '__pycache__', 'Photos Library.photoslibrary', 'Virtual Machines.localized', 'Trash', 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', 'venv', 'Pods']);
const isDocx = (n: string) => n.length > 5 && !n.startsWith('~$') && n.slice(-5).toLowerCase() === '.docx';

/** The spec, one folder at a time: breadth first, each folder's entries by name, stop at the cap. */
async function reference(root: string) {
  const files: string[] = [];
  const queue: [string, number][] = [[root, 0]];
  for (let k = 0; k < queue.length && files.length < MAX_FILES; k++) {
    const [dir, depth] = queue[k];
    let entries;
    try { entries = (await realReaddir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) { if (depth < MAX_DEPTH && !SKIP.has(e.name)) queue.push([join(dir, e.name), depth + 1]); }
      else if (e.isFile() && isDocx(e.name) && files.length < MAX_FILES) files.push(join(dir, e.name));
    }
  }
  return files;
}

/** The walk before this fix (entries taken as reads came back), paths only: under the cap its set is the answer. */
async function oldScan(root: string) {
  const files: string[] = [];
  const queue: [string, number][] = [[root, 0]];
  let head = 0, active = 0;
  await new Promise<void>((resolve) => {
    const pump = () => {
      while (active < 16 && head < queue.length && files.length < MAX_FILES) {
        const [dir, depth] = queue[head++];
        active++;
        nodeFsp.readdir(dir, { withFileTypes: true }).then((entries) => {
          for (const e of entries) {
            if (e.name.startsWith('.')) continue;
            if (e.isDirectory()) { if (depth < MAX_DEPTH && !SKIP.has(e.name)) queue.push([join(dir, e.name), depth + 1]); }
            else if (e.isFile() && isDocx(e.name) && files.length < MAX_FILES) files.push(join(dir, e.name));
          }
        }, () => {}).finally(() => {
          active--;
          if (active === 0 && (head >= queue.length || files.length >= MAX_FILES)) resolve();
          else pump();
        });
      }
      if (active === 0) resolve();
    };
    pump();
  });
  return files;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32);
}

/** Reads come back in a random order, as on a busy disk; counts every read. */
let reads = 0;
let readLog: string[] = [];
function shuffleReads(seed: number, slow: (dir: string) => number = () => 0) {
  const r = rng(seed);
  reads = 0;
  readLog = [];
  nodeFsp.readdir = ((...a: Parameters<typeof readdir>) => {
    reads++;
    readLog.push(`start ${a[0]}`);
    const p = realReaddir(...a);
    const ms = Math.floor(r() * 4) + slow(String(a[0]));
    const back = () => readLog.push(`back ${a[0]}`);
    return p.then((v) => new Promise((res) => setTimeout(() => { back(); res(v); }, ms)), (e) => new Promise((_, rej) => setTimeout(() => { back(); rej(e); }, ms)));
  }) as typeof readdir;
}
afterEach(() => { nodeFsp.readdir = realReaddir; });

const paths = async (root: string) => (await scan(root)).map((f) => f.path);

describe('folder walk', () => {
  let dir = '';
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'falcon-scan-')); });
  afterAll(async () => {
    await chmod(join(dir, 'locked-root', 'locked'), 0o755).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  it('under the cap finds the same files as before, in breadth-first name order, on random trees', async () => {
    const names = ['A.docx', 'b.DOCX', '~$lock.docx', '.hidden.docx', 'notes.txt', 'x.docx.bak', 'Zed.docx', 'é.docx', '1.docx'];
    const dirs = ['Aff', 'neg', 'node_modules', '.git', 'Library', 'Round 1', 'z', 'Ü'];
    for (let seed = 1; seed <= 30; seed++) {
      const r = rng(seed);
      const root = join(dir, `t${seed}`);
      const make = async (at: string, depth: number) => {
        await mkdir(at, { recursive: true });
        for (const n of names) if (r() < 0.5) await writeFile(join(at, n), '');
        if (depth < 3) for (const d of dirs) if (r() < 0.35) await make(join(at, d), depth + 1);
      };
      await make(root, 0);
      shuffleReads(seed);
      const got = await paths(root);
      expect(got).toEqual(await reference(root));
      expect(new Set(got)).toEqual(new Set(await oldScan(root)));
    }
  }, 60000);

  it('keeps the depth limit, and skips a folder it cannot read', async () => {
    let deep = join(dir, 'deep');
    for (let d = 0; d <= 14; d++) { await mkdir(deep, { recursive: true }); await writeFile(join(deep, `d${d}.docx`), ''); deep = join(deep, 'n'); }
    const got = (await paths(join(dir, 'deep'))).map((p) => p.split(/[\\/]/).pop());
    expect(got).toEqual(Array.from({ length: MAX_DEPTH + 1 }, (_, d) => `d${d}.docx`));

    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const root = join(dir, 'locked-root');
    await mkdir(join(root, 'a'), { recursive: true });
    await mkdir(join(root, 'locked'));
    await writeFile(join(root, 'a', 'one.docx'), '');
    await writeFile(join(root, 'locked', 'two.docx'), '');
    await writeFile(join(root, 'zz.docx'), '');
    await chmod(join(root, 'locked'), 0o000);
    try {
      expect(await paths(root)).toEqual([join(root, 'zz.docx'), join(root, 'a', 'one.docx')]);
    } finally { await chmod(join(root, 'locked'), 0o755); }
  });

  it('keeps reading the rest of the tree while one folder is slow, and still gives the same files', async () => {
    const root = join(dir, 'slow');
    for (const top of ['a', 'b', 'c']) for (let i = 0; i < 5; i++) {
      await mkdir(join(root, top, `s${i}`, 'deep'), { recursive: true });
      await writeFile(join(root, top, `s${i}`, 'deep', 'f.docx'), '');
    }
    const want = await reference(root);
    shuffleReads(9, (d) => (d === join(root, 'a') ? 400 : 0));
    expect(await paths(root)).toEqual(want);
    // every other folder was started before the slow one answered, not one level at a time behind it
    const back = readLog.indexOf(`back ${join(root, 'a')}`);
    expect(readLog.slice(0, back).filter((l) => l.startsWith('start ')).length).toBe(1 + 3 + 2 * 5 * 2);
  });

  it('the joined list of several folders keeps one order: adding, changing or deleting a file moves nothing else', async () => {
    const store = join(dir, 'order-folders.json');
    const roots = [join(dir, 'order-b'), join(dir, 'order-a')];
    const r = rng(42);
    for (const root of roots) for (let t = 0; t < 6; t++) for (let i = 0; i < 8; i++) {
      const at = join(root, `T${Math.floor(r() * 4)}`, r() < 0.3 ? 'Old' : '');
      await mkdir(at, { recursive: true });
      await writeFile(join(at, `f${t}-${i}.docx`), '');
    }
    await createIndex(store).add(roots);
    // a new index reads the folders again, as a rescan does
    const list = async (seed: number) => { shuffleReads(seed); return (await createIndex(store).files()).map((f) => f.path); };
    const first = await list(1);
    expect(first.length).toBeGreaterThan(50);
    expect(first.slice(0, first.findIndex((p) => p.startsWith(roots[1])))).toEqual(await reference(roots[0])); // folders in the order added
    for (let seed = 2; seed <= 6; seed++) expect(await list(seed)).toEqual(first);

    const fresh = join(roots[1], 'T1', 'a-new.docx');
    await mkdir(join(roots[1], 'T1'), { recursive: true });
    await writeFile(fresh, '');
    expect((await list(7)).filter((p) => p !== fresh)).toEqual(first);
    await rm(fresh);
    await writeFile(first[3], 'changed');
    expect(await list(8)).toEqual(first);
    await rm(first[10]);
    expect(await list(9)).toEqual(first.filter((_, i) => i !== 10));
  });

  describe('over the cap', () => {
    // 30 folders of 700 files: the cap lands in the 29th. 'zz' holds 1,300 folders the walk must never reach.
    let root = '';
    beforeAll(async () => {
      root = join(dir, 'big');
      for (let d = 0; d < 30; d++) {
        const at = join(root, `d${String(d).padStart(2, '0')}`);
        await mkdir(at, { recursive: true });
        await Promise.all(Array.from({ length: 700 }, (_, i) => writeFile(join(at, `f${i}.docx`), '')));
      }
      await Promise.all(Array.from({ length: 1300 }, (_, i) => mkdir(join(root, 'zz', `s${i}`), { recursive: true })));
      await writeFile(join(root, 'zz', 's0', 'never.docx'), '');
    }, 60000);

    it('gives the same 20,000 files however the reads come back, and stops reading at the cap', async () => {
      const want = await reference(root);
      expect(want.length).toBe(MAX_FILES);
      for (let seed = 1; seed <= 4; seed++) {
        shuffleReads(seed);
        expect(await paths(root)).toEqual(want);
      }
      // zz answers after the cap is reached: none of the folders under it is read
      shuffleReads(5, (d) => (d === join(root, 'zz') ? 40 : 0));
      expect(await paths(root)).toEqual(want);
      expect(reads).toBe(32);
    }, 60000);

    it('reads only a bounded way ahead while the first folder is slow, and keeps the same files in the same order', async () => {
      const want = await reference(root);
      // d00 and d10-d29 are slow, so read slots sit free while too few files are in: without a bound it reads every
      // one of zz's 1,300 empty folders, which come after the cap
      shuffleReads(6, (d) => (/[\\/]d(00|1\d|2\d)$/.test(d) ? 400 : 0));
      expect(await paths(root)).toEqual(want);
      // root and its 31 folders, plus at most 1024 read ahead (READ_AHEAD): not all 1,300 under zz
      expect(reads).toBeGreaterThan(32);
      expect(reads).toBeLessThanOrEqual(32 + 1024);
    }, 60000);

    it('a file added or deleted near the cap moves only that file in or out, and the rest keep their order', async () => {
      const before = await paths(root);
      const fresh = join(root, 'd00', 'a-new.docx');
      await writeFile(fresh, '');
      const added = await paths(root);
      expect(added).toContain(fresh);
      expect(added.filter((p) => p !== fresh)).toEqual(before.slice(0, -1)); // the last one falls off the end
      await rm(fresh);
      expect(await paths(root)).toEqual(before);
    }, 60000);
  });
});
