import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { freshStorage, mountApp, unmountAll } from './app-harness';

const scans = vi.hoisted(() => ({ hits: 0, folders: 0 }));
vi.mock('../src/ui/file-search', async (orig) => {
  const m = await orig<typeof import('../src/ui/file-search')>();
  return {
    ...m,
    collectHits: (...a: Parameters<typeof m.collectHits>) => { scans.hits++; return m.collectHits(...a); },
    folderIndex: (...a: Parameters<typeof m.folderIndex>) => { scans.folders++; return m.folderIndex(...a); },
  };
});

const files = Array.from({ length: 3000 }, (_, i) => ({ path: `/Users/me/Debate/Topic ${i % 40}/Aff---File ${i}.docx`, root: '/Users/me/Debate', mtime: i }));
const index = { indexFolders: async () => [{ path: '/Users/me/Debate', count: files.length, missing: false }], indexedFiles: async () => files };
const pk = () => document.querySelector('.pk');

beforeEach(async () => { await freshStorage(); scans.hits = 0; scans.folders = 0; });
afterEach(async () => { await unmountAll(); vi.restoreAllMocks(); });

describe('Cmd-K file search', () => {
  it('does no work while closed, however much the editor re-renders', async () => {
    const app = await mountApp(index);
    await app.press('k', { ctrlKey: true });
    expect(pk()).not.toBeNull();
    await app.press('k', { ctrlKey: true });
    expect(pk()).toBeNull();

    scans.hits = 0;
    scans.folders = 0;
    for (const ch of 'hello') await app.type(ch, 0);
    expect(app.text()).toBe('hello');
    expect(scans.hits).toBe(0);
    expect(scans.folders).toBe(0);
  });

  it('still finds indexed files after being closed and reopened', async () => {
    const app = await mountApp(index);
    await app.press('k', { ctrlKey: true });
    await app.press('k', { ctrlKey: true });
    await app.press('k', { ctrlKey: true });
    await app.fill(pk()!.querySelector('input'), 'file 2999');
    const rows = [...document.querySelectorAll('.pk-row .pk-nm')].map((r) => r.textContent);
    expect(rows).toContain('Aff---File 2999');
  });

  it('reuses cached hits and folder index on reopen when nothing changed', async () => {
    let version = 1;
    let currentFiles = files;
    const versioned = {
      indexFolders: async () => [{ path: '/Users/me/Debate', count: currentFiles.length, missing: false }],
      indexedFiles: async () => currentFiles,
      indexedFilesSince: async (since: number) => (since === version ? { version, files: null } : { version, files: currentFiles }),
    };
    const app = await mountApp(versioned);
    await app.press('k', { ctrlKey: true });
    await app.press('k', { ctrlKey: true });
    expect(pk()).toBeNull();

    // reopen with unchanged files: zero rescans of collectHits or folderIndex
    scans.hits = 0;
    scans.folders = 0;
    await app.press('k', { ctrlKey: true });
    expect(pk()).not.toBeNull();
    expect(scans.hits).toBe(0);
    expect(scans.folders).toBe(0);

    // bump version with a newly added file: next reopen picks it up
    await app.press('k', { ctrlKey: true });
    version = 2;
    currentFiles = [...files, { path: '/Users/me/Debate/Topic 0/Brand New Case.docx', root: '/Users/me/Debate', mtime: 9999 }];
    await app.press('k', { ctrlKey: true });
    await app.fill(pk()!.querySelector('input'), 'brand new case');
    const rows = [...document.querySelectorAll('.pk-row .pk-nm')].map((r) => r.textContent);
    expect(rows).toContain('Brand New Case');
  });

  it('resets a prior query on close without rescanning while closed', async () => {
    const app = await mountApp(index);
    await app.press('k', { ctrlKey: true });
    await app.fill(pk()!.querySelector('input'), 'file 2999');
    scans.hits = 0;
    await app.press('k', { ctrlKey: true });
    expect(pk()).toBeNull();
    expect(scans.hits).toBe(0);

    await app.press('k', { ctrlKey: true });
    expect(pk()!.querySelector<HTMLInputElement>('input')?.value).toBe('');
  });
});

describe('indexer filesSince snapshots', () => {
  const req = createRequire(import.meta.url);
  const { createIndex } = req('../electron/indexer.cjs') as {
    createIndex: (storeFile: string) => {
      add: (paths: string[]) => Promise<void>;
      remove: (p: string) => Promise<void>;
      filesSince: (since?: number) => Promise<{ version: number; files: { path: string; root: string; mtime: number }[] | null }>;
    };
  };

  it('returns null files when unchanged and bumps version when folders or files change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'falcon-idx-'));
    try {
      const store = join(dir, 'folders.json');
      const rootA = join(dir, 'A');
      const rootB = join(dir, 'B');
      await writeFile(join(dir, 'ignore.txt'), 'x');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(rootA);
      await mkdir(rootB);
      await writeFile(join(rootA, 'One.docx'), 'a');

      const ix = createIndex(store);
      await ix.add([rootA]);
      const first = await ix.filesSince(-1);
      expect(first.files?.map((f) => f.path)).toEqual([join(rootA, 'One.docx')]);

      const same = await ix.filesSince(first.version);
      expect(same).toEqual({ version: first.version, files: null });

      await writeFile(join(rootB, 'Two.docx'), 'b');
      await ix.add([rootB]);
      const afterAdd = await ix.filesSince(first.version);
      expect(afterAdd.version).toBeGreaterThan(first.version);
      expect(afterAdd.files?.map((f) => f.path).sort()).toEqual([join(rootA, 'One.docx'), join(rootB, 'Two.docx')].sort());

      await ix.remove(rootB);
      const afterRemove = await ix.filesSince(afterAdd.version);
      expect(afterRemove.version).toBeGreaterThan(afterAdd.version);
      expect(afterRemove.files?.map((f) => f.path)).toEqual([join(rootA, 'One.docx')]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
