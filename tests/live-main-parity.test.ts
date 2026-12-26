/**
 * Nothing lost against main: a doc with marks across a footnote reference, a picture and a line break, shared and joined,
 * with and without the joiner's preview. Main ends with, on both sides: that doc as its page minus the marks on those inline
 * nodes (the binding keeps marks on text only, and its rebuild drops the others from the view), the same in Loro, and a
 * saved file identical to that doc's, pictures included. This file passes on main too (main ignores the preview options).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { schema } from '../src/editor/schema';
import { createState, createView } from '../src/editor/editor';
import { docOf, liveState } from '../src/collab/live-doc';
import { host, join, type LiveSession } from '../src/collab/live';
import { docToDocx } from '../src/docx/export';
import { fakeRooms, ROOMS } from './live-relay-fake';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 8000) { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error('timed out'); await sleep(20); } }
beforeAll(() => {
  Object.assign(document, { elementFromPoint: () => null });
  const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => zero as DOMRect;
  Element.prototype.scrollIntoView = () => {};
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});
let relay: ReturnType<typeof fakeRooms>;
const open: { s: LiveSession; v: EditorView }[] = [];
beforeEach(() => { relay = fakeRooms(); });
afterEach(() => { for (const o of open.splice(0)) { o.s.stop(); o.v.destroy(); } relay.restore(); document.body.innerHTML = ''; });

const PIC = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
function fixture(): PMNode {
  const hl = [schema.marks.highlight.create({ color: 'yellow' })], ul = [schema.marks.underline.create()];
  const note = [schema.node('paragraph', null, [schema.text('the note')]).toJSON()];
  return schema.node('doc', null, [
    schema.node('paragraph', { style: 'tag' }, [schema.text('A tag')]),
    schema.node('paragraph', null, [
      schema.text('Alpha ', hl), schema.nodes.footnote.create({ content: note }, null, hl), schema.text(' beta ', hl),
      schema.nodes.image.create({ src: PIC, width: 20, height: 10 }, null, hl), schema.nodes.hard_break.create(null, null, hl),
      schema.text('gamma omega', [...hl, ...ul])]),
    schema.node('paragraph', null, [schema.text('plain '), schema.nodes.image.create({ src: PIC, width: 20, height: 10 }, null, ul), schema.text(' end')]),
  ]);
}
/** `d` without marks on its inline nodes that aren't text: what main's page holds once live */
function asMain(d: PMNode): PMNode {
  const j = JSON.parse(JSON.stringify(d.toJSON()));
  const walk = (n: { type: string; marks?: unknown[]; content?: unknown[] }) => {
    if (['image', 'footnote', 'hard_break'].includes(n.type)) delete n.marks;
    for (const c of (n.content ?? []) as never[]) walk(c);
  };
  walk(j);
  return schema.nodeFromJSON(j);
}
/** every part of the saved file but docProps (times), pictures included */
async function saved(d: PMNode) {
  const z = unzipSync(await docToDocx(d));
  return Object.fromEntries(Object.keys(z).filter((k) => !k.startsWith('docProps/')).sort().map((k) => [k, /\.(xml|rels)$/.test(k) ? strFromU8(z[k]) : Buffer.from(z[k]).toString('base64')]));
}

async function shareAndJoin(preview: boolean) {
  const d = fixture();
  let hv: EditorView | undefined;
  const h = host({ relay: ROOMS, doc: 'Parity', name: 'Avery', onChange: () => {}, ...(preview && { preview: () => hv?.state.doc ?? null }) } as never, d);
  const he = document.createElement('div');
  document.body.append(he);
  hv = createView(he, () => {}, liveState(createState(d), h.binding, h.me));
  open.push({ s: h, v: hv });
  await until(() => h.status.kind === 'live');
  let previews = 0;
  const j = join({ relay: ROOMS, name: 'Blake', onChange: () => {}, ...(preview && { onPreview: () => { previews++; } }) } as never, h.invite());
  await j.ready;
  const je = document.createElement('div');
  document.body.append(je);
  const jv = createView(je, () => {}, liveState(createState(docOf(j.binding)!), j.binding, j.me));
  open.push({ s: j, v: jv });
  await until(() => j.status.kind === 'live');
  await sleep(600); // the bindings' own rebuild and idle checks
  return { d, h, j, hv, jv, previews };
}

describe('nothing lost against main: marks across a footnote reference, a picture and a line break', { timeout: 30_000 }, () => {
  for (const preview of [false, true]) {
    it(`${preview ? 'with' : 'without'} the preview: both pages, Loro and both saved files are what main gives`, async () => {
      const { d, h, j, hv, jv } = await shareAndJoin(preview);
      const want = asMain(d), file = await saved(want);
      expect(hv.state.doc.eq(want)).toBe(true);
      expect(jv.state.doc.eq(want)).toBe(true);
      expect(docOf(h.binding)!.eq(want)).toBe(true);
      expect(j.binding.doc.toJSON()).toEqual(h.binding.doc.toJSON());
      expect(await saved(hv.state.doc)).toEqual(file);
      expect(await saved(jv.state.doc)).toEqual(file);
    });
  }
});
