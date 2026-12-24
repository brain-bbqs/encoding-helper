// @vitest-environment node
//
// What the load reads off the video's packets: whether this browser can start decoding anywhere,
// whether a table that calls every frame a keyframe is telling the truth, whether a decoder can start on
// the frames a table marks, and which frame ffmpeg's decoder starts on. The real mediabunny the app ships reads files written byte by byte
// (tests/fixtures/mp4Writer), whose frames carry real NAL unit headers; a reader made by hand covers
// what those files cannot show.

import * as mediabunny from "mediabunny";
import { ALL_FORMATS, BlobSource, Input, type EncodedPacket } from "mediabunny";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractSampleAnalysis, nalLayout } from "../../src/lib/mp4boxParser";
import type { NalLayout } from "../../src/lib/nalUnits";
import { patchedBlob, zeroBasedStssPatch } from "../../src/lib/stssRepair";
import {
  BROWSER_CANNOT_START,
  browserCannotStart,
  ffmpegDecodeStart,
  keyframesMislabelled,
  keyframesUnstartable,
  packetReader,
  type PacketReader,
  readPacketFindings,
  START_SCAN_PACKETS,
} from "../../src/lib/videoPackets";
import { type Mp4Options, writeVideoMp4 } from "../fixtures/mp4Writer";
import { allSyncSamples } from "../fixtures/samples";
import { mp4File, parseMp4 } from "./helpers/mp4Files";

/** Inputs opened by a test, released after it. */
const opened: Input[] = [];
afterEach(() => {
  for (const input of opened.splice(0)) input.dispose();
});

/** The file `options` describe, as the app reads it at load: its frames, how its NAL units are
 * packed, and a reader of its packets through mediabunny (over the repaired table where `repair`). */
async function load(options: Mp4Options = {}, repair = false) {
  const bytes = writeVideoMp4(undefined, options);
  const file = mp4File(bytes);
  const { mp4boxFile, info } = await parseMp4(file);
  const id = info.videoTracks[0].id;
  const patch = zeroBasedStssPatch(mp4boxFile, id);
  const input = new Input({
    source: new BlobSource(repair && patch ? patchedBlob(file, patch) : file),
    formats: ALL_FORMATS,
  });
  opened.push(input);
  const track = (await input.getPrimaryVideoTrack())!;
  return {
    samples: extractSampleAnalysis(mp4boxFile, id, info.videoTracks[0].timescale).samples,
    layout: nalLayout(mp4boxFile, id),
    reader: packetReader(mediabunny, track),
  };
}

/** A packet made by hand, its place in decode order kept so the reader below can step on from it. */
type FakePacket = EncodedPacket & { index: number };

/** A reader over packets whose bitstream type is `types[i]` (and bytes `data[i]`), which can also
 * be asked for the packet shown at a time (its type `at`, and its bytes `dataAt`), and whose browser
 * start is `startable`. */
function fakeReader(
  types: ("key" | "delta" | null)[],
  options: {
    data?: Uint8Array[];
    at?: (seconds: number) => "key" | "delta" | null;
    dataAt?: (seconds: number) => Uint8Array;
    startable?: boolean;
  } = {},
) {
  const packets = types.map(
    (type, index) => ({ index, type, data: options.data?.[index] ?? new Uint8Array(0) }) as unknown as FakePacket,
  );
  const shownAt: number[] = [];
  const reader: PacketReader = {
    first: vi.fn(async () => packets[0] ?? null),
    next: vi.fn(async (p: EncodedPacket) => packets[(p as FakePacket).index + 1] ?? null),
    at: vi.fn(async (seconds: number) => {
      shownAt.push(seconds);
      const type = options.at?.(seconds);
      const data = options.dataAt?.(seconds);
      return type === undefined ? null : ({ index: -1, type, data } as unknown as FakePacket);
    }),
    typeOf: vi.fn(async (p: EncodedPacket) => (p as unknown as { type: "key" | "delta" | null }).type),
    firstStartable: vi.fn(async () => (options.startable === false ? null : (packets[0] ?? null))),
  };
  return { reader, shownAt };
}

const AVC: NalLayout = { codec: "avc", lengthSize: 4 };

/** An H.264 frame of one NAL unit `unit`, behind its four-byte length. */
const avcFrame = (...unit: number[]): Uint8Array => Uint8Array.from([0, 0, 0, unit.length, ...unit]);
const IDR = avcFrame(0x65, 0x88);
const SLICE = avcFrame(0x41, 0x9a);
/** A recovery point SEI then a non-IDR slice: an open GOP's I-frame as x264 writes it. */
const OPEN = Uint8Array.from([0, 0, 0, 5, 0x06, 0x06, 0x01, 0xc4, 0x80, 0, 0, 0, 2, 0x41, 0x9a]);
/** A frame no other is decoded from, as x264 writes most B-frames (nal_ref_idc 0). */
const NON_REFERENCE = avcFrame(0x01, 0x9a);
/** A recovery point whose picture is whole two reference pictures on (recovery_frame_cnt 2), then a
 * slice of a reference picture, or of one no other is decoded from: a cycle of intra refresh. */
const GRADUAL = Uint8Array.from([0, 0, 0, 5, 0x06, 0x06, 0x01, 0x71, 0x80, ...SLICE]);
const GRADUAL_NON_REFERENCE = Uint8Array.from([0, 0, 0, 5, 0x06, 0x06, 0x01, 0x71, 0x80, ...NON_REFERENCE]);
/** The same whole one reference picture on (recovery_frame_cnt 1, bits 010). */
const SOONER = Uint8Array.from([0, 0, 0, 5, 0x06, 0x06, 0x01, 0x51, 0x80, ...SLICE]);

describe("browserCannotStart", () => {
  it("is false for a file whose keyframes this browser can start from", async () => {
    expect(await browserCannotStart((await load()).reader)).toBe(false);
  });

  // mediabunny counts the table from 1, so it takes the frame before each keyframe as the keyframe,
  // checks each against its bytes, and finds none it can start from.
  it("is true for a 0-based table read as it is, and false once it is repaired", async () => {
    expect(await browserCannotStart((await load({ zeroBasedStss: true })).reader)).toBe(true);
    expect(await browserCannotStart((await load({ zeroBasedStss: true }, true)).reader)).toBe(false);
  });

  it("counts a check that fails as one that found a start, rather than hiding the original", async () => {
    const { reader } = fakeReader(["key"]);
    reader.firstStartable = () => Promise.reject(new Error("read failed"));
    expect(await browserCannotStart(reader)).toBe(false);
  });

  it("names the reason in words that finish the panes' own sentences", () => {
    expect(BROWSER_CANNOT_START).toBe("none of this video's frames is one this browser can start decoding from");
  });
});

describe("keyframesMislabelled", () => {
  // No stss box: the table calls every frame a keyframe, and the frames' own bytes say otherwise.
  it("is true for a long-GOP file with no sync sample table", async () => {
    const { samples, reader } = await load({ noStss: true });
    expect(samples.every((s) => s.is_sync)).toBe(true);
    expect(await keyframesMislabelled(reader, samples, 0.9)).toBe(true);
  });

  it("is false for an all-intra file with no sync sample table", async () => {
    const { samples, reader } = await load({ noStss: true, everyFrameKey: true });
    expect(await keyframesMislabelled(reader, samples, 0.9)).toBe(false);
  });

  it("reads no packet for a table that marks some frames only, or a file of one frame", async () => {
    const { reader } = fakeReader(["delta"]);
    const marked = allSyncSamples(30).map((s, i) => ({ ...s, is_sync: i % 10 === 0 }));
    expect(await keyframesMislabelled(reader, marked, 1)).toBe(false);
    expect(await keyframesMislabelled(reader, allSyncSamples(1), 1)).toBe(false);
    expect(reader.first).not.toHaveBeenCalled();
  });

  it("stops at the first delta among the first eight packets", async () => {
    const { reader, shownAt } = fakeReader(["key", "key", "delta", "delta"]);
    expect(await keyframesMislabelled(reader, allSyncSamples(300), 10)).toBe(true);
    expect(reader.typeOf).toHaveBeenCalledTimes(3);
    expect(shownAt).toEqual([]);
  });

  // A file whose first frames are all keyframes, as some cameras start a recording, and long GOPs
  // after them: frames from a third and two thirds of the way in say so.
  it("looks a third and two thirds of the way in when the first eight are all keyframes", async () => {
    const eight = new Array<"key">(10).fill("key");
    const late = fakeReader(eight, { at: (s) => (s > 15 ? "delta" : "key") });
    expect(await keyframesMislabelled(late.reader, allSyncSamples(900), 30)).toBe(true);
    expect(late.shownAt).toEqual([10, 20]);
    expect(late.reader.typeOf).toHaveBeenCalledTimes(10);

    const early = fakeReader(eight, { at: () => "delta" });
    expect(await keyframesMislabelled(early.reader, allSyncSamples(900), 30)).toBe(true);
    expect(early.shownAt).toEqual([10]);

    const intra = fakeReader(eight, { at: () => "key" });
    expect(await keyframesMislabelled(intra.reader, allSyncSamples(900), 30)).toBe(false);
    expect(intra.shownAt).toEqual([10, 20]);
  });

  it("passes over packets it cannot type, and times it finds no packet at", async () => {
    // AV1's show-existing frames, which mediabunny types as neither.
    const av1 = fakeReader(["key", null, "key", null, "key", null, "key", null, "key"], { at: () => null });
    expect(await keyframesMislabelled(av1.reader, allSyncSamples(900), 30)).toBe(false);
    const none = fakeReader(new Array<"key">(9).fill("key"));
    expect(await keyframesMislabelled(none.reader, allSyncSamples(900), 30)).toBe(false);
    expect(none.shownAt).toEqual([10, 20]);
  });

  it("needs no further look when the first eight are every packet there is", async () => {
    const { reader, shownAt } = fakeReader(["key", "key", "key"]);
    expect(await keyframesMislabelled(reader, allSyncSamples(3), 0.1)).toBe(false);
    expect(shownAt).toEqual([]);
  });

  it("keeps the table when the packets cannot be read", async () => {
    const { reader } = fakeReader(["key"]);
    reader.first = () => Promise.reject(new Error("read failed"));
    expect(await keyframesMislabelled(reader, allSyncSamples(300), 10)).toBe(false);
  });
});

describe("keyframesUnstartable", () => {
  /** A keyframe every two seconds of a minute, 30 in all. */
  const times = Array.from({ length: 30 }, (_, i) => i * 2);

  /** A reader of those keyframes, whose bytes are `dataAt`. */
  const tableReader = (dataAt: (seconds: number) => Uint8Array) => fakeReader([], { at: () => "key", dataAt });

  it("is false for the keyframes x264 writes, and true for a table that marks a frame inside a GOP", async () => {
    const plain = await load();
    const keyframeTimes = (samples: typeof plain.samples) => samples.filter((s) => s.is_sync).map((s) => s.ctsSec);
    expect(keyframeTimes(plain.samples)).toHaveLength(3);
    expect(await keyframesUnstartable(plain.reader, plain.layout, keyframeTimes(plain.samples), 0.9)).toBe(false);

    const marked = await load({ syncSamples: [1, 5, 10, 19] });
    expect(keyframeTimes(marked.samples)).toHaveLength(4);
    expect(await keyframesUnstartable(marked.reader, marked.layout, keyframeTimes(marked.samples), 0.9)).toBe(true);
  });

  it("is false for closed GOPs and open ones, after at most six reads", async () => {
    const closed = tableReader(() => IDR);
    expect(await keyframesUnstartable(closed.reader, AVC, times, 60)).toBe(false);
    // The first four, and those nearest a third and two thirds of the way in.
    expect(closed.shownAt).toEqual([0, 2, 4, 6, 20, 40]);

    const open = tableReader((s) => (s === 0 ? IDR : OPEN));
    expect(await keyframesUnstartable(open.reader, AVC, times, 60)).toBe(false);
    expect(open.shownAt).toHaveLength(6);
  });

  // x264's intra refresh starts the file on an IDR and every cycle after it on a gradual recovery point.
  it("is true for the recovery points of an intra refresh, found on the second keyframe", async () => {
    const { reader, shownAt } = tableReader((s) => (s === 0 ? IDR : GRADUAL));
    expect(await keyframesUnstartable(reader, AVC, times, 60)).toBe(true);
    expect(shownAt).toEqual([0, 2]);
  });

  it("is true for I-frames that carry no recovery point", async () => {
    const { reader } = tableReader((s) => (s === 0 ? IDR : SLICE));
    expect(await keyframesUnstartable(reader, AVC, times, 60)).toBe(true);
  });

  it("finds them a third and two thirds of the way in too", async () => {
    const third = tableReader((s) => (s === 20 ? GRADUAL : IDR));
    expect(await keyframesUnstartable(third.reader, AVC, times, 60)).toBe(true);
    const twoThirds = tableReader((s) => (s === 40 ? GRADUAL : IDR));
    expect(await keyframesUnstartable(twoThirds.reader, AVC, times, 60)).toBe(true);
  });

  // A short recording begun part-way into an intra-refresh stream can hold one recovery point.
  it("reads a file's only keyframe, once", async () => {
    const gradual = tableReader(() => GRADUAL);
    expect(await keyframesUnstartable(gradual.reader, AVC, [0], 7)).toBe(true);
    const idr = tableReader(() => IDR);
    expect(await keyframesUnstartable(idr.reader, AVC, [0], 7)).toBe(false);
    expect(idr.shownAt).toEqual([0]);
  });

  it("reads none shown after the file stops being readable", async () => {
    const { reader, shownAt } = tableReader((s) => (s < 5 ? IDR : SLICE));
    expect(await keyframesUnstartable(reader, AVC, times, 5)).toBe(false);
    expect(shownAt).toEqual([0, 2, 4]);
    expect(await keyframesUnstartable(reader, AVC, times, 0)).toBe(false);
    expect(shownAt).toHaveLength(3);
  });

  it("passes over a time it finds no packet at, or one that is not a keyframe", async () => {
    const none = fakeReader([], {});
    expect(await keyframesUnstartable(none.reader, AVC, times, 60)).toBe(false);
    const other = fakeReader([], { at: () => "delta", dataAt: () => SLICE });
    expect(await keyframesUnstartable(other.reader, AVC, times, 60)).toBe(false);
    expect(other.shownAt).toHaveLength(6);
  });

  it("reads nothing of a codec other than H.264", async () => {
    const { reader, shownAt } = tableReader(() => SLICE);
    expect(await keyframesUnstartable(reader, { codec: "hevc", lengthSize: 4 }, times, 60)).toBe(false);
    expect(await keyframesUnstartable(reader, null, times, 60)).toBe(false);
    expect(shownAt).toEqual([]);
  });

  it("keeps the table when the packets cannot be read", async () => {
    const { reader } = tableReader(() => GRADUAL);
    reader.at = () => Promise.reject(new Error("read failed"));
    expect(await keyframesUnstartable(reader, AVC, times, 60)).toBe(false);
  });
});

describe("ffmpegDecodeStart", () => {
  it("starts on the first frame of a file that starts on an IDR", async () => {
    const { reader, layout } = await load();
    expect(layout).toEqual(AVC);
    expect(await ffmpegDecodeStart(reader, layout)).toEqual({ index: 0, open: false });
  });

  // A recording that began part-way into a GOP: the decoder has nothing to decode its first frames
  // against, and outputs nothing until the next IDR, eight frames on.
  it("starts on the first IDR of a file that starts part-way into a GOP", async () => {
    const { reader, layout } = await load({ skipFirst: 1 });
    expect(await ffmpegDecodeStart(reader, layout)).toEqual({ index: 8, open: false });
  });

  // x264's default GOP is 250 frames, so a recording begun just after an IDR has its next one there.
  it("finds a start as far on as x264's default GOP", async () => {
    const { reader } = fakeReader(new Array<"delta">(251).fill("delta"), {
      data: [...new Array<Uint8Array>(250).fill(SLICE), IDR],
    });
    expect(await ffmpegDecodeStart(reader, AVC)).toEqual({ index: 250, open: false });
  });

  it("starts openly on a recovery point, where the frames shown before it are left out", async () => {
    const { reader } = fakeReader(["delta", "delta", "key"], { data: [SLICE, SLICE, OPEN] });
    expect(await ffmpegDecodeStart(reader, AVC)).toEqual({ index: 2, open: true });
    const clean = fakeReader(["key"], { data: [IDR] });
    expect(await ffmpegDecodeStart(clean.reader, AVC)).toEqual({ index: 0, open: false });
  });

  /** Where decoding starts on a stream of H.264 frames `data`. */
  const startOf = (...data: Uint8Array[]) =>
    ffmpegDecodeStart(fakeReader(new Array<"delta">(data.length).fill("delta"), { data }).reader, AVC);

  // A recording begun part-way into an intra-refresh stream: nothing is handed over until the picture is
  // whole, as many reference pictures on as the recovery point counts.
  it("starts where a gradual recovery point has the picture whole, openly", async () => {
    expect(await startOf(GRADUAL, SLICE, SLICE, SLICE)).toEqual({ index: 2, open: true });
    expect(await startOf(SLICE, GRADUAL, SLICE, SLICE, SLICE)).toEqual({ index: 3, open: true });
  });

  it("counts reference pictures only towards a gradual recovery", async () => {
    const withB = [GRADUAL, NON_REFERENCE, SLICE, NON_REFERENCE, NON_REFERENCE, SLICE, SLICE];
    expect(await startOf(...withB)).toEqual({ index: 5, open: true });
    // On a picture no other is decoded from, the next reference picture has the point's own frame number.
    expect(await startOf(GRADUAL_NON_REFERENCE, SLICE, SLICE, SLICE, SLICE)).toEqual({ index: 3, open: true });
  });

  it("starts on an IDR or a whole recovery point that comes before the picture is whole", async () => {
    expect(await startOf(GRADUAL, SLICE, IDR, SLICE)).toEqual({ index: 2, open: false });
    expect(await startOf(GRADUAL, OPEN, SLICE, SLICE)).toEqual({ index: 1, open: true });
  });

  it("goes by whichever gradual recovery is over first", async () => {
    expect(await startOf(GRADUAL, SOONER, SLICE, SLICE)).toEqual({ index: 2, open: true });
    expect(await startOf(SOONER, GRADUAL, SLICE, SLICE)).toEqual({ index: 1, open: true });
  });

  it("starts on the first frame when the file ends before the picture is whole", async () => {
    expect(await startOf(GRADUAL, SLICE)).toEqual({ index: 0, open: false });
  });

  // Nothing to go by: every frame counts, as before there was a check.
  it("starts on the first frame when it finds no start in reach, or cannot read the frames", async () => {
    const far = fakeReader(new Array<"delta">(START_SCAN_PACKETS + 1).fill("delta"), {
      data: [...new Array<Uint8Array>(START_SCAN_PACKETS).fill(SLICE), IDR],
    });
    expect(await ffmpegDecodeStart(far.reader, AVC)).toEqual({ index: 0, open: false });
    expect(far.reader.next).toHaveBeenCalledTimes(START_SCAN_PACKETS - 1);

    const none = fakeReader(["delta", "delta"], { data: [SLICE, SLICE] });
    expect(await ffmpegDecodeStart(none.reader, AVC)).toEqual({ index: 0, open: false });

    const broken = fakeReader(["key"]);
    broken.reader.first = () => Promise.reject(new Error("read failed"));
    expect(await ffmpegDecodeStart(broken.reader, AVC)).toEqual({ index: 0, open: false });
  });

  it("reads no frame of a codec whose starts it does not know", async () => {
    const { reader } = fakeReader(["key"]);
    expect(await ffmpegDecodeStart(reader, null)).toEqual({ index: 0, open: false });
    expect(reader.first).not.toHaveBeenCalled();
  });
});

describe("readPacketFindings", () => {
  // Where ffmpeg's decoder starts is not among them: only a file trimmed rather than cut needs it, and
  // on a recording begun part-way into a long GOP it is hundreds of packets away (see the load's
  // readVideo).
  it("puts the checks together, and looks no further for a start than they read", async () => {
    const { samples, layout, reader } = await load({ noStss: true, skipFirst: 1 });
    const keyframeTimesSec = samples.map((s) => s.ctsSec);
    const next = vi.spyOn(reader, "next");
    const at = vi.spyOn(reader, "at");
    expect(
      await readPacketFindings(reader, {
        samples,
        keyframeTimesSec,
        layout,
        readableSeconds: 0.8,
        browserDecodes: true,
      }),
    ).toEqual({ browserCannotStart: false, keyframesMislabelled: true, keyframesUnstartable: false });
    // The keyframe check stops at the file's first packet, a delta; its first IDR is eight on.
    expect(next).not.toHaveBeenCalled();
    // Found wrong already, so its keyframes are not read as well.
    expect(at).not.toHaveBeenCalled();
  });

  it("finds keyframes a decoder cannot start on in a table that marks some frames only", async () => {
    const { samples, layout, reader } = await load({ syncSamples: [1, 5, 10, 19] });
    const keyframeTimesSec = samples.filter((s) => s.is_sync).map((s) => s.ctsSec);
    expect(
      await readPacketFindings(reader, {
        samples,
        keyframeTimesSec,
        layout,
        readableSeconds: 0.9,
        browserDecodes: true,
      }),
    ).toEqual({ browserCannotStart: false, keyframesMislabelled: false, keyframesUnstartable: true });
  });

  it("finds a start for the browser only for a video the browser decodes at all", async () => {
    const { reader } = fakeReader(["key"], { data: [IDR], startable: false });
    const video = { samples: allSyncSamples(1), keyframeTimesSec: [0], layout: AVC, readableSeconds: 1 };
    expect((await readPacketFindings(reader, { ...video, browserDecodes: true })).browserCannotStart).toBe(true);
    expect((await readPacketFindings(reader, { ...video, browserDecodes: false })).browserCannotStart).toBe(false);
    expect(reader.firstStartable).toHaveBeenCalledOnce();
  });
});
