// The desktop crash-recovery files (electron/recovery-store.cjs): a plain copy every version of Falcon reads, and
// between plain copies a gzipped one beside it that leaves out the plain copy's pictures. Whatever is on disk must
// read back as exactly a copy that was written, and anything off about the side copy must give the plain one.
import { docxBytes, freshStorage, mountApp, unmountAll } from './app-harness'; // first: it puts the desktop bridge in place
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Transform } from 'prosemirror-transform';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { schema } from '../src/editor/schema';
import { diskPieces, diskShape, packDisk, packList, unpackList, type Backup } from '../src/ui/recovery';

const req = createRequire(import.meta.url);
const { recoveryStore: realStore, MAGIC } = req('../electron/recovery-store.cjs') as {
  MAGIC: string;
  recoveryStore: (dir: string, opts?: { big?: number }) => {
    file: (slot?: string) => string;
    write: (slot: string, bytes: Uint8Array | Uint8Array[] | string, opts?: { shape?: string; final?: boolean; media?: [number, number] }) => Promise<boolean>;
    read: (slot: string) => string;
    orphans: (own: string) => string[];
    pending: () => boolean;
    drain: () => Promise<void>;
  };
};
// The side copy's own workings, on copies of any size; what decides between it and main's plain copy is tested below
// with the store as it ships (side copies only for big copies, with room to spare).
const recoveryStore = (dir: string, opts: { big?: number } = { big: 0 }) => realStore(dir, opts);
const dec = new TextDecoder();
const dirs: string[] = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-recstore-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) { try { fs.chmodSync(d, 0o755); } catch { /* gone */ } fs.rmSync(d, { recursive: true, force: true }); } });

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T,>(a: readonly T[]) => a[Math.floor(next() * a.length)] };
}
const PICS = ['AAAA', 'BBBB', 'CCCC'].map((c) => `,"media":["data:image/png;base64,${c.repeat(2000)}"]`);
/** A copy shaped like the page's: text, then the pictures, then the rest; and where the pictures sit. */
function copyOf(r: ReturnType<typeof rng>, k: number, pic: string) {
  const text = Array.from({ length: 50 + r.int(400) }, () => r.pick(['warming ', 'nato ', 'é ', '世界 ', '🪶 ', '"\\" '])).join('');
  const head = `[{"k":${k},"doc":"${text}"}`, tail = `,"more":"${r.int(1e9)}"}]`;
  const bytes = new Uint8Array(Buffer.from(head + pic + tail, 'utf8'));
  const from = Buffer.byteLength(head), to = from + Buffer.byteLength(pic);
  return { bytes, media: [from, to] as [number, number] };
}

describe('recovery files: a plain copy, and a small one beside it', () => {
  it('the plain copy is never more than ten minutes behind, however long nothing but text changes', async () => {
    const r = rng(9), dir = tmpDir(), store = recoveryStore(dir), p = store.file(''), clock = vi.spyOn(Date, 'now');
    try {
      const at = async (min: number, k: number) => {
        clock.mockReturnValue(1e12 + min * 60_000);
        const { bytes, media } = copyOf(r, k, PICS[0]);
        expect(await store.write('', bytes, { shape: 'A', media })).toBe(true);
        expect(store.read('')).toBe(dec.decode(bytes));
        return fs.readFileSync(p, 'utf8') === dec.decode(bytes); // went plain
      };
      expect([await at(0, 1), await at(5, 2), await at(9.9, 3), await at(10, 4), await at(15, 5), await at(20, 6)]).toEqual([true, false, false, true, false, true]);
      expect(await at(3, 7)).toBe(true); // the clock went back: no telling how old the plain one is
    } finally { clock.mockRestore(); }
  });

  it('every copy reads back byte for byte, plain or beside it, and older versions read the last plain one', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed), dir = tmpDir(), store = recoveryStore(dir), p = store.file('');
      let shape = 'A', pic = PICS[0], plainCopy: string | null = null, sideWritten = 0;
      for (let k = 1; k <= 30; k++) {
        const roll = r.next();
        if (roll < 0.1) shape = `S${k}`; else if (roll < 0.2) pic = r.pick(PICS);
        const final = r.next() < 0.05, bare = r.next() < 0.03, empty = r.next() < 0.03;
        if (empty) {
          expect(await store.write('', new Uint8Array())).toBe(true);
          expect(fs.existsSync(p) || fs.existsSync(`${p}.gz`)).toBe(false);
          expect(store.read('')).toBe('');
          plainCopy = null;
          continue;
        }
        const { bytes, media } = copyOf(r, k, pic);
        const before = fs.existsSync(p) ? fs.readFileSync(p) : null;
        expect(await store.write('', bytes, bare ? {} : { shape, final, media })).toBe(true);
        expect(store.read('')).toBe(dec.decode(bytes)); // exactly the copy written
        const plainNow = fs.readFileSync(p);
        const wentPlain = !before || !plainNow.equals(before);
        if (wentPlain) { plainCopy = dec.decode(bytes); expect(fs.existsSync(`${p}.gz`)).toBe(false); } else sideWritten++;
        // plain when it must be: no plain one yet this run, the docs changed, the page going away, new pictures, an older page
        if (final || bare || plainCopy === null) expect(wentPlain).toBe(true);
        expect(fs.readFileSync(p, 'utf8')).toBe(plainCopy); // what an older version reads
      }
      expect(sideWritten).toBeGreaterThan(0);
    }
  }, 60_000);

  it('a side copy leaves the plain one\'s pictures out', async () => {
    const r = rng(7), store = recoveryStore(tmpDir());
    const a = copyOf(r, 1, PICS[1]), b = copyOf(r, 2, PICS[1]);
    await store.write('', a.bytes, { shape: 'A', media: a.media });
    await store.write('', b.bytes, { shape: 'A', media: b.media });
    expect(fs.statSync(`${store.file('')}.gz`).size).toBeLessThan(PICS[1].length / 4);
    expect(store.read('')).toBe(dec.decode(b.bytes));
  });

  describe('anything off about the side copy gives the plain one', () => {
    const setup = async () => {
      const r = rng(11), dir = tmpDir(), store = recoveryStore(dir), p = store.file('');
      const a = copyOf(r, 1, PICS[0]), b = copyOf(r, 2, PICS[0]);
      await store.write('', a.bytes, { shape: 'A', media: a.media });
      await store.write('', b.bytes, { shape: 'A', media: b.media });
      const side = fs.readFileSync(`${p}.gz`);
      expect(store.read('')).toBe(dec.decode(b.bytes));
      return { dir, store, p, side, plain: dec.decode(a.bytes), newest: dec.decode(b.bytes) };
    };
    const cases: [string, (side: Buffer) => Buffer][] = [
      ['all zero bytes', (s) => Buffer.alloc(s.length)],
      ['zero bytes at its start', (s) => Buffer.concat([Buffer.alloc(4096), s])],
      ['empty', () => Buffer.alloc(0)],
      ['garbage', () => Buffer.from('not a recovery file at all\n\u0000\u00ff')],
      ['bytes that are not UTF-8', (s) => Buffer.concat([Buffer.from([0xff, 0xfe, 0xc3]), s])],
      ['no header line', (s) => s.subarray(s.indexOf(10) + 1)],
      ['another plain copy named', (s) => Buffer.from(s.toString('latin1').replace(/^(\S+ \S+ )[0-9a-f]{8}/, '$100000000'), 'latin1')],
      ['an older format', (s) => Buffer.from(s.toString('latin1').replace(MAGIC, 'falcon-recovery-gz 0'), 'latin1')],
      ['picture places past the end', (s) => { const nl = s.indexOf(10), inner = gunzipSync(s.subarray(nl + 1)), nl2 = inner.indexOf(10); return Buffer.concat([s.subarray(0, nl + 1), gzipSync(Buffer.concat([Buffer.from('0 99999999 0'), inner.subarray(nl2)]))]); }],
      ['picture places that aren\'t numbers', (s) => { const nl = s.indexOf(10), inner = gunzipSync(s.subarray(nl + 1)), nl2 = inner.indexOf(10); return Buffer.concat([s.subarray(0, nl + 1), gzipSync(Buffer.concat([Buffer.from('a b c'), inner.subarray(nl2)]))]); }],
    ];
    it.each(cases)('%s', async (_name, damage) => {
      const t = await setup();
      fs.writeFileSync(`${t.p}.gz`, damage(t.side));
      expect(t.store.read('')).toBe(t.plain);
    });

    it('cut short anywhere, or any byte flipped', async () => {
      const t = await setup(), r = rng(3);
      for (let at = 0; at < t.side.length; at += 1 + r.int(40)) {
        fs.writeFileSync(`${t.p}.gz`, t.side.subarray(0, at));
        expect(t.store.read('')).toBe(t.plain);
      }
      for (let i = 0; i < 200; i++) {
        const flipped = Buffer.from(t.side), at = r.int(flipped.length);
        flipped[at] ^= 1 << r.int(8);
        fs.writeFileSync(`${t.p}.gz`, flipped);
        expect([t.plain, t.newest]).toContain(t.store.read('')); // a flip in the gzip header's spare fields changes nothing
      }
    }, 30_000);

    it('a stale side copy beside a newer plain one is never read', async () => {
      const t = await setup(), r = rng(5);
      const c = copyOf(r, 3, PICS[2]); // new pictures: plain
      await t.store.write('', c.bytes, { shape: 'A', media: c.media });
      fs.writeFileSync(`${t.p}.gz`, t.side); // a kill between the rename and the old side copy going
      expect(t.store.read('')).toBe(dec.decode(c.bytes));
    });

    it('a side copy left after an older version cleared the plain one goes', async () => {
      const t = await setup();
      fs.rmSync(t.p);
      expect(t.store.read('')).toBe('');
      expect(fs.existsSync(`${t.p}.gz`)).toBe(false);
    });
  });

  it('a write that fails keeps the last good copy, says so, and the next one tries again', async () => {
    const r = rng(9), dir = tmpDir(), store = recoveryStore(dir), p = store.file('');
    const a = copyOf(r, 1, PICS[0]), b = copyOf(r, 2, PICS[0]), c = copyOf(r, 3, PICS[0]), d = copyOf(r, 4, PICS[1]);
    expect(await store.write('', a.bytes, { shape: 'A', media: a.media })).toBe(true);
    fs.mkdirSync(`${p}.gz.tmp`); // the side copy can't be written: plain at once, as main
    expect(await store.write('', b.bytes, { shape: 'A', media: b.media })).toBe(true);
    expect(fs.readFileSync(p, 'utf8')).toBe(dec.decode(b.bytes));
    fs.rmdirSync(`${p}.gz.tmp`);
    expect(await store.write('', c.bytes, { shape: 'A', media: c.media })).toBe(true);
    expect(fs.existsSync(`${p}.gz`)).toBe(true);
    expect(store.read('')).toBe(dec.decode(c.bytes));
    fs.mkdirSync(`${p}.tmp`); // nor a plain one
    expect(await store.write('', d.bytes, { shape: 'A', media: d.media })).toBe(false);
    expect(store.read('')).toBe(dec.decode(c.bytes)); // the plain copy and the side copy that names it, both still there
    fs.rmdirSync(`${p}.tmp`);
    const e = copyOf(r, 5, PICS[0]); // after a failed write, the next copy is plain, as main
    expect(await store.write('', e.bytes, { shape: 'A', media: e.media })).toBe(true);
    expect(fs.readFileSync(p, 'utf8')).toBe(dec.decode(e.bytes));
    expect(store.read('')).toBe(dec.decode(e.bytes));
    if (process.platform !== 'win32' && process.getuid?.() !== 0) { // a folder that can't be written (not on Windows, nor as root)
      fs.chmodSync(dir, 0o555);
      const f = copyOf(r, 6, PICS[2]);
      expect(await store.write('', f.bytes, { shape: 'B', media: f.media })).toBe(false);
      expect(store.read('')).toBe(dec.decode(e.bytes));
      fs.chmodSync(dir, 0o755);
      expect(await store.write('', f.bytes, { shape: 'B', media: f.media })).toBe(true);
      expect(store.read('')).toBe(dec.decode(f.bytes));
    }
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('in a folder that can\'t be written, reading and the orphan pickup still answer', async () => {
    const r = rng(19), dir = tmpDir(), store = recoveryStore(dir);
    const other = copyOf(r, 1, PICS[0]);
    await store.write('w2', other.bytes, { shape: 'A', media: other.media });
    fs.writeFileSync(path.join(dir, 'recovery.json.gz'), 'its plain copy cleared by an older version');
    fs.writeFileSync(path.join(dir, 'recovery-gone.json.gz'), 'likewise');
    fs.chmodSync(dir, 0o555);
    expect(store.read('')).toBe('');
    expect(store.orphans('')).toEqual([dec.decode(other.bytes)]); // as main: read, though it can't be removed
    fs.chmodSync(dir, 0o755);
  });

  describe('a plain copy written again with the same bytes, as after an undo, is never shadowed by the side copy before it', () => {
    // plain A, then B beside it, then back to A, written plain (the page going away): the answer is A
    const states = () => { const r = rng(23); return { A: copyOf(r, 1, PICS[0]), B: copyOf(r, 2, PICS[0]) }; };
    it('killed between writing the plain copy and removing the side copy', async () => {
      for (const slot of ['', 'w2']) {
        const dir = tmpDir(), store = recoveryStore(dir), p = store.file(slot), { A, B } = states();
        await store.write(slot, A.bytes, { shape: 'S', media: A.media });
        await store.write(slot, B.bytes, { shape: 'S', media: B.media });
        const side = fs.readFileSync(`${p}.gz`);
        await store.write(slot, A.bytes, { shape: 'S', media: A.media, final: true });
        fs.writeFileSync(`${p}.gz`, side); // the kill came before the side copy went
        const back = slot ? recoveryStore(dir).orphans('') : [recoveryStore(dir).read(slot)];
        expect(back).toEqual([dec.decode(A.bytes)]);
      }
    });
    it('when removing the side copy fails, again and again (A, B, A, B, A)', async () => {
      const rm = fsp.rm;
      fsp.rm = (async (target: fs.PathLike, opts?: fs.RmOptions) => { if (String(target).endsWith('.gz')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return rm(target, opts); }) as typeof fsp.rm;
      try {
        const dir = tmpDir(), store = recoveryStore(dir), { A, B } = states();
        for (let round = 0; round < 3; round++) {
          await store.write('', A.bytes, { shape: 'S', media: A.media, final: true });
          expect(store.read('')).toBe(dec.decode(A.bytes));
          await store.write('', B.bytes, { shape: 'S', media: B.media });
          expect(store.read('')).toBe(dec.decode(B.bytes));
        }
        await store.write('', A.bytes, { shape: 'S', media: A.media, final: true });
        expect(recoveryStore(dir).read('')).toBe(dec.decode(A.bytes));
      } finally { fsp.rm = rm; }
    });
  });

  describe('main\'s plain copy unless a side copy is clearly safe (the store as it ships)', () => {
    /** fs.promises.writeFile failing with ENOSPC in `dir` for anything `fails` says, and statfs saying `free`. */
    const fullDisk = (dir: string, fails: (p: string, size: number) => boolean, free: number) => {
      const { writeFile, statfs } = fsp;
      fsp.writeFile = (async (p: string, data: Uint8Array, ...rest: unknown[]) => {
        if (path.dirname(p) === dir && fails(p, data.length)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
        return (writeFile as (...a: unknown[]) => Promise<void>)(p, data, ...rest);
      }) as typeof fsp.writeFile;
      fsp.statfs = (async () => ({ bsize: 4096, bavail: Math.floor(free / 4096) })) as unknown as typeof fsp.statfs;
      return () => Object.assign(fsp, { writeFile, statfs });
    };
    /** A copy of about `n` bytes, its pictures (`pic`) where the page says. */
    const sized = (k: number, n: number, pic = PICS[0]) => {
      const head = `[{"k":${k},"doc":"${'w'.repeat(Math.max(0, n - 100 - pic.length))}"}`, bytes = new Uint8Array(Buffer.from(head + pic + '}]'));
      return { bytes, media: [head.length, head.length + pic.length] as [number, number] };
    };
    const MB = 1024 * 1024;
    const wentPlain = async (store: ReturnType<typeof realStore>, c: { bytes: Uint8Array; media: [number, number] }, opts = {}) => {
      expect(await store.write('', c.bytes, { shape: 'S', media: c.media, ...opts })).toBe(true);
      expect(store.read('')).toBe(dec.decode(c.bytes));
      return fs.readFileSync(store.file(''), 'utf8') === dec.decode(c.bytes);
    };

    it('small copies always go plain; big ones go beside it with room to spare', async () => {
      const small = realStore(tmpDir()), big = realStore(tmpDir());
      expect([await wentPlain(small, sized(1, MB)), await wentPlain(small, sized(2, MB)), await wentPlain(small, sized(3, 4 * MB - 1000))]).toEqual([true, true, true]);
      expect([await wentPlain(big, sized(1, 5 * MB)), await wentPlain(big, sized(2, 5 * MB))]).toEqual([true, false]);
    });

    it('without ten times the room every window\'s copies need, as main: plain', async () => {
      const dir = tmpDir(), store = realStore(dir);
      await wentPlain(store, sized(1, 5 * MB));
      const undo = fullDisk(dir, () => false, 99 * MB); // under 10 x (5 MB + its temp file)
      try { expect(await wentPlain(store, sized(2, 5 * MB))).toBe(true); } finally { undo(); }
      expect(await wentPlain(store, sized(3, 5 * MB))).toBe(false); // room again
    });

    it('a copy that shrank to under half the plain one goes plain, and never keeps the big one', async () => {
      const store = realStore(tmpDir());
      await wentPlain(store, sized(1, 12 * MB));
      expect(await wentPlain(store, sized(2, 5 * MB))).toBe(true);
    });

    it('a plain copy gone or replaced since: plain', async () => {
      const dir = tmpDir(), store = realStore(dir), p = store.file('');
      await wentPlain(store, sized(1, 5 * MB));
      fs.rmSync(p);
      expect(await wentPlain(store, sized(2, 5 * MB))).toBe(true);
      fs.writeFileSync(p, fs.readFileSync(p)); // the same bytes, written by something else
      expect(await wentPlain(store, sized(3, 5 * MB))).toBe(true);
    });

    it('a side copy that can\'t be written, for any reason: plain at once', async () => {
      const dir = tmpDir(), store = realStore(dir), p = store.file('');
      await wentPlain(store, sized(1, 5 * MB));
      const undo = fullDisk(dir, (f) => f.endsWith('.gz.tmp'), 1e12);
      try { expect(await wentPlain(store, sized(2, 5 * MB))).toBe(true); } finally { undo(); }
      expect(fs.existsSync(`${p}.gz`)).toBe(false);
    });

    it('the newest copy is never removed before the next is in place: a plain copy that fails keeps the side copy', async () => {
      const dir = tmpDir(), store = realStore(dir), p = store.file(''), b = sized(2, 5 * MB);
      await wentPlain(store, sized(1, 5 * MB));
      expect(await wentPlain(store, b)).toBe(false);
      const rm = fsp.rm, removed: string[] = [];
      fsp.rm = (async (t: fs.PathLike, o?: fs.RmOptions) => { removed.push(String(t)); return rm(t, o); }) as typeof fsp.rm;
      const undo = fullDisk(dir, (f) => f === `${p}.tmp`, 0);
      try {
        const c = sized(3, 5 * MB);
        expect(await store.write('', c.bytes, { shape: 'S', media: c.media, final: true })).toBe(false);
      } finally { undo(); fsp.rm = rm; }
      expect(removed).not.toContain(`${p}.gz`);
      expect(realStore(dir).read('')).toBe(dec.decode(b.bytes));
    });

    it('a side copy there but unreadable: the orphan pickup leaves both files for a later try', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return; // file modes
      const dir = tmpDir(), store = recoveryStore(dir), p = store.file('w2');
      await store.write('w2', 'A', { shape: 's' });
      await store.write('w2', 'B', { shape: 's' });
      fs.chmodSync(`${p}.gz`, 0);
      expect(recoveryStore(dir).orphans('')).toEqual([]);
      expect(fs.readdirSync(dir).sort()).toEqual(['recovery-w2.json', 'recovery-w2.json.gz']);
      fs.chmodSync(`${p}.gz`, 0o644);
      expect(recoveryStore(dir).orphans('')).toEqual(['B']);
    });

    it('a side copy\'s temp file a killed window left takes no room once the last window picks it up', async () => {
      const dir = tmpDir(), store = recoveryStore(dir);
      await store.write('w2', new TextEncoder().encode('[{"w":2}]'));
      fs.writeFileSync(path.join(dir, 'recovery-w2.json.gz.tmp'), 'x'.repeat(10_000)); // the kill came mid-write
      expect(recoveryStore(dir).orphans('')).toEqual(['[{"w":2}]']);
      expect(fs.readdirSync(dir).filter((f) => f.includes('.gz'))).toEqual([]);
    });
  });

  it('only the newest copy waits; the ones it replaced report how it went, and one marked final stays final', async () => {
    const r = rng(13), store = recoveryStore(tmpDir()), p = store.file('');
    const [a, b, c, d] = [1, 2, 3, 4].map((k) => copyOf(r, k, PICS[0]));
    const wa = store.write('', a.bytes, { shape: 'A', media: a.media });
    const wb = store.write('', b.bytes, { shape: 'A', media: b.media, final: true });
    const wc = store.write('', c.bytes, { shape: 'A', media: c.media }); // takes b's place, and its being final
    expect(store.pending()).toBe(true);
    expect(await Promise.all([wa, wb, wc])).toEqual([true, true, true]);
    expect(fs.readFileSync(p, 'utf8')).toBe(dec.decode(c.bytes)); // plain: b was the page going away
    expect(fs.existsSync(`${p}.gz`)).toBe(false);
    await store.write('', d.bytes, { shape: 'A', media: d.media });
    await store.drain();
    expect(store.pending()).toBe(false);
    expect(store.read('')).toBe(dec.decode(d.bytes));
  });

  it('the orphan pickup reads other windows\' copies with their side copies, and clears side copies left alone', async () => {
    const r = rng(17), dir = tmpDir(), store = recoveryStore(dir);
    const own = [1, 2].map((k) => copyOf(r, k, PICS[0])), other = [3, 4].map((k) => copyOf(r, k, PICS[1]));
    for (const c of own) await store.write('', c.bytes, { shape: 'A', media: c.media });
    for (const c of other) await store.write('w2', c.bytes, { shape: 'A', media: c.media });
    fs.writeFileSync(path.join(dir, 'recovery-gone.json.gz'), 'left by an older version taking its copy');
    expect(store.orphans('')).toEqual([dec.decode(other[1].bytes)]);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('recovery-'))).toEqual([]);
    expect(store.read('')).toBe(dec.decode(own[1].bytes)); // this window's own, untouched
    const again = copyOf(r, 5, PICS[1]); // the slot used again: its first copy is plain
    await store.write('w2', again.bytes, { shape: 'A', media: again.media });
    expect(fs.readFileSync(store.file('w2'), 'utf8')).toBe(dec.decode(again.bytes));
  });
});

describe('the page\'s copies through the desktop files', () => {
  const { doc, paragraph, image } = schema.nodes;
  const pic = (c: string) => image.create({ src: `data:image/png;base64,${c.repeat(5000)}` });
  const blocks = Array.from({ length: 300 }, (_, i) => paragraph.create(null, i % 50 === 0 ? [schema.text(`p${i} `), pic(String.fromCharCode(65 + (i / 50)))] : [schema.text(`p${i} `.repeat(40))]));
  const at = (d: typeof blocks[0]): Backup[] => [{ meta: { name: 'Big', path: '/x/Big.docx' }, doc: d, active: true, dirty: true }];
  const send = (store: ReturnType<typeof recoveryStore>, list: Backup[]) => {
    const where = { media: [0, 0] as [number, number] };
    const pieces = [...diskPieces(list, list, where)].filter((b): b is Uint8Array => b !== null);
    return store.write('', pieces, { shape: diskShape(list), media: where.media });
  };

  it('says where its pictures sit, and is the same copy as before', () => {
    const l = at(doc.create(null, blocks)), where = { media: [0, 0] as [number, number] };
    const bytes = Buffer.concat([...diskPieces(l, l, where)].filter((b): b is Uint8Array => b !== null));
    expect(bytes.equals(Buffer.from(packDisk(l, l)))).toBe(true);
    expect(bytes.subarray(...where.media).toString()).toMatch(/^,"media":\["data:image\/png;base64,A+","data:/);
    expect(JSON.parse(bytes.toString())).toEqual(JSON.parse(packList(l, l)));
  });

  it('typing in a big file with pictures: small side copies, read back exact; an older version reads the plain one', async () => {
    const store = recoveryStore(tmpDir()), p = store.file('');
    let d = doc.create(null, blocks);
    expect(await send(store, at(d))).toBe(true);
    const plain = fs.readFileSync(p);
    for (let k = 0; k < 10; k++) {
      d = new Transform(d).insert(3 + k * 200, schema.text(`TYPED${k} `)).doc;
      expect(await send(store, at(d))).toBe(true);
      expect(fs.readFileSync(p).equals(plain)).toBe(true);
      expect(fs.statSync(`${p}.gz`).size).toBeLessThan(plain.length / 20);
      expect(unpackList(store.read(''))[0].doc.eq(d)).toBe(true);
    }
    expect(unpackList(fs.readFileSync(p, 'utf8'))[0].doc.eq(doc.create(null, blocks))).toBe(true); // what an older version reads
    const saved: Backup[] = [{ ...at(d)[0], dirty: false }]; // saved: the docs' state changed, so plain
    await send(store, saved);
    expect(fs.existsSync(`${p}.gz`)).toBe(false);
    expect(unpackList(fs.readFileSync(p, 'utf8'))[0].doc.eq(d)).toBe(true);
  });
});

describe('the app keeps its copies through the desktop files', () => {
  const BIG = Array.from({ length: 450 }, (_, i) => `Card ${i} ${'warrant '.repeat(125)}`);
  const desktop = (data: Uint8Array, dir: string) => {
    const store = recoveryStore(dir), parts = new Map<number, Uint8Array[]>(), writes: Promise<boolean>[] = [];
    const bridge = {
      saveFile: async (o: { path?: string; name: string }) => ({ name: o.name, path: o.path ?? `/x/${o.name}` }),
      openFile: async () => ({ name: 'AT Neg.docx', path: '/x/AT Neg.docx', data }),
      sendPart: (id: number, b: Uint8Array | null) => { if (!b) parts.delete(id); else parts.set(id, [...(parts.get(id) ?? []), b.slice()]); },
      recovery: {
        read: () => store.read(''),
        orphans: () => store.orphans(''),
        write: (m: Uint8Array | { parts: number; shape?: string; media?: [number, number]; final?: boolean }) => {
          if (m instanceof Uint8Array) { writes.push(store.write('', m)); return; }
          const l = parts.get(m.parts) ?? [];
          parts.delete(m.parts);
          writes.push(store.write('', l, { shape: m.shape, media: m.media, final: m.final }));
        },
      },
    };
    return { store, bridge, settled: async () => { await Promise.all(writes); await store.drain(); } };
  };

  it('as scripts/electron-recovery.mjs checks it: a word typed into a file just opened is in the plain copy itself', async () => {
    await freshStorage();
    const dir = tmpDir(), { store, bridge, settled } = desktop(await docxBytes(...BIG), dir);
    const app = await mountApp(bridge);
    await app.menu('open', 300);
    await app.type('CRASHPROOF ');
    await app.act(() => {}, 2000);
    await settled();
    expect(fs.readFileSync(store.file(''), 'utf8')).toContain('CRASHPROOF');
    await unmountAll();
  }, 30000);

  it('typing pauses go beside the plain copy; saving or the page going away writes it plain; a crash brings it back', async () => {
    await freshStorage();
    const dir = tmpDir(), { store, bridge, settled } = desktop(await docxBytes(...BIG), dir), p = store.file('');
    const app = await mountApp(bridge);
    await app.menu('open', 300);
    const pause = async (t: string) => { await app.type(t); await app.act(() => {}, 1200); await settled(); };
    await pause('ONE ');
    const plain = fs.readFileSync(p);
    await pause('TWO ');
    await pause('THREE ');
    expect(fs.readFileSync(p).equals(plain)).toBe(true); // the plain copy wasn't written again
    expect(fs.statSync(`${p}.gz`).size).toBeLessThan(plain.length / 4);
    expect(unpackList(store.read(''))[0].doc.textContent.startsWith('ONE TWO THREE Card 0')).toBe(true);
    expect(unpackList(plain.toString())[0].dirty).toBe(true); // an older version finds the unsaved doc
    await app.menu('save', 300);
    await app.act(() => {}, 1200);
    await settled();
    expect(fs.existsSync(`${p}.gz`)).toBe(false); // saved: plain
    expect(unpackList(fs.readFileSync(p, 'utf8'))[0].dirty).toBe(false);
    await pause('FOUR '); // unsaved again: plain at once, so an older version finds the doc unsaved
    expect(unpackList(fs.readFileSync(p, 'utf8'))[0]).toMatchObject({ dirty: true });
    expect(unpackList(store.read(''))[0].doc.textContent.startsWith('ONE TWO THREE FOUR Card 0')).toBe(true);
    await pause('FIVE ');
    expect(fs.existsSync(`${p}.gz`)).toBe(true);
    await unmountAll(); // a crash: the page never went away
    const back = await mountApp(bridge);
    expect(back.text().startsWith('ONE TWO THREE FOUR FIVE Card 0')).toBe(true);
    await back.act(() => {}, 1500);
    await settled();
    await back.act(() => { dispatchEvent(new Event('pagehide')); });
    await settled();
    expect(fs.existsSync(`${p}.gz`)).toBe(false); // leaving: one plain copy, which every version reads
    expect(unpackList(fs.readFileSync(p, 'utf8'))[0].doc.textContent.startsWith('ONE TWO THREE FOUR FIVE Card 0')).toBe(true);
    await unmountAll();
  }, 30000);
});
