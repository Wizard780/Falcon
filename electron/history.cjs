// Per-file version history + append-only keystroke journal on disk.
// Zero-blocking design:
// - Snapshots are gzip-compressed asynchronously on Node's libuv threadpool (zlib.gzip).
// - Content-addressed by SHA-256: identical snapshots cost zero extra blob bytes.
// - Embedded image data URLs are deduplicated into a shared media/ store once ever.
// - Keystroke steps append tiny NDJSON lines via async fs.appendFile (O(1) per flush).
// - Per-docKey promise queues serialize writes so concurrent flushes never race or corrupt state.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { promisify } = require('node:util');
const zlib = require('node:zlib');

const gunzip = promisify(zlib.gunzip);

const SAFE_DOC_KEY = /^[fu]_[a-zA-Z0-9_-]{1,64}$/;
const SAFE_ID = /^v_[a-zA-Z0-9_-]{1,64}$/;
const SAFE_HASH = /^[a-f0-9]{16,64}$/;

const MAX_NON_NAMED_VERSIONS = 150;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_15_MS = 15 * 60 * 1000;
const DEDUP_SAVE_WINDOW_MS = 60 * 1000;
const VALID_KINDS = new Set(['open', 'auto', 'save', 'named', 'restore', 'crash']);

/** Of pieces end to end: joining a big doc's first would hold it here twice. */
function sha256(pieces) {
  const hash = crypto.createHash('sha256');
  for (const p of pieces) hash.update(p);
  return hash.digest('hex');
}
async function gzip(pieces) {
  const out = [];
  for await (const b of Readable.from(pieces).pipe(zlib.createGzip({ level: 6 }))) out.push(b);
  return Buffer.concat(out);
}

function validDocKey(k) {
  return typeof k === 'string' && SAFE_DOC_KEY.test(k);
}

function validVersionId(id) {
  return typeof id === 'string' && SAFE_ID.test(id);
}

function validHash(h) {
  return typeof h === 'string' && SAFE_HASH.test(h);
}

async function atomicWrite(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeFile(tmp, data);
  try {
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Create a disk-backed version history store rooted at `rootDir`.
 * Pure Node APIs only so unit tests can run it directly against a temp directory.
 */
function createHistoryStore(rootDir, { purgeDelayMs = 60_000 } = {}) {
  const docsDir = path.join(rootDir, 'docs');
  const mediaDir = path.join(rootDir, 'media');
  // Pictures a cleanup found unused are moved here, not deleted: a snapshot or a version that names one brings it back.
  // Only what was already here when this store first looked is deleted for good, once a scan of every version, not
  // media-refs.json, agrees. The page sends a picture's data once per launch, so one it won't send again is never lost.
  const asideDir = path.join(rootDir, 'media-aside');
  const queues = new Map();
  const pinnedMedia = new Map(); // media hash -> active snapshot count
  const removing = new Set(); // cleanups' media removals under way
  let leftovers = null; // promise of the pictures that were aside when this store first looked
  let purgeTimer = null;
  let purgeDone = false;
  let mediaEpoch = 0;
  let ensuredBase = null;
  let clearing = Promise.resolve();
  let clearCount = 0;

  function ensureBase() {
    ensuredBase ??= Promise.all([
      fs.mkdir(docsDir, { recursive: true }),
      fs.mkdir(mediaDir, { recursive: true }),
    ]).catch((err) => {
      ensuredBase = null;
      throw err;
    });
    return ensuredBase;
  }

  function enqueueRaw(docKey, fn) {
    const prev = queues.get(docKey) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    queues.set(docKey, settled);
    settled.finally(() => {
      if (queues.get(docKey) === settled) queues.delete(docKey);
    });
    return next;
  }

  function enqueue(docKey, fn) {
    if (clearCount === 0) return enqueueRaw(docKey, fn);
    return clearing.then(() => enqueue(docKey, fn));
  }

  function pinMedia(hashes) {
    for (const h of hashes) {
      pinnedMedia.set(h, (pinnedMedia.get(h) || 0) + 1);
    }
    if (hashes.size) mediaEpoch++;
  }

  function unpinMedia(hashes) {
    for (const h of hashes) {
      const next = (pinnedMedia.get(h) || 1) - 1;
      if (next <= 0) pinnedMedia.delete(h);
      else pinnedMedia.set(h, next);
    }
  }

  const docPath = (docKey) => path.join(docsDir, docKey);
  const metaPath = (docKey) => path.join(docPath(docKey), 'meta.json');
  const blobsPath = (docKey) => path.join(docPath(docKey), 'blobs');
  const blobFile = (docKey, hash) => path.join(blobsPath(docKey), `${hash}.json.gz`);
  const journalPath = (docKey) => path.join(docPath(docKey), 'journal.ndjson');
  const mediaFile = (hash) => path.join(mediaDir, `${hash}.bin`);
  const asideFile = (hash) => path.join(asideDir, `${hash}.bin`);

  function listLeftovers() {
    leftovers ??= fs.readdir(asideDir).then(
      (files) => new Set(files.filter((f) => f.endsWith('.bin')).map((f) => f.slice(0, -'.bin'.length))),
      () => new Set()
    );
    return leftovers;
  }

  /** A picture a version or snapshot names, back from aside if a cleanup moved it there. */
  async function bringBack(refs) {
    if (!refs.length) return;
    if (removing.size) await Promise.all(removing);
    const left = await listLeftovers();
    await Promise.all(refs.map(async (h) => {
      if (!validHash(h)) return;
      try {
        await fs.stat(mediaFile(h));
      } catch {
        left.delete(h);
        await fs.rename(asideFile(h), mediaFile(h)).catch(() => {});
      }
    }));
  }

  async function readMeta(docKey) {
    try {
      const raw = await fs.readFile(metaPath(docKey), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.versions)) return parsed;
    } catch { /* missing or corrupt */ }
    return { docKey, name: 'Untitled', path: undefined, updatedAt: 0, versions: [], journal: null };
  }

  async function writeMeta(docKey, meta) {
    await fs.mkdir(docPath(docKey), { recursive: true });
    await atomicWrite(metaPath(docKey), JSON.stringify(meta));
  }

  async function storeMediaMap(mediaEntries) {
    if (!mediaEntries || typeof mediaEntries !== 'object') return;
    // a cleanup that chose its files before this snapshot pinned them may still be removing one: "it's there" must come after
    if (removing.size) await Promise.all(removing);
    const tasks = [];
    for (const [hash, dataUrl] of Object.entries(mediaEntries)) {
      if (!validHash(hash) || typeof dataUrl !== 'string') continue;
      const target = mediaFile(hash);
      tasks.push(
        fs.stat(target).catch(async () => {
          await atomicWrite(target, dataUrl);
        })
      );
    }
    if (tasks.length) await Promise.all(tasks);
  }

  async function loadMediaForRefs(refs) {
    const out = {};
    if (!Array.isArray(refs) || !refs.length) return out;
    await Promise.all(
      refs.map(async (hash) => {
        if (!validHash(hash)) return;
        try {
          out[hash] = await fs.readFile(mediaFile(hash), 'utf8');
        } catch {
          try {
            out[hash] = await fs.readFile(asideFile(hash), 'utf8');
            (await listLeftovers()).delete(hash); // in use: not deleted for good this launch
          } catch { /* media missing: image renders blank rather than crashing */ }
        }
      })
    );
    return out;
  }

  /**
   * Tiered Google-Docs-style retention:
   * - Never prune 'named' versions or the oldest baseline version.
   * - Keep everything in the last hour (up to 30).
   * - Coalesce 'auto' versions older than 1 hour to 1 per 15 min.
   * - Coalesce 'auto' versions older than 24 hours to 1 per hour.
   * - Cap total non-named versions at MAX_NON_NAMED_VERSIONS.
   */
  function pruneVersionList(versions, now = Date.now()) {
    if (versions.length <= 50) return { kept: versions, removed: [] };
    // versions are stored newest-first
    const oldestId = versions[versions.length - 1]?.id;
    const kept = [];
    const removed = [];
    let recentCount = 0;
    let last15Bucket = -1;
    let lastHourBucket = -1;
    let nonNamedCount = 0;

    for (let i = 0; i < versions.length; i++) {
      const v = versions[i];
      const isProtected = v.kind === 'named' || v.id === oldestId || i === 0;
      if (isProtected) {
        kept.push(v);
        if (v.kind !== 'named') nonNamedCount++;
        continue;
      }
      if (nonNamedCount >= MAX_NON_NAMED_VERSIONS) {
        removed.push(v);
        continue;
      }
      const age = Math.max(0, now - (v.ts || 0));
      if (v.kind !== 'auto') {
        kept.push(v);
        nonNamedCount++;
        continue;
      }
      if (age < HOUR_MS) {
        if (recentCount < 30) {
          kept.push(v);
          recentCount++;
          nonNamedCount++;
        } else {
          removed.push(v);
        }
      } else if (age < DAY_MS) {
        const bucket = Math.floor(v.ts / MIN_15_MS);
        if (bucket !== last15Bucket) {
          last15Bucket = bucket;
          kept.push(v);
          nonNamedCount++;
        } else {
          removed.push(v);
        }
      } else {
        const bucket = Math.floor(v.ts / HOUR_MS);
        if (bucket !== lastHourBucket) {
          lastHourBucket = bucket;
          kept.push(v);
          nonNamedCount++;
        } else {
          removed.push(v);
        }
      }
    }
    return { kept, removed };
  }

  // A blob's pictures, by its hash. The hash is of the whole payload, mediaRefs included, so an entry can't go stale;
  // a lost or old file only means reading blobs again. Kept beside media/ and trimmed to the live blobs when rewritten.
  // Its first line is the sha256 of the rest: a damaged file would name the wrong pictures, so one that doesn't match is ignored.
  const refsFile = path.join(rootDir, 'media-refs.json');
  let knownRefs = null;

  async function loadKnownRefs() {
    if (knownRefs) return knownRefs;
    const map = new Map();
    try {
      const text = await fs.readFile(refsFile, 'utf8');
      const nl = text.indexOf('\n');
      const body = text.slice(nl + 1);
      if (nl < 0 || text.slice(0, nl) !== sha256([body])) throw new Error('damaged');
      const raw = JSON.parse(body);
      for (const [h, refs] of Object.entries(raw?.refs ?? {})) {
        if (validHash(h) && Array.isArray(refs) && refs.every(validHash)) map.set(h, refs);
      }
    } catch { /* missing or corrupt: read the blobs */ }
    return (knownRefs ??= map);
  }

  const REFS_KEY = Buffer.from(',"mediaRefs":');
  /**
   * The mediaRefs of a blob's JSON, from its end when both writers' `...,"mediaRefs":[...]}` is there: parsing a big doc's 14 MB
   * would hold the main process. It doesn't check the doc before it: gzip's checksum covers the bytes, and the refs are the blob's own.
   */
  function blobRefs(buf) {
    const at = buf.lastIndexOf(REFS_KEY);
    if (at > 0 && buf[0] === 0x7b && buf[buf.length - 1] === 0x7d) {
      try {
        const refs = JSON.parse(buf.toString('utf8', at + REFS_KEY.length, buf.length - 1));
        if (Array.isArray(refs)) return refs.filter(validHash);
      } catch { /* not that shape */ }
    }
    const parsed = JSON.parse(buf.toString('utf8'));
    return Array.isArray(parsed.mediaRefs) ? parsed.mediaRefs.filter(validHash) : [];
  }

  /** Every picture a live version uses, plus the pinned ones; null if a version can't be read. `fresh`: read every blob, trust no cache. */
  async function usedMedia(fresh) {
    const used = new Set(pinnedMedia.keys());
    const known = fresh ? new Map() : await loadKnownRefs();
    const live = new Map();
    let learned = false;
    let dirs;
    try {
      dirs = await fs.readdir(docsDir);
    } catch {
      dirs = [];
    }
    for (const d of dirs) {
      if (!validDocKey(d)) continue;
      const meta = await readMeta(d);
      for (const v of meta.versions) {
        if (!validHash(v.hash) || live.has(v.hash)) continue;
        let refs = known.get(v.hash);
        if (!refs) {
          try {
            refs = blobRefs(await gunzip(await fs.readFile(blobFile(d, v.hash))));
            known.set(v.hash, refs);
            learned = true;
          } catch (err) {
            // If a live blob can't be read/parsed (other than missing), bail out rather than deleting referenced media
            if (err && err.code !== 'ENOENT') return null;
            continue;
          }
        }
        live.set(v.hash, refs);
        for (const h of refs) used.add(h);
      }
    }
    if (learned && !fresh) {
      knownRefs = live;
      const body = JSON.stringify({ refs: Object.fromEntries(live) });
      await atomicWrite(refsFile, `${sha256([body])}\n${body}`).catch(() => {});
    }
    return used;
  }

  async function settle(work) {
    removing.add(work);
    try {
      await work;
    } finally {
      removing.delete(work);
    }
  }

  async function gcMedia() {
    const left = await listLeftovers(); // before this store moves anything aside
    if (left.size && !purgeTimer && !purgeDone) {
      purgeTimer = setTimeout(() => void enqueue('#media-aside', purgeAside).catch(() => {}), purgeDelayMs);
      purgeTimer.unref?.();
    }
    let mFiles;
    try {
      mFiles = await fs.readdir(mediaDir);
    } catch {
      return;
    }
    const binFiles = mFiles.filter((f) => f.endsWith('.bin'));
    if (!binFiles.length) return;

    const epoch = mediaEpoch;
    const used = await usedMedia(false);
    if (!used) return;
    await fs.mkdir(asideDir, { recursive: true }).catch(() => {});
    if (mediaEpoch !== epoch) return;
    await settle(Promise.all(
      binFiles.map(async (f) => {
        const h = f.slice(0, -'.bin'.length);
        if (!used.has(h) && !pinnedMedia.has(h)) {
          left.delete(h); // moved this launch: not deleted for good until a later one
          await fs.rename(path.join(mediaDir, f), asideFile(h)).catch(() => {});
        }
      })
    ));
  }

  /** Delete for good what was aside when this launch started and a fresh scan of every version still finds unused. */
  async function purgeAside() {
    purgeTimer = null;
    if (purgeDone) return;
    const left = await listLeftovers();
    const epoch = mediaEpoch;
    const used = left.size ? await usedMedia(true) : new Set();
    if (!used) {
      purgeDone = true; // a version can't be read: keep everything, as the cleanup does
      return;
    }
    if (mediaEpoch !== epoch) return; // a snapshot started: the next cleanup tries again
    purgeDone = true;
    await settle(Promise.all(
      [...left].map(async (h) => {
        if (pinnedMedia.has(h)) return;
        left.delete(h);
        if (used.has(h)) await fs.rename(asideFile(h), mediaFile(h)).catch(() => {});
        else await fs.rm(asideFile(h), { force: true }).catch(() => {});
      })
    ));
  }

  async function gcBlobs(docKey, versions) {
    const used = new Set(versions.map((v) => v.hash));
    try {
      const files = await fs.readdir(blobsPath(docKey));
      await Promise.all(
        files.map(async (f) => {
          if (!f.endsWith('.json.gz')) return;
          const h = f.slice(0, -'.json.gz'.length);
          if (!used.has(h)) await fs.rm(path.join(blobsPath(docKey), f), { force: true }).catch(() => {});
        })
      );
    } catch { /* no blobs dir */ }
    await gcMedia();
  }

  /**
   * Append a batch of ProseMirror Step JSON objects to this document's journal.
   * Fast, append-only, O(1) disk I/O.
   */
  function appendJournal(docKey, payload) {
    if (!validDocKey(docKey) || !payload || !(payload.steps?.length || payload.json)) {
      return Promise.resolve({ ok: false });
    }
    return enqueue(docKey, async () => {
      await ensureBase();
      await fs.mkdir(docPath(docKey), { recursive: true });
      const ts = typeof payload.ts === 'number' ? payload.ts : Date.now();
      // `json`: the steps' JSON as the page wrote it, in pieces
      const line = payload.json
        ? Buffer.concat([Buffer.from(JSON.stringify({ ts, baseId: payload.baseId ?? null }).slice(0, -1) + ',"steps":'), ...payload.json, Buffer.from('}\n')])
        : `${JSON.stringify({ ts, baseId: payload.baseId ?? null, steps: payload.steps })}\n`;
      await fs.appendFile(journalPath(docKey), line, 'utf8');
      const meta = await readMeta(docKey);
      if (typeof payload.name === 'string' && payload.name) meta.name = payload.name;
      if (typeof payload.path === 'string' && payload.path) meta.path = payload.path;
      const prevSteps = meta.journal && meta.journal.baseId === (payload.baseId ?? null) ? meta.journal.steps : 0;
      meta.journal = {
        baseId: payload.baseId ?? meta.journal?.baseId ?? null,
        updatedAt: ts,
        steps: prevSteps + (payload.json ? payload.count : payload.steps.length),
        dirty: true,
      };
      meta.updatedAt = Math.max(meta.updatedAt || 0, ts);
      await writeMeta(docKey, meta);
      return { ok: true, steps: meta.journal.steps };
    });
  }

  /**
   * Save a compressed content-addressed snapshot for `docKey`.
   * Clears any pending journal atomically after writing the snapshot.
   */
  function snapshot(req) {
    if (!req || !validDocKey(req.docKey) || !(req.json || (req.doc && typeof req.doc === 'object'))) {
      return Promise.reject(new Error('invalid snapshot request'));
    }
    const { docKey } = req;
    return enqueue(docKey, async () => {
      const refs = Array.isArray(req.mediaRefs) ? req.mediaRefs.filter(validHash) : [];
      const toPin = new Set(refs);
      if (req.media && typeof req.media === 'object') {
        for (const h of Object.keys(req.media)) if (validHash(h)) toPin.add(h);
      }
      pinMedia(toPin);
      try {
      await ensureBase();
      if (req.media) await storeMediaMap(req.media);
      await bringBack(refs);

      // Serialize once into a UTF-8 Buffer: reuse the exact same Buffer for hashing and async gzip.
      // `json` is the same text, written by the page: the hash has to match what an older version stored
      const payload = req.json ?? [Buffer.from(JSON.stringify({ doc: req.doc, mediaRefs: refs }), 'utf8')];
      const hash = sha256(payload);
      const now = typeof req.ts === 'number' ? req.ts : Date.now();
      const kind = VALID_KINDS.has(req.kind) ? req.kind : 'auto';
      const customName = typeof req.name === 'string' && req.name.trim() ? req.name.trim().slice(0, 120) : undefined;

      const meta = await readMeta(docKey);
      let metaChanged = false;
      if (typeof req.docName === 'string' && req.docName && meta.name !== req.docName) {
        meta.name = req.docName;
        metaChanged = true;
      }
      if (typeof req.filePath === 'string' && req.filePath && meta.path !== req.filePath) {
        meta.path = req.filePath;
        metaChanged = true;
      }

      const latest = meta.versions[0];
      // Content deduplication: if identical to latest snapshot
      if (latest && latest.hash === hash) {
        // Clear stale journal since current doc matches latest snapshot
        if (req.clearJournal !== false) {
          meta.journal = null;
          metaChanged = true;
          await fs.rm(journalPath(docKey), { force: true }).catch(() => {});
        }
        if (kind === 'named' && customName) {
          // Promote or add a lightweight named entry pointing to the same blob
          latest.kind = 'named';
          latest.name = customName;
          meta.updatedAt = Math.max(meta.updatedAt || 0, now);
          await writeMeta(docKey, meta);
          return { version: latest, skipped: false, promoted: true };
        }
        if (kind === 'save' && latest.kind === 'auto' && now - latest.ts <= DEDUP_SAVE_WINDOW_MS) {
          latest.kind = 'save';
          latest.ts = now;
          meta.updatedAt = Math.max(meta.updatedAt || 0, now);
          await writeMeta(docKey, meta);
          return { version: latest, skipped: false, promoted: true };
        }
        if (metaChanged) await writeMeta(docKey, meta);
        return { version: latest, skipped: true };
      }

      // Write compressed blob if not already present (content-addressed)
      await fs.mkdir(blobsPath(docKey), { recursive: true });
      const targetBlob = blobFile(docKey, hash);
      let compressedSize = 0;
      try {
        const st = await fs.stat(targetBlob);
        compressedSize = st.size;
      } catch {
        const gz = await gzip(payload);
        await atomicWrite(targetBlob, gz);
        compressedSize = gz.length;
      }

      const words = typeof req.words === 'number' && Number.isFinite(req.words) ? req.words : 0;
      const paras = typeof req.paras === 'number' && Number.isFinite(req.paras) ? req.paras : 0;
      const prevWords = latest ? latest.words : words;
      const deltaWords = latest ? words - prevWords : 0;
      const id = `v_${now}_${crypto.randomBytes(3).toString('hex')}`;
      const version = {
        id,
        ts: now,
        kind,
        ...(customName ? { name: customName } : {}),
        hash,
        words,
        paras,
        deltaWords,
        summary: typeof req.summary === 'string' ? req.summary.slice(0, 140) : '',
        size: compressedSize,
      };

      meta.versions.unshift(version);
      meta.updatedAt = now;
      // Clear journal only when not taking a background safety snapshot on behalf of another state
      if (req.clearJournal !== false) {
        meta.journal = null;
        await fs.rm(journalPath(docKey), { force: true }).catch(() => {});
      }

      const { kept, removed } = pruneVersionList(meta.versions, now);
      meta.versions = kept;
      await writeMeta(docKey, meta);
      if (removed.length) {
        await gcBlobs(docKey, meta.versions);
      }

      return { version, skipped: false };
      } finally {
        unpinMedia(toPin);
      }
    });
  }

  function list(docKey) {
    if (!validDocKey(docKey)) return Promise.resolve({ docKey: '', name: '', versions: [], journal: null, totalBytes: 0 });
    return enqueue(docKey, async () => {
      const meta = await readMeta(docKey);
      const uniqueSizes = new Map();
      for (const v of meta.versions) {
        if (!uniqueSizes.has(v.hash)) uniqueSizes.set(v.hash, v.size || 0);
      }
      let totalBytes = 0;
      for (const sz of uniqueSizes.values()) totalBytes += sz;
      return {
        docKey: meta.docKey,
        name: meta.name,
        path: meta.path,
        updatedAt: meta.updatedAt,
        versions: meta.versions,
        journal: meta.journal,
        totalBytes,
      };
    });
  }

  function load(docKey, versionId) {
    if (!validDocKey(docKey) || !validVersionId(versionId)) {
      return Promise.reject(new Error('invalid load request'));
    }
    return enqueue(docKey, async () => {
      const meta = await readMeta(docKey);
      const version = meta.versions.find((v) => v.id === versionId);
      if (!version) return null;
      if (!validHash(version.hash)) return null;
      const gz = await fs.readFile(blobFile(docKey, version.hash));
      const raw = (await gunzip(gz)).toString('utf8');
      const parsed = JSON.parse(raw);
      const media = await loadMediaForRefs(parsed.mediaRefs);
      return { version, doc: parsed.doc, media };
    });
  }

  function loadJournal(docKey) {
    if (!validDocKey(docKey)) return Promise.resolve(null);
    return enqueue(docKey, async () => {
      // Read journal.ndjson directly even if meta.journal wasn't flushed before a crash between appendFile and writeMeta
      let raw = '';
      try {
        raw = await fs.readFile(journalPath(docKey), 'utf8');
      } catch {
        return null;
      }
      const meta = await readMeta(docKey);
      const batches = [];
      let baseId = meta.journal?.baseId ?? null;
      let lastTs = meta.journal?.updatedAt || 0;
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const item = JSON.parse(line);
          if (item && Array.isArray(item.steps) && item.steps.length) {
            if (!baseId && item.baseId) baseId = item.baseId;
            // steps only replay onto the doc they were made on
            if (item.baseId && item.baseId !== baseId) continue;
            batches.push({ ts: item.ts || 0, steps: item.steps });
            if (item.ts && item.ts > lastTs) lastTs = item.ts;
          }
        } catch { /* skip partial tail line from hard crash */ }
      }
      if (!batches.length) return null;
      let base = null;
      if (baseId && validVersionId(baseId)) {
        const version = meta.versions.find((v) => v.id === baseId);
        if (version && validHash(version.hash)) {
          try {
            const gz = await fs.readFile(blobFile(docKey, version.hash));
            const parsed = JSON.parse((await gunzip(gz)).toString('utf8'));
            const media = await loadMediaForRefs(parsed.mediaRefs);
            base = { version, doc: parsed.doc, media };
          } catch { /* base missing */ }
        }
      }
      if (!base) return null;
      return {
        baseId,
        baseDoc: base.doc,
        baseMedia: base.media,
        baseVersion: base.version,
        batches,
        updatedAt: lastTs,
        dirty: meta.journal ? meta.journal.dirty === true : true,
      };
    });
  }

  function clearJournal(docKey) {
    if (!validDocKey(docKey)) return Promise.resolve({ ok: false });
    return enqueue(docKey, async () => {
      await fs.rm(journalPath(docKey), { force: true }).catch(() => {});
      const meta = await readMeta(docKey);
      if (meta.journal) {
        meta.journal = null;
        await writeMeta(docKey, meta);
      }
      return { ok: true };
    });
  }

  function rename(docKey, versionId, name) {
    if (!validDocKey(docKey) || !validVersionId(versionId)) {
      return Promise.reject(new Error('invalid rename request'));
    }
    return enqueue(docKey, async () => {
      const meta = await readMeta(docKey);
      const version = meta.versions.find((v) => v.id === versionId);
      if (!version) return null;
      const clean = typeof name === 'string' ? name.trim().slice(0, 120) : '';
      if (clean) {
        version.name = clean;
        if (version.kind === 'auto') version.kind = 'named';
      } else {
        delete version.name;
        if (version.kind === 'named') version.kind = 'auto';
      }
      await writeMeta(docKey, meta);
      return version;
    });
  }

  function deleteVersion(docKey, versionId) {
    if (!validDocKey(docKey) || !validVersionId(versionId)) {
      return Promise.reject(new Error('invalid delete request'));
    }
    return enqueue(docKey, async () => {
      const meta = await readMeta(docKey);
      const before = meta.versions.length;
      meta.versions = meta.versions.filter((v) => v.id !== versionId);
      if (meta.versions.length === before) return { ok: false };
      if (meta.journal?.baseId === versionId) {
        meta.journal = null;
        await fs.rm(journalPath(docKey), { force: true }).catch(() => {});
      }
      await writeMeta(docKey, meta);
      await gcBlobs(docKey, meta.versions);
      return { ok: true, remaining: meta.versions.length };
    });
  }

  function deleteDoc(docKey) {
    if (!validDocKey(docKey)) return Promise.resolve({ ok: false });
    return enqueue(docKey, async () => {
      await fs.rm(docPath(docKey), { recursive: true, force: true });
      await gcMedia();
      return { ok: true };
    });
  }

  /**
   * Re-key an unsaved document's timeline onto its newly saved disk file key
   * (e.g. Untitled -> /Users/me/Aff.docx), merging versions if the target path already had history.
   */
  function rekey(fromKey, toKey, info = {}) {
    if (!validDocKey(fromKey) || !validDocKey(toKey) || fromKey === toKey) {
      return Promise.resolve({ ok: false });
    }
    return enqueue(fromKey, () => enqueueRaw(toKey, async () => {
      await ensureBase();
      const fromMeta = await readMeta(fromKey);
      if (!fromMeta.versions.length && !fromMeta.journal) return { ok: true, merged: 0 };
      const toMeta = await readMeta(toKey);
      await fs.mkdir(blobsPath(toKey), { recursive: true });
      // Copy unique blobs from fromKey -> toKey
      const existingHashes = new Set(toMeta.versions.map((v) => v.hash));
      for (const v of fromMeta.versions) {
        if (!validHash(v.hash) || existingHashes.has(v.hash)) continue;
        try {
          await fs.copyFile(blobFile(fromKey, v.hash), blobFile(toKey, v.hash));
          existingHashes.add(v.hash);
        } catch { /* blob missing */ }
      }
      const seenIds = new Set(toMeta.versions.map((v) => v.id));
      for (const v of fromMeta.versions) {
        if (!seenIds.has(v.id)) {
          toMeta.versions.push(v);
          seenIds.add(v.id);
        }
      }
      toMeta.versions.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      toMeta.docKey = toKey;
      if (typeof info.name === 'string' && info.name) toMeta.name = info.name;
      if (typeof info.path === 'string' && info.path) toMeta.path = info.path;
      toMeta.updatedAt = Math.max(toMeta.updatedAt || 0, fromMeta.updatedAt || Date.now());
      await writeMeta(toKey, toMeta);
      await fs.rm(docPath(fromKey), { recursive: true, force: true }).catch(() => {});
      return { ok: true, merged: fromMeta.versions.length };
    }));
  }

  async function stats() {
    let docCount = 0;
    let versionCount = 0;
    let totalBytes = 0;
    try {
      const dirs = await fs.readdir(docsDir);
      const metas = await Promise.all(
        dirs.filter(validDocKey).map((d) => readMeta(d))
      );
      for (const meta of metas) {
        if (!meta.versions.length) continue;
        docCount++;
        versionCount += meta.versions.length;
        const seen = new Set();
        for (const v of meta.versions) {
          if (!seen.has(v.hash)) {
            seen.add(v.hash);
            totalBytes += v.size || 0;
          }
        }
      }
    } catch { /* empty */ }
    try {
      const mFiles = await fs.readdir(mediaDir);
      await Promise.all(
        mFiles.map(async (f) => {
          try {
            const st = await fs.stat(path.join(mediaDir, f));
            totalBytes += st.size;
          } catch { /* ignore */ }
        })
      );
    } catch { /* empty */ }
    return { docCount, versionCount, totalBytes };
  }

  function clearAll() {
    clearCount++;
    const run = async () => {
      try {
        while (queues.size > 0) {
          await Promise.all([...queues.values()]);
        }
        ensuredBase = null;
        await fs.rm(rootDir, { recursive: true, force: true });
        ensuredBase = null;
        leftovers = null;
        return { ok: true };
      } finally {
        clearCount--;
      }
    };
    const next = clearing.then(run, run);
    clearing = next.catch(() => {});
    return next;
  }

  function hasPending() {
    return clearCount > 0 || queues.size > 0;
  }

  async function drain(timeoutMs = 3000) {
    const work = (async () => {
      while (clearCount > 0 || queues.size > 0) {
        await clearing;
        if (queues.size > 0) await Promise.all([...queues.values()]);
        await Promise.resolve();
      }
    })();
    if (!timeoutMs || timeoutMs <= 0) return work;
    let timer;
    try {
      await Promise.race([
        work,
        new Promise((r) => { timer = setTimeout(r, timeoutMs); timer.unref?.(); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    appendJournal,
    snapshot,
    list,
    load,
    loadJournal,
    clearJournal,
    rename,
    deleteVersion,
    deleteDoc,
    rekey,
    stats,
    clearAll,
    hasPending,
    drain,
    // exposed for tests
    _pruneVersionList: pruneVersionList,
    _blobRefs: blobRefs,
    _purgeAside: () => enqueue('#media-aside', purgeAside),
  };
}

function registerHistoryIpc(ipcMain, { userDataDir, takeParts, collectSoon }) {
  const store = createHistoryStore(path.join(userDataDir, 'version-history'));
  // Fire-and-forget channels (zero await overhead in renderer while typing)
  ipcMain.on('falcon:history-journal', (e, docKey, payload) => {
    if (typeof payload?.steps?.parts === 'number') payload = { ...payload, json: takeParts(e, payload.steps.parts), count: payload.steps.count, steps: null };
    void store.appendJournal(docKey, payload).catch(() => {});
  });
  ipcMain.on('falcon:history-journal-clear', (_e, docKey) => {
    void store.clearJournal(docKey).catch(() => {});
  });
  // Request-response channels
  ipcMain.handle('falcon:history-snapshot', (e, req) => {
    if (typeof req?.doc?.parts !== 'number') return store.snapshot(req);
    return store.snapshot({ ...req, doc: null, json: takeParts(e, req.doc.parts) }).finally(collectSoon); // 20 MB for a big doc
  });
  ipcMain.handle('falcon:history-list', (_e, docKey) => store.list(docKey));
  ipcMain.handle('falcon:history-load', (_e, docKey, versionId) => store.load(docKey, versionId));
  ipcMain.handle('falcon:history-journal-load', (_e, docKey) => store.loadJournal(docKey));
  ipcMain.handle('falcon:history-rename', (_e, docKey, versionId, name) => store.rename(docKey, versionId, name));
  ipcMain.handle('falcon:history-delete-version', (_e, docKey, versionId) => store.deleteVersion(docKey, versionId));
  ipcMain.handle('falcon:history-delete-doc', (_e, docKey) => store.deleteDoc(docKey));
  ipcMain.handle('falcon:history-rekey', (_e, fromKey, toKey, info) => store.rekey(fromKey, toKey, info));
  ipcMain.handle('falcon:history-stats', () => store.stats());
  ipcMain.handle('falcon:history-clear-all', () => store.clearAll());
  return store;
}

module.exports = { createHistoryStore, registerHistoryIpc };
