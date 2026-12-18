import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DOMSerializer, type Node as PMNode } from 'prosemirror-model';
import type { HistoryListResult, HistoryVersionKind, HistoryVersionMeta } from '../editor/host';
import { diffDocs, type DiffBlock } from '../editor/doc-diff';
import { P, onPrefs, pref, setPref } from '../editor/prefs';
import { schema, type ParaStyle } from '../editor/schema';
import { formatBytes, historyManager, quickWordCount } from '../editor/version-history';
import { SvgIcon } from './icons';
import './version-history.css';

const LIVE_ID = '__live__';
const FOLD_THRESHOLD = 8; // collapse unchanged stretches > 8 blocks when viewing a large doc in diff mode
const CONTEXT_BLOCKS = 2;

const KIND_LABEL: Record<HistoryVersionKind, string> = {
  open: 'Opened',
  auto: 'Auto',
  save: 'Saved',
  named: 'Named',
  restore: 'Before restore',
  crash: 'Recovered',
};

const TAG_FOR_STYLE: Record<ParaStyle, string> = {
  pocket: 'h1',
  hat: 'h2',
  block: 'h3',
  tag: 'h4',
  analytic: 'p',
  undertag: 'p',
  normal: 'p',
};

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function dayGroupLabel(ts: number, nowTs: number): string {
  const d = new Date(ts);
  const now = new Date(nowTs);
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatFullStamp(ts: number): string {
  const day = dayGroupLabel(ts, Date.now());
  return `${day}, ${formatTime(ts)}`;
}

const pmSerializer = DOMSerializer.fromSchema(schema);

function renderBlockElement(node: PMNode, extraClass?: string): HTMLElement {
  const dom = pmSerializer.serializeNode(node) as HTMLElement;
  dom.classList.add('vh-blk');
  if (extraClass) dom.classList.add(extraClass);
  return dom;
}

function renderModifiedElement(block: Extract<DiffBlock, { kind: 'modified' }>): HTMLElement {
  const style = (block.newNode.attrs.style as ParaStyle) ?? 'normal';
  const el = document.createElement(TAG_FOR_STYLE[style] ?? 'p');
  el.className = `f-${style} vh-blk vh-modified`;
  el.dataset.style = style;
  if (block.newNode.attrs.indent) {
    el.dataset.indent = String(block.newNode.attrs.indent);
    el.style.marginLeft = `${Number(block.newNode.attrs.indent) * 0.5}in`;
  }
  if (!block.runs.length) {
    el.appendChild(document.createElement('br'));
    return el;
  }
  for (const run of block.runs) {
    if (run.kind === 'same') {
      el.appendChild(document.createTextNode(run.text));
    } else if (run.kind === 'add') {
      const ins = document.createElement('ins');
      ins.className = 'vh-ins';
      ins.textContent = run.text;
      el.appendChild(ins);
    } else {
      const del = document.createElement('del');
      del.className = 'vh-del';
      del.textContent = run.text;
      el.appendChild(del);
    }
  }
  return el;
}

export type VersionHistoryProps = {
  open: boolean;
  onClose: () => void;
  docId: number;
  docName: string;
  docPath?: string;
  dirty: boolean;
  getCurrentDoc: () => PMNode | null;
  initialVersionId?: string | null;
  initialNameMode?: boolean;
  onRestore: (doc: PMNode, version: HistoryVersionMeta) => Promise<void> | void;
  onCopyToTab: (doc: PMNode, label: string) => void;
  flash: (msg: string) => void;
};

function propsEqual(a: VersionHistoryProps, b: VersionHistoryProps): boolean {
  if (!a.open && !b.open) return true;
  return (
    a.open === b.open &&
    a.onClose === b.onClose &&
    a.docId === b.docId &&
    a.docName === b.docName &&
    a.docPath === b.docPath &&
    a.dirty === b.dirty &&
    a.getCurrentDoc === b.getCurrentDoc &&
    a.initialVersionId === b.initialVersionId &&
    a.initialNameMode === b.initialNameMode &&
    a.onRestore === b.onRestore &&
    a.onCopyToTab === b.onCopyToTab &&
    a.flash === b.flash
  );
}

const VersionHistoryInner = memo(function VersionHistoryInner(props: VersionHistoryProps) {
  const { open, onClose, docId, docName, docPath, dirty, getCurrentDoc, initialVersionId, initialNameMode, onRestore, onCopyToTab, flash } = props;

  // the list is tagged with the tab + path it was read for: switching tabs or Save As never shows/diffs another doc's history
  const [listState, setListState] = useState<{ docId: number; docPath?: string; data: HistoryListResult } | null>(null);
  const listData = listState && listState.docId === docId && listState.docPath === docPath ? listState.data : null;
  const listSeqRef = useRef(0);
  const [loadingList, setLoadingList] = useState(false);
  const [selectedId, setSelectedId] = useState<string>(LIVE_ID);
  const [filterNamed, setFilterNamed] = useState(false);
  const [showChanges, setShowChanges] = useState(true);
  const [compareMode, setCompareMode] = useState<'prev' | 'current'>('prev');
  const [changesOnly, setChangesOnly] = useState(false);
  const [historyEnabled, setHistoryEnabled] = useState(() => pref(P.versionHistory));

  // Loaded ProseMirror nodes tagged with their version id so Restore/Copy can never act on a stale doc
  const [selectedState, setSelectedState] = useState<{ id: string; doc: PMNode } | null>(null);
  const [compareDoc, setCompareDoc] = useState<PMNode | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const selectedDoc = selectedState && selectedState.id === selectedId ? selectedState.doc : null;

  // Naming / renaming state
  const [namingLive, setNamingLive] = useState(false);
  const [liveNameDraft, setLiveNameDraft] = useState('');
  const [renamingId, setRenamingIdState] = useState<string | null>(null);
  // read by async rename commits, which outlive the render that started them
  const renamingRef = useRef<string | null>(null);
  const committingRef = useRef<string | null>(null);
  const setRenamingId = useCallback((id: string | null) => { renamingRef.current = id; setRenamingIdState(id); }, []);
  const [renameDraft, setRenameDraft] = useState('');
  const [restoring, setRestoring] = useState(false);

  // Change navigation
  const [activeChangeIdx, setActiveChangeIdx] = useState(0);
  const [expandedFolds, setExpandedFolds] = useState<Set<number>>(() => new Set());
  const previewRef = useRef<HTMLDivElement>(null);
  const docContainerRef = useRef<HTMLDivElement>(null);
  const changeElsRef = useRef<HTMLElement[]>([]);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const docCacheRef = useRef<Map<string, PMNode>>(new Map());
  const openRef = useRef(open);
  openRef.current = open;
  const previewSeqRef = useRef(0);
  const activeDocKeyRef = useRef<string | null>(null);

  useEffect(() => onPrefs(() => setHistoryEnabled(pref(P.versionHistory))), []);

  useEffect(() => () => {
    openRef.current = false;
    listSeqRef.current++;
    previewSeqRef.current++;
    activeDocKeyRef.current = null;
    docCacheRef.current.clear();
  }, []);

  const refreshList = useCallback(async (pickId?: string) => {
    const seq = ++listSeqRef.current;
    setLoadingList(true);
    try {
      let res: HistoryListResult;
      try {
        res = await historyManager.list(docId, { name: docName, path: docPath });
      } catch {
        res = { docKey: '', name: docName, path: docPath, versions: [], journal: null, totalBytes: 0 };
      }
      if (seq !== listSeqRef.current || !openRef.current) return; // a newer refresh (or another tab / close) superseded this one
      activeDocKeyRef.current = res.docKey;
      setListState({ docId, docPath, data: res });
      if (pickId) {
        setSelectedId(pickId);
      } else if (res.versions.length) {
        setSelectedId((cur) => (cur === LIVE_ID || res.versions.some((v) => v.id === cur) ? cur : LIVE_ID));
      } else {
        setSelectedId(LIVE_ID);
      }
    } finally {
      if (seq === listSeqRef.current) setLoadingList(false);
    }
  }, [docId, docName, docPath]);

  const listDocIdRef = useRef<number | null>(null);
  // Drop cached list state whenever the active tab or file path changes
  useEffect(() => {
    listSeqRef.current++;
    activeDocKeyRef.current = null;
    setListState(null);
  }, [docId, docPath]);

  // Open lifecycle: flush pending journal, load version list, reset transient state
  useEffect(() => {
    listSeqRef.current++; // drop any in-flight list for the previous tab / session
    setSelectedState(null);
    setCompareDoc(null);
    setLoadingDoc(false);
    if (!open) {
      listSeqRef.current++;
      previewSeqRef.current++;
      docCacheRef.current.clear();
      setLoadingList(false);
      setNamingLive(false);
      setRenamingId(null);
      return;
    }
    previewSeqRef.current++;
    docCacheRef.current.clear();
    if (listDocIdRef.current !== docId) {
      listDocIdRef.current = docId;
      activeDocKeyRef.current = null;
      setListState(null);
    }
    setSelectedState(null);
    setCompareDoc(null);
    setSelectedId(initialVersionId ?? LIVE_ID);
    setFilterNamed(false);
    setChangesOnly(false);
    setExpandedFolds(new Set());
    setActiveChangeIdx(0);
    setNamingLive(!!initialNameMode);
    setLiveNameDraft('');
    setRenamingId(null);
    historyManager.flushJournal(docId);
    void refreshList();
  }, [open, docId, initialVersionId, initialNameMode, refreshList, setRenamingId]);

  useLayoutEffect(() => {
    if (namingLive) nameInputRef.current?.focus();
  }, [namingLive]);

  useLayoutEffect(() => {
    if (renamingId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingId]);

  const docKey = listData?.docKey ?? null;
  const versions = listData?.versions ?? [];
  const visibleVersions = useMemo(
    () => (filterNamed ? versions.filter((v) => v.kind === 'named' || !!v.name) : versions),
    [versions, filterNamed]
  );

  const selectedVersion = useMemo(
    () => (selectedId === LIVE_ID ? null : versions.find((v) => v.id === selectedId) ?? null),
    [selectedId, versions]
  );

  const compareTargetId = useMemo<string | null>(() => {
    if (!showChanges || !docKey) return null;
    if (selectedId === LIVE_ID) return versions[0]?.id ?? null;
    if (compareMode === 'current') return LIVE_ID;
    const idx = versions.findIndex((v) => v.id === selectedId);
    return idx >= 0 ? (versions[idx + 1]?.id ?? null) : null;
  }, [showChanges, docKey, selectedId, compareMode, versions]);

  const loadCached = useCallback(async (targetDocKey: string, versionId: string): Promise<PMNode | null> => {
    const cacheKey = `${docId}:${targetDocKey}:${versionId}`; // scoped per tab + docKey so switches never collide
    const cached = docCacheRef.current.get(cacheKey);
    if (cached) {
      docCacheRef.current.delete(cacheKey);
      docCacheRef.current.set(cacheKey, cached);
      return cached;
    }
    const loaded = await historyManager.loadVersion(targetDocKey, versionId);
    if (!loaded) return null;
    // Never refill cache after the panel closed or switched to another document
    if (!openRef.current || activeDocKeyRef.current !== targetDocKey) return null;
    // Keep at most 12 cached versions in RAM during an active Version History session
    if (docCacheRef.current.size >= 12) {
      const firstKey = docCacheRef.current.keys().next().value;
      if (firstKey !== undefined) docCacheRef.current.delete(firstKey);
    }
    docCacheRef.current.set(cacheKey, loaded.doc);
    return loaded.doc;
  }, [docId]);

  // Load selected version & its comparison baseline lazily on selection/target change.
  // Keyed on primitive docKey/selectedId/compareTargetId so renaming or deleting unrelated
  // versions preserves the currently displayed preview without wiping or reloading it.
  useEffect(() => {
    if (!open || !docKey) return;
    const seq = ++previewSeqRef.current;
    const curLive = getCurrentDoc();

    const isStale = () => seq !== previewSeqRef.current || !openRef.current || activeDocKeyRef.current !== docKey;

    const run = async () => {
      setExpandedFolds(new Set());
      setActiveChangeIdx(0);

      if (selectedId === LIVE_ID) {
        setSelectedState(curLive ? { id: LIVE_ID, doc: curLive } : null);
        if (!compareTargetId) {
          setCompareDoc(null);
          setLoadingDoc(false);
          return;
        }
        const cachedPrev = docCacheRef.current.get(`${docKey}:${compareTargetId}`);
        if (cachedPrev) {
          setCompareDoc(cachedPrev);
          setLoadingDoc(false);
          return;
        }
        setLoadingDoc(true);
        const prevDoc = await loadCached(docKey, compareTargetId);
        if (!isStale()) {
          setCompareDoc(prevDoc);
          setLoadingDoc(false);
        }
        return;
      }

      const cachedSel = docCacheRef.current.get(`${docKey}:${selectedId}`);
      let doc: PMNode | null;
      if (cachedSel) {
        doc = cachedSel;
        setSelectedState({ id: selectedId, doc });
        setLoadingDoc(false);
      } else {
        setLoadingDoc(true);
        setCompareDoc(null);
        doc = await loadCached(docKey, selectedId);
        if (isStale()) return;
        setSelectedState(doc ? { id: selectedId, doc } : null);
      }

      if (!compareTargetId) {
        setCompareDoc(null);
        setLoadingDoc(false);
        return;
      }

      if (compareTargetId === LIVE_ID) {
        setCompareDoc(curLive);
        setLoadingDoc(false);
        return;
      }

      const cachedCmp = docCacheRef.current.get(`${docKey}:${compareTargetId}`);
      if (cachedCmp) {
        setCompareDoc(cachedCmp);
        setLoadingDoc(false);
        return;
      }

      if (!cachedSel) setLoadingDoc(true);
      const olderDoc = await loadCached(docKey, compareTargetId);
      if (!isStale()) {
        setCompareDoc(olderDoc);
        setLoadingDoc(false);
      }
    };

    void run();
    return () => {
      if (previewSeqRef.current === seq) previewSeqRef.current++;
    };
  }, [open, docKey, selectedId, compareTargetId, getCurrentDoc, loadCached]);

  // Compute fast two-level diff only when Show Changes is active and we have both docs
  const diff = useMemo(() => {
    if (!showChanges || !selectedDoc || !compareDoc) return null;
    // When comparing vs current, show changes from selected -> current (or current -> selected):
    // Google Docs highlights what THIS version changed relative to the baseline.
    return diffDocs(compareDoc, selectedDoc);
  }, [showChanges, selectedDoc, compareDoc]);

  // Render preview DOM directly via DocumentFragment for instant performance even on 10k-paragraph docs
  useLayoutEffect(() => {
    const host = docContainerRef.current;
    if (!host || !open) return;
    host.innerHTML = '';
    changeElsRef.current = [];
    if (!selectedDoc) return;

    const frag = document.createDocumentFragment();
    const changeEls: HTMLElement[] = [];

    if (!diff) {
      // Clean pure view of the document at this exact point in time
      selectedDoc.forEach((node) => {
        frag.appendChild(renderBlockElement(node));
      });
      host.appendChild(frag);
      return;
    }

    if (diff.stats.totalChanges === 0) {
      const note = document.createElement('div');
      note.className = 'vh-no-diff';
      note.textContent = compareMode === 'current' && selectedId !== LIVE_ID
        ? 'No differences from the current document.'
        : 'No text or formatting changes from the previous version.';
      frag.appendChild(note);
      selectedDoc.forEach((node) => {
        frag.appendChild(renderBlockElement(node));
      });
      host.appendChild(frag);
      return;
    }

    const blocks = diff.blocks;
    const shouldFold = changesOnly || blocks.length > 250;

    // Build contiguous runs so long unchanged stretches collapse cleanly on huge files
    let i = 0;
    while (i < blocks.length) {
      const b = blocks[i];
      if (b.kind !== 'same') {
        const el = b.kind === 'modified'
          ? renderModifiedElement(b)
          : renderBlockElement(b.node, b.kind === 'added' ? 'vh-added' : 'vh-removed');
        changeEls.push(el);
        frag.appendChild(el);
        i++;
        continue;
      }

      // Measure contiguous unchanged run [i, end)
      let end = i;
      while (end < blocks.length && blocks[end].kind === 'same') end++;
      const runLen = end - i;
      const keepStart = i === 0 ? 0 : CONTEXT_BLOCKS;
      const keepEnd = end === blocks.length ? 0 : CONTEXT_BLOCKS;
      const foldableStart = i + keepStart;
      const foldableEnd = end - keepEnd;
      const foldableCount = foldableEnd - foldableStart;

      if (shouldFold && foldableCount >= FOLD_THRESHOLD && !expandedFolds.has(foldableStart)) {
        for (let k = i; k < foldableStart; k++) {
          frag.appendChild(renderBlockElement((blocks[k] as Extract<DiffBlock, { kind: 'same' }>).node));
        }
        const btn = document.createElement('button');
        btn.className = 'vh-fold';
        btn.type = 'button';
        btn.textContent = `Show ${foldableCount.toLocaleString('en-US')} unchanged ${foldableCount === 1 ? 'paragraph' : 'paragraphs'}`;
        const foldKey = foldableStart;
        btn.onclick = () => setExpandedFolds((prev) => new Set(prev).add(foldKey));
        frag.appendChild(btn);
        for (let k = foldableEnd; k < end; k++) {
          frag.appendChild(renderBlockElement((blocks[k] as Extract<DiffBlock, { kind: 'same' }>).node));
        }
      } else {
        for (let k = i; k < end; k++) {
          frag.appendChild(renderBlockElement((blocks[k] as Extract<DiffBlock, { kind: 'same' }>).node));
        }
      }
      i = end;
    }

    changeElsRef.current = changeEls;
    host.appendChild(frag);
    // loadingDoc swaps the container out and back in: the new, empty one has to be filled again
  }, [open, loadingDoc, selectedDoc, diff, changesOnly, expandedFolds, compareMode, selectedId]);

  const jumpToChange = useCallback((nextIdx: number) => {
    const els = changeElsRef.current;
    if (!els.length) return;
    const idx = ((nextIdx % els.length) + els.length) % els.length;
    setActiveChangeIdx(idx);
    for (const el of els) delete el.dataset.focusChg;
    const target = els[idx];
    target.dataset.focusChg = '1';
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, []);

  const handleSaveNamedSnapshot = useCallback(async () => {
    const doc = getCurrentDoc();
    if (!doc) return;
    const name = liveNameDraft.trim() || `Snapshot · ${formatTime(Date.now())}`;
    const res = await historyManager.snapshotNow(docId, doc, { name: docName, path: docPath }, 'named', name);
    setNamingLive(false);
    setLiveNameDraft('');
    if (res) {
      flash(`Saved version “${name}”`);
      await refreshList(res.version.id);
    }
  }, [getCurrentDoc, liveNameDraft, docId, docName, docPath, flash, refreshList]);

  const handleCommitRename = useCallback(async (versionId: string) => {
    if (!listData) return;
    // Enter then blur commit once; a cancelled (Escape) or already-committed rename doesn't commit on blur
    if (renamingRef.current !== versionId || committingRef.current === versionId) return;
    const targetKey = listData.docKey;
    committingRef.current = versionId;
    let updated: Awaited<ReturnType<typeof historyManager.renameVersion>> = null;
    try {
      updated = await historyManager.renameVersion(targetKey, versionId, renameDraft);
    } finally {
      if (committingRef.current === versionId) committingRef.current = null;
    }
    // another version's rename may have opened meanwhile: only close this one
    if (renamingRef.current === versionId) setRenamingId(null);
    if (!openRef.current || activeDocKeyRef.current !== targetKey) return;
    if (updated) {
      setListState((prev) =>
        prev && prev.data.docKey === targetKey
          ? { ...prev, data: { ...prev.data, versions: prev.data.versions.map((v) => (v.id === versionId ? updated! : v)) } }
          : prev
      );
    }
    await refreshList(selectedId);
  }, [listData, renameDraft, refreshList, selectedId, setRenamingId]);

  const handleDeleteVersion = useCallback(async (versionId: string) => {
    if (!listData) return;
    const targetKey = listData.docKey;
    await historyManager.deleteVersion(targetKey, versionId);
    docCacheRef.current.delete(`${docId}:${targetKey}:${versionId}`);
    if (!openRef.current || activeDocKeyRef.current !== targetKey) return;
    const nextSel = selectedId === versionId ? LIVE_ID : selectedId;
    await refreshList(nextSel);
  }, [docId, listData, selectedId, refreshList]);

  const handleRestore = useCallback(async () => {
    if (!selectedVersion || !selectedDoc || restoring) return;
    setRestoring(true);
    try {
      const curDoc = getCurrentDoc();
      if (curDoc) {
        await historyManager.snapshotNow(docId, curDoc, { name: docName, path: docPath }, 'restore', undefined, 'Safety snapshot before restore');
      }
      await onRestore(selectedDoc, selectedVersion);
      onClose();
    } finally {
      setRestoring(false);
    }
  }, [selectedVersion, selectedDoc, restoring, getCurrentDoc, docId, docName, docPath, onRestore, onClose]);

  const handleCopyToTab = useCallback(() => {
    if (!selectedVersion || !selectedDoc) return;
    const label = selectedVersion.name
      ? `${docName} (${selectedVersion.name})`
      : `${docName} (${formatTime(selectedVersion.ts)})`;
    onCopyToTab(selectedDoc, label);
    onClose();
  }, [selectedVersion, selectedDoc, docName, onCopyToTab, onClose]);

  // Keyboard navigation inside Version History overlay
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      const inInput = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (renamingId) setRenamingId(null);
        else if (namingLive) setNamingLive(false);
        else onClose();
        return;
      }
      if (inInput) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const ids = [LIVE_ID, ...visibleVersions.map((v) => v.id)];
        const cur = ids.indexOf(selectedId);
        const next = Math.max(0, Math.min(ids.length - 1, (cur < 0 ? 0 : cur) + (e.key === 'ArrowDown' ? 1 : -1)));
        setSelectedId(ids[next]);
      } else if ((e.key === 'j' || e.key === 'n') && diff && diff.stats.totalChanges > 0) {
        e.preventDefault();
        jumpToChange(activeChangeIdx + 1);
      } else if ((e.key === 'k' || e.key === 'p') && diff && diff.stats.totalChanges > 0) {
        e.preventDefault();
        jumpToChange(activeChangeIdx - 1);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, renamingId, namingLive, onClose, visibleVersions, selectedId, diff, activeChangeIdx, jumpToChange]);

  // Group versions by day heading (Today, Yesterday, Dec 14...)
  const grouped = useMemo(() => {
    const now = Date.now();
    const groups: { label: string; items: HistoryVersionMeta[] }[] = [];
    for (const v of visibleVersions) {
      const label = dayGroupLabel(v.ts, now);
      const last = groups[groups.length - 1];
      if (last && last.label === label) last.items.push(v);
      else groups.push({ label, items: [v] });
    }
    return groups;
  }, [visibleVersions]);

  const curWords = useMemo(() => {
    if (!open) return 0;
    const d = getCurrentDoc();
    return d ? quickWordCount(d) : 0;
  }, [getCurrentDoc, open, docKey]);

  if (!open) return null;

  const isLive = selectedId === LIVE_ID;
  const headerTitle = isLive
    ? 'Current version'
    : selectedVersion?.name || (selectedVersion ? formatFullStamp(selectedVersion.ts) : 'Version');
  const headerPill = isLive
    ? { label: dirty ? 'Unsaved' : 'Current', cls: 'live' }
    : selectedVersion
      ? { label: KIND_LABEL[selectedVersion.kind], cls: selectedVersion.kind }
      : null;

  return (
    <div className="vh-overlay" role="dialog" aria-modal="true" aria-label="Version history">
      <header className="vh-bar">
        <button className="vh-back" onClick={onClose} title="Back to editor (Esc)">
          <SvgIcon name="back" />
          <span>Back</span>
        </button>

        <div className="vh-head-info">
          <div className="vh-head-titles">
            <div className="vh-head-title">
              <span>{headerTitle}</span>
              {headerPill && <span className={`vh-pill ${headerPill.cls}`}>{headerPill.label}</span>}
            </div>
            <div className="vh-head-sub">
              {docName}
              {!isLive && selectedVersion ? ` · ${formatFullStamp(selectedVersion.ts)} · ${selectedVersion.words.toLocaleString('en-US')} words` : ` · ${curWords.toLocaleString('en-US')} words`}
            </div>
          </div>
        </div>

        {showChanges && diff && diff.stats.totalChanges > 0 && (
          <div className="vh-diff-nav" aria-label="Changes">
            <span className="vh-diff-counts">
              {diff.stats.addedWords > 0 && <span className="vh-add-ct">+{diff.stats.addedWords}</span>}
              {diff.stats.removedWords > 0 && <span className="vh-del-ct">−{diff.stats.removedWords}</span>}
              <span>{diff.stats.totalChanges} {diff.stats.totalChanges === 1 ? 'change' : 'changes'}</span>
            </span>
            <button className="vh-nav-btn" title="Previous change (k)" onClick={() => jumpToChange(activeChangeIdx - 1)}>
              <SvgIcon name="up" />
            </button>
            <button className="vh-nav-btn" title="Next change (j)" onClick={() => jumpToChange(activeChangeIdx + 1)}>
              <SvgIcon name="caret" />
            </button>
            <button className="vh-chip-btn" data-on={changesOnly || undefined} title="Collapse unchanged sections" onClick={() => setChangesOnly((c) => !c)}>
              {changesOnly ? 'Full doc' : 'Changes only'}
            </button>
          </div>
        )}

        <div className="vh-acts">
          {namingLive ? (
            <form className="vh-name-bar" onSubmit={(e) => { e.preventDefault(); void handleSaveNamedSnapshot(); }}>
              <input
                ref={nameInputRef}
                className="vh-name-input"
                placeholder="Version name (e.g. Pre-Finals 1AC)…"
                value={liveNameDraft}
                maxLength={120}
                onChange={(e) => setLiveNameDraft(e.target.value)}
              />
              <button type="submit" className="vh-btn primary">Save</button>
              <button type="button" className="vh-btn" onClick={() => setNamingLive(false)}>Cancel</button>
            </form>
          ) : isLive ? (
            <button className="vh-btn primary" onClick={() => setNamingLive(true)}>
              <SvgIcon name="tag" />
              <span>Name current version</span>
            </button>
          ) : (
            <>
              <button className="vh-btn" disabled={!selectedDoc} onClick={handleCopyToTab} title="Open this version in a new tab without replacing your current file">
                <SvgIcon name="copy" />
                <span>Copy to new tab</span>
              </button>
              <button className="vh-btn primary" disabled={!selectedDoc || restoring} onClick={() => void handleRestore()}>
                <SvgIcon name="history" />
                <span>{restoring ? 'Restoring…' : 'Restore this version'}</span>
              </button>
            </>
          )}
        </div>
      </header>

      <div className="vh-body">
        <div ref={previewRef} className="vh-preview">
          {loadingDoc ? (
            <div className="vh-loading">Loading version…</div>
          ) : (
            <div className="page">
              <div ref={docContainerRef} className="ProseMirror vh-doc" />
            </div>
          )}
        </div>

        <aside className="vh-side" aria-label="Version timeline">
          <div className="vh-side-head">
            <h2>Version history</h2>
            <label className="vh-save-tog" title="Toggle saving version history and keystroke crash journal">
              <span>Save</span>
              <button
                type="button"
                className="st-tog"
                role="switch"
                aria-checked={historyEnabled}
                aria-label="Save version history"
                onClick={() => setPref(P.versionHistory, !historyEnabled)}
              >
                <i />
              </button>
            </label>
          </div>

          {!historyEnabled && (
            <div className="vh-paused">
              History saving is off. Existing versions stay readable here; turn Save on to record new checkpoints and crash journaling.
            </div>
          )}

          <div className="vh-filters">
            <div className="vh-seg" role="tablist" aria-label="Filter versions">
              <button role="tab" aria-selected={!filterNamed} data-on={!filterNamed || undefined} onClick={() => setFilterNamed(false)}>
                All
              </button>
              <button role="tab" aria-selected={filterNamed} data-on={filterNamed || undefined} onClick={() => setFilterNamed(true)}>
                Named
              </button>
            </div>
            <button className="vh-snap-btn" onClick={() => { setSelectedId(LIVE_ID); setNamingLive(true); }} title="Save a named snapshot right now">
              <SvgIcon name="plus" />
              <span>Snapshot</span>
            </button>
          </div>

          <div className="vh-list" role="listbox" aria-label="Saved versions">
            {/* Live current document row */}
            <div className="vh-day">Now</div>
            <div
              className="vh-row"
              role="option"
              aria-selected={isLive}
              data-on={isLive || undefined}
              onClick={() => setSelectedId(LIVE_ID)}
            >
              <span className="vh-dot live" />
              <div className="vh-row-main">
                <div className="vh-row-top">
                  <span className="vh-row-title">Current version</span>
                </div>
                <div className="vh-row-meta">
                  <span>{dirty ? 'Unsaved changes' : 'Saved'}</span>
                  <span>·</span>
                  <span>{curWords.toLocaleString('en-US')} words</span>
                </div>
              </div>
            </div>

            {loadingList && !versions.length && (
              <div className="vh-empty">Loading timeline…</div>
            )}

            {!loadingList && !visibleVersions.length && (
              <div className="vh-empty">
                <b>{filterNamed ? 'No named versions yet' : 'No saved snapshots yet'}</b>
                {filterNamed
                  ? 'Click Snapshot above or hover any version to name it.'
                  : 'Versions are saved automatically when you open, save, or pause after editing.'}
              </div>
            )}

            {grouped.map((g) => (
              <div key={g.label}>
                <div className="vh-day">{g.label}</div>
                {g.items.map((v) => {
                  const on = selectedId === v.id;
                  const isRenaming = renamingId === v.id;
                  const delta = v.deltaWords;
                  const deltaText = delta > 0 ? `+${delta}w` : delta < 0 ? `${delta}w` : '';
                  return (
                    <div
                      key={v.id}
                      className="vh-row"
                      role="option"
                      aria-selected={on}
                      data-on={on || undefined}
                      onClick={() => { if (!isRenaming) setSelectedId(v.id); }}
                    >
                      <span className={`vh-dot ${v.kind}`} />
                      <div className="vh-row-main">
                        {isRenaming ? (
                          <form onSubmit={(e) => { e.preventDefault(); void handleCommitRename(v.id); }} onClick={(e) => e.stopPropagation()}>
                            <input
                              ref={renameInputRef}
                              className="vh-rename-in"
                              value={renameDraft}
                              placeholder="Name this version…"
                              maxLength={120}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => void handleCommitRename(v.id)}
                            />
                          </form>
                        ) : (
                          <div className="vh-row-top">
                            <span className="vh-row-title">{v.name || formatTime(v.ts)}</span>
                          </div>
                        )}
                        <div className="vh-row-meta">
                          {v.name && <span>{formatTime(v.ts)}</span>}
                          <span>{KIND_LABEL[v.kind]}</span>
                          {deltaText && <span className={`vh-row-delta ${delta > 0 ? 'pos' : 'neg'}`}>{deltaText}</span>}
                          {!deltaText && <span>{v.words.toLocaleString('en-US')}w</span>}
                        </div>
                      </div>
                      {!isRenaming && (
                        <div className="vh-row-acts" onClick={(e) => e.stopPropagation()}>
                          <button
                            className="vh-row-ico"
                            title="Name this version"
                            aria-label="Name this version"
                            onClick={() => { setRenamingId(v.id); setRenameDraft(v.name ?? ''); }}
                          >
                            <SvgIcon name="tag" />
                          </button>
                          <button
                            className="vh-row-ico"
                            title="Delete version"
                            aria-label="Delete version"
                            onClick={() => void handleDeleteVersion(v.id)}
                          >
                            <SvgIcon name="trash" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          <footer className="vh-side-foot">
            <div className="vh-foot-row">
              <label className="vh-check">
                <input type="checkbox" checked={showChanges} onChange={(e) => setShowChanges(e.target.checked)} />
                <span>Show changes</span>
              </label>
              {showChanges && !isLive && (
                <div className="vh-seg" role="group" aria-label="Compare against">
                  <button data-on={compareMode === 'prev' || undefined} onClick={() => setCompareMode('prev')}>vs prev</button>
                  <button data-on={compareMode === 'current' || undefined} onClick={() => setCompareMode('current')}>vs now</button>
                </div>
              )}
            </div>
            <div className="vh-storage">
              {versions.length} {versions.length === 1 ? 'version' : 'versions'}
              {listData && listData.totalBytes > 0 ? ` · ${formatBytes(listData.totalBytes)} on disk` : ''}
            </div>
          </footer>
        </aside>
      </div>
    </div>
  );
}, propsEqual);

/**
 * Memoized Version History overlay. Exported as a function wrapper over the memoized
 * inner component so consumers checking `typeof VersionHistory === 'function'` remain compatible.
 */
export function VersionHistory(props: VersionHistoryProps) {
  return <VersionHistoryInner {...props} />;
}
