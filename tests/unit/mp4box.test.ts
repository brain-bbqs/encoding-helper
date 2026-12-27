// @vitest-environment node
//
// What the app relies on mp4box for, on real files read by the real mp4box. The parser's own suite
// hands it stand-ins for mp4box's file, which agree with the app whatever mp4box does.

import { BoxParser } from "mp4box";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChunkedSource } from "../../src/lib/chunkedSource";
import { createMp4BoxFile, PARSED_BOXES, PICTURE_ENTRIES } from "../../src/lib/mp4box";
import { chooseVideoTrack, extractBoxTree, extractDeclaredBitrate, nalLayout } from "../../src/lib/mp4boxParser";
import type { BoxNode } from "../../src/lib/types";
import { box, concat, fullBox, type Mp4Options, TIMESCALE, writeVideoMp4, zeros } from "../fixtures/mp4Writer";
import { mp4File, parseMp4 } from "./helpers/mp4Files";

type Bytes = Uint8Array<ArrayBuffer>;

/** The file `options` write. */
const written = (options?: Mp4Options): Bytes => writeVideoMp4(undefined, options);

describe("the parsers mp4box is left", () => {
  // A name misspelled on a list, or one a later mp4box drops, may fail no other test.
  it("are those on the app's lists, each of which it has", () => {
    createMp4BoxFile();
    expect(new Set(Object.keys(BoxParser.box))).toEqual(PARSED_BOXES);
    expect(new Set(Object.keys(BoxParser.sampleEntry))).toEqual(PICTURE_ENTRIES);
    expect(Object.keys(BoxParser.uuid)).toEqual([]);
  });
});

// The video in each is that of the plain file. mp4box's own checks, parsers or summary of a file stop at
// something in all but the still pictures, which fail only once their parsers are gone.
describe("a file with something in it the app has no use for", () => {
  const inUdta = (...boxes: Bytes[]): Bytes => written({ moovBoxes: [box("udta", ...boxes)] });
  // Type 21 is an integer, which iTunes writes in one, two, four or eight bytes.
  const tempo = box("tmpo", box("data", [0, 0, 0, 21], zeros(4), [0, 0, 120]));
  const pictures = fullBox("meta", 0, 0, fullBox("hdlr", 0, 0, zeros(21)), fullBox("iinf", 0, 0, zeros(2)));

  it.each<[string, Bytes]>([
    ["a box whose name is not ASCII, as a phone writes its location", inUdta(box("©xyz", zeros(8)))],
    ["zeros after its last box", concat([written(), zeros(64)])],
    ["a tag that is a number of three bytes", inUdta(fullBox("meta", 0, 0, box("ilst", tempo)))],
    [
      "a descriptor longer than the box it is in",
      written({ tracks: [{ kind: "video", entryBoxes: [fullBox("esds", 0, 0, [0x03, 127])] }] }),
    ],
    ["still pictures beside its tracks", concat([written(), pictures])],
    ["no ftyp, as a QuickTime movie may", concat([box("free", zeros(24)), written().subarray(32)])],
  ])("opens with %s", async (_what, bytes) => {
    const { mp4boxFile, info } = await parseMp4(mp4File(bytes));
    expect(chooseVideoTrack(mp4boxFile, info)).toEqual({ id: 1, timescale: TIMESCALE, listed: true, number: 1 });
    expect(mp4boxFile.getTrackSamplesInfo(1)).toHaveLength(27);
  });
});

// The parse feeds mp4box two megabytes at a time.
describe("an mdat longer than one read", () => {
  const READ = 2 * 1024 * 1024;
  afterEach(() => vi.restoreAllMocks());

  /** The top of the file's tree, its mdat stating `size(at)` bytes and running to `end`, ahead of `after`. */
  async function treeOf(end: number, size: (at: number) => number, after: Bytes) {
    const start = written();
    const at = Buffer.from(start).indexOf("mdat") - 4;
    const bytes = concat([start, new Uint8Array(end - start.length), after]);
    new DataView(bytes.buffer).setUint32(at, size(at));
    const tree = extractBoxTree((await parseMp4(mp4File(bytes))).mp4boxFile);
    return { at, boxes: tree.map((b) => [b.type, b.start, b.size]) };
  }

  it("runs to the end of the file where it states no size", async () => {
    const { at, boxes } = await treeOf(3 * READ, () => 0, new Uint8Array());
    expect(boxes.slice(2)).toEqual([["mdat", at, 3 * READ - at]]);
  });

  it("ends where it says, though a read ends there too", async () => {
    const { at, boxes } = await treeOf(READ, (start) => READ - start, box("free", zeros(4)));
    expect(boxes.slice(2)).toEqual([
      ["mdat", at, READ - at],
      ["free", READ, 12],
    ]);
  });

  // Every read of a URL is a request of its own.
  it("is not looked at again while the reads end inside it", async () => {
    const readChunk = vi.spyOn(ChunkedSource.prototype, "readChunk");
    await treeOf(4 * READ - 1, (start) => 4 * READ - 1 - start, new Uint8Array());
    expect(readChunk.mock.calls.map(([offset]) => offset)).toEqual([0, READ, 2 * READ, 3 * READ]);
  });
});

describe("what mp4box reads of a file", () => {
  it("holds a track reference's boxes, for the atom map", async () => {
    const { mp4boxFile } = await parseMp4(mp4File(written({ tracks: [{ kind: "video", chapters: [2] }] })));
    const child = (nodes: BoxNode[], type: string): BoxNode[] => nodes.find((n) => n.type === type)!.children;
    const tref = child(child(child(extractBoxTree(mp4boxFile), "moov"), "trak"), "tref");
    expect(tref).toMatchObject([{ type: "chap", size: 12, children: [] }]);
  });

  it("holds where each sample's bytes are, and how many", async () => {
    const bytes = written();
    const { mp4boxFile } = await parseMp4(mp4File(bytes));
    const samples = mp4boxFile.getTrackSamplesInfo(1);
    // Each is a four-byte length and that many bytes more (see mp4Writer), end to end in the mdat.
    const view = new DataView(bytes.buffer);
    expect(samples.map((s) => s.size)).toEqual(samples.map((s) => view.getUint32(s.offset) + 4));
    expect(samples[26].offset + samples[26].size).toBe(bytes.length);
  });

  // mp4box throws over most of these where it is not left their parser, and over the default group where
  // it is.
  it("holds the same frames under the format's other tables", async () => {
    const frames = async (options?: Mp4Options) => {
      const { mp4boxFile } = await parseMp4(mp4File(written(options)));
      return mp4boxFile.getTrackSamplesInfo(1).map((s) => [s.size, s.dts, s.cts, s.is_sync]);
    };
    expect(await frames({ otherTables: true })).toEqual(await frames());
  });

  it("holds how an HEVC track's frames are packed", async () => {
    const hvcC = box("hvcC", zeros(21), [3], [0]);
    const tracks: Mp4Options["tracks"] = [{ kind: "video", entry: "hvc1", entryBoxes: [hvcC] }];
    const { mp4boxFile } = await parseMp4(mp4File(written({ tracks })));
    expect(nalLayout(mp4boxFile, 1)).toEqual({ codec: "hevc", lengthSize: 4 });
  });

  it("holds the rates a sample entry declares, the peak ahead of the average", async () => {
    const btrt = box("btrt", zeros(4), [0, 0, 0x20, 0], [0, 0, 0x10, 0]);
    const { mp4boxFile } = await parseMp4(mp4File(written({ tracks: [{ kind: "video", entryBoxes: [btrt] }] })));
    expect(extractDeclaredBitrate(mp4boxFile, 1)).toEqual({ avgBitrate: 0x1000, maxBitrate: 0x2000 });
  });
});
