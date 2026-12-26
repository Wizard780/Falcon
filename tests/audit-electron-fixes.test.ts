import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { freshStorage, mountApp, unmountAll } from './app-harness';
import { docToDocx } from '../src/docx/export';
import { schema } from '../src/editor/schema';
import { docKeyForPath, packDocForHistory, quickWordCount } from '../src/editor/version-history';
import { make } from './helpers';

const u8 = (s: string) => new Uint8Array(Buffer.from(s, 'utf8'));

const req = createRequire(import.meta.url);
const { createHistoryStore } = req('../electron/history.cjs');
const { createCardIndex, parseDocx, _createWorkerPool } = req('../electron/cards.cjs');
const { parseDocxFile } = req('../electron/cards-parse.cjs');
const speechdrop = req('../electron/speechdrop.cjs');

type Handler = (e: unknown, ...args: unknown[]) => unknown;
type MenuItem = { label?: string; submenu?: MenuItem[]; click?: (item: MenuItem, win?: unknown) => void };

function loadMainHarness(userData: string, opts: { ready?: boolean; headless?: boolean } = {}) {
  const mainPath = req.resolve('../electron/main.cjs');
  delete req.cache[mainPath];

  const prevHeadless = process.env.FALCON_HEADLESS;
  if (opts.headless === false) delete process.env.FALCON_HEADLESS;
  else process.env.FALCON_HEADLESS = '1';

  const ipcHandles = new Map<string, Handler>();
  const ipcListeners = new Map<string, Handler[]>();
  const appEvents = new EventEmitter();
  let ready = opts.ready ?? false;
  let resolveReady: () => void = () => {};
  const readyPromise = new Promise<void>((r) => { resolveReady = r; });
  let quitCalls = 0;
  let menuTemplate: MenuItem[] | null = null;
  let nextWinId = 1;

  class MockWebContents extends EventEmitter {
    destroyed = false;
    sent: { channel: string; args: unknown[] }[] = [];
    send(channel: string, ...args: unknown[]) { this.sent.push({ channel, args }); }
    isDestroyed() { return this.destroyed; }
    setWindowOpenHandler() {}
    getURL() { return 'file:///index.html'; }
    session = { listWordsInSpellCheckerDictionary: async () => [], addWordToSpellCheckerDictionary: () => {}, removeWordFromSpellCheckerDictionary: () => {} };
  }

  const createdWins: MockBrowserWindow[] = [];
  class MockBrowserWindow extends EventEmitter {
    id = nextWinId++;
    webContents = new MockWebContents();
    destroyed = false;
    shown = 0;
    shownInactive = 0;
    focused = 0;
    minimized = false;
    isFocusedFlag = false;
    constructor(_opts?: unknown) {
      super();
      createdWins.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return this.minimized; }
    isFocused() { return this.isFocusedFlag; }
    restore() { this.minimized = false; }
    show() { this.shown++; }
    showInactive() { this.shownInactive++; }
    focus() { this.focused++; this.isFocusedFlag = true; }
    setBackgroundColor() {}
    setIgnoreMouseEvents() {}
    setMenu() {}
    loadURL() {}
    loadFile() {}
    getBounds() { return { x: 0, y: 0, width: 1400, height: 900 }; }
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.emit('closed');
    }
    static fromWebContents(wc: unknown) {
      return createdWins.find((w) => w.webContents === wc) ?? null;
    }
    static getAllWindows() { return createdWins.filter((w) => !w.destroyed); }
    static getFocusedWindow() { return createdWins.find((w) => !w.destroyed && w.isFocusedFlag) ?? null; }
  }

  let saveDialogPath: string | null = null;
  const app = {
    isPackaged: false,
    setPath: () => {},
    getPath: (name: string) => (name === 'userData' ? userData : os.tmpdir()),
    getVersion: () => '0.0.0-test',
    requestSingleInstanceLock: () => true,
    quit: () => { quitCalls++; },
    on: (ev: string, fn: (...a: unknown[]) => void) => appEvents.on(ev, fn),
    isReady: () => ready,
    whenReady: () => (ready ? Promise.resolve() : readyPromise),
    commandLine: { appendSwitch: () => {} },
    dock: { bounce: () => {}, hide: () => {} },
  };
  const electron = {
    app,
    BrowserWindow: MockBrowserWindow,
    Menu: {
      buildFromTemplate: (t: MenuItem[]) => ({ template: t }),
      setApplicationMenu: (m: { template: MenuItem[] } | null) => { menuTemplate = m ? m.template : null; },
    },
    clipboard: { readText: () => '', clear: () => {} },
    dialog: {
      showSaveDialog: async () => (saveDialogPath ? { canceled: false, filePath: saveDialogPath } : { canceled: true, filePath: '' }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    },
    nativeTheme: { themeSource: 'dark' },
    net: { fetch: async () => { throw new Error('unused'); } },
    safeStorage: { isEncryptionAvailable: () => false },
    shell: { openExternal: () => {}, showItemInFolder: () => {}, openPath: async () => '' },
    utilityProcess: { fork: () => { throw new Error('unused'); } },
    ipcMain: {
      on: (name: string, f: Handler) => {
        const list = ipcListeners.get(name) ?? [];
        list.push(f);
        ipcListeners.set(name, list);
      },
      handle: (name: string, f: Handler) => { ipcHandles.set(name, f); },
    },
  };

  const M = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
  const origLoad = M._load;
  M._load = (r, ...rest) => (r === 'electron' ? electron : origLoad(r, ...rest));
  try {
    req(mainPath);
  } finally {
    M._load = origLoad;
    if (prevHeadless === undefined) delete process.env.FALCON_HEADLESS;
    else process.env.FALCON_HEADLESS = prevHeadless;
  }

  return {
    ipcHandles,
    emitIpc: (channel: string, sender: unknown, ...args: unknown[]) => {
      for (const fn of ipcListeners.get(channel) ?? []) fn({ sender }, ...args);
    },
    invoke: (channel: string, sender: unknown, ...args: unknown[]) =>
      ipcHandles.get(channel)!({ sender }, ...args) as Promise<unknown>,
    appEvents,
    createdWins,
    getMenu: () => menuTemplate,
    getQuitCalls: () => quitCalls,
    setSaveDialogPath: (p: string | null) => { saveDialogPath = p; },
    markReady: async () => {
      ready = true;
      resolveReady();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

const tempDirs: string[] = [];
function makeTmpDir(prefix: string) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  await unmountAll();
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    await fsp.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe('EC-1: corrupt recent-paths.json recovery & atomic write', () => {
  it('recovers from truncated JSON and writes recent-paths.json atomically', async () => {
    const userData = makeTmpDir('falcon-ec1-');
    const recentPath = path.join(userData, 'recent-paths.json');
    fs.writeFileSync(recentPath, '{"truncated": [', 'utf8');
    const docPath = path.join(userData, 'Case.docx');
    fs.writeFileSync(docPath, 'docx-bytes');

    const h = loadMainHarness(userData);
    const dropped = await h.invoke('falcon:open-dropped', null, [docPath]);
    expect(dropped).toEqual([path.resolve(docPath)]);

    const opened = (await h.invoke('falcon:open-path', null, docPath)) as { name: string; path: string };
    expect(opened.path).toBe(path.resolve(docPath));
    expect(JSON.parse(fs.readFileSync(recentPath, 'utf8'))).toEqual([path.resolve(docPath)]);
    expect(fs.existsSync(`${recentPath}.tmp`)).toBe(false);
  });

  it('recovers from non-array JSON in recent-paths.json', async () => {
    const userData = makeTmpDir('falcon-ec1-obj-');
    fs.writeFileSync(path.join(userData, 'recent-paths.json'), '{"not":"an-array"}', 'utf8');
    const docPath = path.join(userData, 'Aff.docx');
    fs.writeFileSync(docPath, 'docx-bytes');

    const h = loadMainHarness(userData);
    await h.invoke('falcon:open-dropped', null, [docPath]);
    const opened = (await h.invoke('falcon:open-path', null, docPath)) as { path: string };
    expect(opened.path).toBe(path.resolve(docPath));
  });
});

describe('EC-2: MAX_RECENT = 100 and rememberPath on in-place save', () => {
  it('keeps 100 recent files and promotes a file on in-place save', async () => {
    const userData = makeTmpDir('falcon-ec2-');
    const files: string[] = [];
    for (let i = 0; i < 100; i++) {
      const p = path.join(userData, `File-${i}.docx`);
      fs.writeFileSync(p, `v-${i}`);
      files.push(p);
    }

    const h = loadMainHarness(userData);
    await h.invoke('falcon:open-dropped', null, files);

    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'recent-paths.json'), 'utf8')) as string[];
    expect(saved).toHaveLength(100);
    expect(saved[saved.length - 1]).toBe(path.resolve(files[0]));

    // Opening file #1 (at slot #100) still succeeds
    const opened = (await h.invoke('falcon:open-path', null, files[0])) as { path: string };
    expect(opened.path).toBe(path.resolve(files[0]));

    // In-place save on file #5 promotes it to the front of recent-paths.json
    await h.invoke('falcon:save-file', null, { path: files[5], data: u8('updated-5') });
    const afterSave = JSON.parse(fs.readFileSync(path.join(userData, 'recent-paths.json'), 'utf8')) as string[];
    expect(afterSave[0]).toBe(path.resolve(files[5]));
  });
});

describe('EC-3: drain recovery + history queues on will-quit & recover orphan journal.ndjson', () => {
  it('loadJournal recovers journal.ndjson on disk even when meta.journal was not flushed', async () => {
    const dir = makeTmpDir('falcon-ec3-hist-');
    const store = createHistoryStore(dir);
    const docKey = docKeyForPath('/Users/debater/Finals.docx');
    const doc = make([['tag', 'Warming'], ['normal', 'Base text']]).doc;
    const packed = packDocForHistory(doc);
    const snap = await store.snapshot({
      docKey, docName: 'Finals', filePath: '/Users/debater/Finals.docx', kind: 'open',
      words: quickWordCount(doc), paras: doc.childCount, doc: packed.doc, mediaRefs: [],
    });

    // Simulate crash right after fs.appendFile(journal.ndjson) and before writeMeta()
    const jPath = path.join(dir, 'docs', docKey, 'journal.ndjson');
    const ts = Date.now();
    await fsp.writeFile(jPath, `${JSON.stringify({ ts, baseId: snap.version.id, steps: [{ stepType: 'replace', from: 1, to: 1 }] })}\n`, 'utf8');

    const loaded = await store.loadJournal(docKey);
    expect(loaded).not.toBeNull();
    expect(loaded.baseId).toBe(snap.version.id);
    expect(loaded.batches).toHaveLength(1);
    expect(loaded.dirty).toBe(true);
    expect(loaded.updatedAt).toBe(ts);
  });

  it('prevents premature quit while recovery/history writes are pending and quits once drained', async () => {
    const userData = makeTmpDir('falcon-ec3-quit-');
    const h = loadMainHarness(userData);
    const docKey = docKeyForPath('/Users/debater/QuitTest.docx');

    // Trigger fire-and-forget writes right before quit
    h.emitIpc('falcon:recovery-write', null, u8('{"tabs":["saved-on-quit"]}'));
    h.emitIpc('falcon:history-journal', null, docKey, {
      baseId: 'v_1_abc123',
      steps: [{ stepType: 'replace', from: 1, to: 1 }],
      ts: Date.now(),
    });

    let prevented = 0;
    h.appEvents.emit('will-quit', { preventDefault: () => { prevented++; } });
    expect(prevented).toBe(1);

    // Wait for drain to finish and trigger app.quit()
    for (let i = 0; i < 50 && h.getQuitCalls() === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(h.getQuitCalls()).toBe(1);
    expect(fs.readFileSync(path.join(userData, 'recovery.json'), 'utf8')).toBe('{"tabs":["saved-on-quit"]}');
    expect(fs.existsSync(path.join(userData, 'version-history', 'docs', docKey, 'journal.ndjson'))).toBe(true);

    // Subsequent will-quit must NOT preventDefault again
    let preventedAgain = 0;
    h.appEvents.emit('will-quit', { preventDefault: () => { preventedAgain++; } });
    expect(preventedAgain).toBe(0);
  });
});

describe('EC-4: flushOpens does not call focusWin when pendingOpens is empty', () => {
  it('leaves window unfocused on open-paths-ready when no files are pending, focuses when files arrive', async () => {
    const userData = makeTmpDir('falcon-ec4-');
    const h = loadMainHarness(userData, { headless: false });
    await h.markReady();
    expect(h.createdWins).toHaveLength(1);
    const win = h.createdWins[0];

    h.emitIpc('falcon:open-paths-ready', win.webContents);
    expect(win.shown).toBe(0);
    expect(win.focused).toBe(0);
    expect(win.webContents.sent.filter((m) => m.channel === 'falcon:open-paths')).toHaveLength(0);

    // Now an OS open-file event arrives -> focuses window and delivers path
    const docPath = path.join(userData, 'Dropped.docx');
    fs.writeFileSync(docPath, 'bytes');
    h.appEvents.emit('open-file', { preventDefault: () => {} }, docPath);
    await new Promise((r) => setTimeout(r, 30));

    expect(win.shown).toBe(1);
    expect(win.focused).toBe(1);
    const openMsgs = win.webContents.sent.filter((m) => m.channel === 'falcon:open-paths');
    expect(openMsgs).toHaveLength(1);
    expect(openMsgs[0].args[0]).toEqual([path.resolve(docPath)]);
  });
});

describe('EC-5: macOS menu items create a window and deliver the command when all windows are closed', () => {
  it('opens a new window and sends falcon:menu once ready for New/Open/Settings, ignores Save', async () => {
    const origPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      const userData = makeTmpDir('falcon-ec5-');
      const h = loadMainHarness(userData, { headless: false });
      await h.markReady();
      expect(h.createdWins).toHaveLength(1);
      // Close the only window (macOS keeps app alive with 0 windows)
      h.createdWins[0].close();

      const menu = h.getMenu()!;
      expect(menu).not.toBeNull();
      const fileMenu = menu.find((m) => m.label === 'File')!.submenu!;
      const appMenu = menu.find((m) => !m.label && m.submenu)!.submenu!;

      // Save with 0 windows should NOT create a window
      fileMenu.find((m) => m.label === 'Save')!.click!({}, undefined);
      expect(h.createdWins).toHaveLength(1);

      // File > New with 0 windows creates a window and sends 'new' once bridge-ready fires
      fileMenu.find((m) => m.label === 'New')!.click!({}, undefined);
      expect(h.createdWins).toHaveLength(2);
      const w2 = h.createdWins[1];
      expect(w2.webContents.sent.filter((m) => m.channel === 'falcon:menu')).toHaveLength(0);

      h.emitIpc('falcon:bridge-ready', w2.webContents);
      await Promise.resolve();
      await Promise.resolve();
      expect(w2.webContents.sent.filter((m) => m.channel === 'falcon:menu').map((m) => m.args[0])).toEqual(['new']);

      // Close again and test Settings…
      w2.close();
      appMenu.find((m) => m.label === 'Settings…')!.click!({}, undefined);
      expect(h.createdWins).toHaveLength(3);
      const w3 = h.createdWins[2];
      h.emitIpc('falcon:bridge-ready', w3.webContents);
      await Promise.resolve();
      await Promise.resolve();
      expect(w3.webContents.sent.filter((m) => m.channel === 'falcon:menu').map((m) => m.args[0])).toEqual(['settings']);
    } finally {
      Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    }
  });
});

describe('EC-9: history media GC and serialized clearAll()', () => {
  it('garbage-collects unreferenced media/ blobs while keeping media still referenced by another doc', async () => {
    const dir = makeTmpDir('falcon-ec9-media-');
    const store = createHistoryStore(dir);
    const img1 = 'data:image/png;base64,' + 'A'.repeat(500);
    const img2 = 'data:image/png;base64,' + 'B'.repeat(500);
    const docWithImg1 = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [schema.node('image', { src: img1, width: 100, height: 100 })]),
    ]);
    const docWithImg2 = schema.node('doc', null, [
      schema.node('paragraph', { style: 'normal' }, [schema.node('image', { src: img2, width: 100, height: 100 })]),
    ]);
    const plainDoc = make([['normal', 'No images anymore']]).doc;

    const keyA = docKeyForPath('/Users/debater/A.docx');
    const keyB = docKeyForPath('/Users/debater/B.docx');
    const pA1 = packDocForHistory(docWithImg1);
    const pA2 = packDocForHistory(plainDoc);
    const pB1 = packDocForHistory(docWithImg2);

    const vA1 = (await store.snapshot({ docKey: keyA, kind: 'open', words: 1, paras: 1, doc: pA1.doc, mediaRefs: pA1.mediaRefs, media: pA1.media })).version;
    await store.snapshot({ docKey: keyA, kind: 'save', words: 3, paras: 1, doc: pA2.doc, mediaRefs: pA2.mediaRefs });
    await store.snapshot({ docKey: keyB, kind: 'open', words: 1, paras: 1, doc: pB1.doc, mediaRefs: pB1.mediaRefs, media: pB1.media });

    const mediaDir = path.join(dir, 'media');
    expect((await fsp.readdir(mediaDir)).sort()).toHaveLength(2);

    // Deleting vA1 leaves img1 unreferenced -> img1 is GC'd, img2 (used by keyB) stays
    await store.deleteVersion(keyA, vA1.id);
    const remaining = await fsp.readdir(mediaDir);
    expect(remaining).toEqual([`${pB1.mediaRefs[0]}.bin`]);

    // Deleting keyB leaves img2 unreferenced -> img2 is GC'd too
    await store.deleteDoc(keyB);
    expect(await fsp.readdir(mediaDir)).toEqual([]);
  });

  it('serializes clearAll() with concurrent writes and resets ensuredBase cleanly', async () => {
    const dir = makeTmpDir('falcon-ec9-clear-');
    const store = createHistoryStore(dir);
    const key = docKeyForPath('/Users/debater/Race.docx');
    const p1 = packDocForHistory(make([['tag', 'Before clear']]).doc);
    const p2 = packDocForHistory(make([['tag', 'After clear']]).doc);

    // Interleave snapshot, clearAll, and a post-clear snapshot without awaiting between them
    const r1 = store.snapshot({ docKey: key, kind: 'auto', words: 2, paras: 1, doc: p1.doc, mediaRefs: [] });
    const cleared = store.clearAll();
    const r2 = store.snapshot({ docKey: key, kind: 'save', words: 2, paras: 1, doc: p2.doc, mediaRefs: [] });

    const [s1, c, s2] = await Promise.all([r1, cleared, r2]);
    expect(s1.skipped).toBe(false);
    expect(c).toEqual({ ok: true });
    expect(s2.skipped).toBe(false);

    const listed = await store.list(key);
    expect(listed.versions.map((v: { id: string }) => v.id)).toEqual([s2.version.id]);
    const loaded = await store.load(key, s2.version.id);
    expect(loaded).not.toBeNull();
  });
});

describe('ED-1: card search worker crash isolation and backoff', () => {
  it('isolates a single poison file crashing a worker and still parses every other file in the batch', async () => {
    const dir = makeTmpDir('falcon-ed1-');
    const workerScript = path.join(dir, 'mock-worker.cjs');
    fs.writeFileSync(
      workerScript,
      `const { parentPort } = require('node:worker_threads');
       parentPort.on('message', (batch) => {
         if (batch.some(([, p]) => p.includes('poison'))) process.exit(134);
         parentPort.postMessage(batch.map(([id, p]) => [id, [[p, 'Cite 25', '']], false]));
       });`,
      'utf8'
    );

    const pool = _createWorkerPool(2, workerScript);
    expect(pool).not.toBeNull();
    const items = Array.from({ length: 10 }, (_, i) => [i, i === 3 ? 'poison.docx' : `good-${i}.docx`, 100]);
    const results = new Map<number, { cards: unknown[]; bad: boolean }>();
    try {
      await pool.run(items, (batchRes: [number, unknown[], boolean][]) => {
        for (const [id, cards, bad] of batchRes) results.set(id, { cards, bad });
      });
    } finally {
      await pool.close();
    }

    expect(results.size).toBe(10);
    expect(results.get(3)).toEqual({ cards: [], bad: true });
    for (let i = 0; i < 10; i++) {
      if (i === 3) continue;
      expect(results.get(i)?.bad).toBe(false);
      expect(results.get(i)?.cards).toHaveLength(1);
    }
  });

  it('backs off after a failed scan instead of looping crashes on every search()', async () => {
    const dir = makeTmpDir('falcon-ed1-loop-');
    let calls = 0;
    const idx = createCardIndex(path.join(dir, 'card-index.bin'), async () => {
      calls++;
      throw new Error('disk unavailable');
    });

    await idx.search('warming');
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);

    // Second search shortly after should NOT immediately re-trigger the failing scan
    await idx.search('warming');
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);
  });
});

describe('ED-4: Undertag paragraphs are skipped when finding a card cite', () => {
  it('indexes the real author/year cite after Undertag paragraphs in both parseDocx and parseDocxFile', async () => {
    const doc = make([
      ['pocket', '1AC'],
      ['hat', 'Advantage'],
      ['block', 'Climate'],
      ['tag', 'Warming causes extinction'],
      ['undertag', 'This is an analytical undertag explaining the internal link.'],
      ['undertag', 'Second undertag line.'],
      ['normal', ''],
      ['normal', 'Chen 25 [Wei Chen, Nature, 2025]'],
      ['normal', 'Full body text of the card.'],
    ]).doc;
    const buf = Buffer.from(await docToDocx(doc));

    expect(parseDocx(buf)).toEqual([
      ['Warming causes extinction', 'Chen 25 [Wei Chen, Nature, 2025]', '1AC\u0001Advantage\u0001Climate'],
    ]);

    const dir = makeTmpDir('falcon-ed4-');
    const filePath = path.join(dir, 'undertag.docx');
    fs.writeFileSync(filePath, buf);
    expect(await parseDocxFile(filePath)).toEqual([
      ['Warming causes extinction', 'Chen 25 [Wei Chen, Nature, 2025]', '1AC\u0001Advantage\u0001Climate'],
    ]);
  });
});

describe('ED-7: SpeechDrop safeName handles dotted room titles and Windows reserved names', () => {
  it('preserves dotted room names and escapes Windows reserved stems before the first dot', () => {
    expect(speechdrop.safeName("St. Mark's Invitational Finals", false)).toBe("St. Mark's Invitational Finals");
    expect(speechdrop.safeName('Rd. 3 vs. Lakeside')).toBe('Rd. 3 vs. Lakeside');
    expect(speechdrop.safeName('CON.tar.gz')).toBe('_CON.tar.gz');
    expect(speechdrop.safeName('NUL.Round 1', false)).toBe('_NUL.Round 1');
    const long = `${'A'.repeat(140)}.docx`;
    expect(speechdrop.safeName(long).endsWith('.docx')).toBe(true);
    expect(speechdrop.safeName(long).length).toBeLessThanOrEqual(120);
  });
});

describe('ED-10: CardSearch does not show "No cards match" for <2-char queries', () => {
  it('hides the empty-match message for 1-character queries and shows it for >=2-character misses', async () => {
    await freshStorage();
    const status = { files: 1, cards: 5, scanning: false, done: 1, total: 1 };
    const app = await mountApp({
      indexFolders: async () => [{ path: '/Users/me/Debate', count: 1, missing: false }],
      searchCards: async (q: string) => ({ hits: q.replace(/\s+/g, '').length < 2 ? [] : [], status }),
    });

    await app.press('K', { ctrlKey: true, shiftKey: true, keyCode: 75 });
    const box = () => document.querySelector('.pk[aria-label="Search cards"]')!;
    const input = box().querySelector('input')!;

    await app.fill(input, 'a');
    await app.act(() => {}, 100);
    expect(box().querySelector('.pk-none')).toBeNull();

    await app.fill(input, 'a ');
    await app.act(() => {}, 100);
    expect(box().querySelector('.pk-none')).toBeNull();

    await app.fill(input, 'zz');
    await app.act(() => {}, 100);
    expect(box().querySelector('.pk-none')?.textContent).toBe('No cards match “zz”.');
  });
});

describe('SpeechDrop on slow wifi: no second download, Download all three at a time', () => {
  type SdMock = { url: string; log: string[]; rooms: Map<string, { name: string; files: ({ name: string; ctime: number; bytes: Buffer } | null)[] }>; seed: (c: string, n: string, f: { name: string; bytes?: string; ctime?: number }[]) => void; close: () => Promise<void> };
  const zip = (s: string) => `PK\x03\x04${s}`; // starts as a .docx does
  const ENV = ['FALCON_SD_BASE', 'FALCON_SD_MEDIA', 'FALCON_SD_DOWNLOADS', 'FALCON_SD_WS'] as const;
  async function sdHarness() {
    // @ts-expect-error plain .mjs test helper
    const { startMock } = await import('./speechdrop-mock.mjs');
    const mock: SdMock = await startMock();
    const prev = ENV.map((k) => process.env[k]);
    const downloads = makeTmpDir('falcon-sd-dl-');
    Object.assign(process.env, { FALCON_SD_BASE: mock.url, FALCON_SD_MEDIA: `${mock.url}/media/uploads/`, FALCON_SD_DOWNLOADS: downloads, FALCON_SD_WS: 'off' });
    const restore = () => ENV.forEach((k, i) => { if (prev[i] === undefined) delete process.env[k]; else process.env[k] = prev[i]; });
    let h: ReturnType<typeof loadMainHarness>;
    try { h = loadMainHarness(makeTmpDir('falcon-sd-ud-')); } catch (err) { restore(); await mock.close(); throw err; }
    const wc = Object.assign(new EventEmitter(), { send: () => {}, isDestroyed: () => false });
    const join = async (room: string) => {
      const r = (await h.invoke('falcon:sd-room', wc, room)) as { ok: boolean; value: { files: unknown[] } };
      h.emitIpc('falcon:sd-unwatch', wc, room);
      h.emitIpc('falcon:sd-watch', wc, room, r.value.files); // what the page does when it joins
    };
    const open = (room: string, index: number, name: string) => h.invoke('falcon:sd-open', wc, room, index, name) as Promise<{ ok: boolean; value: { path: string }; error?: string }>;
    const done = async () => { for (const k of mock.rooms.keys()) h.emitIpc('falcon:sd-unwatch', wc, k); restore(); await mock.close(); };
    return { h, wc, mock, downloads, join, open, done };
  }

  it('opening a file again checks the room\'s list and uses the copy already saved, with no download; an edited, replaced or gone one does not', async () => {
    const { h, wc, mock, downloads, join, open, done } = await sdHarness();
    try {
      mock.seed('ro1234', 'Round 1', [{ name: 'Aff 1AC.docx', bytes: zip('aff') }, { name: 'Neg 1NC.docx', bytes: zip('neg') }]);
      await join('ro1234');
      const first = await open('ro1234', 0, 'Aff 1AC.docx');
      expect(first.ok).toBe(true);
      const p = first.value.path;
      expect(p).toBe(path.join(downloads, 'ro1234', 'Aff 1AC.docx'));
      let n = mock.log.length;
      expect((await open('ro1234', 0, 'Aff 1AC.docx')).value.path).toBe(p);
      expect(mock.log.slice(n)).toEqual(['GET /ro1234/index']); // the list, as on main; no download
      // Download always fetches it
      n = mock.log.length;
      expect(await h.invoke('falcon:sd-download', wc, 'ro1234', 0, 'Aff 1AC.docx')).toEqual({ ok: true, value: p });
      expect(mock.log.slice(n)).toEqual(['GET /ro1234/index', 'GET /media/uploads/ro1234/0/Aff%201AC.docx']);

      // a different name for that slot is a different file: the room is asked, as before
      expect((await open('ro1234', 0, 'Other.docx')).error).toBe('gone');

      // edited and saved in Falcon: download again, never over the edit
      fs.writeFileSync(p, 'aff with my edits');
      n = mock.log.length;
      const again = await open('ro1234', 0, 'Aff 1AC.docx');
      expect(mock.log.slice(n)).toEqual(['GET /ro1234/index', 'GET /media/uploads/ro1234/0/Aff%201AC.docx']);
      expect(again.value.path).toBe(path.join(downloads, 'ro1234', 'Aff 1AC (2).docx'));
      expect(fs.readFileSync(p, 'utf8')).toBe('aff with my edits');
      expect(fs.readFileSync(again.value.path, 'utf8')).toBe(zip('aff'));

      // the slot now lists a different upload time (replaced on the server): download again
      await open('ro1234', 1, 'Neg 1NC.docx');
      mock.rooms.get('ro1234')!.files[1] = { name: 'Neg 1NC.docx', ctime: Date.now() + 5000, bytes: Buffer.from(zip('neg v2')) };
      await join('ro1234');
      n = mock.log.length;
      const replaced = await open('ro1234', 1, 'Neg 1NC.docx');
      expect(mock.log.length - n).toBe(2);
      expect(fs.readFileSync(replaced.value.path, 'utf8')).toBe(zip('neg v2'));

      // the slot is gone from the list: asked again, and gone
      mock.rooms.get('ro1234')!.files[1] = null;
      await join('ro1234');
      expect((await open('ro1234', 1, 'Neg 1NC.docx')).error).toBe('gone');

      // a deleted copy downloads again
      fs.rmSync(again.value.path);
      fs.rmSync(p);
      n = mock.log.length;
      expect(fs.readFileSync((await open('ro1234', 0, 'Aff 1AC.docx')).value.path, 'utf8')).toBe(zip('aff'));
      expect(mock.log.length - n).toBe(2);

      // the room left (no watcher): the list is asked for anyway, so the saved copy still opens without a download
      h.emitIpc('falcon:sd-unwatch', wc, 'ro1234');
      n = mock.log.length;
      await open('ro1234', 0, 'Aff 1AC.docx');
      expect(mock.log.slice(n)).toEqual(['GET /ro1234/index']);
    } finally { await done(); }
  });

  it('a file the uploader deleted is gone at once, as on main, even while the room list held is older', async () => {
    const { mock, join, open, done } = await sdHarness();
    try {
      mock.seed('dg1234', 'Round 2', [{ name: 'Neg 1NC.docx', bytes: zip('neg') }]);
      await join('dg1234');
      expect((await open('dg1234', 0, 'Neg 1NC.docx')).ok).toBe(true);
      mock.rooms.get('dg1234')!.files[0] = null; // deleted by its uploader; the watcher hasn't heard yet
      expect((await open('dg1234', 0, 'Neg 1NC.docx')).error).toBe('gone');
      // a list that fails fails the open, as on main (the saved copy is not a fallback)
      mock.seed('dg5678', 'Round 3', [{ name: 'Aff.docx', bytes: zip('aff') }]);
      await join('dg5678');
      expect((await open('dg5678', 0, 'Aff.docx')).ok).toBe(true);
      mock.rooms.delete('dg5678');
      expect((await open('dg5678', 0, 'Aff.docx')).error).toBe('no_room');
    } finally { await done(); }
  });

  it('a different file put in place of the saved copy, with the same size and modified time, is not opened as the room\'s file', async () => {
    const { mock, downloads, join, open, done } = await sdHarness();
    try {
      mock.seed('sw1234', 'Round 4', [{ name: 'Case.docx', bytes: zip('room copy') }]);
      await join('sw1234');
      const p = path.join(downloads, 'sw1234', 'Case.docx');
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, zip('room copy')); // already there from earlier, with a whole-second time
      fs.utimesSync(p, 1760000000, 1760000000);
      expect((await open('sw1234', 0, 'Case.docx')).value.path).toBe(p);
      fs.writeFileSync(p, zip('other one')); // same length, same time
      fs.utimesSync(p, 1760000000, 1760000000);
      const again = await open('sw1234', 0, 'Case.docx');
      expect(fs.readFileSync(again.value.path, 'utf8')).toBe(zip('room copy')); // as on main: downloaded again, beside the other file
      expect(again.value.path).toBe(path.join(path.dirname(p), 'Case (2).docx'));
      expect(fs.readFileSync(p, 'utf8')).toBe(zip('other one'));
    } finally { await done(); }
  });

  it('reopening gives the same file main would: the first identical copy by name, or a fresh one in the first free name', async () => {
    const { mock, downloads, join, open, done } = await sdHarness();
    try {
      mock.seed('nm1234', 'Round 5', [{ name: 'Case.docx', bytes: zip('room copy') }]);
      await join('nm1234');
      const dir = path.join(downloads, 'nm1234');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'Case.docx'), 'a different case'); // in the way, so the room's file lands in "Case (2)"
      expect((await open('nm1234', 0, 'Case.docx')).value.path).toBe(path.join(dir, 'Case (2).docx'));
      fs.rmSync(path.join(dir, 'Case.docx')); // the other one goes
      const n = mock.log.length;
      const again = await open('nm1234', 0, 'Case.docx');
      expect(again.value.path).toBe(path.join(dir, 'Case.docx')); // what main gives: the first free name, with the room's bytes
      expect(fs.readFileSync(again.value.path, 'utf8')).toBe(zip('room copy'));
      expect(mock.log.slice(n)).toEqual(['GET /nm1234/index']); // still no download
    } finally { await done(); }
  });

  it.each([
    ['a piece of the file (206)', () => new Response(zip('ro'), { status: 206, headers: { 'Content-Range': 'bytes 0-5/13' } }), 'download_failed'],
    ['a proxy\'s error page', () => new Response('<html>blocked</html>'), null],
    ['a damaged .docx that would not open', () => new Response(zip('damaged')), null],
  ])('a bad first download is never used again: %s', async (_what, bad, error) => {
    const { h, wc, mock, join, open, done } = await sdHarness();
    const realFetch = globalThis.fetch;
    let media = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => (String(url).includes('/media/') && ++media === 1 ? bad() : realFetch(url, init))) as typeof fetch;
    try {
      mock.seed('bd1234', 'Round 6', [{ name: 'Case.docx', bytes: zip('room copy') }]);
      await join('bd1234');
      const first = await open('bd1234', 0, 'Case.docx');
      if (error) expect(first.error).toBe(error);
      else h.emitIpc('falcon:sd-bad', wc, first.value.path); // the page couldn't open it
      expect(fs.readFileSync((await open('bd1234', 0, 'Case.docx')).value.path, 'utf8')).toBe(zip('room copy'));
      expect(media).toBe(2);
    } finally { globalThis.fetch = realFetch; await done(); }
  });

  it('only a .docx is used again: Falcon can\'t tell whether another app could open its file', async () => {
    const { h, wc, mock, done } = await sdHarness();
    try {
      mock.seed('pd1234', 'Round 7', [{ name: 'Blocks.pdf', bytes: '%PDF-1.7' }]);
      const n = mock.log.length;
      for (let i = 0; i < 2; i++) await h.invoke('falcon:sd-open', wc, 'pd1234', 0, 'Blocks.pdf');
      expect(mock.log.slice(n).filter((x) => x.includes('/media/'))).toHaveLength(2);
    } finally { await done(); }
  });

  it('Download all fetches up to three files at a time and zips them in the room\'s order, skipping one that fails', async () => {
    const { h, wc, mock, downloads, done } = await sdHarness();
    const realFetch = globalThis.fetch;
    let inFlight = 0, most = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (!String(url).includes('/media/')) return realFetch(url, init);
      inFlight++; most = Math.max(most, inFlight);
      try {
        await new Promise((ok) => setTimeout(ok, 40));
        return String(url).includes('Block') ? new Response('', { status: 404 }) : await realFetch(url, init); // listed, no longer served
      } finally { inFlight--; }
    }) as typeof fetch;
    try {
      const names = ['1AC.docx', '1NC.docx', '2AC.docx', 'Block.docx', '1AR.docx', '2NR.docx', '2AR.docx'];
      mock.seed('zp1234', 'Finals', names.map((name) => ({ name, bytes: `doc ${name}` })));
      const r = (await h.invoke('falcon:sd-archive', wc, 'zp1234', 'Finals')) as { ok: boolean; value: { path: string; count: number; skipped: number } };
      expect(r.ok).toBe(true);
      expect(r.value).toMatchObject({ path: path.join(downloads, 'Finals.zip'), count: 6, skipped: 1 });
      expect(most).toBe(3);
      const zip = fs.readFileSync(r.value.path);
      const inZip: string[] = [];
      for (let at = 0; zip.readUInt32LE(at) === 0x04034b50;) {
        const size = zip.readUInt32LE(at + 18), nl = zip.readUInt16LE(at + 26);
        inZip.push(zip.subarray(at + 30, at + 30 + nl).toString());
        at += 30 + nl + size;
      }
      expect(inZip).toEqual(names.filter((x) => x !== 'Block.docx'));
    } finally { globalThis.fetch = realFetch; await done(); }
  });

  it('Download all tries a file that failed beside others once more on its own, so a server that turns down parallel downloads loses none', async () => {
    const { h, wc, mock, done } = await sdHarness();
    const realFetch = globalThis.fetch;
    let inFlight = 0;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (!String(url).includes('/media/')) return realFetch(url, init);
      if (inFlight) return new Response('', { status: 429 }); // one at a time only
      inFlight++;
      try { await new Promise((ok) => setTimeout(ok, 10)); return await realFetch(url, init); } finally { inFlight--; }
    }) as typeof fetch;
    try {
      const names = ['1AC.docx', '1NC.docx', '2AC.docx', '2NC.docx', '1AR.docx', '2NR.docx', '2AR.docx'];
      mock.seed('pa1234', 'Semis', names.map((name) => ({ name, bytes: `doc ${name}` })));
      const r = (await h.invoke('falcon:sd-archive', wc, 'pa1234', 'Semis')) as { ok: boolean; value: { count: number; skipped: number } };
      expect(r.ok).toBe(true);
      expect(r.value).toMatchObject({ count: 7, skipped: 0 });
    } finally { globalThis.fetch = realFetch; await done(); }
  });
});
