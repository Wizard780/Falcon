/**
 * Renderer-side Version History + Keystroke Journaling coordinator.
 *
 * Performance guarantees:
 * - Zero overhead when `P.versionHistory` is off: single cached Map lookup (~5ns), no timers, no IPC.
 * - Per-keystroke cost when on: O(1) push of the step, never calls `doc.toJSON()` while typing.
 * - Journal flushes are debounced (2s) and sent via fire-and-forget IPC (`appendJournal`), writing tiny
 *   append-only NDJSON lines on disk in Electron's main process.
 * - Full snapshots run only on open, save, explicit naming, before restore, or after >=2 min of edits
 *   once typing has paused for >=4.5s — always scheduled inside `requestIdleCallback`.
 * - A big doc's snapshot, and a step holding a big part of one, go to the main process as JSON bytes in small turns (json-bytes.ts).
 * - Media data URLs are hashed and cached in `sentMedia` so images cross IPC at most once per session.
 * - Renderer holds zero historical snapshots in RAM; past versions are loaded on demand when browsing.
 */
import { Node as PMNode } from 'prosemirror-model';
import type { Transaction } from 'prosemirror-state';
import { Step } from 'prosemirror-transform';
import {
  bridge,
  type HistoryBridge,
  type HistoryJournalLoadResult,
  type HistoryListResult,
  type HistoryLoadResult,
  type HistorySnapshotReq,
  type HistoryStats,
  type HistoryVersionKind,
  type HistoryVersionMeta,
} from './host';
import { COMMA, blockJson, finishSending, sendPieces, stepsJson, utf8, type Pieces, type Sending } from './json-bytes';
import { P, onPrefs, pref } from './prefs';
import { editsIn } from './replace-ranges-step'; // also registers the steps for many edits at once, which a journal can hold
import { schema } from './schema';

const MEDIA_PREFIX = 'falcon-vh-media:';
const JOURNAL_DEBOUNCE_MS = 2_000;
const JOURNAL_BATCH_FLUSH = 120;
const AUTO_SNAPSHOT_IDLE_MS = 4_500;
const AUTO_SNAPSHOT_INTERVAL_MS = 120_000; // 2 minutes for normal docs
const LARGE_DOC_SIZE = 500_000;
const LARGE_DOC_INTERVAL_MS = 300_000; // 5 minutes for gigantic blockfiles (journal still covers every keystroke)
const AUTO_SNAPSHOT_STEPS = 400;

/** Transaction meta flag to skip journaling internal sync/restore bookkeeping if needed. */
export const HISTORY_SKIP_META = 'falconHistorySkip';

type JsonNode = { type?: string; attrs?: Record<string, unknown>; content?: JsonNode[] };

/** Fast deterministic 128-bit hex hash (4 x 32-bit FNV/xmur3 lanes) — synchronous, zero crypto await. */
export function fastHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (c ^ (i >>> 2)), 0xc2b2ae35);
    h4 = Math.imul(h4 ^ (c * 31 + 17), 0x27d4eb2f);
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return hex(h1) + hex(h2) + hex(h3) + hex(h4);
}

/** Deterministic per-file key for a disk path, or a stable untitled key for unsaved tabs. */
export function docKeyForPath(filePath: string): string {
  const norm = filePath.replace(/\\/g, '/').trim();
  return `f_${fastHashHex(norm).slice(0, 24)}`;
}

export function newUntitledDocKey(): string {
  const rand = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `u_${rand}`;
}

/** Quick word count (fast linear scan without regex allocations over large strings). */
export function quickWordCount(doc: PMNode): number {
  let words = 0;
  doc.descendants((node) => {
    if (node.isText && node.text) {
      const s = node.text;
      let inWord = false;
      for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        const ws = ch <= 32 || ch === 160;
        if (!ws && !inWord) {
          words++;
          inWord = true;
        } else if (ws) {
          inWord = false;
        }
      }
    }
    return true;
  });
  return words;
}

/**
 * WeakMap keyed by immutable ProseMirror image PMNode so image hashes are cached O(1) across snapshots
 * with zero strong references retained after a document closes.
 */
const imageNodeHashCache = new WeakMap<PMNode, { src: string; hash: string }>();

function hashImageNode(node: PMNode, src: string, localCache: Map<string, string>): string {
  const nodeHit = imageNodeHashCache.get(node);
  if (nodeHit && nodeHit.src === src) return nodeHit.hash;
  let h = localCache.get(src);
  if (h === undefined) {
    h = fastHashHex(src);
    localCache.set(src, h);
  }
  imageNodeHashCache.set(node, { src, hash: h });
  return h;
}

function hasPackedMedia(n: JsonNode): boolean {
  const content = n.content;
  if (!content) {
    return n.type === 'image' && typeof n.attrs?.src === 'string' && n.attrs.src.startsWith(MEDIA_PREFIX);
  }
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (c.type === 'text') continue;
    if (c.type === 'image') {
      if (typeof c.attrs?.src === 'string' && c.attrs.src.startsWith(MEDIA_PREFIX)) return true;
    } else if (c.content && hasPackedMedia(c)) {
      return true;
    }
  }
  return false;
}

/** Pack a ProseMirror doc into JSON with image data URLs replaced by content-addressed hash refs. */
export function packDocForHistory(
  doc: PMNode,
  sentMedia?: Set<string>
): { doc: JsonNode; mediaRefs: string[]; media: Record<string, string> } {
  let mediaRefsSet: Set<string> | null = null;
  let localCache: Map<string, string> | null = null;
  const media: Record<string, string> = {};
  const walkPair = (pmNode: PMNode, jsonNode: JsonNode) => {
    const content = jsonNode.content;
    if (!content) {
      if (pmNode.type.name === 'image') {
        const src = jsonNode.attrs?.src;
        if (typeof src === 'string' && src.startsWith('data:')) {
          const h = hashImageNode(pmNode, src, (localCache ??= new Map()));
          (mediaRefsSet ??= new Set()).add(h);
          if (!sentMedia || !sentMedia.has(h)) {
            media[h] = src;
            sentMedia?.add(h);
          }
          jsonNode.attrs = { ...jsonNode.attrs, src: `${MEDIA_PREFIX}${h}` };
        }
      }
      return;
    }
    for (let i = 0; i < content.length; i++) {
      const pmChild = pmNode.child(i);
      if (pmChild.isText) continue;
      const jsonChild = content[i];
      if (pmChild.type.name === 'image') {
        const src = jsonChild.attrs?.src;
        if (typeof src === 'string' && src.startsWith('data:')) {
          const h = hashImageNode(pmChild, src, (localCache ??= new Map()));
          (mediaRefsSet ??= new Set()).add(h);
          if (!sentMedia || !sentMedia.has(h)) {
            media[h] = src;
            sentMedia?.add(h);
          }
          jsonChild.attrs = { ...jsonChild.attrs, src: `${MEDIA_PREFIX}${h}` };
        }
      } else if (jsonChild.content) {
        walkPair(pmChild, jsonChild);
      }
    }
  };
  const json = doc.toJSON() as JsonNode;
  walkPair(doc, json);
  return { doc: json, mediaRefs: mediaRefsSet ? [...mediaRefsSet] : [], media };
}

/** packDocForHistory as the bytes the store keeps, block by block; what else a snapshot says goes in `out`. */
export function* historyPieces(doc: PMNode, sentMedia: Set<string> | undefined, out: { words: number; mediaRefs: string[]; media: Record<string, string> }): Pieces {
  const refs = new Set<string>();
  yield utf8.encode(`{"doc":{"type":"doc","attrs":${JSON.stringify(doc.attrs)},"content":[`);
  for (let i = 0; i < doc.childCount; i++) {
    const block = doc.child(i);
    if (i) yield COMMA;
    yield blockJson(block, (b) => {
      const packed = packDocForHistory(b, sentMedia);
      for (const h of packed.mediaRefs) refs.add(h);
      Object.assign(out.media, packed.media);
      return packed.doc;
    });
    out.words += quickWordCount(block);
  }
  out.mediaRefs = [...refs];
  yield utf8.encode(`]},"mediaRefs":${JSON.stringify(out.mediaRefs)}}`);
}

/** Restore a packed history JSON + media map back into a live ProseMirror `PMNode`. */
export function unpackDocFromHistory(docJson: unknown, media?: Record<string, string>): PMNode {
  if (!hasPackedMedia(docJson as JsonNode)) {
    return PMNode.fromJSON(schema, docJson);
  }
  const clone = structuredClone(docJson) as JsonNode;
  const walk = (n: JsonNode) => {
    const content = n.content;
    if (!content) {
      if (n.type === 'image') {
        const src = n.attrs?.src;
        if (typeof src === 'string' && src.startsWith(MEDIA_PREFIX)) {
          const h = src.slice(MEDIA_PREFIX.length);
          n.attrs = { ...n.attrs, src: media?.[h] ?? '' };
        }
      }
      return;
    }
    for (let i = 0; i < content.length; i++) {
      const c = content[i];
      if (c.type === 'text') continue;
      if (c.type === 'image') {
        const src = c.attrs?.src;
        if (typeof src === 'string' && src.startsWith(MEDIA_PREFIX)) {
          const h = src.slice(MEDIA_PREFIX.length);
          c.attrs = { ...c.attrs, src: media?.[h] ?? '' };
        }
      } else if (c.content) {
        walk(c);
      }
    }
  };
  walk(clone);
  return PMNode.fromJSON(schema, clone);
}

/** Replay journal step batches on top of a base `PMNode` cleanly, stopping at the last valid step if any step fails. */
export function replayJournal(
  baseDoc: PMNode,
  batches: { ts: number; steps: unknown[] }[]
): { doc: PMNode; appliedSteps: number; failedSteps: number } {
  let doc = baseDoc;
  let appliedSteps = 0;
  let failedSteps = 0;
  for (const batch of batches) {
    if (!Array.isArray(batch.steps)) continue;
    for (const raw of batch.steps) {
      try {
        const step = Step.fromJSON(schema, raw);
        const res = step.apply(doc);
        if (res.doc) {
          doc = res.doc;
          appliedSteps += editsIn(step);
        } else {
          failedSteps++;
          return { doc, appliedSteps, failedSteps };
        }
      } catch {
        failedSteps++;
        return { doc, appliedSteps, failedSteps };
      }
    }
  }
  return { doc, appliedSteps, failedSteps };
}

// ---------- Browser IndexedDB fallback (when running outside Electron) ----------

const IDB_NAME = 'falcon-version-history-v1';
const IDB_STORE_DOCS = 'docs';
const IDB_STORE_BLOBS = 'blobs';
const IDB_STORE_MEDIA = 'media';
const IDB_STORE_JOURNALS = 'journals';

type IdbDocRecord = {
  docKey: string;
  name: string;
  path?: string;
  updatedAt: number;
  versions: HistoryVersionMeta[];
  journal: { baseId: string | null; updatedAt: number; steps: number; dirty: boolean } | null;
};

function createIndexedDbBackend(): HistoryBridge | null {
  if (typeof indexedDB === 'undefined') return null;
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE_DOCS)) db.createObjectStore(IDB_STORE_DOCS, { keyPath: 'docKey' });
        if (!db.objectStoreNames.contains(IDB_STORE_BLOBS)) db.createObjectStore(IDB_STORE_BLOBS, { keyPath: 'key' });
        if (!db.objectStoreNames.contains(IDB_STORE_MEDIA)) db.createObjectStore(IDB_STORE_MEDIA, { keyPath: 'hash' });
        if (!db.objectStoreNames.contains(IDB_STORE_JOURNALS)) db.createObjectStore(IDB_STORE_JOURNALS, { keyPath: 'docKey' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  };

  const idbReq = <T>(r: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });

  const getRec = async (docKey: string): Promise<IdbDocRecord> => {
    const db = await openDb();
    const tx = db.transaction(IDB_STORE_DOCS, 'readonly');
    const existing = (await idbReq(tx.objectStore(IDB_STORE_DOCS).get(docKey))) as IdbDocRecord | undefined;
    return existing ?? { docKey, name: 'Untitled', updatedAt: 0, versions: [], journal: null };
  };

  return {
    appendJournal(docKey, payload) {
      const { steps } = payload;
      if (!Array.isArray(steps) || !steps.length) return; // (pieces only go to the desktop app)
      void (async () => {
        try {
          const db = await openDb();
          const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_JOURNALS], 'readwrite');
          const dStore = tx.objectStore(IDB_STORE_DOCS);
          const jStore = tx.objectStore(IDB_STORE_JOURNALS);
          const meta = ((await idbReq(dStore.get(docKey))) as IdbDocRecord | undefined) ?? {
            docKey, name: payload.name || 'Untitled', path: payload.path, updatedAt: 0, versions: [], journal: null,
          };
          const existingJ = (await idbReq(jStore.get(docKey))) as { docKey: string; batches: { ts: number; steps: unknown[] }[] } | undefined;
          // steps made on another base can't replay onto this one
          const batches = meta.journal && meta.journal.baseId === payload.baseId ? existingJ?.batches ?? [] : [];
          batches.push({ ts: payload.ts, steps });
          const prevSteps = meta.journal && meta.journal.baseId === payload.baseId ? meta.journal.steps : 0;
          meta.journal = {
            baseId: payload.baseId ?? null,
            updatedAt: payload.ts,
            steps: prevSteps + steps.length,
            dirty: true,
          };
          if (payload.name) meta.name = payload.name;
          if (payload.path) meta.path = payload.path;
          meta.updatedAt = Math.max(meta.updatedAt, payload.ts);
          dStore.put(meta);
          jStore.put({ docKey, batches });
        } catch { /* quota or private browsing */ }
      })();
    },
    clearJournal(docKey) {
      void (async () => {
        try {
          const db = await openDb();
          const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_JOURNALS], 'readwrite');
          tx.objectStore(IDB_STORE_JOURNALS).delete(docKey);
          const meta = (await idbReq(tx.objectStore(IDB_STORE_DOCS).get(docKey))) as IdbDocRecord | undefined;
          if (meta?.journal) {
            meta.journal = null;
            tx.objectStore(IDB_STORE_DOCS).put(meta);
          }
        } catch { /* ignore */ }
      })();
    },
    async snapshot(req: HistorySnapshotReq) {
      const db = await openDb();
      const rawJson = JSON.stringify({ doc: req.doc, mediaRefs: req.mediaRefs });
      const hash = fastHashHex(rawJson);
      const now = req.ts ?? Date.now();
      const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_BLOBS, IDB_STORE_MEDIA, IDB_STORE_JOURNALS], 'readwrite');
      const dStore = tx.objectStore(IDB_STORE_DOCS);
      const bStore = tx.objectStore(IDB_STORE_BLOBS);
      const mStore = tx.objectStore(IDB_STORE_MEDIA);
      const jStore = tx.objectStore(IDB_STORE_JOURNALS);

      if (req.media) {
        for (const [h, dataUrl] of Object.entries(req.media)) {
          mStore.put({ hash: h, dataUrl });
        }
      }
      const meta = ((await idbReq(dStore.get(req.docKey))) as IdbDocRecord | undefined) ?? {
        docKey: req.docKey, name: req.docName || 'Untitled', path: req.filePath, updatedAt: 0, versions: [], journal: null,
      };
      if (req.docName) meta.name = req.docName;
      if (req.filePath) meta.path = req.filePath;
      const latest = meta.versions[0];
      if (latest && latest.hash === hash) {
        if (meta.journal) { meta.journal = null; jStore.delete(req.docKey); }
        if (req.kind === 'named' && req.name?.trim()) {
          latest.kind = 'named';
          latest.name = req.name.trim().slice(0, 120);
          dStore.put(meta);
          return { version: latest, skipped: false, promoted: true };
        }
        dStore.put(meta);
        return { version: latest, skipped: true };
      }

      const id = `v_${now}_${Math.random().toString(36).slice(2, 8)}`;
      const version: HistoryVersionMeta = {
        id,
        ts: now,
        kind: req.kind,
        ...(req.name?.trim() ? { name: req.name.trim().slice(0, 120) } : {}),
        hash,
        words: req.words,
        paras: req.paras,
        deltaWords: latest ? req.words - latest.words : 0,
        summary: req.summary ?? '',
        size: rawJson.length,
      };
      bStore.put({ key: `${req.docKey}:${hash}`, doc: req.doc, mediaRefs: req.mediaRefs });
      meta.versions.unshift(version);
      if (meta.versions.length > 80) meta.versions = meta.versions.slice(0, 80);
      meta.updatedAt = now;
      if (req.clearJournal !== false) {
        meta.journal = null;
        jStore.delete(req.docKey);
      }
      dStore.put(meta);
      return { version, skipped: false };
    },
    async list(docKey): Promise<HistoryListResult> {
      const meta = await getRec(docKey);
      const seen = new Set<string>();
      let totalBytes = 0;
      for (const v of meta.versions) {
        if (!seen.has(v.hash)) { seen.add(v.hash); totalBytes += v.size || 0; }
      }
      return { ...meta, totalBytes };
    },
    async load(docKey, versionId): Promise<HistoryLoadResult> {
      const db = await openDb();
      const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_BLOBS, IDB_STORE_MEDIA], 'readonly');
      const meta = (await idbReq(tx.objectStore(IDB_STORE_DOCS).get(docKey))) as IdbDocRecord | undefined;
      const version = meta?.versions.find((v) => v.id === versionId);
      if (!version) return null;
      const blob = (await idbReq(tx.objectStore(IDB_STORE_BLOBS).get(`${docKey}:${version.hash}`))) as { doc: unknown; mediaRefs: string[] } | undefined;
      if (!blob) return null;
      const media: Record<string, string> = {};
      for (const h of blob.mediaRefs ?? []) {
        const m = (await idbReq(tx.objectStore(IDB_STORE_MEDIA).get(h))) as { dataUrl: string } | undefined;
        if (m) media[h] = m.dataUrl;
      }
      return { version, doc: blob.doc, media };
    },
    async loadJournal(docKey): Promise<HistoryJournalLoadResult> {
      const db = await openDb();
      const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_JOURNALS, IDB_STORE_BLOBS, IDB_STORE_MEDIA], 'readonly');
      const meta = (await idbReq(tx.objectStore(IDB_STORE_DOCS).get(docKey))) as IdbDocRecord | undefined;
      const j = (await idbReq(tx.objectStore(IDB_STORE_JOURNALS).get(docKey))) as { batches: { ts: number; steps: unknown[] }[] } | undefined;
      if (!meta?.journal || !meta.journal.baseId || !j?.batches?.length) return null;
      const baseVer = meta.versions.find((v) => v.id === meta.journal!.baseId);
      if (!baseVer) return null;
      const blob = (await idbReq(tx.objectStore(IDB_STORE_BLOBS).get(`${docKey}:${baseVer.hash}`))) as { doc: unknown; mediaRefs: string[] } | undefined;
      if (!blob) return null;
      const media: Record<string, string> = {};
      for (const h of blob.mediaRefs ?? []) {
        const m = (await idbReq(tx.objectStore(IDB_STORE_MEDIA).get(h))) as { dataUrl: string } | undefined;
        if (m) media[h] = m.dataUrl;
      }
      return {
        baseId: meta.journal.baseId,
        baseDoc: blob.doc,
        baseMedia: media,
        baseVersion: baseVer,
        batches: j.batches,
        updatedAt: meta.journal.updatedAt,
        dirty: meta.journal.dirty,
      };
    },
    async rename(docKey, versionId, name) {
      const db = await openDb();
      const tx = db.transaction(IDB_STORE_DOCS, 'readwrite');
      const meta = (await idbReq(tx.objectStore(IDB_STORE_DOCS).get(docKey))) as IdbDocRecord | undefined;
      const v = meta?.versions.find((x) => x.id === versionId);
      if (!meta || !v) return null;
      const clean = name.trim().slice(0, 120);
      if (clean) { v.name = clean; if (v.kind === 'auto') v.kind = 'named'; }
      else { delete v.name; if (v.kind === 'named') v.kind = 'auto'; }
      tx.objectStore(IDB_STORE_DOCS).put(meta);
      return v;
    },
    async deleteVersion(docKey, versionId) {
      const db = await openDb();
      const tx = db.transaction(IDB_STORE_DOCS, 'readwrite');
      const meta = (await idbReq(tx.objectStore(IDB_STORE_DOCS).get(docKey))) as IdbDocRecord | undefined;
      if (!meta) return { ok: false };
      meta.versions = meta.versions.filter((v) => v.id !== versionId);
      tx.objectStore(IDB_STORE_DOCS).put(meta);
      return { ok: true, remaining: meta.versions.length };
    },
    async deleteDoc(docKey) {
      const db = await openDb();
      const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_JOURNALS], 'readwrite');
      tx.objectStore(IDB_STORE_DOCS).delete(docKey);
      tx.objectStore(IDB_STORE_JOURNALS).delete(docKey);
      return { ok: true };
    },
    async rekey(fromKey, toKey, info) {
      const db = await openDb();
      const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_BLOBS, IDB_STORE_JOURNALS], 'readwrite');
      const dStore = tx.objectStore(IDB_STORE_DOCS);
      const bStore = tx.objectStore(IDB_STORE_BLOBS);
      const from = (await idbReq(dStore.get(fromKey))) as IdbDocRecord | undefined;
      if (!from) return { ok: true, merged: 0 };
      const to = ((await idbReq(dStore.get(toKey))) as IdbDocRecord | undefined) ?? {
        docKey: toKey, name: info?.name || from.name, path: info?.path, updatedAt: 0, versions: [], journal: null,
      };
      for (const v of from.versions) {
        const b = await idbReq(bStore.get(`${fromKey}:${v.hash}`));
        if (b) bStore.put({ ...b, key: `${toKey}:${v.hash}` });
        if (!to.versions.some((x) => x.id === v.id)) to.versions.push(v);
      }
      to.versions.sort((a, b) => b.ts - a.ts);
      if (info?.name) to.name = info.name;
      if (info?.path) to.path = info.path;
      to.updatedAt = Math.max(to.updatedAt, from.updatedAt);
      dStore.put(to);
      dStore.delete(fromKey);
      tx.objectStore(IDB_STORE_JOURNALS).delete(fromKey);
      return { ok: true, merged: from.versions.length };
    },
    async stats(): Promise<HistoryStats> {
      const db = await openDb();
      const tx = db.transaction(IDB_STORE_DOCS, 'readonly');
      const all = (await idbReq(tx.objectStore(IDB_STORE_DOCS).getAll())) as IdbDocRecord[];
      let docCount = 0;
      let versionCount = 0;
      let totalBytes = 0;
      for (const d of all) {
        if (!d.versions.length) continue;
        docCount++;
        versionCount += d.versions.length;
        const seen = new Set<string>();
        for (const v of d.versions) {
          if (!seen.has(v.hash)) { seen.add(v.hash); totalBytes += v.size || 0; }
        }
      }
      return { docCount, versionCount, totalBytes };
    },
    async clearAll() {
      const db = await openDb();
      const tx = db.transaction([IDB_STORE_DOCS, IDB_STORE_BLOBS, IDB_STORE_MEDIA, IDB_STORE_JOURNALS], 'readwrite');
      tx.objectStore(IDB_STORE_DOCS).clear();
      tx.objectStore(IDB_STORE_BLOBS).clear();
      tx.objectStore(IDB_STORE_MEDIA).clear();
      tx.objectStore(IDB_STORE_JOURNALS).clear();
      return { ok: true };
    },
  };
}

let cachedIdb: HistoryBridge | null | undefined;
let overrideBackend: HistoryBridge | null = null;

/** Inject a custom backend (for unit tests). Pass null to restore default Electron/IDB backend. */
export function setHistoryBackendForTest(backend: HistoryBridge | null) {
  overrideBackend = backend;
}

export function getHistoryBackend(): HistoryBridge | null {
  if (overrideBackend) return overrideBackend;
  if (bridge.history) return bridge.history;
  if (cachedIdb === undefined) cachedIdb = createIndexedDbBackend();
  return cachedIdb;
}

const whenIdle = (fn: () => void) => {
  if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
    return window.requestIdleCallback(fn, { timeout: 5000 });
  }
  return setTimeout(fn, 0) as unknown as number;
};
/** Docs and steps bigger than this go to the main process as bytes, in turns (json-bytes.ts); a small one is quicker whole. */
const IN_TURNS = 20_000;
const isBigStep = (step: Step) => editsIn(step) > 500 || ((step as { slice?: { size: number } }).slice?.size ?? 0) > IN_TURNS;
const inTurns = (backend: HistoryBridge) => backend === bridge.history && !!bridge.sendPart;

const cancelIdle = (h: number) => {
  if (!h) return;
  if (typeof window !== 'undefined' && 'cancelIdleCallback' in window) window.cancelIdleCallback(h);
  else clearTimeout(h);
};

/** `begin` sends it in turns, `finish` sends all of it before returning, `cancel` forgets it. Each does nothing the second time. */
type Baseline = { begin: () => void; finish: () => void; cancel: () => void };
/** A big file just opened: its first paint and layout go before its baseline. */
const BASELINE_MS = 1000;

type TrackedDoc = {
  docKey: string;
  name: string;
  path?: string;
  baseVersionId: string | null;
  pendingSteps: Step[];
  /** the batch on its way to the journal in turns: nothing else may be written there until it's in */
  writing: { steps: Step[]; sending: Sending } | null;
  stepsSinceSnapshot: number;
  lastEditAt: number;
  lastSnapshotAt: number;
  dirtySinceSnapshot: boolean;
  journalTimer: number;
  snapshotTimer: number;
  snapshotting: boolean;
  /** the opened file's first snapshot, until it's written: it waits for the page to be quiet, or for the first edit */
  baseline: Baseline | null;
  /** The snapshot on its way. */
  sending: Sending | null;
  /** the doc as it is now, from the last edit's caller */
  getDoc: (() => PMNode | null) | null;
  /** Save As moved the file: the key its history is moving to. `docKey` stays the old one until `rekey()` lands. */
  rekeyTo: string | null;
  /** the pending idle Save callback, cancelled on close */
  saveIdle: number;
  /** the pending idle auto-snapshot callback, cancelled on close */
  autoIdle: number;
  /** bumped whenever the base is dropped (deleted version, Clear all): an in-flight snapshot can't reinstate it */
  baseGen: number;
};

export type DocInfo = { name: string; path?: string };
export type CrashRecoveryHit = { docId: number; docKey: string; name: string; version: HistoryVersionMeta; appliedSteps: number };

/**
 * Coordinates low-overhead keystroke journaling and idle snapshots for all open tabs.
 */
export class HistoryManager {
  private docs = new Map<number, TrackedDoc>();
  /** tabs closed this session: late callbacks (a Save's idle snapshot) must not bring them back */
  private closed = new Set<number>();
  private sentMedia = new Set<string>();
  private unsubPref: (() => void) | null = null;

  constructor() {
    if (typeof window !== 'undefined') {
      let on = pref(P.versionHistory);
      this.unsubPref = onPrefs(() => {
        const now = pref(P.versionHistory);
        if (on && !now) this.disableAll();
        on = now;
      });
    }
  }

  destroy() {
    this.unsubPref?.();
    this.unsubPref = null;
    this.pauseAll();
    this.docs.clear();
    this.closed.clear();
  }

  /** Cancel all pending timers & queued steps when user toggles Version History off. */
  pauseAll() {
    for (const entry of this.docs.values()) {
      clearTimeout(entry.journalTimer);
      clearTimeout(entry.snapshotTimer);
      cancelIdle(entry.saveIdle);
      cancelIdle(entry.autoIdle);
      entry.journalTimer = 0;
      entry.snapshotTimer = 0;
      entry.saveIdle = 0;
      entry.autoIdle = 0;
      this.takePending(entry);
      this.dropBaseline(entry);
    }
  }

  private dropBaseline(entry: TrackedDoc) {
    entry.baseline?.cancel();
    entry.baseline = null;
  }

  /** Every step not in the journal yet, off the queue and off the batch on its way. */
  private takePending(entry: TrackedDoc): Step[] {
    const steps = [...(entry.writing?.steps ?? []), ...entry.pendingSteps.splice(0)];
    entry.writing?.sending.cancel();
    entry.writing = null;
    return steps;
  }

  /** Version history turned off: edits made while it's off are never journaled, so the old base and journal can't be
   *  replayed onto later. Turning it back on starts from a fresh snapshot (no base = nothing flushes until one exists). */
  private disableAll() {
    finishSending(); // a version asked for while it was on goes in before the journals are cleared
    this.pauseAll();
    const backend = getHistoryBackend();
    for (const entry of this.docs.values()) {
      entry.baseVersionId = null;
      entry.baseGen++; // nor is a version still being written a base
      backend?.clearJournal(entry.docKey);
    }
  }

  /** Ensure a tab has a tracked entry and return its stable `docKey`. */
  ensure(docId: number, info: DocInfo, explicitKey?: string): string {
    const existing = this.docs.get(docId);
    const wantedKey = explicitKey ?? (info.path ? docKeyForPath(info.path) : existing?.docKey ?? newUntitledDocKey());
    if (existing) {
      existing.name = info.name || 'Untitled';
      existing.path = info.path;
      // mid-rekey the history still lives under the old key: keep journaling/listing there until it moves
      if (!existing.rekeyTo || explicitKey) existing.docKey = wantedKey;
      return existing.docKey;
    }
    const created: TrackedDoc = {
      docKey: wantedKey,
      name: info.name || 'Untitled',
      path: info.path,
      baseVersionId: null,
      pendingSteps: [],
      writing: null,
      stepsSinceSnapshot: 0,
      lastEditAt: 0,
      lastSnapshotAt: Date.now(),
      dirtySinceSnapshot: false,
      journalTimer: 0,
      snapshotTimer: 0,
      snapshotting: false,
      baseline: null,
      sending: null,
      getDoc: null,
      rekeyTo: null,
      saveIdle: 0,
      autoIdle: 0,
      baseGen: 0,
    };
    this.docs.set(docId, created);
    return wantedKey;
  }

  getDocKey(docId: number, info: DocInfo): string {
    return this.ensure(docId, info);
  }

  /**
   * Called when a file is opened: checks for an uncompacted crash journal first, preserves it as
   * a recoverable `'crash'` version if it differs from the disk file, and records the `'open'` baseline.
   */
  async onOpen(docId: number, doc: PMNode, info: DocInfo, getDoc?: () => PMNode | null): Promise<CrashRecoveryHit | null> {
    this.closed.delete(docId);
    const docKey = this.ensure(docId, info), was = this.docs.get(docId)!;
    // a file opened into a blank tab: what the blank had (its base, steps, timers) isn't this file's
    clearTimeout(was.journalTimer);
    clearTimeout(was.snapshotTimer);
    cancelIdle(was.autoIdle);
    this.takePending(was);
    this.dropBaseline(was);
    this.docs.delete(docId);
    this.ensure(docId, info, docKey);
    const entry = this.docs.get(docId)!;
    if (!pref(P.versionHistory)) return null;
    const backend = getHistoryBackend();
    if (!backend) return null;
    const asOpened = getDoc?.() ?? doc; // every edit from here on is queued as steps on this

    let recoveryHit: CrashRecoveryHit | null = null;
    try {
      // 1. Check if a dirty crash journal exists from a prior crashed session
      const journal = await backend.loadJournal(docKey);
      if (journal && journal.dirty && journal.batches.length) {
        const baseNode = unpackDocFromHistory(journal.baseDoc, journal.baseMedia);
        const replayed = replayJournal(baseNode, journal.batches);
        if (replayed.appliedSteps > 0 && !replayed.doc.eq(doc)) {
          const packed = packDocForHistory(replayed.doc, this.sentMedia);
          const words = quickWordCount(replayed.doc);
          const res = await backend.snapshot({
            docKey,
            docName: info.name,
            filePath: info.path,
            kind: 'crash',
            name: 'Recovered unsaved session',
            ts: journal.updatedAt || Date.now(),
            words,
            paras: replayed.doc.childCount,
            summary: `${replayed.appliedSteps} journaled edit${replayed.appliedSteps === 1 ? '' : 's'}`,
            doc: packed.doc,
            mediaRefs: packed.mediaRefs,
            media: packed.media,
            clearJournal: true,
          });
          recoveryHit = { docId, docKey, name: info.name || 'Untitled', version: res.version, appliedSteps: replayed.appliedSteps };
        } else {
          backend.clearJournal(docKey);
        }
      }
    } catch { /* ignore recovery read errors */ }

    // 2. Snapshot baseline of the opened file (deduplicated automatically on disk if unchanged): the doc as it is now,
    // so edits typed while the journal was read are in the base rather than lost
    if (inTurns(backend) && asOpened.content.size > IN_TURNS) {
      if (this.docs.get(docId) === entry && pref(P.versionHistory) && !entry.baseVersionId && !entry.snapshotting) this.baseline(docId, entry, backend, asOpened, getDoc ?? null, info);
      return recoveryHit;
    }
    try {
      await this.snapshotNow(docId, getDoc ?? doc, info, 'open');
    } catch { /* ignore */ }

    return recoveryHit;
  }

  /**
   * A big file's baseline, once the page is quiet or at the first edit, whichever comes first. It's the file as it was
   * opened: edits typed before it's written stay queued (nothing is journaled without a base) and follow it.
   */
  private baseline(docId: number, entry: TrackedDoc, backend: HistoryBridge, asOpened: PMNode, getDoc: (() => PMNode | null) | null, info: DocInfo) {
    let timer = 0, idle = 0, sending: Sending | null = null, begun = false;
    const begin = () => {
      if (begun) return;
      begun = true;
      clearTimeout(timer);
      cancelIdle(idle);
      // the queued steps have to lead from it to the doc as it is; if anything changed the doc without being recorded, the base is the doc as it is
      let doc = asOpened;
      const now = getDoc?.() ?? null, queued = entry.pendingSteps;
      const led = queued.reduce<PMNode | null>((d, step) => { try { return d && step.apply(d).doc; } catch { return null; } }, doc);
      if (now && led !== now && !led?.eq(now)) { doc = now; this.takePending(entry); }
      const sent = this.send(entry, backend, doc, { docKey: entry.docKey, docName: info.name || 'Untitled', filePath: info.path, kind: 'open', clearJournal: true });
      sending = sent.sending;
      sent.res.then((res) => {
        if (entry.baseline !== self) return; // a later snapshot is the base
        entry.baseline = null;
        entry.baseVersionId = res.version.id;
        entry.lastSnapshotAt = Date.now();
        entry.dirtySinceSnapshot = entry.pendingSteps.length > 0;
        this.writeJournal(docId);
      }, () => { if (entry.baseline === self) entry.baseline = null; }); // the next edit's snapshot becomes the base
    };
    const self: Baseline = {
      begin,
      finish: () => { begin(); sending?.finish(); },
      cancel: () => { begun = true; clearTimeout(timer); cancelIdle(idle); sending?.cancel(); },
    };
    entry.baseline = self;
    if (entry.pendingSteps.length) begin();
    else timer = window.setTimeout(() => { idle = whenIdle(begin); }, BASELINE_MS);
  }

  /**
   * Send a snapshot: a big doc in turns, a small one whole. The request goes out in the same turn as its last piece,
   * and after the one before it: the last to arrive is the base.
   */
  private send(entry: TrackedDoc, backend: HistoryBridge, doc: PMNode, req: Omit<HistorySnapshotReq, 'doc' | 'mediaRefs' | 'media' | 'words' | 'paras'>): { res: ReturnType<HistoryBridge['snapshot']>; sending: Sending | null } {
    const ask = (packed: { doc: unknown; mediaRefs: string[]; media: Record<string, string> }, words: number) => backend.snapshot({
      ...req, ...packed, words, paras: doc.childCount, media: Object.keys(packed.media).length ? packed.media : undefined,
    });
    entry.sending?.finish();
    entry.sending = null;
    if (!inTurns(backend) || doc.content.size <= IN_TURNS) return { res: ask(packDocForHistory(doc, this.sentMedia), quickWordCount(doc)), sending: null };
    const out = { words: 0, mediaRefs: [] as string[], media: {} };
    const known = new Set(this.sentMedia); // its pictures count as sent once they are: it may be cancelled
    let sending!: Sending;
    const res = new Promise<Awaited<ReturnType<HistoryBridge['snapshot']>>>((resolve, reject) => {
      sending = sendPieces(historyPieces(doc, known, out), (parts) => {
        for (const h in out.media) this.sentMedia.add(h);
        if (entry.sending === sending) entry.sending = null;
        resolve(ask({ doc: parts, mediaRefs: out.mediaRefs, media: out.media }, out.words));
      }, reject);
    });
    entry.sending = sending;
    return { res, sending };
  }

  /**
   * Hot path — called on every ProseMirror transaction.
   * O(1): literally a cached boolean check + pushing tiny step JSONs.
   */
  recordTransaction(docId: number, tr: Transaction, getDoc: () => PMNode | null, getInfo: () => DocInfo) {
    if (!tr.docChanged || !pref(P.versionHistory)) return;
    if (tr.getMeta(HISTORY_SKIP_META)) return;
    const backend = getHistoryBackend();
    if (!backend) return;

    const info = getInfo();
    const docKey = this.ensure(docId, info);
    const entry = this.docs.get(docId)!;

    let edits = 0;
    for (const step of tr.steps) {
      entry.pendingSteps.push(step); // its JSON waits for the flush: a whole document's would hold the key up
      edits += editsIn(step);
    }
    entry.stepsSinceSnapshot += edits;
    entry.dirtySinceSnapshot = true;
    entry.lastEditAt = Date.now();
    entry.getDoc = getDoc;
    const { baseline } = entry;
    if (baseline) queueMicrotask(baseline.begin); // after the rest of this change: what plugins added to it is recorded next

    // Flush journal batch if queue is large or after short debounce
    if (Math.max(edits, entry.pendingSteps.length) >= JOURNAL_BATCH_FLUSH) {
      clearTimeout(entry.journalTimer);
      entry.journalTimer = 0;
      this.writeJournal(docId);
    } else {
      clearTimeout(entry.journalTimer);
      entry.journalTimer = window.setTimeout(() => {
        entry.journalTimer = 0;
        this.writeJournal(docId);
      }, JOURNAL_DEBOUNCE_MS);
    }

    // Schedule idle auto-snapshot check (only snapshots when interval/step threshold is reached AND user is idle)
    clearTimeout(entry.snapshotTimer);
    entry.snapshotTimer = window.setTimeout(() => {
      entry.snapshotTimer = 0;
      this.maybeAutoSnapshot(docId, getDoc, getInfo);
    }, AUTO_SNAPSHOT_IDLE_MS);
  }

  /** Flush queued keystroke steps to disk via fire-and-forget IPC, all of them before this returns. */
  flushJournal(docId: number) {
    const entry = this.docs.get(docId);
    entry?.writing?.sending.finish();
    this.writeJournal(docId);
    entry?.writing?.sending.finish();
  }

  /** The same, but a big batch goes over a few turns. */
  private writeJournal(docId: number) {
    const entry = this.docs.get(docId);
    if (!entry || entry.writing || !entry.pendingSteps.length || !pref(P.versionHistory)) return;
    // Steps only replay onto the exact doc they were made on: with no base yet, or while a snapshot is becoming the
    // new base, they wait here (the snapshot's doc includes them, or they flush against it once it lands)
    // nor while Save As moves the history to its new key (the old key's journal is dropped by the move)
    if (!entry.baseVersionId || entry.snapshotting || entry.rekeyTo) return;
    const backend = getHistoryBackend();
    if (!backend) return;
    const steps = entry.pendingSteps.splice(0);
    const { docKey } = entry, rest = { baseId: entry.baseVersionId, ts: Date.now(), name: entry.name, path: entry.path };
    if (!inTurns(backend) || !steps.some(isBigStep)) { backend.appendJournal(docKey, { ...rest, steps: steps.map((s) => s.toJSON()) }); return; }
    const sending = sendPieces(stepsJson(steps), (parts) => {
      entry.writing = null;
      backend.appendJournal(docKey, { ...rest, steps: { ...parts, count: steps.length } });
      if (!entry.journalTimer) this.writeJournal(docId); // what came meanwhile
    }, () => { entry.pendingSteps.unshift(...this.takePending(entry)); });
    entry.writing = { steps, sending };
  }

  /** Flush all open tabs' pending journals synchronously on pagehide/beforeunload. */
  flushAllJournals() {
    if (!pref(P.versionHistory)) return;
    for (const [docId, entry] of this.docs) {
      this.flushJournal(docId);
      if (!entry.baseline && !entry.rekeyTo) continue;
      entry.baseline?.finish();
      // no answer will come back to journal against, nor will a Save As finish moving the history: what was typed goes in a version of its own
      const doc = entry.pendingSteps.length ? entry.getDoc?.() : null;
      if (doc) this.send(entry, getHistoryBackend()!, doc, { docKey: entry.rekeyTo ?? entry.docKey, docName: entry.name, filePath: entry.path, kind: 'auto', clearJournal: true }).res.catch(() => {});
    }
  }

  private maybeAutoSnapshot(docId: number, getDoc: () => PMNode | null, getInfo: () => DocInfo) {
    if (!pref(P.versionHistory)) return;
    const entry = this.docs.get(docId);
    if (!entry || !entry.dirtySinceSnapshot || entry.snapshotting || entry.baseline) return;
    const doc = getDoc();
    if (!doc) return;

    const now = Date.now();
    const interval = doc.content.size > LARGE_DOC_SIZE ? LARGE_DOC_INTERVAL_MS : AUTO_SNAPSHOT_INTERVAL_MS;
    const needsFirstBase = !entry.baseVersionId && entry.stepsSinceSnapshot > 0;
    const due = needsFirstBase || now - entry.lastSnapshotAt >= interval || entry.stepsSinceSnapshot >= AUTO_SNAPSHOT_STEPS;
    if (!due) return;

    cancelIdle(entry.autoIdle);
    entry.autoIdle = whenIdle(() => {
      entry.autoIdle = 0;
      const live = this.docs.get(docId);
      if (live !== entry || !live.dirtySinceSnapshot || !pref(P.versionHistory)) return;
      // User resumed typing while waiting for idle: defer so we never compete with active typing
      if (Date.now() - live.lastEditAt < 2_500) return;
      const curDoc = getDoc();
      if (!curDoc) return;
      void this.snapshotNow(docId, curDoc, getInfo(), 'auto');
    });
  }

  /** Take an explicit snapshot immediately (used on Save, Name version, Before restore, and idle auto-checkpoints). */
  async snapshotNow(
    docId: number,
    docOrGet: PMNode | (() => PMNode | null),
    info: DocInfo,
    kind: HistoryVersionKind,
    customName?: string,
    summary?: string
  ): Promise<{ version: HistoryVersionMeta; skipped: boolean } | null> {
    if (!pref(P.versionHistory) && kind !== 'named' && kind !== 'restore') return null;
    const backend = getHistoryBackend();
    if (!backend) return null;
    if (this.closed.has(docId)) return null;

    const docKey = this.ensure(docId, info);
    const entry = this.docs.get(docId)!;
    if ((entry.snapshotting || entry.rekeyTo) && kind === 'auto') return null;

    // the doc is read in the same synchronous block that drops the queued steps: they're all in it, and anything
    // typed while the snapshot is written queues against it (flushJournal waits while `snapshotting`)
    const doc = typeof docOrGet === 'function' ? docOrGet() : docOrGet;
    if (!doc) return null;
    entry.baseline?.finish(); // the file as it was opened goes in first
    entry.baseline = null;
    entry.snapshotting = true;
    clearTimeout(entry.journalTimer);
    entry.journalTimer = 0;
    const dropped = this.takePending(entry), counted = entry.stepsSinceSnapshot;
    const gen = entry.baseGen;

    try {
      const res = await this.send(entry, backend, doc, { docKey, docName: info.name || 'Untitled', filePath: info.path, kind, name: customName, summary, clearJournal: true }).res;
      // the version was deleted / history cleared while it was written: it can't be a base
      if (gen === entry.baseGen) entry.baseVersionId = res.version.id;
      entry.lastSnapshotAt = Date.now();
      entry.stepsSinceSnapshot = Math.max(entry.pendingSteps.length, entry.stepsSinceSnapshot - counted);
      entry.dirtySinceSnapshot = entry.pendingSteps.length > 0;
      entry.snapshotting = false;
      this.flushJournal(docId); // edits typed while it was written
      return res;
    } catch {
      entry.pendingSteps.unshift(...dropped); // the old base and journal still stand: keep the steps in line with them
      return null;
    } finally {
      entry.snapshotting = false;
    }
  }

  /**
   * Called after an explicit Save / Save As:
   * - If the file was previously untitled or saved to a new path, migrates its timeline to the new path's key.
   * - Schedules a `'save'` snapshot in idle time so Cmd+S itself stays instantaneous.
   */
  onSave(docId: number, doc: PMNode | (() => PMNode | null), newInfo: DocInfo) {
    if (!pref(P.versionHistory)) return;
    const backend = getHistoryBackend();
    if (!backend) return;

    if (this.closed.has(docId)) return; // a save that finished after its tab closed
    const prev = this.docs.get(docId);
    const prevKey = prev?.docKey;
    const nextKey = newInfo.path ? docKeyForPath(newInfo.path) : prevKey ?? newUntitledDocKey();
    // the key only changes once rekey() has moved the history: until then journal/list stay on the old key
    this.ensure(docId, newInfo, prevKey ?? nextKey);
    const entry = this.docs.get(docId)!;
    if (prevKey && prevKey !== nextKey) {
      entry.baseline?.finish();
      this.flushJournal(docId); // what's queued goes in under the key its base lives at
      entry.rekeyTo = nextKey;
    }

    cancelIdle(entry.saveIdle);
    entry.saveIdle = whenIdle(() => {
      entry.saveIdle = 0;
      void (async () => {
        if (this.docs.get(docId) !== entry) return; // closed meanwhile
        const to = entry.rekeyTo;
        if (to) {
          entry.sending?.finish(); // a version still on its way belongs to what moves
          try {
            await backend.rekey(entry.docKey, to, { name: newInfo.name, path: newInfo.path });
          } catch { /* ignore */ }
          if (entry.rekeyTo === to) {
            entry.docKey = to;
            entry.rekeyTo = null;
          }
        }
        if (this.docs.get(docId) !== entry) return;
        await this.snapshotNow(docId, doc, newInfo, 'save');
      })();
    });
  }

  /** Called when a tab is closed cleanly (not a crash): cleans timers and clears dirty journal flag. */
  onClose(docId: number) {
    const entry = this.docs.get(docId);
    if (!entry) return;
    clearTimeout(entry.journalTimer);
    clearTimeout(entry.snapshotTimer);
    cancelIdle(entry.saveIdle);
    cancelIdle(entry.autoIdle);
    entry.saveIdle = 0;
    entry.autoIdle = 0;
    this.takePending(entry); // a batch landing after the journal is cleared would bring it back
    entry.baseline?.begin(); // still worth having; nothing waits for it
    entry.baseline = null;
    this.docs.delete(docId);
    this.closed.add(docId);
    const backend = getHistoryBackend();
    if (backend && entry.docKey) {
      backend.clearJournal(entry.docKey);
      if (entry.rekeyTo) backend.clearJournal(entry.rekeyTo);
    }
  }

  /** List all saved versions for a document. */
  async list(docId: number, info: DocInfo): Promise<HistoryListResult> {
    const docKey = this.ensure(docId, info);
    const backend = getHistoryBackend();
    this.docs.get(docId)?.baseline?.finish(); // it belongs in the list
    if (!backend) return { docKey, name: info.name, path: info.path, versions: [], journal: null, totalBytes: 0 };
    return backend.list(docKey);
  }

  /** Load a specific version as a ProseMirror `PMNode`. */
  async loadVersion(docKey: string, versionId: string): Promise<{ version: HistoryVersionMeta; doc: PMNode } | null> {
    const backend = getHistoryBackend();
    if (!backend) return null;
    const res = await backend.load(docKey, versionId);
    if (!res) return null;
    return { version: res.version, doc: unpackDocFromHistory(res.doc, res.media) };
  }

  async renameVersion(docKey: string, versionId: string, name: string): Promise<HistoryVersionMeta | null> {
    const backend = getHistoryBackend();
    if (!backend) return null;
    return backend.rename(docKey, versionId, name);
  }

  async deleteVersion(docKey: string, versionId: string): Promise<{ ok: boolean; remaining?: number }> {
    const backend = getHistoryBackend();
    if (!backend) return { ok: false };
    const res = await backend.deleteVersion(docKey, versionId);
    // an open tab journaling against the deleted version: its journal can't replay anymore, so it starts over
    // from a fresh base on its next edit
    for (const entry of this.docs.values()) {
      if (entry.baseVersionId === versionId && (entry.docKey === docKey || entry.rekeyTo === docKey)) this.dropBase(entry);
    }
    return res;
  }

  /** Forget a tab's base: nothing flushes until a new snapshot becomes the base (taken on its next edit). */
  private dropBase(entry: TrackedDoc) {
    clearTimeout(entry.journalTimer);
    entry.journalTimer = 0;
    const hadPending = this.takePending(entry).length > 0;
    this.dropBaseline(entry);
    entry.baseVersionId = null;
    entry.baseGen++;
    // steps queued since then are in the doc the next snapshot captures; any steps make it due right away
    if (hadPending || entry.dirtySinceSnapshot) entry.stepsSinceSnapshot = Math.max(1, entry.stepsSinceSnapshot);
  }

  async stats(): Promise<HistoryStats> {
    const backend = getHistoryBackend();
    if (!backend) return { docCount: 0, versionCount: 0, totalBytes: 0 };
    return backend.stats();
  }

  async clearAll(): Promise<{ ok: boolean }> {
    const backend = getHistoryBackend();
    finishSending(); // a version on its way (a closed tab's too) is cleared with the rest, not written after them
    this.sentMedia.clear();
    // every base and journal is gone: no open tab may keep flushing against them
    for (const entry of this.docs.values()) {
      clearTimeout(entry.snapshotTimer);
      cancelIdle(entry.autoIdle);
      entry.snapshotTimer = 0;
      entry.autoIdle = 0;
      this.dropBase(entry);
    }
    if (!backend) return { ok: false };
    return backend.clearAll();
  }
}

export const historyManager = new HistoryManager();

/** Human-friendly byte formatter (e.g., "48 KB", "1.4 MB"). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
