'use strict';
// Crash-recovery files for docs too big for the page's localStorage (main.cjs hands the page's copies here). No
// Electron in this file, so tests run this exact code, killed at random moments.
//
// recovery.json (recovery-<slot>.json for other windows) is the plain JSON copy every version of Falcon reads, written
// whole through a temp file and a rename, exactly as main does. That is what happens unless every one of these holds,
// when the copy goes to recovery.json.gz beside it instead, gzipped and with the plain copy's pictures left out:
// the copy is big (BIG), this run wrote the plain copy and it is still the file on disk, the docs and their pictures
// are the same as in it, it is under ten minutes old, the page isn't going away (`final`), the copy hasn't shrunk to
// under half of it, and the disk has many times (ROOM) the room every window's plain copy and its temp file need.
// A side copy that can't be written for any reason means the plain copy is written at once. The side copy's first
// line names the plain copy it was made against, by SHA-256 and by the file itself (inode and modified time, new with
// every write, as each goes through a rename), so a later plain copy, even with the same bytes, never reads with an
// old one. Inside the gzip, where the pictures sit in each. Reading puts them back, and takes the plain copy alone if
// anything about the side copy is off: no match, cut short (gzip checks its own length and CRC), damaged, or from
// somewhere else. Only the newest copy waits while one is written.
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
// a side copy only for copies this big, and only with this many times the room the plain copies need
const BIG = 4 * 1024 * 1024, ROOM = 10;
/** The byte range the page says its pictures take, or none: a wrong one only costs size, as both copies are compared. */
function mediaRange(media, length) {
  const [s, e] = Array.isArray(media) ? media : [];
  return Number.isInteger(s) && Number.isInteger(e) && s >= 0 && s <= e && e <= length ? [s, e] : [length, length];
}

/** Which plain copy this is: its bytes, and the file they were written as. */
const plainId = (bytes, st) => `${sha(bytes)} ${st.ino}:${st.mtimeNs}`;
/** The side copy for `bytes` against the plain copy `id`, its pictures [from, to) and this copy's [s, e) left out. */
async function writeSide(p, id, from, to, bytes, s, e) {
  const z = await gzip(Buffer.concat([Buffer.from(`${from} ${to} ${s}\n`, 'latin1'), bytes.subarray(0, s), bytes.subarray(e)]), { level: 1 });
  await replace(sideOf(p), Buffer.concat([Buffer.from(`${MAGIC} ${id}\n`, 'latin1'), z]));
}
/**
 * The copy in `p` (with its side copy, when that one belongs to it), as text. Throws when there's no file, and with
 * `strict` when there is a side copy that can't be read (rather than none, or one that doesn't belong).
 */
function readCopy(p, strict = false) {
  const fd = fsSync.openSync(p, 'r');
  let plain, st;
  try { st = fsSync.fstatSync(fd, { bigint: true }); plain = fsSync.readFileSync(fd); } finally { fsSync.closeSync(fd); }
  let side;
  try { side = fsSync.readFileSync(sideOf(p)); } catch (err) {
    if (strict && err.code !== 'ENOENT') throw err;
    return plain.toString('utf8');
  }
  try {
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

/** `big`: the smallest copy that may go beside the plain one (tests lower it). */
function recoveryStore(dir, { big = BIG } = {}) {
  const file = (slot = '') => path.join(dir, slot ? `recovery-${slot}.json` : 'recovery.json');
  const queues = new Map(); // slot -> { next, busy, base: the plain copy this run put on disk, or null; size: its last copy's }
  const queue = (slot) => {
    if (!queues.has(slot)) queues.set(slot, { next: null, busy: null, base: null, size: 0 });
    return queues.get(slot);
  };

  /** Whether this copy can go beside the plain copy rather than replace it (see the top of this file). */
  async function sideOk(p, q, op, bytes, media) {
    const base = q.base, age = base ? Date.now() - base.at : -1; // (a clock set back: no telling)
    if (!base || op.final || typeof op.shape !== 'string' || op.shape !== base.shape || !(age >= 0 && age < PLAIN_EVERY_MS)) return false;
    if (bytes.length < big || bytes.length * 2 < base.size || sha(media) !== base.media) return false;
    try {
      const st = await fs.stat(p, { bigint: true });
      if (`${st.ino}:${st.mtimeNs}` !== base.file) return false; // gone, or not the one this run wrote
      const { bavail, bsize } = await fs.statfs(dir);
      const need = [...queues.values()].reduce((t, x) => t + 2 * (x === q ? Math.max(x.size, bytes.length) : x.size), 0);
      return Number(bavail) * Number(bsize) >= ROOM * need;
    } catch {
      return false;
    }
  }

  async function land(p, q, op) {
    const bytes = op.bytes;
    if (!bytes.length) { q.base = null; q.size = 0; await fs.rm(p, { force: true }); await fs.rm(sideOf(p), { force: true }); return; }
    const [s, e] = mediaRange(op.media, bytes.length), media = bytes.subarray(s, e), base = q.base;
    if (await sideOk(p, q, op, bytes, media)) {
      try { await writeSide(p, base.id, base.from, base.to, bytes, s, e); return; } catch { /* any trouble: plain, as main */ }
    }
    // as main: the copy whole, through a temp file and a rename
    q.base = null; // until the new plain copy is known to be in place
    await fs.rm(`${sideOf(p)}.tmp`, { force: true }).catch(() => {}); // one a kill left takes room main's doesn't
    await replace(p, bytes);
    q.size = bytes.length;
    const st = await fs.stat(p, { bigint: true });
    q.base = typeof op.shape === 'string' ? { at: Date.now(), id: plainId(bytes, st), file: `${st.ino}:${st.mtimeNs}`, size: bytes.length, shape: op.shape, media: sha(media), from: s, to: e } : null;
    // left behind (a crash first, or it can't be removed), it names the file this one replaced, so it's never read with it
    await fs.rm(sideOf(p), { force: true }).catch(() => {});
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
          const text = readCopy(p, true); // a side copy there but unreadable: both stay for a later try
          const q = queues.get(f.slice('recovery-'.length, -'.json'.length));
          if (q) { q.base = null; q.size = 0; } // that slot's next copy, if it's used again, is plain
          out.push(text);
          fsSync.rmSync(p, { force: true });
          fsSync.rmSync(sideOf(p), { force: true });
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
