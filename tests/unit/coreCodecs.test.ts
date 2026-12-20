import { describe, expect, it } from "vitest";
import { AV1_REFUSAL, AV1_TRACK, VIDEO_TRACK } from "../fixtures/state";
import { coreDecodeRefusal, mp4HoldsAudio } from "../../src/lib/coreCodecs";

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
  it.each(["mp4a", "ac-3", "ec-3", "Opus", "alac", ".mp3", ".mp2"])("holds %j as it is", (entry) => {
    expect(mp4HoldsAudio(entry)).toBe(true);
  });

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
