// Secrets like API keys live here, in the main process. The page names one ('anthropic') and never
// sees its value: the value is typed into a window main owns, and only main code reads it back.
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NAMES = { anthropic: 'Anthropic API key', openrouter: 'OpenRouter API key' }; // add a provider here
const ok = (id) => typeof id === 'string' && Object.hasOwn(NAMES, id);
const IS_POSIX = process.platform !== 'win32';
const VAULT_MAGIC = Buffer.from('FLC1');
const VAULT_SALT = Buffer.from('falcon-local-vault:v1:app.falcon.editor');
const VAULT_KEY_FILE = '.vault-key';
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const MIN_VAULT_LEN = VAULT_MAGIC.length + IV_LEN + TAG_LEN;

let cachedMacId = '';
/**
 * Hardware + user identity on macOS, kept only in memory and never written to disk.
 * Unsigned / self-signed macOS apps have no Apple TeamIdentifier, so macOS Keychain's
 * partition_id binds to each build's cdhash and prompts for the login password on every update.
 * Binding a per-install 256-bit vault key to IOPlatformUUID + uid avoids Keychain prompts while
 * still keeping secrets encrypted at rest and useless if copied to another machine or user.
 */
function macMachineId() {
  if (cachedMacId) return cachedMacId;
  if (process.platform !== 'darwin') return '';
  try {
    const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 2000 });
    const match = /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]+)"/.exec(out);
    if (!match) return '';
    const u = os.userInfo();
    cachedMacId = `darwin:${match[1]}:${u.uid}:${u.username}`;
    return cachedMacId;
  } catch {
    return '';
  }
}

function ensureSecureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe secrets directory');
  if (IS_POSIX) fs.chmodSync(dir, 0o700);
}

function readNoFollow(filePath) {
  if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error('symlink secret refused');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, flags);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('non-file secret refused');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeAll(fd, buf) {
  for (let off = 0; off < buf.length;) {
    off += fs.writeSync(fd, buf, off, buf.length - off, off);
  }
}

function isRegularFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function writeAtomic(dir, target, buf) {
  ensureSecureDir(dir);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('symlink target refused');
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  const tmp = path.join(dir, `.tmp-${crypto.randomBytes(8).toString('hex')}`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(tmp, flags, 0o600);
    writeAll(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (IS_POSIX) fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}

function readVaultSeed(dir) {
  const keyPath = path.join(dir, VAULT_KEY_FILE);
  const seed = readNoFollow(keyPath);
  if (seed.length !== KEY_LEN) {
    seed.fill(0);
    throw new Error('corrupt vault key');
  }
  if (IS_POSIX) {
    const st = fs.lstatSync(keyPath);
    if ((st.mode & 0o777) !== 0o600) fs.chmodSync(keyPath, 0o600);
  }
  return seed;
}

function loadOrCreateVaultSeed(dir) {
  ensureSecureDir(dir);
  const keyPath = path.join(dir, VAULT_KEY_FILE);
  try {
    return readVaultSeed(dir);
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }
  const seed = crypto.randomBytes(KEY_LEN);
  const tmp = path.join(dir, `.tmp-${crypto.randomBytes(8).toString('hex')}`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(tmp, flags, 0o600);
    writeAll(fd, seed);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (IS_POSIX) fs.chmodSync(tmp, 0o600);
    fs.linkSync(tmp, keyPath);
    fs.rmSync(tmp, { force: true });
    return seed;
  } catch (e) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.rmSync(tmp, { force: true }); } catch {}
    seed.fill(0);
    if (e?.code === 'EEXIST') return readVaultSeed(dir);
    throw e;
  }
}

function deriveVaultKey(seed, machine) {
  return Buffer.from(crypto.hkdfSync('sha256', seed, VAULT_SALT, Buffer.from(machine, 'utf8'), KEY_LEN));
}

const isLocalVaultBlob = (buf) => buf.length >= MIN_VAULT_LEN && buf.subarray(0, VAULT_MAGIC.length).equals(VAULT_MAGIC);

function encryptLocal(value, id, dir, machine) {
  const seed = loadOrCreateVaultSeed(dir);
  let key;
  try {
    key = deriveVaultKey(seed, machine);
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`falcon-secret:v1:${id}`, 'utf8'));
    const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([VAULT_MAGIC, iv, cipher.getAuthTag(), ct]);
  } finally {
    seed.fill(0);
    key?.fill(0);
  }
}

function decryptLocal(blob, id, dir, machine) {
  if (!isLocalVaultBlob(blob)) throw new Error('not a local vault blob');
  const seed = readVaultSeed(dir);
  let key;
  try {
    key = deriveVaultKey(seed, machine);
    const iv = blob.subarray(VAULT_MAGIC.length, VAULT_MAGIC.length + IV_LEN);
    const tag = blob.subarray(VAULT_MAGIC.length + IV_LEN, MIN_VAULT_LEN);
    const ct = blob.subarray(MIN_VAULT_LEN);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`falcon-secret:v1:${id}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } finally {
    seed.fill(0);
    key?.fill(0);
  }
}

function createSecrets({ safeStorage, dir, localKey }) {
  const file = (id) => path.join(dir, `${id}.bin`);
  const resolveMachine = () => {
    if (!localKey) return '';
    try {
      const m = typeof localKey === 'function' ? localKey() : localKey;
      return typeof m === 'string' && m.trim() ? m.trim() : '';
    } catch {
      return '';
    }
  };
  // Decrypting via safeStorage can prompt macOS on every request. Reuse a key only while its encrypted file is unchanged.
  const unlocked = new Map();
  const get = (id) => {
    if (!ok(id)) return '';
    try {
      const encrypted = readNoFollow(file(id));
      const cached = unlocked.get(id);
      if (cached && encrypted.equals(cached.encrypted)) return cached.value;
      const machine = resolveMachine();
      if (isLocalVaultBlob(encrypted)) {
        if (!machine) { unlocked.delete(id); return ''; }
        const value = decryptLocal(encrypted, id, dir, machine);
        if (value) unlocked.set(id, { encrypted, value });
        else unlocked.delete(id);
        return value;
      }
      const value = safeStorage.decryptString(encrypted);
      if (value) {
        // Legacy safeStorage secret on macOS: migrate once into the local vault so Keychain is never needed again.
        if (machine) {
          try {
            const migrated = encryptLocal(value, id, dir, machine);
            writeAtomic(dir, file(id), migrated);
            unlocked.set(id, { encrypted: migrated, value });
            return value;
          } catch {}
        }
        unlocked.set(id, { encrypted, value });
      } else {
        unlocked.delete(id);
      }
      return value;
    } catch {
      unlocked.delete(id);
      return '';
    }
  };
  return {
    /** Main process only. Never send this over IPC. */
    get,
    /** The names that have a value saved: all the page may know. Only checks the files: decrypting would ask the
     * keychain, and macOS shows a password prompt for that just because Settings opened. */
    list: () => Object.keys(NAMES).filter((id) => isRegularFile(file(id))),
    /** False when this machine can't encrypt it: we don't keep secrets in the clear. */
    set(id, value) {
      const v = typeof value === 'string' ? value.trim() : '';
      if (!ok(id) || !v) return false;
      const machine = resolveMachine();
      if (machine) {
        try {
          const encrypted = encryptLocal(v, id, dir, machine);
          writeAtomic(dir, file(id), encrypted);
          unlocked.set(id, { encrypted, value: v });
          return true;
        } catch {
          return false;
        }
      }
      if (!safeStorage.isEncryptionAvailable()) return false;
      try {
        const encrypted = safeStorage.encryptString(v);
        writeAtomic(dir, file(id), encrypted);
        unlocked.set(id, { encrypted, value: v });
        return true;
      } catch {
        return false;
      }
    },
    remove(id) {
      if (!ok(id)) return;
      fs.rmSync(file(id), { force: true });
      unlocked.delete(id);
      if (!Object.keys(NAMES).some((k) => fs.existsSync(file(k)))) {
        fs.rmSync(path.join(dir, VAULT_KEY_FILE), { force: true });
      }
    },
  };
}

/**
 * Asks for a secret in a small window main owns, and resolves with what was typed ('' if it was closed). Only main
 * code gets the value: the page that asked never sees it. `look` is the page's CSS variables, so it matches the app;
 * `note` and `button` change the line under the box and the Save button.
 */
function askSecret({ BrowserWindow, parent, label, note, button, look, show = true }) {
  return new Promise((resolve) => {
    const w = new BrowserWindow({
      parent, modal: !!parent, show: false, width: 460, height: 185, useContentSize: true, resizable: false, minimizable: false, maximizable: false,
      title: label, autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, 'secret-preload.cjs'), contextIsolation: true, sandbox: true },
    });
    let value = '';
    const onSubmit = (e, v) => {
      if (e.sender !== w.webContents) return; // only this window may hand in the value
      value = typeof v === 'string' ? v.trim() : '';
      w.close();
    };
    const { ipcMain } = require('electron');
    ipcMain.on('falcon:secret-submit', onSubmit);
    w.on('closed', () => { ipcMain.off('falcon:secret-submit', onSubmit); resolve(value); });
    // from the page's look, only its colors (CSS variables) and its font: the words in this window are main's
    const style = Object.fromEntries(Object.entries(look && typeof look === 'object' ? look : {}).filter(([k, v]) => (k.startsWith('--') || k === 'font') && typeof v === 'string'));
    w.loadFile(path.join(__dirname, 'secret-prompt.html'), { query: { ...style, label, ...(note ? { note } : {}), ...(button ? { button } : {}) } });
    if (show) w.once('ready-to-show', () => w.show());
  });
}

/** Asks for a secret by name and saves it encrypted. Resolves true if one was saved. */
function promptSecret({ BrowserWindow, parent, secrets, id, look, show = true, clipboard }) {
  if (!ok(id)) return Promise.resolve(false);
  return askSecret({ BrowserWindow, parent, label: NAMES[id], look, show }).then(async (v) => {
    if (!v) return false;
    const saved = secrets.set(id, v);
    // off the clipboard, so a paste into a card later can't put an API key into a document
    if (clipboard) {
      try {
        if (String(await clipboard.readText()).trim() === v) clipboard.clear();
        if (clipboard.selection && String(await clipboard.selection.readText()).trim() === v) clipboard.selection.clear();
      } catch {}
    }
    return saved;
  });
}

module.exports = {
  createSecrets,
  askSecret,
  promptSecret,
  macMachineId,
  encryptLocal,
  decryptLocal,
  isLocalVaultBlob,
  VAULT_KEY_FILE,
  SECRET_NAMES: NAMES,
};
