// A joiner's preview (src/collab/live-preview.ts, live.ts T_PREVIEW_OK / T_PREVIEW): the doc's top, then all of it, before
// the live doc. Held to: what comes in is untrusted (caps, schema, repair, no pictures), anything wrong means no preview,
// the live doc always wins, and sessions with the released Falcon (tests/live-released.ts, v0.2.8's live.ts) work both ways.
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { createState, createView, markMap } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { docOf, liveState, SCHEMA_ID } from '../src/collab/live-doc';
import { host, join, type LiveSession } from '../src/collab/live';
import * as released from './live-released';
import { BLANK_PICTURE, decodePreview, encodePreview, MAX_PREVIEW_JSON, PREVIEW_HEAD } from '../src/collab/live-preview';
import { fakeRooms, ROOMS } from './live-relay-fake';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 6000, what = 'condition') {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(20); }
}
beforeAll(() => {
  Object.assign(document, { elementFromPoint: () => null });
  const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => zero as DOMRect;
  Element.prototype.scrollIntoView = () => {};
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
type Session = LiveSession | released.LiveSession;
let relay: ReturnType<typeof fakeRooms>;
const open: { s: Session; view?: EditorView }[] = [];
beforeEach(() => { relay = fakeRooms(); });
afterEach(() => { for (const o of open.splice(0)) { o.s.stop(); o.view?.destroy(); } relay.restore(); document.body.innerHTML = ''; });

const P = (style: string, text: string) => schema.node('paragraph', { style }, text ? [schema.text(text)] : []);
const PIC = 'data:image/png;base64,iVBORw0KGgo=';
const pic = (w: number | null, h: number | null) => schema.nodes.image.create({ src: PIC, width: w, height: h });
const bigDoc = (n = 400) => schema.node('doc', null, [
  schema.node('paragraph', null, [schema.text('Top '), pic(120, 80)]),
  ...Array.from({ length: n }, (_, i) => P(i % 10 ? 'normal' : 'tag', `Paragraph ${i} of the file, with some words in it to make it longer`))]);
const noop = () => {};
const mm = (d: PMNode) => markMap(d);
/** `d` as a preview shows it: every picture blank, at its size */
const blanked = (d: PMNode) => schema.nodeFromJSON(JSON.parse(JSON.stringify(d.toJSON()).replaceAll(PIC, BLANK_PICTURE)));
const gz = async (b: Uint8Array) => new Uint8Array(await new Response(new Response(b.slice()).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
const te = new TextEncoder();

function mount(s: Session, doc: PMNode) {
  const el = document.createElement('div');
  document.body.append(el);
  const view = createView(el, () => {}, liveState(createState(doc), s.binding, s.me));
  const o = open.find((x) => x.s === s);
  if (o) o.view = view;
  return view;
}
function start(doc: PMNode, opts: { preview?: boolean; old?: boolean } = {}) {
  const make = opts.old ? released.host : host;
  let view: EditorView | undefined;
  const s = make({ relay: ROOMS, doc: 'Econ DA', name: 'Avery', onChange: noop, ...(opts.preview !== false && !opts.old && { preview: true }) }, doc);
  open.push({ s });
  view = mount(s, doc);
  // the snapshot comes a moment after the preview, as over a real link (here it would land in the same millisecond)
  const o = s as unknown as { answerNow?: (...a: unknown[]) => void };
  const now = o.answerNow?.bind(s);
  if (now) o.answerNow = (...a) => { setTimeout(() => now(...a), 300); };
  return { s, view };
}
async function enter(from: Session, opts: { old?: boolean; name?: string } = {}) {
  const shown: PMNode[] = [];
  const make = opts.old ? released.join : join;
  const s = make({ relay: ROOMS, name: opts.name ?? 'Blake', onChange: noop, ...(!opts.old && { onPreview: (d: PMNode) => shown.push(d) }) }, from.invite());
  open.push({ s });
  await s.ready;
  const readyShown = shown.length;
  const view = mount(s, docOf(s.binding)!);
  await sleep(0);
  return { s, view, shown, readyShown };
}
/** The tags of each part this session sends, as it sends them */
function sentTags(s: Session) {
  const out: number[][] = [];
  const o = s as unknown as { send: (kind: number, list: [number, Uint8Array][], ...rest: unknown[]) => Promise<void> };
  const send = o.send.bind(s);
  o.send = (kind, list, ...rest) => { out.push(list.map(([t]) => t)); return send(kind, list, ...rest); };
  return out;
}

describe('a preview, made and read', () => {
  it('the top is cut by size, about a screen; the whole is the doc; pictures keep their size with nothing in them', async () => {
    const d = bigDoc(400);
    const { head, whole } = await encodePreview(d);
    const top = (await decodePreview(head!))!, all = (await decodePreview(whole))!;
    expect(JSON.stringify(top.toJSON()).length).toBeLessThanOrEqual(PREVIEW_HEAD + 200);
    expect(top.childCount).toBeGreaterThan(50);
    expect(top.childCount).toBeLessThan(d.childCount);
    for (let i = 0; i < top.childCount; i++) expect(top.child(i).eq(all.child(i))).toBe(true);
    expect(all.eq(blanked(d))).toBe(true);
    const img = all.child(0).child(1);
    expect([img.attrs.src, img.attrs.width, img.attrs.height]).toEqual([BLANK_PICTURE, 120, 80]);
    expect(new TextDecoder().decode(await new Response(new Response(whole.slice()).body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())).not.toContain('iVBORw0KGgo');
    // a doc of one screen or less: just the whole
    expect((await encodePreview(bigDoc(3))).head).toBeNull();
  });

  it('making a preview leaves the doc it reads as it was: its pictures keep what they show', async () => {
    const d = bigDoc(400), before = JSON.stringify(d.toJSON());
    await encodePreview(d);
    expect(d.child(0).child(1).attrs.src).toBe(PIC);
    expect(JSON.stringify(d.toJSON())).toBe(before);
  });

  it('a few huge condensed cards: the top is still cut by size, at one card at least', async () => {
    const run = (i: number) => schema.text(`word${i} `.repeat(5), i % 2 ? [schema.marks.underline.create()] : []);
    const card = (k: number) => [P('tag', `Card ${k}`), P('normal', 'Smith 24'), schema.node('paragraph', { style: 'normal' }, Array.from({ length: 400 }, (_, i) => run(i)))];
    const d = schema.node('doc', null, Array.from({ length: 6 }, (_, k) => card(k)).flat());
    const { head } = await encodePreview(d);
    const top = (await decodePreview(head!))!;
    expect(top.childCount).toBeGreaterThanOrEqual(1);
    expect(top.childCount).toBeLessThan(d.childCount);
  });

  it('anything wrong with what came in is no preview: not gzip, not JSON, not a doc, an unknown node, too big zipped or unzipped', async () => {
    expect(await decodePreview(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(await decodePreview(await gz(te.encode('not json')))).toBeNull();
    expect(await decodePreview(await gz(te.encode('{"type":"paragraph","content":[]}')))).toBeNull();
    expect(await decodePreview(await gz(te.encode('[1,2,3]')))).toBeNull();
    expect(await decodePreview(await gz(te.encode('{"type":"doc","content":[{"type":"mystery"}]}')))).toBeNull();
    expect(await decodePreview(await gz(te.encode('{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":""}]}]}')))).toBeNull();
    const deep = '{"type":"doc","content":[' + '{"type":"blockquote","content":['.repeat(20_000) + ']}'.repeat(20_000) + ']}';
    expect(await decodePreview(await gz(te.encode(deep)))).toBeNull();
    // a zip bomb: 80 MB of spaces before the doc, a few hundred KB zipped; reading stops at the cap
    const bomb = new Uint8Array(MAX_PREVIEW_JSON + 16 * 1024 * 1024).fill(32);
    bomb.set(te.encode('{"type":"doc","content":[]}'), bomb.length - 40);
    const z = await gz(bomb);
    expect(z.length).toBeLessThan(1024 * 1024);
    expect(await decodePreview(z)).toBeNull();
    expect(await decodePreview(new Uint8Array(9 * 1024 * 1024))).toBeNull(); // past the zipped cap
  });

  it('what came in is repaired as a live doc is, and a picture in it shows nothing from it', async () => {
    const j = { type: 'doc', content: [
      { type: 'paragraph', attrs: { style: 'evil' }, content: [{ type: 'text', text: 'bad style' }] },
      { type: 'paragraph', content: [{ type: 'image', attrs: { src: 'https://tracker.example/pixel.png', width: 10, height: 10 } }] },
      { type: 'text', text: 'loose text at the top' }] };
    const d = (await decodePreview(await gz(te.encode(JSON.stringify(j)))))!;
    expect(d.child(0).attrs.style).toBe('normal');
    expect(d.child(1).child(0).attrs.src).toBe(BLANK_PICTURE);
    expect(d.child(2).type.name).toBe('paragraph');
    d.check();
  });

  it('a picture named some other way the schema still reads (a type that is a list, not a string) shows nothing from it either', async () => {
    const j = { type: 'doc', content: [{ type: ['paragraph'], content: [{ type: ['image'], attrs: { src: 'https://tracker.example/pixel.png', width: 10, height: 10 } }] }] };
    const d = await decodePreview(await gz(te.encode(JSON.stringify(j))));
    const srcs: string[] = [];
    d?.descendants((n) => { if (n.type.name === 'image') srcs.push(n.attrs.src); });
    expect(srcs.filter((s) => s !== BLANK_PICTURE)).toEqual([]);
  });

  it("the session's schema id is the released one's: the preview tags aren't in it, so sessions with the released Falcon still run", () => {
    expect(SCHEMA_ID).toBe('1ovwbjd');
  });
});

describe('a preview in a session', { timeout: 30_000 }, () => {
  it('a joiner sees the top, then all of it, before the live doc, which is the host’s', async () => {
    const d = bigDoc(400);
    const A = start(d);
    await until(() => A.s.status.kind === 'live');
    const B = await enter(A.s);
    expect(B.readyShown).toBe(2);
    expect(B.shown[0].childCount).toBeLessThan(d.childCount);
    expect(B.shown[1].eq(blanked(d))).toBe(true);
    expect(mm(B.view.state.doc)).toBe(mm(A.view.state.doc));
    await until(() => B.s.status.kind === 'live');
  });

  it('released host, new joiner: no preview, and the join is as before', async () => {
    const A = start(bigDoc(100), { old: true });
    await until(() => A.s.status.kind === 'live');
    const B = await enter(A.s);
    expect(B.shown).toEqual([]);
    expect(mm(B.view.state.doc)).toBe(mm(A.view.state.doc));
    await until(() => B.s.status.kind === 'live');
  });

  it('new host, released joiner: nothing is sent it but what was before, and the join is as before', async () => {
    const A = start(bigDoc(100));
    const tags = sentTags(A.s);
    await until(() => A.s.status.kind === 'live');
    const B = await enter(A.s, { old: true });
    expect(mm(B.view.state.doc)).toBe(mm(A.view.state.doc));
    await until(() => B.s.status.kind === 'live');
    expect(tags.flat()).not.toContain(9);
    expect(tags.flat()).not.toContain(8);
  });

  it("a stray preview (sent to a slot that changed hands) leaves a released Falcon's join working", async () => {
    // the host checks the slot still holds whoever asked before each send, but a released peer could still get one in a
    // race: in each state, it ends up with the doc, live
    const A = start(bigDoc(60));
    await until(() => A.s.status.kind === 'live');
    const { whole } = await encodePreview(bigDoc(5));
    const s = released.join({ relay: ROOMS, name: 'Old', onChange: noop }, A.s.invite());
    open.push({ s });
    const onParts = (s as unknown as { onParts: (k: number, f: number, l: [number, Uint8Array][]) => void }).onParts.bind(s);
    await until(() => s.status.kind === 'syncing' || s.status.kind === 'live', 6000, 'syncing');
    onParts(3, 1, [[9, whole]]); // while syncing, before the doc
    await s.ready;
    await until(() => s.status.kind === 'live', 12_000, 'live after a stray preview');
    onParts(3, 1, [[9, whole]]); // and once live
    expect(s.status.kind).toBe('live');
    expect(mm(docOf(s.binding)!)).toBe(mm(A.view.state.doc));
  });

  it('the asker leaves before the preview is ready: nothing goes to their slot, preview or answer', async () => {
    const A = start(bigDoc(400));
    await until(() => A.s.status.kind === 'live');
    const tags = sentTags(A.s);
    const priv = A.s as unknown as { names: Map<number, { peer?: string }>; answer: (to: number, v: Uint8Array, p: boolean) => void };
    priv.names.set(7, { peer: '42' });
    const { VersionVector } = await import('loro-crdt');
    priv.answer(7, new VersionVector(null).encode(), true);
    priv.names.set(7, { peer: '43' }); // someone else in that slot now
    await sleep(300);
    // no preview (9) and no answer (it always carries T_VERSION, 3); a presence beat of its own may go out meanwhile
    expect(tags.filter((t) => t.includes(9) || t.includes(3))).toEqual([]);
  });

  it('the live doc coming in before the preview is ready: the preview is not shown', async () => {
    const A = start(bigDoc(300));
    (A.s as unknown as { answerNow: unknown }).answerNow = Object.getPrototypeOf(A.s).answerNow; // the snapshot at once
    await until(() => A.s.status.kind === 'live');
    const B = await enter(A.s);
    await sleep(300);
    expect(B.shown.length).toBe(B.readyShown); // whatever was in time, nothing once the live doc is in
  });

  it('a preview that comes in after the live doc is not shown', async () => {
    const A = start(bigDoc(60));
    await until(() => A.s.status.kind === 'live');
    const B = await enter(A.s);
    const n = B.shown.length;
    const { whole } = await encodePreview(bigDoc(5));
    (B.s as unknown as { showPreview: (b: Uint8Array) => void }).showPreview(whole);
    await sleep(200);
    expect(B.shown.length).toBe(n);
  });

  it('two joiners at once each get their own preview and the live doc', async () => {
    const d = bigDoc(300);
    const A = start(d);
    await until(() => A.s.status.kind === 'live');
    const [B, C] = await Promise.all([enter(A.s, { name: 'Blake' }), enter(A.s, { name: 'Casey' })]);
    for (const X of [B, C]) {
      expect(X.shown.at(-1)!.eq(blanked(d))).toBe(true);
      expect(mm(X.view.state.doc)).toBe(mm(A.view.state.doc));
    }
  });

  it('a slow answer and an ask to the next peer: a top that comes in after all of it never replaces it', async () => {
    const d = bigDoc(300);
    const A = start(d);
    await until(() => A.s.status.kind === 'live');
    let cView: EditorView | undefined;
    const c = join({ relay: ROOMS, name: 'Casey', onChange: noop, preview: true }, A.s.invite());
    open.push({ s: c });
    await c.ready;
    cView = mount(c, docOf(c.binding)!);
    await until(() => c.status.kind === 'live');
    // both answer slowly, so the joiner asks the second before the first's snapshot is in
    for (const s of [A.s, c]) {
      const o = s as unknown as { answerNow: (...a: unknown[]) => void }, now = o.answerNow.bind(s);
      o.answerNow = (...a) => { setTimeout(() => now(...a), 1500); };
    }
    const shown: number[] = [];
    const s = join({ relay: ROOMS, name: 'Blake', onChange: noop, askWait: 400, onPreview: (x) => shown.push(x.childCount) }, A.s.invite());
    open.push({ s });
    await s.ready;
    await sleep(300);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.at(-1)).toBe(d.childCount);
    for (let i = 1; i < shown.length; i++) expect(shown[i]).toBeGreaterThan(shown[i - 1]);
  });

  it('previews coming in from the peer asked restart the ask wait: an answer slowed by them is not asked of the next peer too', async () => {
    const d = bigDoc(300);
    const A = start(d);
    await until(() => A.s.status.kind === 'live');
    const c = join({ relay: ROOMS, name: 'Casey', onChange: noop }, A.s.invite());
    open.push({ s: c });
    await c.ready;
    mount(c, docOf(c.binding)!);
    await until(() => c.status.kind === 'live');
    // each preview takes 0.4 s to go out, as over a slow link; the snapshot follows them (and start's 0.3 s)
    const o = A.s as unknown as { send: (kind: number, list: [number, Uint8Array][], ...rest: unknown[]) => Promise<void> }, send = o.send.bind(A.s);
    o.send = async (kind, list, ...rest) => { if (list.some(([t]) => t === 9)) await sleep(400); return send(kind, list, ...rest); };
    const shown: PMNode[] = [];
    const s = join({ relay: ROOMS, name: 'Blake', onChange: noop, askWait: 600, onPreview: (x) => shown.push(x) }, A.s.invite());
    const asks = sentTags(s);
    open.push({ s });
    await s.ready;
    mount(s, docOf(s.binding)!);
    await until(() => s.status.kind === 'live');
    expect(shown.length).toBeGreaterThan(0); // the host answered, with its previews
    expect(asks.filter((t) => t.includes(8)).length).toBe(1); // and nobody else was asked
  });

  it('a peer that sends previews and never its answer delays the join a bounded time, then it goes on as without one', async () => {
    const A = start(bigDoc(60), { preview: false });
    await until(() => A.s.status.kind === 'live');
    (A.s as unknown as { answerNow: () => void }).answerNow = () => {}; // never answers
    const s = join({ relay: ROOMS, name: 'Blake', onChange: noop, askWait: 300, onPreview: noop }, A.s.invite());
    open.push({ s });
    const { whole } = await encodePreview(bigDoc(5));
    const at = Date.now();
    const feed = setInterval(() => (s as unknown as { onParts: (k: number, f: number, l: [number, Uint8Array][]) => void }).onParts(3, 0, [[9, whole]]), 100);
    try { await until(() => s.status.kind === 'waiting', 4000, 'waiting'); } finally { clearInterval(feed); }
    expect(Date.now() - at).toBeLessThan(2000);
  });

  it('the connection drops while the preview comes in: the joiner gets the doc once it is back', async () => {
    const d = bigDoc(300);
    const A = start(d);
    await until(() => A.s.status.kind === 'live');
    const shown: PMNode[] = [];
    const s = join({ relay: ROOMS, name: 'Blake', onChange: noop, onPreview: (x) => { shown.push(x); if (shown.length === 1) relay.dropAll(); } }, A.s.invite());
    open.push({ s });
    await until(() => shown.length > 0, 6000, 'a preview');
    await s.ready;
    const view = mount(s, docOf(s.binding)!);
    await until(() => s.status.kind === 'live', 12_000, 'live after the drop');
    expect(mm(view.state.doc)).toBe(mm(A.view.state.doc));
  });

  it('the connection drops after the whole preview came in: once it is back, a preview can show again', async () => {
    const d = bigDoc(300);
    const A = start(d);
    await until(() => A.s.status.kind === 'live');
    const o = A.s as unknown as { answerNow: (...a: unknown[]) => void }, now = o.answerNow.bind(A.s);
    let first = true;
    o.answerNow = (...a) => { if (first) { first = false; return; } now(...a); }; // the first answer is lost with the connection
    const shown: number[] = [];
    let dropped = -1;
    const s = join({ relay: ROOMS, name: 'Blake', onChange: noop, onPreview: (x) => { shown.push(x.childCount); if (shown.length === 2) { dropped = 2; drop(); } } }, A.s.invite());
    // only the joiner's link drops: the host stays in the room, so the joiner asks it again once back (were both to drop, whoever
    // came back first would decide whether there's anyone to ask, and a preview)
    const drop = () => (s as unknown as { ws: { drop: () => void } }).ws.drop();
    open.push({ s });
    await s.ready;
    mount(s, docOf(s.binding)!);
    await until(() => s.status.kind === 'live', 12_000, 'live after the drop');
    expect(dropped).toBe(2);
    expect(shown.length).toBeGreaterThan(2); // the new round's previews were shown
  });

  it('the whole relay drops after the preview and the joiner is back before the host: the join still finishes with the host’s doc', async () => {
    const d = bigDoc(300);
    const A = start(d);
    await until(() => A.s.status.kind === 'live');
    const o = A.s as unknown as { answerNow: (...a: unknown[]) => void; connect: () => void }, now = o.answerNow.bind(A.s), connect = o.connect.bind(A.s);
    let first = true;
    o.answerNow = (...a) => { if (first) { first = false; return; } now(...a); }; // the first answer is lost with the connection
    o.connect = () => { setTimeout(connect, 800); }; // the host comes back last
    const shown: number[] = [];
    const s = join({ relay: ROOMS, name: 'Blake', onChange: noop, onPreview: (x) => { shown.push(x.childCount); if (shown.length === 2) relay.dropAll(); } }, A.s.invite());
    open.push({ s });
    await until(() => shown.length >= 2, 8000, 'the first preview');
    await until(() => docOf(s.binding)?.textContent === d.textContent, 15_000, 'the host’s doc, once both are back');
  });

  it('a host with nothing to preview from (its tab not there) answers as before', async () => {
    const A = start(bigDoc(60), { preview: false });
    await until(() => A.s.status.kind === 'live');
    const B = await enter(A.s);
    expect(B.shown).toEqual([]);
    expect(mm(B.view.state.doc)).toBe(mm(A.view.state.doc));
  });
});
