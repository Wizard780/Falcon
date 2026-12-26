import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Version history's pictures over long random sessions: versions added, deleted, restored, renamed and re-keyed,
// relaunches, crashes part way through a cleanup, a missing, stale or damaged media-refs.json, and the release
// before it (tests/fixtures/history-before-media-refs.cjs, main's history.cjs at efc82fea) writing in between.
const require = createRequire(import.meta.url);
const NEW = require('../electron/history.cjs').createHistoryStore;
const OLD = require('./fixtures/history-before-media-refs.cjs').createHistoryStore;
type Store = ReturnType<typeof NEW>;

const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const PICS = Array.from({ length: 8 }, (_, i) => i.toString(16).padStart(64, 'd'));
const dataOf = (h: string) => `data:image/png;base64,${h.slice(-6)}`;

/** Each version's pictures, read from its blob on disk: not through the store under test. */
async function versionRefs(dir: string) {
  const out: { key: string; id: string; refs: string[] }[] = [];
  for (const key of await fsp.readdir(path.join(dir, 'docs')).catch(() => [] as string[])) {
    let meta;
    try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'docs', key, 'meta.json'), 'utf8')); } catch { continue; }
    for (const v of meta.versions) {
      const gz = await fsp.readFile(path.join(dir, 'docs', key, 'blobs', `${v.hash}.json.gz`));
      out.push({ key, id: v.id, refs: JSON.parse(zlib.gunzipSync(gz).toString('utf8')).mediaRefs });
    }
  }
  return out;
}
const pics = async (dir: string, sub: string) =>
  new Set((await fsp.readdir(path.join(dir, sub)).catch(() => [] as string[])).filter((f) => f.endsWith('.bin')).map((f) => f.slice(0, -4)));

describe('version history pictures over random sessions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('every picture a version or an open doc uses stays, and unused ones go, whatever happens in between', async () => {
    const ops: Record<string, number> = {};
    for (let seed = 1; seed <= 6; seed++) {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'falcon-gcr-'));
      const rand = rng(seed);
      const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
      const solo = seed > 4; // one doc past 50 versions, so snapshots prune
      const create = (impl: 'new' | 'old') => (impl === 'new' ? NEW(dir, { purgeDelayMs: 2 ** 30 }) : OLD(dir));
      let impl: 'new' | 'old' = 'new';
      let store: Store = create('new');
      let sent = new Set<string>(); // the page sends a picture's data once per launch
      const open = new Map<string, Set<string>>(solo ? [['f_a', new Set()]] : [['f_a', new Set()], ['f_b', new Set()], ['u_c', new Set()]]);
      let ts = 1_700_000_000_000;
      let oldRefsFile: string | null = null;
      const relaunch = async (to: 'new' | 'old') => {
        await store.drain(0);
        impl = to;
        store = create(to);
        sent = new Set();
      };
      const snapshot = async (key: string, refs: string[], kind: string, have: Record<string, string> = {}) => {
        const media: Record<string, string> = {};
        for (const h of refs) {
          if (impl === 'old' || !sent.has(h)) { // the older release is a launch of its own: it sends everything once
            const d = have[h] ?? (open.get(key)?.has(h) ? dataOf(h) : undefined);
            if (d) { media[h] = d; sent.add(h); }
          }
        }
        ts += Math.floor(rand() * 20 * 60_000) + 1000;
        const doc = { type: 'doc', content: [{ type: 'text', text: `${seed}.${ts}` }] };
        const base = { docKey: key, kind, ts, words: 1, paras: 1, mediaRefs: refs, media, ...(kind === 'named' ? { name: 'n' } : {}) };
        if (rand() < 0.5) return store.snapshot({ ...base, doc });
        return store.snapshot({ ...base, doc: null, json: [Buffer.from(`{"doc":${JSON.stringify(doc).slice(0, -1)}`), Buffer.from(`},"mediaRefs":${JSON.stringify(refs)}}`)] });
      };

      for (let step = 0; step < (solo ? 320 : 220); step++) {
        const keys = [...open.keys()];
        const key = pick(keys);
        const r = rand();
        let op: string;
        if (r < 0.14) {
          op = 'edit';
          const h = pick(PICS);
          const s = open.get(key)!;
          if (s.has(h)) s.delete(h); else s.add(h);
        } else if (r < 0.44) {
          op = 'snapshot';
          await snapshot(key, [...open.get(key)!], pick(['auto', 'auto', 'save', 'named']));
        } else if (r < 0.5) {
          op = 'restore';
          const vs = (await versionRefs(dir)).filter((v) => v.key === key);
          if (vs.length) {
            const v = pick(vs);
            const loaded = await store.load(key, v.id);
            open.set(key, new Set(v.refs)); // the doc now shows that version's pictures
            await snapshot(key, v.refs, 'restore', loaded?.media ?? {});
          }
        } else if (r < 0.62) {
          op = 'delete';
          const { versions } = await store.list(key);
          if (versions.length) await store.deleteVersion(key, pick(versions as { id: string }[]).id);
        } else if (r < 0.66) {
          op = 'rename';
          const { versions } = await store.list(key);
          if (versions.length) await store.rename(key, pick(versions as { id: string }[]).id, rand() < 0.5 ? 'x' : '');
        } else if (r < 0.69 && open.has('u_c')) {
          op = 'rekey'; // an untitled doc's first save, onto a file that may have history already
          open.delete('f_d');
          await store.rekey('u_c', 'f_d', { name: 'D' });
          open.set('f_d', open.get('u_c')!);
          open.set('u_c', new Set());
        } else if (r < 0.75) {
          op = 'relaunch';
          await relaunch('new');
          if (rand() < 0.5) await store._purgeAside();
        } else if (r < 0.8) {
          op = 'crash';
          let left = Math.floor(rand() * 8);
          const crash = (name: 'rename' | 'rm' | 'writeFile' | 'appendFile' | 'copyFile') => {
            const real = (fsp[name] as (...a: unknown[]) => Promise<unknown>).bind(fsp);
            vi.spyOn(fsp, name).mockImplementation((async (...a: unknown[]) => {
              if (left-- <= 0) throw new Error('crashed');
              return real(...a);
            }) as never);
          };
          for (const name of ['rename', 'rm', 'writeFile', 'appendFile', 'copyFile'] as const) crash(name);
          const { versions } = await store.list(key);
          const during = impl === 'new' && rand() < 0.3 ? store._purgeAside() : versions.length ? store.deleteVersion(key, pick(versions as { id: string }[]).id) : store.deleteDoc('u_probe');
          await during.catch(() => {});
          await store.drain(0).catch(() => {});
          vi.restoreAllMocks();
          await relaunch('new');
        } else if (r < 0.86) {
          op = 'refs-file';
          const file = path.join(dir, 'media-refs.json');
          const now = await fsp.readFile(file, 'utf8').catch(() => null);
          const how = rand();
          if (how < 0.25) await fsp.rm(file, { force: true });
          else if (how < 0.5 && oldRefsFile) await fsp.writeFile(file, oldRefsFile); // stale
          else if (how < 0.75 && now) { // wrong, with a good checksum: pictures in use look unused
            const { refs } = JSON.parse(now.slice(now.indexOf('\n') + 1));
            for (const h of Object.keys(refs)) refs[h] = refs[h].filter(() => rand() < 0.3);
            const body = JSON.stringify({ refs });
            await fsp.writeFile(file, `${createHash('sha256').update(body).digest('hex')}\n${body}`);
          }
          else if (now) { const i = Math.floor(rand() * now.length); await fsp.writeFile(file, now.slice(0, i) + (now[i] === 'd' ? 'e' : 'd') + now.slice(i + 1)); }
          if (now) oldRefsFile = now;
          await relaunch('new');
        } else if (r < 0.9) {
          op = 'older-release';
          await relaunch('old');
        } else if (r < 0.96) {
          op = 'cleanup';
          await store.deleteDoc('u_probe');
        } else {
          op = 'purge'; // as the timer does, part way through a launch
          if (impl === 'new') await store._purgeAside();
        }
        ops[op] = (ops[op] ?? 0) + 1;

        const at = `seed ${seed} step ${step} (${op}, ${impl})`;
        const versions = await versionRefs(dir);
        const avail = new Set([...(await pics(dir, 'media')), ...(await pics(dir, 'media-aside'))]);
        for (const v of versions) for (const h of v.refs) expect(avail.has(h), `${at}: ${v.key} ${v.id} lost ${h.slice(-6)}`).toBe(true);
        if (impl === 'new') {
          for (const [k, s] of open) for (const h of s) if (sent.has(h)) expect(avail.has(h), `${at}: open ${k} lost ${h.slice(-6)}`).toBe(true);
          for (const v of versions.filter(() => rand() < 0.1)) {
            const loaded = await store.load(v.key, v.id);
            expect(Object.keys(loaded.media).sort(), `${at}: load ${v.key} ${v.id}`).toEqual([...new Set(v.refs)].sort());
          }
        }
      }

      // the docs are closed: two launches later, with a cleanup in each, only what versions use is left
      await relaunch('new');
      await store.deleteDoc('u_probe');
      await relaunch('new');
      await store.deleteDoc('u_probe');
      await store._purgeAside();
      await store.drain(0);
      const used = new Set((await versionRefs(dir)).flatMap((v) => v.refs));
      expect([...(await pics(dir, 'media'))].sort(), `seed ${seed}: kept`).toEqual([...used].sort());
      expect([...(await pics(dir, 'media-aside'))], `seed ${seed}: aside`).toEqual([]);
      ops.maxVersions = Math.max(ops.maxVersions ?? 0, ...(await versionRefs(dir)).reduce((m, v) => (m.set(v.key, (m.get(v.key) ?? 0) + 1), m), new Map<string, number>()).values());
      await fsp.rm(dir, { recursive: true, force: true });
    }
    for (const op of ['snapshot', 'restore', 'delete', 'rename', 'rekey', 'relaunch', 'crash', 'refs-file', 'older-release', 'cleanup', 'purge']) expect(ops[op], op).toBeGreaterThan(5);
    expect(ops.maxVersions).toBeGreaterThan(50);
  }, 120_000);
});
