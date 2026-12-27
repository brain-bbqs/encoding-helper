// The GOP/keyframe/B-frame structure and the empirical seeking test that measures it, with a
// keyframe-distance-vs-decode-time scatter plot: one card, in the Inspect tab after the atom map
// and before the bitrate and audio cards, since how a file seeks is a consequence of its GOP structure rather than a separate thing to
// go and look at.

import { errorMessage } from "@brain-bbqs/utils";
import { button, h, svgEl } from "@brain-bbqs/ui";
import { badgeEl, dataTable, factGrid, fold, section, teachBox } from "../lib/dom";
import {
  GOP_TEACH,
  gopRunNote,
  keyframesUnmarkedNote,
  keyframesUnstartableNote,
  SEEK_TEST_INTRO,
} from "../lib/explainers";
import { FALLBACK_FPS, fmtMs, NO_VALUE } from "../lib/format";
import { ensureMediabunny } from "../lib/mediabunny";
import { nearestKeyframeAtOrBefore } from "../lib/mp4boxParser";
import { downloadBlob } from "../lib/save";
import { describeAvgGop, gopRange, gopStats, SEEK_TABLE_HEADERS, seekResultRow, seekSummary } from "../lib/seekReport";
import { state, stateGeneration } from "../lib/state";
import type { Badge, FactRow, SeekResult } from "../lib/types";
import { appendAxes, AXIS_STEPS, CHART_WIDTH } from "./chartAxes";
import { clampToField, fieldNumber, progressBar } from "./formControls";

/**
 * How many timestamps a run samples unless the reader says otherwise. Enough of the file to make the
 * scatter a distribution rather than a handful of points, and still a run of a few seconds.
 */
const DEFAULT_SEEK_SAMPLES = 100;

/** The range the Sample Count field offers: enough points for a distribution, few enough to wait for. */
const MIN_SEEK_SAMPLES = 5;
const MAX_SEEK_SAMPLES = 200;

/**
 * The count typed into the field, held to the range it offers (see clampToField). Read as a number,
 * so "1e3" is a thousand (and then the maximum) rather than parseInt's 1; an empty field is the
 * default.
 */
function sampleCount(input: HTMLInputElement): number {
  const typed = parseFloat(input.value);
  if (!Number.isFinite(typed)) return DEFAULT_SEEK_SAMPLES;
  return clampToField(input, Math.round(typed));
}

// The card's title and the seeking test's, which the Full Analysis document heads its matching
// sections with. They live here, with the card, rather than in analysisTab.ts, which imports this
// module.
export const GOP_TITLE = "GOP / Keyframe Structure";
export const SEEK_TEST_TITLE = "Empirical Seeking Test";

/** Whether the file reorders frames, read off its decode and presentation times. */
export function bFramesBadge(): Badge {
  return state.hasBFrames ? { tone: "info", text: "Uses B-frames (cts ≠ dts)" } : { tone: "good", text: "No B-frames" };
}

/** A seeking run's summary figures. */
export function seekSummaryRows(results: SeekResult[]): FactRow[] {
  const { avgDist, avgDecode, maxDecode } = seekSummary(results);
  return [
    { label: "Avg Keyframe Distance", value: avgDist != null ? avgDist.toFixed(3) + " s" : NO_VALUE },
    { label: "Avg Decode Time", value: fmtMs(avgDecode) },
    { label: "Max Decode Time", value: fmtMs(maxDecode) },
  ];
}

/** The GOP card's figures, which the Full Analysis document states as well. */
export function gopRows(): FactRow[] {
  const { gop, avgGop, fps } = gopStats();
  const range = gopRange(gop);
  return [
    { label: "Total Frames", value: state.samples.length.toLocaleString() },
    // A file with no GOPs has no keyframes to count, and no average, shortest or longest GOP, rather
    // than none or one of zero frames: its keyframes are unmarked, or ones no decoder can start on.
    { label: "Keyframes", value: range ? state.gopLengths.length.toLocaleString() : NO_VALUE },
    { label: "Avg GOP", value: range ? describeAvgGop(avgGop, fps) : NO_VALUE },
    { label: "Min / Max GOP", value: range ? `${range.min} / ${range.max} frames` : NO_VALUE },
  ];
}

export function renderGopStructure(panel: HTMLElement): void {
  const gop = state.gopLengths;

  const sec = section(GOP_TITLE);
  sec.append(factGrid(gopRows()));
  const bWrap = h("div");
  bWrap.style.margin = "10px 0";
  bWrap.append(badgeEl(bFramesBadge()));
  sec.append(bWrap);

  if (gop.length > 1) {
    sec.append(renderGopHistogram(gop));
    const note = gopHistogramNote(gop.length);
    if (note) sec.append(h("div", "progress-label", note));
  }
  // Where the histogram goes, what stands in for it: why every GOP figure is a dash.
  if (!gop.length) {
    const note = state.keyframesUnstartable ? keyframesUnstartableNote : keyframesUnmarkedNote;
    sec.append(teachBox(note(!state.originalUndecodable), "🔑"));
  }
  // What a GOP is, under this file's own: the card leads with the measurement, like the others.
  sec.append(teachBox(GOP_TEACH, "🔑"));

  // The seeking test lives in the same card rather than one of its own: what nearest-keyframe
  // distance costs to seek to is the GOP structure's consequence, not a separate finding.
  sec.append(h("h3", null, SEEK_TEST_TITLE));
  // Set as a teach box like every other explanation on the page, rather than as bare body text in
  // its own size.
  sec.append(teachBox(SEEK_TEST_INTRO, "⏱️"));
  const controls = h("div", "row");
  controls.style.marginTop = "10px";
  const { field: nField, input: nInput } = fieldNumber(
    "seekN",
    "Sample Count",
    DEFAULT_SEEK_SAMPLES,
    MIN_SEEK_SAMPLES,
    MAX_SEEK_SAMPLES,
    1,
  );
  controls.append(nField);
  sec.append(controls);
  const runBtn = button("btn", "Run Seeking Test");
  runBtn.id = "runSeekBtn";
  sec.append(runBtn);
  const { wrap: seekProgress, fill: seekFill } = progressBar();
  seekProgress.id = "seekProgress";
  sec.append(seekProgress);
  const seekResultsWrap = h("div", "seek-results");
  seekResultsWrap.id = "seekResultsWrap";
  sec.append(seekResultsWrap);
  panel.append(sec);

  runBtn.addEventListener("click", () => {
    const n = sampleCount(nInput);
    // Shows the count that runs, which is not what was typed when that was out of range.
    nInput.value = String(n);
    void runSeekingTest(runBtn, seekProgress, seekFill, seekResultsWrap, n);
  });
}

/** Bumped by every run, so one still awaiting a decode can tell a newer run has replaced it. */
let latestSeekRun = 0;

async function runSeekingTest(
  btn: HTMLButtonElement,
  progress: HTMLDivElement,
  fill: HTMLDivElement,
  resultsWrap: HTMLDivElement,
  n: number,
): Promise<void> {
  const run = ++latestSeekRun;
  const generation = stateGeneration();
  // A file load or Reset disposes the decoder this run reads from and hands the state to the next
  // file, and a newer run owns the card; a run replaced by any of them writes nothing more, error
  // included, since what it measured or failed at is no longer what is on the page.
  const current = (): boolean => run === latestSeekRun && generation === stateGeneration();
  const errorSlot = document.getElementById("errorMsg");
  btn.disabled = true;
  progress.style.display = "block";
  fill.style.width = "0%";
  resultsWrap.innerHTML = "";
  // The slot is only ever this test's while the tabs are up (a load clears it as it starts), and a
  // failure left standing would sit over this run's results as if they had failed too.
  if (errorSlot) errorSlot.style.display = "none";
  const showFailure = (reason: string): void => {
    if (!errorSlot) return;
    errorSlot.textContent = "Seeking test failed: " + reason;
    errorSlot.style.display = "block";
  };
  try {
    const mb = await ensureMediabunny();
    if (!current()) return;
    if (!state.videoTrack) throw new Error("No video track loaded");
    // Known since the file loaded (see AppState.originalUndecodable): every decode would fail. The
    // page already explains it, so it is said without being logged as an unexpected failure.
    if (state.originalUndecodable) {
      showFailure(state.originalUndecodable);
      return;
    }
    const sink = new mb.CanvasSink(state.videoTrack, { poolSize: 2 });
    const duration = state.duration ?? 0;
    const results: SeekResult[] = [];
    for (let i = 0; i < n; i++) {
      const t = (duration * (i + 0.5)) / n;
      const kf = nearestKeyframeAtOrBefore(state.keyframeTimestampsSec, t);
      const dist = kf != null ? t - kf : null;
      const start = performance.now();
      await sink.getCanvas(t);
      const decodeMs = performance.now() - start;
      if (!current()) return;
      const distFrames = dist != null ? Math.round(dist * (state.fps || FALLBACK_FPS)) : null;
      results.push({ t, kf, dist, distFrames, decodeMs });
      fill.style.width = ((i + 1) / n) * 100 + "%";
    }
    state.seekResults = results;
    renderSeekResults(resultsWrap, results);
  } catch (err) {
    if (!current()) return;
    console.error("[encoding-helper] seeking test failed:", err);
    showFailure(errorMessage(err));
  } finally {
    if (current()) {
      btn.disabled = false;
      progress.style.display = "none";
    }
  }
}

/** The histogram's height and its shortest bar, in px; the stylesheet's `.hist` and `.hist .bar`
 * rules give the same two figures. */
export const HIST_HEIGHT_PX = 90;
export const HIST_MIN_BAR_PX = 2;

/** The gap between each two bars of the histogram, in px; the `.hist` rule in both stylesheets
 * gives the same figure. */
export const HIST_BAR_GAP_PX = 2;

/**
 * The most bars the histogram draws. The bars share the row with HIST_BAR_GAP_PX between each two,
 * so N bars in a row W px wide are (W - HIST_BAR_GAP_PX × (N - 1)) / N px each, and from a few
 * hundred GOPs they have no width left at all. The narrowest the row is drawn, as measured in
 * Chromium at a 375px viewport, is 251px in the Full Analysis preview (269px on the Inspect card,
 * 317px in the saved document), where sixty bars are still about 2.2px each.
 */
export const MAX_GOP_BARS = 60;

/** How many consecutive GOPs each bar of the histogram stands for: one, until there are more GOPs
 * than bars. */
function gopsPerBar(gopCount: number): number {
  return Math.max(1, Math.ceil(gopCount / MAX_GOP_BARS));
}

/**
 * What the histogram's bars stand for, when it is not one GOP each; null when it is. Exported for
 * the Full Analysis document, which adds it to the histogram's caption.
 */
export function gopHistogramNote(gopCount: number): string | null {
  const perBar = gopsPerBar(gopCount);
  return perBar > 1 ? gopRunNote(perBar, gopCount % perBar !== 0) : null;
}

/** A bar's hover text: its GOP's length, or for a run of them, which GOPs and the lengths among them. */
function gopBarTitle(
  first: number,
  count: number,
  { min, max }: { min: number; max: number },
  merged: boolean,
): string {
  // A range always ends above one frame, so only a single length can be one frame.
  const frames = (min === max ? String(max) : `${min}–${max}`) + (max === 1 ? " frame" : " frames");
  if (!merged) return frames;
  const from = (first + 1).toLocaleString();
  const to = (first + count).toLocaleString();
  return (count === 1 ? `GOP ${from}` : `GOPs ${from}–${to}`) + ": " + frames;
}

/**
 * One bar per keyframe interval, tall ones (over 1.5× the average) called out in the warning color
 * since those are the spans a seek lands furthest from a keyframe in. Past MAX_GOP_BARS intervals,
 * one bar per run of consecutive intervals instead, all runs the same length but the last, each
 * drawn and called out by its longest so that an outlier still shows rather than being averaged
 * into its neighbours. Exported for the Full Analysis document; callers skip it below two
 * intervals, where there is no distribution to show.
 */
export function renderGopHistogram(gopLengths: number[]): HTMLDivElement {
  const avgGop = gopLengths.reduce((a, b) => a + b, 0) / gopLengths.length;
  const maxLen = gopRange(gopLengths)?.max ?? 0;
  const perBar = gopsPerBar(gopLengths.length);
  const hist = h("div", "hist");
  for (let first = 0; first < gopLengths.length; first += perBar) {
    const run = gopLengths.slice(first, first + perBar);
    // A run is never empty: it starts inside the list.
    const range = gopRange(run)!;
    const bar = h("div", "bar" + (range.max > avgGop * 1.5 ? " tall" : ""));
    bar.style.height = Math.max(HIST_MIN_BAR_PX, (range.max / maxLen) * HIST_HEIGHT_PX) + "px";
    bar.title = gopBarTitle(first, run.length, range, perBar > 1);
    hist.append(bar);
  }
  return hist;
}

function renderSeekResults(wrap: HTMLDivElement, results: SeekResult[]): void {
  wrap.append(factGrid(seekSummaryRows(results)));

  const scatter = renderSeekScatter(results);
  if (scatter) wrap.append(scatter);

  // The summary figures and the scatter above are what a run is read for; a hundred sampled
  // timestamps of raw rows underneath them would bury the next section, so the table folds away
  // behind a bar, like the output console and the sweep settings. The export button sits where the
  // row count used to, on the right of that bar, rather than inside the folded body: it should be
  // reachable without opening the table it exports.
  const { wrap: tableFold, note: tableNote, body: tableBody } = fold("Sampled timestamps");
  const exportBtn = button("btn sec sm", "Export table (TSV)");
  // Stops the click from also toggling the <details> open, which it would otherwise do as it
  // bubbles up through the summary bar.
  exportBtn.addEventListener("click", (e) => {
    e.preventDefault();
    downloadBlob(seekResultsTsv(results), "seek-test.tsv");
  });
  // The bar's note slot, which its auto margin pushes to the right.
  tableNote.append(exportBtn);
  tableBody.append(dataTable(SEEK_TABLE_HEADERS, results.map(seekResultRow)));
  wrap.append(tableFold);
}

/** The sampled-timestamps table as a TSV blob, same rows and column order as the on-screen table,
 * for a reader who wants the raw run in a spreadsheet rather than scrolled through in the browser.
 * Tab-separated rather than comma-separated: none of the fields can carry a tab, so it needs no
 * quoting rules the way a comma-separated file would over a decimal that never uses one anyway. */
function seekResultsTsv(results: SeekResult[]): Blob {
  const header = [
    "Timestamp (s)",
    "Nearest keyframe <= t (s)",
    "Distance (s)",
    "Distance (frames)",
    "Decode time (ms)",
  ];
  const rows = results.map((r) => [
    r.t.toFixed(3),
    r.kf != null ? r.kf.toFixed(3) : "",
    r.dist != null ? r.dist.toFixed(3) : "",
    r.distFrames != null ? String(r.distFrames) : "",
    r.decodeMs.toFixed(3),
  ]);
  const tsv = [header, ...rows].map((row) => row.join("\t")).join("\n") + "\n";
  return new Blob([tsv], { type: "text/tab-separated-values" });
}

// Scatter plot: keyframe distance (x) vs. decode time (y), one point per sampled timestamp. A
// single series, so no legend is needed: the section title and axis labels already say what's
// plotted. Exported so the Full Analysis document plots the same run rather than only tabulating it.
export function renderSeekScatter(results: SeekResult[]): SVGSVGElement | null {
  const pts = results.filter((r): r is SeekResult & { dist: number } => r.dist != null);
  if (pts.length < 2) return null;
  const W = CHART_WIDTH;
  const H = 280;
  const ML = 56;
  const MR = 16;
  const MT = 16;
  const MB = 40;
  const plotW = W - ML - MR;
  const plotH = H - MT - MB;
  const maxX = Math.max(...pts.map((r) => r.dist)) * 1.08 || 1;
  const maxY = Math.max(...pts.map((r) => r.decodeMs)) * 1.08 || 1;
  const xScale = (x: number): number => ML + (x / maxX) * plotW;
  const yScale = (y: number): number => MT + plotH - (y / maxY) * plotH;

  const svg = svgEl("svg", {
    viewBox: `0 0 ${W} ${H}`,
    class: "seek-scatter",
    role: "img",
    "aria-label": "Scatter plot of keyframe distance versus decode time, one point per sampled timestamp",
  });

  appendAxes(
    svg,
    { H, ML, MT, plotW, plotH },
    {
      xTick: (i) => ((maxX * i) / AXIS_STEPS).toFixed(2),
      yTick: (i) => String(Math.round((maxY * i) / AXIS_STEPS)),
      xTitle: "Keyframe distance (s)",
      yTitle: "Decode time (ms)",
    },
  );

  pts.forEach((r) => {
    const cx = xScale(r.dist);
    const cy = yScale(r.decodeMs);
    const g = svgEl("g");
    const title = svgEl("title");
    title.textContent = `t=${r.t.toFixed(2)}s  ·  distance=${r.dist.toFixed(3)}s  ·  decode=${r.decodeMs.toFixed(1)}ms`;
    g.append(title);
    g.append(svgEl("circle", { cx, cy, r: 12, fill: "transparent" }));
    g.append(svgEl("circle", { class: "pt", cx, cy, r: 5, "stroke-width": 2 }));
    svg.append(g);
  });
  return svg;
}
