// H.264 NAL units as bytes, and the packing an MP4 gives them, for the suites that read frames off
// their own bytes.

import type { NalLayout } from "../../src/lib/nalUnits";

/** H.264 frames packed the way `frame` packs them unless told otherwise. */
export const AVC: NalLayout = { codec: "avc", lengthSize: 4 };

/** `units` packed behind `lengthSize`-byte big-endian lengths, as an MP4 sample holds them. */
export function frame(units: number[][], lengthSize = 4): Uint8Array {
  return Uint8Array.from(
    units.flatMap((unit) => [
      ...Array.from({ length: lengthSize }, (_, i) => (unit.length >>> (8 * (lengthSize - 1 - i))) & 0xff),
      ...unit,
    ]),
  );
}

/** A slice of an IDR picture. */
export const IDR = [0x65, 0x88, 0x84];
/** A slice of any other picture, one that frames after it can be decoded from. */
export const SLICE = [0x41, 0x9a, 0x02];
/** A slice of a picture no other is decoded from, as x264 writes most B-frames (nal_ref_idc 0). */
export const NON_REFERENCE = [0x01, 0x9a];

/**
 * An SEI NAL unit holding one recovery point message: recovery_frame_cnt 0, exact_match_flag 1,
 * broken_link_flag 0 and changing_slice_group_idc 0 (bits 1 1 0 00, then the payload's closing 1),
 * as x264 writes ahead of an open GOP's I-frame.
 */
export const RECOVERY = [0x06, 0x06, 0x01, 0xc4, 0x80];
/** The same with a recovery_frame_cnt of 1 (bits 010): the picture is whole one reference picture on. */
export const RECOVERS_IN_1 = [0x06, 0x06, 0x01, 0x51, 0x80];
/** The same with a recovery_frame_cnt of 2 (bits 011). */
export const RECOVERS_IN_2 = [0x06, 0x06, 0x01, 0x71, 0x80];
/** The same with a recovery_frame_cnt of 18 (bits 000010011), as x264's intra refresh writes ahead of
 * each cycle of a picture 320 pixels wide. */
export const RECOVERS_IN_18 = [0x06, 0x06, 0x02, 0x09, 0xc4, 0x80];
