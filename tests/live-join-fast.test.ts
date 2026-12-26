// Joining a live session, and starting one, on a big doc: the doc is built from Loro once, the host's seed and a joiner's
// first import go in before the undo manager listens, and the node map made then is the one the editor keeps. Each of
// these is checked by what it costs (Loro text reads, the order things happen in) and by what must not change: the same
// doc on both sides, undo that never takes out the doc someone started or joined with, rejoining and reconnecting.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextSelection } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import type { Node as PMNode } from 'prosemirror-model';
import { LoroDoc, LoroMap, LoroText } from 'loro-crdt';
import { createState, createView, markMap } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { undo } from '../src/editor/live-hooks';
import { docOf, liveState, newBinding, seed } from '../src/collab/live-doc';
import { host, join, type LiveSession } from '../src/collab/live';
import { fakeRooms, ROOMS } from './live-relay-fake';

// what happens in what order: the undo manager being made, Loro imports, the seed's commit
const order: string[] = [];
vi.mock('loro-crdt', async (real) => {
  const m = await real<typeof import('loro-crdt')>();
  class UndoManager extends m.UndoManager {
    constructor(...a: ConstructorParameters<typeof m.UndoManager>) { super(...a); order.push('undo manager'); }
  }
  return { ...m, UndoManager };
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 6000, what = 'condition') {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(20); }
}

let reads = 0; // LoroText.toDelta calls: each is one paragraph's text read out of Loro
const real = { toDelta: LoroText.prototype.toDelta, import: LoroDoc.prototype.import, commit: LoroDoc.prototype.commit };
afterAll(() => { Object.assign(LoroText.prototype, { toDelta: real.toDelta }); Object.assign(LoroDoc.prototype, { import: real.import, commit: real.commit }); });
beforeAll(() => {
  Object.assign(document, { elementFromPoint: () => null });
  const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => zero as DOMRect;
  Element.prototype.scrollIntoView = () => {};
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  const toDelta = LoroText.prototype.toDelta;
  LoroText.prototype.toDelta = function (this: LoroText) { reads++; return toDelta.call(this); };
  const imp = LoroDoc.prototype.import;
  LoroDoc.prototype.import = function (this: LoroDoc, u: Uint8Array) { order.push('import'); return imp.call(this, u); };
  const commit = LoroDoc.prototype.commit;
  LoroDoc.prototype.commit = function (this: LoroDoc, o?: Parameters<LoroDoc['commit']>[0]) { if (o?.origin === 'sys:init') order.push('seed'); return commit.call(this, o); };
});

let relay: ReturnType<typeof fakeRooms>;
const open: { s: LiveSession; view?: EditorView }[] = [];
beforeEach(() => { relay = fakeRooms(); order.length = 0; });
afterEach(() => { for (const o of open.splice(0)) { o.s.stop(); o.view?.destroy(); } relay.restore(); document.body.innerHTML = ''; });

const P = (style: string, text: string) => schema.node('paragraph', { style }, text ? [schema.text(text)] : []);
const PIC = 'data:image/png;base64,iVBORw0KGgo=';
/** `n` paragraphs, one Loro text each */
const bigDoc = (n = 60) => schema.node('doc', null, Array.from({ length: n }, (_, i) => P(i % 10 ? 'normal' : 'tag', `Paragraph ${i} of the file, with some words in it`)));
const noop = () => {};
const mm = (v: EditorView) => markMap(v.state.doc);
const texts = (d: LoroDoc) => { let n = 0; const walk = (m: LoroMap) => { for (const c of (m.get('children') as { toArray(): unknown[] }).toArray()) { if (c instanceof LoroText) n++; else if (c instanceof LoroMap) walk(c); } }; walk(d.getMap('doc')); return n; };

function mount(s: LiveSession, doc: PMNode) {
  const el = document.createElement('div');
  document.body.append(el);
  const view = createView(el, () => {}, liveState(createState(doc), s.binding, s.me));
  const o = open.find((x) => x.s === s);
  if (o) o.view = view;
  return view;
}
function start(name: string, doc: PMNode) {
  const s = host({ relay: ROOMS, doc: 'Econ DA', name, onChange: noop }, doc);
  open.push({ s });
  return { s, view: mount(s, doc) };
}
/** As ui/Live.tsx joins: ready, then the doc Loro holds now opened in a tab, then made live */
async function enter(name: string, from: LiveSession, between?: (s: LiveSession) => Promise<void>) {
  const s = join({ relay: ROOMS, name, onChange: noop }, from.invite());
  open.push({ s });
  await s.ready;
  await between?.(s);
  const view = mount(s, docOf(s.binding)!);
  await sleep(0);
  return { s, view };
}
const pos = (v: EditorView, text: string, off = 0) => { let p = -1; v.state.doc.descendants((n, at) => { if (p < 0 && n.isTextblock) { const i = n.textContent.indexOf(text); if (i >= 0) p = at + 1 + i + off; } return p < 0; }); if (p < 0) throw new Error(text); return p; };
const caret = (v: EditorView, text: string, off = 0) => v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, pos(v, text, off))));
const type = (v: EditorView, t: string) => { for (const ch of t) v.dispatch(v.state.tr.insertText(ch)); };
const undoAll = (v: EditorView) => { let n = 0; while (n < 50 && undo(v.state, v.dispatch)) n++; return n; };

describe('joining and starting a live session', { timeout: 30_000 }, () => {
  it("the host's seed goes into Loro before its undo manager is made, and a joiner's first doc before theirs", async () => {
    const A = start('Avery', bigDoc());
    expect(order.indexOf('seed')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('undo manager')).toBeGreaterThan(order.indexOf('seed'));
    await until(() => A.s.status.kind === 'live');
    order.length = 0;
    await enter('Blake', A.s);
    expect(order.indexOf('import')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('undo manager')).toBeGreaterThan(order.indexOf('import'));
  });

  it("a joiner reads each paragraph out of Loro once, from the sync to editing (not for ready, the tab, the live state and the binding's attach each)", async () => {
    const A = start('Avery', bigDoc());
    await until(() => A.s.status.kind === 'live');
    const n = texts(A.s.binding.doc);
    reads = 0;
    const B = await enter('Blake', A.s);
    await sleep(20); // the binding's attach, on a timeout of 0, is past
    expect(reads).toBeLessThanOrEqual(n + 2);
    expect(mm(B.view)).toBe(mm(A.view));
  });

  it('starting a session reads nothing back out of Loro to make the doc live: the seed already knows each node', async () => {
    const doc = bigDoc();
    const s = host({ relay: ROOMS, doc: 'Econ DA', name: 'Avery', onChange: noop }, doc);
    open.push({ s });
    reads = 0;
    liveState(createState(doc), s.binding, s.me);
    expect(reads).toBe(0);
  });

  it("the host's doc made live from the seed's node map ends as the walk with an empty map left it: same doc, same Loro doc, same undo", async () => {
    const em = schema.marks.underline.create();
    const cell = (t: string) => schema.nodes.table_cell.create(null, P('normal', t)); // null attrs, which the walk deletes in Loro
    const make = () => schema.node('doc', null, [P('tag', 'Card'), schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell('a'), cell('b')])]),
      schema.node('paragraph', null, [schema.text('x '), schema.nodes.image.create({ src: PIC }, null, [em]), schema.text(' y', [em])]), P('normal', 'after')]);
    const ends = async (copy: boolean) => {
      const d = make();
      const b = newBinding(); b.doc.setPeerId(1n); seed(b, d);
      const view = createView(document.body.appendChild(document.createElement('div')), () => {}, liveState(createState(copy ? schema.nodeFromJSON(d.toJSON()) : d), b, { name: 'A', color: '#2563eb' }));
      await sleep(20);
      const out = { doc: view.state.doc.toJSON(), loro: b.doc.toJSON(), canUndo: b.undo.canUndo() };
      view.destroy();
      return out;
    };
    expect(await ends(false)).toEqual(await ends(true));
  });

  it("neither side can undo the doc the session started with; each undoes only its own typing", async () => {
    const seedDoc = bigDoc(12);
    const A = start('Avery', seedDoc);
    await sleep(0);
    await until(() => A.s.status.kind === 'live');
    const B = await enter('Blake', A.s);
    await until(() => B.s.status.kind === 'live');
    expect(A.s.binding.undo.canUndo()).toBe(false);
    expect(B.s.binding.undo.canUndo()).toBe(false);
    expect(undoAll(A.view)).toBe(0);
    expect(undoAll(B.view)).toBe(0);
    caret(A.view, 'Paragraph 3'); type(A.view, 'host typed ');
    await sleep(600);
    caret(B.view, 'Paragraph 7'); type(B.view, 'joiner typed ');
    await until(() => mm(A.view) === mm(B.view) && mm(A.view).includes('joiner typed') && mm(B.view).includes('host typed'), 6000, 'both edits on both');
    expect(undoAll(B.view)).toBeGreaterThan(0);
    expect(B.view.state.doc.textContent).not.toContain('joiner typed');
    expect(B.view.state.doc.textContent).toContain('host typed');
    expect(undoAll(A.view)).toBeGreaterThan(0);
    await until(() => mm(A.view) === mm(B.view), 6000, 'undos synced');
    expect(A.view.state.doc.eq(seedDoc)).toBe(true);
    expect(B.view.state.doc.eq(seedDoc)).toBe(true);
  });

  it('a joiner whose doc needed repairing gets the same doc as the host, and can undo it no more than before', async () => {
    const A = start('Avery', schema.node('doc', null, [P('tag', 'Card'), P('normal', 'body text'), P('normal', 'after')]));
    await until(() => A.s.status.kind === 'live');
    (((A.s.binding.doc.getMap('doc').get('children') as { get(i: number): LoroMap }).get(1)).get('attributes') as LoroMap).set('style', 'evil');
    A.s.binding.doc.commit();
    const B = await enter('Blake', A.s);
    expect(B.view.state.doc.child(1).attrs.style).toBe('normal');
    await until(() => mm(A.view) === mm(B.view), 6000, 'the repair reached the host');
    // the repair the joiner's live state wrote into Loro is undoable as it was before (a step of the joiner's own), and
    // undoing it takes nothing else
    const could = B.s.binding.undo.canUndo();
    expect(could).toBe(true);
    undoAll(B.view);
    expect(B.view.state.doc.textContent).toBe('Cardbody textafter');
  });

  it("a joiner on a doc with a table has no undo step after joining and sends nothing for it (before, the attach wrote a step of no-op deletes)", async () => {
    const cell = (t: string) => schema.nodes.table_cell.create(null, P('normal', t));
    const A = start('Avery', schema.node('doc', null, [P('tag', 'Card'), schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell('a'), cell('b')])]), P('normal', 'after')]));
    await until(() => A.s.status.kind === 'live');
    const s = join({ relay: ROOMS, name: 'Blake', onChange: noop }, A.s.invite());
    open.push({ s });
    await s.ready;
    const sent = s.sent;
    const view = mount(s, docOf(s.binding)!);
    await sleep(1000); // past an edit frame and a caret frame
    expect(s.binding.undo.canUndo()).toBe(false);
    expect(undoAll(view)).toBe(0);
    expect(s.sent - sent).toBeLessThanOrEqual(1); // its caret and name only
    expect(mm(view)).toBe(mm(A.view));
  });

  it("a node a modified Falcon named wrongly, inside a table cell, shows on neither side (it now stays in Loro unseen, where the join used to delete it)", async () => {
    const cell = (t: string) => schema.nodes.table_cell.create(null, P('normal', t));
    const A = start('Avery', schema.node('doc', null, [P('tag', 'Card'), schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell('a'), cell('b')])]), P('normal', 'after')]));
    await until(() => A.s.status.kind === 'live');
    const kids = (m: LoroMap) => m.get('children') as { get(i: number): LoroMap; insertContainer(i: number, c: LoroMap): LoroMap };
    const c0 = kids(kids(kids(A.s.binding.doc.getMap('doc') as unknown as LoroMap).get(1)).get(0)).get(0);
    kids(c0).insertContainer(1, new LoroMap()).set('nodeName', 'mystery');
    A.s.binding.doc.commit();
    await sleep(300);
    const B = await enter('Blake', A.s);
    await sleep(600);
    expect(mm(B.view)).toBe(mm(A.view));
    caret(B.view, 'a'); type(B.view, 'typed in the cell ');
    await until(() => mm(A.view) === mm(B.view) && mm(A.view).includes('typed in the cell'), 6000, 'an edit in that cell converges');
  });

  it('pictures and line breaks with marks: host and joiner end up with the same doc', async () => {
    const em = schema.marks.underline.create();
    const doc = schema.node('doc', null, [P('tag', 'Card'),
      schema.node('paragraph', null, [schema.text('a '), schema.nodes.image.create({ src: PIC }, null, [em]), schema.text(' b', [em]), schema.nodes.hard_break.create(null, null, [em]), schema.text('c')])]);
    const A = start('Avery', doc);
    await until(() => A.s.status.kind === 'live');
    const B = await enter('Blake', A.s);
    await sleep(20);
    expect(mm(B.view)).toBe(mm(A.view));
    expect(B.view.state.doc.eq(A.view.state.doc)).toBe(true);
  });

  it("an edit that comes in between ready and opening the tab is in the joiner's doc", async () => {
    const A = start('Avery', bigDoc(20));
    await until(() => A.s.status.kind === 'live');
    const B = await enter('Blake', A.s, async (s) => {
      caret(A.view, 'Paragraph 4'); type(A.view, 'late ');
      await until(() => (docOf(s.binding)?.textContent ?? '').includes('late'), 6000, 'the edit at the joiner');
    });
    expect(B.view.state.doc.textContent).toContain('late Paragraph 4');
    await sleep(20);
    caret(B.view, 'Paragraph 9'); type(B.view, 'then B ');
    await until(() => mm(A.view) === mm(B.view) && mm(A.view).includes('then B'), 6000, 'converged');
  });

  it('reconnecting, leaving and joining again, and a late joiner all keep one doc', async () => {
    const A = start('Avery', bigDoc(20));
    await until(() => A.s.status.kind === 'live');
    const B = await enter('Blake', A.s);
    await until(() => B.s.status.kind === 'live');
    relay.dropAll();
    await until(() => A.s.status.kind === 'retry' && B.s.status.kind === 'retry', 3000, 'both retrying');
    caret(A.view, 'Paragraph 2'); type(A.view, 'offline A ');
    caret(B.view, 'Paragraph 5'); type(B.view, 'offline B ');
    await until(() => mm(A.view) === mm(B.view) && mm(A.view).includes('offline A') && mm(A.view).includes('offline B'), 8000, 'reconnect sync');
    B.s.stop();
    const B2 = await enter('Blake', A.s);
    expect(mm(B2.view)).toBe(mm(A.view));
    const C = await enter('Casey', A.s);
    expect(mm(C.view)).toBe(mm(A.view));
    caret(C.view, 'Paragraph 11'); type(C.view, 'from C ');
    await until(() => mm(A.view) === mm(C.view) && mm(B2.view) === mm(C.view) && mm(A.view).includes('from C'), 6000, 'three converge');
    expect(C.s.binding.undo.canUndo()).toBe(true);
    undoAll(C.view);
    await until(() => !mm(A.view).includes('from C'), 6000, "C's undo reached A");
    expect(mm(A.view)).toContain('offline B');
  });

  it('a binding set to go the whole-doc way joins as before (no kept build), with the same doc', async () => {
    const A = start('Avery', bigDoc(20));
    await until(() => A.s.status.kind === 'live');
    const s = join({ relay: ROOMS, name: 'Whole', onChange: noop }, A.s.invite());
    s.binding.whole = true;
    open.push({ s });
    await s.ready;
    const view = mount(s, docOf(s.binding)!);
    await sleep(20);
    expect(markMap(view.state.doc)).toBe(mm(A.view));
    newBinding(); seed(newBinding(), bigDoc(2)); // the plain constructors still work alone
  });
});
