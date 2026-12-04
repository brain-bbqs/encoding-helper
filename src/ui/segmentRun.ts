// Encoding a few sampled stretches of the loaded video with ffmpeg.wasm, shared by the two tabs that
// do it: the single run under Reencode with FFmpeg, which encodes at whatever the command builder
// currently says, and the sweep under Compare Quality, which encodes the same stretches once per
// combination.
//
// Both are the same job (cut a handful of seconds out of the file, encode them, measure what they
// came to), so both are run from here rather than from one tab that the other borrows from. What is
// left in each tab is the controls it offers and what it does with the result.

import { errorMessage } from "@brain-bbqs/utils";
import { fetchFile } from "@ffmpeg/util";
import { buildCutArgs, buildFfmpegArgs } from "../lib/cliCommand";
import { coreDecodeRefusal } from "../lib/coreCodecs";
import { button, h } from "@brain-bbqs/ui";
import { RunStopped, stopEncoderRun, throwIfStopped, type EncoderRun } from "../lib/encoderRun";
import { parseFfmpegTimeSeconds, type FfmpegWorker } from "../lib/ffmpegEngine";
import { drainWithPool, ffmpegPool, poolSizeFor } from "../lib/ffmpegPool";
import { ensureMediabunny } from "../lib/mediabunny";
import { firstKeyframeFromZero, snapToKeyframe } from "../lib/mp4boxParser";
import { extOf } from "../lib/save";
import { windowsForRun } from "../lib/sizeEstimate";
import { currentVideoInfo, sampledEncode, state, videoTrackInfo } from "../lib/state";
import type { CliState, SampleWindow } from "../lib/types";
import {
  clampToField,
  clearLog,
  fieldNumber,
  logConsole,
  logLine,
  progressBar,
  resetProgressFill,
} from "./formControls";

/**
 * Says in `note` why the loaded video cannot be encoded in the browser at all (see
 * coreDecodeRefusal), and whether it did. Each way into an encode asks before it takes the encoder,
 * so a refused one loads no core and reads none of the file; the tabs ask as they are drawn too, so
 * the reason is there before anything is pressed.
 */
export function refuseUndecodableSource(note: HTMLElement): boolean {
  const refusal = coreDecodeRefusal(videoTrackInfo());
  if (refusal) note.textContent = refusal;
  return refusal != null;
}

/** The controls a run drives: its buttons, its bar, the line under it and its console. */
export interface RunUi {
  runButton: HTMLButtonElement;
  /** Puts the run button back to what pressing it would do now, which the last run may have
   * changed: a sweep that left squares unmeasured turns it into the button that runs those. */
  syncRunAction: () => void;
  stopButton: HTMLButtonElement;
  progress: HTMLDivElement;
  /** The bar's fill, which the run advances. */
  fill: HTMLDivElement;
  note: HTMLDivElement;
  log: HTMLDivElement;
}

/**
 * The most stretches one run will encode.
 *
 * Ten of them at the ten-second maximum is a hundred seconds of encoding per setting, which on a
 * single-threaded in-browser core is already a long wait; past that the projection is barely
 * improving anyway, since the band narrows with √n.
 */
const MAX_SEGMENTS = 10;

/** The source file's bytes, read once and passed down a sweep rather than re-read per combination. */
interface SourceBytes {
  name: string;
  data: Uint8Array;
}

/** The longest stretch worth asking for on the loaded file: ten seconds, or the file when shorter. */
function maxSampleDuration(): number {
  return Math.max(1, Math.min(10, state.duration || 10));
}

/**
 * The two fields the Compare Quality sweep asks for: how long a stretch is, and how many of them.
 *
 * Only that tab builds them; the Reencode tab's stretch has a fixed length (SAMPLE_SECONDS). When
 * the state moves under them, `syncSampleFields` puts them back in step instead of leaving them to
 * disagree until the next run.
 */
export function sampleFields(idPrefix: string): HTMLDivElement {
  const maxDuration = maxSampleDuration();
  sampledEncode.duration = Math.min(Math.max(1, sampledEncode.duration || 3), maxDuration);
  const row = h("div", "row compare-grid");
  const { field: durationField, input: duration } = fieldNumber(
    idPrefix + "Duration",
    "Duration (s)",
    sampledEncode.duration,
    1,
    maxDuration,
    0.5,
  );
  const { field: segmentsField, input: segments } = fieldNumber(
    idPrefix + "Segments",
    "Segments",
    sampledEncode.segments,
    1,
    MAX_SEGMENTS,
    1,
  );
  duration.classList.add("sample-duration");
  segments.classList.add("sample-segments");
  duration.addEventListener("input", () => {
    // Held to the field's range as it is typed, as the segment count is, rather than only once the
    // tab is next drawn: a sweep run before then sampled stretches of whatever had been typed.
    sampledEncode.duration = clampToField(duration, parseFloat(duration.value) || 1);
    syncSampleFields(duration);
  });
  segments.addEventListener("input", () => {
    const asked = parseInt(segments.value, 10);
    sampledEncode.segments = Math.min(MAX_SEGMENTS, Math.max(1, Number.isFinite(asked) ? asked : 1));
    syncSampleFields(segments);
  });
  row.append(durationField, segmentsField);
  return row;
}

/** Puts the sample fields back to what the state says (the Compare tab holds the only copy), leaving
 * the one being typed in alone so a half-typed number is not rewritten under the cursor. */
export function syncSampleFields(except?: HTMLElement | null): void {
  document.querySelectorAll<HTMLInputElement>("input.sample-duration").forEach((input) => {
    if (input !== except) input.value = String(sampledEncode.duration);
  });
  document.querySelectorAll<HTMLInputElement>("input.sample-segments").forEach((input) => {
    if (input !== except) input.value = String(sampledEncode.segments);
  });
}

/**
 * The run button, Stop beside it, the bar, the line under it and the console, as one block.
 *
 * `label` says what pressing the run button would do, and is asked again by `syncRunAction`
 * whenever a run may have changed that.
 */
export function runControls(label: () => string): { nodes: HTMLElement[]; ui: RunUi } {
  const buttons = h("div", "compare-run-buttons");
  const runButton = button("btn", label());
  const stopButton = button("btn sec", "Stop");
  stopButton.style.display = "none";
  buttons.append(runButton, stopButton);
  const { wrap: progress, fill } = progressBar();
  const note = h("div", "progress-label");
  const { wrap: logWrap, log } = logConsole();
  const ui: RunUi = {
    runButton,
    stopButton,
    progress,
    fill,
    note,
    log,
    syncRunAction: () => {
      runButton.textContent = label();
    },
  };
  stopButton.addEventListener("click", () => requestStop(ui));
  return { nodes: [buttons, progress, note, logWrap], ui };
}

/** Calls `start` on every press of the run button, for both tabs. */
export function onRunPress(ui: RunUi, start: () => Promise<void>): void {
  ui.runButton.addEventListener("click", () => {
    // Disabled here as well as by the run itself, so a second click cannot land in the gap before
    // the run has started.
    ui.runButton.disabled = true;
    // A run puts the button back itself when it ends; this is for the presses that never start
    // one: a sweep with nothing ticked to sweep, or a press refused because another run has the
    // encoder, which says so in the note and leaves the button to be pressed again.
    void start().finally(() => {
      ui.runButton.disabled = false;
      ui.syncRunAction();
    });
  });
}

/** The file's bytes, as ffmpeg.wasm wants them. Read per run rather than cached: a whole video held
 * in memory between runs is a large thing to keep for a button that may never be pressed again. */
async function readSource(): Promise<SourceBytes> {
  if (!state.source) throw new Error("No video loaded");
  return { name: state.source.name, data: await fetchFile(state.file ?? state.source.url ?? undefined) };
}

/** What the source is called inside the core's filesystem, keeping its extension so ffmpeg can
 * still tell what it is being handed. */
function inputNameFor(source: SourceBytes): string {
  return "et_in" + extOf(source.name);
}

/** The stretches the next run covers: the last run's where they still fit what the fields ask for
 * (see windowsForRun), each snapped to a keyframe so it can be cut out by copy. A file with no
 * keyframe to start one on (no keyframe table, or every keyframe before zero) keeps the unsnapped
 * starts, and the old whole-file trim is used. */
export function runWindows(): SampleWindow[] {
  return windowsForRun(
    sampledEncode.sampled,
    state.duration ?? 0,
    sampledEncode.duration,
    sampledEncode.segments,
    cutStart,
  );
}

/** Where a stretch asked to start at `seconds` starts once it is snapped to what the loaded file can
 * be cut at (see snapToKeyframe). */
export function cutStart(seconds: number): number {
  return snapToKeyframe(state.keyframeTimestampsSec, seconds);
}

/** Whether stretches can be cut out of the source ahead of encoding them. Needs a keyframe at or
 * after zero to start them on: without one a copy-cut lands wherever ffmpeg's own seek decides, which
 * the A/B window's original side would then be misaligned against, and a keyframe an edit list puts
 * before zero takes the frames it never shows into the cut with it. Which of the two a run does
 * changes the command its stretches are encoded with (see encodeSegment), so the measurement cache
 * asks it too. */
export function canCutSnippets(): boolean {
  return firstKeyframeFromZero(state.keyframeTimestampsSec) != null;
}

/**
 * What one cut stretch is called in the core's filesystem.
 *
 * Named for the loaded file and the seconds it holds, so a later run over the same stretch finds it
 * already there, and a different video can never be handed one of the last one's cuts. Read off the
 * loaded source rather than off any bytes in hand, so the name is the same whether or not the file
 * has been fetched yet, which is what lets a run decide it needs no fetch at all.
 */
function snippetName(window: SampleWindow): string {
  const source = state.source;
  const stamp = `${window.startSeconds.toFixed(3)}_${window.seconds.toFixed(3)}`;
  return `et_snip_${hashName(`${source?.name ?? ""}:${source?.size ?? 0}`)}_${stamp}.mp4`;
}

/** A short, stable id for a file, so two different videos cannot share a cut stretch's name. */
function hashName(text: string): string {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

/**
 * Cuts every stretch out of the source once, so the encodes that follow read a few hundred KB each
 * instead of the whole video.
 *
 * This is the difference between a sweep that decodes the file from the beginning for every square
 * and one that does not. The cut itself is `-c copy`, so no decoding happens at all, and `-ss`
 * ahead of `-i` seeks rather than reading forward. Cuts already in the filesystem are left alone,
 * which is what lets a second run at another CRF start encoding immediately, and why a remote
 * source is not fetched again for it.
 */
async function ensureSnippets(
  run: EncoderRun,
  windows: SampleWindow[],
  workers: FfmpegWorker[],
  ui: RunUi,
): Promise<{ names: string[]; data: Uint8Array[] }> {
  const cutter = workers[0];
  // Named before the file is read, for the file the read is of, so the stretches cut out of it are
  // filed under its name and never under whichever file is loaded by the time they are cut.
  const names = windows.map(snippetName);
  const source = await sourceForWindows(names, cutter);
  if (source) await cutSnippets(run, windows, names, source, cutter, ui);
  // Read out of the core and kept for the run. Every core encodes from its own filesystem, so each
  // needs the cuts anyway; holding them here as well is what lets a core that was replaced (after a
  // crash, or a run ffmpeg exited non-zero from, so with an empty filesystem) be handed them again
  // instead of failing every square it is given afterwards. They are a few hundred KB apiece, which
  // is the whole reason a pool is affordable: a copy of the video per core would not be.
  //
  // Checked before each read: the source's delete that ends the cuts resolves even when a stop has
  // closed the core meanwhile, so the first read is where a stop landing then is caught, and a stop
  // landing during a read fails that read itself.
  const data: Uint8Array[] = [];
  for (const name of names) {
    throwIfStopped(run);
    data.push(await cutter.readFile(name));
  }
  return { names, data };
}

async function cutSnippets(
  run: EncoderRun,
  windows: SampleWindow[],
  names: string[],
  source: SourceBytes,
  cutter: FfmpegWorker,
  ui: RunUi,
): Promise<void> {
  const inputName = inputNameFor(source);
  try {
    for (let i = 0; i < windows.length; i++) {
      const window = windows[i];
      const name = names[i];
      throwIfStopped(run);
      if (cutter.has(name)) continue;
      ui.note.textContent = "Cutting the sampled video out of the source…";
      await cutter.ensureInput(inputName, source.data);
      const args = buildCutArgs(window, state.keyframeTimestampsSec, state.keyframeSeekTimesSec, inputName, name);
      cutter.setHandlers((msg) => logLine(ui.log, msg, "info"), null);
      logLine(ui.log, "$ ffmpeg " + args.join(" "), "success");
      await cutter.runToFile(args, name);
    }
  } finally {
    // Its name says only what type of file it is, so a source left behind would be cut in place of
    // the next file of that type. A cut ffmpeg refused has already replaced the core, filesystem and
    // all (see execToEnd in ffmpegEngine), which leaves this nothing to delete.
    await cutter.deleteFile(inputName);
  }
}

/** The source the cut stretches `names` are cut from, or null when every one of them is already in
 * the filesystem, which is the case that spares a remote file from being downloaded again. */
async function sourceForWindows(names: string[], cutter: FfmpegWorker): Promise<SourceBytes | null> {
  if (!state.source) throw new Error("No video loaded");
  if (names.every((name) => cutter.has(name))) return null;
  return await readSource();
}

/**
 * Encodes one already-cut stretch at `cliState` and hands back the result.
 *
 * Shared by both tabs, so a matrix square and a single run are the same encode over the same
 * seconds. `input` is the stretch `window` cut out beforehand where the container allowed it
 * (`preCut`), and the whole video otherwise, in which case the trim is done here as it always was.
 */
async function encodeSegment(
  cliState: CliState,
  input: { name: string; data: Uint8Array; window: SampleWindow; preCut: boolean },
  worker: FfmpegWorker,
  ui: RunUi,
  onFraction: (fraction: number) => void,
): Promise<Blob> {
  const info = currentVideoInfo();
  if (!info) throw new Error("No video track loaded");
  // A core that crashed part-way through a sweep, or ran a square ffmpeg exited non-zero from, was
  // replaced and comes back empty, so what it reads is checked here rather than once before the run:
  // without this, one square failing on a core failed every later square that core was handed, for
  // a missing input rather than for anything wrong with the settings. A core that still holds the
  // file does nothing.
  // Stopping the run meanwhile fails the write, or the load before it, as it fails the encode.
  await worker.ensureInput(input.name, input.data);
  // Named per core: two of them writing "et_out.mp4" would be one filesystem each, but the name is
  // also what the log shows, and a shared one would read as the same encode running twice.
  const outputName = `et_out_${worker.id}.mp4`;
  // A cut stretch's video is moved back to start at zero, where the window says the stretch starts
  // (see FfmpegArgsOptions.startVideoAtZero). Left where the cut put it, just after its audio, a gap
  // of half a frame or more was filled by repeating the first frame, which put every later one a
  // frame late, and a typed rate was counted from before the stretch's first frame.
  const args = buildFfmpegArgs(cliState, info, input.name, outputName, { startVideoAtZero: input.preCut });
  // The stretch's own seconds, cut or trimmed, rather than the Compare tab's Duration field: the
  // Reencode tab's stretch is a fixed length whatever the field says, and a bar measured against
  // the field stopped part-way and then jumped to full.
  const length = input.window.seconds;
  if (!input.preCut) {
    // Trim after -i (not before) so the cut is frame-accurate rather than snapped to the nearest
    // preceding keyframe: the two sides need to show the same content, not just start "close
    // enough". Only reached when the stretch could not be cut out beforehand.
    const iIdx = args.indexOf("-i");
    args.splice(iIdx + 2, 0, "-ss", String(input.window.startSeconds), "-t", String(input.window.seconds));
  }
  worker.setHandlers((msg) => {
    logLine(ui.log, prefixed(worker, msg), "info");
    // Progress is taken from the status lines rather than from the core's own progress events,
    // which are a fraction of the whole input: a 3-second segment of a 30-second file would
    // creep to 10% and stop there, looking like it gave up rather than finished.
    const at = parseFfmpegTimeSeconds(msg);
    if (at == null || !(length > 0)) return;
    onFraction(Math.min(1, Math.max(0, at / length)));
  }, null);
  logLine(ui.log, prefixed(worker, "$ ffmpeg " + args.join(" ")), "success");
  const { data } = await worker.run(args, outputName);
  return new Blob([data], { type: "video/mp4" });
}

/**
 * Readies everything a run encodes from: the stretches, and a file per stretch to read.
 *
 * Where the container gives up a keyframe to start them on (see canCutSnippets), each stretch is cut
 * out once with a stream copy and every encode reads that instead of the whole video. Where it does
 * not, the whole video goes in and each encode trims it itself, which is what the tab did before any
 * of this.
 */
export async function prepareRun(
  run: EncoderRun,
  windows: SampleWindow[],
  workers: FfmpegWorker[],
  ui: RunUi,
): Promise<RunInputs> {
  // Checked before the source is read, which for a URL is a full download, so that a run already
  // stopped reads none of it. Its callers check before they get here, or have just loaded a core,
  // which a stop fails, so this is the backstop for a caller that does not.
  throwIfStopped(run);
  if (canCutSnippets()) {
    const { names, data } = await ensureSnippets(run, windows, workers, ui);
    return { windows, names, data, preCut: true };
  }
  // Nothing to cut, so every core needs the whole video. The first is given it here; any other core
  // the caller passed is written its own copy when it takes a stretch (see encodeSegment).
  const source = await readSource();
  throwIfStopped(run);
  const inputName = inputNameFor(source);
  await workers[0].ensureInput(inputName, source.data);
  return {
    windows,
    names: windows.map(() => inputName),
    data: windows.map(() => source.data),
    preCut: false,
    wholeFileOn: workers,
  };
}

/** Prefixes a log line with which core it came from, once there is more than one to tell apart. */
function prefixed(worker: FfmpegWorker, message: string): string {
  return worker.id === 0 ? message : `[core ${worker.id}] ${message}`;
}

/** What one run encodes: the stretches it covers and the file in the core holding each. */
export interface RunInputs {
  windows: SampleWindow[];
  /** One filename per window: a stretch cut out beforehand, or the whole video for every one of
   * them when the container did not allow cutting. */
  names: string[];
  /** The bytes behind each name, held for the length of the run so a core that was replaced
   * mid-run can be given its inputs back. */
  data: Uint8Array[];
  /** Whether those names are cut stretches (so no trim is needed) or the source itself. */
  preCut: boolean;
  /** The cores that may be given the whole video when there was no cutting: the first up front, any
   * other once it takes a stretch. Every one of them drops it once the run is over. */
  wholeFileOn?: FfmpegWorker[];
}

/**
 * Encodes every sampled stretch at `cliState` and reports what they came to together.
 *
 * All of them are kept, in the order they were sampled: the size question is answered by the bytes
 * added up, and the A/B window plays the stretches one after another, so the eye judges the same
 * spread of the file the projection was taken over rather than whichever stretch happened to be
 * first.
 *
 * Given more than one core, the stretches encode side by side on them. A sweep hands one core in,
 * since its cores are already busy with the other squares.
 */
export async function encodeWindows(
  run: EncoderRun,
  cliState: CliState,
  inputs: RunInputs,
  workers: FfmpegWorker[],
  ui: RunUi,
  onProgress: (fraction: number) => void,
): Promise<{ blobs: Blob[]; bytes: number; measured: SampleWindow[] }> {
  const windows = inputs.windows;
  // Indexed rather than pushed, since the cores finish in whatever order they finish: the A/B
  // window plays the stretches in the order they were sampled, not the order they came back in.
  const blobs = new Array<Blob | null>(windows.length).fill(null);
  const measured = new Array<SampleWindow | null>(windows.length).fill(null);
  const fractions = new Array<number>(windows.length).fill(0);
  const report = (): void => onProgress(fractions.reduce((sum, f) => sum + f, 0) / windows.length);

  await drainWithPool(
    windows.map((w, i) => ({ window: w, index: i })),
    workers,
    async ({ window, index }, worker) => {
      const blob = await encodeSegment(
        cliState,
        { name: inputs.names[index], data: inputs.data[index], window, preCut: inputs.preCut },
        worker,
        ui,
        (fraction) => {
          fractions[index] = fraction;
          report();
        },
      );
      fractions[index] = 1;
      report();
      blobs[index] = blob;
      let seconds = window.seconds;
      try {
        const measuredSeconds = await segmentDuration(blob);
        if (measuredSeconds > 0) seconds = measuredSeconds;
      } catch {
        // The projection falls back to the requested length; the encode itself is still good.
      }
      measured[index] = { startSeconds: window.startSeconds, seconds };
    },
    () => run.stopped,
  );

  throwIfStopped(run);
  if (!blobs.length || !allFilled(blobs) || !allFilled(measured)) throw new Error("No segment of video to encode");
  return { blobs, bytes: blobs.reduce((sum, b) => sum + b.size, 0), measured };
}

/** Whether every slot of a list filled in by index was filled. A drain that ran to the end with no
 * stop fills every one, so this narrows the type rather than catching a run that came back short. */
function allFilled<T>(list: (T | null)[]): list is T[] {
  return list.every((item) => item != null);
}

/**
 * The encoded segment's own playback length, which the size projection is taken over.
 *
 * Disposed on the way out: a default sweep measures 120 of these, and an Input left open holds the
 * blob and whatever the browser gave it to read the blob with. Leaked by the hundred, the browser
 * eventually refuses to decode anything at all.
 */
async function segmentDuration(blob: Blob): Promise<number> {
  const mb = await ensureMediabunny();
  const input = new mb.Input({ source: new mb.BlobSource(blob), formats: mb.ALL_FORMATS });
  try {
    return await input.computeDuration();
  } finally {
    input.dispose();
  }
}

/**
 * Drops the whole-video copies a run needed, keeping any cut stretches.
 *
 * The video is the size of the file and there is no telling when another run wants it; the cut
 * stretches are a few hundred KB and are exactly what the next run over the same seconds needs, so
 * they stay. A run that cut its stretches has already dropped the source it cut them from.
 *
 * Every core that was given the video drops it, not only the first: its name says only what type
 * of file it is, so a core left holding one would hand it to the next such file's run in place of
 * that file.
 */
export async function dropWholeFileInput(inputs: RunInputs | null): Promise<void> {
  if (!inputs || inputs.preCut) return;
  const name = inputs.names[0];
  // All at once rather than one after another, so every delete is sent while the run calling this
  // still holds the encoder, and none reaches a core the next file's run has started on.
  await Promise.all((inputs.wholeFileOn ?? []).filter((w) => w.has(name)).map((w) => w.deleteFile(name)));
}

/**
 * The pool `run` will encode on, every core of which a Stop of it terminates.
 *
 * Each core logs to `ui`'s console from here on, before any of them loads: the first core's load is
 * what downloads the core on a fresh page, and the notice saying so goes out through that core's
 * handler as the download starts, which unbound (or still bound to an earlier run) left this run's
 * console empty through a download of tens of megabytes.
 */
export function acquireWorkers(run: EncoderRun, taskCount: number, ui: RunUi): FfmpegWorker[] {
  const workers = ffmpegPool(poolSizeFor(taskCount));
  for (const worker of workers) {
    run.workers.add(worker);
    worker.setHandlers((msg) => logLine(ui.log, prefixed(worker, msg), "info"), null);
  }
  return workers;
}

/** Stops the run holding the encoder (see stopEncoderRun), the one this button was shown for. */
function requestStop(ui: RunUi): void {
  if (!stopEncoderRun()) return;
  ui.stopButton.disabled = true;
  ui.note.textContent = "Stopping…";
}

/** Readies the progress bar and console for `run`, and hands back the bar's fill. */
export function startRunUi(ui: RunUi, run: EncoderRun): HTMLDivElement {
  ui.runButton.disabled = true;
  // Offered by both tabs' runs: a sweep encodes several stretches for every square, and even the one
  // stretch of a single run can take long enough to want out of. Not for a run taken as one that
  // cannot be stopped, since the note refusing other runs meanwhile does not offer it either.
  ui.stopButton.style.display = run.stoppable ? "" : "none";
  ui.stopButton.disabled = false;
  resetProgressFill(ui.progress, ui.fill);
  clearLog(ui.log);
  return ui.fill;
}

/** Hands the run's controls back once it has ended. */
export function endRunUi(ui: RunUi): void {
  ui.runButton.disabled = false;
  ui.syncRunAction();
  ui.stopButton.style.display = "none";
}

export function reportRunFailure(run: EncoderRun, err: unknown, ui: RunUi): void {
  // Nothing to show the length of, so the bar goes rather than freezing wherever it stopped.
  ui.progress.style.display = "none";
  // Stopping terminates the cores, so the call in flight rejects with the library's own message
  // rather than with RunStopped; once the run is stopped, whatever it ended on is that stop.
  if (err instanceof RunStopped || run.stopped) {
    ui.note.textContent = "Stopped.";
    return;
  }
  console.error("[encoding-helper] encode run failed:", err);
  const message = errorMessage(err);
  ui.note.textContent = "Failed: " + message;
  logLine(ui.log, message, "error");
}
