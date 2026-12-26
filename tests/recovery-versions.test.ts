// The recovery files between this version and the one on main, each read by the other's own code: main's main-process
// recovery handlers (its electron/main.cjs, run as written) and its page-side reader (its src/ui/recovery.ts). Needs
// that commit in the checkout, so it's skipped in CI's shallow one.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Transform } from 'prosemirror-transform';
import { describe, expect, it } from 'vitest';
import { schema } from '../src/editor/schema';
import { diskPieces, diskShape, packDisk, unpackList, type Backup } from '../src/ui/recovery';

const req = createRequire(import.meta.url);
const { recoveryStore } = req('../electron/recovery-store.cjs');
const root = path.resolve(__dirname, '..');
// main as it was before this change (08df3012), not origin/main, which holds this code once it's merged
const MAIN = '08df301298bf78b3fcc3e1698d821006450be0f1';
const fromMain = (file: string) => { try { return execFileSync('git', ['show', `${MAIN}:${file}`], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { return null; } };
const mainCjs = fromMain('electron/main.cjs'), mainRecoveryTs = fromMain('src/ui/recovery.ts');

/** Main's crash-recovery handlers, cut from its main.cjs as written, against `dir`. */
function mainProcess(dir: string) {
  const code = mainCjs!.slice(mainCjs!.indexOf('// Crash recovery for docs too big'), mainCjs!.indexOf('// What a page needs before its first render'));
  const handlers: Record<string, (e: unknown, msg?: unknown) => void> = {}, parts = new Map<number, Uint8Array[]>(), sender = {};
  const ctx = vm.createContext({ app: { getPath: () => dir }, path, fs: fsp, fsSync: fs, windows: new Map([[sender, { slot: '' }]]), takeParts: (_e: unknown, id: number) => parts.get(id), ipcMain: { on: (ch: string, fn: (e: unknown, msg?: unknown) => void) => { handlers[ch] = fn; } } });
  vm.runInContext(`${code}\nglobalThis.queues = recoveryQueues;`, ctx);
  const call = (ch: string, msg?: unknown, slot = '') => { const e = { sender: slot ? { slot } : sender, returnValue: undefined as unknown }; if (slot) (ctx.windows as Map<unknown, unknown>).set(e.sender, { slot }); handlers[ch](e, msg); return e.returnValue; };
  let id = 0;
  return {
    read: (slot = '') => call('falcon:recovery-read', undefined, slot) as string,
    orphans: () => call('falcon:recovery-orphans') as string[],
    write: async (pieces: Uint8Array[], slot = '') => { parts.set(++id, pieces); call('falcon:recovery-write', { parts: id }, slot); await Promise.all([...(ctx.queues as Map<string, { busy: Promise<void> | null }>).values()].map((q) => q.busy)); },
  };
}
/** Main's page-side reader. */
async function mainReader(): Promise<{ unpackList: (t: string) => Backup[]; packDisk: (l: Backup[], all: Backup[]) => Uint8Array }> {
  // inside the project, where Vite will load it (.perf is left out of git); gone once loaded
  fs.mkdirSync(path.join(root, '.perf'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, '.perf', 'main-recovery-')), file = path.join(dir, 'recovery-main.ts');
  fs.writeFileSync(file, mainRecoveryTs!.replace("'../editor/json-bytes'", JSON.stringify(path.join(root, 'src/editor/json-bytes'))).replace("'../editor/schema'", JSON.stringify(path.join(root, 'src/editor/schema'))).replace("'./files'", JSON.stringify(path.join(root, 'src/ui/files'))));
  try { return await import(/* @vite-ignore */ file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const { doc, paragraph, image } = schema.nodes;
const blocks = Array.from({ length: 200 }, (_, i) => paragraph.create(null, i % 40 === 0 ? [schema.text(`p${i} `), image.create({ src: `data:image/png;base64,${'Q'.repeat(3000 + i)}` })] : [schema.text(`p${i} `.repeat(30))]));
const list = (d: typeof blocks[0], dirty = true, name = 'Big'): Backup[] => [{ meta: { name, path: `/x/${name}.docx` }, doc: d, active: true, dirty }];
const sendNew = (store: ReturnType<typeof recoveryStore>, l: Backup[], slot = '') => {
  const where = { media: [0, 0] as [number, number] };
  return store.write(slot, [...diskPieces(l, l, where)].filter((b): b is Uint8Array => b !== null), { shape: diskShape(l), media: where.media });
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-recversions-'));

describe.runIf(mainCjs && mainRecoveryTs)('recovery files between this version and main\'s', () => {
  it('the copy format is main\'s, byte for byte', async () => {
    const main = await mainReader(), l = list(doc.create(null, blocks));
    expect(Buffer.from(packDisk(l, l)).equals(Buffer.from(main.packDisk(l, l)))).toBe(true);
  });

  it('downgrade: main reads what this version wrote, missing at most the edits since the last plain copy, and its orphan pickup leaves nothing that misleads this one', async () => {
    const dir = tmp(), store = recoveryStore(dir), main = await mainReader();
    let d = doc.create(null, blocks);
    await sendNew(store, list(d)); // the doc became unsaved: plain
    const atPlain = d;
    for (let k = 0; k < 5; k++) { d = new Transform(d).insert(3 + k * 300, schema.text(`TYPED${k} `)).doc; await sendNew(store, list(d)); }
    expect(fs.existsSync(path.join(dir, 'recovery.json.gz'))).toBe(true);
    let w2 = doc.create(null, blocks.slice(0, 50));
    await sendNew(store, list(w2, true, 'Other'), 'w2');
    w2 = new Transform(w2).insert(3, schema.text('OTHER ')).doc;
    await sendNew(store, list(w2, true, 'Other'), 'w2');
    // an older version starts after a crash on this one
    const old = mainProcess(dir);
    const own = main.unpackList(old.read());
    expect(own[0].doc.eq(atPlain)).toBe(true); // the unsaved doc, as of its last plain copy
    expect(own[0].dirty).toBe(true);
    const others = old.orphans().map((t) => main.unpackList(t));
    expect(others).toHaveLength(1);
    expect(others[0][0].meta.name).toBe('Other');
    expect(fs.existsSync(path.join(dir, 'recovery-w2.json.gz'))).toBe(true); // main leaves the side copy it doesn't know
    // then this version again: the stray side copy goes, and never brings back what main already took
    const again = recoveryStore(dir);
    expect(again.orphans('')).toEqual([]);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('recovery-'))).toEqual([]);
    expect(unpackList(again.read(''))[0].doc.eq(d)).toBe(true); // main wrote nothing over it: this version's newest
  });

  it('downgrade then main writes: this version reads main\'s copy, not its own stale side copy', async () => {
    const dir = tmp(), store = recoveryStore(dir), main = await mainReader();
    let d = doc.create(null, blocks);
    await sendNew(store, list(d));
    d = new Transform(d).insert(3, schema.text('SIDE ')).doc;
    await sendNew(store, list(d));
    const old = mainProcess(dir), byMain = new Transform(doc.create(null, blocks)).insert(3, schema.text('MAIN ')).doc;
    await old.write([main.packDisk(list(byMain), list(byMain))]);
    expect(unpackList(recoveryStore(dir).read(''))[0].doc.eq(byMain)).toBe(true);
  });

  it('upgrade: this version reads what main wrote, its own window\'s and the others\'', async () => {
    const dir = tmp(), main = await mainReader(), old = mainProcess(dir);
    const a = doc.create(null, blocks), b = new Transform(doc.create(null, blocks.slice(0, 30))).insert(3, schema.text('W2 ')).doc;
    await old.write([main.packDisk(list(a), list(a))]);
    await old.write([main.packDisk(list(b, true, 'Other'), list(b, true, 'Other'))], 'w2');
    fs.writeFileSync(path.join(dir, 'recovery.json.tmp'), '[{"cut sh'); // main killed mid-write
    const store = recoveryStore(dir);
    expect(unpackList(store.read(''))[0].doc.eq(a)).toBe(true);
    expect(store.orphans('').map((t: string) => unpackList(t)[0].doc.eq(b))).toEqual([true]);
    // and its next copy, the first of this run, is plain: main could read it back
    const c = new Transform(a).insert(3, schema.text('NEW ')).doc;
    await sendNew(store, list(c));
    expect(main.unpackList(mainProcess(dir).read())[0].doc.eq(c)).toBe(true);
  });
});
