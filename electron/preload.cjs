// The only bridge between the page and the OS. The page gets these functions and nothing else.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('falcon', {
  platform: process.platform,
  readClipboardText: () => ipcRenderer.invoke('falcon:read-clipboard-text'),
  openFile: () => ipcRenderer.invoke('falcon:open-file'),
  openPath: (p) => ipcRenderer.invoke('falcon:open-path', p),
  saveFile: (opts) => ipcRenderer.invoke('falcon:save-file', opts),
  indexFolders: () => ipcRenderer.invoke('falcon:index-folders'),
  addIndexFolder: () => ipcRenderer.invoke('falcon:index-add'),
  removeIndexFolder: (p) => ipcRenderer.invoke('falcon:index-remove', p),
  indexedFiles: () => ipcRenderer.invoke('falcon:index-files'),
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
    return () => ipcRenderer.removeListener('falcon:open-paths', on);
  },
  setMenuKeys: (keys) => ipcRenderer.send('falcon:menu-keys', keys),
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
  installUpdate: () => ipcRenderer.invoke('falcon:update-install'),
  track: (event, props) => ipcRenderer.send('falcon:track', String(event), props ?? {}),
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
    getRounds: () => ipcRenderer.invoke('falcon:debate-rounds'),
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
});
