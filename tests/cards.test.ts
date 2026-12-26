// Search cards: the main-process index (electron/cards.cjs) and finding a hit in the opened file.
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { docToDocx } from '../src/docx/export';
import { docxToDoc } from '../src/docx/import';
import { levelOf } from '../src/editor/schema';
import { cardContent, findCard, shortCite } from '../src/ui/card-search';
import { make } from './helpers';

const req = createRequire(import.meta.url);
const { parseDocx, createCardIndex } = req('../electron/cards.cjs');
const { parseDocxFile } = req('../electron/cards-parse.cjs');
const CS = req('../electron/card-search.cjs');
const { rank } = req('./cards-reference.cjs');

const FILE = make([
  ['pocket', '1AC'],
  ['hat', 'Advantage One'],
  ['block', 'Warming'],
  ['tag', 'Warming causes extinction'],
  ['normal', 'Chen 25 [Wei Chen, climate scientist, Nature, 2025]'],
  ['normal', 'The body of the card goes here.'],
  ['analytic', 'Their evidence is old'],
  ['normal', 'and it assumes a different policy'],
  ['block', 'Solvency'],
  ['tag', 'The plan solves'],
  ['normal', ''],
  ['normal', 'Kitchener 24 [some cite]'],
  ['normal', 'body'],
]).doc;

const docx = async () => Buffer.from(await docToDocx(FILE));

describe('parseDocx', () => {
  it('finds each tag with its cite and headings, and analytics without one', async () => {
    expect(parseDocx(await docx())).toEqual([
      ['Warming causes extinction', 'Chen 25 [Wei Chen, climate scientist, Nature, 2025]', '1AC\u0001Advantage One\u0001Warming'],
      ['Their evidence is old', '', '1AC\u0001Advantage One\u0001Warming'],
      ['The plan solves', 'Kitchener 24 [some cite]', '1AC\u0001Advantage One\u0001Solvency'],
    ]);
  });

  it('counts cards the way Falcon does when it opens the file', async () => {
    const buf = await docx();
    const opened = await docxToDoc(new Uint8Array(buf));
    const tags: string[] = [];
    opened.forEach((n) => { if (levelOf(n) === 4) tags.push(n.textContent); });
    expect(parseDocx(buf).map((c: string[]) => c[0])).toEqual(tags);
  });

  it('skips cards inside tables, which Falcon\'s outline doesn\'t count either', async () => {
    const { schema } = await import('../src/editor/schema');
    const P = (t: string) => schema.node('paragraph', { style: 'tag' }, [schema.text(t)]);
    const table = schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [schema.nodes.table_cell.create(null, [P('In a table')])])]);
    const buf = Buffer.from(await docToDocx(schema.node('doc', null, [P('Before'), table, P('After')])));
    expect(parseDocx(buf).map((c: string[]) => c[0])).toEqual(['Before', 'After']);
  });

  it('turns a file that isn\'t a .docx down', () => {
    expect(() => parseDocx(Buffer.from('hello'))).toThrow();
  });

  it('streams large files (>512 KB XML, >256 KB zip with media) identically to parseDocx', async () => {
    const { unzipSync, zipSync } = await import('fflate');
    // Build a doc whose uncompressed document.xml exceeds 512 KB so parseDocxFile takes the 64 KB streaming path
    const bodyText = 'Evidence paragraph text repeated to cross 64KB chunk boundaries. '.repeat(200);
    const items: Parameters<typeof make>[0] = [['pocket', '1AC'], ['hat', 'Big Backfile']];
    for (let k = 0; k < 60; k++) {
      items.push(['tag', `Large card ${k} &amp; details`], ['normal', `Author ${k} 25`], ['normal', bodyText]);
    }
    const baseBuf = Buffer.from(await docToDocx(make(items).doc));
    const entries = unzipSync(new Uint8Array(baseBuf));
    expect(entries['word/document.xml'].length).toBeGreaterThan(512 * 1024);
    // Add a >300 KB stored media entry so the zip exceeds 256 KB and triggers Central Directory range reads
    const media = new Uint8Array(300 * 1024);
    const bigZip = Buffer.from(zipSync({ ...entries, 'word/media/image1.bin': [media, { level: 0 }] }, { level: 1 }));
    expect(bigZip.length).toBeGreaterThan(256 * 1024);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-stream-'));
    const p = path.join(dir, 'Big.docx');
    fs.writeFileSync(p, bigZip);
    try {
      const streamed = await parseDocxFile(p, bigZip.length);
      expect(streamed).toEqual(parseDocx(bigZip));
      expect(streamed).toHaveLength(60);
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
});

type Card = [string, string, string];
type F = { path: string; mtime: number; cards: Card[] };
const SEP = '\u0001';
const nameOf = (p: string) => path.basename(p).replace(/\.docx$/i, '').toLowerCase();
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
let made = 0;
const fresh = () => path.join(scratch, `${made++}.bin`);
const indexOf = (files: F[], file = fresh()) => CS.build(files.map((f) => ({ ...f, size: 0, bad: false })), file);
type Hit = { c: number; copies: number; score: number };
const where = (ix: Awaited<ReturnType<typeof indexOf>>, c: number) => { const f = CS.fileOf(ix, c); return { path: CS.filePath(ix, f), at: c - ix.fileFirst[f] }; };
const search = (ix: Awaited<ReturnType<typeof indexOf>>, q: string, hidden: Uint8Array | null = null, limit = 60) =>
  CS.query(ix, q, limit, hidden).map((g: Hit) => ({ tag: CS.card(ix, g.c)[0], path: where(ix, g.c).path, copies: g.copies }));

describe('the card index', () => {
  it('needs every word, and puts a whole word ahead of part of one', async () => {
    const ix = await indexOf([{ path: 'x.docx', mtime: 0, cards: [['Kitchen sink', 'Smith 20', ''], ['Warming bad', 'Chen 25', ''], ['Chen is wrong', '', '']] }]);
    expect(search(ix, 'chen').map((h: { tag: string }) => h.tag)).toEqual(['Warming bad', 'Chen is wrong', 'Kitchen sink']);
    expect(search(ix, 'chen warming').map((h: { tag: string }) => h.tag)).toEqual(['Warming bad']);
    expect(search(ix, '   ')).toEqual([]);
    expect(search(ix, 'c')).toEqual([]); // one letter: nearly everything, so wait for more
  });

  it('shows a card saved in several files once, as its newest copy', async () => {
    const ix = await indexOf([{ path: 'old', mtime: 1, cards: [['Same card', 'Lee 22', '']] }, { path: 'new', mtime: 5, cards: [['Same card', 'Lee 22', '']] }]);
    expect(search(ix, 'lee')).toEqual([{ tag: 'Same card', path: 'new', copies: 2 }]);
  });

  it('matches headings and the file name too, below tags and cites', async () => {
    const ix = await indexOf([{ path: 'neg.docx', mtime: 0, cards: [['Something else', '', `1nc${SEP}china da`], ['China rises', 'Wu 21', '']] }]);
    expect(search(ix, 'china').map((h: { tag: string }) => h.tag)).toEqual(['China rises', 'Something else']);
    expect(search(ix, 'neg').map((h: { tag: string }) => h.tag)).toEqual(['China rises', 'Something else']);
  });

  it('keeps old word numbers through a rebuild, and says when enough are left over to start again', async () => {
    const one = (p: string, tag: string) => ({ path: p, mtime: 0, size: 0, bad: false, cards: [[tag, 'Cite 20', `h ${tag}`]] });
    const a = await CS.build([one('a', 'alpha beta gamma'), one('b', 'delta')], fresh());
    expect(a.stale).toBe(false);
    const b = await CS.build([one('a', 'omega'), { ...one('b', ''), keep: 1 }], fresh(), a);
    expect(search(b, 'omega').map((h: { tag: string }) => h.tag)).toEqual(['omega']);
    expect(search(b, 'alpha')).toEqual([]);
    expect(search(b, 'delta').map((h: { path: string }) => h.path)).toEqual(['b']);
    expect(b.stale).toBe(true); // alpha, beta, gamma and their heading belong to no card now
  });

  // The index has to give exactly what reading every card gives (tests/cards-reference.cjs), on text built to hit
  // the edges: parts of words, accents, curly quotes, emoji, the same card in several files, repeated query words.
  it('gives exactly what reading every card gives', async () => {
    let seed = 1; // mulberry32: an LCG's low bits repeat every few calls, which made the cards here all alike
    const rnd = (n: number) => { let t = (seed = (seed + 0x6d2b79f5) | 0); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % n; };
    const vocab = ['chen', 'kitchen', 'Chen25', '(chen', 'nuclear', 'NUCLEAR', 'war', 'warming', 'état', 'l’état', 'Russia’s', '’s', 'u.s.', '2024-25', 'de', 'ai', 'the', 'other', 'there', 'x', '🙂war', 'naïve', 'İstanbul', 'prolif', 'proliferation', '—', 'a-b', 'kroenig'];
    const text = (n: number) => Array.from({ length: n }, () => vocab[rnd(vocab.length)]).join(rnd(4) ? ' ' : '  ');
    const heads = Array.from({ length: 12 }, () => [text(2), text(1), text(3)].slice(0, 1 + rnd(3)).join(SEP));
    const files: F[] = [];
    const pool: Card[] = [];
    for (let f = 0; f < 30; f++) {
      const cards: Card[] = [];
      for (let k = rnd(40); k > 0; k--) {
        // a third are copies of a card from an earlier file, sometimes in another case
        const c: Card = pool.length && !rnd(3) ? [...pool[rnd(pool.length)]] : [text(1 + rnd(8)), rnd(4) ? text(1 + rnd(5)) : '', heads[rnd(heads.length)]];
        if (!rnd(5)) c[0] = c[0].toUpperCase();
        cards.push(c); pool.push(c);
      }
      files.push({ path: `/d${f % 3}/${text(1)} ${f}.docx`, mtime: rnd(5), cards });
    }
    const ix = await indexOf(files);
    const qs = new Set<string>(['russia u', 'e war', 'war war', 'war war war', '’s war', 'l’ état', 'itchen', 'chen 25', 'a b', 'u.s', '2024-', '🙂', 'İ', 'i̇stanbul', 'neg x', 'de de', 'zzz', 'the of', 'chen war war', 'war chen war', 'x chen chen', 'state state x']);
    for (let k = 0; k < 300; k++) { const w = vocab[rnd(vocab.length)].toLowerCase(); qs.add(w.slice(rnd(w.length), 1 + rnd(w.length) + rnd(w.length))); qs.add(`${w} ${vocab[rnd(vocab.length)]}`); }
    const tuned = CS.tune.byCard;
    for (const hide of [[], ['/d1']]) {
      const hay = files.filter((f) => !hide.some((d) => f.path.startsWith(`${d}/`))).flatMap((f) => f.cards.map(([tag, cite, hd], i) =>
        ({ path: f.path, i, mtime: f.mtime, tag: tag.toLowerCase(), cite: cite.toLowerCase(), heads: hd.toLowerCase(), name: nameOf(f.path) })));
      const hidden = hide.length ? Uint8Array.from(files, (f) => (hide.some((d) => f.path.startsWith(`${d}/`)) ? 1 : 0)) : null;
      for (const q of qs) for (const limit of [60, 3]) for (const byCard of [16, 0, Infinity]) {
        CS.tune.byCard = byCard;
        const want = rank(hay, q, limit).map((g: { h: { path: string; i: number }; copies: number; score: number }) => `${g.h.path}#${g.h.i}#${g.copies}#${g.score}`);
        const got = CS.query(ix, q, limit, hidden).map((g: Hit) => `${where(ix, g.c).path}#${where(ix, g.c).at}#${g.copies}#${g.score}`);
        expect([q, limit, byCard, ...got]).toEqual([q, limit, byCard, ...want]);
      }
    }
    CS.tune.byCard = tuned;
    // the same after a trip to disk, and after a rebuild that keeps some files and reads others again
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    await indexOf(files, path.join(dir, 'i.bin'));
    const back = await CS.load(path.join(dir, 'i.bin'));
    const again = await CS.build(files.map((f, i) => (i % 2 ? { ...f, size: 0, bad: false, keep: i } : { ...f, size: 0, bad: false })), path.join(dir, 'again.bin'), back);
    for (const q of qs) {
      const want = JSON.stringify(CS.query(ix, q, 60, null).map((g: Hit) => [g.c, g.copies, g.score]));
      expect(JSON.stringify(CS.query(back, q, 60, null).map((g: Hit) => [g.c, g.copies, g.score]))).toBe(want);
      expect(JSON.stringify(CS.query(again, q, 60, null).map((g: Hit) => [g.c, g.copies, g.score]))).toBe(want);
    }
    expect(CS.cardsOf(again, 5)).toEqual(files[5].cards);
    // and the same after a rebuild that reads every card again, out of an index (what a stale one gets)
    const anew = await CS.build(files.map((f, i) => ({ ...f, size: 0, bad: false, cards: CS.cardsOf(again, i) })), path.join(dir, 'anew.bin'));
    for (const q of qs) expect(JSON.stringify(CS.query(anew, q, 60, null).map((g: Hit) => [g.c, g.copies, g.score]))).toBe(JSON.stringify(CS.query(ix, q, 60, null).map((g: Hit) => [g.c, g.copies, g.score])));
    // a save cut off before its rename leaves a temp file; the next read clears it
    fs.writeFileSync(path.join(dir, 'i.bin.123.tmp'), 'half');
    expect(await CS.load(path.join(dir, 'i.bin'))).not.toBeNull();
    expect(fs.existsSync(path.join(dir, 'i.bin.123.tmp'))).toBe(false);
    // a damaged or foreign file is no index, not a crash
    fs.writeFileSync(path.join(dir, 'bad.bin'), fs.readFileSync(path.join(dir, 'i.bin')).subarray(0, 5000));
    expect(await CS.load(path.join(dir, 'bad.bin'))).toBeNull();
    fs.writeFileSync(path.join(dir, 'bad.bin'), '{"version":1}');
    expect(await CS.load(path.join(dir, 'bad.bin'))).toBeNull();
    fs.rmSync(dir, { recursive: true });
  }, 30000);
});

describe('createCardIndex', () => {
  it('indexes the folder, reads changed files again, and keeps the index on disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const a = path.join(dir, 'Aff.docx'), b = path.join(dir, 'Neg.docx'), store = path.join(dir, 'index.bin');
    fs.writeFileSync(a, await docx());
    fs.writeFileSync(b, 'not a docx');
    const list = async () => [a, b].filter((p) => fs.existsSync(p)).map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs }));
    const idx = createCardIndex(store, list);
    await idx.scan();
    const r = await idx.search('chen nature');
    expect(r.hits).toEqual([{ path: a, ordinal: 0, file: 'Aff', tag: 'Warming causes extinction', cite: 'Chen 25 [Wei Chen, climate scientist, Nature, 2025]', headings: ['1AC', 'Advantage One', 'Warming'], copies: 1 }]);
    expect(r.status).toMatchObject({ files: 2, cards: 3, scanning: false });

    // a fresh start answers from the saved index, before any scan
    const again = createCardIndex(store, async () => []);
    expect((await again.search('plan solves')).hits.map((x: { ordinal: number }) => x.ordinal)).toEqual([2]);

    // a file that changed is read again
    fs.writeFileSync(b, Buffer.from(await docToDocx(make([['tag', 'Neg card'], ['normal', 'Ortiz 23']]).doc)));
    const rescan = idx.scan();
    expect(idx.status()).toMatchObject({ scanning: true, done: 0, total: 0, cards: 3 });
    await rescan;
    expect(idx.status()).toMatchObject({ scanning: false, done: 2, total: 2 });
    expect((await idx.search('ortiz')).hits.map((x: { file: string }) => x.file)).toEqual(['Neg']);

    // hidden files and folders drop out of the search, and come back
    expect((await idx.search('ortiz', 60, [b])).hits).toEqual([]);
    expect((await idx.search('ortiz', 60, [dir])).hits).toEqual([]);
    expect((await idx.search('ortiz', 60, [`${dir}x`])).hits).toHaveLength(1);
    expect((await idx.search('ortiz')).hits).toHaveLength(1);

    // a file that's gone drops out on the next scan
    fs.rmSync(a);
    await idx.scan();
    expect((await idx.search('chen')).hits).toEqual([]);
    fs.rmSync(dir, { recursive: true });
  });

  it('a first scan searches what it has read so far, and ends with every file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const names = ['A', 'B', 'C', 'D', 'E'];
    for (const [k, n] of names.entries()) {
      fs.writeFileSync(path.join(dir, `${n}.docx`), Buffer.from(await docToDocx(make([['block', `Block ${n}`], ['tag', `Card ${n} one`], ['normal', `Cite${k} 20`], ['tag', `Card ${n} two`], ['normal', `Cite${k} 21`]]).doc)));
    }
    const list = async () => names.map((n) => path.join(dir, `${n}.docx`)).map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs }));
    // a commit every 2 cards read (each one doubles): several partial indexes on the way, each kept for the next
    const idx = createCardIndex(path.join(dir, 'index.bin'), list, { firstCommit: 2 });
    await idx.scan();
    expect(idx.status()).toMatchObject({ files: 5, cards: 10 });
    for (const [k, n] of names.entries()) expect((await idx.search(`cite${k} 21`)).hits.map((h: { file: string; ordinal: number }) => [h.file, h.ordinal])).toEqual([[n, 1]]);
    // the same as one built in one go
    const once = createCardIndex(path.join(dir, 'once.bin'), list);
    await once.scan();
    for (const q of ['card', 'cite', 'block c', 'two']) expect((await idx.search(q)).hits).toEqual((await once.search(q)).hits);
    fs.rmSync(dir, { recursive: true });
  });

  it('a first scan can search what it has read every 100 files, however few cards they have', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const paths: string[] = [];
    for (let k = 0; k <= 100; k++) {
      const p = path.join(dir, `F${k}.docx`);
      fs.writeFileSync(p, Buffer.from(await docToDocx(make([['tag', `Card number${k}`], ['normal', `Cite ${k}`]]).doc)));
      paths.push(p);
    }
    const list = async () => paths.map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs }));
    // hold the scan at the last file
    let go!: () => void, held!: () => void;
    const gate = new Promise<void>((r) => { go = r; }), reached = new Promise<void>((r) => { held = r; });
    const stat = fsp.stat;
    (fsp as { stat: unknown }).stat = async (p: string, ...rest: unknown[]) => { if (p === paths[100]) { held(); await gate; } return (stat as (...a: unknown[]) => unknown)(p, ...rest); };
    try {
      const idx = createCardIndex(path.join(dir, 'index.bin'), list);
      const scan = idx.scan();
      await reached;
      expect((await idx.search('number50')).hits.map((h: { file: string }) => h.file)).toEqual(['F50']);
      go();
      await scan;
      expect(idx.status()).toMatchObject({ files: 101, cards: 101 });
    } finally {
      (fsp as { stat: unknown }).stat = stat;
      go();
    }
    fs.rmSync(dir, { recursive: true });
  });

  it('a rebuild that fails part way keeps the index it had', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const a = path.join(dir, 'Aff.docx'), store = path.join(dir, 'index.bin');
    fs.writeFileSync(a, await docx());
    const list = async () => [{ path: a, mtime: fs.statSync(a).mtimeMs }];
    const idx = createCardIndex(store, list);
    await idx.scan();
    expect(idx.status()).toMatchObject({ files: 1, cards: 3 });
    // the file changes, and making the new index's scratch files fails once (a full disk, say)
    fs.writeFileSync(a, Buffer.from(await docToDocx(make([['tag', 'Warming causes extinction'], ['normal', 'Chen 25']]).doc)));
    fs.utimesSync(a, new Date(), new Date(Date.now() + 5000));
    // (one changed file goes into the changes index beside the big one: that write fails)
    const builder = CS.builder, writeChanges = CS.writeChanges;
    CS.builder = () => { CS.builder = builder; throw new Error('ENOSPC'); };
    CS.writeChanges = () => { CS.writeChanges = writeChanges; throw new Error('ENOSPC'); };
    try { await expect(idx.scan()).rejects.toThrow('ENOSPC'); } finally { CS.builder = builder; CS.writeChanges = writeChanges; }
    expect(idx.status()).toMatchObject({ files: 1, cards: 3 });
    expect((await idx.search('plan solves')).hits).toHaveLength(1);
    // and the next scan goes through
    await idx.scan();
    expect(idx.status()).toMatchObject({ files: 1, cards: 1 });
    fs.rmSync(dir, { recursive: true });
  });

  it('a full write that fails part way keeps the index it had, changes index and all', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const a = path.join(dir, 'Aff.docx'), n = path.join(dir, 'Neg.docx'), k = path.join(dir, 'K.docx'), store = path.join(dir, 'index.bin');
    fs.writeFileSync(a, await docx());
    fs.writeFileSync(n, Buffer.from(await docToDocx(make([['tag', 'Neg card'], ['normal', 'Ortiz 23']]).doc)));
    fs.writeFileSync(k, Buffer.from(await docToDocx(make([['tag', 'Kritik'], ['normal', 'Zed 20']]).doc)));
    let order = [a, k, n];
    const idx = createCardIndex(store, async () => order.map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs })));
    await idx.scan();
    fs.writeFileSync(n, Buffer.from(await docToDocx(make([['tag', 'Neg card two'], ['normal', 'Ortiz 24']]).doc)));
    fs.utimesSync(n, new Date(), new Date(Date.now() + 5000));
    await idx.scan(); // into the changes index
    expect(fs.existsSync(CS.changesFile(store))).toBe(true);
    // the big index's files come back in another order: a full write, which puts them in that order; it fails
    order = [k, a, n];
    fs.utimesSync(n, new Date(), new Date(Date.now() + 9000));
    const builder = CS.builder;
    CS.builder = () => { CS.builder = builder; throw new Error('ENOSPC'); };
    try { await expect(idx.scan()).rejects.toThrow('ENOSPC'); } finally { CS.builder = builder; }
    expect(idx.status()).toMatchObject({ files: 3, cards: 5 });
    expect((await idx.search('ortiz 24')).hits.map((h: { tag: string }) => h.tag)).toEqual(['Neg card two']);
    await idx.scan();
    expect(fs.existsSync(CS.changesFile(store))).toBe(false);
    expect(CS.fileList(CS.openAll(store)).map((f: { path: string }) => path.basename(f.path))).toEqual(['K.docx', 'Aff.docx', 'Neg.docx']);
    fs.rmSync(dir, { recursive: true });
  });

  it('reads the index only when searched, lets it go when unused, and reads it back the same', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const a = path.join(dir, 'Aff.docx'), store = path.join(dir, 'index.bin');
    fs.writeFileSync(a, await docx());
    const list = async () => [{ path: a, mtime: fs.statSync(a).mtimeMs }];
    await createCardIndex(store, list).scan();
    const saved = fs.readFileSync(store);

    let released = 0;
    const idx = createCardIndex(store, list, { idleMs: 400, onRelease: () => released++ });
    expect(idx.status()).toMatchObject({ files: 0, cards: 0 }); // made, but nothing read yet
    const first = await idx.search('chen nature');
    expect(first.hits).toHaveLength(1);
    expect(idx.status()).toMatchObject({ files: 1, cards: 3 });
    await new Promise((r) => setTimeout(r, 250));
    await idx.search('plan'); // still in use: the clock starts over
    await new Promise((r) => setTimeout(r, 250));
    expect(idx.status().cards).toBe(3);
    // the search's background scan finishes, then nothing for a while: let go
    await new Promise((r) => setTimeout(r, 1000));
    expect(idx.status()).toMatchObject({ files: 0, cards: 0, scanning: false });
    expect(released).toBe(1); // so the app can ask for the garbage to be collected
    expect(fs.readFileSync(store).equals(saved)).toBe(true); // letting go never touches the file
    expect((await idx.search('chen nature')).hits).toEqual(first.hits);
    fs.rmSync(dir, { recursive: true });
  });

  it('indexes batches in parallel across workers in deterministic order and handles bad/missing files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-workers-'));
    const entries: { path: string; mtime: number; size?: number }[] = [];
    for (let k = 0; k < 24; k++) {
      const p = path.join(dir, `Doc${String(k).padStart(2, '0')}.docx`);
      if (k === 7) {
        fs.writeFileSync(p, 'corrupt not a docx');
      } else {
        fs.writeFileSync(p, Buffer.from(await docToDocx(make([['block', `Block ${k}`], ['tag', `Parallel tag${k}`], ['normal', `WorkerCite ${k}`]]).doc)));
      }
      const st = fs.statSync(p);
      entries.push({ path: p, mtime: st.mtimeMs, size: st.size });
    }
    // Include a file that disappeared after folder listing (no pre-filled size so stat returns null)
    entries.push({ path: path.join(dir, 'Gone.docx'), mtime: 0 });

    const idx = createCardIndex(path.join(dir, 'index.bin'), async () => entries);
    await idx.scan();
    expect(idx.status()).toMatchObject({ files: 24, cards: 23, scanning: false, done: 25, total: 25 });
    expect((await idx.search('tag19')).hits.map((h: { file: string }) => h.file)).toEqual(['Doc19']);
    expect((await idx.search('tag0')).hits.map((h: { file: string }) => h.file)).toEqual(['Doc00']);
    fs.rmSync(dir, { recursive: true });
  });
});

describe('the changes index', () => {
  // Saved files go into a small index beside the big one, and the big one's copies are skipped. Searching both has to
  // give exactly what reading every card gives, in the order a full write would have put the files in (which copy
  // is newest when two are as new, and how ties are left, go by it), step after step: files added, changed, deleted,
  // put in another order, and the app started again; a card in both indexes; the small one folded into the big one.
  // (CARDS_SEEDS=1-500 runs more of them)
  const [s0, s1] = (process.env.CARDS_SEEDS ?? '7-9').split('-').map(Number);
  it.each(Array.from({ length: s1 - s0 + 1 }, (_, k) => s0 + k))('gives exactly what reading every card gives, after every change (seed %i)', async (seed0) => {
    let seed = seed0;
    const rnd = (n: number) => { let t = (seed = (seed + 0x6d2b79f5) | 0); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) % n; };
    const vocab = ['chen', 'kitchen', 'nuclear', 'war', 'warming', 'état', 'u.s.', 'ai', 'the', 'x', 'naïve', 'prolif', 'kroenig', 'china', 'econ'];
    const text = (n: number) => Array.from({ length: n }, () => vocab[rnd(vocab.length)]).join(' ');
    const pool: [string, string][] = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-changes-'));
    for (const d of ['d0', 'd1', 'd2']) fs.mkdirSync(path.join(dir, d));
    const store = path.join(dir, 'index.bin');
    // what's on disk: path -> cards as Falcon reads them; and the list, in the order it comes
    const disk = new Map<string, Card[]>(), saved = new Map<string, Card[][]>();
    let order: string[] = [], indexed: string[] = [];
    const MT = [1e12, 1e12 + 1000, 1e12 + 2000, 1e12 + 3000]; // few times, so copies are often as new as each other
    const write = async (p: string, cards?: Card[]) => {
      let items: Parameters<typeof make>[0] = [];
      if (cards) for (const [tag, cite] of cards) items.push(['tag', tag], ['normal', cite]);
      else {
        items = [['pocket', text(1)], ['block', text(2)]];
        for (let k = rnd(6); k >= 0; k--) {
          // a third are a card some file already has (often as new: the same card in both indexes)
          const [tag, cite] = pool.length && !rnd(3) ? pool[rnd(pool.length)] : [text(1 + rnd(4)), rnd(4) ? `${text(1)} ${rnd(30)}` : ''];
          if (!rnd(4)) items.push(['hat', text(1)]);
          items.push(['tag', tag]); if (cite) items.push(['normal', cite]);
          pool.push([tag, cite]);
        }
      }
      const buf = Buffer.from(await docToDocx(make(items).doc));
      // (a new time each save, so the scan sees it: the same time and size is an unchanged file)
      const was = disk.has(p) ? fs.statSync(p).mtimeMs : -1;
      fs.writeFileSync(p, buf);
      const mt = MT.filter((m) => m !== was)[rnd(MT.length - 1)] / 1000;
      fs.utimesSync(p, mt, mt);
      const got = parseDocx(buf) as Card[];
      disk.set(p, got);
      saved.set(p, [...(saved.get(p) ?? []), got]);
    };
    const list = async () => order.map((p) => { const st = fs.statSync(p); return { path: p, mtime: st.mtimeMs, size: st.size }; });
    const opts = { changesMin: 60 };
    let idx = createCardIndex(store, list, opts);
    const qs = ['chen', 'kitchen', 'war', 'warming', 'war chen', 'the', 'ai', 'x', 'état', 'u.s', 'naïve', 'econ china', 'kroenig 1', 'pro', 'd1', 'arm', 'zzz', 'the the'];
    let stepsWithChanges = 0, folds = 0, checked = 0;
    const check = async (label: string) => {
      const live = indexed.filter((p) => disk.has(p));
      for (const hide of [[], [path.join(dir, 'd1')]]) {
        const hay = live.filter((p) => !hide.some((d) => p.startsWith(`${d}${path.sep}`))).flatMap((p) => disk.get(p)!.map(([tag, cite, hd], i) =>
          ({ path: p, i, mtime: fs.statSync(p).mtimeMs, tag: tag.toLowerCase(), cite: cite.toLowerCase(), heads: hd.toLowerCase(), name: nameOf(p) })));
        const both = CS.openAll(store);
        const hidden = hide.length ? Uint8Array.from({ length: both.F }, () => 0) : null;
        if (hidden) for (const f of CS.fileList(both)) if (hide.some((d) => f.path.startsWith(`${d}${path.sep}`))) hidden[f.id] = 1;
        for (const q of qs) for (const limit of [60, 3]) {
          const want = rank(hay, q, limit).map((g: { h: { path: string; i: number; tag: string }; copies: number; score: number }) => `${g.h.path}#${g.h.i}#${g.h.tag}#${g.copies}#${g.score}`);
          const got = CS.query(both, q, limit, hidden).map((g: Hit) => `${CS.filePath(both, CS.fileOf(both, g.c))}#${CS.ordinal(both, g.c)}#${CS.card(both, g.c)[0].toLowerCase()}#${g.copies}#${g.score}`);
          expect([label, q, limit, hide.length, ...got]).toEqual([label, q, limit, hide.length, ...want]);
          const app = (await idx.search(q, limit, hide)).hits.map((h: { path: string; ordinal: number; tag: string; copies: number }) => `${h.path}#${h.ordinal}#${h.tag.toLowerCase()}#${h.copies}`);
          expect([label, q, limit, hide.length, ...app]).toEqual([label, q, limit, hide.length, ...want.map((w: string) => w.slice(0, w.lastIndexOf('#')))]);
          checked++;
        }
        CS.close(both);
      }
      expect(idx.status()).toMatchObject({ files: live.length, cards: live.reduce((s, p) => s + disk.get(p)!.length, 0) });
      // and exactly what a full rebuild of the same files, from nothing, answers
      const whole = path.join(dir, `whole-${checked}.bin`), once = createCardIndex(whole, async () => (await list()).filter((f) => live.includes(f.path)).sort((a, b) => live.indexOf(a.path) - live.indexOf(b.path)));
      await once.scan();
      for (const q of qs) for (const hide of [[], [path.join(dir, 'd1')]]) expect([label, q, ...(await idx.search(q, 60, hide)).hits]).toEqual([label, q, ...(await once.search(q, 60, hide)).hits]);
      fs.rmSync(whole); fs.rmSync(CS.changesFile(whole), { force: true });
    };
    const fresh = (p: string) => !disk.has(p);
    for (let n = 0; n < 12; n++) { const p = path.join(dir, `d${n % 3}`, `${text(1)} ${n}.docx`); if (fresh(p)) { await write(p); order.push(p); } }
    await idx.scan();
    indexed = [...order];
    await check('first');
    let made = 100;
    let renames = 0;
    for (let step = 0; step < 70; step++) {
      const op = rnd(11);
      let changed = true;
      if (op < 3 || order.length < 4) { // a new file, anywhere in the list
        const p = path.join(dir, `d${rnd(3)}`, `${text(1)} ${made++}.docx`);
        await write(p);
        order.splice(rnd(order.length + 1), 0, p);
      } else if (op < 6) { // a file saved again: new cards, another file's cards, or what it had before
        const p = order[rnd(order.length)], r = rnd(3), other = order[rnd(order.length)];
        await write(p, r === 0 ? disk.get(other)!.map(([t, c]) => [t, c, ''] as Card) : r === 1 ? saved.get(p)![rnd(saved.get(p)!.length)] : undefined);
      } else if (op < 8) { // deleted
        const p = order.splice(rnd(order.length), 1)[0];
        fs.rmSync(p); disk.delete(p);
      } else if (op < 9) { // the list comes back in another order: two files swapped, with or without a change
        const i = rnd(order.length), j = rnd(order.length);
        [order[i], order[j]] = [order[j], order[i]];
        changed = !!rnd(2);
        if (changed) await write(order[rnd(order.length)]);
      } else if (op < 10) { // the app starts again: searches answer from what's saved, before any scan
        idx = createCardIndex(store, list, opts);
        changed = false;
      } else { // renamed (or moved to another folder), keeping its time and size, in the same place in the list
        const i = rnd(order.length), p = order[i], q = path.join(dir, `d${rnd(3)}`, `${text(1)} ${made++}.docx`);
        fs.renameSync(p, q);
        disk.set(q, disk.get(p)!); disk.delete(p); saved.set(q, saved.get(p)!);
        order[i] = q;
        renames++;
      }
      const hadChanges = fs.existsSync(CS.changesFile(store));
      await idx.scan();
      if (changed) indexed = [...order];
      const hasChanges = fs.existsSync(CS.changesFile(store));
      if (hasChanges) stepsWithChanges++;
      if (hadChanges && !hasChanges) folds++;
      await check(`step ${step} op ${op}`);
    }
    // the steps went through the changes index, folded it into the big one, and searched both all along
    expect(stepsWithChanges).toBeGreaterThan(20);
    expect(folds).toBeGreaterThan(0);
    expect(checked).toBeGreaterThan(5000);
    expect(renames).toBeGreaterThan(0);
    fs.rmSync(dir, { recursive: true });
  }, 120000);

  it('a cut-off, damaged or foreign changes index is no changes index: its files are read again before the next search answers', async () => {
    const cases: [string, (changes: string, store: string, good: Buffer) => void][] = [
      ['missing', (c) => fs.rmSync(c)],
      ['cut off', (c, _s, g) => fs.writeFileSync(c, g.subarray(0, g.length - 9))],
      ['cut off in its own index', (c, _s, g) => fs.writeFileSync(c, g.subarray(0, 4000))],
      ['not one', (c) => fs.writeFileSync(c, 'hello')],
      // damaged in place, at the right size: its trailer zeroed past its header (which hid B's old copy), or one byte of it
      ['trailer zeroed', (c, _s, g) => { const t = g.lastIndexOf('FALCONCHANGES1'); fs.writeFileSync(c, Buffer.concat([g.subarray(0, t + 80), Buffer.alloc(g.length - t - 80)])); }],
      ['trailer byte changed', (c, _s, g) => { const t = Buffer.from(g); t[g.lastIndexOf('FALCONCHANGES1') + 81] ^= 1; fs.writeFileSync(c, t); }],
      // the big index file is another one than it was made for (an older Falcon wrote it again; here, only its time)
      ['for another big index', (_c, st) => fs.utimesSync(st, 5000, 5000)],
    ];
    for (const [what, spoil] of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-changes-'));
      const store = path.join(dir, 'index.bin'), changes = CS.changesFile(store), names = ['A', 'B', 'C'];
      const write = async (n: string, tag: string, t: number) => {
        const p = path.join(dir, `${n}.docx`);
        fs.writeFileSync(p, Buffer.from(await docToDocx(make([['tag', tag], ['normal', `${n}cite 20`]]).doc)));
        fs.utimesSync(p, t, t);
      };
      for (const n of names) await write(n, `First ${n}`, 1000);
      const list = async () => names.map((n) => path.join(dir, `${n}.docx`)).map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs }));
      const tags = async (idx: { search: (q: string) => Promise<{ hits: { tag: string }[] }> }) => [what, ...(await idx.search('cite 20')).hits.map((h) => h.tag).sort()];
      await createCardIndex(store, list).scan();
      await write('B', 'Second B', 2000);
      await createCardIndex(store, list).scan();
      expect(CS.openAll(store).base).toBeTruthy();
      spoil(changes, store, fs.readFileSync(changes));
      const idx = createCardIndex(store, list);
      // never B as it was: the file it couldn't use is dropped, and B read again before answering
      const now = [what, 'First A', 'First C', 'Second B'];
      if (what === 'missing') {
        // (gone without a trace, it's no different from no changes index: the big one answers, as after any save
        // today, and the scan that first search starts reads B again)
        expect(await tags(idx)).toEqual([what, 'First A', 'First B', 'First C']);
        await idx.scan();
      }
      expect(await tags(idx)).toEqual(now);
      expect(await tags(createCardIndex(store, list))).toEqual(now);
      fs.rmSync(dir, { recursive: true });
    }
  });

  it('with a damaged changes index, searches at once all wait for the scan, and one that fails is tried again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-changes-')), store = path.join(dir, 'index.bin'), names = ['A', 'B', 'C'];
    let fail = 0;
    const list = async () => { if (fail > 0) { fail--; throw new Error('folder gone'); } return names.map((n) => ({ path: path.join(dir, `${n}.docx`), mtime: fs.statSync(path.join(dir, `${n}.docx`)).mtimeMs })); };
    const write = async (n: string, tag: string, t: number) => {
      const p = path.join(dir, `${n}.docx`);
      fs.writeFileSync(p, Buffer.from(await docToDocx(make([['tag', tag], ['normal', `${n}cite 20`]]).doc)));
      fs.utimesSync(p, t, t);
    };
    const tags = async (r: Promise<{ hits: { tag: string }[] }>) => (await r).hits.map((h) => h.tag).sort();
    const spoil = async (tag: string, t: number) => {
      await write('B', tag, t);
      await createCardIndex(store, list).scan(); // into the changes index
      const c = CS.changesFile(store), g = fs.readFileSync(c);
      g[g.length - 20] ^= 1;
      fs.writeFileSync(c, g);
    };
    for (const n of names) await write(n, `First ${n}`, 1000);
    await createCardIndex(store, list).scan();
    // typing: several searches before the first has its answer
    await spoil('Second B', 2000);
    let idx = createCardIndex(store, list);
    const all = await Promise.all(['cite 20', 'cite', 'bcite 20'].map((q) => tags(idx.search(q))));
    expect(all).toEqual([['First A', 'First C', 'Second B'], ['First A', 'First C', 'Second B'], ['Second B']]);
    // the scan fails (the folder can't be listed): it answers from the big index meanwhile, and once the retry time is
    // up, the next search reads the files again
    await spoil('Third B', 3000);
    idx = createCardIndex(store, list);
    fail = 1;
    expect(await tags(idx.search('cite 20'))).toEqual(['First A', 'First B', 'First C']); // (the big index has B as first written)
    expect(fail).toBe(0);
    const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    try { expect(await tags(idx.search('cite 20'))).toEqual(['First A', 'First C', 'Third B']); } finally { clock.mockRestore(); }
    fs.rmSync(dir, { recursive: true });
  });

  it('a changes index that comes out of its write damaged is never put in place: a full write instead', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-changes-')), store = path.join(dir, 'index.bin'), names = ['A', 'B', 'C'];
    const list = async () => names.map((n) => ({ path: path.join(dir, `${n}.docx`), mtime: fs.statSync(path.join(dir, `${n}.docx`)).mtimeMs }));
    const write = async (n: string, tag: string, t: number) => {
      const p = path.join(dir, `${n}.docx`);
      fs.writeFileSync(p, Buffer.from(await docToDocx(make([['tag', tag], ['normal', `${n}cite 20`]]).doc)));
      fs.utimesSync(p, t, t);
    };
    for (const n of names) await write(n, `First ${n}`, 1000);
    const idx = createCardIndex(store, list);
    await idx.scan();
    const big = fs.statSync(store);
    await write('B', 'Second B', 2000);
    // the write goes wrong without saying so (a bad disk, say): one byte of what it wrote isn't what it was
    const writeChanges = CS.writeChanges;
    CS.writeChanges = async (...a: unknown[]) => { const tmp = await writeChanges(...a); const fd = fs.openSync(tmp, 'r+'); fs.writeSync(fd, Buffer.from([0x77]), 0, 1, 40); fs.closeSync(fd); return tmp; };
    try { await idx.scan(); } finally { CS.writeChanges = writeChanges; }
    expect(fs.existsSync(CS.changesFile(store))).toBe(false);
    expect(fs.statSync(store).ino).not.toBe(big.ino); // written again, whole
    const tags = async (i: typeof idx) => (await i.search('cite 20')).hits.map((h: { tag: string }) => h.tag).sort();
    expect(await tags(idx)).toEqual(['First A', 'First C', 'Second B']);
    expect(await tags(createCardIndex(store, list))).toEqual(['First A', 'First C', 'Second B']);
    fs.rmSync(dir, { recursive: true });
  });

  it('a changes index damaged at any record boundary or any random byte, cut or changed, is never used', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-changes-')), store = path.join(dir, 'index.bin'), changes = CS.changesFile(store);
    const names = ['A', 'B', 'C', 'D'], list = async () => names.map((n) => ({ path: path.join(dir, `${n}.docx`), mtime: fs.statSync(path.join(dir, `${n}.docx`)).mtimeMs }));
    const write = async (n: string, tag: string, t: number) => {
      const p = path.join(dir, `${n}.docx`);
      fs.writeFileSync(p, Buffer.from(await docToDocx(make([['tag', tag], ['normal', `${n}cite 20`], ['tag', 'Shared card'], ['normal', 'Sharecite 21']]).doc)));
      fs.utimesSync(p, t, t);
    };
    for (const n of names) await write(n, `First ${n}`, 1000);
    await createCardIndex(store, list).scan();
    await write('B', 'Second B', 2000); await write('D', 'Second D', 3000);
    await createCardIndex(store, list).scan();
    const good = fs.readFileSync(changes), base = CS.open(store);
    expect(CS.openChanges(base)).toBeTruthy();
    // where each record starts and ends: each section of its own index, and each part of its trailer
    const dx = CS.open(changes, true), cuts = new Set<number>([0, dx.end, dx.end + 16, dx.end + 96, good.length]);
    for (const col of Object.values(dx.c) as { at: number; n: number; T: { BYTES_PER_ELEMENT: number } }[]) { cuts.add(col.at); cuts.add(col.at + col.n * col.T.BYTES_PER_ELEMENT); }
    CS.close(dx);
    let seed = 11; const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const spoiled: [string, Buffer][] = [];
    for (const c of cuts) for (const at of [c - 1, c, c + 1]) {
      if (at < 0 || at >= good.length) continue;
      spoiled.push([`cut at ${at}`, good.subarray(0, at)]);
      const b = Buffer.from(good); b[at] ^= 0x5a; spoiled.push([`byte ${at} changed`, b]);
    }
    for (let k = 0; k < 300; k++) {
      const at = rnd(good.length);
      spoiled.push([`cut at random ${at}`, good.subarray(0, at)]);
      const b = Buffer.from(good); b[at] ^= 1 << rnd(8); spoiled.push([`bit of random byte ${at} changed`, b]);
    }
    spoiled.push(['a byte more', Buffer.concat([good, Buffer.alloc(1)])]);
    for (const [what, bytes] of spoiled) {
      fs.writeFileSync(changes, bytes);
      expect([what, !!CS.openChanges(base)]).toEqual([what, false]);
    }
    fs.writeFileSync(changes, good);
    const ok = CS.openChanges(base);
    expect(ok).toBeTruthy();
    CS.close(ok);
    fs.rmSync(dir, { recursive: true });
  }, 60000);

  it('a save or fold cut at any file-changing call, or after any number of bytes, leaves the old results or the new, never a mix', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cut-')), store = path.join(dir, 'index.bin'), changes = CS.changesFile(store);
    const names = ['A', 'B', 'C', 'D', 'E'], list = async () => names.map((n) => ({ path: path.join(dir, `${n}.docx`), mtime: fs.statSync(path.join(dir, `${n}.docx`)).mtimeMs }));
    const write = async (n: string, tag: string, t: number) => {
      const p = path.join(dir, `${n}.docx`);
      fs.writeFileSync(p, Buffer.from(await docToDocx(make([['tag', tag], ['normal', `${n}cite 20`], ['tag', 'Shared card'], ['normal', 'Sharecite 21']]).doc)));
      fs.utimesSync(p, t, t);
    };
    type Idx = { search: (q: string, limit?: number) => Promise<{ hits: { path: string; ordinal: number; tag: string; copies: number }[] }> };
    const show = async (idx: Idx) => {
      const out = [];
      for (const q of ['first', 'second', 'third', 'shared card', 'cite', 'sharecite']) out.push(q, ...(await idx.search(q, 60)).hits.map((h) => `${path.basename(h.path)}#${h.ordinal}#${h.tag}#${h.copies}`));
      return out;
    };
    // an index used, then let go of its files before anything else touches them (Windows won't delete or link over
    // a file held open)
    const use = async <T,>(file: string, changesMin: number, fn: (idx: ReturnType<typeof createCardIndex>) => Promise<T>) => {
      let gone!: () => void;
      const released = new Promise<void>((r) => { gone = r; });
      const idx = createCardIndex(file, list, { changesMin, idleMs: 1, onRelease: () => gone() });
      try { return await fn(idx); } finally { await idx.search('x').catch(() => {}); await released; }
    };
    // what reading every file now gives (a full write of them, from nothing)
    const rebuilt = async () => { const f = path.join(dir, 'fresh.bin'); fs.rmSync(f, { force: true }); fs.rmSync(CS.changesFile(f), { force: true }); return use(f, 1024, async (i) => { await i.scan(); return show(i); }); };
    // file-changing calls, counted, and failing (as a full disk does) at the call or byte asked for
    const real = { writeSync: fs.writeSync, ftruncateSync: fs.ftruncateSync, fsyncSync: fs.fsyncSync, renameSync: fs.renameSync };
    let calls = 0, bytes = 0, failCall = -1, failByte = -1;
    const enospc = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    // (and never outliving this test, even one that times out: test files share workers, and so fs)
    let over = false;
    onTestFinished(() => { over = true; Object.assign(fs, real); });
    const stub = () => {
      if (over) return;
      fs.writeSync = ((fd: number, buf: Uint8Array, off: number, len: number, pos: number) => {
        if (calls++ === failCall) throw enospc();
        if (failByte >= 0 && bytes + len > failByte) { const n = failByte - bytes; if (n > 0) real.writeSync(fd, buf, off, n, pos); bytes = failByte; throw enospc(); }
        bytes += len;
        return real.writeSync(fd, buf, off, len, pos);
      }) as typeof fs.writeSync;
      for (const k of ['ftruncateSync', 'fsyncSync', 'renameSync'] as const) (fs as Record<string, unknown>)[k] = (...a: unknown[]) => { if (calls++ === failCall) throw enospc(); return (real[k] as (...x: unknown[]) => unknown)(...a); };
    };
    const unstub = () => Object.assign(fs, real);
    for (const n of names) await write(n, `First ${n}`, 1000);
    await use(store, 1024, (i) => i.scan());
    await write('B', 'Second B', 2000);
    await use(store, 1024, (i) => i.scan());
    expect(fs.existsSync(changes)).toBe(true);
    // the two steps cut: a save into the changes index (D), and a save that folds it into the big index (E, with a
    // limit of one card)
    for (const [mode, n, changesMin] of [['changes write', 'D', 1024], ['fold', 'E', 1]] as const) {
      // the files as they are before the step, by hard link: the same files (inode, time), as the changes index wants
      const snap = (f: string) => `${f}.snap`;
      for (const f of [store, changes]) { fs.rmSync(snap(f), { force: true }); if (fs.existsSync(f)) fs.linkSync(f, snap(f)); }
      const restore = () => { for (const f of [store, changes]) { fs.rmSync(f, { force: true }); if (fs.existsSync(snap(f))) fs.linkSync(snap(f), f); } };
      const before = await use(store, changesMin, show);
      await write(n, `Third ${n}`, 4000 + changesMin);
      const after = await rebuilt();
      expect(after).not.toEqual(before);
      // a dry run: how many calls and bytes the step makes
      calls = 0; bytes = 0; failCall = -1; failByte = -1;
      stub();
      try { await use(store, changesMin, (i) => i.scan()); } finally { unstub(); }
      const total = calls, written = bytes;
      expect([mode, fs.existsSync(changes)]).toEqual([mode, mode === 'changes write']);
      expect(await use(store, changesMin, show)).toEqual(after);
      expect(total).toBeGreaterThan(5);
      let seed = 5; const rnd = (k: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
      const cuts: [number, number][] = [];
      for (let k = 0; k < total; k++) cuts.push([k, -1]);
      for (let k = 0; k < 40; k++) cuts.push([-1, rnd(written)]);
      let wereOld = 0, wereNew = 0;
      for (const [fc, fb] of cuts) {
        restore();
        calls = 0; bytes = 0; failCall = fc; failByte = fb;
        stub();
        try { await use(store, changesMin, (i) => i.scan()); } catch { /* the disk filled up */ } finally { unstub(); }
        // what's on disk, opened as a restarted Falcon would
        const got = await use(store, changesMin, show);
        const which = JSON.stringify(got) === JSON.stringify(before) ? 'old' : JSON.stringify(got) === JSON.stringify(after) ? 'new' : 'a mix';
        expect([mode, fc, fb, which]).not.toContain('a mix');
        if (which === 'old') wereOld++; else wereNew++;
        // and once there's room again, a scan gives what reading every file does
        expect([mode, fc, fb, ...(await use(store, changesMin, async (i) => { await i.scan(); return show(i); }))]).toEqual([mode, fc, fb, ...after]);
      }
      expect(wereOld).toBeGreaterThan(0);
      restore(); // back to before the cut runs, then the step done properly, for the next mode to start from
      await use(store, changesMin, (i) => i.scan());
      for (const f of [store, changes]) fs.rmSync(snap(f), { force: true });
    }
    fs.rmSync(dir, { recursive: true });
  }, 60000);

  it('through the real folder walk, nested folders: a saved file is searched as a full rebuild would, from the changes index when the walk keeps its order', async () => {
    const { scan } = req('../electron/indexer.cjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-walk-')), store = path.join(root, '.index.bin');
    const dirs = ['', 'aff', 'aff/k', 'aff/k/old', 'aff/policy', 'neg', 'neg/da', 'neg/da/econ', 'neg/da/econ/2025', 'neg/cp', 'zz', 'zz/a/b/c'];
    const write = async (p: string, cards: [string, string][], t: number) => {
      fs.writeFileSync(p, Buffer.from(await docToDocx(make(cards.flatMap(([tag, cite]) => [['tag', tag], ['normal', cite]] as Parameters<typeof make>[0])).doc)));
      fs.utimesSync(p, t, t);
    };
    let t = 1000;
    for (const d of dirs) {
      fs.mkdirSync(path.join(root, d), { recursive: true });
      // every folder: a file of its own, and the same shared card (copies, the newest copy) in a file named alike
      for (const n of ['one', 'two']) await write(path.join(root, d, `${n}.docx`), [[`Walk ${d || 'root'} ${n}`, `Walkcite ${n} 20`], ['Shared walk card', 'Sharedcite 21']], (t += 1000));
    }
    const walks: string[][] = [];
    const list = async () => { const fl = await scan(root); walks.push(fl.map((f: { path: string }) => f.path)); return fl; };
    const show = async (idx: { search: (q: string, limit?: number) => Promise<{ hits: { path: string; ordinal: number; tag: string; copies: number }[] }> }) => {
      const out = [];
      for (const q of ['walk', 'shared walk', 'walkcite one', 'sharedcite', 'econ', 'saved']) for (const limit of [60, 3]) out.push(q, ...(await idx.search(q, limit)).hits.map((h) => `${h.path}#${h.ordinal}#${h.tag}#${h.copies}`));
      return out;
    };
    await createCardIndex(store, list).scan();
    // a deep file saved: new cards, the shared one kept (now its newest copy)
    await write(path.join(root, 'neg/da/econ/2025/two.docx'), [['Saved walk card', 'Savedcite 22'], ['Shared walk card', 'Sharedcite 21']], (t += 1000));
    const idx = createCardIndex(store, list);
    await idx.scan();
    const kept = walks.at(-1)!.filter((p) => walks[0].includes(p)), sameOrder = JSON.stringify(kept) === JSON.stringify(walks[0].filter((p) => kept.includes(p)));
    // the changes index is used exactly when the walk gave the files in the order it did before (else: a full write)
    expect(!!CS.openAll(store).base).toBe(sameOrder);
    const fresh = path.join(root, '.fresh.bin');
    const once = createCardIndex(fresh, async () => (await scan(root)).sort((a: { path: string }, b: { path: string }) => walks.at(-1)!.indexOf(a.path) - walks.at(-1)!.indexOf(b.path)));
    await once.scan();
    expect(await show(idx)).toEqual(await show(once));
    expect((await show(idx)).some((h) => h.includes('Saved walk card'))).toBe(true);
    fs.rmSync(root, { recursive: true });
  });

  it('a changes index that can\'t be deleted (held open, on Windows) doesn\'t stop a full write, and isn\'t used after it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-changes-'));
    const store = path.join(dir, 'index.bin'), names = ['A', 'B', 'C'];
    const write = async (n: string, tag: string, t: number) => {
      const p = path.join(dir, `${n}.docx`);
      fs.writeFileSync(p, Buffer.from(await docToDocx(make([['tag', tag], ['normal', `${n}cite 20`]]).doc)));
      fs.utimesSync(p, t, t);
    };
    for (const n of names) await write(n, `First ${n}`, 1000);
    let order = [...names];
    const list = async () => order.map((n) => path.join(dir, `${n}.docx`)).map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs }));
    const idx = createCardIndex(store, list);
    await idx.scan();
    await write('B', 'Second B', 2000);
    await idx.scan();
    expect(fs.existsSync(CS.changesFile(store))).toBe(true);
    // the big index's files in another order, and a save: a full write; deleting the old changes index fails
    order = ['C', 'B', 'A'];
    await write('B', 'Third B', 3000);
    const rmSync = fs.rmSync;
    (fs as { rmSync: unknown }).rmSync = (p: string, ...rest: unknown[]) => { if (String(p).endsWith('.changes')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return (rmSync as (...a: unknown[]) => void)(p, ...rest); };
    try { await idx.scan(); } finally { (fs as { rmSync: unknown }).rmSync = rmSync; }
    expect(fs.existsSync(CS.changesFile(store))).toBe(true); // still there, but made for the big index before
    const tags = async (i: typeof idx) => (await i.search('cite 20')).hits.map((h: { tag: string }) => h.tag).sort();
    expect(idx.status()).toMatchObject({ files: 3, cards: 3 });
    expect(await tags(idx)).toEqual(['First A', 'First C', 'Third B']);
    expect(await tags(createCardIndex(store, list))).toEqual(['First A', 'First C', 'Third B']);
    expect(fs.existsSync(CS.changesFile(store))).toBe(false); // gone once it could be
    fs.rmSync(dir, { recursive: true });
  });

  it('a saved file writes a small index, not the whole card index again', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-changes-'));
    const store = path.join(dir, 'index.bin'), paths: string[] = [];
    const items: Parameters<typeof make>[0] = [['pocket', '1AC']];
    for (let k = 0; k < 30; k++) items.push(['tag', `Card ${k} says something about warming`], ['normal', `Author${k} 24 [a long cite, Journal, 2024]`]);
    const buf = Buffer.from(await docToDocx(make(items).doc));
    for (let k = 0; k < 300; k++) { const p = path.join(dir, `F${k}.docx`); fs.writeFileSync(p, buf); paths.push(p); }
    const idx = createCardIndex(store, async () => paths.map((p) => ({ path: p, mtime: fs.statSync(p).mtimeMs })));
    await idx.scan();
    const before = fs.statSync(store);
    fs.writeFileSync(paths[150], Buffer.from(await docToDocx(make([['tag', 'A new card'], ['normal', 'Newman 25']]).doc)));
    fs.utimesSync(paths[150], new Date(), new Date(Date.now() + 5000));
    let written = 0;
    const writeSync = fs.writeSync;
    (fs as { writeSync: unknown }).writeSync = (...a: unknown[]) => { const n = (writeSync as (...x: unknown[]) => number)(...a); written += n; return n; };
    try { await idx.scan(); } finally { (fs as { writeSync: unknown }).writeSync = writeSync; }
    expect((await idx.search('newman')).hits.map((h: { file: string }) => h.file)).toEqual(['F150']);
    expect(idx.status()).toMatchObject({ files: 300, cards: 299 * 30 + 1 });
    // the big index file wasn't touched, and what was written is a small part of it (a full write is all of it, and more)
    const after = fs.statSync(store);
    expect([after.size, after.mtimeMs, after.ino]).toEqual([before.size, before.mtimeMs, before.ino]);
    expect(written).toBeLessThan(before.size / 8);
    fs.rmSync(dir, { recursive: true });
  }, 30000);
});

describe('an older Falcon\'s index', () => {
  it('is read once, kept as the new kind, and the old file goes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const a = path.join(dir, 'Aff.docx');
    fs.writeFileSync(a, await docx());
    const st = fs.statSync(a);
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ version: 1, files: [[a, st.mtimeMs, st.size, false, parseDocx(fs.readFileSync(a))]] }));
    const idx = createCardIndex(path.join(dir, 'index.bin'), async () => [{ path: a, mtime: st.mtimeMs }]);
    expect((await idx.search('chen nature')).hits.map((h: { tag: string }) => h.tag)).toEqual(['Warming causes extinction']);
    expect(fs.existsSync(path.join(dir, 'index.json'))).toBe(false);
    const again = createCardIndex(path.join(dir, 'index.bin'), async () => []);
    expect((await again.search('plan solves')).hits.map((h: { ordinal: number }) => h.ordinal)).toEqual([2]);
    fs.rmSync(dir, { recursive: true });
  });
  it('the binary kind before this one is made into this kind in its place, with the same cards', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const a = path.join(dir, 'Aff.docx'), store = path.join(dir, 'index.bin');
    fs.writeFileSync(a, await docx());
    const st = fs.statSync(a);
    writeV4(store, [{ path: a, mtime: st.mtimeMs, size: st.size, bad: false, cards: parseDocx(fs.readFileSync(a)) }]);
    const idx = createCardIndex(store, async () => [{ path: a, mtime: st.mtimeMs }]);
    expect((await idx.search('chen nature')).hits.map((h: { tag: string; headings: string[] }) => [h.tag, h.headings])).toEqual([['Warming causes extinction', ['1AC', 'Advantage One', 'Warming']]]);
    expect(fs.readFileSync(store).toString('latin1', 0, 12)).toBe('FALCONCARDS5');
    await idx.scan();
    fs.rmSync(dir, { recursive: true });
  });
  it('keeps cards apart that differ only inside an emoji the tag was cut off in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-cards-'));
    const a = path.join(dir, 'Aff.docx'), store = path.join(dir, 'index.bin');
    // a tag cut off halfway through an emoji ends in half of one: saved as text, both halves read back the same
    const cards: Card[] = [['Long tag \ud83d', 'Cite', 'H'], ['Long tag \ud83e', 'Cite', 'H']];
    const fresh = await CS.build([{ path: a, mtime: 1, size: 1, bad: false, cards }], path.join(dir, 'fresh.bin'));
    const hits = (ix: unknown) => CS.query(ix, 'long tag', 60, null).map((h: { copies: number }) => h.copies);
    expect(hits(fresh)).toEqual([1, 1]);
    writeV4(store, [{ path: a, mtime: 1, size: 1, bad: false, cards }]);
    expect(await CS.convert4(store)).toBe(true);
    const conv = CS.open(store);
    expect(hits(conv)).toEqual([1, 1]);
    // and so does a rebuild that reads them back out of the index
    const again = await CS.build([{ path: a, mtime: 1, size: 1, bad: false, cards: CS.cardsOf(conv, 0, true) }], path.join(dir, 'again.bin'));
    expect(hits(again)).toEqual([1, 1]);
    for (const ix of [fresh, conv, again]) CS.close(ix);
    fs.rmSync(dir, { recursive: true });
  });
});

/** An index as Falcon 0.1.24 wrote it (FALCONCARDS4), with what reading it back needs: files, headings, card text. */
function writeV4(file: string, files: { path: string; mtime: number; size: number; bad: boolean; cards: Card[] }[]) {
  const heads: string[] = [], headOf: number[] = [], strOff: number[] = [], fileFirst = [0], blob: Buffer[] = [], gh: number[] = [], gh2: number[] = [];
  let at = 0;
  for (const f of files) {
    for (const [tag, cite, hd] of f.cards) {
      if (!heads.includes(hd)) heads.push(hd);
      headOf.push(heads.indexOf(hd));
      const [g, g2] = CS.hash(`${tag.toLowerCase()}\n${cite.toLowerCase()}`);
      gh.push(g); gh2.push(g2);
      for (const t of [tag, cite]) { strOff.push(at); const b = Buffer.from(t); blob.push(b); at += b.length; }
    }
    fileFirst.push(headOf.length);
  }
  strOff.push(at);
  const none = new Uint32Array(0);
  const arrays: (Uint8Array | Uint32Array | Float64Array)[] = [Uint32Array.from(fileFirst), none, none, Uint32Array.from(headOf), none, new Uint8Array(0), Float64Array.from(gh), Uint32Array.from(gh2),
    none, none, none, none, Uint32Array.from(strOff), none, none, none, new Uint8Array(Buffer.concat(blob))];
  const head = Buffer.from(JSON.stringify({ N: headOf.length, G: 0, files: files.map((f) => [f.path, f.mtime, f.size, f.bad, nameOf(f.path)]), heads, tc: [], hv: [], lens: arrays.map((a) => a.length) }));
  const parts: Buffer[] = [Buffer.alloc(24), head];
  parts[0].write('FALCONCARDS4', 0, 'latin1'); parts[0].writeUInt32LE(head.length, 16);
  let n = 24 + head.length;
  for (const a of arrays) { const pad = (8 - (n % 8)) % 8; parts.push(Buffer.alloc(pad), Buffer.from(a.buffer, a.byteOffset, a.byteLength)); n += pad + a.byteLength; }
  fs.writeFileSync(file, Buffer.concat(parts));
}

describe('finding the card in the opened file', () => {
  it('goes by tag text nearest the indexed spot, then by the spot alone', () => {
    const doc = make([['tag', 'A'], ['normal', 'x'], ['tag', 'B'], ['tag', 'A'], ['normal', 'y']]).doc;
    const posOf = (i: number) => { let p = -1, n = 0; doc.forEach((node, pos) => { if (levelOf(node) === 4 && n++ === i) p = pos; }); return p; };
    expect(findCard(doc, 'A', 2)).toBe(posOf(2));
    expect(findCard(doc, 'A', 0)).toBe(posOf(0));
    expect(findCard(doc, 'B', 0)).toBe(posOf(1)); // moved since indexing
    expect(findCard(doc, 'Renamed', 1)).toBe(posOf(1));
    expect(findCard(doc, 'Renamed', 9)).toBeNull();
    expect(findCard(doc, 'Renamed', 1, true)).toBeNull(); // a copy has to be the card itself
    expect(findCard(doc, 'b', 0, true)).toBe(posOf(1)); // case and punctuation don't matter
  });

  it('copies the whole card, tag to the next card', () => {
    const doc = make([['tag', 'A'], ['normal', 'cite'], ['normal', 'body'], ['tag', 'B']]).doc;
    const frag = cardContent(doc, findCard(doc, 'A', 0)!)!;
    expect(frag.childCount).toBe(3);
    expect(frag.lastChild!.textContent).toBe('body');
  });

  it('shortens a cite to its author and year', () => {
    expect(shortCite('Chen 25 [Wei Chen, Nature]')).toBe('Chen 25');
    expect(shortCite('Chen 25')).toBe('Chen 25');
  });
});
