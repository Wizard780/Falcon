import { useEffect, useLayoutEffect, useRef } from 'react';

/** A question for the user. `done` gets true for the `ok` button, false for Cancel, Esc or a backdrop click. */
export type Ask = { title: string; body: string; ok: string; done: (yes: boolean) => void };

/** Falcon's own warning dialog, in place of the OS alert. Cancel has focus, so Enter never loses work. App.tsx's key handler has its keys. */
export function Confirm({ ask }: { ask: Ask | null }) {
  const cancelRef = useRef<HTMLButtonElement>(null), up = !!ask;
  useLayoutEffect(() => {
    if (!up) return;
    const at = document.activeElement as HTMLElement | null;
    return () => at?.focus({ preventScroll: true }); // what it came up over gets the keyboard back
  }, [up]);
  useLayoutEffect(() => { cancelRef.current?.focus(); }, [ask]); // each question starts on Cancel
  if (!ask) return null;
  return (
    // (left to the browser, a press out here takes the focus from what just got it back)
    <div className="cf-back cf-ask" onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); ask.done(false); } }}>
      <div className="cf" role="alertdialog" aria-modal="true" aria-labelledby="cf-t" aria-describedby="cf-b">
        <h2 id="cf-t">{ask.title}</h2>
        <p id="cf-b">{ask.body}</p>
        <div className="cf-btns">
          <button ref={cancelRef} onClick={() => ask.done(false)}>Cancel</button>
          <button className="cf-ok" onClick={() => ask.done(true)}>{ask.ok}</button>
        </div>
      </div>
    </div>
  );
}

/** "Aff", "Aff and Neg", "Aff, Neg and Blocks", "Aff, Neg and 2 more". */
export function nameList(names: string[]) {
  if (names.length <= 1) return names[0] ?? '';
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}
