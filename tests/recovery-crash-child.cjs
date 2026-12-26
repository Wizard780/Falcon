'use strict';
// Run by tests/recovery-crash.test.ts and killed at random moments: two windows' copies written as fast as the
// shipped code (electron/recovery-store.cjs) takes them, each one noted in `acks` only once the store says it's on
// disk. Copies are made from (seed, run, slot, k), so the test can make any of them again to compare. Every seventh
// is an undo: the same bytes as the copy that started its run of edits (often the plain copy on disk), sent as the
// page goes away. Modes: 'between' stops at removing a side copy made against a plain copy with the bytes just
// written again, so the test kills it there; 'rmfail' can't remove side copies at all, and stops once an undo is on
// disk beside one. Either way the window's name goes in ../between: its plain copy is the newest written.
const fs = require('node:fs');
const path = require('node:path');

const PICS = ['A', 'B', 'C'].map((c) => `,"media":["data:image/png;base64,${c.repeat(150_000)}"]`);
const WORDS = ['warming ', 'nato ', 'é ', '世界 ', '🪶 ', 'deterrence ', '"\\" '];
const SLOTS = ['', 'w2'];
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
}
const chunks = new Map();
/** About `n` characters of words, the same every time for a seed. */
function words(seed, n) {
  if (!chunks.has(seed)) { const r = rng(seed); chunks.set(seed, Array.from({ length: 4000 }, () => WORDS[Math.floor(r() * WORDS.length)]).join('')); }
  const c = chunks.get(seed);
  return c.repeat(Math.ceil(n / c.length)).slice(0, n);
}
/** The copy an undo at k goes back to, or 0 when k isn't one. */
function undoOf(k) {
  const j = Math.max(7 * Math.floor(k / 7), 9 * Math.floor(k / 9)); // where its words, or its picture, last changed
  return k % 7 === 6 && k % 31 !== 0 && j > 0 && j < k && j % 31 !== 0 ? j : 0;
}
/** Copy k of a slot in a run: its bytes and how it's sent; every 31st clears the file. */
function copyOf(seed, run, slot, k, big = 1) {
  if (k % 31 === 0) return { bytes: Buffer.alloc(0), opts: {} };
  if (undoOf(k)) { const c = copyOf(seed, run, slot, undoOf(k), big); return { bytes: c.bytes, opts: { ...c.opts, final: true } }; }
  const era = Math.floor(k / 7), pic = PICS[(seed + Math.floor(k / 9) + SLOTS.indexOf(slot)) % PICS.length];
  const head = `[{"seed":${seed},"run":${run},"slot":"${slot}","k":${k},"t":"${words(seed * 7 + k, Math.round((200_000 + ((k * 7919) % 300_000)) * big))}"}`;
  const tail = `,"more":${k}}]`;
  const bytes = Buffer.from(head + pic + tail, 'utf8'), from = Buffer.byteLength(head);
  return { bytes, opts: { shape: `S${era}`, final: k % 13 === 0, media: [from, from + Buffer.byteLength(pic)] } };
}
/** Which copy a text is, from its first bytes; null when it isn't one. */
function whichCopy(text) {
  const m = /^\[\{"seed":(\d+),"run":(\d+),"slot":"([^"]*)","k":(\d+),/.exec(text);
  return m ? { seed: +m[1], run: +m[2], slot: m[3], k: +m[4] } : null;
}
module.exports = { copyOf, undoOf, whichCopy, SLOTS };

if (require.main === module) {
  const [dir, seed, run, big, mode] = process.argv.slice(2);
  const sha = (b) => require('node:crypto').createHash('sha256').update(b).digest('hex');
  /** Whether the side copy at `gz` names, by its bytes, the plain copy beside it. */
  const namesPlain = (gz) => {
    try { return fs.readFileSync(gz).subarray(0, 200).toString('latin1').split('\n')[0].split(' ')[2] === sha(fs.readFileSync(gz.slice(0, -3))); } catch { return false; }
  };
  const stop = (p) => { fs.writeFileSync(path.join(dir, '..', 'between'), SLOTS.find((sl) => p.endsWith(sl ? `recovery-${sl}.json` : 'recovery.json'))); return new Promise(() => {}); };
  const fsp = fs.promises, rm = fsp.rm, writeFile = fsp.writeFile, rename = fsp.rename;
  // which side copies landed after a plain copy didn't fit (../fallbacks), so the full-disk run shows they happen
  const plainFailed = new Set();
  fsp.writeFile = async (p, ...rest) => {
    try { return await writeFile(p, ...rest); } catch (err) { if (/\.json\.tmp$/.test(String(p)) && err.code === 'ENOSPC') plainFailed.add(String(p).slice(0, -4)); throw err; }
  };
  fsp.rename = async (a, b) => {
    await rename(a, b);
    if (String(b).endsWith('.json')) plainFailed.delete(String(b));
    else if (String(b).endsWith('.gz') && plainFailed.has(String(b).slice(0, -3))) fs.appendFileSync(path.join(dir, '..', 'fallbacks'), `${b}\n`);
  };
  if (mode === 'between' || mode === 'rmfail') fsp.rm = async (p, o) => {
    if (!String(p).endsWith('.gz')) return rm(p, o);
    if (mode === 'rmfail') throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    if (namesPlain(String(p))) return stop(String(p).slice(0, -3)); // the plain copy is in place: the kill comes here
    return rm(p, o);
  };
  const { recoveryStore } = require('../electron/recovery-store.cjs');
  const store = recoveryStore(dir, { big: 0 }), acks = path.join(dir, '..', 'acks'), r = rng(+seed * 1000 + +run);
  let stopped = null;
  (async () => {
    for (let k = 1; ; k++) {
      if (stopped) await stopped;
      const writes = SLOTS.map((slot) => {
        const { bytes, opts } = copyOf(+seed, +run, slot, k, +big || 1);
        if (!bytes.length) fs.appendFileSync(acks, `${run} ${slot} ${k} clearing\n`); // sent: it may be on disk from now on
        if (undoOf(k)) fs.appendFileSync(acks, `${run} ${slot} ${k} undo\n`); // the same
        return store.write(slot, bytes, opts).then((ok) => {
          fs.appendFileSync(acks, `${run} ${slot} ${k}${ok ? '' : ' failed'}\n`);
          const p = path.join(dir, slot ? `recovery-${slot}.json` : 'recovery.json');
          if (mode === 'rmfail' && ok && undoOf(k) && !stopped && namesPlain(`${p}.gz`)) stopped = stop(p);
        });
      });
      if (r() < 0.6) await Promise.all(writes); // otherwise the next copies queue behind these, and may take their place
      if (r() < 0.3) await new Promise((res) => setTimeout(res, Math.floor(r() * 4)));
    }
  })();
}
