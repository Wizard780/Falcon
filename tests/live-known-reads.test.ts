// A key typed or a phrase formatted inside one paragraph of a live doc: the binding's write reads that paragraph's changed
// text out of Loro once (for the styles it writes), not four times (live-doc.ts known). Every peer's whole op log, Loro doc
// and editor come out exactly as they do with every read going to Loro.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EditorView } from 'prosemirror-view';
import { LoroDoc, LoroList, LoroText } from 'loro-crdt';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { createState, createView } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { redo, undo } from '../src/editor/live-hooks';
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

type Peer = { b: Binding; view: EditorView; out: Uint8Array[]; inbox: Uint8Array[] };
const views: EditorView[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const v of views.splice(0)) if (!v.isDestroyed) v.destroy(); document.body.innerHTML = ''; });

const M = schema.marks;
const PIC = 'data:image/png;base64,iVBORw0KGgo=';
const t = (text: string, ...marks: Mark[]) => schema.text(text, marks);
const pic = () => schema.nodes.image.create({ src: PIC });
const note = (s: string) => schema.nodes.footnote.create({ content: [{ type: 'text', text: s }] });
const P = (style: string, ...content: PMNode[]) => schema.node('paragraph', { style }, content);
/** Cards as they get cut: runs with several marks, links, and paragraphs split by pictures and footnotes. */
function start() {
  const body = (k: number) => P('normal',
    t(`Card ${k} opens with plain words then `), t('a cited phrase', M.cite.create(), M.underline.create()),
    t(' and a highlighted ', M.underline.create(), M.highlight.create()), t('bold green', M.bold.create(), M.highlight.create({ color: 'green' })),
    t(' small print ', M.size.create({ pt: 8 })), t('a link', M.link.create({ href: 'https://example.com/a' })), t(` closes card ${k}.`));
  return schema.node('doc', null, [
    P('tag', t('Tag one')), body(1),
    P('normal', t('Before the picture, '), t('marked', M.underline.create()), pic(), t(' after the picture ', M.emphasis.create()), t('and on.')),
    P('tag', t('Tag two')), body(2),
    P('normal', t('Text then a note'), note('the note'), t(' then more text ', M.highlight.create()), pic(), t('and the end', M.bold.create()), note('two')),
    P('normal', pic(), t('starts with a picture, ends with text', M.underline.create())),
    body(3),
  ]);
}
const MARKS = () => [
  M.cite.create(), M.size.create({ pt: 8 }), M.size.create({ pt: 11 }), M.underline.create(), M.emphasis.create(), M.highlight.create(),
  M.highlight.create({ color: 'green' }), M.highlight.create({ color: 'cyan' }), M.shading.create(), M.color.create({ color: '#C00000' }), M.bold.create(),
  M.unbold.create(), M.italic.create(), M.strike.create(), M.link.create({ href: 'https://example.com/a' }), M.link.create({ href: 'https://example.com/b' }), M.sup.create(), M.sub.create(),
];

function withPeer(id: number) { const d = new LoroDoc(); d.setPeerId(BigInt(id)); return d; }
function mount(b: Binding, doc: PMNode, name: string): Peer {
  const out: Uint8Array[] = [];
  b.doc.subscribeLocalUpdates((u) => out.push(u));
  const el = document.createElement('div');
  document.body.append(el);
  const view = createView(el, () => {}, liveState(createState(doc), b, { name, color: '#3b82f6' }));
  views.push(view);
  return { b, view, out, inbox: [] };
}
/** Two peers on the cards, with the same peer ids in every world; `allReads` turns the shortcut off for both. */
async function world(allReads: boolean): Promise<Peer[]> {
  const host = newBinding(withPeer(1)); host.allReads = allReads; seed(host, start());
  const join = newBinding(withPeer(2)); join.allReads = allReads; join.doc.import(host.doc.export({ mode: 'snapshot' }));
  const peers = [mount(host, start(), 'Avery'), mount(join, docOf(join)!, 'Blake')];
  await tick();
  deliver(peers, () => 1);
  await tick();
  return peers;
}
/** Each peer's waiting updates go into the other's inbox; each inbox is imported, or held back while `r` says so (edits then cross). */
function deliver(peers: Peer[], r: () => number) {
  for (const from of peers) { const batch = from.out.splice(0); for (const to of peers) if (to !== from) to.inbox.push(...batch); }
  for (const to of peers) if (r() >= 0.45) for (const u of to.inbox.splice(0)) to.b.doc.import(u);
}
/** Paragraph `fi` of the way down, and a place `f` of the way into its content. */
function place(doc: PMNode, fi: number, f: number) {
  const i = Math.floor(fi * doc.childCount); let p = 0;
  for (let k = 0; k < i; k++) p += doc.child(k).nodeSize;
  const c = doc.child(i);
  return { from: p + 1, to: p + 1 + c.content.size, at: p + 1 + Math.floor(f * (c.content.size + 1)) };
}
function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }

type Op = { kind: string; f: number[] };
/** What `op` does to `p`'s editor: the same transaction for the same state in every world. */
function run(p: Peer, op: Op) {
  const v = p.view, s = v.state, [a, b, c, d] = op.f;
  const { from, to, at } = place(s.doc, a, b);
  const end = Math.min(to, at + 1 + Math.floor(c * 12)); // a phrase from `at` (3 to 12 characters, as words get cut)
  const tr = s.tr;
  switch (op.kind) {
    case 'type': v.dispatch(tr.insertText(['x', 'e', ' ', 'ab', 'word '][Math.floor(c * 5)], at)); return;
    case 'back': if (at > from) v.dispatch(tr.delete(at - 1, at)); return; // Backspace
    case 'over': if (end > at) v.dispatch(tr.insertText(d < 0.5 ? 'q' : 'typed over', at, end)); return; // typing over a selection
    case 'mark': if (end > at) v.dispatch(tr.addMark(at, end, MARKS()[Math.floor(d * MARKS().length)])); return; // F9, F11, a colour, Mod-B...
    case 'unmark': if (end > at) v.dispatch(tr.removeMark(at, end, MARKS()[Math.floor(d * MARKS().length)].type)); return;
    case 'drop': { // F10: several marks off at once
      if (end <= at) return;
      for (const m of [M.underline, M.highlight, M.bold, M.emphasis, M.cite, M.size]) if (d < 0.5 || m !== M.cite) tr.removeMark(at, end, m);
      v.dispatch(tr); return;
    }
    case 'card': { // the whole paragraph formatted, or cleared
      if (to <= from) return;
      if (d < 0.7) tr.addMark(from, to, MARKS()[Math.floor(c * MARKS().length)]); else tr.removeMark(from, to);
      v.dispatch(tr); return;
    }
    case 'undo': undo(s, v.dispatch, v); return;
    case 'redo': redo(s, v.dispatch, v); return;
    case 'enter': v.dispatch(tr.split(at)); return; // the whole-doc way, then typing goes on in both halves
    case 'pic': v.dispatch(tr.insert(at, pic())); return;
    case 'note': v.dispatch(tr.insert(at, note(`n${Math.floor(c * 9)}`))); return;
  }
}
const KINDS = ['type', 'type', 'type', 'type', 'back', 'back', 'over', 'mark', 'mark', 'mark', 'unmark', 'drop', 'drop', 'drop', 'card', 'card', 'undo', 'undo', 'redo', 'enter', 'pic', 'note'];

/** Each peer's whole history (timestamps left out: they're the clock's, not the edit's), its Loro doc and its editor. */
function state(peers: Peer[]) {
  return peers.map((p) => {
    const j = p.b.doc.exportJsonUpdates() as unknown as { changes: { timestamp?: number }[] };
    for (const ch of j.changes) delete ch.timestamp;
    return { ops: JSON.stringify(j), loro: JSON.stringify(p.b.doc.toJSON()), doc: JSON.stringify(p.view.state.doc.toJSON()) };
  });
}

describe('reads of Loro per edit inside one paragraph', () => {
  async function count(edit: (p: Peer) => void) {
    const [A, B] = await world(false);
    // one key first, so both sides are in their steady state (the first edit after attaching can differ)
    A.view.dispatch(A.view.state.tr.insertText('w', place(A.view.state.doc, 0.2, 0.5).at));
    deliver([A, B], () => 1);
    await tick();
    const reads = vi.spyOn(LoroText.prototype, 'toDelta');
    edit(A);
    const n = reads.mock.calls.length;
    reads.mockRestore();
    expect(A.view.state.doc.eq(docOf(A.b)!)).toBe(true);
    deliver([A, B], () => 1);
    await tick();
    expect(B.view.state.doc.toJSON()).toEqual(A.view.state.doc.toJSON());
    return n;
  }
  it('a key typed reads the paragraph once', async () => {
    expect(await count((A) => A.view.dispatch(A.view.state.tr.insertText('k', place(A.view.state.doc, 0.2, 0.5).at)))).toBe(1);
  });
  it('a phrase formatted reads it once', async () => {
    expect(await count((A) => { const { at } = place(A.view.state.doc, 0.2, 0.4); A.view.dispatch(A.view.state.tr.addMark(at, at + 9, M.highlight.create())); })).toBe(1);
  });
  it('a key typed after a picture or between footnotes reads only that text, once', async () => {
    // paragraph 2: text, picture, text; paragraph 5: text, note, text, picture, text, note
    expect(await count((A) => { const { to } = place(A.view.state.doc, 2 / 8, 0); A.view.dispatch(A.view.state.tr.insertText('k', to - 2)); })).toBe(1);
    expect(await count((A) => { const { from } = place(A.view.state.doc, 5 / 8, 0); A.view.dispatch(A.view.state.tr.insertText('k', from + 20)); })).toBe(1);
  });
  it('Backspace and typing over a selection read it once', async () => {
    expect(await count((A) => { const { at } = place(A.view.state.doc, 0.2, 0.5); A.view.dispatch(A.view.state.tr.delete(at - 1, at)); })).toBe(1);
    expect(await count((A) => { const { at } = place(A.view.state.doc, 0.2, 0.5); A.view.dispatch(A.view.state.tr.insertText('z', at, at + 5)); })).toBe(1);
  });
  it('with the shortcut off, every comparison reads Loro as before', async () => {
    const [A] = await world(true);
    A.view.dispatch(A.view.state.tr.insertText('w', place(A.view.state.doc, 0.2, 0.5).at));
    const reads = vi.spyOn(LoroText.prototype, 'toDelta');
    A.view.dispatch(A.view.state.tr.insertText('k', place(A.view.state.doc, 0.2, 0.5).at));
    expect(reads.mock.calls.length).toBe(4);
  });
});

describe('the old runs are served only inside the write', () => {
  it('an error inside the write leaves Loro read as normal, and the next key is written as normal', async () => {
    const [A, B] = await world(false);
    A.view.dispatch(A.view.state.tr.insertText('w', place(A.view.state.doc, 0.2, 0.5).at));
    const T = LoroText.prototype, D = LoroDoc.prototype;
    const before = { toDelta: T.toDelta, insert: T.insert, delete: T.delete, applyDelta: T.applyDelta, mark: T.mark, unmark: T.unmark, commit: D.commit };
    const get = LoroList.prototype.get;
    let thrown = 0;
    // the binding's walk over the paragraph's children fails while the old runs are being served
    vi.spyOn(LoroList.prototype, 'get').mockImplementation(function (this: LoroList, i: number) {
      if (T.toDelta !== before.toDelta) { thrown++; throw new Error('boom'); }
      return get.call(this, i);
    });
    expect(() => A.view.dispatch(A.view.state.tr.insertText('k', place(A.view.state.doc, 0.2, 0.5).at))).toThrow('boom');
    expect(thrown).toBe(1);
    vi.restoreAllMocks();
    expect({ toDelta: T.toDelta, insert: T.insert, delete: T.delete, applyDelta: T.applyDelta, mark: T.mark, unmark: T.unmark, commit: D.commit }).toEqual(before);
    for (const k of Object.keys(before)) expect(Object.prototype.hasOwnProperty.call(k === 'commit' ? D : T, k)).toBe(true);
    // reads are Loro's own: every text reads as a fresh copy of the doc reads it
    const fresh = new LoroDoc(); fresh.import(A.b.doc.export({ mode: 'snapshot' }));
    const texts = (d: LoroDoc) => { const out: unknown[] = []; const walk = (v: unknown) => { if (v instanceof LoroText) out.push(v.toDelta()); else if (v instanceof LoroList) v.toArray().forEach(walk); else if (v && typeof v === 'object' && 'get' in v && 'keys' in v) for (const k of (v as { keys(): string[] }).keys()) walk((v as { get(k: string): unknown }).get(k)); }; walk(d.getMap('doc')); return out; };
    expect(texts(A.b.doc)).toEqual(texts(fresh));
    // the next key goes in the whole-doc way (the binding had already put the paragraph that never came in in its node map,
    // as it does on main when its write fails), and the one after it the narrow way again, shortcut and all
    A.view.dispatch(A.view.state.tr.insertText('j', place(A.view.state.doc, 0.2, 0.5).at));
    const reads = vi.spyOn(LoroText.prototype, 'toDelta');
    A.view.dispatch(A.view.state.tr.insertText('i', place(A.view.state.doc, 0.2, 0.5).at));
    expect(reads.mock.calls.length).toBe(1);
    reads.mockRestore();
    deliver([A, B], () => 1);
    await tick();
    expect(A.view.state.doc.eq(docOf(A.b)!)).toBe(true);
    expect(B.view.state.doc.toJSON()).toEqual(A.view.state.doc.toJSON());
  });
});

describe('a write that fails, with the shortcut and without', () => {
  it('leaves the same docs and op logs, and the next two keys go in the same way', async () => {
    const worlds = [await world(false), await world(true)];
    const reads: number[][] = [[], []];
    for (const [wi, [A]] of worlds.entries()) {
      A.view.dispatch(A.view.state.tr.insertText('w', place(A.view.state.doc, 0.2, 0.5).at));
      // Loro's commit at the end of the binding's write fails once, after every read and op: the same place in both
      const commit = LoroDoc.prototype.commit;
      let once = true;
      vi.spyOn(LoroDoc.prototype, 'commit').mockImplementation(function (this: LoroDoc, ...a: Parameters<LoroDoc['commit']>) { if (once) { once = false; throw new Error('boom'); } return commit.apply(this, a); });
      expect(() => A.view.dispatch(A.view.state.tr.insertText('k', place(A.view.state.doc, 0.2, 0.5).at))).toThrow('boom');
      vi.restoreAllMocks();
      for (const ch of ['j', 'i']) {
        const spy = vi.spyOn(LoroText.prototype, 'toDelta');
        A.view.dispatch(A.view.state.tr.insertText(ch, place(A.view.state.doc, 0.2, 0.5).at));
        reads[wi].push(spy.mock.calls.length);
        spy.mockRestore();
      }
      deliver(worlds[wi], () => 1);
      await tick();
    }
    expect(reads[0][0]).toBe(reads[1][0]); // the whole-doc way, in both
    expect(reads[0][1]).toBe(1);
    expect(reads[1][1]).toBe(4);
    expect(state(worlds[0])).toEqual(state(worlds[1]));
  });
});

describe('random edits from two peers at once: the same ops as with every read going to Loro', () => {
  const n = Number(process.env.LIVE_KNOWN_SEEDS) || 6, from = Number(process.env.LIVE_KNOWN_FROM) || 1;
  for (let seedN = from; seedN < from + n; seedN++) it(`seed ${seedN}`, async () => {
    let clock = 1_700_000_000_000;
    // a step's edits stay one undo step while each step starts a new one
    vi.spyOn(Date, 'now').mockImplementation(() => clock++);
    vi.spyOn(performance, 'now').mockImplementation(() => clock++ - 1_699_999_000_000);
    const worlds = [await world(false), await world(true)];
    let on = true;
    const real = LoroText.prototype.toDelta;
    const reads = [0, 0];
    vi.spyOn(LoroText.prototype, 'toDelta').mockImplementation(function (this: LoroText) { reads[on ? 0 : 1]++; return real.call(this); });
    const r = rng(seedN * 7919 + 17);
    const steps = Number(process.env.LIVE_KNOWN_STEPS) || 70;
    for (let step = 0; step < steps; step++) {
      clock += 100_000;
      const op = { kind: KINDS[Math.floor(r() * KINDS.length)], f: [r(), r(), r(), r()] }, who = Math.floor(r() * 2), dseed = Math.floor(r() * 1e9);
      const errors = ['', ''];
      for (const [wi, peers] of worlds.entries()) {
        on = wi === 0;
        try { run(peers[who], op); } catch (e) { errors[wi] = (e as Error).message; }
        deliver(peers, rng(dseed));
        await tick();
      }
      expect(errors[0], `seed ${seedN} step ${step} ${op.kind}: errors`).toBe(errors[1]);
      const [x, y] = worlds.map(state);
      for (const i of [0, 1]) {
        expect(x[i].doc, `seed ${seedN} step ${step} ${op.kind} by ${who}: peer ${i} editor`).toBe(y[i].doc);
        expect(x[i].loro, `seed ${seedN} step ${step} ${op.kind} by ${who}: peer ${i} Loro doc`).toBe(y[i].loro);
        expect(x[i].ops, `seed ${seedN} step ${step} ${op.kind} by ${who}: peer ${i} op log`).toBe(y[i].ops);
      }
    }
    for (const peers of worlds) { on = peers === worlds[0]; deliver(peers, () => 1); deliver(peers, () => 1); await tick(); }
    const [x, y] = worlds.map(state);
    expect(x).toEqual(y);
    for (const peers of worlds) expect(peers[0].b.doc.oplogVersion().compare(peers[1].b.doc.oplogVersion())).toBe(0); // both peers have every op
    // the shortcut was in play
    expect(reads[0]).toBeLessThan(reads[1]);
    if (process.env.SHOW) process.stderr.write(`seed ${seedN} reads with/without ${reads.join('/')}\n`);
  }, 60_000);
});
