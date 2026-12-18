// Toasts (Sonner): one line from flash() becomes a title and a reason; at most TOAST_LIMIT are visible;
// a progress line updates in place; the countdown holds while hovering the stack; theme tracks Falcon prefs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act } from 'preact/test-utils';
import { createRoot } from 'react-dom/client';
import { P, resetPrefs, setPref } from '../src/editor/prefs';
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
  const cards = () => [...el.querySelectorAll<HTMLElement>('[data-sonner-toast]:not([data-removed="true"])')];
  const visibleCards = () => [...el.querySelectorAll<HTMLElement>('[data-sonner-toast][data-visible="true"]:not([data-removed="true"])')];
  const titleOf = (c: HTMLElement) => c.querySelector('[data-title]')?.textContent ?? '';
  const descOf = (c: HTMLElement) => c.querySelector('[data-description]')?.textContent ?? '';
  const msgOf = (c: HTMLElement) => c.querySelector('[data-msg]')?.getAttribute('data-msg') ?? '';
  /** Flush Sonner's setTimeout(..., 0) + flushSync subscriber queue. */
  const flush = async () => { await act(async () => { vi.advanceTimersByTime(0); }); };

  beforeEach(async () => {
    vi.useFakeTimers();
    resetPrefs();
    localStorage.clear();
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
    el = document.createElement('div');
    document.body.append(el);
    root = createRoot(el);
    await act(async () => { root.render(createElement(Toaster)); });
  });
  afterEach(async () => {
    await act(async () => { toast.dismiss(); vi.advanceTimersByTime(300); });
    await act(async () => { root.unmount(); });
    el.remove();
    vi.useRealTimers();
  });

  it(`shows at most ${TOAST_LIMIT} visible toasts, newest first`, async () => {
    await act(async () => { for (const n of [1, 2, 3, 4, 5]) toast(`Toast ${n}`); });
    await flush();
    expect(visibleCards().map(titleOf)).toEqual(['Toast 5', 'Toast 4', 'Toast 3']);
    expect(toast.showing().map((t) => t.title)).toEqual(['Toast 1', 'Toast 2', 'Toast 3', 'Toast 4', 'Toast 5']);
  });

  it('updates a toast in place by id, and its new duration runs from then', async () => {
    let id: string | number = 0;
    await act(async () => { id = toast('Reformatting cites', { description: 'Cite 1 of 3', duration: Infinity, dismissible: false }); });
    await flush();
    const card = cards()[0];
    expect(card.querySelector('[data-close-button]')).toBe(null);
    await act(async () => { toast.update(id, { description: 'Cite 2 of 3' }); });
    await flush();
    expect(cards()).toEqual([card]); // the same DOM node, not a new one
    expect(descOf(card)).toBe('Cite 2 of 3');
    await act(async () => { toast.update(id, { title: '3 cites reformatted', description: undefined, status: 'success', duration: 1000, dismissible: true }); });
    await flush();
    expect(card.getAttribute('data-type')).toBe('success');
    expect(card.querySelector('[data-description]')).toBe(null);
    expect(card.querySelector('[data-close-button]')).not.toBe(null);
    await act(async () => { vi.advanceTimersByTime(1100); });
    expect(cards()).toEqual([]);
  });

  it('says the same words once: a repeat replaces the toast', async () => {
    await act(async () => {
      flashToast('Nothing to send. Put the caret in a card.');
      flashToast('Nothing to send. Put the caret in a card.');
    });
    await flush();
    expect(cards()).toHaveLength(1);
    expect(msgOf(cards()[0])).toBe('Nothing to send. Put the caret in a card.');
  });

  it('holds the countdown while the pointer is over the stack', async () => {
    await act(async () => { toast('Saved', { duration: 1000 }); });
    await flush();
    const list = el.querySelector<HTMLElement>('[data-sonner-toaster]')!;
    await act(async () => {
      vi.advanceTimersByTime(400);
      list.dispatchEvent(new MouseEvent('mouseenter'));
    });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(cards()).toHaveLength(1);
    await act(async () => {
      list.dispatchEvent(new MouseEvent('mouseleave'));
    });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(cards()).toHaveLength(1); // 600 ms were left
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(cards()).toHaveLength(0);
  });

  it('an action runs once and takes the toast with it', async () => {
    const run = vi.fn();
    let closed = 0;
    await act(async () => { flashToast('Sent “Alpha” to Speech', { label: 'Undo', run }, { onDismiss: () => closed++ }); });
    await flush();
    const btn = cards()[0].querySelector<HTMLButtonElement>('[data-button]')!;
    expect(cards()[0].getAttribute('data-type')).toBe('success');
    await act(async () => { btn.click(); btn.click(); });
    expect(run).toHaveBeenCalledTimes(1);
    expect(cards()).toHaveLength(0);
    expect(closed).toBe(1);
  });

  it('two sends with the same words keep their own Undo', async () => {
    const one = vi.fn(), two = vi.fn();
    await act(async () => {
      flashToast('Sent “Alpha” to Speech', { label: 'Undo', run: one });
      flashToast('Sent “Alpha” to Speech', { label: 'Undo', run: two });
    });
    await flush();
    expect(cards()).toHaveLength(2);
    // Sonner puts the newest toast first (index 0 = two, index 1 = one)
    await act(async () => { cards()[1].querySelector<HTMLButtonElement>('[data-button]')!.click(); });
    expect(one).toHaveBeenCalledTimes(1);
    expect(two).not.toHaveBeenCalled();
  });

  it("a result given the pressed toast's id shows, instead of fading out with it", async () => {
    await act(async () => {
      toast('Settings restored to defaults', {
        id: 'r',
        actions: [{ label: 'Undo', run: () => { toast.success('Settings put back', { id: 'r' }); } }],
      });
    });
    await flush();
    await act(async () => { cards()[0].querySelector<HTMLButtonElement>('[data-button]')!.click(); });
    await flush();
    expect(cards().map(titleOf)).toEqual(['Settings put back']);
    expect(cards()[0].getAttribute('data-type')).toBe('success');
    expect(cards()[0].querySelector('[data-button]')).toBe(null);
  });

  it('toast.update says the new words in data-msg', async () => {
    let id: string | number = 0;
    await act(async () => { id = flashToast('Sending to Pat…'); });
    await flush();
    await act(async () => { toast.update(id, { title: 'Sent to Pat' }); });
    await flush();
    expect(msgOf(cards()[0])).toBe('Sent to Pat');
  });

  it('maps error and warning statuses to Sonner data-type and announces in polite live region', async () => {
    await act(async () => { flashToast("Couldn't save: disk full"); });
    await flush();
    expect(cards()[0].getAttribute('data-type')).toBe('error');
    expect(el.querySelector('section[aria-live]')!.getAttribute('aria-live')).toBe('polite');
    await act(async () => { toast.warning('Careful'); });
    await flush();
    expect(cards()[0].getAttribute('data-type')).toBe('warning');
  });

  it('tracks Falcon theme preference live', async () => {
    await act(async () => { setPref(P.theme, 'dark'); toast('Dark check'); });
    await flush();
    expect(el.querySelector('[data-sonner-toaster]')!.getAttribute('data-sonner-theme')).toBe('dark');
    await act(async () => { setPref(P.theme, 'light'); });
    expect(el.querySelector('[data-sonner-toaster]')!.getAttribute('data-sonner-theme')).toBe('light');
  });

  it('defaults richColors to off and updates live from Settings preference', async () => {
    await act(async () => { toast.success('Saved'); });
    await flush();
    expect(cards()[0].getAttribute('data-rich-colors')).toBe('false');
    await act(async () => { setPref(P.richToasts, true); });
    expect(cards()[0].getAttribute('data-rich-colors')).toBe('true');
    await act(async () => { setPref(P.richToasts, false); });
    expect(cards()[0].getAttribute('data-rich-colors')).toBe('false');
  });

  it('prevents mousedown default on action and close buttons so editor focus stays put', async () => {
    await act(async () => { toast('Sent card', { actions: [{ label: 'Undo', run() {} }] }); });
    await flush();
    const actionBtn = cards()[0].querySelector<HTMLButtonElement>('[data-button]')!;
    const closeBtn = cards()[0].querySelector<HTMLButtonElement>('[data-close-button]')!;
    const ev1 = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    actionBtn.dispatchEvent(ev1);
    expect(ev1.defaultPrevented).toBe(true);
    const ev2 = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    closeBtn.dispatchEvent(ev2);
    expect(ev2.defaultPrevented).toBe(true);
  });

  it('supports toast.loading transitioning via toast.update', async () => {
    let id: string | number = 0;
    await act(async () => { id = toast.loading('Uploading…'); });
    await flush();
    expect(cards()[0].getAttribute('data-type')).toBe('loading');
    expect(cards()[0].querySelector('[data-close-button]')).toBe(null);
    await act(async () => { toast.update(id, { title: 'Uploaded', status: 'success', duration: 1000, dismissible: true }); });
    await flush();
    expect(cards()[0].getAttribute('data-type')).toBe('success');
    expect(titleOf(cards()[0])).toBe('Uploaded');
    await act(async () => { vi.advanceTimersByTime(1100); });
    expect(cards()).toEqual([]);
  });
});
