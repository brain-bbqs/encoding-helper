// The A/B window: the encoded stretches against the same seconds of the original, with synchronized
// pixel-level zoom & pan, and the size figures that go with it.
//
// A run samples several stretches from across the file and measures all of them, so the window
// plays all of them: the stretches run one after another as a single reel that loops back to the
// first, and the lit band on the scrub bar says which one is on screen. Judging the encode off
// whichever stretch happened to be first told you about one place in the video while the size
// figures beside it were about several.
//
// Both encoding tabs put their result here (a single run under Reencode with FFmpeg, a chosen
// square under Compare Quality), so the comparison reads the same whichever produced it. Only one
// of them is ever showing: the panel keeps a reference to whichever section it last drew into and
// clears it when the other takes over, since the sinks behind the panes belong to one encode at a
// time.

import { errorMessage, fmtBytes } from "@brain-bbqs/utils";
import { button, h } from "@brain-bbqs/ui";
import { factGrid, infoIcon } from "../lib/dom";
import { isDownscale, samplingLeadSeconds, scaledDimensions } from "../lib/cliCommand";
import { UPSCALE_VIEW_INFO } from "../lib/explainers";
import { describeFrameRate, FALLBACK_FPS } from "../lib/format";
import { describeQuality, describeResolutionChange } from "../lib/qualityMatrix";
import { fmtClock, rulerEdgeClass } from "../lib/sampleTimeline";
import { RunStopped, type EncoderRun } from "../lib/encoderRun";
import { ensureMediabunny } from "../lib/mediabunny";
import type { Input } from "mediabunny";
import { currentSizeEstimate, windowsSeconds } from "../lib/sizeEstimate";
import { sampledEncode, state } from "../lib/state";
import type { AbSegment, EncodeSettings, FactRow, SampleWindow, TrackInfo } from "../lib/types";
import { renderSavingsDetail, renderSavingsStrip } from "./savingsPanel";
import { attachSyncedZoomPan, ZOOM_BUTTON_STEP, ZOOM_MAX, ZOOM_MIN } from "./zoomPan";

// Halts the previous run's playback loop, so a fresh comparison does not leave one decoding frames
// into the canvases it just replaced.
let stopActivePlayback: (() => void) | null = null;

/** The section the comparison is currently drawn in, so the one on the other tab can be cleared. */
let activeHost: HTMLElement | null = null;

/** What each tab wants done when its comparison is taken over by the other tab's. */
const displacedHandlers = new WeakMap<HTMLElement, () => void>();

/** Registers what to do when `host`'s comparison is replaced by one drawn somewhere else: the tab
 * that owned it has more to put back than the markup, such as which square was showing. */
export function onAbDisplaced(host: HTMLElement, handler: () => void): void {
  displacedHandlers.set(host, handler);
}

/**
 * Puts a run's encoded stretches in the A/B window, against the original, and redraws the
 * comparison.
 *
 * `blobs` is every stretch the run encoded, in the order it sampled them, and `totals.windows` says
 * where in the source each one came from. The two are read together, so the original side of the
 * pane at any moment is the same seconds as the encoded side.
 *
 * `run`, when given, is the run that encoded them: stopped while they were being opened, it puts
 * nothing in the window.
 */
export async function loadEncodedIntoAB(
  blobs: Blob[],
  settings: EncodeSettings,
  vt: TrackInfo,
  host: HTMLElement,
  totals: { bytes: number; windows: SampleWindow[] },
  run?: EncoderRun,
): Promise<void> {
  if (!blobs.length) throw new Error("No encoded segment to compare");
  if (!state.videoTrack) throw new Error("No video track loaded");
  const mb = await ensureMediabunny();
  const inputs: Input[] = [];
  const segments: AbSegment[] = [];
  try {
    for (let i = 0; i < blobs.length; i++) {
      const encodedInput = new mb.Input({ source: new mb.BlobSource(blobs[i]), formats: mb.ALL_FORMATS });
      // Pushed before anything can throw, so a stretch that fails half-way still leaves the ones
      // opened before it to be disposed rather than leaked.
      inputs.push(encodedInput);
      const encodedTrack = await encodedInput.getPrimaryVideoTrack();
      if (!encodedTrack) throw new Error("Encoded segment has no video track");
      // Asked rather than assumed: mediabunny throws out of the frame reads otherwise, which land in
      // a playback loop nothing is awaiting and surface as an unhandled rejection with no clue
      // attached.
      if (!(await encodedTrack.canDecode())) {
        throw new Error(
          "This browser will not decode the encode that was just made, so it cannot be shown side by side.",
        );
      }
      // Two lengths: the file's, which is its longest track's and stands in for the stretch's own only
      // where the run passed no window for it, and the video track's own, which is what there is to
      // draw (see AbSegment.videoSeconds).
      // And the rate its frames start at, counted off its own packets (see AbSegment.frameSeconds):
      // stats that will not read are no reason to refuse the comparison, since the run's rate and
      // the source's are guesses at it to fall back on.
      const [seconds, videoSeconds, stats] = await Promise.all([
        encodedInput.computeDuration(),
        encodedTrack.computeDuration(),
        encodedTrack.computePacketStats().catch(() => null),
      ]);
      const rate = [stats?.averagePacketRate, settings.fps, vt.packetRate].find((r) => r != null && r > 0);
      segments.push({
        window: totals.windows[i] ?? { startSeconds: sampledEncode.startTime, seconds },
        sink: new mb.CanvasSink(encodedTrack, { poolSize: 2 }),
        videoSeconds,
        frameSeconds: 1 / (rate ?? FALLBACK_FPS),
      });
    }
    // By Stop, or by a file load or Reset, after which the window and the state behind it are the
    // next file's.
    if (run?.stopped) throw new RunStopped();
  } catch (err) {
    for (const input of inputs) input.dispose();
    throw err;
  }
  // Swapped in only once every stretch has opened: a load that failed part-way used to leave the
  // window pointing at half a run, with the panes still showing the comparison before it.
  for (const input of sampledEncode.encodedInputs) input.dispose();
  sampledEncode.encodedInputs = inputs;
  sampledEncode.originalSink = new mb.CanvasSink(state.videoTrack, { poolSize: 2 });
  sampledEncode.abSegments = segments;
  // The bytes are the run's rather than these blobs' added up, so a square whose output was dropped
  // and re-encoded still reports what the sweep measured.
  sampledEncode.encodedSize = totals.bytes;
  sampledEncode.windows = totals.windows;
  sampledEncode.activeCombo = settings;
  renderAbResult(host, vt, settings);
}

/**
 * Empties whichever section last held the comparison, telling the tab that owned it.
 *
 * Only while that section is still on the page: loading another file rebuilds the tabs, and the
 * handler of a section rebuilt away would undo what its replacement has just set, such as the
 * square a sweep chose.
 */
function displaceActiveHost(): void {
  if (!activeHost) return;
  const previous = activeHost;
  activeHost = null;
  previous.innerHTML = "";
  previous.style.display = "none";
  if (previous.isConnected) displacedHandlers.get(previous)?.();
}

/** Where one sampled stretch sits in the source, e.g. "12.3s–17.3s". */
function describeWindow(window: SampleWindow): string {
  return `${window.startSeconds.toFixed(1)}s–${(window.startSeconds + window.seconds).toFixed(1)}s`;
}

/** What a run covered: the one stretch it encoded, or how many it sampled and where the first was.
 * Shared with the Full Analysis document, so the page and the document say it the same way. */
export function describeSampledStretches(): string {
  const windows = sampledEncode.windows;
  const first = windows[0] ?? { startSeconds: sampledEncode.startTime, seconds: sampledEncode.duration };
  if (windows.length <= 1) return describeWindow(first);
  const sampled = windowsSeconds(windows);
  return (
    `${windows.length} × ${first.seconds.toFixed(1)}s at random ` +
    `(${sampled.toFixed(1)}s total), first at ${describeWindow(first)}`
  );
}

/**
 * The facts above the panes, which the Full Analysis document states as well: which seconds were
 * encoded, at what settings, and what they came to. `resolution` is the resolution row's value, or
 * null for none; each caller decides when it has one, since a row reading "100%" over every
 * comparison would say nothing. The frame rate is stated the same way, only where the encode was
 * given one of its own that reads differently from the source's: fewer frames is a change the
 * panes alone do not show, and the FPS override accepts the source's own rate too.
 */
export function compareSummaryRows(settings: EncodeSettings, resolution: string | null): FactRow[] {
  const rows: FactRow[] = [
    { label: "Segment", value: describeSampledStretches() },
    { label: "Quality", value: describeQuality(settings) },
    { label: "Preset", value: settings.preset },
  ];
  if (resolution !== null) rows.push({ label: "Resolution", value: resolution });
  const encoded = settings.fps != null ? describeFrameRate(settings.fps) : null;
  const source = state.fps ? describeFrameRate(state.fps) : null;
  if (encoded !== null && encoded !== source) {
    rows.push({ label: "Frame Rate", value: source ? `${source} → ${encoded}` : encoded });
  }
  rows.push({ label: "Encoded Segment Size", value: fmtBytes(sampledEncode.encodedSize) });
  return rows;
}

/** The page's summary grid, with a resolution row whenever the encode was downscaled. */
function compareSummaryGrid(settings: EncodeSettings, srcWidth: number, srcHeight: number): HTMLDivElement {
  const resolution = isDownscale(settings.scale) ? describeResolutionChange(srcWidth, srcHeight, settings) : null;
  return factGrid(compareSummaryRows(settings, resolution));
}

/** Kept off the very end of a stretch, which decodes to nothing: a sink asked for its own duration
 * has no frame at that timestamp to give back. */
const STRETCH_END_MARGIN = 0.001;

/** How far short of a stretch's end still counts as the end: a billionth of a second, far finer
 * than any frame and far coarser than floating point's rounding. Playback wakes at a stretch's end,
 * and the clock can come to a hair short of the end the durations add up to; without this it would
 * ask for the stretch's last frame a second time. */
const STRETCH_END_TOLERANCE = 1e-9;

/** How long the loaded reel runs: every sampled stretch's encoded video, added together. Falls back
 * to a second so the scrub bar has a range to be a fraction of before anything has loaded. */
function reelSeconds(): number {
  const total = sampledEncode.abSegments.reduce((sum, seg) => sum + seg.videoSeconds, 0);
  return total > 0 ? total : 1;
}

/** Where a second of the reel lands: which sampled stretch it is in, and how far into that stretch.
 * Past the end it clamps to the last stretch rather than falling off, since the reel's length is
 * measured from the same durations and floating-point addition need not agree with itself. */
function locateInReel(relT: number): { index: number; offset: number } {
  const segments = sampledEncode.abSegments;
  let left = Math.max(0, relT);
  for (let i = 0; i < segments.length; i++) {
    const seconds = segments[i].videoSeconds;
    if (left < seconds - STRETCH_END_TOLERANCE || i === segments.length - 1) {
      // Not below 0 either: a second taken as the end of the stretch before can be a hair short of
      // this one's start.
      return { index: i, offset: Math.max(0, Math.min(left, seconds - STRETCH_END_MARGIN)) };
    }
    left -= seconds;
  }
  return { index: 0, offset: 0 };
}

/**
 * The frame a second of the reel shows: which stretch it is in, how far into that stretch the second
 * is (`offset`), where in the stretch the encoded frame it falls in starts (`start`), and where the
 * next thing to show does (`next`): the following frame's start, or the stretch's end when that frame
 * would start inside the end margin, which is never drawn.
 *
 * Both panes are read at the frame's start rather than at the second itself. mediabunny hands back
 * the last frame starting at or before the time it is asked for. It finds the packet to decode up to
 * by that time, rounded onto a frame's start only within ten ulps, and takes a frame starting up to
 * 1e-10 s after the time only from among those decoded up to that packet, so a second taken apart
 * into a stretch and an offset (the slider scaled to the reel, or the clock less the stretches before
 * it) that comes out a hair short of a start can still miss the frame starting there: asked for as it
 * was, the encoded side got the frame before, and the original, read at the same offset from
 * elsewhere in the source where the rounding came out the other way, could be a frame ahead of it. A
 * whole number of frames multiplied out comes within an ulp or two of the timestamp the muxer wrote,
 * which mediabunny does round onto it. The original is read at the same start, plus the lead an
 * encode takes its frames from after it (see samplingLeadSeconds), so that it shows the source frame
 * the encoded one was made from: from later in a frame of an encode at a lower frame rate, it would
 * show a source frame the encode dropped.
 */
function frameInReel(relT: number): { index: number; offset: number; start: number; next: number } {
  const { index, offset } = locateInReel(relT);
  const { videoSeconds, frameSeconds } = sampledEncode.abSegments[index];
  // A billionth of a frame's leeway, since floating point can put a whole number of frames a hair
  // under itself, which would otherwise read as the frame before.
  const frame = Math.floor(offset / frameSeconds + 1e-9);
  const following = (frame + 1) * frameSeconds;
  return {
    index,
    offset,
    start: frame * frameSeconds,
    next: following < videoSeconds - STRETCH_END_MARGIN ? following : videoSeconds,
  };
}

/** The second of the reel a sampled stretch starts at, which is what the segment buttons jump to. */
function reelStartOfSegment(index: number): number {
  return sampledEncode.abSegments.slice(0, index).reduce((sum, seg) => sum + seg.videoSeconds, 0);
}

/** Which stretch of the run a reel position is in, for the scrub bar's `aria-valuetext` and the
 * band's tooltip: what the ruler shows, said in words for whoever cannot see it. */
function describeReelPosition(index: number, segments: AbSegment[]): string {
  return `Segment ${index + 1} of ${segments.length} · ${describeWindow(segments[index].window)} in the source`;
}

/**
 * How many of the boundaries on the reel ruler carry a time.
 *
 * The same figure the file-wide ruler in lib/sampleTimeline aims for: past about six, the labels
 * stop being read and start being a smear, so the boundaries between are ticks alone.
 */
const LABELLED_BOUNDARIES = 6;

/**
 * The sampled stretches drawn as the scrub bar itself, in the ruler idiom the sample picker borrowed
 * from clip-extractor.
 *
 * A band per stretch, alternating and held a hairline apart, laid where the bar's own track would
 * be: the slider is stripped down to its thumb (see `.has-reel` in the stylesheet), so what the
 * playhead runs along is the run. Under it, a ticked boundary between each pair saying where in the
 * source that stretch was cut from.
 *
 * Only in the page when a run sampled more than one stretch, since a bar divided into one says
 * nothing, and a plain slider is what a single stretch wants. The bands come back either way, so the
 * caller highlights the one being played without asking which case it is in.
 */
function appendReelRuler(wrap: HTMLElement, segments: AbSegment[], reelSpan: number): HTMLElement[] {
  const track = h("div", "compare-reel-track");
  const ruler = h("div", "compare-reel");
  const at = (seconds: number): number => (seconds / reelSpan) * 100;
  const bands = segments.map((segment, i) => {
    const band = h("div", "compare-reel-seg" + (i % 2 ? " alt" : ""));
    band.style.left = at(reelStartOfSegment(i)).toFixed(3) + "%";
    // Held a hairline short of its share and nudged off its boundary, so neighbouring stretches
    // read as separate blocks rather than as one track with ticks drawn under it.
    band.style.width = `calc(${at(segment.videoSeconds).toFixed(3)}% - 2px)`;
    band.style.marginLeft = "1px";
    track.append(band);
    return band;
  });
  // One more boundary than there are stretches: the end of the last one closes the bar off.
  const labelEvery = Math.ceil(segments.length / LABELLED_BOUNDARIES);
  for (let i = 0; i <= segments.length; i++) {
    const last = i === segments.length;
    const window = segments[last ? i - 1 : i].window;
    const left = at(last ? reelSpan : reelStartOfSegment(i));
    const tick = h("div", "compare-reel-tick");
    tick.style.left = left.toFixed(3) + "%";
    ruler.append(tick);
    if (i % labelEvery !== 0 && !last) continue;
    const seconds = last ? window.startSeconds + window.seconds : window.startSeconds;
    // The end labels would hang off the bar, so they align inwards instead of centring, the way the
    // sample picker's ruler handles its own ends.
    const label = h("div", "compare-reel-label" + rulerEdgeClass(left), fmtClock(seconds, state.duration ?? seconds));
    label.style.left = left.toFixed(3) + "%";
    ruler.append(label);
  }
  if (segments.length > 1) {
    // What tells the stylesheet to take the slider's own track away and let these show through.
    wrap.classList.add("has-reel");
    wrap.append(track, ruler);
  }
  return bands;
}

/** The buttons that step between sampled stretches, put in the control row. Only there when a run
 * sampled more than one: buttons that cycle a cycle of one say nothing. */
function appendSegmentNav(controls: HTMLElement, count: number): { prev: HTMLButtonElement; next: HTMLButtonElement } {
  const prev = iconButton("btn sm sec seg-step", "◀", "Jump to the previous sampled segment");
  const next = iconButton("btn sm sec seg-step", "▶", "Jump to the next sampled segment");
  const buttons = h("div", "compare-segment-buttons");
  buttons.append(prev, next);
  if (count > 1) controls.append(buttons);
  return { prev, next };
}

/** A glyph-only button, whose tooltip doubles as its accessible name. */
function iconButton(cls: string, glyph: string, label: string): HTMLButtonElement {
  const b = button(cls, glyph);
  b.title = label;
  b.setAttribute("aria-label", label);
  return b;
}

/**
 * Draws a decoded frame onto a pane. `target` is the geometry to draw into when it is not the frame's
 * own: only a downscaled encode has one, and it is the source's size. Whether that redraw
 * interpolates is the viewer's call (see the Downscaled view control); it makes no difference when
 * the frame is already the right size, since then nothing is being resampled.
 */
function drawFrame(
  canvas: HTMLCanvasElement,
  frame: { canvas: HTMLCanvasElement | OffscreenCanvas } | null,
  target?: { width: number; height: number } | null,
): void {
  if (!frame) return;
  const width = target?.width || frame.canvas.width;
  const height = target?.height || frame.canvas.height;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.imageSmoothingEnabled = sampledEncode.upscaleSmoothing;
  ctx.drawImage(frame.canvas, 0, 0, width, height);
}

/**
 * The comparison's own heading, at the rank its host asks for: a host marked `ab-inline` is a block
 * inside the card that ran the encode rather than a card of its own (see encodeTab), so it reads as
 * that card's result, alongside the other headings inside it.
 */
function abHeading(host: HTMLElement): HTMLElement {
  return h(host.classList.contains("ab-inline") ? "h3" : "h2", null, "Side-by-Side");
}

function renderAbResult(host: HTMLElement, vt: TrackInfo, settings: EncodeSettings): void {
  stopActivePlayback?.();
  // The other tab's copy, if it has one, is of an encode whose sinks have just been replaced.
  if (activeHost !== host) displaceActiveHost();
  activeHost = host;
  host.innerHTML = "";
  host.style.display = "block";
  host.append(abHeading(host));

  // `settings` is what the loaded encode was made with, which after a sweep is the winning square's
  // rather than whatever the command builder happens to say.
  const srcWidth = vt.codedWidth ?? 0;
  const srcHeight = vt.codedHeight ?? 0;
  // A downscaled encode is drawn back at the source's geometry, so the two panes stay one
  // coordinate system: the same zoom shows the same part of the frame on each side, and the pixel
  // grid keeps measuring source pixels rather than two different things per pane.
  const downscaled = isDownscale(settings.scale);
  const encSize = scaledDimensions(srcWidth, srcHeight, settings.scale);
  host.append(compareSummaryGrid(settings, srcWidth, srcHeight));

  // The size question is half of what a run is for, so its headline goes above the panes rather
  // than below the controls, where the detail and the caveats follow it.
  const estimate = currentSizeEstimate();
  if (estimate) host.append(h("h3", null, "Estimated Data Savings"), renderSavingsStrip(estimate));

  const shownSeconds = reelSeconds();

  const stage = h("div", "compare-stage");
  /** One side of the comparison at the source's geometry: its label, its canvas, the grid over it. */
  const comparePane = (
    label: HTMLElement,
  ): { pane: HTMLDivElement; canvas: HTMLCanvasElement; grid: HTMLDivElement } => {
    const pane = h("div", "compare-pane");
    const canvas = h("canvas");
    canvas.width = srcWidth;
    canvas.height = srcHeight;
    const grid = h("div", "pixel-grid");
    pane.append(label, canvas, grid);
    pane.style.aspectRatio = `${srcWidth} / ${srcHeight}`;
    return { pane, canvas, grid };
  };
  const { pane: origPane, canvas: origCanvas, grid: origGrid } = comparePane(h("span", "pane-label", "Original"));
  // Read once, with the window: a file loaded later replaces the window as well. An original this
  // browser cannot decode is never asked for a frame, since every request would fail, and failing,
  // would keep the encoded side from drawing too (see drawAt). The pane says why it stays empty.
  const undecodable = state.originalUndecodable;
  if (undecodable) origPane.append(h("div", "pane-undecodable", `No original to show: ${undecodable}.`));
  const encLabel = h(
    "span",
    "pane-label",
    `Encoded (${settings.quality === "custom" ? "CRF " + settings.crf : settings.quality}, ${settings.preset}` +
      (downscaled ? `, ${encSize.width}×${encSize.height}` : "") +
      ")",
  );
  // Restated whenever the view switches, since which of the two is on screen changes what the pane
  // is actually showing you.
  const syncEncLabel = (): void => {
    if (!downscaled) return;
    encLabel.title =
      `Encoded at ${encSize.width}×${encSize.height}, drawn back at ${srcWidth}×${srcHeight} ` +
      (sampledEncode.upscaleSmoothing
        ? `with smoothing, closer to how a player would show it.`
        : `one block per encoded pixel, so nothing is interpolated in.`);
  };
  syncEncLabel();
  const { pane: encPane, canvas: encCanvas, grid: encGrid } = comparePane(encLabel);
  stage.append(origPane, encPane);
  host.append(stage);

  const segments = sampledEncode.abSegments;

  const controls = h("div", "compare-controls");
  // The bar gets a row of its own above the buttons. The ruler under it has to line up with the bar
  // it divides, which means sharing a wrapper, and a wrapper two elements tall in among the buttons
  // would leave the bar itself sitting off the row's centre line, besides which the labels want
  // the width.
  const scrubWrap = h("div", "compare-scrub");
  const scrub = h("input");
  scrub.type = "range";
  scrub.min = "0";
  scrub.max = "1000";
  scrub.value = "0";
  scrub.setAttribute("aria-label", "Playback position across the sampled segments");
  scrubWrap.append(scrub);
  const segmentBands = appendReelRuler(scrubWrap, segments, shownSeconds);
  host.append(scrubWrap);
  const scrubLabel = h("span", "progress-label", "0.00s");
  const playBtn = button("btn sm sec", "Play");
  const zoomBtns = h("div", "zoom-buttons");
  // Wheel zoom is the fast path, but it is unavailable on a trackpad-less mouse or a touch device,
  // so every zoom move is reachable from a button too.
  const zoomOutBtn = iconButton("btn sm sec zoom-step", "−", "Zoom out");
  const zoomInBtn = iconButton("btn sm sec zoom-step", "+", "Zoom in");
  const fitBtn = button("btn sm sec", "Fit");
  const actualBtn = button("btn sm sec", "Actual Size (100%)");
  zoomBtns.append(zoomOutBtn, zoomInBtn, fitBtn, actualBtn);
  controls.append(playBtn);
  const { prev: prevSegBtn, next: nextSegBtn } = appendSegmentNav(controls, segments.length);
  controls.append(scrubLabel, zoomBtns);
  // How the downscaled side is drawn back up is a genuine choice, not a default worth hiding:
  // blocks show exactly which pixels survived, smoothing shows what a player would put on screen.
  // Only offered when something is actually being drawn back up.
  if (downscaled) {
    const viewSelect = h("select", "compare-view-select");
    viewSelect.id = "etUpscaleView";
    viewSelect.setAttribute("aria-label", "How the downscaled encode is drawn");
    for (const [value, label] of [
      ["blocks", "Blocks (nearest)"],
      ["smooth", "Smooth"],
    ]) {
      const opt = h("option", null, label);
      opt.value = value;
      if ((value === "smooth") === sampledEncode.upscaleSmoothing) opt.selected = true;
      viewSelect.append(opt);
    }
    viewSelect.addEventListener("change", () => {
      sampledEncode.upscaleSmoothing = viewSelect.value === "smooth";
      syncEncLabel();
      // Redraw where the playhead already is, so the switch shows on the frame being looked at
      // rather than only on the next one.
      drawFrom(shownAt);
    });
    const viewWrap = h("div", "compare-view");
    viewWrap.append(h("span", "compare-view-label", "Downscaled view"), viewSelect, infoIcon(UPSCALE_VIEW_INFO));
    controls.append(viewWrap);
  }
  host.append(controls);

  if (estimate) host.append(...renderSavingsDetail(estimate));

  const syncZoomButtons = (scale: number): void => {
    zoomOutBtn.disabled = scale <= ZOOM_MIN;
    zoomInBtn.disabled = scale >= ZOOM_MAX;
  };
  const zoomPan = attachSyncedZoomPan(stage, [origCanvas, encCanvas], [origGrid, encGrid], syncZoomButtons);
  zoomOutBtn.addEventListener("click", () => zoomPan.zoomBy(1 / ZOOM_BUTTON_STEP));
  zoomInBtn.addEventListener("click", () => zoomPan.zoomBy(ZOOM_BUTTON_STEP));
  fitBtn.addEventListener("click", () => zoomPan.fit());
  actualBtn.addEventListener("click", () => zoomPan.actualSize());
  syncZoomButtons(zoomPan.state.scale);

  const drawError = h("div", "error-msg");
  drawError.style.display = "none";
  host.append(drawError);

  // How far after an encoded frame's start the original is read: an eighth of a source frame, or of
  // an encoded one at a typed rate above the source's, which is where an encode at a typed rate takes
  // each frame from (see samplingLeadSeconds). At the source's own rate it finds the same frame on a
  // source whose timestamps are exact, and on one whose timestamps were rounded to the millisecond,
  // the frame that starts a hair after the encoded one's start, which is the frame encoded there.
  // Read off the file the run encoded, and the rate it encoded at, as its encodes were.
  const lead = samplingLeadSeconds(state.fps, settings.fps);

  // `relT` is a second of the reel, not of the source: it is turned into a stretch and the start of
  // the encoded frame it falls in there, and the original is read at that start, plus the lead, from
  // where that stretch was cut. That is what keeps the two panes on the same content once the reel
  // has run past the first stretch. Scrubbing and the segment buttons draw through here as playback
  // does, so a paused frame is read at its start too and the two panes agree on it.
  //
  // The frames are the encode's, at the rate its own packets were written at (see
  // AbSegment.frameSeconds), which need not be the source's. When they differ, the encoded side is
  // the one being judged, so each of its frames is shown once and the original is read at the same
  // instants, passing over the source frames the encode dropped (or showing one twice where the
  // encode repeated it).
  const drawAt = async (relT: number): Promise<void> => {
    if (!sampledEncode.originalSink) return;
    // Never out of range: nothing is drawn until a load has put at least one stretch in the window.
    const { index, start } = frameInReel(relT);
    const segment = segments[index];
    const [originalFrame, encodedFrame] = await Promise.all([
      undecodable ? null : sampledEncode.originalSink.getCanvas(segment.window.startSeconds + start + lead),
      segment.sink.getCanvas(start),
    ]);
    drawFrame(origCanvas, originalFrame);
    drawFrame(encCanvas, encodedFrame, downscaled ? { width: srcWidth, height: srcHeight } : null);
    // The message is about a frame that would not draw, so one that does takes it away.
    drawError.style.display = "none";
  };
  /** Says under the panes why a frame did not draw: left alone, the panes keep whatever they last
   * held, which reads as the comparison silently freezing. */
  const showDrawError = (err: unknown): void => {
    drawError.textContent = "Could not draw the comparison: " + errorMessage(err);
    // "block" rather than cleared, as fileLoading.ts shows #errorMsg: the class's own rule hides it.
    drawError.style.display = "block";
  };
  /** Draws a frame from a handler that cannot await it, saying so under the panes if it fails
   * rather than leaving an unhandled rejection. */
  const drawFrom = (relT: number): void => {
    void drawAt(relT).catch((err: unknown) => {
      console.error("[encoding-helper] could not draw the comparison:", err);
      showDrawError(err);
    });
  };

  // The second of the reel the readouts were last put on, which is the one on screen: what Play
  // starts from, the segment buttons step from and a switch of view redraws. Kept rather than read
  // back off the slider, which a browser keeps on its step, a whole thousandth of the reel: 1s into
  // a reel of three 1s stretches, where the second starts, reads back as 0.999s, in the first.
  let shownAt = 0;
  /** Puts every readout on the same second of the reel: the slider (unless it is the thing being
   * dragged), the time beside it, and the band under it that the second falls in. */
  const showTime = (relT: number, moveScrub = true): void => {
    shownAt = relT;
    if (moveScrub) scrub.value = String((relT / shownSeconds) * 1000);
    scrubLabel.textContent = relT.toFixed(2) + "s";
    const { index } = locateInReel(relT);
    // The lit band on the bar is what says which stretch is on screen. Said in words on the slider
    // too, since a screen reader gets nothing from the drawing, the bands themselves sit under it
    // and so can carry no tooltip of their own, and its raw value is a thousandth of a reel.
    const where = `${relT.toFixed(2)}s · ${describeReelPosition(index, segments)}`;
    scrub.setAttribute("aria-valuetext", where);
    scrub.title = where;
    segmentBands.forEach((band, i) => band.classList.toggle("current", i === index));
  };

  // Playback decodes both panes per frame, so it is paced off the wall clock and asks for whichever
  // frame the elapsed time lands on: when decoding cannot keep up it drops frames rather than
  // drifting into slow motion, keeping the two sides on the same timeline.
  let playing = false;
  // The second of the reel playback last started from, and what the clock read then: the reel has
  // run as long since then as the clock has.
  let baseT = 0;
  let baseWall = 0;
  // The second of the reel the loop's pending wake was set for, which is where the next frame or
  // the next stretch starts; null until the loop sets one, and again whenever the reel is started
  // from somewhere else, since then it is a second of the timeline that was left.
  let wakeFor: number | null = null;
  // Bumped on every press of Play, so a loop still awaiting a frame from the run before it neither
  // keeps drawing nor stops the run that replaced it.
  let playRun = 0;
  /** Starts the reel's clock over from `relT`: on Play, on a scrub or a segment jump mid-playback,
   * and when the loop wraps back to the first stretch. */
  const rebase = (relT: number): void => {
    baseT = relT;
    baseWall = performance.now();
    wakeFor = null;
  };
  const stopPlayback = (): void => {
    playing = false;
    playBtn.textContent = "Play";
  };
  stopActivePlayback = stopPlayback;
  const runPlayback = async (run: number): Promise<void> => {
    try {
      // Also ends once the section has left the page, as it does when another file loads: its Pause
      // button goes with it, leaving nothing on screen to stop a loop decoding into unseen panes. A
      // file load or Reset lets go of the stretches before that, leaving the window empty, and a wake
      // in between has no frame to work out.
      while (playing && run === playRun && host.isConnected && sampledEncode.abSegments === segments) {
        // Where the clock has the reel, but never short of the second the timer was set for. Pages
        // that are not cross-origin isolated, which this app does not ask to be, get a coarsened and
        // jittered performance.now(): to about 100 µs in Chrome and about a millisecond in Firefox
        // and Safari. A wake on time for a frame's start could then read a hair short of it, which
        // is the frame before: that frame was asked for a second time and the one the timer was for
        // shown a timer late. So the timer is trusted over the clock, but only ever to move the reel
        // later: a draw slower than a frame leaves the clock ahead of the wake, and the frames it ran
        // past are dropped rather than the reel slowed down to show them.
        let relT = baseT + (performance.now() - baseWall) / 1000;
        if (wakeFor !== null && relT < wakeFor) relT = wakeFor;
        // The reel is every sampled stretch end to end, so this runs through all of them and then
        // back to the first, the way a player set to repeat would: rebasing to 0 keeps the same
        // wall-clock pacing loop running instead of restarting it from Play.
        if (relT >= shownSeconds - STRETCH_END_TOLERANCE) {
          rebase(0);
          relT = 0;
        }
        showTime(relT);
        // Wakes where the stretch on screen starts its next frame (see `frameInReel`). Its frames are
        // a frame apart from its own offset 0, so that is where they change; timed from anywhere
        // else, a wake can sit just short of a frame's end, where rounding the timer up to whole
        // milliseconds carries some wakes into the frame after and not others, skipping one frame
        // and asking for the next twice. A stretch with no length has no next frame to wait for, and
        // not waiting would spin, so that waits a frame.
        //
        // Worked out before the draw rather than after it: a comparison loaded while the draw is
        // waiting on a frame swaps the stretches `frameInReel` reads for ones this loop's `segments`
        // may not have as many of. Nothing has waited since the loop checked it is still the live
        // run, so here the two are still the same. The wake is noted before the draw too, so that a
        // scrub or a segment jump while the frame decodes clears it rather than being written over.
        const { index, offset, next } = frameInReel(relT);
        wakeFor = next > offset ? reelStartOfSegment(index) + next : relT + segments[index].frameSeconds;
        // Timed from where the reel's clock started rather than from the reading above, which the
        // reel second may now be ahead of.
        const nextWall = baseWall + (wakeFor - baseT) * 1000;
        await drawAt(relT);
        const wait = nextWall - performance.now();
        // Rounded up: a timer's delay is whole milliseconds, so 33.3 would wake at 33, a fraction
        // before the next frame. Less a billionth of a millisecond first, so that a whole number
        // floating point left a hair over (100.00000000000006) stays itself: far more than that
        // dust, and far less than a clock reading between milliseconds can leave a wait over a whole
        // one by (16.0000005 at 59.94 fps), which a millionth's leeway rounded down, waking a hair
        // before the frame it was for.
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.ceil(wait - 1e-9)));
      }
    } catch (err) {
      // A frame that will not decode ends playback rather than leaving the button stuck on "Pause".
      console.error("[encoding-helper] playback stopped:", err);
      showDrawError(err);
    } finally {
      if (run === playRun) stopPlayback();
    }
  };
  playBtn.addEventListener("click", () => {
    if (playing) {
      stopPlayback();
      return;
    }
    // Pressing Play with the playhead parked at the end, or within a frame of it, starts the reel
    // over.
    rebase(shownAt >= shownSeconds - segments[segments.length - 1].frameSeconds ? 0 : shownAt);
    playing = true;
    playBtn.textContent = "Pause";
    void runPlayback(++playRun);
  });

  /** Moves the playhead to the start of a sampled stretch, wrapping either way so the buttons walk
   * the same cycle playback does. Mid-playback it moves the playhead rather than stopping. */
  const jumpToSegment = (index: number): void => {
    const wrapped = ((index % segments.length) + segments.length) % segments.length;
    const at = reelStartOfSegment(wrapped);
    if (playing) rebase(at);
    showTime(at);
    drawFrom(at);
  };
  const currentSegment = (): number => locateInReel(shownAt).index;
  prevSegBtn.addEventListener("click", () => jumpToSegment(currentSegment() - 1));
  nextSegBtn.addEventListener("click", () => jumpToSegment(currentSegment() + 1));

  scrub.addEventListener("input", () => {
    // Where the slider was put, as a second of the reel.
    const relT = (parseFloat(scrub.value) / 1000) * shownSeconds;
    // Everything but the slider, which is the thing being dragged.
    showTime(relT, false);
    // Scrubbing mid-playback moves the playhead instead of fighting the loop for the slider.
    if (playing) rebase(relT);
    drawFrom(relT);
  });
  showTime(0);
  drawFrom(0);
}
