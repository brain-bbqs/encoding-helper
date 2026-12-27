// A tiny MP4 written byte by byte, for tests that have to hand a real file to mp4box.js and
// mediabunny and cannot run ffmpeg to make one (the unit job has none).
//
// One H.264 video track unless a test asks for others: 27 frames at 30 fps with x264's B-frames, in
// three groups of nine each starting on a keyframe, a sample table in the moov and the samples in an
// mdat after it, under whatever edit list a test asks for. The samples are not pictures. Neither
// library decodes anything to read a sample table, so each one is a length-prefixed slice NAL header
// (IDR for a keyframe) and padding; only the decoder configuration has to be a real one, since
// mediabunny reads the SPS in it when it opens the track.
//
// A test can write other tracks beside it, or in its place (see Mp4Track): the same frames under
// another sample entry (ffmpeg's QuickTime Motion JPEG, `jpeg`, say), which the two libraries read
// the table of without knowing the codec, and a track of PCM audio as a MOV stores it.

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

/** `parts` end to end. */
export function concat(parts: Part[]): Bytes {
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

/** `n` bytes of 0. */
export const zeros = (n: number): number[] => new Array<number>(n).fill(0);

/** A box of `type` around `parts`. */
export function box(type: string, ...parts: Part[]): Bytes {
  const body = concat(parts);
  return concat([u32(8 + body.length), fourCc(type), body]);
}

/** A box of `type` that starts with a version and flags. */
export function fullBox(type: string, version: number, flags: number, ...parts: Part[]): Bytes {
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
  /** Writes the edit list's lengths and media times in 64 bits (its version 1), as ffmpeg does for an
   * edit too long for 32. */
  longEdits?: boolean;
  /** The sync sample table's entries as written, counting from 1, in place of the keyframes' own. */
  syncSamples?: number[];
  /** Writes a partial sync sample table (`stps`) with these entries, counting from 1, as ffmpeg does
   * for an open-GOP MPEG-2 stream in a MOV: the I-frames whose GOP's first B-frames are decoded from
   * the GOP before, which its sync sample table leaves out. */
  partialSync?: number[];
  /** Writes a video track's frames in the format's other tables for their sizes (`stz2`) and their
   * place (`co64`), beside those a file may add: their dependencies, priorities and groups. */
  otherTables?: boolean;
  /** The file's tracks, in the moov's order and numbered from 1: the H.264 video track alone unless
   * given. Every video track holds the same frames, under the edit list and the options above. */
  tracks?: Mp4Track[];
  /** Boxes written at the end of the moov, after its tracks. */
  moovBoxes?: Bytes[];
}

/** One track of the file (see Mp4Options.tracks). */
export interface Mp4Track {
  /** The 27 frames, or 0.9 s of mono 16-bit PCM at 8 kHz, one sample per instant of sound. */
  kind: "video" | "audio";
  /** Its sample entry's four-character code: `avc1` for video and `sowt` for audio unless given. An
   * entry other than `avc1` and `mp4v` carries nothing after its picture's or its sound's fields. */
  entry?: string;
  /** The objectTypeIndication an `mp4v` entry's `esds` gives, which is what names its codec: 0x20 for
   * MPEG-4 Part 2 (unless given), 0x6c for Motion JPEG, 0x61 for MPEG-2, and so on. */
  objectType?: number;
  /** A video track's picture size, as its sample entry and its header give it: 64 by 64 unless given.
   * An `avc1` entry's decoder configuration says 64 by 64 whatever this is. */
  width?: number;
  height?: number;
  /** Whether its header marks it to be played, which is how ffmpeg picks among tracks of a kind; true
   * unless given. */
  enabled?: boolean;
  /** The tracks its `chap` reference names, as a QuickTime movie names its chapter tracks. */
  chapters?: number[];
  /** Boxes written at the end of a video track's sample entry, after its decoder configuration. */
  entryBoxes?: Bytes[];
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

/** How an `esds` box is written beyond the codec it names (see esds). */
export interface EsdsOptions {
  /** The ES descriptor's flags, each followed by the field it adds: 0x80 the id of a stream it
   * depends on, 0x40 a URL (three letters long here), 0x20 the id of its OCR stream. None unless given. */
  flags?: number;
  /** How many bytes each descriptor's length is written in, 1 to 4 as the format allows: 1 unless
   * given, the bytes ahead of the last saying only that more follow. */
  lengthBytes?: number;
}

/** An `esds` box naming `objectType` as the stream's objectTypeIndication: an ES descriptor holding a
 * decoder configuration descriptor (a visual stream, no buffer, no rates) and the SL descriptor. */
export function esds(objectType: number, { flags = 0, lengthBytes = 1 }: EsdsOptions = {}): Bytes {
  const length = (n: number): number[] => [...new Array<number>(lengthBytes - 1).fill(0x80), n];
  const fields = [
    ...(flags & 0x80 ? u16(2) : []),
    ...(flags & 0x40 ? [3, ...fourCc("abc")] : []),
    ...(flags & 0x20 ? u16(3) : []),
  ];
  const decoderConfig = [0x04, ...length(13), objectType, 0x11, ...zeros(3), ...zeros(8)];
  const sl = [0x06, ...length(1), 0x02];
  const es = [...u16(1), flags, ...fields, ...decoderConfig, ...sl];
  return fullBox("esds", 0, 0, [0x03, ...length(es.length), ...es]);
}

/** The video sample entry `track` asks for: avc1 with x264's decoder configuration, an mp4v with the
 * esds naming its codec, or any other code with nothing after the picture's fields. */
function visualEntry(track: Mp4Track): Bytes {
  const type = track.entry ?? "avc1";
  const config = type === "avc1" ? [box("avcC", AVC_CONFIG)] : type === "mp4v" ? [esds(track.objectType ?? 0x20)] : [];
  return box(
    type,
    zeros(6),
    u16(1), // data_reference_index
    zeros(16),
    u16(track.width ?? WIDTH),
    u16(track.height ?? HEIGHT),
    u32(0x00480000), // 72 dpi across
    u32(0x00480000), // and down
    zeros(4),
    u16(1), // frame_count
    zeros(32), // compressorname
    u16(0x18), // depth
    u16(0xffff), // pre_defined: -1
    ...config,
    ...(track.entryBoxes ?? []),
  );
}

/** The audio sample entry `track` asks for, `sowt` (16-bit little-endian PCM in a MOV) unless given:
 * the version 0 fields, mono 16-bit at AUDIO_RATE. */
function soundEntry(track: Mp4Track): Bytes {
  return box(track.entry ?? "sowt", zeros(6), u16(1), zeros(8), u16(1), u16(16), zeros(4), u32(AUDIO_RATE << 16));
}

/** One sample of the audio, a single instant of mono 16-bit PCM, as a MOV's PCM track stores it. */
const AUDIO_SAMPLE_BYTES = 2;

/** The audio's sample rate, which its track's ticks are counted in too. */
const AUDIO_RATE = 8000;

/** As long as the video: 27 frames at 30 fps is 0.9 s. */
const AUDIO_SAMPLES = (AUDIO_RATE * 27) / 30;

/** The bytes a track's samples take in the mdat. */
function payloadBytes(track: Mp4Track, options: Mp4Options): number {
  return track.kind === "audio" ? AUDIO_SAMPLES * AUDIO_SAMPLE_BYTES : frames(options).length * SAMPLE_BYTES;
}

/** One track's `trak` box: number `id`, its samples at `payloadAt` in one chunk, lasting `movieTicks`. */
function trak(
  track: Mp4Track,
  id: number,
  payloadAt: number,
  movieTicks: number,
  edits: Mp4Edit[] | undefined,
  options: Mp4Options,
): Bytes {
  const audio = track.kind === "audio";
  const stbl = audio ? audioTable(track, payloadAt) : videoTable(track, payloadAt, options);
  const timescale = audio ? AUDIO_RATE : TIMESCALE;
  const mediaTicks = audio ? AUDIO_SAMPLES : frames(options).length * FRAME_TICKS;
  const mdia = box(
    "mdia",
    // Its times, ticks and length, then the language, "und".
    fullBox("mdhd", 0, 0, u32(0), u32(0), u32(timescale), u32(mediaTicks), u16(0x55c4), u16(0)),
    audio
      ? fullBox("hdlr", 0, 0, u32(0), fourCc("soun"), zeros(12), fourCc("SoundHandler"), [0])
      : fullBox("hdlr", 0, 0, u32(0), fourCc("vide"), zeros(12), fourCc("VideoHandler"), [0]),
    box(
      "minf",
      audio ? fullBox("smhd", 0, 0, zeros(4)) : fullBox("vmhd", 0, 1, zeros(8)),
      box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1))),
      stbl,
    ),
  );
  const time = (n: number): number[] => [...(options.longEdits ? u32(n < 0 ? -1 : 0) : []), ...u32(n)];
  const elst =
    edits && !audio
      ? box(
          "edts",
          fullBox(
            "elst",
            options.longEdits ? 1 : 0,
            0,
            u32(edits.length),
            ...edits.map((e) => [...time(e.segmentDuration), ...time(e.mediaTime), ...u32(e.rate ?? 0x10000)]),
          ),
        )
      : [];
  const tref = track.chapters ? box("tref", box("chap", ...track.chapters.map(u32))) : [];
  // Its times, its id, its length, then layer, group, volume (full for audio) and the matrix, then its
  // size. Flags: 1 marks it to be played, 2 puts it in the movie.
  const tkhd = fullBox(
    "tkhd",
    0,
    track.enabled === false ? 2 : 3,
    u32(0),
    u32(0),
    u32(id),
    zeros(4),
    u32(movieTicks),
    zeros(12),
    u16(audio ? 0x100 : 0),
    zeros(2),
    MATRIX,
    u32(audio ? 0 : (track.width ?? WIDTH) << 16),
    u32(audio ? 0 : (track.height ?? HEIGHT) << 16),
  );
  return box("trak", tkhd, tref, elst, mdia);
}

/** A video track's sample table: the 27 frames in one chunk at `payloadAt`. */
function videoTable(track: Mp4Track, payloadAt: number, options: Mp4Options): Bytes {
  const all = frames(options);
  const first = options.zeroBasedStss ? 0 : 1;
  const syncNumbers = options.syncSamples ?? all.flatMap((f, i) => (f.sync ? [i + first] : []));
  return box(
    "stbl",
    fullBox("stsd", 0, 0, u32(1), visualEntry(track)),
    fullBox("stts", 0, 0, u32(1), u32(all.length), u32(FRAME_TICKS)),
    fullBox("ctts", 0, 0, u32(all.length), ...all.map((f) => [...u32(1), ...u32(f.cts - f.dts)])),
    options.noStss ? [] : fullBox("stss", 0, 0, u32(syncNumbers.length), ...syncNumbers.map(u32)),
    options.partialSync ? fullBox("stps", 0, 0, u32(options.partialSync.length), ...options.partialSync.map(u32)) : [],
    fullBox("stsc", 0, 0, u32(1), u32(1), u32(all.length), u32(1)),
    ...(options.otherTables
      ? [
          fullBox("stz2", 0, 0, u32(16), u32(all.length), ...all.map(() => u16(SAMPLE_BYTES))),
          fullBox("co64", 0, 0, u32(1), u32(0), u32(payloadAt)),
          fullBox("sdtp", 0, 0, zeros(all.length)),
          fullBox("stdp", 0, 0, zeros(2 * all.length)),
          fullBox("sbgp", 0, 0, fourCc("roll"), u32(1), u32(all.length), u32(1)),
          // A group every frame is in by default, so with no sbgp of its own.
          fullBox("sgpd", 2, 0, fourCc("rap "), u32(1), u32(1), [0]),
        ]
      : [
          fullBox("stsz", 0, 0, u32(0), u32(all.length), ...all.map(() => u32(SAMPLE_BYTES))),
          fullBox("stco", 0, 0, u32(1), u32(payloadAt)),
        ]),
  );
}

/** An audio track's sample table: one sample per instant of sound, every one in one chunk at
 * `payloadAt`, as ffmpeg writes PCM into a MOV. */
function audioTable(track: Mp4Track, payloadAt: number): Bytes {
  return box(
    "stbl",
    fullBox("stsd", 0, 0, u32(1), soundEntry(track)),
    fullBox("stts", 0, 0, u32(1), u32(AUDIO_SAMPLES), u32(1)),
    fullBox("stsc", 0, 0, u32(1), u32(1), u32(AUDIO_SAMPLES), u32(1)),
    fullBox("stsz", 0, 0, u32(AUDIO_SAMPLE_BYTES), u32(AUDIO_SAMPLES)),
    fullBox("stco", 0, 0, u32(1), u32(payloadAt)),
  );
}

/** The tracks a file is written with when it names none: the H.264 video track alone. */
const VIDEO_ONLY: Mp4Track[] = [{ kind: "video" }];

function moov(edits: Mp4Edit[] | undefined, mdatPayloadAt: number, options: Mp4Options): Bytes {
  const tracks = options.tracks ?? VIDEO_ONLY;
  const trackTicks = frames(options).length * FRAME_TICKS;
  const movieTimescale = options.movieTimescale ?? MOVIE_TIMESCALE;
  const movieTicks = Math.round((trackTicks / TIMESCALE) * movieTimescale);
  let at = mdatPayloadAt;
  const traks = tracks.map((track, i) => {
    const written = trak(track, i + 1, at, movieTicks, edits, options);
    at += payloadBytes(track, options);
    return written;
  });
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
    u32(tracks.length + 1),
  );
  return box("moov", mvhd, ...traks, ...(options.moovBoxes ?? []));
}

/** One track's samples, as the mdat holds them. */
function payload(track: Mp4Track, options: Mp4Options): number[] {
  if (track.kind === "audio") return zeros(AUDIO_SAMPLES * AUDIO_SAMPLE_BYTES);
  return frames(options).flatMap((f) => sampleBytes(f.sync));
}

/** The file, faststart (the moov ahead of the mdat), with the edit list `edits` on its video tracks,
 * or none when left out, written as `options` say. */
export function writeVideoMp4(edits?: Mp4Edit[], options: Mp4Options = {}): Bytes {
  const ftyp = box("ftyp", fourCc("isom"), u32(0x200), fourCc("isom"), fourCc("iso2"), fourCc("avc1"), fourCc("mp41"));
  // The moov's size does not depend on where the samples are, so it is written once to measure it
  // and again with their offset.
  const at = ftyp.length + moov(edits, 0, options).length + 8;
  const tracks = options.tracks ?? VIDEO_ONLY;
  return concat([ftyp, moov(edits, at, options), box("mdat", ...tracks.map((t) => payload(t, options)))]);
}
