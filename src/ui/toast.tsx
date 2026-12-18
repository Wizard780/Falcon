import { useEffect, useState } from 'react';
import { Toaster as SonnerToaster, toast as sonnerToast, type ExternalToast } from 'sonner';
import 'sonner/dist/styles.css';
import { P, onPrefs, pref } from '../editor/prefs';
import { isDark, resolveTheme } from './theme';

/**
 * Toasts, powered by Sonner: fire-and-forget notes from anywhere, stacked at the bottom right.
 *
 *   toast.success('Saved Nuclear Aff.docx');
 *   toast.error("Couldn't open Cap K.docx", { description: 'The file is locked.' });
 *   const id = toast('Reformatting cites', { duration: Infinity });
 *   toast.update(id, { title: '12 cites reformatted', status: 'success', duration: 5000 });
 *
 * One <Toaster /> draws them. At most three show at a time; hovering expands and pauses the stack.
 */

export type ToastStatus = 'neutral' | 'information' | 'success' | 'error' | 'warning';
export type ToastId = string | number;
export type ToastAction = { label: string; run: () => void };
export type ToastOptions = {
  /** reuse an id to replace a toast that's still showing (a progress line, a retry) */
  id?: ToastId;
  description?: string;
  status?: ToastStatus;
  /** buttons on the toast; pressing one also dismisses the toast */
  actions?: ToastAction[];
  /** ms before it leaves on its own; Infinity keeps it until closed */
  duration?: number;
  /** show the close button (default true) */
  dismissible?: boolean;
  /** called once when it leaves, however it left */
  onDismiss?: () => void;
  /** the one-line message it was made from (flash), kept whole as data-msg for tests and scripts */
  msg?: string;
};

type StoredMeta = {
  id: ToastId;
  title: string;
  description?: string;
  status?: ToastStatus;
  loading?: boolean;
  actions?: ToastAction[];
  duration?: number;
  dismissible?: boolean;
  msg?: string;
  onDismiss?: () => void;
  ver: number;
  closed: boolean;
};

export const TOAST_LIMIT = 3;
const DEFAULT_MS = 5000;
/** a toast with a button or a second line gets longer: there's more to read, or something to reach for */
const LONG_MS = 8000;

const live = new Map<ToastId, StoredMeta>();
let nextId = 1;
let nextVer = 1;

function finishEntry(entry: StoredMeta) {
  if (entry.closed) return;
  entry.closed = true;
  if (live.get(entry.id) === entry) live.delete(entry.id);
  entry.onDismiss?.();
}

function show(title: string, o: ToastOptions = {}, loading = false): ToastId {
  const id: ToastId = o.id !== undefined && o.id !== '' ? o.id : `f-${nextId++}`;
  const fullMsg = o.msg ?? [title, o.description].filter(Boolean).join('. ');
  const entry: StoredMeta = {
    id,
    title,
    description: o.description,
    status: o.status,
    loading,
    actions: o.actions,
    duration: o.duration,
    dismissible: o.dismissible,
    msg: o.msg,
    onDismiss: o.onDismiss,
    ver: nextVer++,
    closed: false,
  };
  live.set(id, entry);

  const dismissible = o.dismissible !== false;
  const primary = o.actions?.[0];
  let pressed = false;
  const action = primary
    ? {
        label: primary.label,
        onClick: (e: { preventDefault: () => void }) => {
          if (pressed || entry.closed) return;
          pressed = true;
          const beforeVer = entry.ver;
          finishEntry(entry);
          primary.run();
          // If run() reused this toast's id (e.g. Settings restore Undo -> "Settings put back"),
          // cancel Sonner's auto-dismiss so the replacement toast stays on screen.
          if ((live.get(id)?.ver ?? 0) > beforeVer) e.preventDefault();
        },
      }
    : undefined;

  const data: ExternalToast = {
    id,
    description: o.description,
    duration: o.duration ?? (loading ? Infinity : DEFAULT_MS),
    dismissible,
    closeButton: dismissible,
    action,
    cancel: undefined,
    onDismiss: () => finishEntry(entry),
    onAutoClose: () => finishEntry(entry),
  };

  const node = <span data-msg={fullMsg}>{title}</span>;
  if (loading) {
    sonnerToast.loading(node, data);
  } else {
    const status = o.status ?? 'neutral';
    const call =
      status === 'success' ? sonnerToast.success
      : status === 'error' ? sonnerToast.error
      : status === 'information' ? sonnerToast.info
      : status === 'warning' ? sonnerToast.warning
      : sonnerToast;
    call(node, data);
  }
  return id;
}

/** Show a toast; its id, for toast.update and toast.dismiss. */
export function toast(title: string, o?: ToastOptions): ToastId { return show(title, o); }
toast.success = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, { ...o, status: 'success' });
toast.error = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, { ...o, status: 'error' });
toast.info = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, { ...o, status: 'information' });
toast.warning = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, { ...o, status: 'warning' });
toast.loading = (title: string, o?: Omit<ToastOptions, 'status'>) => show(title, o, true);
toast.promise = sonnerToast.promise;

/** Change a toast that's showing. A new duration restarts its countdown. */
toast.update = (id: ToastId, o: ToastOptions & { title?: string }) => {
  const cur = live.get(id);
  if (!cur || cur.closed) return;
  const { title = cur.title, ...rest } = o;
  // Drop cur.msg unless o.msg is explicitly passed so data-msg tracks the updated words.
  const merged: ToastOptions = {
    description: cur.description,
    status: cur.status,
    actions: cur.actions,
    duration: cur.duration,
    dismissible: cur.dismissible,
    onDismiss: cur.onDismiss,
    ...rest,
    id,
  };
  const keepLoading = Boolean(cur.loading && o.status === undefined);
  show(title, merged, keepLoading);
};

/** Dismiss one toast, or all of them with no id. */
toast.dismiss = (id?: ToastId) => {
  if (id === undefined) {
    for (const entry of [...live.values()]) finishEntry(entry);
    sonnerToast.dismiss();
    return;
  }
  const entry = live.get(id);
  if (entry) finishEntry(entry);
  sonnerToast.dismiss(id);
};

/** The toasts on screen, oldest first (tests). */
toast.showing = () => [...live.values()].map((t) => ({ title: t.title, description: t.description, status: t.status ?? 'neutral' }));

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
  const same = actions?.length
    ? undefined
    : [...live.values()].find((t) => !t.closed && !t.actions?.length && t.title === f.title && t.description === f.description);
  return show(f.title, {
    description: f.description,
    status: f.status,
    duration: actions?.length || (f.description && f.description.length > 40) ? LONG_MS : DEFAULT_MS,
    msg: msg.trim(),
    ...o,
    id: o.id ?? same?.id,
    actions,
  });
}

const currentTheme = (): 'dark' | 'light' => (isDark(resolveTheme(pref(P.theme)).bg) ? 'dark' : 'light');

/** The stack. Render one, near the root. */
export function Toaster() {
  const [theme, setTheme] = useState<'dark' | 'light'>(currentTheme);
  const [richColors, setRichColors] = useState<boolean>(() => pref(P.richToasts));
  useEffect(() => onPrefs(() => {
    setTheme(currentTheme());
    setRichColors(pref(P.richToasts));
  }), []);

  return (
    <div
      className="falcon-toaster"
      onMouseDown={(e) => {
        // Keep focus and caret in the editor when pressing a toast's action or close button.
        if ((e.target as HTMLElement).closest?.('[data-button], [data-close-button]')) e.preventDefault();
      }}
    >
      <SonnerToaster
        theme={theme}
        position="bottom-right"
        offset={{ right: 20, bottom: 44 }}
        mobileOffset={{ right: 12, bottom: 40 }}
        visibleToasts={TOAST_LIMIT}
        richColors={richColors}
        closeButton
        duration={DEFAULT_MS}
        toastOptions={{ style: { fontFamily: 'var(--ui-font)' } }}
      />
    </div>
  );
}
