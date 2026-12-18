import fs from 'node:fs';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'preact/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParadigmStrip, type ParadigmStripProps } from '../src/ui/ParadigmStrip';
import type { JudgeParadigm, TabroomRound } from '../src/debate/types';
import { tick } from './app-harness';

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => { root!.unmount(); });
    root = null;
  }
  host?.remove();
  host = null;
  document.documentElement.classList.remove('reduce-motion');
  vi.restoreAllMocks();
});

const baseRound: TabroomRound = {
  id: 'rd-4',
  tournament: 'TOC',
  round: '4',
  side: 'Aff',
  opponent: 'Horace Mann ErCh',
  judge: 'Anthony Trufanov',
  room: 'Rm 204',
  current: true,
};

const baseParadigm: JudgeParadigm = {
  judgeId: '1234',
  name: 'Anthony Trufanov',
  url: 'https://www.tabroom.com/index/paradigm.mhtml?judge_person_id=1234',
  text: 'Tech > truth. Add me to the email chain: ant981228@gmail.com.',
  blurb: 'Tech > truth. Prefers clear signposting and comparative weighing.',
  emails: ['ant981228@gmail.com'],
  tags: [
    { label: 'Tech/Flow', tone: 'good' },
    { label: 'Email Chain', tone: 'neutral' },
  ],
};

async function renderStrip(overrides: Partial<ParadigmStripProps> = {}) {
  const props: ParadigmStripProps = {
    round: baseRound,
    paradigm: baseParadigm,
    loading: false,
    error: null,
    onSelectJudge: vi.fn(),
    onRefreshParadigm: vi.fn(),
    onOpenDrawer: vi.fn(),
    onScoutOpponent: vi.fn(),
    onNewSpeechDoc: vi.fn(),
    onRenameSpeechDoc: vi.fn(),
    onHide: vi.fn(),
    flash: vi.fn(),
    ...overrides,
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(ParadigmStrip, props));
    await tick(0);
  });
  return { el: host, props };
}

describe('ParadigmStrip (Active Round bar)', () => {
  it('deduplicates redundant Email Chain tag inline when an email button is shown, and caps inline tags with +N', async () => {
    const { el } = await renderStrip({
      paradigm: {
        ...baseParadigm,
        tags: [
          { label: 'Tech/Flow', tone: 'good' },
          { label: 'Speed OK', tone: 'good' },
          { label: 'No K', tone: 'warn' },
          { label: 'Email Chain', tone: 'neutral' },
        ],
      },
    });

    const inlinePills = [...el.querySelectorAll('.jp-pills .jp-pill')].map((n) => n.textContent);
    expect(inlinePills).toEqual(['Tech/Flow', 'Speed OK', '+1']);
    expect(el.querySelector('.jp-strip-email')?.textContent).toContain('ant981228@gmail.com');

    // Clicking +1 expands the full paradigm popover with all tags intact
    const moreBtn = el.querySelector<HTMLButtonElement>('.jp-pill-more');
    expect(moreBtn).not.toBeNull();
    await act(async () => {
      moreBtn!.click();
      await tick(0);
    });
    const popTags = [...el.querySelectorAll('.jp-pop-tags .jp-pill')].map((n) => n.textContent);
    expect(popTags).toEqual(['Tech/Flow', 'Speed OK', 'No K', 'Email Chain']);
  });

  it('keeps Email Chain tag inline when no judge email was parsed', async () => {
    const { el } = await renderStrip({
      paradigm: { ...baseParadigm, emails: [] },
    });
    const inlinePills = [...el.querySelectorAll('.jp-pills .jp-pill')].map((n) => n.textContent);
    expect(inlinePills).toEqual(['Tech/Flow', 'Email Chain']);
    expect(el.querySelector('.jp-strip-email')).toBeNull();
  });

  it('opens and mutually switches between Judge Paradigm and Name Speech popovers, and closes cleanly with Esc', async () => {
    document.documentElement.classList.add('reduce-motion');
    const { el } = await renderStrip();

    const judgeBtn = el.querySelector<HTMLButtonElement>('.jp-judge')!;
    const speechBtn = el.querySelector<HTMLButtonElement>('.jp-btn-speech')!;
    expect(judgeBtn.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('.jp-pop')).toBeNull();

    await act(async () => { judgeBtn.click(); await tick(0); });
    expect(judgeBtn.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('.jp-pop')).not.toBeNull();

    // Switching to Name Speech closes Judge Paradigm
    await act(async () => { speechBtn.click(); await tick(0); });
    expect(judgeBtn.getAttribute('aria-expanded')).toBe('false');
    expect(speechBtn.getAttribute('aria-expanded')).toBe('true');
    expect(el.querySelector('.jp-pop')).toBeNull();
    expect(el.querySelector('.jp-speech-pop')).not.toBeNull();

    // Escape closes cleanly without leaving an overlay behind
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await tick(0);
    });
    expect(el.querySelector('.jp-speech-pop')).toBeNull();
  });

  it('copies judge email with visual copied feedback and invokes action callbacks', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const { el, props } = await renderStrip();
    const emailBtn = el.querySelector<HTMLButtonElement>('.jp-strip-email')!;
    await act(async () => { emailBtn.click(); await tick(0); });
    expect(writeText).toHaveBeenCalledWith('ant981228@gmail.com');
    expect(emailBtn.dataset.copied).toBe('true');
    expect(props.flash).toHaveBeenCalledWith('Copied ant981228@gmail.com');

    await act(async () => { el.querySelector<HTMLButtonElement>('.jp-btn-scout')!.click(); await tick(0); });
    expect(props.onScoutOpponent).toHaveBeenCalledWith('Horace Mann ErCh');

    await act(async () => { el.querySelector<HTMLButtonElement>('.jp-btn-disclose')!.click(); await tick(0); });
    expect(props.onOpenDrawer).toHaveBeenCalledWith('disclose');

    await act(async () => { el.querySelector<HTMLButtonElement>('.jp-close')!.click(); await tick(0); });
    expect(props.onHide).toHaveBeenCalled();
  });

  it('follows emil-design-eng and responsive layout CSS invariants in debate.css', () => {
    const css = fs.readFileSync('src/ui/debate.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const jpSection = css.slice(css.indexOf('.jp-wrap'), css.indexOf('.db-drawer'));

    expect(jpSection).not.toMatch(/transition\s*:\s*all\b/);
    expect(jpSection).not.toMatch(/scale\(\s*0\s*\)/);
    expect(jpSection).toContain('transform-origin: var(--jp-origin');
    expect(jpSection).toContain('scale(0.97)');
    expect(jpSection).toContain('@media (hover: hover) and (pointer: fine)');
    expect(jpSection).toContain('@container jp-strip');
  });
});
