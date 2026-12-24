// @vitest-environment node
//
// Which video track a file is read by, and what its codec is called, on real files: the real mp4box
// parse the app makes and the real mediabunny it ships. mp4box lists a track as video only for the
// sample entries it parses (avc1, hvc1, vp09, av01, mjp2, ...), so ffmpeg's QuickTime Motion JPEG
// (`jpeg`), ProRes, DNxHR, MPEG-2 (`m2v1`), MPEG-4 Part 2 (`mp4v`) and the like came out with no
// video track at all, and mediabunny opens them with no codec named. ffmpeg.wasm decodes every one.

import { ALL_FORMATS, BlobSource, Input } from "mediabunny";
import { describe, expect, it } from "vitest";
import { loadMediabunnyMetadata } from "../../src/lib/mediabunnyMeta";
import {
  chooseVideoTrack,
  defaultAudioTrackId,
  extractSampleAnalysis,
  sampleEntryCodec,
  trackNumber,
} from "../../src/lib/mp4boxParser";
import { FRAME_TICKS, type Mp4Options, TIMESCALE, writeVideoMp4 } from "../fixtures/mp4Writer";
import { mp4File, parseMp4 } from "./helpers/mp4Files";

/** ffmpeg's Motion JPEG in a MOV, as the demo set's MJPEG file has it: every frame its own picture,
 * so no sync sample table, and PCM audio beside it. */
const MJPEG_MOV: Mp4Options = { noStss: true, tracks: [{ kind: "video", entry: "jpeg" }, { kind: "audio" }] };

/** The app's parse of the file `options` write. */
async function parse(options: Mp4Options) {
  return parseMp4(mp4File(writeVideoMp4(undefined, options)));
}

/** The track the load reads the file by, of the file `options` write. */
async function chosen(options: Mp4Options) {
  const { mp4boxFile, info } = await parse(options);
  return chooseVideoTrack(mp4boxFile, info);
}

/** What the load reads off mediabunny for the file `options` write, its video and audio tracks chosen
 * as the load chooses them. */
async function metadata(options: Mp4Options) {
  const bytes = writeVideoMp4(undefined, options);
  const { mp4boxFile, info } = await parseMp4(mp4File(bytes));
  const video = chooseVideoTrack(mp4boxFile, info);
  const audio = defaultAudioTrackId(mp4boxFile);
  const input = new Input({ source: new BlobSource(mp4File(bytes)), formats: ALL_FORMATS });
  try {
    return await loadMediabunnyMetadata(
      input,
      { number: video?.number ?? null, sampleEntry: video ? sampleEntryCodec(mp4boxFile, video.id) : null },
      audio == null ? null : trackNumber(mp4boxFile, audio),
    );
  } finally {
    input.dispose();
  }
}

describe("the video track a file is read by", () => {
  it.each(["avc1", "hvc1", "hev1", "vp08", "vp09", "av01", "mjp2"])("is listed under the entry %s", async (entry) => {
    const track = { id: 1, timescale: TIMESCALE, listed: true, number: 1 };
    expect(await chosen({ tracks: [{ kind: "video", entry }] })).toEqual(track);
  });

  it("is a video track mp4box lists none for, by what its header says it holds", async () => {
    expect(await chosen(MJPEG_MOV)).toEqual({ id: 1, timescale: TIMESCALE, listed: false, number: 1 });
  });

  it("reads every frame of such a track, each a keyframe where there is no sync sample table", async () => {
    const { mp4boxFile } = await parse(MJPEG_MOV);
    const analysis = extractSampleAnalysis(mp4boxFile, 1, TIMESCALE);
    expect(analysis.samples).toHaveLength(27);
    expect(analysis.gopLengths).toEqual(Array(27).fill(1));
  });

  // ffmpeg picks the track the file marks to be played, which is the one a copy cut copies and every
  // encode encodes: the tabs read that one too.
  it("is the track the file marks to be played, ahead of one it does not", async () => {
    const disabledFirst = await chosen({
      tracks: [
        { kind: "video", enabled: false },
        { kind: "video", entry: "jpeg" },
      ],
    });
    expect(disabledFirst).toEqual({ id: 2, timescale: TIMESCALE, listed: false, number: 2 });
    const disabledSecond = await chosen({
      tracks: [
        { kind: "video", entry: "jpeg" },
        { kind: "video", enabled: false },
      ],
    });
    expect(disabledSecond).toMatchObject({ id: 1, listed: false });
  });

  // ffmpeg scores a track by its picture's area, and 5,000,000 more where the file marks it to be
  // played, keeping the first of those it scores alike: mp4box listing one of them or not has no say.
  it("is the first of tracks marked alike and alike in size, whichever mp4box lists", async () => {
    expect(await chosen({ tracks: [{ kind: "video", entry: "jpeg" }, { kind: "video" }] })).toEqual({
      id: 1,
      timescale: TIMESCALE,
      listed: false,
      number: 1,
    });
  });

  it("is the larger picture of tracks marked alike", async () => {
    const larger = await chosen({ tracks: [{ kind: "video" }, { kind: "video", entry: "jpeg", width: 128 }] });
    expect(larger).toEqual({ id: 2, timescale: TIMESCALE, listed: false, number: 2 });
  });

  it("is a picture millions of pixels larger than the track the file marks to be played", async () => {
    const big = { kind: "video" as const, entry: "jpeg", enabled: false, width: 3840, height: 2160 };
    expect(await chosen({ tracks: [{ kind: "video" }, big] })).toMatchObject({ id: 2, listed: false });
    expect(await chosen({ tracks: [{ kind: "video" }, { ...big, width: 1920, height: 1080 }] })).toMatchObject({
      id: 1,
    });
  });

  // QuickTime's chapter images are a video track the movie's own track names as its chapters, which
  // ffmpeg reads as a picture attached to the file rather than as a stream to encode.
  it("is never a track another names as its chapters", async () => {
    const chapters = await chosen({ tracks: [{ kind: "video", entry: "jpeg", chapters: [2] }, { kind: "video" }] });
    expect(chapters).toMatchObject({ id: 1, listed: false, number: 1 });
    expect(
      await chosen({
        tracks: [
          { kind: "audio", chapters: [2] },
          { kind: "video", entry: "jpeg" },
        ],
      }),
    ).toBeNull();
  });

  it("is none for a file with no video", async () => {
    expect(await chosen({ tracks: [{ kind: "audio" }] })).toBeNull();
  });

  // As an animated AVIF's tracks are, one for its pictures and one for their transparency.
  it.each(["pict", "auxv"])("is none for a file whose track is an image sequence's (%s)", async (handler) => {
    const bytes = Buffer.from(writeVideoMp4());
    bytes.write(handler, bytes.indexOf("vide"));
    const { mp4boxFile, info } = await parseMp4(mp4File(new Uint8Array(bytes)));
    expect(chooseVideoTrack(mp4boxFile, info)).toBeNull();
  });

  it("is a listed track whose header does not say what it holds", async () => {
    const bytes = writeVideoMp4();
    // mp4box reads that off version 0 of the box alone.
    bytes[Buffer.from(bytes).indexOf("hdlr") + 4] = 1;
    const { mp4boxFile, info } = await parseMp4(mp4File(bytes));
    expect(chooseVideoTrack(mp4boxFile, info)).toMatchObject({ id: 1, listed: true });
  });
});

// A partial sync sample table lists the I-frames ffmpeg writes an open-GOP MPEG-2 stream's GOPs
// from, which its sync sample table leaves out because the GOP's first B-frames are decoded from the
// one before. ffmpeg seeks to them all the same (mov.c reads both tables as keyframes), so a copy cut
// starts on one of them, and the stretches have to as well.
describe("the keyframes of a track with a partial sync sample table", () => {
  it("are those of both tables, as ffmpeg reads them", async () => {
    const { mp4boxFile } = await parse({
      syncSamples: [1],
      partialSync: [10, 19],
      tracks: [{ kind: "video", entry: "m2v1" }],
    });
    const analysis = extractSampleAnalysis(mp4boxFile, 1, TIMESCALE);
    expect(analysis.gopLengths).toEqual([9, 9, 9]);
    // The I-frame of each group, shown two frames after it is decoded.
    expect(analysis.keyframeTimestampsSec).toEqual([0, 9, 18].map((i) => ((i + 2) * FRAME_TICKS) / TIMESCALE));
  });

  it("are the sync sample table's alone where there is no partial one", async () => {
    const { mp4boxFile } = await parse({ syncSamples: [1], tracks: [{ kind: "video", entry: "m2v1" }] });
    expect(extractSampleAnalysis(mp4boxFile, 1, TIMESCALE).gopLengths).toEqual([27]);
  });
});

describe("what a track's sample entry calls its codec", () => {
  it.each([
    [{ kind: "video" as const }, "avc1"],
    [{ kind: "video" as const, entry: "jpeg" }, "jpeg"],
    [{ kind: "video" as const, entry: "apcn" }, "apcn"],
    // An mp4v entry names its codec by the objectTypeIndication in its esds, as RFC 6381 writes it.
    [{ kind: "video" as const, entry: "mp4v" }, "mp4v.20"],
    [{ kind: "video" as const, entry: "mp4v", objectType: 0x6c }, "mp4v.6c"],
    [{ kind: "video" as const, entry: "mp4v", objectType: 0x61 }, "mp4v.61"],
    [{ kind: "audio" as const }, "sowt"],
    [{ kind: "audio" as const, entry: "mp4a" }, "mp4a"],
  ])("reads %j as %s", async (track, codec) => {
    const { mp4boxFile } = await parse({ tracks: [track] });
    expect(sampleEntryCodec(mp4boxFile, 1)).toBe(codec);
  });

  it("is none for a track the file does not hold", async () => {
    const { mp4boxFile } = await parse({});
    expect(sampleEntryCodec(mp4boxFile, 2)).toBeNull();
  });
});

// mp4box makes an object of every sample in a track's table, and a MOV's PCM track has a sample per
// instant of sound: 2.8 million in the MJPEG demo's minute of 44.1 kHz stereo, half a gigabyte, which
// nothing in the app reads.
describe("the sample lists the parse builds", () => {
  it("leave an audio track's out, and keep the video's", async () => {
    const { mp4boxFile } = await parse(MJPEG_MOV);
    expect(mp4boxFile.getTrackSamplesInfo(1)).toHaveLength(27);
    expect(mp4boxFile.getTrackSamplesInfo(2)).toEqual([]);
  });
});

describe("what mediabunny reads of the chosen track", () => {
  // mediabunny names only the codecs on its own list (H.264, HEVC, VP8, VP9, AV1 and ProRes among
  // video), which left the Inspect tab with "unknown" for the rest and the panes with "this browser
  // cannot decode this video's codec".
  it("names a codec mediabunny does not by its sample entry", async () => {
    const meta = await metadata(MJPEG_MOV);
    const video = meta.tracks.find((t) => t.kind === "video");
    expect(video).toMatchObject({ codec: "unknown", codecString: "jpeg" });
    expect(video?.codecInfo?.family).toBe("Motion JPEG");
    expect(meta.tracks.find((t) => t.kind === "audio")?.codec).toBe("pcm-s16");
  });

  it("names an mp4v entry's codec by its objectTypeIndication", async () => {
    const meta = await metadata({ tracks: [{ kind: "video", entry: "mp4v", objectType: 0x61 }] });
    expect(meta.tracks[0]).toMatchObject({ codecString: "mp4v.61" });
    expect(meta.tracks[0].codecInfo?.family).toBe("MPEG-2 Video");
  });

  it("keeps mediabunny's own name for a codec it knows", async () => {
    const meta = await metadata({});
    expect(meta.tracks[0]).toMatchObject({ codec: "avc", codecString: "avc1.64000a" });
    expect(meta.tracks[0].codecInfo?.family).toBe("H.264 / AVC");
  });

  // ffmpeg copies the audio track the file marks to be played, which is the one the Inspect tab has to
  // describe and the builder name the codec of: both read the first audio track listed.
  it("lists the audio track ffmpeg copies first among the audio tracks", async () => {
    const meta = await metadata({
      tracks: [{ kind: "video" }, { kind: "audio", entry: "ulaw", enabled: false }, { kind: "audio" }],
    });
    expect(meta.tracks.map((t) => [t.kind, t.codec])).toEqual([
      ["video", "avc"],
      ["audio", "pcm-s16"],
      ["audio", "ulaw"],
    ]);
  });

  // The Inspect tab, the panes and the frame rate all read the first video track listed, which has
  // to be the one the frames were read off.
  it("is the track the load chose, listed first among the video tracks", async () => {
    const meta = await metadata({
      tracks: [
        { kind: "video", enabled: false },
        { kind: "video", entry: "jpeg" },
      ],
    });
    expect(meta.videoTrack?.number).toBe(2);
    expect(meta.tracks.map((t) => t.codecString)).toEqual(["jpeg", "avc1.64000a"]);
  });
});
