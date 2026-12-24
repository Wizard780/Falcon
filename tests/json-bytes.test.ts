// Big docs go to the main process as JSON bytes in turns: the same text as before, in the same order.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { history, undo } from 'prosemirror-history';
import type { Node as PMNode } from 'prosemirror-model';
import { EditorState, type Transaction } from 'prosemirror-state';
import type { Step } from 'prosemirror-transform';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bulkMarks } from '../src/editor/bulk-marks';
import { bridge, type HistoryBridge } from '../src/editor/host';
import { copies, finishSending, sendPieces, stepsJson, type Pieces } from '../src/editor/json-bytes';
import { P, resetPrefs, setPref } from '../src/editor/prefs';
import { schema } from '../src/editor/schema';
import { HistoryManager, docKeyForPath, historyPieces, packDocForHistory, quickWordCount, replayJournal, unpackDocFromHistory } from '../src/editor/version-history';

const { createHistoryStore } = createRequire(import.meta.url)('../electron/history.cjs');
const { doc, paragraph, image, table, table_row, table_cell, footnote } = schema.nodes;
const text = (p: Pieces) => Buffer.concat([...p].filter((b) => b !== null)).toString('utf8');
const pic = (n: number) => image.create({ src: `data:image/png;base64,AAAA${n}` });
const sample = () => doc.create(null, Array.from({ length: 400 }, (_, i) => (i % 90 === 4
  ? table.create(null, table_row.create(null, table_cell.create(null, paragraph.create(null, [schema.text('cell 🪶'), pic(i)]))))
  : paragraph.create({ style: i % 9 ? 'normal' : 'tag' }, [schema.text(`“${i}” é\u2028\ud83e `.repeat(20), i % 2 ? [schema.marks.bold.create()] : []),
    ...(i % 50 === 3 ? [pic(i % 100)] : []), ...(i === 7 ? [footnote.create({ content: [schema.text('n').toJSON()] })] : [])]))));

let dir = '', store: ReturnType<typeof createHistoryStore>, parts: Map<number, Uint8Array[]>, log: string[];
const take = (id: number) => { const list = parts.get(id)!; parts.delete(id); return list; };
beforeEach(async () => {
  resetPrefs(); setPref(P.versionHistory, true);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-json-'));
  store = createHistoryStore(dir); parts = new Map(); log = [];
  bridge.sendPart = (id, bytes) => { if (!bytes) parts.delete(id); else parts.set(id, [...(parts.get(id) ?? []), bytes.slice()]); };
  // what registerHistoryIpc does with the two calls that can come in pieces
  bridge.history = {
    ...store,
    appendJournal: (key, p) => { log.push('journal'); void store.appendJournal(key, Array.isArray(p.steps) ? p : { ...p, json: take(p.steps.parts), count: p.steps.count, steps: null }); },
    snapshot: (req) => { log.push('snapshot'); const d = req.doc as { parts?: number }; return store.snapshot(d.parts ? { ...req, doc: null, json: take(d.parts) } : req); },
  } as HistoryBridge;
});
afterEach(async () => { finishSending(); await store.drain(); delete bridge.sendPart; delete bridge.history; resetPrefs(); await fs.rm(dir, { recursive: true, force: true }); });

it('writes steps and docs as the text JSON.stringify gives', () => {
  let state = EditorState.create({ doc: sample(), plugins: [history()] });
  const steps: Step[] = [];
  const run = (tr: Transaction) => { steps.push(...tr.steps); state = state.apply(tr); };
  run(state.tr.insertText('typed'  , 5));
  run(bulkMarks(state.tr, [{ from: 1, to: state.doc.content.size - 1, add: true, mark: schema.marks.underline.create() }]));
  run(state.tr.delete(0, state.doc.content.size));
  undo(state, run);
  run(state.tr.replace(3, 4, state.doc.slice(9, state.doc.content.size - 9)));
  expect(text(stepsJson(steps))).toBe(JSON.stringify(steps.map((s) => s.toJSON())));
  const sent = new Set<string>(), wasSent = new Set<string>(), out = { words: 0, mediaRefs: [], media: {} };
  const whole = packDocForHistory(state.doc, wasSent);
  expect(text(historyPieces(state.doc, sent, out))).toBe(JSON.stringify({ doc: whole.doc, mediaRefs: whole.mediaRefs }));
  expect(out).toEqual({ words: quickWordCount(state.doc), mediaRefs: whole.mediaRefs, media: whole.media });
  expect(sent).toEqual(wasSent);
});

it('stores the same blob for a doc sent in pieces as an older Falcon stored for it whole', async () => {
  const d = sample(), packed = packDocForHistory(d);
  const req = { docKey: 'f_x', kind: 'save', words: 1, paras: 1 };
  const a = await store.snapshot({ ...req, ...packed });
  const out = { words: 0, mediaRefs: [] as string[], media: {} };
  const json = [Buffer.from(text(historyPieces(d, undefined, out)))];
  const b = await store.snapshot({ ...req, json, ...out });
  expect(b.version.hash).toBe(a.version.hash);
  expect(b.skipped).toBe(true);
  const back = await store.load('f_x', b.version.id);
  expect(unpackDocFromHistory(back.doc, back.media).eq(d)).toBe(true);
});

it('sends in turns, all of it at once when the page goes away, and nothing once cancelled', async () => {
  const sizes: number[] = [];
  function* work(): Pieces { for (let i = 0; i < 5; i++) { sizes.push(parts.get(ids[0])?.length ?? 0); yield new Uint8Array(700_000).fill(i); } }
  const ids: number[] = [], done = vi.fn((p: { parts: number }) => { ids.push(p.parts); });
  sendPieces(work(), done);
  expect(done).not.toHaveBeenCalled();
  finishSending();
  expect(done).toHaveBeenCalledTimes(1);
  const bytes = Buffer.concat(take(ids[0]));
  expect(bytes.length).toBe(3_500_000);
  for (let i = 0; i < 5; i++) expect(bytes[i * 700_000 + 699_999]).toBe(i);
  const dropped = sendPieces(work(), done);
  dropped.cancel(); finishSending();
  await new Promise((r) => setTimeout(r, 20));
  expect(done).toHaveBeenCalledTimes(1);
  expect(parts.size).toBe(0);
});

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
/** An open file, with its base snapshot written unless `baseline` is false, and everything typed journaled. */
async function open(baseline = true) {
  const m = new HistoryManager(), info = { name: 'A', path: '/x/a.docx' }, key = docKeyForPath(info.path);
  let state = EditorState.create({ doc: sample(), plugins: [history()] });
  const opened = state.doc;
  await m.onOpen(1, opened, info, () => state.doc);
  if (baseline) { await m.list(1, info); await tick(); }
  const run = (tr: Transaction) => { state = state.apply(tr); m.recordTransaction(1, tr, () => state.doc, () => info); };
  const replay = async (): Promise<PMNode> => { await store.drain(); const j = await store.loadJournal(key); return replayJournal(unpackDocFromHistory(j.baseDoc, j.baseMedia), j.batches).doc; };
  return { m, info, key, opened, run, replay, get state() { return state; }, set state(s) { state = s; } };
}

it('journals a step as big as the doc without holding the key up, in order with what is typed after it', async () => {
  const f = await open();
  f.run(f.state.tr.delete(0, f.state.doc.content.size));
  undo(f.state, f.run);
  log = [];
  f.run(bulkMarks(f.state.tr, [{ from: 1, to: f.state.doc.content.size - 1, add: true, mark: schema.marks.underline.create() }]));
  f.run(f.state.tr.insertText('after ', 2));
  f.m.flushJournal(1);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  // and with the page going away right after
  f.run(f.state.tr.delete(0, f.state.doc.content.size));
  undo(f.state, f.run);
  f.run(f.state.tr.insertText('last ', 2));
  f.m.flushAllJournals();
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  f.m.destroy();
});

it('a snapshot takes over a batch still on its way, and closing drops it', async () => {
  const f = await open();
  const wipe = () => { f.run(f.state.tr.delete(0, f.state.doc.content.size)); undo(f.state, f.run); (f.m as unknown as { writeJournal(id: number): void }).writeJournal(1); };
  wipe(); log = [];
  await f.m.snapshotNow(1, f.state.doc, f.info, 'save');
  await new Promise((r) => setTimeout(r, 50));
  expect(log).toEqual(['snapshot']);
  f.run(f.state.tr.insertText('typed ', 2));
  f.m.flushJournal(1);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  // a snapshot that fails puts the batch back
  wipe();
  bridge.history!.snapshot = () => Promise.reject(new Error('disk full'));
  expect(await f.m.snapshotNow(1, f.state.doc, f.info, 'save')).toBeNull();
  f.m.flushJournal(1);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  wipe();
  f.m.onClose(1);
  await new Promise((r) => setTimeout(r, 50));
  await store.drain();
  expect(await store.loadJournal(f.key)).toBeNull();
  f.m.destroy();
});

const versions = async (f: Awaited<ReturnType<typeof open>>) => {
  await store.drain();
  const { versions: list } = await store.list(f.key), out: { kind: string; doc: PMNode }[] = [];
  for (const v of list) { const x = await store.load(f.key, v.id); out.push({ kind: v.kind, doc: unpackDocFromHistory(x.doc, x.media) }); }
  return out;
};

it('writes the baseline once the page is quiet, not while the file opens', async () => {
  const f = await open(false);
  await tick(200);
  expect(log).toEqual([]);
  await vi.waitFor(() => expect(log).toEqual(['snapshot']), 4000);
  await tick(50);
  const [v] = await versions(f);
  expect(v.kind).toBe('open');
  expect(v.doc.eq(f.opened)).toBe(true);
  f.m.destroy();
});

it('an edit before the baseline was written: the file as opened is the base, and the edit is journaled on it', async () => {
  const f = await open(false);
  f.run(f.state.tr.insertText('early ', 2));
  f.run(f.state.tr.delete(40, 900));
  await vi.waitFor(() => expect(log).toEqual(['snapshot', 'journal']), 900); // the edit started it, and followed it
  f.run(f.state.tr.insertText('and more ', 2));
  await tick(50);
  f.m.flushJournal(1); // (the crash comes after the usual pause)
  expect(log).toEqual(['snapshot', 'journal', 'journal']);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  expect((await versions(f)).map((v) => [v.kind, v.doc.eq(f.opened)])).toEqual([['open', true]]);
  // the next session finds it
  const next = new HistoryManager(), hit = await next.onOpen(2, f.opened, f.info);
  expect(hit?.appliedSteps).toBe(3);
  expect((await versions(f))[0].doc.eq(f.state.doc)).toBe(true);
  f.m.destroy(); next.destroy();
});

it('quitting before the baseline was written keeps the file as opened and what was typed', async () => {
  const f = await open(false);
  f.run(f.state.tr.insertText('early ', 2));
  f.m.flushAllJournals(); finishSending(); // pagehide
  expect(log).toEqual(['snapshot', 'snapshot']); // both gone before it returns
  const [typed, opened] = await versions(f);
  expect(typed.doc.eq(f.state.doc)).toBe(true);
  expect(opened.kind).toBe('open');
  expect(opened.doc.eq(f.opened)).toBe(true);
  f.m.destroy();
});

it('saving or naming before the baseline was written puts the file as opened under it', async () => {
  const f = await open(false);
  f.run(f.state.tr.insertText('early ', 2));
  await f.m.snapshotNow(1, () => f.state.doc, f.info, 'save');
  f.run(f.state.tr.insertText('later ', 2));
  f.m.flushJournal(1);
  expect((await versions(f)).map((v) => v.kind)).toEqual(['save', 'open']);
  expect((await versions(f))[1].doc.eq(f.opened)).toBe(true);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  f.m.destroy();
});

it('a change nothing recorded makes the doc as it is the baseline', async () => {
  const f = await open(false);
  f.state = f.state.apply(f.state.tr.insertText('unseen ', 2));
  f.run(f.state.tr.insertText('seen ', 2));
  await vi.waitFor(() => expect(log).toEqual(['snapshot']), 900);
  f.run(f.state.tr.insertText('next ', 2));
  await tick(50);
  f.m.flushJournal(1);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  f.m.destroy();
});

it('what a plugin adds to the first edit is journaled on the file as opened too', async () => {
  const f = await open(false);
  // the editor redraws, then reports each transaction: the doc already has both when the first is recorded
  const typed = f.state.tr.delete(1, 30), mid = f.state.apply(typed), added = mid.tr.delete(0, mid.doc.child(0).nodeSize);
  f.state = mid.apply(added);
  for (const tr of [typed, added]) f.m.recordTransaction(1, tr, () => f.state.doc, () => f.info);
  await vi.waitFor(() => expect(log).toEqual(['snapshot', 'journal']), 900);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);
  expect((await versions(f)).map((v) => [v.kind, v.doc.eq(f.opened)])).toEqual([['open', true]]);
  f.m.destroy();
});

it('a big file opened into a blank tab that had a history of its own gets its baseline', async () => {
  const m = new HistoryManager(), info = { name: 'A', path: '/x/a.docx' }, blank = schema.node('doc', null, [schema.node('paragraph')]);
  await m.snapshotNow(1, blank, { name: 'Untitled' }, 'auto');
  let state = EditorState.create({ doc: sample() });
  await m.onOpen(1, state.doc, info, () => state.doc);
  const tr = state.tr.insertText('early ', 2);
  state = state.apply(tr);
  m.recordTransaction(1, tr, () => state.doc, () => info);
  await vi.waitFor(() => expect(log).toEqual(['snapshot', 'snapshot', 'journal']), 900);
  await store.drain();
  const j = await store.loadJournal(docKeyForPath(info.path));
  expect(replayJournal(unpackDocFromHistory(j.baseDoc, j.baseMedia), j.batches).doc.eq(state.doc)).toBe(true);
  m.destroy();
});

it('snapshots of one file arrive in the order they were taken, and before its history moves', async () => {
  const f = await open(), moved: string[] = [];
  f.run(f.state.tr.insertText('changed ', 2));
  const first = f.m.snapshotNow(1, f.state.doc, f.info, 'save');
  f.run(f.state.tr.delete(5, f.state.doc.content.size - 5)); // small now: sent whole
  await Promise.all([first, f.m.snapshotNow(1, f.state.doc, f.info, 'named')]);
  expect((await versions(f)).map((v) => v.kind).slice(0, 2)).toEqual(['named', 'save']);
  f.run(f.state.tr.insertText('later ', 2));
  f.m.flushJournal(1);
  expect((await f.replay()).eq(f.state.doc)).toBe(true);

  const { snapshot, rekey } = bridge.history!;
  bridge.history!.snapshot = (r) => { moved.push(r.kind); return snapshot(r); };
  bridge.history!.rekey = (...a) => { moved.push('rekey'); return rekey(...a); };
  void f.m.snapshotNow(1, sample(), f.info, 'auto');
  f.m.onSave(1, f.state.doc, { name: 'B', path: '/x/b.docx' });
  await vi.waitFor(() => expect(moved).toEqual(['auto', 'rekey', 'save']), 2000);
  bridge.history!.snapshot = snapshot; bridge.history!.rekey = rekey;
  f.m.destroy();
});

it('a send that throws says so and sends nothing', async () => {
  const done = vi.fn(), failed = vi.fn();
  sendPieces((function* (): Pieces { yield new Uint8Array(2_000_000); throw new Error('no'); })(), done, failed);
  finishSending(); finishSending();
  expect(failed).toHaveBeenCalledTimes(1);
  expect(done).not.toHaveBeenCalled();
  expect(parts.size).toBe(0);
});

it('crash copies asked for faster than they can be sent still land, the newest last', async () => {
  const landed: number[] = [], c = copies((p) => { landed.push(take((p as { parts: number }).parts)[0][0]); });
  const copy = function* (n: number): Pieces { for (let i = 0; i < 6; i++) yield new Uint8Array(1024 * 1024).fill(n); };
  for (let n = 1; n <= 12; n++) { c.send(copy(n)); await tick(5); } // each takes longer than the gap between them
  expect(landed.length).toBeGreaterThan(0);
  await vi.waitFor(() => expect(landed.at(-1)).toBe(12), 2000);
  expect(landed).toEqual([...landed].sort((a, b) => a - b));
  // the page going away sends the newest at once; turning recovery off sends nothing more
  landed.length = 0;
  c.send(copy(20)); c.send(copy(21)); c.finish();
  expect(landed).toEqual([21]);
  c.send(copy(30)); c.send(copy(31)); c.cancel();
  await tick(50);
  expect(landed).toEqual([21]);
  expect(parts.size).toBe(0);
});

it('clearing the history clears a version still on its way, an open tab\'s or a closed one\'s', async () => {
  const f = await open(false);
  const saving = f.m.snapshotNow(1, f.opened, f.info, 'save');
  await f.m.clearAll();
  await saving;
  expect(await versions(f)).toEqual([]);
  f.m.destroy();
  const g = await open(false);
  g.m.onClose(1); // sends its baseline
  await g.m.clearAll();
  await tick(100);
  expect(await versions(g)).toEqual([]);
  g.m.destroy();
});

it('history turned off while a version is on its way: it is not a base for what is typed once it is back on', async () => {
  const f = await open(false);
  const saving = f.m.snapshotNow(1, f.opened, f.info, 'save');
  setPref(P.versionHistory, false);
  await saving;
  f.state = f.state.apply(f.state.tr.delete(1, 200)); // not recorded: it's off
  setPref(P.versionHistory, true);
  f.run(f.state.tr.insertText('back on ', 2));
  f.m.flushJournal(1);
  await store.drain();
  expect(await store.loadJournal(docKeyForPath(f.info.path))).toBe(null);
  f.m.destroy();
});

it('Save As right after opening, then quitting before the history moved: what was typed is in the new file\'s history', async () => {
  const f = await open(false), key = docKeyForPath('/tmp/Copy.docx');
  f.run(f.state.tr.insertText('early ', 2));
  Object.assign(window, { requestIdleCallback: () => 1, cancelIdleCallback: () => {} }); // no idle moment comes before the quit
  try {
    f.m.onSave(1, () => f.state.doc, { name: 'Copy.docx', path: '/tmp/Copy.docx' });
    await tick(50); // the file as opened is written
    f.m.flushAllJournals(); finishSending(); // pagehide
    await store.drain();
    const { versions: list } = await store.list(key);
    expect(list.length).toBe(1);
    const x = await store.load(key, list[0].id);
    expect(unpackDocFromHistory(x.doc, x.media).eq(f.state.doc)).toBe(true);
    expect((await versions(f)).map((v) => v.doc.eq(f.opened))).toEqual([true]);
  } finally { f.m.destroy(); Reflect.deleteProperty(window, 'requestIdleCallback'); Reflect.deleteProperty(window, 'cancelIdleCallback'); }
});
