import type { InputVideoTrack } from "mediabunny";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sample } from "../fixtures/samples";
import { seekResult } from "../fixtures/seekResult";
import { resetState, state } from "../../src/lib/state";
import { BROWSER_CANNOT_START } from "../../src/lib/videoPackets";
import { capArguments } from "./helpers/arguments";
import { deferred, flush } from "./helpers/async";
import { gridRows, gridValue } from "./helpers/grid";

/** Every timestamp the run asked the sink to decode, in order. */
const decodeRequests: number[] = [];
/** The track and options every sink was opened over. */
const sinksOpened: { track: unknown; options: unknown }[] = [];
/** What the stubbed clock reads; a decode moves it on by `decodeCost`. */
let clock = 0;
/** How long the stub says decoding the frame at `seconds` takes. */
let decodeCost: (seconds: number) => number = () => 2.5;
/** When set, the sink refuses to decode the frame at that timestamp. */
let refuseAt: number | null = null;
/** When set, mediabunny itself will not load. */
let loadError: Error | null = null;
/** When set, the next decode waits for it before answering, standing in for a slow frame. */
let holdNext: Promise<void> | null = null;
/** When set, the next load of mediabunny waits for it, standing in for a slow download. */
let holdLoad: Promise<void> | null = null;

// The run decodes with mediabunny, which is not what is under test: what it does with the decode
// times and the keyframe distances is, so the decoder is stubbed and its clock is under control.
vi.mock("../../src/lib/mediabunny", () => {
  class FakeCanvasSink {
    constructor(track: unknown, options: unknown) {
      sinksOpened.push({ track, options });
    }
    async getCanvas(seconds: number): Promise<{ canvas: HTMLCanvasElement } | null> {
      decodeRequests.push(seconds);
      const hold = holdNext;
      holdNext = null;
      if (hold) await hold;
      if (refuseAt === seconds) throw new Error("no frame at " + seconds);
      clock += decodeCost(seconds);
      return { canvas: document.createElement("canvas") };
    }
  }
  return {
    ensureMediabunny: async () => {
      const hold = holdLoad;
      holdLoad = null;
      if (hold) await hold;
      if (loadError) throw loadError;
      return { CanvasSink: FakeCanvasSink };
    },
  };
});

const { MAX_GOP_BARS, renderGopHistogram, renderSeekScatter, renderGopStructure, seekSummaryRows } =
  await import("../../src/ui/seekTab");

/** Stands in for the loaded file's decodable track; the stub never reads it. */
const VIDEO_TRACK = { id: "video" } as unknown as InputVideoTrack;

/** A 10-second file with a keyframe every 2 seconds, loaded and decodable. */
function loadClip(): void {
  state.videoTrack = VIDEO_TRACK;
  state.duration = 10;
  state.keyframeTimestampsSec = [0, 2, 4, 6, 8];
  state.fps = 30;
}

/** The tab rendered into the page, with the error slot index.html keeps for a failed run. */
function renderTab(): HTMLElement {
  const errorMsg = document.createElement("div");
  errorMsg.id = "errorMsg";
  errorMsg.style.display = "none";
  document.body.append(errorMsg);
  const panel = document.createElement("div");
  document.body.append(panel);
  renderGopStructure(panel);
  return panel;
}

/** Sets the sample count and presses Run. */
function start(panel: HTMLElement, samples: string): void {
  panel.querySelector<HTMLInputElement>("#seekN")!.value = samples;
  panel.querySelector<HTMLButtonElement>("#runSeekBtn")!.click();
}

/** Sets the sample count and presses Run, then waits for the run to finish. */
async function run(panel: HTMLElement, samples: string): Promise<void> {
  start(panel, samples);
  await flush();
}

/** Starts a run whose first decode does not answer until the returned function is called. */
async function startHeld(panel: HTMLElement, samples: string): Promise<() => void> {
  const held = deferred<void>();
  holdNext = held.promise;
  start(panel, samples);
  await vi.waitFor(() => expect(decodeRequests).toHaveLength(1));
  return () => held.resolve();
}

function tableRows(wrap: Element): string[][] {
  return Array.from(wrap.querySelectorAll("tbody tr")).map((tr) =>
    Array.from(tr.querySelectorAll("td")).map((td) => td.textContent ?? ""),
  );
}

beforeEach(() => {
  document.body.innerHTML = "";
  resetState();
  decodeRequests.length = 0;
  sinksOpened.length = 0;
  clock = 0;
  decodeCost = () => 2.5;
  refuseAt = null;
  loadError = null;
  holdNext = null;
  holdLoad = null;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the seeking test run", () => {
  it("samples the middle of each of n stretches and measures each decode against its keyframe", async () => {
    loadClip();
    const panel = renderTab();
    await run(panel, "5");

    expect(sinksOpened).toEqual([{ track: VIDEO_TRACK, options: { poolSize: 2 } }]);
    expect(decodeRequests).toEqual([1, 3, 5, 7, 9]);
    expect(state.seekResults).toEqual([
      { t: 1, kf: 0, dist: 1, distFrames: 30, decodeMs: 2.5 },
      { t: 3, kf: 2, dist: 1, distFrames: 30, decodeMs: 2.5 },
      { t: 5, kf: 4, dist: 1, distFrames: 30, decodeMs: 2.5 },
      { t: 7, kf: 6, dist: 1, distFrames: 30, decodeMs: 2.5 },
      { t: 9, kf: 8, dist: 1, distFrames: 30, decodeMs: 2.5 },
    ]);
  });

  it("summarises the run, plots it, and folds the sampled rows away under it", async () => {
    loadClip();
    decodeCost = (seconds) => seconds * 2;
    const panel = renderTab();
    await run(panel, "5");

    const wrap = panel.querySelector("#seekResultsWrap")!;
    expect(gridRows(wrap)).toEqual([
      { label: "Avg Keyframe Distance", value: "1.000 s", info: false, sm: false },
      { label: "Avg Decode Time", value: "10.0 ms", info: false, sm: false },
      { label: "Max Decode Time", value: "18.0 ms", info: false, sm: false },
    ]);
    expect(wrap.querySelectorAll("svg.seek-scatter circle.pt")).toHaveLength(5);

    const fold = wrap.querySelector<HTMLDetailsElement>("details.fold")!;
    expect(fold.open).toBe(false);
    expect(fold.querySelector("summary")!.textContent).toContain("Sampled timestamps");
    expect(Array.from(fold.querySelectorAll("th")).map((th) => th.textContent)).toEqual([
      "Timestamp",
      "Nearest Keyframe ≤ t",
      "Distance",
      "Distance (frames)",
      "Decode Time",
    ]);
    expect(tableRows(fold)[0]).toEqual(["1.000s", "0.000s", "1.000s", "30", "2.0 ms"]);
    expect(tableRows(fold)).toHaveLength(5);
  });

  it("holds the button and shows the bar while it runs, then hands both back", async () => {
    loadClip();
    const panel = renderTab();
    const btn = panel.querySelector<HTMLButtonElement>("#runSeekBtn")!;
    const progress = panel.querySelector<HTMLDivElement>("#seekProgress")!;
    expect(progress.style.display).toBe("none");

    panel.querySelector<HTMLInputElement>("#seekN")!.value = "5";
    btn.click();
    expect(btn.disabled).toBe(true);
    expect(progress.style.display).toBe("block");

    await flush();
    expect(btn.disabled).toBe(false);
    expect(progress.style.display).toBe("none");
    expect(progress.querySelector<HTMLDivElement>(".fill")!.style.width).toBe("100%");
  });

  // The field is a number input, so an emptied one reads as no count at all rather than zero.
  it("falls back to a hundred samples when the count is emptied", async () => {
    loadClip();
    const panel = renderTab();
    await run(panel, "");
    expect(decodeRequests).toHaveLength(100);
    expect(decodeRequests[0]).toBe(0.05);
    expect(decodeRequests[99]).toBe(9.95);
  });

  // The field's min and max bound its spinner, not what is typed: -5 would run nothing and print
  // NaN, and a hundred thousand would decode for minutes with no way to stop it. The field is
  // left showing the count that ran.
  it("holds a typed count to the five to two hundred the field offers", async () => {
    loadClip();
    const panel = renderTab();
    const count = panel.querySelector<HTMLInputElement>("#seekN")!;
    const cases: [typed: string, ran: number][] = [
      ["-5", 5],
      ["2", 5],
      ["100000", 200],
      // A number, which parseInt would have read as 1.
      ["1e3", 200],
      ["7.6", 8],
    ];
    for (const [typed, ran] of cases) {
      decodeRequests.length = 0;
      await run(panel, typed);
      expect(decodeRequests, typed).toHaveLength(ran);
      expect(state.seekResults, typed).toHaveLength(ran);
      expect(count.value, typed).toBe(String(ran));
    }
  });

  // A file whose duration could not be read has nothing to spread the samples over, so every one
  // lands at the start rather than at NaN.
  it("samples the start of a file with no known duration", async () => {
    loadClip();
    state.duration = null;
    const panel = renderTab();
    await run(panel, "5");
    expect(decodeRequests).toEqual([0, 0, 0, 0, 0]);
    expect(state.seekResults!.map((r) => r.dist)).toEqual([0, 0, 0, 0, 0]);
  });

  // Before the first keyframe there is nothing to seek from, so those columns have no answer; and
  // an unmeasured frame rate reads as 30 for the frame count, as it does everywhere else.
  it("leaves a timestamp before the first keyframe without a distance", async () => {
    loadClip();
    state.keyframeTimestampsSec = [8];
    state.fps = null;
    const panel = renderTab();
    await run(panel, "5");

    expect(state.seekResults).toEqual([
      { t: 1, kf: null, dist: null, distFrames: null, decodeMs: 2.5 },
      { t: 3, kf: null, dist: null, distFrames: null, decodeMs: 2.5 },
      { t: 5, kf: null, dist: null, distFrames: null, decodeMs: 2.5 },
      { t: 7, kf: null, dist: null, distFrames: null, decodeMs: 2.5 },
      { t: 9, kf: 8, dist: 1, distFrames: 30, decodeMs: 2.5 },
    ]);
    const wrap = panel.querySelector("#seekResultsWrap")!;
    expect(tableRows(wrap)[0]).toEqual(["1.000s", "–", "–", "–", "2.5 ms"]);
    // One point is not a distribution, so there is no scatter to draw.
    expect(wrap.querySelector("svg.seek-scatter")).toBeNull();
  });

  it("clears the last run's results before starting the next", async () => {
    loadClip();
    const panel = renderTab();
    await run(panel, "5");
    const wrap = panel.querySelector("#seekResultsWrap")!;
    expect(wrap.querySelectorAll(".grid")).toHaveLength(1);
    await run(panel, "6");
    expect(wrap.querySelectorAll(".grid")).toHaveLength(1);
    expect(tableRows(wrap)).toHaveLength(6);
  });

  // A run that fails never draws results of its own, so only the clear at its start takes the last
  // run's off the screen.
  it("clears the last run's results when the next run starts, even if that run then fails", async () => {
    loadClip();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    await run(panel, "5");
    const wrap = panel.querySelector("#seekResultsWrap")!;
    expect(tableRows(wrap)).toHaveLength(5);
    refuseAt = 5;
    await run(panel, "5");
    expect(document.getElementById("errorMsg")!.textContent).toBe("Seeking test failed: no frame at 5");
    expect(wrap.children).toHaveLength(0);
  });

  it("reports a decoder that will not load in the page's error slot and lets the button go", async () => {
    loadClip();
    loadError = new Error("decoder unavailable");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    await run(panel, "5");

    const errorMsg = document.getElementById("errorMsg")!;
    expect(errorMsg.textContent).toBe("Seeking test failed: decoder unavailable");
    expect(errorMsg.style.display).toBe("block");
    expect(error).toHaveBeenCalledOnce();
    expect(state.seekResults).toBeNull();
    expect(panel.querySelector<HTMLButtonElement>("#runSeekBtn")!.disabled).toBe(false);
    expect(panel.querySelector<HTMLDivElement>("#seekProgress")!.style.display).toBe("none");
  });

  it("refuses to run before a file with a video track is open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    await run(panel, "5");
    expect(document.getElementById("errorMsg")!.textContent).toBe("Seeking test failed: No video track loaded");
    expect(sinksOpened).toHaveLength(0);
  });

  // Known at load (see fileLoading): the run says why there is nothing to time instead of asking for
  // a hundred frames that would each fail. The page already explains it, so it is not logged as an
  // error the way a decode that fails unexpectedly is.
  it("says why it cannot run on a video this browser cannot decode, decoding and logging nothing", async () => {
    loadClip();
    state.originalUndecodable = "this browser cannot decode H.265 / HEVC";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    await run(panel, "5");

    const errorMsg = document.getElementById("errorMsg")!;
    expect(errorMsg.textContent).toBe("Seeking test failed: this browser cannot decode H.265 / HEVC");
    expect(errorMsg.style.display).toBe("block");
    expect(error).not.toHaveBeenCalled();
    expect(sinksOpened).toHaveLength(0);
    expect(decodeRequests).toEqual([]);
    expect(state.seekResults).toBeNull();
    expect(panel.querySelector<HTMLButtonElement>("#runSeekBtn")!.disabled).toBe(false);
    expect(panel.querySelector<HTMLDivElement>("#seekProgress")!.style.display).toBe("none");
  });

  // A run that dies half-way keeps nothing: a partial run would be read as the whole file's.
  it("keeps no results from a run the decoder gave up on part-way", async () => {
    loadClip();
    refuseAt = 5;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    await run(panel, "5");
    expect(decodeRequests).toEqual([1, 3, 5]);
    expect(state.seekResults).toBeNull();
    expect(panel.querySelector("#seekResultsWrap")!.children).toHaveLength(0);
    expect(document.getElementById("errorMsg")!.textContent).toBe("Seeking test failed: no frame at 5");
  });

  it("takes the last run's failure down when the next run starts", async () => {
    loadClip();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    refuseAt = 5;
    await run(panel, "5");
    const errorMsg = document.getElementById("errorMsg")!;
    expect(errorMsg.style.display).toBe("block");
    refuseAt = null;

    start(panel, "5");

    expect(errorMsg.style.display).toBe("none");
    await flush();
    expect(errorMsg.style.display).toBe("none");
    expect(state.seekResults).toHaveLength(5);
  });

  // resetState is what a file load and Reset both begin with. The run would otherwise write the
  // old file's timings into the next file's state, or its card.
  it("writes nothing from a run that a file load or Reset overtook", async () => {
    loadClip();
    const panel = renderTab();
    const release = await startHeld(panel, "5");

    resetState();
    loadClip();
    release();
    await flush();

    expect(decodeRequests).toHaveLength(1);
    expect(state.seekResults).toBeNull();
    expect(panel.querySelector("#seekResultsWrap")!.children).toHaveLength(0);
    expect(document.getElementById("errorMsg")!.style.display).toBe("none");
  });

  it("opens no decoder for a run that a file load or Reset overtook while mediabunny was loading", async () => {
    loadClip();
    const panel = renderTab();
    const loading = deferred<void>();
    holdLoad = loading.promise;
    start(panel, "5");

    resetState();
    loadClip();
    loading.resolve();
    await flush();

    expect(sinksOpened).toEqual([]);
    expect(decodeRequests).toEqual([]);
    expect(state.seekResults).toBeNull();
  });

  // Disposing the file's decoder cancels the decode in flight, which then rejects.
  it("reports nothing when a run that a file load or Reset overtook then fails", async () => {
    loadClip();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = renderTab();
    refuseAt = 1;
    const release = await startHeld(panel, "5");

    resetState();
    release();
    await flush();

    const errorMsg = document.getElementById("errorMsg")!;
    expect(errorMsg.style.display).toBe("none");
    expect(errorMsg.textContent).toBe("");
    expect(error).not.toHaveBeenCalled();
  });

  it("leaves the state to a newer run when an older one finishes after it", async () => {
    loadClip();
    const older = renderTab();
    const release = await startHeld(older, "5");
    const newer = document.createElement("div");
    document.body.append(newer);
    renderGopStructure(newer);

    await run(newer, "6");
    release();
    await flush();

    expect(state.seekResults).toHaveLength(6);
    expect(tableRows(newer.querySelector("#seekResultsWrap")!)).toHaveLength(6);
    expect(older.querySelector("#seekResultsWrap")!.children).toHaveLength(0);
  });

  // Not every host puts the error slot in the page; a run failing without one still ends cleanly.
  it("still releases the button when there is no error slot to report into", async () => {
    loadClip();
    loadError = new Error("decoder unavailable");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const panel = document.createElement("div");
    document.body.append(panel);
    renderGopStructure(panel);
    await run(panel, "5");
    expect(panel.querySelector<HTMLButtonElement>("#runSeekBtn")!.disabled).toBe(false);
  });
});

describe("the sampled-timestamps export", () => {
  /** Runs a five-sample test and hands back the export button and the fold that holds it. */
  async function runAndFindExport(): Promise<{ exportBtn: HTMLButtonElement; fold: HTMLDetailsElement }> {
    loadClip();
    state.keyframeTimestampsSec = [4];
    decodeCost = (seconds) => seconds;
    const panel = renderTab();
    await run(panel, "5");
    const fold = panel.querySelector<HTMLDetailsElement>("#seekResultsWrap details.fold")!;
    return { exportBtn: fold.querySelector<HTMLButtonElement>("summary .fold-note button")!, fold };
  }

  // The URL static methods are real functions in this environment, so what the stubs replace is put back.
  const urlOriginals = (["createObjectURL", "revokeObjectURL"] as const).map(
    (name) => [name, Object.getOwnPropertyDescriptor(URL, name)] as const,
  );
  afterEach(() => {
    for (const [name, desc] of urlOriginals) {
      if (desc) Object.defineProperty(URL, name, desc);
      else delete (URL as unknown as Record<string, unknown>)[name];
    }
  });

  /** Captures the blob downloadBlob hands the browser, without the link's click going anywhere. */
  function captureDownload(): { blobs: Blob[]; names: string[]; revoked: string[] } {
    const blobs: Blob[] = [];
    const names: string[] = [];
    const revoked: string[] = [];
    Object.defineProperty(URL, "createObjectURL", {
      value: (blob: Blob) => {
        blobs.push(blob);
        return "blob:fake";
      },
      configurable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: (url: string) => {
        revoked.push(url);
      },
      configurable: true,
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    return { blobs, names, revoked };
  }

  /** Fires the export and drains the timer downloadBlob leaves behind to revoke the URL seconds later. */
  function exportNow(fire: () => void): void {
    vi.useFakeTimers();
    try {
      fire();
      vi.runAllTimers();
    } finally {
      vi.useRealTimers();
    }
  }

  /** jsdom's Blob has no text(); the reader it does have reads the same bytes. */
  function blobText(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(blob);
    });
  }

  it("writes the same rows as the table, tab-separated, with a blank where the table dashes", async () => {
    const { exportBtn } = await runAndFindExport();
    const download = captureDownload();
    expect(exportBtn.textContent).toBe("Export table (TSV)");

    exportNow(() => exportBtn.click());

    expect(download.names).toEqual(["seek-test.tsv"]);
    expect(download.revoked).toEqual(["blob:fake"]);
    expect(download.blobs[0].type).toBe("text/tab-separated-values");
    expect(await blobText(download.blobs[0])).toBe(
      [
        "Timestamp (s)\tNearest keyframe <= t (s)\tDistance (s)\tDistance (frames)\tDecode time (ms)",
        "1.000\t\t\t\t1.000",
        "3.000\t\t\t\t3.000",
        "5.000\t4.000\t1.000\t30\t5.000",
        "7.000\t4.000\t3.000\t90\t7.000",
        "9.000\t4.000\t5.000\t150\t9.000",
        "",
      ].join("\n"),
    );
  });

  // The button sits on the fold's bar, where a click would otherwise also open the table under it.
  it("exports without toggling the table it sits on open", async () => {
    const { exportBtn, fold } = await runAndFindExport();
    captureDownload();
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    exportNow(() => exportBtn.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
    expect(fold.open).toBe(false);
  });
});

describe("renderSeekScatter", () => {
  it("draws nothing for an empty run", () => {
    expect(renderSeekScatter([])).toBeNull();
  });

  // The plot needs two points with a distance to be a distribution; timestamps before the first
  // keyframe have none and are left out.
  it("draws nothing until two sampled timestamps have a keyframe distance", () => {
    expect(renderSeekScatter([seekResult({ dist: null }), seekResult({ dist: null }), seekResult()])).toBeNull();
  });

  it("plots one point per timestamp with a distance, scaled a little past the largest of each", () => {
    const svg = renderSeekScatter([
      seekResult({ t: 1, dist: 0.5, decodeMs: 10 }),
      seekResult({ t: 2, dist: 2, decodeMs: 100 }),
      seekResult({ t: 3, dist: null, decodeMs: 500 }),
    ])!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 600 280");
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.querySelectorAll("circle.pt")).toHaveLength(2);
    // The axes run to 1.08x the largest distance and decode time among the plotted points, so the
    // undrawn 500 ms sample does not stretch the y axis.
    const ticks = Array.from(svg.querySelectorAll("text.tick")).map((el) => el.textContent);
    expect(ticks).toEqual(["0.00", "0", "0.54", "27", "1.08", "54", "1.62", "81", "2.16", "108"]);
    const titles = Array.from(svg.querySelectorAll("g > title")).map((el) => el.textContent);
    expect(titles).toEqual([
      "t=1.00s  ·  distance=0.500s  ·  decode=10.0ms",
      "t=2.00s  ·  distance=2.000s  ·  decode=100.0ms",
    ]);
    expect(Array.from(svg.querySelectorAll("text.axis-title")).map((el) => el.textContent)).toEqual([
      "Keyframe distance (s)",
      "Decode time (ms)",
    ]);
  });

  it("puts the largest point at the top right of the plot and a zero at its origin", () => {
    const svg = renderSeekScatter([seekResult({ dist: 0, decodeMs: 0 }), seekResult({ dist: 2, decodeMs: 100 })])!;
    const pts = Array.from(svg.querySelectorAll("circle.pt"));
    expect([pts[0].getAttribute("cx"), pts[0].getAttribute("cy")]).toEqual(["56", "240"]);
    // 1/1.08 of the way across the plot's 528 px and up its 224 px.
    expect(Number(pts[1].getAttribute("cx"))).toBeCloseTo(56 + 528 / 1.08, 6);
    expect(Number(pts[1].getAttribute("cy"))).toBeCloseTo(240 - 224 / 1.08, 6);
  });

  // The frame's markup is what the exported document embeds, so it is pinned as written: a 528 by
  // 224 plot 56 px in from the left and 16 px down, cut into four steps.
  it("frames the plot with grid lines, ticks, two axes and a turned vertical title", () => {
    const svg = renderSeekScatter([seekResult({ dist: 0, decodeMs: 0 }), seekResult({ dist: 2, decodeMs: 100 })])!;
    const markup = (selector: string, index: number): string => svg.querySelectorAll(selector)[index].outerHTML;
    expect(svg.querySelectorAll("line.grid-line")).toHaveLength(10);
    expect(markup("line.grid-line", 2)).toBe(
      '<line class="grid-line" x1="188" y1="16" x2="188" y2="240" stroke-width="1"></line>',
    );
    expect(markup("line.grid-line", 3)).toBe(
      '<line class="grid-line" x1="56" y1="72" x2="584" y2="72" stroke-width="1"></line>',
    );
    expect(markup("text.tick", 2)).toBe(
      '<text class="tick" x="188" y="256" font-size="10" text-anchor="middle">0.54</text>',
    );
    expect(markup("text.tick", 3)).toBe('<text class="tick" x="48" y="187" font-size="10" text-anchor="end">27</text>');
    expect(Array.from(svg.querySelectorAll("line.axis")).map((el) => el.outerHTML)).toEqual([
      '<line class="axis" x1="56" y1="16" x2="56" y2="240" stroke-width="1"></line>',
      '<line class="axis" x1="56" y1="240" x2="584" y2="240" stroke-width="1"></line>',
    ]);
    expect(Array.from(svg.querySelectorAll("text.axis-title")).map((el) => el.outerHTML)).toEqual([
      '<text class="axis-title" x="320" y="276" font-size="11" text-anchor="middle">Keyframe distance (s)</text>',
      '<text class="axis-title" x="12" y="128" font-size="11" text-anchor="middle" transform="rotate(-90 12 128)">' +
        "Decode time (ms)</text>",
    ]);
  });

  // Every seek landing on a keyframe and decoding instantly leaves nothing to scale by; the axes
  // then run to one rather than dividing by zero.
  it("gives an all-zero run unit axes instead of collapsing them", () => {
    const svg = renderSeekScatter([seekResult({ dist: 0, decodeMs: 0 }), seekResult({ dist: 0, decodeMs: 0 })])!;
    const ticks = Array.from(svg.querySelectorAll("text.tick")).map((el) => el.textContent);
    expect(ticks).toEqual(["0.00", "0", "0.25", "0", "0.50", "1", "0.75", "1", "1.00", "1"]);
    const pts = Array.from(svg.querySelectorAll("circle.pt"));
    expect(pts.map((p) => [p.getAttribute("cx"), p.getAttribute("cy")])).toEqual([
      ["56", "240"],
      ["56", "240"],
    ]);
  });
});

describe("seekSummaryRows", () => {
  it("dashes the figures of a run with nothing in it", () => {
    expect(seekSummaryRows([]).map((row) => [row.label, row.value])).toEqual([
      ["Avg Keyframe Distance", "–"],
      ["Avg Decode Time", "–"],
      ["Max Decode Time", "–"],
    ]);
  });
});

describe("renderGopHistogram", () => {
  it("scales each interval against the longest and calls out the ones well over the average", () => {
    const hist = renderGopHistogram([30, 30, 90]);
    const bars = Array.from(hist.querySelectorAll<HTMLDivElement>(".bar"));
    expect(bars.map((b) => b.style.height)).toEqual(["30px", "30px", "90px"]);
    expect(bars.map((b) => b.classList.contains("tall"))).toEqual([false, false, true]);
    expect(bars[2].title).toBe("90 frames");
  });

  it("draws no bars for a file with no intervals", () => {
    expect(renderGopHistogram([]).children).toHaveLength(0);
  });

  it("keeps a bar too short to see at the floor height", () => {
    const bars = Array.from(renderGopHistogram([1, 100]).querySelectorAll<HTMLDivElement>(".bar"));
    expect(bars.map((b) => b.style.height)).toEqual(["2px", "90px"]);
  });

  it("names a GOP of one frame in the singular", () => {
    const bars = Array.from(renderGopHistogram([1, 30]).querySelectorAll<HTMLDivElement>(".bar"));
    expect(bars.map((b) => b.title)).toEqual(["1 frame", "30 frames"]);
  });

  it("still draws a bar for every GOP of a file with as many GOPs as it has bars", () => {
    const gop = Array.from({ length: MAX_GOP_BARS }, (_, i) => (i === 7 ? 90 : 30));
    const bars = Array.from(renderGopHistogram(gop).querySelectorAll<HTMLDivElement>(".bar"));
    expect(bars.map((b) => b.title)).toEqual(gop.map((len) => `${len} frames`));
    expect(bars.map((b) => b.style.height)).toEqual(gop.map((len) => `${len}px`));
    expect(bars.map((b) => b.classList.contains("tall"))).toEqual(gop.map((len) => len === 90));
  });

  // Past the cap, every bar stands for the same run of consecutive GOPs but the last, which takes
  // what is left; drawn as tall as the longest in its run, an outlier is not averaged away.
  describe("past MAX_GOP_BARS GOPs", () => {
    /** One GOP short of three a bar, so the last bar has two: 20, 30 and 25 frames over and over,
     * but for a 120-frame GOP fifth and a run of 10, 10 and 35 frames after it. */
    function threesWithAnOutlier(): number[] {
      const gop = Array.from({ length: MAX_GOP_BARS * 3 - 1 }, (_, i) => [20, 30, 25][i % 3]);
      gop[4] = 120;
      gop.splice(6, 3, 10, 10, 35);
      return gop;
    }

    it("draws a bar for each run of consecutive GOPs, naming the run and the lengths in it", () => {
      const bars = Array.from(renderGopHistogram(threesWithAnOutlier()).querySelectorAll<HTMLDivElement>(".bar"));
      expect(bars).toHaveLength(MAX_GOP_BARS);
      expect(bars.slice(0, 3).map((b) => b.title)).toEqual([
        "GOPs 1–3: 20–30 frames",
        "GOPs 4–6: 20–120 frames",
        "GOPs 7–9: 10–35 frames",
      ]);
      expect(bars[bars.length - 1].title).toBe(`GOPs ${MAX_GOP_BARS * 3 - 2}–${MAX_GOP_BARS * 3 - 1}: 20–30 frames`);
    });

    it("draws each run as tall as its longest GOP, against the longest of all", () => {
      const bars = Array.from(renderGopHistogram(threesWithAnOutlier()).querySelectorAll<HTMLDivElement>(".bar"));
      // 30 of the outlier's 120 frames is a quarter of the 90px box.
      expect(bars.slice(0, 3).map((b) => b.style.height)).toEqual(["22.5px", "90px", "26.25px"]);
      expect(bars[bars.length - 1].style.height).toBe("22.5px");
    });

    // Against the file's average, about 25.4 frames here, not the run's own: the third run's 35
    // frames are well over its own 18.3 but not over the file's.
    it("calls out a run whose longest GOP is well over the file's average", () => {
      const bars = Array.from(renderGopHistogram(threesWithAnOutlier()).querySelectorAll<HTMLDivElement>(".bar"));
      expect(bars.filter((b) => b.classList.contains("tall")).map((b) => b.title)).toEqual(["GOPs 4–6: 20–120 frames"]);
    });

    it("names a run of one GOP, and lengths that are all the same, once", () => {
      const gop = Array.from({ length: MAX_GOP_BARS + 1 }, () => 30);
      const bars = Array.from(renderGopHistogram(gop).querySelectorAll<HTMLDivElement>(".bar"));
      expect(bars[0].title).toBe("GOPs 1–2: 30 frames");
      expect(bars[bars.length - 1].title).toBe(`GOP ${MAX_GOP_BARS + 1}: 30 frames`);
    });

    // An all-intra file, a keyframe for every frame: 150 GOPs of one frame, three a bar.
    it("names a run of one-frame GOPs in the singular", () => {
      const gop = Array.from({ length: 150 }, () => 1);
      const bars = Array.from(renderGopHistogram(gop).querySelectorAll<HTMLDivElement>(".bar"));
      expect(bars[0].title).toBe("GOPs 1–3: 1 frame");
      expect(bars[bars.length - 1].title).toBe("GOPs 148–150: 1 frame");
    });

    it("keeps a run too short to see at the floor height", () => {
      const gop = Array.from({ length: MAX_GOP_BARS * 2 }, (_, i) => (i < 2 ? 1 : 100));
      const bars = Array.from(renderGopHistogram(gop).querySelectorAll<HTMLDivElement>(".bar"));
      expect(bars.slice(0, 2).map((b) => b.style.height)).toEqual(["2px", "90px"]);
    });

    it("draws no more bars than the cap for a file of thousands of GOPs", () => {
      const gop = Array.from({ length: 5_000 }, (_, i) => (i % 7) + 1);
      const bars = Array.from(renderGopHistogram(gop).querySelectorAll<HTMLDivElement>(".bar"));
      expect(bars).toHaveLength(MAX_GOP_BARS);
      // 5,000 over 60 bars is 84 a bar, the last taking the 44 left: GOPs 4,957 to 5,000.
      expect(bars[bars.length - 1].title).toBe("GOPs 4,957–5,000: 1–7 frames");
    });
  });
});

describe("renderGopStructure", () => {
  it("prints the keyframe structure of the loaded file above the test", () => {
    state.samples = Array.from({ length: 90 }, () => sample(0, 1));
    state.gopLengths = [30, 30, 30];
    state.fps = 30;
    state.hasBFrames = true;
    const panel = renderTab();
    expect(gridValue(panel, "Total Frames")).toBe("90");
    expect(gridValue(panel, "Keyframes")).toBe("3");
    expect(gridValue(panel, "Avg GOP")).toBe("30.0 frames (1.00 s)");
    expect(gridValue(panel, "Min / Max GOP")).toBe("30 / 30 frames");
    expect(panel.querySelector(".badge")!.textContent).toBe("Uses B-frames (cts ≠ dts)");
    expect(panel.querySelector(".badge")!.className).toBe("badge info");
    expect(panel.querySelector(".hist")).not.toBeNull();
    expect(panel.querySelector("h3")!.textContent).toBe("Empirical Seeking Test");
  });

  // An all-intra recording of an hour or so has a keyframe for every frame, more than Math.min or
  // Math.max can take as the arguments a spread makes of them. The cap stands in for the engine's,
  // at a size a test can afford to reach.
  it("reads the keyframe structure of a file with more GOPs than a call can take arguments", () => {
    capArguments(1_000);
    state.gopLengths = Array.from({ length: 5_000 }, (_, i) => (i % 7) + 1);
    state.fps = 30;
    const panel = renderTab();
    expect(gridValue(panel, "Min / Max GOP")).toBe("1 / 7 frames");
    expect(panel.querySelectorAll(".hist .bar")).toHaveLength(MAX_GOP_BARS);
    expect(panel.querySelectorAll<HTMLDivElement>(".hist .bar")[0].style.height).toBe("90px");
  });

  // The page has no caption to put it in, so the line sits under the bars instead.
  it("says under the histogram how many GOPs a bar stands for once it covers more than one", () => {
    state.gopLengths = Array.from({ length: MAX_GOP_BARS * 3 }, () => 30);
    const note = renderTab().querySelector(".hist + .progress-label");
    expect(note?.textContent).toBe("Each bar covers 3 consecutive GOPs and shows the longest.");
  });

  it("says a bar covers up to so many GOPs when the last one covers fewer", () => {
    state.gopLengths = Array.from({ length: 5_000 }, () => 30);
    const note = renderTab().querySelector(".hist + .progress-label");
    expect(note?.textContent).toBe("Each bar covers up to 84 consecutive GOPs and shows the longest.");
  });

  // An hour of all-intra video at 30 fps: 1,800 GOPs a bar, which divides it evenly.
  it("writes a bar's count of GOPs with a thousands separator", () => {
    state.gopLengths = Array.from({ length: 108_000 }, () => 1);
    const note = renderTab().querySelector(".hist + .progress-label");
    expect(note?.textContent).toBe("Each bar covers 1,800 consecutive GOPs and shows the longest.");
  });

  it("says nothing under a histogram whose every bar is one GOP", () => {
    state.gopLengths = Array.from({ length: MAX_GOP_BARS }, () => 30);
    const panel = renderTab();
    expect(panel.querySelector(".hist")).not.toBeNull();
    expect(panel.querySelector(".hist + .progress-label")).toBeNull();
  });

  // No GOP has a shortest or longest length, which a dash says and "0 / 0 frames" does not.
  it("reads an empty file as no GOPs, no histogram and no B-frames", () => {
    const panel = renderTab();
    expect(gridValue(panel, "Keyframes")).toBe("–");
    expect(gridValue(panel, "Avg GOP")).toBe("–");
    expect(gridValue(panel, "Min / Max GOP")).toBe("–");
    expect(panel.querySelector(".badge")!.textContent).toBe("No B-frames");
    expect(panel.querySelector(".badge")!.className).toBe("badge good");
    expect(panel.querySelector(".hist")).toBeNull();
  });

  // A file whose keyframes are not marked, or marked wrongly (every frame a keyframe in a long-GOP
  // stream), has its table emptied at load. The card says why rather than showing nothing to explain
  // the dashes, in the histogram's place.
  it("says why there are no GOPs to measure for a file whose keyframe table is empty", () => {
    state.samples = Array.from({ length: 90 }, () => sample(0, 1));
    const teach = renderTab().querySelectorAll(".teach");
    expect(teach).toHaveLength(3);
    expect(teach[0].textContent).toContain(
      "This file does not mark its keyframes correctly, so there are no GOPs to measure and no keyframe " +
        "distances for the seeking test to report. Its decode times still show what a seek costs.",
    );
    // Right under the B-frames badge, where a file with GOPs has its histogram.
    expect(teach[0].previousElementSibling?.querySelector(".badge")).not.toBeNull();
  });

  // The seeking test refuses to run where the load found this browser cannot decode the video (see
  // runSeekTest), so there are no decode times to point to.
  it("says nothing of decode times for a file whose keyframe table is empty and whose seeking test cannot run", () => {
    state.samples = Array.from({ length: 90 }, () => sample(0, 1));
    state.originalUndecodable = BROWSER_CANNOT_START;
    const note = renderTab().querySelectorAll(".teach")[0].textContent;
    expect(note).toContain(
      "This file does not mark its keyframes correctly, so there are no GOPs to measure and no keyframe " +
        "distances for the seeking test to report.",
    );
    expect(note).not.toContain("decode times");
  });

  // Intra refresh, or I-frames that carry no recovery point: the file marks keyframes, only not ones a
  // decoder can start on.
  it("says a decoder cannot start on the keyframes of a file whose table was emptied for that", () => {
    state.samples = Array.from({ length: 90 }, () => sample(0, 1));
    state.keyframesUnstartable = true;
    const why =
      "This file marks keyframes that a decoder cannot start on: the picture there is rebuilt over the next " +
      "frames (intra refresh) or depends on earlier ones. So there are no GOPs to measure and no keyframe " +
      "distances for the seeking test to report.";
    const panel = renderTab();
    expect(gridValue(panel, "Keyframes")).toBe("–");
    const teach = panel.querySelectorAll(".teach");
    expect(teach).toHaveLength(3);
    expect(teach[0].textContent).toContain(`${why} Its decode times still show what a seek costs.`);
    expect(teach[0].textContent).not.toContain("does not mark its keyframes");

    // Nothing of decode times where the seeking test cannot run.
    state.originalUndecodable = BROWSER_CANNOT_START;
    const note = renderTab().querySelectorAll(".teach")[0].textContent;
    expect(note).toContain(why);
    expect(note).not.toContain("decode times");
  });

  it("says nothing about unmarked keyframes for a file that has them", () => {
    state.gopLengths = [30, 30, 30];
    const teach = Array.from(renderTab().querySelectorAll(".teach")).map((t) => t.textContent ?? "");
    expect(teach).toHaveLength(2);
    expect(teach.some((t) => t.includes("does not mark its keyframes"))).toBe(false);
  });

  it("offers a hundred sampled timestamps to begin with, in steps of one from five to two hundred", () => {
    const panel = renderTab();
    const count = panel.querySelector<HTMLInputElement>("#seekN")!;
    expect(count.value).toBe("100");
    expect([count.min, count.max, count.step]).toEqual(["5", "200", "1"]);
  });
});
