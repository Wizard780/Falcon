// A local edit, and one that comes in, inside a single top-level child: only that child is written into Loro or rebuilt
// from it (live-doc.ts writeOne, remoteChildren), not the whole doc. The work done per key stays the same on a doc ten
// times bigger, and every peer, both Loro docs and a fresh rebuild from Loro come out exactly as the whole-doc way leaves them.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NodeSelection, Plugin, TextSelection, type EditorState } from 'prosemirror-state';
import type { DecorationSet, EditorView } from 'prosemirror-view';
import { LoroDoc, LoroList, LoroMap, LoroText } from 'loro-crdt';
import { Fragment, Slice, type Node as PMNode } from 'prosemirror-model';
import { addColumnAfter, addRowAfter } from 'prosemirror-tables';
import { createState, createView, swapState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { bulkMarks, type MarkEdit } from '../src/editor/bulk-marks';
import { replaceAll, setQuery } from '../src/editor/find';
import { redo, undo } from '../src/editor/live-hooks';
import { applyRemote, docOf, liveState, newBinding, seed, type Binding } from '../src/collab/live-doc';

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
  const hb = newBinding(withPeer(1)); hb.whole = whole; seed(hb, doc);
  const jb = newBinding(withPeer(2)); jb.whole = whole; jb.doc.import(hb.doc.export({ mode: 'snapshot' }));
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

const carets = (s: Side) => (s.view.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith('loro-ephemeral-cursor$'))!.getState(s.view.state) as DecorationSet).find().length;

describe('work per key', () => {
  /** Loro reads of one key typed by A (A's write) and of its arrival at B (B's rebuild and write-back). */
  async function reads(n: number, whole: boolean) {
    const { A, B } = await pair(docN(n), whole);
    const mid = n >> 1;
    // each has the other's caret, as in a real session (placing carets read every top-level child too)
    for (const s of [A, B]) s.view.hasFocus = () => true;
    A.view.dispatch(A.view.state.tr.setSelection(TextSelection.create(A.view.state.doc, at(A.view.state, mid) + 3)));
    B.view.dispatch(B.view.state.tr.setSelection(TextSelection.create(B.view.state.doc, at(B.view.state, mid + 3) + 1)));
    B.b.presence.apply(A.b.presence.encodeAll()); A.b.presence.apply(B.b.presence.encodeAll());
    await tick();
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
    expect(carets(B)).toBe(1); // A's caret is drawn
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
  }, 60_000);
});

/** A small seeded random source, so a failing sequence can be replayed (LIVE_NARROW_SEEDS=list). */
function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }

/**
 * One peer of a world: its binding, editor, outgoing updates, whether it's connected, whether its editor turns remote
 * changes away (as an AI cite's held span does), and its tab put away (kept up to date as ui/Live.tsx keeps it).
 */
type Peer = Side & { online: boolean; hold: boolean; shown: boolean; stored: EditorState | null; off: (() => void) | null; other: EditorState };
const PIC = 'data:image/png;base64,iVBORw0KGgo=';
const MARKS = () => [
  schema.marks.cite.create(), schema.marks.size.create({ pt: 8 }), schema.marks.underline.create(), schema.marks.emphasis.create(),
  schema.marks.highlight.create(), schema.marks.highlight.create({ color: 'green' }), schema.marks.shading.create(), schema.marks.color.create({ color: '#C00000' }),
  schema.marks.bold.create(), schema.marks.unbold.create(), schema.marks.italic.create(), schema.marks.strike.create(),
  schema.marks.link.create({ href: 'https://example.com/a' }), schema.marks.sup.create(), schema.marks.sub.create(),
];
const cell = (t: string) => schema.nodes.table_cell.create(null, P('normal', t));
const table = (t: string) => schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell(`${t}1`), cell(`${t}2`)]), schema.nodes.table_row.create(null, [cell(`${t}3`), cell(`${t}4`)])]);

/** Three peers on `doc`, each whole-doc or narrow as `whole` says, with the same peer ids in every world. */
async function world(doc: PMNode, whole: boolean[]): Promise<Peer[]> {
  const peers: Peer[] = [];
  const host = newBinding(withPeer(1)); host.whole = whole[0]; seed(host, doc);
  for (let i = 0; i < whole.length; i++) {
    const b = i ? newBinding(withPeer(i + 1)) : host;
    if (i) { b.whole = whole[i]; b.doc.import(host.doc.export({ mode: 'snapshot' })); }
    peers.push(attach(b, i ? docOf(b)! : doc, `P${i}`));
  }
  await tick();
  await deliver(peers);
  return peers;
}
/** A Loro doc with its peer id set before the binding is made, so carets go by the same id in every world. */
function withPeer(id: number) { const d = new LoroDoc(); d.setPeerId(BigInt(id)); return d; }
function attach(b: Binding, doc: PMNode, name: string): Peer {
  const out: Uint8Array[] = [];
  b.doc.subscribeLocalUpdates((u) => out.push(u));
  const el = document.createElement('div');
  document.body.append(el);
  const holder = new Plugin({ filterTransaction: (tr) => !p.hold || !tr.docChanged });
  const base = createState(doc);
  const view = createView(el, () => {}, liveState(base.reconfigure({ plugins: [...base.plugins, holder] }), b, { name, color: '#3b82f6' }));
  view.hasFocus = () => true; // the binding sends a caret only from a focused editor, and jsdom's never is
  views.push(view);
  const p: Peer = { b, view, out, online: true, hold: false, shown: true, stored: null, off: null, other: createState(schema.node('doc', null, [P('tag', 'Another file')])) };
  b.shown = (shown, last) => { // ui/Live.tsx follow
    p.off?.(); p.off = null;
    if (shown) return;
    p.stored = last;
    p.off = b.doc.subscribe((e) => { const next = p.stored && applyRemote(p.stored, b, e); if (next) p.stored = next; });
  };
  return p;
}
/** Everything queued between the connected peers, carets included, until nothing more moves. */
async function deliver(peers: Peer[]) {
  for (let round = 0; round < 3; round++) {
    for (const from of peers) {
      if (!from.online) continue;
      const batch = from.out.splice(0);
      for (const to of peers) if (to !== from && to.online) for (const u of batch) to.b.doc.import(u);
    }
    // what a connected peer still lacks, from whoever has it (a reconnect's catch-up: a peer gone for good took some along)
    for (const from of peers) for (const to of peers) {
      if (to === from || !to.online || !from.online) continue;
      const u = from.b.doc.export({ mode: 'update', from: to.b.doc.oplogVersion() });
      if (to.b.doc.oplogVersion().compare(from.b.doc.oplogVersion()) !== 0) to.b.doc.import(u);
    }
    for (const from of peers) if (from.online) for (const to of peers) if (to !== from && to.online) to.b.presence.apply(from.b.presence.encodeAll());
    await tick();
  }
}
/** The others' carets as drawn: where, and whose. */
function caretsOf(s: EditorState) {
  const set = s.plugins.find((p) => (p as unknown as { key: string }).key.startsWith('loro-ephemeral-cursor$'))!.getState(s) as DecorationSet;
  return set.find().map((d) => [d.from, d.to, ((d as unknown as { type: { toDOM?: HTMLElement } }).type.toDOM)?.dataset?.peer ?? 'sel']).sort((x, y) => String(x).localeCompare(String(y)));
}
/**
 * What's waiting, as a flaky connection delivers it: to each receiver, a random few of the updates waiting for it, in a
 * random order, one by one or as one batch; or none, held back for a later step; or all of them lost (a later catch-up
 * brings them). `r` decides, the same in every world (whose updates are the same, so come in the same numbers).
 */
const inbox = new WeakMap<Peer, Uint8Array[]>();
function deliverSome(peers: Peer[], r: () => number) {
  for (const from of peers) {
    if (!from.online) continue;
    const batch = from.out.splice(0);
    for (const to of peers) if (to !== from) inbox.set(to, [...(inbox.get(to) ?? []), ...batch]);
  }
  for (const to of peers) {
    const q = inbox.get(to) ?? [], x = r();
    if (!q.length || !to.online || x < 0.3) continue; // held back: edits pile up and cross
    if (x < 0.4) { q.length = 0; continue; } // lost
    const pick: Uint8Array[] = [];
    for (let n = 1 + Math.floor(r() * q.length); n > 0 && q.length; n--) pick.push(q.splice(Math.floor(r() * q.length), 1)[0]);
    if (r() < 0.4 && pick.length > 1) to.b.doc.importBatch(pick);
    else for (const u of pick) to.b.doc.import(u);
  }
  const a = peers[Math.floor(r() * peers.length)], b = peers[Math.floor(r() * peers.length)];
  if (a !== b && a.online && b.online) b.b.presence.apply(a.b.presence.encodeAll());
}
function snapshot(peers: Peer[]) {
  return peers.map((p) => ({
    doc: p.view.state.doc.toJSON(), stored: p.stored?.doc.toJSON() ?? null, loro: p.b.doc.toJSON(),
    version: p.b.doc.frontiers().map((f) => `${f.peer}:${f.counter}`).sort().join(), carets: p.shown ? caretsOf(p.view.state) : null,
  }));
}
/** Paragraph `i`'s start, and a place in its text (`f` of the way along). */
function place(s: EditorState, fi: number, f: number) {
  const i = Math.floor(fi * s.doc.childCount); let p = 0;
  for (let k = 0; k < i; k++) p += s.doc.child(k).nodeSize;
  const c = s.doc.child(i);
  return { i, start: p, at: c.isTextblock ? p + 1 + Math.floor(f * (c.content.size + 1)) : p + 1 };
}

type Op = { kind: string; peer: number; f: number[] };
/** What `op` does to `p`'s editor: the same transaction for the same state in every world. */
function run(p: Peer, op: Op) {
  const v = p.view, s = v.state, [a, b2, c, d] = op.f;
  const { i, start, at } = place(s, a, b2);
  const tr = s.tr;
  switch (op.kind) {
    case 'type': v.dispatch(tr.insertText(['x', 'hello ', 'ab', 'Card '][Math.floor(c * 4)], at)); return;
    case 'del': { const to = Math.min(at + 1 + Math.floor(c * 6), s.doc.content.size - 1); if (to > at) v.dispatch(tr.delete(at, to)); return; }
    case 'mark': {
      const to = Math.min(at + 1 + Math.floor(c * (d < 0.3 ? 80 : 10)), s.doc.content.size - 1);
      const m = MARKS()[Math.floor(d * 15)];
      if (d > 0.85) tr.removeMark(at, to, m.type); else tr.addMark(at, to, m);
      // a mark on a picture never reaches Loro (the binding keeps marks on text only), on main as here: left out
      tr.doc.nodesBetween(at, to, (n, q) => { if (n.type === schema.nodes.image) tr.removeMark(q, q + 1); });
      v.dispatch(tr); return;
    }
    case 'split': if (s.doc.child(i).isTextblock) v.dispatch(tr.split(at)); return;
    case 'join': if (i + 1 < s.doc.childCount && s.doc.child(i).isTextblock && s.doc.child(i + 1).isTextblock) v.dispatch(tr.join(start + s.doc.child(i).nodeSize)); return;
    case 'move': {
      if (s.doc.childCount < 3) return;
      const n = s.doc.child(i);
      tr.delete(start, start + n.nodeSize);
      const j = Math.floor(c * tr.doc.childCount);
      let to = 0;
      for (let k = 0; k < j; k++) to += tr.doc.child(k).nodeSize;
      v.dispatch(tr.insert(to, n)); return;
    }
    case 'delblock': if (s.doc.childCount > 4) v.dispatch(tr.delete(start, start + s.doc.child(i).nodeSize)); return;
    case 'table': v.dispatch(tr.insert(start, table(`t${Math.floor(c * 99)}`))); return;
    case 'cell': {
      const cells: number[] = [];
      s.doc.descendants((n, q) => { if (n.type === schema.nodes.table_cell) cells.push(q + 2); return true; });
      if (cells.length) v.dispatch(tr.insertText(c < 0.5 ? 'z' : 'cell ', cells[Math.floor(c * cells.length)]));
      return;
    }
    case 'row': {
      const cells: number[] = [];
      s.doc.descendants((n, q) => { if (n.type === schema.nodes.table_cell) cells.push(q + 2); return true; });
      if (!cells.length) return;
      v.dispatch(tr.setSelection(TextSelection.create(s.doc, cells[Math.floor(c * cells.length)])));
      (d < 0.5 ? addRowAfter : addColumnAfter)(v.state, v.dispatch);
      return;
    }
    case 'pic': if (s.doc.child(i).isTextblock) v.dispatch(tr.insert(at, schema.nodes.image.create({ src: PIC }))); return;
    case 'paste': {
      const to = Math.min(at + Math.floor(c * 30), s.doc.content.size - 1);
      const slice = new Slice(Fragment.from([P('normal', `pasted ${Math.floor(d * 99)} one`), P('tag', 'pasted two'), P('normal', 'pasted three')]), 1, 1);
      v.dispatch(tr.setSelection(TextSelection.create(s.doc, at, Math.max(at, to))).replaceSelection(slice).setMeta('uiEvent', 'paste'));
      return;
    }
    case 'bulk': {
      const edits: MarkEdit[] = [];
      // not over a picture: a mark on one never reaches Loro, on main as here (see 'mark')
      const pic = (n: PMNode) => { let has = false; n.descendants((x) => { has ||= x.type === schema.nodes.image; return !has; }); return has; };
      s.doc.forEach((n, q, k) => { if (n.isTextblock && n.content.size && !pic(n) && (k + Math.floor(c * 3)) % 3 === 0) edits.push({ from: q + 1, to: q + 1 + n.content.size, mark: MARKS()[Math.floor(d * 15)], add: d < 0.8 }); });
      if (edits.length) v.dispatch(bulkMarks(tr, edits));
      return;
    }
    case 'replaceAll': setQuery(v, c < 0.5 ? 'Paragraph' : 'Para'); replaceAll(v, c < 0.5 ? 'Para' : 'Paragraph'); return;
    case 'undo': undo(s, v.dispatch, v); return;
    case 'undoType': { // a key in the same tick as the undo, while the binding is still undoing
      undo(s, v.dispatch, v);
      v.dispatch(v.state.tr.insertText('u', place(v.state, a, b2).at));
      return;
    }
    case 'blocksel': v.dispatch(tr.setSelection(NodeSelection.create(s.doc, start))); return; // a caret in the doc itself, between blocks
    case 'rawsel': { // a selection anywhere, between blocks too, as a click in a margin can leave it
      const size = s.doc.content.size, x = Math.floor(c * (size + 1)), y = d < 0.5 ? x : Math.floor(d * (size + 1));
      v.dispatch(tr.setSelection(TextSelection.create(s.doc, x, y)));
      return;
    }
    case 'typeBlock': { // a key, then a block picked (a picture or table clicked): its caret is looked up in the doc just written
      v.dispatch(tr.insertText('k', at));
      const t = v.state, q = place(t, c, d);
      v.dispatch(t.tr.setSelection(NodeSelection.create(t.doc, q.start)));
      return;
    }
    case 'redo': redo(s, v.dispatch, v); return;
    case 'caret': v.dispatch(tr.setSelection(c < 0.7 ? TextSelection.create(s.doc, at) : TextSelection.create(s.doc, at, Math.min(at + 9, s.doc.content.size - 1)))); return;
  }
}

/**
 * Worlds that take the same steps with the same peer ids: every peer narrow; every peer the whole-doc way (as before); and
 * the host the whole-doc way (still on the release before) with the rest narrow. `check` holds them to the same docs, the
 * same Loro docs at the same versions (so the same ops, and the same undo steps) and the same carets.
 */
async function trio(n: number, label: string, lossy = false) {
  let clock = 1_700_000_000_000;
  // a clock that moves a millisecond each time it's read: caret updates keep their order, and a step's edits stay one
  // undo step (far under 500 ms apart) while each step starts a new one
  vi.spyOn(Date, 'now').mockImplementation(() => clock++);
  vi.spyOn(performance, 'now').mockImplementation(() => clock++ - 1_699_999_000_000);
  const start = schema.node('doc', null, [...Array.from({ length: 14 }, (_, i) => P(i % 4 ? 'normal' : 'tag', `Paragraph ${i} with some words in it`)), table('s'), P('normal', 'After the table')]);
  // each world its own nodes: the binding keeps a node-to-container map for every node object it has seen, shared by all
  const own = () => schema.nodeFromJSON(start.toJSON());
  const modes = [Array(n).fill(false), Array(n).fill(true), [true, ...Array(n - 1).fill(false)]];
  const worlds: Peer[][] = [];
  for (const m of modes) worlds.push(await world(own(), m));
  const errors = worlds.map(() => [] as string[]);
  const until = new Map<Peer, number>(); // how long a peer keeps turning remote changes away
  const check = (step: number, what: string) => {
    const [a, w, m] = worlds.map(snapshot);
    // which part differs, to replay a failing seed with SHOW=1
    if (process.env.SHOW) for (const [i, x] of a.entries()) for (const k of Object.keys(x) as (keyof typeof x)[]) if (JSON.stringify(x[k]) !== JSON.stringify(w[i][k])) { const y = JSON.stringify(x[k]), z = JSON.stringify(w[i][k]); let q = 0; while (q < y.length && y[q] === z[q]) q++; process.stderr.write(`DIFF step ${step} peer ${i} ${k}\n narrow ${y.slice(Math.max(0, q - 300), q + 300)}\n whole  ${z.slice(Math.max(0, q - 300), q + 300)}\n`); }
    for (const [name, x] of [['all whole', w], ['one whole', m]] as const) expect(a, `${label} step ${step} ${what}: narrow vs ${name}`).toEqual(x);
    expect(errors[0], `${label} step ${step}: errors`).toEqual(errors[1]);
    expect(errors[2]).toEqual(errors[1]);
  };
  /** One step in every world, delivered, then checked. */
  const act = async (step: number, op: Op) => {
    clock += 100_000; // every step its own undo step
    for (const [wi, peers] of worlds.entries()) {
      const p = peers[op.peer];
      try {
        if (op.kind === 'drop') p.online = !p.online;
        else if (op.kind === 'hold') { p.hold = true; until.set(p, step + 1 + Math.floor(op.f[0] * 2)); } // through the next step or two
        else if (op.kind === 'unhold') { p.hold = false; until.delete(p); }
        else if (op.kind === 'switch') {
          const q = peers[1];
          if (q.shown) { swapState(q.view, q.other); q.shown = false; } else { swapState(q.view, q.stored!); q.shown = true; }
        } else if (op.kind === 'damage') {
          // another Falcon writes a node nobody can build: at the top level, or inside a paragraph
          const H = new LoroDoc(); H.setPeerId(90n + BigInt(step)); H.import(peers[0].b.doc.export({ mode: 'snapshot' }));
          const kids = H.getMap('doc').get('children') as unknown as LoroList;
          const target = op.f[2] < 0.5 ? kids : ((kids.get(Math.floor(op.f[3] * kids.length)) as unknown as { get(k: string): unknown }).get('children') as LoroList);
          target.insertContainer(0, new LoroMap()).set('nodeName', 42);
          H.commit();
          const u = H.export({ mode: 'update', from: peers[0].b.doc.oplogVersion() });
          peers[0].out.push(u);
          peers[0].b.doc.import(u);
        } else if (op.kind === 'late') {
          // the last peer leaves for good, and a new one joins late from the host's snapshot
          const k = peers.length - 1, old = peers[k]; old.online = false; old.off?.(); old.view.destroy();
          const b = newBinding(withPeer(20 + step)); b.whole = modes[wi][k];
          b.doc.import(peers[0].b.doc.export({ mode: 'snapshot' }));
          peers[k] = attach(b, docOf(b)!, 'Late');
          await tick();
        } else if (op.kind === 'cross') {
          // the next peer types into a block, and before that arrives this one takes the block out and types elsewhere:
          // what came in then has nothing to show here
          const q = peers[(op.peer + 1) % peers.length], [f0, f1, f2, f3] = op.f;
          if (p.shown && q.shown && !p.hold && !q.hold && p.online && q.online && p.view.state.doc.childCount > 4) {
            // the two caught up first, or Loro keeps what comes in until what it needs has come, and shows it with that
            for (const [x, y] of [[p, q], [q, p]]) x.b.doc.import(y.b.doc.export({ mode: 'update', from: x.b.doc.oplogVersion() }));
            const t = place(q.view.state, f0, f1);
            q.view.dispatch(q.view.state.tr.insertText('x', t.at));
            const held = q.out.splice(0);
            const s0 = p.view.state, k = Math.min(t.i, s0.doc.childCount - 1);
            let start = 0; for (let i = 0; i < k; i++) start += s0.doc.child(i).nodeSize;
            p.view.dispatch(s0.tr.delete(start, start + s0.doc.child(k).nodeSize));
            p.view.dispatch(p.view.state.tr.insertText('y', place(p.view.state, f2, f3).at));
            for (const u of held) p.b.doc.import(u);
            q.out.unshift(...held); // and on to everyone else
          }
        } else if (op.kind === 'tick') await tick(5);
        else if (p.shown) run(p, op); // a held editor turns its own edits away too
      } catch (e) { errors[wi].push(`${step}: ${(e as Error).message ?? String(e)}`); }
    }
    if (lossy && op.kind !== 'catchup') { for (const peers of worlds) deliverSome(peers, rng(step * 7919 + 13)); await tick(); } // every world before any timeout runs
    else for (const peers of worlds) await deliver(peers);
    for (const peers of worlds) for (const p of peers) if (p.hold && (until.get(p) ?? Infinity) <= step) { p.hold = false; until.delete(p); }
    check(step, `${op.kind} by ${op.peer}`);
  };
  /** Everyone back, connected, shown and let go; each peer's doc then is its Loro doc rebuilt, and all agree. */
  const end = async () => {
    for (const peers of worlds) {
      for (const p of peers) { p.online = true; p.hold = false; }
      if (!peers[1].shown) { swapState(peers[1].view, peers[1].stored!); peers[1].shown = true; }
      await tick();
      await deliver(peers);
      for (const p of peers) { swapState(p.view, p.other); swapState(p.view, p.stored!); }
      await tick();
      await deliver(peers);
    }
    check(99, 'end');
    for (const peers of worlds) for (const p of peers) {
      expect(p.view.state.doc.toJSON()).toEqual(peers[0].view.state.doc.toJSON());
      expect(p.b.doc.toJSON()).toEqual(peers[0].b.doc.toJSON());
      expect(p.view.state.doc.eq(docOf(p.b)!)).toBe(true);
      p.view.state.doc.check();
    }
  };
  /**
   * Every peer takes back all it can, a step at a time, then redoes it all; after each, in every world, all peers agree
   * and each is its Loro doc rebuilt. Not held to the whole-doc way step by step: once undos rebuild a table, the binding's
   * whole-doc walk deletes each cell's null attrs (colwidth, background) from Loro again, keys Loro never had, ops that
   * change nothing but make an undo step of their own (on main too), which the narrowed write leaves out (as #281 did
   * before this test). The undo stacks then differ by those empty steps.
   */
  const undoAll = async () => {
    for (const phase of ['undo', 'redo'] as const) for (let k = 0; k < 40; k++) {
      clock += 100_000;
      const did = worlds.map((peers) => peers.map((p) => (phase === 'undo' ? undo : redo)(p.view.state, p.view.dispatch, p.view)));
      for (const peers of worlds) await deliver(peers);
      for (const peers of worlds) for (const p of peers) {
        expect(p.view.state.doc.toJSON(), `${label} ${phase} ${k}`).toEqual(peers[0].view.state.doc.toJSON());
        expect(p.b.doc.toJSON()).toEqual(peers[0].b.doc.toJSON());
        expect(p.view.state.doc.eq(docOf(p.b)!), `${label} ${phase} ${k}: the doc is its Loro doc`).toBe(true);
      }
      if (!did.flat().some(Boolean)) break;
    }
  };
  return { act, end, undoAll, worlds };
}

describe('random edits from two and three peers at once: exactly what the whole-doc way does', () => {
  const seeds = process.env.LIVE_NARROW_SEEDS ? process.env.LIVE_NARROW_SEEDS.split(',').map(Number) : Array.from({ length: Number(process.env.LIVE_SEEDS) || 10 }, (_, i) => i + 1);
  const KINDS = ['type', 'type', 'type', 'type', 'del', 'mark', 'mark', 'split', 'join', 'move', 'delblock', 'table', 'cell', 'row', 'pic', 'paste', 'bulk', 'replaceAll', 'undo', 'undo', 'redo', 'caret', 'caret', 'drop', 'hold', 'hold', 'switch', 'damage', 'late', 'tick'];
  for (const n of [3, 2]) for (const seedN of n === 3 ? seeds : seeds.filter((x) => x % 2)) it(`seed ${seedN}, ${n} peers`, async () => {
    const r = rng(seedN * 7 + n);
    const { act, end } = await trio(n, `seed ${seedN} (${n} peers)`);
    for (let step = 0; step < 45; step++) await act(step, { kind: KINDS[Math.floor(r() * KINDS.length)], peer: Math.floor(r() * n), f: [r(), r(), r(), r()] });
    await end();
  }, 60_000);
});

describe('a change that comes in with nothing to show (into a paragraph this peer took out)', () => {
  it("after a key typed here: the doc stays as it is, the key kept (the node map's doc is the one just written)", async () => {
    const { A, B } = await pair(docN(12));
    B.view.dispatch(B.view.state.tr.insertText('theirs ', at(B.view.state, 6) + 2));
    const held = B.out.splice(0); // on its way
    const p6 = at(A.view.state, 6) - 1;
    A.view.dispatch(A.view.state.tr.delete(p6, p6 + A.view.state.doc.child(6).nodeSize)); // the paragraph it went into
    A.view.dispatch(A.view.state.tr.insertText('mine ', at(A.view.state, 2) + 2)); // one child: the narrowed write
    for (const u of held) A.b.doc.import(u); // Loro has nothing to show for it: an event with no changes
    expect(A.view.state.doc.textContent).toContain('mine ');
    await flush(A, B);
    for (const s of [A, B]) {
      expect(s.view.state.doc.textContent).toContain('mine ');
      expect(s.view.state.doc.eq(docOf(s.b)!)).toBe(true);
    }
    expect(B.view.state.doc.toJSON()).toEqual(A.view.state.doc.toJSON());
  });
});

describe('random edits, undo, tab switches and a flaky connection (late, out of order, lost): exactly what the whole-doc way does', () => {
  // With an undo and a key in its tick, carets in the doc between blocks, and every peer undoing and redoing all it did.
  const seeds = process.env.LIVE_LOSSY_SEEDS ? process.env.LIVE_LOSSY_SEEDS.split(',').map(Number) : Array.from({ length: Number(process.env.LIVE_SEEDS) || 6 }, (_, i) => i + 1);
  const KINDS = ['type', 'type', 'type', 'del', 'mark', 'split', 'join', 'move', 'table', 'cell', 'paste', 'replaceAll', 'undo', 'undo', 'undoType', 'undoType', 'redo',
    'caret', 'rawsel', 'blocksel', 'typeBlock', 'cross', 'cross', 'drop', 'hold', 'switch', 'switch', 'tick', 'catchup'];
  for (const seedN of seeds) it(`seed ${seedN}`, async () => {
    const r = rng(seedN * 31 + 5);
    const { act, end, undoAll } = await trio(3, `lossy seed ${seedN}`, true);
    for (let step = 0; step < 40; step++) await act(step, { kind: KINDS[Math.floor(r() * KINDS.length)], peer: Math.floor(r() * 3), f: [r(), r(), r(), r()] });
    await end();
    await undoAll();
  }, 60_000);
});

describe('an editor that turns remote changes away (an AI cite holding its text)', () => {
  it("a change turned away, then the held peer's own edits, another change and a tab switch: the same as the whole-doc way", async () => {
    const { act, end, worlds } = await trio(3, 'held');
    const steps: Op[] = [
      { kind: 'hold', peer: 1, f: [0.99, 0, 0, 0] }, // held for this step and the next two
      { kind: 'type', peer: 0, f: [0.2, 0.5, 0.3, 0] }, // turned away by 1
      { kind: 'type', peer: 2, f: [0.6, 0.1, 0.6, 0] }, // turned away by 1
      { kind: 'type', peer: 1, f: [0.2, 0.6, 0.1, 0] }, // its own key, turned away too
      { kind: 'unhold', peer: 1, f: [0, 0, 0, 0] },
      { kind: 'type', peer: 1, f: [0.2, 0.6, 0.1, 0] }, // the paragraph the turned-away change was in
      { kind: 'type', peer: 1, f: [0.45, 0.3, 0.9, 0] }, // another paragraph
      { kind: 'type', peer: 0, f: [0.45, 0.8, 0.5, 0] }, // a change from someone else, now taken
      { kind: 'mark', peer: 1, f: [0.2, 0.1, 0.2, 0.4] },
      { kind: 'hold', peer: 1, f: [0, 0, 0, 0] },
      { kind: 'type', peer: 0, f: [0.7, 0.2, 0.2, 0] }, // turned away again
      { kind: 'unhold', peer: 1, f: [0, 0, 0, 0] },
      { kind: 'switch', peer: 1, f: [0, 0, 0, 0] }, // away
      { kind: 'type', peer: 0, f: [0.7, 0.4, 0.4, 0] },
      { kind: 'switch', peer: 1, f: [0, 0, 0, 0] }, // back
      { kind: 'type', peer: 1, f: [0.7, 0.5, 0.7, 0] },
      { kind: 'undo', peer: 1, f: [0, 0, 0, 0] },
    ];
    for (const [i, op] of steps.entries()) {
      await act(i, op);
      // while held, peer 1 really did turn the others' changes away (and caught up at the next change after being let go)
      if (i === 2 || i === 10) for (const w of worlds) expect(w[1].view.state.doc.eq(w[0].view.state.doc)).toBe(false);
      if (i === 7 || i === 14) for (const w of worlds) expect(w[1].view.state.doc.eq(w[0].view.state.doc)).toBe(true);
    }
    await end();
  }, 60_000);
});

describe('a one-child edit the narrowed write must leave to the whole walk', () => {
  it("typing in front of a linked card moves the doc's references, and they reach Loro and the other peer", async () => {
    const tag = P('tag', 'Transit'), cite = P('normal', 'Smith'), body = P('normal', 'Trips rose');
    const from = tag.nodeSize + cite.nodeSize + 1, to = from + body.content.size;
    const start = to + 1, end = start + body.nodeSize;
    const references = [{ from, to, start, end, by: 0, hl: 'keep', heading: false }];
    const { A, B } = await pair(schema.node('doc', { references }, [tag, cite, body, P('normal', 'Trips rose')]));
    A.view.dispatch(A.view.state.tr.insertText('New ', 1)); // one child changed, and the doc's attrs with it
    const moved = A.view.state.doc.attrs.references;
    expect(moved).toEqual([{ ...references[0], from: from + 4, to: to + 4, start: start + 4, end: end + 4 }]);
    await flush(A, B);
    // a Loro left holding the old link would have it dropped as no longer matching, on every peer
    for (const s of [A, B]) expect(s.view.state.doc.attrs.references).toEqual(moved);
    expect(B.b.doc.toJSON()).toEqual(A.b.doc.toJSON());
    for (const s of [A, B]) expect(s.view.state.doc.eq(docOf(s.b)!)).toBe(true);
  });

  it('a paragraph replaced by a table in one step (same child count, another node type) goes through', async () => {
    const { A, B } = await pair(docN(6));
    const cell = (t: string) => schema.nodes.table_cell.create(null, P('normal', t));
    const table = schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell('a'), cell('b')])]);
    const p = at(A.view.state, 2) - 1;
    expect(() => A.view.dispatch(A.view.state.tr.replaceWith(p, p + A.view.state.doc.child(2).nodeSize, table))).not.toThrow();
    expect(A.view.state.doc.child(2).type).toBe(schema.nodes.table);
    await flush(A, B);
    expect(B.view.state.doc.child(2).type).toBe(schema.nodes.table);
    expect(B.b.doc.toJSON()).toEqual(A.b.doc.toJSON());
    for (const s of [A, B]) expect(s.view.state.doc.eq(docOf(s.b)!)).toBe(true);
  });
});
