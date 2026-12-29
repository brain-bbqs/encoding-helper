import { beforeEach, describe, expect, it } from "vitest";
import { attachSyncedZoomPan, ZOOM_MAX, ZOOM_MIN } from "../../src/ui/zoomPan";

const PANE_W = 400;
const PANE_H = 300;
const GAP = 8;
// Where the first pane's top-left corner sits on the screen.
const STAGE_LEFT = 100;
const STAGE_TOP = 50;

interface Rig {
  stage: HTMLDivElement;
  canvases: HTMLCanvasElement[];
  zoomPan: ReturnType<typeof attachSyncedZoomPan>;
}

/** Two side-by-side panes at fixed screen positions; jsdom has no layout, so rects are stubbed. */
function rig(): Rig {
  return rigWithOnChange(document.createElement("div"));
}

/** The same rig, with a scale listener attached. */
function rigWithOnChange(stage: HTMLDivElement, onChange?: (scale: number) => void): Rig {
  const canvases: HTMLCanvasElement[] = [];
  const grids: HTMLDivElement[] = [];
  [0, 1].forEach((i) => {
    const pane = document.createElement("div");
    const left = STAGE_LEFT + i * (PANE_W + GAP);
    pane.getBoundingClientRect = () =>
      ({
        left,
        top: STAGE_TOP,
        right: left + PANE_W,
        bottom: STAGE_TOP + PANE_H,
        width: PANE_W,
        height: PANE_H,
      }) as DOMRect;
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 480;
    const grid = document.createElement("div");
    pane.append(canvas, grid);
    stage.append(pane);
    canvases.push(canvas);
    grids.push(grid);
  });
  document.body.append(stage);
  return { stage, canvases, zoomPan: attachSyncedZoomPan(stage, canvases, grids, onChange) };
}

/** A wheel turn over the stage, with Ctrl held unless `init` says otherwise, since that is what zooms.
 * Returns the event, for what became of it. */
function wheel(
  stage: HTMLDivElement,
  clientX: number,
  clientY: number,
  deltaY: number,
  init: WheelEventInit = { ctrlKey: true },
): WheelEvent {
  const event = new WheelEvent("wheel", { clientX, clientY, deltaY, bubbles: true, cancelable: true, ...init });
  stage.dispatchEvent(event);
  return event;
}

/**
 * Content coordinate (in untransformed pane px) currently rendered under a screen point, given the
 * `translate(tx, ty) scale(s)` the canvas carries with `transform-origin: 0 0`. Every pane's top is
 * at STAGE_TOP, so only its left is asked for.
 */
function contentUnder(
  zoom: { scale: number; tx: number; ty: number },
  paneLeft: number,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  return {
    x: (clientX - paneLeft - zoom.tx) / zoom.scale,
    y: (clientY - STAGE_TOP - zoom.ty) / zoom.scale,
  };
}

describe("attachSyncedZoomPan wheel zoom", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("keeps the point under the cursor fixed on the first wheel notch", () => {
    const { stage, zoomPan } = rig();
    const before = contentUnder(zoomPan.state, STAGE_LEFT, 260, 170);
    wheel(stage, 260, 170, -1);
    expect(zoomPan.state.scale).toBeGreaterThan(1);
    const after = contentUnder(zoomPan.state, STAGE_LEFT, 260, 170);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("keeps the point under the cursor fixed after zooming and panning first", () => {
    const { stage, zoomPan } = rig();
    // Get into a state where both the scale and the translation are non-trivial: the old anchor
    // measured against the transformed canvas only happened to be right at tx = ty = 0.
    wheel(stage, 200, 120, -1);
    wheel(stage, 200, 120, -1);
    zoomPan.state.tx -= 37;
    zoomPan.state.ty += 21;

    const before = contentUnder(zoomPan.state, STAGE_LEFT, 300, 200);
    wheel(stage, 300, 200, -1);
    const after = contentUnder(zoomPan.state, STAGE_LEFT, 300, 200);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("anchors on the pane the cursor is over, not always the first one", () => {
    const { stage, zoomPan } = rig();
    const secondPaneLeft = STAGE_LEFT + PANE_W + GAP;
    const cursorX = secondPaneLeft + 90;
    const before = contentUnder(zoomPan.state, secondPaneLeft, cursorX, 200);
    wheel(stage, cursorX, 200, -1);
    const after = contentUnder(zoomPan.state, secondPaneLeft, cursorX, 200);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("zooms out on a positive wheel delta and holds the cursor point", () => {
    const { stage, zoomPan } = rig();
    wheel(stage, 200, 120, -1);
    wheel(stage, 200, 120, -1);
    const before = contentUnder(zoomPan.state, STAGE_LEFT, 340, 240);
    const scaleBefore = zoomPan.state.scale;
    wheel(stage, 340, 240, 1);
    expect(zoomPan.state.scale).toBeLessThan(scaleBefore);
    const after = contentUnder(zoomPan.state, STAGE_LEFT, 340, 240);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("applies the same transform to every pane", () => {
    const { stage, canvases } = rig();
    wheel(stage, 260, 170, -1);
    expect(canvases[1].style.transform).toBe(canvases[0].style.transform);
  });

  // Scrolling past a video would otherwise stop at it and zoom instead.
  it("leaves a plain wheel turn to the page", () => {
    const { stage, zoomPan } = rig();
    const event = wheel(stage, 260, 170, -100, {});
    expect(event.defaultPrevented).toBe(false);
    expect(zoomPan.state).toEqual({ scale: 1, tx: 0, ty: 0 });
  });

  it("zooms with Ctrl or Cmd held, in place of the browser's own zoom", () => {
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const { stage, zoomPan } = rig();
      const event = wheel(stage, 260, 170, -100, modifier);
      expect(event.defaultPrevented).toBe(true);
      expect(zoomPan.state.scale).toBeCloseTo(1.15, 6);
    }
  });

  it("ignores a sideways turn, which asks for neither direction", () => {
    const { stage, zoomPan } = rig();
    const event = wheel(stage, 260, 170, 0, { ctrlKey: true, deltaX: 100 });
    expect(event.defaultPrevented).toBe(false);
    expect(zoomPan.state.scale).toBe(1);
  });

  // Let through there, the next notch would zoom the whole page.
  it("keeps the browser's own zoom off at the end of the range too", () => {
    const { stage, zoomPan } = rig();
    zoomPan.zoomBy(ZOOM_MAX);
    const event = wheel(stage, 260, 170, -100);
    expect(event.defaultPrevented).toBe(true);
    expect(zoomPan.state.scale).toBe(ZOOM_MAX);
  });

  // A trackpad pinch is a stream of events a few pixels each, and a mouse's notch one of a hundred or
  // so, or of a few lines where the browser counts in those.
  it("takes a whole step for a mouse's notch and a share of one for a pinch's event", () => {
    const scaleAfter = (deltaY: number, init: WheelEventInit = {}): number => {
      const { stage, zoomPan } = rig();
      wheel(stage, 260, 170, deltaY, { ctrlKey: true, ...init });
      return zoomPan.state.scale;
    };
    expect(scaleAfter(-100)).toBeCloseTo(1.15, 6);
    expect(scaleAfter(-3, { deltaMode: WheelEvent.DOM_DELTA_LINE })).toBeCloseTo(1.15, 6);
    expect(scaleAfter(100)).toBeCloseTo(1 / 1.15, 6);
    expect(scaleAfter(-1.4)).toBeCloseTo(1.15 ** 0.1, 6);
    expect(scaleAfter(1.4)).toBeCloseTo(1.15 ** -0.1, 6);
  });
});

/** The grid overlay beside each pane's canvas. */
function gridsOf(stage: HTMLDivElement): HTMLDivElement[] {
  return Array.from(stage.children).map((pane) => pane.children[1] as HTMLDivElement);
}

function drag(stage: HTMLDivElement, from: [number, number], to: [number, number]): void {
  stage.dispatchEvent(new MouseEvent("mousedown", { clientX: from[0], clientY: from[1], bubbles: true }));
  window.dispatchEvent(new MouseEvent("mousemove", { clientX: to[0], clientY: to[1] }));
  window.dispatchEvent(new MouseEvent("mouseup"));
}

/** A touch event carrying `points`, which is all this module reads off one. */
function touch(target: EventTarget, type: string, points: [number, number][]): void {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "touches", {
    value: points.map(([clientX, clientY]) => ({ clientX, clientY })),
  });
  target.dispatchEvent(event);
}

describe("attachSyncedZoomPan dragging", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("moves the content with the pointer, in every pane at once", () => {
    const { stage, zoomPan, canvases } = rig();
    drag(stage, [200, 150], [230, 130]);
    expect(zoomPan.state).toMatchObject({ tx: 30, ty: -20 });
    expect(canvases[1].style.transform).toBe(canvases[0].style.transform);
  });

  it("stops moving once the button is released", () => {
    const { stage, zoomPan } = rig();
    drag(stage, [200, 150], [230, 150]);
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 400, clientY: 150 }));
    expect(zoomPan.state.tx).toBe(30);
  });

  // The menu a right-click opens can take the release, which then never reaches the page.
  it("stops moving once a context menu opens over it", () => {
    const { stage, zoomPan } = rig();
    stage.dispatchEvent(new MouseEvent("mousedown", { clientX: 200, clientY: 150, button: 2, bubbles: true }));
    stage.dispatchEvent(new PointerEvent("contextmenu", { pointerType: "mouse", bubbles: true }));
    window.dispatchEvent(new MouseEvent("mousemove", { clientX: 230, clientY: 150 }));
    expect(zoomPan.state.tx).toBe(0);
  });

  it("drags a zoomed-in view with one finger, and ignores a two-finger gesture", () => {
    const { stage, zoomPan } = rig();
    zoomPan.zoomBy(2);
    // Measured from an offset of nothing, so what follows is what the fingers did.
    zoomPan.state.tx = 0;
    touch(stage, "touchstart", [[200, 150]]);
    touch(window, "touchmove", [[240, 150]]);
    expect(zoomPan.state.tx).toBe(40);

    // A second finger is a pinch, which this module does not handle: the pan stops rather than
    // jumping to whichever finger is listed first.
    touch(window, "touchmove", [
      [300, 150],
      [320, 150],
    ]);
    expect(zoomPan.state.tx).toBe(40);
    touch(window, "touchend", []);
    touch(window, "touchmove", [[400, 150]]);
    expect(zoomPan.state.tx).toBe(40);
  });

  // The finger is scrolling the page past the view, and would carry the picture out of its pane.
  it("leaves one finger to the page's scrolling until the view is zoomed in", () => {
    const { stage, zoomPan } = rig();
    touch(stage, "touchstart", [[200, 150]]);
    touch(window, "touchmove", [[200, 40]]);
    expect(zoomPan.state).toEqual({ scale: 1, tx: 0, ty: 0 });
    expect(stage.style.touchAction).toBe("");

    zoomPan.zoomBy(2);
    expect(stage.style.touchAction).toBe("pinch-zoom");
    zoomPan.fit();
    expect(stage.style.touchAction).toBe("");
  });

  // Zooming out holds the middle of the pane, so what was panned off centre stays off centre.
  it("lets one finger bring back a picture left off centre at 100%", () => {
    const { stage, zoomPan } = rig();
    zoomPan.zoomBy(2);
    drag(stage, [200, 150], [400, 300]);
    zoomPan.zoomBy(0.5);
    expect(zoomPan.state).toEqual({ scale: 1, tx: 100, ty: 75 });
    expect(stage.style.touchAction).toBe("pinch-zoom");

    touch(stage, "touchstart", [[200, 150]]);
    // Within a pixel of its place is back: a finger does not land on the exact one.
    touch(window, "touchmove", [[100.5, 74.5]]);
    touch(window, "touchend", []);
    expect(zoomPan.state).toEqual({ scale: 1, tx: 0.5, ty: -0.5 });
    // The whole frame shows again, so the next swipe is the page's.
    expect(stage.style.touchAction).toBe("");
    touch(stage, "touchstart", [[200, 150]]);
    touch(window, "touchmove", [[200, 40]]);
    expect(zoomPan.state).toEqual({ scale: 1, tx: 0.5, ty: -0.5 });
  });

  it("pans a zoomed-out view with one finger only while part of the picture is outside the pane", () => {
    const { stage, zoomPan } = rig();
    zoomPan.zoomBy(0.5);
    expect(stage.style.touchAction).toBe("");
    // The picture is 200×150 in the middle of its 400×300 pane, so 100px and 75px clear on each side.
    for (const past of [
      [-120, 0],
      [120, 0],
      [0, -95],
      [0, 95],
    ]) {
      drag(stage, [200, 150], [200 + past[0], 150 + past[1]]);
      expect(stage.style.touchAction).toBe("pinch-zoom");
      drag(stage, [200, 150], [200 - past[0], 150 - past[1]]);
      expect(stage.style.touchAction).toBe("");
    }
  });

  // Browsers raise the event for a long press as well, often with no menu to show for it.
  it("keeps a finger's pan through a long press", () => {
    const { stage, zoomPan } = rig();
    zoomPan.zoomBy(2);
    touch(stage, "touchstart", [[200, 150]]);
    stage.dispatchEvent(new PointerEvent("contextmenu", { pointerType: "touch", bubbles: true }));
    touch(window, "touchmove", [[240, 150]]);
    touch(window, "touchend", []);
    expect(zoomPan.state.tx).toBe(-160);
  });

  it("ignores a two-finger start, so a pinch does not begin a pan", () => {
    const { stage, zoomPan } = rig();
    zoomPan.zoomBy(2);
    zoomPan.state.tx = 0;
    touch(stage, "touchstart", [
      [200, 150],
      [260, 150],
    ]);
    touch(window, "touchmove", [[240, 150]]);
    expect(zoomPan.state.tx).toBe(0);
  });
});

describe("attachSyncedZoomPan controls", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("holds the middle of the pane in place for a button zoom", () => {
    const { zoomPan } = rig();
    zoomPan.zoomBy(2);
    expect(zoomPan.state.scale).toBe(2);
    // The pane's centre is where it was: (200, 150) stays under (200, 150).
    expect(zoomPan.state).toMatchObject({ tx: -200, ty: -150 });
  });

  it("puts everything back to where it started", () => {
    const { stage, zoomPan } = rig();
    wheel(stage, 260, 170, -1);
    drag(stage, [200, 150], [260, 190]);
    zoomPan.fit();
    expect(zoomPan.state).toEqual({ scale: 1, tx: 0, ty: 0 });
  });

  it("shows one source pixel per CSS pixel at actual size", () => {
    const { zoomPan } = rig();
    zoomPan.actualSize();
    // A 640-wide canvas in a 400-wide pane: 1.6 pane px per source px.
    expect(zoomPan.state.scale).toBe(640 / PANE_W);
  });

  it("stops zooming at the ends of the range", () => {
    const { zoomPan } = rig();
    for (let i = 0; i < 40; i++) zoomPan.zoomBy(2);
    expect(zoomPan.state.scale).toBe(ZOOM_MAX);
    for (let i = 0; i < 40; i++) zoomPan.zoomBy(0.5);
    expect(zoomPan.state.scale).toBe(ZOOM_MIN);
  });

  it("reports the scale to whoever asked to be told", () => {
    const stage = document.createElement("div");
    const seen: number[] = [];
    const { zoomPan } = rigWithOnChange(stage, (scale) => seen.push(scale));
    zoomPan.zoomBy(2);
    expect(seen).toEqual([2]);
  });
});

describe("the pixel grid", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("stays hidden until a source pixel is wide enough to draw a box around", () => {
    const { stage, zoomPan } = rig();
    const [grid] = gridsOf(stage);
    // A 640-wide source in a 400-wide pane starts at 0.625 CSS px per source pixel.
    expect(grid.classList.contains("visible")).toBe(false);

    zoomPan.zoomBy(ZOOM_MAX);
    expect(grid.classList.contains("visible")).toBe(true);
    // Sized in raw CSS px rather than by the canvas's own transform, so the hairlines stay thin.
    expect(grid.style.backgroundSize).toBe(`${(PANE_W / 640) * ZOOM_MAX}px ${(PANE_H / 480) * ZOOM_MAX}px`);
    expect(grid.style.backgroundPosition).toBe(`${zoomPan.state.tx}px ${zoomPan.state.ty}px`);
  });

  it("draws the same grid over every pane", () => {
    const { stage, zoomPan } = rig();
    zoomPan.zoomBy(ZOOM_MAX);
    const [first, second] = gridsOf(stage);
    expect(second.style.backgroundSize).toBe(first.style.backgroundSize);
  });
});

/** A canvas with no pane around it: nothing to measure a gesture against. */
function orphanCanvas(): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 480;
  return canvas;
}

// A canvas the comparison tore out of its pane (a re-render under a stray gesture) has no box to
// anchor on, so the gesture is dropped rather than throwing partway through a transform.
describe("attachSyncedZoomPan without a pane to measure", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("leaves the zoom alone when no pane can be measured", () => {
    const stage = document.createElement("div");
    document.body.append(stage);
    const canvas = orphanCanvas();
    const grid = document.createElement("div");
    const zoomPan = attachSyncedZoomPan(stage, [canvas], [grid]);

    wheel(stage, 200, 150, -1);
    zoomPan.zoomBy(2);
    zoomPan.actualSize();
    expect(zoomPan.state).toEqual({ scale: 1, tx: 0, ty: 0 });

    // A pan needs no pane to measure against, so it still lands on the canvas; only the grid, which
    // is sized from the pane, is left alone.
    drag(stage, [200, 150], [230, 130]);
    expect(canvas.style.transform).toBe("translate(30px, -20px) scale(1)");
    zoomPan.fit();
    // How jsdom writes translate(0px, 0px) back.
    expect(canvas.style.transform).toBe("translate(0px) scale(1)");
    expect(grid.classList.contains("visible")).toBe(false);
    expect(grid.style.backgroundSize).toBe("");
  });

  it("anchors on a pane that is still there when the first has gone", () => {
    const stage = document.createElement("div");
    const pane = document.createElement("div");
    pane.getBoundingClientRect = () =>
      ({
        left: STAGE_LEFT,
        top: STAGE_TOP,
        right: STAGE_LEFT + PANE_W,
        bottom: STAGE_TOP + PANE_H,
        width: PANE_W,
        height: PANE_H,
      }) as DOMRect;
    const inPane = orphanCanvas();
    pane.append(inPane);
    stage.append(pane);
    document.body.append(stage);
    const canvases = [orphanCanvas(), inPane];
    const zoomPan = attachSyncedZoomPan(stage, canvases, [
      document.createElement("div"),
      document.createElement("div"),
    ]);

    const before = contentUnder(zoomPan.state, STAGE_LEFT, 260, 170);
    wheel(stage, 260, 170, -1);
    expect(zoomPan.state.scale).toBeGreaterThan(1);
    const after = contentUnder(zoomPan.state, STAGE_LEFT, 260, 170);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    expect(canvases[0].style.transform).toBe(inPane.style.transform);
  });
});
