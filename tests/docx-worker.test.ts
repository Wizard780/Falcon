// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { crc32 } from 'node:zlib';
import { strFromU8, Unzip, UnzipInflate, unzipSync } from 'fflate';
import { docToDocx, documentXml } from '../src/docx/export';
import { schema } from '../src/editor/schema';

const { received, failNext } = vi.hoisted(() => ({ received: vi.fn(), failNext: vi.fn() }));
vi.mock('../src/docx/zip-worker?worker&inline', () => ({
  default: class {
    stopped = false;
    terminate() { this.stopped = true; }
    onmessage!: (e: { data: { id: number; error: string } }) => void;
    onmessageerror?: (e: MessageEvent) => void;
    postMessage(msg: { id: number; files: Record<string, Uint8Array> }, transfer: ArrayBuffer[]) {
      if (this.stopped) return;
      structuredClone(msg, { transfer });
      received(Object.values(msg.files).filter(v => v instanceof Uint8Array).map(v => v.byteLength));
      if (failNext()) { this.onmessageerror?.(new MessageEvent('messageerror')); return; }
      this.onmessage({ data: { id: msg.id, error: 'compression failed' } });
    }
  },
}));

afterEach(() => vi.unstubAllGlobals());

it('rebuilds the full document and media if compression fails after transferring their buffers', async () => {
  vi.stubGlobal('Worker', class {});
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEklEQVR4nGP4z8DAxMDAwMAAAA4gAgdLgRgVAAAAAElFTkSuQmCC';
  const img = schema.nodes.image.create({ src: 'data:image/png;base64,' + png });
  const doc = schema.nodes.doc.create(null, [schema.nodes.paragraph.create(null, img),
    ...Array.from({ length: 400 }, (_, i) => schema.nodes.paragraph.create(null, schema.text(i + ' é'.repeat(500))))]);
  const parts = unzipSync(await docToDocx(doc));
  expect(received).toHaveBeenCalledWith([0, 0]);
  expect(strFromU8(parts['word/document.xml']) === documentXml(doc)).toBe(true);
  const name = Object.keys(parts).find(k => k.startsWith('word/media/'))!;
  expect(Buffer.from(parts[name]).toString('base64')).toBe(png);
});

it('retries both concurrent saves when the shared worker fails to deliver a message', async () => {
  vi.stubGlobal('Worker', class {});
  received.mockClear();
  failNext.mockReturnValueOnce(true);
  const docs = ['A', 'B'].map(c => schema.node('doc', null, schema.node('paragraph', null, schema.text(c.repeat(260_000)))));
  const saved = await Promise.all(docs.map(doc => docToDocx(doc)));
  expect(received).toHaveBeenCalledTimes(1);
  saved.forEach((bytes, i) => expect(strFromU8(unzipSync(bytes)['word/document.xml']) === documentXml(docs[i])).toBe(true));
});

it('saves identical XML, relationships and media with and without native compression', async () => {
  const target = {
    postMessage: vi.fn(),
    onmessage: null as null | ((event: { data: unknown }) => Promise<void>),
  };
  vi.stubGlobal('self', target);
  await import('../src/docx/zip-worker');
  const bytes = new TextEncoder().encode('<w:p>Évidence — 文章 🦅</w:p>'.repeat(12_000));
  const gzip = new Response(bytes).body!.pipeThrough(new CompressionStream('gzip'));
  const nativePayload = Buffer.from(await new Response(gzip).arrayBuffer()).subarray(10, -8);
  const files = {
    '[Content_Types].xml': '<Types/>',
    'word/document.xml': bytes,
    'word/_rels/document.xml.rels': '<Relationships/>',
    // A data-descriptor signature inside an image must not end a streaming read.
    'word/media/picture.png': new Uint8Array([0, 127, 255, 80, 75, 7, 8, ...new Array(64).fill(42)]),
  };
  for (const id of [1, 2]) {
    if (id === 2) vi.stubGlobal('CompressionStream', undefined);
    await target.onmessage!({ data: { id, files } });
    const result = target.postMessage.mock.calls.at(-1)![0];
    expect(result.error).toBeUndefined();
    expect(result.id).toBe(id);
    const zip = Buffer.from(result.out);
    const parts = unzipSync(result.out);
    let dir = zip.readUInt32LE(zip.length - 6);
    for (const name of Object.keys(files)) {
      const local = zip.readUInt32LE(dir + 42);
      const length = zip.readUInt16LE(dir + 28);
      expect(zip.toString('utf8', dir + 46, dir + 46 + length)).toBe(name);
      // Streaming readers need the sizes in the local header for stored entries.
      expect(zip.readUInt16LE(local + 6) & 8).toBe(0);
      expect(zip.readUInt16LE(local + 8)).toBe(name.endsWith('.png') ? 0 : 8);
      expect(zip.readUInt32LE(local + 14)).toBe(crc32(parts[name]));
      expect(zip.readUInt32LE(local + 22)).toBe(parts[name].length);
      expect(zip.subarray(local + 6, local + 26)).toEqual(zip.subarray(dir + 8, dir + 28));
      if (name === 'word/document.xml') {
        const start = local + 30 + length + zip.readUInt16LE(local + 28);
        const payload = zip.subarray(start, start + zip.readUInt32LE(local + 18));
        expect(payload.equals(nativePayload)).toBe(id === 1);
      }
      dir += 46 + length + zip.readUInt16LE(dir + 30) + zip.readUInt16LE(dir + 32);
    }
    const streamed = new Map<string, Uint8Array[]>();
    const stream = new Unzip(file => {
      const chunks: Uint8Array[] = [];
      streamed.set(file.name, chunks);
      file.ondata = (err, chunk) => { if (err) throw err; chunks.push(chunk); };
      file.start();
    });
    stream.register(UnzipInflate);
    stream.push(result.out, true);
    for (const name of Object.keys(files)) expect(Buffer.concat(streamed.get(name)!).equals(parts[name])).toBe(true);
    expect(Buffer.compare(parts['word/document.xml'], bytes)).toBe(0);
    expect(strFromU8(parts['word/_rels/document.xml.rels'])).toBe(files['word/_rels/document.xml.rels']);
    expect(parts['word/media/picture.png']).toEqual(files['word/media/picture.png']);
  }
});
