// The only bridge between the page and the OS. The page gets these functions and nothing else.
const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

contextBridge.exposeInMainWorld('falcon', {
  platform: process.platform,
  // let go of what the page no longer uses (a full GC, Blink's caches): the page asks once it's quiet after a file opens, closes or swaps in
  trimMemory: () => { webFrame.clearCache(); ipcRenderer.send('falcon:trim'); },
  readClipboardText: () => ipcRenderer.invoke('falcon:read-clipboard-text'),
  // the spelling dictionary, synchronously, for a paste being cleaned up (false for everything when none is loaded)
  isWordMisspelled: (w) => webFrame.isWordMisspelled(String(w)),
  openFile: () => ipcRenderer.invoke('falcon:open-file'),
  openPath: (p) => ipcRenderer.invoke('falcon:open-path', p),
  saveFile: (opts) => ipcRenderer.invoke('falcon:save-file', opts),
  deflate: (bytes, stored) => ipcRenderer.invoke('falcon:deflate', bytes, stored === true),
  sendPart: (id, bytes) => ipcRenderer.send('falcon:part', id, bytes),
  fileStat: (p) => ipcRenderer.invoke('falcon:file-stat', p),
  revealFile: (p) => ipcRenderer.invoke('falcon:reveal-file', p),
  saveCopyBeside: (opts) => ipcRenderer.invoke('falcon:save-copy-beside', opts),
  pickTemplateFiles: () => ipcRenderer.invoke('falcon:pick-template-files'),
  indexFolders: () => ipcRenderer.invoke('falcon:index-folders'),
  addIndexFolder: () => ipcRenderer.invoke('falcon:index-add'),
  removeIndexFolder: (p) => ipcRenderer.invoke('falcon:index-remove', p),
  importIndexFolders: (paths) => ipcRenderer.invoke('falcon:index-import', paths),
  indexedFiles: () => ipcRenderer.invoke('falcon:index-files'),
  indexedFilesSince: (since) => ipcRenderer.invoke('falcon:index-files-since', since),
  searchCards: (q, hidden) => ipcRenderer.invoke('falcon:card-search', q, hidden),
  dictionaryWords: () => ipcRenderer.invoke('falcon:dict-words'),
  removeDictionaryWord: (w) => ipcRenderer.invoke('falcon:dict-remove', w),
  onMenu: (f) => {
    const on = (_e, cmd) => { if (typeof cmd === 'string') f(cmd); };
    ipcRenderer.on('falcon:menu', on);
    return () => ipcRenderer.removeListener('falcon:menu', on);
  },
  // Files double-clicked in Finder/Explorer. Subscribing tells the main process the page is ready for them.
  onOpenPaths: (f) => {
    const on = (_e, paths) => { if (Array.isArray(paths)) f(paths.filter((p) => typeof p === 'string')); };
    ipcRenderer.on('falcon:open-paths', on);
    ipcRenderer.send('falcon:open-paths-ready');
    return () => { ipcRenderer.removeListener('falcon:open-paths', on); ipcRenderer.send('falcon:open-paths-gone'); };
  },
  // .docx files dragged onto the window. The paths come from the dropped File objects themselves, so the page can't
  // name a file it wasn't handed; the main process takes the drop as the say-so, as with Open, and returns each file's path, or null for one with no path on disk
  openDropped: (files) => ipcRenderer.invoke('falcon:open-dropped', Array.from(files, (f) => { try { return webUtils.getPathForFile(f); } catch { return ''; } })),
  setMenuKeys: (keys) => ipcRenderer.send('falcon:menu-keys', keys),
  // other debate apps (Nimbus...) asking for the open docs, inserting a card, jumping back, or asking to connect.
  // f(kind, payload) answers with a promise; subscribing tells the main process the page can answer
  onBridge: (f) => {
    const on = async (_e, id, kind, payload) => {
      let a;
      try { a = await f(String(kind), payload ?? {}); } catch { a = { ok: false, error: 'internal' }; }
      ipcRenderer.send('falcon:bridge-answer', id, a ?? null);
    };
    ipcRenderer.on('falcon:bridge', on);
    ipcRenderer.send('falcon:bridge-ready');
    return () => ipcRenderer.removeListener('falcon:bridge', on);
  },
  onBridgeExpired: (f) => {
    const on = () => f();
    ipcRenderer.on('falcon:bridge-expired', on);
    return () => ipcRenderer.removeListener('falcon:bridge-expired', on);
  },
  // secrets go by name; their values stay in the main process
  secretList: () => ipcRenderer.invoke('falcon:secret-list'),
  secretPrompt: (id, look) => ipcRenderer.invoke('falcon:secret-prompt', id, look),
  secretRemove: (id) => ipcRenderer.invoke('falcon:secret-remove', id),
  aiAsk: (req) => ipcRenderer.invoke('falcon:ai-ask', req),
  // puts the user's relay on their Cloudflare account; the token goes into a window main owns, never through here
  relaySetup: (look, onStep) => {
    const on = (_e, step) => { if (typeof step === 'string') onStep(step); };
    ipcRenderer.on('falcon:relay-step', on);
    return ipcRenderer.invoke('falcon:relay-setup', look).finally(() => ipcRenderer.removeListener('falcon:relay-step', on));
  },
  linkedApps: () => ipcRenderer.invoke('falcon:bridge-apps'),
  allowLinkedApp: (id, on) => ipcRenderer.invoke('falcon:bridge-allow', id, on),
  onConfirmClose: (f) => {
    const on = (_e, quit) => f(quit === true);
    ipcRenderer.on('falcon:confirm-close', on);
    return () => ipcRenderer.removeListener('falcon:confirm-close', on);
  },
  setTheme: (bg, dark, system) => ipcRenderer.send('falcon:theme', String(bg), dark === true, system === true),
  // a newer Falcon, downloaded and ready (or null). Subscribing gets the current state too.
  onUpdate: (f) => {
    const on = (_e, u) => f(u ?? null);
    ipcRenderer.on('falcon:update', on);
    void ipcRenderer.invoke('falcon:update-get').then((u) => f(u ?? null));
    return () => ipcRenderer.removeListener('falcon:update', on);
  },
  installUpdate: (version) => ipcRenderer.invoke('falcon:update-install', version),
  checkUpdate: () => ipcRenderer.invoke('falcon:update-check'),
  attention: () => ipcRenderer.send('falcon:attention'),
  track: (event, props) => ipcRenderer.send('falcon:track', String(event), props ?? {}),
  // SpeechDrop: each call answers { ok, value } or { ok: false, error } (a SpeechDrop error code)
  speechdrop: {
    room: (room) => ipcRenderer.invoke('falcon:sd-room', room),
    make: (name) => ipcRenderer.invoke('falcon:sd-make', name),
    upload: (room, name, data) => ipcRenderer.invoke('falcon:sd-upload', { room, name, data }),
    remove: (room, index) => ipcRenderer.invoke('falcon:sd-delete', room, index),
    pick: () => ipcRenderer.invoke('falcon:sd-pick'),
    open: (room, index, name) => ipcRenderer.invoke('falcon:sd-open', room, index, name),
    download: (room, index, name) => ipcRenderer.invoke('falcon:sd-download', room, index, name),
    archive: (room, title) => ipcRenderer.invoke('falcon:sd-archive', room, title),
    // the live list of `room`, one watch per room; returns an unsubscribe
    watch: (room, files, f) => {
      const on = (_e, u) => { if (u && u.room === room) f(u); };
      ipcRenderer.on('falcon:sd-files', on);
      ipcRenderer.send('falcon:sd-watch', room, files);
      return () => { ipcRenderer.removeListener('falcon:sd-files', on); ipcRenderer.send('falcon:sd-unwatch', room); };
    },
  },
  forceClose: (quit) => ipcRenderer.send('falcon:force-close', quit === true),
  history: {
    appendJournal: (docKey, payload) => ipcRenderer.send('falcon:history-journal', docKey, payload),
    clearJournal: (docKey) => ipcRenderer.send('falcon:history-journal-clear', docKey),
    snapshot: (req) => ipcRenderer.invoke('falcon:history-snapshot', req),
    list: (docKey) => ipcRenderer.invoke('falcon:history-list', docKey),
    load: (docKey, versionId) => ipcRenderer.invoke('falcon:history-load', docKey, versionId),
    loadJournal: (docKey) => ipcRenderer.invoke('falcon:history-journal-load', docKey),
    rename: (docKey, versionId, name) => ipcRenderer.invoke('falcon:history-rename', docKey, versionId, name),
    deleteVersion: (docKey, versionId) => ipcRenderer.invoke('falcon:history-delete-version', docKey, versionId),
    deleteDoc: (docKey) => ipcRenderer.invoke('falcon:history-delete-doc', docKey),
    rekey: (fromKey, toKey, info) => ipcRenderer.invoke('falcon:history-rekey', fromKey, toKey, info),
    stats: () => ipcRenderer.invoke('falcon:history-stats'),
    clearAll: () => ipcRenderer.invoke('falcon:history-clear-all'),
  },
  debate: {
    authStatus: () => ipcRenderer.invoke('falcon:debate-auth-status'),
    login: (creds) => ipcRenderer.invoke('falcon:debate-login', creds),
    loginWindow: () => ipcRenderer.invoke('falcon:debate-login-window'),
    logout: () => ipcRenderer.invoke('falcon:debate-logout'),
    getRounds: (opts) => ipcRenderer.invoke('falcon:debate-rounds', opts),
    resolveDecisions: (opts) => ipcRenderer.invoke('falcon:debate-resolve-decisions', opts),
    getParadigm: (opts) => ipcRenderer.invoke('falcon:debate-paradigm', opts),
    listCaselists: (opts) => ipcRenderer.invoke('falcon:debate-caselists', opts),
    listSchools: (caselist) => ipcRenderer.invoke('falcon:debate-schools', { caselist }),
    listTeams: (caselist, school, detailed) => ipcRenderer.invoke('falcon:debate-teams', { caselist, school, detailed }),
    scout: (opts) => ipcRenderer.invoke('falcon:debate-scout', opts),
    getTeam: (opts) => ipcRenderer.invoke('falcon:debate-team', opts),
    searchTeams: (opts) => ipcRenderer.invoke('falcon:debate-search-teams', opts),
    searchLocal: (opts) => ipcRenderer.invoke('falcon:debate-search-local', opts),
    syncIndex: (opts) => ipcRenderer.invoke('falcon:debate-sync-index', opts),
    searchWiki: (opts) => ipcRenderer.invoke('falcon:debate-search-wiki', opts),
    cancelSearch: () => ipcRenderer.invoke('falcon:debate-search-cancel'),
    rateLimitStatus: () => ipcRenderer.invoke('falcon:debate-rate-limit'),
    downloadOpenSource: (opts) => ipcRenderer.invoke('falcon:debate-download', opts),
    uploadRound: (payload) => ipcRenderer.invoke('falcon:debate-upload', payload),
    onSearchProgress: (fn) => {
      const on = (_e, payload) => fn(payload);
      ipcRenderer.on('falcon:debate-search-progress', on);
      return () => ipcRenderer.removeListener('falcon:debate-search-progress', on);
    },
  },
  // the app's other windows (Settings > General > Open files in new windows)
  windowStart: () => ipcRenderer.sendSync('falcon:window-start'),
  openWindow: (req) => ipcRenderer.sendSync('falcon:window-open', req),
  leaveWindow: () => ipcRenderer.sendSync('falcon:window-leave'),
  cycleWindow: (dir) => ipcRenderer.send('falcon:window-cycle', dir),
  reportWindow: (state) => ipcRenderer.send('falcon:window-report', state),
  unsavedElsewhere: () => ipcRenderer.sendSync('falcon:window-unsaved'),
  onWindows: (f) => {
    const on = (_e, w) => f(w);
    ipcRenderer.on('falcon:windows', on);
    return () => ipcRenderer.removeListener('falcon:windows', on);
  },
  speechAsk: (kind, payload) => ipcRenderer.invoke('falcon:speech-ask', kind, payload),
  // crash recovery for docs too big for localStorage: read once as the page starts, written on every backup
  recovery: {
    read: () => ipcRenderer.sendSync('falcon:recovery-read'), write: (bytes) => ipcRenderer.send('falcon:recovery-write', bytes), orphans: () => ipcRenderer.sendSync('falcon:recovery-orphans'),
    // between whole copies, a line to add (sent as parts), and word when one didn't make it
    line: (msg) => ipcRenderer.send('falcon:recovery-line', msg),
    onFailed: (cb) => { ipcRenderer.on('falcon:recovery-failed', (_e, lost) => cb(lost === true)); },
  },
});
