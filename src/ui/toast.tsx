import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { reducedMotion } from './motion';

/**
 * Toasts, after BoardUI's: fire-and-forget notes from anywhere, stacked at the bottom right.
 *
 *   toast.success('Saved Nuclear Aff.docx');
 *   toast.error("Couldn't open Cap K.docx", { description: 'The file is locked.' });
 *   const id = toast('Reformatting cites', { duration: Infinity });
 *   toast.update(id, { title: '12 cites reformatted', status: 'success', duration: 5000 });
 *
 * One <Toaster /> draws them. At most three show; older ones leave as new ones come. Every countdown holds while the
 * pointer or keyboard focus is in the stack, so nobody loses an Undo while reaching for it.
 */

export type ToastStatus = 'neutral' | 'information' | 'success' | 'error';
export type ToastId = string | number;
export type ToastAction = { label: string; run: () => void };
export type ToastOptions = {
  /** reuse an id to replace a toast that's still showing (a progress line, a retry) */
  id?: ToastId;
  description?: string;
  status?: ToastStatus;
  /** buttons under the message; pressing one also dismisses the toast */
  actions?: ToastAction[];
  /** ms before it leaves on its own; Infinity keeps it until closed */
  duration?: number;
  /** show the close button (default true) */
  dismissible?: boolean;
  /** called once it has left the screen, however it left */
  onDismiss?: () => void;
  /** the one-line message it was made from (flash), kept whole on the card as data-msg for tests and scripts */
  msg?: string;
};
/** `k` names the card on screen (kept through updates); `v` counts updates, each restarting the countdown */
type Item = ToastOptions & { id: ToastId; title: string; dismissed: boolean; k: number; v: number };

export const TOAST_LIMIT = 3;
const DEFAULT_MS = 5000;
/** a toast with a button or a second line gets longer: there's more to read, or something to reach for */
const LONG_MS = 8000;

let items: Item[] = [];
let nextId = 1;
let nextKey = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => items;

function show(title: string, o: ToastOptions = {}): ToastId {
  const id = o.id ?? nextId++;
  const at = items.findIndex((t) => t.id === id && !t.dismissed);
  const item: Item = { ...o, id, title, dismissed: false, k: at >= 0 ? items[at].k : nextKey++, v: at >= 0 ? items[at].v + 1 : 0 };
  items = at >= 0 ? items.map((t, i) => (i === at ? item : t)) : [...items, item];
  // past the limit, the oldest play their exit and make room: first ones that would go on their own anyway, so a
  // waiting Restart or a running Reformat line isn't pushed out by three quick notes
  const live = items.filter((t) => !t.dismissed && t !== item);
  const extra = live.length + 1 - TOAST_LIMIT;
  if (extra > 0) {
    const stays = (t: Item) => !Number.isFinite(t.duration ?? DEFAULT_MS) || !!t.actions?.length;
    const over = new Set([...live.filter((t) => !stays(t)), ...live.filter(stays)].slice(0, extra));
    items = items.map((t) => (over.has(t) ? { ...t, dismissed: true } : t));
  }
  emit();
  return id;
}

/** Show a toast; its id, for toast.update and toast.dismiss. */
export function toast(title: string, o?: ToastOptions): ToastId { return show(title, o); }
toast.success = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, { ...o, status: 'success' });
toast.error = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, { ...o, status: 'error' });
toast.info = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, { ...o, status: 'information' });
/** Change a toast that's showing. A new duration restarts its countdown. */
toast.update = (id: ToastId, o: ToastOptions & { title?: string }) => {
  const cur = items.find((t) => t.id === id && !t.dismissed);
  if (!cur) return;
  const { title = cur.title, ...rest } = o;
  const { k: _k, v: _v, dismissed: _d, title: _t, msg: _m, ...was } = cur;
  show(title, { ...was, ...rest, id });
};
/** Dismiss one toast, or all of them with no id. */
toast.dismiss = (id?: ToastId) => {
  items = items.map((t) => (id === undefined || t.id === id ? { ...t, dismissed: true } : t));
  emit();
};
/** The toasts on screen, oldest first (tests). */
toast.showing = () => items.filter((t) => !t.dismissed).map((t) => ({ title: t.title, description: t.description, status: t.status ?? 'neutral' }));

/** One card starts leaving (its button, its ×, its timer): marked in the store at once, so a show() with its id
 *  that comes meanwhile makes a fresh card instead of updating one that's fading out. */
function leave(k: number) {
  if (!items.some((t) => t.k === k && !t.dismissed)) return;
  items = items.map((t) => (t.k === k ? { ...t, dismissed: true } : t));
  emit();
}

function remove(k: number) {
  const t = items.find((x) => x.k === k);
  if (!t) return;
  items = items.filter((x) => x !== t);
  emit();
  t.onDismiss?.();
}

/**
 * Falcon's one-line messages as toasts: what failed or what happened is the title; the reason, or a second sentence,
 * goes under it. "Couldn't open X: locked" → "Couldn't open X" / "Locked". "Opened X. It has no Verbatim styles" →
 * "Opened X" / "It has no Verbatim styles."
 */
export function fromMessage(msg: string): { title: string; description?: string; status: ToastStatus } {
  const m = msg.trim();
  const failed = /^(couldn['’]t|can['’]t|could not|cannot|failed|the update didn['’]t)\b/i.test(m);
  const done = /^(saved|sent|copied|inserted|opened|added|removed|updated|dismissed|loaded|replaced|exported|imported|downloaded|uploaded|deleted|renamed|restored|moved|joined|falcon is up to date|\d+ (cites?|cards?|files?)\b)/i.test(m);
  const status: ToastStatus = failed ? 'error' : done ? 'success' : 'information';
  let title = m, description: string | undefined;
  // a reason after a colon: only for failures, where the part before it is a whole thought ("Couldn't save: ...")
  const colon = failed ? m.indexOf(': ') : -1;
  if (colon > 0) { title = m.slice(0, colon); description = m.slice(colon + 2); }
  else {
    const dot = sentenceEnd(m);
    if (dot) { title = m.slice(0, dot[0]); description = m.slice(dot[1]); }
  }
  title = title.replace(/\.$/, '');
  if (description) description = description.charAt(0).toUpperCase() + description.slice(1);
  return { title, description, status };
}

/**
 * Where a one-line message's first sentence ends: ". " then a capital, but not inside “quotes” (a card's tag), not after
 * an initial or abbreviation in a file or person's name ("NU v. Texas", "U.S. Hegemony", "Dr. Smith"), and not in a
 * file name ("Aff.docx" has no space after its dot). [end of the first sentence, start of the next], or null.
 */
function sentenceEnd(m: string): [number, number] | null {
  for (const x of m.matchAll(/[.!?]\s+(?=[A-Z“"(])/g)) {
    const before = m.slice(0, x.index);
    if ((before.match(/“/g)?.length ?? 0) > (before.match(/”/g)?.length ?? 0)) continue;
    const word = /(\S+)$/.exec(before)?.[1] ?? '';
    if (x[0][0] === '.' && (/^[A-Za-z]$|^(?:[A-Za-z]\.)+[A-Za-z]$|^(vs?|dr|mr|mrs|ms|st|jr|sr|no|vol|prof|gen|sen|rep|gov|inc|co)$/i.test(word))) continue;
    return [x.index!, x.index! + x[0].length];
  }
  return null;
}

/** A whole message, its options worked out: what flash() says. */
export function flashToast(msg: string, action?: ToastAction, o: ToastOptions = {}): ToastId {
  const f = fromMessage(msg);
  const actions = action ? [action] : o.actions;
  // the same words again replace the toast that says them, so a repeated "Nothing to send" doesn't stack
  // (not one with a button: two sends of the same card each keep their own Undo)
  const same = actions?.length ? undefined : items.find((t) => !t.dismissed && !t.actions?.length && t.title === f.title && t.description === f.description);
  return show(f.title, {
    id: same?.id,
    description: f.description,
    status: f.status,
    duration: actions?.length || (f.description && f.description.length > 40) ? LONG_MS : DEFAULT_MS,
    msg: msg.trim(),
    ...o,
    actions,
  });
}

const ICON: Record<ToastStatus, string> = {
  neutral: 'M12 2a7 7 0 0 1 7 7v4.6l1.7 3.4H3.3L5 13.6V9a7 7 0 0 1 7-7Zm-2.5 17h5a2.5 2.5 0 0 1-5 0Z',
  information: 'M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20Zm-1-11v6h2v-6h-2Zm0-4v2h2V7h-2Z',
  success: 'M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20Zm-1-6 7.07-7.07-1.41-1.42L11 13.17 8.17 10.34l-1.41 1.41L11 16Z',
  error: 'M12 22a10 10 0 1 1 0-20 10 10 0 0 1 0 20Zm-1-7v2h2v-2h-2Zm0-8v6h2V7h-2Z',
};

function Toast({ t, paused }: { t: Item; paused: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const anim = useRef<Animation | null>(null);
  const ms = t.duration ?? DEFAULT_MS;
  const timed = Number.isFinite(ms) && ms > 0;
  // set at the press itself: a double press lands before the re-render that marks it gone, and Undo must run once
  const pressed = useRef(false);
  const gone = t.dismissed;
  const left = useRef(ms);
  const status = t.status ?? 'neutral';
  const solo = !t.description && !t.actions?.length;

  useLayoutEffect(() => {
    if (reducedMotion() || !el.current?.animate) return;
    el.current.animate([{ opacity: 0, transform: 'translateY(12px) scale(.97)', filter: 'blur(4px)' }, { opacity: 1, transform: 'none', filter: 'blur(0)' }], { duration: 250, easing: 'ease-out' });
  }, []);

  // the bar is one Web Animation, held and resumed in step with the timer below
  useEffect(() => {
    left.current = ms;
    if (!timed || !bar.current?.animate) return;
    anim.current = bar.current.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: ms, easing: 'linear', fill: 'forwards' });
    return () => anim.current?.cancel();
  }, [t.v, ms, timed]);

  useEffect(() => {
    if (!timed || gone) return;
    if (paused) { anim.current?.pause(); return; }
    anim.current?.play();
    const from = performance.now();
    const timer = window.setTimeout(() => leave(t.k), left.current);
    return () => { window.clearTimeout(timer); left.current = Math.max(0, left.current - (performance.now() - from)); };
  }, [t.v, timed, paused, gone]);

  useEffect(() => {
    if (!gone) return;
    const done = () => remove(t.k);
    const e = el.current;
    if (reducedMotion() || !e?.animate) return done();
    const a = e.animate([{ opacity: 1, transform: 'none', filter: 'blur(0)' }, { opacity: 0, transform: 'translateY(8px) scale(.96)', filter: 'blur(3px)' }], { duration: 180, easing: 'ease-out', fill: 'forwards' });
    a.onfinish = done;
    return () => { a.onfinish = null; };
  }, [gone]);

  return (
    <div ref={el} className={`toast${solo ? ' solo' : ''}${gone ? ' gone' : ''}`} data-s={status} role={status === 'error' ? 'alert' : 'status'} data-k={t.k} data-msg={t.msg ?? [t.title, t.description].filter(Boolean).join('. ')}>
      <span className="tst-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="currentColor"><path d={ICON[status]} /></svg></span>
      <div className="tst-tx">
        <div className="tst-t">{t.title}</div>
        {t.description && <div className="tst-d">{t.description}</div>}
        {!!t.actions?.length && (
          <div className="tst-acts">
            {t.actions.map((a, i) => (
              // mousedown is kept from the page, so the caret stays where it was
              <button key={i} onMouseDown={(e) => e.preventDefault()} onClick={() => { if (gone || pressed.current) return; pressed.current = true; leave(t.k); a.run(); }}>{a.label}</button>
            ))}
          </div>
        )}
      </div>
      {t.dismissible !== false && (
        <button className="tst-x" aria-label="Dismiss" onMouseDown={(e) => e.preventDefault()} onClick={() => leave(t.k)}>
          <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 3l6 6M9 3l-6 6" /></svg>
        </button>
      )}
      {timed && <span ref={bar} className="tst-bar" aria-hidden="true" />}
    </div>
  );
}

/** The stack. Render one, near the root. */
export function Toaster() {
  const list = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());

  // a toast removed from under the pointer or focus fires no leave or blur: an emptied stack resets both
  useEffect(() => {
    if (!list.length) { setHovered(false); setFocused(false); }
    // a focused card that was removed takes focus with it without a focusout: held countdowns must not stay held
    else if (!box.current?.contains(document.activeElement)) setFocused(false);
  }, [list]);

  useEffect(() => {
    const b = box.current!;
    const into = () => setFocused(true);
    const out = (e: FocusEvent) => { if (!b.contains(e.relatedTarget as Node | null)) setFocused(false); };
    b.addEventListener('focusin', into);
    b.addEventListener('focusout', out);
    return () => { b.removeEventListener('focusin', into); b.removeEventListener('focusout', out); };
  }, []);

  // FLIP: when one leaves, the rest glide into its gap instead of jumping
  useLayoutEffect(() => {
    const b = box.current;
    if (!b) return;
    const next = new Map<string, number>();
    const base = b.getBoundingClientRect().top;
    for (const c of Array.from(b.children) as HTMLElement[]) {
      const id = c.dataset.k!, top = base + c.offsetTop, was = tops.current.get(id);
      next.set(id, top);
      if (was !== undefined && was !== top && !reducedMotion() && c.animate)
        c.animate([{ translate: `0 ${was - top}px` }, { translate: '0 0' }], { duration: 380, easing: 'cubic-bezier(.22, 1.2, .36, 1)' });
    }
    tops.current = next;
  });

  return (
    <div ref={box} className="toasts" role="region" aria-label="Notifications" aria-live="polite" aria-relevant="additions text"
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
      {list.map((t) => <Toast key={t.k} t={t} paused={hovered || focused} />)}
    </div>
  );
}
