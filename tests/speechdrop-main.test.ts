// @vitest-environment node
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain .mjs test helper
import { startMock } from './speechdrop-mock.mjs';

// electron/speechdrop.cjs against the local stand-in, with real HTTP: cookies, XSRF tokens, redirects, multipart
const require = createRequire(import.meta.url);
const sdm = require('../electron/speechdrop.cjs');

type Mock = Awaited<ReturnType<typeof startMock>>;
let mock: Mock;
let sd: ReturnType<typeof sdm.createSpeechDrop>;
beforeAll(async () => {
  mock = await startMock();
  sd = sdm.createSpeechDrop({ base: mock.url, media: `${mock.url}/media/uploads/` });
});
afterAll(() => mock.close());

describe('SpeechDrop engine', () => {
  it('joins a room: its decoded name and files, newest first, deleted slots dropped', async () => {
    mock.seed('jn1234', 'Round 3 <Flight A> & "B"', [{ name: 'a.docx' }, { name: 'b.pdf' }, { name: 'c.txt' }]);
    mock.rooms.get('jn1234').files[1] = null;
    const r = await sd.room('jn1234');
    expect(r.name).toBe('Round 3 <Flight A> & "B"');
    expect(r.files.map((f: { index: number; name: string }) => [f.index, f.name])).toEqual([[2, 'c.txt'], [0, 'a.docx']]);
    expect(r.files[0].ctime).toBeGreaterThan(0);
  });

  it('a code with no room is no_room; a bad code never leaves the app', async () => {
    await expect(sd.room('nope99')).rejects.toThrow('no_room');
    await expect(sd.list('nope99')).rejects.toThrow('no_room');
    const n = mock.log.length;
    await expect(sd.room('ab/../x')).rejects.toThrow('bad_room');
    expect(mock.log.length).toBe(n);
  });

  it('makes a room and lands in it', async () => {
    const code = await sd.make('  Doubles Flight B  ');
    expect(code).toMatch(/^rm\d{4}$/);
    expect((await sd.room(code)).name).toBe('Doubles Flight B');
    await expect(sd.make('   ')).rejects.toThrow('bad_name');
    await expect(sd.make('x'.repeat(61))).rejects.toThrow('bad_name');
  });

  it('uploads with the page token, returns the slot it took, and deletes it', async () => {
    mock.seed('up1234', 'Uploads', [{ name: 'theirs.docx' }]);
    const up = await sd.upload({ room: 'up1234', name: '1AC.docx', bytes: Buffer.from('hello') });
    expect(up.index).toBe(1);
    expect(up.files[0]).toMatchObject({ index: 1, name: '1AC.docx' });
    expect(mock.rooms.get('up1234').files[1].bytes.toString()).toBe('hello');
    const left = await sd.remove('up1234', 1);
    expect(left.map((f: { name: string }) => f.name)).toEqual(['theirs.docx']);
    expect(mock.rooms.get('up1234').files[1]).toBeNull();
  });

  it('upload checks size and type before sending, and passes SpeechDrop\'s own refusals on', async () => {
    const n = mock.log.length;
    await expect(sd.upload({ room: 'up1234', name: 'big.docx', bytes: Buffer.alloc(sdm.MAX_BYTES + 1) })).rejects.toThrow('too_large');
    await expect(sd.upload({ room: 'up1234', name: 'virus.exe', bytes: Buffer.from('x') })).rejects.toThrow('bad_type');
    expect(mock.log.length).toBe(n);
    await expect(sd.upload({ room: 'zz9999', name: 'a.docx', bytes: Buffer.from('x') })).rejects.toThrow('no_room');
  });

  it('a write without the matching token is refused (the stand-in checks it like SpeechDrop)', async () => {
    const res = await fetch(`${mock.url}/makeroom`, { method: 'POST', body: new URLSearchParams({ name: 'x' }), redirect: 'manual' });
    expect(res.status).toBe(403);
  });

  it('downloads the bytes in a slot', async () => {
    mock.seed('dl1234', 'Down', [{ name: 'Neg 1NC.docx', bytes: 'neg doc' }]);
    expect((await sd.download({ room: 'dl1234', index: 0, name: 'Neg 1NC.docx' })).toString()).toBe('neg doc');
    await expect(sd.download({ room: 'dl1234', index: 3, name: 'x.docx' })).rejects.toThrow('download_failed');
  });

  it('unreachable SpeechDrop says so', async () => {
    const off = sdm.createSpeechDrop({ base: 'http://127.0.0.1:9', timeoutMs: 2000 });
    await expect(off.room('abc123')).rejects.toThrow('unreachable');
  });
});

describe('files on disk', () => {
  it('saveUnique reuses an identical file and numbers a different one; refuses path names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sd-'));
    const a = await sdm.saveUnique(dir, 'x.docx', Buffer.from('1'));
    expect(await sdm.saveUnique(dir, 'x.docx', Buffer.from('1'))).toBe(a);
    expect(await sdm.saveUnique(dir, 'x.docx', Buffer.from('2'))).toBe(join(dir, 'x (2).docx'));
    await expect(sdm.saveUnique(dir, '../x.docx', Buffer.from('1'))).rejects.toThrow('bad_name');
    expect(sdm.safeName('Round 3: A/B?')).toBe('Round 3- A-B-');
    const long = `${'Aff '.repeat(40)}1AC.docx`;
    expect(sdm.safeName(long).endsWith('.docx')).toBe(true);
    expect(sdm.safeName(long).length).toBeLessThanOrEqual(120);
    expect(sdm.safeName('CON.txt')).toBe('_CON.txt');
    expect(sdm.safeName('notes. ')).toBe('notes');
  });

  it('the zip holds each file once, under unique names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdz-'));
    const out = await sdm.freeName(dir, 'Room.zip');
    const z = await sdm.createZipWriter(out);
    await z.add('a.docx', Buffer.from('one'));
    await z.add('a.docx', Buffer.from('two'));
    await z.close();
    const buf = readFileSync(out);
    expect(buf.includes(Buffer.from('a (2).docx'))).toBe(true);
    expect(buf.readUInt16LE(buf.length - 22 + 10)).toBe(2); // entries in the end record
    expect(readdirSync(dir)).toEqual(['Room.zip']);
  });
});

describe('live list', () => {
  it('takes pushes from the socket, and polls once it drops', async () => {
    vi.useFakeTimers();
    const sockets: FakeWS[] = [];
    class FakeWS {
      sent: string[] = [];
      onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void; onerror?: () => void;
      constructor() { sockets.push(this); }
      send(s: string) { this.sent.push(s); }
      close() { this.onclose?.(); }
    }
    const updates: { files: { name: string }[]; live: boolean }[] = [];
    const list = vi.fn(async () => [{ index: 0, name: 'polled.docx', ctime: 1 }]);
    const w = sdm.createWatcher({ list, onFiles: (u: never) => updates.push(u), WebSocketImpl: FakeWS, pollMs: 5000, reconnectMs: 1000 });
    w.watch('ab1234');
    sockets[0].onopen!();
    expect(JSON.parse(sockets[0].sent[0])).toEqual({ type: 'register', address: 'speechdrop.room.ab1234' });
    sockets[0].onmessage!({ data: JSON.stringify({ type: 'rec', body: JSON.stringify([{ name: 'a.docx', ctime: 1 }, null, { name: 'b.docx', ctime: 2 }]) }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(updates.length).toBe(1); // going live is one update, with the list: never an empty one first
    expect(updates.at(-1)).toEqual({ room: 'ab1234', files: [{ index: 2, name: 'b.docx', ctime: 2 }, { index: 0, name: 'a.docx', ctime: 1 }], live: true });
    expect(list).not.toHaveBeenCalled(); // live: no polling
    sockets[0].onclose!();
    expect(updates.at(-1)!.live).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(list).toHaveBeenCalled();
    expect(updates.at(-1)!.files[0].name).toBe('polled.docx');
    expect(sockets.length).toBe(2); // and it tries the socket again
    w.stop();
    const n = updates.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(updates.length).toBe(n); // stopped means quiet
    vi.useRealTimers();
  });
});

// A download over slow wifi, on the fake clock: the reply after `headersMs` (never, if Infinity), then 1 KB every `everyMs`,
// `chunks` in all, going silent after `stallAfter` of them. Aborting the request's signal fails it, as fetch does.
function slowFetch({ chunks, everyMs, headersMs = 300, stallAfter = Infinity }: { chunks: number; everyMs: number; headersMs?: number; stallAfter?: number }) {
  return (_url: string, init: { signal: AbortSignal }) => new Promise<Response>((resolve, reject) => {
    const sig = init.signal;
    const aborted = () => new DOMException('aborted', 'AbortError');
    if (sig.aborted) { reject(aborted()); return; }
    sig.addEventListener('abort', () => reject(aborted()), { once: true });
    if (headersMs === Infinity) return;
    setTimeout(() => {
      let sent = 0;
      let t: ReturnType<typeof setInterval>;
      resolve(new Response(new ReadableStream({
        start(c) {
          sig.addEventListener('abort', () => { clearInterval(t); try { c.error(aborted()); } catch { /* closed */ } }, { once: true });
          t = setInterval(() => {
            if (sent >= stallAfter) return;
            c.enqueue(new Uint8Array(1024).fill(sent % 256)); sent++;
            if (sent === chunks) { clearInterval(t); c.close(); }
          }, everyMs);
        },
      })));
    }, headersMs);
  });
}

describe('downloads on slow wifi', () => {
  // AbortSignal.timeout runs on the real clock; make it run on the fake one, so a whole-transfer limit would show here too
  const fakeClock = () => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      const ac = new AbortController();
      setTimeout(() => ac.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return ac.signal;
    });
  };
  const after = async <T,>(p: Promise<T>, ms: number) => {
    const settled = p.then((v) => ({ ok: true as const, v }), (e: Error) => ({ ok: false as const, error: e.message }));
    await vi.advanceTimersByTimeAsync(ms);
    return settled;
  };
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('a file that keeps arriving finishes, however long it takes (10 MB at 1 Mbit/s is about 80 s)', async () => {
    fakeClock();
    const s = sdm.createSpeechDrop({ media: 'http://sd.test/', fetchImpl: slowFetch({ chunks: 100, everyMs: 1000 }) as never });
    const r = await after(s.download({ room: 'ab1234', index: 0, name: 'Big.docx' }) as Promise<Buffer>, 110_000);
    expect(r.ok).toBe(true);
    if (r.ok) { expect(r.v.length).toBe(100 * 1024); expect(r.v[99 * 1024]).toBe(99); }
  });

  it('a reply that never comes, or a file that stops arriving, still fails after 60 s of nothing', async () => {
    fakeClock();
    const hole = sdm.createSpeechDrop({ media: 'http://sd.test/', fetchImpl: slowFetch({ chunks: 10, everyMs: 1000, headersMs: Infinity }) as never });
    let done = false;
    const p1 = hole.download({ room: 'ab1234', index: 0, name: 'a.docx' }).catch((e: Error) => e.message).finally(() => { done = true; });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(done).toBe(false); // still waiting at 59 s
    await vi.advanceTimersByTimeAsync(2000);
    expect(done).toBe(true);
    expect(await p1).toBe('download_failed');
    const stall = sdm.createSpeechDrop({ media: 'http://sd.test/', fetchImpl: slowFetch({ chunks: 100, everyMs: 1000, stallAfter: 30 }) as never });
    const p2 = stall.download({ room: 'ab1234', index: 0, name: 'a.docx' });
    expect(await after(p2, 30_300 + 61_000)).toEqual({ ok: false, error: 'download_failed' });
  });
});

describe('live list, socket gone quiet', () => {
  class QuietWS {
    static all: QuietWS[] = [];
    sent: string[] = [];
    closed = false;
    onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void; onerror?: () => void;
    constructor() { QuietWS.all.push(this); }
    send(s: string) { this.sent.push(s); }
    close() { this.closed = true; }
    say(entries: unknown[]) { this.onmessage!({ data: JSON.stringify({ type: 'rec', body: JSON.stringify(entries) }) }); }
  }
  const A = [{ name: 'a.docx', ctime: 1 }];
  const AB = [{ name: 'a.docx', ctime: 1 }, { name: 'b.docx', ctime: 2 }];
  type U = { files: { name: string }[]; live: boolean };
  const start = (list: () => Promise<unknown>) => {
    vi.useFakeTimers();
    QuietWS.all = [];
    const updates: U[] = [];
    const w = sdm.createWatcher({ list: vi.fn(list), onFiles: (u: never) => updates.push(u), WebSocketImpl: QuietWS, pollMs: 5000, reconnectMs: 1000, checkMs: 30_000 });
    w.watch('ab1234');
    QuietWS.all[0].onopen!();
    QuietWS.all[0].say(A);
    return { w, updates };
  };
  afterEach(() => vi.useRealTimers());

  it('an upload the socket never says shows within 30 s, and the socket is replaced', async () => {
    let room = A;
    const { w, updates } = start(async () => sdm.parseIndex(room));
    await vi.advanceTimersByTimeAsync(0);
    expect(updates.at(-1)).toMatchObject({ live: true, files: [{ name: 'a.docx' }] });
    room = AB; // uploaded, and the socket stays silent
    await vi.advanceTimersByTimeAsync(30_000);
    expect(updates.some((u) => u.files.length === 2)).toBe(true);
    expect(updates.at(-1)!.live).toBe(false);
    expect(QuietWS.all[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(QuietWS.all.length).toBe(2); // connecting again
    // while that socket says nothing, the list is polled as before (and still shows the upload)
    room = [...AB, { name: 'c.docx', ctime: 3 }];
    await vi.advanceTimersByTimeAsync(5000);
    expect(updates.at(-1)).toMatchObject({ live: false, files: [{ name: 'c.docx' }, { name: 'b.docx' }, { name: 'a.docx' }] });
    QuietWS.all[1].onopen!();
    QuietWS.all[1].say([...AB, { name: 'c.docx', ctime: 3 }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(updates.at(-1)!.live).toBe(true);
    w.stop();
  });

  it('a list that matches the socket changes nothing, and a socket that spoke meanwhile wins', async () => {
    let answer: (v: unknown) => void = () => {};
    let calls = 0;
    const { w, updates } = start(() => { calls++; return calls === 1 ? Promise.resolve(sdm.parseIndex(A)) : new Promise((ok) => { answer = ok; }); });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(1);
    expect(updates.length).toBe(1);
    expect(QuietWS.all.length).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000); // the next check is slow to answer...
    QuietWS.all[0].say(A); // ...and the socket speaks meanwhile
    answer(sdm.parseIndex(AB));
    await vi.advanceTimersByTimeAsync(0);
    expect(QuietWS.all[0].closed).toBe(false);
    expect(updates.length).toBe(1);
    w.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toBe(2); // stopped means no more checks
  });
});
