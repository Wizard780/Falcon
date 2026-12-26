// The desktop crash-recovery file grows by a line per backup instead of being written whole: reading it back must give
// exactly what a whole copy would, after any run of edits, and a file cut short or damaged anywhere in its lines must
// give an earlier backup, never a wrong one or nothing.
import { docxBytes, freshStorage, mountApp, unmountAll } from './app-harness'; // first: it puts the desktop bridge in place
import type { Node as PMNode } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import { describe, expect, it } from 'vitest';
import { schema } from '../src/editor/schema';
import { diskRecord, onDisk, packDisk, packList, unpackList, type Backup, type OnDisk } from '../src/ui/recovery';

const { doc, paragraph, image, table, table_row, table_cell } = schema.nodes;
const { bold, underline } = schema.marks;
const dec = new TextDecoder();

/** A small seeded random source, so a failure names its seed. */
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  const next = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T,>(a: readonly T[]) => a[Math.floor(next() * a.length)] };
}
type R = ReturnType<typeof rng>;
const WORDS = ['warming', 'nato', '“quoted”', 'é', '世界', '🪶', 'a\u2028b', '"', '\\', 'deterrence', ' ', 'x'];
const words = (r: R, n: number) => Array.from({ length: n }, () => r.pick(WORDS)).join(' ');
const pic = (r: R) => image.create({ src: `data:image/png;base64,${r.pick(['AAAA', 'BBBB', 'CCCC', 'DDDD'])}` });
function block(r: R): PMNode {
  const k = r.int(20);
  if (k === 0) return paragraph.create(null, [schema.text(words(r, 3) || 'p'), pic(r)]);
  if (k === 1) return table.create(null, table_row.create(null, table_cell.create(null, paragraph.create(null, schema.text(words(r, 2) || 'c')))));
  if (k === 2) return paragraph.create();
  const t = words(r, 1 + r.int(30)) || 'w';
  return paragraph.create({ style: r.pick(['normal', 'tag', 'pocket', 'block', 'hat']) }, schema.text(t, r.int(3) ? [] : [bold.create()]));
}
const docOf = (blocks: PMNode[]) => doc.create(null, blocks.length ? blocks : [paragraph.create()]);

type Item = { meta: { name: string; path?: string }; doc: PMNode; active: boolean; dirty?: boolean; speech?: boolean };
/** One random edit, the kind a user makes: typing (a real transaction, which keeps every other block), formatting a
 *  run, pasting, deleting, pictures, tables, undo-like swaps back to an older doc, opening, closing, switching. */
function edit(r: R, items: Item[], olds: PMNode[]) {
  const it = r.pick(items), blocks = [...it.doc.content.content];
  const k = r.int(16);
  if (k <= 4) { // typing
    const positions: number[] = [];
    it.doc.descendants((n, pos) => { if (n.isTextblock) positions.push(pos + 1 + r.int(n.content.size + 1)); return !n.isTextblock; });
    if (positions.length) { it.doc = new Transform(it.doc).insert(r.pick(positions), schema.text(r.pick(['x', 'word ', '🪶', '"']))).doc; return; }
  }
  const at = r.int(blocks.length + 1), len = r.int(Math.min(5, blocks.length - at) + 1);
  if (k === 5) blocks.splice(at, 0, ...Array.from({ length: 1 + r.int(4) }, () => block(r))); // paste
  else if (k === 6) blocks.splice(at, len); // delete
  else if (k === 7) blocks.splice(at, len, ...blocks.slice(at, at + len).map((b) => (b.isTextblock ? b.mark(b.content.size ? [underline.create()] : []) && schema.nodes.paragraph.create({ style: 'tag' }, b.content) : b))); // format
  else if (k === 8) blocks.splice(at, 0, paragraph.create(null, [schema.text('pic'), pic(r)])); // a picture
  else if (k === 9) { const ti = blocks.findIndex((b) => b.type === table); if (ti >= 0) blocks[ti] = table.create(null, table_row.create(null, table_cell.create(null, paragraph.create(null, schema.text(words(r, 2) || 't'))))); }
  else if (k === 10 && olds.length) { it.doc = r.pick(olds); return; } // undo / redo / restore: an older doc, its blocks the same objects
  else if (k === 11) { it.dirty = !it.dirty; return; } // saved / edited again
  else if (k === 12) { items.forEach((i) => { i.active = false; }); r.pick(items).active = true; return; } // switch
  else if (k === 13 && items.length < 4) { items.splice(r.int(items.length + 1), 0, { meta: { name: `Doc ${r.int(99)}` }, doc: docOf(Array.from({ length: 1 + r.int(30) }, () => block(r))), active: false, dirty: true }); return; } // open
  else if (k === 14 && items.length > 1) { items.splice(r.int(items.length), 1); if (!items.some((i) => i.active)) items[0].active = true; return; } // close
  else if (k === 15) { it.doc = docOf(it.doc.content.content.map((b) => schema.nodeFromJSON(b.toJSON()))); return; } // a doc rebuilt (state swap): same JSON, new objects
  it.doc = docOf(blocks);
}
const same = (list: Backup[]) => list.map((b) => ({ meta: b.meta, active: b.active, dirty: b.dirty, speech: b.speech, at: b.at, doc: b.doc.toJSON() }));
const cat = (a: Uint8Array, b: Uint8Array) => { const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };

/** Runs `steps` edits, backing up after each the way the app does; returns each backup's expected reading and where its line ends. */
function run(seed: number, steps: number) {
  const r = rng(seed);
  const items: Item[] = [{ meta: { name: 'AT Neg', path: '/x/AT Neg.docx' }, doc: docOf(Array.from({ length: 5 + r.int(60) }, () => block(r))), active: true }];
  if (r.int(2)) items.push({ meta: { name: 'Speech' }, doc: docOf([block(r)]), active: false, dirty: true, speech: true });
  let file: Uint8Array = new Uint8Array(), held: OnDisk | null = null, wholes = 0, lines = 0;
  const olds: PMNode[] = [];
  const seen: { file: Uint8Array; end: number; want: ReturnType<typeof same> }[] = [];
  for (let s = 0; s < steps; s++) {
    for (const i of items) olds.push(i.doc);
    edit(r, items, olds);
    const list = items.map((i) => ({ ...i })) as Backup[];
    const record: ReturnType<typeof diskRecord> = held ? diskRecord(list, list, held) : null;
    if (record) { file = cat(file, record.bytes); held = record.disk; lines++; }
    else { file = packDisk(list, list, `id${s}`); held = { ...onDisk(list, list, `id${s}`), size: file.length }; wholes++; }
    const want = same(unpackList(packList(list, list)));
    expect(same(unpackList(dec.decode(file))), `seed ${seed} step ${s}`).toEqual(want);
    seen.push({ file, end: file.length, want });
  }
  return { seen, wholes, lines };
}

describe('crash recovery file that grows by a line per backup', () => {
  it('reads back exactly what a whole copy holds, after every edit of many random runs', () => {
    let wholes = 0, lines = 0;
    for (let seed = 1; seed <= 150; seed++) { const r = run(seed, 40); wholes += r.wholes; lines += r.lines; }
    expect(lines).toBeGreaterThan(1000); // the runs did exercise the lines, not only whole copies
    expect(wholes).toBeGreaterThan(1000);
  });

  it('cut short anywhere in its lines, or with any byte damaged there, gives an earlier backup, never a wrong one', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const { seen } = run(seed, 25);
      const last = seen[seen.length - 1];
      const ofFile = seen.filter((x) => x.file.length <= last.file.length && x.file.subarray(0, x.end).every((b, i) => b === last.file[i]));
      const base = ofFile[0].end; // the whole copy these lines follow
      const r = rng(seed);
      for (let cut = base; cut <= last.end; cut++) {
        const want = [...ofFile].reverse().find((x) => x.end <= cut)!.want;
        expect(same(unpackList(dec.decode(last.file.subarray(0, cut)))), `seed ${seed} cut at ${cut}`).toEqual(want);
      }
      for (let n = 0; n < 60 && last.end > base + 1; n++) {
        // past the newline that ends the whole copy: a line's own newline damaged spoils the line before it too
        const at = base + 1 + r.int(last.end - base - 1), bad = last.file.slice();
        bad[at] ^= 1 << r.int(8);
        const want = [...ofFile].reverse().find((x) => x.end < at)!.want;
        expect(same(unpackList(dec.decode(bad))), `seed ${seed} byte ${at}`).toEqual(want);
      }
    }
  });

  it('typing in a big file adds the paragraph typed in, not the whole file', () => {
    const blocks = Array.from({ length: 4000 }, (_, i) => paragraph.create({ style: i % 9 ? 'normal' : 'tag' }, schema.text(`Card ${i} ${'warrant '.repeat(40)}`)));
    let d = doc.create(null, blocks);
    const list = (): Backup[] => [{ meta: { name: 'AT Neg', path: '/x/AT Neg.docx' }, doc: d, active: true, dirty: true }];
    const whole = packDisk(list(), list(), 'a');
    let held: OnDisk = { ...onDisk(list(), list(), 'a'), size: whole.length }, added = 0, file: Uint8Array = whole;
    for (let i = 0; i < 60; i++) {
      d = new Transform(d).insert(1 + 2000 * 330 + i * 5, schema.text('word ')).doc;
      const l = list(), record = diskRecord(l, l, held);
      expect(record, `pause ${i}`).not.toBeNull();
      expect(record!.bytes.length).toBeLessThan(1000);
      added += record!.bytes.length; held = record!.disk; file = cat(file, record!.bytes);
    }
    expect(added * 20).toBeLessThan(whole.length); // 60 pauses: under 5% of one whole copy (whole copies: 6000%)
    const l = list();
    expect(same(unpackList(dec.decode(file)))).toEqual(same(unpackList(packList(l, l))));
  });

  it('sends a whole copy when a line would not be exact or would grow too long', () => {
    const a = doc.create(null, Array.from({ length: 50 }, (_, i) => paragraph.create(null, schema.text(`p${i} `.repeat(30)))));
    const list = (d: PMNode, more: Partial<Backup> = {}): Backup[] => [{ meta: { name: 'A' }, doc: d, active: true, ...more }];
    const held = { ...onDisk(list(a), list(a), 'a'), size: packDisk(list(a), list(a), 'a').length };
    const swap = (k: number, b: PMNode) => doc.create(null, a.content.content.map((x, i) => (i === k ? b : x)));
    expect(diskRecord(list(swap(3, paragraph.create(null, schema.text('typed')))), list(a), held)).not.toBeNull();
    expect(diskRecord(list(swap(3, paragraph.create(null, [schema.text('p'), image.create({ src: 'data:image/png;base64,AAAA' })]))), list(a), held)).toBeNull(); // a picture
    expect(diskRecord(list(swap(3, table.create(null, table_row.create(null, table_cell.create(null, paragraph.create()))))), list(a), held)).toBeNull(); // a table
    expect(diskRecord([...list(a), ...list(a)], list(a), held)).toBeNull(); // a doc opened
    expect(diskRecord(list(doc.create(null, a.content.content.map((b) => schema.nodeFromJSON(b.toJSON())))), list(a), held)).toBeNull(); // every block new: over an eighth of the copy
  });
});

describe('lines that must not be applied', () => {
  const blocks = Array.from({ length: 40 }, (_, i) => paragraph.create(null, schema.text(`p${i} `.repeat(30))));
  const at = (d: PMNode): Backup[] => [{ meta: { name: 'A' }, doc: d, active: true, dirty: true }];
  /** A backup the way the app takes it: a line when diskRecord gives one, a whole copy otherwise. */
  const back = (file: Uint8Array, held: OnDisk, l: Backup[], id: string) => {
    const record = diskRecord(l, l, held);
    return record ? { file: cat(file, record.bytes), held: record.disk } : { file: packDisk(l, l, id), held: { ...onDisk(l, l, id), size: packDisk(l, l, id).length } };
  };

  it('a change only to the doc\'s references survives a crash', () => {
    const a = doc.create(null, blocks), l0 = at(a);
    const whole = packDisk(l0, l0, 'A');
    const cited = doc.create({ references: [{ id: 'r1', text: 'Smith 24' }] }, blocks); // the same blocks: only the attribute moved
    const { file } = back(whole, { ...onDisk(l0, l0, 'A'), size: whole.length }, at(cited), 'B');
    expect(unpackList(dec.decode(file))[0].doc.attrs.references).toEqual([{ id: 'r1', text: 'Smith 24' }]);
  });

  it('lines left from an older whole copy are skipped, the first one too', () => {
    const a = doc.create(null, blocks), l0 = at(a);
    const typed = doc.create(null, blocks.map((b, i) => (i === 5 ? paragraph.create(null, schema.text('TYPED')) : b)));
    const record = diskRecord(at(typed), at(typed), { ...onDisk(l0, l0, 'A'), size: 100_000 })!;
    // a kill after the new copy B was renamed in, before A's lines were cleared: they still sit beside it
    const newer = packDisk(l0, l0, 'B');
    expect(unpackList(dec.decode(cat(newer, record.bytes)))[0].doc.eq(a)).toBe(true);
    // and a copy an older version wrote has no id: nothing follows it
    expect(unpackList(dec.decode(cat(packDisk(l0, l0), record.bytes)))[0].doc.eq(a)).toBe(true);
    expect(unpackList(dec.decode(cat(packDisk(l0, l0, 'A'), record.bytes)))[0].doc.eq(typed)).toBe(true); // its own copy: applied
  });
});

describe('the app sends lines between whole copies', () => {
  const BIG = Array.from({ length: 450 }, (_, i) => `Card ${i} ${'warrant '.repeat(125)}`);
  /** The desktop app's side, as electron/main.cjs keeps it: a line goes only after the copy it names, in turn. */
  const desktop = (data: Uint8Array) => {
    const parts = new Map<number, Uint8Array[]>();
    const take = (id: number) => { const l = parts.get(id) ?? []; parts.delete(id); return dec.decode(Buffer.concat(l)); };
    const d = { file: '', full: null as string | null, seq: 0, wholes: 0, lines: 0, refused: 0, failed: (_lost: boolean) => {} };
    const bridge = {
      saveFile: async (o: { path?: string; name: string }) => ({ name: o.name, path: o.path ?? `/x/${o.name}` }),
      openFile: async () => ({ name: 'AT Neg.docx', path: '/x/AT Neg.docx', data }),
      sendPart: (id: number, b: Uint8Array | null) => { if (!b) parts.delete(id); else parts.set(id, [...(parts.get(id) ?? []), b.slice()]); },
      recovery: {
        read: () => d.file,
        write: (m: Uint8Array | { parts: number; id: string }) => { d.file = m instanceof Uint8Array ? dec.decode(m) : take(m.parts); d.full = m instanceof Uint8Array ? null : m.id; d.seq = 0; d.wholes++; },
        line: (m: { parts: number; base: string; seq: number }) => {
          const text = take(m.parts);
          if (m.base === d.full && m.seq === d.seq + 1) { d.file += text; d.seq++; d.lines++; } else { d.full = null; d.refused++; d.failed(true); }
        },
        onFailed: (cb: (lost: boolean) => void) => { d.failed = cb; },
      },
    };
    return { d, bridge };
  };

  it('typing pauses add lines; a refused line or the page going away brings a whole copy; a crash brings it all back', async () => {
    await freshStorage();
    const { d, bridge } = desktop(await docxBytes(...BIG));
    const app = await mountApp(bridge);
    await app.menu('open', 300);
    const pause = async (t: string) => { await app.type(t); await app.act(() => {}, 1200); };
    await pause('ONE ');
    expect(unpackList(d.file.split('\n')[0])[0].doc.textContent.startsWith('ONE Card 0')).toBe(true); // the first edit after opening: a whole copy
    await pause('TWO ');
    await pause('THREE ');
    const wholes = d.wholes;
    expect(d.lines).toBeGreaterThanOrEqual(2);
    expect(unpackList(d.file)[0].doc.textContent.startsWith('ONE TWO THREE Card 0')).toBe(true);
    d.full = null; // as if a write failed: the next line is refused, and the page sends a whole copy after it
    await pause('FOUR ');
    await app.act(() => {}, 1500);
    expect(d.refused).toBe(1);
    expect(d.wholes).toBe(wholes + 1);
    expect(unpackList(d.file)[0].doc.textContent.startsWith('ONE TWO THREE FOUR Card 0')).toBe(true);
    await pause('FIVE ');
    expect(d.file).toContain('\n'); // a line again
    await app.menu('save', 300);
    await app.act(() => { dispatchEvent(new Event('pagehide')); }); // a whole copy, of the saved doc
    const w = d.wholes;
    await pause('SIX '); // it became unsaved: that pause's copy is whole, so an older version would find the edit
    expect(d.wholes).toBe(w + 1);
    expect(unpackList(d.file.split('\n')[0])[0].doc.textContent.startsWith('ONE TWO THREE FOUR FIVE SIX Card 0')).toBe(true);
    await app.act(() => { dispatchEvent(new Event('pagehide')); });
    expect(d.file).not.toContain('\n'); // the page going away leaves a whole copy, which any version reads
    await unmountAll();
    const back = await mountApp(bridge);
    expect(back.text().startsWith('ONE TWO THREE FOUR FIVE SIX Card 0')).toBe(true);
    await unmountAll();
  }, 20000);
});
