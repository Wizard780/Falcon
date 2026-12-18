import type { EditorView } from 'prosemirror-view';
import type { DebateBridge } from '../debate/types';
import { insertPlainText } from './commands';

/** The active pens for the highlight and background-color buttons (null = the "no color" pen). */
export const activeColors: { highlight: string | null; shading: string | null } = {
  highlight: localStorage.getItem('falcon.highlight') ?? 'yellow',
  shading: localStorage.getItem('falcon.shading') ?? '#D9D9D9',
};
export function setActiveColor(kind: 'highlight' | 'shading', color: string | null) {
  activeColors[kind] = color;
  if (color === null) localStorage.removeItem(`falcon.${kind}`);
  else localStorage.setItem(`falcon.${kind}`, color);
}

export type IndexFolder = { path: string; count: number | null; missing: boolean };
export type IndexedFile = { path: string; root: string; mtime: number };
export type HistoryVersionKind = 'open' | 'auto' | 'save' | 'named' | 'restore' | 'crash';
export type HistoryVersionMeta = {
  id: string;
  ts: number;
  kind: HistoryVersionKind;
  name?: string;
  hash: string;
  words: number;
  paras: number;
  deltaWords: number;
  summary: string;
  size: number;
};
export type HistoryJournalMeta = {
  baseId: string | null;
  updatedAt: number;
  steps: number;
  dirty: boolean;
};
export type HistoryListResult = {
  docKey: string;
  name: string;
  path?: string;
  updatedAt?: number;
  versions: HistoryVersionMeta[];
  journal: HistoryJournalMeta | null;
  totalBytes: number;
};
export type HistorySnapshotReq = {
  docKey: string;
  docName?: string;
  filePath?: string;
  kind: HistoryVersionKind;
  name?: string;
  ts?: number;
  words: number;
  paras: number;
  summary?: string;
  doc: unknown;
  mediaRefs: string[];
  media?: Record<string, string>;
  clearJournal?: boolean;
};
export type HistoryLoadResult = {
  version: HistoryVersionMeta;
  doc: unknown;
  media: Record<string, string>;
} | null;
export type HistoryJournalLoadResult = {
  baseId: string;
  baseDoc: unknown;
  baseMedia: Record<string, string>;
  baseVersion: HistoryVersionMeta;
  batches: { ts: number; steps: unknown[] }[];
  updatedAt: number;
  dirty: boolean;
} | null;
export type HistoryStats = { docCount: number; versionCount: number; totalBytes: number };
export type HistoryBridge = {
  appendJournal: (docKey: string, payload: { baseId: string | null; steps: unknown[]; ts: number; name?: string; path?: string }) => void;
  clearJournal: (docKey: string) => void;
  snapshot: (req: HistorySnapshotReq) => Promise<{ version: HistoryVersionMeta; skipped: boolean; promoted?: boolean }>;
  list: (docKey: string) => Promise<HistoryListResult>;
  load: (docKey: string, versionId: string) => Promise<HistoryLoadResult>;
  loadJournal: (docKey: string) => Promise<HistoryJournalLoadResult>;
  rename: (docKey: string, versionId: string, name: string) => Promise<HistoryVersionMeta | null>;
  deleteVersion: (docKey: string, versionId: string) => Promise<{ ok: boolean; remaining?: number }>;
  deleteDoc: (docKey: string) => Promise<{ ok: boolean }>;
  rekey: (fromKey: string, toKey: string, info?: { name?: string; path?: string }) => Promise<{ ok: boolean; merged?: number }>;
  stats: () => Promise<HistoryStats>;
  clearAll: () => Promise<{ ok: boolean }>;
};
type FalconBridge = {
  readClipboardText?: () => Promise<string>;
  openFile?: () => Promise<{ name: string; path: string; data: Uint8Array } | null>;
  openPath?: (path: string) => Promise<{ name: string; path: string; data: Uint8Array }>;
  saveFile?: (opts: { path?: string; name: string; data: Uint8Array }) => Promise<{ path: string; name: string } | null>;
  /** File search (Cmd-K): the folders allowed in Settings, with file counts (null while the first scan runs). */
  indexFolders?: () => Promise<IndexFolder[]>;
  /** Pick folders in the native dialog and allow them. Returns the new list. */
  addIndexFolder?: () => Promise<IndexFolder[]>;
  removeIndexFolder?: (path: string) => Promise<IndexFolder[]>;
  /** Every .docx in the allowed folders (openPath opens any of them). */
  indexedFiles?: () => Promise<IndexedFile[]>;
  /** Words added with right-click > Add to Dictionary, sorted. */
  dictionaryWords?: () => Promise<string[]>;
  /** Take a word back out of the dictionary. Returns the new list. */
  removeDictionaryWord?: (word: string) => Promise<string[]>;
  /** Mac File menu clicks ('new', 'open', 'save', 'saveAs', 'close', 'settings'). Returns an unsubscribe. */
  onMenu?: (f: (cmd: string) => void) => () => void;
  /** Files the OS asked Falcon to open (double-click, Open With). Subscribing says the page is ready. Returns an unsubscribe. */
  onOpenPaths?: (f: (paths: string[]) => void) => () => void;
  /** The keys the Mac menu shows beside its items, by command ('save': 'Mod-s'; '' shows none). */
  setMenuKeys?: (keys: Record<string, string>) => void;
  /** Closing the window (quit = quitting the app) with unsaved docs: the page asks. Returns an unsubscribe. */
  onConfirmClose?: (f: (quit: boolean) => void) => () => void;
  /** The user said close anyway: close the window (or quit) past the unsaved-docs guard. */
  forceClose?: (quit: boolean) => void;
  /** The theme changed: the window's own background (shown before the page paints) and native menus follow it.
   *  system: the theme is System, so native stays on the OS setting (forcing it would freeze prefers-color-scheme). */
  setTheme?: (bg: string, dark: boolean, system: boolean) => void;
  /** A newer Falcon, downloaded and ready to install (null: none). Fires with the current state on subscribe. Returns an unsubscribe. */
  onUpdate?: (f: (u: UpdateInfo | null) => void) => () => void;
  /** Install the downloaded update and restart (or open its disk image when Falcon can't replace itself). */
  installUpdate?: () => Promise<void>;
  /** Anonymous usage count (electron/telemetry.cjs drops unknown events and any non-word value). */
  track?: (event: string, props?: Record<string, string | number | boolean>) => void;
  /** Tabroom & openCaselist integration bridge. */
  debate?: DebateBridge;
  /** Per-file version history + keystroke journaling on disk. */
  history?: HistoryBridge;
  platform?: string;
};
export type UpdateInfo = { version: string; date: string; notes: string; url: string; state: 'ready' | 'installing' | 'error'; manual: boolean; error?: string };
export const bridge: FalconBridge = (globalThis as unknown as { falcon?: FalconBridge }).falcon ?? {};

/** F2: paste the clipboard as plain text. */
export async function pastePlainFromClipboard(view: EditorView) {
  let text = '';
  try {
    text = bridge.readClipboardText ? await bridge.readClipboardText() : await navigator.clipboard.readText();
  } catch {
    plainPasteArmed = true; // browser refused: the next Mod-V pastes plain
    return;
  }
  if (text) insertPlainText(text)(view.state, view.dispatch);
  view.focus();
}
export let plainPasteArmed = false;
export function disarmPlainPaste() { plainPasteArmed = false; }
