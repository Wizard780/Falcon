import { memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { EditorView } from 'prosemirror-view';
import type { Command, Transaction } from 'prosemirror-state';
import { searchOutline, type OutlineItem } from '../editor/outline';
import { alphabetize, canDrop, deleteSections, moveSections, sectionsSlice, selectSections, topSections } from '../editor/nav/sections';
import { copySlice } from '../editor/nav/clipboard';
import { clearNavScope, getNavScope, numberMarks, setNavScope, toggleRestart, toggleRole } from '../editor/nav/numbering';
import { READ_ALLOW_META } from '../editor/read';
import { copyModifier } from '../editor/nav/page-drag';
import { readSetting, type SettingSpec } from '../editor/tools';
import { onPrefs } from '../editor/prefs';
import { isReading } from '../editor/read';

import { outlineContentSetting, outlineHideSetting, outlineLevelSetting } from '../editor/nav-keys';
import { SvgIcon } from './icons';
import { tidyHeading } from './recents';
import { safeSet } from './storage';
import { reducedMotion } from './motion';
import { spine, type Spine } from './outline-spine';
import { outlinePreview, scrollerOf } from './outline-preview';
import { OL_DEFAULT, OL_MAX, OL_MIN, loadOutlineWidth, outlineMax, outlineWidth, saveOutlineWidth } from './outline-width';
import { IS_MAC } from '../editor/keybinds';
import { STACK_FOLD_AT, dragStack } from './outline-stack';
import './outline.css';

/** autoFocus for a box shown after load (Preact only sets the attribute, which browsers ignore then): a stable ref, so it runs once. */
const focusOnMount = (el: HTMLInputElement | null) => el?.focus();

const modKey = (e: { metaKey: boolean; ctrlKey: boolean }) => (IS_MAC ? e.metaKey : e.ctrlKey);
const save = (spec: SettingSpec, v: string | boolean) => safeSet(spec.key, typeof v === 'boolean' ? (v ? 'on' : 'off') : v);
/** No headings folded or opened by hand (shared, never changed). */
const NONE: ReadonlySet<string> = new Set();
type Folds = { key: string; folded: ReadonlySet<string>; opened: ReadonlySet<string> };

type Props = {
  active: number; shown: boolean; items: OutlineItem[]; depth: number; cur: number;
  /** labels from card numbering, one per row ('' for none) */
  numbers: string[];
  getView: () => EditorView | null;
  onDepth: (n: number) => void;
  onJump: (item: OutlineItem, index: number) => void;
  /** scroll the page to a row without moving the cursor or focus */
  onPeek: (item: OutlineItem) => void;
  flash: (msg: string) => void;
};
/** One file's outline in the stack the pane shows while files are split. */
export type OutlineSectionData = Omit<Props, 'shown' | 'flash'> & { name: string; focused: boolean; onFocus: () => void };
type SectionProps = Props & { label: string; focused: boolean; onFocus?: () => void; folded?: boolean; grow?: number; onUnfold?: () => void };

// ---------- the outline: attached to the document, docked on the page's left edge ----------

export const OutlinePane = memo(function OutlinePane(props: Props & { sections: OutlineSectionData[] | null }) {
  const { shown, sections } = props;
  // split files: each file's share of the pane (its flex-grow; none set = an even share) and which are folded to their name bar.
  // Kept for one set of files: join or unjoin one and they start even again, so a new file never lands as a sliver
  const ids = sections?.map((s) => s.active) ?? [];
  const idKey = ids.join(',');
  const [sizes, setSizes] = useState<{ key: string; grow: Record<number, number>; fold: Set<number> }>({ key: '', grow: {}, fold: new Set() });
  const { grow, fold } = sizes.key === idKey ? sizes : { grow: {} as Record<number, number>, fold: new Set<number>() };
  const [settling, setSettling] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const settleTimer = useRef(0);
  const endDrag = useRef<(() => void) | null>(null);
  // sizes change in one step (double-click, a fold, a drop): ease into them; a drag follows the pointer with no lag
  const settle = () => { setSettling(true); clearTimeout(settleTimer.current); settleTimer.current = window.setTimeout(() => setSettling(false), 260); };
  // the files changed or the pane went away mid-drag: let go, so the drag cursor doesn't stick to the whole app
  useEffect(() => () => endDrag.current?.(), [idKey]);
  useEffect(() => () => clearTimeout(settleTimer.current), []);

  const measure = () => {
    const secs = [...(scrollRef.current?.querySelectorAll<HTMLElement>(':scope > .ol-sec') ?? [])];
    const px = secs.map((s) => s.getBoundingClientRect().height);
    const pad = secs.map((s) => { const cs = getComputedStyle(s); return parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom); });
    const floor = secs.map((s, i) => (s.querySelector<HTMLElement>('.ol-head')?.offsetHeight ?? 0) + pad[i]);
    return { px, floor, pad };
  };
  // heights in px back to shares: a section at its floor folds, the rest grow in proportion, so a taller window keeps the split.
  // flex-grow shares out what's left after each section's padding, so the share is the height less the padding.
  // `from` set: a section this step made shorter than STACK_FOLD_AT folds too (one it made taller stays open)
  const apply = (px: number[], floor: number[], pad: number[], from?: number[]) => {
    const g: Record<number, number> = {}, f = new Set<number>();
    ids.forEach((id, i) => { if (px[i] <= floor[i] + 0.5 || (from && px[i] < STACK_FOLD_AT && px[i] < from[i])) f.add(id); else g[id] = px[i] - pad[i]; });
    if (ids.every((id) => f.has(id))) return; // something stays open
    setSizes({ key: idKey, grow: g, fold: f });
  };
  const grab = (k: number) => (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const line = e.currentTarget, y0 = e.clientY, { px, floor, pad } = measure(), root = document.documentElement;
    let dy = 0, raf = 0;
    line.setPointerCapture(e.pointerId); line.dataset.drag = ''; root.dataset.stackDrag = '';
    const move = (m: PointerEvent) => { dy = m.clientY - y0; cancelAnimationFrame(raf); raf = requestAnimationFrame(() => apply(dragStack(px, floor, k, dy), floor, pad)); };
    const stop = () => {
      cancelAnimationFrame(raf); endDrag.current = null;
      line.removeEventListener('pointermove', move); line.removeEventListener('lostpointercapture', up);
      delete line.dataset.drag; delete root.dataset.stackDrag;
    };
    // released (or capture lost): a press that never moved changes nothing
    const up = () => { stop(); if (dy) { settle(); apply(dragStack(px, floor, k, dy), floor, pad, px); } };
    endDrag.current = stop;
    line.addEventListener('pointermove', move); line.addEventListener('lostpointercapture', up);
  };
  const nudge = (k: number) => (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 64 : 16, dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
    if (!dy) return;
    e.preventDefault();
    // no easing here: a held key measures the next step from where the last one landed, not from mid-animation
    const { px, floor, pad } = measure();
    apply(dragStack(px, floor, k, dy), floor, pad, px);
  };
  const even = () => { settle(); setSizes({ key: idKey, grow: {}, fold: new Set() }); };
  // a folded file opens at the average share of the open ones
  const unfold = (id: number) => {
    const open = ids.filter((i) => !fold.has(i)).map((i) => grow[i] ?? 1);
    const f = new Set(fold); f.delete(id);
    settle();
    setSizes({ key: idKey, grow: { ...grow, [id]: open.length ? open.reduce((a, b) => a + b, 0) / open.length : 1 }, fold: f });
  };

  // hidden means gone: no strip on the page's edge, nothing to hover
  return (
    <aside className={`olp${shown ? ' shown' : ''}`} aria-hidden={!shown} data-stack={sections ? '' : undefined} data-settle={settling || undefined}>
      <OutlineGrip />
      <div className="sb-scroll" ref={scrollRef}>
        {sections
          ? sections.map((s, i) => [
            // the line between two files drags to share the pane out differently; a double-click evens it out
            i > 0 && <div key={`line-${s.active}`} className="ol-line" role="separator" aria-orientation="horizontal" tabIndex={0}
              aria-label={`Resize ${sections[i - 1].name} and ${s.name}`} title="Drag to resize · double-click to even out"
              onPointerDown={grab(i - 1)} onDoubleClick={even} onKeyDown={nudge(i - 1)} />,
            <OutlineSection key={s.active} {...s} label={s.name} shown={shown} flash={props.flash}
              folded={fold.has(s.active)} grow={grow[s.active] ?? 1} onUnfold={() => unfold(s.active)} />,
          ])
          : <OutlineSection {...props} label="Outline" focused />}
      </div>
    </aside>
  );
});

function OutlineSection(props: SectionProps) {
  const { shown, items, cur } = props;
  const [query, setQuery] = useState<string | null>(null);
  const [level, setLevel] = useState(() => readSetting(outlineLevelSetting) as string);
  const [hide, setHide] = useState(() => readSetting(outlineHideSetting) as boolean);
  const [content, setContent] = useState(() => readSetting(outlineContentSetting) as boolean);
  const [step, setStep] = useState(-1); // which match Up/Down is on
  const [relevel, setRelevel] = useState(0); // counts 1-4 clicks: the same number again still re-folds, like CardMirror
  // Import settings or Restore defaults changed them underneath
  useEffect(() => onPrefs(() => {
    setLevel(readSetting(outlineLevelSetting) as string); setHide(readSetting(outlineHideSetting) as boolean); setContent(readSetting(outlineContentSetting) as boolean);
  }), []);
  const lvRef = useRef<HTMLDivElement>(null);
  const hlRef = useRef<HTMLSpanElement>(null);
  // the 1-4 highlight slides to the chosen level
  useLayoutEffect(() => {
    if (!shown) return;
    const b = lvRef.current?.querySelector<HTMLElement>(`[data-lv="${props.depth}"]`);
    if (b && hlRef.current) hlRef.current.style.transform = `translateX(${b.offsetLeft - 2}px)`;
  }, [props.depth, shown]);

  // searching card text walks the whole doc: let typing in the box stay ahead of it
  const q = useDeferredValue((query ?? '').trim());
  const hits = useMemo(() => {
    const doc = props.getView()?.state.doc;
    return q && doc ? searchOutline(items, doc, q, level === 'all' ? 0 : Number(level), content) : null;
  }, [items, q, level, content, props.getView]);
  useEffect(() => setStep(-1), [hits]);

  const close = () => { setQuery(null); setStep(-1); };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (!hits?.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = hits.length, next = step < 0 ? (e.key === 'ArrowDown' ? 0 : n - 1) : (step + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
      setStep(next);
      props.onPeek(items[hits[next]]);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const i = hits[Math.max(step, 0)];
      props.onJump(items[i], i);
    }
  };
  const opt = (label: string, on: boolean, set: (v: boolean) => void, spec: SettingSpec, title: string) => (
    <button className="ol-tg" aria-pressed={on} title={title} onMouseDown={(e) => e.preventDefault()} onClick={() => { set(!on); save(spec, !on); }}>{label}</button>
  );

  return (
      // a press in another file's outline focuses that file first, so what it does acts there
      <section className="ol-sec" data-focus={props.focused || undefined} data-folded={props.folded || undefined} aria-label={props.label}
        style={props.grow !== undefined && !props.folded ? { flexGrow: props.grow } : undefined}
        onPointerDownCapture={props.focused ? undefined : props.onFocus} onFocusCapture={props.focused ? undefined : props.onFocus}>
        {/* the 1-4 buttons and the search box stay put while the list scrolls under them */}
        <div className="ol-top">
        {/* folded: the name bar opens it again, and a count says what's tucked away */}
        <div className="ol-head" {...(props.folded ? { role: 'button', tabIndex: 0, 'aria-expanded': false, onClick: props.onUnfold,
          onKeyDown: (e: React.KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onUnfold?.(); } } } : {})}>
          <span className="sb-label" title={props.folded ? `Open ${props.label}` : props.label}>{props.label}</span>
          {props.folded && <span className="ol-fold-ct">{items.filter((it) => it.level === 4).length}</span>}
          <div ref={lvRef} className="lv" role="group" aria-label="Outline depth">
            <span ref={hlRef} className="lv-hl" />
            {[1, 2, 3, 4].map((l) => { const t = `Show ${['pockets', 'down to hats', 'down to blocks', 'down to tags'][l - 1]}`; return <button key={l} data-lv={l} data-on={props.depth === l || undefined} aria-label={t} title={`${t} (${l} level${l > 1 ? 's' : ''} of headings; a level the file skips doesn't count)`} onClick={() => { props.onDepth(l); setRelevel((n) => n + 1); }}>{l}</button>; })}
          </div>
          <button className="sb-ico" title="Search the outline" aria-label="Search the outline" onClick={() => (query === null ? setQuery('') : close())}><SvgIcon name="search" /></button>
        </div>
        {query !== null && <>
          <input className="ol-q" ref={focusOnMount} placeholder="Search this outline" aria-label="Search outline" spellCheck={false} value={query}
            onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey} />
          <div className="ol-opts">
            <div className="ol-lv" role="radiogroup" aria-label="Search level">
              {outlineLevelSetting.kind === 'choice' && outlineLevelSetting.options.map(([v, name]) => (
                <button key={v} role="radio" aria-checked={level === v} title={v === 'all' ? 'Search every heading' : `Search ${name.toLowerCase()} only`}
                  onMouseDown={(e) => e.preventDefault()} onClick={() => { setLevel(v); save(outlineLevelSetting, v); }}>{v === 'all' ? 'All' : name[0]}</button>
              ))}
            </div>
            <span className="ol-br" />
            {opt('Hide others', hide, setHide, outlineHideSetting, 'Show only the matches and the headings above them')}
            {opt('Card text', content, setContent, outlineContentSetting, 'A heading also matches when the text under it does')}
          </div>
          {hits && <div className="ol-count">{hits.length ? `${step >= 0 ? `${step + 1} of ` : ''}${hits.length} ${hits.length === 1 ? 'match' : 'matches'} · ↑↓ to step, Enter to go` : 'No matches'}</div>}
        </>}
        </div>
        {/* with files stacked, each file's list scrolls in its own part of the pane */}
        <div className="ol-body">
        <OutlineRows key={props.active} items={items} depth={props.depth} relevel={relevel} cur={cur} hits={hits} hide={hide} step={hits && step >= 0 ? hits[step] : -1}
          numbers={props.numbers} getView={props.getView} onJump={props.onJump} flash={props.flash} visible={shown} follow={props.focused} />
        </div>
      </section>
  );
}

type RowsProps = {
  items: OutlineItem[]; depth: number; relevel: number; cur: number; hits: number[] | null; hide: boolean; step: number; numbers: string[];
  getView: () => EditorView | null; onJump: (item: OutlineItem, index: number) => void; flash: (msg: string) => void; visible: boolean;
  /** the focused file's outline: it keeps its lit row in view and takes the numbering keys (the others in a split stack don't) */
  follow: boolean;
};
type Drag = { heads: number[]; x: number; y: number; on: boolean; gap: number | null; raf: number; end?: (ok: boolean) => void };

/**
 * The outline's rows at a depth. Depth counts steps of nesting, not heading levels: depth 2 is a heading and what's right
 * under it, whatever that is, so a pocket of tags (an O/V) shows its tags, and a file without hats shows its blocks at
 * "down to hats". Headings past the depth show under one opened by hand, and search matches always show.
 */
export function outlineRows(items: OutlineItem[], depth: number, folded: ReadonlySet<string>, opened: ReadonlySet<string>, keep: boolean[] | null, hide: boolean) {
  const rows: { item: OutlineItem; i: number; open: boolean }[] = [];
  // each heading's step of nesting: 1 for a top heading, one more than the heading it sits under
  const nest: number[] = [];
  const above: number[] = [];
  for (const it of items) {
    while (above.length && above[above.length - 1] >= it.level) above.pop();
    above.push(it.level);
    nest.push(above.length);
  }
  let hideBelow = Infinity;
  const parents: { level: number; byHand: boolean }[] = [];
  items.forEach((item, i) => {
    if (keep && hide) { if (keep[i]) rows.push({ item, i, open: item.hasKids }); return; }
    const forced = !!keep?.[i];
    if (item.level > hideBelow && !forced) return;
    if (item.level <= hideBelow) hideBelow = Infinity;
    while (parents.length && parents[parents.length - 1].level >= item.level) parents.pop();
    // past the depth, a heading shows only under one you opened by hand (or when it's a search match)
    if (!forced && nest[i] > depth && !parents[parents.length - 1]?.byHand) { hideBelow = item.level; return; }
    const byHand = opened.has(item.key);
    const open = item.hasKids && (folded.has(item.key) ? false : nest[i] < depth || byHand);
    rows.push({ item, i, open });
    parents.push({ level: item.level, byHand: open && nest[i] >= depth });
    if (!open && hideBelow === Infinity) hideBelow = item.level;
  });
  return rows;
}

function sameHeadings(a: OutlineItem[], b: OutlineItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].level !== b[i].level || a[i].text !== b[i].text || a[i].key !== b[i].key) return false;
  }
  return true;
}

const OutlineRows = memo(function OutlineRows({ items, depth, relevel, cur, hits, hide, step, numbers, getView, onJump, flash, visible, follow }: RowsProps) {
  // folds and opens by hand last until the depth changes or a 1-4 button is pressed. They belong to that depth and press,
  // so the render that brings the heading you're in to the top already has them cleared (an effect would clear them a
  // render late, after the scroll below measured rows that were about to move)
  const foldKey = `${depth}:${relevel}`;
  const [folds, setFolds] = useState<Folds>({ key: foldKey, folded: NONE, opened: NONE });
  const { folded, opened } = folds.key === foldKey ? folds : { folded: NONE, opened: NONE };
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [drop, setDrop] = useState<{ top: number } | null>(null);
  const anchor = useRef(-1);
  const listRef = useRef<HTMLDivElement>(null);
  // the spine down the list's left edge; made when the list mounts (it isn't there while the outline is empty)
  const spineRef = useRef<Spine | null>(null);
  // placing it again when the list's size changes: a folded stacked file has no height until it unfolds
  const placeRef = useRef<() => void>(() => {});
  const spineEl = useCallback((el: SVGSVGElement | null) => {
    spineRef.current?.destroy();
    spineRef.current = el ? spine(el) : null;
    if (!el?.parentElement || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => placeRef.current());
    ro.observe(el.parentElement);
    const sp = spineRef.current!, destroy = sp.destroy;
    sp.destroy = () => { ro.disconnect(); destroy(); };
  }, []);
  const menuRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  // folds follow the heading's key (its text under its parents), so typing above it doesn't move them
  const keyOf = (item: OutlineItem) => item.key;
  const seenRelevel = useRef(relevel); // a new 1-4 click brings the heading you're in to the top of the list, like CardMirror
  // only clear selection when headings were added, removed, renamed, or reordered (not when typing in card bodies)
  const prevItemsRef = useRef(items);
  useEffect(() => {
    const prev = prevItemsRef.current;
    prevItemsRef.current = items;
    if (!sameHeadings(prev, items)) {
      setSel((s) => (s.size ? new Set() : s));
      setMenu((m) => (m ? null : m));
    }
  }, [items]);

  // the numbering keys act on a multi-selection here
  const selRef = useRef(sel);
  selRef.current = sel;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const outlineScope = useRef(() => (selRef.current.size > 1 ? [...selRef.current].map((i) => itemsRef.current[i]?.pos).filter((p) => p !== undefined) : [])).current;
  useEffect(() => { if (!follow) return; setNavScope(outlineScope); return () => clearNavScope(outlineScope); }, [outlineScope, follow]);
  // clicking in the page lets go of the outline's selection
  useEffect(() => {
    const down = (e: MouseEvent) => { if ((e.target as HTMLElement).closest?.('.ProseMirror')) setSel((s) => (s.size ? new Set() : s)); };
    document.addEventListener('mousedown', down, true);
    return () => document.removeEventListener('mousedown', down, true);
  }, []);

  // searching: matches plus the headings above them (Hide others), or the usual outline with them shown
  const keep = useMemo(() => {
    if (!hits) return null;
    const k = items.map(() => false);
    for (const i of hits) k[i] = true;
    const stack: number[] = [];
    items.forEach((it, i) => {
      while (stack.length && items[stack[stack.length - 1]].level >= it.level) stack.pop();
      if (k[i]) stack.forEach((s) => (k[s] = true));
      stack.push(i);
    });
    return k;
  }, [items, hits]);
  const hitSet = useMemo(() => new Set(hits ?? []), [hits]);

  const rows = useMemo(() => outlineRows(items, depth, folded, opened, keep, hide), [items, depth, folded, opened, keep, hide]);
  const toggle = (item: OutlineItem, open: boolean) => {
    const k = keyOf(item);
    setFolds((f) => {
      const was = f.key === foldKey ? f : { folded: NONE, opened: NONE };
      const fo = new Set(was.folded), op = new Set(was.opened);
      if (open) { fo.add(k); op.delete(k); } else { op.add(k); fo.delete(k); }
      return { key: foldKey, folded: fo, opened: op };
    });
  };

  // the row to light: the match Up/Down is on, else the current heading (or the nearest shown one above it)
  let lit = -1;
  const shownIdx = useMemo(() => new Set(rows.map((r) => r.i)), [rows]);
  if (step >= 0 && shownIdx.has(step)) lit = step;
  else if (cur >= 0) {
    let level = Infinity;
    for (let i = cur; i >= 0; i--) {
      if (items[i].level < level || i === cur) {
        if (shownIdx.has(i)) { lit = i; break; }
        level = Math.min(level, items[i].level);
      }
    }
  }
  const litRow = useMemo(() => (lit >= 0 ? rows.findIndex((r) => r.i === lit) : -1), [rows, lit]);

  // Virtualize large outlines (fixed 32px rows): drops ~1,800 buttons (~9k DOM nodes) to ~60 visible rows.
  // Small outlines and headless jsdom (clientHeight === 0) render every row directly.
  const ROW_H = 32, OVERSCAN = 24, VIRT_MIN = 120;
  const [win, setWin] = useState<{ start: number; end: number; vh: number }>({ start: 0, end: VIRT_MIN, vh: 0 });
  const virt = rows.length > VIRT_MIN && win.vh > 0;
  const rowsLenRef = useRef(rows.length);
  rowsLenRef.current = rows.length;
  useEffect(() => {
    const list = listRef.current;
    const s = list ? scrollerOf(list) : null;
    if (!list || !s) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const vh = s.clientHeight;
      if (!vh) return;
      const total = rowsLenRef.current;
      if (total <= VIRT_MIN) {
        setWin((p) => (p.vh === vh && p.start === 0 && p.end >= total ? p : { start: 0, end: Math.max(VIRT_MIN, total), vh }));
        return;
      }
      // distance from scroller top to list top (accounts for sticky header above list)
      const listOffset = list.getBoundingClientRect().top - s.getBoundingClientRect().top + s.scrollTop;
      const relTop = Math.max(0, s.scrollTop - listOffset);
      const first = Math.max(0, Math.floor(relTop / ROW_H) - OVERSCAN);
      const last = Math.min(total, Math.ceil((relTop + vh) / ROW_H) + OVERSCAN);
      setWin((p) => {
        if (p.vh === vh && Math.abs(p.start - first) < 8 && Math.abs(p.end - last) < 8 && first <= p.start + 8 && last >= p.end - 8) return p;
        return { start: first, end: last, vh };
      });
    };
    const soon = () => { if (!raf) raf = requestAnimationFrame(update); };
    update();
    s.addEventListener('scroll', soon, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(soon);
    ro?.observe(s);
    return () => { cancelAnimationFrame(raf); s.removeEventListener('scroll', soon); ro?.disconnect(); };
  }, [rows.length > 0, visible]);

  // the spine bends out beside the active row (and glides there)
  useLayoutEffect(() => {
    if (!visible) return;
    const list = listRef.current, sp = spineRef.current;
    if (!list || !sp) return;
    const row = list.querySelector<HTMLElement>(`[data-i="${lit}"]`), was = list.querySelector('.sb-row.ol[data-on]');
    if (was !== row) { was?.removeAttribute('data-on'); row?.setAttribute('data-on', ''); } // not rendered: see `list`
    // hidden (a folded stacked file) measures 0: keep the last placement until it shows again
    placeRef.current = () => {
      if (!list.offsetHeight) return;
      sp.height(list.offsetHeight);
      sp.lit(litRow < 0 ? null : row?.isConnected ? row.offsetTop + row.offsetHeight / 2 : litRow * ROW_H + ROW_H / 2, ready);
    };
    placeRef.current();
  }, [visible, lit, litRow, rows, ready, win]);

  // scroll the list to keep the active row in view only when what's lit, the depth, or visibility changes —
  // not on a virtual-window scroll update, fold, selection or menu open (which would snap the user back)
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || litRow < 0 || !visible || !follow || dragRef.current?.on) return;
    const s = scrollerOf(list);
    if (!s) return;
    const row = list.querySelector<HTMLElement>(`[data-i="${lit}"]`);
    const rowTop = row ? row.offsetTop : litRow * ROW_H;
    const rowH = row ? row.offsetHeight : ROW_H;
    // the header stays put over the top of the pane's scroll; a stacked file's own list starts under its header
    const head = s.classList.contains('ol-body') ? 0 : (list.closest('.ol-sec')?.querySelector('.ol-top') as HTMLElement | null)?.offsetHeight ?? 0;
    const st = s.getBoundingClientRect();
    const rtTop = row ? row.getBoundingClientRect().top : list.getBoundingClientRect().top + rowTop;
    const rtBottom = rtTop + rowH;
    if (seenRelevel.current !== relevel) {
      seenRelevel.current = relevel;
      s.scrollTop = Math.max(0, rtTop - st.top + s.scrollTop - head - 12); // clear of the "keep it in view" margin below
      return;
    }
    if (rtTop < st.top + head + 8 || rtBottom > st.bottom - 40) s.scrollTo({ top: s.scrollTop + rtTop - st.top - st.height / 3, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }, [lit, depth, relevel, visible, follow]);
  // the spine only glides after the first placement
  useEffect(() => { const r = requestAnimationFrame(() => requestAnimationFrame(() => setReady(true))); return () => cancelAnimationFrame(r); }, []);
  // a tag's card beside the pane (the list isn't there while the outline is empty; hiding the pane takes the preview with it)
  const some = rows.length > 0;
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    return outlinePreview(list, getView, (row) => { const it = itemsRef.current[Number(row.dataset.i)]; return it?.level === 4 ? it.pos : null; });
  }, [some, getView, visible]);

  // ---- acting on headings ----
  /** The rows an action covers: the selection when the row is part of it, else the row alone. */
  const targets = (i: number) => (sel.has(i) && sel.size > 1 ? [...sel].sort((a, b) => a - b) : [i]);
  /** Heading positions for rows, checked against the doc (the outline can trail typing by a moment). */
  const headsOf = (rowsIdx: number[]) => {
    const v = getView();
    if (!v) return null;
    const heads = rowsIdx.map((i) => items[i]?.pos);
    const fresh = heads.every((p, k) => p !== undefined && p < v.state.doc.content.size && v.state.doc.nodeAt(p)?.textContent.trim() === items[rowsIdx[k]].text);
    return fresh ? { v, heads: heads as number[] } : null;
  };
  const apply = (v: EditorView, tr: Transaction | null) => { if (tr) v.dispatch(tr.setMeta(READ_ALLOW_META, true)); v.focus(); };
  const runOn = (rowsIdx: number[], cmd: Command) => {
    const h = headsOf(rowsIdx);
    if (!h) return;
    // the numbering commands act on the outline's scope: point it at these rows for the call
    const was = getNavScope();
    setNavScope(() => h.heads);
    try { cmd(h.v.state, h.v.dispatch, h.v); } finally { setNavScope(was); }
    h.v.focus();
  };
  const act = async (what: string, rowsIdx: number[]) => {
    setMenu(null);
    const h = headsOf(rowsIdx);
    if (!h) return;
    const { v, heads } = h;
    // Read mode is read-only: Select and Copy still work
    if ((what === 'delete' || what === 'alpha' || what === 'cut') && isReading(v.state)) { flash(`Leave read mode to ${what === 'alpha' ? 'alphabetize' : what}.`); return; }
    if (what === 'select') apply(v, selectSections(v.state, heads));
    else if (what === 'delete') apply(v, deleteSections(v.state, heads));
    else if (what === 'alpha') {
      const tr = alphabetize(v.state, heads);
      if (!tr && new Set(topSections(v.state.doc, heads).map((s) => s.level)).size > 1) flash('Alphabetize sorts headings of one level. Select only pockets, hats, blocks or tags.');
      apply(v, tr);
    }
    else if (what === 'copy' || what === 'cut') {
      const doc = v.state.doc, reading = isReading(v.state);
      const ok = await copySlice(sectionsSlice(doc, heads, reading));
      if (!ok) { flash("Couldn't copy to the clipboard"); return; }
      // cut removes the headings only once the copy has landed, and only if nothing changed meanwhile
      if (what === 'cut' && v.state.doc === doc) apply(v, deleteSections(v.state, heads));
      else v.focus();
      const n = topSections(doc, heads).length, took = reading ? "what's read" : 'everything';
      flash(`${what === 'cut' ? 'Cut' : 'Copied'} ${n === 1 ? `the heading and ${took} under it` : `${n} headings and ${took} under them`}`);
    }
  };

  // ---- clicks, Mod-click, Shift-click ----
  const click = (e: React.MouseEvent, item: OutlineItem, i: number, open: boolean) => {
    if (e.button !== 0) return;
    e.preventDefault();
    if ((e.target as HTMLElement).closest('[data-tw]') && item.hasKids && !(keep && hide)) { toggle(item, open); return; }
    if (modKey(e)) {
      setSel((s) => { const n = new Set(s); if (n.has(i)) n.delete(i); else n.add(i); return n; });
      anchor.current = i;
      return;
    }
    if (e.shiftKey) {
      const from = anchor.current >= 0 ? anchor.current : lit >= 0 ? lit : i;
      const a = rows.findIndex((r) => r.i === from), b = rows.findIndex((r) => r.i === i);
      if (a >= 0 && b >= 0) setSel(new Set(rows.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.i)));
      return;
    }
    anchor.current = i;
    const inMulti = sel.size > 1 && sel.has(i);
    if (!inMulti) setSel(new Set());
    onJump(item, i);
    startDrag(e, inMulti ? targets(i) : [i]);
  };

  // ---- dragging rows to reorder (Alt on macOS, Ctrl elsewhere, copies) ----
  const dragRef = useRef<Drag | null>(null);
  const startDrag = (e: React.MouseEvent, rowsIdx: number[]) => {
    if (hits) return; // results are for finding; clear the search to rearrange
    const h = headsOf(rowsIdx);
    if (!h || isReading(h.v.state)) return; // Read mode: a click still jumps, but nothing moves
    const d: Drag = { heads: h.heads, x: e.clientX, y: e.clientY, on: false, gap: null, raf: 0 };
    dragRef.current = d;
    const list = listRef.current!;
    const scroller = scrollerOf(list)!;
    const aim = () => {
      const v = getView();
      if (!v) return;
      const doc = v.state.doc, secs = topSections(doc, d.heads);
      // a gap before each shown row, and one after the last
      const lr = list.getBoundingClientRect();
      let best: { gap: number; top: number } | null = null;
      const consider = (gap: number, top: number) => {
        if (!canDrop(doc, secs, gap)) return;
        if (!best || Math.abs(top + lr.top - d.y) < Math.abs(best.top + lr.top - d.y)) best = { gap, top };
      };
      if (virt) {
        for (let k = 0; k < rows.length; k++) consider(rows[k].item.pos, k * ROW_H);
        if (rows.length) consider(doc.content.size, rows.length * ROW_H);
      } else {
        const els = [...list.querySelectorAll<HTMLElement>('.sb-row[data-i]')];
        for (const el of els) { const it = items[Number(el.dataset.i)]; if (it) consider(it.pos, el.offsetTop); }
        const last = els[els.length - 1];
        if (last) consider(doc.content.size, last.offsetTop + last.offsetHeight);
      }
      const b = best as { gap: number; top: number } | null;
      const noop = !b || (secs.length === 1 && (b.gap === secs[0].from || b.gap === secs[0].to));
      d.gap = noop ? null : b!.gap;
      setDrop(noop ? null : { top: b!.top });
    };
    const tick = () => {
      const r = scroller.getBoundingClientRect();
      const dy = d.y < r.top + 40 ? -(r.top + 40 - d.y) : d.y > r.bottom - 40 ? d.y - (r.bottom - 40) : 0;
      if (dy) { scroller.scrollTop += Math.max(-20, Math.min(20, dy / 2)); aim(); }
      d.raf = requestAnimationFrame(tick);
    };
    const move = (ev: MouseEvent) => {
      if (!ev.buttons) { end(false); return; } // the button came up somewhere we didn't hear about
      d.x = ev.clientX; d.y = ev.clientY;
      if (!d.on && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 5) return;
      if (!d.on) { d.on = true; document.body.classList.add('f-grabbing'); list.dataset.dragging = ''; d.raf = requestAnimationFrame(tick); }
      document.body.classList.toggle('f-copying', copyModifier(ev));
      aim();
    };
    const end = (ok: boolean, ev?: MouseEvent) => {
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseup', up, true);
      document.removeEventListener('keydown', key, true);
      cancelAnimationFrame(d.raf);
      document.body.classList.remove('f-grabbing', 'f-copying');
      delete list.dataset.dragging;
      setDrop(null);
      dragRef.current = null;
      const v = getView();
      if (!d.on && rowsIdx.length > 1) setSel(new Set()); // a plain click on a selected row selects just it
      if (!ok || !d.on || d.gap === null || !v || isReading(v.state)) return;
      const tr = moveSections(v.state, d.heads, d.gap, !!ev && copyModifier(ev));
      if (tr) { v.dispatch(tr.setMeta(READ_ALLOW_META, true)); setSel(new Set()); }
      v.focus();
    };
    d.end = end;
    const up = (ev: MouseEvent) => end(true, ev);
    const key = (ev: KeyboardEvent) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(false); } };
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', up, true);
    document.addEventListener('keydown', key, true);
  };
  // unmounted mid-drag (the doc was switched): drop the drag, so its mouseup can't move the new doc's sections
  useEffect(() => () => { dragRef.current?.end?.(false); }, []);

  // ---- the right-click menu ----
  const [menuRows, setMenuRows] = useState<number[]>([]);
  const openMenu = (e: React.MouseEvent, i: number) => {
    e.preventDefault();
    const t = targets(i);
    if (!(sel.has(i) && sel.size > 1)) setSel(new Set());
    setMenuRows(t);
    setMenu({ x: e.clientX, y: e.clientY });
  };
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el || !menu) return;
    el.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - el.offsetHeight - 8))}px`;
    requestAnimationFrame(() => el.classList.add('in'));
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const down = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) setMenu(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMenu(null); } };
    const close = () => setMenu(null);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', key, true);
    addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', down, true); document.removeEventListener('keydown', key, true); removeEventListener('resize', close); };
  }, [menu]);

  const menuEl = menu && (() => {
    const n = menuRows.length;
    const what = n > 1 ? `${n} headings` : 'heading';
    const searching = !!hits;
    const v = getView();
    const reading = !!v && isReading(v.state);
    const marks = v ? numberMarks(v.state) : new Map();
    const its = menuRows.map((i) => items[i]).filter(Boolean);
    const cards = its.filter((it) => it.level === 4), blocks = its.filter((it) => it.level === 3);
    const item = (label: string, run: () => void, hint?: string) => (
      <button key={label} className="mn-i" role="menuitem" title={hint} onMouseDown={(e) => e.preventDefault()} onClick={run}><span>{label}</span></button>
    );
    const numberItems = [
      cards.length > 0 && item(cards.every((c) => marks.get(c.pos)?.role === 'number') ? 'Remove number' : 'Number', () => { setMenu(null); runOn(menuRows.filter((i) => items[i]?.level === 4), toggleRole('number')); }, 'Number these cards (display only: the text and the saved file are untouched)'),
      cards.length > 0 && item(cards.every((c) => marks.get(c.pos)?.role === 'sub') ? 'Remove substructure' : 'Substructure', () => { setMenu(null); runOn(menuRows.filter((i) => items[i]?.level === 4), toggleRole('sub')); }, 'Letter these cards under the number above: 1, a, b, 2'),
      blocks.length > 0 && item(blocks.every((b) => marks.get(b.pos)?.flip) ? 'Restart numbering here' : 'Continue numbering from above', () => { setMenu(null); runOn(menuRows.filter((i) => items[i]?.level === 3), toggleRestart); }),
      !blocks.length && cards.length > 0 && item(cards.every((c) => marks.get(c.pos)?.flip) ? 'Don\'t restart numbering' : 'Restart numbering here', () => { setMenu(null); runOn(menuRows.filter((i) => items[i]?.level === 4), toggleRestart); }),
    ].filter(Boolean);
    return createPortal(
      <div ref={menuRef} className="pop menu ol-menu" role="menu" aria-label="Outline">
        <div className="mn-sec" role="group" aria-label={n > 1 ? `${n} headings` : 'Heading'}>
          <div className="mn-h">{(n > 1 ? `${n} headings` : 'Heading') + (reading ? '' : `, with everything under ${n > 1 ? 'them' : 'it'}`)}</div>
          {item('Select', () => void act('select', menuRows), `Select the ${what} and everything under ${n > 1 ? 'them' : 'it'}`)}
          {!searching && !reading && item('Cut', () => void act('cut', menuRows))}
          {item('Copy', () => void act('copy', menuRows))}
          {!searching && !reading && item('Delete', () => void act('delete', menuRows))}
          {!searching && !reading && n > 1 && item(`Alphabetize ${n} headings`, () => void act('alpha', menuRows), 'Sort by heading text; each lands in one of the places the selection held')}
        </div>
        {!searching && numberItems.length > 0 && <div className="mn-sec" role="group" aria-label="Numbering"><div className="mn-h">Numbering</div>{numberItems}</div>}
      </div>, document.body);
  })();

  // The rows, rendered again only when they change, not when the lit row moves: that happens at every heading the page
  // scrolls past, and diffing ~800 rows for it took ~30 ms a time. The lit row's data-on is set in the effect above, and
  // the rows call the handlers of the latest render
  const on = useRef({ click, openMenu, toggle });
  on.current = { click, openMenu, toggle };
  // keyed by the heading itself (its path of names), not its position in the doc: every letter typed moves the position
  // of every heading after it, and new keys made Preact build those rows again (~570 rows and their icons a pause in
  // typing, and a 16 ms layout of the sidebar with them)
  const sliceStart = virt ? Math.min(win.start, rows.length) : 0;
  const sliceEnd = virt ? Math.min(win.end, rows.length) : rows.length;
  const list = useMemo(() => {
    const slice = sliceStart === 0 && sliceEnd === rows.length ? rows : rows.slice(sliceStart, sliceEnd);
    return slice.map(({ item, i, open }) => (
      <button key={item.key} data-i={i} className={`sb-row ol l${item.level}`} aria-expanded={item.hasKids ? open : undefined}
        aria-selected={sel.size > 1 ? sel.has(i) : undefined} data-hit={hitSet.has(i) || undefined}
        style={{ paddingLeft: 6 + (item.level - 1) * 14 }}
        onMouseDown={(e) => on.current.click(e, item, i, open)}
        onContextMenu={(e) => on.current.openMenu(e, i)}
        onDoubleClick={(e) => item.hasKids && !(keep && hide) && !(e.target as HTMLElement).closest('[data-tw]') && on.current.toggle(item, open)}>
        {item.hasKids ? <span className="ic tw" data-tw><SvgIcon name="chev" /></span> : <span className="ic sp" />}
        {numbers[i] && <span className="num">{numbers[i]}</span>}
        <span className={`nm${item.text ? '' : ' empty'}`}>{tidyHeading(item.text) || 'Untitled'}</span>
        {item.cite && <span className="cite">{item.cite}</span>}
        {item.level < 4 && item.cards > 0 && <span className="ct">{item.cards}</span>}
      </button>
    ));
  }, [rows, sliceStart, sliceEnd, sel, hitSet, numbers, keep, hide]);

  if (!rows.length) return <div className="ol-none">{hits ? 'Nothing in this file matches.' : 'Pockets, hats, blocks and tags show up here.'}</div>;
  return (
    <div ref={listRef} className="sb-list" data-ready={ready || undefined}
      onPointerOver={(e) => { const r = e.currentTarget.hasAttribute('data-dragging') ? null : (e.target as Element).closest<HTMLElement>('.sb-row.ol'); spineRef.current?.hover(r ? r.offsetTop + r.offsetHeight / 2 : null); }}
      onPointerLeave={() => spineRef.current?.hover(null)}>
      <svg ref={spineEl} className="ol-spine" width="12" aria-hidden="true" />
      {drop && <span className="ol-drop" style={{ transform: `translateY(${drop.top - 1}px)` }} />}
      {virt && sliceStart > 0 && <div style={{ height: sliceStart * ROW_H }} aria-hidden="true" />}
      {list}
      {virt && sliceEnd < rows.length && <div style={{ height: (rows.length - sliceEnd) * ROW_H }} aria-hidden="true" />}
      {menuEl}
    </div>
  );
});

/** The outline's right edge: drag it wider or narrower, double-click for the default, arrows step it. */
function OutlineGrip() {
  const [width, setWidth] = useState(loadOutlineWidth);
  useLayoutEffect(() => { document.documentElement.style.setProperty('--ol-w', `${width}px`); }, [width]);
  // a narrower window shrinks it to fit; the saved width stays for when the window grows again
  useEffect(() => { const fit = () => setWidth(loadOutlineWidth()); addEventListener('resize', fit); return () => removeEventListener('resize', fit); }, []);
  const resize = (w: number) => { setWidth(w); saveOutlineWidth(w); };
  const grab = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const from = e.clientX - width, root = document.documentElement;
    let w = width, raf = 0;
    root.dataset.olDrag = '';
    const move = (m: PointerEvent) => { w = outlineWidth(m.clientX - from, outlineMax()); cancelAnimationFrame(raf); raf = requestAnimationFrame(() => setWidth(w)); };
    const up = () => {
      cancelAnimationFrame(raf);
      delete root.dataset.olDrag;
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      resize(w);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  };
  const step = (e: React.KeyboardEvent) => {
    const to = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: OL_MIN, End: OL_MAX }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    resize(outlineWidth(to, outlineMax()));
  };
  return <div className="ol-grip" role="separator" aria-orientation="vertical" aria-label="Outline width" tabIndex={0}
    aria-valuemin={OL_MIN} aria-valuemax={OL_MAX} aria-valuenow={width}
    title="Outline width: drag to resize, double-click to reset"
    // a mouse drag leaves focus where it was, so the edge doesn't stay lit after letting go
    onPointerDown={grab} onMouseDown={(e) => e.preventDefault()} onDoubleClick={() => resize(OL_DEFAULT)} onKeyDown={step} />;
}
