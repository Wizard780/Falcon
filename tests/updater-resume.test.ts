// @vitest-environment node
// The updater's installer download on bad networks, against a local release server and a fake Electron.
// A dropped or silent download keeps its bytes and the next check asks for the rest; the whole file is checked before
// it's ever offered, and anything odd (a server that ignores Range, 416, another release, a bad partial) starts over.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const SIZE = 256 * 1024;
const NAME = `Falcon-9.9.9-${process.arch}.dmg`;
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

type Req = { url: string; range?: string; ifRange?: string };
type Serve = { blob: Buffer; etag?: string; dropAt?: number; stallAt?: number; stallHeaders?: boolean; ignoreRange?: boolean; extra?: number; plan?: (number | 'kill' | null)[]; pauseAt?: [number, number]; onRange?: (res: http.ServerResponse, from: number) => void };

let server: http.Server, base = '', ud = '', reqs: Req[] = [], served = 0, serve: Serve;
let events: ({ state: string; done?: number } | null)[] = [];
let handlers: Record<string, () => Promise<string>> = {};
const realPlatform = process.platform;
const dirOf = () => path.join(ud, 'updates', '9.9.9');
const part = () => path.join(dirOf(), NAME + '.part');
const dmgs = () => reqs.filter((r) => r.url === '/dmg');

beforeEach(async () => {
  reqs = []; served = 0; events = []; handlers = {};
  serve = { blob: crypto.randomBytes(SIZE), etag: '"v1"' };
  ud = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-upd-'));
  server = http.createServer((req, res) => {
    reqs.push({ url: req.url!, range: req.headers.range, ifRange: req.headers['if-range'] as string | undefined });
    const { blob, etag } = serve;
    if (req.url === '/feed') {
      res.end(JSON.stringify({ tag_name: 'v9.9.9', published_at: '2026-12-01', body: '', html_url: base,
        assets: [{ name: NAME, size: blob.length, browser_download_url: `${base}/dmg` }, { name: 'SHA256SUMS.txt', browser_download_url: `${base}/sums` }] }));
      return;
    }
    if (req.url === '/sums') { res.end(`${sha(blob)}  ${NAME}\n`); return; }
    if (req.url !== '/dmg') { res.writeHead(404); res.end(); return; }
    if (serve.stallHeaders) return; // never answers
    const m = /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m && serve.onRange) { serve.onRange(res, Number(m[1])); return; } // a proxy with its own way with Range requests
    const useRange = m && !serve.ignoreRange && (!req.headers['if-range'] || req.headers['if-range'] === etag);
    let at = 0;
    const tag = etag ? { etag } : {};
    if (useRange && Number(m![1]) >= blob.length) { res.writeHead(416, { 'content-range': `bytes */${blob.length}` }); res.end(); return; }
    if (useRange) {
      at = Number(m![1]);
      res.writeHead(206, { ...tag, 'content-length': blob.length - at, 'content-range': `bytes ${at}-${blob.length - 1}/${blob.length}` });
    } else if (serve.extra) res.writeHead(200, tag); // no length: a body longer than the release says
    else res.writeHead(200, { ...tag, 'content-length': blob.length });
    const body = serve.extra ? Buffer.concat([blob, Buffer.alloc(serve.extra, 7)]) : blob;
    // plan: what each download in turn does: break off at a byte, die before any byte ('kill'), or finish (null)
    const step = serve.plan?.shift();
    if (step === 'kill') { res.destroy(); return; }
    const cut = step === null ? undefined : step ?? serve.dropAt ?? serve.stallAt;
    serve.dropAt = undefined; // only the first download breaks off
    const stall = serve.stallAt !== undefined; serve.stallAt = undefined;
    const chunk = body.subarray(at, cut !== undefined ? Math.max(at, cut) : body.length);
    served += chunk.length;
    if (serve.pauseAt && cut === undefined) { // goes quiet for a while, then sends the rest
      const [byte, ms] = serve.pauseAt;
      res.write(chunk.subarray(0, byte - at));
      setTimeout(() => res.end(chunk.subarray(byte - at)), ms);
      return;
    }
    if (cut === undefined) { res.end(chunk); return; }
    res.write(chunk, () => { if (!stall) setTimeout(() => res.destroy(), 20); }); // a stall just goes quiet
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.FALCON_UPDATE_FEED = `${base}/feed`;
  process.env.FALCON_UPDATE_IDLE_MS = '300';
  process.env.FALCON_UPDATE_WHOLE_MS = '0'; // only silence counts, unless a test gives the 20 minutes a length
  Object.defineProperty(process, 'platform', { value: 'darwin' }); // the .dmg is this machine's installer
  const app = { getVersion: () => '0.0.1', isPackaged: false, getPath: (k: string) => (k === 'userData' ? ud : '/nowhere/Falcon.app/Contents/MacOS/Falcon') };
  require.cache[require.resolve('electron')] = { exports: {
    app, shell: {}, net: { fetch: (u: string, init: RequestInit) => fetch(u, init) },
    ipcMain: { handle: (ch: string, fn: () => Promise<string>) => { handlers[ch] = fn; } },
    BrowserWindow: { getAllWindows: () => [{ webContents: { send: (_c: string, u: { state: string } | null) => events.push(u) } }] },
  } } as never;
  load();
});

/** A fresh updater, reading the environment again. */
function load() {
  delete require.cache[require.resolve('../electron/updater.cjs')];
  // start() schedules a check in 500 ms and every 4 hours: the tests run each check themselves
  const [st, si] = [globalThis.setTimeout, globalThis.setInterval];
  Object.assign(globalThis, { setTimeout: () => 0, setInterval: () => 0 });
  try { require('../electron/updater.cjs').start(); } finally { Object.assign(globalThis, { setTimeout: st, setInterval: si }); }
}

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  delete process.env.FALCON_UPDATE_FEED; delete process.env.FALCON_UPDATE_IDLE_MS; delete process.env.FALCON_UPDATE_WHOLE_MS;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(ud, { recursive: true, force: true });
});

/** One check, waited on until its download is ready or has failed. A ready installer is always the release's bytes. */
async function check() {
  const n = events.length;
  expect(await handlers['falcon:update-check']()).toBe('ready');
  for (let i = 0; i < 400; i++) {
    const last = events.at(-1);
    if (events.length > n && (last === null || last?.state === 'ready')) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const last = events.at(-1);
  if (last?.state === 'ready') expect(sha(fs.readFileSync(path.join(dirOf(), NAME)))).toBe(sha(serve.blob));
  return last === null ? 'failed' : last?.state;
}
/** A partial from an earlier try, with its note. */
function seed(bytes: Buffer, note: object | null = { sha: sha(serve.blob), size: SIZE, etag: '"v1"' }) {
  fs.mkdirSync(dirOf(), { recursive: true });
  fs.writeFileSync(part(), bytes);
  if (note) fs.writeFileSync(part() + '.json', JSON.stringify(note));
}

describe('update download on bad networks', () => {
  it('a good network takes one request for the installer, with no Range', async () => {
    expect(await check()).toBe('ready');
    expect(reqs.map((r) => r.url)).toEqual(['/feed', '/sums', '/dmg']);
    expect(dmgs()[0].range).toBeUndefined();
    expect(fs.readdirSync(dirOf())).toEqual([NAME]);
  });

  it('a dropped download continues where it stopped on the next check, fetching nothing twice', async () => {
    serve.dropAt = Math.round(SIZE * 0.6);
    expect(await check()).toBe('failed');
    expect(fs.statSync(part()).size).toBe(Math.round(SIZE * 0.6));
    const before = reqs.length;
    await new Promise((r) => setTimeout(r, 400)); // no retry of its own: it waits for the next check
    expect(reqs.length).toBe(before);
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => [r.range, r.ifRange])).toEqual([[undefined, undefined], [`bytes=${Math.round(SIZE * 0.6)}-`, '"v1"']]);
    expect(served).toBe(SIZE);
  });

  it('a download that goes quiet stops after the idle limit, keeps its bytes and continues', async () => {
    serve.stallAt = SIZE / 2;
    const t0 = Date.now();
    expect(await check()).toBe('failed');
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(fs.statSync(part()).size).toBe(SIZE / 2);
    expect(await check()).toBe('ready');
    expect(served).toBe(SIZE);
  });

  it('a server that never answers fails after the idle limit', async () => {
    serve.stallHeaders = true;
    const t0 = Date.now();
    expect(await check()).toBe('failed');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('a server that ignores Range sends it whole, and that is used from the start', async () => {
    serve.dropAt = SIZE / 2;
    expect(await check()).toBe('failed');
    serve.ignoreRange = true;
    expect(await check()).toBe('ready');
    expect(dmgs()[1].range).toBe(`bytes=${SIZE / 2}-`);
  });

  it('a 416 from the server starts over without Range in the same check', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    let first = true;
    server.prependListener('request', (req, res) => { // this once, the server can't give the range
      if (req.url === '/dmg' && req.headers.range && first) { first = false; res.writeHead(416); res.end(); res.end = () => res; res.writeHead = () => res; }
    });
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, undefined]);
  });

  it('a network that kills every range request gets a clean download after two tries', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    server.prependListener('request', (req, res) => { if (req.headers.range) { res.destroy(); res.writeHead = () => res; res.end = () => res; res.write = () => true; } });
    expect(await check()).toBe('failed');
    expect(fs.statSync(part()).size).toBe(SIZE / 2); // one miss may only be the wifi: the bytes stay
    expect(await check()).toBe('failed');
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, `bytes=${SIZE / 2}-`, undefined]);
  });

  it('a server that ignores Range and breaks off at the same byte every time falls back to a clean download, and finishes once it stops', async () => {
    const P = SIZE / 2;
    serve.ignoreRange = true;
    serve.plan = [P, P, P, P];
    for (let i = 0; i < 4; i++) expect(await check()).toBe('failed');
    // a 200 to a Range request shows this connection can't resume: what it got goes, and the next check asks plainly, as main
    expect(dmgs().map((r) => r.range)).toEqual([undefined, `bytes=${P}-`, undefined, `bytes=${P}-`]);
    expect(await check()).toBe('ready'); // the network got better: updates aren't blocked for good
    expect(dmgs().map((r) => r.range)).toHaveLength(5);
    expect(dmgs()[4].range).toBeUndefined();
  });

  it('a server that ignores Range but gets a little further each time finishes', async () => {
    serve.ignoreRange = true;
    serve.plan = [SIZE * 0.2, SIZE * 0.4, SIZE * 0.6, SIZE * 0.8].map(Math.round);
    for (let i = 0; i < 4; i++) expect(await check()).toBe('failed');
    expect(await check()).toBe('ready'); // on the fifth check, as main
    const R = (f: number) => `bytes=${Math.round(SIZE * f)}-`;
    expect(dmgs().map((r) => r.range)).toEqual([undefined, R(0.2), undefined, R(0.6), undefined]);
  });

  it('miss, progress, miss is not two misses in a row: the bytes stay', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    serve.plan = ['kill', SIZE * 0.75, 'kill', null];
    expect(await check()).toBe('failed');
    expect(await check()).toBe('failed');
    expect(fs.statSync(part()).size).toBe(SIZE * 0.75);
    expect(await check()).toBe('failed');
    expect(fs.statSync(part()).size).toBe(SIZE * 0.75); // one miss since the last progress: kept
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, `bytes=${SIZE / 2}-`, `bytes=${SIZE * 0.75}-`, `bytes=${SIZE * 0.75}-`]);
  });

  it('a whole download (200 to a Range request) with the wrong checksum downloads once and fails as main does', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    serve.ignoreRange = true;
    const real = serve.blob;
    server.prependListener('request', (req) => { serve.blob = req.url === '/dmg' ? crypto.randomBytes(SIZE) : real; });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    let calls: unknown[][] = [];
    try { expect(await check()).toBe('failed'); calls = [...log.mock.calls]; } finally { log.mockRestore(); }
    expect(dmgs()).toHaveLength(1);
    expect(calls).toEqual([['[falcon] update download failed:', `checksum mismatch for ${NAME}`]]);
    expect(fs.readdirSync(dirOf())).toEqual([]);
  });

  it('a real resume (206) with the wrong checksum starts clean once, in the same check', async () => {
    seed(Buffer.alloc(SIZE / 2, 1)); // the earlier bytes were bad; the server's rest is right
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, undefined]);
  });

  it('a proxy that ignores Range and breaks off at alternating points finishes on the second check, as main', async () => {
    serve.dropAt = SIZE / 2; // the first, plain download breaks off; later plain ones get through
    let n = 0;
    serve.onRange = (res) => { // Range requests get the whole file from byte 0, broken off at 64 KB or 128 KB in turn
      res.writeHead(200, { 'content-length': SIZE });
      res.write(serve.blob.subarray(0, n++ % 2 ? SIZE / 2 : SIZE / 4), () => setTimeout(() => res.destroy(), 20));
    };
    let checks = 0, state;
    do state = await check(); while (state !== 'ready' && ++checks < 7);
    expect(state).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([undefined, `bytes=${SIZE / 2}-`, undefined]); // the 200 kept nothing
  });

  it('a partial is resumed at most four times, then downloaded whole', async () => {
    seed(serve.blob.subarray(0, 1024));
    let next = 1024;
    serve.onRange = (res, from) => { // every resume gets a little further, then breaks off
      res.writeHead(206, { 'content-length': SIZE - from, 'content-range': `bytes ${from}-${SIZE - 1}/${SIZE}` });
      next = from + 1024;
      res.write(serve.blob.subarray(from, next), () => setTimeout(() => res.destroy(), 20));
    };
    for (let i = 0; i < 4; i++) expect(await check()).toBe('failed');
    expect(fs.existsSync(part())).toBe(false);
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([1024, 2048, 3072, 4096].map((n) => `bytes=${n}-`).concat([undefined as never]));
    expect(next).toBe(5120);
  });

  it('Falcon quitting while a proxy hangs on the Range request still counts as a try: the third launch asks plainly', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    process.env.FALCON_UPDATE_IDLE_MS = '60000'; // no try ends before Falcon quits
    let hung: () => void;
    serve.onRange = () => hung();
    for (let i = 0; i < 2; i++) {
      load();
      const asked = new Promise<void>((r) => { hung = r; });
      await handlers['falcon:update-check']();
      await asked; // and Falcon quits here: the next load() is a new launch
    }
    load();
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, `bytes=${SIZE / 2}-`, undefined]);
  });

  it('quitting partway through a 200 to a Range request: the next launch asks plainly', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    process.env.FALCON_UPDATE_IDLE_MS = '60000';
    load();
    serve.onRange = (res) => { res.writeHead(200, { 'content-length': SIZE }); res.write(serve.blob.subarray(0, SIZE / 4)); };
    await handlers['falcon:update-check']();
    await vi.waitFor(() => expect(fs.statSync(part()).size).toBe(SIZE / 4), { timeout: 5000 });
    load();
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, undefined]);
  });

  it('a note that cannot be updated: no resume, a plain download', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    fs.chmodSync(part() + '.json', 0o444);
    serve.onRange = (res) => { res.destroy(); };
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([undefined]);
  });

  // Whatever a proxy does to Range requests, plain requests that work finish the update within a few checks, as on main.
  const KINDS = ['206 drop', '206 nothing', '200 drop', '416', '500', 'bad range', 'silence'] as const;
  const rand = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  it.each(Array.from({ length: 40 }, (_, i) => i + 1))('random Range trouble, seed %i: done within five checks', async (seedN) => {
    const r = rand(seedN);
    seed(serve.blob.subarray(0, Math.floor(r() * (SIZE - 1)) + 1));
    const kinds: string[] = [];
    serve.onRange = (res, from) => {
      const kind = KINDS[Math.floor(r() * KINDS.length)];
      kinds.push(kind);
      const cut = (lo: number) => lo + Math.floor(r() * (SIZE - lo));
      const brk = () => setTimeout(() => res.destroy(), 20);
      if (kind === 'silence') return;
      if (kind === '416' || kind === '500') { res.writeHead(Number(kind)); res.end(); return; }
      if (kind === 'bad range') { res.writeHead(206, { 'content-range': `bytes 0-${SIZE - 1}/${SIZE}` }); res.end(serve.blob); return; }
      if (kind === '200 drop') { res.writeHead(200, { 'content-length': SIZE }); res.write(serve.blob.subarray(0, cut(0)), brk); return; }
      res.writeHead(206, { 'content-length': SIZE - from, 'content-range': `bytes ${from}-${SIZE - 1}/${SIZE}` });
      if (kind === '206 nothing') { res.flushHeaders(); brk(); return; }
      res.write(serve.blob.subarray(from, cut(from)), brk);
    };
    let checks = 0, state;
    do state = await check(); while (state !== 'ready' && ++checks < 5);
    expect({ state, kinds }).toMatchObject({ state: 'ready' });
  });

  it('a pause longer than the silence limit within the first 20 minutes waits, as main did', async () => {
    process.env.FALCON_UPDATE_WHOLE_MS = '1500'; // the 20 minutes, scaled
    load();
    serve.pauseAt = [SIZE / 2, 800]; // quiet for 800 ms, past the 300 ms silence limit
    expect(await check()).toBe('ready');
    expect(dmgs()).toHaveLength(1);
  });

  it('silence after the first 20 minutes still ends the try', async () => {
    process.env.FALCON_UPDATE_WHOLE_MS = '400';
    load();
    serve.stallAt = SIZE / 2;
    const t0 = Date.now();
    expect(await check()).toBe('failed');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(390);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(fs.statSync(part()).size).toBe(SIZE / 2);
  });

  it('an HTTP error to a Range request starts over with a plain request in the same check', async () => {
    seed(serve.blob.subarray(0, SIZE / 2));
    serve.onRange = (res) => { res.writeHead(500); res.end(); };
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, undefined]);
  });

  it('a 206 to a plain request is taken as main takes it: the size and checksum decide', async () => {
    server.prependListener('request', (req, res) => {
      if (req.url !== '/dmg' || req.headers.range) return;
      res.writeHead(206, { 'content-length': SIZE, 'content-range': `bytes 0-${SIZE - 1}/${SIZE}` });
      res.end(serve.blob);
      res.writeHead = () => res; res.end = () => res; res.write = () => true;
    });
    expect(await check()).toBe('ready');
    expect(dmgs()).toHaveLength(1);
  });

  it('a note that cannot be written does not stop the download', async () => {
    const real = fs.promises.writeFile;
    fs.promises.writeFile = ((f: string, ...a: unknown[]) => (String(f).endsWith('.part.json') ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) : (real as (...x: unknown[]) => Promise<void>)(f, ...a))) as typeof real;
    try { expect(await check()).toBe('ready'); } finally { fs.promises.writeFile = real; }
    expect(dmgs()).toHaveLength(1);
  });

  it('a changed release under the same name is never glued onto the old bytes', async () => {
    serve.dropAt = SIZE / 2;
    expect(await check()).toBe('failed');
    serve.blob = crypto.randomBytes(SIZE); // same name and size, new build, new checksum
    serve.etag = '"v2"';
    expect(await check()).toBe('ready');
    expect(dmgs()[1].range).toBeUndefined(); // the partial's note names the old checksum
  });

  it('a file the server changed (new ETag) is sent whole for If-Range, and that is used from the start', async () => {
    serve.dropAt = SIZE / 2;
    expect(await check()).toBe('failed');
    serve.etag = '"v2"';
    expect(await check()).toBe('ready');
    expect(dmgs()[1]).toMatchObject({ range: `bytes=${SIZE / 2}-`, ifRange: '"v1"' });
    expect(served).toBe(SIZE * 1.5);
  });

  it('without an ETag, a partial from another release (checksum changed) is never continued', async () => {
    serve.etag = undefined;
    serve.dropAt = SIZE / 2;
    expect(await check()).toBe('failed');
    serve.blob = crypto.randomBytes(SIZE);
    expect(await check()).toBe('ready');
    expect(dmgs()[1].range).toBeUndefined();
  });

  it('a damaged ETag in the note is left out, and the partial still continues', async () => {
    seed(serve.blob.subarray(0, SIZE / 2), { sha: sha(serve.blob), size: SIZE, etag: '"v1"\r\nX-Evil: 1' });
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => [r.range, r.ifRange])).toEqual([[`bytes=${SIZE / 2}-`, undefined]]);
  });

  it('a partial longer than the file starts over without asking for a range', async () => {
    seed(Buffer.concat([serve.blob, Buffer.alloc(10)]));
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([undefined]);
  });

  it('a corrupt partial fails the checksum, is thrown away and downloads clean once', async () => {
    seed(Buffer.alloc(SIZE / 2, 1));
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([`bytes=${SIZE / 2}-`, undefined]);
    expect(fs.readdirSync(dirOf())).toEqual([NAME]);
  });

  it('a whole but corrupt partial is checked without a request, then downloads clean once', async () => {
    seed(Buffer.alloc(SIZE, 1));
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([undefined]);
  });

  it('a clean download with the wrong checksum is thrown away and waits for the next check', async () => {
    const real = serve.blob;
    server.prependListener('request', (req) => { if (req.url === '/sums') serve.blob = real; });
    server.prependListener('request', (req) => { if (req.url === '/dmg') serve.blob = crypto.randomBytes(SIZE); });
    expect(await check()).toBe('failed');
    expect(dmgs()).toHaveLength(1);
    expect(fs.readdirSync(dirOf())).toEqual([]);
  });

  it('a body longer than the release says is cut off and thrown away', async () => {
    serve.extra = 64 * 1024;
    expect(await check()).toBe('failed');
    expect(fs.readdirSync(dirOf())).toEqual([]);
  });

  it('a full disk throws the partial away, and the next check starts clean', async () => {
    const real = fs.createWriteStream;
    fs.createWriteStream = ((p: string, o: object) => {
      const s = real(p, o);
      s._write = (_c: unknown, _e: unknown, cb: (e: Error) => void) => cb(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' }));
      return s;
    }) as typeof fs.createWriteStream;
    try { expect(await check()).toBe('failed'); } finally { fs.createWriteStream = real; }
    expect(fs.readdirSync(dirOf())).toEqual([]);
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([undefined, undefined]);
  });

  it('partials from older versions and older Falcons are cleaned up, not continued', async () => {
    fs.mkdirSync(path.join(ud, 'updates', '9.9.8'), { recursive: true });
    fs.writeFileSync(path.join(ud, 'updates', '9.9.8', 'Falcon-9.9.8.dmg.part'), Buffer.alloc(1000));
    seed(serve.blob.subarray(0, SIZE / 2), null); // today's Falcon leaves no note
    expect(await check()).toBe('ready');
    expect(dmgs().map((r) => r.range)).toEqual([undefined]);
    expect(fs.readdirSync(path.join(ud, 'updates'))).toEqual(['9.9.9']);
  });

  it('two windows checking at once download it once', async () => {
    const [a, b] = await Promise.all([handlers['falcon:update-check'](), handlers['falcon:update-check']()]);
    expect([a, b]).toEqual(['ready', 'ready']);
    expect(await check()).toBe('ready');
    expect(dmgs()).toHaveLength(1);
  });
});
