import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { createHistoryStore } = require('../electron/history.cjs');

type Store = ReturnType<typeof createHistoryStore>;

function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}
const pic = (n: number) => n.toString(16).padStart(64, 'a');
const PICS = Array.from({ length: 8 }, (_, i) => pic(i));
const KEYS = ['f_a', 'f_b', 'u_c'];

/** What the old cleanup computed: every listed blob of every doc, read and parsed. */
async function liveRefs(dir: string): Promise<Set<string>> {
  const used = new Set<string>();
  const docs = await fsp.readdir(path.join(dir, 'docs')).catch(() => [] as string[]);
  for (const d of docs) {
    const meta = JSON.parse(await fsp.readFile(path.join(dir, 'docs', d, 'meta.json'), 'utf8').catch(() => '{"versions":[]}'));
    for (const v of meta.versions) {
      const gz = await fsp.readFile(path.join(dir, 'docs', d, 'blobs', `${v.hash}.json.gz`));
      for (const h of JSON.parse(zlib.gunzipSync(gz).toString('utf8')).mediaRefs) used.add(h);
    }
  }
  return used;
}
const mediaOnDisk = async (dir: string) =>
  new Set((await fsp.readdir(path.join(dir, 'media')).catch(() => [] as string[])).filter((f) => f.endsWith('.bin')).map((f) => f.slice(0, -4)));

/** A snapshot whose doc names `refs`, written the way either writer does: by the store, or in pieces by the page. */
function snap(store: Store, docKey: string, refs: string[], ts: number, text: string, inPieces: boolean, kind = 'auto') {
  const media = Object.fromEntries(refs.map((h) => [h, `data:image/png;base64,${h.slice(0, 8)}`]));
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
  const base = { docKey, kind, ts, words: 1, paras: 1, mediaRefs: refs, media };
  if (!inPieces) return store.snapshot({ ...base, doc });
  const json = [Buffer.from(`{"doc":${JSON.stringify(doc).slice(0, -1)}`), Buffer.from(`},"mediaRefs":${JSON.stringify(refs)}}`)];
  return store.snapshot({ ...base, doc: null, json });
}

describe('version history picture cleanup', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'falcon-gc-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('keeps exactly the pictures a saved version uses, as reading every version would, over random sequences and restarts', async () => {
    let prunes = 0;
    for (let seed = 1; seed <= 6; seed++) {
      await fsp.rm(dir, { recursive: true, force: true });
      const rand = rng(seed);
      let store: Store = createHistoryStore(dir);
      let ts = 1_700_000_000_000;
      const keys = seed > 4 ? ['f_a'] : KEYS; // one doc past 50 versions, so snapshots prune
      for (let step = 0; step < 160; step++) {
        const key = keys[Math.floor(rand() * keys.length)];
        let r = rand();
        if (keys.length === 1 && r >= 0.9 && r < 0.95) r = 0; // the one doc is never deleted
        if (r < 0.7) {
          const refs = PICS.filter(() => rand() < 0.2);
          ts += Math.floor(rand() * 20 * 60_000);
          const before = (await store.list(key)).versions.length;
          await snap(store, key, refs, ts, `s${seed} ${step}`, rand() < 0.5, rand() < 0.05 ? 'named' : 'auto');
          if ((await store.list(key)).versions.length <= before) prunes++;
        } else if (r < 0.9) {
          const { versions } = await store.list(key);
          if (versions.length) await store.deleteVersion(key, versions[Math.floor(rand() * versions.length)].id);
        } else if (r < 0.95) {
          await store.deleteDoc(key);
        } else {
          await store.drain();
          store = createHistoryStore(dir); // a relaunch: the cache comes from disk
          if (rand() < 0.5) await fsp.writeFile(path.join(dir, 'media-refs.json'), rand() < 0.5 ? '{"refs":' : '').catch(() => {});
        }
        const live = await liveRefs(dir);
        const onDisk = await mediaOnDisk(dir);
        for (const h of live) expect(onDisk.has(h), `seed ${seed} step ${step}: ${h} lost`).toBe(true);
        await store.deleteDoc('u_probe'); // runs a cleanup
        expect([...(await mediaOnDisk(dir))].sort(), `seed ${seed} step ${step}`).toEqual([...live].sort());
      }
      await store.drain();
    }
    expect(prunes).toBeGreaterThan(10);
  }, 60_000);

  it('a picture shared by versions and documents stays until its last user goes', async () => {
    const store = createHistoryStore(dir);
    const [p, q] = PICS;
    await snap(store, 'f_a', [p], 1, 'a1', false);
    await snap(store, 'f_a', [p, q], 2, 'a2', true);
    await snap(store, 'f_b', [p], 3, 'b1', false);
    const a = (await store.list('f_a')).versions;
    await store.deleteVersion('f_a', a[0].id);
    expect(await mediaOnDisk(dir)).toEqual(new Set([p]));
    await store.deleteVersion('f_a', a[1].id);
    expect(await mediaOnDisk(dir)).toEqual(new Set([p]));
    await store.deleteDoc('f_b');
    expect(await mediaOnDisk(dir)).toEqual(new Set());
  });

  it('reads each saved version once, then only new ones, across relaunches', async () => {
    const readFile = vi.spyOn(fsp, 'readFile');
    const blobReads = () => readFile.mock.calls.filter(([f]) => String(f).endsWith('.json.gz')).length;
    let store: Store = createHistoryStore(dir);
    for (let i = 0; i < 12; i++) await snap(store, KEYS[i % 3], [PICS[i % 4]], 1000 + i, `v${i}`, i % 2 === 0);
    await store.deleteDoc('u_probe');
    expect(blobReads()).toBe(12);
    readFile.mockClear();
    const { versions } = await store.list('f_a');
    await store.deleteVersion('f_a', versions[0].id);
    await store.deleteDoc('u_probe');
    expect(blobReads()).toBe(0);
    await snap(store, 'f_b', [PICS[5]], 2000, 'new', true);
    await store.deleteDoc('u_probe');
    expect(blobReads()).toBe(1);
    store = createHistoryStore(dir);
    readFile.mockClear();
    await store.deleteDoc('u_probe');
    expect(blobReads()).toBe(0);
  });

  it('a saved version that cannot be read still stops the cleanup', async () => {
    for (const bad of [Buffer.from('not gzip'), zlib.gzipSync('{"doc":'), zlib.gzipSync('garbage')]) {
      await fsp.rm(dir, { recursive: true, force: true });
      const store = createHistoryStore(dir);
      await snap(store, 'f_a', [PICS[0]], 1, 'a', false);
      await snap(store, 'f_b', [PICS[1]], 2, 'b', false);
      await store.deleteDoc('u_probe'); // both known now
      await snap(store, 'f_c', [PICS[2]], 3, 'c', false);
      const { versions } = await store.list('f_c');
      await fsp.writeFile(path.join(dir, 'docs', 'f_c', 'blobs', `${versions[0].hash}.json.gz`), bad);
      await store.deleteDoc('f_b'); // PICS[1] is unused, but f_c's pictures are unknown
      expect(await mediaOnDisk(dir)).toEqual(new Set(PICS.slice(0, 3)));
    }
  });

  it('a damaged picture list on disk is ignored: no picture still in use is deleted, and the list is rebuilt', async () => {
    const [p, q] = PICS;
    const file = path.join(dir, 'media-refs.json');
    const damages: [string, (text: string, hashOfA: string) => string][] = [
      ['one character of a picture hash changed to another valid one', (t) => t.replace(p, `${p.slice(0, -1)}f`)],
      ['an entry dropped', (t, h) => t.replace(new RegExp(`"${h}":\\[[^\\]]*\\],?`), '')],
      ['truncated', (t) => t.slice(0, Math.floor(t.length / 2))],
      ['written without a checksum, and wrong', (_t, h) => JSON.stringify({ refs: { [h]: [] } })],
    ];
    for (const [what, damage] of damages) {
      await fsp.rm(dir, { recursive: true, force: true });
      let store: Store = createHistoryStore(dir);
      await snap(store, 'f_a', [p], 1, 'a', false);
      await snap(store, 'f_b', [q], 2, 'b', true);
      await snap(store, 'f_b', [], 3, 'b2', true);
      await store.deleteDoc('u_probe'); // the list is on disk now
      const hashOfA = (await store.list('f_a')).versions[0].hash;
      const text = await fsp.readFile(file, 'utf8');
      expect(text, what).toContain(p);
      await fsp.writeFile(file, damage(text, hashOfA));
      store = createHistoryStore(dir); // a relaunch reads the damaged list
      const { versions } = await store.list('f_b');
      await store.deleteVersion('f_b', versions[1].id); // q's last user goes; p is still f_a's
      expect(await mediaOnDisk(dir), what).toEqual(new Set([p]));
      const readFile = vi.spyOn(fsp, 'readFile');
      store = createHistoryStore(dir);
      await store.deleteDoc('u_probe');
      expect(readFile.mock.calls.filter(([f]) => String(f).endsWith('.json.gz')).length, `${what}: rebuilt`).toBe(0);
      readFile.mockRestore();
    }
  });

  it('the next snapshot of an open doc keeps a picture whose last version was deleted, though the page sends no data again', async () => {
    const store = createHistoryStore(dir);
    const [p] = PICS;
    await snap(store, 'f_a', [p], 1, 'a1', false); // the page sends p's data once this launch
    const { versions } = await store.list('f_a');
    await store.deleteVersion('f_a', versions[0].id); // no version uses p; the open doc still shows it
    const doc = { type: 'doc', content: [{ type: 'text', text: 'a2' }] };
    const { version } = await store.snapshot({ docKey: 'f_a', kind: 'auto', ts: 2, words: 1, paras: 1, doc, mediaRefs: [p] }); // no data
    expect(await mediaOnDisk(dir)).toEqual(new Set([p]));
    expect(Object.keys((await store.load('f_a', version.id)).media)).toEqual([p]);
  });

  it('a wrong picture list on disk never deletes a used picture for good: a scan of every version brings it back', async () => {
    const [p, q] = PICS;
    let store: Store = createHistoryStore(dir);
    await snap(store, 'f_a', [p], 1, 'a', false);
    await snap(store, 'f_b', [q], 2, 'b', false);
    await store.deleteDoc('u_probe');
    const { versions } = await store.list('f_a');
    const body = JSON.stringify({ refs: { [versions[0].hash]: [] } }); // wrong, with a good checksum
    await fsp.writeFile(path.join(dir, 'media-refs.json'), `${createHash('sha256').update(body).digest('hex')}\n${body}`);
    store = createHistoryStore(dir);
    await store.deleteDoc('f_b'); // q's last user goes; the wrong list makes p look unused too
    expect(await mediaOnDisk(dir)).toEqual(new Set()); // both moved aside, neither deleted
    expect(Object.keys((await store.load('f_a', versions[0].id)).media)).toEqual([p]); // the version still shows p
    store = createHistoryStore(dir); // the next launch
    await store._purgeAside();
    expect(await mediaOnDisk(dir)).toEqual(new Set([p])); // back where it belongs
    expect(await fsp.readdir(path.join(dir, 'media-aside'))).toEqual([]); // q, unused, is gone for good
  });

  it('a picture aside since the last launch, sent again and unused again while the doc shows it, survives the purge', async () => {
    const [p] = PICS;
    let store: Store = createHistoryStore(dir);
    await snap(store, 'f_a', [p], 1, 'a1', false);
    await store.deleteVersion('f_a', (await store.list('f_a')).versions[0].id); // p goes aside
    store = createHistoryStore(dir); // a new launch: the page sends p's data again
    await snap(store, 'f_a', [p], 2, 'a2', false);
    await store.deleteVersion('f_a', (await store.list('f_a')).versions[0].id); // unused again; the doc still shows it
    await store._purgeAside();
    const doc = { type: 'doc', content: [{ type: 'text', text: 'a3' }] };
    await store.snapshot({ docKey: 'f_a', kind: 'auto', ts: 3, words: 1, paras: 1, doc, mediaRefs: [p] }); // no data: sent this launch
    expect(await mediaOnDisk(dir)).toEqual(new Set([p]));
  });

  it('a snapshot that needs a picture the cleanup is removing writes it again', async () => {
    for (const withData of [true, false]) {
      await fsp.rm(dir, { recursive: true, force: true });
      vi.restoreAllMocks();
      const store = createHistoryStore(dir);
      const [p] = PICS;
      await snap(store, 'f_a', [p], 1, 'a1', false);
      await snap(store, 'f_a', [], 2, 'a2', false);
      const realRm = fsp.rm.bind(fsp);
      const realRename = fsp.rename.bind(fsp);
      let removing!: () => void;
      const started = new Promise<void>((res) => { removing = res; });
      let release!: () => void;
      const held = new Promise<void>((res) => { release = res; });
      const isP = (f: unknown) => String(f) === path.join(dir, 'media', `${p}.bin`);
      vi.spyOn(fsp, 'rm').mockImplementation(async (f, o) => {
        if (isP(f)) { removing(); await held; }
        return realRm(f, o);
      });
      vi.spyOn(fsp, 'rename').mockImplementation(async (f, t) => { // the cleanup may move it aside instead
        if (isP(f)) { removing(); await held; }
        return realRename(f, t);
      });
      const { versions } = await store.list('f_a');
      const del = store.deleteVersion('f_a', versions[1].id); // the only version using p: the cleanup removes it
      await started;
      const doc = { type: 'doc', content: [{ type: 'text', text: 'b1' }] };
      const saved = withData // another doc's snapshot uses p, with its data or, sent already this launch, without
        ? snap(store, 'f_b', [p], 3, 'b1', false)
        : store.snapshot({ docKey: 'f_b', kind: 'auto', ts: 3, words: 1, paras: 1, doc, mediaRefs: [p] });
      await new Promise((res) => setTimeout(res, 20));
      release();
      await Promise.all([del, saved]);
      expect(await mediaOnDisk(dir), `with data: ${withData}`).toEqual(new Set([p]));
    }
  });

  it('reads the pictures from the end of a blob the same as parsing it whole', () => {
    const store = createHistoryStore(dir);
    const rand = rng(7);
    const tricky = [',"mediaRefs":["' + PICS[3] + '"]}', '"mediaRefs"', '}', ']},"mediaRefs":[]}', '\\'];
    for (let i = 0; i < 300; i++) {
      const refs = PICS.filter(() => rand() < 0.3);
      const text = Array.from({ length: 3 }, () => tricky[Math.floor(rand() * tricky.length)]).join('');
      const attrs = rand() < 0.3 ? { mediaRefs: [PICS[6]] } : {};
      const payload = rand() < 0.5
        ? JSON.stringify({ doc: { type: 'doc', attrs, content: [{ type: 'text', text }] }, mediaRefs: refs })
        : JSON.stringify({ doc: { type: 'doc', content: [{ type: 'text', text, marks: [{ attrs: { mediaRefs: [PICS[7]] } }] }] } });
      const whole = JSON.parse(payload).mediaRefs;
      expect(store._blobRefs(Buffer.from(payload))).toEqual(Array.isArray(whole) ? whole : []);
    }
    expect(store._blobRefs(Buffer.from(`{"doc":{},"x":{"mediaRefs":["${PICS[1]}"]}}`))).toEqual([]);
    expect(() => store._blobRefs(Buffer.from('{"doc":'))).toThrow();
    for (const odd of [
      `{"doc":{},"mediaRefs":null}`, `{"doc":{},"mediaRefs":"${PICS[0]}"}`, `{"doc":{},"mediaRefs" : ["${PICS[0]}"]}`,
      `{"doc":{},"mediaRefs":["${PICS[0]}"] }`, `{"mediaRefs":["${PICS[0]}"],"doc":{},"mediaRefs":["${PICS[1]}"]}`,
      `{"doc":{},"mediaRefs":["${PICS[0]}",3,"zz"]}`, `{"doc":[{"mediaRefs":["${PICS[0]}"]}]}`,
    ]) {
      const whole = JSON.parse(odd).mediaRefs;
      expect(store._blobRefs(Buffer.from(odd)), odd).toEqual(Array.isArray(whole) ? whole.filter((h: unknown) => typeof h === 'string' && /^[a-f0-9]{16,64}$/.test(h)) : []);
    }
  });
});
