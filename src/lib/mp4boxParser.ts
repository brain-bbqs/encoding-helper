// mp4box.js feeding: drip-feed the whole file so mp4box can build both the box tree (for the atom
// map) and the sample table. mp4box honors the offset it requests via appendBuffer's return value,
// so it can jump past large mdat payloads it doesn't need to buffer rather than forcing us to read
// them byte-for-byte.

import type { ChunkedSource } from "./chunkedSource";
import {
  createMp4BoxFile,
  type ISOFile,
  type MP4BoxBox,
  type MP4BoxEditListEntry,
  type MP4BoxInfo,
  type MP4BoxSample,
  type MP4BoxTrak,
  PICTURE_ENTRIES,
} from "./mp4box";
import type { NalLayout } from "./nalUnits";
import type { AppState, BoxNode, DecodeStart, DeclaredBitrate, SampleAnalysis, SampleInfo } from "./types";

interface Mp4BoxParseResult {
  mp4boxFile: ISOFile;
  info: MP4BoxInfo;
}

export async function parseWithMp4Box(
  source: ChunkedSource,
  onProgress?: (fraction: number) => void,
): Promise<Mp4BoxParseResult> {
  const mp4boxFile = createMp4BoxFile();
  // No sample list for an audio track: nothing reads one (the audio a copy keeps is found by its
  // header, see defaultAudioTrackId), and mp4box makes an object of every sample in a track's table,
  // which for a MOV's PCM is one per instant of sound. The MJPEG demo's minute of 44.1 kHz stereo came
  // to 2.8 million of them, 584 MB of memory and 1.6 s in node, and a ten-minute H.264 recording with
  // PCM took 10.6 s to load in Chromium, where it takes half a second without.
  const buildLists = mp4boxFile.buildTrakSampleLists.bind(mp4boxFile);
  mp4boxFile.buildTrakSampleLists = (trak) => {
    if (trak.mdia?.hdlr?.handler !== "soun") {
      buildLists(trak);
      return;
    }
    trak.samples = [];
    trak.samples_duration = 0;
    trak.samples_size = 0;
  };

  const CHUNK = 2 * 1024 * 1024;
  let offset = 0;
  let iterations = 0;
  const MAX_ITERATIONS = 200000;
  while (offset < source.size && iterations < MAX_ITERATIONS) {
    const buf = await source.readChunk(offset, CHUNK);
    if (buf.byteLength === 0) break;
    const tagged = buf as ArrayBuffer & { fileStart: number };
    tagged.fileStart = offset;
    const next = mp4boxFile.appendBuffer(tagged);
    const fed = offset + buf.byteLength;
    // Inside an mdat after the moov, mp4box goes on asking for an offset it was fed already.
    offset = next === undefined || next <= offset ? fed : next;
    iterations++;
    if (await extendOpenMdat(source, mp4boxFile, fed)) offset = source.size;
    if (onProgress) onProgress(Math.min(1, offset / source.size));
    await new Promise((r) => setTimeout(r, 0));
  }
  mp4boxFile.flush();
  if (!mp4boxFile.moov) throw new Error("mp4box could not parse this file (moov box not found or incomplete)");
  return { mp4boxFile, info: { videoTracks: listedVideoTracks(mp4boxFile) } };
}

/**
 * Extends the last box read off the file's first `fed` bytes to the end of the file, where it is an
 * mdat that states no size, as the format has it, and says whether it did. mp4box ends such an mdat
 * with the bytes it was fed and would read the rest of the file as boxes. Only its header tells it
 * from an mdat that does end there, so that is read again.
 */
async function extendOpenMdat(source: ChunkedSource, mp4boxFile: ISOFile, fed: number): Promise<boolean> {
  const last = mp4boxFile.boxes.at(-1);
  if (last?.type !== "mdat" || last.start == null || last.size == null) return false;
  if (fed >= source.size || last.start + last.size !== fed) return false;
  if (new DataView(await source.readChunk(last.start, 4)).getUint32(0) !== 0) return false;
  last.size = source.size - last.start;
  return true;
}

/** The tracks MP4BoxInfo lists. mp4box's own summary of the file has them too, but works out much that
 * nothing here reads, and throws on some files whose tracks read fine: one with no `ftyp`, say. */
function listedVideoTracks(mp4boxFile: ISOFile): MP4BoxInfo["videoTracks"] {
  return (mp4boxFile.moov?.traks ?? []).flatMap((trak) => {
    // Not one whose header says it holds something else, as an animated AVIF's do (`pict`, `auxv`):
    // mediabunny does not read them.
    if ((trak.mdia?.hdlr?.handler ?? "vide") !== "vide") return [];
    const id = trak.tkhd?.track_id;
    const timescale = trak.mdia?.mdhd?.timescale;
    const entry = trak.mdia?.minf?.stbl?.stsd?.entries?.[0]?.type;
    return id != null && timescale != null && PICTURE_ENTRIES.has(entry ?? "") ? [{ id, timescale }] : [];
  });
}

// Flatten mp4box's box tree into a simple, serializable structure for rendering.
export function extractBoxTree(mp4boxFile: ISOFile): BoxNode[] {
  const walk = (box: MP4BoxBox): BoxNode => ({
    type: box.type || "????",
    start: box.start || 0,
    size: box.size || 0,
    children: (box.boxes ?? box.references ?? []).map(walk),
  });
  return mp4boxFile.boxes.map(walk);
}

function findTopLevelBox(tree: BoxNode[], type: string): BoxNode | null {
  return tree.find((b) => b.type === type) || null;
}

export function detectFaststart(tree: BoxNode[]): boolean | null {
  const moov = findTopLevelBox(tree, "moov");
  const mdat = findTopLevelBox(tree, "mdat");
  if (!moov || !mdat) return null;
  return moov.start < mdat.start;
}

/**
 * The rates a video track's sample entry declares in its `btrt` box, or null when it has none. The
 * first entry that carries one wins, a file with several being one that switched codec configuration
 * partway through. An audio track's and an `mp4v` entry's are not read, as mp4box parses neither here
 * (see PICTURE_ENTRIES).
 */
export function extractDeclaredBitrate(mp4boxFile: ISOFile, trackId: number): DeclaredBitrate | null {
  const trak = mp4boxFile.moov?.traks?.find((t) => t.tkhd?.track_id === trackId);
  const entries = trak?.mdia?.minf?.stbl?.stsd?.entries ?? [];
  for (const entry of entries) {
    const btrt = entry.btrt;
    if (btrt && typeof btrt.avgBitrate === "number" && typeof btrt.maxBitrate === "number") {
      return { avgBitrate: btrt.avgBitrate, maxBitrate: btrt.maxBitrate };
    }
  }
  return null;
}

/**
 * Whether the container declares the track constant-bitrate: `btrt` giving one and the same number
 * as both the average and the peak is how a file says the rate never moves off it. Anything else,
 * including no `btrt` at all, leaves the question open, and the sample sizes are then the only
 * evidence of what the rate actually did.
 */
export function declaresConstantBitrate(declared: DeclaredBitrate | null): boolean {
  return declared != null && declared.avgBitrate > 0 && declared.avgBitrate === declared.maxBitrate;
}

/**
 * Where a track's edit list starts it, in the track's ticks, or null when it has none that applies.
 * `offset` is what every composition time is moved back by to become the time the frame is shown
 * at; `delay` is how late the list shows its first frame, the empty edits ahead of it. x264's
 * B-frames are the usual reason a file has one: its first frame sits two frames into the media, and
 * the edit list starts the video there, so the frame mp4box times at two frames is shown at zero.
 *
 * mediabunny's reading of the list, rule for rule (that of 1.66.5, the version package.json pins),
 * because it is what the A/B window decodes the source with, and what the file's duration and every
 * frame drawn are timed by. ffmpeg, which cuts and encodes the stretches, reads a list of one edit the
 * same way. Empty edits ahead of the first real one hold the video back by their length, which is in
 * the movie's ticks and is moved into the track's before it is taken off; only the first real edit
 * counts; and a list whose edit plays at any rate but 1 is ignored, empty edits and all. An entry of
 * no length counts like any other: one with a media time is the edit (ffmpeg's `-movflags
 * frag_keyframe+delay_moov` writes a list of just that), and an empty one holds the video back by
 * nothing. mediabunny passed over such entries before 1.56.0; tests/unit/editListMirror.test.ts
 * reads each kind of list through both this and mediabunny, so a version that changes the rule again
 * fails there rather than moving the A/B pairing.
 */
function editListTicks(
  mp4boxFile: ISOFile,
  trackId: number,
  timescale: number,
): { offset: number; delay: number } | null {
  const moov = mp4boxFile.moov;
  const entries = trakOf(mp4boxFile, trackId)?.edts?.elst?.entries ?? [];
  // Without the movie's ticks the list's lengths cannot be read, so it is read as no list at all.
  const movieTimescale = moov?.mvhd?.timescale;
  if (!movieTimescale) return null;
  let emptyTicks = 0;
  for (const entry of entries) {
    if (entry.media_time === -1) {
      emptyTicks += entry.segment_duration;
      continue;
    }
    if (entry.media_rate_integer !== 1 || entry.media_rate_fraction !== 0) return null;
    const delay = Math.round((emptyTicks / movieTimescale) * timescale);
    return { offset: entry.media_time - delay, delay };
  }
  return null;
}

/**
 * Whether ffmpeg, reading track `trackId`'s edit list as it does by default, shows its frames where
 * mediabunny does (see editListTicks), as far as a copy cut can tell; `samples` are the track's
 * (mp4box's sample table). True for a track with no list. ffmpeg reads the list of a fragmented file
 * whose moov holds none of its frames (an empty time-to-sample table) one way, and plays that of any
 * other file (see fragmentedOffsetTicks and playsAsOneEdit). Without the movie's timescale the
 * lengths cannot be read, and ffmpeg's reading of such a list is not mediabunny's.
 */
function ffmpegReadsEditListAlike(
  mp4boxFile: ISOFile,
  trackId: number,
  timescale: number,
  samples: MP4BoxSample[],
): boolean {
  const trak = trakOf(mp4boxFile, trackId);
  const entries = trak?.edts?.elst?.entries ?? [];
  if (entries.length === 0) return true;
  const movieTimescale = mp4boxFile.moov?.mvhd?.timescale;
  if (!movieTimescale) return false;
  // In the track's ticks, rounded to the nearest as ffmpeg rounds them.
  const ticks = (movieTicks: number): number => Math.round((movieTicks / movieTimescale) * timescale);
  if (!trak?.mdia?.minf?.stbl?.stts?.sample_counts?.length) {
    return fragmentedOffsetTicks(entries, ticks) === (editListTicks(mp4boxFile, trackId, timescale)?.offset ?? 0);
  }
  return playsAsOneEdit(entries, ticks, samples);
}

/**
 * How far ffmpeg moves every frame of a fragmented file whose moov holds none of them back, in the
 * track's ticks: by the first entry's media time, or the second's after an empty first entry, less
 * that empty entry's length. It trims nothing, so this is mediabunny's reading wherever it comes to
 * mediabunny's offset. `ticks` turns the movie's ticks into the track's.
 */
function fragmentedOffsetTicks(entries: MP4BoxEditListEntry[], ticks: (movieTicks: number) => number): number {
  const lead = entries[0].media_time === -1 ? 1 : 0;
  const start = Math.max(0, entries.at(lead)?.media_time ?? 0);
  return start - (lead ? ticks(entries[0].segment_duration) : 0);
}

/**
 * Whether ffmpeg's playing of the list shows `samples` as mediabunny does. ffmpeg holds the video back
 * by the empty entries ahead of the first edit, as mediabunny does, then shows each edit's part of the
 * media, cut to its length, at rate 1 whatever the list says. That is mediabunny's reading only for one
 * edit, the last entry, at rate 1, from a media time of zero or more, and ending after the last frame
 * is shown: a second edit drops or repeats frames, another rate leaves mediabunny ignoring the list,
 * and an edit ending sooner, as one of no length does, stops the video there, ffmpeg dropping every
 * frame shown at its end or later. `ticks` turns the movie's ticks into the track's.
 */
function playsAsOneEdit(
  entries: MP4BoxEditListEntry[],
  ticks: (movieTicks: number) => number,
  samples: MP4BoxSample[],
): boolean {
  const at = entries.findIndex((e) => e.media_time !== -1);
  const edit = entries[at];
  if (at !== entries.length - 1 || edit.media_time < 0) return false;
  if (edit.media_rate_integer !== 1 || edit.media_rate_fraction !== 0) return false;
  const end = edit.media_time + ticks(edit.segment_duration);
  return !samples.some((s) => s.cts >= end);
}

/** The video track the tabs read (see chooseVideoTrack). */
export interface ChosenVideoTrack {
  id: number;
  /** Its own ticks per second, which its samples are timed in. */
  timescale: number;
  /**
   * Whether mp4box parses its sample entry (see PICTURE_ENTRIES), as it does for every codec a browser
   * decodes. Copied stretches of any other but an MP4's own `mp4v` go into a MOV (see cutContainerFor).
   */
  listed: boolean;
  /** Its place among the file's video tracks (handler `vide`) in the moov's order, counting from 1,
   * which is the number mediabunny gives the same track; null where the moov does not show it. */
  number: number | null;
}

/** What ffmpeg adds to a video track's score where the file marks it to be played (see
 * chooseVideoTrack). */
const MARKED_SCORE = 5_000_000;

/**
 * The video track the tabs read: the one ffmpeg picks to copy and encode when it picks by itself, so
 * the frames counted, the keyframes cut at and the picture described are those of what it encodes.
 *
 * A track holds video where `info` lists it, which it does only for the sample entries mp4box parses
 * here, or where its header says it does (handler `vide`) and it has samples. None is listed for
 * ffmpeg's QuickTime Motion JPEG (`jpeg`), ProRes, DNxHR, MPEG-2 (`m2v1`), MPEG-4 Part 2 (`mp4v`),
 * PNG, QuickTime Animation and more, which ffmpeg.wasm decodes all the same. A track another names as
 * its chapters (`chap`, QuickTime's chapter images) is never one: ffmpeg reads it as a picture attached
 * to the file, not as a stream to encode.
 *
 * Of those, the one ffmpeg scores highest, as its command line does in FFmpeg 5.1 and 6.1 alike: its
 * picture's width times its height, and 5,000,000 more where the file marks it to be played (its
 * header's "enabled" flag, which ffmpeg reads as the default), the first in the moov taking a tie.
 * So the larger picture is read of two tracks marked alike, and one millions of pixels larger than
 * the track the file marks is read in its place.
 */
export function chooseVideoTrack(mp4boxFile: ISOFile, info: MP4BoxInfo): ChosenVideoTrack | null {
  const traks = mp4boxFile.moov?.traks ?? [];
  const chapters = new Set(
    traks.flatMap((t) =>
      (t.tref?.references ?? []).flatMap((r) => (r.type === "chap" ? Array.from(r.track_ids ?? []) : [])),
    ),
  );
  const videoTraks = traks.filter((t) => t.mdia?.hdlr?.handler === "vide");
  const listed = info.videoTracks.map(({ id, timescale }) => ({
    id,
    timescale,
    listed: true,
    trak: trakOf(mp4boxFile, id),
  }));
  const others = videoTraks.flatMap((trak) => {
    const id = trak.tkhd?.track_id;
    const timescale = trak.mdia?.mdhd?.timescale;
    if (id == null || !timescale || !trak.samples?.length || listed.some((l) => l.id === id)) return [];
    return [{ id, timescale, listed: false, trak }];
  });
  // In the moov's order, which ffmpeg numbers its streams in.
  const place = (trak: MP4BoxTrak | undefined): number => (trak ? videoTraks.indexOf(trak) : -1);
  const candidates = [...listed, ...others]
    .filter((c) => !chapters.has(c.id))
    .sort((a, b) => place(a.trak) - place(b.trak));
  const score = (trak: MP4BoxTrak | undefined): number =>
    pictureArea(trak) + (((trak?.tkhd?.flags ?? 0) & 1) === 1 ? MARKED_SCORE : 0);
  let chosen = candidates.at(0);
  for (const c of candidates) if (score(c.trak) > score(chosen?.trak)) chosen = c;
  if (!chosen) return null;
  return {
    id: chosen.id,
    timescale: chosen.timescale,
    listed: chosen.listed,
    number: trackNumber(mp4boxFile, chosen.id),
  };
}

/**
 * The picture size ffmpeg weighs a video track by, its width times its height, as its sample entry
 * gives them: mp4box reads them off an entry it parses, and keeps them sixteen bytes into the bytes of
 * one it does not (see MP4BoxSampleEntry.data). None where the entry gives none.
 */
function pictureArea(trak: MP4BoxTrak | undefined): number {
  const entry = trak?.mdia?.minf?.stbl?.stsd?.entries?.[0];
  if (entry?.width != null && entry.height != null) return entry.width * entry.height;
  const data = entry?.data;
  if (!(data instanceof Uint8Array) || data.byteLength < 20) return 0;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return view.getUint16(16) * view.getUint16(18);
}

/**
 * Track `trackId`'s place among the file's tracks of its kind (by its handler: `vide`, `soun`, ...)
 * in the moov's order, counting from 1, which is the number mediabunny gives the same track; null for
 * a track the moov does not hold.
 */
export function trackNumber(mp4boxFile: ISOFile, trackId: number): number | null {
  const traks = mp4boxFile.moov?.traks ?? [];
  const trak = traks.find((t) => t.tkhd?.track_id === trackId);
  if (!trak) return null;
  const kind = traks.filter((t) => t.mdia?.hdlr?.handler === trak.mdia?.hdlr?.handler);
  return kind.indexOf(trak) + 1;
}

/**
 * What track `trackId`'s sample entry calls its codec, the way an RFC 6381 codec string begins: the
 * entry's four-character code ("avc1", "jpeg", "apcn", "sowt"), and for an `mp4v` entry, which an MP4
 * holds MPEG-4 Part 2, MPEG-2, Motion JPEG, PNG and JPEG 2000 under alike, the objectTypeIndication its
 * `esds` names, in hex ("mp4v.20", "mp4v.6c"). Null for a track the file does not hold, or with no
 * entry.
 */
export function sampleEntryCodec(mp4boxFile: ISOFile, trackId: number): string | null {
  const entry = trakOf(mp4boxFile, trackId)?.mdia?.minf?.stbl?.stsd?.entries?.[0];
  if (!entry?.type) return null;
  const objectType = entry.type === "mp4v" && entry.data instanceof Uint8Array ? mp4vObjectType(entry.data) : null;
  return objectType == null ? entry.type : `${entry.type}.${objectType.toString(16).padStart(2, "0")}`;
}

/** How many bytes a visual sample entry's own fields take ahead of its boxes, past the eight every
 * sample entry starts with, which mp4box keeps out of an unparsed entry's data (see
 * MP4BoxSampleEntry.data; ISO/IEC 14496-12 VisualSampleEntry). */
const VISUAL_ENTRY_FIELDS = 70;

/** The objectTypeIndication an `mp4v` entry's `esds` names, read off the entry's bytes after its
 * header (see MP4BoxSampleEntry.data), or null where they hold none that reads. */
function mp4vObjectType(data: Uint8Array): number | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let at = VISUAL_ENTRY_FIELDS; at + 8 <= data.length;) {
    const size = view.getUint32(at);
    if (size < 8 || at + size > data.length) return null;
    const type = String.fromCharCode(...data.subarray(at + 4, at + 8));
    // Past the box's header, and the version and flags of the full box `esds` is.
    if (type === "esds") return esdsObjectType(data.subarray(at + 12, at + size));
    at += size;
  }
  return null;
}

/** An MPEG-4 descriptor's tag, and where its body starts, at `at` in `bytes` (ISO/IEC 14496-1: its
 * length comes first, in up to four bytes of seven bits each), or null where they run out. */
function descriptorAt(bytes: Uint8Array, at: number): { tag: number; body: number } | null {
  const tag = bytes.at(at);
  if (tag == null) return null;
  for (let i = 1; i <= 4; i++) {
    const b = bytes.at(at + i);
    if (b == null) return null;
    if (!(b & 0x80)) return { tag, body: at + i + 1 };
  }
  return null;
}

/** The objectTypeIndication an `esds` body names: the first byte of the decoder configuration
 * descriptor that follows the ES descriptor's own fields, which its flags say how many there are of. */
function esdsObjectType(bytes: Uint8Array): number | null {
  const es = descriptorAt(bytes, 0);
  if (es?.tag !== 0x03) return null;
  // The ES_ID, then the flags.
  let at = es.body + 2;
  const flags = bytes.at(at++);
  if (flags == null) return null;
  // The id of the stream it depends on, a URL of the length its first byte gives, and the OCR stream's id.
  if (flags & 0x80) at += 2;
  if (flags & 0x40) {
    const length = bytes.at(at);
    if (length == null) return null;
    at += 1 + length;
  }
  if (flags & 0x20) at += 2;
  const config = descriptorAt(bytes, at);
  return config?.tag === 0x04 ? (bytes.at(config.body) ?? null) : null;
}

/** Track `trackId`'s box, or undefined for a track the moov does not hold (or a moov never read). */
function trakOf(mp4boxFile: ISOFile, trackId: number): MP4BoxTrak | undefined {
  return mp4boxFile.moov?.traks?.find((t) => t.tkhd?.track_id === trackId);
}

/**
 * The keyframes, by their place in decode order, of a track whose sync sample table numbers its
 * samples from 0, or null for any other track. The format counts from 1, and mp4box matches the
 * entries against that in turn, so it never gets past the first and finds no keyframe at all; ffmpeg
 * reads a table whose first entry is 0 as counting from 0 (mov.c's key_off), which finds them where
 * they are, and a copy cut at them lands on them.
 */
function zeroBasedKeyframes(mp4boxFile: ISOFile, trackId: number): Set<number> | null {
  const numbers = trakOf(mp4boxFile, trackId)?.mdia?.minf?.stbl?.stss?.sample_numbers;
  return numbers?.length && numbers[0] === 0 ? new Set(Array.from(numbers)) : null;
}

/**
 * The samples track `trackId`'s partial sync sample table (`stps`) lists, by their place in decode
 * order, or null where it has none. ffmpeg writes one for an open-GOP MPEG-2 stream in a MOV: the
 * I-frames that start its GOPs, which the sync sample table leaves out because the B-frames shown
 * ahead of each are decoded from the GOP before. ffmpeg reads them as keyframes all the same (mov.c),
 * seeking to them and copying from them, so they are keyframes here too: with the sync sample table's
 * alone, such a file had one keyframe where ffmpeg finds one a GOP, and its stretches were cut from
 * wherever ffmpeg's seek landed. mp4box keeps the box unparsed, as its bytes: the version and flags,
 * the count, then the entries, which count from 1. A count past the entries there are reads those.
 */
function partialSyncSamples(mp4boxFile: ISOFile, trackId: number): Set<number> | null {
  const data = trakOf(mp4boxFile, trackId)?.mdia?.minf?.stbl?.stps?.data;
  if (!(data instanceof Uint8Array) || data.byteLength < 8) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const count = Math.min(view.getUint32(4), (data.byteLength - 8) >> 2);
  return new Set(Array.from({ length: count }, (_, i) => view.getUint32(8 + 4 * i) - 1));
}

// Sample table (decode order) + GOP / keyframe / B-frame analysis.
export function extractSampleAnalysis(mp4boxFile: ISOFile, videoTrackId: number, timescale: number): SampleAnalysis {
  const info = mp4boxFile.getTrackSamplesInfo(videoTrackId);
  if (info.length === 0) throw new Error("No samples found in video track");
  const ts = timescale || 1;
  const edit = editListTicks(mp4boxFile, videoTrackId, ts);
  const offset = edit?.offset ?? 0;
  const zeroBased = zeroBasedKeyframes(mp4boxFile, videoTrackId);
  const partial = partialSyncSamples(mp4boxFile, videoTrackId);
  const samples: SampleInfo[] = info.map((s, i) => ({
    size: s.size,
    // Moved in ticks and only then turned into seconds, which is how mediabunny works it out, so a
    // frame's time is the very number the A/B window and a stretch's start ask for it by.
    ctsSec: (s.cts - offset) / ts,
    is_sync: (zeroBased ? zeroBased.has(i) : !!s.is_sync) || !!partial?.has(i),
  }));
  const keyframeDecodeIndices: number[] = [];
  samples.forEach((s, i) => {
    if (s.is_sync) keyframeDecodeIndices.push(i);
  });
  const gopLengths: number[] = [];
  for (let i = 0; i < keyframeDecodeIndices.length; i++) {
    const start = keyframeDecodeIndices[i];
    const end = i + 1 < keyframeDecodeIndices.length ? keyframeDecodeIndices[i + 1] : samples.length;
    gopLengths.push(end - start);
  }
  const hasBFrames = info.some((s) => s.cts !== s.dts);

  // Keyframe times in presentation order, for nearest-keyframe lookups. One an edit list puts before
  // zero is kept: nothing is shown there, but a seek to the frames after it still decodes from it.
  const keyframes = keyframeDecodeIndices.slice().sort((a, b) => samples[a].ctsSec - samples[b].ctsSec);
  const keyframeTimestampsSec = keyframes.map((i) => samples[i].ctsSec);

  // ffmpeg's seek finds a keyframe by its decode time rather than by when it is shown, which on a
  // B-frame file without an edit list is a couple of frames sooner. Under an edit list it counts
  // decode times on from the first frame decoded among those the list shows, which it times at the
  // list's start; without one, they are the file's own, which a fragmented file can start anywhere.
  const delay = edit?.delay ?? 0;
  const firstShown = samples.findIndex((s) => s.ctsSec >= delay / ts);
  const decodeOrigin = edit ? info[Math.max(0, firstShown)].dts - delay : 0;

  // Off the table as it is: an edit list moves a frame's decode time as it moves its composition
  // time. A loop rather than Math.max(...), which runs out of stack on a long recording's table.
  let decodeLagTicks = 0;
  for (const s of info) decodeLagTicks = Math.max(decodeLagTicks, s.dts - s.cts);
  const decodeLagSec = decodeLagTicks / ts;

  // A list ffmpeg reads otherwise is ignored when cutting, which leaves ffmpeg the file's raw decode
  // times, each held back by the decode lag so none comes after its frame is shown (as ffmpeg holds
  // them back), on a clock running ahead of mediabunny's by the edit mediabunny reads.
  const alike = ffmpegReadsEditListAlike(mp4boxFile, videoTrackId, ts, info);
  const keyframeSeekTimesSec = keyframes.map((i) =>
    alike ? (info[i].dts - decodeOrigin) / ts : (info[i].dts - decodeLagTicks - offset) / ts,
  );

  const unreadableFromSec = firstMisplacedFragmentFrame(mp4boxFile, info, samples);

  return {
    samples,
    gopLengths,
    hasBFrames,
    keyframeTimestampsSec,
    keyframeSeekTimesSec,
    decodeLagSec,
    unreadableFromSec,
    // As if the decoder starts on the first frame, which it does on any file that starts as an
    // encoder writes one; for a file it trims, the load reads the frames to see where it does (see
    // lib/videoPackets).
    frameTimesSec: framesDecodedFrom(samples, { index: 0, open: false }),
    rawShiftSec: alike ? null : offset / ts,
  };
}

/**
 * The times of the frames ffmpeg's decoder hands over from `start` on, reading the file with its edit
 * list ignored (see SampleAnalysis.frameTimesSec), in the order they are shown: from a clean start,
 * those decoded from the frame it starts on; from an open one, those shown from it. The two differ by
 * the frames an open GOP's I-frame leads, decoded after it and shown before it, and by a frame decoded
 * before an intra refresh is whole but shown after, which ffmpeg hands over: the picture can come whole
 * on a B-frame, whose next P-frame is decoded first. Empty where two of them share a time, since a
 * frame's place among them can then not be told from its time.
 */
export function framesDecodedFrom(samples: SampleInfo[], start: DecodeStart): number[] {
  const from = samples.at(start.index)?.ctsSec ?? Infinity;
  const handedOver = start.open ? samples.filter((s) => s.ctsSec >= from) : samples.slice(start.index);
  const times = handedOver.map((s) => s.ctsSec).sort((a, b) => a - b);
  return times.some((t, i) => i > 0 && t === times[i - 1]) ? [] : times;
}

/**
 * `analysis` as a file with no keyframe table reads: no keyframes, no times to seek them by, no GOPs,
 * and no frame marked as one. For a table that calls every frame a keyframe in a stream whose frames'
 * own bytes say otherwise (see keyframesMislabelled), where Inspect would report a GOP of one frame, and
 * for one whose keyframes a decoder cannot start on by themselves (see keyframesUnstartable): a copy cut
 * at any of them lands on a frame that cannot be decoded on its own.
 */
export function withoutKeyframes(analysis: SampleAnalysis): SampleAnalysis {
  return {
    ...analysis,
    samples: analysis.samples.map((s) => ({ ...s, is_sync: false })),
    gopLengths: [],
    keyframeTimestampsSec: [],
    keyframeSeekTimesSec: [],
  };
}

/**
 * How track `trackId` packs its frames' NAL units (see decodeStartOf), or null for a codec that has
 * none, or none read: H.264 and HEVC sample entries carry the length of each unit's length field.
 */
export function nalLayout(mp4boxFile: ISOFile, trackId: number): NalLayout | null {
  const entry = trakOf(mp4boxFile, trackId)?.mdia?.minf?.stbl?.stsd?.entries?.[0];
  const avc = entry?.avcC?.lengthSizeMinusOne;
  if (avc != null) return { codec: "avc", lengthSize: avc + 1 };
  const hevc = entry?.hvcC?.lengthSizeMinusOne;
  return hevc != null ? { codec: "hevc", lengthSize: hevc + 1 } : null;
}

/**
 * The audio track ffmpeg copies when it picks one itself, as the cut stretches and the whole-file
 * encode do: the first the file marks to be played (its header's "enabled" flag, which ffmpeg reads
 * as the default), or the first there is. Null for a file with no audio. ffmpeg also weighs a track's
 * channel count, which the sample entry does not reliably state; files ffmpeg writes mark the first
 * track of each kind alone.
 */
export function defaultAudioTrackId(mp4boxFile: ISOFile): number | null {
  const audio = (mp4boxFile.moov?.traks ?? []).filter((t) => t.mdia?.hdlr?.handler === "soun");
  const chosen = audio.find((t) => ((t.tkhd?.flags ?? 0) & 1) === 1) ?? audio.at(0);
  return chosen?.tkhd?.track_id ?? null;
}

/**
 * When the earliest frame is shown that was read from a fragment but whose bytes are not wholly
 * inside one of the file's mdat boxes, or null when there is none.
 *
 * ffmpeg's `-movflags frag_keyframe+global_sidx` writes such files: it puts its sidx boxes ahead of
 * the fragments once they are written, and leaves the absolute offset each moof gives its data where
 * the data was before that, short of it. Past the first fragment every frame is then the wrong bytes:
 * ffmpeg decodes none of them, and mediabunny (from 1.66, which reads on into the fragments after a
 * moov holding frames of its own) hands them over as frames no browser decodes. Only each fragment's
 * first frame starts outside its mdat, the rest being wrong bytes inside it, so the earliest of those
 * caught is where the file stops being readable. The moov's own table is left alone: every mediabunny
 * reads it alike, so it holds nothing the upgrade that began reading fragments could newly get wrong.
 */
function firstMisplacedFragmentFrame(mp4boxFile: ISOFile, info: MP4BoxSample[], samples: SampleInfo[]): number | null {
  if (!info.some((s) => s.moof_number != null)) return null;
  // In file order, which the search below needs: mp4box lists the boxes as it reads them, and
  // parseWithMp4Box only ever feeds it further into the file.
  const payloads = mp4boxFile.boxes.flatMap(({ type, start, size, hdr_size }) =>
    type === "mdat" && start != null ? [{ from: start + (hdr_size ?? 8), to: size ? start + size : Infinity }] : [],
  );
  let earliest: number | null = null;
  info.forEach((s, i) => {
    if (s.moof_number == null) return;
    // The last payload starting at or before the frame's first byte is the only one that can hold it.
    let lo = 0;
    let hi = payloads.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (payloads[mid].from <= s.offset) lo = mid + 1;
      else hi = mid - 1;
    }
    if (hi >= 0 && s.offset + s.size <= payloads[hi].to) return;
    if (earliest == null || samples[i].ctsSec < earliest) earliest = samples[i].ctsSec;
  });
  return earliest;
}

/** The index of the last of `sorted` (ascending) at or before `t`, or -1 when `t` comes before all
 * of them. A binary search: a long recording's frame list holds millions. */
export function indexAtOrBefore(sorted: readonly number[], t: number): number {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= t) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi;
}

// Largest keyframe timestamp <= t (or null if t is before the first keyframe).
export function nearestKeyframeAtOrBefore(keyframeTimestampsSec: number[], t: number): number | null {
  const at = indexAtOrBefore(keyframeTimestampsSec, t);
  return at < 0 ? null : keyframeTimestampsSec[at];
}

/**
 * Where a stretch asked to start at `t` can be cut out from: the keyframe at or before `t`, or the
 * first keyframe when `t` comes ahead of it, since nothing before that one can be copied out on its
 * own. A keyframe before zero is never one: an edit list starting part-way into a GOP decodes the
 * first frames from it but shows nothing before zero. `t` itself when no keyframe is at or after
 * zero, where nothing can be cut out at all (see canCutSnippets).
 */
export function snapToKeyframe(keyframeTimestampsSec: number[], t: number): number {
  const before = nearestKeyframeAtOrBefore(keyframeTimestampsSec, t);
  if (before != null && before >= 0) return before;
  return firstKeyframeFromZero(keyframeTimestampsSec) ?? t;
}

/** The first keyframe at or after zero, the first a stretch can start on; null when there is none. */
export function firstKeyframeFromZero(keyframeTimestampsSec: number[]): number | null {
  return keyframeTimestampsSec.find((k) => k >= 0) ?? null;
}

/** Whether stretches can be copy-cut out of the file ahead of their encodes: only from a keyframe at
 * or after zero (see snapToKeyframe). Otherwise each is trimmed out of the whole video. */
export function canCutStretches(timeline: Pick<AppState, "keyframeTimestampsSec">): boolean {
  return firstKeyframeFromZero(timeline.keyframeTimestampsSec) != null;
}

/**
 * Where a stretch asked to start at `t` starts: on the keyframe it is cut at (see snapToKeyframe), or,
 * with nothing to cut at, on the frame on screen at `t`, the frame its trim starts on (see
 * buildTrimArgs), never one before zero. The one rule both the run and the sample picker's preview
 * go by, so the frame shown under the band is the one the encode starts on. `t` itself with neither.
 */
export function stretchStart(timeline: Pick<AppState, "keyframeTimestampsSec" | "frameTimesSec">, t: number): number {
  return snapToKeyframe(canCutStretches(timeline) ? timeline.keyframeTimestampsSec : timeline.frameTimesSec, t);
}
