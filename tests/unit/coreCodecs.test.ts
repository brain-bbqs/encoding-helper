import { describe, expect, it } from "vitest";
import { AV1_REFUSAL, AV1_TRACK, VIDEO_TRACK } from "../fixtures/state";
import { coreDecodeRefusal, cutContainerFor, mp4HoldsAudio } from "../../src/lib/coreCodecs";

describe("coreDecodeRefusal", () => {
  it("refuses AV1, as mediabunny names it, with or without a codec string", () => {
    expect(coreDecodeRefusal(AV1_TRACK)).toBe(AV1_REFUSAL);
    expect(coreDecodeRefusal({ codec: "av1", codecString: null })).toBe(AV1_REFUSAL);
  });

  // mediabunny gives a codec it has no name for as "unknown", which the codec string can still say.
  it.each(["av01.0.08M.08", "av01", "dav1.10.01", "dav1"])("refuses an unnamed codec whose string is %j", (s) => {
    expect(coreDecodeRefusal({ codec: "unknown", codecString: s })).toBe(AV1_REFUSAL);
  });

  it.each([
    { codec: "avc", codecString: "avc1.640020" },
    { codec: "hevc", codecString: "hvc1.1.6.L93.B0" },
    { codec: "vp9", codecString: "vp09.00.10.08" },
    { codec: "prores", codecString: null },
    { codec: "unknown", codecString: null },
    // Only a whole first segment counts: a string that merely starts with the letters is not AV1.
    { codec: "unknown", codecString: "av010.1" },
    { codec: "unknown", codecString: "dav1x" },
  ])("leaves $codec ($codecString) to the core", (track) => {
    expect(coreDecodeRefusal(track)).toBeNull();
  });

  it("has nothing to refuse without a video track", () => {
    expect(coreDecodeRefusal(null)).toBeNull();
    expect(coreDecodeRefusal(VIDEO_TRACK)).toBeNull();
  });
});

// The MP4 muxer of @ffmpeg/core's FFmpeg 5.1 refuses PCM ("Could not find tag for codec pcm_s16le in
// stream #1, codec not currently supported in container"), which a MOV holds as one sample per instant
// of sound, and G.711 with it.
describe("mp4HoldsAudio", () => {
  // DTS in a MOV is `dtsc` (or `dtsh`, `dtsl`, `dtse` for its extensions), which ffmpeg copies into an
  // MP4 under `mp4a`.
  it.each(["mp4a", "ac-3", "ec-3", "Opus", "alac", ".mp3", ".mp2", "dtsc", "dtsh", "dtsl", "dtse", "DTS "])(
    "holds %j as it is",
    (entry) => {
      expect(mp4HoldsAudio(entry)).toBe(true);
    },
  );

  // FLAC only with `-strict -2`, which no command here passes.
  it.each(["sowt", "twos", "in24", "in32", "fl32", "lpcm", "ipcm", "ulaw", "alaw", "fLaC", "samr", "opus", "MP4A"])(
    "does not hold %j",
    (entry) => {
      expect(mp4HoldsAudio(entry)).toBe(false);
    },
  );

  // An entry the parse could not read is not one known to fit.
  it("does not hold audio whose sample entry is unread", () => {
    expect(mp4HoldsAudio(null)).toBe(false);
  });
});

// ffmpeg's MP4 muxer refuses the ProRes, DNxHR, QuickTime Motion JPEG and PCM a MOV holds, and its MOV
// muxer refuses the Opus and Vorbis an MP4 holds: a stretch is copied into whichever takes both.
describe("cutContainerFor", () => {
  it.each([
    { video: "avc1", listed: true, audioFits: true, container: "mp4" },
    // An MP4's own entry for MPEG-4 Part 2, MPEG-2, Motion JPEG and the rest, beside Opus, say.
    { video: "mp4v.20", listed: false, audioFits: true, container: "mp4" },
    { video: "mp4v.6c", listed: false, audioFits: true, container: "mp4" },
    { video: "mp4v", listed: false, audioFits: true, container: "mp4" },
    { video: "jpeg", listed: false, audioFits: true, container: "mov" },
    { video: "apcn", listed: false, audioFits: true, container: "mov" },
    { video: "mp4v2", listed: false, audioFits: true, container: "mov" },
    { video: null, listed: false, audioFits: true, container: "mov" },
    { video: "avc1", listed: true, audioFits: false, container: "mov" },
    { video: "mp4v.20", listed: false, audioFits: false, container: "mov" },
  ])("cuts $video (listed: $listed) beside audio that fits an MP4 ($audioFits) into a $container", (c) => {
    expect(cutContainerFor({ listed: c.listed, entry: c.video }, c.audioFits)).toBe(c.container);
  });
});
