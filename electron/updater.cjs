// Updates: check GitHub for a newer release, download its installer in the background (the rail shows
// how far along it is), and install it when the update button in the rail is clicked. Not electron-updater: the Mac build is ad-hoc
// signed, and Squirrel.Mac refuses an update whose signature isn't a Developer ID's, so the Mac swaps
// the app bundle itself. FALCON_UPDATE_FEED points the check at another release JSON (tests).
const { app, BrowserWindow, ipcMain, net, shell } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const run = promisify(execFile);
// app bundles hold app.asar, which Electron's fs treats as a folder and can't delete: rm does it
const rmApp = (p) => run('rm', ['-rf', p]).catch(() => {});
// a test feed must be on this machine: the feed decides what installer runs
const TEST_FEED = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(process.env.FALCON_UPDATE_FEED || '') ? process.env.FALCON_UPDATE_FEED : null;
const FEED = TEST_FEED || 'https://api.github.com/repos/Wizard780/Falcon/releases/latest';
const EVERY = 4 * 60 * 60 * 1000;
const HEADERS = { 'User-Agent': 'Falcon-updater', Accept: 'application/vnd.github+json' };

/** a is a later x.y.z than b */
function newer(a, b) {
  const p = (v) => String(v).replace(/^v/, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** The installer this machine runs: the .dmg for its chip on a Mac, the Setup .exe on Windows. */
function assetFor(assets, platform = process.platform, arch = process.arch) {
  const want = platform === 'darwin' ? (n) => n.endsWith(`-${arch}.dmg`) : platform === 'win32' ? (n) => /^Falcon-Setup-.*\.exe$/.test(n) : () => false;
  return (assets || []).find((a) => want(a.name));
}

// the Mac app bundle this process runs from (.../Falcon.app/Contents/MacOS/Falcon)
const bundle = () => path.resolve(app.getPath('exe'), '../../..');
/** The Mac can swap the bundle in place: not run from the disk image or a quarantined copy macOS moved, and its folder is writable. */
function canSwap() {
  if (process.platform !== 'darwin') return true;
  const b = bundle();
  if (!b.endsWith('.app') || b.startsWith('/Volumes/') || b.includes('/AppTranslocation/')) return false;
  try { fs.accessSync(path.dirname(b), fs.constants.W_OK); return true; } catch { return false; }
}

// what the page shows: null, or { version, date, notes, url, state: 'downloading' | 'ready' | 'installing' | 'error', manual, error, done, total }
let update = null;
let file = null; // the downloaded installer
let pending = null; // the check running now: a click during one waits on it
let fetching = false; // an installer is downloading
const dir = () => path.join(app.getPath('userData'), 'updates');
/** Delete the downloaded versions `keep` says no to. */
const sweep = (keep) => fsp.readdir(dir()).then((names) => Promise.all(names.filter((n) => !keep(n))
  .map((n) => fsp.rm(path.join(dir(), n), { recursive: true, force: true })))).catch(() => {});
function publish(next) {
  update = next;
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('falcon:update', update);
}

// no-store: the HTTP cache would write a second copy of every installer to disk
const get = (url, ms, headers = { 'User-Agent': HEADERS['User-Agent'] }) => net.fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(ms) });
async function json(url) {
  const r = await get(url, 5_000, HEADERS); // a check that can't answer by now says so, instead of spinning
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}

// A download gets 20 minutes, as it always had, and then as long as bytes keep coming: slow wifi can take an hour over
// an installer. Only silence past both limits ends it. A test feed may shorten them.
const IDLE = (TEST_FEED && Number(process.env.FALCON_UPDATE_IDLE_MS)) || 60_000;
const WHOLE = TEST_FEED && process.env.FALCON_UPDATE_WHOLE_MS !== undefined ? Number(process.env.FALCON_UPDATE_WHOLE_MS) : 20 * 60_000;
// a partial is continued this many times at most, and twice at most from the same byte, then downloaded whole: a connection
// that breaks every resume can't hold an update back more than a few checks longer than plain requests would
const MAX_RESUMES = 4, MAX_STUCK = 2;
// an ETag If-Range can use: a strong one, and nothing a damaged note could slip into a header
const strong = (tag) => typeof tag === 'string' && /^"[\x21\x23-\x7e]{1,200}"$/.test(tag);
/** Throw a partial download away, with the note saying which release it is. */
const discard = (part) => Promise.all([part, part + '.json'].map((f) => fsp.rm(f, { force: true }))).catch(() => {});

// Streams the installer to `part`. A download that breaks off or goes quiet keeps what came, and `part`.json beside it
// says which release that is (checksum, size, and the server's ETag), so the next try asks only for the rest (Range).
// Anything else unexpected (an HTTP error, a range that doesn't line up, a full disk) throws the partial away, as before.
// Returns whether it continued an earlier try's bytes; the caller checks the whole file either way.
async function download(url, part, want, size, onBytes) {
  const saved = await fsp.readFile(part + '.json', 'utf8').then(JSON.parse).catch(() => null);
  const have = await fsp.stat(part).then((s) => s.size, () => 0);
  const ok = size > 0 && saved?.sha === want && saved.size === size && have > 0 && have <= size;
  if (ok && have === size) return true;
  // The note counts each resume before it's sent: Falcon may quit before the resume gets anywhere. Out of tries, or a note
  // that can't be written: a plain download
  const resumes = (saved?.resumes || 0) + 1, stuck = (saved?.at === have ? saved.stuck || 0 : 0) + 1;
  const from = ok && resumes <= MAX_RESUMES && stuck <= MAX_STUCK
    && await fsp.writeFile(part + '.json', JSON.stringify({ ...saved, resumes, stuck, at: have })).then(() => true, () => false) ? have : 0;
  if (!from) await discard(part); // also none, from another release, from an older Falcon, or longer than the file
  // retry: a Range request the server refuses (416, any HTTP error, or a Content-Range that doesn't line up) starts over
  // at once with a plain request, which is all main ever sends
  const bad = (msg) => Object.assign(new Error(msg), { drop: true, retry: from > 0 });
  const headers = { 'User-Agent': HEADERS['User-Agent'] };
  if (from) {
    headers.Range = `bytes=${from}-`;
    if (strong(saved.etag)) headers['If-Range'] = saved.etag; // the release changed under the same name: the server sends it whole (200)
  }
  const ctl = new AbortController();
  let idle;
  const end = Date.now() + WHOLE;
  const wait = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ctl.abort(new Error(`no data for ${IDLE / 1000} s`)), Math.max(IDLE, end - Date.now()));
    idle.unref?.();
  };
  // at: bytes in the partial now. A 200 starts it again at 0
  let disk = false, at = from, append = false, restarted = false;
  wait(); // covers the wait for the headers too
  try {
    const r = await net.fetch(url, { headers, cache: 'no-store', signal: ctl.signal });
    if (!r.ok || !r.body) throw bad(`HTTP ${r.status} for ${url}`);
    if (r.status === 206 && from) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get('content-range') || '');
      if (!m || +m[1] !== from || +m[2] !== size - 1 || +m[3] !== size) throw bad(`unexpected range for ${url}`);
      append = true;
      onBytes(at);
    } else { // the whole file, from the start: a plain request's reply (taken as main takes it), a server that ignores Range, or a changed release
      at = 0;
      restarted = from > 0;
      const etag = r.headers.get('etag');
      // a 200 to a Range request: this connection can't resume, so the next try is plain
      const note = JSON.stringify({ sha: want, size, ...(strong(etag) ? { etag } : {}), ...(restarted ? { resumes: MAX_RESUMES } : {}) });
      if (size) await fsp.writeFile(part + '.json', note).catch(() => {}); // without it the next try just can't resume
    }
    // pipeline passes a network error on to the file too: only an error the file raised first is the disk's
    const src = Readable.fromWeb(r.body);
    let netErr = false;
    src.once('error', () => { netErr = true; });
    const out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
    out.once('error', () => { if (!netErr) disk = true; });
    let long = false;
    const tap = new Transform({ transform(chunk, _enc, done) {
      wait();
      at += chunk.length;
      if (size && at > size) { long = true; done(new Error(`download is longer than ${size} bytes`)); return; }
      onBytes(at);
      done(null, chunk);
    } });
    await pipeline(src, tap, out).catch((e) => { if (long) e.drop = true; throw e; });
    return append; // only bytes kept from an earlier try make it a resume
  } catch (e) {
    // A dropped or silent connection keeps its bytes for the next try. The next check asks for the whole file, as main
    // does, when resuming can't work here: a 200 to a Range request, or a partial already resumed MAX_RESUMES times
    if (e.drop || disk || restarted || (from && resumes >= MAX_RESUMES)) await discard(part);
    throw e;
  } finally { clearTimeout(idle); }
}

/** The SHA-256 of a file on disk, or null if it isn't there. */
async function shaOf(p) {
  const hash = crypto.createHash('sha256');
  try { for await (const chunk of fs.createReadStream(p)) hash.update(chunk); } catch { return null; }
  return hash.digest('hex');
}

/** The SHA-256 SHA256SUMS.txt lists for this file name (sha256sum format), or null. */
function sumFor(text, name) {
  for (const line of text.split(/\r?\n/)) {
    const [sha, file] = line.trim().split(/\s+/);
    if (file && file.replace(/^\*/, '') === name) return sha.toLowerCase();
  }
  return null;
}

// Each version downloads into its own folder, so a later check never touches the installer the
// button points at; the folder only gets the installer once its download is whole and checked.
let swept = null; // the startup cleanup: installers for this version or older
/** 'ready' (an update is downloading or downloaded: onUpdate says which), 'none' (this is the latest), or 'failed' (offline, rate-limited). */
function check() {
  return (pending ??= look().finally(() => { pending = null; }));
}
async function look() {
  if (update?.state === 'installing') return 'ready';
  try {
    await swept;
    const rel = await json(FEED);
    const version = String(rel.tag_name || '').replace(/^v/, '');
    if (rel.draft || rel.prerelease || !newer(version, app.getVersion())) return update ? 'ready' : 'none';
    if (fetching || (update && !newer(version, update.version))) return 'ready'; // this one (or a later one) is already here or on its way
    const asset = assetFor(rel.assets);
    const sums = (rel.assets || []).find((a) => a.name === 'SHA256SUMS.txt');
    if (!asset || !sums) return update ? 'ready' : 'none'; // no installer for this machine, or nothing to check it against
    const info = { version, date: rel.published_at, notes: rel.body || '', url: rel.html_url, manual: !canSwap() };
    if (!update) publish({ ...info, state: 'downloading', done: 0, total: asset.size }); // an older one that's ready stays ready until this one is
    fetching = true;
    void fetchInstaller(info, asset, sums).finally(() => { fetching = false; }); // the check is over: the rail takes it from here
    return 'ready';
  } catch (e) {
    console.error('[falcon] update check failed:', e.message); // offline, rate-limited: try again next time
    return update ? 'ready' : 'failed';
  }
}

async function fetchInstaller(info, asset, sums) {
  const to = path.join(dir(), info.version, asset.name);
  try {
    const r = await get(sums.browser_download_url, 30_000);
    const want = r.ok ? sumFor(await r.text(), asset.name) : null;
    if (!want) throw new Error(`no checksum for ${asset.name}`);
    // integrity (a whole, uncorrupted download), not authenticity: both files come from the same release
    if (await shaOf(to) !== want) { // an earlier launch may already have it
      await fsp.mkdir(path.dirname(to), { recursive: true });
      // only the latest release is wanted: other versions' partials go (the ready one the button points at stays)
      await sweep((n) => n === info.version || (!!file && n === path.basename(path.dirname(file))));
      let shown = 0;
      const onBytes = (done) => {
        if (update?.state !== 'downloading' || Date.now() - shown < 250) return;
        shown = Date.now();
        publish({ ...update, done });
      };
      const part = to + '.part';
      for (let clean = false; ; clean = true) { // an earlier try's bytes that don't check out start over, once
        let resumed;
        try { resumed = await download(asset.browser_download_url, part, want, asset.size, onBytes); } catch (e) {
          if (e.retry && !clean) continue;
          throw e;
        }
        // the whole file on disk, checked before it's ever offered or opened
        const size = (await fsp.stat(part)).size;
        const wrong = asset.size && size !== asset.size ? `download was ${size} bytes, expected ${asset.size}`
          : await shaOf(part) !== want ? `checksum mismatch for ${asset.name}` : null;
        if (!wrong) break;
        await discard(part);
        if (resumed && !clean) continue;
        throw new Error(wrong);
      }
      await fsp.rm(part + '.json', { force: true }).catch(() => {});
      await fsp.rename(part, to);
    }
    if (update?.state === 'installing') return; // an older one is going in now; this one waits for next launch
    file = to;
    publish({ ...info, state: 'ready' });
    void sweep((n) => n === info.version);
  } catch (e) {
    console.error('[falcon] update download failed:', e.message); // the next check continues or starts it over
    if (update?.state === 'downloading') publish(null);
  }
}

// Mac: copy the new app out of the disk image next to this one, check its signature, swap the two
async function swapMac() {
  const b = bundle(), parent = path.dirname(b);
  const mnt = await fsp.mkdtemp(path.join(path.dirname(file), 'mnt-'));
  const staged = path.join(parent, '.Falcon-update.app'), old = path.join(parent, '.Falcon-old.app');
  await rmApp(staged);
  await rmApp(old);
  // -noverify: its SHA-256 was checked when it downloaded, and verifying again takes seconds
  await run('hdiutil', ['attach', '-noverify', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, file]);
  try {
    const src = (await fsp.readdir(mnt)).find((n) => n.endsWith('.app'));
    if (!src) throw new Error('no app in the disk image');
    await run('ditto', [path.join(mnt, src), staged]);
  } finally { await run('hdiutil', ['detach', mnt, '-force']).catch(() => {}); }
  await run('codesign', ['--verify', '--deep', '--strict', staged]);
  // a running app keeps its open files, so the bundle can move out from under it
  await fsp.rename(b, old);
  try { await fsp.rename(staged, b); } catch (e) { await fsp.rename(old, b); throw e; }
  await rmApp(old); // start() sweeps up anything left
}

// version: what the user agreed to. A later one may have replaced it while the dialog was up: the rail shows that one, to ask again
async function install(version) {
  if (!update || !file || update.version !== version || update.state === 'installing' || update.state === 'downloading') return;
  if (update.manual) { await shell.openPath(file); return; } // the user drags it in from the disk image
  publish({ ...update, state: 'installing', error: undefined });
  try {
    // the next launch reopens every open file, Restore open files or not. Written now and in a file, not
    // browser storage (it reaches disk late) or argv (on Windows the installer opens Falcon, not us)
    const mark = () => fs.writeFileSync(marker(), '');
    if (process.platform === 'darwin') {
      await swapMac();
      mark();
      app.relaunch();
    } else {
      mark(); // before the installer starts: it closes Falcon itself
      // the NSIS installer: silent, as an update, and it opens Falcon again when it's done
      const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' });
      await new Promise((res, rej) => { child.once('spawn', res); child.once('error', rej); }); // blocked or missing: stay open
      child.unref();
    }
    globalThis.falconSkipUnloadGuard = true; // the page already asked about unsaved documents
    app.quit();
  } catch (e) {
    fs.rmSync(marker(), { force: true }); // still open: a later launch is an ordinary one
    publish({ ...update, state: 'error', error: e.message });
  }
}

const marker = () => path.join(app.getPath('userData'), 'just-updated');
/** This launch follows an update's restart. Asked once: the marker goes as it's read. */
function justUpdated() {
  try { fs.rmSync(marker()); return true; } catch { return false; }
}

function start() {
  // what an interrupted Mac swap left beside the app
  if (process.platform === 'darwin' && app.isPackaged) for (const n of ['.Falcon-update.app', '.Falcon-old.app']) void rmApp(path.join(path.dirname(bundle()), n));
  // an installer for a later version stays: if it's still the latest, the next check won't download it again
  swept = sweep((n) => newer(n, app.getVersion()));
  ipcMain.handle('falcon:update-get', () => update);
  ipcMain.handle('falcon:update-install', (_e, version) => install(version));
  ipcMain.handle('falcon:update-check', () => check()); // the button in the rail, when no update waits
  // packaged builds only (dev and test runs never update themselves), unless a test feed is set
  const feed = !!TEST_FEED;
  if (!feed && (!app.isPackaged || process.env.FALCON_HEADLESS === '1')) return;
  setTimeout(check, feed ? 500 : 10_000);
  setInterval(check, EVERY).unref?.();
}

module.exports = { start, justUpdated, newer, assetFor, sumFor };
