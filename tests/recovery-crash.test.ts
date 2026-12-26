// Real crashes for the desktop recovery files: a child process writes two windows' copies through the shipped code
// (electron/recovery-store.cjs) and is killed with SIGKILL at random moments. Each relaunch must read back, for every
// window, exactly a copy that was written, and no older than the newest the store said was on disk. Some runs make
// the folder read-only partway, damage the side copy after the kill, or put back a stale one beside a newer plain copy,
// are killed between an undo's plain copy (the same bytes as the one before) and its side copy going, or can't remove
// side copies at all (each in every sixth run); every sixth is killed the moment a temp file shows.
// RECOVERY_KILLS sets the number of kills (default 24); RECOVERY_FULL_DISK=1 adds runs on a nearly full disk image
// (macOS, hdiutil).
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const req = createRequire(import.meta.url);
const { recoveryStore } = req('../electron/recovery-store.cjs');
const { copyOf, undoOf, whichCopy, SLOTS } = req('./recovery-crash-child.cjs') as {
  copyOf: (seed: number, run: number, slot: string, k: number, big?: number) => { bytes: Buffer };
  undoOf: (k: number) => number;
  whichCopy: (text: string) => { seed: number; run: number; slot: string; k: number } | null;
  SLOTS: string[];
};
const CHILD = req.resolve('./recovery-crash-child.cjs');
const KILLS = Number(process.env.RECOVERY_KILLS) || 24;
type Mode = 'plain' | 'readonly' | 'damage' | 'stale' | 'midwrite' | 'between' | 'rmfail';
const MODES: Mode[] = ['plain', 'plain', 'readonly', 'damage', 'stale'];
const SIXTHS: Record<number, Mode> = { 1: 'midwrite', 3: 'between', 5: 'rmfail' }; // run % 6 -> mode
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 2 ** 32; };
}
const fileOf = (dir: string, slot: string) => path.join(dir, slot ? `recovery-${slot}.json` : 'recovery.json');
/** Where the kill landed, from what it left. */
function landing(dir: string): string[] {
  const seen: string[] = [];
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.tmp')) seen.push(f.includes('.gz') ? 'mid side copy' : 'mid plain copy');
  for (const slot of SLOTS) {
    const p = fileOf(dir, slot);
    if (!fs.existsSync(`${p}.gz`) || !fs.existsSync(p)) continue;
    const named = fs.readFileSync(`${p}.gz`).subarray(0, 200).toString('latin1').split('\n')[0].split(' ')[2];
    const plain = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    const marker = path.join(dir, '..', 'between');
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === slot) seen.push('stopped beside a side copy made against the same bytes');
    else if (named !== plain) seen.push('stale side copy left');
  }
  return seen.length ? seen : ['between writes'];
}

async function crashRuns(base: string, dir: string, kills: number, seed: number, modes: Mode[], sixths: Record<number, Mode>, big = 1) {
  const r = rng(seed), tally: Record<string, number> = {};
  const carried = new Map<string, string>(SLOTS.map((s) => [s, ''])); // what each window's files held before this run
  const acks = path.join(base, 'acks'), failures = new Set<string>();
  for (let run = 1; run <= kills; run++) {
    const mode: Mode = sixths[run % 6] ?? modes[Math.floor(r() * modes.length)];
    const between = path.join(base, 'between');
    fs.rmSync(between, { force: true });
    const child = spawn(process.execPath, [CHILD, dir, String(seed), String(run), String(big), mode], { stdio: 'ignore' });
    const exited = new Promise((res) => child.once('exit', res));
    const life = 60 + Math.floor(r() * 500);
    let snapshot: Buffer | null = null;
    if (mode === 'readonly') { await sleep(Math.floor(life * r())); fs.chmodSync(dir, 0o555); }
    if (mode === 'stale') { await sleep(Math.floor(life * 0.6)); try { snapshot = fs.readFileSync(`${fileOf(dir, '')}.gz`); } catch { /* none yet */ } }
    if (mode === 'midwrite') {
      const until = Date.now() + 10_000;
      while (Date.now() < until && !fs.readdirSync(dir).some((f) => f.endsWith('.tmp'))) await new Promise((res) => setImmediate(res));
    } else if (mode === 'between' || mode === 'rmfail') { // till it stops beside a side copy made against the same bytes
      const until = Date.now() + 10_000;
      while (Date.now() < until && !fs.existsSync(between)) await sleep(1);
    } else await sleep(life * 0.5);
    child.kill('SIGKILL');
    await exited;
    fs.chmodSync(dir, 0o755);
    for (const l of landing(dir)) tally[l] = (tally[l] ?? 0) + 1;
    tally[mode] = (tally[mode] ?? 0) + 1;

    const acked = new Map<string, number>(), clears = new Map<string, number[]>(SLOTS.map((sl) => [sl, []]));
    const undos = new Map<string, number[]>(SLOTS.map((sl) => [sl, []]));
    for (const line of fs.existsSync(acks) ? fs.readFileSync(acks, 'utf8').split('\n') : []) {
      const [ackRun, slot, k, failed] = line.split(' ');
      if (Number(ackRun) !== run) continue;
      if (!failed) tally['highest copy acknowledged'] = Math.max(tally['highest copy acknowledged'] ?? 0, Number(k));
      if (failed === 'clearing') clears.get(slot)!.push(Number(k));
      else if (failed === 'undo') undos.get(slot)!.push(Number(k));
      else if (failed) failures.add(line); else acked.set(slot, Math.max(acked.get(slot) ?? 0, Number(k)));
    }
    const plainOf = (slot: string) => { try { return fs.readFileSync(fileOf(dir, slot), 'utf8'); } catch { return ''; } };
    // stopped with a plain copy just written beside a side copy made against the same bytes: that plain copy is the newest
    const stoppedAt = fs.existsSync(between) ? fs.readFileSync(between, 'utf8') : null, newestPlain = stoppedAt === null ? null : plainOf(stoppedAt);
    /** A copy written in this run, at or after the newest on disk, or what was there before if none was. */
    const check = (slot: string, text: string, where: string, newest = acked.get(slot) ?? 0) => {
      const why = `seed ${seed}, run ${run} (${mode}), window "${slot}", ${where}`;
      if (slot === stoppedAt) expect(text === newestPlain, `${why}: read copy ${whichCopy(text)?.k}, not ${whichCopy(newestPlain!)?.k} just written`).toBe(true);
      if (text === '') { // a clearing sent at or after the newest copy on disk, or nothing yet
        const cleared = clears.get(slot)!.some((k) => k >= newest);
        expect(newest === 0 ? carried.get(slot) === '' || cleared : cleared, `${why}: nothing read, though copy ${newest} was acknowledged (before: ${whichCopy(carried.get(slot)!)?.k ?? 'none'})`).toBe(true);
        return;
      }
      const c = whichCopy(text);
      expect(c, why).not.toBeNull();
      if (c!.run !== run) { expect(newest, why).toBe(0); expect(text, why).toBe(carried.get(slot)); return; }
      expect([c!.seed, c!.slot], why).toEqual([seed, slot]);
      // copy k itself, or an undo back to it sent at or after the newest on disk
      const undone = undos.get(slot)!.some((u) => u >= newest && undoOf(u) === c!.k);
      expect(c!.k >= newest || undone, `${why}: copy ${c!.k} read, though copy ${newest} was acknowledged`).toBe(true);
      expect(text === copyOf(seed, run, slot, c!.k, big).bytes.toString('utf8'), `${why}: copy ${c!.k} read back changed`).toBe(true);
    };

    const p = fileOf(dir, '');
    if (mode === 'damage' && fs.existsSync(`${p}.gz`)) {
      const side = fs.readFileSync(`${p}.gz`), how = Math.floor(r() * 4);
      fs.writeFileSync(`${p}.gz`, how === 0 ? side.subarray(0, Math.floor(side.length * r())) : how === 1 ? Buffer.alloc(side.length) : how === 2 ? Buffer.from('garbage\n\u0000') : Buffer.concat([Buffer.alloc(512), side]));
      const text = recoveryStore(dir).read('');
      expect(text, `seed ${seed}, run ${run}: damaged side copy gives the plain one`).toBe(plainOf(''));
      // the plain copy, older than the side copy was: a real copy, byte for byte, though maybe older than acknowledged
      const c = whichCopy(text);
      if (text) expect(c && text === copyOf(c.seed, c.run, '', c.k, big).bytes.toString('utf8'), `seed ${seed}, run ${run}: a real copy`).toBe(true);
    } else {
      const text = recoveryStore(dir).read('');
      check('', text, 'own window');
      if (mode === 'stale' && snapshot && fs.existsSync(p)) { // a kill between a new plain copy's rename and the old side copy going
        fs.writeFileSync(`${p}.gz`, snapshot);
        expect(recoveryStore(dir).read(''), `seed ${seed}, run ${run}: stale side copy`).toSatisfy((t: string) => t === text || whichCopy(t)?.run === run && t === copyOf(seed, run, '', whichCopy(t)!.k, big).bytes.toString('utf8'));
      }
    }
    carried.set('', recoveryStore(dir).read(''));
    // the other window closed or crashed with it: the next launch's only window picks it up, files and all
    const orphans = recoveryStore(dir).orphans('') as string[];
    expect(orphans.length, `seed ${seed}, run ${run}: orphans`).toBeLessThanOrEqual(1);
    check('w2', orphans[0] ?? '', 'orphan pickup');
    expect(fs.readdirSync(dir).filter((f) => /^recovery-.+\.json(\.gz)?$/.test(f)), 'picked up and cleared').toEqual([]);
    carried.set('w2', '');
  }
  tally['failed writes'] = failures.size;
  const fallbacks = path.join(base, 'fallbacks');
  tally['side copies after a plain copy didn\'t fit'] = fs.existsSync(fallbacks) ? fs.readFileSync(fallbacks, 'utf8').split('\n').filter(Boolean).length : 0;
  return tally;
}

describe('recovery files killed mid-write', () => {
  it(`come back exact and no older than acknowledged, over ${KILLS} kills of two windows writing at once`, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-reccrash-')), dir = path.join(base, 'userData');
    fs.mkdirSync(dir);
    try {
      const tally = await crashRuns(base, dir, KILLS, Number(process.env.RECOVERY_SEED) || 1, MODES, SIXTHS);
      if (process.env.RECOVERY_TALLY) fs.writeFileSync(process.env.RECOVERY_TALLY, JSON.stringify(tally));
      expect((tally['mid plain copy'] ?? 0) + (tally['mid side copy'] ?? 0)).toBeGreaterThan(0); // some kills landed mid-write
      expect(tally['stopped beside a side copy made against the same bytes']).toBeGreaterThan(0); // and after an undo's plain copy
    } finally {
      fs.chmodSync(dir, 0o755);
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 30_000 + KILLS * 2_000);

  it.runIf(process.env.RECOVERY_FULL_DISK === '1' && process.platform === 'darwin')('on a disk that fills up', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'falcon-recfull-')), dir = path.join(base, 'userData'), img = path.join(base, 'small.dmg');
    fs.mkdirSync(dir);
    execFileSync('hdiutil', ['create', '-size', '12m', '-fs', 'HFS+', '-volname', 'falconfull', img], { stdio: 'ignore' });
    execFileSync('hdiutil', ['attach', img, '-nobrowse', '-mountpoint', dir], { stdio: 'ignore' });
    try {
      const free = () => Number(execFileSync('df', ['-k', dir]).toString().trim().split('\n')[1].split(/\s+/)[3]) * 1024;
      fs.writeFileSync(path.join(dir, 'filler'), Buffer.alloc(Math.max(0, free() - 2_600_000))); // room for a copy of each window, not always for its temp file
      const tally = await crashRuns(base, dir, KILLS, Number(process.env.RECOVERY_SEED) || 2, ['plain'], { 1: 'midwrite' }, 2);
      if (process.env.RECOVERY_TALLY) fs.writeFileSync(`${process.env.RECOVERY_TALLY}.full`, JSON.stringify({ ...tally, freeAfter: free() }));
      expect(tally['failed writes']).toBeGreaterThan(0); // the disk did fill up
      expect(tally['side copies after a plain copy didn\'t fit']).toBe(0); // after a failed plain copy, the next is plain, as main
    } finally {
      execFileSync('hdiutil', ['detach', dir, '-force'], { stdio: 'ignore' });
      fs.rmSync(base, { recursive: true, force: true });
    }
  }, 60_000 + KILLS * 3_000);
});
