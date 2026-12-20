// CLI command builder: single source of truth, shared by the displayed command AND the args fed to
// ffmpeg.wasm.

import { FALLBACK_FPS } from "./format";
import { indexAtOrBefore } from "./mp4boxParser";
import type { AppState, CliState, MatrixQuality, SampleWindow, Scaler, VideoInfo } from "./types";

export const CRF_MAP: Record<MatrixQuality, number> = {
  lossless: 0,
  high: 18,
  medium: 25,
  low: 32,
};

/** The CRF a CliState comes to: the custom value when that is the quality picked, else the preset's. */
export function effectiveCrf(cliState: CliState): number {
  return cliState.quality === "custom" ? cliState.crf : CRF_MAP[cliState.quality];
}

/**
 * Output resolutions offered, as a fraction of the source's.
 *
 * Resolution is the largest lever on file size in the whole tool and the only one that is not
 * CRF's job: CRF quantizes more coarsely within the sampling grid it is given, and still pays the
 * per-macroblock cost of every block in the frame however hard it quantizes. Halving each dimension
 * deletes three quarters of those blocks outright.
 *
 * It is also the only lever here that changes what was measured rather than how faithfully it is
 * stored. A keypoint stays localizable to sub-pixel precision through a brutal CRF, because the
 * artifacts are texture-level; half resolution puts a hard floor under that precision which nothing
 * downstream recovers. Hence a short ladder of round fractions rather than a free-form field: this
 * is a decision made once for a dataset, not a number to tune.
 */
export const SCALE_OPTIONS = [1, 0.75, 0.5, 0.25] as const;

/** The kernels offered for a downscale, sharpest first. `lanczos` leads because downscaling is
 * where a sharper kernel shows and its cost is trivial beside the encode; `bicubic` is swscale's
 * own default and the softer, more forgiving of the two. */
export const SCALER_OPTIONS: Scaler[] = ["lanczos", "bicubic"];

export const DEFAULT_SCALER: Scaler = "lanczos";

/** Whether a scale factor asks for anything at all. Guards against a 0 or a NaN out of a field as
 * much as against the 1 that means "leave it alone". */
export function isDownscale(scale: number): boolean {
  return Number.isFinite(scale) && scale > 0 && scale < 1;
}

/**
 * The `scale` filter for a fraction of the source.
 *
 * Width is truncated to an even number and height left to `-2`, which keeps the aspect ratio and
 * rounds to an even number itself. yuv420p needs both dimensions even, so this is what makes the
 * separate pad unnecessary once any scaling is in play.
 */
export function scaleFilter(scale: number, scaler: Scaler = DEFAULT_SCALER): string {
  return `scale=trunc(iw*${scale}/2)*2:-2:flags=${scaler}`;
}

/** What `scaleFilter` will come out at for a known source size, for labelling the control and for
 * drawing the A/B comparison back at the source's geometry. */
export function scaledDimensions(width: number, height: number, scale: number): { width: number; height: number } {
  if (!isDownscale(scale)) return { width, height };
  const w = Math.max(2, Math.trunc((width * scale) / 2) * 2);
  const h = Math.max(2, Math.round((height * w) / width / 2) * 2);
  return { width: w, height: h };
}

/** A scale fraction as the percentage label the app shows for it, e.g. 0.5 → "50%". */
export function scalePercent(scale: number): string {
  return `${Math.round(scale * 100)}%`;
}

/** e.g. "50% (320×240)", the label the resolution dropdown carries once a file is loaded. */
export function describeScale(scale: number, info?: { width: number; height: number } | null): string {
  const pct = scalePercent(scale);
  const label = scale === 1 ? "Source (100%)" : pct;
  if (!info || !(info.width > 0) || !(info.height > 0)) return label;
  const { width, height } = scaledDimensions(info.width, info.height, scale);
  return `${label} (${width}×${height})`;
}

/**
 * How far after an instant a frame is taken from: where a typed rate takes the source frame each of
 * its output frames shows (see typedRateFilters), and where the A/B window reads the original. An
 * eighth of a frame of the source, or of the typed rate (`typedFps`, null for none) where that is
 * the faster, to the microsecond.
 *
 * Taken at the instant itself, a source frame that starts on it counts only if its timestamp is not
 * a hair late, and real ones often are: rounded to the millisecond, as a remux out of Matroska
 * leaves them (frame 2 of 30 fps at 67ms, just past 1/15s), or a few milliseconds off a camera's
 * clock. 30 fps taken to 15 then stepped 1, 3 and 2 source frames where it should step 2, and the
 * A/B window paired frames of an encode at the source's own rate with the frame before. An eighth
 * of a frame clears that, and stays short of the quarter and the sixth of a frame by which 30 fps
 * taken to 24, or 25 taken to 30, puts an output instant ahead of the next source frame.
 *
 * It also stays under one output frame. A whole one or more, as an eighth of a source frame is at
 * eight times the source's rate, moves the first source frame before zero, and the encode starts
 * that many frames later than the A/B window pairs them: a 30 fps source typed 240 showed the
 * source frame before the one paired with it in 59 of 480 frames.
 */
export function samplingLeadSeconds(sourceFps: number | null, typedFps: number | null): number {
  return Number((1 / (8 * Math.max(sourceFps || FALLBACK_FPS, typedFps || 0))).toFixed(6));
}

/**
 * The filters that take the video to a typed frame rate, ahead of the scale or pad so that a frame
 * they drop is never scaled.
 *
 * Output frame k stands for the instant k/rate and shows the latest source frame that started at or
 * before samplingLeadSeconds after it, which is the one the A/B window pairs it with. The fps filter
 * keeps, for each output frame, the latest source frame whose start (rounded into output frames) is
 * at or before it, and `round=up` counts a frame as started only once it has, where the default
 * rounding to the nearest takes one that starts up to half an output frame later. So setpts first
 * moves every frame the lead earlier, and `round=up` then picks exactly that frame. setpts keeps
 * only whole ticks of the time base it is given, and a source timed in thirtieths of a second would
 * lose a whole frame where it should lose the lead, so `settb=AVTB` hands it microseconds. With
 * `fromZero` the same setpts also moves the video back to start at zero (see
 * FfmpegArgsOptions.startVideoAtZero).
 *
 * Not an output `-r`, which does its own conversion and keeps every frame until it has fallen more
 * than a frame behind: 50 fps taken to 25 that way showed, from the fourth frame on, the source frame
 * three before the one on screen.
 */
function typedRateFilters(rate: number, sourceFps: number | null, fromZero: boolean): string[] {
  const start = fromZero ? "-STARTPTS" : "";
  return ["settb=AVTB", `setpts=PTS${start}-${samplingLeadSeconds(sourceFps, rate)}/TB`, `fps=${rate}:round=up`];
}

export function computeGop(cliState: CliState, fps: number): number {
  return Math.max(1, Math.round(cliState.keyframeInterval * fps));
}

/**
 * What a run's output is called. The operation names it: an MP4 in and an MP4 out is a reencode,
 * while any other source is moved into a different container as well as compressed again, which is
 * what "transcode" names. `base` is the source's own name where there is one to take it from; the
 * command shown on the page has no particular file in it, so it reads `video`.
 */
export function encodedFileName(sourceFormat: string | null | undefined, base = "video"): string {
  return `${base}-${sourceFormat === "MP4" ? "reencoded" : "transcoded"}.mp4`;
}

/** What a command is for, where that changes it beyond the settings. */
export interface FfmpegArgsOptions {
  /**
   * The input is a stretch copy-cut out of the source (see buildCutArgs), whose video
   * can start a little after zero: the cut keeps each stream from its own packet at or before the
   * stretch's start, the audio's begins earlier than the keyframe the video is cut at (20ms earlier on
   * a 29.97 fps file cut at 17.017s), and the cut is rebased on the earlier of the two. Encoded at a
   * constant rate as it is, that gap is filled by repeating the first frame, which puts every later
   * frame one behind the source frame the A/B window pairs it with; and a typed rate's frames are
   * counted from zero rather than from the first frame. `-STARTPTS` in a setpts ahead of the rate and
   * the scale moves the video back to start at zero, where the stretch is said to start. The
   * audio keeps its timestamps, so it starts that much before the video: the A/B window draws video
   * alone, and the size is taken over the stretch's own seconds (see segmentRun's encodeWindows).
   *
   * Only for the sampled encodes of stretches, cut or trimmed out of the whole video (see
   * buildTrimArgs, whose first frame kept is not the file's). The command shown and the whole-file
   * encode run on the source itself, whose timestamps are its own.
   */
  startVideoAtZero?: boolean;
  /**
   * How long the stretch is, for a stretch copy-cut out of the source: the encode stops there, the
   * video exactly and the copied audio within a packet. The cut holds frames shown past the stretch's
   * end (see buildCutArgs), and an encode at a constant rate filled the ones missing among them with
   * repeats into a tail of its own, which the A/B window then played past the stretch and the size
   * counted.
   *
   * Also for a stretch trimmed out of the whole video by its frames (see buildTrimArgs). Not for the
   * command shown and the whole-file encode, which run to the end of the source.
   */
  stretchSeconds?: number;
  /**
   * How many frames ffmpeg's decoder hands over ahead of the stretch, dropped by their count
   * (`trim=start_frame`) before any other filter, so the encode starts on the frame after them
   * whatever timestamps ffmpeg gives it, and the rate and the rebase to zero start from it. Only for a
   * stretch trimmed out of the whole video (see buildTrimArgs).
   */
  firstFrame?: number;
}

export function buildFfmpegArgs(
  cliState: CliState,
  info: VideoInfo,
  inName?: string,
  outName?: string,
  options: FfmpegArgsOptions = {},
): string[] {
  const fps = cliState.fps || info.fps || FALLBACK_FPS;
  const gop = computeGop(cliState, fps);
  const crf = effectiveCrf(cliState);
  const args = [
    "-y",
    "-i",
    inName || "in.mp4",
    "-c:v",
    "libx264",
    "-crf",
    String(crf),
    "-preset",
    cliState.preset,
    "-g",
    String(gop),
    "-keyint_min",
    String(gop),
    "-sc_threshold",
    "0",
  ];
  if (cliState.noBFrames) args.push("-bf", "0");
  args.push("-pix_fmt", "yuv420p");
  // One -vf, however many filters: a second one silently replaces the first rather than adding to
  // it. The pad is only reached at full resolution, since scale's `-2` already lands on even
  // dimensions and padding an already-even frame is a no-op that only makes the command longer.
  const filters: string[] = [];
  if (options.firstFrame != null) filters.push(`trim=start_frame=${options.firstFrame}`);
  if (cliState.fps) filters.push(...typedRateFilters(cliState.fps, info.fps, !!options.startVideoAtZero));
  else if (options.startVideoAtZero) filters.push("setpts=PTS-STARTPTS");
  if (isDownscale(cliState.scale)) filters.push(scaleFilter(cliState.scale, cliState.scaler));
  else if (cliState.pad) filters.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");
  if (filters.length) args.push("-vf", filters.join(","));
  if (options.stretchSeconds != null) args.push("-t", ffmpegSeconds(options.stretchSeconds));
  if (cliState.faststart) args.push("-movflags", "+faststart");
  // Kept: copied as it is where the MP4 holds it, and encoded to AAC (at ffmpeg's own rate) where it
  // does not, which ffmpeg would otherwise refuse to write at all.
  if (cliState.audioMode === "copy") args.push("-c:a", info.audioFitsMp4 === false ? "aac" : "copy");
  else args.push("-an");
  args.push(outName || encodedFileName("MP4"));
  return args;
}

/** What a cut reads of the loaded file's timeline (see SampleAnalysis), and the tracks it maps where
 * it reads the file twice (see AppState); callers pass the state. */
export type CutTimeline = Pick<
  AppState,
  "keyframeTimestampsSec" | "keyframeSeekTimesSec" | "decodeLagSec" | "rawShiftSec" | "videoTrackId" | "audioTrackId"
>;

/**
 * The stream copy that cuts `window` out of the source, `inName`, into `outName` ahead of its
 * encodes (see segmentRun's cutSnippets). The stretch starts on one of the timeline's
 * `keyframeTimestampsSec` (see snapToKeyframe), and both are on the clock the file is played by:
 * mediabunny's, and ffmpeg's once it is told to seek by the file's own timestamps.
 * `keyframeSeekTimesSec` are the times ffmpeg's seek finds the same keyframes by; where it has none,
 * the keyframes' own. `decodeLagSec` is how much later than it is shown a frame can be decoded.
 *
 * A file whose edit list ffmpeg plays otherwise than mediabunny (`rawShiftSec` not null) has its video
 * read with the list ignored, which leaves every frame at its own time on the file's raw clock,
 * `rawShiftSec` ahead of mediabunny's, and the seek is moved onto that clock. The copy then holds the
 * frames mediabunny shows: under the list, ffmpeg dropped or repeated frames between several edits,
 * played an edit at another rate at rate 1 and cut to its length where mediabunny ignores the list,
 * showed none of an edit of no length, stopped at an edit's end, or, in a fragmented file, moved them
 * by another offset. Its audio is read again, under its own list as a single reading has it, from the
 * stretch's start: a trim QuickTime or AVFoundation passes through starts the video's media at the
 * keyframe before the trim point and the audio's at the trim point, so on the video's raw clock the
 * audio ends early, and stretches near the end were cut with little or none of it. The two are mapped
 * by track: the video the shift was read off, and the audio ffmpeg copies when it picks one itself
 * (see defaultAudioTrackId).
 */
export function buildCutArgs(window: SampleWindow, timeline: CutTimeline, inName: string, outName: string): string[] {
  const { keyframeTimestampsSec, keyframeSeekTimesSec, decodeLagSec, rawShiftSec, videoTrackId, audioTrackId } =
    timeline;
  // Where the seek lands: half way from the time ffmpeg's seek finds the stretch's keyframe by to the
  // time it finds the next one by, or to the stretch's end where that comes first. ffmpeg goes back
  // to the keyframe from a seek anywhere in its GOP, and the copy keeps every packet from there on,
  // so this cuts the same packets a seek on the keyframe would. That seek was taken a whole GOP back
  // wherever ffmpeg seeks by a time a little later than the one mediabunny shows the keyframe at: a
  // file whose edit list starts part-way into a GOP, which is how `ffmpeg -ss … -c copy` trims one,
  // and a fragmented file written with negative composition offsets. The seek times rather than the
  // keyframes' own because on a B-frame file without an edit list ffmpeg finds each keyframe two
  // frames before it is shown: half way to the next one by when they are shown found the next one
  // wherever the two were four frames apart or fewer.
  const i = keyframeTimestampsSec.indexOf(window.startSeconds);
  const seekTime = (k: number): number => keyframeSeekTimesSec.at(k) ?? keyframeTimestampsSec.at(k) ?? Infinity;
  const end = window.startSeconds + window.seconds;
  // A stretch not starting on a keyframe is seeked to as it is, which keeps its start in the cut.
  const seek = i < 0 ? window.startSeconds : (seekTime(i) + Math.min(seekTime(i + 1), end)) / 2;
  const reading = [
    // The seek is to a time on the clock the file is read by, as the stretch's start is (moved onto
    // the raw clock where the list is ignored), rather than one counted from the file's first
    // timestamp: a video-only file whose edit list starts the video late has its first timestamp
    // there, and every cut of it landed that much later than asked.
    "-seek_timestamp",
    "1",
    // Ahead of -i, so the seek is a seek: after it, ffmpeg would decode from the start of the
    // file and throw away everything before the stretch asked for.
    "-ss",
    ffmpegSeconds(seek + (rawShiftSec ?? 0)),
    "-i",
    inName,
  ];
  // The audio's reading, seeked to the stretch's start, to any packet: ffmpeg seeks every track to
  // where it finds the video's frame, and a keyframe on ffmpeg's playing of these lists can be well
  // before the stretch. -itsoffset counts its times from the video's seek, as a single reading does.
  const audio =
    audioTrackId == null
      ? []
      : [
          ...["-seek2any", "1", "-seek_timestamp", "1", "-ss", ffmpegSeconds(window.startSeconds)],
          ...["-itsoffset", ffmpegSeconds(window.startSeconds - seek), "-i", inName],
        ];
  const maps = [
    ...["-map", videoTrackId != null ? `0:#${videoTrackId}` : "0:v:0"],
    ...(audioTrackId == null ? [] : ["-map", `1:#${audioTrackId}?`]),
  ];
  return [
    "-y",
    ...(rawShiftSec == null ? reading : ["-ignore_editlist", "1", ...reading, ...audio, ...maps]),
    // Counted from the seek. A stream copy stops at the first packet decoded at or after the end, and a
    // file with negative composition offsets decodes some frames after they are shown, so the cut
    // runs on by the most that can be: ended at the stretch's end, it lost the frame shown last inside
    // it. It still holds frames shown after the end, decoded ahead of the B-frames before them, which
    // the encode stops short of (see FfmpegArgsOptions.stretchSeconds).
    "-t",
    ffmpegSeconds(end + decodeLagSec - seek),
    "-c",
    "copy",
    // The cut starts on a keyframe, so the copied packets carry timestamps from part-way into
    // the source; this rebases them to zero, leaving a file that plays from its own beginning.
    // Zero is the earlier stream's start, usually the audio's, whose packet at the stretch's
    // start began before the keyframe, so the video can start a little after it: the encodes
    // move it back (see FfmpegArgsOptions.startVideoAtZero).
    "-avoid_negative_ts",
    "make_zero",
    outName,
  ];
}

/**
 * Seconds as ffmpeg reads them in an option. String() puts a number below a millionth in exponent
 * form ("4.440892098500626e-16", as a start a hair off zero comes out of arithmetic), which ffmpeg
 * refuses ("Unable to parse option value"); such a number is written to the microsecond, all that
 * ffmpeg's time parser keeps of any. Any other is written as String() writes it.
 */
export function ffmpegSeconds(seconds: number): string {
  const text = String(seconds);
  return /e/i.test(text) ? seconds.toFixed(6) : text;
}

/** What a trim reads of the loaded file (see SampleAnalysis.frameTimesSec and AppState's track ids);
 * callers pass the state. */
export type TrimTimeline = Pick<AppState, "frameTimesSec" | "videoTrackId" | "audioTrackId">;

/**
 * The encode of `window` straight out of the whole source, `inName`, for a file with no keyframe at
 * or after zero to cut stretches out at ahead of their encodes (see canCutStretches).
 *
 * ffmpeg reads the video from its start, with its edit list ignored, and drops the frames its decoder
 * hands over ahead of the stretch by their count (FfmpegArgsOptions.firstFrame): the stretch starts on
 * the frame on screen at its start (see stretchStart), the one the A/B window pairs its first frame
 * with, whatever timestamps ffmpeg gives the frames. Every time-based trim measured was off on some
 * file: a copy clip whose edit starts part-way into a frame has ffmpeg drop that frame and time the
 * next at zero where mediabunny times it later; a fragmented file with negative composition offsets
 * runs two frames later on ffmpeg's clock; and on a fragmented file with no frame marked a keyframe
 * an input seek fails and decoding resumes seconds on. Reading every frame rather than the edit list's
 * (`-ignore_editlist`) is what makes the count the timeline's: ffmpeg plays lists of several edits,
 * edits at another rate, and edits shorter than the media otherwise than mediabunny shows them, and
 * every frame is what mediabunny shows. The video is then moved to zero and stopped at the stretch's
 * length, as a cut stretch's is.
 *
 * The audio a copy keeps is the stretch's own, from a second reading of the same file seeked to the
 * stretch's start (on the file's own clock, and to any packet, since a fragmented file with no frame
 * marked a keyframe gives ffmpeg no point to seek to and the reading then had no audio at all). The
 * streams are mapped by track: the video the frames were counted on, and the audio ffmpeg copies when
 * it picks one itself (see defaultAudioTrackId). With the audio stripped, or none to copy, the file is
 * read once.
 *
 * Where there are no frames to count (two share a time, see framesDecodedFrom), the stretch is trimmed
 * by time as every one was before frames were counted.
 */
export function buildTrimArgs(
  cliState: CliState,
  info: VideoInfo,
  window: SampleWindow,
  timeline: TrimTimeline,
  inName: string,
  outName: string,
): string[] {
  const { frameTimesSec, videoTrackId, audioTrackId } = timeline;
  if (!frameTimesSec.length) {
    const args = buildFfmpegArgs(cliState, info, inName, outName);
    const at = args.indexOf("-i") + 2;
    args.splice(at, 0, "-ss", ffmpegSeconds(window.startSeconds), "-t", ffmpegSeconds(window.seconds));
    return args;
  }
  const args = buildFfmpegArgs(cliState, info, inName, outName, {
    startVideoAtZero: true,
    firstFrame: Math.max(0, indexAtOrBefore(frameTimesSec, window.startSeconds)),
    stretchSeconds: window.seconds,
  });
  const video = ["-map", videoTrackId != null ? `0:#${videoTrackId}` : "0:v:0"];
  const reading =
    cliState.audioMode === "copy" && audioTrackId != null
      ? [
          ...["-seek2any", "1", "-seek_timestamp", "1", "-ss", ffmpegSeconds(window.startSeconds), "-i", inName],
          ...[...video, "-map", `1:#${audioTrackId}?`],
        ]
      : video;
  const at = args.indexOf("-i");
  args.splice(at + 2, 0, ...reading);
  args.splice(at, 0, "-ignore_editlist", "1");
  return args;
}

export function formatCliCommand(args: string[]): string {
  const quote = (a: string): string => (/[\s"']/.test(a) ? `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : a);
  const BREAK_AFTER = new Set(["-i", "-c:v", "-vf", "-c:a", "-movflags"]);
  const lines: string[] = [];
  let line = "ffmpeg";
  for (let i = 0; i < args.length; i++) {
    line += " " + quote(args[i]);
    if (BREAK_AFTER.has(args[i]) || i === args.length - 1) {
      lines.push(line + (i === args.length - 1 ? "" : " \\"));
      line = " ";
    }
  }
  if (line.trim()) lines.push(line);
  return lines.join("\n");
}
