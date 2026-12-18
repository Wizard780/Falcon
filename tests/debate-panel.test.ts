import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshStorage, mountApp, unmountAll } from './app-harness';
import {
  DB_PANEL_DEFAULT_W,
  DB_PANEL_MAX_W,
  DB_PANEL_MIN_H,
  DB_PANEL_MIN_W,
  clampPanelHeight,
  clampPanelWidth,
  defaultFloatHeight,
  detachRectForDrag,
  dragPanelRect,
  loadDebatePanelState,
  resizePanelRect,
  resolvePanelRect,
  saveDebatePanelState,
  type PanelBounds,
  type PanelRect,
} from '../src/ui/debate-panel';

const BOUNDS: PanelBounds = { left: 56, top: 88, right: 1280, bottom: 872 };

const pointer = (type: string, clientX: number, clientY = 100) =>
  new (window.PointerEvent ?? MouseEvent)(type, {
    clientX,
    clientY,
    button: 0,
    bubbles: true,
    cancelable: true,
  });

const setViewport = (w: number, h: number) => {
  Object.defineProperty(window, 'innerWidth', { value: w, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: h, configurable: true, writable: true });
};

beforeEach(async () => {
  setViewport(1280, 900);
  await freshStorage();
});

afterEach(async () => {
  await unmountAll();
});

describe('debate-panel geometry helpers', () => {
  it('clamps width and height to min, max, and available workspace', () => {
    expect(clampPanelWidth(500, BOUNDS)).toBe(500);
    expect(clampPanelWidth(100, BOUNDS)).toBe(DB_PANEL_MIN_W);
    expect(clampPanelWidth(4000, BOUNDS)).toBe(DB_PANEL_MAX_W);
    expect(clampPanelWidth(NaN, BOUNDS)).toBe(DB_PANEL_DEFAULT_W);

    const tight: PanelBounds = { left: 56, top: 88, right: 356, bottom: 320 };
    expect(clampPanelWidth(420, tight)).toBe(300);
    expect(clampPanelHeight(500, tight)).toBe(232);
    expect(clampPanelHeight(100, BOUNDS)).toBe(DB_PANEL_MIN_H);
  });

  it('resolves docked and floating rects and clamps to smaller viewports without losing saved values', () => {
    const docked = resolvePanelRect(
      { mode: 'docked', width: 480, height: 0, x: 0, y: 0 },
      BOUNDS,
    );
    expect(docked).toEqual({ x: 800, y: 88, width: 480, height: 784 });

    const saved = { mode: 'floating' as const, width: 500, height: 600, x: 750, y: 200 };
    const narrow: PanelBounds = { left: 56, top: 88, right: 800, bottom: 600 };
    expect(resolvePanelRect(saved, narrow)).toEqual({ x: 300, y: 88, width: 500, height: 512 });
    // Restoring to a wide window returns to the original saved position and height.
    expect(resolvePanelRect(saved, BOUNDS)).toEqual({ x: 750, y: 200, width: 500, height: 600 });
  });

  it('detaches from dock with comfortable vertical travel or prior custom floating height', () => {
    const first = detachRectForDrag({ mode: 'docked', width: 420, height: 0, x: 0, y: 0 }, BOUNDS);
    expect(first).toEqual({ x: 860, y: 88, width: 420, height: defaultFloatHeight(BOUNDS) });
    expect(first.height).toBeLessThan(BOUNDS.bottom - BOUNDS.top);

    const custom = detachRectForDrag({ mode: 'docked', width: 460, height: 480, x: 0, y: 0 }, BOUNDS);
    expect(custom).toEqual({ x: 820, y: 88, width: 460, height: 480 });
  });

  it('clamps dragging cleanly inside all four workspace edges', () => {
    const start: PanelRect = { x: 600, y: 200, width: 420, height: 450 };
    expect(dragPanelRect(start, -100, 50, BOUNDS)).toEqual({ x: 500, y: 250, width: 420, height: 450 });
    expect(dragPanelRect(start, -2000, -2000, BOUNDS)).toEqual({ x: 56, y: 88, width: 420, height: 450 });
    expect(dragPanelRect(start, 2000, 2000, BOUNDS)).toEqual({ x: 860, y: 422, width: 420, height: 450 });
  });

  it('resizes from all 8 handles while anchoring the opposite edges at min/max bounds', () => {
    const start: PanelRect = { x: 400, y: 200, width: 420, height: 400 };

    // West: right edge (820) stays anchored even when shrinking past DB_PANEL_MIN_W
    const wShrink = resizePanelRect(start, 'w', 500, 0, BOUNDS);
    expect(wShrink).toEqual({ x: 820 - DB_PANEL_MIN_W, y: 200, width: DB_PANEL_MIN_W, height: 400 });
    const wGrow = resizePanelRect(start, 'w', -1000, 0, BOUNDS);
    expect(wGrow).toEqual({ x: 56, y: 200, width: 820 - 56, height: 400 });

    // East: left edge (400) stays anchored
    expect(resizePanelRect(start, 'e', 120, 0, BOUNDS)).toEqual({ x: 400, y: 200, width: 540, height: 400 });
    expect(resizePanelRect(start, 'e', 2000, 0, BOUNDS)).toEqual({ x: 400, y: 200, width: 880, height: 400 });

    // North: bottom edge (600) stays anchored even when shrinking past DB_PANEL_MIN_H
    expect(resizePanelRect(start, 'n', 0, 500, BOUNDS)).toEqual({
      x: 400,
      y: 600 - DB_PANEL_MIN_H,
      width: 420,
      height: DB_PANEL_MIN_H,
    });
    expect(resizePanelRect(start, 'n', 0, -500, BOUNDS)).toEqual({ x: 400, y: 88, width: 420, height: 512 });

    // South: top edge (200) stays anchored
    expect(resizePanelRect(start, 's', 0, 150, BOUNDS)).toEqual({ x: 400, y: 200, width: 420, height: 550 });
    expect(resizePanelRect(start, 's', 0, 1000, BOUNDS)).toEqual({ x: 400, y: 200, width: 420, height: 672 });

    // Corners: both axes update cleanly
    expect(resizePanelRect(start, 'nw', -80, -50, BOUNDS)).toEqual({ x: 320, y: 150, width: 500, height: 450 });
    expect(resizePanelRect(start, 'ne', 60, -40, BOUNDS)).toEqual({ x: 400, y: 160, width: 480, height: 440 });
    expect(resizePanelRect(start, 'sw', -50, 80, BOUNDS)).toEqual({ x: 350, y: 200, width: 470, height: 480 });
    expect(resizePanelRect(start, 'se', 80, 90, BOUNDS)).toEqual({ x: 400, y: 200, width: 500, height: 490 });
  });

  it('persists layout cleanly and recovers from corrupt storage', () => {
    saveDebatePanelState({ mode: 'floating', width: 512, height: 480, x: 240, y: 140 });
    expect(loadDebatePanelState()).toEqual({ mode: 'floating', width: 512, height: 480, x: 240, y: 140 });

    localStorage.setItem('falcon.debate.panelLayout', '{bad json');
    expect(loadDebatePanelState()).toEqual({ mode: 'docked', width: DB_PANEL_DEFAULT_W, height: 0, x: 0, y: 0 });

    localStorage.setItem('falcon.debate.panelLayout', JSON.stringify({ mode: 'weird', width: -10, height: 'x', x: null }));
    expect(loadDebatePanelState()).toEqual({ mode: 'docked', width: DB_PANEL_DEFAULT_W, height: 0, x: 0, y: 0 });
  });
});

describe('DebateDrawer drag and resize UI', () => {
  const openDrawer = async (app: Awaited<ReturnType<typeof mountApp>>) => {
    const btn = app.el.querySelector<HTMLButtonElement>('button[aria-label="Tabroom & Caselist"]');
    expect(btn).not.toBeNull();
    await app.click(btn);
    const drawer = app.el.querySelector<HTMLElement>('.db-drawer')!;
    expect(drawer.hasAttribute('data-open')).toBe(true);
    return drawer;
  };

  it('resizes docked width via the west handle, keyboard arrows, and double-click reset, and persists across restart', async () => {
    const app = await mountApp();
    const drawer = await openDrawer(app);
    expect(drawer.hasAttribute('data-floating')).toBe(false);
    expect(drawer.style.width).toBe(`${DB_PANEL_DEFAULT_W}px`);

    const west = drawer.querySelector<HTMLElement>('.db-resize-w')!;
    expect(west.getAttribute('role')).toBe('separator');

    // Drag west handle left by 100px -> width grows from 420 to 520 while staying docked
    await app.act(() => {
      west.dispatchEvent(pointer('pointerdown', 860, 200));
      expect(drawer.hasAttribute('data-interacting')).toBe(true);
      expect(document.documentElement.dataset.dbResize).toBe('w');
      window.dispatchEvent(pointer('pointermove', 760, 200));
      expect(drawer.style.width).toBe('520px');
      window.dispatchEvent(pointer('pointerup', 760, 200));
    });

    expect(drawer.hasAttribute('data-interacting')).toBe(false);
    expect(document.documentElement.dataset.dbResize).toBeUndefined();
    expect(drawer.hasAttribute('data-floating')).toBe(false);
    expect(drawer.style.width).toBe('520px');

    // Keyboard resize: ArrowLeft widens by 16px, ArrowRight narrows by 16px
    await app.act(() => {
      west.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(drawer.style.width).toBe('536px');
    await app.act(() => {
      west.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(drawer.style.width).toBe('520px');

    // Persists across remount
    await app.unmount();
    const again = await mountApp();
    const drawer2 = await openDrawer(again);
    expect(drawer2.style.width).toBe('520px');
    expect(drawer2.hasAttribute('data-floating')).toBe(false);

    // Double-click west handle resets to default width
    const west2 = drawer2.querySelector<HTMLElement>('.db-resize-w')!;
    await again.act(() => {
      west2.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(drawer2.style.width).toBe(`${DB_PANEL_DEFAULT_W}px`);
  });

  it('drags via header bar to detach & float, respects drag threshold, exposes all 8 handles, and persists', async () => {
    const app = await mountApp();
    const drawer = await openDrawer(app);
    const head = drawer.querySelector<HTMLElement>('.db-head-top')!;

    // Micro movement below threshold does NOT detach
    await app.act(() => {
      head.dispatchEvent(pointer('pointerdown', 950, 100));
      window.dispatchEvent(pointer('pointermove', 948, 101));
      window.dispatchEvent(pointer('pointerup', 948, 101));
    });
    expect(drawer.hasAttribute('data-floating')).toBe(false);

    // Real drag detaches into floating mode and translates 1:1 without transitions
    await app.act(() => {
      head.dispatchEvent(pointer('pointerdown', 950, 100));
      window.dispatchEvent(pointer('pointermove', 750, 160));
      expect(drawer.hasAttribute('data-interacting')).toBe(true);
      expect(drawer.hasAttribute('data-floating')).toBe(true);
      expect(document.documentElement.dataset.dbDrag).toBe('');
      expect(drawer.style.transform).toBe('translate3d(-200px, 60px, 0)');
      window.dispatchEvent(pointer('pointerup', 750, 160));
    });

    expect(drawer.hasAttribute('data-interacting')).toBe(false);
    expect(document.documentElement.dataset.dbDrag).toBeUndefined();
    expect(drawer.style.transform).toBe('');
    expect(drawer.hasAttribute('data-floating')).toBe(true);
    expect(drawer.style.left).toBe('660px'); // 860 - 200
    expect(drawer.style.top).toBe('148px'); // 88 + 60
    expect(drawer.querySelectorAll('.db-resize')).toHaveLength(8);
    expect(drawer.querySelector('button[aria-label="Dock Tabroom panel to right"]')).not.toBeNull();

    // Closing and reopening preserves floating position and size
    const closeBtn = drawer.querySelector<HTMLButtonElement>('button[aria-label="Close Tabroom drawer"]')!;
    await app.click(closeBtn);
    expect(drawer.hasAttribute('data-open')).toBe(false);

    const reopened = await openDrawer(app);
    expect(reopened.hasAttribute('data-floating')).toBe(true);
    expect(reopened.style.left).toBe('660px');
    expect(reopened.style.top).toBe('148px');
  });

  it('does not hijack header button clicks and lets users re-dock via button or header double-click', async () => {
    saveDebatePanelState({ mode: 'floating', width: 460, height: 500, x: 300, y: 150 });
    const app = await mountApp();
    const drawer = await openDrawer(app);
    expect(drawer.hasAttribute('data-floating')).toBe(true);

    // Pointerdown on Close button does not start drag and closes cleanly
    const closeBtn = drawer.querySelector<HTMLButtonElement>('button[aria-label="Close Tabroom drawer"]')!;
    await app.act(() => {
      closeBtn.dispatchEvent(pointer('pointerdown', 740, 165));
      expect(document.documentElement.dataset.dbDrag).toBeUndefined();
      closeBtn.click();
    });
    expect(drawer.hasAttribute('data-open')).toBe(false);

    // Reopen and click Dock button -> docks to right keeping 460px width
    await openDrawer(app);
    const dockBtn = drawer.querySelector<HTMLButtonElement>('button[aria-label="Dock Tabroom panel to right"]')!;
    await app.click(dockBtn);
    expect(drawer.hasAttribute('data-floating')).toBe(false);
    expect(drawer.style.width).toBe('460px');
    expect(drawer.style.left).toBe('');

    // Drag off dock again, then double-click header to re-dock
    const head = drawer.querySelector<HTMLElement>('.db-head-top')!;
    await app.act(() => {
      head.dispatchEvent(pointer('pointerdown', 900, 105));
      window.dispatchEvent(pointer('pointermove', 700, 140));
      window.dispatchEvent(pointer('pointerup', 700, 140));
    });
    expect(drawer.hasAttribute('data-floating')).toBe(true);

    await app.act(() => {
      head.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(drawer.hasAttribute('data-floating')).toBe(false);
    expect(drawer.style.width).toBe('460px');
  });

  it('resizes corners/edges when floating and cancels active drag/resize on Escape without closing the drawer', async () => {
    saveDebatePanelState({ mode: 'floating', width: 420, height: 420, x: 400, y: 180 });
    const app = await mountApp();
    const drawer = await openDrawer(app);

    // Resize SE corner by (+80, +60)
    const se = drawer.querySelector<HTMLElement>('.db-resize-se')!;
    await app.act(() => {
      se.dispatchEvent(pointer('pointerdown', 820, 600));
      window.dispatchEvent(pointer('pointermove', 900, 660));
      window.dispatchEvent(pointer('pointerup', 900, 660));
    });
    expect(drawer.style.width).toBe('500px');
    expect(drawer.style.height).toBe('480px');
    expect(drawer.style.left).toBe('400px');
    expect(drawer.style.top).toBe('180px');

    // Start dragging header, then press Escape -> cancels move without closing drawer
    const head = drawer.querySelector<HTMLElement>('.db-head-top')!;
    await app.act(() => {
      head.dispatchEvent(pointer('pointerdown', 500, 195));
      window.dispatchEvent(pointer('pointermove', 300, 260));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(drawer.hasAttribute('data-open')).toBe(true);
    expect(drawer.hasAttribute('data-interacting')).toBe(false);
    expect(drawer.style.left).toBe('400px');
    expect(drawer.style.top).toBe('180px');
  });

  it('clamps floating panel inside viewport when the window shrinks and restores when it grows back', async () => {
    saveDebatePanelState({ mode: 'floating', width: 500, height: 560, x: 740, y: 260 });
    const app = await mountApp();
    const drawer = await openDrawer(app);
    expect(drawer.style.left).toBe('740px');
    expect(drawer.style.top).toBe('260px');
    expect(drawer.style.height).toBe('560px');

    // Shrink window to 820x520 (workspace: left 56..820, top 88..492 -> availH 404)
    await app.act(() => {
      setViewport(820, 520);
      window.dispatchEvent(new Event('resize'));
    });
    expect(drawer.style.left).toBe('320px'); // 820 - 500
    expect(drawer.style.top).toBe('88px');
    expect(drawer.style.height).toBe('404px');

    // Grow window back to 1280x900 -> saved floating position and height return
    await app.act(() => {
      setViewport(1280, 900);
      window.dispatchEvent(new Event('resize'));
    });
    expect(drawer.style.left).toBe('740px');
    expect(drawer.style.top).toBe('260px');
    expect(drawer.style.height).toBe('560px');
  });

  it('detaches smoothly when resizing top/bottom edge of a docked panel and scoots out of a widened rail', async () => {
    const app = await mountApp();
    const drawer = await openDrawer(app);
    expect(drawer.hasAttribute('data-floating')).toBe(false);

    // Drag south handle up by 160px while docked -> detaches at top-right with shorter height
    const south = drawer.querySelector<HTMLElement>('.db-resize-s')!;
    await app.act(() => {
      south.dispatchEvent(pointer('pointerdown', 1000, 872));
      window.dispatchEvent(pointer('pointermove', 1000, 712));
      window.dispatchEvent(pointer('pointerup', 1000, 712));
    });
    expect(drawer.hasAttribute('data-floating')).toBe(true);
    expect(drawer.style.left).toBe('860px');
    expect(drawer.style.top).toBe('88px');
    expect(drawer.style.height).toBe('624px'); // 784 - 160

    // Drag panel flush against the default 56px rail
    const head = drawer.querySelector<HTMLElement>('.db-head-top')!;
    await app.act(() => {
      head.dispatchEvent(pointer('pointerdown', 960, 105));
      window.dispatchEvent(pointer('pointermove', 100, 105));
      window.dispatchEvent(pointer('pointerup', 100, 105));
    });
    expect(drawer.style.left).toBe('56px');

    // Widening the rail to 220px clamps the floating panel cleanly to the right of the rail
    await app.act(() => {
      document.documentElement.style.setProperty('--rail-w', '220px');
    });
    expect(drawer.style.left).toBe('220px');
  });
});
