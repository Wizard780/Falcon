// Persistent auth (local AES-256-GCM vault on macOS, safeStorage elsewhere), disk-backed TTL caches, and local searchable wiki index.
const crypto = require('node:crypto');
const { constants: fsConstants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  encryptLocal,
  decryptLocal,
  isLocalVaultBlob,
  VAULT_KEY_FILE,
} = require('../secrets.cjs');

const ENC_PREFIX = 'enc:';
const LOCAL_PREFIX = 'flc1:';
const MAX_LOCAL_ENTRIES = 25000;

const BUCKET_DEFAULTS = {
  schools: { ttlMs: 12 * 60 * 60 * 1000, maxEntries: 100 },
  teams: { ttlMs: 30 * 60 * 1000, maxEntries: 400 },
  team: { ttlMs: 5 * 60 * 1000, maxEntries: 200 },
  search: { ttlMs: 6 * 60 * 60 * 1000, maxEntries: 500 },
  paradigm: { ttlMs: 7 * 24 * 60 * 60 * 1000, maxEntries: 200 },
  decisions: { ttlMs: 15 * 60 * 1000, maxEntries: 300 },
  tabroom: { ttlMs: 12 * 60 * 60 * 1000, maxEntries: 250 },
  meta: { ttlMs: 10 * 60 * 1000, maxEntries: 500 },
};

const QUERY_STOP_WORDS = new Set(['and', 'or', 'not']);
const VALID_LOCAL_KINDS = new Set(['round', 'cite', 'recent', 'openev', 'file', 'team']);

function loadSafeStorage(injected) {
  if (injected !== undefined) return injected;
  try {
    const electron = require('electron');
    return electron && electron.safeStorage ? electron.safeStorage : null;
  } catch {
    return null;
  }
}

function canEncrypt(ss) {
  try {
    return Boolean(ss && typeof ss.isEncryptionAvailable === 'function' && ss.isEncryptionAvailable());
  } catch {
    return false;
  }
}

// Returns '' for empty input, encrypted string on success, or null if no encryption backend can
// protect the secret (callers must never write plaintext secrets to disk).
function encryptSecret(value, ss, local, allowSafeStorage = true) {
  if (!value || typeof value !== 'string') return '';
  if (local && local.machine) {
    return LOCAL_PREFIX + encryptLocal(value, local.id, local.vaultDir, local.machine).toString('base64');
  }
  if (!allowSafeStorage || !canEncrypt(ss)) return null;
  try {
    return ENC_PREFIX + ss.encryptString(value).toString('base64');
  } catch {
    return null;
  }
}

function decryptSecret(value, ss, local, allowSafeStorage = true) {
  if (!value || typeof value !== 'string') return '';
  if (value.startsWith(LOCAL_PREFIX)) {
    if (!local || !local.machine) return '';
    try {
      const buf = Buffer.from(value.slice(LOCAL_PREFIX.length), 'base64');
      if (!isLocalVaultBlob(buf)) return '';
      return decryptLocal(buf, local.id, local.vaultDir, local.machine);
    } catch {
      return '';
    }
  }
  if (!value.startsWith(ENC_PREFIX)) return value;
  // On macOS local-vault mode, never invoke safeStorage (Keychain) for legacy enc: blobs so
  // startup auth checks and sign-in never trigger macOS Keychain password prompts.
  if (!allowSafeStorage || (local && local.machine)) return '';
  if (!canEncrypt(ss)) return '';
  try {
    const buf = Buffer.from(value.slice(ENC_PREFIX.length), 'base64');
    return ss.decryptString(buf);
  } catch {
    return '';
  }
}

function sanitizeBucket(bucket) {
  const clean = String(bucket || '').replace(/[^a-z0-9_-]/gi, '');
  if (!clean) throw new Error('invalid_cache_bucket');
  return clean;
}

const SCORE_FIELDS = [
  ['title', 5],
  ['schoolLabel', 3.5],
  ['teamLabel', 3.5],
  ['pathTerms', 3],
  ['opponent', 3],
  ['judge', 2.5],
  ['tournament', 2.5],
  ['caselistLabel', 1.5],
  ['snippet', 2],
];
const WORD_BOUNDARY_RE = /[\s\-_/.,;:(]/;

function extractPathTerms(rawPath) {
  if (!rawPath) return '';
  return String(rawPath)
    .replace(/\.(?:docx?|pdf|rtf|txt)$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[\\/_.-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function attachLocalNorm(entry) {
  const norm = {
    caselist: (entry.caselist || '').toLowerCase(),
    caselistLabel: (entry.caselistLabel || '').toLowerCase(),
    school: (entry.school || '').toLowerCase(),
    schoolLabel: (entry.schoolLabel || '').toLowerCase(),
    team: (entry.team || '').toLowerCase(),
    teamLabel: (entry.teamLabel || '').toLowerCase(),
    title: (entry.title || '').toLowerCase(),
    pathTerms: extractPathTerms(entry.path || ''),
    opponent: (entry.opponent || '').toLowerCase(),
    judge: (entry.judge || '').toLowerCase(),
    tournament: (entry.tournament || '').toLowerCase(),
    snippet: (entry.snippet || '').toLowerCase(),
  };
  Object.defineProperty(entry, '_norm', {
    value: norm,
    enumerable: false,
    configurable: true,
  });
  return entry;
}

function normalizeLocalEntry(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  const str = (v) => (v == null ? '' : String(v).trim());
  return attachLocalNorm({
    id: str(raw.id),
    kind: VALID_LOCAL_KINDS.has(raw.kind) ? raw.kind : 'round',
    caselist: str(raw.caselist),
    caselistLabel: str(raw.caselistLabel || raw.caselist),
    school: str(raw.school),
    schoolLabel: str(raw.schoolLabel || raw.school),
    team: str(raw.team),
    teamLabel: str(raw.teamLabel || raw.team),
    title: str(raw.title),
    snippet: str(raw.snippet).slice(0, 1200),
    opponent: str(raw.opponent),
    judge: str(raw.judge),
    side: str(raw.side),
    tournament: str(raw.tournament),
    round: str(raw.round),
    path: str(raw.path),
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
  });
}

function tokenizeQuery(query) {
  const cleaned = String(query || '')
    .replace(/["*()~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return { phrase: '', tokens: [] };
  const rawTokens = cleaned.toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = rawTokens.filter((t) => !QUERY_STOP_WORDS.has(t));
  const tokens = filtered.length ? filtered : rawTokens;
  return { phrase: tokens.join(' '), tokens };
}

function scoreLocalEntry(entry, phrase, tokens) {
  const norm = entry._norm || attachLocalNorm(entry)._norm;

  let score = 0;
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    let bestForToken = 0;
    for (let i = 0; i < SCORE_FIELDS.length; i++) {
      const text = norm[SCORE_FIELDS[i][0]];
      if (!text) continue;
      const idx = text.indexOf(token);
      if (idx === -1) continue;
      const weight = SCORE_FIELDS[i][1];
      let s = weight;
      if (idx === 0) s += weight * 0.8;
      else if (WORD_BOUNDARY_RE.test(text[idx - 1])) s += weight * 0.45;
      if (s > bestForToken) bestForToken = s;
    }
    if (bestForToken === 0) return 0; // every token must match somewhere
    score += bestForToken;
  }

  if (phrase && tokens.length > 1) {
    if (norm.title.includes(phrase)) score += 10;
    else if (norm.snippet.includes(phrase)) score += 5;
  }

  return score;
}

function createDebateStore(userDataDir, opts = {}) {
  const ss = loadSafeStorage(opts.safeStorage);
  const localKey = opts.localKey;
  const allowSafeStorage = !localKey;
  const authPath = path.join(userDataDir, 'debate-auth.json');
  const vaultDir = path.join(userDataDir, 'debate-secrets');
  const cacheDir = path.join(userDataDir, 'debate-cache');
  const localIndexPath = path.join(cacheDir, 'local-wiki-index.json');
  const resolveMachine = () => {
    if (!localKey) return '';
    try {
      const m = typeof localKey === 'function' ? localKey() : localKey;
      return typeof m === 'string' && m.trim() ? m.trim() : '';
    } catch {
      return '';
    }
  };
  const localCtx = (id, machine) => (machine ? { id, vaultDir, machine } : null);
  const cacheFlushDelayMs = Number.isFinite(opts.cacheFlushDelayMs)
    ? Math.max(0, opts.cacheFlushDelayMs)
    : Number.isFinite(opts.flushDelayMs)
      ? Math.max(0, opts.flushDelayMs)
      : 0;
  const localFlushDelayMs = Number.isFinite(opts.localFlushDelayMs)
    ? Math.max(0, opts.localFlushDelayMs)
    : Number.isFinite(opts.flushDelayMs)
      ? Math.max(0, opts.flushDelayMs)
      : 0;

  // Serialized write chains per file path so atomic tmp+rename writes never race
  const writeChains = new Map();
  function queueWrite(filePath, fn) {
    const prev = writeChains.get(filePath) || Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => {});
    writeChains.set(filePath, settled);
    settled.finally(() => {
      if (writeChains.get(filePath) === settled) writeChains.delete(filePath);
    });
    return next;
  }

  async function writeJsonAtomicUnlocked(filePath, data, { mode, refuseSymlink = false } = {}) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    if (refuseSymlink) {
      try {
        if ((await fs.lstat(filePath)).isSymbolicLink()) {
          throw new Error('symlink target refused');
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    const payload = JSON.stringify(data);
    let fh = null;
    try {
      if (mode !== undefined || refuseSymlink) {
        const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
        fh = await fs.open(tmp, flags, mode ?? 0o600);
        await fh.writeFile(payload, 'utf8');
        await fh.sync();
        await fh.close();
        fh = null;
        if (mode !== undefined && process.platform !== 'win32') {
          await fs.chmod(tmp, mode);
        }
      } else {
        await fs.writeFile(tmp, payload, 'utf8');
      }
      await fs.rename(tmp, filePath);
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  async function atomicWriteJson(filePath, data, writeOpts) {
    return queueWrite(filePath, () => writeJsonAtomicUnlocked(filePath, data, writeOpts));
  }

  // Coalesced dirty-write scheduler: collapses bursts of updates into a single atomic write
  function makeCoalescedWriter(filePath, getPayload, defaultDelayMs) {
    let dirty = false;
    let timer = null;
    let inFlight = null;

    function cancel() {
      dirty = false;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }

    async function drain() {
      while (dirty) {
        dirty = false;
        const payload = getPayload();
        await atomicWriteJson(filePath, payload);
      }
    }

    function flushNow() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (!dirty && !inFlight) return Promise.resolve();
      if (!inFlight) {
        inFlight = drain().finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    }

    function schedule(overrideDelayMs) {
      dirty = true;
      const wait = overrideDelayMs !== undefined ? overrideDelayMs : defaultDelayMs;
      if (wait <= 0) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (!inFlight) {
          inFlight = Promise.resolve().then(drain).finally(() => {
            inFlight = null;
          });
        }
        return inFlight;
      }
      if (!timer) {
        timer = setTimeout(() => {
          timer = null;
          void flushNow().catch(() => {});
        }, wait);
        if (typeof timer.unref === 'function') timer.unref();
      }
      return Promise.resolve();
    }

    function isPending() {
      return dirty || timer !== null || inFlight !== null;
    }

    return { schedule, flushNow, cancel, isPending };
  }

  async function readJsonSafe(filePath, fallback, { refuseSymlink = false } = {}) {
    let fh = null;
    try {
      if (refuseSymlink) {
        const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
        fh = await fs.open(filePath, flags);
        const st = await fh.stat();
        if (!st.isFile()) return fallback;
        const text = await fh.readFile('utf8');
        return JSON.parse(text);
      }
      const text = await fs.readFile(filePath, 'utf8');
      return JSON.parse(text);
    } catch {
      return fallback;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }

  // ---- Auth ----
  let authLoaded = false;
  let authCache = null;

  async function getAuth() {
    if (writeChains.has(authPath)) await writeChains.get(authPath);
    if (authLoaded) return authCache ? { ...authCache } : null;
    const raw = await readJsonSafe(authPath, null, { refuseSymlink: true });
    if (authLoaded) return authCache ? { ...authCache } : null;
    authLoaded = true;
    if (!raw || typeof raw !== 'object') {
      authCache = null;
      return null;
    }
    const machine = resolveMachine();
    const email = typeof raw.email === 'string' ? raw.email : '';
    const caselistToken = decryptSecret(raw.caselistToken, ss, localCtx('debate:caselistToken', machine), allowSafeStorage);
    const tabroomCookies = decryptSecret(raw.tabroomCookies, ss, localCtx('debate:tabroomCookies', machine), allowSafeStorage);
    const hadLegacyEncOnly = Boolean(
      !allowSafeStorage &&
      !caselistToken &&
      !tabroomCookies && (
        (typeof raw.caselistToken === 'string' && raw.caselistToken.startsWith(ENC_PREFIX)) ||
        (typeof raw.tabroomCookies === 'string' && raw.tabroomCookies.startsWith(ENC_PREFIX))
      )
    );
    if (hadLegacyEncOnly) {
      // Drop unreadable legacy Keychain-encrypted debate-auth.json on macOS so no stale blobs linger.
      authCache = null;
      await queueWrite(authPath, () => fs.rm(authPath, { force: true }).catch(() => {}));
      return null;
    }
    if (!email && !caselistToken && !tabroomCookies) {
      authCache = null;
      return null;
    }
    authCache = {
      email,
      name: typeof raw.name === 'string' ? raw.name : '',
      userId: raw.userId ?? null,
      caselistToken,
      caselistExpires: raw.caselistExpires ?? null,
      tabroomCookies,
      updatedAt: Number(raw.updatedAt) || 0,
    };
    // Upgrade legacy plaintext auth (e.g. from a prior Keychain-denied save) into the local vault.
    const hadPlaintextSecret = Boolean(
      machine && (
        (typeof raw.caselistToken === 'string' && raw.caselistToken &&
          !raw.caselistToken.startsWith(LOCAL_PREFIX) && !raw.caselistToken.startsWith(ENC_PREFIX)) ||
        (typeof raw.tabroomCookies === 'string' && raw.tabroomCookies &&
          !raw.tabroomCookies.startsWith(LOCAL_PREFIX) && !raw.tabroomCookies.startsWith(ENC_PREFIX))
      )
    );
    if (hadPlaintextSecret) {
      await setAuth(authCache).catch(() => {});
    }
    return authCache ? { ...authCache } : null;
  }

  async function setAuth(data) {
    if (!data || typeof data !== 'object') {
      await clearAuth();
      return null;
    }
    // Never persist password or unexpected secrets: explicit allowlist only
    const clean = {
      email: typeof data.email === 'string' ? data.email.trim() : '',
      name: typeof data.name === 'string' ? data.name.trim() : '',
      userId: data.userId ?? null,
      caselistToken: typeof data.caselistToken === 'string' ? data.caselistToken : '',
      caselistExpires: data.caselistExpires ?? null,
      tabroomCookies: typeof data.tabroomCookies === 'string' ? data.tabroomCookies : '',
      updatedAt: Number(data.updatedAt) || Date.now(),
    };
    await queueWrite(authPath, async () => {
      const machine = resolveMachine();
      const encToken = encryptSecret(clean.caselistToken, ss, localCtx('debate:caselistToken', machine), allowSafeStorage);
      const encCookies = encryptSecret(clean.tabroomCookies, ss, localCtx('debate:tabroomCookies', machine), allowSafeStorage);
      if ((clean.caselistToken && encToken === null) || (clean.tabroomCookies && encCookies === null)) {
        // Never write unencrypted tokens or cookies to disk; keep session in memory only for this run.
        await fs.rm(authPath, { force: true }).catch(() => {});
        authCache = clean;
        authLoaded = true;
        return;
      }
      const onDisk = {
        email: clean.email,
        name: clean.name,
        userId: clean.userId,
        caselistToken: encToken || '',
        caselistExpires: clean.caselistExpires,
        tabroomCookies: encCookies || '',
        updatedAt: clean.updatedAt,
      };
      await writeJsonAtomicUnlocked(authPath, onDisk, { mode: 0o600, refuseSymlink: true });
      authCache = clean;
      authLoaded = true;
    });
    return { ...clean };
  }

  async function clearAuth() {
    await queueWrite(authPath, async () => {
      await fs.rm(authPath, { force: true }).catch(() => {});
      await fs.rm(path.join(vaultDir, VAULT_KEY_FILE), { force: true }).catch(() => {});
      await fs.rm(vaultDir, { recursive: true, force: true }).catch(() => {});
      authCache = null;
      authLoaded = true;
    });
  }

  // ---- Disk-backed TTL Caches ----
  const bucketMem = new Map(); // bucket -> { entries: Record<string, { value, expiresAt, updatedAt }> }
  const bucketLoads = new Map(); // bucket -> in-flight load Promise
  const bucketWriters = new Map(); // bucket -> coalesced writer

  function bucketFile(bucket) {
    return path.join(cacheDir, `${sanitizeBucket(bucket)}.json`);
  }

  function getBucketWriter(name) {
    let w = bucketWriters.get(name);
    if (!w) {
      w = makeCoalescedWriter(
        bucketFile(name),
        () => bucketMem.get(name) || { entries: {} },
        cacheFlushDelayMs,
      );
      bucketWriters.set(name, w);
    }
    return w;
  }

  async function loadBucket(bucket) {
    const name = sanitizeBucket(bucket);
    if (bucketMem.has(name)) return bucketMem.get(name);
    if (bucketLoads.has(name)) return bucketLoads.get(name);
    const task = (async () => {
      const raw = await readJsonSafe(bucketFile(name), null);
      if (bucketMem.has(name)) return bucketMem.get(name);
      const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object'
        ? raw.entries
        : {};
      const state = { entries };
      bucketMem.set(name, state);
      return state;
    })().finally(() => {
      bucketLoads.delete(name);
    });
    bucketLoads.set(name, task);
    return task;
  }

  async function getCache(bucket, key) {
    const name = sanitizeBucket(bucket);
    const state = await loadBucket(name);
    const item = state.entries[String(key)];
    if (!item) return null;
    if (item.expiresAt && item.expiresAt <= Date.now()) {
      delete state.entries[String(key)];
      void getBucketWriter(name).schedule(Math.max(cacheFlushDelayMs, 500)).catch(() => {});
      return null;
    }
    return item.value;
  }

  async function findCache(bucket, predicate) {
    if (typeof predicate !== 'function') return null;
    const name = sanitizeBucket(bucket);
    const state = await loadBucket(name);
    const now = Date.now();
    let expiredAny = false;
    for (const [k, item] of Object.entries(state.entries)) {
      if (!item) continue;
      if (item.expiresAt && item.expiresAt <= now) {
        delete state.entries[k];
        expiredAny = true;
        continue;
      }
      if (predicate(item.value, k)) {
        if (expiredAny) void getBucketWriter(name).schedule(Math.max(cacheFlushDelayMs, 500)).catch(() => {});
        return item.value;
      }
    }
    if (expiredAny) void getBucketWriter(name).schedule(Math.max(cacheFlushDelayMs, 500)).catch(() => {});
    return null;
  }

  async function setCache(bucket, key, value, ttlMs, maxEntries) {
    const name = sanitizeBucket(bucket);
    const defaults = BUCKET_DEFAULTS[name] || { ttlMs: 30 * 60 * 1000, maxEntries: 200 };
    const effectiveTtl = Number.isFinite(ttlMs) ? ttlMs : defaults.ttlMs;
    const effectiveMax = Number.isFinite(maxEntries) ? maxEntries : defaults.maxEntries;

    const state = await loadBucket(name);
    const now = Date.now();

    // Prune expired entries
    for (const [k, v] of Object.entries(state.entries)) {
      if (v && v.expiresAt && v.expiresAt <= now) delete state.entries[k];
    }

    state.entries[String(key)] = {
      value,
      expiresAt: effectiveTtl > 0 ? now + effectiveTtl : 0,
      updatedAt: now,
    };

    // Enforce maxEntries by evicting oldest updatedAt
    const keys = Object.keys(state.entries);
    if (effectiveMax > 0 && keys.length > effectiveMax) {
      keys.sort((a, b) => (state.entries[a]?.updatedAt || 0) - (state.entries[b]?.updatedAt || 0));
      const excess = keys.length - effectiveMax;
      for (let i = 0; i < excess; i++) delete state.entries[keys[i]];
    }

    await getBucketWriter(name).schedule();
    return value;
  }

  async function clearCache(bucket) {
    if (bucket) {
      if (bucket === 'local') {
        await clearLocalIndex();
        return;
      }
      const name = sanitizeBucket(bucket);
      bucketWriters.get(name)?.cancel();
      bucketMem.set(name, { entries: {} });
      await queueWrite(bucketFile(name), () => fs.rm(bucketFile(name), { force: true }).catch(() => {}));
      return;
    }

    // Clear all known + loaded TTL cache buckets
    const names = new Set([...Object.keys(BUCKET_DEFAULTS), ...bucketMem.keys(), ...bucketWriters.keys()]);
    for (const name of names) {
      bucketWriters.get(name)?.cancel();
      bucketMem.set(name, { entries: {} });
      await queueWrite(bucketFile(name), () => fs.rm(bucketFile(name), { force: true }).catch(() => {}));
    }
  }

  // ---- Local Searchable Wiki Index ----
  let localLoaded = false;
  let localLoadPromise = null;
  let localMap = new Map(); // id -> entry
  const localWriter = makeCoalescedWriter(
    localIndexPath,
    () => ({ version: 1, entries: Array.from(localMap.values()) }),
    localFlushDelayMs,
  );

  async function loadLocalIndex() {
    if (localLoaded) return localMap;
    if (localLoadPromise) return localLoadPromise;
    localLoadPromise = (async () => {
      const raw = await readJsonSafe(localIndexPath, null);
      if (localLoaded) return localMap;
      localMap = new Map();
      const list = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
      for (const item of list) {
        const norm = normalizeLocalEntry(item);
        if (norm) localMap.set(norm.id, norm);
      }
      localLoaded = true;
      return localMap;
    })().finally(() => {
      localLoadPromise = null;
    });
    return localLoadPromise;
  }

  async function upsertLocalEntries(entries) {
    const map = await loadLocalIndex();
    if (!Array.isArray(entries) || entries.length === 0) {
      return { added: 0, updated: 0, total: map.size };
    }

    let added = 0;
    let updated = 0;
    for (const raw of entries) {
      const norm = normalizeLocalEntry(raw);
      if (!norm) continue;
      if (map.has(norm.id)) {
        const prev = map.get(norm.id);
        const keepRound = prev.kind === 'round' && norm.kind === 'recent';
        const merged = {
          ...prev,
          ...norm,
          kind: keepRound ? 'round' : norm.kind,
          caselist: norm.caselist || prev.caselist,
          caselistLabel: norm.caselistLabel || prev.caselistLabel,
          school: norm.school || prev.school,
          schoolLabel: norm.schoolLabel || prev.schoolLabel,
          team: norm.team || prev.team,
          teamLabel: norm.teamLabel || prev.teamLabel,
          title: (keepRound && prev.title && prev.title.length > norm.title.length) ? prev.title : (norm.title || prev.title),
          snippet: (keepRound && prev.snippet && prev.snippet.length > norm.snippet.length) ? prev.snippet : (norm.snippet || prev.snippet),
          opponent: norm.opponent || prev.opponent,
          judge: norm.judge || prev.judge,
          side: norm.side || prev.side,
          tournament: norm.tournament || prev.tournament,
          round: norm.round || prev.round,
          path: norm.path || prev.path,
          updatedAt: Math.max(prev.updatedAt || 0, norm.updatedAt || Date.now()),
        };
        map.set(norm.id, attachLocalNorm(merged));
        updated++;
      } else {
        map.set(norm.id, norm);
        added++;
      }
    }

    // Cap at MAX_LOCAL_ENTRIES keeping most recently updated
    if (map.size > MAX_LOCAL_ENTRIES) {
      const sorted = Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const kept = sorted.slice(0, MAX_LOCAL_ENTRIES);
      map.clear();
      for (const e of kept) map.set(e.id, e);
    }

    await localWriter.schedule();
    return { added, updated, total: map.size };
  }

  async function searchLocalIndex({ query, caselists, limit = 60 } = {}) {
    const map = await loadLocalIndex();
    const totalIndexed = map.size;
    const { phrase, tokens } = tokenizeQuery(query);
    if (!tokens.length || totalIndexed === 0) {
      return { hits: [], totalIndexed };
    }

    const filterSet = Array.isArray(caselists) && caselists.length
      ? new Set(caselists.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))
      : null;

    const scored = [];
    for (const entry of map.values()) {
      const norm = entry._norm || attachLocalNorm(entry)._norm;
      if (filterSet) {
        if (!norm.caselist || !filterSet.has(norm.caselist)) continue;
      }
      const score = scoreLocalEntry(entry, phrase, tokens);
      if (score > 0) scored.push({ ...entry, score, source: 'local' });
    }

    scored.sort((a, b) => b.score - a.score || (b.updatedAt || 0) - (a.updatedAt || 0));
    const cap = Number.isFinite(limit) && limit > 0 ? limit : 60;
    return { hits: scored.slice(0, cap), totalIndexed };
  }

  async function localIndexStats() {
    const map = await loadLocalIndex();
    const caselists = {};
    for (const entry of map.values()) {
      const key = entry.caselist || 'other';
      caselists[key] = (caselists[key] || 0) + 1;
    }
    return { count: map.size, caselists };
  }

  async function clearLocalIndex() {
    localWriter.cancel();
    localMap = new Map();
    localLoaded = true;
    await queueWrite(localIndexPath, () => fs.rm(localIndexPath, { force: true }).catch(() => {}));
  }

  function hasPending() {
    if (localWriter.isPending() || writeChains.size > 0) return true;
    for (const writer of bucketWriters.values()) {
      if (writer.isPending()) return true;
    }
    return false;
  }

  async function flush() {
    const tasks = [];
    for (const writer of bucketWriters.values()) {
      tasks.push(writer.flushNow());
    }
    tasks.push(localWriter.flushNow());
    await Promise.all(tasks);
    if (writeChains.size) {
      await Promise.all(Array.from(writeChains.values()));
    }
  }

  return {
    getAuth,
    setAuth,
    clearAuth,
    getCache,
    findCache,
    setCache,
    clearCache,
    upsertLocalEntries,
    searchLocalIndex,
    localIndexStats,
    clearLocalIndex,
    hasPending,
    flush,
    BUCKET_DEFAULTS,
  };
}

module.exports = {
  createDebateStore,
  BUCKET_DEFAULTS,
  MAX_LOCAL_ENTRIES,
};
