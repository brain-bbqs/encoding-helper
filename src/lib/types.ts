// Shared type definitions used across lib/ and ui/ modules.

import type { ChromaFormat } from "./chromaFormat";

import type { CanvasSink, Input, InputVideoTrack, MetadataTags } from "mediabunny";
import type { ChunkedSource } from "./chunkedSource";

/** One row in a codec's parsed detail list (e.g. "Profile: High", "Level: 4.0"). */
export interface CodecDetail {
  label: string;
  value: string | number;
}

/** Human-readable explainer for a codec, resolved from CODEC_KB + a parsed RFC 6381 codec string. */
export interface CodecInfo {
  family: string;
  fullName: string;
  year: number | null;
  description: string;
  details: CodecDetail[];
}

/** Per-track metadata as surfaced by mediabunny, flattened into a single plain object. */
export interface TrackInfo {
  kind: "video" | "audio" | "other";
  codec: string;
  codecString: string | null;
  codecInfo: CodecInfo | null;
  packetRate: number | null;
  bitrate: number | null;
  // Video-only fields.
  codedWidth?: number;
  codedHeight?: number;
  displayWidth?: number;
  displayHeight?: number;
  rotation?: number;
  colorSpace?: VideoColorSpaceInit | null;
  /** Chroma subsampling as the file states it; null where nothing in it does (see chromaFormat). */
  chroma?: ChromaFormat | null;
  hdr?: boolean;
  // Audio-only fields.
  sampleRate?: number;
  channels?: number;
}

/** Result of loadMediabunnyMetadata(): everything the app reads off a mediabunny Input. */
export interface MediabunnyMetadata {
  format: string;
  mimeType: string;
  duration: number;
  tags: MetadataTags | null;
  tracks: TrackInfo[];
  videoTrack: InputVideoTrack | null;
  fps: number | null;
}

/** One sample (frame) in decode order, as read out of mp4box's sample table. */
export interface SampleInfo {
  size: number;
  /**
   * When the frame is shown, in seconds: its composition time moved by the track's edit list, so it
   * is on the clock mediabunny and ffmpeg play the file by, rather than mp4box's raw time, which runs
   * two frames late on x264's B-frames. Frames an edit list skips come out before zero.
   */
  ctsSec: number;
  is_sync: boolean;
}

/**
 * The rates a track's `btrt` box declares, in bits per second. This is the container stating what
 * the encoder was aiming for, as opposed to what the sample sizes turned out to be.
 */
export interface DeclaredBitrate {
  avgBitrate: number;
  maxBitrate: number;
}

/** GOP/keyframe/B-frame analysis derived from a track's sample table. */
export interface SampleAnalysis {
  samples: SampleInfo[];
  gopLengths: number[];
  hasBFrames: boolean;
  /** The keyframes' times (see SampleInfo.ctsSec) in presentation order, any before zero included. */
  keyframeTimestampsSec: number[];
  /**
   * The times ffmpeg's seek finds those same keyframes by, in the same order: their decode times,
   * which on B-frame files without an edit list come a couple of frames before they are shown, and
   * which a seek has to be past to start on the keyframe (see buildCutArgs). On a file cut with its
   * edit list ignored (see rawShiftSec), their decode times on the file's raw clock, each held back by
   * the decode lag (see decodeLagSec), less that shift.
   */
  keyframeSeekTimesSec: number[];
  /**
   * How much later than it is shown a frame of the file can be decoded, in seconds: its largest
   * negative composition offset, and 0 for a file with none. Offsets that are never negative, as
   * x264's B-frames have them, decode every frame no later than it is shown; a fragmented file written
   * with negative offsets decodes some of them after. ffmpeg's -t on a stream copy ends at a decode
   * time, so a cut that has to hold every frame shown before an instant runs this much past it (see
   * buildCutArgs).
   */
  decodeLagSec: number;
  /**
   * When the earliest frame shown from a fragment whose bytes are not where its moof says is shown,
   * or null when every fragment's are: no reader decodes the file from there on (see
   * extractSampleAnalysis).
   */
  unreadableFromSec: number | null;
  /**
   * The times (see SampleInfo.ctsSec) of the frames ffmpeg's decoder hands over reading the file with
   * its edit list ignored, in the order they are shown: every frame, those an edit list puts before
   * zero included, from the first one it can start on (see framesDecodedFrom). A stretch with no
   * keyframe to cut it out at starts on one of these and is trimmed out of the whole video by its
   * place among them (see buildTrimArgs). Empty where two frames share a time, which leaves no place.
   * Counted from the file's first frame where stretches are cut instead, which never use them.
   */
  frameTimesSec: number[];
  /**
   * Null for a file whose edit list ffmpeg reads as mediabunny does, or that has none. For one it
   * reads otherwise (several edits, an edit at another rate, of no length or ending before the last
   * frame, see ffmpegReadsEditListAlike), how many seconds ahead of its time here every frame is on
   * the file's raw clock, the one ffmpeg reads it by with the list ignored: stretches have their video
   * cut out of it on that clock (see buildCutArgs).
   */
  rawShiftSec: number | null;
}

/**
 * Where ffmpeg's decoder starts handing frames over: the frame's place in decode order, and whether
 * it is an open start, which hands over the frames shown from it on rather than those decoded from it on
 * (see decodeStartOf and framesDecodedFrom).
 */
export interface DecodeStart {
  index: number;
  open: boolean;
}

/** A flattened, serializable node in the MP4 box/atom tree. */
export interface BoxNode {
  type: string;
  start: number;
  size: number;
  children: BoxNode[];
}

/** One row of the empirical seeking test. */
export interface SeekResult {
  t: number;
  kf: number | null;
  dist: number | null;
  distFrames: number | null;
  decodeMs: number;
}

/** Quality preset keys understood by the ffmpeg command builder. */
type QualityPreset = "lossless" | "high" | "medium" | "low" | "custom";

/** x264 presets offered in the FFmpeg Command Builder and swept by the Compare Quality matrix. */
export type X264Preset =
  "ultrafast" | "superfast" | "veryfast" | "faster" | "fast" | "medium" | "slow" | "slower" | "veryslow";

/** swscale kernels offered for a downscale. Both are sane choices, which is why both are offered:
 * see SCALER_INFO for what each one trades. */
export type Scaler = "lanczos" | "bicubic";

/** Shared CLI-command state, edited from the Reencode with FFmpeg tab's command builder. */
export interface CliState {
  quality: QualityPreset;
  crf: number;
  preset: X264Preset;
  keyframeInterval: number;
  noBFrames: boolean;
  pad: boolean;
  faststart: boolean;
  audioMode: "copy" | "strip";
  fps: number | null;
  /** Output resolution as a fraction of the source's, 1 being the source untouched. */
  scale: number;
  /** Which kernel `scale` resamples with. Only reaches the command when `scale` is below 1. */
  scaler: Scaler;
  /** The Resolution field's "Custom %" value (1-100), remembered independently of `scale` so it is
   * still there if the dropdown is flipped to a fixed ladder entry and back. */
  customScale: number;
}

/** Basic video info needed to fill in CLI defaults (fps for GOP math, dimensions for padding), and
 * whether the audio a copy keeps fits the MP4 every encode writes. */
export interface VideoInfo {
  fps: number | null;
  width: number;
  height: number;
  /** False where it does not (see AppState.audioFitsMp4), which has the audio encoded to AAC rather
   * than copied; left out, it fits. */
  audioFitsMp4?: boolean;
}

/** The two axes every matrix sweep covers: a quality level and an x264 preset. */
export type MatrixQuality = Exclude<QualityPreset, "custom">;

/** The settings one encode was made with, whichever tab produced it. */
export interface EncodeSettings {
  quality: QualityPreset;
  /** The CRF actually used, i.e. the quality preset's own value unless the preset is "custom". */
  crf: number;
  preset: X264Preset;
  /** The resolution fraction the encode was made at; 1 unless it was downscaled. */
  scale: number;
  /** The kernel it was downscaled with, meaningless (but carried) at full resolution. */
  scaler: Scaler;
  /** The frame rate the encode was made at, or null where the source's own rate was kept. */
  fps: number | null;
}

/** One square of the sweep: the swept settings to encode the sampled stretches with. */
export interface MatrixCombo extends EncodeSettings {
  /** `quality:preset:scale:scaler:fps` (see comboKey), stable across runs. */
  key: string;
  quality: MatrixQuality;
}

/** A combination's square in the matrix, filled in as the sweep reaches it. */
export interface MatrixCell {
  combo: MatrixCombo;
  /** "skipped" is a combination the sweep never reached, because the run was stopped. */
  status: "pending" | "running" | "done" | "failed" | "skipped";
  /** Bytes ffmpeg produced for every sampled stretch, kept after the outputs have been dropped. */
  bytes: number | null;
  /** The seconds the square was measured over, which the projection is taken over: its stretches'
   * own, added up. A square an earlier build remembered has the length its encode's file came to
   * instead, which ran past them (see matrixCellWindows). */
  segmentSeconds: number | null;
  elapsedMs: number | null;
  /** The encoded stretches, one per sampled window, held so the cell can be shown in the A/B window
   * without re-encoding. Dropped as a set, since the window cycles through all of them. */
  blobs: Blob[] | null;
  /** Whether the figures above were read back from an earlier run rather than encoded just now (see
   * lib/matrixCache). Such a square never holds outputs, so showing it re-encodes it. */
  fromCache?: boolean;
  error: string | null;
}

/** One stretch of the source that an encode covered. */
export interface SampleWindow {
  startSeconds: number;
  seconds: number;
}

/**
 * One sampled stretch as the A/B window plays it: where it sits in the source, and the decoder for
 * the encoded copy of it.
 *
 * A run samples several stretches and the window cycles through all of them, so the loaded
 * comparison is a list of these rather than one segment and one start time.
 */
export interface AbSegment {
  /** Where the stretch sits in the source, which is what the original side is drawn from. */
  window: SampleWindow;
  /** The encoded copy, whose own timeline starts at zero however far into the source it came from. */
  sink: CanvasSink;
  /**
   * How long that copy's video track runs, which is how long the stretch is on the reel: the scrub
   * bar and its bands, the readouts beside it, playback and both panes' reads all measure the stretch
   * by it. Not the copy's duration, which is its longest track's: the audio copied alongside by
   * default can run up to an AAC frame (about 21ms) past the last video frame, and the panes have
   * nothing to show for that. The size figures go by the run's own `windows` (see
   * SampledEncodeState), which are what the run measured.
   */
  videoSeconds: number;
  /**
   * How long each of that copy's frames lasts, which playback steps by and every draw finds a
   * frame's start by: one over the rate counted off the copy's own packets, since that is the rate
   * its frames start at. The source's rate need not be: ffmpeg writes an mp4 at a constant rate, the
   * source's nominal one, whatever gaps the source's frames have, so a 30 fps recording that dropped
   * every third frame averages 20 a second and still comes out at 30. Nor, exactly, need the rate a
   * run asked for: one given in many decimals is written as the nearest fraction ffmpeg can make of
   * it, and a step a hair short of the frames finds each a hair before its start, which is the frame
   * before. Where the packets will not count, the run's rate is the next best guess, then the source's.
   */
  frameSeconds: number;
}

/** Mutable state of the Compare Quality sweep: what the next one will cover, and what the last one found. */
interface MatrixState {
  /** Ticked quality levels, i.e. the rows the next sweep will run. */
  qualities: MatrixQuality[];
  /** Ticked presets, i.e. the columns the next sweep will run. */
  presets: X264Preset[];
  /** Ticked resolutions, which group the rows. One value keeps the grid two-axis. */
  scales: number[];
  /** Ticked kernels, which group the rows as resolutions do. Only ever more than one when a downscale is ticked
   * too, since nothing is resampled at the source's resolution. */
  scalers: Scaler[];
  /** Ticked frame rates, as fractions of the source's own: 1 is the source, 0.5 every other frame.
   * Fractions rather than rates, so a tick means the same thing whatever file is loaded. */
  fpsFractions: number[];
  /** The last sweep's squares, in canonical order; empty before one has been started. */
  cells: MatrixCell[];
  /** Where the sweep's first stretch started and how long each was asked to run, which the Duration
   * field may have moved off since. They stand in for `windows` where the sampler placed none. */
  segmentStart: number;
  segmentLength: number;
  /** Every stretch each square covered, one or several, as the sweep sampled them. Empty only
   * before a sweep or when the sampler returned none (a file of unknown length, say). */
  windows: SampleWindow[];
  /** The command builder as the sweep found it, which every encode of the grid's squares reads for
   * the settings the sweep does not vary; null before a sweep. */
  cli: CliState | null;
  running: boolean;
  /** The combination showing in the A/B window. */
  selectedKey: string | null;
}

/** Mutable state of the sampled-stretch encodes and the A/B comparison they feed. */
export interface SampledEncodeState {
  startTime: number;
  /** Where the single run's window starts, as the Reencode tab's track has it. Its length is fixed
   * (SAMPLE_SECONDS), so this is the whole of what that tab asks for; `duration` and `segments`
   * below belong to the Compare Quality sweep. */
  sampleStart: number;
  duration: number;
  /** How many stretches of `duration` the sweep asks the sampler for, which places each at random and
   * fits fewer into a file too short for them all (see pickSampleWindows). */
  segments: number;
  /** The stretches the loaded comparison covered, at the seconds it was measured over (see
   * matrixCellWindows). */
  windows: SampleWindow[];
  /** The stretches a run asks the encoder for: the sampler's picks, snapped to keyframes. Kept
   * across runs so two settings are compared over the same seconds (and the cut snippets are still
   * in the core's filesystem to encode from). */
  sampled: SampleWindow[];
  originalSink: CanvasSink | null;
  /** Every stretch the loaded comparison covers, in the order the window plays them. */
  abSegments: AbSegment[];
  /** The Inputs behind those sinks, held so they can be disposed when the next encode takes over. */
  encodedInputs: Input[];
  encodedSize: number | null;
  /** The settings the encode currently in the A/B window was made with, whichever tab loaded it. */
  activeCombo: EncodeSettings | null;
  /** How a downscaled encode is drawn back at the source's geometry: interpolated when true, one
   * block per encoded pixel when false. A view preference, not part of any encode. */
  upscaleSmoothing: boolean;
  matrix: MatrixState;
}

/** Pan/zoom transform of a video view, shared by all its canvases. */
export interface ZoomPanState {
  scale: number;
  tx: number;
  ty: number;
}

/** Result of a completed in-browser reencode, kept so the Full Analysis document can report it. */
export interface ReencodeResult {
  originalSize: number;
  encodedSize: number;
}

/** The whole app's mutable, single-source-of-truth state (one loaded file's worth). */
export interface AppState {
  source: ChunkedSource | null;
  file: File | null;
  input: Input | null;
  videoTrack: InputVideoTrack | null;
  /**
   * Why this browser cannot show the loaded video's own frames, as a clause to finish a sentence with
   * ("this browser cannot decode H.265 / HEVC"), or null when it can. Asked once as the file loads,
   * so the A/B window's original pane, the sample picker's preview and the seeking test each say so
   * rather than finding out frame by frame.
   */
  originalUndecodable: string | null;
  format: string | null;
  mimeType: string | null;
  duration: number | null;
  tags: MetadataTags | null;
  tracks: TrackInfo[] | null;
  fps: number | null;
  boxes: BoxNode[];
  faststart: boolean | null;
  samples: SampleInfo[];
  declaredVideoBitrate: DeclaredBitrate | null;
  gopLengths: number[];
  hasBFrames: boolean;
  keyframeTimestampsSec: number[];
  keyframeSeekTimesSec: number[];
  /** Whether the file's keyframe table was emptied at load because a decoder cannot start on the frames
   * it marks (see keyframesUnstartable), which the GOP card says in place of its figures. */
  keyframesUnstartable: boolean;
  decodeLagSec: number;
  /** Where the file stops being readable, which `duration` is cut short at (see SampleAnalysis). */
  unreadableFromSec: number | null;
  /**
   * How long mediabunny reads the file as running, frames past `unreadableFromSec` and all, where
   * `duration` was cut short of it there; null where it was not. Figures about every frame and byte in
   * the file, such as its bitrates, are taken over this.
   */
  wholeDuration: number | null;
  /** See SampleAnalysis.frameTimesSec. */
  frameTimesSec: number[];
  /** See SampleAnalysis.rawShiftSec. */
  rawShiftSec: number | null;
  /** The id of the video track the tabs read (see chooseVideoTrack), which a trim maps (see
   * buildTrimArgs). */
  videoTrackId: number | null;
  /** The id of the audio track ffmpeg copies when it picks one itself, or null for a file with no
   * audio (see defaultAudioTrackId). */
  audioTrackId: number | null;
  /**
   * Whether the MP4 every encode writes holds that audio as it is (see mp4HoldsAudio), true for a file
   * with none. Where it does not (a MOV's PCM or G.711), every encode turns it into AAC rather than
   * copying it, which ffmpeg refuses to write.
   */
  audioFitsMp4: boolean;
  /**
   * The container a stretch is copied out of the source into ahead of its encodes (see segmentRun's
   * cutSnippets): an MP4 where the video and the audio both fit one, and a MOV where either may not
   * (see cutContainerFor). ffmpeg's MP4 muxer refuses ProRes, DNxHR, PCM, G.711 and more, all of which
   * its MOV muxer takes, and its MOV muxer refuses the Opus and Vorbis an MP4 holds. FLAC goes into
   * neither (the MOV muxer refuses it, and FFmpeg 5.1 writes it into an MP4 only as an experimental
   * feature), so such a file's cuts fail.
   */
  cutContainer: "mp4" | "mov";
  seekResults: SeekResult[] | null;
  reencodeResult: ReencodeResult | null;
}

/**
 * One labelled figure that a card on the page and the Full Analysis document both state, built once
 * by the module that owns the card. `sm` and `info` are the card's hints (the smaller value type and
 * the ⓘ popover); the document applies its own length rule and carries no popovers, so it reads the
 * label and the value alone.
 */
export interface FactRow {
  label: string;
  value: string | number;
  sm?: boolean;
  /** Trusted, author-authored explainer markup. */
  info?: string | null;
}

/** A one-line verdict drawn as a badge, on the page and in the document alike. */
export interface Badge {
  tone: "good" | "bad" | "info";
  text: string;
}

/**
 * One piece of content inside a Full Analysis section. A section is a list of these rather than a
 * single shape, so a section can say a thing the way the tab said it: numbers, then the plot.
 * Every renderer (the document, the Markdown export) handles all five kinds, so adding content to
 * the document is a matter of listing blocks, never of teaching a renderer a new layout.
 */
export type AnalysisBlock =
  | {
      kind: "kv";
      items: [string, string | number][];
      /** Keeps label casing as-is; set for blocks whose labels are container-native tag names. */
      rawLabels?: boolean;
    }
  | ({ kind: "badge" } & Badge)
  | { kind: "code"; lang: string; content: string }
  | {
      kind: "table";
      headers: string[];
      rows: string[][];
      /** What the cells are read by, where the headers cannot say it: set under the table. */
      caption?: string;
    }
  /** A chart, built by whichever tab owns it. Renderers clone it, so a section can be drawn twice. */
  | { kind: "figure"; caption: string; element: Element };

/** One section of the Full Analysis document: a heading and the blocks under it. */
export interface AnalysisSection {
  title: string;
  blocks: AnalysisBlock[];
}

/** One container's entry in the knowledge base; the records themselves are in lib/explainers. */
export interface ContainerInfo {
  /** mediabunny's format name, used as the display value. */
  name: string;
  fullName: string;
  extensions: string;
  /** Trusted, author-authored explainer markup. */
  description: string;
  /** Video codecs the container commonly carries; for audio-only containers, a sentence saying so. */
  video: string;
  audio: string;
  /** Playback/compatibility note. */
  support: string;
}
