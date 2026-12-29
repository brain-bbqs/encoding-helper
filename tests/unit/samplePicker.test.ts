// The decoder is stubbed (jsdom has none): what these cases pin down is the track (where the band
// sits, what moves it, and what the run is told to encode), plus the preview's zoom and its two failure
// notes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCliDefaults } from "../fixtures/state";
import { SAMPLE_SECONDS } from "../../src/lib/sampleTimeline";
import { sampledEncode, state } from "../../src/lib/state";
import { samplePicker } from "../../src/ui/samplePicker";
import { deferred, flush } from "./helpers/async";
import { layOutPanes, zoomButtons } from "./helpers/zoom";

const getCanvas = vi.hoisted(() => vi.fn());
const ensureMediabunny = vi.hoisted(() => vi.fn());

vi.mock("../../src/lib/mediabunny", () => ({ ensureMediabunny }));

const TOTAL = 100;

interface Picker {
  el: HTMLElement;
  track: HTMLElement;
  band: HTMLElement;
  note: HTMLElement;
  window: () => { startSeconds: number; seconds: number };
}

function picker(): Picker {
  const p = samplePicker()!;
  document.body.append(p.el);
  return {
    el: p.el,
    track: p.el.querySelector<HTMLElement>(".sample-track")!,
    band: p.el.querySelector<HTMLElement>(".sample-band")!,
    note: p.el.querySelector<HTMLElement>(".sample-preview-note")!,
    window: p.window,
  };
}

/** A 400px-wide track starting 50px into the page, since jsdom lays nothing out. */
function stubTrackWidth(track: HTMLElement, width = 400): void {
  track.getBoundingClientRect = () => ({ left: 50, width, right: 50 + width, top: 0, bottom: 12 }) as DOMRect;
}

function pointer(el: HTMLElement, type: string, clientX: number, target?: EventTarget): void {
  const event = new MouseEvent(type, { clientX, bubbles: true, cancelable: true });
  Object.defineProperty(event, "pointerId", { value: 1 });
  if (target) Object.defineProperty(event, "target", { value: target });
  el.dispatchEvent(event);
}

function key(band: HTMLElement, key: string, shiftKey = false): void {
  band.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
}

beforeEach(() => {
  document.body.innerHTML = "";
  resetCliDefaults();
  vi.clearAllMocks();
  state.duration = TOTAL;
  state.videoTrack = { id: 1 } as never;
  state.keyframeTimestampsSec = [];
  getCanvas.mockResolvedValue({ canvas: { width: 64, height: 48 } });
  ensureMediabunny.mockResolvedValue({
    CanvasSink: class {
      getCanvas = getCanvas;
    },
  });
  // jsdom's canvas has no 2D context and pointer capture is not implemented.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as never);
  Element.prototype.setPointerCapture = vi.fn();
});

afterEach(() => vi.restoreAllMocks());

describe("samplePicker", () => {
  it("gives nothing to pick across for a file with no duration", () => {
    state.duration = null;
    expect(samplePicker()).toBeNull();
    state.duration = 0;
    expect(samplePicker()).toBeNull();
  });

  it("names itself and its range, since the band is the control", () => {
    const { band } = picker();
    expect(band.getAttribute("role")).toBe("slider");
    expect(band.getAttribute("aria-label")).toBe("Which seconds of the video to encode");
    expect(band.getAttribute("aria-valuemin")).toBe("0");
    expect(band.getAttribute("aria-valuemax")).toBe((TOTAL - SAMPLE_SECONDS).toFixed(1));
  });

  it("draws the band over the seconds the run will encode", () => {
    sampledEncode.sampleStart = 20;
    const { band } = picker();
    expect(band.style.left).toBe("20%");
    expect(parseFloat(band.style.width)).toBeCloseTo((SAMPLE_SECONDS / TOTAL) * 100, 3);
    expect(band.getAttribute("aria-valuenow")).toBe("20.0");
    expect(band.getAttribute("aria-valuetext")).toContain("to");
  });

  it("gradates the track, labelling the major marks only", () => {
    const { el } = picker();
    expect(el.querySelectorAll(".sample-tick").length).toBeGreaterThan(
      el.querySelectorAll(".sample-tick.major").length,
    );
    expect(el.querySelectorAll(".sample-tick-label")).toHaveLength(el.querySelectorAll(".sample-tick.major").length);
    expect(el.querySelector(".sample-ruler")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("aligns a label at either end inwards, so it does not hang off the track", () => {
    // A minute divides into labelled marks at both 0 and the end; a hundred seconds does not.
    state.duration = 60;
    const { el } = picker();
    expect(el.querySelector(".sample-tick-label.at-start")).not.toBeNull();
    expect(el.querySelector(".sample-tick-label.at-end")).not.toBeNull();
  });

  it("covers the whole of a file shorter than one sample", () => {
    state.duration = 2;
    const p = picker();
    expect(p.window().seconds).toBe(2);
    expect(p.band.style.width).toBe("100%");
  });

  it("reports the keyframe the cut will actually be made at, not the second asked for", () => {
    state.keyframeTimestampsSec = [0, 10, 20, 30];
    sampledEncode.sampleStart = 25;
    expect(picker().window()).toEqual({ startSeconds: 20, seconds: SAMPLE_SECONDS });
  });

  // Nothing before the first keyframe can be cut out by copy, and the A/B window's original side
  // would show frames the encode never had.
  it("moves the start up to the first keyframe when the second asked for comes before it", async () => {
    state.keyframeTimestampsSec = [30];
    sampledEncode.sampleStart = 10;
    const p = picker();
    expect(p.window().startSeconds).toBe(30);
    await vi.waitFor(() => expect(getCanvas).toHaveBeenCalledWith(30));
  });

  // An edit list starting part-way into a GOP puts that GOP's keyframe before zero, where nothing
  // is shown, so a stretch cannot start on it either.
  it("moves the start up to the first keyframe from zero when the only one before it comes before zero", async () => {
    state.keyframeTimestampsSec = [-5, 30];
    sampledEncode.sampleStart = 10;
    const p = picker();
    expect(p.window().startSeconds).toBe(30);
    await vi.waitFor(() => expect(getCanvas).toHaveBeenCalledWith(30));
  });

  it("takes the second asked for when the file has no keyframe a stretch can start on, nor frames to snap to", () => {
    state.keyframeTimestampsSec = [-5];
    sampledEncode.sampleStart = 10;
    expect(picker().window().startSeconds).toBe(10);
  });

  // Nothing to cut at, so the stretch is trimmed out of the whole video by its frames (see
  // stretchStart): the preview and the run start on the frame on screen at the band's start.
  it("starts on the frame on screen at the band's start where the file has no keyframe to cut at", async () => {
    state.keyframeTimestampsSec = [-5];
    state.frameTimesSec = Array.from({ length: 400 }, (_, i) => i * 0.25 - 0.1);
    sampledEncode.sampleStart = 10.2;
    const p = picker();
    expect(p.window().startSeconds).toBe(41 * 0.25 - 0.1);
    await vi.waitFor(() => expect(getCanvas).toHaveBeenCalledWith(41 * 0.25 - 0.1));
    // A band at zero starts on the first frame shown, never on one before zero.
    sampledEncode.sampleStart = 0;
    expect(picker().window().startSeconds).toBe(0.25 - 0.1);
  });

  it("centres the window where the bare track was pressed", () => {
    const p = picker();
    stubTrackWidth(p.track);
    // Half way along a 400px track: 50 s, less half the window.
    pointer(p.track, "pointerdown", 250);
    expect(sampledEncode.sampleStart).toBe(50 - SAMPLE_SECONDS / 2);
    expect(p.band.classList.contains("dragging")).toBe(true);
  });

  it("slides the band from wherever it was grabbed, rather than jumping under the pointer", () => {
    sampledEncode.sampleStart = 20;
    const p = picker();
    stubTrackWidth(p.track);
    // Grabbed 5 s into a band that starts at 20 s, then dragged 10 s to the right.
    pointer(p.track, "pointerdown", 50 + 100, p.band);
    expect(sampledEncode.sampleStart).toBe(20);
    pointer(p.track, "pointermove", 50 + 140);
    expect(sampledEncode.sampleStart).toBe(30);
  });

  it("stops following the pointer once it is released", () => {
    const p = picker();
    stubTrackWidth(p.track);
    pointer(p.track, "pointerdown", 250);
    pointer(p.track, "pointerup", 250);
    const settled = sampledEncode.sampleStart;

    pointer(p.track, "pointermove", 350);

    expect(sampledEncode.sampleStart).toBe(settled);
    expect(p.band.classList.contains("dragging")).toBe(false);
  });

  it("reads a track with no width as the start of the file rather than dividing by zero", () => {
    const p = picker();
    stubTrackWidth(p.track, 0);
    pointer(p.track, "pointerdown", 250);
    expect(sampledEncode.sampleStart).toBe(0);
  });

  it("walks the window with the arrow keys, a coarser step with Shift", () => {
    sampledEncode.sampleStart = 20;
    const { band } = picker();

    key(band, "ArrowRight");
    expect(sampledEncode.sampleStart).toBe(21);
    key(band, "ArrowLeft");
    expect(sampledEncode.sampleStart).toBe(20);
    key(band, "ArrowRight", true);
    expect(sampledEncode.sampleStart).toBe(30);
    key(band, "ArrowLeft", true);
    expect(sampledEncode.sampleStart).toBe(20);
  });

  it("jumps to either end of the file, and stops there", () => {
    sampledEncode.sampleStart = 20;
    const { band } = picker();

    key(band, "Home");
    expect(sampledEncode.sampleStart).toBe(0);
    key(band, "ArrowLeft");
    expect(sampledEncode.sampleStart).toBe(0);

    key(band, "End");
    expect(sampledEncode.sampleStart).toBe(TOTAL - SAMPLE_SECONDS);
    key(band, "ArrowRight");
    expect(sampledEncode.sampleStart).toBe(TOTAL - SAMPLE_SECONDS);
  });

  it("leaves any other key to the browser", () => {
    const { band } = picker();
    const event = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    band.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("shows the frame the window starts on", async () => {
    state.keyframeTimestampsSec = [0, 30];
    sampledEncode.sampleStart = 40;
    const p = picker();

    await vi.waitFor(() => expect(p.el.querySelector(".sample-preview-wrap")!.classList).toContain("has-frame"));
    expect(getCanvas).toHaveBeenCalledWith(30);
    expect(p.note.textContent).toBe("");
  });

  it("draws the frame the drag ended on, not whichever request came back last", async () => {
    // The frame at 10 s is held back until the one at 20 s has been drawn, so it comes back last.
    const late = deferred<{ canvas: { width: number; height: number } }>();
    getCanvas.mockImplementation((at: number) =>
      at === 10 ? late.promise : Promise.resolve(at === 20 ? { canvas: { width: 2, height: 2 } } : null),
    );
    const p = picker();
    const canvas = p.el.querySelector<HTMLCanvasElement>("canvas")!;

    key(p.band, "ArrowRight", true);
    key(p.band, "ArrowRight", true);
    await vi.waitFor(() => expect(canvas.width).toBe(2));

    late.resolve({ canvas: { width: 1, height: 1 } });
    await flush();
    expect(canvas.width).toBe(2);
  });

  // Without a 2D context there is nowhere to draw, so the frame is dropped rather than half shown.
  it("leaves the preview blank when the canvas gives no drawing context", async () => {
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const p = picker();
    const canvas = p.el.querySelector<HTMLCanvasElement>("canvas")!;
    const untouchedWidth = canvas.width;

    await vi.waitFor(() => expect(getContext).toHaveBeenCalled());
    await Promise.resolve();

    expect(p.el.querySelector(".sample-preview-wrap")!.classList.contains("has-frame")).toBe(false);
    // The canvas is not resized to the frame it could not draw.
    expect(canvas.width).toBe(untouchedWidth);
  });

  // A failure from a request the drag has already moved past says nothing about the frame now
  // showing, so it is not reported over it.
  it("ignores a decode failure from a frame the window has since moved off", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failFirst: (err: Error) => void = () => {};
    getCanvas.mockImplementationOnce(() => new Promise((_resolve, reject) => (failFirst = reject)));
    const p = picker();

    key(p.band, "ArrowRight");
    await vi.waitFor(() => expect(p.el.querySelector(".sample-preview-wrap")!.classList).toContain("has-frame"));
    failFirst(new Error("decoder gave up"));
    await Promise.resolve();
    await Promise.resolve();

    expect(warn).not.toHaveBeenCalled();
    expect(p.note.textContent).toBe("");
  });

  describe("zooming the preview", () => {
    /** A picker showing its first frame, with the pane it is in laid out at 320×240. */
    async function zoomable(): Promise<{ p: Picker; pane: HTMLElement; canvas: HTMLCanvasElement }> {
      layOutPanes(320, 240);
      const p = picker();
      const pane = p.el.querySelector<HTMLElement>(".sample-preview")!;
      await vi.waitFor(() => expect(p.el.querySelector(".sample-preview-wrap")!.classList).toContain("has-frame"));
      return { p, pane, canvas: pane.querySelector("canvas")! };
    }

    it("offers the player's zoom row under the frame", async () => {
      const { p, canvas } = await zoomable();
      const row = p.el.querySelector(".sample-preview-wrap + .zoom-buttons")!;
      // Named apart from the player's own row, which the tab shows further down after a run.
      expect(row.getAttribute("aria-label")).toBe("Zoom the sample preview");
      const [zoomOut, zoomIn, fit, actual] = zoomButtons(p.el);
      expect(zoomButtons(p.el).map((b) => b.textContent)).toEqual(["−", "+", "Fit", "Actual Size (100%)"]);

      zoomIn.click();
      expect(canvas.style.transform).toBe("translate(-80px, -60px) scale(1.5)");
      zoomOut.click();
      zoomOut.click();
      expect(canvas.style.transform).toContain("scale(0.66");
      fit.click();
      // How jsdom writes translate(0px, 0px) back.
      expect(canvas.style.transform).toBe("translate(0px) scale(1)");
      // 64 source pixels across a 320px pane.
      actual.click();
      expect(canvas.style.transform).toBe("translate(128px, 96px) scale(0.2)");
      expect(zoomOut.disabled).toBe(true);
    });

    it("sizes the pane from the frame drawn, whatever size the track says it was coded at", async () => {
      getCanvas.mockResolvedValue({ canvas: { width: 1080, height: 1920 } });
      const { pane } = await zoomable();
      expect(pane.style.getPropertyValue("--frame-width")).toBe("1080");
      expect(pane.style.getPropertyValue("--frame-height")).toBe("1920");
    });

    it("stays on the same spot while the band moves along the track", async () => {
      const { p, canvas } = await zoomable();
      zoomButtons(p.el)[1].click();
      const zoomed = canvas.style.transform;
      getCanvas.mockClear();
      getCanvas.mockResolvedValue({ canvas: { width: 66, height: 50 } });

      key(p.band, "ArrowRight", true);

      // A new frame, which clears and resizes the canvas under the transform.
      await vi.waitFor(() => expect(canvas.width).toBe(66));
      expect(getCanvas).toHaveBeenCalledTimes(1);
      expect(canvas.style.transform).toBe(zoomed);
    });

    it("keeps a drag on the frame off the band, and one on the track off the frame", async () => {
      sampledEncode.sampleStart = 20;
      const { p, pane, canvas } = await zoomable();
      stubTrackWidth(p.track);
      const at = (type: string, clientX: number): MouseEvent => new MouseEvent(type, { clientX, bubbles: true });

      pane.dispatchEvent(at("mousedown", 100));
      window.dispatchEvent(at("mousemove", 130));
      window.dispatchEvent(at("mouseup", 130));
      expect(canvas.style.transform).toBe("translate(30px) scale(1)");
      expect(sampledEncode.sampleStart).toBe(20);

      pointer(p.track, "pointerdown", 50 + 100, p.band);
      pointer(p.track, "pointermove", 50 + 140);
      window.dispatchEvent(at("mousemove", 50 + 140));
      pointer(p.track, "pointerup", 50 + 140);
      expect(sampledEncode.sampleStart).toBe(30);
      expect(canvas.style.transform).toBe("translate(30px) scale(1)");
    });
  });

  it("says there is no picture rather than failing when nothing can be decoded from", () => {
    state.videoTrack = null;
    const p = picker();
    expect(p.note.textContent).toBe("No decoded frame to show for this file.");
    expect(ensureMediabunny).not.toHaveBeenCalled();
  });

  // Known at load (see fileLoading), so the picture is not asked for: the note says why there is none.
  it("says why there is no picture for a video this browser cannot decode, without decoding", async () => {
    state.originalUndecodable = "this browser cannot decode H.265 / HEVC";
    const p = picker();
    key(p.band, "ArrowRight");
    await flush();

    expect(p.note.textContent).toBe("No preview to scan: this browser cannot decode H.265 / HEVC.");
    expect(ensureMediabunny).not.toHaveBeenCalled();
    expect(getCanvas).not.toHaveBeenCalled();
    expect(sampledEncode.sampleStart).toBe(1);
  });

  it("keeps the track usable when the browser will not decode the video", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getCanvas.mockRejectedValue(new Error("unsupported codec"));
    const p = picker();

    await vi.waitFor(() =>
      expect(p.note.textContent).toBe("This browser will not decode the video, so there is no preview to scan."),
    );
    key(p.band, "End");
    expect(sampledEncode.sampleStart).toBe(TOTAL - SAMPLE_SECONDS);
  });
});
