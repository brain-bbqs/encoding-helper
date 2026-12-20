import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cutInputs } from "../fixtures/runInputs";
import { AV1_REFUSAL, AV1_TRACK, resetCliDefaults, VIDEO_TRACK } from "../fixtures/state";
import { encoderBusy, RunStopped } from "../../src/lib/encoderRun";
import type { FfmpegWorker } from "../../src/lib/ffmpegEngine";
import { SAMPLE_SECONDS } from "../../src/lib/sampleTimeline";
import { cli, sampledEncode, state } from "../../src/lib/state";
import { describeCodec } from "../../src/lib/codecKb";
import type { SampleWindow, TrackInfo } from "../../src/lib/types";
import type { loadEncodedIntoAB } from "../../src/ui/abPanel";
import type { encodeWindows, prepareRun } from "../../src/ui/segmentRun";
import { deferred, flush, type Deferred } from "./helpers/async";

/** What the faked run was handed, and the hooks a test uses to settle its encode by hand. */
const run = vi.hoisted(() => ({
  prepareRun: vi.fn<typeof prepareRun>(),
  encodeWindows: vi.fn<typeof encodeWindows>(),
  loadEncodedIntoAB: vi.fn<typeof loadEncodedIntoAB>(),
  /** The one core the faked pool hands out, which only has to load. */
  worker: { load: vi.fn(() => Promise.resolve()) },
}));

// The A/B window decodes with mediabunny, which is not what a run of the builder's command is about
// here: what matters is what the run hands it.
vi.mock("../../src/ui/abPanel", () => ({
  onAbDisplaced: () => {},
  loadEncodedIntoAB: run.loadEncodedIntoAB,
}));

// The cutting and encoding are ffmpeg.wasm's, tested in segmentRun's own file; what this tab adds
// is the run around them, so those two steps and the pool they need are faked and the rest is real.
vi.mock("../../src/ui/segmentRun", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/ui/segmentRun")>()),
  acquireWorkers: () => [run.worker as unknown as FfmpegWorker],
  prepareRun: run.prepareRun,
  encodeWindows: run.encodeWindows,
}));

const { renderCompareTab } = await import("../../src/ui/compareTab");
const { renderEncodeTab } = await import("../../src/ui/encodeTab");
const realRun = await vi.importActual<typeof import("../../src/ui/segmentRun")>("../../src/ui/segmentRun");

/** The 16-bit PCM a MOV carries, as mediabunny describes it. */
const PCM_TRACK: TrackInfo = {
  kind: "audio",
  codec: "pcm-s16",
  codecString: "pcm-s16",
  codecInfo: describeCodec("pcm-s16", "pcm-s16"),
  packetRate: 8000,
  bitrate: 128_000,
  sampleRate: 8000,
  channels: 1,
};

/** One loaded 20-second file, as the tabs read it from the state. */
function loadClip(format = "MP4"): void {
  state.tracks = [VIDEO_TRACK];
  state.duration = 20;
  state.fps = 30;
  state.format = format;
}

/** The tab, rendered over `loadClip`'s file, in a panel already in the document, as the app's own
 * panels are. */
function renderTab(format = "MP4"): HTMLElement {
  loadClip(format);
  const panel = document.createElement("div");
  document.body.append(panel);
  renderEncodeTab(panel);
  return panel;
}

beforeEach(() => {
  document.body.innerHTML = "";
  resetCliDefaults();
});

describe("renderEncodeTab", () => {
  it("renders nothing without a video track", () => {
    state.tracks = [];
    const panel = document.createElement("div");
    renderEncodeTab(panel);
    expect(panel.children).toHaveLength(0);
  });

  it("builds the command live from the fields above it", () => {
    const panel = renderTab();
    expect(command(panel)).toContain("-crf 25");
    pick(panel, "cliQuality", "low");
    expect(command(panel)).toContain("-crf 32");
  });

  // Trying one setting on a few seconds moved here from Compare Quality, where it sat beside a
  // sweep it had nothing to do with; here it is a run of the command directly above it.
  it("offers a run of the built command over one fixed stretch", () => {
    const panel = renderTab();
    // The length and the count are fixed, so the fields the sweep sets them with are not on the page
    // at all, under whatever ids: where the stretch comes from is the only question, and the track
    // below asks it.
    expect(panel.querySelector(".sample-duration")).toBeNull();
    expect(panel.querySelector(".sample-segments")).toBeNull();
    expect(panel.querySelector(".compare-run-buttons button")!.textContent).toBe("Run Comparison");
  });

  it("puts a track across the whole recording to pick that stretch with", () => {
    const panel = renderTab();
    const band = panel.querySelector<HTMLElement>(".sample-band")!;
    // Three seconds of a twenty-second file, drawn to scale.
    expect(band.style.width).toBe("15%");
    expect(band.style.left).toBe("0%");
    expect(panel.querySelectorAll(".sample-tick-label").length).toBeGreaterThan(1);

    band.focus();
    band.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    expect(sampledEncode.sampleStart).toBe(10);
    expect(band.style.left).toBe("50%");

    // The window keeps its length at the end of the file rather than being trimmed to fit.
    band.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(sampledEncode.sampleStart).toBe(17);
  });

  it("ties every dropdown and number box to the label naming it", () => {
    const panel = renderTab();
    const controls = Array.from(panel.querySelectorAll("select, input[type=number]"));
    const labelled = Array.from(panel.querySelectorAll<HTMLLabelElement>("label.field-label"), (l) => l.control);
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) expect(labelled).toContain(control);
  });

  // The whole-file encode is the last step of the same page: build the command, try it, run it.
  it("ends with the in-browser encode of the whole file, on ffmpeg alone", () => {
    const panel = renderTab();
    const headings = Array.from(panel.querySelectorAll("h2")).map((el) => el.textContent);
    expect(headings).toEqual(["FFmpeg Command Builder", "Try It on a Sample", "Reencode the Entire File Here"]);
    // One engine, so one button and no engine picker to choose between them.
    const buttons = Array.from(panel.querySelectorAll("button")).map((el) => el.textContent);
    expect(buttons).toContain("Reencode and Save");
    expect(panel.textContent).not.toContain("WebCodecs");
  });

  // The output is always an MP4, so what the button offers depends on what went in.
  it("offers a transcode when the source is in another container", () => {
    const panel = renderTab("QuickTime File Format");
    const buttons = Array.from(panel.querySelectorAll("button")).map((el) => el.textContent);
    expect(buttons).toContain("Transcode and Save");
    expect(buttons).not.toContain("Reencode and Save");
  });

  // The two tabs ask for different things now (one stretch here, a sampled spread there), so the
  // sweep's fields are its own rather than a second copy of these.
  it("leaves the Compare Quality tab's duration and segments alone", () => {
    // The sweep is set up first, so that rendering this tab and moving its band are what could undo it.
    loadClip();
    const comparePanel = document.createElement("div");
    document.body.append(comparePanel);
    renderCompareTab(comparePanel);
    type(comparePanel, "etDuration", "8");
    type(comparePanel, "etSegments", "2");

    const band = renderTab().querySelector<HTMLElement>(".sample-band")!;
    band.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));
    expect(sampledEncode.sampleStart).toBe(10);

    expect(comparePanel.querySelector<HTMLInputElement>("#etDuration")!.value).toBe("8");
    expect(comparePanel.querySelector<HTMLInputElement>("#etSegments")!.value).toBe("2");
    expect(sampledEncode.duration).toBe(8);
    expect(sampledEncode.segments).toBe(2);
  });
});

/** The command as the page currently shows it. */
function command(panel: HTMLElement): string {
  return panel.querySelector("#cmdPre")!.textContent!;
}

/** Types `value` into the number field `id`, the way a keystroke reaches it. */
function type(panel: HTMLElement, id: string, value: string): void {
  const input = panel.querySelector<HTMLInputElement>(`#${id}`)!;
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Picks `value` in the select `id`. */
function pick(panel: HTMLElement, id: string, value: string): void {
  const select = panel.querySelector<HTMLSelectElement>(`#${id}`)!;
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Ticks or unticks the checkbox `id`. */
function tick(panel: HTMLElement, id: string, checked: boolean): void {
  const box = panel.querySelector<HTMLInputElement>(`#${id}`)!;
  box.checked = checked;
  box.dispatchEvent(new Event("change", { bubbles: true }));
}

// Every field writes straight into the shared builder state and the command under it says so at
// once; there is no Apply step between the two.
describe("the command builder's fields", () => {
  it("takes a custom CRF only once Custom is the quality picked", () => {
    const panel = renderTab();
    const crfField = panel.querySelector<HTMLElement>("#cliCrf")!.parentElement!;
    expect(crfField.style.display).toBe("none");

    pick(panel, "cliQuality", "custom");
    expect(crfField.style.display).toBe("");
    type(panel, "cliCrf", "30");
    expect(cli.crf).toBe(30);
    expect(command(panel)).toContain("-crf 30");

    // Nothing typed is the lossless end of the scale rather than a NaN in the command.
    type(panel, "cliCrf", "");
    expect(cli.crf).toBe(0);
    expect(command(panel)).toContain("-crf 0");
  });

  // A builder left on Custom is rendered that way again: the settings are the reader's, not the file's.
  it("shows the CRF field from the start when Custom is already the quality picked", () => {
    cli.quality = "custom";
    cli.crf = 12;
    const panel = renderTab();
    expect(panel.querySelector<HTMLElement>("#cliCrf")!.parentElement!.style.display).toBe("");
    expect(panel.querySelector<HTMLInputElement>("#cliCrf")!.value).toBe("12");
    expect(command(panel)).toContain("-crf 12");
  });

  // Every control comes up on the builder's settings, whether the sync writes it or only the field
  // that built it does, so a control wired into the sync in another's place shows here.
  it("comes up showing the builder's settings in every control", () => {
    Object.assign(cli, {
      quality: "custom",
      crf: 12,
      preset: "veryslow",
      scale: 0.5,
      scaler: "bicubic",
      audioMode: "strip",
      keyframeInterval: 3,
      fps: 24,
    });
    const panel = renderTab();
    const ids = [
      "cliQuality",
      "cliCrf",
      "cliPreset",
      "cliScale",
      "cliScaler",
      "cliAudio",
      "cliKeyframeInterval",
      "cliFps",
    ];
    const values = ids.map((id) => panel.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`)!.value);
    expect(values).toEqual(["custom", "12", "veryslow", "0.5", "bicubic", "strip", "3", "24"]);
  });

  // The browser's spinner and its validation keep to these.
  it("gives each number field the range and step it takes", () => {
    const panel = renderTab();
    const ranges = ["cliCrf", "cliScaleCustom", "cliKeyframeInterval", "cliFps"].map((id) => {
      const input = panel.querySelector<HTMLInputElement>(`#${id}`)!;
      return [id, input.min, input.max, input.step];
    });
    expect(ranges).toEqual([
      ["cliCrf", "0", "51", "1"],
      ["cliScaleCustom", "1", "100", "1"],
      ["cliKeyframeInterval", "0.1", "10", "0.1"],
      ["cliFps", "1", "240", "1"],
    ]);
  });

  // A number box shows its range but hands back whatever is typed, and these are the arguments the
  // sample run and the whole-file encode execute, not only the ones displayed: each field holds what
  // it stores to the range it advertises, as the sweep's segment count does.
  it("holds each number typed into the builder to the field's own range", () => {
    const panel = renderTab();
    pick(panel, "cliQuality", "custom");
    type(panel, "cliCrf", "99");
    expect(cli.crf).toBe(51);
    expect(command(panel)).toContain("-crf 51");
    type(panel, "cliCrf", "-3");
    expect(cli.crf).toBe(0);

    type(panel, "cliKeyframeInterval", "1000");
    expect(cli.keyframeInterval).toBe(10);
    expect(command(panel)).toContain("-g 300");
    type(panel, "cliKeyframeInterval", "0");
    expect(cli.keyframeInterval).toBe(0.1);

    type(panel, "cliFps", "-5");
    expect(cli.fps).toBe(1);
    expect(command(panel)).toContain("fps=1:round=up");
    type(panel, "cliFps", "1000");
    expect(cli.fps).toBe(240);
    expect(command(panel)).toContain("fps=240:round=up");
    // What was typed stays under the cursor; only what it is taken to mean is held.
    expect(panel.querySelector<HTMLInputElement>("#cliFps")!.value).toBe("1000");
  });

  // The command is what the fields come to, so it sits under every one of them.
  it("puts the command under the fields that build it", () => {
    const panel = renderTab();
    const pre = panel.querySelector("#cmdPre")!;
    const fields = Array.from(pre.closest(".section")!.querySelectorAll("[id^='cli']"));
    expect(fields).toHaveLength(12);
    const below = fields.filter((el) => pre.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(below.map((el) => el.id)).toEqual([]);
  });

  it("writes the picked preset into the command", () => {
    const panel = renderTab();
    pick(panel, "cliPreset", "veryslow");
    expect(cli.preset).toBe("veryslow");
    expect(command(panel)).toContain("-preset veryslow");
  });

  // The kernel has nothing to do at full resolution, so it is live only once something is being
  // resampled, and then it names the flags the scale filter runs with.
  it("wakes the scaler once a downscale is picked, and writes it into the scale filter", () => {
    const panel = renderTab();
    const scaler = panel.querySelector<HTMLSelectElement>("#cliScaler")!;
    expect(scaler.disabled).toBe(true);

    pick(panel, "cliScale", "0.5");
    expect(scaler.disabled).toBe(false);
    pick(panel, "cliScaler", "bicubic");
    expect(cli.scaler).toBe("bicubic");
    expect(command(panel)).toContain("scale=trunc(iw*0.5/2)*2:-2:flags=bicubic");

    // With no kernel picked the field reads as empty, which the parser takes as the sharper default
    // rather than writing a scale filter with nothing after flags=.
    scaler.selectedIndex = -1;
    scaler.dispatchEvent(new Event("change", { bubbles: true }));
    expect(cli.scaler).toBe("lanczos");
    expect(command(panel)).toContain("flags=lanczos");
  });

  it("takes a custom percentage once Custom is the resolution picked", () => {
    const panel = renderTab();
    const customField = panel.querySelector<HTMLElement>("#cliScaleCustom")!.parentElement!;
    expect(customField.style.display).toBe("none");

    pick(panel, "cliScale", "custom");
    expect(customField.style.display).toBe("");
    expect(cli.scale).toBe(0.6);
    type(panel, "cliScaleCustom", "40");
    expect(cli.scale).toBe(0.4);
    expect(command(panel)).toContain("scale=trunc(iw*0.4/2)*2");
  });

  it("turns the keyframe interval into a GOP at the source's frame rate", () => {
    const panel = renderTab();
    type(panel, "cliKeyframeInterval", "2");
    expect(cli.keyframeInterval).toBe(2);
    expect(command(panel)).toContain("-g 60");

    // An emptied field keeps the last interval rather than leaving the GOP with nothing to be.
    type(panel, "cliKeyframeInterval", "");
    expect(cli.keyframeInterval).toBe(2);
    expect(command(panel)).toContain("-g 60");
  });

  it("drops the B-frame flag when B-frames are allowed again", () => {
    const panel = renderTab();
    expect(command(panel)).toContain("-bf 0");
    tick(panel, "cliNoBFrames", false);
    expect(cli.noBFrames).toBe(false);
    expect(command(panel)).not.toContain("-bf");
  });

  it("drops the pad filter when padding is turned off", () => {
    const panel = renderTab();
    expect(command(panel)).toContain("pad=ceil(iw/2)*2:ceil(ih/2)*2");
    tick(panel, "cliPad", false);
    expect(cli.pad).toBe(false);
    expect(command(panel)).not.toContain("pad=");
  });

  it("adds the faststart flag when asked for", () => {
    const panel = renderTab();
    expect(command(panel)).not.toContain("faststart");
    tick(panel, "cliFaststart", true);
    expect(cli.faststart).toBe(true);
    // Written on the line after its flag, which is where the formatter breaks the command.
    expect(command(panel)).toMatch(/-movflags \\\n\s+\+faststart/);
  });

  it("strips the audio when asked to", () => {
    const panel = renderTab();
    expect(command(panel)).toMatch(/-c:a \\\n\s+copy/);
    pick(panel, "cliAudio", "strip");
    expect(cli.audioMode).toBe("strip");
    expect(command(panel)).toContain("-an");
    expect(command(panel)).not.toContain("-c:a");
  });

  // A MOV's PCM cannot be copied into the MP4 every encode writes (see AppState.audioFitsMp4), so the
  // builder encodes it to AAC instead, and says so beside the field rather than leaving "Copy" to mean
  // something else.
  it("encodes audio an MP4 cannot hold to AAC, and says why", () => {
    loadClip("QuickTime");
    state.tracks = [VIDEO_TRACK, PCM_TRACK];
    state.audioFitsMp4 = false;
    const panel = document.createElement("div");
    document.body.append(panel);
    renderEncodeTab(panel);

    const select = panel.querySelector<HTMLSelectElement>("#cliAudio")!;
    expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
      ["copy", "Encode to AAC"],
      ["strip", "Strip (-an)"],
    ]);
    expect(select.closest(".field")!.querySelector(".field-note")!.textContent).toBe(
      "PCM (uncompressed) audio cannot be copied into an MP4, so it is encoded to AAC instead.",
    );
    expect(command(panel)).toMatch(/-c:a \\\n\s+aac video-transcoded\.mp4$/);
    pick(panel, "cliAudio", "strip");
    expect(command(panel)).toContain("-an");
  });

  it("says the audio cannot be copied without naming a codec it has no name for", () => {
    loadClip();
    state.tracks = [VIDEO_TRACK, { ...PCM_TRACK, codec: "unknown", codecInfo: null }];
    state.audioFitsMp4 = false;
    const panel = document.createElement("div");
    renderEncodeTab(panel);
    expect(panel.querySelector(".field-note")!.textContent).toBe(
      "This file's audio cannot be copied into an MP4, so it is encoded to AAC instead.",
    );
  });

  it("copies audio an MP4 holds, with nothing to say about it", () => {
    const panel = renderTab();
    expect(panel.querySelector<HTMLSelectElement>("#cliAudio")!.options[0].textContent).toBe("Copy");
    expect(panel.querySelector(".field-note")).toBeNull();
  });

  it("overrides the frame rate while the field holds one", () => {
    const panel = renderTab();
    type(panel, "cliFps", "15");
    expect(cli.fps).toBe(15);
    expect(command(panel)).toContain("fps=15:round=up");
    expect(command(panel)).not.toContain("-r ");
    // The command a user copies runs on their whole file, whose video starts where it starts.
    expect(command(panel)).not.toContain("STARTPTS");
    // The GOP follows the rate the output will have, not the source's.
    expect(command(panel)).toContain("-g 15");

    type(panel, "cliFps", "");
    expect(cli.fps).toBeNull();
    expect(command(panel)).not.toContain("fps=");
    expect(command(panel)).toContain("-g 30");
  });
});

/** The run's controls as the tab put them in the page. */
function sampleRun(panel: HTMLElement): {
  runButton: HTMLButtonElement;
  stopButton: HTMLButtonElement;
  note: HTMLElement;
  progress: HTMLElement;
  fill: HTMLElement;
  log: HTMLElement;
  result: HTMLElement;
} {
  const [runButton, stopButton] = Array.from(panel.querySelectorAll<HTMLButtonElement>(".compare-run-buttons button"));
  return {
    runButton,
    stopButton,
    note: panel.querySelector<HTMLElement>(".progress-label")!,
    progress: panel.querySelector<HTMLElement>(".progress-wrap")!,
    fill: panel.querySelector<HTMLElement>(".progress-wrap .fill")!,
    log: panel.querySelector<HTMLElement>(".log-console")!,
    result: panel.querySelector<HTMLElement>(".ab-inline")!,
  };
}

// The run is the command above it over the stretch the track points at, and what it produces lands
// in the A/B window inside the same card.
describe("running the command on a sample", () => {
  /** What the faked encode answers with once a test lets it finish. */
  let encoded: Deferred<{ blobs: Blob[]; bytes: number; measured: SampleWindow[] }>;
  /** The progress callback the run handed the encode, for a test to advance the bar through. */
  let onProgress: ((fraction: number) => void) | null;

  beforeEach(() => {
    encoded = deferred();
    onProgress = null;
    run.worker.load.mockClear();
    run.prepareRun.mockReset().mockImplementation((_run, windows) => Promise.resolve(cutInputs(windows)));
    run.encodeWindows.mockReset().mockImplementation((_run, _cli, _inputs, _workers, _ui, progress) => {
      onProgress = progress;
      return encoded.promise;
    });
    run.loadEncodedIntoAB.mockReset().mockResolvedValue(undefined);
  });

  // A run left in flight is let finish, so it releases the tab's one encoder inside the test that
  // started it.
  afterEach(async () => {
    encoded.resolve({ blobs: [], bytes: 0, measured: [] });
    await flush();
    vi.restoreAllMocks();
  });

  it("encodes the stretch the track points at and puts the result in the A/B window", async () => {
    const panel = renderTab();
    const ui = sampleRun(panel);
    const band = panel.querySelector<HTMLElement>(".sample-band")!;
    band.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }));

    ui.runButton.click();
    expect(ui.runButton.disabled).toBe(true);
    expect(ui.note.textContent).toBe("Loading ffmpeg.wasm…");
    await flush();

    expect(run.worker.load).toHaveBeenCalledTimes(1);
    const windows: SampleWindow[] = [{ startSeconds: 10, seconds: SAMPLE_SECONDS }];
    expect(run.prepareRun.mock.calls[0][1]).toEqual(windows);
    expect(run.prepareRun.mock.calls[0][2]).toEqual([run.worker]);
    // The start of the stretch actually encoded is recorded (the A/B module is mocked here).
    expect(sampledEncode.startTime).toBe(10);
    expect(encoderBusy()).toBe(true);
    expect(ui.stopButton.style.display).toBe("");
    expect(ui.note.textContent).toBe("Encoding…");
    expect(run.encodeWindows.mock.calls[0].slice(1, 3)).toEqual([cli, cutInputs(windows)]);

    // The bar is the progress, as in the whole-file run: the note does not spell the same number out.
    onProgress!(0.5);
    expect(ui.fill.style.width).toBe("50%");
    expect(ui.note.textContent).toBe("Encoding…");

    const blobs = [new Blob(["encoded"])];
    const measured = [{ startSeconds: 10, seconds: 2.9 }];
    encoded.resolve({ blobs, bytes: 7, measured });
    await flush();

    expect(run.loadEncodedIntoAB).toHaveBeenCalledTimes(1);
    const [abBlobs, settings, track, host, totals] = run.loadEncodedIntoAB.mock.calls[0];
    expect(abBlobs).toBe(blobs);
    expect(settings).toEqual({
      quality: "medium",
      crf: 25,
      preset: "superfast",
      scale: 1,
      scaler: "lanczos",
      fps: null,
    });
    expect(track).toBe(VIDEO_TRACK);
    expect(host).toBe(ui.result);
    expect(totals).toEqual({ bytes: 7, windows: measured });

    // A full bar in the colour of a good outcome, and the controls back to what they were.
    expect(ui.fill.style.width).toBe("100%");
    expect(ui.fill.classList.contains("done")).toBe(true);
    expect(ui.note.textContent).toBe("");
    expect(encoderBusy()).toBe(false);
    expect(ui.runButton.disabled).toBe(false);
    expect(ui.stopButton.style.display).toBe("none");
  });

  it("says what went wrong when the encode fails, and hands the controls back", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    const ui = sampleRun(panel);
    ui.runButton.click();
    await flush();

    encoded.reject(new Error("libx264 refused the frame size"));
    await flush();

    expect(error).toHaveBeenCalledTimes(1);
    expect(ui.note.textContent).toBe("Failed: libx264 refused the frame size");
    expect(ui.log.textContent).toContain("libx264 refused the frame size");
    // Nothing to show the length of, so the bar goes rather than freezing part-way.
    expect(ui.progress.style.display).toBe("none");
    expect(run.loadEncodedIntoAB).not.toHaveBeenCalled();
    expect(encoderBusy()).toBe(false);
    expect(ui.runButton.disabled).toBe(false);
  });

  // Stop is not a failure to report as one: the run says it stopped and the controls come back.
  it("stops the run when Stop is pressed", async () => {
    const panel = renderTab();
    const ui = sampleRun(panel);
    ui.runButton.click();
    await flush();
    expect(ui.stopButton.disabled).toBe(false);

    ui.stopButton.click();
    expect(run.encodeWindows.mock.calls[0][0].stopped).toBe(true);
    expect(ui.stopButton.disabled).toBe(true);
    expect(ui.note.textContent).toBe("Stopping…");

    // The real encode is what turns a Stop into the end the failure handler recognises, so it is
    // the one that runs from here: with Stop pressed it never touches a core.
    const [handle, cliState, inputs, workers, runUi, progress] = run.encodeWindows.mock.calls[0];
    realRun.encodeWindows(handle, cliState, inputs, workers, runUi, progress).then(encoded.resolve, encoded.reject);
    await flush();

    expect(ui.note.textContent).toBe("Stopped.");
    expect(ui.progress.style.display).toBe("none");
    expect(run.loadEncodedIntoAB).not.toHaveBeenCalled();
    expect(encoderBusy()).toBe(false);
    expect(ui.runButton.disabled).toBe(false);
    expect(ui.stopButton.style.display).toBe("none");
  });

  // Stop terminates the core, so the encode in flight rejects with the library's own words rather
  // than with the run's stop; the run still ends as stopped, and the Stop ends with it.
  it("ends as stopped when Stop cuts the encode short, and forgets the Stop afterwards", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    const ui = sampleRun(panel);
    ui.runButton.click();
    await flush();

    ui.stopButton.click();
    encoded.reject(new Error("called FFmpeg.terminate()"));
    await flush();

    expect(ui.note.textContent).toBe("Stopped.");
    expect(ui.log.textContent).not.toContain("called FFmpeg.terminate()");
    expect(error).not.toHaveBeenCalled();
    expect(encoderBusy()).toBe(false);
    expect(ui.runButton.disabled).toBe(false);

    // The next press runs, rather than meeting the Stop pressed on the run before it.
    encoded = deferred();
    ui.runButton.click();
    await flush();
    expect(run.prepareRun).toHaveBeenCalledTimes(2);
    expect(run.prepareRun.mock.calls[1][0].stopped).toBe(false);
    expect(ui.note.textContent).toBe("Encoding…");
  });

  // Stop pressed while the result is being opened for the A/B window, which the window does with the
  // run it is handed: one stopped meanwhile is turned away, and the run ends as stopped rather than as
  // finished with nothing shown.
  it("ends as stopped when Stop lands while the result is opened for the A/B window", async () => {
    const panel = renderTab();
    const ui = sampleRun(panel);
    const opening = deferred<void>();
    run.loadEncodedIntoAB.mockImplementation(async (_blobs, _settings, _vt, _host, _totals, handed) => {
      await opening.promise;
      if (handed?.stopped) throw new RunStopped();
    });
    ui.runButton.click();
    await flush();
    encoded.resolve({ blobs: [new Blob(["encoded"])], bytes: 7, measured: [{ startSeconds: 10, seconds: 2.9 }] });
    await flush();
    expect(ui.note.textContent).toBe("Decoding frames…");

    ui.stopButton.click();
    opening.resolve();
    await flush();

    expect(ui.note.textContent).toBe("Stopped.");
    expect(ui.fill.classList.contains("done")).toBe(false);
    expect(encoderBusy()).toBe(false);
    expect(ui.runButton.disabled).toBe(false);
  });

  // One encoder and one pool: the sweep on the other tab has both, and its run came first. The press
  // is refused with a note saying so, and the button is left usable rather than greyed out until
  // something happens to rebuild the panel.
  it("refuses a press while a sweep on the Compare Quality tab encodes, and leaves the button usable", async () => {
    loadClip();
    sampledEncode.matrix.qualities = ["high"];
    sampledEncode.matrix.presets = ["superfast"];
    sampledEncode.matrix.scales = [1];
    const comparePanel = document.createElement("div");
    document.body.append(comparePanel);
    renderCompareTab(comparePanel);
    const sweepButton = comparePanel.querySelector<HTMLButtonElement>(".compare-run-buttons button")!;
    const panel = renderTab();
    const ui = sampleRun(panel);
    sweepButton.click();
    await vi.waitFor(() => expect(run.encodeWindows).toHaveBeenCalledTimes(1));

    ui.runButton.click();
    await flush();

    expect(ui.runButton.disabled).toBe(false);
    expect(ui.note.textContent).toBe(
      "An encode is already running on the Compare Quality tab. Wait for it to finish or stop it.",
    );
    expect(ui.stopButton.style.display).toBe("none");
    expect(run.prepareRun).toHaveBeenCalledTimes(1);

    // The sweep ends, and the same press now runs.
    encoded.resolve({ blobs: [new Blob(["encoded"])], bytes: 7, measured: [{ startSeconds: 0, seconds: 5 }] });
    await vi.waitFor(() => expect(sweepButton.disabled).toBe(false));
    expect(ui.runButton.disabled).toBe(false);
    ui.runButton.click();
    await vi.waitFor(() => expect(run.loadEncodedIntoAB).toHaveBeenCalledTimes(2));
    expect(run.prepareRun).toHaveBeenCalledTimes(2);
    expect(ui.note.textContent).toBe("");
  });

  // The in-browser core cannot decode AV1, so the run is refused before a core is loaded, and the
  // note says so from the moment the tab is drawn.
  it("refuses an AV1 file before anything is loaded, and says so from the start", async () => {
    loadClip();
    state.tracks = [AV1_TRACK];
    const panel = document.createElement("div");
    document.body.append(panel);
    renderEncodeTab(panel);
    const ui = sampleRun(panel);
    expect(ui.note.textContent).toBe(AV1_REFUSAL);
    ui.note.textContent = "";

    ui.runButton.click();
    await flush();

    expect(ui.note.textContent).toBe(AV1_REFUSAL);
    expect(run.worker.load).not.toHaveBeenCalled();
    expect(run.prepareRun).not.toHaveBeenCalled();
    expect(encoderBusy()).toBe(false);
    expect(ui.runButton.disabled).toBe(false);
  });

  it("leaves the note empty for a file the core can decode", () => {
    expect(sampleRun(renderTab()).note.textContent).toBe("");
  });

  // Without a length there is no track to pick a stretch on, so there is nothing to encode.
  it("has nothing to run when the file has no length to pick a stretch from", async () => {
    state.tracks = [VIDEO_TRACK];
    state.duration = 0;
    state.fps = 30;
    const panel = document.createElement("div");
    document.body.append(panel);
    renderEncodeTab(panel);
    expect(panel.querySelector(".sample-band")).toBeNull();

    const ui = sampleRun(panel);
    ui.runButton.click();
    await flush();
    expect(ui.note.textContent).toBe("No video loaded to encode.");
    expect(run.prepareRun).not.toHaveBeenCalled();
    expect(ui.runButton.disabled).toBe(false);
  });
});
