'use strict';
// Run by tests/recovery-crash.test.ts and killed at random moments: two windows' copies written as fast as the
// shipped code (electron/recovery-store.cjs) takes them, each one noted in `acks` only once the store says it's on
// disk. Copies are made from (seed, run, slot, k), so the test can make any of them again to compare.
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
/** Copy k of a slot in a run: its bytes and how it's sent; every 31st clears the file. */
function copyOf(seed, run, slot, k, big = 1) {
  if (k % 31 === 0) return { bytes: Buffer.alloc(0), opts: {} };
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
module.exports = { copyOf, whichCopy, SLOTS };

if (require.main === module) {
  const [dir, seed, run, big] = process.argv.slice(2);
  const { recoveryStore } = require('../electron/recovery-store.cjs');
  const store = recoveryStore(dir), acks = path.join(dir, '..', 'acks'), r = rng(+seed * 1000 + +run);
  (async () => {
    for (let k = 1; ; k++) {
      const writes = SLOTS.map((slot) => {
        const { bytes, opts } = copyOf(+seed, +run, slot, k, +big || 1);
        if (!bytes.length) fs.appendFileSync(acks, `${run} ${slot} ${k} clearing\n`); // sent: it may be on disk from now on
        return store.write(slot, bytes, opts).then((ok) => fs.appendFileSync(acks, `${run} ${slot} ${k}${ok ? '' : ' failed'}\n`));
      });
      if (r() < 0.6) await Promise.all(writes); // otherwise the next copies queue behind these, and may take their place
      if (r() < 0.3) await new Promise((res) => setTimeout(res, Math.floor(r() * 4)));
    }
  })();
}
