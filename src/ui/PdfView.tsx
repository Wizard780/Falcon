import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from 'react';
import type { PDFPageProxy, RenderTask, TextLayer } from 'pdfjs-dist';
import type { TextItem } from 'pdfjs-dist/types/src/display/api';
import { IS_MAC } from '../editor/keybinds';
import { findInRuns, type Hit } from '../pdf/find';
import { loadPdfJs } from '../pdf/import';
import { Icon, SvgIcon } from './icons';
import './speechdrop.css'; // the covering tab (.sd), as SpeechDrop's
import './pdf-view.css';

/**
 * A PDF read as itself: its pages drawn as they print, with their text selectable on top (so it copies), Find over
 * all of it, the page you're on out of how many, and zoom. "Edit as document" reads it into a Falcon document the
 * old way, for cutting cards out of it. It's a tab in the rail like SpeechDrop, covering the page while it shows.
 */

export type PdfFile = { name: string; data: Uint8Array };
/** The keys a showing PDF takes for itself (Find, zoom); true when it took the command. */
export type PageCmd = (id: string) => boolean;

const CSS_PX = 96 / 72; // pdf.js's 100%: a point drawn as 4/3 of a CSS pixel, as printed
const ZOOMS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
const ACROSS = 64; // the page's margin, both sides, when it first fits the width
// From this many pages, a zoom rescales the text of the pages near the window at once and the rest after (textFit).
// Below it every page's text rescales at once, as it always did: that's quick there, and nothing is left for later.
export const LAZY_PAGES = 20;

type Page = {
  el: HTMLDivElement; page: PDFPageProxy; w: number; h: number; // w and h in points
  runs: TextItem[]; layer: TextLayer; canvas: HTMLCanvasElement | null; painted: number; task: RenderTask | null; taskScale: number;
  textScale: number; // the zoom its text layer is sized for: pages far from the window keep an old one until they come near
};
type Found = { page: number; hit: Hit };

export function PdfView(props: { file: PdfFile; open: boolean; cmd: MutableRefObject<PageCmd | null>; onConvert: () => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const pages = useRef<Page[]>([]);
  const [count, setCount] = useState(0);
  const [err, setErr] = useState('');
  const [scale, setScale] = useState(0); // 0 until the first page's size picks it
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const [at, setAt] = useState(1);
  const [pageDraft, setPageDraft] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [loaded, setLoaded] = useState(false); // every page's text is in
  const [focusAsk, setFocusAsk] = useState(0); // each Find press puts the caret in the box, once it's drawn
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Found[]>([]);
  const [hitAt, setHitAt] = useState(0);
  const findInput = useRef<HTMLInputElement>(null);
  const visible = useRef(new Set<number>());
  const lazy = useRef(false); // this PDF's text rescales near the window first (LAZY_PAGES)
  const [lazyCol, setLazyCol] = useState(false); // and so the column doesn't carry the zoom for every page's text

  // ---- drawing a page: into a new canvas, swapped in when done, so a zoom never shows a blank page ----
  const paint = useCallback((n: number) => {
    const p = pages.current[n], s = scaleRef.current;
    if (!p || !s) return;
    if (p.painted === s) { p.task?.cancel(); p.task = null; return; } // a zoom there and back: the old drawing still fits
    if (p.task && p.taskScale === s) return;
    p.task?.cancel();
    const dpr = window.devicePixelRatio || 1;
    const viewport = p.page.getViewport({ scale: s * CSS_PX });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    const task = p.page.render({ canvas, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined });
    p.task = task;
    p.taskScale = s;
    task.promise.then(() => {
      if (p.task !== task) return;
      p.task = null;
      p.painted = s;
      if (p.canvas) p.canvas.replaceWith(canvas); else p.el.prepend(canvas);
      p.canvas = canvas;
    }, () => { /* cancelled: a zoom or a scroll away came first */ });
  }, []);
  const unpaint = (n: number) => {
    const p = pages.current[n];
    if (!p) return;
    p.task?.cancel();
    p.task = null;
    p.canvas?.remove();
    p.canvas = null;
    p.painted = 0;
  };

  // ---- reading the file: every page's size and text first (Find and select all need it all), pixels as they scroll in ----
  useEffect(() => {
    let dead = false;
    let destroy: (() => void) | null = null;
    void (async () => {
      try {
        const pdfjs = await loadPdfJs();
        const task = pdfjs.getDocument({ data: props.file.data.slice(), verbosity: 0 });
        destroy = () => void task.destroy();
        if (dead) { destroy(); return; }
        const pdf = await task.promise;
        if (dead) return;
        const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
        const room = (scroller.current?.clientWidth ?? 900) - ACROSS * 2;
        const start = Math.min(1.25, ZOOMS.filter((z) => z <= room / (first.width * CSS_PX)).at(-1) ?? ZOOMS[0]);
        scaleRef.current = start;
        setScale(start);
        setCount(pdf.numPages);
        lazy.current = pdf.numPages >= LAZY_PAGES;
        setLazyCol(lazy.current);
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = await pdf.getPage(n);
          if (dead) return;
          const vp = page.getViewport({ scale: 1 });
          const el = document.createElement('div');
          el.className = 'pv-page';
          el.dataset.page = String(n);
          const s = scaleRef.current; // a zoom while it loads: later pages take it
          el.style.width = `${vp.width * s * CSS_PX}px`;
          el.style.height = `${vp.height * s * CSS_PX}px`;
          if (lazy.current) el.style.setProperty('--total-scale-factor', String(s * CSS_PX));
          const text = document.createElement('div');
          text.className = 'textLayer';
          el.append(text);
          host.current!.append(el);
          const content = await page.getTextContent();
          const layer = new pdfjs.TextLayer({ textContentSource: content, container: text, viewport: page.getViewport({ scale: s * CSS_PX }) });
          await layer.render();
          if (dead) return;
          const runs = content.items.filter((i): i is TextItem => 'str' in i);
          pages.current.push({ el, page, w: vp.width, h: vp.height, runs, layer, canvas: null, painted: 0, task: null, taskScale: 0, textScale: s });
          if (scaleRef.current !== s) { fit(pages.current.at(-1)!, scaleRef.current); guarded(() => textFit(pages.current.at(-1)!)); } // zoomed while this page was reading
          io.current?.observe(el);
        }
        setLoaded(true);
      } catch (e) {
        if (dead) return;
        const name = (e as Error)?.name;
        setErr(name === 'PasswordException' ? 'This PDF is password protected.' : name === 'InvalidPDFException' ? "This file isn't a PDF Falcon can read." : `Couldn't read this PDF: ${(e as Error)?.message ?? e}`);
      }
    })();
    return () => { dead = true; stopCatchUp(); for (const p of pages.current) p.task?.cancel(); pages.current = []; host.current?.replaceChildren(); destroy?.(); };
  }, [props.file]);

  // pages near the window get drawn, ones far off drop their pixels (a canvas a page is megabytes)
  const io = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    io.current = new IntersectionObserver((es) => {
      for (const e of es) {
        const n = Number((e.target as HTMLElement).dataset.page) - 1;
        if (e.isIntersecting) { visible.current.add(n); guarded(() => { if (pages.current[n]) textFit(pages.current[n]); }); paint(n); } else { visible.current.delete(n); unpaint(n); }
      }
    }, { root: scroller.current, rootMargin: '100% 0px' });
    for (const p of pages.current) io.current.observe(p.el);
    return () => io.current?.disconnect();
  }, [paint]);

  const fit = (p: Page, s: number) => {
    p.el.style.width = `${p.w * s * CSS_PX}px`;
    p.el.style.height = `${p.h * s * CSS_PX}px`;
    p.layer.update({ viewport: p.page.getViewport({ scale: s * CSS_PX }) });
  };
  // A long PDF's page sizes its text by its own --total-scale-factor, set first on the pages near the window: on the
  // column, every zoom restyled every page's text (94,000 pieces at 549 pages: most of a second), nearly all of it off
  // screen. It all stays in the page for Find, Select All and screen readers. The far pages catch up in small slices
  // after the zoom, nearest first, or at once when one scrolls near, Find measures it, or the page prints.
  const textFit = (p: Page) => {
    if (!lazy.current || p.textScale === scaleRef.current) return;
    p.textScale = scaleRef.current;
    p.el.style.setProperty('--total-scale-factor', String(p.textScale * CSS_PX));
  };
  // the pages within a window's height of the window, as the drawing's IntersectionObserver counts near
  const textFitNear = () => {
    const sc = scroller.current, ps = pages.current;
    if (!lazy.current || !sc || !ps.length) return;
    const view = sc.getBoundingClientRect(), top = view.top - sc.clientHeight, bottom = view.bottom + sc.clientHeight;
    let lo = 0, hi = ps.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ps[mid].el.getBoundingClientRect().bottom < top) lo = mid + 1; else hi = mid; }
    const near: Page[] = [];
    for (let i = lo; i < ps.length && ps[i].el.getBoundingClientRect().top <= bottom; i++) near.push(ps[i]);
    for (const p of near) textFit(p); // after every read, so the reads don't each lay out again
  };
  // Anything unexpected while doing it this way: back to the old way for good, the column carrying every page's zoom.
  const unlazy = () => {
    if (!lazy.current) return;
    lazy.current = false;
    stopCatchUp();
    host.current?.style.setProperty('--total-scale-factor', String(scaleRef.current * CSS_PX));
    for (const p of pages.current) { p.el.style.removeProperty('--total-scale-factor'); p.textScale = scaleRef.current; }
    setLazyCol(false);
  };
  const guarded = (f: () => void) => {
    if (!lazy.current) return;
    try { f(); } catch (e) { console.error('PDF text rescale, back to the old way:', e); unlazy(); }
  };
  // the far pages, nearest first, only while the window is idle (never in a busy frame: everything that needs a far
  // page's text rescales that page itself first); each laid out in its slice rather than in the next frame. A page is
  // started only when the idle period has room for what the last one took, or is a long one (the window has nothing on).
  const later = useRef<{ stop: () => void } | null>(null);
  const shown = useRef(0); // the page you're on, from 0
  const stopCatchUp = () => { later.current?.stop(); later.current = null; };
  const catchUp = () => {
    stopCatchUp();
    let timer = 0, idle = 0, stopped = false, cost = 0;
    const run = (d?: IdleDeadline) => guarded(() => {
      if (stopped) return;
      const ps = pages.current, s = scaleRef.current, c = Math.min(ps.length - 1, shown.current);
      let n = 0, left = false;
      for (let k = 0; k < ps.length * 2; k++) {
        const p = ps[c + (k % 2 ? (k + 1) / 2 : -k / 2)]; // c, c+1, c-1, c+2, ...
        if (!p || p.textScale === s) continue;
        if (d ? d.timeRemaining() < Math.min(cost, 40) : n) { left = true; break; } // no idle callback: a page a turn
        const t = performance.now();
        textFit(p);
        p.layer.textDivs[0]?.getBoundingClientRect();
        cost = performance.now() - t;
        n++;
      }
      if (left) next();
      else later.current = null;
    });
    const next = () => {
      if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(run);
      else timer = window.setTimeout(run, 0);
    };
    later.current = { stop: () => { stopped = true; if (idle) cancelIdleCallback(idle); clearTimeout(timer); } };
    next();
  };
  const fitAll = () => guarded(() => { stopCatchUp(); for (const p of pages.current) textFit(p); });
  useEffect(() => { window.addEventListener('beforeprint', fitAll); return () => window.removeEventListener('beforeprint', fitAll); });
  // ---- zoom: the page boxes and text resize now, the pixels redraw behind them, the same spot stays in view ----
  const zoomTo = useCallback((next: number) => {
    const sc = scroller.current, was = scaleRef.current;
    if (!sc || !was || next === was) return;
    const mid = (sc.scrollTop + sc.clientHeight / 2) / sc.scrollHeight;
    const midX = (sc.scrollLeft + sc.clientWidth / 2) / sc.scrollWidth; // the page grows around the middle of the window, not its left edge
    scaleRef.current = next;
    setScale(next);
    for (const p of pages.current) fit(p, next);
    sc.scrollTop = mid * sc.scrollHeight - sc.clientHeight / 2;
    sc.scrollLeft = midX * sc.scrollWidth - sc.clientWidth / 2;
    guarded(() => { textFitNear(); catchUp(); });
    for (const n of visible.current) paint(n);
  }, [paint]);
  const step = (dir: 1 | -1) => {
    const s = scaleRef.current;
    const next = dir > 0 ? ZOOMS.find((z) => z > s + 0.001) : ZOOMS.filter((z) => z < s - 0.001).at(-1);
    if (next) zoomTo(next);
  };

  // ---- where you are: the page across the upper third of the window ----
  const onScroll = () => {
    const sc = scroller.current;
    if (!sc) return;
    guarded(textFitNear); // before the frame paints, so a page scrolled to never shows its selection or Find marks at an old zoom
    const line = sc.getBoundingClientRect().top + sc.clientHeight / 3;
    const ps = pages.current;
    let lo = 0, hi = ps.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ps[mid].el.getBoundingClientRect().top <= line) lo = mid; else hi = mid - 1; }
    shown.current = lo;
    if (ps.length) setAt(lo + 1);
  };
  const goPage = (n: number) => {
    const p = pages.current[Math.max(1, Math.min(count, n)) - 1];
    if (p && scroller.current) scroller.current.scrollTop += p.el.getBoundingClientRect().top - scroller.current.getBoundingClientRect().top - 16;
    guarded(textFitNear);
  };

  // ---- Find: every match lit, the current one brighter and scrolled to ----
  const search = useCallback((q: string) => {
    const all: Found[] = [];
    pages.current.forEach((p, i) => { for (const hit of findInRuns(p.runs, q)) all.push({ page: i, hit }); });
    setHits(all);
    // start from the page you're on
    const sc = scroller.current;
    const top = sc ? sc.getBoundingClientRect().top : 0;
    const from = all.findIndex((f) => pages.current[f.page].el.getBoundingClientRect().bottom > top);
    setHitAt(Math.max(0, from));
  }, []);
  const range = (f: Found) => {
    const divs = pages.current[f.page].layer.textDivs;
    const node = (run: number, off: number): [Node, number] => {
      const d = divs[run];
      return d.firstChild ? [d.firstChild, Math.min(off, d.firstChild.textContent!.length)] : [d, 0];
    };
    const r = document.createRange();
    r.setStart(...node(f.hit.from.run, f.hit.from.off));
    r.setEnd(...node(f.hit.to.run, f.hit.to.off));
    return r;
  };
  useLayoutEffect(() => { if (focusAsk) { findInput.current?.focus(); findInput.current?.select(); } }, [focusAsk]); // before it paints, so no key lands elsewhere
  // the query as typed, and again once every page is in (a search typed while pages were loading)
  useEffect(() => search(query), [query, loaded, search]);
  const lit = props.open && findOpen && query.trim() !== '';
  useEffect(() => {
    const hl = typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS.highlights : null;
    if (!hl || !lit) return;
    const ranges = hits.map(range);
    const all = new Highlight();
    for (const r of ranges) all.add(r); // not as arguments: past about 50,000 (one letter in a 200-page PDF) the call throws
    hl.set('pv-find', all);
    const on = ranges[hitAt];
    if (on) hl.set('pv-find-on', new Highlight(on));
    return () => { hl.delete('pv-find'); hl.delete('pv-find-on'); };
  }, [lit, hits, hitAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const show = (i: number) => {
    const f = hits[i], sc = scroller.current;
    if (!f || !sc) return;
    guarded(() => textFit(pages.current[f.page])); // measured where it is now, not at the zoom it was last near at
    const box = range(f).getBoundingClientRect(), view = sc.getBoundingClientRect();
    if (box.top < view.top + 60 || box.bottom > view.bottom - 40) sc.scrollTop += box.top - view.top - sc.clientHeight / 3;
    if (box.left < view.left || box.right > view.right) sc.scrollLeft += box.left - view.left - sc.clientWidth / 3;
  };
  useEffect(() => { if (lit) show(hitAt); }, [hitAt, hits]); // eslint-disable-line react-hooks/exhaustive-deps
  const next = (dir: 1 | -1) => { if (hits.length) setHitAt((i) => (i + dir + hits.length) % hits.length); };
  const openFind = () => {
    // the selected words are what you're looking for, as in every other app
    const sel = getSelection()?.toString().trim();
    if (sel && !sel.includes('\n') && sel.length < 200) setQuery(sel);
    setFindOpen(true);
    setFocusAsk((n) => n + 1);
  };
  const closeFind = () => { setFindOpen(false); scroller.current?.focus({ preventScroll: true }); };

  // ---- the app's keys while this shows: Find and zoom are the PDF's ----
  const take = useRef<PageCmd>(() => false);
  take.current = (id) => {
    if (id === 'find') openFind();
    else if (id === 'zoomIn') step(1);
    else if (id === 'zoomOut') step(-1);
    else if (id === 'zoomReset') zoomTo(1);
    else return false;
    return true;
  };
  useEffect(() => {
    if (!props.open) return;
    const fn: PageCmd = (id) => take.current(id);
    props.cmd.current = fn;
    scroller.current?.focus({ preventScroll: true });
    return () => { if (props.cmd.current === fn) props.cmd.current = null; };
  }, [props.open, props.cmd]);

  const onKey = (e: React.KeyboardEvent) => {
    const mod = IS_MAC ? e.metaKey : e.ctrlKey;
    const typing = e.target instanceof HTMLInputElement;
    // select all: the PDF's text, not the toolbar's
    if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'a' && !typing && host.current) { e.preventDefault(); getSelection()?.selectAllChildren(host.current); }
    else if (e.key === 'Escape' && findOpen) { e.preventDefault(); e.stopPropagation(); closeFind(); }
  };

  const zoomPct = `${Math.round(scale * 100)}%`;
  const findCount = query.trim() ? (hits.length ? `${hitAt + 1}/${hits.length}${loaded ? '' : '…'}` : loaded ? 'No results' : 'Reading…') : '';
  return (
    <section className={`sd pdfv${props.open ? ' open' : ''}`} aria-label={props.file.name} aria-hidden={!props.open} inert={!props.open} onKeyDown={onKey}>
      <header className="pv-bar">
        <span className="pv-name" title={props.file.name}><SvgIcon name="book" />{props.file.name}</span>
        {count > 0 && (
          <span className="pv-pages" title="Page you're on, of how many. Type a page and press Enter to go there">
            <input className="pv-pg" aria-label="Page" inputMode="numeric" value={pageDraft ?? String(at)} onFocus={(e) => e.target.select()}
              onChange={(e) => setPageDraft(e.target.value.replace(/\D/g, ''))}
              onKeyDown={(e) => { if (e.key === 'Enter') { goPage(Number(pageDraft || at)); setPageDraft(null); e.currentTarget.blur(); } else if (e.key === 'Escape') { setPageDraft(null); e.currentTarget.blur(); } }}
              onBlur={() => setPageDraft(null)} />
            <span>of {count}</span>
          </span>
        )}
        <span className="pv-zoom">
          <button title="Zoom out" aria-label="Zoom out" onClick={() => step(-1)}>−</button>
          <button className="pv-pct" title="Actual size" onClick={() => zoomTo(1)}>{zoomPct}</button>
          <button title="Zoom in" aria-label="Zoom in" onClick={() => step(1)}>+</button>
        </span>
        <button className="pv-ic" title={`Find (${IS_MAC ? '⌘' : 'Ctrl+'}F)`} aria-label="Find" onClick={openFind}><SvgIcon name="search" /></button>
        <button className="hm-act pv-edit" title="Read it into a Falcon document in Verbatim styles, to cut cards from it" onClick={props.onConvert}><SvgIcon name="pen" /><span>Edit as document</span></button>
      </header>
      {findOpen && (
        <div className="findbar pv-find">
          <div className="fb-row">
            <SvgIcon name="search" />
            <input ref={findInput} placeholder="Find in PDF" value={query} onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); next(e.shiftKey ? -1 : 1); } }} />
            <span className="count">{findCount}</span>
            <button title="Previous (⇧Enter)" aria-label="Previous" onMouseDown={(e) => { e.preventDefault(); next(-1); }}><Icon name="chevronUp" /></button>
            <button title="Next (Enter)" aria-label="Next" onMouseDown={(e) => { e.preventDefault(); next(1); }}><Icon name="chevron" /></button>
            <button title="Close find (Esc)" aria-label="Close find" onMouseDown={(e) => { e.preventDefault(); closeFind(); }}><Icon name="x" /></button>
          </div>
        </div>
      )}
      <div ref={scroller} className="pv-scroll" tabIndex={-1} onScroll={onScroll}>
        {err ? <p className="pv-err">{err}</p> : <div ref={host} className="pv-col" style={lazyCol ? undefined : { '--total-scale-factor': scale * CSS_PX } as React.CSSProperties} />}
      </div>
    </section>
  );
}
