import { P, onPrefs, pref, type Pref } from '../editor/prefs';
import { safeSet } from './storage';
import './settings.css';

// ---------- display settings: CSS variables and root classes (settings.css); none of them change the file ----------

export const FONTS: [string, string, string][] = [
  ['calibri', 'Calibri', ''], ['arial', 'Arial', 'Arial, Helvetica, sans-serif'], ['verdana', 'Verdana', 'Verdana, Geneva, sans-serif'],
  ['georgia', 'Georgia', 'Georgia, serif'], ['times', 'Times', "'Times New Roman', Times, serif"],
  ['comic', 'Comic Sans', "'Comic Sans MS', 'Comic Sans', 'Chalkboard SE', sans-serif"],
];
/** Interface fonts: all app chrome outside the editor (menus, sidebars, tooltips, drawers, Settings, the bar). '' keeps the system font from styles.css. */
export const UI_FONTS: [string, string, string][] = [
  ['system', 'System', ''], ['geist', 'Geist', "'Geist Variable'"], ['inter', 'Inter', "'Inter Variable'"],
  ['switzer', 'Switzer', "'Switzer'"], ['figtree', 'Figtree', "'Figtree Variable'"], ['halden', 'Halden', "'Halden'"],
];
export const SIZE_PREFS: [string, string, Pref<number>][] = [
  ['normal', 'Body text', P.szNormal], ['pocket', 'Pocket', P.szPocket], ['hat', 'Hat', P.szHat], ['block', 'Block', P.szBlock],
  ['tag', 'Tag', P.szTag], ['cite', 'Cite', P.szCite], ['analytic', 'Analytic', P.szAnalytic], ['undertag', 'Undertag', P.szUndertag],
];
/** The doc font's ascent and descent (in em) and the screen's pixel ratio, which box-fit line spacing rounds to. */
function applyMetrics() {
  const root = document.documentElement;
  root.style.setProperty('--dpr', String(window.devicePixelRatio || 1));
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return;
  ctx.font = `bold 1000px ${getComputedStyle(root).getPropertyValue('--doc-font')}`;
  const m = ctx.measureText('x');
  root.style.setProperty('--asc', String(m.fontBoundingBoxAscent / 1000));
  root.style.setProperty('--dsc', String(m.fontBoundingBoxDescent / 1000));
}
function watchPixelRatio() {
  matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => { applyMetrics(); watchPixelRatio(); }, { once: true });
}
/** A saved 1.2 was the old default or CardMirror's 1.3 rounded down on import: it moves to 1.3, once. Picking 1.2 after that stays. */
function migrateLineHeight() {
  if (localStorage.getItem('falcon.lineHeightMoved')) return;
  if (localStorage.getItem(P.lineHeight.key) === '1.2') safeSet(P.lineHeight.key, '1.3');
  safeSet('falcon.lineHeightMoved', 'on');
}
/** Optional UI fonts loaded on demand so unused font faces stay out of the startup CSS. */
const UI_FONT_LOADERS: Record<string, () => Promise<unknown>> = {
  inter: () => import('./fonts/inter.css'),
  figtree: () => import('./fonts/figtree.css'),
  halden: () => import('./fonts/halden.css'),
  switzer: () => import('./fonts/switzer.css'),
};
const loadedUiFonts = new Set<string>();
export function ensureUiFont(id: string) {
  const load = UI_FONT_LOADERS[id];
  if (load && !loadedUiFonts.has(id)) { loadedUiFonts.add(id); void load(); }
}
export function preloadAllUiFonts() {
  for (const id of Object.keys(UI_FONT_LOADERS)) ensureUiFont(id);
}

function applyDisplay() {
  const root = document.documentElement;
  const v = (k: string, val: string) => (val ? root.style.setProperty(k, val) : root.style.removeProperty(k));
  v('--doc-font', FONTS.find(([id]) => id === pref(P.font))?.[2] ?? '');
  const uiId = pref(P.uiFont);
  ensureUiFont(uiId);
  const ui = UI_FONTS.find(([id]) => id === uiId)?.[2];
  v('--ui-font', ui ? `${ui}, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif` : '');
  v('--doc-lh', pref(P.lineHeight));
  for (const [id, , p] of SIZE_PREFS) v(`--sz-${id}`, `${pref(p)}pt`);
  v('--c-analytic', pref(P.colorAnalytic));
  v('--c-undertag', pref(P.colorUndertag));
  v('--text-w', { full: '', wide: '900px', narrow: '680px' }[pref(P.textWidth)]);
  v('--margin-x', { narrow: '12px', normal: '', wide: '72px' }[pref(P.margins)]);
  root.dataset.caret = pref(P.caret);
  root.dataset.sel = pref(P.selection);
  const cls: [string, boolean][] = [
    ['lh-box', pref(P.lineHeight) === '1.3'], ['cite-plain', !pref(P.citeBold)], ['emph-nobox', !pref(P.emphasisBox)], ['pocket-nobox', !pref(P.pocketBox)],
    ['hat-single', pref(P.hatLine) === 'single'], ['shade-dots', pref(P.shadingDots)], ['no-card-bar', !pref(P.cardBar)], ['reduce-motion', pref(P.reduceMotion)],
  ];
  for (const [c, on] of cls) root.classList.toggle(c, on);
  applyMetrics();
}
migrateLineHeight();
applyDisplay();
onPrefs(applyDisplay);
watchPixelRatio();
void document.fonts?.ready.then(applyMetrics);
