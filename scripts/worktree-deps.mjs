// Fill a new worktree's node_modules: node scripts/worktree-deps.mjs
// Copies it from another worktree that has exactly this package-lock.json installed, as an APFS clone: files share their
// disk blocks until one of them changes, so it takes seconds and a few MB instead of a 700 MB install. With no match, npm ci.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const here = path.join(root, 'node_modules');
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;

/** Does this node_modules hold just what our lockfile asks for? npm notes what it installed in .package-lock.json; each
 *  package's own package.json is read too, as an install under way or cut short leaves an old note beside missing files. */
function matches(dir) {
  const json = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  try {
    const got = json('.package-lock.json').packages;
    return !fs.lstatSync(dir).isSymbolicLink()
      && Object.entries(got).every(([k, p]) => lock[k]?.version === p.version && lock[k].integrity === p.integrity
        && json(`${k.slice('node_modules/'.length)}/package.json`).version === p.version)
      && Object.entries(lock).every(([k, p]) => !k || got[k] || p.optional || p.devOptional);
  } catch { return false; }
}

if (fs.existsSync(here)) {
  if (matches(here)) { console.log('node_modules is already up to date'); process.exit(); }
  console.error('node_modules is here but does not match package-lock.json: run npm ci');
  process.exit(1);
}
const trees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: root, encoding: 'utf8' })
  .split('\n').filter((l) => l.startsWith('worktree ')).map((l) => path.join(l.slice(9), 'node_modules'));
const sources = process.platform === 'darwin' ? trees.filter((d) => d !== here && matches(d)) : [];
const from = sources.find((d) => fs.existsSync(path.join(d, 'electron/path.txt'))) ?? sources[0]; // one with Electron's own download, if any
const part = `${here}.part`; // renamed when whole, so a copy cut short is never taken for an install
fs.rmSync(part, { recursive: true, force: true });
if (from) execFileSync('cp', ['-cR', from, part], { stdio: 'inherit' });
if (from && matches(part) && matches(from)) { // checked again: npm may have been at work in there during the copy
  for (const cache of ['.vite', '.vitest-cache', '.cache']) fs.rmSync(path.join(part, cache), { recursive: true, force: true });
  fs.renameSync(part, here);
  console.log(`cloned node_modules from ${path.dirname(from)}`);
} else {
  fs.rmSync(part, { recursive: true, force: true });
  console.log('no worktree has this package-lock.json installed: npm ci');
  execFileSync('npm', ['ci'], { cwd: root, stdio: 'inherit' });
}
