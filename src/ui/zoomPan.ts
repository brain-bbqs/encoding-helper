// Zoom & pan for every place the app shows video frames: the Side-by-Side player, whose two panes one
// gesture drives at once, and the sample preview on the Reencode tab, a view of one pane.

import { button, h } from "@brain-bbqs/ui";
import { iconButton } from "../lib/dom";
import type { ZoomPanState } from "../lib/types";

// Shared drag state: a single pair of window-level listeners serves every view and every comparison
// run rather than accumulating one pair per re-render.
interface ZoomDrag {
  lastX: number;
  lastY: number;
  zoom: ZoomPanState;
  apply: () => void;
}
let activeZoomDrag: ZoomDrag | null = null;

/** Moves the drag in progress, if there is one, to where the pointer now is. */
function dragTo(clientX: number, clientY: number): void {
  const d = activeZoomDrag;
  if (!d) return;
  d.zoom.tx += clientX - d.lastX;
  d.zoom.ty += clientY - d.lastY;
  d.lastX = clientX;
  d.lastY = clientY;
  d.apply();
}
window.addEventListener("mousemove", (e) => dragTo(e.clientX, e.clientY));
window.addEventListener("mouseup", () => {
  activeZoomDrag = null;
});
window.addEventListener(
  "touchmove",
  (e) => {
    if (e.touches.length !== 1) return;
    dragTo(e.touches[0].clientX, e.touches[0].clientY);
  },
  { passive: true },
);
window.addEventListener("touchend", () => {
  activeZoomDrag = null;
});

// Pixel grid appears once a source pixel renders at least this many CSS px wide.
const PIXEL_GRID_THRESHOLD = 8;

export const ZOOM_MIN = 0.2;
export const ZOOM_MAX = 50;
/** One button press covers several wheel notches, so clicking through the range stays quick. */
export const ZOOM_BUTTON_STEP = 1.5;
/** Per wheel notch; small enough that a fast scroll still lands near where the user aimed. */
const ZOOM_WHEEL_STEP = 1.15;
/** How many pixels of wheel make that whole step. A mouse reports its notch as a hundred or so, while
 * a trackpad pinch is a stream of events a few pixels each, which a whole step apiece would run to the
 * end of the range before the fingers had moved. */
const WHEEL_STEP_PIXELS = 14;

/** What one wheel event multiplies the scale by. */
function wheelFactor(e: WheelEvent): number {
  const steps = e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? Math.min(1, Math.abs(e.deltaY) / WHEEL_STEP_PIXELS) : 1;
  return e.deltaY < 0 ? ZOOM_WHEEL_STEP ** steps : ZOOM_WHEEL_STEP ** -steps;
}

export function attachSyncedZoomPan(
  stageEl: HTMLDivElement,
  canvases: HTMLCanvasElement[],
  grids: HTMLDivElement[],
  onChange?: (scale: number) => void,
) {
  const zoom: ZoomPanState = { scale: 1, tx: 0, ty: 0 };

  // The pane is the untransformed reference box: only the canvas inside it carries the transform,
  // so every anchor and grid measurement below is taken against the pane, never the canvas.
  const paneOf = (canvas: HTMLCanvasElement): HTMLElement | null => canvas.parentElement;

  // The grid overlay is deliberately NOT css-transformed like the canvas: background-size/position
  // are computed fresh in raw CSS px on every change instead, so its hairlines stay a crisp 1
  // screen-px wide at any zoom level rather than fattening along with the content.
  const updateGrids = (): void => {
    canvases.forEach((canvas, i) => {
      const grid = grids[i];
      const paneRect = paneOf(canvas)?.getBoundingClientRect();
      if (!paneRect) return;
      const pxW = (paneRect.width / canvas.width) * zoom.scale;
      const pxH = (paneRect.height / canvas.height) * zoom.scale;
      const visible = pxW >= PIXEL_GRID_THRESHOLD && pxH >= PIXEL_GRID_THRESHOLD;
      grid.classList.toggle("visible", visible);
      if (visible) {
        grid.style.backgroundSize = `${pxW}px ${pxH}px`;
        grid.style.backgroundPosition = `${zoom.tx}px ${zoom.ty}px`;
      }
    });
  };

  const apply = (): void => {
    const t = `translate(${zoom.tx}px, ${zoom.ty}px) scale(${zoom.scale})`;
    canvases.forEach((c) => {
      c.style.transform = t;
    });
    // Zoomed in, a finger dragged over the view pans it instead of scrolling the page (see touchstart).
    stageEl.style.touchAction = zoom.scale > 1 ? "pinch-zoom" : "";
    updateGrids();
    onChange?.(zoom.scale);
  };

  const setScale = (newScale: number, anchorX: number, anchorY: number): void => {
    const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, newScale));
    zoom.tx = anchorX - (anchorX - zoom.tx) * (clamped / zoom.scale);
    zoom.ty = anchorY - (anchorY - zoom.ty) * (clamped / zoom.scale);
    zoom.scale = clamped;
    apply();
  };

  // Where the pointer sits within the pane, in the same untransformed pane px that `tx`/`ty` use.
  // The panes are kept in sync, so whichever one the pointer is over is an equally good reference;
  // a pointer in the gap between them falls back to the first.
  const anchorAt = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const rects = canvases.map((c) => paneOf(c)?.getBoundingClientRect() ?? null);
    const hit =
      rects.find((r) => r && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) ??
      rects[0];
    if (!hit) return null;
    return { x: clientX - hit.left, y: clientY - hit.top };
  };

  stageEl.addEventListener(
    "wheel",
    (e) => {
      // A plain wheel is the page's: a view that took it would stop whoever is scrolling past and zoom
      // instead. Browsers report a trackpad pinch as a wheel event with ctrlKey set, so this takes that
      // too.
      if (!(e.ctrlKey || e.metaKey) || e.deltaY === 0) return;
      const anchor = anchorAt(e.clientX, e.clientY);
      if (!anchor) return;
      // At the end of the range as well, where the browser would otherwise go on to zoom the page.
      e.preventDefault();
      setScale(zoom.scale * wheelFactor(e), anchor.x, anchor.y);
    },
    { passive: false },
  );
  const beginDrag = (clientX: number, clientY: number): void => {
    activeZoomDrag = { lastX: clientX, lastY: clientY, zoom, apply };
  };
  stageEl.addEventListener("mousedown", (e) => beginDrag(e.clientX, e.clientY));
  stageEl.addEventListener(
    "touchstart",
    (e) => {
      // Only zoomed in: a finger on a view showing the whole frame is scrolling the page past it, and
      // would carry the picture out of its pane on the way.
      if (e.touches.length === 1 && zoom.scale > 1) beginDrag(e.touches[0].clientX, e.touches[0].clientY);
    },
    { passive: true },
  );

  return {
    state: zoom,
    /** Button-driven zoom: no cursor to aim at, so it holds the middle of the pane in place. */
    zoomBy: (factor: number): void => {
      const paneRect = paneOf(canvases[0])?.getBoundingClientRect();
      if (!paneRect) return;
      setScale(zoom.scale * factor, paneRect.width / 2, paneRect.height / 2);
    },
    fit: (): void => {
      zoom.scale = 1;
      zoom.tx = 0;
      zoom.ty = 0;
      apply();
    },
    // 1 source pixel = 1 CSS px, centered on whatever's currently in the middle of the pane.
    actualSize: (): void => {
      const paneRect = paneOf(canvases[0])?.getBoundingClientRect();
      if (!paneRect) return;
      const newScale = canvases[0].width / paneRect.width;
      setScale(newScale, paneRect.width / 2, paneRect.height / 2);
    },
  };
}

/** The wheel zooms only with a modifier held, which nothing on screen gives away. */
const GESTURE_HINT = "Ctrl or Cmd + scroll over the video also zooms. Drag to pan.";

/**
 * The zoom row under a video view, wired to the gestures over it: one builder, so that every view
 * offers the same moves in the same order.
 *
 * The gestures are the fast path, but they want a pointer with a wheel or a trackpad, so every zoom
 * move is reachable from a button too.
 */
export function zoomRow(
  stageEl: HTMLDivElement,
  canvases: HTMLCanvasElement[],
  grids: HTMLDivElement[],
): HTMLDivElement {
  const row = h("div", "zoom-buttons");
  row.setAttribute("role", "group");
  row.setAttribute("aria-label", "Zoom");
  row.title = GESTURE_HINT;
  const zoomOutBtn = iconButton("btn sm sec zoom-step", "−", "Zoom out");
  const zoomInBtn = iconButton("btn sm sec zoom-step", "+", "Zoom in");
  const fitBtn = button("btn sm sec", "Fit");
  const actualBtn = button("btn sm sec", "Actual Size (100%)");
  // Their own tooltips would otherwise hide the row's.
  for (const btn of [zoomOutBtn, zoomInBtn]) btn.title += `. ${GESTURE_HINT}`;
  row.append(zoomOutBtn, zoomInBtn, fitBtn, actualBtn);

  const syncButtons = (scale: number): void => {
    zoomOutBtn.disabled = scale <= ZOOM_MIN;
    zoomInBtn.disabled = scale >= ZOOM_MAX;
  };
  const zoomPan = attachSyncedZoomPan(stageEl, canvases, grids, syncButtons);
  zoomOutBtn.addEventListener("click", () => zoomPan.zoomBy(1 / ZOOM_BUTTON_STEP));
  zoomInBtn.addEventListener("click", () => zoomPan.zoomBy(ZOOM_BUTTON_STEP));
  fitBtn.addEventListener("click", () => zoomPan.fit());
  actualBtn.addEventListener("click", () => zoomPan.actualSize());
  syncButtons(zoomPan.state.scale);
  return row;
}
