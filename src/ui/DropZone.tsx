import { useEffect, useRef, useState } from 'react';
import { reducedMotion } from './motion';
import './drop-zone.css';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF = 'application/pdf'; // opens too, read into a new document in Verbatim styles
type Look = 'off' | 'open' | 'reject' | 'taking';

/** What a drag carries, from its item types (names only show up on the drop). Images are the editor's (images.ts). */
function carried(dt: DataTransfer | null): { docx: number; other: number; images: number } | null {
  if (!dt || !dt.types.includes('Files')) return null;
  let docx = 0, other = 0, images = 0;
  for (const it of Array.from(dt.items)) {
    if (it.kind !== 'file') continue;
    // no type: the OS knew no MIME for it, so it may be a .docx (the drop checks names)
    if (it.type === DOCX || it.type === PDF || !it.type) docx++; else if (it.type.startsWith('image/')) images++; else other++;
  }
  return { docx, other, images };
}

/** The part of the window the drop zone covers: Home when it's up, else the editor (one file or the split). */
function zoneRect(): DOMRect {
  for (const sel of ['.home.open', '.app[data-split] .split', '.f-main']) {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) return r;
  }
  return new DOMRect(0, 0, innerWidth, innerHeight);
}

/* Ordered dither, Bayer 8 by 8: the spotlight and the reveal's rim light cells against these thresholds. */
const BAYER = Float32Array.from([
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
], (v) => (v + 0.5) / 64);
export const bayer = (x: number, y: number) => BAYER[(y & 7) * 8 + (x & 7)];
const C = 4; // cell size, px
const SPOT = 170; // spotlight radius, px
const RIM = 150; // the reveal's dithered rim, px
const REVEAL = 750; // the drop's reveal, ms (a whole editor's worth: a card-sized zone would want half)

/** A theme token as a canvas fill, resolved once per drag. */
export function resolve(el: Element, v: string, alpha = 1): string {
  const c = document.createElement('canvas').getContext('2d')!;
  c.fillStyle = getComputedStyle(el).getPropertyValue(v).trim() || '#888';
  const n = parseInt(String(c.fillStyle).slice(1), 16); // canvas hands an opaque color back as #rrggbb
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/**
 * A .docx dragged anywhere onto Falcon: the editor goes behind a quiet grid of dots with a dithered spotlight under
 * the pointer, and the drop opens the file and reveals it from where it landed, the rim of the opening dithered.
 * SpeechDrop's room takes its own drops, and image files go into the document as before.
 */
export function DropZone({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [look, setLook] = useState<Look>('off');
  const [count, setCount] = useState(0);
  const [inside, setInside] = useState(false);
  const lookRef = useRef(look);
  lookRef.current = look;
  const filesRef = useRef(onFiles);
  filesRef.current = onFiles;
  const zone = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const el = zone.current!, canvas = cv.current!, ctx = canvas.getContext('2d')!;
    const s = { x: 0, y: 0, a: 0, ta: 0, reveal: 0, rx: 0, ry: 0, reject: false, W: 0, H: 0, bg: '', dot: '', ink: '', mute: '' };
    let raf = 0, last = 0;
    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const { W, H } = s;
      s.a += (s.ta - s.a) * (reducedMotion() ? 1 : Math.min(1, dt * 10));
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = s.bg;
      ctx.fillRect(0, 0, W, H);
      // the grid: a dot on every other cell; under the pointer, whole cells lit wherever the glow beats the dither
      const lit: number[] = [];
      ctx.fillStyle = s.dot;
      for (let cy = 0; cy < H / C; cy++) for (let cx = 0; cx < W / C; cx++) {
        const px = cx * C + C / 2, py = cy * C + C / 2;
        const d = s.a > 0.01 ? Math.hypot(px - s.x, py - s.y) : SPOT;
        const glow = d < SPOT ? s.a * (1 - d / SPOT) ** 1.6 * 0.85 : 0;
        if (glow > bayer(cx, cy)) lit.push(cx, cy);
        else if (!(cx & 1) && !(cy & 1)) ctx.fillRect(px - 0.7, py - 0.7, 1.4, 1.4);
      }
      ctx.fillStyle = s.reject ? s.mute : s.ink;
      for (let i = 0; i < lit.length; i += 2) ctx.fillRect(lit[i] * C + 0.6, lit[i + 1] * C + 0.6, C - 1.2, C - 1.2);
      let more = lookRef.current !== 'off' || Math.abs(s.ta - s.a) > 0.01;
      // the drop: a hole opens from where the file landed, its rim dithered, and the opened file shows through
      if (s.reveal) {
        const t = Math.min(1, (now - s.reveal) / REVEAL);
        const e = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2; // ease in-out: ease-out alone covers the editor in a frame or two
        const R = (Math.hypot(W, H) + RIM) * e;
        ctx.globalCompositeOperation = 'destination-out';
        ctx.beginPath();
        ctx.arc(s.rx, s.ry, Math.max(0, R - RIM), 0, Math.PI * 2);
        ctx.fill();
        for (let cy = Math.max(0, Math.floor((s.ry - R) / C)); cy < Math.min(H, s.ry + R) / C; cy++) {
          for (let cx = Math.max(0, Math.floor((s.rx - R) / C)); cx < Math.min(W, s.rx + R) / C; cx++) {
            const d = Math.hypot(cx * C + C / 2 - s.rx, cy * C + C / 2 - s.ry);
            if (d > R - RIM && d < R && (R - d) / RIM > bayer(cx, cy)) ctx.fillRect(cx * C, cy * C, C, C);
          }
        }
        ctx.globalCompositeOperation = 'source-over';
        if (t >= 1) { s.reveal = 0; more = false; setLook('off'); setInside(false); }
      }
      raf = more ? requestAnimationFrame(frame) : 0;
    };
    const wake = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); } };

    let quiet = 0; // dragover fires every 50-350ms while a drag is over the window, even standing still: its silence is the leave
    let rect: DOMRect | null = null; // measured once per drag
    const hide = () => { clearTimeout(quiet); rect = null; s.ta = 0; if (lookRef.current !== 'taking') setLook('off'); setInside(false); };
    const ours = (e: DragEvent) => !(e.target instanceof Element && e.target.closest('.sd.open[data-own-drops]'));
    // .docx (or maybe), or other files to say no to; pictures with no .docx go to the editor, which inserts them
    const wanted = (e: DragEvent) => { const c = carried(e.dataTransfer); return c && ours(e) && (c.docx || !c.images) ? c : null; };
    const over = (e: DragEvent) => {
      const c = wanted(e);
      if (!c) return; // not files, SpeechDrop's, or pictures for the page
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer!.dropEffect = c.docx ? 'copy' : 'none';
      clearTimeout(quiet);
      quiet = window.setTimeout(hide, 450);
      if (lookRef.current === 'taking') return;
      if (!rect) {
        rect = zoneRect();
        Object.assign(el.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
        const dpr = Math.min(2, devicePixelRatio || 1);
        s.W = rect.width; s.H = rect.height;
        canvas.width = Math.round(s.W * dpr); canvas.height = Math.round(s.H * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        Object.assign(s, { bg: resolve(el, '--u-deep', 0.94), dot: resolve(el, '--u-tx', 0.2), ink: resolve(el, '--u-tx'), mute: resolve(el, '--u-mut', 0.7), reveal: 0 });
      }
      const inZone = e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
      Object.assign(s, { x: e.clientX - rect.left, y: e.clientY - rect.top, ta: inZone ? 1 : 0, reject: !c.docx });
      setLook(c.docx ? 'open' : 'reject');
      setCount(c.docx);
      setInside(inZone);
      wake();
    };
    const drop = (e: DragEvent) => {
      if (!wanted(e)) return;
      e.preventDefault();
      e.stopPropagation();
      clearTimeout(quiet);
      const files = Array.from(e.dataTransfer!.files).filter((f) => /\.(docx|pdf)$/i.test(f.name));
      s.ta = 0;
      if (files.length && rect && !reducedMotion()) {
        Object.assign(s, { rx: e.clientX - rect.left, ry: e.clientY - rect.top, a: 0, reveal: performance.now() });
        setLook('taking');
        wake();
      } else { setLook('off'); setInside(false); }
      rect = null;
      if (files.length) filesRef.current(files);
    };
    const leave = (e: DragEvent) => { if (!e.relatedTarget) hide(); }; // left the window
    window.addEventListener('dragenter', over, true);
    window.addEventListener('dragover', over, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', drop, true);
    window.addEventListener('dragend', hide, true);
    return () => {
      clearTimeout(quiet);
      cancelAnimationFrame(raf);
      window.removeEventListener('dragenter', over, true);
      window.removeEventListener('dragover', over, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', drop, true);
      window.removeEventListener('dragend', hide, true);
    };
  }, []);

  const label = look === 'reject' ? 'Falcon opens .docx and PDF files' : inside || look === 'taking' ? 'Drop to open' : 'Drop a .docx or PDF to open';
  const sub = look === 'reject' ? 'Word documents and PDFs only' : count > 1 ? `${count} documents` : 'Word document or PDF';
  return (
    <div ref={zone} className={`dropzone ${look}${inside ? ' inside' : ''}${reducedMotion() ? ' still' : ''}`} aria-hidden={look === 'off'} role="status">
      <canvas ref={cv} aria-hidden />
      <svg className="dz-edge" aria-hidden><rect x="0.75" y="0.75" rx="13" /></svg>
      <div className="dz-mid">
        <span className="dz-icon" aria-hidden>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 15V4.5M7.5 9 12 4.5 16.5 9M4.5 14.5v3a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3" />
          </svg>
        </span>
        <b>{label}</b>
        <small>{sub}</small>
      </div>
    </div>
  );
}
