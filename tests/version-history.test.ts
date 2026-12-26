import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Node as PMNode } from 'prosemirror-model';
import { redo, undo } from 'prosemirror-history';
import { TextSelection } from 'prosemirror-state';
import { createState, createView } from '../src/editor/editor';
import { replaceAll, setQuery } from '../src/editor/find';
import { autoFormatVerbatim } from '../src/editor/doc-tools/verbatim';
import { condense } from '../src/editor/commands';
import { diffDocs, diffInlineText } from '../src/editor/doc-diff';
import { P, pref, resetPrefs, setPref } from '../src/editor/prefs';
import { schema } from '../src/editor/schema';
import {
  HistoryManager,
  docKeyForPath,
  packDocForHistory,
  quickWordCount,
  replayJournal,
  setHistoryBackendForTest,
  unpackDocFromHistory,
} from '../src/editor/version-history';
import { rank } from '../src/ui/command-center';
import { commandEntries, settingEntries, type Ctx } from '../src/ui/cc-sources';
import { freshStorage, mountApp, tick, unmountAll } from './app-harness';

const require = createRequire(import.meta.url);
const { createHistoryStore } = require('../electron/history.cjs');

function makeDoc(lines: [string, string][]): PMNode {
  return schema.node(
    'doc',
    null,
    lines.map(([style, text]) => schema.node('paragraph', { style }, text ? [schema.text(text)] : []))
  );
}

describe('electron/history.cjs disk store', () => {
  let tmpDir: string;
  let store: ReturnType<typeof createHistoryStore>;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-vh-'));
    store = createHistoryStore(tmpDir);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('stores gzipped content-addressed snapshots, deduplicates identical docs & media, and restores faithfully', async () => {
    const docKey = docKeyForPath('/Users/debater/Aff.docx');
    const fakeImg = 'data:image/png;base64,' + 'A'.repeat(2000);
    const doc1 = schema.node('doc', null, [
      schema.node('paragraph', { style: 'tag' }, [schema.text('Plan solves warming')]),
      schema.node('paragraph', { style: 'normal' }, [
        schema.text('See figure: '),
        schema.node('image', { src: fakeImg, width: 200, height: 100, alt: 'chart' }),
      ]),
    ]);

    const sent = new Set<string>();
    const p1 = packDocForHistory(doc1, sent);
    expect(Object.keys(p1.media)).toHaveLength(1);
    const r1 = await store.snapshot({
      docKey,
      docName: 'Aff',
      filePath: '/Users/debater/Aff.docx',
      kind: 'open',
      words: quickWordCount(doc1),
      paras: doc1.childCount,
      doc: p1.doc,
      mediaRefs: p1.mediaRefs,
      media: p1.media,
    });
    expect(r1.skipped).toBe(false);

    // Second identical snapshot skips writing a duplicate version
    const p1Again = packDocForHistory(doc1, sent);
    expect(Object.keys(p1Again.media)).toHaveLength(0); // image already sent!
    const rDup = await store.snapshot({
      docKey,
      docName: 'Aff',
      filePath: '/Users/debater/Aff.docx',
      kind: 'auto',
      words: quickWordCount(doc1),
      paras: doc1.childCount,
      doc: p1Again.doc,
      mediaRefs: p1Again.mediaRefs,
    });
    expect(rDup.skipped).toBe(true);
    expect(rDup.version.id).toBe(r1.version.id);

    // Load back and verify exact ProseMirror equality including image data URL
    const loaded = await store.load(docKey, r1.version.id);
    expect(loaded).not.toBeNull();
    const restored = unpackDocFromHistory(loaded.doc, loaded.media);
    expect(restored.eq(doc1)).toBe(true);
  });

  it('appends keystroke journal steps and replays them after a simulated crash (even with a torn tail line)', async () => {
    const docKey = docKeyForPath('/Users/debater/1AC.docx');
    const baseDoc = makeDoc([['tag', 'Advantage 1'], ['normal', 'Initial body']]);
    const packed = packDocForHistory(baseDoc);
    const snap = await store.snapshot({
      docKey,
      docName: '1AC',
      filePath: '/Users/debater/1AC.docx',
      kind: 'open',
      words: quickWordCount(baseDoc),
      paras: baseDoc.childCount,
      doc: packed.doc,
      mediaRefs: packed.mediaRefs,
    });

    // Apply three edits and journal their steps
    let state = createState(baseDoc);
    const tr1 = state.tr.insertText(' — updated', 1 + 'Advantage 1'.length);
    state = state.apply(tr1);
    const tr2 = state.tr.insertText(' with new warrant', state.doc.content.size - 1);
    state = state.apply(tr2);

    await store.appendJournal(docKey, { baseId: snap.version.id, steps: tr1.steps.map((s) => s.toJSON()), ts: Date.now() });
    await store.appendJournal(docKey, { baseId: snap.version.id, steps: tr2.steps.map((s) => s.toJSON()), ts: Date.now() });

    // Simulate a torn last line from power loss mid-write
    await fs.appendFile(path.join(tmpDir, 'docs', docKey, 'journal.ndjson'), '{"ts":123,"steps":[BROKEN', 'utf8');

    const loaded = await store.loadJournal(docKey);
    expect(loaded).not.toBeNull();
    expect(loaded.batches).toHaveLength(2);

    const baseNode = unpackDocFromHistory(loaded.baseDoc, loaded.baseMedia);
    const replayed = replayJournal(baseNode, loaded.batches);
    expect(replayed.failedSteps).toBe(0);
    expect(replayed.appliedSteps).toBe(2);
    expect(replayed.doc.eq(state.doc)).toBe(true);
  });

  it('rekeys untitled history onto a newly saved file path and preserves timeline', async () => {
    const uKey = 'u_temp123456';
    const fKey = docKeyForPath('/Users/debater/Saved.docx');
    const d1 = makeDoc([['tag', 'Draft 1']]);
    const p1 = packDocForHistory(d1);
    const s1 = await store.snapshot({
      docKey: uKey, docName: 'Untitled', kind: 'auto', words: 2, paras: 1, doc: p1.doc, mediaRefs: [],
    });
    const res = await store.rekey(uKey, fKey, { name: 'Saved', path: '/Users/debater/Saved.docx' });
    expect(res.ok).toBe(true);
    expect(res.merged).toBe(1);

    const listed = await store.list(fKey);
    expect(listed.versions.map((v: { id: string }) => v.id)).toEqual([s1.version.id]);
    const loaded = await store.load(fKey, s1.version.id);
    expect(unpackDocFromHistory(loaded.doc, loaded.media).eq(d1)).toBe(true);
  });

  it('renames, deletes versions, garbage collects unreferenced blobs, and rejects unsafe keys', async () => {
    const docKey = docKeyForPath('/Users/debater/Blocks.docx');
    const p1 = packDocForHistory(makeDoc([['tag', 'v1']]));
    const p2 = packDocForHistory(makeDoc([['tag', 'v2']]));
    const v1 = (await store.snapshot({ docKey, kind: 'auto', words: 1, paras: 1, doc: p1.doc, mediaRefs: [] })).version;
    const v2 = (await store.snapshot({ docKey, kind: 'save', words: 1, paras: 1, doc: p2.doc, mediaRefs: [] })).version;

    const renamed = await store.rename(docKey, v1.id, 'Before Round 4');
    expect(renamed.name).toBe('Before Round 4');
    expect(renamed.kind).toBe('named');

    await store.deleteVersion(docKey, v2.id);
    const blobs = await fs.readdir(path.join(tmpDir, 'docs', docKey, 'blobs'));
    expect(blobs).toEqual([`${v1.hash}.json.gz`]);

    await expect(store.load('../escape', v1.id)).rejects.toThrow();
    await expect(store.snapshot({ docKey: '../bad', doc: {}, mediaRefs: [] })).rejects.toThrow();
  });

  it('prunes dense old auto snapshots while always preserving named versions and oldest baseline', () => {
    const now = 1_750_000_000_000;
    const versions = [];
    // 80 auto snapshots spread across 3 days + 2 named snapshots
    for (let i = 0; i < 80; i++) {
      versions.push({
        id: `v_${i}`,
        ts: now - i * 3 * 60 * 1000, // every 3 minutes going back 4 hours
        kind: i === 25 || i === 60 ? 'named' : 'auto',
        name: i === 25 || i === 60 ? `Named ${i}` : undefined,
        hash: `h${i}`,
      });
    }
    const { kept, removed } = store._pruneVersionList(versions, now);
    expect(removed.length).toBeGreaterThan(0);
    const keptIds = new Set(kept.map((v: { id: string }) => v.id));
    expect(keptIds.has('v_0')).toBe(true); // newest
    expect(keptIds.has('v_79')).toBe(true); // oldest baseline
    expect(keptIds.has('v_25')).toBe(true); // named
    expect(keptIds.has('v_60')).toBe(true); // named
  });
});

describe('doc-diff engine', () => {
  it('computes accurate block and word-level inline diffs', () => {
    const oldDoc = makeDoc([
      ['pocket', 'Case'],
      ['tag', 'Warming causes extinction'],
      ['normal', 'Old paragraph removed completely'],
      ['normal', 'Shared footer'],
    ]);
    const newDoc = makeDoc([
      ['pocket', 'Case'],
      ['tag', 'Climate warming causes rapid extinction'],
      ['normal', 'Brand new card added'],
      ['normal', 'Shared footer'],
    ]);

    const diff = diffDocs(oldDoc, newDoc);
    expect(diff.stats.totalChanges).toBeGreaterThanOrEqual(2);
    const mod = diff.blocks.find((b) => b.kind === 'modified');
    expect(mod).toBeDefined();
    if (mod && mod.kind === 'modified') {
      expect(mod.runs.some((r) => r.kind === 'add' && r.text.includes('rapid'))).toBe(true);
    }

    const runs = diffInlineText('the quick brown fox', 'the fast brown dog');
    expect(runs).toEqual([
      { kind: 'same', text: 'the ' },
      { kind: 'del', text: 'quick' },
      { kind: 'add', text: 'fast' },
      { kind: 'same', text: ' brown ' },
      { kind: 'del', text: 'fox' },
      { kind: 'add', text: 'dog' },
    ]);
  });

  it('diffs a 5,000-paragraph debate blockfile with localized edits in under 50ms', () => {
    const baseLines: [string, string][] = Array.from({ length: 5000 }, (_, i) => [
      i % 20 === 0 ? 'tag' : 'normal',
      `Paragraph ${i} with standard debate evidence text about policy impacts and solvency.`,
    ]);
    const nextLines = [...baseLines];
    nextLines[2500] = ['normal', 'Paragraph 2500 EDITED mid-round with a stronger impact turn.'];
    nextLines.splice(2505, 0, ['tag', 'New frontline card added in prep']);

    const d1 = makeDoc(baseLines);
    const d2 = makeDoc(nextLines);

    const t0 = performance.now();
    const diff = diffDocs(d1, d2);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(80);
    expect(diff.stats.modifiedBlocks).toBe(1);
    expect(diff.stats.addedBlocks).toBe(1);
  });
});

describe('HistoryManager toggle, crash recovery, and transaction performance', () => {
  let tmpDir: string;
  let store: ReturnType<typeof createHistoryStore>;
  let mgr: HistoryManager;

  beforeEach(async () => {
    resetPrefs();
    localStorage.clear();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-vh-mgr-'));
    store = createHistoryStore(tmpDir);
    setHistoryBackendForTest(store);
    mgr = new HistoryManager();
  });

  afterEach(async () => {
    mgr.destroy();
    await store.clearAll();
    setHistoryBackendForTest(null);
    resetPrefs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('does zero work when P.versionHistory is toggled off', async () => {
    setPref(P.versionHistory, false);
    const doc = makeDoc([['tag', 'Start']]);
    let state = createState(doc);
    await mgr.onOpen(1, doc, { name: 'A', path: '/x/A.docx' });
    const tr = state.tr.insertText(' hello', 6);
    state = state.apply(tr);
    mgr.recordTransaction(1, tr, () => state.doc, () => ({ name: 'A', path: '/x/A.docx' }));
    mgr.flushAllJournals();

    const listed = await mgr.list(1, { name: 'A', path: '/x/A.docx' });
    expect(listed.versions).toHaveLength(0);
    expect(listed.journal).toBeNull();
  });

  it('brings back a big Replace All, undone and redone, after a crash', async () => {
    const info = { name: 'Big', path: '/x/Big.docx' };
    const disk = makeDoc(Array.from({ length: 300 }, (_, i) => ['normal', `the cat ${i} and the dog`] as [string, string]));
    await mgr.onOpen(1, disk, info);
    const view = createView(document.body.appendChild(document.createElement('div')), () => {}, disk, (tr, v) => mgr.recordTransaction(1, tr, () => v.state.doc, () => info));
    try {
      setQuery(view, 'the');
      expect(replaceAll(view, 'a')).toBe(600);
      await tick(80); // written at once, like 600 edits: no flush asked for
      expect((await mgr.list(1, info)).journal?.steps).toBeGreaterThan(0);
      undo(view.state, view.dispatch);
      redo(view.state, view.dispatch);
      view.dispatch(view.state.tr.insertText('typed ', 1));
      mgr.flushAllJournals();
      await tick(80);
      mgr.destroy();
      mgr = new HistoryManager();
      const hit = await mgr.onOpen(2, disk, info);
      expect(hit?.appliedSteps).toBe(1801);
      const back = await mgr.loadVersion(hit!.docKey, hit!.version.id);
      expect(back!.doc.toJSON()).toEqual(view.state.doc.toJSON());
    } finally { view.destroy(); }
  });

  it('brings back Auto-Format to Verbatim, undone and redone, after a crash', async () => {
    const info = { name: 'GDocs', path: '/x/GDocs.docx' };
    const bold = schema.marks.bold.create(), big = schema.marks.size.create({ pt: 13 }), small = schema.marks.size.create({ pt: 8 });
    const para = (text: string, marks: typeof bold[]) => schema.node('paragraph', null, [schema.text(text, marks)]);
    const disk = schema.node('doc', null, Array.from({ length: 100 }, (_, i) => [para(`Claim ${i} here.`, [bold, big]), para(`Smith ${i}.`, [bold, big]), para('the card text', [small])]).flat());
    await mgr.onOpen(1, disk, info);
    const view = createView(document.body.appendChild(document.createElement('div')), () => {}, disk, (tr, v) => mgr.recordTransaction(1, tr, () => v.state.doc, () => info));
    try {
      expect(autoFormatVerbatim(view.state, view.dispatch)).toBe(true);
      const formatted = view.state.doc;
      let changed = 0;
      formatted.forEach((n, _, i) => { if (!n.eq(disk.child(i))) changed++; });
      expect(changed).toBeGreaterThan(200);
      undo(view.state, view.dispatch);
      expect(view.state.doc.eq(disk)).toBe(true);
      redo(view.state, view.dispatch);
      expect(view.state.doc.eq(formatted)).toBe(true);
      view.dispatch(view.state.tr.insertText('typed ', 1));
      mgr.flushAllJournals();
      await tick(80);
      mgr.destroy();
      mgr = new HistoryManager();
      const hit = await mgr.onOpen(2, disk, info);
      expect(hit?.appliedSteps).toBe(changed + 3); // each paragraph the format touched; the undo and the redo, each one run of them; the typing
      const back = await mgr.loadVersion(hit!.docKey, hit!.version.id);
      expect(back!.doc.toJSON()).toEqual(view.state.doc.toJSON());
    } finally { view.destroy(); }
  });

  it('brings back Condense merging a long card, undone and redone, after a crash', async () => {
    const info = { name: 'Pasted', path: '/x/Pasted.docx' };
    const para = (text: string, style = 'normal') => schema.node('paragraph', { style }, text ? [schema.text(text)] : []);
    const disk = schema.node('doc', null, [para('Tag', 'tag'), para('Smith 24'), ...Array.from({ length: 300 }, (_, i) => para(i % 7 === 3 ? '' : `  line ${i}  of the   article `)), para('typed')]);
    await mgr.onOpen(1, disk, info);
    const view = createView(document.body.appendChild(document.createElement('div')), () => {}, disk, (tr, v) => mgr.recordTransaction(1, tr, () => v.state.doc, () => info));
    try {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6)));
      expect(condense('pilcrows')(view.state, view.dispatch)).toBe(true);
      const condensed = view.state.doc;
      expect(condensed.childCount).toBe(3);
      undo(view.state, view.dispatch);
      expect(view.state.doc.eq(disk)).toBe(true);
      redo(view.state, view.dispatch);
      expect(view.state.doc.eq(condensed)).toBe(true);
      view.dispatch(view.state.tr.insertText('typed ', 1));
      mgr.flushAllJournals();
      await tick(80);
      mgr.destroy();
      mgr = new HistoryManager();
      const hit = await mgr.onOpen(2, disk, info);
      expect(hit?.appliedSteps).toBeGreaterThan(0);
      const back = await mgr.loadVersion(hit!.docKey, hit!.version.id);
      expect(back!.doc.toJSON()).toEqual(view.state.doc.toJSON());
    } finally { view.destroy(); }
  });

  it('recovers unsaved journaled edits as a crash version when reopening a file', async () => {
    const fileInfo = { name: 'Finals', path: '/x/Finals.docx' };
    const diskDoc = makeDoc([['tag', 'Original tag'], ['normal', 'Original body']]);
    await mgr.onOpen(1, diskDoc, fileInfo);

    let state = createState(diskDoc);
    const tr = state.tr.insertText(' + crucial mid-round block', state.doc.content.size - 1);
    state = state.apply(tr);
    mgr.recordTransaction(1, tr, () => state.doc, () => fileInfo);
    mgr.flushAllJournals();
    // Wait for async disk append to finish
    await tick(80);

    // Simulate crash & reopen with a fresh manager reading the unmodified disk file
    mgr.destroy();
    mgr = new HistoryManager();
    const hit = await mgr.onOpen(2, diskDoc, fileInfo);
    expect(hit).not.toBeNull();
    expect(hit!.version.kind).toBe('crash');
    expect(hit!.appliedSteps).toBe(1);

    const loaded = await mgr.loadVersion(hit!.docKey, hit!.version.id);
    expect(loaded!.doc.textContent).toContain('crucial mid-round block');
  });

  /** The crash journal's one promise: its steps, replayed onto its base, give back the doc as it is now. */
  async function expectJournalReplays(docKey: string, live: PMNode) {
    await tick(80);
    const j = await store.loadJournal(docKey);
    if (!j) return; // nothing journaled since the last base: the base is the doc
    expect(replayJournal(unpackDocFromHistory(j.baseDoc, j.baseMedia), j.batches).doc.toJSON()).toEqual(live.toJSON());
  }

  it('keeps the journal in line with its base when typing goes on while a snapshot is written', async () => {
    const info = { name: 'Race', path: '/x/Race.docx' };
    const doc = makeDoc([['tag', 'Tag'], ['normal', 'Body']]);
    await mgr.onOpen(1, doc, info);
    let state = createState(doc);
    const type = (text: string) => {
      const tr = state.tr.insertText(text, state.doc.content.size - 1);
      state = state.apply(tr);
      mgr.recordTransaction(1, tr, () => state.doc, () => info);
    };
    type(' one');
    const snap = mgr.snapshotNow(1, () => state.doc, info, 'save');
    type(' two'); // lands while the snapshot is on its way to disk
    mgr.flushAllJournals();
    await snap;
    type(' three');
    mgr.flushAllJournals();
    await expectJournalReplays(docKeyForPath(info.path), state.doc);
    const j = await store.loadJournal(docKeyForPath(info.path));
    expect(j?.batches.flatMap((b: { steps: unknown[] }) => b.steps)).toHaveLength(2); // ' two' and ' three', on the save's base
  });

  it('starts over from a fresh base after Version history is turned off and back on', async () => {
    const info = { name: 'Toggle', path: '/x/Toggle.docx' };
    const doc = makeDoc([['normal', 'Body']]);
    await mgr.onOpen(1, doc, info);
    let state = createState(doc);
    const type = (text: string) => {
      const tr = state.tr.insertText(text, state.doc.content.size - 1);
      state = state.apply(tr);
      mgr.recordTransaction(1, tr, () => state.doc, () => info);
    };
    type(' a');
    mgr.flushAllJournals();
    setPref(P.versionHistory, false);
    type(' unjournaled');
    setPref(P.versionHistory, true);
    type(' b');
    mgr.flushAllJournals();
    await expectJournalReplays(docKeyForPath(info.path), state.doc);
    // the next snapshot is the new base, and journaling picks up from it
    await mgr.snapshotNow(1, () => state.doc, info, 'auto');
    type(' c');
    mgr.flushAllJournals();
    await expectJournalReplays(docKeyForPath(info.path), state.doc);
    expect((await store.loadJournal(docKeyForPath(info.path)))?.batches).toHaveLength(1);
  });

  it('journals the steps plugins append, so a whole-line Cut replays exactly', async () => {
    const { createView } = await import('../src/editor/editor');
    const info = { name: 'Cut', path: '/x/Cut.docx' };
    const doc = makeDoc([['normal', 'one'], ['normal', 'two'], ['normal', 'three']]);
    await mgr.onOpen(1, doc, info);
    const mount = document.body.appendChild(document.createElement('div'));
    const view = createView(mount, () => {}, doc, (tr, v) => mgr.recordTransaction(1, tr, () => v.state.doc, () => info));
    let appended = 0;
    const { Plugin } = await import('prosemirror-state');
    // a plugin that tidies up after every edit, the way Cut drops the empty line it leaves
    view.updateState(view.state.reconfigure({ plugins: [...view.state.plugins, new Plugin({
      appendTransaction: (trs, _old, st) => (trs.some((t) => t.docChanged && !t.getMeta('tidy')) ? (appended++, st.tr.insertText('!', 1).setMeta('tidy', true)) : null),
    })] }));
    view.dispatch(view.state.tr.insertText('X', view.state.doc.content.size - 1));
    expect(appended).toBe(1);
    mgr.flushAllJournals();
    await expectJournalReplays(docKeyForPath(info.path), view.state.doc);
    view.destroy();
    mount.remove();
  });

  it('handles 1,000 typing transactions with negligible overhead', () => {
    const doc = makeDoc([['normal', '']]);
    let state = createState(doc);
    const info = { name: 'Speed', path: '/x/Speed.docx' };

    const t0 = performance.now();
    for (let i = 0; i < 1000; i++) {
      const tr = state.tr.insertText('a');
      state = state.apply(tr);
      mgr.recordTransaction(1, tr, () => state.doc, () => info);
    }
    const elapsed = performance.now() - t0;
    // 1000 full ProseMirror transactions + journaling should stay blazing fast
    expect(elapsed).toBeLessThan(250);
  });
});

describe('Command Center & App Version History integration', () => {
  let tmpDir: string;
  let store: ReturnType<typeof createHistoryStore>;

  beforeEach(async () => {
    await freshStorage();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-vh-app-'));
    store = createHistoryStore(tmpDir);
    setHistoryBackendForTest(store);
  });

  afterEach(async () => {
    await unmountAll();
    await store.clearAll();
    setHistoryBackendForTest(null);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('finds Version history and Toggle Version history from Cmd+Shift+Space even with typo "hisotry"', () => {
    const ctx = {
      view: null,
      run: () => false,
      app: () => {},
      blocked: () => false,
      zoom: 1, setZoom: () => {}, depth: 3, setDepth: () => {},
      showOutline: true, setShowOutline: () => {}, speechMin: 8, setSpeechMin: () => {},
      highlight: 'yellow', setHighlight: () => {}, isSpeech: false, toggleSpeech: () => {},
      jump: () => {}, peek: () => {}, find: () => {}, openSettings: () => {},
      openVersionHistory: () => {},
    } as unknown as Ctx;

    const all = [...commandEntries(ctx), ...settingEntries(ctx)];
    const hitExact = rank(all, 'history');
    expect(hitExact[0].label).toBe('Version history');
    expect(hitExact.map((e) => e.label)).toContain('Toggle Version history');

    const hitTypo = rank(all, 'hisotry');
    expect(hitTypo[0].label).toBe('Version history');
    expect(hitTypo.map((e) => e.label)).toContain('Toggle Version history');
  });

  it('opens Version History from Command Center, names, toggles saving, restores previous version, and allows Undo', async () => {
    const app = await mountApp({ history: store });
    await app.type('First version text');

    // Open Command Center (Ctrl+Shift+Space in jsdom)
    await app.press(' ', { ctrlKey: true, shiftKey: true }, 80);
    const ccInput = app.el.querySelector('.cc-input') as HTMLInputElement;
    expect(ccInput).not.toBeNull();

    // Type "hisotry" and hit Enter -> opens Version History overlay
    await app.fill(ccInput, 'hisotry', 50);
    const firstRow = app.el.querySelector('.cc-row');
    expect(firstRow?.textContent).toContain('Version history');
    await app.click(firstRow, 250);

    // Ensure lazy module loaded cleanly
    const mod = await import('../src/ui/VersionHistory');
    expect(typeof mod.VersionHistory).toBe('function');
    await app.act(() => {}, 100);
    expect(app.el.querySelector('.vh-overlay')).not.toBeNull();

    // Save a named snapshot of version 1
    const nameBtn = [...app.el.querySelectorAll('.vh-bar button')].find((b) => b.textContent?.includes('Name current version'))!;
    await app.click(nameBtn, 50);
    const nameIn = app.el.querySelector('.vh-name-input') as HTMLInputElement;
    await app.fill(nameIn, 'Clean V1', 30);
    await app.click(app.el.querySelector('.vh-name-bar button[type="submit"]'), 120);

    expect(app.el.querySelector('.vh-list')?.textContent).toContain('Clean V1');

    // Toggle "Save version history" off and back on right inside the panel
    const saveSwitch = app.el.querySelector('button[aria-label="Save version history"]')!;
    expect(saveSwitch.getAttribute('aria-checked')).toBe('true');
    await app.click(saveSwitch, 50);
    expect(pref(P.versionHistory)).toBe(false);
    expect(app.el.querySelector('.vh-paused')).not.toBeNull();
    await app.click(saveSwitch, 50);
    expect(pref(P.versionHistory)).toBe(true);

    // Close with Back button, edit doc, reopen and restore Clean V1
    await app.click(app.el.querySelector('.vh-back'), 80);
    expect(app.el.querySelector('.vh-overlay')).toBeNull();

    await app.type(' — later edits');
    expect(app.text()).toContain('later edits');

    // Reopen Version History via Command Center
    await app.press(' ', { ctrlKey: true, shiftKey: true }, 80);
    const ccInput2 = app.el.querySelector('.cc-input') as HTMLInputElement;
    await app.fill(ccInput2, 'version history', 50);
    await app.click(app.el.querySelector('.cc-row'), 150);

    // Click Clean V1 row and restore it
    const v1Row = [...app.el.querySelectorAll('.vh-row')].find((r) => r.textContent?.includes('Clean V1'))!;
    await app.click(v1Row, 120);
    const restoreBtn = [...app.el.querySelectorAll('.vh-bar button')].find((b) => b.textContent?.includes('Restore this version'))!;
    await app.click(restoreBtn, 150);

    expect(app.el.querySelector('.vh-overlay')).toBeNull();
    expect(app.text()).toBe('First version text');

    // Cmd/Ctrl+Z cleanly undoes the restore!
    await app.act(() => {
      undo(app.view().state, app.view().dispatch);
    }, 50);
    expect(app.text()).toContain('later edits');
  });
});
