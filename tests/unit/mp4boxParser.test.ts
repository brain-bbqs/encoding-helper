import type { ISOFile, MP4BoxEditListEntry, MP4BoxInfo, MP4BoxSampleEntry, MP4BoxTrak } from "mp4box";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChunkedSource } from "../../src/lib/chunkedSource";
import {
  canCutStretches,
  chooseVideoTrack,
  declaresConstantBitrate,
  defaultAudioTrackId,
  detectFaststart,
  extractBoxTree,
  extractDeclaredBitrate,
  extractSampleAnalysis,
  firstKeyframeFromZero,
  framesDecodedFrom,
  indexAtOrBefore,
  nalLayout,
  nearestKeyframeAtOrBefore,
  parseWithMp4Box,
  sampleEntryCodec,
  snapToKeyframe,
  stretchStart,
  trackNumber,
  withoutKeyframes,
} from "../../src/lib/mp4boxParser";
import type { BoxNode, SampleAnalysis } from "../../src/lib/types";
import { box, esds } from "../fixtures/mp4Writer";
import { capArguments } from "./helpers/arguments";

// The parser drives mp4box rather than implementing it, so the file object it is handed is a stub:
// what these cases pin down is the feeding loop around it, not mp4box's own box parsing.
const createFile = vi.hoisted(() => vi.fn());
vi.mock("mp4box", () => ({ default: { createFile } }));

describe("nearestKeyframeAtOrBefore", () => {
  const keyframes = [0, 2, 4.5, 10];

  it("returns null when t is before the first keyframe", () => {
    expect(nearestKeyframeAtOrBefore(keyframes, -1)).toBeNull();
  });

  it("returns the exact match when t lands on a keyframe", () => {
    expect(nearestKeyframeAtOrBefore(keyframes, 4.5)).toBe(4.5);
  });

  it("returns the largest keyframe <= t for values in between", () => {
    expect(nearestKeyframeAtOrBefore(keyframes, 3.9)).toBe(2);
  });

  it("returns the last keyframe when t is after all of them", () => {
    expect(nearestKeyframeAtOrBefore(keyframes, 1000)).toBe(10);
  });

  it("returns null for an empty keyframe list", () => {
    expect(nearestKeyframeAtOrBefore([], 5)).toBeNull();
  });

  it("handles a single-keyframe list", () => {
    expect(nearestKeyframeAtOrBefore([3], 3)).toBe(3);
    expect(nearestKeyframeAtOrBefore([3], 2.9)).toBeNull();
    expect(nearestKeyframeAtOrBefore([3], 3.1)).toBe(3);
  });
});

describe("indexAtOrBefore", () => {
  const times = [-0.5, 0, 2, 4.5, 10];

  it("is the index of the last entry at or before t", () => {
    expect(indexAtOrBefore(times, 4.5)).toBe(3);
    expect(indexAtOrBefore(times, 4.4)).toBe(2);
    expect(indexAtOrBefore(times, 0)).toBe(1);
    expect(indexAtOrBefore(times, 1000)).toBe(4);
  });

  it("is -1 before the first entry, and for no entries at all", () => {
    expect(indexAtOrBefore(times, -1)).toBe(-1);
    expect(indexAtOrBefore([], 5)).toBe(-1);
  });

  // Halved each step rather than walked: a long recording has a frame list of millions.
  it("finds an entry in a long list in a few dozen reads rather than one per entry", () => {
    const long = Array.from({ length: 1_000_000 }, (_, i) => i / 30);
    let reads = 0;
    const counted = new Proxy(long, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    expect(indexAtOrBefore(counted, 600_000.5 / 30)).toBe(600_000);
    expect(reads).toBeLessThan(25);
  });
});

describe("snapToKeyframe", () => {
  it("snaps back to the keyframe at or before the second asked for", () => {
    expect(snapToKeyframe([0, 2, 4.5, 10], 3.9)).toBe(2);
    expect(snapToKeyframe([0, 2, 4.5, 10], 4.5)).toBe(4.5);
  });

  // A B-frame file without an edit list presents its first keyframe a couple of frames in, and a
  // stretch started ahead of it had nothing to show for its first frames.
  it("moves a start before the first keyframe up to it", () => {
    expect(snapToKeyframe([1 / 15, 3 + 1 / 15], 0)).toBe(1 / 15);
  });

  // An edit list starting part-way into a GOP puts the keyframe the video is decoded from before
  // zero, where nothing is shown, so no stretch can start there.
  it("never starts a stretch on a keyframe before zero", () => {
    expect(snapToKeyframe([-1.3, 1.7, 4.7], 3)).toBe(1.7);
    expect(snapToKeyframe([-1.3, 1.7, 4.7], 0.5)).toBe(1.7);
  });

  it("takes the second asked for when no keyframe is at or after zero", () => {
    expect(snapToKeyframe([], 5)).toBe(5);
    expect(snapToKeyframe([-1.3], 3)).toBe(3);
  });
});

// The one rule the run and the sample picker's preview start a stretch by, so the frame shown under
// the band is the frame the encode starts on.
describe("stretchStart", () => {
  const timeline = (keyframeTimestampsSec: number[], frameTimesSec: number[] = []) => ({
    keyframeTimestampsSec,
    frameTimesSec,
  });

  it("starts a stretch on a keyframe where the file has one at or after zero to cut at", () => {
    const keyed = timeline([0, 2, 4], [0, 1, 2, 3, 4]);
    expect(canCutStretches(keyed)).toBe(true);
    expect(stretchStart(keyed, 3.5)).toBe(2);
  });

  // Nothing to cut at: the stretch is trimmed out of the whole video, frame for frame, so it starts
  // on the frame on screen at the second asked for.
  it("starts a stretch on the frame on screen at its start where nothing can be cut", () => {
    const frames = Array.from({ length: 90 }, (_, i) => i / 30);
    for (const keyframes of [[], [-1.3]]) {
      expect(canCutStretches(timeline(keyframes))).toBe(false);
      expect(stretchStart(timeline(keyframes, frames), 1.01)).toBe(30 / 30);
      expect(stretchStart(timeline(keyframes, frames), 1.5)).toBe(45 / 30);
    }
  });

  // A copy trimmed part-way into a GOP keeps the frames before its edit, shown before zero, where no
  // stretch can start: one asked for at zero starts on the first frame shown.
  it("never starts a stretch on a frame before zero", () => {
    const frames = [-0.1, -0.05, 0.02, 0.07];
    expect(stretchStart(timeline([], frames), 0)).toBe(0.02);
    expect(stretchStart(timeline([], frames), 0.05)).toBe(0.02);
  });

  it("starts where asked with no frame list to snap to", () => {
    expect(stretchStart(timeline([]), 1.234)).toBe(1.234);
  });
});

describe("framesDecodedFrom", () => {
  /** Frames in decode order shown at `shown` (thirtieths of a second), as an open GOP's I-frame and
   * its B-frames have them: the I-frame shown third, two leading frames decoded after it. */
  const samples = (shown: number[]) => shown.map((s) => ({ size: 1, ctsSec: s / 30, is_sync: false }));

  it("is every frame's time, in the order they are shown, from a clean start", () => {
    expect(framesDecodedFrom(samples([0, 3, 1, 2, 6, 4, 5]), { index: 0, open: false })).toEqual(
      [0, 1, 2, 3, 4, 5, 6].map((s) => s / 30),
    );
  });

  // A recording that began part-way into a GOP decodes nothing before the first frame it can start on.
  it("leaves out every frame decoded before the start", () => {
    expect(framesDecodedFrom(samples([3, 1, 2, 6, 4, 5]), { index: 3, open: false })).toEqual(
      [4, 5, 6].map((s) => s / 30),
    );
  });

  // An open GOP's I-frame: the frames decoded after it but shown before it refer to frames the
  // decoder never had, and it leaves them out; those shown after it stay.
  it("leaves out an open start's leading frames", () => {
    expect(framesDecodedFrom(samples([2, 0, 1, 5, 3, 4]), { index: 0, open: true })).toEqual(
      [2, 3, 4, 5].map((s) => s / 30),
    );
    // A clean start, an IDR with leading pictures that need nothing before it, keeps them.
    expect(framesDecodedFrom(samples([2, 0, 1, 5, 3, 4]), { index: 0, open: false })).toHaveLength(6);
  });

  // An intra refresh whose picture comes whole on a B-frame others refer to (shown third): the P-frame
  // decoded before it (shown fifth) is handed over too, being shown after it. ffmpeg 6.1.1 did so on 4
  // of 99 x264 streams begun on a gradual recovery point.
  it("keeps a frame decoded before an open start and shown after it", () => {
    expect(framesDecodedFrom(samples([0, 4, 2, 1, 3, 6, 5]), { index: 2, open: true })).toEqual(
      [2, 3, 4, 5, 6].map((s) => s / 30),
    );
  });

  // Two frames at one time cannot be told apart by it, so no stretch can be placed among them.
  it("gives no frames at all where two share a time", () => {
    expect(framesDecodedFrom(samples([0, 1, 1, 2]), { index: 0, open: false })).toEqual([]);
  });

  it("gives none for a start past the last frame", () => {
    expect(framesDecodedFrom(samples([0, 1]), { index: 2, open: true })).toEqual([]);
  });
});

describe("withoutKeyframes", () => {
  it("empties the keyframe table, its seek times and GOPs, and marks no frame a keyframe", () => {
    const analysis: SampleAnalysis = {
      samples: [
        { size: 1, ctsSec: 0, is_sync: true },
        { size: 1, ctsSec: 1 / 30, is_sync: true },
      ],
      gopLengths: [1, 1],
      hasBFrames: false,
      keyframeTimestampsSec: [0, 1 / 30],
      keyframeSeekTimesSec: [0, 1 / 30],
      decodeLagSec: 0,
      unreadableFromSec: null,
      frameTimesSec: [0, 1 / 30],
      rawShiftSec: null,
    };
    expect(withoutKeyframes(analysis)).toEqual({
      ...analysis,
      samples: [
        { size: 1, ctsSec: 0, is_sync: false },
        { size: 1, ctsSec: 1 / 30, is_sync: false },
      ],
      gopLengths: [],
      keyframeTimestampsSec: [],
      keyframeSeekTimesSec: [],
    });
    // The analysis it was handed is left as it was.
    expect(analysis.gopLengths).toEqual([1, 1]);
  });
});

describe("nalLayout", () => {
  /** A file whose track 1 has the sample entry `entry`. */
  const fileWith = (entry: unknown): ISOFile =>
    ({
      moov: { traks: [{ tkhd: { track_id: 1 }, mdia: { minf: { stbl: { stsd: { entries: [entry] } } } } }] },
    }) as never;

  it("reads how an H.264 or HEVC track packs its NAL units", () => {
    expect(nalLayout(fileWith({ type: "avc1", avcC: { lengthSizeMinusOne: 3 } }), 1)).toEqual({
      codec: "avc",
      lengthSize: 4,
    });
    expect(nalLayout(fileWith({ type: "avc3", avcC: { lengthSizeMinusOne: 1 } }), 1)).toEqual({
      codec: "avc",
      lengthSize: 2,
    });
    expect(nalLayout(fileWith({ type: "hvc1", hvcC: { lengthSizeMinusOne: 3 } }), 1)).toEqual({
      codec: "hevc",
      lengthSize: 4,
    });
    expect(nalLayout(fileWith({ type: "hev1", hvcC: { lengthSizeMinusOne: 0 } }), 1)).toEqual({
      codec: "hevc",
      lengthSize: 1,
    });
  });

  it("has none to give for another codec, a track it cannot find, or a moov it never read", () => {
    expect(nalLayout(fileWith({ type: "av01" }), 1)).toBeNull();
    expect(nalLayout(fileWith({ type: "avc1" }), 1)).toBeNull();
    expect(nalLayout(fileWith({ type: "avc1", avcC: { lengthSizeMinusOne: 3 } }), 2)).toBeNull();
    expect(nalLayout({} as ISOFile, 1)).toBeNull();
  });
});

// The audio ffmpeg copies when it picks by itself, which is what a cut stretch carries: the track the
// file says to play, by the "enabled" flag of its header, or the first where none says so.
describe("defaultAudioTrackId", () => {
  const trak = (id: number, handler: string, flags: number) => ({
    tkhd: { track_id: id, flags },
    mdia: { hdlr: { handler } },
  });
  const fileOf = (...traks: unknown[]): ISOFile => ({ moov: { traks } }) as never;

  it("is the audio track the file marks to play", () => {
    expect(defaultAudioTrackId(fileOf(trak(1, "vide", 3), trak(2, "soun", 3), trak(3, "soun", 2)))).toBe(2);
    expect(defaultAudioTrackId(fileOf(trak(1, "vide", 3), trak(2, "soun", 2), trak(3, "soun", 3)))).toBe(3);
  });

  it("is the first audio track where none is marked, and none without audio", () => {
    expect(defaultAudioTrackId(fileOf(trak(1, "vide", 3), trak(4, "soun", 0), trak(5, "soun", 0)))).toBe(4);
    expect(defaultAudioTrackId(fileOf(trak(1, "vide", 3), trak(2, "text", 3)))).toBeNull();
    expect(defaultAudioTrackId({} as ISOFile)).toBeNull();
    expect(defaultAudioTrackId(fileOf({}, trak(6, "soun", 1)))).toBe(6);
    // A header that states no flags marks nothing; one mp4box could not read names no track.
    expect(defaultAudioTrackId(fileOf({ tkhd: { track_id: 7 }, mdia: { hdlr: { handler: "soun" } } }))).toBe(7);
    expect(defaultAudioTrackId(fileOf({ mdia: { hdlr: { handler: "soun" } } }))).toBeNull();
  });
});

describe("firstKeyframeFromZero", () => {
  it("is the first keyframe at or after zero, or null when there is none", () => {
    expect(firstKeyframeFromZero([-1.3, 0, 1.7])).toBe(0);
    expect(firstKeyframeFromZero([-1.3, 1.7])).toBe(1.7);
    expect(firstKeyframeFromZero([-1.3])).toBeNull();
    expect(firstKeyframeFromZero([])).toBeNull();
  });
});

/** Just the moov chain extractDeclaredBitrate walks, as mp4box would have populated it. */
function isoFileWith(traks: { trackId: number; entries: MP4BoxSampleEntry[] }[]): ISOFile {
  return {
    moov: {
      traks: traks.map((t) => ({
        tkhd: { track_id: t.trackId },
        mdia: { minf: { stbl: { stsd: { entries: t.entries } } } },
      })),
    },
  } as ISOFile;
}

describe("extractDeclaredBitrate", () => {
  it("reads the requested track's btrt", () => {
    const file = isoFileWith([
      {
        trackId: 1,
        entries: [{ type: "avc1", btrt: { maxBitrate: 8_000_000, avgBitrate: 5_000_000 } }],
      },
    ]);
    expect(extractDeclaredBitrate(file, 1)).toEqual({ avgBitrate: 5_000_000, maxBitrate: 8_000_000 });
  });

  it("does not mistake another track's btrt for the requested one", () => {
    const file = isoFileWith([
      { trackId: 1, entries: [{ type: "avc1" }] },
      { trackId: 2, entries: [{ type: "mp4a", btrt: { maxBitrate: 128_000, avgBitrate: 128_000 } }] },
    ]);
    expect(extractDeclaredBitrate(file, 1)).toBeNull();
    expect(extractDeclaredBitrate(file, 2)).toEqual({ avgBitrate: 128_000, maxBitrate: 128_000 });
  });

  it("returns null for a track with no btrt, which is the common case", () => {
    expect(extractDeclaredBitrate(isoFileWith([{ trackId: 1, entries: [{ type: "avc1" }] }]), 1)).toBeNull();
  });

  it("returns null for an unknown track id", () => {
    expect(extractDeclaredBitrate(isoFileWith([{ trackId: 1, entries: [] }]), 99)).toBeNull();
  });

  it("returns null when the moov never parsed", () => {
    expect(extractDeclaredBitrate({} as ISOFile, 1)).toBeNull();
  });

  it("takes the first entry that declares rates when a track has several", () => {
    const file = isoFileWith([
      {
        trackId: 1,
        entries: [{ type: "avc1" }, { type: "avc1", btrt: { maxBitrate: 900, avgBitrate: 900 } }],
      },
    ]);
    expect(extractDeclaredBitrate(file, 1)).toEqual({ avgBitrate: 900, maxBitrate: 900 });
  });
});

describe("declaresConstantBitrate", () => {
  it("is true only when the declared average and maximum are the same number", () => {
    expect(declaresConstantBitrate({ avgBitrate: 128_000, maxBitrate: 128_000 })).toBe(true);
    expect(declaresConstantBitrate({ avgBitrate: 128_000, maxBitrate: 200_000 })).toBe(false);
  });

  it("is false without a declaration at all", () => {
    expect(declaresConstantBitrate(null)).toBe(false);
    // @ts-expect-error: undefined is outside the type, but the loose null check turns it away all the same.
    expect(declaresConstantBitrate(undefined)).toBe(false);
  });

  it("is false for a placeholder declaration of zero, which claims nothing", () => {
    expect(declaresConstantBitrate({ avgBitrate: 0, maxBitrate: 0 })).toBe(false);
  });
});

/** A file mp4box is fed from, of `size` bytes read `chunk` at a time. */
function source(size: number): ChunkedSource {
  return {
    size,
    readChunk: (offset: number, length: number) =>
      Promise.resolve(new ArrayBuffer(Math.max(0, Math.min(length, size - offset)))),
  } as unknown as ChunkedSource;
}

/** The parts of mp4box's file object parseWithMp4Box drives, recording what it was fed and the tracks
 * it built a sample list for. */
function stubMp4BoxFile(): ISOFile & { appended: number[]; flushed: number; listed: MP4BoxTrak[] } {
  const file = {
    appended: [] as number[],
    flushed: 0,
    listed: [] as MP4BoxTrak[],
    onReady: undefined,
    onError: undefined,
    buildTrakSampleLists(trak: MP4BoxTrak) {
      file.listed.push(trak);
    },
    appendBuffer(buf: ArrayBuffer & { fileStart: number }) {
      file.appended.push(buf.fileStart);
      file.onReady?.({ videoTracks: [{ id: 1, timescale: 600 }] } as MP4BoxInfo);
      return undefined;
    },
    flush() {
      file.flushed++;
    },
  } as unknown as ISOFile & { appended: number[]; flushed: number; listed: MP4BoxTrak[] };
  return file;
}

describe("parseWithMp4Box", () => {
  beforeEach(() => vi.clearAllMocks());

  it("drip-feeds the whole file and reports how far it has got", async () => {
    const file = stubMp4BoxFile();
    createFile.mockReturnValue(file);
    const progress: number[] = [];

    const result = await parseWithMp4Box(source(5 * 1024 * 1024), (p) => progress.push(p));

    expect(file.appended).toEqual([0, 2 * 1024 * 1024, 4 * 1024 * 1024]);
    expect(file.flushed).toBe(1);
    expect(result.info.videoTracks[0].id).toBe(1);
    expect(progress[progress.length - 1]).toBe(1);
  });

  it("honours the offset mp4box asks to jump to, so a large mdat is not read byte for byte", async () => {
    const file = stubMp4BoxFile();
    file.appendBuffer = (buf: ArrayBuffer & { fileStart: number }) => {
      file.appended.push(buf.fileStart);
      file.onReady?.({ videoTracks: [] } as unknown as MP4BoxInfo);
      // Past the mdat on the first append, then straight on.
      return file.appended.length === 1 ? 9 * 1024 * 1024 : undefined;
    };
    createFile.mockReturnValue(file);

    await parseWithMp4Box(source(10 * 1024 * 1024));

    expect(file.appended).toEqual([0, 9 * 1024 * 1024]);
  });

  it("reports the error mp4box raised as soon as it raises one", async () => {
    const file = stubMp4BoxFile();
    file.appendBuffer = () => {
      file.onError?.("bad box");
      return undefined;
    };
    createFile.mockReturnValue(file);

    await expect(parseWithMp4Box(source(1024))).rejects.toThrow("mp4box parse error: bad box");
  });

  it("says the moov was never found rather than handing back a half-parsed file", async () => {
    const file = stubMp4BoxFile();
    file.appendBuffer = () => undefined;
    createFile.mockReturnValue(file);

    await expect(parseWithMp4Box(source(1024))).rejects.toThrow("moov box not found");
  });

  it("stops when the source runs out early rather than looping on an empty read", async () => {
    const file = stubMp4BoxFile();
    createFile.mockReturnValue(file);
    const empty = { size: 4096, readChunk: () => Promise.resolve(new ArrayBuffer(0)) } as unknown as ChunkedSource;

    await expect(parseWithMp4Box(empty)).rejects.toThrow("moov box not found");
    expect(file.appended).toEqual([]);
  });

  // mp4box makes an object of every sample in a track's table as it reads the moov, and a MOV's PCM
  // track has one per instant of sound (half a gigabyte for a minute of 44.1 kHz stereo), which
  // nothing in the app reads.
  it("has mp4box build sample lists for every track but the audio ones", async () => {
    const file = stubMp4BoxFile();
    const trak = (handler: string) => ({ mdia: { hdlr: { handler } } }) as MP4BoxTrak;
    const [video, audio, text] = [trak("vide"), trak("soun"), trak("text")];
    file.appendBuffer = () => {
      for (const t of [video, audio, text]) file.buildTrakSampleLists(t);
      file.onReady?.({ videoTracks: [] } as unknown as MP4BoxInfo);
      return undefined;
    };
    createFile.mockReturnValue(file);

    await parseWithMp4Box(source(1024));

    expect(file.listed).toEqual([video, text]);
    expect(audio).toMatchObject({ samples: [], samples_duration: 0, samples_size: 0 });
  });
});

// The track the tabs read is chosen as ffmpeg chooses the one it copies and encodes; this is the part
// a stub can reach (see tests/unit/videoTracks.test.ts for real files).
describe("chooseVideoTrack", () => {
  interface TrakOptions {
    /** Its ticks a second, or none. */
    timescale?: number | null;
    /** How many samples mp4box listed for it. */
    samples?: number;
    /** Its header's flags: 1 marks it to be played. */
    flags?: number;
    /** Its sample entry, as mp4box keeps it. */
    entry?: unknown;
  }
  /** A track: its id, what its handler says it holds, and the rest as `o` gives it. */
  const trak = (id: number, handler: string, o: TrakOptions = {}) => {
    const { timescale = 600, samples = 1, flags = 3, entry } = o;
    return {
      tkhd: { track_id: id, flags },
      mdia: {
        hdlr: { handler },
        ...(timescale == null ? {} : { mdhd: { timescale } }),
        ...(entry ? { minf: { stbl: { stsd: { entries: [entry] } } } } : {}),
      },
      samples: Array.from({ length: samples }, () => ({})),
    };
  };
  const fileOf = (...traks: unknown[]): ISOFile => ({ moov: { traks } }) as never;
  const info = (...ids: number[]): MP4BoxInfo => ({ videoTracks: ids.map((id) => ({ id, timescale: 600 })) });
  /** A sample entry mp4box parses, which it reads the picture's size off. */
  const parsed = (width: number, height: number) => ({ type: "avc1", width, height });
  /** One it does not, which it keeps the bytes of: the size is 16 bytes in (see MP4BoxSampleEntry.data). */
  const unparsed = (width: number, height: number) => {
    const data = new Uint8Array(70);
    new DataView(data.buffer).setUint16(16, width);
    new DataView(data.buffer).setUint16(18, height);
    return { type: "jpeg", data };
  };

  it("passes over a video track with no samples, or no timescale to read them by", () => {
    const file = fileOf(trak(1, "vide", { samples: 0 }), trak(2, "vide", { timescale: null }), trak(3, "vide"));
    expect(chooseVideoTrack(file, info())).toEqual({ id: 3, timescale: 600, listed: false, number: 3 });
  });

  // A timecode track has samples too, which ffmpeg -timecode writes into a MOV ahead of none.
  it("counts only the video tracks in the place it gives mediabunny", () => {
    const file = fileOf(trak(1, "tmcd"), trak(2, "soun"), trak(3, "vide", { timescale: 1000 }));
    expect(chooseVideoTrack(file, info())).toEqual({ id: 3, timescale: 1000, listed: false, number: 1 });
  });

  // A track mp4box lists is one it read the moov for; with that moov out of reach there is nothing to
  // check it against, and no place among the moov's tracks to give.
  it("takes the track mp4box lists where the moov is not at hand", () => {
    expect(chooseVideoTrack({} as ISOFile, info(1))).toEqual({ id: 1, timescale: 600, listed: true, number: null });
    expect(chooseVideoTrack({} as ISOFile, info(2, 1))).toMatchObject({ id: 2 });
  });

  // ffmpeg scores each video track by its picture's area, and 5,000,000 more where the file marks it to
  // be played, and takes the highest.
  it("is the larger picture of two tracks marked alike", () => {
    const sizes = [parsed(320, 240), parsed(640, 480)];
    const marked = fileOf(...sizes.map((entry, i) => trak(i + 1, "vide", { entry })));
    expect(chooseVideoTrack(marked, info(1, 2))).toMatchObject({ id: 2, listed: true, number: 2 });
    const unmarked = fileOf(...sizes.map((entry, i) => trak(i + 1, "vide", { entry, flags: 2 })));
    expect(chooseVideoTrack(unmarked, info(1, 2))).toMatchObject({ id: 2 });
    // The size of an entry mp4box keeps the bytes of is read off them.
    const kept = fileOf(trak(1, "vide", { entry: unparsed(640, 480) }), trak(2, "vide", { entry: parsed(320, 240) }));
    expect(chooseVideoTrack(kept, info(2))).toMatchObject({ id: 1, listed: false });
  });

  it("is the track the file marks to be played, unless another's picture is millions of pixels larger", () => {
    const small = { entry: parsed(160, 120) };
    const marked = (entry: unknown) => fileOf(trak(1, "vide", small), trak(2, "vide", { entry, flags: 2 }));
    // 1920 by 1080 is 2,073,600 pixels, short of what marking the small one adds to it.
    expect(chooseVideoTrack(marked(unparsed(1920, 1080)), info(1))).toMatchObject({ id: 1 });
    // 3840 by 2160 is 8,294,400, past 160 by 120 and the 5,000,000 marking it adds.
    expect(chooseVideoTrack(marked(unparsed(3840, 2160)), info(1))).toMatchObject({ id: 2 });
  });

  // ffmpeg keeps the first it scored highest, in the order the moov holds the tracks, whichever of them
  // mp4box lists.
  it("is the first in the moov of tracks marked alike and alike in size", () => {
    const file = fileOf(trak(1, "vide", { entry: unparsed(64, 64) }), trak(2, "vide", { entry: parsed(64, 64) }));
    expect(chooseVideoTrack(file, info(2))).toEqual({ id: 1, timescale: 600, listed: false, number: 1 });
    // A picture whose size is not read counts as none.
    const unread = fileOf(trak(1, "vide", { entry: { type: "jpeg", data: new Uint8Array(19) } }), trak(2, "vide"));
    expect(chooseVideoTrack(unread, info(2))).toMatchObject({ id: 1 });
    expect(chooseVideoTrack(fileOf(trak(1, "vide"), trak(2, "vide", { entry: parsed(1, 1) })), info())).toMatchObject({
      id: 2,
    });
  });

  // As defaultAudioTrackId reads it: a header that states no flags marks nothing.
  it("reads a header that states no flags as not marking the track to be played", () => {
    const unflagged = { ...trak(1, "vide"), tkhd: { track_id: 1 } };
    expect(chooseVideoTrack(fileOf(unflagged, trak(2, "vide")), info())).toMatchObject({ id: 2 });
    expect(chooseVideoTrack(fileOf(unflagged, trak(2, "vide", { flags: 0 })), info())).toMatchObject({ id: 1 });
  });

  it("is none where there is no video track, or the only one is another's chapters", () => {
    expect(chooseVideoTrack(fileOf(trak(1, "soun")), info())).toBeNull();
    const chapters = { ...trak(1, "soun"), tref: { boxes: [{ type: "chap", track_ids: [2] }] } };
    expect(chooseVideoTrack(fileOf(chapters, trak(2, "vide")), info(2))).toBeNull();
    // A reference of another kind leaves the track alone.
    const hint = { ...trak(1, "soun"), tref: { boxes: [{ type: "hint", track_ids: [2] }, { type: "chap" }] } };
    expect(chooseVideoTrack(fileOf(hint, trak(2, "vide")), info(2))).toMatchObject({ id: 2 });
  });
});

// mediabunny numbers a file's tracks of each kind from 1, in the moov's order, and the load finds the
// tracks it chose among mediabunny's by that number.
describe("trackNumber", () => {
  const trak = (id: number, handler: string) => ({ tkhd: { track_id: id }, mdia: { hdlr: { handler } } });
  const file = { moov: { traks: [trak(1, "soun"), trak(2, "vide"), trak(3, "soun"), trak(4, "tmcd")] } } as never;

  it("is the track's place among the file's tracks of its kind", () => {
    expect([1, 2, 3, 4].map((id) => trackNumber(file, id))).toEqual([1, 1, 2, 1]);
  });

  it("is none for a track the file does not hold", () => {
    expect(trackNumber(file, 5)).toBeNull();
    expect(trackNumber({} as ISOFile, 1)).toBeNull();
  });
});

describe("sampleEntryCodec", () => {
  /** A file whose track 1 has the sample entry `entry`. */
  const fileWith = (entry: unknown): ISOFile =>
    ({
      moov: { traks: [{ tkhd: { track_id: 1 }, mdia: { minf: { stbl: { stsd: { entries: [entry] } } } } }] },
    }) as never;

  /** What mp4box keeps of an mp4v entry it does not parse: the picture's 70 bytes of fields, then
   * the boxes after them. */
  const mp4v = (...boxes: Uint8Array[]): MP4BoxSampleEntry =>
    ({
      type: "mp4v",
      data: Uint8Array.from([...new Array<number>(70).fill(0), ...boxes.flatMap((b) => [...b])]),
    }) as never;

  /** The esds box whose body, past its version and flags, is `body`. */
  const esdsOf = (body: number[]): Uint8Array => box("esds", [0, 0, 0, 0, ...body]);

  it("is the entry's own code for any entry but mp4v", () => {
    expect(sampleEntryCodec(fileWith({ type: "jpeg", data: new Uint8Array(70) }), 1)).toBe("jpeg");
    expect(sampleEntryCodec(fileWith({ type: "hvc1" }), 1)).toBe("hvc1");
  });

  it("reads an mp4v entry's objectTypeIndication past whatever its descriptor carries", () => {
    expect(sampleEntryCodec(fileWith(mp4v(esds(0x6c))), 1)).toBe("mp4v.6c");
    expect(sampleEntryCodec(fileWith(mp4v(esds(0x20, { flags: 0xe0 }))), 1)).toBe("mp4v.20");
    expect(sampleEntryCodec(fileWith(mp4v(esds(0x6a, { flags: 0x40, lengthBytes: 4 }))), 1)).toBe("mp4v.6a");
    // Another box ahead of it, as QuickTime puts its pixel aspect.
    expect(sampleEntryCodec(fileWith(mp4v(box("pasp", new Array<number>(8).fill(1)), esds(0x61))), 1)).toBe("mp4v.61");
  });

  // Each of these would read as the codec it names past the one thing wrong with it.
  it("is mp4v alone where the entry names no objectTypeIndication it can read", () => {
    expect(sampleEntryCodec(fileWith({ type: "mp4v" }), 1)).toBe("mp4v");
    expect(sampleEntryCodec(fileWith(mp4v()), 1)).toBe("mp4v");
    // A box claiming less than its own header, ahead of a whole esds.
    expect(sampleEntryCodec(fileWith(mp4v(Uint8Array.from([0, 0, 0, 4]), esds(0x20))), 1)).toBe("mp4v");
    expect(sampleEntryCodec(fileWith(mp4v(Uint8Array.from([0, 0, 0, 1, 0x70, 0x61, 0x73, 0x70]), esds(0x20))), 1)).toBe(
      "mp4v",
    );
    // An esds claiming a byte more than there is.
    const long = esds(0x20);
    long[3]++;
    expect(sampleEntryCodec(fileWith(mp4v(long)), 1)).toBe("mp4v");
    // A length running past the four bytes the format allows it, ahead of a whole ES descriptor.
    const es = [0, 1, 0, 0x04, 13, 0x20, 0x11, ...new Array<number>(11).fill(0)];
    expect(sampleEntryCodec(fileWith(mp4v(esdsOf([0x03, 0x80, 0x80, 0x80, 0x80, es.length, ...es]))), 1)).toBe("mp4v");
    // A first descriptor that is not an ES descriptor, its fields as one's.
    expect(sampleEntryCodec(fileWith(mp4v(esdsOf([0x05, es.length, ...es]))), 1)).toBe("mp4v");
    // A decoder configuration that is not where the ES descriptor's fields end.
    expect(sampleEntryCodec(fileWith(mp4v(esdsOf([0x03, 3, 0, 1, 0, 0x05, 1, 0]))), 1)).toBe("mp4v");
    // Cut short part-way through the descriptors.
    for (const body of [
      [],
      [0x03, 3, 0, 1],
      [0x03, 21, 0, 1, 0, 0x04],
      [0x03, 21, 0, 1, 0x40],
      [0x03, 5, 0, 1, 0, 0x04, 0],
      [0x03, 0x80],
    ]) {
      expect(sampleEntryCodec(fileWith(mp4v(esdsOf(body))), 1)).toBe("mp4v");
    }
  });

  it("is none for a track with no sample entry, or none the file holds", () => {
    expect(sampleEntryCodec(fileWith(undefined), 1)).toBeNull();
    expect(sampleEntryCodec(fileWith({ type: "jpeg" }), 2)).toBeNull();
    expect(sampleEntryCodec({} as ISOFile, 1)).toBeNull();
  });
});

describe("extractBoxTree", () => {
  it("flattens mp4box's tree into the nodes the atom map draws", () => {
    const tree = extractBoxTree({
      boxes: [
        { type: "ftyp", start: 0, size: 32 },
        { type: "moov", start: 32, size: 200, boxes: [{ type: "mvhd", start: 40, size: 108 }] },
      ],
    } as unknown as ISOFile);

    expect(tree).toEqual([
      { type: "ftyp", start: 0, size: 32, children: [] },
      { type: "moov", start: 32, size: 200, children: [{ type: "mvhd", start: 40, size: 108, children: [] }] },
    ]);
  });

  it("names a box mp4box could not identify rather than dropping it", () => {
    expect(extractBoxTree({ boxes: [{}] } as unknown as ISOFile)).toEqual([
      { type: "????", start: 0, size: 0, children: [] },
    ]);
  });
});

describe("detectFaststart", () => {
  const box = (type: string, start: number): BoxNode => ({ type, start, size: 100, children: [] });

  it("is fast start when the moov comes before the payload", () => {
    expect(detectFaststart([box("ftyp", 0), box("moov", 32), box("mdat", 2032)])).toBe(true);
  });

  it("is not fast start when the moov trails the payload", () => {
    expect(detectFaststart([box("ftyp", 0), box("mdat", 32), box("moov", 9000)])).toBe(false);
  });

  it("leaves the question open on a file with no moov or no mdat to compare", () => {
    expect(detectFaststart([box("ftyp", 0), box("mdat", 32)])).toBeNull();
    expect(detectFaststart([box("ftyp", 0), box("moov", 32)])).toBeNull();
    expect(detectFaststart([])).toBeNull();
  });
});

describe("extractSampleAnalysis", () => {
  /** A file whose samples are `entries`, at 600 ticks a second. */
  function fileOfSamples(entries: { size: number; cts: number; dts: number; is_sync: boolean }[]): ISOFile {
    return { getTrackSamplesInfo: () => entries } as unknown as ISOFile;
  }

  /** `count` frames, one every 20 ticks, with a keyframe every `gop` of them. */
  function frames(count: number, gop: number) {
    return Array.from({ length: count }, (_, i) => ({
      size: 1000,
      cts: i * 20,
      dts: i * 20,
      is_sync: i % gop === 0,
    }));
  }

  it("reads the sample table into frames, keyframes and the GOPs between them", () => {
    const analysis = extractSampleAnalysis(fileOfSamples(frames(10, 4)), 1, 600);

    expect(analysis.samples).toHaveLength(10);
    expect(analysis.samples[1]).toEqual({ size: 1000, ctsSec: 20 / 600, is_sync: false });
    // The last GOP runs to the end of the file, however short that leaves it.
    expect(analysis.gopLengths).toEqual([4, 4, 2]);
    expect(analysis.keyframeTimestampsSec).toEqual([0, 80 / 600, 160 / 600]);
  });

  it("spots B-frames by a presentation time that is not the decode time", () => {
    expect(extractSampleAnalysis(fileOfSamples(frames(4, 4)), 1, 600).hasBFrames).toBe(false);
    const reordered = frames(4, 4);
    reordered[1].cts = 60;
    reordered[3].cts = 20;
    expect(extractSampleAnalysis(fileOfSamples(reordered), 1, 600).hasBFrames).toBe(true);
  });

  it("lists the keyframes in presentation order, which is what a seek looks them up in", () => {
    const reordered = frames(4, 2);
    // The second keyframe is presented before the frame that decodes ahead of it.
    reordered[1].cts = 60;
    reordered[2].cts = 40;
    const analysis = extractSampleAnalysis(fileOfSamples(reordered), 1, 600);
    expect(analysis.keyframeTimestampsSec).toEqual([0, 40 / 600]);
  });

  // ffmpeg's -t on a stream copy ends at a decode time, so a cut has to run on by however much later
  // than it is shown any frame is decoded: nothing where every frame is decoded no later than it is
  // shown, as offsets that are never negative have it, B-frames or not.
  it("finds no decode lag where no frame is decoded after it is shown", () => {
    // x264's B-frames without negative offsets: every frame shown a frame or more after it decodes.
    const reordered = frames(4, 4).map((s, i) => ({ ...s, cts: [20, 80, 40, 60][i] }));
    expect(extractSampleAnalysis(fileOfSamples(frames(4, 4)), 1, 600).decodeLagSec).toBe(0);
    expect(extractSampleAnalysis(fileOfSamples(reordered), 1, 600).decodeLagSec).toBe(0);
  });

  // A fragmented file written with negative composition offsets: the B-frames are shown up to two
  // frames before they are decoded.
  it("gives the largest negative composition offset as the decode lag", () => {
    const negative = frames(6, 6).map((s, i) => ({ ...s, cts: s.dts - [0, -20, 40, 20, 0, 0][i] }));
    expect(extractSampleAnalysis(fileOfSamples(negative), 1, 600).decodeLagSec).toBe(40 / 600);
  });

  // A day of 30 fps video is 2.6 million samples, which spread into one call's arguments run out of
  // stack; the cap stands in for the engine's at a size a test can reach.
  it("reads the decode lag off a sample table too long to spread into one call", () => {
    const restore = capArguments(1_000);
    try {
      const long = Array.from({ length: 5_000 }, (_, i) => ({
        size: 1,
        cts: i === 4_999 ? i * 20 - 40 : i * 20,
        dts: i * 20,
        is_sync: i % 30 === 0,
      }));
      expect(extractSampleAnalysis(fileOfSamples(long), 1, 600).decodeLagSec).toBe(40 / 600);
    } finally {
      restore();
    }
  });

  it("reads a missing timescale as ticks, rather than dividing by zero", () => {
    expect(extractSampleAnalysis(fileOfSamples(frames(2, 1)), 1, 0).samples[1].ctsSec).toBe(20);
  });

  it("says so when the track has no samples at all", () => {
    expect(() => extractSampleAnalysis(fileOfSamples([]), 1, 600)).toThrow("No samples found");
  });

  // What ffmpeg decodes reading the file with its edit list ignored, from a frame it can start on.
  it("lists every frame's time in the order they are shown", () => {
    const reordered = frames(4, 4).map((s, i) => ({ ...s, cts: [20, 80, 40, 60][i] }));
    expect(extractSampleAnalysis(fileOfSamples(reordered), 1, 600).frameTimesSec).toEqual(
      [20, 40, 60, 80].map((t) => t / 600),
    );
  });

  describe("with a sync sample table numbered from 0", () => {
    /** 90 frames at 30 fps whose stss holds `numbers`, and the sync flags mp4box gives them, which
     * counts the table from 1 whatever its first entry is. */
    function stssFile(numbers: number[]): ISOFile {
      const entries = frames(90, 1).map((s, i) => ({ ...s, is_sync: numbers.includes(i + 1) }));
      return {
        getTrackSamplesInfo: () => entries,
        moov: { traks: [{ tkhd: { track_id: 1 }, mdia: { minf: { stbl: { stss: { sample_numbers: numbers } } } } }] },
      } as unknown as ISOFile;
    }

    // ffmpeg's own reading (mov.c's key_off): a table whose first entry is 0 counts from 0.
    it("takes its entries as counting from 0, as ffmpeg does", () => {
      const analysis = extractSampleAnalysis(stssFile([0, 30, 60]), 1, 600);
      expect(analysis.keyframeTimestampsSec).toEqual([0, 600 / 600, 1200 / 600]);
      expect(analysis.gopLengths).toEqual([30, 30, 30]);
      expect(analysis.samples.filter((s) => s.is_sync)).toHaveLength(3);
    });

    it("leaves a table counting from 1, or an empty one, as mp4box reads it", () => {
      expect(extractSampleAnalysis(stssFile([1, 31, 61]), 1, 600).keyframeTimestampsSec).toEqual([0, 1, 2]);
      expect(extractSampleAnalysis(stssFile([]), 1, 600).keyframeTimestampsSec).toEqual([]);
    });
  });

  // mp4box keeps an `stps` box it does not parse as its bytes: the version and flags, the count, then
  // the entries, which count samples from 1. ffmpeg's open-GOP MPEG-2 in a MOV lists its GOPs' I-frames
  // there and no other keyframe but the first in its stss.
  describe("with a partial sync sample table", () => {
    /** 90 frames at 30 fps, the first alone a keyframe as mp4box reads them, beside an stps box whose
     * bytes are `words`, four to a word. */
    function stpsFile(words: number[], cut = 0): ISOFile {
      const entries = frames(90, 90);
      const bytes = new Uint8Array(words.length * 4);
      words.forEach((w, i) => new DataView(bytes.buffer).setUint32(i * 4, w));
      const stps = { data: bytes.subarray(0, bytes.length - cut) };
      return {
        getTrackSamplesInfo: () => entries,
        moov: { traks: [{ tkhd: { track_id: 1 }, mdia: { minf: { stbl: { stps } } } }] },
      } as unknown as ISOFile;
    }

    it("counts its entries as keyframes too, as ffmpeg does", () => {
      const analysis = extractSampleAnalysis(stpsFile([0, 2, 31, 61]), 1, 600);
      expect(analysis.keyframeTimestampsSec).toEqual([0, 1, 2]);
      expect(analysis.gopLengths).toEqual([30, 30, 30]);
    });

    // A count past its entries reads the entries there are; a box too short for a count, none.
    it("reads no further than its bytes go", () => {
      expect(extractSampleAnalysis(stpsFile([0, 5, 31]), 1, 600).keyframeTimestampsSec).toEqual([0, 1]);
      expect(extractSampleAnalysis(stpsFile([0, 1, 31], 1), 1, 600).keyframeTimestampsSec).toEqual([0]);
      expect(extractSampleAnalysis(stpsFile([0], 1), 1, 600).keyframeTimestampsSec).toEqual([0]);
    });
  });

  // ffmpeg's seek goes by decode times, and a file without an edit list keeps its own: a fragmented
  // one's first fragment can be anywhere, here 100 s in, with each frame shown a frame after it is
  // decoded.
  it("gives the times ffmpeg's seek finds the keyframes by as their decode times, with no edit list", () => {
    const late = frames(8, 4).map((s) => ({ ...s, cts: s.cts + 60020, dts: s.dts + 60000 }));
    const analysis = extractSampleAnalysis(fileOfSamples(late), 1, 600);
    expect(analysis.keyframeTimestampsSec).toEqual([60020 / 600, 60100 / 600]);
    expect(analysis.keyframeSeekTimesSec).toEqual([100, 60080 / 600]);
  });

  describe("where the frames stop being readable", () => {
    /** An mdat whose payload is bytes 1000 to 2000, a moof, and a second mdat over 3000 to 4000. */
    const BOXES = [
      { type: "mdat", start: 992, size: 1008, hdr_size: 8 },
      { type: "moof", start: 2000, size: 992, hdr_size: 8 },
      { type: "mdat", start: 2992, size: 1008, hdr_size: 8 },
    ];

    /** Frames of 100 bytes at `offset`, shown at `cts` in 600ths of a second; `moof_number` is set on
     * those mp4box read from a fragment, as it sets it. */
    function fileOfData(
      entries: { cts: number; offset: number; moof_number?: number }[],
      boxes: object[] = BOXES,
    ): ISOFile {
      const samples = entries.map((e) => ({ size: 100, dts: e.cts, is_sync: true, ...e }));
      return { boxes, getTrackSamplesInfo: () => samples } as unknown as ISOFile;
    }

    const unreadableFrom = (file: ISOFile): number | null => extractSampleAnalysis(file, 1, 600).unreadableFromSec;

    it("is nowhere when every frame's bytes are inside an mdat", () => {
      const file = fileOfData([
        { cts: 0, offset: 1000 },
        { cts: 600, offset: 3000, moof_number: 1 },
        { cts: 1200, offset: 3900, moof_number: 1 },
      ]);
      expect(unreadableFrom(file)).toBe(null);
    });

    // ffmpeg's `-movflags frag_keyframe+global_sidx` writes its sidx ahead of the fragments once they
    // are written, and leaves each moof pointing where its data was before the sidx moved it: short of
    // it, so a fragment's first frame starts inside the moof.
    it("is where the earliest frame of a fragment pointing outside every mdat is shown", () => {
      const file = fileOfData([
        { cts: 0, offset: 1000 },
        { cts: 600, offset: 3050, moof_number: 1 },
        { cts: 1800, offset: 2950, moof_number: 2 },
        // Decoded after the frame above and shown before it, as a B-frame is.
        { cts: 1200, offset: 1950, moof_number: 2 },
      ]);
      expect(unreadableFrom(file)).toBe(1200 / 600);
    });

    // With empty_moov or delay_moov as well, ffmpeg writes no frame into the moov's own table, so the
    // first fragment's first frame, a keyframe shown ahead of the B-frames decoded after it, is the
    // first to point outside its mdat: nothing is shown before where the file stops being readable.
    it("is the first frame shown where the first fragment's first frame points outside every mdat", () => {
      const analysis = extractSampleAnalysis(
        fileOfData([
          { cts: 40, offset: 2950, moof_number: 1 },
          { cts: 120, offset: 3050, moof_number: 1 },
          { cts: 80, offset: 3150, moof_number: 1 },
        ]),
        1,
        600,
      );
      expect(analysis.unreadableFromSec).toBe(40 / 600);
      expect(analysis.samples.every((s) => s.ctsSec >= analysis.unreadableFromSec!)).toBe(true);
    });

    it("counts a fragment's frame that runs on past the end of its mdat", () => {
      expect(unreadableFrom(fileOfData([{ cts: 600, offset: 3950, moof_number: 1 }]))).toBe(1);
    });

    // A box of no size runs to the end of the file, and a box with a 64-bit size has a 16-byte header.
    it("reads an mdat of no size as running to the end of the file, and a long header as long", () => {
      const toEnd = [{ type: "mdat", start: 2992, size: 0, hdr_size: 8 }];
      expect(unreadableFrom(fileOfData([{ cts: 600, offset: 90_000, moof_number: 1 }], toEnd))).toBe(null);
      const large = [{ type: "mdat", start: 2984, size: 1016, hdr_size: 16 }];
      expect(unreadableFrom(fileOfData([{ cts: 600, offset: 3000, moof_number: 1 }], large))).toBe(null);
      expect(unreadableFrom(fileOfData([{ cts: 600, offset: 2994, moof_number: 1 }], large))).toBe(1);
    });

    // mp4box gives every box it parsed both; a box without them is one it could not place.
    it("takes a header of unstated length as 8 bytes, and passes over an mdat with no position", () => {
      const unstated = [{ type: "mdat", start: 2992, size: 1008 }];
      expect(unreadableFrom(fileOfData([{ cts: 600, offset: 3000, moof_number: 1 }], unstated))).toBe(null);
      expect(unreadableFrom(fileOfData([{ cts: 600, offset: 2996, moof_number: 1 }], unstated))).toBe(1);
      const unplaced = [{ type: "mdat", size: 1008, hdr_size: 8 }];
      expect(unreadableFrom(fileOfData([{ cts: 600, offset: 3000, moof_number: 1 }], unplaced))).toBe(1);
    });

    // Only the fragments are checked: mediabunny before 1.66 never read them, so their bytes were never
    // decoded before, where the moov's own table is read by every version alike.
    it("leaves the frames of the moov's own table to the readers", () => {
      const file = fileOfData([
        { cts: 0, offset: 50 },
        { cts: 600, offset: 3000, moof_number: 1 },
      ]);
      expect(unreadableFrom(file)).toBe(null);
    });
  });

  describe("under an edit list", () => {
    /** One edit: `segment_duration` in the movie's ticks, `media_time` in the track's, rate 1. */
    function edit(segmentDuration: number, mediaTime: number, rate = [1, 0]): MP4BoxEditListEntry {
      return {
        segment_duration: segmentDuration,
        media_time: mediaTime,
        media_rate_integer: rate[0],
        media_rate_fraction: rate[1],
      };
    }

    /** How editedFile writes the file beyond its lists. */
    interface EditedFileOptions {
      /** Leaves the moov's own sample table empty, as a fragmented file whose frames are all in its
       * fragments has it; otherwise the moov's time-to-sample table counts the frames. */
      fragmented?: boolean;
      /** The movie's ticks per second, which the lists' lengths are counted in: 1000 unless given. */
      movieTimescale?: number;
      /** How long after it is decoded every frame is shown, in the track's ticks: two frames, as x264
       * writes B-frames, unless given; less than none for a file decoding its frames after they are
       * shown, as negative composition offsets have it. */
      compositionTicks?: number;
    }

    /**
     * 270 frames of video at 30 fps in a track timed in 15360ths of a second, with a keyframe every
     * 90 and every composition time two frames on from its decode time, the way x264 writes B-frames;
     * `edits` is the track's edit list (none when null) under a movie timed in 1000ths of a second.
     * A second track, the audio, carries `audioEdits`. `options` change the file as they say.
     */
    function editedFile(
      edits: MP4BoxEditListEntry[] | null,
      audioEdits: MP4BoxEditListEntry[] = [],
      options: EditedFileOptions = {},
    ): ISOFile {
      const samples = Array.from({ length: 270 }, (_, i) => ({
        size: 1000,
        cts: i * 512 + (options.compositionTicks ?? 1024),
        dts: i * 512,
        is_sync: i % 90 === 0,
      }));
      const stbl = { stts: { sample_counts: options.fragmented ? [] : [samples.length] } };
      return {
        getTrackSamplesInfo: () => samples,
        moov: {
          mvhd: { timescale: options.movieTimescale ?? 1000 },
          traks: [
            { tkhd: { track_id: 2 }, edts: { elst: { entries: audioEdits } } },
            {
              tkhd: { track_id: 1 },
              ...(edits ? { edts: { elst: { entries: edits } } } : {}),
              mdia: { minf: { stbl } },
            },
          ],
        },
      } as unknown as ISOFile;
    }

    const keyframes = (file: ISOFile): number[] => extractSampleAnalysis(file, 1, 15360).keyframeTimestampsSec;

    /** The keyframes' times with no edit list applied: mp4box's own, two frames late. */
    const RAW = [1024 / 15360, 47104 / 15360, 93184 / 15360];

    // The list moves a frame's decode time as it moves its composition time, so how much later than
    // it is shown a frame is decoded is the same with or without one: here an edit two frames in, as
    // x264 writes it, and one 41 frames in, as a copy trimmed part-way into a GOP has.
    it("reads the decode lag off the table as it is, whatever the edit list moves", () => {
      expect(extractSampleAnalysis(editedFile([edit(9000, 1024)]), 1, 15360).decodeLagSec).toBe(0);
      expect(extractSampleAnalysis(editedFile([edit(7700, 20992)]), 1, 15360).decodeLagSec).toBe(0);
    });

    // x264's B-frames put the first frame two frames into the media, and the edit list starts the
    // video there, so that frame is presented at zero, as mediabunny and ffmpeg both present it.
    it("moves every frame back by where the edit starts in the media", () => {
      const analysis = extractSampleAnalysis(editedFile([edit(9000, 1024)]), 1, 15360);
      expect(analysis.keyframeTimestampsSec).toEqual([0, 3, 6]);
      expect(analysis.samples[0].ctsSec).toBe(0);
      // Worked out in ticks and then divided, as mediabunny does, so a frame's time is the very
      // number the A/B window asks for it by: 1536 / 15360 less 1024 / 15360 is a hair over it.
      expect(analysis.samples[1].ctsSec).toBe(512 / 15360);
      // Read off the table as it is, which reorders frames whatever the edit list says.
      expect(analysis.hasBFrames).toBe(true);
    });

    it("presents the video late by the length of an empty edit ahead of it", () => {
      expect(keyframes(editedFile([edit(100, -1), edit(9000, 1024)]))).toEqual([0.1, 3.1, 6.1]);
      // Several empty edits hold it back by their lengths together.
      expect(keyframes(editedFile([edit(50, -1), edit(50, -1), edit(9000, 1024)]))).toEqual([0.1, 3.1, 6.1]);
      // A tenth of a second is 1536 of the track's ticks.
      expect(keyframes(editedFile([edit(100, -1), edit(9000, 0)]))).toEqual([
        2560 / 15360,
        48640 / 15360,
        94720 / 15360,
      ]);
      // An empty edit's rate is never read: one marked 0 still holds the video back, as in mediabunny.
      expect(keyframes(editedFile([edit(100, -1, [0, 0]), edit(9000, 1024)]))).toEqual([0.1, 3.1, 6.1]);
    });

    // A frame's length in the movie's milliseconds is rarely a whole number of the track's ticks, and
    // mediabunny and ffmpeg both take the nearest: 33 ms is 506.88 ticks and 42 ms 645.12.
    it("rounds an empty edit's length to the nearest of the track's ticks, as mediabunny does", () => {
      expect(keyframes(editedFile([edit(33, -1), edit(9000, 1024)]))[0]).toBe(507 / 15360);
      expect(keyframes(editedFile([edit(42, -1), edit(9000, 1024)]))[0]).toBe(645 / 15360);
    });

    // The way `ffmpeg -ss 1.3 -i in.mp4 -c copy` trims a file: the edit starts 1.3 s into a GOP, so
    // the keyframe that GOP is decoded from comes before zero, which a seek still has to start at.
    // ffmpeg is told to read the file without its edit list, so it decodes the frames before the
    // edit too, and they are counted.
    it("lists the frames an edit starting part-way into a GOP puts before zero", () => {
      const frameTimes = extractSampleAnalysis(editedFile([edit(7700, 20992)]), 1, 15360).frameTimesSec;
      expect(frameTimes).toHaveLength(270);
      expect(frameTimes[0]).toBe(-1.3);
      expect(frameTimes[38]).toBe(-512 / 15360);
      expect(frameTimes[39]).toBe(0);
    });

    it("keeps the keyframes an edit starting part-way into a GOP puts before zero", () => {
      expect(keyframes(editedFile([edit(7700, 20992)]))).toEqual([-1.3, 1.7, 4.7]);
    });

    // mediabunny, which the A/B window reads the source with, reads only the first edit, and the
    // window's original side is the one its stretches have to line up with.
    it("follows only the first edit, as mediabunny does", () => {
      expect(keyframes(editedFile([edit(3000, 1024), edit(3000, 47104)]))).toEqual([0, 3, 6]);
    });

    // mediabunny passed over such an entry until 1.56.0 and takes it as the edit since; ffmpeg's
    // `-movflags frag_keyframe+delay_moov` writes exactly one, `[edit(0, 1024)]`.
    it("takes an edit of no length as the edit, as mediabunny does", () => {
      expect(keyframes(editedFile([edit(0, 5000), edit(0, -1), edit(9000, 1024)]))).toEqual([
        (1024 - 5000) / 15360,
        (47104 - 5000) / 15360,
        (93184 - 5000) / 15360,
      ]);
      expect(keyframes(editedFile([edit(0, 1024)]))).toEqual([0, 3, 6]);
      // The empty edit ahead of it still holds the video back, and the edits after it are not read.
      expect(keyframes(editedFile([edit(100, -1), edit(0, 1024), edit(9000, 2048)]))).toEqual([0.1, 3.1, 6.1]);
      // An empty edit of no length holds it back by nothing, and is not the edit.
      expect(keyframes(editedFile([edit(0, -1), edit(9000, 1024)]))).toEqual([0, 3, 6]);
    });

    // mediabunny drops the whole list, the empty edit before it included.
    it("ignores an edit list whose edit plays at another rate, as mediabunny does", () => {
      expect(keyframes(editedFile([edit(100, -1), edit(4500, 1024, [2, 0])]))).toEqual(RAW);
      // mediabunny stops at that edit rather than reading on to the next.
      expect(keyframes(editedFile([edit(3000, 1024, [2, 0]), edit(9000, 47104)]))).toEqual(RAW);
      // Half and one and a half times speed, whose half mp4box reads as -0.5 since it takes it as signed.
      expect(keyframes(editedFile([edit(18000, 1024, [0, -32768])]))).toEqual(RAW);
      expect(keyframes(editedFile([edit(6000, 1024, [1, -32768])]))).toEqual(RAW);
    });

    it("leaves the times alone with no edit list, or one of empty edits alone", () => {
      expect(keyframes(editedFile(null))).toEqual(RAW);
      expect(keyframes(editedFile([]))).toEqual(RAW);
      expect(keyframes(editedFile([edit(100, -1)]))).toEqual(RAW);
    });

    it("reads only the video track's edit list", () => {
      expect(keyframes(editedFile([edit(9000, 1024)], [edit(476, -1), edit(9000, 2048)]))).toEqual([0, 3, 6]);
    });

    // Without the movie's timescale an empty edit has no length in the track's ticks.
    it("leaves the times alone when the movie has no timescale to place the edits by", () => {
      const file = editedFile([edit(100, -1), edit(9000, 1024)]);
      delete file.moov!.mvhd;
      expect(keyframes(file)).toEqual(RAW);
    });

    // ffmpeg's playing of such a list empties the file's index; read with the list ignored, every frame
    // is where mp4box puts it.
    it("cuts a file with no timescale to place its edits by with the list ignored", () => {
      const file = editedFile([edit(100, -1), edit(9000, 1024)]);
      delete file.moov!.mvhd;
      const analysis = extractSampleAnalysis(file, 1, 15360);
      expect(analysis.rawShiftSec).toBe(0);
      expect(analysis.keyframeSeekTimesSec).toEqual([0, 3, 6]);
    });

    describe("the times ffmpeg's seek finds the keyframes by", () => {
      const seekTimes = (file: ISOFile): number[] => extractSampleAnalysis(file, 1, 15360).keyframeSeekTimesSec;

      // Their decode times, two frames ahead of when they are shown, and what a seek has to be past.
      it("are the decode times with no edit list", () => {
        expect(seekTimes(editedFile(null))).toEqual([0, 3, 6]);
      });

      // ffmpeg times the first frame the list shows at the list's start, and counts every decode time
      // on from there. Under x264's edit list, starting at the first frame, that is when each is shown.
      it("are the keyframes' own times under an edit list starting at the first frame", () => {
        expect(seekTimes(editedFile([edit(9000, 1024)]))).toEqual([0, 3, 6]);
      });

      it("are counted from the first frame shown under an edit starting part-way into a GOP", () => {
        expect(seekTimes(editedFile([edit(7700, 20992)]))).toEqual([-1.3, 1.7, 4.7]);
        // Part-way into a frame as well: the first one shown is the next, decoded at 20480.
        expect(seekTimes(editedFile([edit(7700, 21000)]))).toEqual([-20480 / 15360, 25600 / 15360, 71680 / 15360]);
      });

      it("are held back by the length of an empty edit ahead of the list's first frame", () => {
        expect(seekTimes(editedFile([edit(100, -1), edit(9000, 1024)]))).toEqual([0.1, 3.1, 6.1]);
      });
    });

    // ffmpeg plays the list of a file whose moov holds its frames: empty edits hold the video back,
    // then each edit shows its part of the media, cut to its length, at rate 1. Where that is not what
    // mediabunny shows, the cuts read the file with the list ignored, every frame at its own time on
    // the file's raw clock, and seek on that clock: mediabunny's moved by the edit it reads (see
    // SampleAnalysis.rawShiftSec).
    describe("the clock a cut reads the file by", () => {
      const analysisOf = (file: ISOFile): SampleAnalysis => extractSampleAnalysis(file, 1, 15360);
      /** Where the cut's seek finds the keyframes, and how far its clock runs ahead of mediabunny's. */
      const clockOf = (file: ISOFile): [number[], number | null] => {
        const analysis = analysisOf(file);
        return [analysis.keyframeSeekTimesSec, analysis.rawShiftSec];
      };

      // Empty edits, of any length and however many, and then one edit from some frame on, running
      // past the last one at rate 1: what x264 writes, and how `ffmpeg -ss … -c copy` trims a file.
      it("is ffmpeg's own under a list it reads as mediabunny does", () => {
        expect(clockOf(editedFile(null))).toEqual([[0, 3, 6], null]);
        expect(clockOf(editedFile([]))).toEqual([[0, 3, 6], null]);
        expect(clockOf(editedFile([edit(9000, 1024)]))).toEqual([[0, 3, 6], null]);
        // From the media's start, as ffmpeg writes the list of an encode without B-frames; the frames
        // are shown from 1024 ticks on, so the edit runs a little past 9 s to reach the last one.
        expect(clockOf(editedFile([edit(9100, 0)]))).toEqual([[0, 3, 6], null]);
        expect(clockOf(editedFile([edit(33, -1), edit(9000, 1024)]))).toEqual([
          [507 / 15360, 46587 / 15360, 92667 / 15360],
          null,
        ]);
        expect(clockOf(editedFile([edit(250, -1), edit(250, -1), edit(9000, 1024)]))).toEqual([[0.5, 3.5, 6.5], null]);
        expect(clockOf(editedFile([edit(0, -1), edit(9000, 1024)]))).toEqual([[0, 3, 6], null]);
        expect(clockOf(editedFile([edit(7700, 20992)]))).toEqual([[-1.3, 1.7, 4.7], null]);
      });

      // ffmpeg drops the frames between the edits, and mediabunny shows every frame from the first
      // edit's on. The keyframes are found by their decode times, two frames before they are shown.
      it("is the file's raw clock under a list of several edits, moved by the first edit", () => {
        const analysis = analysisOf(editedFile([edit(3000, 1024), edit(3000, 47104)]));
        expect(analysis.rawShiftSec).toBe(1024 / 15360);
        expect(analysis.keyframeSeekTimesSec).toEqual([-1024 / 15360, 45056 / 15360, 91136 / 15360]);
        expect(analysis.keyframeTimestampsSec).toEqual([0, 3, 6]);
      });

      // mediabunny holds the video back by the empty edit, so its clock runs behind the file's raw one.
      it("runs behind mediabunny's where an empty edit holds the video back further than the edit starts it", () => {
        expect(clockOf(editedFile([edit(100, -1), edit(3000, 1024), edit(3000, 47104)]))).toEqual([
          [512 / 15360, 46592 / 15360, 92672 / 15360],
          -512 / 15360,
        ]);
      });

      // mediabunny ignores a list whose edit plays at another rate, so its clock is the file's raw one.
      it.each([
        { label: "twice the speed", list: [edit(4500, 1024, [2, 0])] },
        { label: "half the speed", list: [edit(18000, 1024, [0, -32768])] },
        // Long enough to run past the last frame at rate 1, as ffmpeg plays it.
        { label: "one and a half times the speed", list: [edit(9100, 1024, [1, -32768])] },
        { label: "a frame held still", list: [edit(1000, 1024, [0, 0]), edit(8000, 1024)] },
      ])("is the file's raw clock under an edit at $label", ({ list }) => {
        expect(clockOf(editedFile(list))).toEqual([[0, 3, 6], 0]);
      });

      // ffmpeg shows nothing of an edit of no length in a file whose moov holds its frames, where
      // mediabunny takes it as the edit.
      it("is moved by an edit of no length", () => {
        expect(clockOf(editedFile([edit(0, 1024)]))).toEqual([
          [-1024 / 15360, 45056 / 15360, 91136 / 15360],
          1024 / 15360,
        ]);
        expect(clockOf(editedFile([edit(0, 5000), edit(0, -1), edit(9000, 1024)]))[1]).toBe(5000 / 15360);
      });

      // ffmpeg shows the first frame again over an empty edit after the last one.
      it("is moved by the edit under a list ending on an empty edit", () => {
        expect(clockOf(editedFile([edit(9000, 1024), edit(100, -1)]))[1]).toBe(1024 / 15360);
      });

      // Running on past the last frame, as an edit ffmpeg reads as mediabunny does would.
      it("is moved by an edit from before the media's start", () => {
        expect(clockOf(editedFile([edit(9100, -2)]))).toEqual([[2 / 15360, 46082 / 15360, 92162 / 15360], -2 / 15360]);
      });

      // ffmpeg stops the video at the edit's end, dropping every frame shown there or later: here the
      // last, which an edit 269 frames long, at 600 ticks a second as QuickTime counts them, leaves out.
      it("is moved by a single edit ending before the last frame is shown, and only then", () => {
        const short = editedFile([edit(5380, 1024)], [], { movieTimescale: 600 });
        expect(clockOf(short)[1]).toBe(1024 / 15360);
        expect(clockOf(editedFile([edit(5400, 1024)], [], { movieTimescale: 600 }))[1]).toBe(null);
      });

      // Each frame's decode time is held back by the most any frame is decoded after it is shown, as
      // ffmpeg holds them back, so none comes after its frame is shown.
      it("holds the decode times back by the decode lag of a file decoding frames after they are shown", () => {
        const late = editedFile([edit(3000, 1024), edit(3000, 47104)], [], { compositionTicks: -512 });
        expect(clockOf(late)).toEqual([[-1536 / 15360, 44544 / 15360, 90624 / 15360], 1024 / 15360]);
      });

      // A fragmented file whose moov holds no frames has ffmpeg move every frame by the list's first
      // entry, less an empty one ahead of it, and trim nothing: mediabunny's reading wherever that comes
      // to the same.
      describe("with every frame in the file's fragments", () => {
        const fragmented = (list: MP4BoxEditListEntry[]): ISOFile => editedFile(list, [], { fragmented: true });

        it("is ffmpeg's own wherever ffmpeg moves the frames as far as mediabunny", () => {
          expect(clockOf(fragmented([edit(0, 1024)]))).toEqual([[0, 3, 6], null]);
          expect(clockOf(fragmented([edit(3000, 1024), edit(3000, 47104)]))).toEqual([[0, 3, 6], null]);
          expect(clockOf(fragmented([edit(100, -1), edit(9000, 1024)]))).toEqual([[0.1, 3.1, 6.1], null]);
          // 33 ms is 506.88 of the track's ticks, which ffmpeg rounds to the nearest, as mediabunny does.
          expect(clockOf(fragmented([edit(33, -1), edit(9000, 1024)]))[1]).toBe(null);
          expect(clockOf(fragmented([edit(7700, 20992)]))).toEqual([[-1.3, 1.7, 4.7], null]);
        });

        // ffmpeg takes only an empty first entry as the delay, and the entry after it as the edit.
        it("is the file's raw clock, moved by mediabunny's edit, wherever ffmpeg moves the frames otherwise", () => {
          expect(clockOf(fragmented([edit(100, -1), edit(100, -1), edit(9000, 1024)]))).toEqual([
            [2048 / 15360, 48128 / 15360, 94208 / 15360],
            -2048 / 15360,
          ]);
          expect(clockOf(fragmented([edit(4500, 1024, [2, 0])]))).toEqual([[0, 3, 6], 0]);
          expect(clockOf(fragmented([edit(9000, -2)]))[1]).toBe(-2 / 15360);
          // An empty edit alone holds every frame back in ffmpeg, where mediabunny reads no list at all.
          expect(clockOf(fragmented([edit(100, -1)]))).toEqual([[0, 3, 6], 0]);
        });
      });
    });
  });
});
