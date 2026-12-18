import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mark, Node as PMNode } from 'prosemirror-model';
import { createState } from '../src/editor/editor';
import { diffDocs, diffInlineText } from '../src/editor/doc-diff';
import type { HistoryBridge, HistoryListResult, HistoryVersionMeta } from '../src/editor/host';
import { resetPrefs } from '../src/editor/prefs';
import { readDoc } from '../src/editor/save-modes';
import { schema, type ParaStyle } from '../src/editor/schema';
import {
  HistoryManager,
  docKeyForPath,
  historyManager,
  packDocForHistory,
  replayJournal,
  setHistoryBackendForTest,
  unpackDocFromHistory,
} from '../src/editor/version-history';
import { VersionHistory, type VersionHistoryProps } from '../src/ui/VersionHistory';

const require = createRequire(import.meta.url);
const { createHistoryStore } = require('../electron/history.cjs');

const M = schema.marks;
type Run = string | [string, Mark[]];
const p = (style: ParaStyle, ...runs: Run[]) =>
  schema.node('paragraph', { style }, runs.map((r) => (typeof r === 'string' ? schema.text(r) : schema.text(r[0], r[1]))));
const doc = (...blocks: PMNode[]) => schema.node('doc', null, blocks);
const tick = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('DH-2: readDoc flowing paragraph join spacing', () => {
  it('only glues a space at the paragraph boundary, not between adjacent differently-marked runs', () => {
    const hl = () => M.highlight.create({ color: 'yellow' });
    const emp = () => M.emphasis.create();
    const ul = () => M.underline.create();
    const cite = () => M.cite.create();

    const d = doc(
      p('tag', 'War risk is high'),
      p('normal', ['Smith 24', [cite()]]),
      p('normal', ['First paragraph', [hl()]]),
      p(
        'normal',
        ['They don', [hl(), emp()]],
        ["'t", [hl()]],
        [' prevent ', [hl()]],
        ['nuclear war', [hl(), ul()]],
        ['.', [hl()]],
      ),
    );
    const out = readDoc(d)!;
    const paras: string[] = [];
    out.forEach((n) => paras.push(n.textContent));
    expect(paras).toEqual([
      'War risk is high',
      'Smith 24',
      "First paragraph They don't prevent nuclear war.",
    ]);
  });

  it('still inserts one space where unread text sits between shown runs in a joined paragraph', () => {
    const hl = () => M.highlight.create({ color: 'yellow' });
    const emp = () => M.emphasis.create();
    const cite = () => M.cite.create();

    const d = doc(
      p('tag', 'Tag'),
      p('normal', ['Doe 25', [cite()]]),
      p('normal', ['Para one', [hl()]]),
      p('normal', ['alpha', [hl(), emp()]], ' unread middle ', ['beta', [hl()]], ['!', [hl(), emp()]]),
    );
    const out = readDoc(d)!;
    expect(out.child(2).textContent).toBe('Para one alpha beta!');
  });
});

describe('DH-6: patience-style fastAnchorMatches for large cards and blockfiles', () => {
  it('produces minimal inline diff on a 250-word card paragraph when a common word is deleted early', () => {
    const words = Array.from({ length: 260 }, (_, i) => (i % 7 === 0 ? 'the' : `token${i}`));
    const oldText = words.join(' ');
    const nextWords = [...words];
    nextWords.splice(7, 1); // delete an early common "the"
    nextWords[200] = 'CHANGED200';
    const newText = nextWords.join(' ');

    const runs = diffInlineText(oldText, newText);
    const sameChars = runs.filter((r) => r.kind === 'same').reduce((s, r) => s + r.text.length, 0);
    const delChars = runs.filter((r) => r.kind === 'del').reduce((s, r) => s + r.text.length, 0);
    const addChars = runs.filter((r) => r.kind === 'add').reduce((s, r) => s + r.text.length, 0);

    expect(sameChars).toBeGreaterThan(oldText.length * 0.95);
    expect(delChars).toBeLessThan(30);
    expect(addChars).toBeLessThan(30);
    expect(runs.map((r) => (r.kind !== 'add' ? r.text : '')).join('')).toBe(oldText);
    expect(runs.map((r) => (r.kind !== 'del' ? r.text : '')).join('')).toBe(newText);
  });

  it('produces minimal block diff on a 450-paragraph blockfile when an early blank paragraph is deleted', () => {
    const mkParas = () =>
      Array.from({ length: 460 }, (_, i) =>
        i % 10 === 0 ? schema.node('paragraph', { style: 'normal' }) : p('normal', `Card paragraph number ${i}`)
      );
    const oldParas = mkParas();
    const newParas = mkParas();
    newParas.splice(10, 1); // remove an early blank paragraph
    newParas[400] = p('normal', 'Edited late card paragraph');

    const res = diffDocs(doc(...oldParas), doc(...newParas));
    expect(res.stats.removedBlocks).toBeLessThanOrEqual(2);
    expect(res.stats.addedBlocks).toBeLessThanOrEqual(2);
    expect(res.stats.modifiedBlocks).toBeLessThanOrEqual(2);
    const sameCount = res.blocks.filter((b) => b.kind === 'same').length;
    expect(sameCount).toBeGreaterThan(450);
  });
});

describe('DH-7: blockSig detects formatting, mark collisions, href, positions, hard_break, and tables', () => {
  const changed = (a: PMNode, b: PMNode) => diffDocs(a, b).stats.totalChanges > 0;

  it('distinguishes underline vs unbold and strike vs sup vs sub', () => {
    const dUl = doc(p('normal', ['word', [M.underline.create()]]));
    const dUnbold = doc(p('normal', ['word', [M.unbold.create()]]));
    expect(changed(dUl, dUnbold)).toBe(true);

    const dStrike = doc(p('normal', ['x', [M.strike.create()]]));
    const dSup = doc(p('normal', ['x', [M.sup.create()]]));
    const dSub = doc(p('normal', ['x', [M.sub.create()]]));
    expect(changed(dStrike, dSup)).toBe(true);
    expect(changed(dSup, dSub)).toBe(true);
    expect(changed(dStrike, dSub)).toBe(true);
  });

  it('detects link href attribute changes', () => {
    const a = doc(p('normal', ['source', [M.link.create({ href: 'https://a.example' })]]));
    const b = doc(p('normal', ['source', [M.link.create({ href: 'https://b.example' })]]));
    expect(changed(a, b)).toBe(true);
  });

  it('detects highlight shifted between equal-length words (unmarked run positions)', () => {
    const hl = M.highlight.create({ color: 'yellow' });
    const a = doc(p('normal', ['cats', [hl]], ' and ', 'dogs'));
    const b = doc(p('normal', 'cats', ' and ', ['dogs', [hl]]));
    expect(changed(a, b)).toBe(true);
  });

  it('detects hard_break insertion and position change', () => {
    const a = doc(schema.node('paragraph', { style: 'normal' }, [schema.text('hello world')]));
    const b = doc(schema.node('paragraph', { style: 'normal' }, [schema.text('hello'), schema.node('hard_break'), schema.text(' world')]));
    expect(changed(a, b)).toBe(true);
  });

  it('detects table structure, border, cell shading, header, and inline mark changes', () => {
    const cell = (text: string, attrs?: Record<string, unknown>, marks: Mark[] = [], header = false) =>
      schema.node(
        header ? 'table_header' : 'table_cell',
        attrs ?? null,
        [schema.node('paragraph', { style: 'normal' }, text ? [schema.text(text, marks)] : [])],
      );
    const row = (...cells: PMNode[]) => schema.node('table_row', null, cells);
    const tbl = (borders: boolean, ...rows: PMNode[]) => schema.node('table', { borders }, rows);

    const base = doc(tbl(true, row(cell('AB'), cell('CD'))));
    // Cell boundary shift (same textContent 'ABCD' and childCount 1)
    const shifted = doc(tbl(true, row(cell('A'), cell('BCD'))));
    // Border toggle
    const noBorders = doc(tbl(false, row(cell('AB'), cell('CD'))));
    // Cell shading
    const shaded = doc(tbl(true, row(cell('AB', { background: '#ffee00' }), cell('CD'))));
    // Header cell instead of data cell
    const headered = doc(tbl(true, row(cell('AB', undefined, [], true), cell('CD'))));
    // Inline mark inside cell
    const marked = doc(tbl(true, row(cell('AB', undefined, [M.highlight.create({ color: 'yellow' })]), cell('CD'))));

    expect(changed(base, shifted)).toBe(true);
    expect(changed(base, noBorders)).toBe(true);
    expect(changed(base, shaded)).toBe(true);
    expect(changed(base, headered)).toBe(true);
    expect(changed(base, marked)).toBe(true);
    expect(changed(base, doc(tbl(true, row(cell('AB'), cell('CD')))))).toBe(false);
  });
});

describe('DH-5 & DH-9: HistoryManager base invalidation, rekey alignment, and close cleanup', () => {
  let tmpDir: string;
  let store: ReturnType<typeof createHistoryStore>;
  let mgr: HistoryManager;

  beforeEach(async () => {
    resetPrefs();
    localStorage.clear();
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'falcon-vh-audit-'));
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

  it('DH-5: deleteVersion invalidates matching baseVersionId so no orphan journal is written', async () => {
    const info = { name: 'Aff', path: '/x/Aff.docx' };
    const docKey = docKeyForPath(info.path);
    const start = doc(p('tag', 'Start'));
    await mgr.onOpen(1, start, info);

    const listed = await mgr.list(1, info);
    expect(listed.versions).toHaveLength(1);
    const baseId = listed.versions[0].id;

    // Delete the active base version while tab 1 is open
    await mgr.deleteVersion(docKey, baseId);

    // Type and flush journal: should NOT append a journal pointing at the deleted baseId
    let state = createState(start);
    const tr = state.tr.insertText(' edited', 6);
    state = state.apply(tr);
    mgr.recordTransaction(1, tr, () => state.doc, () => info);
    mgr.flushJournal(1);
    await tick(60);

    const journal = await store.loadJournal(docKey);
    expect(journal).toBeNull();

    // Taking a new snapshot establishes a fresh valid base and subsequent journaling replays cleanly
    const snap = await mgr.snapshotNow(1, state.doc, info, 'auto');
    expect(snap).not.toBeNull();
    const tr2 = state.tr.insertText(' more', state.doc.content.size - 1);
    state = state.apply(tr2);
    mgr.recordTransaction(1, tr2, () => state.doc, () => info);
    mgr.flushJournal(1);
    await tick(60);

    const recovered = await store.loadJournal(docKey);
    expect(recovered).not.toBeNull();
    const replayed = replayJournal(unpackDocFromHistory(recovered!.baseDoc, recovered!.baseMedia), recovered!.batches);
    expect(replayed.doc.textContent).toBe('Start edited more');
  });

  it('DH-5: clearAll clears timers, pendingSteps, and baseVersionId on all open tabs', async () => {
    const info = { name: 'ClearMe', path: '/x/ClearMe.docx' };
    const docKey = docKeyForPath(info.path);
    const start = doc(p('tag', 'Initial'));
    await mgr.onOpen(1, start, info);

    let state = createState(start);
    const tr = state.tr.insertText(' pending', 8);
    state = state.apply(tr);
    mgr.recordTransaction(1, tr, () => state.doc, () => info);

    await mgr.clearAll();
    // Flushing immediately after clearAll must NOT write orphaned journal steps
    mgr.flushAllJournals();
    await tick(60);

    expect(await store.loadJournal(docKey)).toBeNull();
    expect((await store.list(docKey)).versions).toHaveLength(0);
  });

  it('DH-9: onSave keeps docKey aligned with backend.rekey() and does not flush journal to un-rekeyed key', async () => {
    const rekeyGate = deferred<{ ok: boolean; merged?: number }>();
    const journalCalls: { docKey: string; baseId: string | null }[] = [];
    const origAppend = store.appendJournal.bind(store);
    const origRekey = store.rekey.bind(store);
    const spyBackend: HistoryBridge = {
      ...store,
      appendJournal(docKey, payload) {
        journalCalls.push({ docKey, baseId: payload.baseId });
        return origAppend(docKey, payload);
      },
      async rekey(fromKey, toKey, info) {
        await rekeyGate.promise;
        return origRekey(fromKey, toKey, info);
      },
    };
    setHistoryBackendForTest(spyBackend);

    const start = doc(p('tag', 'Untitled card'));
    const untitledInfo = { name: 'Untitled' };
    await mgr.onOpen(1, start, untitledInfo);
    const oldKey = mgr.getDocKey(1, untitledInfo);
    const savedInfo = { name: 'Saved.docx', path: '/x/Saved.docx' };
    const newKey = docKeyForPath(savedInfo.path);

    let state = createState(start);
    mgr.onSave(1, () => state.doc, savedInfo);

    // Before rekey completes: getDocKey / list still see oldKey, and journaling does NOT flush to newKey
    expect(mgr.getDocKey(1, savedInfo)).toBe(oldKey);
    const tr = state.tr.insertText(' mid-rekey', state.doc.content.size - 1);
    state = state.apply(tr);
    mgr.recordTransaction(1, tr, () => state.doc, () => savedInfo);
    mgr.flushJournal(1);
    expect(journalCalls.some((c) => c.docKey === newKey)).toBe(false);

    // Let rekey finish and idle callback complete
    rekeyGate.resolve({ ok: true, merged: 1 });
    await tick(80);

    expect(mgr.getDocKey(1, savedInfo)).toBe(newKey);
    const listed = await store.list(newKey);
    expect(listed.versions.length).toBeGreaterThanOrEqual(1);
  });

  it('DH-9: onClose cancels pending onSave idle work and snapshotNow never re-inserts a closed tab', async () => {
    const snapshotSpy = vi.spyOn(store, 'snapshot');
    const info = { name: 'Closing.docx', path: '/x/Closing.docx' };
    const d = doc(p('tag', 'Closing'));
    await mgr.onOpen(42, d, info);
    snapshotSpy.mockClear();

    // Schedule idle save snapshot, then immediately close the tab
    mgr.onSave(42, () => d, info);
    mgr.onClose(42);
    await tick(80);

    expect(snapshotSpy).not.toHaveBeenCalled();

    // Calling snapshotNow directly on the closed docId must be a no-op and not leak into this.docs
    const res = await mgr.snapshotNow(42, d, info, 'save');
    expect(res).toBeNull();
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect((mgr as unknown as { docs: Map<number, unknown> }).docs.has(42)).toBe(false);
  });
});

describe('DH-10: pdf-view.css rotated page textLayer rules', () => {
  it('defines standard pdfjs-dist [data-main-rotation] transforms for 90, 180, and 270 degrees', async () => {
    const cssPath = path.resolve(process.cwd(), 'src/ui/pdf-view.css');
    const css = await fs.readFile(cssPath, 'utf8');
    expect(css).toMatch(/\.textLayer\[data-main-rotation="90"\]\s*\{[^}]*transform:\s*rotate\(90deg\)\s+translateY\(-100%\)/);
    expect(css).toMatch(/\.textLayer\[data-main-rotation="180"\]\s*\{[^}]*transform:\s*rotate\(180deg\)\s+translate\(-100%,\s*-100%\)/);
    expect(css).toMatch(/\.textLayer\[data-main-rotation="270"\]\s*\{[^}]*transform:\s*rotate\(270deg\)\s+translateX\(-100%\)/);
  });
});

describe('DH-3, DH-4, DH-13: VersionHistory UI regressions', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetPrefs();
    localStorage.clear();
    Element.prototype.scrollIntoView = () => {};
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
    setHistoryBackendForTest(null);
    historyManager.destroy();
    resetPrefs();
  });

  function makeFakeBackend(
    byDoc: Record<string, { versions: HistoryVersionMeta[]; docs: Record<string, PMNode> }>,
    hooks?: {
      onList?: (docKey: string) => Promise<void> | void;
      onRename?: (docKey: string, versionId: string, name: string) => Promise<void> | void;
    },
  ): HistoryBridge {
    return {
      appendJournal: () => {},
      clearJournal: () => {},
      async snapshot() { throw new Error('unused'); },
      async list(docKey): Promise<HistoryListResult> {
        await hooks?.onList?.(docKey);
        const rec = byDoc[docKey];
        return {
          docKey,
          name: docKey,
          updatedAt: Date.now(),
          versions: rec ? rec.versions.map((v) => ({ ...v })) : [],
          journal: null,
          totalBytes: 0,
        };
      },
      async load(docKey, versionId) {
        const rec = byDoc[docKey];
        const ver = rec?.versions.find((v) => v.id === versionId);
        const node = rec?.docs[versionId];
        if (!ver || !node) return null;
        const packed = packDocForHistory(node);
        return { version: { ...ver }, doc: packed.doc, media: packed.media };
      },
      async loadJournal() { return null; },
      async rename(docKey, versionId, name) {
        await hooks?.onRename?.(docKey, versionId, name);
        const v = byDoc[docKey]?.versions.find((x) => x.id === versionId);
        if (!v) return null;
        v.name = name.trim() || undefined;
        if (v.name) v.kind = 'named';
        return { ...v };
      },
      async deleteVersion(docKey, versionId) {
        const rec = byDoc[docKey];
        if (!rec) return { ok: false };
        rec.versions = rec.versions.filter((v) => v.id !== versionId);
        return { ok: true, remaining: rec.versions.length };
      },
      async deleteDoc() { return { ok: true }; },
      async rekey() { return { ok: true, merged: 0 }; },
      async stats() { return { docCount: 0, versionCount: 0, totalBytes: 0 }; },
      async clearAll() { return { ok: true }; },
    };
  }

  const meta = (id: string, ts: number, name?: string): HistoryVersionMeta => ({
    id, ts, kind: name ? 'named' : 'auto', name, hash: id, words: 3, paras: 1, deltaWords: 0, summary: '', size: 100,
  });

  const settle = async (ms = 25) => {
    await act(async () => { await tick(ms); });
    await act(async () => { await tick(ms); });
  };

  const renderVH = async (props: Partial<VersionHistoryProps> & Pick<VersionHistoryProps, 'docId' | 'docName' | 'docPath' | 'getCurrentDoc'>) => {
    const full: VersionHistoryProps = {
      open: true,
      onClose: () => {},
      dirty: false,
      onRestore: () => {},
      onCopyToTab: () => {},
      flash: () => {},
      ...props,
    };
    await act(async () => {
      root.render(createElement(VersionHistory, full));
    });
    await settle();
  };

  it('DH-3: preview stays populated (not blank white) after renaming or deleting a version with no diff baseline', async () => {
    const pathA = '/x/DH3.docx';
    const keyA = docKeyForPath(pathA);
    const dOld = doc(p('tag', 'Oldest version content'));
    const dNew = doc(p('tag', 'Newer version content'));
    setHistoryBackendForTest(makeFakeBackend({
      [keyA]: {
        versions: [meta('v2', 2000, 'Second'), meta('v1', 1000, 'First')],
        docs: { v2: dNew, v1: dOld },
      },
    }));

    await renderVH({ docId: 101, docName: 'DH3.docx', docPath: pathA, getCurrentDoc: () => dNew });

    // Select the oldest version (v1) which has no older baseline -> diff is null
    const rows = () => [...host.querySelectorAll<HTMLElement>('.vh-row')];
    const firstRow = rows().find((r) => r.textContent?.includes('First'))!;
    await act(async () => { firstRow.click(); });
    await settle();
    expect(host.querySelector('.vh-doc')?.textContent).toContain('Oldest version content');

    // Delete the other version (v2) -> triggers refreshList -> loadingDoc toggles true -> false with same cached v1
    const secondRow = rows().find((r) => r.textContent?.includes('Second'))!;
    const delBtn = secondRow.querySelector<HTMLButtonElement>('button[aria-label="Delete version"]')!;
    await act(async () => { delBtn.click(); });
    await settle();

    // Preview must STILL render v1's content (not blank white!)
    expect(host.querySelector('.vh-doc')?.textContent).toContain('Oldest version content');
  });

  it('DH-4: switching tabs clears stale listData, guards racing refreshList, and isolates docCacheRef', async () => {
    const pathA = '/x/TabA.docx';
    const pathB = '/x/TabB.docx';
    const keyA = docKeyForPath(pathA);
    const keyB = docKeyForPath(pathB);
    const docA = doc(p('tag', 'Alpha Tab A content'));
    const docB = doc(p('tag', 'Beta Tab B content'));
    const listAGate = deferred<void>();
    const listBGate = deferred<void>();
    let aCalls = 0;

    setHistoryBackendForTest(makeFakeBackend(
      {
        // Both tabs share versionId 'v_shared' to verify cache key isolation
        [keyA]: { versions: [meta('v_shared', 1000, 'A-Snap')], docs: { v_shared: docA } },
        [keyB]: { versions: [meta('v_shared', 2000, 'B-Snap')], docs: { v_shared: docB } },
      },
      {
        onList: async (k) => {
          if (k === keyA && ++aCalls > 1) await listAGate.promise;
          if (k === keyB) await listBGate.promise;
        },
      },
    ));

    // Open on Tab A
    await renderVH({ docId: 201, docName: 'TabA.docx', docPath: pathA, getCurrentDoc: () => docA });
    expect(host.querySelector('.vh-list')?.textContent).toContain('A-Snap');

    // Switch to Tab B while B's list() is still pending
    await renderVH({ docId: 202, docName: 'TabB.docx', docPath: pathB, getCurrentDoc: () => docB });
    // Tab A's history must NOT be visible or diffed against Tab B!
    expect(host.querySelector('.vh-list')?.textContent).not.toContain('A-Snap');
    expect(host.querySelector('.vh-doc')?.textContent ?? '').not.toContain('Alpha Tab A content');

    // Resolve Tab B's list and select 'v_shared'
    listBGate.resolve();
    await settle();
    expect(host.querySelector('.vh-list')?.textContent).toContain('B-Snap');
    const bRow = [...host.querySelectorAll<HTMLElement>('.vh-row')].find((r) => r.textContent?.includes('B-Snap'))!;
    await act(async () => { bRow.click(); });
    await settle();

    // Must load Tab B's 'v_shared', not Tab A's cached 'v_shared'
    expect(host.querySelector('.vh-doc')?.textContent).toContain('Beta Tab B content');
    expect(host.querySelector('.vh-doc')?.textContent).not.toContain('Alpha Tab A content');

    // Race test: switch back to Tab A (slow), then immediately to Tab B (fast); late Tab A resolution must be ignored
    await renderVH({ docId: 201, docName: 'TabA.docx', docPath: pathA, getCurrentDoc: () => docA });
    await renderVH({ docId: 202, docName: 'TabB.docx', docPath: pathB, getCurrentDoc: () => docB });
    listAGate.resolve();
    await settle();
    expect(host.querySelector('.vh-list')?.textContent).toContain('B-Snap');
    expect(host.querySelector('.vh-list')?.textContent).not.toContain('A-Snap');
  });

  it('DH-13: clicking another version rename button keeps the new input open, and Enter+blur does not double-fire', async () => {
    const pathA = '/x/DH13.docx';
    const keyA = docKeyForPath(pathA);
    const d1 = doc(p('tag', 'Doc one'));
    const renameGate = deferred<void>();
    const renameCalls: { versionId: string; name: string }[] = [];

    setHistoryBackendForTest(makeFakeBackend(
      {
        [keyA]: {
          versions: [meta('vB', 2000, 'Ver B'), meta('vA', 1000, 'Ver A')],
          docs: { vB: d1, vA: d1 },
        },
      },
      {
        onRename: async (_k, versionId, name) => {
          renameCalls.push({ versionId, name });
          if (versionId === 'vA' && renameCalls.length === 1) await renameGate.promise;
        },
      },
    ));

    await renderVH({ docId: 301, docName: 'DH13.docx', docPath: pathA, getCurrentDoc: () => d1 });

    // Start renaming vA
    const rowOf = (txt: string) => [...host.querySelectorAll<HTMLElement>('.vh-row')].find((r) => r.textContent?.includes(txt))!;
    await act(async () => {
      rowOf('Ver A').querySelector<HTMLButtonElement>('button[aria-label="Name this version"]')!.click();
    });
    const inputA = host.querySelector<HTMLInputElement>('.vh-rename-in')!;
    expect(inputA).not.toBeNull();

    // Blur vA (starts async rename commit) and click vB's rename button before vA resolves
    await act(async () => {
      inputA.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
      rowOf('Ver B').querySelector<HTMLButtonElement>('button[aria-label="Name this version"]')!.click();
    });

    // Resolve vA's rename commit: vB's rename input MUST stay open!
    renameGate.resolve();
    await settle();
    const inputB = host.querySelector<HTMLInputElement>('.vh-rename-in')!;
    expect(inputB).not.toBeNull();
    expect(inputB.value).toBe('Ver B');

    // Submit vB via form submit (Enter) and immediately fire blur: must only call renameVersion ONCE for vB
    const beforeCount = renameCalls.filter((c) => c.versionId === 'vB').length;
    await act(async () => {
      inputB.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      inputB.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    });
    await settle();
    expect(renameCalls.filter((c) => c.versionId === 'vB').length - beforeCount).toBe(1);
  });
});
