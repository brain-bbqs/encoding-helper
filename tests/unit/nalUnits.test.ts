// Which frames ffmpeg's decoder can start a stream on, read off the frames' own bytes: an H.264 IDR
// or recovery point, an HEVC IRAP picture; and which H.264 frames others are decoded from. The frames here are NAL units packed the way an MP4 packs
// them, each behind its length.

import { describe, expect, it } from "vitest";
import { decodeStartOf, isReferenceFrame, type NalLayout } from "../../src/lib/nalUnits";

const AVC: NalLayout = { codec: "avc", lengthSize: 4 };
const HEVC: NalLayout = { codec: "hevc", lengthSize: 4 };

/** `units` packed behind `lengthSize`-byte big-endian lengths, as an MP4 sample holds them. */
function frame(units: number[][], lengthSize = 4): Uint8Array {
  return Uint8Array.from(
    units.flatMap((unit) => [
      ...Array.from({ length: lengthSize }, (_, i) => (unit.length >>> (8 * (lengthSize - 1 - i))) & 0xff),
      ...unit,
    ]),
  );
}

// H.264 NAL unit headers: an IDR slice, a slice of any other picture, a data partition, an SPS.
const IDR = [0x65, 0x88, 0x84];
const SLICE = [0x41, 0x9a, 0x02];
const PARTITION = [0x02, 0x9a];
const SPS = [0x67, 0x64, 0x00, 0x0a];

/**
 * An SEI NAL unit holding one recovery point message: recovery_frame_cnt 0, exact_match_flag 1,
 * broken_link_flag 0 and changing_slice_group_idc 0 (bits 1 1 0 00, then the payload's closing 1),
 * as x264 writes ahead of an open GOP's I-frame.
 */
const RECOVERY = [0x06, 0x06, 0x01, 0xc4, 0x80];

/** The same with a recovery_frame_cnt of 18 (bits 000010011), as x264's intra refresh writes ahead of
 * each cycle of a picture 320 pixels wide. */
const GRADUAL = [0x06, 0x06, 0x02, 0x09, 0xc4, 0x80];

describe("decodeStartOf an H.264 frame", () => {
  it("starts cleanly on an IDR, whatever comes ahead of it", () => {
    expect(decodeStartOf(AVC, frame([IDR]))).toBe("clean");
    expect(decodeStartOf(AVC, frame([SPS, IDR]))).toBe("clean");
  });

  it("cannot start on a slice of any other picture, nor on a data partition", () => {
    expect(decodeStartOf(AVC, frame([SLICE]))).toBeNull();
    expect(decodeStartOf(AVC, frame([PARTITION]))).toBeNull();
    // The first slice decides, as it does for the frame's picture.
    expect(decodeStartOf(AVC, frame([SLICE, IDR]))).toBeNull();
  });

  // An open GOP's I-frame: ffmpeg starts on it and leaves out its leading frames.
  it("starts on a recovery point, as an open start", () => {
    expect(decodeStartOf(AVC, frame([RECOVERY, SLICE]))).toBe("open");
    expect(decodeStartOf(AVC, frame([SPS, RECOVERY, SLICE]))).toBe("open");
  });

  // ffmpeg starts on it whether or not the picture comes out exact, so the flag says nothing.
  it("starts on a recovery point that recovers at once whatever its exact_match_flag", () => {
    // recovery_frame_cnt 0, exact_match_flag 0.
    expect(decodeStartOf(AVC, frame([[0x06, 0x06, 0x01, 0x84, 0x80], SLICE]))).toBe("open");
  });

  it("tells a recovery point that recovers gradually, and over how many frames, from none", () => {
    expect(decodeStartOf(AVC, frame([GRADUAL, SLICE]))).toEqual({ recoveryFrames: 18 });
    // recovery_frame_cnt 2 (bits 011), exact_match_flag 1, then 0.
    expect(decodeStartOf(AVC, frame([[0x06, 0x06, 0x01, 0x71, 0x80], SLICE]))).toEqual({ recoveryFrames: 2 });
    expect(decodeStartOf(AVC, frame([[0x06, 0x06, 0x01, 0x61, 0x80], SLICE]))).toEqual({ recoveryFrames: 2 });
    // An SEI of another kind (user data) ahead of the slice.
    expect(decodeStartOf(AVC, frame([[0x06, 0x05, 0x01, 0xc4, 0x80], SLICE]))).toBeNull();
  });

  it("starts cleanly on an IDR that carries a recovery point too", () => {
    expect(decodeStartOf(AVC, frame([RECOVERY, IDR]))).toBe("clean");
    expect(decodeStartOf(AVC, frame([GRADUAL, IDR]))).toBe("clean");
  });

  it("reads past the other messages of an SEI to its recovery point", () => {
    // A two-byte user-data message, then the recovery point.
    expect(decodeStartOf(AVC, frame([[0x06, 0x05, 0x02, 0xaa, 0xbb, 0x06, 0x01, 0xc4, 0x80], SLICE]))).toBe("open");
    // Its type and size each run past one byte, by 255s.
    const long = [0x06, 0xff, 0x01, 0x02, 0xaa, 0xbb, 0x06, 0x01, 0xc4, 0x80];
    expect(decodeStartOf(AVC, frame([long, SLICE]))).toBe("open");
    const sized = [0x06, 0x05, 0xff, 0x00, ...new Array<number>(255).fill(0xaa), 0x06, 0x01, 0xc4, 0x80];
    expect(decodeStartOf(AVC, frame([sized, SLICE]))).toBe("open");
  });

  // The sizes count the message's own bytes, which the NAL unit escapes: 00 00 03 01 holds 00 00 01.
  it("counts an SEI's sizes over its bytes unescaped", () => {
    const escaped = [0x06, 0x05, 0x03, 0x00, 0x00, 0x03, 0x01, 0x06, 0x01, 0xc4, 0x80];
    expect(decodeStartOf(AVC, frame([escaped, SLICE]))).toBe("open");
  });

  it("finds no recovery point in an SEI cut short or holding none", () => {
    // A type and nothing after it.
    expect(decodeStartOf(AVC, frame([[0x06, 0x06], SLICE]))).toBeNull();
    // A count whose leading zeros run off the end.
    expect(decodeStartOf(AVC, frame([[0x06, 0x06, 0x01, 0x00], SLICE]))).toBeNull();
    // A count whose bits run off the end, read as zeros: 127, not 0.
    expect(decodeStartOf(AVC, frame([[0x06, 0x06, 0x01, 0x01], SLICE]))).toEqual({ recoveryFrames: 127 });
    // A type run on by 255s to the end.
    expect(decodeStartOf(AVC, frame([[0x06, 0xff, 0xff], SLICE]))).toBeNull();
    // A size run on by 255s to the end.
    expect(decodeStartOf(AVC, frame([[0x06, 0x05, 0xff], SLICE]))).toBeNull();
    // An empty SEI.
    expect(decodeStartOf(AVC, frame([[0x06], SLICE]))).toBeNull();
  });

  it("finds nothing to start on in a frame with no slice", () => {
    expect(decodeStartOf(AVC, frame([SPS]))).toBeNull();
    expect(decodeStartOf(AVC, frame([RECOVERY]))).toBeNull();
    expect(decodeStartOf(AVC, new Uint8Array(0))).toBeNull();
  });

  it("reads lengths of however many bytes the track packs them in", () => {
    expect(decodeStartOf({ codec: "avc", lengthSize: 2 }, frame([SPS, IDR], 2))).toBe("clean");
    expect(decodeStartOf({ codec: "avc", lengthSize: 1 }, frame([SPS, SLICE], 1))).toBeNull();
  });

  it("stops at a unit whose length runs past the frame, reading what is there", () => {
    const cut = frame([IDR]);
    cut[3] = 200;
    expect(decodeStartOf(AVC, cut)).toBe("clean");
    // A length of no bytes holds no header to read.
    expect(decodeStartOf(AVC, Uint8Array.from([0, 0, 0, 0, ...frame([IDR])]))).toBe("clean");
  });
});

describe("isReferenceFrame", () => {
  it("is true for a frame whose first slice says others refer to it", () => {
    expect(isReferenceFrame(AVC, frame([IDR]))).toBe(true);
    expect(isReferenceFrame(AVC, frame([SLICE]))).toBe(true);
    // The lowest of the values above 0, as x264 gives a B-frame others refer to.
    expect(isReferenceFrame(AVC, frame([[0x21, 0x9a]]))).toBe(true);
  });

  // An SEI's own nal_ref_idc is always 0, and says nothing of the picture.
  it("is false for a frame whose first slice says none does, whatever comes ahead of it", () => {
    expect(isReferenceFrame(AVC, frame([[0x01, 0x9a]]))).toBe(false);
    expect(isReferenceFrame(AVC, frame([SPS, [0x01, 0x9a]]))).toBe(false);
    expect(isReferenceFrame(AVC, frame([RECOVERY, SLICE]))).toBe(true);
  });

  it("is false for a frame with no slice", () => {
    expect(isReferenceFrame(AVC, frame([SPS]))).toBe(false);
  });
});

describe("decodeStartOf an HEVC frame", () => {
  // Two-byte headers: the unit type is the first byte's six bits after its first.
  const unit = (type: number): number[] => [type << 1, 0x01, 0xaf];

  it("starts cleanly on an IDR picture, with or without its leading pictures", () => {
    expect(decodeStartOf(HEVC, frame([unit(19)]))).toBe("clean");
    expect(decodeStartOf(HEVC, frame([unit(20)]))).toBe("clean");
  });

  // A CRA's RASL pictures refer to the GOP before it, which a decoder starting there never had.
  it("starts on a CRA or a BLA picture, as an open start", () => {
    expect(decodeStartOf(HEVC, frame([unit(21)]))).toBe("open");
    expect(decodeStartOf(HEVC, frame([unit(16)]))).toBe("open");
    expect(decodeStartOf(HEVC, frame([unit(23)]))).toBe("open");
  });

  it("cannot start on a trailing or leading picture", () => {
    expect(decodeStartOf(HEVC, frame([unit(1)]))).toBeNull();
    expect(decodeStartOf(HEVC, frame([unit(8)]))).toBeNull();
    expect(decodeStartOf(HEVC, frame([unit(15)]))).toBeNull();
  });

  it("reads past parameter sets, SEIs and reserved types to the first picture", () => {
    expect(decodeStartOf(HEVC, frame([unit(32), unit(33), unit(34), unit(39), unit(19)]))).toBe("clean");
    expect(decodeStartOf(HEVC, frame([unit(24), unit(1)]))).toBeNull();
    expect(decodeStartOf(HEVC, frame([unit(32)]))).toBeNull();
  });

  // An empty unit's type would read as 0, a trailing picture, which in HEVC cannot be started on.
  it("passes over a unit of no bytes to the picture after it", () => {
    expect(decodeStartOf(HEVC, Uint8Array.from([0, 0, 0, 0, ...frame([unit(19)])]))).toBe("clean");
  });
});
