import { useEffect, useRef } from 'react';
import type { CardIndexStatus } from '../editor/host';
import { SvgIcon } from './icons';
import { reducedMotion } from './motion';
import './card-scan.css';

const steps = [
  { name: 'Finding files', icon: 'open', detail: 'Looking for .docx files…' },
  { name: 'Reading files', icon: 'doc' },
  { name: 'Saving index', icon: 'save', detail: 'Finishing the search index…' },
];
const n = (x: number) => x.toLocaleString('en-US');
const quantity = (x: number, unit: string) => `${n(x)} ${unit}${x === 1 ? '' : 's'}`;

/** Only reading has a known total. Discovery and the final index write get a moving band. */
function ScanGrid({ amount }: { amount: number | null }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const shown = useRef(amount);
  useEffect(() => {
    const canvas = ref.current!;
    const still = reducedMotion();
    let frame = 0;
    const size = () => {
      cancelAnimationFrame(frame);
      const w = canvas.clientWidth, h = canvas.clientHeight;
      if (!w || !h) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const dpr = Math.min(2, devicePixelRatio);
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.scale(dpr, dpr);
      const ink = getComputedStyle(canvas).color;
      const base = getComputedStyle(canvas.parentElement!).color;
      const start = shown.current ?? 0;
      const since = performance.now();
      let last = -Infinity;
      const paint = (now: number) => {
        if (!still) frame = requestAnimationFrame(paint);
        if (now - last < 32) return;
        last = now;
        const t = still ? 0 : now / 1000;
        // Smooth the jumps between index reports without estimating any unread files.
        const blend = still ? 1 : 1 - Math.max(0, 1 - (now - since) / 420) ** 3;
        shown.current = amount == null ? null : start + (amount - start) * blend;
        const edge = shown.current ?? (still ? .5 : (t * .68) % 1.4 - .2);
        const glow = ctx.createLinearGradient((edge - .12) * w, 0, (edge + .12) * w, 0);
        glow.addColorStop(0, 'transparent');
        glow.addColorStop(.5, ink);
        glow.addColorStop(1, 'transparent');
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = glow;
        ctx.globalAlpha = .25;
        ctx.fillRect(0, 0, w, h);
        for (let x = 0; x < w; x += 3) {
          const p = x / w;
          const front = Math.exp(-Math.abs(edge - p) * (amount == null ? 12 : 55));
          const lit = amount == null ? front > .08 : p < edge;
          ctx.fillStyle = lit ? ink : base;
          for (let y = 0; y < h; y += 3) {
            const spark = Math.sin(x * 73.7 + y * 137.1 + x * y * .73 + t * 3);
            const wave = Math.sin(x * .063 + y * .27 + t * 4) + Math.cos(x * .043 - y * .24 - t * 3.1);
            const a = .46 + wave * .15 + spark * .25 + front * .4;
            ctx.globalAlpha = lit ? Math.min(1, Math.max(.05, amount == null ? a * front + .08 : a)) : spark > .998 ? .3 : .1;
            ctx.fillRect(x, y, 2, 2);
          }
        }
      };
      paint(since);
    };
    const observer = new ResizeObserver(size);
    observer.observe(canvas);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [amount]);
  return <canvas ref={ref} aria-hidden="true" />;
}

export function CardScan({ status, typing }: { status: CardIndexStatus; typing: boolean }) {
  const { scanning, total, done, cards, files } = status;
  const step = !total ? 0 : done < total ? 1 : 2;
  const expanded = scanning && !typing;
  const reading = scanning && step === 1;
  const count = reading ? `${n(done)} / ${n(total)}` : '';
  const label = scanning ? steps[step].name : `${quantity(cards, 'card')} in ${quantity(files, 'file')}`;
  const grid = scanning && (
    <div className="cs-meter" role="progressbar" aria-label={label}
      aria-valuenow={reading ? done : undefined} aria-valuemax={reading ? total : undefined}
      aria-valuetext={reading ? `${n(done)} of ${n(total)} files` : undefined}>
      <ScanGrid amount={reading ? done / total : null} />
    </div>
  );

  return (
    <div className="cs-scan" data-step={step} data-typing={typing || undefined}>
      <span className="sr-only" role="status">{label}</span>
      <div className="cs-deck" style={{ height: expanded ? 140 + step * 22 : 0 }}>
        {expanded && steps.map((s, i) => {
          const d = i - step;
          return (
            <div key={s.name} className="cs-card" data-step={i} data-state={d > 0 ? 'waiting' : d < 0 ? 'past' : 'front'}
              style={{ zIndex: d > 0 ? 3 - i : 4 + i, translate: `0 ${step * 30 + d * (d < 0 ? 30 : 12)}px`, scale: String(1 - Math.abs(d) * .035) }}>
              {d <= 0 && <div className="cs-head">
                <SvgIcon name={s.icon} />{s.name}
                <span>{d === 0 ? count : i === 0 ? quantity(total, 'file') : '100%'}</span>
                {d === 0 && <i aria-hidden="true" />}
              </div>}
              {d === 0 && <div className="cs-body">
                {grid}
                <div className="cs-detail">{s.detail ?? `${quantity(cards, 'card')} searchable`}{reading && <span>{Math.floor(done / total * 100)}%</span>}</div>
              </div>}
            </div>
          );
        })}
      </div>
      {!expanded && <div className="cs-summary">
        {!scanning && <SvgIcon name="check" />}{label}{grid}{scanning && count && <span>{count}</span>}
      </div>}
      {!typing && <div className="cs-hint">Search by tag, cite, heading or file name.</div>}
    </div>
  );
}
