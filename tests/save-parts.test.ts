// @vitest-environment node
// The desktop app's save: only what changed is written and compressed, and the parts are the ones a whole save gives.
import { inflateRawSync, crc32 as nativeCrc, constants, deflateRawSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import { EditorState } from 'prosemirror-state';
import { Node as PMNode } from 'prosemirror-model';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { docToDocx, warmDocx } from '../src/docx/export';
import { crc32, joinCrc, storedBlocks } from '../src/docx/zip';
import { schema } from '../src/editor/schema';

const page = globalThis as { falcon?: { deflate: unknown } };
const deflate = vi.fn(async (bytes: Uint8Array, stored?: boolean) => ({ crc: nativeCrc(bytes), data: stored ? null : new Uint8Array(deflateRawSync(bytes, { finishFlush: constants.Z_SYNC_FLUSH })) }));
beforeEach(() => { deflate.mockClear(); page.falcon = { deflate }; });
afterEach(() => { delete page.falcon; });

const png = (n: number) => 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 0, n, 1, 2, 3]).toString('base64');
const { paragraph, image, footnote, table, table_row, table_cell } = schema.nodes;
const link = (n: number) => schema.text(`site ${n}`, [schema.marks.link.create({ href: `https://x.org/${n}` })]);
const cell = (s: string) => table_cell.create(null, paragraph.create(null, schema.text(s)));
/** Every kind of block, in enough of it for several runs. */
function sample(): PMNode {
  const blocks: PMNode[] = [];
  for (let i = 0; i < 900; i++) {
    const words = schema.text(`${i} évidence — ${'warrant & <claim> '.repeat(90)}`, i % 3 ? [] : [schema.marks.underline.create()]);
    const kids = [words];
    if (i % 40 === 5) kids.push(link(i % 80));
    if (i % 100 === 7) kids.push(image.create({ src: png(i % 200) }));
    if (i % 150 === 9) kids.push(footnote.create({ content: [link(i).toJSON(), schema.text(' note').toJSON()] }));
    blocks.push(paragraph.create({ style: i % 50 ? 'normal' : 'tag' }, kids));
    if (i % 200 === 3) blocks.push(table.create(null, table_row.create(null, [cell('a'), cell('b')])), table.create(null, table_row.create(null, cell('c'))));
  }
  return schema.nodes.doc.create(null, blocks);
}
/** Same parts in the same order as the save without the desktop app, and headers a strict reader accepts. */
async function same(doc: PMNode) {
  const fast = await docToDocx(doc);
  delete page.falcon;
  const whole = await docToDocx(doc);
  page.falcon = { deflate };
  const a = unzipSync(fast), b = unzipSync(whole);
  expect(Object.keys(a)).toEqual(Object.keys(b));
  for (const name of Object.keys(b)) expect(Buffer.compare(a[name], b[name]), name).toBe(0);
  const zip = Buffer.from(fast);
  let dir = zip.readUInt32LE(zip.length - 6);
  for (const name of Object.keys(b)) {
    const local = zip.readUInt32LE(dir + 42), n = zip.readUInt16LE(dir + 28);
    expect(zip.toString('utf8', local + 30, local + 30 + n)).toBe(name);
    expect(zip.subarray(local + 4, local + 30)).toEqual(zip.subarray(dir + 6, dir + 32));
    const data = zip.subarray(local + 30 + n, local + 30 + n + zip.readUInt32LE(local + 18));
    const plain = zip.readUInt16LE(local + 8) ? inflateRawSync(data) : data;
    expect(plain.length).toBe(zip.readUInt32LE(local + 22));
    expect(nativeCrc(plain)).toBe(zip.readUInt32LE(local + 14));
    // it starts with a stored block: this is the desktop app's way, not the page falling back on its own
    if (name === 'word/document.xml') expect(data[0]).toBe(0);
    dir += 46 + n;
  }
  return fast.length / whole.length;
}
const big = () => deflate.mock.calls.filter(([b]) => b.length > 1000).length;

it('gives the parts a whole save gives, first and after each kind of edit, compressing only the run that changed', async () => {
  let state = EditorState.create({ doc: sample() });
  await same(state.doc);
  const runs = big();
  expect(runs).toBeGreaterThan(3);
  const at = (i: number) => { let p = 0; for (let k = 0; k < i; k++) p += state.doc.child(k).nodeSize; return p + 1; };
  const edit = async (tr: typeof state.tr, most: number) => { state = state.apply(tr); deflate.mockClear(); await same(state.doc); expect(big()).toBeLessThanOrEqual(most); };
  await edit(state.tr, 0);
  await edit(state.tr.insertText('x', at(450)), 1);
  await edit(state.tr.split(at(450) + 1), 1);
  await edit(state.tr.delete(at(300) - 1, at(420) - 1), 3);
  await edit(state.tr.insert(at(2) - 1, PMNode.fromJSON(schema, state.doc.cut(at(100) - 1, at(700) - 1).toJSON()).content), 99); // its pictures renumber the ones after
  await edit(state.tr.insertText('first', 1), 2);
  // a new link, picture and footnote near the top renumber everything after them
  await edit(state.tr.insert(at(1) - 1, paragraph.create(null, [link(999), image.create({ src: png(250) }), footnote.create({ content: [schema.text('new').toJSON()] })])), 99);
  await edit(state.tr.delete(at(1) - 1, at(2) - 1), 99);
  await edit(state.tr.addMark(1, state.doc.content.size - 1, schema.marks.bold.create()), 99);
});

it('compresses ahead, so the save after it has nothing left to compress', async () => {
  const doc = sample();
  await warmDocx(doc, () => false);
  deflate.mockClear();
  await docToDocx(doc);
  expect(big()).toBe(0);
  const other = sample();
  deflate.mockClear();
  let turns = 0;
  await warmDocx(other, () => ++turns > 1);
  expect(turns).toBe(2);
  expect(deflate).toHaveBeenCalledTimes(2);
});

it('still saves when the desktop app fails to compress', async () => {
  const doc = sample();
  deflate.mockRejectedValueOnce(new Error('gone'));
  const parts = unzipSync(await docToDocx(doc));
  delete page.falcon;
  expect(Buffer.compare(parts['word/document.xml'], unzipSync(await docToDocx(doc))['word/document.xml'])).toBe(0);
  page.falcon = { deflate };
  await same(doc);
});

it('joins CRCs and stores blocks of any length', () => {
  const bytes = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7919) >> 3);
  for (const cut of [0, 1, 7, 65_535, 65_536, 199_999, 200_000]) {
    const a = bytes.subarray(0, cut), b = bytes.subarray(cut);
    expect(joinCrc(crc32(a), crc32(b), b.length)).toBe(nativeCrc(bytes));
    expect(Buffer.compare(inflateRawSync(Buffer.concat([storedBlocks(a), storedBlocks(b, true)])), bytes)).toBe(0);
  }
});
