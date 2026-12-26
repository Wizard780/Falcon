// Search cards: every card (tag, cite, and the pocket/hat/block it sits under) in the .docx files of the
// folders allowed in Settings. Only changed files are read again, and the index is kept on disk, so a
// restart doesn't read everything. The page gets tags, cites and headings back, never whole files.
// A big backfile's index is a few hundred MB, so it's searched where it lies on disk (see card-search.cjs): this
// process holds an open file and a few MB, and the operating system's file cache holds the rest.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const CS = require('./card-search.cjs');
const { parseDocx, parseDocxFile, unzip } = require('./cards-parse.cjs');

const VERSION = 1; // of an older Falcon's card-index.json
const STALE_MS = 15000; // asked again after this long: look for changed files (in the background)
const IDLE_MS = 5 * 60_000; // unused this long: let the index go (it's all on disk)
const QUIET_MS = 1000; // no search for this long (typing stopped): let go of what searching keeps between searches
const COOL_MS = 30_000; // and this long (done searching): let go of the word list and columns kept for the next search too
const SEP = '\u0001';

// Bounded 4-worker pool for large / first-time scans: keeps peak RSS lower than baseline while parallelizing inflate + scan.
const WORKER_SCRIPT = path.join(__dirname, 'cards-parse.cjs');
const WORKER_MAX = 4;
const WORKER_MIN_FILES = 16;
const WORKER_BATCH = 8;
// a backfile's 8-file batch of cards sits in the worker until it's sent: 32 MB ran out on big ones
const WORKER_LIMITS = { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 4 };
const FAIL_RETRY_MS = 60_000; // a scan that failed outright is tried again after this long, not on every search
const STAT_CONCURRENCY = 32;
const WAVE_SIZE = 2048;
// changed files go into a small index beside the big one (see card-search.cjs) while that and the big one's cards it
// replaces stay under this many cards, or a 256th of the big one's: each search looks through it too, so it stays a
// small part of the work (a big backfile is written again every ~45 saved files)
const CHANGES_MIN = 1024;

// A worker that dies (out of memory on a huge file, or any crash) is replaced: its batch is tried again one file at a time,
// and a file that kills a worker on its own is marked bad, so one file can't stop the scan. Only when no worker can be
// started at all does `run` reject, with `poolGone` set, so the caller can read the rest itself.
function createWorkerPool(count, script = WORKER_SCRIPT, limits = WORKER_LIMITS) {
  const spawn = () => {
    const w = new Worker(script, { resourceLimits: limits });
    // between runs nobody listens: an 'error' then mustn't throw, and the next run must know this one is gone
    w.on('error', () => {});
    w.once('exit', () => { w.falconGone = true; });
    return w;
  };
  let workers;
  try {
    workers = Array.from({ length: count }, spawn);
  } catch {
    return null;
  }
  let closing = false;
  return {
    run(items, onResult) {
      workers = workers.flatMap((w) => { if (!w.falconGone) return [w]; try { return [spawn()]; } catch { return []; } });
      if (!workers.length) return Promise.reject(Object.assign(new Error('card parser workers exited'), { poolGone: true }));
      return new Promise((resolve, reject) => {
        const queue = [];
        for (let k = 0; k < items.length; k += WORKER_BATCH) queue.push(items.slice(k, k + WORKER_BATCH));
        let pending = 0, failed = false, respawns = items.length + workers.length;
        let chain = Promise.resolve();
        const busy = new Map(); // worker -> the batch it's reading
        const listeners = new Map();
        const detach = (w) => {
          const ls = listeners.get(w);
          if (!ls) return;
          w.off('message', ls.msg); w.off('error', ls.err); w.off('exit', ls.exit);
          listeners.delete(w);
        };
        const cleanup = () => { for (const w of [...listeners.keys()]) detach(w); };
        const fail = (err) => {
          if (failed) return;
          failed = true;
          cleanup();
          reject(err);
        };
        const finishIfDone = () => { if (!failed && !queue.length && pending === 0) { cleanup(); resolve(); } };
        const dispatch = (w) => {
          if (failed || !queue.length || busy.has(w)) return;
          const batch = queue.shift();
          busy.set(w, batch);
          pending++;
          w.postMessage(batch);
        };
        const kick = () => { for (const w of workers) dispatch(w); finishIfDone(); };
        const deliver = (res) => {
          chain = chain.then(() => {
            if (failed) return;
            return onResult(res);
          }).then(() => {
            pending--;
            if (!failed) kick();
          }, fail);
        };
        const crashed = (w) => {
          if (failed || closing || !listeners.has(w)) return;
          detach(w);
          void w.terminate().catch(() => {});
          const batch = busy.get(w);
          busy.delete(w);
          const i = workers.indexOf(w);
          let fresh = null;
          if (batch && respawns-- > 0) { try { fresh = spawn(); } catch { fresh = null; } }
          if (fresh) { workers[i] = fresh; attach(fresh); } else workers.splice(i, 1);
          if (batch) {
            if (batch.length > 1) { pending--; queue.unshift(...batch.map((it) => [it])); }
            else deliver([[batch[0][0], [], true]]); // this file alone kills a worker: it's a bad file
          }
          if (!workers.length) {
            // nothing left to read with: let what's already in hand land first, then hand the rest back
            failed = true;
            cleanup();
            const err = Object.assign(new Error('card parser workers exited'), { poolGone: true });
            chain.then(() => reject(err), () => reject(err));
            return;
          }
          if (!batch || batch.length > 1) kick();
        };
        function attach(w) {
          const msg = (res) => { busy.delete(w); deliver(res); };
          const err = () => crashed(w);
          const exit = () => { if (!closing) crashed(w); };
          listeners.set(w, { msg, err, exit });
          w.on('message', msg);
          w.on('error', err);
          w.on('exit', exit);
        }
        for (const w of workers) attach(w);
        kick();
      });
    },
    async close() {
      closing = true;
      await Promise.allSettled(workers.map((w) => w.terminate()));
    },
  };
}

// ---------- the index ----------

const flat = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** `listFiles` gives every .docx in the allowed folders ([{ path, mtime, size? }]); `storeFile` keeps the index (the
 *  card-index.json beside it, and a FALCONCARDS4 file in its place, are an older Falcon's, read once and replaced).
 *  The index is searched where it lies on disk (see card-search.cjs), so only an open file is kept here. `onQuiet`
 *  runs a moment after the last search, once what searching kept is let go, and `onRelease` once the index is: a quiet
 *  process may not collect the garbage for a long while on its own. */
function createCardIndex(storeFile, listFiles, { idleMs = IDLE_MS, onRelease, onQuiet, firstCommit = 5000, changesMin = CHANGES_MIN } = {}) {
  let ix = null; // the index file, open (with its changes index, when it has one)
  let hidden = [], hiddenFiles = null; // files and folders kept out of the search, as forward-slash paths; by file of ix
  let opened = null, scanning = null, scannedAt = 0, retryAt = 0;
  // a changes index was there but couldn't be used (damaged, or for another big index): searches wait for a scan,
  // which reads its files again, instead of answering from the big index alone
  // (a count: one set while a scan runs is for the files that scan may have read already, so it waits for the next)
  let reread = 0;
  const take = (x) => { if (x?.dropped) reread++; return x; };
  let progress = { done: 0, total: 0 };
  let idle = null, quiet = null, cool = null;
  let shown = { ix: null, cards: new Map() }; // hits lately shown, by card (see search)

  // a scan writes whatever it changed, so letting go loses nothing: the next search opens it again
  function release() {
    if (scanning) return rest();
    clearTimeout(quiet); clearTimeout(cool);
    shown = { ix: null, cards: new Map() };
    CS.close(ix); ix = null; hiddenFiles = null; opened = null;
    onRelease?.();
  }
  function rest() {
    clearTimeout(idle);
    idle = setTimeout(release, idleMs);
    idle.unref?.();
    clearTimeout(quiet);
    quiet = setTimeout(() => { CS.rest(ix); onQuiet?.(); }, QUIET_MS);
    quiet.unref?.();
    clearTimeout(cool);
    cool = setTimeout(() => { CS.rest(ix, true); shown = { ix: null, cards: new Map() }; onQuiet?.(); }, COOL_MS);
    cool.unref?.();
  }

  /** Puts a finished build in place of the index (closing the old one first: Windows won't rename over an open file).
   *  The changes index made for the old one goes with it. */
  async function commit(b) {
    const tmp = await b.finish();
    CS.close(ix);
    ix = null; hiddenFiles = null;
    // whether or not the rename goes through (something may hold the file on Windows), open what's there now
    try {
      fs.renameSync(tmp, storeFile);
      CS.dropChanges(storeFile);
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } finally { ix = take(CS.openAll(storeFile)); }
  }

  /** Puts the files changed since the big index was written into a changes index beside it (files in search order:
   *  { base: f } for the big index's file f unchanged, { ...file, cards } or { ...file, keep: f } for the old changes
   *  index's file f). */
  async function commitChanges(files) {
    const big = ix.base ?? ix, tmp = await CS.writeChanges(big, ix.delta ?? null, files);
    // read back whole and checked before it takes the old one's place; one that doesn't check out: a full write instead
    const check = CS.openChanges(big, tmp);
    if (!check) { fs.rmSync(tmp, { force: true }); return false; }
    CS.close(check.delta);
    CS.close(ix.delta);
    hiddenFiles = null;
    try { fs.renameSync(tmp, CS.changesFile(storeFile)); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } finally {
      ix = CS.openChanges(big) ?? big;
      if (!ix.base) reread++;
    }
    return true;
  }

  const legacy = storeFile.replace(/\.bin$/, '.json');
  const open = () => (opened ??= (async () => {
    await CS.clearTemps(storeFile);
    ix = take(CS.openAll(storeFile));
    if (ix) return;
    // an older Falcon's index: made into this kind once
    if (await CS.convert4(storeFile)) { ix = take(CS.openAll(storeFile)); return; }
    if (legacy === storeFile) return;
    const saved = JSON.parse(await fsp.readFile(legacy, 'utf8'));
    if (saved.version !== VERSION) return;
    const b = CS.builder(storeFile, null);
    try { for (const [p, mtime, size, bad, cards] of saved.files) b.add({ path: p, mtime, size, bad }, cards); } catch (e) { b.abort(); throw e; }
    await commit(b);
    await fsp.rm(legacy, { force: true });
  })().catch(() => {}));

  async function doScan() {
    progress = { done: 0, total: 0 }; // The previous scan's total doesn't apply while listing folders.
    await open();
    const list = await listFiles();
    progress.total = list.length;
    const known = ix ? CS.fileList(ix) : [];
    const at = new Map(known.map((f, i) => [f.path, i]));
    const first = !known.length;
    // a stale index (many words no card has any more) starts over: every card read out of it again
    const from = ix, big = ix?.base ?? ix, base = big && !big.stale ? big : null, FB = big ? big.F : 0;
    let b = null, kept = [], since = 0, pool = null;
    const put = (e) => {
      if (e.keep == null) b.add(e.f, e.cards);
      else if (base && e.keep < FB) b.keep(e.f, e.keep);
      else b.add(e.f, CS.cardsOf(from, e.keep, true));
    };
    // files already looked at, into a builder started late: searches still get in every so often
    const replay = async (items) => { for (let k = 0; k < items.length; k++) { put(items[k]); if ((k & 255) === 255) await new Promise((r) => setImmediate(r)); } };
    // Until something has changed, and while what changed can go into the changes index, files are only noted: that
    // takes the big index's files staying in the order they're in it (a full write puts them in the list's order)
    let changed = false, inOrder = true, lastBig = -1, read = 0, keeps = 0;
    const room = base ? Math.max(changesMin, base.N >> 8) : 0;
    const full = async () => { b = CS.builder(storeFile, base); await replay(kept); kept = null; };
    const emit = async (e) => {
      if (b) return put(e);
      kept.push(e);
      if (e.keep == null) { changed = true; read += e.cards.length; } else { keeps++; if (e.keep < FB) { if (e.keep <= lastBig) inOrder = false; lastBig = e.keep; } }
      if (changed && !(!first && base && inOrder && read <= room)) await full();
    };
    const maybeCommit = async () => {
      // the first time through, search what's read so far instead of nothing: first 100 files (or `firstCommit`
      // cards), then 3x growth between partial commits to keep write amplification low
      if (first && b && since && since >= (ix ? CS.counts(ix).cards * 2 : 0) && (since >= firstCommit || progress.done % 100 === 0)) {
        await commit(b);
        b = CS.builder(storeFile, ix);
        // everything read so far, now out of the index just written
        const done = CS.fileList(ix);
        for (let k = 0; k < done.length; k++) { b.keep(done[k], k); if ((k & 255) === 255) await new Promise((r) => setImmediate(r)); }
        since = 0;
      }
    };
    const statWindow = async (start, end) => {
      const len = end - start;
      const stats = new Array(len);
      let cursor = 0;
      const workers = Math.min(STAT_CONCURRENCY, len);
      const run = async () => {
        while (cursor < len) {
          const j = cursor++;
          const item = list[start + j];
          if (first && item.size != null) { stats[j] = { mtimeMs: item.mtime, size: item.size }; continue; }
          try { stats[j] = await fsp.stat(item.path); } catch { stats[j] = null; }
        }
      };
      await Promise.all(Array.from({ length: workers }, run));
      return stats;
    };

    try {
      for (let start = 0; start < list.length;) {
        // On a first scan before the initial commit, cap the first window at 100 files so results arrive right away.
        const winEnd = Math.min(list.length, start + (first && !ix ? 100 : WAVE_SIZE));
        const stats = await statWindow(start, winEnd);
        const actions = new Array(winEnd - start);
        const toParse = [];

        for (let j = 0; j < stats.length; j++) {
          const st = stats[j];
          const p = list[start + j].path;
          if (!st) { actions[j] = { kind: 'gone' }; continue; }
          const i = at.get(p), old = known[i];
          if (old && old.mtime === st.mtimeMs && old.size === st.size) {
            actions[j] = { kind: 'keep', f: old, keep: old.id };
          } else {
            actions[j] = { kind: 'parse', f: { path: p, mtime: st.mtimeMs, size: st.size, bad: false } };
            toParse.push([j, p, st.size]);
          }
        }

        // Small batches parse directly without paying worker-thread startup overhead.
        if (toParse.length < WORKER_MIN_FILES) {
          for (let j = 0; j < actions.length; j++) {
            const a = actions[j];
            if (a.kind === 'keep') {
              await emit({ f: a.f, keep: a.keep });
            } else if (a.kind === 'parse') {
              let cards = [], bad = false;
              try { cards = await parseDocxFile(a.f.path, a.f.size); } catch { bad = true; }
              await emit({ f: { ...a.f, bad }, cards });
              since += cards.length;
              await new Promise((r) => setImmediate(r));
            }
            progress.done++;
            await maybeCommit();
          }
          start = winEnd;
          continue;
        }

        // Parallel streaming parse across up to 4 memory-capped workers, flushed in exact list order.
        if (!pool) {
          const cpus = os.availableParallelism ? os.availableParallelism() : os.cpus().length;
          const n = Math.min(WORKER_MAX, Math.max(1, cpus - 1));
          if (n > 1) pool = createWorkerPool(n);
        }

        const ready = new Map();
        let nextFlush = 0;
        const flushReady = async () => {
          while (nextFlush < actions.length) {
            const a = actions[nextFlush];
            if (a.kind === 'gone') {
              nextFlush++;
              progress.done++;
              await maybeCommit();
            } else if (a.kind === 'keep') {
              await emit({ f: a.f, keep: a.keep });
              nextFlush++;
              progress.done++;
              await maybeCommit();
            } else {
              const parsed = ready.get(nextFlush);
              if (!parsed) break;
              ready.delete(nextFlush);
              const [cards, bad] = parsed;
              await emit({ f: { ...a.f, bad }, cards });
              since += cards.length;
              nextFlush++;
              progress.done++;
              await maybeCommit();
            }
          }
        };

        if (pool) {
          try {
            await pool.run(toParse, async (batchRes) => {
              for (let k = 0; k < batchRes.length; k++) {
                const [j, cards, bad] = batchRes[k];
                ready.set(j, [cards, bad]);
              }
              await flushReady();
              await new Promise((r) => setImmediate(r));
            });
          } catch (e) {
            if (!e?.poolGone) throw e;
            // no worker can run: read what's left here
            await pool.close();
            pool = null;
          }
        }
        if (!pool) {
          for (let k = 0; k < toParse.length; k++) {
            const [j, p, size] = toParse[k];
            if (j < nextFlush || ready.has(j)) continue; // read by a worker before they stopped
            let cards = [], bad = false;
            try { cards = await parseDocxFile(p, size); } catch { bad = true; }
            ready.set(j, [cards, bad]);
            await flushReady();
            await new Promise((r) => setImmediate(r));
          }
        }
        await flushReady();
        start = winEnd;
      }
      // files that are gone are a change too
      if (!b && (changed || keeps !== known.length)) {
        // the cards the changes index would have, and the big index's it would hide
        let cost = read + (base ? base.N : 0);
        if (base) for (const e of kept) if (e.keep != null) cost += e.keep < FB ? -CS.cardsIn(from, e.keep) : CS.cardsIn(from, e.keep);
        const into = !first && base && inOrder && cost <= room
          && await commitChanges(kept.map((e) => (e.keep == null ? { ...e.f, cards: e.cards } : e.keep < FB ? { base: e.keep } : { ...e.f, keep: e.keep - FB })));
        if (!into) await full();
      }
      if (b) { await commit(b); b = null; }
    } finally {
      b?.abort();
      await pool?.close();
    }
    scannedAt = Date.now();
    retryAt = 0;
  }

  function scan() {
    clearTimeout(idle);
    return (scanning ??= doScan()
      .catch((e) => { retryAt = Date.now() + FAIL_RETRY_MS; throw e; })
      .finally(() => { scanning = null; rest(); }));
  }

  function status() {
    const n = ix ? CS.counts(ix) : { files: 0, cards: 0 };
    return { files: n.files, cards: n.cards, scanning: !!scanning, done: progress.done, total: progress.total };
  }

  return {
    scan,
    /** Matching cards, from what's indexed now. A stale index is brought up to date in the background. */
    async search(query, limit = 60, hide = []) {
      clearTimeout(idle);
      await open();
      const dirs = hide.map(flat);
      if (dirs.join('\n') !== hidden.join('\n')) { hidden = dirs; hiddenFiles = null; }
      // (every search waits for the same scan, until one gets through; one that fails waits out the retry time, when
      // the folders can't be listed or the disk is full, and answers from the big index meanwhile)
      if (reread && Date.now() >= retryAt) { const r = reread; await scan().then(() => { if (reread === r) reread = 0; }, () => {}); }
      if (!scanning && Date.now() - scannedAt > STALE_MS && Date.now() >= retryAt) scan().catch(() => {});
      let hits = [];
      if (ix) {
        if (!hiddenFiles && hidden.length) {
          hiddenFiles = new Uint8Array(ix.F);
          for (const f of CS.fileList(ix)) { const p = flat(f.path); if (hidden.some((d) => p === d || p.startsWith(`${d}/`))) hiddenFiles[f.id] = 1; }
        }
        // a card's text and file, read from the index once while typing keeps finding it (most hits stay hits from one
        // letter to the next); kept for this index only, and only a few hundred
        if (shown.ix !== ix) shown = { ix, cards: new Map() };
        hits = CS.query(ix, query, limit, hidden.length ? hiddenFiles : null).map(({ c, copies }) => {
          let h = shown.cards.get(c);
          if (!h) {
            const f = CS.fileOf(ix, c), [tag, cite, heads] = CS.card(ix, c), p = CS.filePath(ix, f);
            h = { path: p, ordinal: CS.ordinal(ix, c), file: path.basename(p).replace(/\.docx$/i, ''), tag, cite, headings: heads ? heads.split(SEP) : [] };
            if (shown.cards.size >= 512) shown.cards.delete(shown.cards.keys().next().value);
          } else shown.cards.delete(c);
          shown.cards.set(c, h);
          return { ...h, headings: [...h.headings], copies };
        });
      }
      rest();
      return { hits, status: status() };
    },
    status,
  };
}

module.exports = { createCardIndex, parseDocx, unzip, _createWorkerPool: createWorkerPool };
