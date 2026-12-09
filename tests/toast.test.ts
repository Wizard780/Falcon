// Toasts: one line from flash() becomes a title and a reason; the stack holds three; a progress line updates in place;
// the countdown holds while the pointer is over the stack.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import { flashToast, fromMessage, toast, Toaster, TOAST_LIMIT } from '../src/ui/toast';

describe('fromMessage', () => {
  it('splits a failure at its colon, and keeps file names whole', () => {
    expect(fromMessage("Couldn't open Cap K.docx: The file is locked.")).toEqual({ title: "Couldn't open Cap K.docx", description: 'The file is locked.', status: 'error' });
  });
  it('splits a second sentence off, not the dot in a file name', () => {
    expect(fromMessage('Opened Round 3.docx. It has no Verbatim styles')).toEqual({ title: 'Opened Round 3.docx', description: 'It has no Verbatim styles', status: 'success' });
  });
  it('leaves one sentence whole, its full stop dropped', () => {
    expect(fromMessage('Leave read mode to join files.')).toEqual({ title: 'Leave read mode to join files', description: undefined, status: 'information' });
  });
  it("doesn't split at initials, abbreviations or inside a quoted tag", () => {
    expect(fromMessage('Opened NU v. Texas Aff.docx').title).toBe('Opened NU v. Texas Aff.docx');
    expect(fromMessage('Sent “U.S. Hegemony Good. Really” to Speech').title).toBe('Sent “U.S. Hegemony Good. Really” to Speech');
    expect(fromMessage('Saved Dr. Smith Aff.docx').title).toBe('Saved Dr. Smith Aff.docx');
    expect(fromMessage('Opened U.S. Neg.docx. It has no Verbatim styles')).toMatchObject({ title: 'Opened U.S. Neg.docx', description: 'It has no Verbatim styles' });
  });
  it('only splits at a colon for failures', () => {
    expect(fromMessage('Card from Pat: “Warming causes war”').title).toBe('Card from Pat: “Warming causes war”');
  });
  it('reads what happened from the first words', () => {
    expect(fromMessage('Saved Nuclear Aff.docx').status).toBe('success');
    expect(fromMessage('12 cites reformatted.').status).toBe('success');
    expect(fromMessage("The update didn't finish downloading. Try again when you're online.").status).toBe('error');
    expect(fromMessage('Prep is up').status).toBe('information');
  });
});

describe('the Toaster', () => {
  let el: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const cards = () => [...el.querySelectorAll<HTMLElement>('.toast:not(.gone)')];
  beforeEach(async () => {
    vi.useFakeTimers();
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
    await act(async () => { root.render(createElement(Toaster)); });
  });
  afterEach(async () => {
    await act(async () => { toast.dismiss(); });
    await act(async () => { root.unmount(); });
    el.remove();
    vi.useRealTimers();
  });

  it(`shows at most ${TOAST_LIMIT}, the oldest leaving first`, async () => {
    await act(async () => { for (const n of [1, 2, 3, 4, 5]) toast(`Toast ${n}`); });
    expect(cards().map((c) => c.querySelector('.tst-t')!.textContent)).toEqual(['Toast 3', 'Toast 4', 'Toast 5']);
  });

  it('updates a toast in place by id, and its new duration runs from then', async () => {
    let id: string | number = 0;
    await act(async () => { id = toast('Reformatting cites', { description: 'Cite 1 of 3', duration: Infinity, dismissible: false }); });
    const card = cards()[0];
    expect(card.querySelector('.tst-x')).toBe(null);
    await act(async () => { toast.update(id, { description: 'Cite 2 of 3' }); });
    expect(cards()).toEqual([card]); // the same card, not a new one
    expect(card.querySelector('.tst-d')!.textContent).toBe('Cite 2 of 3');
    await act(async () => { toast.update(id, { title: '3 cites reformatted', description: undefined, status: 'success', duration: 1000, dismissible: true }); });
    expect(card.dataset.s).toBe('success');
    await act(async () => { vi.advanceTimersByTime(1100); });
    expect(cards()).toEqual([]);
  });

  it('says the same words once: a repeat replaces the toast', async () => {
    await act(async () => { flashToast('Nothing to send. Put the caret in a card.'); flashToast('Nothing to send. Put the caret in a card.'); });
    expect(cards()).toHaveLength(1);
    expect(cards()[0].dataset.msg).toBe('Nothing to send. Put the caret in a card.');
  });

  it('holds the countdown while the pointer is over the stack', async () => {
    await act(async () => { toast('Saved', { duration: 1000 }); });
    const box = el.querySelector('.toasts')!;
    await act(async () => { vi.advanceTimersByTime(400); box.dispatchEvent(new Event('pointerenter')); });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(cards()).toHaveLength(1);
    await act(async () => { box.dispatchEvent(new Event('pointerleave')); });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(cards()).toHaveLength(1); // 600 ms were left
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(cards()).toHaveLength(0);
  });

  it('an action runs once and takes the toast with it', async () => {
    const run = vi.fn();
    let closed = 0;
    await act(async () => { flashToast('Sent “Alpha” to Speech', { label: 'Undo', run }, { onDismiss: () => closed++ }); });
    const btn = cards()[0].querySelector<HTMLButtonElement>('.tst-acts button')!;
    expect(cards()[0].dataset.s).toBe('success');
    await act(async () => { btn.click(); btn.click(); });
    expect(run).toHaveBeenCalledTimes(1);
    expect(cards()).toHaveLength(0);
    expect(closed).toBe(1);
  });

  it('two sends with the same words keep their own Undo', async () => {
    const one = vi.fn(), two = vi.fn();
    await act(async () => { flashToast('Sent “Alpha” to Speech', { label: 'Undo', run: one }); flashToast('Sent “Alpha” to Speech', { label: 'Undo', run: two }); });
    expect(cards()).toHaveLength(2);
    await act(async () => { cards()[0].querySelector<HTMLButtonElement>('.tst-acts button')!.click(); });
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).not.toHaveBeenCalled();
  });

  it('a toast that waits (Restart) outlasts quick notes past the limit', async () => {
    await act(async () => { toast('Falcon 9.9.9 is ready', { duration: Infinity, actions: [{ label: 'Restart', run() {} }] }); for (const n of [1, 2, 3]) toast(`Note ${n}`); });
    expect(cards().map((c) => c.querySelector('.tst-t')!.textContent)).toEqual(['Falcon 9.9.9 is ready', 'Note 2', 'Note 3']);
  });

  it("a result given the pressed toast's id shows, instead of fading out with it", async () => {
    await act(async () => { toast('Settings restored to defaults', { id: 'r', actions: [{ label: 'Undo', run: () => { toast('Settings put back', { id: 'r' }); } }] }); });
    await act(async () => { cards()[0].querySelector<HTMLButtonElement>('.tst-acts button')!.click(); });
    expect(cards().map((c) => c.querySelector('.tst-t')!.textContent)).toEqual(['Settings put back']);
  });

  it('toast.update says the new words in data-msg', async () => {
    let id: string | number = 0;
    await act(async () => { id = flashToast('Sending to Pat…'); });
    await act(async () => { toast.update(id, { title: 'Sent to Pat' }); });
    expect(cards()[0].dataset.msg).toBe('Sent to Pat');
  });

  it('a failure is announced as an alert', async () => {
    await act(async () => { flashToast("Couldn't save: disk full"); });
    expect(cards()[0].getAttribute('role')).toBe('alert');
    expect(el.querySelector('.toasts')!.getAttribute('aria-live')).toBe('polite');
  });
});
