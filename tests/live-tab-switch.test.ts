// Switching a live doc's tab away and back: when Loro hasn't moved since the doc last matched it, the doc and node map
// are kept (no rebuild from Loro); otherwise the binding rebuilds as before. Either way both peers, both Loro docs and
// a fresh rebuild from Loro (what the full rebuild would show) end up the same.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Plugin, TextSelection, type EditorState } from 'prosemirror-state';
import type { EditorView } from 'prosemirror-view';
import { Fragment, type Node as PMNode } from 'prosemirror-model';
import { LoroDoc, LoroMap, LoroText } from 'loro-crdt';
import { loroSyncPluginKey, loroUndoPluginKey } from 'loro-prosemirror';
import { insertIntoSpeech } from '../src/editor/speech';
import { createState, createView, swapState } from '../src/editor/editor';
import { schema } from '../src/editor/schema';
import { redo, undo } from '../src/editor/live-hooks';
import { applyRemote, docOf, liveState, localState, newBinding, peerHeading, seed, type Binding } from '../src/collab/live-doc';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(() => {
  Object.assign(document, { elementFromPoint: () => null });
  const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => zero as DOMRect;
  Element.prototype.scrollIntoView = () => {};
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
});

const P = (style: string, text: string) => schema.node('paragraph', { style }, text ? [schema.text(text)] : []);
const PIC = 'data:image/png;base64,iVBORw0KGgo=';
const doc0 = (n = 12) => schema.node('doc', null, Array.from({ length: n }, (_, i) => P(i % 4 ? 'normal' : 'tag', `Paragraph ${i} with some words in it`)));

/**
 * One peer: its binding, its editor, its outgoing updates, and (B only) the tab put away as Live.tsx keeps it: the
 * stored state, kept up to date with what comes in while another doc shows.
 */
type Side = { b: Binding; view: EditorView; out: Uint8Array[]; stored: EditorState | null; off: (() => void) | null; other: EditorState };
const views: EditorView[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const v of views.splice(0)) if (!v.isDestroyed) v.destroy(); document.body.innerHTML = ''; });

function mount(b: Binding, doc: PMNode, name: string, follow: boolean, extra: Plugin[] = []): Side {
  const out: Uint8Array[] = [];
  b.doc.subscribeLocalUpdates((u) => out.push(u));
  const el = document.createElement('div');
  document.body.append(el);
  const base = createState(doc);
  const view = createView(el, () => {}, liveState(base.reconfigure({ plugins: [...base.plugins, ...extra] }), b, { name, color: '#3b82f6' }));
  views.push(view);
  const s: Side = { b, view, out, stored: null, off: null, other: createState(schema.node('doc', null, [P('tag', 'Another file')])) };
  if (follow) b.shown = (shown, last) => { // ui/Live.tsx follow
    s.off?.(); s.off = null;
    if (shown) return;
    s.stored = last;
    s.off = b.doc.subscribe((e) => { const next = s.stored && applyRemote(s.stored, b, e); if (next) s.stored = next; });
  };
  return s;
}
async function pair(doc: PMNode, follow = true, extra: Plugin[] = []) {
  const hb = newBinding(); hb.doc.setPeerId(1n); seed(hb, doc);
  const jb = newBinding(); jb.doc.setPeerId(2n); jb.doc.import(hb.doc.export({ mode: 'snapshot' }));
  const A = mount(hb, doc, 'Avery', false), B = mount(jb, docOf(jb)!, 'Blake', follow, extra);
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
const away = (B: Side) => swapState(B.view, B.other);
const back = (B: Side) => swapState(B.view, B.stored!);
const mapping = (s: Side) => loroSyncPluginKey.getState(s.view.state)!.mapping;
/** The doc a full rebuild from Loro gives (the old path on every tab switch). */
const rebuilt = (s: Side) => docOf(s.b)!;
function same(A: Side, B: Side) {
  expect(B.view.state.doc.toJSON()).toEqual(A.view.state.doc.toJSON());
  expect(B.b.doc.toJSON()).toEqual(A.b.doc.toJSON());
  expect(B.view.state.doc.eq(rebuilt(B))).toBe(true);
  expect(A.view.state.doc.eq(rebuilt(A))).toBe(true);
  B.view.state.doc.check();
}
/** The text runs read from Loro: what the rebuild does once per paragraph, and the re-attach walk again. */
const deltas = () => vi.spyOn(LoroText.prototype, 'toDelta');

describe('a live doc shown again', () => {
  it('nothing moved: kept as it is, with no read of Loro text, the same node map, caret and undo', async () => {
    const { A, B } = await pair(doc0(200));
    const p = 30;
    B.view.dispatch(B.view.state.tr.setSelection(TextSelection.create(B.view.state.doc, p)));
    B.view.dispatch(B.view.state.tr.insertText('mine '));
    const before = B.view.state.doc, map = mapping(B);
    away(B);
    const spy = deltas();
    back(B);
    await tick();
    expect(spy.mock.calls.length).toBe(0); // no rebuild, no re-walk
    spy.mockRestore();
    expect(B.view.state.doc).toBe(before);
    expect(mapping(B)).toBe(map);
    expect(B.view.state.selection.from).toBe(p + 5);
    B.view.dispatch(B.view.state.tr.insertText('more '));
    await flush(A, B);
    same(A, B);
    expect(A.view.state.doc.textContent).toContain('mine more ');
    await tick(600);
    undo(B.view.state, B.view.dispatch, B.view);
    await flush(A, B);
    same(A, B);
    expect(A.view.state.doc.textContent).not.toContain('more ');
    redo(B.view.state, B.view.dispatch, B.view);
    await flush(A, B);
    same(A, B);
  });

  it('a key typed in the same tick right after an undo reaches Loro and the others, and a switch after it keeps it', async () => {
    const { A, B } = await pair(doc0(20));
    B.view.dispatch(B.view.state.tr.insertText('gone ', 30));
    await flush(A, B);
    await tick(600); // its own undo step
    undo(B.view.state, B.view.dispatch, B.view);
    B.view.dispatch(B.view.state.tr.insertText('kept ', 60)); // same tick: the binding is still undoing and skips its write
    expect(B.view.state.doc.textContent).toContain('kept ');
    await tick();
    expect(rebuilt(B).textContent).toContain('kept '); // in Loro without waiting for a next edit
    await flush(A, B);
    same(A, B);
    expect(A.view.state.doc.textContent).toContain('kept ');
    expect(A.view.state.doc.textContent).not.toContain('gone ');
    // a switch away and back leaves it there, quick or not
    away(B); back(B); await tick();
    await flush(A, B);
    same(A, B);
    expect(B.view.state.doc.textContent).toContain('kept ');
  });

  it("a fix a plugin makes to an undo's result isn't written at once: redo still works, as on main", async () => {
    // as fixTables squaring up a table an undo left ragged: a change appended to the undo's own, while it's undoing
    const fixer = new Plugin({
      appendTransaction: (trs, _old, state) => (loroUndoPluginKey.getState(state)?.isUndoing.current && trs.some((t) => t.docChanged) && !state.doc.lastChild!.textContent.endsWith('fixed')
        ? state.tr.insertText(' fixed', state.doc.content.size - 1) : null),
    });
    const { A, B } = await pair(doc0(20), true, [fixer]);
    B.view.dispatch(B.view.state.tr.insertText('back ', 30));
    await flush(A, B);
    await tick(600);
    undo(B.view.state, B.view.dispatch, B.view);
    await tick(); await tick();
    expect(B.view.state.doc.textContent).not.toContain('back ');
    expect(redo(B.view.state, B.view.dispatch, B.view)).toBe(true); // nothing new was written, so the redo is still there
    await flush(A, B);
    expect(A.view.state.doc.textContent).toContain('back ');
    expect(B.view.state.doc.textContent).toContain('back ');
  });

  it('switched away in the same tick as a key typed right after an undo: back, the doc is as Loro has it', async () => {
    const { A, B } = await pair(doc0(20));
    B.view.dispatch(B.view.state.tr.insertText('gone ', 30));
    await flush(A, B);
    await tick(600);
    undo(B.view.state, B.view.dispatch, B.view);
    B.view.dispatch(B.view.state.tr.insertText('kept ', 60));
    away(B);
    await tick();
    back(B); await tick();
    await flush(A, B);
    same(A, B);
  });

  it('a true match survives the check while away (text, marks, a table, a picture, a linked card): back the fast way', async () => {
    const tag = P('tag', 'Transit'), cite = P('normal', 'Smith'), body = P('normal', 'Trips rose');
    const from = tag.nodeSize + cite.nodeSize + 1, to = from + body.content.size;
    const references = [{ from, to, start: to + 1, end: to + 1 + body.nodeSize, by: 0, hl: 'keep', heading: false }];
    const cell = (t: string) => schema.nodes.table_cell.create(null, P('normal', t));
    const { A, B } = await pair(schema.node('doc', { references }, [tag, cite, body, P('normal', 'Trips rose'), ...doc0(300).content.content,
      schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [cell('c1'), cell('c2')])]),
      schema.node('paragraph', null, [schema.text('a '), schema.nodes.image.create({ src: PIC })])]));
    B.view.dispatch(B.view.state.tr.addMark(40, 60, schema.marks.underline.create()).insertText('mine ', 80));
    A.view.dispatch(A.view.state.tr.insertText('theirs ', 200));
    await flush(A, B);
    expect(B.view.state.doc.attrs.references).toHaveLength(1);
    const map = mapping(B), before = B.view.state.doc;
    away(B);
    A.view.dispatch(A.view.state.tr.insertText('while away ', 300)); // the check starts over on what came in
    await flush(A, B);
    await tick(400);
    back(B); await tick();
    expect(mapping(B)).toBe(map);
    expect(B.view.state.doc).not.toBe(before);
    await flush(A, B);
    same(A, B);
  });

  it("a recorded match that isn't true (a bug that left the put-away doc stale) is caught while away: back, rebuilt", async () => {
    const { A, B } = await pair(doc0(20));
    B.view.dispatch(B.view.state.tr.insertText('mine ', 30));
    await flush(A, B);
    const map = mapping(B);
    away(B);
    // the same node object with other text: what a stale record would look like, the doc and Loro's version unmoved
    (B.stored!.doc.child(3) as unknown as { content: Fragment }).content = Fragment.from(schema.text('stale'));
    await tick(300); // idle, a slice at a time
    back(B); await tick();
    expect(mapping(B)).not.toBe(map); // the full rebuild
    expect(B.view.state.doc.child(3).textContent).toBe('Paragraph 3 with some words in it');
    await flush(A, B);
    same(A, B);
  });

  // Loro keeps marks on text only, so a highlight across a footnote reference (or a picture, or a line break) is on that
  // node in the editor but not in Loro: main's rebuild on return drops it there, and so does this
  for (const [name, leaf] of [['footnote reference', () => schema.nodes.footnote.create({ content: [{ type: 'text', text: 'Note' }] })],
    ['picture', () => schema.nodes.image.create({ src: PIC })], ['line break', () => schema.nodes.hard_break.create()]] as const)
    it(`a highlight across a ${name}, then away and back: rebuilt as on main, the mark gone from it and kept on the text`, async () => {
      const { A, B } = await pair(doc0(20));
      B.view.dispatch(B.view.state.tr.insert(B.view.state.doc.content.size, schema.node('paragraph', null, [schema.text('before '), leaf(), schema.text(' after')])));
      await flush(A, B);
      const end = B.view.state.doc.content.size;
      B.view.dispatch(B.view.state.tr.addMark(end - 15, end - 1, schema.marks.highlight.create())); // all of the paragraph
      await flush(A, B);
      const kids = () => B.view.state.doc.lastChild!.content.content;
      expect(kids().map((n) => n.marks.length)).toEqual([1, 1, 1]);
      const map = mapping(B);
      away(B);
      back(B); await tick();
      expect(mapping(B)).not.toBe(map);
      expect(kids().map((n) => n.marks.length)).toEqual([1, 0, 1]);
      expect(B.view.state.doc.eq(rebuilt(B))).toBe(true);
    });

  it('a file with footnotes, pictures and line breaks but no marks on them: back the fast way', async () => {
    const { A, B } = await pair(schema.node('doc', null, [...doc0(20).content.content, schema.node('paragraph', null, [schema.text('a', [schema.marks.highlight.create()]),
      schema.nodes.footnote.create({ content: [{ type: 'text', text: 'Note' }] }), schema.nodes.hard_break.create(), schema.nodes.image.create({ src: PIC })])]));
    B.view.dispatch(B.view.state.tr.insertText('mine ', 30));
    await flush(A, B);
    const map = mapping(B);
    away(B);
    back(B); await tick();
    expect(mapping(B)).toBe(map);
    expect(B.view.state.doc.eq(rebuilt(B))).toBe(true);
  });

  it('the slow way still runs, and reads Loro, when the tab was away with nobody keeping it up to date', async () => {
    const { A, B } = await pair(doc0(50), false);
    const live = B.view.state, map = mapping(B);
    away(B);
    A.view.dispatch(A.view.state.tr.insertText('theirs ', 3));
    await flush(A, B);
    const spy = deltas();
    swapState(B.view, live);
    await tick();
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(50);
    spy.mockRestore();
    expect(mapping(B)).not.toBe(map);
    await flush(A, B);
    same(A, B);
  });

  it('edits from others while away (kept up to date), then back: the fast way, the same doc as a rebuild', async () => {
    const { A, B } = await pair(doc0(40));
    away(B);
    A.view.dispatch(A.view.state.tr.insertText('theirs ', 3));
    A.view.dispatch(A.view.state.tr.addMark(20, 60, schema.marks.underline.create()));
    A.view.dispatch(A.view.state.tr.insert(A.view.state.doc.content.size, P('normal', 'Added')));
    await flush(A, B);
    const map = mapping({ ...B, view: { state: B.stored! } as EditorView });
    const spy = deltas();
    back(B);
    await tick();
    expect(spy.mock.calls.length).toBe(0);
    spy.mockRestore();
    expect(mapping(B)).toBe(map);
    same(A, B);
  });

  it('a send to speech into the put-away doc: back the fast way, and both have it', async () => {
    const { A, B } = await pair(doc0(20));
    away(B);
    const st = B.stored!;
    B.stored = st.apply(insertIntoSpeech(st, Fragment.from(P('tag', 'Sent card'))));
    await flush(A, B);
    const spy = deltas();
    back(B);
    await tick();
    expect(spy.mock.calls.length).toBe(0);
    spy.mockRestore();
    await flush(A, B);
    same(A, B);
    expect(A.view.state.doc.textContent).toContain('Sent card');
  });

  it("a node another Falcon writes that can't be rebuilt, coming in while away, is taken out; back, everyone agrees", async () => {
    const { A, B } = await pair(doc0(10));
    away(B);
    const H = new LoroDoc(); H.setPeerId(9n); H.import(A.b.doc.export({ mode: 'snapshot' }));
    const kids = (H.getMap('doc').get('children') as unknown as { insertContainer(i: number, c: LoroMap): LoroMap });
    kids.insertContainer(1, new LoroMap()).set('nodeName', 42);
    H.commit();
    const u = H.export({ mode: 'update', from: B.b.doc.oplogVersion() });
    B.b.doc.import(u);
    A.b.doc.import(u);
    await flush(A, B);
    back(B);
    await tick();
    await flush(A, B);
    same(A, B);
    expect(JSON.stringify(B.b.doc.toJSON())).not.toContain('"nodeName":42');
  });

  it("a remote change the editor turns away (as an AI cite's held span does) isn't taken as synced: back, it's rebuilt", async () => {
    let hold = false;
    const holder = new Plugin({ filterTransaction: (tr) => !hold || !tr.docChanged });
    const { A, B } = await pair(doc0(10), true, [holder]);
    hold = true;
    A.view.dispatch(A.view.state.tr.insertText('held off ', 3));
    await flush(A, B);
    expect(B.view.state.doc.textContent).not.toContain('held off'); // turned away while the span is held
    hold = false;
    away(B);
    back(B);
    await tick();
    await flush(A, B);
    same(A, B);
    expect(B.view.state.doc.textContent).toContain('held off');
  });

  it("others' carets that moved, or went, while the tab was away are drawn where they are now", async () => {
    const { A, B } = await pair(doc0(12));
    A.view.hasFocus = () => true; // the binding sends a caret only from a focused editor, and jsdom's never is
    const avery = () => Object.keys(A.b.presence.getAll())[0];
    const put = (para: number) => { let p = 0; for (let k = 0; k < para; k++) p += A.view.state.doc.child(k).nodeSize; A.view.dispatch(A.view.state.tr.setSelection(TextSelection.create(A.view.state.doc, p + 3))); B.b.presence.apply(A.b.presence.encodeAll()); };
    put(1);
    await tick();
    expect(peerHeading(B.view.state, avery())).toMatch(/^Paragraph 0 /);
    away(B);
    put(9);
    back(B);
    await tick();
    expect(peerHeading(B.view.state, avery())).toMatch(/^Paragraph 8 /);
    const carets = () => (B.view.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith('loro-ephemeral-cursor$'))!.getState(B.view.state) as { find(): unknown[] }).find().length;
    expect(carets()).toBeGreaterThan(0);
    away(B);
    B.b.presence.delete(avery() as `${number}`); // Avery left
    back(B);
    await tick();
    expect(carets()).toBe(0);
  });

  it('switched away again before the quick return finished: nothing lands on the next tab', async () => {
    const { A, B } = await pair(doc0(10));
    away(B);
    back(B); // the quick way: its caret redraw waits on a timeout
    const next = B.other;
    swapState(B.view, next); // away again before that timeout runs
    const dispatched = vi.spyOn(B.view, 'dispatch');
    await tick();
    await tick();
    expect(dispatched).not.toHaveBeenCalled();
    expect(B.view.state).toBe(next); // untouched
    back(B);
    await tick();
    await flush(A, B);
    same(A, B);
  });

  it('an older state of the doc shown again (not the one Loro matched) takes the rebuild', async () => {
    const { A, B } = await pair(doc0(10));
    const old = B.view.state;
    B.view.dispatch(B.view.state.tr.insertText('newer ', 3));
    await flush(A, B);
    away(B);
    const spy = deltas();
    swapState(B.view, old);
    await tick();
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    spy.mockRestore();
    await flush(A, B);
    same(A, B);
    expect(B.view.state.doc.textContent).toContain('newer ');
  });

  it('two live docs in one editor, switched back and forth fast, each keep to their own Loro doc', async () => {
    const one = await pair(doc0(10)), two = await pair(schema.node('doc', null, [P('tag', 'Second'), P('normal', 'body')]));
    const second = two.B.view.state;
    two.B.view.destroy();
    two.B.other = one.B.view.state; // so two's stored state is what one's editor showed
    let firstStored = one.B.view.state, secondStored = second;
    for (let i = 0; i < 6; i++) {
      swapState(one.B.view, secondStored);
      if (i % 2) await tick();
      one.A.view.dispatch(one.A.view.state.tr.insertText(`a${i} `, 3));
      await flush(one.A, one.B);
      secondStored = one.B.view.state;
      swapState(one.B.view, one.B.stored ?? firstStored);
      if (i % 3) await tick();
      two.A.view.dispatch(two.A.view.state.tr.insertText(`b${i} `, 3));
      await flush(two.A, two.B);
      firstStored = one.B.view.state;
    }
    await tick();
    await flush(one.A, one.B);
    expect(one.B.view.state.doc.toJSON()).toEqual(one.A.view.state.doc.toJSON());
    expect(one.B.b.doc.toJSON()).toEqual(one.A.b.doc.toJSON());
    expect(two.B.b.doc.toJSON()).toEqual(two.A.b.doc.toJSON());
    swapState(one.B.view, secondStored);
    await tick();
    await flush(two.A, two.B);
    expect(one.B.view.state.doc.toJSON()).toEqual(two.A.view.state.doc.toJSON());
  });

  it('leaving, or the share ending, while away: the doc goes back plain with everything that came in', async () => {
    const { A, B } = await pair(doc0(10));
    away(B);
    A.view.dispatch(A.view.state.tr.insertText('late ', 3));
    await flush(A, B);
    B.b.shown = undefined; B.off?.(); // stop(): ui/Live.tsx
    const plain = createState(docOf(B.b) ?? B.stored!.doc);
    swapState(B.view, plain);
    expect(B.view.state.doc.textContent).toContain('late ');
    B.view.dispatch(B.view.state.tr.insertText('solo ', 3));
    expect(B.out.length).toBe(0);
    expect(localState).toBeTypeOf('function');
  });
});

/** A small seeded random source, so a failing sequence can be replayed. */
function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }

describe('random sequences of edits, switches, drops and sends', () => {
  const tally = { fast: 0, slow: 0 };
  // both ways are exercised: kept when provably current, rebuilt when not (a dropped connection, an undo)
  afterAll(() => { expect(tally.fast).toBeGreaterThan(5); expect(tally.slow).toBeGreaterThan(0); if (process.env.SHOW) process.stderr.write(`tally ${JSON.stringify(tally)}\n`); });
  const seeds = process.env.LIVE_SEED_LIST ? process.env.LIVE_SEED_LIST.split(',').map(Number) : Array.from({ length: Number(process.env.LIVE_SEEDS) || 12 }, (_, i) => i + 1);
  for (const seedN of seeds) it(`seed ${seedN}`, async () => {
    const r = rng(seedN), pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
    const { A, B } = await pair(doc0(16));
    let shown = true, offline = false, fast = 0, slow = 0
    const deliver = async () => { if (!offline) await flush(A, B); else await tick(); };
    const pos = (s: EditorState) => { const d = s.doc; const i = Math.floor(r() * d.childCount); let p = 0; for (let k = 0; k < i; k++) p += d.child(k).nodeSize; return Math.min(p + 1 + Math.floor(r() * (d.child(i).content.size + 1)), d.content.size - 1); };
    const edit = (s: EditorState) => {
      const tr = s.tr, kind = pick(['type', 'type', 'mark', 'para', 'table', 'pic', 'del']);
      const at = pos(s);
      if (kind === 'type') tr.insertText(pick(['x', 'hello ', 'ab']), at);
      else if (kind === 'mark') {
        const to = Math.min(at + 12, s.doc.content.size - 1);
        tr.addMark(at, to, pick([schema.marks.underline, schema.marks.highlight, schema.marks.emphasis]).create());
        // a mark on a picture never reaches Loro (the binding keeps marks on text only), on main as here: left out
        tr.doc.nodesBetween(at, to, (n, p) => { if (n.type === schema.nodes.image) tr.removeMark(p, p + 1); });
      }
      else if (kind === 'para') tr.insert(s.doc.content.size, P(pick(['tag', 'normal']), `new ${Math.floor(r() * 99)}`));
      else if (kind === 'table') tr.insert(s.doc.content.size, schema.nodes.table.create(null, [schema.nodes.table_row.create(null, [schema.nodes.table_cell.create(null, P('normal', 'c1')), schema.nodes.table_cell.create(null, P('normal', 'c2'))])]));
      else if (kind === 'pic') tr.insert(s.doc.content.size, schema.node('paragraph', null, [schema.nodes.image.create({ src: PIC })]));
      else if (s.doc.childCount > 4) { const i = Math.floor(r() * (s.doc.childCount - 2)); let p = 0; for (let k = 0; k < i; k++) p += s.doc.child(k).nodeSize; tr.delete(p, p + s.doc.child(i).nodeSize); }
      return tr;
    };
    for (let step = 0; step < 40; step++) {
      const op = pick(['A', 'A', 'A', 'Aundo', 'switch', 'switch', 'rapid', 'B', 'Bundo', 'send', 'drop', 'tick']);
      if (op === 'A') A.view.dispatch(edit(A.view.state));
      else if (op === 'Aundo') undo(A.view.state, A.view.dispatch, A.view);
      else if (op === 'B' && shown) { await tick(); B.view.dispatch(edit(B.view.state)); }
      else if (op === 'Bundo' && shown) { await tick(); undo(B.view.state, B.view.dispatch, B.view); }
      else if (op === 'send' && !shown) { const st = B.stored!; B.stored = st.apply(insertIntoSpeech(st, Fragment.from(P('tag', `sent ${step}`)))); }
      else if (op === 'drop') offline = !offline;
      else if (op === 'tick') await tick();
      else if (op === 'switch' || op === 'rapid') {
        for (let k = 0; k < (op === 'rapid' ? 3 : 1); k++) {
          if (shown) { away(B); shown = false; } else {
            const m = loroSyncPluginKey.getState(B.stored!)!.mapping;
            const expected = rebuilt(B); // what the full rebuild would show
            back(B); shown = true;
            await tick();
            if (mapping(B) === m) fast++; else slow++;
            expect(B.view.state.doc.eq(expected)).toBe(true);
          }
        }
      }
      await deliver();
    }
    offline = false;
    if (!shown) { back(B); await tick(); }
    await tick(600);
    await flush(A, B);
    await flush(A, B);
    same(A, B);
    expect(fast + slow).toBeGreaterThan(0);
    tally.fast += fast; tally.slow += slow;
  });
});
