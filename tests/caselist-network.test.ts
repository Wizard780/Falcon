// @vitest-environment node
// Bad-network behaviour of the openCaselist wiki search and open-source downloads, against a real local HTTP server
// (never the live site).
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const caselist = require('../electron/debate/caselist.cjs');
const { searchWiki, cancelSearch, downloadOpenSource, resetRateLimiter } = caselist;
const { formatError } = require('../electron/debate/ipc.cjs');

// The app gives each openCaselist read 20 s. The tests pass a shorter limit through the same code path.
const LIMIT_MS = 300;

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

let server: http.Server;
let base = '';
let sockets: Set<Socket>;
let requests: string[];
let handler: Handler;
let closed: number;

beforeEach(async () => {
  resetRateLimiter();
  requests = [];
  sockets = new Set();
  closed = 0;
  handler = (_req, res) => res.end('[]');
  server = http.createServer((req, res) => {
    requests.push(req.url || '');
    res.on('close', () => { closed++; });
    handler(req, res);
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  cancelSearch();
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
});

const fetchImpl = (u: string, init: RequestInit = {}) => fetch(String(u).replace('https://api.opencaselist.com/v1', base), init);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Settles with what the promise did, or 'still waiting' after ms. */
const within = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([
    p.then((v) => ({ v }), (e: Error) => ({ e })),
    sleep(ms).then(() => 'still waiting' as const),
  ]);

const ROWS = Array.from({ length: 40 }, (_, i) => ({ type: 'file', download_path: `hspf26/School/Team/File${i}.docx`, title: `File ${i}` }));
const stallAfterHeaders: Handler = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  const body = JSON.stringify(ROWS);
  res.write(body.slice(0, body.length >> 1)); // half the reply, then silence
};
const answer: Handler = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(ROWS));
};

const search = (query = 'nuclear deterrence') =>
  searchWiki('tok', { query, caselists: ['hspf26'], includeLocal: false }, { fetchImpl, timeoutMs: LIMIT_MS });

describe('wiki search when openCaselist stalls after the headers', () => {
  it('fails at the time limit with the usual error instead of waiting forever', async () => {
    handler = stallAfterHeaders;
    const t0 = Date.now();
    const r = await within(search(), LIMIT_MS * 6);
    expect(r).not.toBe('still waiting');
    expect(Date.now() - t0).toBeLessThan(LIMIT_MS * 3);
    expect('e' in (r as object)).toBe(true);
    expect(formatError((r as { e: Error }).e).error).toBe('request_failed');
  });

  it('a second click joins the search, both end when it fails, and the next search asks again', async () => {
    handler = stallAfterHeaders;
    const first = within(search(), LIMIT_MS * 6);
    await sleep(LIMIT_MS / 2);
    const second = within(search(), LIMIT_MS * 6);
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).not.toBe('still waiting');
    expect(r2).not.toBe('still waiting');
    expect(requests).toHaveLength(1); // the second click joined the first

    handler = answer;
    const third = await within(search(), LIMIT_MS * 6);
    expect(requests).toHaveLength(2); // not joined to the failed one
    expect((third as { v: { hits: unknown[] } }).v.hits).toHaveLength(ROWS.length);
  });

  it('a search stopped while its reply stalled ends as stopped by the time limit, not never', async () => {
    handler = stallAfterHeaders;
    const t0 = Date.now();
    const p = within(search(), LIMIT_MS * 6);
    await sleep(LIMIT_MS / 3);
    expect(cancelSearch()).toBe(true);
    const r = await p;
    expect(r).not.toBe('still waiting');
    expect(Date.now() - t0).toBeLessThan(LIMIT_MS * 2);
    expect((r as { v: { stopped: boolean } }).v.stopped).toBe(true);
  });

  it('Stop while the last reply is still arriving lets it finish and saves it, as on main', async () => {
    const body = JSON.stringify(ROWS);
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write(body.slice(0, body.length >> 1));
      setTimeout(() => res.end(body.slice(body.length >> 1)), LIMIT_MS / 2);
    };
    const saved = new Map<string, unknown>();
    const store = {
      getCache: async (kind: string, key: string) => saved.get(`${kind}:${key}`) ?? null,
      setCache: async (kind: string, key: string, val: unknown) => { saved.set(`${kind}:${key}`, val); },
    };
    const run = () => searchWiki('tok', { query: 'nuclear deterrence', caselists: ['hspf26'], includeLocal: false }, { store, fetchImpl, timeoutMs: LIMIT_MS });
    const first = run();
    await sleep(LIMIT_MS / 4);
    expect(cancelSearch()).toBe(true);
    await first;
    // The same search again comes from the saved result: no second request, which would spend one of 4 searches a minute.
    const again = await run();
    expect(requests).toHaveLength(1);
    expect(again.fromCache).toBe(true);
    expect(again.hits).toHaveLength(ROWS.length);
  });

  it('a reply that keeps trickling in for far longer than the limit still works', async () => {
    const body = JSON.stringify(ROWS);
    const pieces = 20;
    const step = Math.ceil(body.length / pieces);
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      let at = 0;
      const tick = () => {
        if (res.destroyed) return;
        res.write(body.slice(at, at + step));
        at += step;
        if (at < body.length) setTimeout(tick, LIMIT_MS / 4);
        else res.end();
      };
      tick();
    }; // 20 pieces, one every quarter limit: about 5 limits in all
    const t0 = Date.now();
    const r = await search();
    expect(Date.now() - t0).toBeGreaterThan(LIMIT_MS * 3);
    expect(r.hits).toHaveLength(ROWS.length);
    expect(r.hits[ROWS.length - 1].path).toBe(ROWS[ROWS.length - 1].download_path);
  });

  it('a reply that goes silent after several pieces fails about one limit after its last byte', async () => {
    const body = JSON.stringify(ROWS);
    let lastByte = 0;
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      let n = 0;
      const tick = () => {
        if (res.destroyed) return;
        res.write(body.slice(n * 50, n * 50 + 50));
        lastByte = Date.now();
        if (++n < 8) setTimeout(tick, LIMIT_MS / 3); // 8 pieces over more than 2 limits, then silence
      };
      tick();
    };
    const r = await within(search(), LIMIT_MS * 10);
    expect(r).not.toBe('still waiting');
    const after = Date.now() - lastByte;
    expect(after).toBeGreaterThanOrEqual(LIMIT_MS - 20);
    expect(after).toBeLessThan(LIMIT_MS * 2);
    expect(formatError((r as { e: Error }).e).error).toBe('request_failed');
  });

  it('a search that never gets a reply fails at the limit', async () => {
    handler = () => {}; // never answers
    const t0 = Date.now();
    const r = await within(search(), LIMIT_MS * 6);
    expect(r).not.toBe('still waiting');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(LIMIT_MS - 20);
    expect(Date.now() - t0).toBeLessThan(LIMIT_MS * 2);
    expect(formatError((r as { e: Error }).e).error).toBe('request_failed');
  });

  it('a reply that arrives slowly but within the limit still works', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const body = JSON.stringify(ROWS);
      res.write(body.slice(0, 10));
      setTimeout(() => res.end(body.slice(10)), LIMIT_MS / 3);
    };
    const r = await search();
    expect(r.hits).toHaveLength(ROWS.length);
  });
});

/** Sends size bytes in chunk-sized pieces, one every gapMs; stops sending (without closing) after stopAt bytes. */
function trickle(size: number, chunk: number, gapMs: number, stopAt = Infinity): Handler {
  return (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(size),
      'Content-Disposition': 'attachment; filename="Big.docx"',
    });
    let sent = 0;
    const tick = () => {
      if (res.destroyed) return;
      if (sent >= stopAt) return; // stall: the connection stays open, nothing more comes
      const n = Math.min(chunk, size - sent);
      res.write(Buffer.alloc(n, sent % 251));
      sent += n;
      if (sent < size) setTimeout(tick, gapMs);
      else res.end();
    };
    tick();
  };
}

const download = () => downloadOpenSource('tok', 'hspf26/School/Team/Big.docx', { fetchImpl, timeoutMs: LIMIT_MS });

describe('open-source download on slow or dropped wifi', () => {
  it('finishes a download that takes far longer than the limit while bytes keep coming', async () => {
    const size = 200_000;
    handler = trickle(size, 10_000, LIMIT_MS / 4); // 20 chunks: about 5 limits in all
    const t0 = Date.now();
    const r = await download();
    expect(Date.now() - t0).toBeGreaterThan(LIMIT_MS * 3);
    expect(r.filename).toBe('Big.docx');
    expect(r.data).toBeInstanceOf(Uint8Array);
    expect(r.data.byteLength).toBe(size);
    expect(r.data[0]).toBe(0);
    expect(r.data[size - 1]).toBe(190_000 % 251);
  });

  it('fails with the usual error when the download stalls half way, and drops the connection', async () => {
    handler = trickle(200_000, 10_000, 10, 100_000);
    const t0 = Date.now();
    const r = await within(download(), LIMIT_MS * 6);
    expect(r).not.toBe('still waiting');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(LIMIT_MS);
    expect(Date.now() - t0).toBeLessThan(LIMIT_MS * 3);
    expect(formatError((r as { e: Error }).e).error).toBe('request_failed');
    await sleep(50);
    expect(closed).toBe(1);
  });

  it('fails at the limit when no reply comes at all', async () => {
    handler = () => {}; // never answers
    const t0 = Date.now();
    const r = await within(download(), LIMIT_MS * 6);
    expect(r).not.toBe('still waiting');
    expect(Date.now() - t0).toBeLessThan(LIMIT_MS * 3);
    expect(formatError((r as { e: Error }).e).error).toBe('request_failed');
  });

  it('keeps the HTTP error code', async () => {
    handler = (_req, res) => { res.statusCode = 404; res.end('nope'); };
    await expect(download()).rejects.toThrow('download_http_404');
  });

  it('reads a reply without a body stream the old way', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const plain = async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-disposition': 'attachment; filename="Small.docx"' }),
      arrayBuffer: async () => bytes.buffer,
    });
    const r = await downloadOpenSource('tok', 'hspf26/A/B/Small.docx', { fetchImpl: plain });
    expect(r.filename).toBe('Small.docx');
    expect(Array.from(r.data)).toEqual([1, 2, 3]);
  });
});
