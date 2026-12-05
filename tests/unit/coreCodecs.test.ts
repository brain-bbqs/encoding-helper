import { describe, expect, it } from "vitest";
import { AV1_REFUSAL, AV1_TRACK, VIDEO_TRACK } from "../fixtures/state";
import { coreDecodeRefusal } from "../../src/lib/coreCodecs";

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
