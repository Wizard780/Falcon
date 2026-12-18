import { readJson, safeSet } from './storage';

/** Tabroom & Caselist panel geometry, bounds clamping, and persistence. */
export const DB_PANEL_DEFAULT_W = 420;
export const DB_PANEL_MIN_W = 340;
export const DB_PANEL_MAX_W = 960;
export const DB_PANEL_MIN_H = 300;
export const DB_PANEL_DRAG_THRESHOLD = 4;

const DEFAULT_STRIP_W = 56;
const DEFAULT_BAR_H = 88;
const DEFAULT_STATUS_H = 28;
const KEY = 'falcon.debate.panelLayout';

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';

export interface PanelBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PanelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DebatePanelState {
  mode: 'docked' | 'floating';
  /** Preferred panel width (used in both docked and floating modes). */
  width: number;
  /** Preferred floating height (0 until detached/resized vertically). */
  height: number;
  /** Preferred floating left coordinate. */
  x: number;
  /** Preferred floating top coordinate. */
  y: number;
}

export const DEFAULT_DEBATE_PANEL_STATE: DebatePanelState = {
  mode: 'docked',
  width: DB_PANEL_DEFAULT_W,
  height: 0,
  x: 0,
  y: 0,
};

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

function parseCssPx(doc: Document, prop: string, fallback: number): number {
  const inline = parseFloat(doc.documentElement.style.getPropertyValue(prop));
  if (Number.isFinite(inline) && inline > 0) return inline;
  try {
    const computed = parseFloat(getComputedStyle(doc.documentElement).getPropertyValue(prop));
    if (Number.isFinite(computed) && computed > 0) return computed;
  } catch { /* ignore in minimal test envs */ }
  return fallback;
}

/**
 * Workspace bounds the panel stays inside: right of the left rail, below the top toolbar,
 * above the bottom status bar, and inside the right viewport edge.
 */
export function readPanelBounds(win: Window = window, doc: Document = document): PanelBounds {
  const vw = Math.max(0, Math.round(win.innerWidth || 0));
  const vh = Math.max(0, Math.round(win.innerHeight || 0));

  const stripRect = doc.querySelector('.fstrip')?.getBoundingClientRect();
  let left: number;
  if (stripRect && stripRect.width > 0) {
    left = Math.round(stripRect.right);
  } else {
    const railW = parseCssPx(doc, '--rail-w', DEFAULT_STRIP_W);
    left = Math.round(Math.min(railW, Math.max(140, vw * 0.3)));
  }
  if (vw > 0) left = Math.min(left, Math.max(0, vw - 120));

  const barRect = doc.querySelector('.toolbar')?.getBoundingClientRect();
  const top = barRect && barRect.height > 0
    ? Math.round(barRect.bottom)
    : Math.round(parseCssPx(doc, '--bar-h', DEFAULT_BAR_H));

  const statusRect = doc.querySelector('.status')?.getBoundingClientRect();
  const statusH = statusRect && statusRect.height > 0
    ? Math.round(statusRect.height)
    : Math.round(parseCssPx(doc, '--status-h', DEFAULT_STATUS_H));

  const bottom = Math.max(0, vh - statusH);
  const clampedTop = Math.min(top, bottom);
  const right = Math.max(left, vw);

  return { left, top: clampedTop, right, bottom: Math.max(clampedTop, bottom) };
}

/** Comfortable initial height when detaching from full-height dock so vertical dragging works immediately. */
export function defaultFloatHeight(bounds: PanelBounds): number {
  const availH = Math.max(0, bounds.bottom - bounds.top);
  if (availH <= DB_PANEL_MIN_H) return Math.round(availH);
  return Math.round(clamp(Math.round(availH * 0.82), DB_PANEL_MIN_H, availH));
}

export function clampPanelWidth(width: number, bounds: PanelBounds): number {
  const availW = Math.max(0, bounds.right - bounds.left);
  const maxW = Math.min(DB_PANEL_MAX_W, availW);
  const minW = Math.min(DB_PANEL_MIN_W, maxW);
  const raw = Number.isFinite(width) && width > 0 ? width : DB_PANEL_DEFAULT_W;
  return Math.round(clamp(raw, minW, maxW));
}

export function clampPanelHeight(height: number, bounds: PanelBounds): number {
  const availH = Math.max(0, bounds.bottom - bounds.top);
  const minH = Math.min(DB_PANEL_MIN_H, availH);
  const raw = Number.isFinite(height) && height > 0 ? height : defaultFloatHeight(bounds);
  return Math.round(clamp(raw, minH, availH));
}

/** Effective on-screen rectangle for `state`, clamped to `bounds` without mutating the saved preference. */
export function resolvePanelRect(state: DebatePanelState, bounds: PanelBounds): PanelRect {
  const width = clampPanelWidth(state.width, bounds);
  if (state.mode === 'docked') {
    const height = Math.max(0, Math.round(bounds.bottom - bounds.top));
    return {
      x: Math.round(bounds.right - width),
      y: Math.round(bounds.top),
      width,
      height,
    };
  }
  const height = clampPanelHeight(state.height, bounds);
  const maxX = Math.max(bounds.left, bounds.right - width);
  const maxY = Math.max(bounds.top, bounds.bottom - height);
  const x = Math.round(clamp(Number.isFinite(state.x) ? state.x : maxX, bounds.left, maxX));
  const y = Math.round(clamp(Number.isFinite(state.y) ? state.y : bounds.top, bounds.top, maxY));
  return { x, y, width, height };
}

/** Starting rectangle when a docked panel detaches into floating mode via header drag. */
export function detachRectForDrag(state: DebatePanelState, bounds: PanelBounds): PanelRect {
  const width = clampPanelWidth(state.width, bounds);
  const availH = Math.max(0, bounds.bottom - bounds.top);
  const height = state.height > 0 && state.height <= availH - 24
    ? clampPanelHeight(state.height, bounds)
    : defaultFloatHeight(bounds);
  return {
    x: Math.round(bounds.right - width),
    y: Math.round(bounds.top),
    width,
    height,
  };
}

/** Reposition `start` by `(dx, dy)`, cleanly clamped inside `bounds`. */
export function dragPanelRect(start: PanelRect, dx: number, dy: number, bounds: PanelBounds): PanelRect {
  const width = clampPanelWidth(start.width, bounds);
  const height = clampPanelHeight(start.height, bounds);
  const maxX = Math.max(bounds.left, bounds.right - width);
  const maxY = Math.max(bounds.top, bounds.bottom - height);
  return {
    x: Math.round(clamp(start.x + dx, bounds.left, maxX)),
    y: Math.round(clamp(start.y + dy, bounds.top, maxY)),
    width,
    height,
  };
}

/** Resize `start` from any of the 8 edges/corners while keeping the opposite edge anchored. */
export function resizePanelRect(
  start: PanelRect,
  edge: ResizeEdge,
  dx: number,
  dy: number,
  bounds: PanelBounds,
): PanelRect {
  let { x, y, width, height } = start;

  if (edge.includes('w')) {
    const rightEdge = start.x + start.width;
    const maxW = Math.min(DB_PANEL_MAX_W, Math.max(0, rightEdge - bounds.left));
    const minW = Math.min(DB_PANEL_MIN_W, maxW);
    width = Math.round(clamp(start.width - dx, minW, maxW));
    x = Math.round(rightEdge - width);
  } else if (edge.includes('e')) {
    const maxW = Math.min(DB_PANEL_MAX_W, Math.max(0, bounds.right - start.x));
    const minW = Math.min(DB_PANEL_MIN_W, maxW);
    width = Math.round(clamp(start.width + dx, minW, maxW));
  }

  if (edge.includes('n')) {
    const bottomEdge = start.y + start.height;
    const maxH = Math.max(0, bottomEdge - bounds.top);
    const minH = Math.min(DB_PANEL_MIN_H, maxH);
    height = Math.round(clamp(start.height - dy, minH, maxH));
    y = Math.round(bottomEdge - height);
  } else if (edge.includes('s')) {
    const maxH = Math.max(0, bounds.bottom - start.y);
    const minH = Math.min(DB_PANEL_MIN_H, maxH);
    height = Math.round(clamp(start.height + dy, minH, maxH));
  }

  return { x, y, width, height };
}

export function loadDebatePanelState(): DebatePanelState {
  const raw = readJson<Partial<DebatePanelState> | null>(KEY, null);
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_DEBATE_PANEL_STATE };
  const mode = raw.mode === 'floating' ? 'floating' : 'docked';
  const width = typeof raw.width === 'number' && Number.isFinite(raw.width) && raw.width > 0
    ? Math.round(raw.width)
    : DB_PANEL_DEFAULT_W;
  const height = typeof raw.height === 'number' && Number.isFinite(raw.height) && raw.height > 0
    ? Math.round(raw.height)
    : 0;
  const x = typeof raw.x === 'number' && Number.isFinite(raw.x) ? Math.round(raw.x) : 0;
  const y = typeof raw.y === 'number' && Number.isFinite(raw.y) ? Math.round(raw.y) : 0;
  return { mode, width, height, x, y };
}

export function saveDebatePanelState(state: DebatePanelState): void {
  safeSet(KEY, JSON.stringify({
    mode: state.mode,
    width: Math.round(state.width),
    height: Math.round(state.height),
    x: Math.round(state.x),
    y: Math.round(state.y),
  }));
}
