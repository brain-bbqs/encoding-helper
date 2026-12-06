// mp4box.js feeding: drip-feed the whole file so mp4box can build both the box tree (for the atom
// map) and the sample table. mp4box honors the offset it requests via appendBuffer's return value,
// so it can jump past large mdat payloads it doesn't need to buffer rather than forcing us to read
// them byte-for-byte.

import MP4Box, {
  type ISOFile,
  type MP4BoxBox,
  type MP4BoxEditListEntry,
  type MP4BoxInfo,
  type MP4BoxSample,
  type MP4BoxTrak,
} from "mp4box";
import type { ChunkedSource } from "./chunkedSource";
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
  const mp4boxFile = MP4Box.createFile();
  // A plain object (rather than two bare `let`s) so TypeScript can't over-narrow these away as
  // "always null" between the onReady/onError closures being registered and later being read:
  // both are genuinely reassigned asynchronously by mp4box while appendBuffer() runs below.
  const ready: { info: MP4BoxInfo | null; error: string | null } = { info: null, error: null };
  mp4boxFile.onReady = (info) => {
    ready.info = info;
  };
  mp4boxFile.onError = (err) => {
    ready.error = err;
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
    offset = next === undefined || next <= offset ? offset + buf.byteLength : next;
    iterations++;
    if (ready.error) throw new Error("mp4box parse error: " + ready.error);
    if (onProgress) onProgress(Math.min(1, offset / source.size));
    await new Promise((r) => setTimeout(r, 0));
  }
  mp4boxFile.flush();
  if (!ready.info) throw new Error("mp4box could not parse this file (moov box not found or incomplete)");
  return { mp4boxFile, info: ready.info };
}

// Flatten mp4box's box tree into a simple, serializable structure for rendering.
export function extractBoxTree(mp4boxFile: ISOFile): BoxNode[] {
  const walk = (box: MP4BoxBox): BoxNode => ({
    type: box.type || "????",
    start: box.start || 0,
    size: box.size || 0,
    children: Array.isArray(box.boxes) ? box.boxes.map(walk) : [],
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
 * The rates a track's sample entry declares in its `btrt` box, or null when it has none, which is
 * the common case, since `btrt` is optional and most encoders leave it out. Only the sample entries
 * of the requested track are read, so an audio track's declaration is never mistaken for a video
 * track's; the first entry that carries one wins, a file with several being one that switched codec
 * configuration partway through.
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

/** Track `trackId`'s box, or undefined for a track the moov does not hold (or a moov never read). */
function trakOf(mp4boxFile: ISOFile, trackId: number): MP4BoxTrak | undefined {
  return mp4boxFile.moov?.traks?.find((t) => t.tkhd?.track_id === trackId);
}

/**
 * The keyframes, by their place in decode order, of a track whose sync sample table numbers its
 * samples from 0, or null for any other track. The format counts from 1, and mp4box matches the
 * entries against that, so it takes the frame before each keyframe for one and the first keyframe for
 * none; ffmpeg reads a table whose first entry is 0 as counting from 0 (mov.c's key_off), which finds
 * them where they are, and a copy cut at them lands on them.
 */
function zeroBasedKeyframes(mp4boxFile: ISOFile, trackId: number): Set<number> | null {
  const numbers = trakOf(mp4boxFile, trackId)?.mdia?.minf?.stbl?.stss?.sample_numbers;
  return numbers?.length && numbers[0] === 0 ? new Set(Array.from(numbers)) : null;
}

// Sample table (decode order) + GOP / keyframe / B-frame analysis.
export function extractSampleAnalysis(mp4boxFile: ISOFile, videoTrackId: number, timescale: number): SampleAnalysis {
  const info = mp4boxFile.getTrackSamplesInfo(videoTrackId);
  if (info.length === 0) throw new Error("No samples found in video track");
  const ts = timescale || 1;
  const edit = editListTicks(mp4boxFile, videoTrackId, ts);
  const offset = edit?.offset ?? 0;
  const zeroBased = zeroBasedKeyframes(mp4boxFile, videoTrackId);
  const samples: SampleInfo[] = info.map((s, i) => ({
    size: s.size,
    // Moved in ticks and only then turned into seconds, which is how mediabunny works it out, so a
    // frame's time is the very number the A/B window and a stretch's start ask for it by.
    ctsSec: (s.cts - offset) / ts,
    is_sync: zeroBased ? zeroBased.has(i) : !!s.is_sync,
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
 * list ignored (see SampleAnalysis.frameTimesSec), in the order they are shown: none decoded before
 * the frame it starts on, and none an open start leaves out, those decoded after it but shown before
 * it. Empty where two of them share a time, since a frame's place among them can then not be told
 * from its time.
 */
export function framesDecodedFrom(samples: SampleInfo[], start: DecodeStart): number[] {
  const decoded = samples.slice(start.index);
  const times = decoded
    .filter((s, i) => !(start.open && i > 0 && s.ctsSec < decoded[0].ctsSec))
    .map((s) => s.ctsSec)
    .sort((a, b) => a - b);
  return times.some((t, i) => i > 0 && t === times[i - 1]) ? [] : times;
}

/**
 * `analysis` as a file with no keyframe table reads: no keyframes, no times to seek them by, no GOPs,
 * and no frame marked as one. For a table that calls every frame a keyframe in a stream whose frames'
 * own bytes say otherwise (see keyframesMislabelled): a copy cut at any of them lands on a frame that
 * cannot be decoded on its own, and Inspect would report a GOP of one frame.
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
