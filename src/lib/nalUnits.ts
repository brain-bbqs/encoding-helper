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
 * How ffmpeg's decoder starts on this frame, if it can:
 *
 * - "clean" for an IDR picture: every frame decoded from it on is handed over, including those
 *   decoded after it and shown before it (HEVC's RADL pictures), which refer to nothing before it;
 * - "open" for an H.264 recovery point (an SEI saying the picture after it is whole at once, as x264
 *   marks an open GOP's I-frame) or an HEVC CRA or BLA picture: the frames decoded after it and shown
 *   before it refer to the GOP before it, which the decoder never had, and are left out;
 * - null for any other frame, which nothing is handed over from.
 *
 * Measured with ffmpeg 6.1.1 and the in-browser 5.1.4 on copies trimmed and remuxed without their edit
 * lists: an x265 CRA lost its 4 leading frames and an x264 recovery point its 3, an IDR_W_RADL kept
 * its own, and a stream starting part-way into a GOP handed over nothing before its first IDR. The
 * recovery point is mediabunny's own rule for a key packet (outside Chromium, which takes IDRs alone),
 * which matched ffmpeg's decoder on every file measured.
 */
export function decodeStartOf(layout: NalLayout, frame: Uint8Array): "clean" | "open" | null {
  const { codec, lengthSize } = layout;
  for (let at = 0; at + lengthSize < frame.length;) {
    let length = 0;
    for (let i = 0; i < lengthSize; i++) length = length * 256 + frame[at + i];
    const start = at + lengthSize;
    at = start + length;
    if (length === 0) continue;
    const unit = frame.subarray(start, Math.min(at, frame.length));
    const verdict = codec === "avc" ? avcUnitStart(unit) : hevcUnitStart(unit);
    if (verdict !== undefined) return verdict;
  }
  return null;
}

/** What an H.264 NAL unit says of its frame as a start (see decodeStartOf), or undefined for a unit
 * that says nothing, which leaves it to the next. The first slice decides: the picture's own type. */
function avcUnitStart(unit: Uint8Array): "clean" | "open" | null | undefined {
  const type = unit[0] & 0x1f;
  // A slice of a non-IDR picture, or one of its data partitions.
  if (type >= 1 && type <= 4) return null;
  if (type === 5) return "clean";
  if (type === 6 && holdsRecoveryPoint(unit)) return "open";
  return undefined;
}

/** What an HEVC NAL unit says (see avcUnitStart): IRAP pictures (16 to 23) are starts, IDRs (19 and
 * 20) clean ones; the VCL types below them are not. */
function hevcUnitStart(unit: Uint8Array): "clean" | "open" | null | undefined {
  const type = (unit[0] >> 1) & 0x3f;
  if (type < 16) return null;
  if (type === 19 || type === 20) return "clean";
  if (type <= 23) return "open";
  return undefined;
}

/**
 * Whether an SEI NAL unit carries a recovery point that recovers at once and exactly
 * (recovery_frame_cnt 0, exact_match_flag 1). Its messages' types and sizes run on in bytes of 255,
 * and count the message's bytes with the NAL unit's escapes taken out.
 */
function holdsRecoveryPoint(unit: Uint8Array): boolean {
  const bytes = unescaped(unit);
  let pos = 1;
  do {
    const type = runOn(bytes, pos);
    const size = runOn(bytes, type.next);
    if (type.value === 6) {
      const bits = bitReader(bytes, size.next);
      if (bits.expGolomb() === 0 && bits.bit() === 1) return true;
    }
    pos = size.next + size.value;
  } while (pos < bytes.length - 1);
  return false;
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

/** Reads `bytes` bit by bit from byte `pos`, past their end as zeros. */
function bitReader(bytes: Uint8Array, pos: number): { bit: () => number; expGolomb: () => number } {
  let at = pos * 8;
  const bit = (): number => {
    const byte = bytes[at >> 3] ?? 0;
    return (byte >> (7 - (at++ & 7))) & 1;
  };
  return {
    bit,
    // An unsigned Exp-Golomb number; -1 where its leading zeros run past what a 32-bit one has.
    expGolomb: () => {
      let zeros = 0;
      while (bit() === 0) if (++zeros > 31) return -1;
      let value = 0;
      for (let i = 0; i < zeros; i++) value = value * 2 + bit();
      return 2 ** zeros - 1 + value;
    },
  };
}
