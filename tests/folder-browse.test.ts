import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { folderChildren, folderIndex, folderTrail, shortDate } from '../src/ui/file-search';
import { freshStorage, mountApp, unmountAll } from './app-harness';

const root = '/Users/me/Dropbox', team = '/Users/me/Team';
const files = [
  { path: `${root}/Neg/DAs/Elections DA.docx`, root, mtime: 5 },
  { path: `${root}/Neg/DAs/Spending DA.docx`, root, mtime: 9 },
  { path: `${root}/Neg/CPs/States CP.docx`, root, mtime: 3 },
  { path: `${root}/Neg/Neg Overview.docx`, root, mtime: 2 },
  { path: `${root}/Aff/1AC.docx`, root, mtime: 7 },
  { path: `${team}/Coach/Strat.docx`, root: team, mtime: 1 },
];

describe('folder index', () => {
  const ix = folderIndex(files, [root, team]);
  it('has every folder that holds a file, counting all the files under it, newest first in `when`', () => {
    expect([...ix.keys()].sort()).toEqual([root, `${root}/Aff`, `${root}/Neg`, `${root}/Neg/CPs`, `${root}/Neg/DAs`, team, `${team}/Coach`].sort());
    expect(ix.get(root)!.count).toBe(5);
    expect(ix.get(`${root}/Neg`)).toMatchObject({ name: 'Neg', count: 4, when: 9, kind: 'folder', folder: 'Dropbox', source: 'Dropbox' });
    expect(ix.get(root)!.folder).toBe(''); // a search folder has no parent to show
  });
  it('lists a folder: its folders then its files, by name; the top lists the search folders', () => {
    const neg = folderChildren(ix, files, `${root}/Neg`);
    expect(neg.folders.map((h) => h.name)).toEqual(['CPs', 'DAs']);
    expect(neg.files.map((f) => f.path)).toEqual([`${root}/Neg/Neg Overview.docx`]);
    expect(folderChildren(ix, files, null).folders.map((h) => h.name)).toEqual(['Dropbox', 'Team']);
  });
  it('leaves out hidden folders and those only they filled', () => {
    const hid = folderIndex(files, [root], [`${root}/Neg/DAs`]);
    expect(hid.has(`${root}/Neg/DAs`)).toBe(false);
    expect(hid.get(`${root}/Neg`)!.count).toBe(2);
  });
  it('works with Windows paths', () => {
    const w = 'C:\\Debate';
    const wix = folderIndex([{ path: `${w}\\Neg\\K.docx`, root: `${w}\\`, mtime: 1 }]);
    const neg = wix.get('C:/Debate/Neg')!;
    expect(neg.path).toBe(`${w}\\Neg`);
    expect(folderChildren(wix, [{ path: `${w}\\Neg\\K.docx` }], neg.path!).files).toHaveLength(1);
    expect(folderTrail(wix, neg.path!).map((c) => c.name)).toEqual(['Files', 'Debate', 'Neg']);
  });
  it('trails from the top through the search folder down', () => {
    expect(folderTrail(ix, `${root}/Neg/DAs`).map((c) => c.name)).toEqual(['Files', 'Dropbox', 'Neg', 'DAs']);
    expect(folderTrail(ix, null)).toEqual([{ name: 'Files', path: null }]);
  });
  it('dates a file the short way', () => {
    const now = new Date(2026, 11, 9, 15).getTime();
    expect(shortDate(new Date(2026, 11, 9, 1).getTime(), now)).toBe('Today');
    expect(shortDate(new Date(2026, 11, 8, 23).getTime(), now)).toBe('Yesterday');
    expect(shortDate(new Date(2026, 9, 28).getTime(), now)).toMatch(/Oct/);
    expect(shortDate(new Date(2025, 9, 28).getTime(), now)).toMatch(/2025/);
  });
});

describe('Cmd-K folder browsing', () => {
  beforeEach(async () => { await freshStorage(); });
  afterEach(async () => { await unmountAll(); });
  const bridge = { indexFolders: async () => [{ path: root, count: 5, missing: false }, { path: team, count: 1, missing: false }], indexedFiles: async () => files };
  const input = () => document.querySelector<HTMLInputElement>('.pk input')!;
  const rows = () => [...document.querySelectorAll('.pk-row .pk-nm')].map((r) => r.textContent);
  const trail = () => [...document.querySelectorAll('.pk-crumb')].map((c) => c.textContent);
  const row = (name: string) => [...document.querySelectorAll('.pk-row')].find((r) => r.querySelector('.pk-nm')?.textContent === name)!;
  const key = (app: Awaited<ReturnType<typeof mountApp>>, k: string) => app.act(() => { input().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });

  it('lists the search folders at the top, opens one, and walks back up', async () => {
    const app = await mountApp(bridge);
    await app.press('k', { ctrlKey: true });
    expect(rows()).toEqual(['Untitled', 'Dropbox', 'Team']); // what's open, then the search folders
    expect([...document.querySelectorAll('.pk-head')].map((h) => h.textContent)).toEqual(['Open', 'Folders']);
    expect(trail()).toEqual(['Files']);

    await app.click(row('Dropbox'));
    expect(trail()).toEqual(['Files', 'Dropbox']);
    expect(rows()).toEqual(['Aff', 'Neg']);
    expect(input().placeholder).toBe('Search Dropbox');

    await app.click(row('Neg'));
    expect(rows()).toEqual(['CPs', 'DAs', 'Neg Overview']);
    expect(document.querySelector('.pk-stat')?.textContent).toBe('2 folders · 1 file4 files inside');

    await key(app, 'Backspace');
    expect(trail()).toEqual(['Files', 'Dropbox']);
    expect(document.querySelector('.pk-row[data-on] .pk-nm')?.textContent).toBe('Neg'); // the cursor is on the folder we left
  });

  it('collapses a deep trail behind ··· and jumps from its list', async () => {
    const app = await mountApp(bridge);
    await app.press('k', { ctrlKey: true });
    for (const name of ['Dropbox', 'Neg', 'DAs']) await app.click(row(name));
    expect(trail()).toEqual(['Files', '···', 'Neg', 'DAs']);
    await app.click(document.querySelector('.pk-more'));
    const item = [...document.querySelectorAll('.pk-menu button')].find((b) => b.textContent === 'Dropbox')!;
    await app.click(item);
    expect(trail()).toEqual(['Files', 'Dropbox']);
  });

  it('searches only inside the folder it is in, folders too, and Enter on a folder opens it', async () => {
    const app = await mountApp(bridge);
    await app.press('k', { ctrlKey: true });
    await app.click(row('Dropbox'));
    await app.click(row('Neg'));
    await app.fill(input(), 'da');
    expect(rows()).toContain('DAs');
    expect(rows()).toContain('Spending DA');
    await app.fill(input(), '1ac');
    expect(rows()).toEqual([]); // 1AC is in Aff, outside Neg
    await app.fill(input(), 'das');
    await key(app, 'Enter');
    expect(trail()).toEqual(['Files', '···', 'Neg', 'DAs']);
    expect(rows()).toEqual(['Elections DA', 'Spending DA']);
    expect(input().value).toBe('');
  });

  it('keeps the top-level search finding files everywhere, and now folders', async () => {
    const app = await mountApp(bridge);
    await app.press('k', { ctrlKey: true });
    await app.fill(input(), 'strat');
    expect(rows()).toEqual(['Strat']);
    await app.fill(input(), 'coach');
    expect(rows()[0]).toBe('Coach');
  });
});
