// CLI command builder: single source of truth, shared by the displayed command AND the args fed to
// ffmpeg.wasm.

import { FALLBACK_FPS } from "./format";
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
   * Only for the sampled encodes of cut stretches. The command shown and the whole-file encode run on
   * the source itself, whose timestamps are its own, and a stretch trimmed out of the whole video has
   * the trim rebase it.
   */
  startVideoAtZero?: boolean;
  /**
   * How long the stretch is, for a stretch copy-cut out of the source: the encode stops there, the
   * video exactly and the copied audio within a packet. The cut holds frames shown past the stretch's
   * end (see buildCutArgs), and an encode at a constant rate filled the ones missing among them with
   * repeats into a tail of its own, which the A/B window then played past the stretch and the size
   * counted.
   *
   * Not for a stretch trimmed out of the whole video, which carries its own -t, nor for the command
   * shown and the whole-file encode, which run to the end of the source.
   */
  stretchSeconds?: number;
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
  if (cliState.fps) filters.push(...typedRateFilters(cliState.fps, info.fps, !!options.startVideoAtZero));
  else if (options.startVideoAtZero) filters.push("setpts=PTS-STARTPTS");
  if (isDownscale(cliState.scale)) filters.push(scaleFilter(cliState.scale, cliState.scaler));
  else if (cliState.pad) filters.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");
  if (filters.length) args.push("-vf", filters.join(","));
  if (options.stretchSeconds != null) args.push("-t", String(options.stretchSeconds));
  if (cliState.faststart) args.push("-movflags", "+faststart");
  if (cliState.audioMode === "copy") args.push("-c:a", "copy");
  else args.push("-an");
  args.push(outName || encodedFileName("MP4"));
  return args;
}

/** What a cut reads of the loaded file's timeline (see SampleAnalysis); callers pass the state. */
export type CutTimeline = Pick<AppState, "keyframeTimestampsSec" | "keyframeSeekTimesSec" | "decodeLagSec">;

/**
 * The stream copy that cuts `window` out of the source, `inName`, into `outName` ahead of its
 * encodes (see segmentRun's cutSnippets). The stretch starts on one of the timeline's
 * `keyframeTimestampsSec` (see snapToKeyframe), and both are on the clock the file is played by:
 * mediabunny's, and ffmpeg's once it is told to seek by the file's own timestamps.
 * `keyframeSeekTimesSec` are the times ffmpeg's seek finds the same keyframes by; where it has none,
 * the keyframes' own. `decodeLagSec` is how much later than it is shown a frame can be decoded.
 */
export function buildCutArgs(window: SampleWindow, timeline: CutTimeline, inName: string, outName: string): string[] {
  const { keyframeTimestampsSec, keyframeSeekTimesSec, decodeLagSec } = timeline;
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
  return [
    "-y",
    // The seek is to a time on the file's own clock, as the stretch's start is, rather than one
    // counted from the file's first timestamp: a video-only file whose edit list starts the video late
    // has its first timestamp there, and every cut of it landed that much later than asked.
    "-seek_timestamp",
    "1",
    // Ahead of -i, so the seek is a seek: after it, ffmpeg would decode from the start of the
    // file and throw away everything before the stretch asked for.
    "-ss",
    String(seek),
    "-i",
    inName,
    // Counted from the seek. A stream copy stops at the first packet decoded at or after the end, and a
    // file with negative composition offsets decodes some frames after they are shown, so the cut
    // runs on by the most that can be: ended at the stretch's end, it lost the frame shown last inside
    // it. It still holds frames shown after the end, decoded ahead of the B-frames before them, which
    // the encode stops short of (see FfmpegArgsOptions.stretchSeconds).
    "-t",
    String(end + decodeLagSec - seek),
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
