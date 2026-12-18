import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { bridge, type IndexedFile } from '../editor/host';
import { collectHits, folderChildren, folderIndex, folderTrail, isUnder, rankHits, shortDate, type FileHit } from './file-search';
import type { Recent } from './recents';
import { PinIcon, StarIcon, loadHidden, loadPinned, loadStarred } from './starred';
import { SvgIcon } from './icons';
import { IS_MAC } from '../editor/keybinds';
import './palette.css';

const motion = () => typeof matchMedia === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches && typeof Element.prototype.animate === 'function';
/** The box of a label's glyphs, not its padding or icon, so a name gliding between a row and the breadcrumb lands exactly. */
function textRect(el: Element) {
  const r = document.createRange();
  const t = el.lastChild;
  r.selectNodeContents(t && t.nodeType === 3 ? t : el);
  return r.getBoundingClientRect();
}
type Flight = { text: string; rect: DOMRect; size: number; to: 'crumb' | string };
/** Glide a copy of a name from where it was to `to`'s text, scaling between their font sizes, then show `to`. */
function glide(f: Flight, to: HTMLElement) {
  const b = textRect(to), size = parseFloat(getComputedStyle(to).fontSize) || f.size;
  const g = document.createElement('div');
  g.className = 'pk-fly';
  g.textContent = f.text;
  Object.assign(g.style, { left: `${f.rect.left}px`, top: `${f.rect.top}px`, fontSize: `${f.size}px` });
  document.body.appendChild(g);
  to.style.visibility = 'hidden';
  const end = () => { g.remove(); to.style.visibility = ''; };
  const a = g.animate([{ transform: 'none' }, { transform: `translate(${b.left - f.rect.left}px, ${b.top - f.rect.top}px) scale(${size / f.size})` }],
    { duration: 380, easing: 'cubic-bezier(.3,.9,.25,1)' });
  a.onfinish = end;
  a.oncancel = end;
}

/** Digits that change roll in, so a count reads as changing rather than blinking. */
function Roll({ text }: { text: string }) {
  return <span className="pk-roll">{[...text].map((c, i) => <span key={`${i}${c}`} data-d={/\d/.test(c) || undefined}>{c}</span>)}</span>;
}

const EMPTY_HITS: FileHit[] = [];
const EMPTY_INDEX = new Map<string, FileHit>();
const EMPTY_MTIME = new Map<string, number>();
const EMPTY_BY_PATH = new Map<string | undefined, FileHit>();
const EMPTY_KIDS: { folders: FileHit[]; files: IndexedFile[] } = { folders: [], files: [] };
const EMPTY_TRAIL: { name: string; path: string | null }[] = [{ name: 'Files', path: null }];

const sameStrings = (a: readonly string[], b: readonly string[]) =>
  a === b || (a.length === b.length && a.every((x, i) => x === b[i]));
const sameDocs = (a: readonly { id: number; name: string; path?: string }[], b: readonly { id: number; name: string; path?: string }[]) =>
  a === b || (a.length === b.length && a.every((x, i) => x.id === b[i].id && x.name === b[i].name && x.path === b[i].path));
const sameFiles = (a: readonly IndexedFile[], b: readonly IndexedFile[]) =>
  a === b || (a.length === b.length && a.every((x, i) => x.path === b[i].path && x.mtime === b[i].mtime && x.root === b[i].root));

/** Like useMemo, but while `active` is false it does zero work and keeps the last value so reopening is instant. */
function useOpenMemo<T>(active: boolean, compute: () => T, deps: readonly unknown[], empty: T): T {
  const cache = useRef<{ deps: readonly unknown[]; value: T } | null>(null);
  if (!active) return cache.current ? cache.current.value : empty;
  const prev = cache.current;
  if (prev && prev.deps.length === deps.length && prev.deps.every((d, i) => Object.is(d, deps[i]))) {
    return prev.value;
  }
  const value = compute();
  cache.current = { deps, value };
  return value;
}

/** Cmd-K: search open documents, recent files and the folders allowed in Settings, and open one; or browse those folders. */
export const Palette = memo(function Palette(props: {
  open: boolean;
  onClose: () => void;
  docs: { id: number; name: string; path?: string }[];
  recents: Recent[];
  onPick: (h: FileHit) => void;
  /** Search blocks: can it read this file, and list its headings to insert from (in the command center) */
  canBlocks?: (h: FileHit) => boolean;
  onBlocks?: (h: FileHit) => void;
  onSettings: () => void;
}) {
  const { open } = props;
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const [files, setFiles] = useState<IndexedFile[]>([]);
  const [folders, setFolders] = useState<number | null>(null); // how many folders are allowed (null: not asked yet)
  const [roots, setRoots] = useState<string[]>([]);
  const [starred, setStarred] = useState<string[]>(loadStarred);
  const [pinned, setPinned] = useState<string[]>(loadPinned);
  const [hidden, setHidden] = useState<string[]>(loadHidden);
  // Enter on a file asks: search its blocks, or open it (Mod-Enter opens straight away)
  const [choice, setChoice] = useState<{ hit: FileHit; at: number } | null>(null);
  // the folder being browsed (null: the top). The rows trail the breadcrumb by a beat while the old ones fade out.
  const [dir, setDir] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const [phase, setPhase] = useState<'' | 'leave' | 'enter'>('');
  const [menu, setMenu] = useState(false); // the folders the breadcrumb's ··· stands for
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const trailRef = useRef<HTMLElement>(null);
  const flight = useRef<Flight | null>(null);
  const focus = useRef<string | null>(null); // going up: the folder we came out of, to put the cursor on
  const timers = useRef<number[]>([]);
  const lifted = useRef<HTMLElement | null>(null); // the row name hidden while its copy glides up
  const filesVer = useRef(-1);
  // stop any move between folders: its timers, its gliding copy, and show the name it lifted
  const settle = () => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    // cancel, not just remove: a glide's cancel shows the crumb or row name it was standing in for
    document.querySelectorAll('.pk-fly').forEach((e) => { e.getAnimations?.().forEach((a) => a.cancel()); e.remove(); });
    lifted.current?.style.removeProperty('visibility');
    lifted.current = null;
    focus.current = null;
    flight.current = null;
  };

  useLayoutEffect(() => {
    if (!open) return;
    setQuery('');
    setAt(0);
    setChoice(null);
    setDir(null);
    setShown(null);
    setPhase('');
    setMenu(false);
    settle();
    const nextStarred = loadStarred(), nextPinned = loadPinned(), nextHidden = loadHidden();
    setStarred((prev) => (sameStrings(prev, nextStarred) ? prev : nextStarred));
    setPinned((prev) => (sameStrings(prev, nextPinned) ? prev : nextPinned));
    setHidden((prev) => (sameStrings(prev, nextHidden) ? prev : nextHidden));
    inputRef.current?.focus();
    let live = true;
    void bridge.indexFolders?.().then((f) => {
      if (!live) return;
      setFolders(f.length);
      const nextRoots = f.filter((x) => !x.missing).map((x) => x.path);
      setRoots((prev) => (sameStrings(prev, nextRoots) ? prev : nextRoots));
    }, () => {});
    if (bridge.indexedFilesSince) {
      void bridge.indexedFilesSince(filesVer.current).then((res) => {
        if (!live) return;
        filesVer.current = res.version;
        if (res.files !== null) setFiles(res.files);
      }, () => {});
    } else {
      void bridge.indexedFiles?.().then((f) => {
        if (live) setFiles((prev) => (sameFiles(prev, f) ? prev : f));
      }, () => {});
    }
    return () => { live = false; };
  }, [open]);
  useEffect(() => {
    settle();
    if (!open) {
      // reset transient view state on close so the next open renders cleanly in a single pass
      setQuery('');
      setAt(0);
      setChoice(null);
      setDir(null);
      setShown(null);
      setPhase('');
      setMenu(false);
    }
    return settle;
  }, [open]);

  // hooks run before the `if (!open)` below, and App renders on every transaction: closed, do nothing;
  // reopening with unchanged inputs reuses the last index and hit list instead of rescanning every file
  const docsRef = useRef(props.docs);
  if (open && !sameDocs(docsRef.current, props.docs)) docsRef.current = props.docs;
  const stableDocs = docsRef.current;
  // stars only count in a search: with the box empty they'd hide a recent copy without showing themselves
  const typing = !!query.trim();
  const all = useOpenMemo(open, () => collectHits(stableDocs, props.recents, files, typing ? starred : [], pinned, hidden), [stableDocs, props.recents, files, typing, starred, pinned, hidden], EMPTY_HITS);
  const index = useOpenMemo(open, () => folderIndex(files, roots, hidden), [files, roots, hidden], EMPTY_INDEX);
  const mtime = useOpenMemo(open && shown !== null, () => new Map(files.map((f) => [f.path, f.mtime])), [files], EMPTY_MTIME);
  // App re-renders on every editor transaction and rebuilds `docs`, so keep what scans every file off `all`
  const kids = useOpenMemo(open, () => folderChildren(index, files, shown), [index, files, shown], EMPTY_KIDS);
  const byPath = useOpenMemo(open && shown !== null, () => new Map(all.map((h) => [h.path, h])), [all], EMPTY_BY_PATH);
  const hits = useOpenMemo(open, () => {
    // a search inside a folder looks only under it, and finds its folders too
    if (typing) {
      const inside = (h: FileHit) => shown === null || (!!h.path && isUnder(h.path, shown));
      return rankHits([...all.filter(inside), ...[...index.values()].filter(inside)], query);
    }
    // the top, with no query: pinned files, then what's open, then recent files, then the search folders
    if (shown === null) return [...rankHits(all.filter((h) => h.kind !== 'file' || h.pinned), ''), ...kids.folders];
    const inside = kids.files.flatMap((f) => byPath.get(f.path) ?? []).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    return [...kids.folders, ...inside];
  }, [all, index, kids, byPath, typing, query, shown], EMPTY_HITS);
  const trail = useOpenMemo(open, () => folderTrail(index, dir), [index, dir], EMPTY_TRAIL);
  const cur = Math.min(at, hits.length - 1);
  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    if (!list || (cur <= 0 && list.scrollTop === 0)) return;
    list.querySelector('[data-on]')?.scrollIntoView({ block: 'nearest' });
  }, [open, cur, hits]);

  // a folder just opened: its name glides from the row up into the breadcrumb
  useLayoutEffect(() => {
    const f = flight.current, to = trailRef.current?.querySelector<HTMLElement>('[data-cur]');
    if (f?.to === 'crumb' && to) { flight.current = null; glide(f, to); }
  }, [dir]);
  // back up a level: the cursor lands on the folder we left, and its name glides down into that row
  useLayoutEffect(() => {
    const back = focus.current;
    if (back === null) return;
    focus.current = null;
    const i = hits.findIndex((h) => h.path === back);
    if (i < 0) return;
    setAt(i);
    const f = flight.current, row = listRef.current?.querySelector<HTMLElement>(`#pk-${i}`), to = row?.querySelector<HTMLElement>('.pk-nm');
    if (f && f.to === back && row && to) {
      flight.current = null;
      // aim at where the name will rest, not where the row's blur-in starts it (5px low)
      row.style.animation = 'none';
      glide(f, to);
      row.style.removeProperty('animation');
    }
  }, [shown]); // only when the rows move to another folder
  if (!open) return null;

  const go = (to: string | null, fromRow?: Element | null) => {
    if (to === dir) return;
    // going up: put the cursor on the folder we came out of
    const i = trail.findIndex((c) => c.path === to);
    const back = i >= 0 ? trail[i + 1]?.path ?? null : null;
    setQuery('');
    setAt(0);
    setMenu(false);
    setChoice(null);
    inputRef.current?.focus(); // typing searches the new folder, and Backspace goes up
    settle();
    focus.current = back;
    if (!motion()) { setDir(to); setShown(to); setPhase(''); return; }
    const label = fromRow?.querySelector<HTMLElement>('.pk-nm');
    const crumb = back !== null ? [...(trailRef.current?.querySelectorAll<HTMLElement>('.pk-crumb') ?? [])].find((c) => c.dataset.path === back) : undefined;
    const from = label ?? crumb;
    if (from) {
      flight.current = { text: from.lastChild?.textContent ?? '', rect: textRect(from), size: parseFloat(getComputedStyle(from).fontSize), to: label ? 'crumb' : back! };
      if (label) { label.style.visibility = 'hidden'; lifted.current = label; }
    }
    setDir(to);
    setPhase('leave');
    timers.current.push(window.setTimeout(() => {
      lifted.current = null; // its row is gone now
      setShown(to);
      setPhase('enter');
      timers.current.push(window.setTimeout(() => setPhase(''), 600));
    }, 140));
  };
  const up = () => go(trail[trail.length - 2]?.path ?? null);
  const rowEl = (i: number) => listRef.current?.querySelector(`#pk-${i}`);

  const open1 = (h: FileHit | undefined) => { if (h) { props.onClose(); props.onPick(h); } };
  // while the old rows fade out (the breadcrumb is already on the new folder) they're not there to pick
  const moving = dir !== shown;
  const pick = (h: FileHit | undefined, mod = false, row?: Element | null) => {
    if (!h || moving) return;
    if (h.kind === 'folder') { go(h.path!, row); return; }
    if (!mod && props.onBlocks && props.canBlocks?.(h)) { setChoice({ hit: h, at: 0 }); return; }
    open1(h);
  };
  const choose = (i: number) => { const h = choice!.hit; if (i === 0) props.onBlocks!(h); else open1(h); };
  const onKey = (e: React.KeyboardEvent) => {
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    if (choice) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setChoice({ ...choice, at: 1 - choice.at }); }
      else if (e.key === 'Enter') { e.preventDefault(); choose(mod ? 1 : choice.at); }
      // Backspace backs out to the list, query and all; it doesn't take a letter on the way
      else if (e.key === 'Escape' || e.key === 'Backspace') { e.preventDefault(); e.stopPropagation(); setChoice(null); }
      return;
    }
    const caretAtEnd = !(e.target instanceof HTMLInputElement) || e.target.selectionStart === e.target.value.length;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (hits.length) setAt((cur + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length);
    } else if (e.key === 'Enter') { e.preventDefault(); pick(hits[cur], mod, rowEl(cur)); }
    else if (e.key === 'ArrowRight' && hits[cur]?.kind === 'folder' && caretAtEnd) { e.preventDefault(); pick(hits[cur], false, rowEl(cur)); }
    else if ((e.key === 'Backspace' || e.key === 'ArrowLeft') && !query && dir !== null) { e.preventDefault(); up(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (menu) setMenu(false); else if (query) { setQuery(''); setAt(0); } else props.onClose(); }
  };

  // with no query at the top: pinned, what's open, recent files, then the search folders, under their own labels
  let lastHead: string | null = null;
  const label = { open: 'Open', recent: 'Recent', file: 'Files', folder: 'Folders' };
  const where = (h: FileHit) => {
    const at = h.source && h.source !== h.folder && h.source !== h.name ? (h.folder ? `${h.source} › ${h.folder}` : h.source) : h.folder;
    const shownAt = typing && h.kind === 'open' ? 'Open' : at;
    return h.hidden ? `${shownAt} · ${h.hidden} more hidden` : shownAt;
  };
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const browsing = shown !== null && !typing;
  const nDirs = browsing ? hits.filter((h) => h.kind === 'folder').length : 0;
  const nFiles = browsing ? hits.length - nDirs : 0;
  const total = browsing ? hits.reduce((s, h) => s + (h.kind === 'folder' ? h.count ?? 0 : 1), 0) : 0;
  const n = trail.length;
  const crumbs = n > 3 ? [0, -1, n - 2, n - 1] : trail.map((_, i) => i);
  return (
    <div className="pk-back" onMouseDown={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
      <div className="pk pk-files" role="dialog" aria-modal="true" aria-label="Search files" onKeyDown={onKey}>
        <label className="pk-search">
          <SvgIcon name="search" />
          <input ref={inputRef} placeholder={dir === null ? 'Search files' : `Search ${trail[n - 1].name}`} aria-label="Search files" spellCheck={false} value={query}
            role="combobox" aria-expanded="true" aria-controls="pk-list" aria-activedescendant={choice ? `pk-${choice.at}` : hits[cur] ? `pk-${cur}` : undefined}
            onChange={(e) => { setQuery(e.target.value); setAt(0); setChoice(null); }} />
        </label>
        {!choice && (
          <nav ref={trailRef} className="pk-trail" aria-label="Folder" onMouseDown={(e) => { if (!(e.target as Element).closest('.pk-menu')) e.preventDefault(); }}>
            {crumbs.map((i, k) => (
              <Fragment key={i}>
                {k > 0 && <span className="pk-sep"><SvgIcon name="chevR" /></span>}
                {i < 0
                  ? <button className="pk-crumb pk-more" tabIndex={-1} aria-label="Folders in between" aria-expanded={menu} onClick={() => setMenu(!menu)}>···</button>
                  : <button className="pk-crumb" tabIndex={-1} data-path={trail[i].path ?? ''} data-cur={i === n - 1 || undefined} aria-current={i === n - 1 ? 'location' : undefined}
                    onClick={() => go(trail[i].path)}>{i === 0 && <span className="pk-logo"><SvgIcon name="logo" /></span>}{trail[i].name}</button>}
              </Fragment>
            ))}
            {typing && dir !== null && <span className="pk-scope">in {trail[n - 1].name}</span>}
            {menu && (
              <div className="pk-menu" role="menu" style={{ left: (trailRef.current?.querySelector<HTMLElement>('.pk-more')?.offsetLeft ?? 0) - 4 }}>
                {trail.slice(1, n - 2).map((c, k) => (
                  <button key={c.path} role="menuitem" style={{ paddingLeft: 8 + k * 14 }} onMouseDown={(e) => e.preventDefault()} onClick={() => go(c.path)}>
                    <SvgIcon name="open" />{c.name}
                  </button>
                ))}
              </div>
            )}
          </nav>
        )}
        {choice ? (
          <div ref={listRef} id="pk-list" className="pk-list pk-choice" role="listbox" aria-label={choice.hit.name}>
            <div className="pk-head">{choice.hit.name}</div>
            {['Search blocks', 'Open'].map((what, i) => (
              <div key={what} id={`pk-${i}`} className="pk-row" role="option" aria-selected={i === choice.at} data-on={i === choice.at || undefined}
                onMouseMove={() => { if (i !== choice.at) setChoice({ ...choice, at: i }); }} onClick={() => choose(i)}>
                <span className="pk-tile"><SvgIcon name={i ? 'doc' : 'search'} /></span>
                <span className="pk-nm">{what}</span>
                <span className="pk-in">{i ? `${IS_MAC ? '⌘' : 'Ctrl'}↵` : 'insert its blocks, hats and cards'}</span>
              </div>
            ))}
          </div>
        ) : (
        <div ref={listRef} id="pk-list" className="pk-list" role="listbox" aria-label={dir === null ? 'Files' : trail[n - 1].name} data-phase={phase || undefined}>
          {hits.map((h, i) => {
            const section = h.pinned ? 'Pinned' : label[h.kind];
            const head = !typing && shown === null && section !== lastHead ? section : null;
            lastHead = section;
            const folder = h.kind === 'folder';
            return (
              <div key={h.key} role="presentation">
                {head && <div className="pk-head">{head}</div>}
                <div id={`pk-${i}`} className="pk-row" role="option" aria-selected={i === cur} data-on={i === cur || undefined}
                  onMouseDown={(e) => e.preventDefault()} data-star={h.starred || h.pinned || undefined} style={{ '--i': Math.min(i, 12) } as CSSProperties}
                  title={h.hidden ? `${h.path}\n${h.hidden} ${h.hidden === 1 ? 'copy' : 'copies'} in other search folders hidden while this one is ${h.pinned ? 'pinned' : 'starred'}` : h.path}
                  onMouseMove={() => { if (i !== cur) setAt(i); }} onClick={(ev) => pick(h, IS_MAC ? ev.metaKey : ev.ctrlKey, ev.currentTarget)}>
                  <span className="pk-tile"><SvgIcon name={folder ? 'open' : 'doc'} /></span>
                  <span className="pk-nm">{h.name}</span>
                  {/* browsing a folder, a file's place is the breadcrumb, so show its date instead */}
                  {browsing && !folder ? <span className="pk-meta">{shortDate(mtime.get(h.path!) ?? 0)}</span>
                    : (typing || !folder) && <span className="pk-in">{where(h)}</span>}
                  {folder && <span className="pk-meta">{plural(h.count ?? 0, 'file')}</span>}
                  {folder && <span className="pk-chev"><SvgIcon name="chevR" /></span>}
                  {/* stars and pins are set in Settings > File search, here they only mark */}
                  {h.pinned ? <span className="pk-star" aria-label="Pinned" title="Pinned in Settings > File search"><PinIcon /></span>
                    : h.starred && <span className="pk-star" aria-label="Starred" title="Starred in Settings > File search"><StarIcon /></span>}
                </div>
              </div>
            );
          })}
          {!hits.length && <p className="pk-none">{query ? `No files${dir === null ? '' : ` in ${trail[n - 1].name}`} match “${query.trim()}”.` : dir !== null ? 'This folder is empty.' : 'No recent files yet. Pin files in Settings > File search to keep them here.'}</p>}
        </div>
        )}
        {browsing && !choice && (
          <div className="pk-stat" aria-live="polite">
            <Roll text={[nDirs && plural(nDirs, 'folder'), nFiles && plural(nFiles, 'file')].filter(Boolean).join(' · ') || 'Empty'} />
            {/* with subfolders, how much is under it all; without, the left side already says it */}
            {nDirs > 0 && <Roll text={`${plural(total, 'file')} inside`} />}
          </div>
        )}
        {bridge.indexedFiles && folders === 0 && (
          <button className="pk-foot" onClick={() => { props.onClose(); props.onSettings(); }}>
            Add folders in Settings to search all your files
          </button>
        )}
      </div>
    </div>
  );
});
