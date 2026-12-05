// What the load reads off the video's own packets, through mediabunny, beyond what the container's
// tables say: whether this browser can start decoding anywhere, whether a table that calls every frame
// a keyframe is telling the truth, and, for a file trimmed rather than cut, which frame ffmpeg's
// decoder starts on. Each is a few packets on an ordinary file.

import type { EncodedPacket, InputVideoTrack } from "mediabunny";
import { decodeStartOf, type NalLayout } from "./nalUnits";
import type { DecodeStart, SampleInfo } from "./types";

type Mediabunny = typeof import("mediabunny");

/** The packet reads the checks below make, over one video track. */
export interface PacketReader {
  /** The first packet in decode order. */
  first(): Promise<EncodedPacket | null>;
  /** The packet after `packet` in decode order. */
  next(packet: EncodedPacket): Promise<EncodedPacket | null>;
  /** The packet shown at `seconds`. */
  at(seconds: number): Promise<EncodedPacket | null>;
  /** What the packet's own bytes say it is, which may not be what the container marks it. */
  typeOf(packet: EncodedPacket): Promise<"key" | "delta" | null>;
  /** The first packet marked a keyframe that this browser can start decoding from: the one every
   * frame read falls back to, and so none means every read comes back empty. */
  firstStartable(): Promise<EncodedPacket | null>;
}

/** The reads over mediabunny's `track`. */
export function packetReader(mb: Mediabunny, track: InputVideoTrack): PacketReader {
  const sink = new mb.EncodedPacketSink(track);
  return {
    first: () => sink.getFirstPacket(),
    next: (packet) => sink.getNextPacket(packet),
    at: (seconds) => sink.getPacket(seconds),
    typeOf: (packet) => track.determinePacketType(packet),
    firstStartable: () => sink.getFirstKeyPacket({ verifyKeyPackets: true }),
  };
}

/** Why the original cannot be shown when no frame is one this browser can start decoding from, as a
 * clause the panes finish their own sentences with (see AppState.originalUndecodable). Not that the
 * file marks no keyframe: a copy of an open GOP cut past its IDR marks every I-frame, none of which
 * Chromium starts from. */
export const BROWSER_CANNOT_START = "none of this video's frames is one this browser can start decoding from";

/**
 * Whether this browser can start decoding the video nowhere: mediabunny checks each packet marked a
 * keyframe against its bytes, and finds none it takes. Every frame the A/B window or the sample
 * preview asks for then comes back empty, with nothing thrown. Found on a fragmented file with no frame
 * marked a keyframe, and on a 0-based table read as it is.
 *
 * Bounded by the packets that fail before the first that passes, one on an ordinary file: the whole
 * file is walked only when none passes, which every draw would walk anyway. A check that fails counts
 * as a start found, so the panes try as they would with no check at all.
 */
export async function browserCannotStart(reader: PacketReader): Promise<boolean> {
  try {
    return (await reader.firstStartable()) == null;
  } catch {
    return false;
  }
}

/** How many packets from the first the table's keyframes are checked over. */
const KEY_CHECK_PACKETS = 8;

/**
 * Whether a table that calls every frame a keyframe is wrong about it: some of the first eight packets
 * in decode order, or of the packets shown a third and two thirds of the way in where those are all
 * keyframes, are not keyframes by their own bytes. A file with no sync sample table reads as every
 * frame a keyframe (the format's default), as does a fragmented file that flags every sample sync, or
 * one whose table lists every sample, whatever its GOPs are; a copy cut at any frame then lands on one
 * that cannot be decoded on its own. An all-intra file is told apart by its frames.
 *
 * The bytes are read by mediabunny's own test, which in Chromium does not take a recovery point for a
 * keyframe: an open GOP's I-frames then read as delta and its table is emptied, which is the safe way
 * to be wrong. A packet it cannot type (an AV1 frame that shows an earlier one) is no evidence either
 * way. A check that fails keeps the table.
 */
export async function keyframesMislabelled(
  reader: PacketReader,
  samples: SampleInfo[],
  readableSeconds: number,
): Promise<boolean> {
  if (samples.length < 2 || !samples.every((s) => s.is_sync)) return false;
  const isDelta = async (packet: EncodedPacket | null): Promise<boolean> =>
    packet != null && (await reader.typeOf(packet)) === "delta";
  try {
    let packet = await reader.first();
    for (let i = 0; packet && i < KEY_CHECK_PACKETS; i++) {
      if (await isDelta(packet)) return true;
      packet = await reader.next(packet);
    }
    // Every packet there is, read already.
    if (!packet) return false;
    for (const fraction of [1 / 3, 2 / 3]) {
      if (await isDelta(await reader.at(readableSeconds * fraction))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** How far into the file the start of ffmpeg's decoding is looked for: twenty seconds at 30 fps,
 * past x264's default GOP of 250 frames, which a recording begun part-way into one is short of. */
export const START_SCAN_PACKETS = 600;

/** Where decoding starts on a file that starts as an encoder writes one, and where it is taken to
 * start when that cannot be found. */
const FROM_FIRST: DecodeStart = { index: 0, open: false };

/**
 * Which frame ffmpeg's decoder starts handing frames over on (see decodeStartOf), by its place in
 * decode order: the first packet whose bytes it can start on, and whether that start leaves out the
 * frames shown before it. The first packet on any file that starts as an encoder writes one; a later
 * one on a recording begun part-way into a GOP, or a copy of an open GOP. The first is taken where the
 * codec is not one whose starts are read here, where none turns up within START_SCAN_PACKETS, or where
 * the packets cannot be read: every frame counts then, as before there was a check.
 */
export async function ffmpegDecodeStart(reader: PacketReader, layout: NalLayout | null): Promise<DecodeStart> {
  if (!layout) return FROM_FIRST;
  try {
    let packet = await reader.first();
    for (let index = 0; packet; index++) {
      const start = decodeStartOf(layout, packet.data);
      if (start) return { index, open: start === "open" };
      if (index + 1 >= START_SCAN_PACKETS) break;
      packet = await reader.next(packet);
    }
  } catch {
    // Taken as starting on the first frame, below.
  }
  return FROM_FIRST;
}

/** What the load learns from the packets on every file (see each check above). */
export interface PacketFindings {
  browserCannotStart: boolean;
  keyframesMislabelled: boolean;
}

/**
 * The two checks every load makes, over the video's frames as the sample table lists them and how far
 * into the file they can be read. Whether this browser starts decoding anywhere is asked only of a
 * video it decodes at all, which has the codec as its reason otherwise. Where ffmpeg's decoder starts
 * is not among them: only a file trimmed rather than cut needs it (see the load's readVideo).
 */
export async function readPacketFindings(
  reader: PacketReader,
  video: { samples: SampleInfo[]; readableSeconds: number; browserDecodes: boolean },
): Promise<PacketFindings> {
  return {
    browserCannotStart: video.browserDecodes && (await browserCannotStart(reader)),
    keyframesMislabelled: await keyframesMislabelled(reader, video.samples, video.readableSeconds),
  };
}
