// A local edit, and one that comes in, inside a single top-level child: only that child is written into Loro or rebuilt
// from it (live-doc.ts writeOne, remoteChildren), not the whole doc. The work done per key stays the same on a doc ten
// times bigger, and every peer, both Loro docs and a fresh rebuild from Loro come out exactly as the whole-doc way leaves them.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { LoroList, LoroText } from 'loro-crdt';
import { type Node as PMNode } from 'prosemirror-model';
import { createState, createView } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { docOf, liveState, newBinding, seed, type Binding } from '../src/collab/live-doc';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(() => {
  Object.assign(document, { elementFromPoint: () => null });
  const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => zero as DOMRect;
  Element.prototype.scrollIntoView = () => {};
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});

type Side = { b: Binding; view: EditorView; out: Uint8Array[] };
const views: EditorView[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const v of views.splice(0)) if (!v.isDestroyed) v.destroy(); document.body.innerHTML = ''; });

const P = (style: string, text: string) => schema.node('paragraph', { style }, text ? [schema.text(text)] : []);
const docN = (n: number) => schema.node('doc', null, Array.from({ length: n }, (_, i) => P(i % 4 ? 'normal' : 'tag', `Paragraph ${i} with some words in it`)));

function mount(b: Binding, doc: PMNode, name: string): Side {
  const out: Uint8Array[] = [];
  b.doc.subscribeLocalUpdates((u) => out.push(u));
  const el = document.createElement('div');
  document.body.append(el);
  const view = createView(el, () => {}, liveState(createState(doc), b, { name, color: '#3b82f6' }));
  views.push(view);
  return { b, view, out };
}
async function pair(doc: PMNode, whole = false) {
  const hb = newBinding(); hb.doc.setPeerId(1n); hb.whole = whole; seed(hb, doc);
  const jb = newBinding(); jb.doc.setPeerId(2n); jb.whole = whole; jb.doc.import(hb.doc.export({ mode: 'snapshot' }));
  const A = mount(hb, doc, 'Avery'), B = mount(jb, docOf(jb)!, 'Blake');
  await tick();
  await flush(A, B);
  return { A, B };
}
async function flush(...s: Side[]) {
  for (let round = 0; round < 3; round++) {
    for (const from of s) { const batch = from.out.splice(0); for (const to of s) if (to !== from) for (const u of batch) to.b.doc.import(u); }
    await tick();
  }
}
/** The start of paragraph `i`'s text. */
const at = (s: EditorState, i: number) => { let p = 1; for (let k = 0; k < i; k++) p += s.doc.child(k).nodeSize; return p; };

describe('work per key', () => {
  /** Loro reads of one key typed by A (A's write) and of its arrival at B (B's rebuild and write-back). */
  async function reads(n: number, whole: boolean) {
    const { A, B } = await pair(docN(n), whole);
    const mid = n >> 1;
    // one key first, so both sides are in their steady state (the first edit after attaching can differ)
    A.view.dispatch(A.view.state.tr.insertText('w', at(A.view.state, mid) + 3));
    await flush(A, B);
    const get = vi.spyOn(LoroList.prototype, 'get'), arr = vi.spyOn(LoroList.prototype, 'toArray'), delta = vi.spyOn(LoroText.prototype, 'toDelta');
    const count = () => get.mock.calls.length + arr.mock.calls.length + delta.mock.calls.length;
    A.view.dispatch(A.view.state.tr.insertText('k', at(A.view.state, mid) + 4));
    const local = count();
    const u = A.out.splice(0);
    const before = count();
    for (const x of u) B.b.doc.import(x);
    const remote = count() - before;
    vi.restoreAllMocks();
    await flush(A, B);
    expect(B.view.state.doc.eq(A.view.state.doc)).toBe(true);
    expect(B.view.state.doc.eq(docOf(B.b)!)).toBe(true);
    return { local, remote };
  }

  it('a key typed, and its arrival at the other peer, read Loro the same amount on a doc ten times bigger', async () => {
    const small = await reads(200, false), big = await reads(2000, false);
    expect(big).toEqual(small);
    expect(small.local).toBeLessThan(30);
    expect(small.remote).toBeLessThan(30);
    // the whole-doc way, for scale: it grows with the doc
    const slowSmall = await reads(200, true), slowBig = await reads(2000, true);
    expect(slowBig.local).toBeGreaterThan(5 * slowSmall.local);
    expect(slowBig.remote).toBeGreaterThan(5 * slowSmall.remote);
    if (process.env.SHOW) process.stderr.write(`reads ${JSON.stringify({ small, big, slowSmall, slowBig })}\n`);
  });
});
