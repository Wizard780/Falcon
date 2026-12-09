import { useEffect, useRef } from 'react';
import { bayer, resolve } from './DropZone';
import { reducedMotion } from './motion';
import { SvgIcon } from './icons';

const C = 4; // cell size, px
const SPOT = 130; // spotlight radius, px
const BAND = 0.22; // the upload's dithered leading edge, as a share of the box's width

/** What the box shows: waiting, a file over the room, a file going up, or one that just went. */
export type BoxState = { drag: boolean; sending: string | null; sent: string | null };

/**
 * The room's upload box, above the files: the drop zone's dot grid in a box. A file dragged over the room lights a
 * dithered spotlight that follows the pointer (dimmer while the pointer is outside the box); an upload fills the box
 * with dither from the left as it goes, and the fill dissolves once it's up. Clicking it picks files.
 */
export function SdDropBox({ room, state, onPick }: { room: string; state: BoxState; onPick: () => void }) {
  const box = useRef<HTMLButtonElement>(null);
  const cv = useRef<HTMLCanvasElement>(null);
  const st = useRef(state);
  st.current = state;
  const wakeRef = useRef<() => void>(() => {});

  useEffect(() => {
    const el = box.current!, ctx = cv.current!.getContext('2d');
    if (!ctx) return; // no canvas (tests): the box still works, just without the field
    const canvas = ctx.canvas;
    // a: spotlight strength, p: upload fill (0..1), f: the fill's fade once it's up
    const s = { x: -999, y: 0, a: 0, ta: 0, p: 0, f: 0, W: 0, H: 0, dot: '', ink: '', fill: '' };
    let raf = 0, last = 0;
    const colors = () => Object.assign(s, { dot: resolve(el, '--u-tx', 0.16), ink: resolve(el, '--u-tx', 0.9), fill: resolve(el, '--u-tx', 0.32) });
    const size = () => {
      const r = el.getBoundingClientRect();
      if (!r.width) return;
      const dpr = Math.min(2, devicePixelRatio || 1);
      s.W = r.width; s.H = r.height;
      canvas.width = Math.round(s.W * dpr); canvas.height = Math.round(s.H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      colors();
    };
    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const still = reducedMotion();
      const { drag, sending, sent } = st.current;
      s.ta = drag ? 1 : 0;
      s.a += (s.ta - s.a) * (still ? 1 : Math.min(1, dt * 10));
      // no byte progress comes back from an upload: the fill eases toward 90% while it's going, then runs to the end
      if (sending) { if (s.f) { s.p = 0; s.f = 0; } s.p += ((s.p < 0.9 ? 0.92 : 1) - s.p) * (still ? 0 : Math.min(1, dt * 0.9)); }
      else if (s.p > 0) { s.p += (1.25 - s.p) * (still ? 1 : Math.min(1, dt * 6)); if (s.p >= 1) s.f = Math.min(1, s.f + (still ? 1 : dt * 1.6)); if (s.f >= 1) { s.p = 0; s.f = 0; } }
      const { W, H } = s;
      ctx.clearRect(0, 0, W, H);
      const lit: number[] = [], filled: number[] = [];
      // the spotlight sits under the pointer, or at the nearest point of the box while it's outside
      const sx = Math.max(0, Math.min(W, s.x)), sy = Math.max(0, Math.min(H, s.y));
      const out = sx !== s.x || sy !== s.y ? 0.45 : 1;
      const edge = Math.min(1, s.p) * (1 + BAND);
      ctx.fillStyle = s.dot;
      for (let cy = 0; cy < H / C; cy++) for (let cx = 0; cx < W / C; cx++) {
        const px = cx * C + C / 2, py = cy * C + C / 2, b = bayer(cx, cy);
        const d = s.a > 0.01 ? Math.hypot(px - sx, py - sy) : SPOT;
        const glow = d < SPOT ? s.a * out * (1 - d / SPOT) ** 1.6 * 0.85 : 0;
        const fill = s.p > 0 ? Math.min(1, (edge - px / W) / BAND) * (1 - s.f) : 0;
        if (glow > b) lit.push(cx, cy);
        else if (fill > b) filled.push(cx, cy);
        else if (!(cx & 1) && !(cy & 1)) ctx.fillRect(px - 0.7, py - 0.7, 1.4, 1.4);
      }
      ctx.fillStyle = s.fill;
      for (let i = 0; i < filled.length; i += 2) ctx.fillRect(filled[i] * C + 0.6, filled[i + 1] * C + 0.6, C - 1.2, C - 1.2);
      ctx.fillStyle = s.ink;
      for (let i = 0; i < lit.length; i += 2) ctx.fillRect(lit[i] * C + 0.6, lit[i + 1] * C + 0.6, C - 1.2, C - 1.2);
      const more = !!sending || !!sent || s.p > 0 || drag || Math.abs(s.ta - s.a) > 0.01;
      raf = more ? requestAnimationFrame(frame) : 0;
    };
    const wake = () => { if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); } };
    wakeRef.current = wake;
    // the pointer, while a file is dragged anywhere over the room
    const room = el.closest('.sd') ?? window;
    const track = (e: Event) => {
      const r = el.getBoundingClientRect(), d = e as DragEvent;
      s.x = d.clientX - r.left; s.y = d.clientY - r.top;
      wake();
    };
    room.addEventListener('dragover', track);
    const ro = new ResizeObserver(() => { size(); wake(); });
    ro.observe(el);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); room.removeEventListener('dragover', track); };
  }, []);
  useEffect(() => { wakeRef.current(); }, [state.drag, state.sending, state.sent]);

  const { drag, sending, sent } = state;
  const look = sending ? 'sending' : drag ? 'drag' : sent ? 'sent' : 'idle';
  return (
    <button ref={box} type="button" className={`sd-box ${look}`} onClick={onPick} disabled={!!sending} title={`Choose files to upload to ${room}`}>
      <canvas ref={cv} aria-hidden />
      <svg className="sd-box-edge" aria-hidden><rect x="0.75" y="0.75" rx="11" /></svg>
      <span className="sd-box-mid" role="status">
        <span className="sd-box-ic" aria-hidden><SvgIcon name={look === 'sent' ? 'check' : 'upload'} /></span>
        <b>{{ sending: `Uploading ${sending}`, drag: `Drop to upload to ${room}`, sent: `Uploaded ${sent}`, idle: 'Drop files to upload' }[look]}</b>
        <small>{{ sending: `to ${room}`, drag: 'any file up to 10 MB', sent: 'everyone in the room has it', idle: 'or click to choose · up to 10 MB' }[look]}</small>
      </span>
    </button>
  );
}
