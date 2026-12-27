// The two parsers and the I/O layer are stubbed: what this module does is sequence them, keep the
// drop zone and the address bar in step with where the load got to, and put what came back into
// `state`. That sequencing is what these cases pin down.

import { mountHtml, pickFiles, readIndexHtml } from "@brain-bbqs/test-utils/vitest";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { ChunkedSource } from "../../src/lib/chunkedSource";
import { infoIcon } from "../../src/lib/dom";
import { resetState, state } from "../../src/lib/state";
import type { PacketFindings } from "../../src/lib/videoPackets";
import type { SampleInfo } from "../../src/lib/types";
import { getElements, type AppElements } from "../../src/ui/elements";
import { initFileLoadingUi } from "../../src/ui/fileLoading";
import { allSyncSamples } from "../fixtures/samples";
import { deferred, flush } from "./helpers/async";
import { setUrl } from "./helpers/url";

const INDEX_HTML = readIndexHtml();

const parseWithMp4Box = vi.hoisted(() => vi.fn());
const loadMediabunnyMetadata = vi.hoisted(() => vi.fn());
const fromUrl = vi.hoisted(() => vi.fn());
// The two mediabunny readers, held here so a test can say which one a load opened, and on what.
const { BlobSource, UrlSource } = vi.hoisted(() => ({
  BlobSource: class BlobSource {
    constructor(public blob: Blob) {}
  },
  UrlSource: class UrlSource {
    // Only set where the load passes options, so a plain one compares equal to `new UrlSource(url)`.
    declare options?: unknown;
    constructor(
      public url: string,
      options?: unknown,
    ) {
      if (options !== undefined) this.options = options;
    }
  },
}));
/** Every mediabunny Input disposed since the test began, in order. */
const disposedInputs = vi.hoisted((): unknown[] => []);
/** When `hold` is set, the next load of mediabunny waits for it, standing in for a slow download. */
const mediabunnyLoad = vi.hoisted((): { hold: Promise<void> | null } => ({ hold: null }));
/** The frames the parsed sample table holds, where it says they stop being readable, where its
 * keyframes are shown, and how far ahead of mediabunny's the clock a cut reads it by runs, which a test
 * can set. */
const parsed = vi.hoisted(
  (): {
    samples: SampleInfo[];
    unreadableFromSec: number | null;
    keyframeTimestampsSec: number[];
    rawShiftSec: number | null;
  } => ({
    samples: [],
    unreadableFromSec: null,
    keyframeTimestampsSec: [],
    rawShiftSec: null,
  }),
);

/** The parse's reading of the video track's samples, out of `parsed`, recording which track it was
 * asked to read and by what clock. */
const extractSampleAnalysis = vi.hoisted(() =>
  vi.fn<(file: unknown, trackId: number, timescale: number) => object>(() => ({
    samples: parsed.samples,
    gopLengths: [1],
    hasBFrames: true,
    keyframeTimestampsSec: parsed.keyframeTimestampsSec,
    // A table of its own, so which of the two is copied where shows.
    keyframeSeekTimesSec: [-0.25],
    decodeLagSec: 0.0625,
    unreadableFromSec: parsed.unreadableFromSec,
    // Not the samples' own times, so whether the load kept the parse's list or worked one out shows.
    frameTimesSec: [0, 0.5],
    rawShiftSec: parsed.rawShiftSec,
  })),
);

// The pure readings of the parse (the frame list, the audio track, the NAL layout) are the real ones,
// over whatever stand-in for mp4box's file a test hands back.
vi.mock("../../src/lib/mp4boxParser", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/mp4boxParser")>()),
  parseWithMp4Box,
  extractBoxTree: () => [{ type: "moov", start: 0, size: 100, children: [] }],
  detectFaststart: () => true,
  extractSampleAnalysis,
  extractDeclaredBitrate: () => ({ avgBitrate: 500_000, maxBitrate: 500_000 }),
}));

/** What the packet reads (lib/videoPackets) come back with, which a test can set, and what the
 * reader handed to them was made over. */
const packets = vi.hoisted(() => ({
  findings: null as PacketFindings | null,
  readers: [] as unknown[],
}));
/** What they find on an ordinary file. */
const NO_FINDINGS: PacketFindings = {
  browserCannotStart: false,
  keyframesMislabelled: false,
  keyframesUnstartable: false,
};
const readPacketFindings = vi.hoisted(() => vi.fn());
const ffmpegDecodeStart = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/videoPackets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/videoPackets")>()),
  packetReader: (_mb: unknown, track: unknown) => {
    packets.readers.push(track);
    return { reader: track };
  },
  readPacketFindings,
  ffmpegDecodeStart,
}));

vi.mock("../../src/lib/mediabunnyMeta", () => ({ loadMediabunnyMetadata }));

vi.mock("../../src/lib/mediabunny", () => ({
  ensureMediabunny: async () => {
    const hold = mediabunnyLoad.hold;
    mediabunnyLoad.hold = null;
    if (hold) await hold;
    return {
      ALL_FORMATS: [],
      BlobSource,
      UrlSource,
      Input: class {
        constructor(public options: unknown) {}
        dispose(): void {
          disposedInputs.push(this);
        }
      },
    };
  },
}));

/** The metadata a successful load comes back with. */
function metadata(over: Record<string, unknown> = {}) {
  return {
    format: "MP4",
    mimeType: "video/mp4",
    duration: 30,
    tags: null,
    tracks: [{ kind: "video", codec: "avc", codecString: "avc1.640020", codecInfo: null, packetRate: 30, bitrate: 1 }],
    videoTrack: { id: 1 },
    fps: 30,
    ...over,
  };
}

function mountApp(): AppElements {
  mountHtml(INDEX_HTML);
  return getElements();
}

function videoFile(name = "clip.mp4"): File {
  return new File([new Uint8Array(1024)], name, { type: "video/mp4" });
}

/** What `dataTransfer.types` lists for a file dragged in from the desktop. */
const FILE_DRAG: readonly string[] = ["Files"];
/** What it lists for a link dragged from another tab's address bar or page. */
const LINK_DRAG: readonly string[] = ["text/uri-list", "text/plain"];
/** What it lists for selected text dragged from a page. */
const TEXT_DRAG: readonly string[] = ["text/plain"];

/** A bubbling, cancelable drag event of `type` carrying `types`, and `files` for a drop. jsdom has no
 * DragEvent or DataTransfer, so the event is a plain one with the part the app reads attached. */
function dragEvent(type: string, types: readonly string[], files: File[] = []): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types, files } });
  return event;
}

/** The reader the last load handed to mediabunny's `Input`. */
function mediabunnyReader(): unknown {
  return (state.input as unknown as { options: { source: unknown } }).options.source;
}

let els: AppElements;
let onLoaded: Mock<() => void>;

beforeEach(() => {
  setUrl("");
  resetState();
  disposedInputs.length = 0;
  mediabunnyLoad.hold = null;
  parsed.samples = [{ size: 1, ctsSec: 0, is_sync: true }];
  parsed.unreadableFromSec = null;
  parsed.keyframeTimestampsSec = [0];
  parsed.rawShiftSec = null;
  packets.readers.length = 0;
  vi.clearAllMocks();
  readPacketFindings.mockImplementation(async () => NO_FINDINGS);
  ffmpegDecodeStart.mockResolvedValue({ index: 0, open: false });
  parseWithMp4Box.mockResolvedValue({ mp4boxFile: {}, info: { videoTracks: [{ id: 1, timescale: 600 }] } });
  loadMediabunnyMetadata.mockResolvedValue(metadata());
  vi.spyOn(ChunkedSource, "fromUrl").mockImplementation(fromUrl);
  els = mountApp();
  onLoaded = vi.fn<() => void>();
});

afterEach(() => vi.restoreAllMocks());

describe("loading a file", () => {
  it("fills in the state the tabs render from, and shows them", async () => {
    const file = videoFile();
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(file);

    expect(state.source!.name).toBe("clip.mp4");
    expect(state.file).toBe(file);
    expect(mediabunnyReader()).toStrictEqual(new BlobSource(file));
    expect(state.format).toBe("MP4");
    expect(state.duration).toBe(30);
    expect(state.wholeDuration).toBe(null);
    expect(state.fps).toBe(30);
    expect(state.faststart).toBe(true);
    expect(state.boxes).toHaveLength(1);
    expect(state.samples).toEqual([{ size: 1, ctsSec: 0, is_sync: true }]);
    expect(state.gopLengths).toEqual([1]);
    expect(state.hasBFrames).toBe(true);
    expect(state.keyframeTimestampsSec).toEqual([0]);
    expect(state.keyframeSeekTimesSec).toEqual([-0.25]);
    expect(state.decodeLagSec).toBe(0.0625);
    expect(state.unreadableFromSec).toBe(null);
    // The parse's own, counted from the first frame: a file cut at its keyframes never counts them.
    expect(state.frameTimesSec).toEqual([0, 0.5]);
    expect(state.rawShiftSec).toBeNull();
    expect(state.videoTrackId).toBe(1);
    expect(state.audioTrackId).toBeNull();
    expect(state.declaredVideoBitrate).toEqual({ avgBitrate: 500_000, maxBitrate: 500_000 });
    expect(els.app.style.display).toBe("block");
    expect(onLoaded).toHaveBeenCalledOnce();
  });

  // Null leaves the edit list to ffmpeg; any number, none at all included (a list at another rate,
  // which mediabunny ignores), has the cuts read the file with the list ignored (see buildCutArgs).
  it.each([null, 0, 0.125])("keeps the clock the cuts read the file by as the parse reads it (%s)", async (shift) => {
    parsed.rawShiftSec = shift;
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.rawShiftSec).toBe(shift);
  });

  // ffmpeg's `-movflags frag_keyframe+global_sidx` leaves every fragment after the first pointing at
  // the wrong bytes. mediabunny reads them as frames all the same, 30 s of a file only 3 s of which
  // decode; ended where they start, every tab samples, seeks and encodes within the 3 s that do.
  it("ends the file where its frames stop being readable", async () => {
    parsed.unreadableFromSec = 3;
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    expect(state.duration).toBe(3);
    expect(state.unreadableFromSec).toBe(3);
    // Kept for the figures about every frame and byte in the file, which are taken over all of it.
    expect(state.wholeDuration).toBe(30);
  });

  it("estimates a frame rate over the whole file where its frames stop being readable early", async () => {
    parsed.unreadableFromSec = 3;
    loadMediabunnyMetadata.mockResolvedValue(metadata({ fps: null }));
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    // One sample across the thirty seconds it is one of, not the three that can be read.
    expect(state.fps).toBeCloseTo(1 / 30, 5);
  });

  it("keeps mediabunny's duration where the frames stop being readable only after it", async () => {
    parsed.unreadableFromSec = 40;
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    expect(state.duration).toBe(30);
    expect(state.wholeDuration).toBe(null);
  });

  it("shows no size for an empty file rather than a zero", async () => {
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(new File([], "empty.mp4", { type: "video/mp4" }));
    expect(els.miniName.textContent).toBe("empty.mp4");
    expect(els.miniSize.textContent).toBe("");
  });

  it("collapses the drop zone down to the file's name and size", async () => {
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile());

    expect(els.dropZone.classList.contains("collapsed")).toBe(true);
    expect(els.miniName.textContent).toBe("clip.mp4");
    expect(els.miniSize.textContent).toBe("(1.0 KB)");
  });

  // Read off the name slot as the load reaches the I/O layer, the box parser (before and after it
  // reports progress) and the metadata reader.
  it("names each stage as it goes, including how far the parse has got", async () => {
    const stages: string[] = [];
    const stage = (): number => stages.push(els.miniName.textContent!);
    const fromFile = ChunkedSource.fromFile;
    vi.spyOn(ChunkedSource, "fromFile").mockImplementation((file: File) => {
      stage();
      return fromFile(file);
    });
    parseWithMp4Box.mockImplementation(async (_source: unknown, onProgress: (p: number) => void) => {
      stage();
      onProgress(0.5);
      stage();
      return { mp4boxFile: {}, info: { videoTracks: [{ id: 1, timescale: 600 }] } };
    });
    loadMediabunnyMetadata.mockImplementation(async () => {
      stage();
      return metadata();
    });
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    expect(stages).toEqual([
      "Reading file…",
      "Parsing MP4 structure (mp4box.js)…",
      "Parsing MP4 structure… 50%",
      "Reading metadata (mediabunny)…",
    ]);
  });

  it("estimates a frame rate from the sample table when mediabunny reports none", async () => {
    loadMediabunnyMetadata.mockResolvedValue(metadata({ fps: null }));
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile());
    // One sample across thirty seconds.
    expect(state.fps).toBeCloseTo(1 / 30, 5);
  });

  it("has no frame rate to estimate when the file has no duration either", async () => {
    loadMediabunnyMetadata.mockResolvedValue(metadata({ fps: null, duration: null }));
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile());
    expect(state.fps).toBeNull();
  });

  // A URL is loaded first, so the address has a `src` for the file load to clear.
  it("leaves the address bar clean, since a local file cannot be shared by link", async () => {
    fromUrl.mockResolvedValue(ChunkedSource.fromFile(videoFile("remote.mp4")));
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/remote.mp4");
    expect(new URL(window.location.href).searchParams.get("src")).toBe("https://example.org/remote.mp4");

    await loader.loadFile(videoFile());

    expect(new URL(window.location.href).searchParams.has("src")).toBe(false);
  });
});

describe("loading a URL", () => {
  // What the real factory hands back for a server that serves ranges: a URL source with no file.
  beforeEach(() => {
    fromUrl.mockImplementation((url: string, name?: string) => {
      const source = ChunkedSource.fromFile(videoFile(name ?? "remote.mp4"));
      source.kind = "url";
      source.url = url;
      source.file = null;
      return Promise.resolve(source);
    });
  });

  it("puts the URL in the address bar, so the loaded file can be handed on", async () => {
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/remote.mp4");

    expect(fromUrl).toHaveBeenCalledWith("https://example.org/remote.mp4", undefined);
    expect(new URL(window.location.href).searchParams.get("src")).toBe("https://example.org/remote.mp4");
  });

  it("takes the name a caller knows, for an endpoint whose URL does not carry one", async () => {
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/download/", "session-1.mp4");
    expect(fromUrl).toHaveBeenCalledWith("https://example.org/download/", "session-1.mp4");
  });

  it("has mediabunny read a URL served in ranges over the network, and keeps no file", async () => {
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/remote.mp4");

    expect(mediabunnyReader()).toStrictEqual(new UrlSource("https://example.org/remote.mp4"));
    expect(state.file).toBeNull();
  });

  // What the real factory hands back for a server that would not promise ranges: the whole file,
  // downloaded.
  it("has mediabunny read a URL that had to be downloaded from the downloaded file, and keeps that file", async () => {
    const downloaded = videoFile("remote.mp4");
    fromUrl.mockResolvedValue(ChunkedSource.fromFile(downloaded));
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/remote.mp4");

    expect(mediabunnyReader()).toStrictEqual(new BlobSource(downloaded));
    expect(state.file).toBe(downloaded);
  });

  it("opens what a shared link names, without being asked", async () => {
    setUrl("?src=" + encodeURIComponent("https://example.org/shared.mp4"));
    initFileLoadingUi(els, { onLoaded });
    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalled());

    expect(fromUrl).toHaveBeenCalledWith("https://example.org/shared.mp4", undefined);
    expect(els.urlInput.value).toBe("https://example.org/shared.mp4");
    expect(els.urlRow.style.display).toBe("flex");
  });
});

describe("when a load fails", () => {
  it("shows why, and brings the drop zone back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    parseWithMp4Box.mockRejectedValue(new Error("mp4box could not parse this file"));
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    expect(els.errorMsg.textContent).toBe("mp4box could not parse this file");
    expect(els.errorMsg.style.display).toBe("block");
    expect(els.dropZone.classList.contains("collapsed")).toBe(false);
    expect(onLoaded).not.toHaveBeenCalled();
  });

  it("says so when the file holds no video track to analyse", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    parseWithMp4Box.mockResolvedValue({ mp4boxFile: {}, info: { videoTracks: [] } });
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    expect(els.errorMsg.textContent).toBe("No video track found in this file.");
  });

  // With empty_moov or delay_moov as well as global_sidx, ffmpeg puts no frame in the moov's own table:
  // every frame is in a fragment pointing at the wrong bytes, and none of them decodes. mediabunny
  // reads them as frames all the same, so ended where they stop being readable the file would read
  // as no time at all, or less than a frame, or (copied from part-way in) less than none. Nor has a
  // file whose readable frames are all shown before zero anything to show, every tab starting there.
  describe.each([
    { case: "its first frame, shown after zero", samples: [0.1, 1 / 15], unreadableFromSec: 1 / 15 },
    { case: "its first frame, shown at zero", samples: [0, 1 / 30], unreadableFromSec: 0 },
    { case: "its first frame, shown before zero", samples: [-1.3, -1.2], unreadableFromSec: -1.3 },
    { case: "zero, its readable frames all being shown before it", samples: [-1, -0.5, 0], unreadableFromSec: 0 },
  ])("refuses a file whose frames stop being readable at $case", ({ samples, unreadableFromSec }) => {
    it("and says why, opening nothing in mediabunny", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      parsed.samples = samples.map((ctsSec) => ({ size: 1, ctsSec, is_sync: true }));
      parsed.unreadableFromSec = unreadableFromSec;
      const loader = initFileLoadingUi(els, { onLoaded });

      await loader.loadFile(videoFile());

      expect(els.errorMsg.textContent).toBe(
        "No frame of this file can be read: every fragment points at the wrong bytes, as ffmpeg writes " +
          "them when global_sidx is among its -movflags but neither default_base_moof nor omit_tfhd_offset is.",
      );
      expect(els.app.style.display).toBe("none");
      expect(onLoaded).not.toHaveBeenCalled();
      expect(loadMediabunnyMetadata).not.toHaveBeenCalled();
      expect(state.source).toBe(null);
      expect(state.duration).toBe(null);
    });
  });

  it("clears the previous failure when the next load starts", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    parseWithMp4Box.mockRejectedValueOnce(new Error("bad file"));
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile());

    await loader.loadFile(videoFile());

    expect(els.errorMsg.style.display).toBe("none");
  });

  // The load let go of the file before it at its start, so the tabs still on screen would be
  // showing a file that is no longer open, under an error about another.
  it("takes the previous file's tabs down, and keeps nothing of the file that failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile("good.mp4"));
    expect(els.app.style.display).toBe("block");
    parseWithMp4Box.mockRejectedValueOnce(new Error("bad.mp4 is not an MP4"));

    await loader.loadFile(videoFile("bad.mp4"));

    expect(els.app.style.display).toBe("none");
    expect(els.errorMsg.textContent).toBe("bad.mp4 is not an MP4");
    expect(els.errorMsg.style.display).toBe("block");
    expect(els.dropZone.classList.contains("collapsed")).toBe(false);
    expect(state.source).toBeNull();
    expect(state.boxes).toEqual([]);
    expect(onLoaded).toHaveBeenCalledOnce();
  });

  it("releases the mediabunny Input it opened when reading the metadata fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    loadMediabunnyMetadata.mockRejectedValueOnce(new Error("mediabunny could not read it"));
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    expect(disposedInputs).toHaveLength(1);
    expect(disposedInputs[0]).toBe(loadMediabunnyMetadata.mock.calls[0][0]);
    expect(state.input).toBeNull();
    expect(els.errorMsg.textContent).toBe("mediabunny could not read it");
  });

  // Drawing the tabs is the last step and can throw too (a file too long for one of them, say), by
  // which point the state holds the whole file.
  it("leaves nothing loaded when drawing the tabs fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    onLoaded.mockImplementationOnce(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadFile(videoFile());

    expect(els.app.style.display).toBe("none");
    expect(els.errorMsg.textContent).toBe("Maximum call stack size exceeded");
    expect(state.source).toBeNull();
    expect(state.input).toBeNull();
    expect(disposedInputs).toHaveLength(1);
  });

  // Nothing is loaded after a failure, as after Reset, so a reload or a shared copy of the address
  // should not open the file before it.
  it("takes the previous file's link out of the address bar", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/good.mp4");
    expect(new URL(window.location.href).searchParams.get("src")).toBe("https://example.org/good.mp4");
    parseWithMp4Box.mockRejectedValueOnce(new Error("bad.mp4 is not an MP4"));

    await loader.loadFile(videoFile("bad.mp4"));

    expect(new URL(window.location.href).searchParams.has("src")).toBe(false);
  });

  // A URL that failed may open on a second try (a dropped connection, a host that was down), so its
  // own link stays for a reload to retry, where a failed local file leaves nothing to reload.
  it("keeps a failed URL's own link in the address bar, so a reload tries it again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    onLoaded.mockImplementationOnce(() => {
      throw new RangeError("Maximum call stack size exceeded");
    });
    const loader = initFileLoadingUi(els, { onLoaded });

    await loader.loadUrl("https://example.org/remote.mp4");

    expect(state.source).toBeNull();
    expect(new URL(window.location.href).searchParams.get("src")).toBe("https://example.org/remote.mp4");
  });

  it("puts a failed URL's link in place of the file before it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/good.mp4");
    parseWithMp4Box.mockRejectedValueOnce(new Error("bad.mp4 is not an MP4"));

    await loader.loadUrl("https://example.org/bad.mp4");

    expect(new URL(window.location.href).searchParams.get("src")).toBe("https://example.org/bad.mp4");
  });

  it("keeps a shared link that failed to open", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    parseWithMp4Box.mockRejectedValueOnce(new Error("shared.mp4 is not an MP4"));
    setUrl("?src=" + encodeURIComponent("https://example.org/shared.mp4"));
    initFileLoadingUi(els, { onLoaded });
    await vi.waitFor(() => expect(els.errorMsg.textContent).toBe("shared.mp4 is not an MP4"));

    expect(new URL(window.location.href).searchParams.get("src")).toBe("https://example.org/shared.mp4");
  });
});

type ParseResult = { mp4boxFile: object; info: { videoTracks: { id: number; timescale: number }[] } };
type Metadata = ReturnType<typeof metadata>;

const PARSED: ParseResult = { mp4boxFile: {}, info: { videoTracks: [{ id: 1, timescale: 600 }] } };

// Asked once, as the file loads: the A/B window, the sample picker's preview and the seeking test
// each read the answer rather than finding out by failing to decode.
describe("whether this browser decodes the video", () => {
  /** The metadata of a file whose video track answers canDecode with `canDecode`, and whose codec is
   * `codec`, described as the codec knowledge base would (`family`, or nothing it knows). */
  function metadataOf(canDecode: unknown, codec = "hevc", family: string | null = "H.265 / HEVC") {
    const base = metadata();
    return metadata({
      videoTrack: { id: 1, canDecode },
      tracks: [{ ...base.tracks[0], codec, codecInfo: family ? { family } : null }],
    });
  }

  it("notes a video it does not decode, naming the codec", async () => {
    loadMediabunnyMetadata.mockResolvedValue(metadataOf(async () => false));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.originalUndecodable).toBe("this browser cannot decode H.265 / HEVC");
    expect(onLoaded).toHaveBeenCalledOnce();
  });

  it("says so without a name for a codec it knows nothing of", async () => {
    loadMediabunnyMetadata.mockResolvedValue(metadataOf(async () => false, "unknown", null));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.originalUndecodable).toBe("this browser cannot decode this video's codec");
  });

  it("notes nothing for a video it decodes", async () => {
    const canDecode = vi.fn(async () => true);
    loadMediabunnyMetadata.mockResolvedValue(metadataOf(canDecode));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(canDecode).toHaveBeenCalledOnce();
    expect(state.originalUndecodable).toBeNull();
  });

  // A check that cannot answer is no reason to hide the original: the panes then fail as they did
  // before there was a check, and say why where they do.
  it.each([
    ["has no such method", undefined],
    [
      "throws as it is called",
      () => {
        throw new TypeError("not a decoder");
      },
    ],
    ["rejects", () => Promise.reject(new Error("no decoder config"))],
  ])("counts the video as decodable when the check %s", async (_case, canDecode) => {
    loadMediabunnyMetadata.mockResolvedValue(metadataOf(canDecode));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.originalUndecodable).toBeNull();
    expect(state.source!.name).toBe("clip.mp4");
    expect(onLoaded).toHaveBeenCalledOnce();
  });

  it("notes nothing for a file without a video track mediabunny can read", async () => {
    loadMediabunnyMetadata.mockResolvedValue(metadata({ videoTrack: null }));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.originalUndecodable).toBeNull();
  });

  it("forgets the note with the file, at Reset and at the next load", async () => {
    loadMediabunnyMetadata.mockResolvedValue(metadataOf(async () => false));
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile("a.mp4"));
    els.resetBtn.click();
    expect(state.originalUndecodable).toBeNull();

    await loader.loadFile(videoFile("a.mp4"));
    loadMediabunnyMetadata.mockResolvedValue(metadataOf(async () => true));
    await loader.loadFile(videoFile("b.mp4"));
    expect(state.source!.name).toBe("b.mp4");
    expect(state.originalUndecodable).toBeNull();
  });

  it("writes nothing for a load Reset cut short while the check was out", async () => {
    const answer = deferred<boolean>();
    loadMediabunnyMetadata.mockResolvedValue(metadataOf(() => answer.promise));
    const loader = initFileLoadingUi(els, { onLoaded });
    const pending = loader.loadFile(videoFile());
    await vi.waitFor(() => expect(loadMediabunnyMetadata).toHaveBeenCalledOnce());
    await flush();

    els.resetBtn.click();
    answer.resolve(false);
    await pending;

    expect(state.originalUndecodable).toBeNull();
    expect(state.source).toBeNull();
    expect(onLoaded).not.toHaveBeenCalled();
    expect(disposedInputs).toEqual([loadMediabunnyMetadata.mock.calls[0][0]]);
  });
});

// What the video's own packets say, read once as the file loads (see lib/videoPackets): where
// ffmpeg's decoder starts, whether the keyframe table can be trusted, and whether this browser can
// start decoding anywhere.
describe("what the load reads off the video's packets", () => {
  function findings(over: Partial<PacketFindings>): void {
    readPacketFindings.mockResolvedValue({ ...NO_FINDINGS, ...over });
  }

  /** A parse whose video track, 1, packs its H.264 NAL units behind four-byte lengths. */
  function avcParse(): void {
    const stsd = { entries: [{ avcC: { lengthSizeMinusOne: 3 } }] };
    const traks = [{ tkhd: { track_id: 1 }, mdia: { minf: { stbl: { stsd } } } }];
    parseWithMp4Box.mockResolvedValue({
      mp4boxFile: { moov: { traks } },
      info: { videoTracks: [{ id: 1, timescale: 600 }] },
    });
  }

  it("reads them through mediabunny's video track, with the tables, the duration and the codec's answer", async () => {
    avcParse();
    parsed.samples = allSyncSamples(3);
    parsed.keyframeTimestampsSec = [0, 1 / 30, 2 / 30];
    parsed.unreadableFromSec = 3;
    const track = { id: 1, canDecode: async () => true };
    loadMediabunnyMetadata.mockResolvedValue(metadata({ videoTrack: track }));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());

    expect(packets.readers).toEqual([track]);
    expect(readPacketFindings).toHaveBeenCalledWith(
      { reader: track },
      // The keyframe checks look no further into the file than where it stops being readable.
      {
        samples: parsed.samples,
        keyframeTimesSec: [0, 1 / 30, 2 / 30],
        layout: { codec: "avc", lengthSize: 4 },
        readableSeconds: 3,
        browserDecodes: true,
      },
    );
  });

  // ffmpeg outputs nothing decoded ahead of the first frame it can start on, so the frames a trim
  // counts start there, which the frames' own NAL units say.
  it("counts a file's frames from where ffmpeg's decoder starts when it has no keyframe to cut at", async () => {
    avcParse();
    parsed.samples = allSyncSamples(4);
    parsed.keyframeTimestampsSec = [];
    ffmpegDecodeStart.mockResolvedValue({ index: 2, open: false });
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(ffmpegDecodeStart).toHaveBeenCalledWith({ reader: { id: 1 } }, { codec: "avc", lengthSize: 4 });
    expect(state.frameTimesSec).toEqual([2 / 30, 3 / 30]);
  });

  // A recording begun part-way into a long GOP has its first IDR hundreds of packets in, tens of
  // megabytes over a URL, all for a count a file cut at its keyframes never uses.
  it("reads nothing to find where ffmpeg's decoder starts on a file it cuts at its keyframes", async () => {
    avcParse();
    parsed.samples = allSyncSamples(4);
    ffmpegDecodeStart.mockResolvedValue({ index: 2, open: false });
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(ffmpegDecodeStart).not.toHaveBeenCalled();
    expect(state.frameTimesSec).toEqual([0, 0.5]);
  });

  it("empties a keyframe table that calls every frame a keyframe when the frames say otherwise", async () => {
    parsed.samples = allSyncSamples(3);
    findings({ keyframesMislabelled: true });
    ffmpegDecodeStart.mockResolvedValue({ index: 1, open: false });
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.keyframeTimestampsSec).toEqual([]);
    expect(state.keyframeSeekTimesSec).toEqual([]);
    expect(state.gopLengths).toEqual([]);
    expect(state.samples.map((s) => s.is_sync)).toEqual([false, false, false]);
    // Trimmed now, so its frames are counted from where ffmpeg's decoder starts.
    expect(state.frameTimesSec).toEqual([1 / 30, 2 / 30]);
  });

  // Intra refresh, or I-frames that carry no recovery point: a copy cut at one starts late or comes out
  // empty, so its stretches are trimmed as a file's without keyframes are, and the GOP card says why.
  it("empties a keyframe table whose keyframes a decoder cannot start on, and notes that it did", async () => {
    avcParse();
    parsed.samples = allSyncSamples(4).map((s, i) => ({ ...s, is_sync: i % 2 === 0 }));
    findings({ keyframesUnstartable: true });
    ffmpegDecodeStart.mockResolvedValue({ index: 1, open: true });
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.keyframesUnstartable).toBe(true);
    expect(state.keyframeTimestampsSec).toEqual([]);
    expect(state.keyframeSeekTimesSec).toEqual([]);
    expect(state.gopLengths).toEqual([]);
    expect(state.samples.map((s) => s.is_sync)).toEqual([false, false, false, false]);
    expect(state.frameTimesSec).toEqual([1 / 30, 2 / 30, 3 / 30]);

    // The next file starts over.
    findings({});
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.keyframesUnstartable).toBe(false);
  });

  it("keeps the table when the frames bear it out", async () => {
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.keyframeTimestampsSec).toEqual([0]);
    expect(state.gopLengths).toEqual([1]);
    expect(state.keyframesUnstartable).toBe(false);
  });

  // getCanvas falls back to the first frame it can start from, and with none every read comes back
  // empty: the panes say so rather than staying black.
  it("notes a video none of whose frames this browser can start decoding from", async () => {
    findings({ browserCannotStart: true });
    loadMediabunnyMetadata.mockResolvedValue(metadata({ videoTrack: { id: 1, canDecode: async () => true } }));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.originalUndecodable).toBe("none of this video's frames is one this browser can start decoding from");
  });

  // The codec is the first reason: no frame decodes at all, wherever it starts.
  it("gives the codec as the reason for a video this browser does not decode at all", async () => {
    findings({ browserCannotStart: true });
    loadMediabunnyMetadata.mockResolvedValue(
      metadata({
        videoTrack: { id: 1, canDecode: async () => false },
        tracks: [{ ...metadata().tracks[0], codec: "hevc", codecInfo: { family: "H.265 / HEVC" } }],
      }),
    );
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(state.originalUndecodable).toBe("this browser cannot decode H.265 / HEVC");
    expect(readPacketFindings.mock.calls[0][1]).toMatchObject({ browserDecodes: false });
  });

  it("reads nothing, and keeps the parse's frames, for a file without a video track mediabunny can read", async () => {
    loadMediabunnyMetadata.mockResolvedValue(metadata({ videoTrack: null }));
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect(readPacketFindings).not.toHaveBeenCalled();
    expect(ffmpegDecodeStart).not.toHaveBeenCalled();
    expect(state.frameTimesSec).toEqual([0, 0.5]);
    expect(state.originalUndecodable).toBeNull();
  });

  // The audio a trim copies is the track ffmpeg copies by itself (see defaultAudioTrackId).
  it("names the tracks a trim maps: the video the frames are read from, and the audio ffmpeg would pick", async () => {
    const traks = [
      { tkhd: { track_id: 4, flags: 3 }, mdia: { hdlr: { handler: "vide" } } },
      { tkhd: { track_id: 5, flags: 2 }, mdia: { hdlr: { handler: "soun" } } },
      { tkhd: { track_id: 6, flags: 3 }, mdia: { hdlr: { handler: "soun" } } },
    ];
    parseWithMp4Box.mockResolvedValue({
      mp4boxFile: { moov: { traks } },
      info: { videoTracks: [{ id: 4, timescale: 600 }] },
    });
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile());
    expect([state.videoTrackId, state.audioTrackId]).toEqual([4, 6]);
  });

  it("forgets the frames, tracks and clock with the file", async () => {
    const traks = [{ tkhd: { track_id: 2, flags: 3 }, mdia: { hdlr: { handler: "soun" } } }];
    parseWithMp4Box.mockResolvedValue({
      mp4boxFile: { moov: { traks } },
      info: { videoTracks: [{ id: 1, timescale: 600 }] },
    });
    parsed.rawShiftSec = 0.125;
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile());
    expect(state.audioTrackId).toBe(2);
    expect(state.rawShiftSec).toBe(0.125);
    els.resetBtn.click();
    expect(state.frameTimesSec).toEqual([]);
    expect(state.rawShiftSec).toBeNull();
    expect(state.videoTrackId).toBeNull();
    expect(state.audioTrackId).toBeNull();
  });
});

/** A track of a stand-in for mp4box's parse: number `id`, holding what `handler` says under the sample
 * entry `type`, marked to be played unless `flags` says otherwise. */
function parsedTrak(id: number, handler: string, type: string, flags = 3) {
  return {
    tkhd: { track_id: id, flags },
    mdia: { hdlr: { handler }, mdhd: { timescale: 15360 }, minf: { stbl: { stsd: { entries: [{ type }] } } } },
    samples: [{}],
  };
}

/**
 * A parse of a file whose track 1 holds video under the sample entry `video`, listed by mp4box as
 * video or not (`listed`), beside an audio track 2 under the sample entry `audio` where there is one.
 */
function parseOf(video: string, listed: boolean, audio?: string): void {
  const traks = [parsedTrak(1, "vide", video), ...(audio ? [parsedTrak(2, "soun", audio)] : [])];
  parseWithMp4Box.mockResolvedValue({
    mp4boxFile: { moov: { traks } },
    info: { videoTracks: listed ? [{ id: 1, timescale: 15360 }] : [] },
  });
}

// mp4box lists a track as video only for the sample entries it parses (avc1, hvc1, vp09, av01, mjp2,
// ...), which left ffmpeg's QuickTime Motion JPEG (`jpeg`), ProRes, MPEG-2 and the rest with "No video
// track found in this file.", though ffmpeg.wasm decodes every one. The track is found by what its
// header says it holds instead (see chooseVideoTrack).
describe("a video track mp4box lists none for", () => {
  it("is loaded, read by what its header says it holds", async () => {
    parseOf("jpeg", false, "sowt");
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile("clip.mov"));
    expect(els.errorMsg.style.display).toBe("none");
    expect(onLoaded).toHaveBeenCalledOnce();
    expect([state.videoTrackId, state.audioTrackId]).toEqual([1, 2]);
  });

  // Its samples are timed in its own ticks, which mp4box gives only for the tracks it lists.
  it("reads its samples by its own clock", async () => {
    parseOf("jpeg", false);
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile("clip.mov"));
    expect(extractSampleAnalysis).toHaveBeenCalledExactlyOnceWith(expect.anything(), 1, 15360);
  });

  // mediabunny reads the same track, and names its codec by its sample entry where it has no name
  // for it (see loadMediabunnyMetadata).
  it("tells mediabunny which video track it is, and what its sample entry calls its codec", async () => {
    parseOf("jpeg", false);
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile("clip.mov"));
    expect(loadMediabunnyMetadata).toHaveBeenCalledWith(state.input, { number: 1, sampleEntry: "jpeg" }, null);
  });
});

// The audio ffmpeg copies is the one the file marks to be played (see defaultAudioTrackId), which the
// builder's note names the codec of and the Inspect tab describes: mediabunny is told which it is.
describe("the audio track a file is read by", () => {
  it("is the one ffmpeg copies, which mediabunny is told the place of among the audio tracks", async () => {
    const traks = [parsedTrak(1, "vide", "jpeg"), parsedTrak(2, "soun", "mp4a", 2), parsedTrak(3, "soun", "sowt")];
    parseWithMp4Box.mockResolvedValue({ mp4boxFile: { moov: { traks } }, info: { videoTracks: [] } });
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile("clip.mov"));
    expect([state.audioTrackId, state.audioFitsMp4]).toEqual([3, false]);
    expect(loadMediabunnyMetadata).toHaveBeenCalledWith(state.input, { number: 1, sampleEntry: "jpeg" }, 2);
  });
});

// Every encode writes an MP4, which cannot hold the PCM or G.711 a MOV can (see mp4HoldsAudio), so such
// audio is encoded to AAC rather than copied; and a stretch is copied out of the source into an MP4
// where both its video and its audio fit one, and into a MOV, which takes the ProRes, PCM and the like
// an MP4 does not, otherwise (see cutContainerFor).
describe("where the file's audio and its cut stretches can go", () => {
  it.each([
    {
      case: "audio an MP4 holds, beside video mp4box lists",
      video: "avc1",
      listed: true,
      audio: "mp4a",
      fits: true,
      cut: "mp4",
    },
    { case: "no audio at all", video: "avc1", listed: true, audio: undefined, fits: true, cut: "mp4" },
    { case: "PCM in a MOV", video: "avc1", listed: true, audio: "sowt", fits: false, cut: "mov" },
    { case: "G.711 in a MOV", video: "avc1", listed: true, audio: "ulaw", fits: false, cut: "mov" },
    { case: "video mp4box lists none for", video: "jpeg", listed: false, audio: "mp4a", fits: true, cut: "mov" },
    // An MP4 holds MPEG-4 Part 2 (under `mp4v`) and Opus alike, and ffmpeg's MOV muxer refuses Opus.
    { case: "MPEG-4 Part 2 beside Opus", video: "mp4v", listed: false, audio: "Opus", fits: true, cut: "mp4" },
    { case: "MPEG-4 Part 2 beside PCM", video: "mp4v", listed: false, audio: "sowt", fits: false, cut: "mov" },
  ])("is read for $case", async ({ video, listed, audio, fits, cut }) => {
    parseOf(video, listed, audio);
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile("clip.mov"));
    expect([state.audioFitsMp4, state.cutContainer]).toEqual([fits, cut]);
  });

  it("is forgotten with the file", async () => {
    parseOf("jpeg", false, "sowt");
    await initFileLoadingUi(els, { onLoaded }).loadFile(videoFile("clip.mov"));
    els.resetBtn.click();
    expect([state.audioFitsMp4, state.cutContainer]).toEqual([true, "mp4"]);
  });
});

// mediabunny counts a sync sample table from 1 whatever its first entry says, so on a table numbered
// from 0 it finds no frame to start decoding from. It is handed the file with the table repaired (see
// lib/stssRepair); ffmpeg, which reads such a table right, is handed the file as it is.
describe("a sync sample table numbered from 0", () => {
  /** A parse whose video track's table starts at byte 100 and counts from 0. */
  function zeroBasedParse(): void {
    const stss = { start: 100, hdr_size: 12, sample_numbers: [0, 30] };
    const traks = [{ tkhd: { track_id: 1 }, mdia: { minf: { stbl: { stss } } } }];
    parseWithMp4Box.mockResolvedValue({
      mp4boxFile: { moov: { traks } },
      info: { videoTracks: [{ id: 1, timescale: 600 }] },
    });
  }

  it("has mediabunny read a local file with the table repaired, and keeps the file as it is", async () => {
    zeroBasedParse();
    const file = videoFile();
    await initFileLoadingUi(els, { onLoaded }).loadFile(file);
    const blob = (mediabunnyReader() as InstanceType<typeof BlobSource>).blob;
    expect(blob).not.toBe(file);
    expect(blob.size).toBe(file.size);
    expect(state.file).toBe(file);
  });

  it("has mediabunny read a URL through a fetch that repairs the table", async () => {
    zeroBasedParse();
    fromUrl.mockImplementation((url: string) => {
      const source = ChunkedSource.fromFile(videoFile("remote.mp4"));
      source.kind = "url";
      source.url = url;
      source.file = null;
      return Promise.resolve(source);
    });
    await initFileLoadingUi(els, { onLoaded }).loadUrl("https://example.org/remote.mp4");
    const reader = mediabunnyReader() as InstanceType<typeof UrlSource>;
    expect(reader.url).toBe("https://example.org/remote.mp4");
    expect((reader.options as { fetchFn: unknown }).fetchFn).toBeTypeOf("function");
  });
});

describe("when loads overlap or are cut short", () => {
  it("keeps the later file when the earlier load finishes after it", async () => {
    const first = deferred<Metadata>();
    loadMediabunnyMetadata.mockReturnValueOnce(first.promise);
    const loader = initFileLoadingUi(els, { onLoaded });
    const firstLoad = loader.loadFile(videoFile("a.mp4"));
    await vi.waitFor(() => expect(loadMediabunnyMetadata).toHaveBeenCalledOnce());
    const firstInput: unknown = loadMediabunnyMetadata.mock.calls[0][0];

    await loader.loadFile(videoFile("b.mp4"));
    first.resolve(metadata({ duration: 99 }));
    await firstLoad;

    expect(state.source!.name).toBe("b.mp4");
    expect(state.duration).toBe(30);
    expect(state.input).toBe(loadMediabunnyMetadata.mock.calls[1][0]);
    expect(disposedInputs).toEqual([firstInput]);
    expect(onLoaded).toHaveBeenCalledOnce();
    expect(els.miniName.textContent).toBe("b.mp4");
    expect(els.errorMsg.style.display).toBe("none");
  });

  it("lets the earlier load write nothing when it finishes first, and the later one everything", async () => {
    const first = deferred<Metadata>();
    const second = deferred<Metadata>();
    loadMediabunnyMetadata.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const loader = initFileLoadingUi(els, { onLoaded });
    const firstLoad = loader.loadFile(videoFile("a.mp4"));
    await vi.waitFor(() => expect(loadMediabunnyMetadata).toHaveBeenCalledTimes(1));
    const secondLoad = loader.loadFile(videoFile("b.mp4"));
    await vi.waitFor(() => expect(loadMediabunnyMetadata).toHaveBeenCalledTimes(2));

    first.resolve(metadata({ duration: 99 }));
    await firstLoad;

    expect(state.source).toBeNull();
    expect(state.input).toBeNull();
    expect(onLoaded).not.toHaveBeenCalled();
    expect(els.app.style.display).toBe("none");
    expect(els.miniName.textContent).toBe("Reading metadata (mediabunny)…");
    expect(disposedInputs).toEqual([loadMediabunnyMetadata.mock.calls[0][0]]);

    second.resolve(metadata());
    await secondLoad;

    expect(state.source!.name).toBe("b.mp4");
    expect(state.duration).toBe(30);
    expect(onLoaded).toHaveBeenCalledOnce();
    expect(els.miniName.textContent).toBe("b.mp4");
  });

  it("says nothing about a replaced load that then fails, nor how far its parse got", async () => {
    const first = deferred<ParseResult>();
    let reportProgress: (p: number) => void = () => {};
    parseWithMp4Box.mockImplementationOnce((_source: unknown, onProgress: (p: number) => void) => {
      reportProgress = onProgress;
      return first.promise;
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const loader = initFileLoadingUi(els, { onLoaded });
    const firstLoad = loader.loadFile(videoFile("a.mp4"));
    await vi.waitFor(() => expect(parseWithMp4Box).toHaveBeenCalledOnce());

    await loader.loadFile(videoFile("b.mp4"));
    reportProgress(0.5);
    first.reject(new Error("a.mp4 is broken"));
    await firstLoad;

    expect(els.miniName.textContent).toBe("b.mp4");
    expect(els.errorMsg.style.display).toBe("none");
    expect(els.dropZone.classList.contains("collapsed")).toBe(true);
    expect(els.app.style.display).toBe("block");
    expect(state.source!.name).toBe("b.mp4");
    expect(error).not.toHaveBeenCalled();
  });

  it("leaves the newer load's bar alone when a replaced load's parse then succeeds", async () => {
    const first = deferred<ParseResult>();
    parseWithMp4Box.mockReturnValueOnce(first.promise);
    const loader = initFileLoadingUi(els, { onLoaded });
    const firstLoad = loader.loadFile(videoFile("a.mp4"));
    await vi.waitFor(() => expect(parseWithMp4Box).toHaveBeenCalledOnce());

    await loader.loadFile(videoFile("b.mp4"));
    first.resolve(PARSED);
    await firstLoad;

    expect(els.miniName.textContent).toBe("b.mp4");
    expect(loadMediabunnyMetadata).toHaveBeenCalledOnce();
    expect(state.source!.name).toBe("b.mp4");
  });

  it("opens no mediabunny Input for a load replaced while mediabunny was still loading", async () => {
    const loading = deferred<void>();
    mediabunnyLoad.hold = loading.promise;
    const loader = initFileLoadingUi(els, { onLoaded });
    const firstLoad = loader.loadFile(videoFile("a.mp4"));
    await vi.waitFor(() => expect(els.miniName.textContent).toBe("Reading metadata (mediabunny)…"));

    await loader.loadFile(videoFile("b.mp4"));
    loading.resolve();
    await firstLoad;

    expect(loadMediabunnyMetadata).toHaveBeenCalledOnce();
    expect(disposedInputs).toEqual([]);
    expect(state.source!.name).toBe("b.mp4");
  });

  it("drops a download that Reset backed out of, rather than opening it when it arrives", async () => {
    const download = deferred<ChunkedSource>();
    fromUrl.mockReturnValueOnce(download.promise);
    const loader = initFileLoadingUi(els, { onLoaded });
    const pending = loader.loadUrl("https://example.org/remote.mp4");

    els.resetBtn.click();
    download.resolve(ChunkedSource.fromFile(videoFile("remote.mp4")));
    await pending;

    expect(parseWithMp4Box).not.toHaveBeenCalled();
    expect(state.source).toBeNull();
    expect(onLoaded).not.toHaveBeenCalled();
    expect(els.app.style.display).toBe("none");
    expect(els.dropZone.classList.contains("collapsed")).toBe(false);
    expect(els.miniName.textContent).toBe("");
    expect(new URL(window.location.href).searchParams.has("src")).toBe(false);
  });

  it("writes nothing from a load Reset cut short part-way, and releases the Input it had opened", async () => {
    const meta = deferred<Metadata>();
    loadMediabunnyMetadata.mockReturnValueOnce(meta.promise);
    const loader = initFileLoadingUi(els, { onLoaded });
    const pending = loader.loadFile(videoFile());
    await vi.waitFor(() => expect(loadMediabunnyMetadata).toHaveBeenCalledOnce());

    els.resetBtn.click();
    meta.resolve(metadata());
    await pending;

    expect(disposedInputs).toEqual([loadMediabunnyMetadata.mock.calls[0][0]]);
    expect(state.input).toBeNull();
    expect(state.source).toBeNull();
    expect(state.samples).toEqual([]);
    expect(onLoaded).not.toHaveBeenCalled();
    expect(els.app.style.display).toBe("none");
    expect(els.dropZone.classList.contains("collapsed")).toBe(false);
    expect(els.miniName.textContent).toBe("");
  });

  // The previous file's tabs stay up while the next one loads, and a seeking run started there
  // finds no track in the emptied state and says so in the slot the loader shares with it.
  it("takes down a failure the previous file's tabs reported while the next file loaded", async () => {
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadFile(videoFile("a.mp4"));
    const parse = deferred<ParseResult>();
    parseWithMp4Box.mockReturnValueOnce(parse.promise);
    const pending = loader.loadFile(videoFile("b.mp4"));
    await vi.waitFor(() => expect(parseWithMp4Box).toHaveBeenCalledTimes(2));

    const slot = document.getElementById("errorMsg")!;
    slot.textContent = "Seeking test failed: No video track loaded";
    slot.style.display = "block";
    parse.resolve(PARSED);
    await pending;

    expect(state.source!.name).toBe("b.mp4");
    expect(els.errorMsg.style.display).toBe("none");
  });

  // What the demos page reads to decide whether to show the tabs when it closes.
  it("names no file in the state until the load has finished", async () => {
    const parse = deferred<ParseResult>();
    parseWithMp4Box.mockReturnValueOnce(parse.promise);
    const loader = initFileLoadingUi(els, { onLoaded });
    const pending = loader.loadFile(videoFile());
    await vi.waitFor(() => expect(parseWithMp4Box).toHaveBeenCalledOnce());

    expect(state.source).toBeNull();

    parse.resolve(PARSED);
    await pending;
    expect(state.source!.name).toBe("clip.mp4");
  });
});

describe("the drop zone's controls", () => {
  it("draws the reset button's mark rather than writing one", () => {
    initFileLoadingUi(els, { onLoaded });
    expect(els.resetBtn.querySelector("svg")).not.toBeNull();
  });

  it("loads a dropped file", async () => {
    initFileLoadingUi(els, { onLoaded });
    const event = dragEvent("drop", FILE_DRAG, [videoFile()]);

    els.dropZone.dispatchEvent(event);
    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalled());

    expect(state.source!.name).toBe("clip.mp4");
    expect(event.defaultPrevented).toBe(true);
  });

  it("marks the zone while a file is over it", () => {
    initFileLoadingUi(els, { onLoaded });
    const over = dragEvent("dragover", FILE_DRAG);
    els.dropZone.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    expect(els.dropZone.classList.contains("dragover")).toBe(true);
    els.dropZone.dispatchEvent(new Event("dragleave"));
    expect(els.dropZone.classList.contains("dragover")).toBe(false);
  });

  // A load started on nothing would fail at once, leaving "Reading file…" in the name slot and the
  // error slot shown; both start out empty.
  it("ignores a drop carrying nothing", () => {
    initFileLoadingUi(els, { onLoaded });
    els.dropZone.dispatchEvent(dragEvent("drop", FILE_DRAG, []));
    expect(state.source).toBeNull();
    expect(els.miniName.textContent).toBe("");
    expect(els.errorMsg.style.display).toBe("");
  });

  // The URL box sits inside the zone, and a link dragged from another tab is the quickest way to fill
  // it. Left uncancelled, the browser's own handling puts the text in the box.
  it("leaves a link dragged onto the URL box to the box", () => {
    initFileLoadingUi(els, { onLoaded });
    els.showUrlBtn.click();
    const over = dragEvent("dragover", LINK_DRAG);
    const drop = dragEvent("drop", LINK_DRAG);

    els.urlInput.dispatchEvent(over);
    expect(els.dropZone.classList.contains("dragover")).toBe(false);
    els.urlInput.dispatchEvent(drop);

    expect(over.defaultPrevented).toBe(false);
    expect(drop.defaultPrevented).toBe(false);
    expect(state.source).toBeNull();
    expect(els.miniName.textContent).toBe("");
  });

  // Anywhere else on the zone a link has nowhere to go, and left uncancelled the browser would open
  // it, in a new tab or in place of the app. Refused with no drop effect, so there is no drop either.
  it("refuses a link dragged onto the zone beside the URL box", () => {
    initFileLoadingUi(els, { onLoaded });
    els.showUrlBtn.click();
    const over = dragEvent("dragover", LINK_DRAG);

    els.dropZone.querySelector(".drop-full > div")!.dispatchEvent(over);

    expect(over.defaultPrevented).toBe(true);
    expect((over as DragEvent).dataTransfer!.dropEffect).toBe("none");
    expect(els.dropZone.classList.contains("dragover")).toBe(false);
  });

  // Uncancelled, a file dropped anywhere but the zone is opened by the browser itself, in a new tab
  // or in place of the app.
  it("keeps a file dropped beside the zone from being opened by the browser", () => {
    initFileLoadingUi(els, { onLoaded });
    const over = dragEvent("dragover", FILE_DRAG);
    const drop = dragEvent("drop", FILE_DRAG, [videoFile()]);

    document.body.dispatchEvent(over);
    document.body.dispatchEvent(drop);

    expect(over.defaultPrevented).toBe(true);
    expect(drop.defaultPrevented).toBe(true);
    // Beside the zone is not on it: nothing loads and the zone is not marked.
    expect(state.source).toBeNull();
    expect(els.dropZone.classList.contains("dragover")).toBe(false);
  });

  // A drag event a script makes has no DataTransfer behind it, so there is nothing to tell it by.
  it("leaves a drag that carries no data alone", () => {
    initFileLoadingUi(els, { onLoaded });
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    els.dropZone.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(false);
    expect(els.dropZone.classList.contains("dragover")).toBe(false);
  });

  it("leaves text dropped into an input elsewhere on the page to that input", () => {
    initFileLoadingUi(els, { onLoaded });
    const field = document.createElement("input");
    els.app.append(field);
    const over = dragEvent("dragover", TEXT_DRAG);
    const drop = dragEvent("drop", TEXT_DRAG);

    field.dispatchEvent(over);
    field.dispatchEvent(drop);

    expect(over.defaultPrevented).toBe(false);
    expect(drop.defaultPrevented).toBe(false);
  });

  it("shows and hides the URL box, focusing it when it appears", () => {
    initFileLoadingUi(els, { onLoaded });
    els.showUrlBtn.click();
    expect(els.urlRow.style.display).toBe("flex");
    expect(document.activeElement).toBe(els.urlInput);
    els.showUrlBtn.click();
    expect(els.urlRow.style.display).toBe("none");
  });

  it("loads what the URL box holds, on the button and on Enter", async () => {
    fromUrl.mockResolvedValue(ChunkedSource.fromFile(videoFile("remote.mp4")));
    initFileLoadingUi(els, { onLoaded });

    els.urlInput.value = "  https://example.org/a.mp4  ";
    els.loadUrlBtn.click();
    await vi.waitFor(() => expect(fromUrl).toHaveBeenCalledWith("https://example.org/a.mp4", undefined));

    els.urlInput.value = "https://example.org/b.mp4";
    els.urlInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await vi.waitFor(() => expect(fromUrl).toHaveBeenCalledWith("https://example.org/b.mp4", undefined));
  });

  it("leaves any other key in the URL box alone", () => {
    initFileLoadingUi(els, { onLoaded });
    els.urlInput.value = "https://example.org/a.mp4";
    els.urlInput.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(fromUrl).not.toHaveBeenCalled();
  });

  it("does nothing for an empty URL box", () => {
    initFileLoadingUi(els, { onLoaded });
    els.urlInput.value = "   ";
    els.loadUrlBtn.click();
    expect(fromUrl).not.toHaveBeenCalled();
  });

  // The tabs and the URL row both start out hidden, so they are shown first for Reset to hide.
  it("puts the whole page back when the loaded file is closed", async () => {
    fromUrl.mockResolvedValue(ChunkedSource.fromFile(videoFile("remote.mp4")));
    const loader = initFileLoadingUi(els, { onLoaded });
    await loader.loadUrl("https://example.org/remote.mp4");
    els.showUrlBtn.click();
    els.urlInput.value = "https://example.org/remote.mp4";
    expect(els.app.style.display).toBe("block");
    expect(els.urlRow.style.display).toBe("flex");

    els.resetBtn.click();

    expect(state.source).toBeNull();
    expect(els.app.style.display).toBe("none");
    expect(els.dropZone.classList.contains("collapsed")).toBe(false);
    expect(els.miniName.textContent).toBe("");
    expect(els.miniSize.textContent).toBe("");
    expect(els.urlInput.value).toBe("");
    expect(els.urlRow.style.display).toBe("none");
    expect(new URL(window.location.href).searchParams.has("src")).toBe(false);
  });

  // Reset is a click like any other, so it dismisses an explainer left open in the tabs it takes down.
  it("closes an open info popover when Reset is clicked", () => {
    initFileLoadingUi(els, { onLoaded });
    const icon = infoIcon("Explainer");
    els.app.append(icon);
    icon.querySelector<HTMLButtonElement>(".info-btn")!.click();
    expect(icon.classList.contains("open")).toBe(true);

    els.resetBtn.click();

    expect(icon.classList.contains("open")).toBe(false);
    expect(icon.querySelector(".info-btn")!.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("the file picker", () => {
  afterEach(() => Reflect.deleteProperty(window, "showOpenFilePicker"));

  it("loads what the File System Access picker returned", async () => {
    const file = videoFile("picked.mp4");
    Object.defineProperty(window, "showOpenFilePicker", {
      value: vi.fn().mockResolvedValue([{ getFile: () => Promise.resolve(file) }]),
      configurable: true,
    });
    initFileLoadingUi(els, { onLoaded });

    els.pickFileBtn.click();
    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalled());

    expect(state.source!.name).toBe("picked.mp4");
  });

  // A dismissal is the reader's answer rather than the picker failing, so nothing is warned about
  // and the hidden file input is not tried in its place.
  it("loads nothing when the reader dismissed the picker", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    Object.defineProperty(window, "showOpenFilePicker", {
      value: vi.fn().mockRejectedValue(new DOMException("cancelled", "AbortError")),
      configurable: true,
    });
    const click = vi.spyOn(els.fileInput, "click").mockImplementation(() => {});
    initFileLoadingUi(els, { onLoaded });

    els.pickFileBtn.click();
    await vi.waitFor(() => expect(window.showOpenFilePicker).toHaveBeenCalled());
    await flush();

    expect(warn).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(state.source).toBeNull();
  });

  // A picker that is there but broken (a sandboxed frame, say) is worth noting, not worth losing the
  // file over.
  it("falls back to the hidden file input when the picker fails for any other reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    Object.defineProperty(window, "showOpenFilePicker", {
      value: vi.fn().mockRejectedValue(new Error("not allowed in this frame")),
      configurable: true,
    });
    vi.spyOn(els.fileInput, "click").mockImplementation(() => pickFiles(els.fileInput, [videoFile("fallback.mp4")]));
    initFileLoadingUi(els, { onLoaded });

    els.pickFileBtn.click();
    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalled());

    expect(state.source!.name).toBe("fallback.mp4");
    expect(warn).toHaveBeenCalledOnce();
  });

  // As with an empty drop, a load started on nothing would show in the name and error slots.
  it("loads nothing when the hidden file input comes back empty", async () => {
    const click = vi.spyOn(els.fileInput, "click").mockImplementation(() => {
      Object.defineProperty(els.fileInput, "files", { value: [], configurable: true });
      els.fileInput.onchange!(new Event("change"));
    });
    initFileLoadingUi(els, { onLoaded });

    els.pickFileBtn.click();
    await vi.waitFor(() => expect(click).toHaveBeenCalled());
    await flush();

    expect(state.source).toBeNull();
    expect(onLoaded).not.toHaveBeenCalled();
    expect(els.miniName.textContent).toBe("");
    expect(els.errorMsg.style.display).toBe("");
  });

  it("falls back to the hidden file input where there is no picker", async () => {
    vi.spyOn(els.fileInput, "click").mockImplementation(() => pickFiles(els.fileInput, [videoFile("input.mp4")]));
    initFileLoadingUi(els, { onLoaded });

    els.pickFileBtn.click();
    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalled());

    expect(state.source!.name).toBe("input.mp4");
  });

  // The input stands in for a browser that fires no change event when the pick matches what the
  // input already holds.
  it("opens the same file again from the hidden file input after Reset", async () => {
    const file = videoFile("same.mp4");
    let selected = "";
    Object.defineProperty(els.fileInput, "value", {
      get: (): string => selected,
      set: (value: string): void => {
        selected = value;
      },
      configurable: true,
    });
    vi.spyOn(els.fileInput, "click").mockImplementation(() => {
      const picked = "C:\\fakepath\\" + file.name;
      if (selected === picked) return;
      selected = picked;
      pickFiles(els.fileInput, [file]);
    });
    initFileLoadingUi(els, { onLoaded });
    els.pickFileBtn.click();
    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalledOnce());

    els.resetBtn.click();
    els.pickFileBtn.click();

    await vi.waitFor(() => expect(onLoaded).toHaveBeenCalledTimes(2));
    expect(state.source!.name).toBe("same.mp4");
  });
});
