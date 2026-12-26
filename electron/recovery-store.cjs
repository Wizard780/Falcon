'use strict';
// Crash-recovery files for docs too big for the page's localStorage (main.cjs hands the page's copies here). No
// Electron in this file, so tests run this exact code, killed at random moments.
//
// recovery.json (recovery-<slot>.json for other windows) is the plain JSON copy every version of Falcon reads. A
// copy goes there whole when this run hasn't written one yet, when the docs it holds or their names or unsaved state
// changed (`shape`), when the last one is ten minutes old, when the page is going away (`final`), and when it doesn't say what it is (an older page).
// Between those, a copy goes to recovery.json.gz beside it, gzipped and with the plain copy's pictures left out: its
// first line names the plain copy it was made against, by SHA-256 and by the file itself (inode and modified time,
// new with every write, as each goes through a rename): a plain copy written again with the same bytes, as after an
// undo, is a newer one, and a side copy made against the one before never reads with it. Inside the gzip, where those
// pictures sit in each. Reading puts them back, and takes the plain copy alone if anything about the side copy is off: no match, cut short (gzip
// checks its own length and CRC), damaged, or from somewhere else. Each file goes through a temp file and a rename,
// so a crash mid-write keeps the last good one; only the newest copy waits while one is written.
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzip = promisify(zlib.gzip);
const MAGIC = 'falcon-recovery-gz 2';
// the plain copy is what an older Falcon, or a damaged side copy, comes back to: never let it fall further behind
const PLAIN_EVERY_MS = 10 * 60_000;
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const sideOf = (p) => `${p}.gz`;
const asBuffer = (t) => (typeof t === 'string' ? Buffer.from(t, 'utf8') : Array.isArray(t) ? Buffer.concat(t) : Buffer.from(t.buffer, t.byteOffset, t.byteLength));
async function replace(p, data) {
  const tmp = `${p}.tmp`;
  try {
    await fs.writeFile(tmp, data);
    await fs.rename(tmp, p);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {}); // what it got down takes the room the next try needs
    throw err;
  }
}
const noRoom = (err) => err?.code === 'ENOSPC' || err?.code === 'EDQUOT';
/** The byte range the page says its pictures take, or none: a wrong one only costs size, as both copies are compared. */
function mediaRange(media, length) {
  const [s, e] = Array.isArray(media) ? media : [];
  return Number.isInteger(s) && Number.isInteger(e) && s >= 0 && s <= e && e <= length ? [s, e] : [length, length];
}

/** Which plain copy this is: its bytes, and the file they were written as. */
const plainId = (bytes, st) => `${sha(bytes)} ${st.ino}:${st.mtimeNs}`;
/** The identity of the plain copy at `p` as it is on disk now. Throws when there's none. */
async function diskId(p) {
  const fh = await fs.open(p, 'r');
  try { const st = await fh.stat({ bigint: true }); return plainId(await fh.readFile(), st); } finally { await fh.close(); }
}
/** The side copy for `bytes` against the plain copy `id`, its pictures [from, to) and this copy's [s, e) left out. */
async function writeSide(p, id, from, to, bytes, s, e) {
  const z = await gzip(Buffer.concat([Buffer.from(`${from} ${to} ${s}\n`, 'latin1'), bytes.subarray(0, s), bytes.subarray(e)]), { level: 1 });
  await replace(sideOf(p), Buffer.concat([Buffer.from(`${MAGIC} ${id}\n`, 'latin1'), z]));
}
/** The copy in `p` (with its side copy, when that one belongs to it), as text. Throws when there's no file. */
function readCopy(p) {
  const fd = fsSync.openSync(p, 'r');
  let plain, st;
  try { st = fsSync.fstatSync(fd, { bigint: true }); plain = fsSync.readFileSync(fd); } finally { fsSync.closeSync(fd); }
  try {
    const side = fsSync.readFileSync(sideOf(p));
    const nl = side.indexOf(10);
    if (nl < 0 || side.subarray(0, nl).toString('latin1') !== `${MAGIC} ${plainId(plain, st)}`) return plain.toString('utf8');
    const inner = zlib.gunzipSync(side.subarray(nl + 1)); // its own length and CRC checked, the picture places with it
    const nl2 = inner.indexOf(10);
    const [from, to, at, more] = inner.subarray(0, Math.max(nl2, 0)).toString('latin1').split(' ').map(Number);
    const rest = inner.subarray(nl2 + 1);
    if (nl2 < 0 || more !== undefined || ![from, to, at].every(Number.isInteger) || from < 0 || from > to || to > plain.length || at < 0 || at > rest.length) return plain.toString('utf8');
    return Buffer.concat([rest.subarray(0, at), plain.subarray(from, to), rest.subarray(at)]).toString('utf8');
  } catch {
    return plain.toString('utf8');
  }
}

function recoveryStore(dir) {
  const file = (slot = '') => path.join(dir, slot ? `recovery-${slot}.json` : 'recovery.json');
  const queues = new Map(); // slot -> { next, busy, base: the plain copy this run put on disk, or null }
  const queue = (slot) => {
    if (!queues.has(slot)) queues.set(slot, { next: null, busy: null, base: null });
    return queues.get(slot);
  };

  async function land(p, q, op) {
    const bytes = op.bytes;
    if (!bytes.length) { q.base = null; await fs.rm(p, { force: true }); await fs.rm(sideOf(p), { force: true }); return; }
    const [s, e] = mediaRange(op.media, bytes.length), media = bytes.subarray(s, e), base = q.base;
    const age = base ? Date.now() - base.at : 0, fresh = age >= 0 && age < PLAIN_EVERY_MS; // (a clock set back: no telling)
    // temp files a kill left take room main's one temp file (written over each time) doesn't
    await Promise.all([`${p}.tmp`, `${sideOf(p)}.tmp`].map((t) => fs.rm(t, { force: true }).catch(() => {})));
    const plain = async () => {
      q.base = null; // until the new plain copy is known to be in place
      await replace(p, bytes);
      const st = await fs.stat(p, { bigint: true });
      q.base = typeof op.shape === 'string' ? { at: Date.now(), id: plainId(bytes, st), shape: op.shape, media: Buffer.from(media), from: s, to: e } : null;
      // left behind (a crash first, or it can't be removed), it names the file this one replaced, so it's never read with it
      await fs.rm(sideOf(p), { force: true }).catch(() => {});
    };
    let full;
    try {
      if (base && fresh && !op.final && typeof op.shape === 'string' && op.shape === base.shape && media.equals(base.media)) await writeSide(p, base.id, base.from, base.to, bytes, s, e);
      else await plain();
      return;
    } catch (err) {
      if (!noRoom(err)) throw err;
      full = err;
    }
    // Nearly full: main's two copies (the old one and its temp file) fit, but not those plus the side copy. The plain
    // copy on disk still stands, so this copy goes beside it, its pictures left out if they're that copy's, or whole.
    let id = null;
    try { id = await diskId(p); } catch { /* none */ }
    if (id) {
      const b = (q.base = base?.id === id ? base : null), same = b && media.equals(b.media);
      try { await writeSide(p, id, same ? b.from : 0, same ? b.to : 0, bytes, same ? s : 0, same ? e : 0); return; } catch (err) { if (!noRoom(err)) throw err; }
    }
    // Not even that: when taking the side copy away makes room for a plain one (so main's would fit), do that and
    // write it plain, as main does. A crash before that lands reads the plain copy, older; if it doesn't land, the
    // side copy goes back. When it wouldn't make room, nothing changes, as with main.
    let held = null;
    try { held = await fs.readFile(sideOf(p)); } catch { /* none */ }
    try {
      const { bavail, bsize } = await fs.statfs(dir), block = (n) => Math.ceil(n / bsize) * bsize;
      if (bavail * bsize + block(held?.length ?? 0) < block(bytes.length)) throw full;
    } catch (err) { if (err === full) throw err; /* can't tell: try */ }
    await fs.rm(sideOf(p), { force: true });
    try { await plain(); } catch (err) { if (held) await replace(sideOf(p), held).catch(() => {}); throw err; }
  }

  return {
    file,
    /**
     * Keep `bytes` (a string, bytes, or a list of byte parts; empty removes the files) as the slot's copy. Resolves
     * true once it, or a newer copy that took its place in the queue, is on disk; false if that write failed.
     */
    write(slot, bytes, { shape, final = false, media } = {}) {
      const q = queue(slot);
      const op = { bytes: asBuffer(bytes), shape, final, media, done: [] };
      if (q.next) { op.final ||= q.next.final; op.done.push(...q.next.done); } // one waiting is never written now
      q.next = op;
      const landed = new Promise((resolve) => op.done.push(resolve));
      q.busy ??= (async () => {
        await null;
        while (q.next) {
          const next = q.next;
          q.next = null;
          let ok = true;
          try { await land(file(slot), q, next); } catch { ok = false; } // a full disk: the next backup tries again
          for (const resolve of next.done) resolve(ok);
        }
        q.busy = null;
      })();
      return landed;
    },
    /** The slot's copy as text, '' when there's none. */
    read(slot) {
      const p = file(slot);
      if (!fsSync.existsSync(p)) { try { fsSync.rmSync(sideOf(p), { force: true }); } catch { /* a folder that can't be written */ } return ''; } // an older version cleared it
      try { return readCopy(p); } catch { return ''; }
    },
    /** What closed or crashed windows left, read and then removed; side copies whose plain copy is gone go too. */
    orphans(own) {
      const ownName = path.basename(file(own)), out = [];
      let names;
      try { names = fsSync.readdirSync(dir); } catch { return out; }
      for (const f of names) {
        const p = path.join(dir, f);
        // a closed window's side temp file (main leaves only its plain one) would keep taking room
        if (/^recovery-.+\.json\.gz\.tmp$/.test(f) && f !== `${ownName}.gz.tmp`) { try { fsSync.rmSync(p, { force: true }); } catch { /* can't */ } continue; }
        if (/^recovery-.+\.json\.gz$/.test(f) && f !== `${ownName}.gz` && !names.includes(f.slice(0, -3))) { try { fsSync.rmSync(p, { force: true }); } catch { /* can't: it's never read */ } continue; }
        if (!/^recovery-.+\.json$/.test(f) || f === ownName) continue;
        try {
          out.push(readCopy(p));
          fsSync.rmSync(p, { force: true });
          fsSync.rmSync(sideOf(p), { force: true });
          const q = queues.get(f.slice('recovery-'.length, -'.json'.length));
          if (q) q.base = null; // that slot's next copy, if it's used again, is plain
        } catch { /* unreadable: skip it */ }
      }
      return out;
    },
    pending: () => [...queues.values()].some((q) => q.busy || q.next),
    async drain() {
      for (;;) {
        const busy = [...queues.values()].map((q) => q.busy).filter(Boolean);
        if (!busy.length) return;
        await Promise.allSettled(busy);
      }
    },
  };
}

module.exports = { recoveryStore, readCopy, MAGIC };
