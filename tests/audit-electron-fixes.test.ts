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
import { diskRecord, onDisk, packDisk, unpackList, type Backup } from '../src/ui/recovery';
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
    emitIpcEvent: (channel: string, e: unknown) => { for (const fn of ipcListeners.get(channel) ?? []) fn(e); },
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

describe('crash recovery file: lines beside a whole copy', () => {
  const setup = async () => {
    const userData = makeTmpDir('falcon-reclines-');
    const h = loadMainHarness(userData);
    await h.markReady();
    const page = h.createdWins[0].webContents;
    let id = 100;
    const send = (channel: string, text: string, extra: Record<string, unknown>) => { const n = ++id; h.emitIpc('falcon:part', page, n, u8(text)); h.emitIpc(channel, page, { parts: n, ...extra }); };
    const file = path.join(userData, 'recovery.json'), lines = `${file}.lines`;
    const settle = () => new Promise((r) => setTimeout(r, 300));
    const failed = () => page.sent.filter((m) => m.channel === 'falcon:recovery-failed').map((m) => m.args[0]);
    /** What an older version reads (the copy alone), and what this one reads (copy, then lines). */
    const copy = () => fs.readFileSync(file, 'utf8');
    const read = () => { const e = { sender: page, returnValue: '' as unknown }; h.emitIpcEvent('falcon:recovery-read', e); return e.returnValue; };
    return { h, page, file, lines, settle, failed, copy, read, userData, whole: (t: string, wid: string) => send('falcon:recovery-write', t, { id: wid }), line: (t: string, base: string, seq: number) => send('falcon:recovery-line', t, { base, seq }) };
  };

  it('adds each line after the whole copy it names, in turn, beside the copy, and refuses one out of turn until the next whole copy', async () => {
    const t = await setup();
    t.whole('[1]', 'A'); t.line('\nL1', 'A', 1); t.line('\nL2', 'A', 2);
    await t.settle();
    expect(t.copy()).toBe('[1]'); // still the plain JSON an older version reads
    expect(t.read()).toBe('[1]\nL1\nL2');
    t.line('\nL4', 'A', 4); t.line('\nL5', 'A', 5); // one was lost on the way: nothing more may follow
    await t.settle();
    expect(t.read()).toBe('[1]\nL1\nL2');
    expect(t.failed().length).toBeGreaterThan(0);
    expect(t.failed().every((lost) => lost === true)).toBe(true);
    t.whole('[2]', 'C'); t.line('\nM1', 'C', 1);
    await t.settle();
    expect(t.read()).toBe('[2]\nM1');
  });

  it('refuses a line made against a whole copy that never landed, even where its number would fit', async () => {
    const t = await setup();
    t.whole('[1]', 'A'); // no lines yet: a line numbered 1 would fit
    await t.settle();
    t.line('\nB1', 'B', 1); // made against copy B, which never got here
    await t.settle();
    expect(t.read()).toBe('[1]');
    expect(fs.existsSync(t.lines)).toBe(false);
    expect(t.failed()).toEqual([true]);
  });

  it('a whole copy makes the lines still waiting unneeded; lines gone underneath mean a whole copy next', async () => {
    const t = await setup();
    t.whole('[1]', 'A'); t.line('\nL1', 'A', 1); t.whole('[2]', 'B'); t.line('\nN1', 'B', 1);
    await t.settle();
    expect(t.read()).toBe('[2]\nN1');
    fs.rmSync(t.lines); // gone underneath
    t.line('\nN2', 'B', 2);
    await t.settle();
    expect(fs.existsSync(t.lines)).toBe(false);
    expect(t.failed()).toEqual([true]);
  });

  it('a new whole copy clears the old lines, and the first line after it starts the file afresh', async () => {
    const t = await setup();
    t.whole('[1]', 'A'); t.line('\nL1', 'A', 1); t.line('\nL2', 'A', 2);
    await t.settle();
    t.whole('[2]', 'B');
    await t.settle();
    expect(fs.existsSync(t.lines)).toBe(false);
    fs.writeFileSync(t.lines, '\nSTALE1\nSTALE2'); // a kill after the rename, before the old lines went
    t.line('\nN1', 'B', 1);
    await t.settle();
    expect(t.read()).toBe('[2]\nN1');
    t.h.emitIpc('falcon:recovery-write', t.page, new Uint8Array()); // emptied (clearDisk): both go
    await t.settle();
    expect(fs.existsSync(t.file) || fs.existsSync(t.lines)).toBe(false);
  });

  it('a whole copy that fails to write keeps the last good file and its lines, and says so', async () => {
    const t = await setup();
    t.whole('[1]', 'A'); t.line('\nL1', 'A', 1);
    await t.settle();
    fs.mkdirSync(`${t.file}.tmp`); // the temp file can't be written: like a full disk
    t.whole('[2]', 'B'); t.line('\nN1', 'B', 1);
    await t.settle();
    expect(t.read()).toBe('[1]\nL1');
    expect(t.failed()).toEqual([false, true]);
    fs.rmdirSync(`${t.file}.tmp`);
    t.whole('[3]', 'C');
    await t.settle();
    expect(t.read()).toBe('[3]');
  });

  it('a whole copy cut short in its temp file leaves the copy and its lines for the next launch', async () => {
    const t = await setup();
    t.whole('[1]', 'A'); t.line('\nL1', 'A', 1);
    await t.settle();
    fs.writeFileSync(`${t.file}.tmp`, '[2,'); // the crash came mid-copy
    expect(t.read()).toBe('[1]\nL1');
  });

  it('the orphan pickup takes another window\'s copy with its lines, and clears lines whose copy is gone', async () => {
    const t = await setup();
    fs.writeFileSync(path.join(t.userData, 'recovery-gone-1.json'), '[9]');
    fs.writeFileSync(path.join(t.userData, 'recovery-gone-1.json.lines'), '\nG1');
    fs.writeFileSync(path.join(t.userData, 'recovery-lost-2.json.lines'), '\nX1'); // an older version took its copy
    const e = { sender: t.page, returnValue: [] as unknown };
    t.h.emitIpcEvent('falcon:recovery-orphans', e);
    expect(e.returnValue).toEqual(['[9]\nG1']);
    expect(fs.readdirSync(t.userData).filter((f) => f.startsWith('recovery-'))).toEqual([]);
  });
});

describe('crash recovery file: damage in the lines never costs the whole copy', () => {
  const P = schema.nodes.paragraph;
  const blocks = Array.from({ length: 30 }, (_, i) => P.create(null, schema.text(`p${i} `.repeat(20))));
  const at = (bs: typeof blocks): Backup[] => [{ meta: { name: 'Big' }, doc: schema.nodes.doc.create(null, bs), active: true, dirty: true }];
  const l0 = at(blocks), l1 = at(blocks.map((b, i) => (i === 3 ? P.create(null, schema.text('ONE')) : b)));
  const l2 = at(l1[0].doc.content.content.map((b, i) => (i === 7 ? P.create(null, schema.text('TWO')) : b)));
  const whole = packDisk(l0, l0, 'A');
  const r1 = diskRecord(l1, l1, { ...onDisk(l0, l0, 'A'), size: whole.length })!;
  const r2 = diskRecord(l2, l2, r1.disk)!;
  const cat = (...a: Uint8Array[]) => new Uint8Array(Buffer.concat(a));
  const lines = cat(r1.bytes, r2.bytes);
  const zeros = (n: number) => new Uint8Array(n);
  const bad = new Uint8Array([0xff, 0xfe, 0xc3]); // not UTF-8
  const text = (list: Backup[]) => list[0].doc.textContent;
  // the lines file as a crash or a failing disk could leave it, and what must come back: the copy, then each good line before the damage
  const cases: [string, Uint8Array, Backup[]][] = [
    ['all zero bytes', zeros(lines.length), l0],
    ['zero bytes at its start', cat(zeros(4096), lines), l0],
    ['no leading newline', lines.subarray(1), l0],
    ['empty', zeros(0), l0],
    ['invalid UTF-8 at its start', cat(bad, lines), l0],
    ['invalid UTF-8 in its second line', cat(r1.bytes, r2.bytes.subarray(0, 20), bad, r2.bytes.subarray(20)), l1],
    ['zero bytes after its first line', cat(r1.bytes, zeros(512)), l1],
    ['intact', lines, l2],
  ];

  it.each(cases)('the normal read: lines file %s', (_name, damaged, want) => {
    const userData = makeTmpDir('falcon-recdamage-');
    const h = loadMainHarness(userData);
    const file = path.join(userData, 'recovery.json');
    fs.writeFileSync(file, whole); fs.writeFileSync(`${file}.lines`, damaged);
    const e = { sender: h.createdWins[0]?.webContents, returnValue: '' as unknown };
    h.emitIpcEvent('falcon:recovery-read', e);
    expect(text(unpackList(e.returnValue as string))).toBe(text(want));
  });

  it.each(cases)('the orphan pickup: lines file %s', async (_name, damaged, want) => {
    const userData = makeTmpDir('falcon-recdamage-');
    const h = loadMainHarness(userData);
    await h.markReady();
    const orphan = path.join(userData, 'recovery-gone-1.json');
    fs.writeFileSync(orphan, whole); fs.writeFileSync(`${orphan}.lines`, damaged);
    const e = { sender: h.createdWins[0].webContents, returnValue: [] as unknown };
    h.emitIpcEvent('falcon:recovery-orphans', e);
    const got = e.returnValue as string[];
    expect(got).toHaveLength(1);
    expect(text(unpackList(got[0]))).toBe(text(want));
  });

  it('still reads a copy an older Falcon wrote, and the first layout with its lines inside the copy', () => {
    const userData = makeTmpDir('falcon-recdamage-');
    const h = loadMainHarness(userData);
    const file = path.join(userData, 'recovery.json');
    const read = () => { const e = { sender: h.createdWins[0]?.webContents, returnValue: '' as unknown }; h.emitIpcEvent('falcon:recovery-read', e); return unpackList(e.returnValue as string); };
    fs.writeFileSync(file, packDisk(l1, l1)); // an older Falcon: a plain copy, no id, no lines file
    expect(text(read())).toBe(text(l1));
    fs.writeFileSync(file, cat(whole, lines)); // the first layout of this change: lines appended to the copy itself
    expect(text(read())).toBe(text(l2));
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
