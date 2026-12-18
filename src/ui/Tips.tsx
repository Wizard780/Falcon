import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';

// One quick tooltip for every button. Buttons keep writing `title="Name (key): what it does"`;
// on hover the title moves to data-tip (so the slow native tooltip never shows) and this draws it.
const DELAY = 350, WARM = 400;

type Tip = { label: string; key?: string; desc?: string; r: DOMRect; warm?: boolean };

export function parseTip(t: string): Omit<Tip, 'r'> {
  const m = /^(.*?)(?: \(([^)]+)\))?(?:: (.*))?$/s.exec(t)!;
  return { label: m[1], key: m[2], desc: m[3] };
}

export const Tips = memo(function Tips() {
  const [tip, setTip] = useState<Tip | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let el: HTMLElement | null = null, watched: HTMLElement | null = null, timer = 0, alive = 0, hiddenAt = 0;
    let mo: MutationObserver | null = null;
    const ensureMo = () => (mo ??= new MutationObserver((ms) => {
      for (const m of ms) if (m.type === 'attributes' && (m.target as HTMLElement).title) {
        const target = m.target as HTMLElement;
        harvest(target);
        if (target === el) setTip((cur) => (cur ? { ...cur, ...parseTip(target.dataset.tip!), r: target.getBoundingClientRect() } : cur));
      }
      if (el && !el.isConnected) hide();
    }));
    const disconnectMo = () => { mo?.disconnect(); watched = null; };
    const hide = () => {
      clearTimeout(timer);
      clearInterval(alive);
      alive = 0;
      disconnectMo();
      if (el) hiddenAt = performance.now();
      el = null;
      setTip(null);
    };
    const watchAlive = () => {
      if (!alive) alive = window.setInterval(() => { if (el && !el.isConnected) hide(); }, 250);
    };
    // the title moves to data-tip, so the slow native tooltip never shows; the label and
    // description stay readable to screen readers
    const harvest = (t: HTMLElement) => {
      const p = parseTip(t.title);
      if (!t.getAttribute('aria-label') && !t.textContent?.trim()) t.setAttribute('aria-label', p.label);
      if (p.desc) t.setAttribute('aria-description', p.desc); else t.removeAttribute('aria-description');
      t.dataset.tip = t.title;
      t.removeAttribute('title');
    };
    const show = (t: HTMLElement, warm = false) => {
      if (el !== t || !t.isConnected) return;
      if (t.title) harvest(t);
      // Only observe DOM title mutations while a tooltip is actively visible (zero overhead during typing);
      // avoid childList so ProseMirror DOM edits never generate MutationRecords (watchAlive checks removal).
      disconnectMo();
      ensureMo().observe(document.body, { subtree: true, attributes: true, attributeFilter: ['title'] });
      setTip({ ...parseTip(t.dataset.tip!), r: t.getBoundingClientRect(), warm });
    };
    const over = (e: PointerEvent) => {
      const t = (e.target as Element).closest?.<HTMLElement>('[title], [data-tip]');
      if (t === el) return;
      hide();
      if (!t || t.closest('.ProseMirror')) return;
      if (t.title) harvest(t);
      el = t;
      watchAlive();
      // moving straight from one button to the next shows the next one at once, with no entrance
      if (performance.now() - hiddenAt < WARM) show(t, true); else timer = window.setTimeout(() => show(t), DELAY);
    };
    const leave = (e: PointerEvent) => {
      if (!e.relatedTarget) { hide(); return; }
      if (watched && !watched.contains(e.relatedTarget as Node)) disconnectMo();
    };
    const down = (e: Event) => {
      const raw = e.type === 'pointerdown'
        ? (el ?? (e.target as Element | null)?.closest?.<HTMLElement>('[title], [data-tip]') ?? null)
        : null;
      const clicked = raw && !raw.closest('.ProseMirror') ? raw : null;
      clearTimeout(timer);
      clearInterval(alive);
      alive = 0;
      disconnectMo();
      el = null;
      hiddenAt = 0;
      setTip(null);
      // Observe ONLY the clicked button until pointerout/over/blur so dynamic post-click title updates
      // are immediately harvested without observing the whole document during typing
      if (clicked && clicked.isConnected) {
        watched = clicked;
        ensureMo().observe(clicked, { attributes: true, attributeFilter: ['title'] });
      }
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', leave);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('keydown', down, true);
    addEventListener('blur', hide);
    addEventListener('scroll', hide, true);
    return () => {
      clearTimeout(timer);
      clearInterval(alive);
      disconnectMo();
      mo = null;
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', leave);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', down, true);
      removeEventListener('blur', hide);
      removeEventListener('scroll', hide, true);
    };
  }, []);
  // under the button, centered, kept inside the window; above it when there's no room below
  useLayoutEffect(() => {
    const d = ref.current;
    if (!d || !tip) return;
    // measure free of the last tip's spot, which would squeeze the width near the window's edge
    d.style.left = '0px'; d.style.top = '0px';
    const { r } = tip, w = d.offsetWidth, h = d.offsetHeight;
    const below = r.bottom + 6 + h <= innerHeight - 8;
    d.style.left = `${Math.max(8, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 8))}px`;
    d.style.top = `${below ? r.bottom + 6 : r.top - 6 - h}px`;
    d.dataset.from = below ? 'top' : 'bottom';
  }, [tip]);
  if (!tip) return null;
  return (
    <div ref={ref} className="tip" role="tooltip" data-warm={tip.warm || undefined}>
      <div className="tip-h"><b>{tip.label}</b>{tip.key && <kbd>{tip.key}</kbd>}</div>
      {tip.desc && <p>{tip.desc}</p>}
    </div>
  );
});
