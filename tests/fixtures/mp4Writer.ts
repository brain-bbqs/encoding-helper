// A tiny MP4 written byte by byte, for tests that have to hand a real file to mp4box.js and
// mediabunny and cannot run ffmpeg to make one (the unit job has none).
//
// One H.264 video track and nothing else: 27 frames at 30 fps with x264's B-frames, in three groups
// of nine each starting on a keyframe, a sample table in the moov and the samples in an mdat after
// it, under whatever edit list a test asks for. The samples are not pictures. Neither library decodes
// anything to read a sample table, so each one is a length-prefixed slice NAL header (IDR for a
// keyframe) and padding; only the decoder configuration has to be a real one, since mediabunny reads
// the SPS in it when it opens the track.

/** One edit list entry: `segmentDuration` in the movie's ticks (MOVIE_TIMESCALE a second, unless the
 * file is written with others, see Mp4Options.movieTimescale),
 * `mediaTime` in the track's (TIMESCALE; -1 for an empty edit), at `rate` (16.16 fixed point, as the
 * box stores it; 1 when left out). */
export interface Mp4Edit {
  segmentDuration: number;
  mediaTime: number;
  rate?: number;
}

/** The movie's ticks per second, which an edit's length is counted in. */
export const MOVIE_TIMESCALE = 1000;

/** The track's ticks per second, which every sample time and an edit's media time are counted in. */
export const TIMESCALE = 15360;

/** One frame's length in the track's ticks: 30 frames a second. */
export const FRAME_TICKS = TIMESCALE / 30;

/** How far every composition time runs after the frame's place in presentation order: two frames,
 * so that no B-frame is shown before it is decoded, which is the delay x264's edit list takes off. */
export const COMPOSITION_DELAY_TICKS = 2 * FRAME_TICKS;

/** Where the first frame shown sits in the media, in the track's ticks: x264's two-frame delay, the
 * media time x264's edit list starts the video at. */
export const FIRST_FRAME_TICKS = COMPOSITION_DELAY_TICKS;

/** One edit list entry (see Mp4Edit): `segmentDuration` in the movie's ticks, `mediaTime` in the
 * track's, at `rate` (16.16 fixed point). */
export function mp4Edit(segmentDuration: number, mediaTime: number, rate = 0x10000): Mp4Edit {
  return { segmentDuration, mediaTime, rate };
}

/** The frames of a group in the order they are decoded, by their place in presentation order: each
 * P-frame ahead of the two B-frames shown before it, the way x264 writes `-bf 2`. */
const GOP_DECODE_ORDER = [0, 3, 1, 2, 6, 4, 5, 8, 7];

const GOPS = 3;

/**
 * x264's own decoder configuration for a 64 by 64 frame (High profile, level 1.0): one SPS and one
 * PPS, as `ffmpeg -f lavfi -i testsrc2=size=64x64 -c:v libx264 -bf 2` writes them into its `avcC`.
 */
const AVC_CONFIG = Uint8Array.from(
  "0164000affe100186764000aacd94426c044000003000400000300f03c48965801000468ef8fcbfdf8f800"
    .match(/../g)!
    .map((byte) => parseInt(byte, 16)),
);

const WIDTH = 64;
const HEIGHT = 64;
const SAMPLE_BYTES = 16;

type Bytes = Uint8Array<ArrayBuffer>;
type Part = Uint8Array | number[];

function concat(parts: Part[]): Bytes {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

function u16(n: number): number[] {
  return [(n >>> 8) & 0xff, n & 0xff];
}

/** Four bytes, big-endian; a negative number is written as its two's complement, as an `int(32)`. */
function u32(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function fourCc(type: string): number[] {
  return [...type].map((c) => c.charCodeAt(0));
}

const zeros = (n: number): number[] => new Array<number>(n).fill(0);

function box(type: string, ...parts: Part[]): Bytes {
  const body = concat(parts);
  return concat([u32(8 + body.length), fourCc(type), body]);
}

function fullBox(type: string, version: number, flags: number, ...parts: Part[]): Bytes {
  return box(type, [version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff], ...parts);
}

/** The identity matrix the movie and track headers carry. */
const MATRIX = [...u32(0x10000), ...zeros(12), ...u32(0x10000), ...zeros(12), ...u32(0x40000000)];

/** How the file is written beyond its edit list. */
export interface Mp4Options {
  /** Numbers the sync sample table from 0, as some writers do, where the format counts from 1. */
  zeroBasedStss?: boolean;
  /** Leaves the sync sample table out, which the format reads as every frame being a keyframe. */
  noStss?: boolean;
  /** Makes every frame a keyframe (an IDR), as an all-intra stream is. */
  everyFrameKey?: boolean;
  /** Starts the track this many frames (in decode order) into its first group, as a recording that
   * began part-way into one does: those frames are left out, the times of the rest kept as they are
   * shown relative to one another. */
  skipFirst?: number;
  /** The movie's ticks per second, which the edit list's lengths are counted in: MOVIE_TIMESCALE
   * unless given, or 600 as QuickTime counts them. */
  movieTimescale?: number;
}

/** Every frame in decode order: its decode and composition times and whether it is a keyframe. */
function frames(options: Mp4Options = {}): { dts: number; cts: number; sync: boolean }[] {
  const size = GOP_DECODE_ORDER.length;
  const skip = options.skipFirst ?? 0;
  return Array.from({ length: GOPS * size }, (_, i) => {
    const shown = Math.floor(i / size) * size + GOP_DECODE_ORDER[i % size];
    return {
      dts: i * FRAME_TICKS,
      cts: shown * FRAME_TICKS + COMPOSITION_DELAY_TICKS,
      sync: options.everyFrameKey || shown % size === 0,
    };
  })
    .slice(skip)
    .map((f) => ({ ...f, dts: f.dts - skip * FRAME_TICKS, cts: f.cts - skip * FRAME_TICKS }));
}

function sampleBytes(sync: boolean): number[] {
  // A four-byte length, then a slice NAL header: IDR (type 5) for a keyframe, non-IDR (1) otherwise.
  return [...u32(SAMPLE_BYTES - 4), sync ? 0x65 : 0x41, ...zeros(SAMPLE_BYTES - 5)];
}

function moov(edits: Mp4Edit[] | undefined, mdatPayloadAt: number, options: Mp4Options): Bytes {
  const all = frames(options);
  const trackTicks = all.length * FRAME_TICKS;
  const movieTimescale = options.movieTimescale ?? MOVIE_TIMESCALE;
  const movieTicks = Math.round((trackTicks / TIMESCALE) * movieTimescale);
  const avc1 = box(
    "avc1",
    zeros(6),
    u16(1), // data_reference_index
    zeros(16),
    u16(WIDTH),
    u16(HEIGHT),
    u32(0x00480000), // 72 dpi across
    u32(0x00480000), // and down
    zeros(4),
    u16(1), // frame_count
    zeros(32), // compressorname
    u16(0x18), // depth
    u16(0xffff), // pre_defined: -1
    box("avcC", AVC_CONFIG),
  );
  const first = options.zeroBasedStss ? 0 : 1;
  const syncNumbers = all.flatMap((f, i) => (f.sync ? [i + first] : []));
  const stbl = box(
    "stbl",
    fullBox("stsd", 0, 0, u32(1), avc1),
    fullBox("stts", 0, 0, u32(1), u32(all.length), u32(FRAME_TICKS)),
    fullBox("ctts", 0, 0, u32(all.length), ...all.map((f) => [...u32(1), ...u32(f.cts - f.dts)])),
    options.noStss ? [] : fullBox("stss", 0, 0, u32(syncNumbers.length), ...syncNumbers.map(u32)),
    fullBox("stsc", 0, 0, u32(1), u32(1), u32(all.length), u32(1)),
    fullBox("stsz", 0, 0, u32(0), u32(all.length), ...all.map(() => u32(SAMPLE_BYTES))),
    fullBox("stco", 0, 0, u32(1), u32(mdatPayloadAt)),
  );
  const mdia = box(
    "mdia",
    // Its times, ticks and length, then the language, "und".
    fullBox("mdhd", 0, 0, u32(0), u32(0), u32(TIMESCALE), u32(trackTicks), u16(0x55c4), u16(0)),
    fullBox("hdlr", 0, 0, u32(0), fourCc("vide"), zeros(12), fourCc("VideoHandler"), [0]),
    box(
      "minf",
      fullBox("vmhd", 0, 1, zeros(8)),
      box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))),
      stbl,
    ),
  );
  const elst = edits
    ? box(
        "edts",
        fullBox(
          "elst",
          0,
          0,
          u32(edits.length),
          ...edits.map((e) => [...u32(e.segmentDuration), ...u32(e.mediaTime), ...u32(e.rate ?? 0x10000)]),
        ),
      )
    : [];
  // Its times, track 1, its length, then layer, group, volume and the matrix, then its size.
  const tkhd = fullBox(
    "tkhd",
    0,
    3,
    u32(0),
    u32(0),
    u32(1),
    zeros(4),
    u32(movieTicks),
    zeros(16),
    MATRIX,
    u32(WIDTH << 16),
    u32(HEIGHT << 16),
  );
  // Its times, the movie's ticks and length, rate 1, volume 1, the matrix, and the next track's id.
  const mvhd = fullBox(
    "mvhd",
    0,
    0,
    u32(0),
    u32(0),
    u32(movieTimescale),
    u32(movieTicks),
    u32(0x10000),
    u16(0x100),
    zeros(10),
    MATRIX,
    zeros(24),
    u32(2),
  );
  return box("moov", mvhd, box("trak", tkhd, elst, mdia));
}

/** The file, faststart (the moov ahead of the mdat), with the edit list `edits` on its one track, or
 * none when left out, written as `options` say. */
export function writeVideoMp4(edits?: Mp4Edit[], options: Mp4Options = {}): Bytes {
  const ftyp = box("ftyp", fourCc("isom"), u32(0x200), fourCc("isom"), fourCc("iso2"), fourCc("avc1"), fourCc("mp41"));
  // The moov's size does not depend on where the samples are, so it is written once to measure it
  // and again with their offset.
  const at = ftyp.length + moov(edits, 0, options).length + 8;
  return concat([
    ftyp,
    moov(edits, at, options),
    box(
      "mdat",
      frames(options).flatMap((f) => sampleBytes(f.sync)),
    ),
  ]);
}
