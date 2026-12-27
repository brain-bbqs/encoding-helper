// Which frames ffmpeg's decoder can start a stream on, read off the frames' own NAL units.
//
// A stretch that cannot be cut out ahead of its encode is trimmed out of the whole video by its
// frames' count (see buildTrimArgs), which only lines up if the frames counted are the ones the
// decoder hands over. It hands over none before the first frame it can start on, and none of the
// frames that frame leaves behind it, so where the stream starts has to be read off its bytes.

/** How a track packs its frames: the codec, and how many bytes give each NAL unit's length. */
export interface NalLayout {
  codec: "avc" | "hevc";
  lengthSize: number;
}

/**
 * What a frame is to a decoder starting there: "clean" or "open" where it starts on the frame itself,
 * `{ recoveryFrames }` where the picture is rebuilt over that many reference pictures more, null where it
 * does not start at all (see decodeStartOf).
 */
export type FrameStart = "clean" | "open" | { recoveryFrames: number } | null;

/**
 * How ffmpeg's decoder starts on this frame, if it can:
 *
 * - "clean" for an IDR picture: every frame decoded from it on is handed over, including those
 *   decoded after it and shown before it (HEVC's RADL pictures), which refer to nothing before it;
 * - "open" for an H.264 recovery point whose picture is whole at once (an SEI with a
 *   recovery_frame_cnt of 0, as x264 marks an open GOP's I-frame) or an HEVC CRA or BLA picture: the
 *   frames decoded after it and shown before it refer to the GOP before it, which the decoder never
 *   had, and are left out;
 * - `{ recoveryFrames }` for an H.264 recovery point with a count above 0, as intra refresh marks each
 *   of its cycles: the picture is rebuilt a strip at a time, nothing is handed over until it is whole,
 *   and ffmpegDecodeStart says which frame that is;
 * - null for any other frame, which nothing is handed over from.
 *
 * Measured with ffmpeg 6.1.1 and the in-browser 5.1.4 on copies trimmed and remuxed without their edit
 * lists: an x265 CRA lost its 4 leading frames and an x264 recovery point its 3, an IDR_W_RADL kept
 * its own, and a stream starting part-way into a GOP handed over nothing before its first IDR. With
 * 6.1.1 alone: a copy starting on an intra-refresh recovery point lost the frames its count covers,
 * and the SEI's exact_match_flag, which says whether the picture then comes out exact, changed nothing.
 */
export function decodeStartOf(layout: NalLayout, frame: Uint8Array): FrameStart {
  let recovery: number | null = null;
  for (const unit of nalUnits(layout, frame)) {
    if (layout.codec === "hevc") {
      const verdict = hevcUnitStart(unit);
      if (verdict !== undefined) return verdict;
      continue;
    }
    const type = unit[0] & 0x1f;
    if (type === 6) recovery ??= recoveryFrameCount(unit);
    if (!isAvcSlice(type)) continue;
    // The first slice decides: an IDR is one whatever the SEI ahead of it says.
    if (type === 5) return "clean";
    if (recovery == null) return null;
    return recovery === 0 ? "open" : { recoveryFrames: recovery };
  }
  return null;
}

/** Whether an H.264 frame is a reference picture, one that frames after it can be decoded from: its
 * first slice's nal_ref_idc is not 0. A frame with no slice is not. */
export function isReferenceFrame(layout: NalLayout, frame: Uint8Array): boolean {
  for (const unit of nalUnits(layout, frame)) {
    if (isAvcSlice(unit[0] & 0x1f)) return (unit[0] & 0x60) !== 0;
  }
  return false;
}

/** The NAL units a frame packs, each behind its length (see NalLayout), without those of no bytes. One
 * whose length runs past the frame is what is there. */
function* nalUnits({ lengthSize }: NalLayout, frame: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at + lengthSize < frame.length;) {
    let length = 0;
    for (let i = 0; i < lengthSize; i++) length = length * 256 + frame[at + i];
    const start = at + lengthSize;
    at = start + length;
    if (length > 0) yield frame.subarray(start, Math.min(at, frame.length));
  }
}

/** Whether an H.264 NAL unit type is a slice of a picture: 5 an IDR's, 1 any other's, and 2 to 4 its
 * data partitions. */
function isAvcSlice(type: number): boolean {
  return type >= 1 && type <= 5;
}

/** What an HEVC NAL unit says of its frame as a start, or undefined for a unit that says nothing, which
 * leaves it to the next: IRAP pictures (16 to 23) are starts, IDRs (19 and 20) clean ones; the VCL
 * types below them are not. */
function hevcUnitStart(unit: Uint8Array): "clean" | "open" | null | undefined {
  const type = (unit[0] >> 1) & 0x3f;
  if (type < 16) return null;
  if (type === 19 || type === 20) return "clean";
  if (type <= 23) return "open";
  return undefined;
}

/**
 * The recovery_frame_cnt of the recovery point an SEI NAL unit carries, or null for a unit carrying
 * none: how many reference pictures on the picture is whole, 0 where it is whole at once. Its messages'
 * types and sizes run on in bytes of 255, and count the message's bytes with the NAL unit's escapes
 * taken out. exact_match_flag, the bit after the count, is not asked for: ffmpeg's decoder ignores it.
 */
function recoveryFrameCount(unit: Uint8Array): number | null {
  const bytes = unescaped(unit);
  let pos = 1;
  do {
    const type = runOn(bytes, pos);
    const size = runOn(bytes, type.next);
    if (type.value === 6) {
      const count = expGolombAt(bytes, size.next);
      if (count != null) return count;
    }
    pos = size.next + size.value;
  } while (pos < bytes.length - 1);
  return null;
}

/** A number SEI syntax writes as bytes of 255 and a last one below it, from `pos`, and where it ends.
 * One cut short by the end of the unit is what it came to by then. */
function runOn(bytes: Uint8Array, pos: number): { value: number; next: number } {
  let value = 0;
  while (pos < bytes.length) {
    const byte = bytes[pos++];
    value += byte;
    if (byte < 255) break;
  }
  return { value, next: pos };
}

/** The unit with each emulation prevention byte (the 03 of 00 00 03) taken out. */
function unescaped(unit: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (const byte of unit) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/** The unsigned Exp-Golomb number at byte `pos`, read past the end of `bytes` as zeros, or null where
 * its leading zeros run past what a 32-bit one has. */
function expGolombAt(bytes: Uint8Array, pos: number): number | null {
  let at = pos * 8;
  const bit = (): number => {
    const byte = bytes[at >> 3] ?? 0;
    return (byte >> (7 - (at++ & 7))) & 1;
  };
  let zeros = 0;
  while (bit() === 0) if (++zeros > 31) return null;
  let value = 0;
  for (let i = 0; i < zeros; i++) value = value * 2 + bit();
  return 2 ** zeros - 1 + value;
}
