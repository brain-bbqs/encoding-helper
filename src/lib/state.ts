// Shared, mutable, single-source-of-truth state objects. Every tab renderer reads and writes these
// directly (no framework/store layer), mirroring the original monolithic script's globals, just typed.

import { DEFAULT_SCALER } from "./cliCommand";
import { abandonEncoderRun } from "./encoderRun";
import {
  DEFAULT_MATRIX_FPS_FRACTIONS,
  DEFAULT_MATRIX_PRESETS,
  DEFAULT_MATRIX_QUALITIES,
  DEFAULT_MATRIX_SCALERS,
  DEFAULT_MATRIX_SCALES,
} from "./qualityMatrix";
import type { AppState, CliState, SampledEncodeState, TrackInfo, VideoInfo } from "./types";

function initialAppState(): AppState {
  return {
    source: null,
    file: null,
    input: null,
    videoTrack: null,
    originalUndecodable: null,
    format: null,
    mimeType: null,
    duration: null,
    tags: null,
    tracks: null,
    fps: null,
    boxes: [],
    faststart: null,
    samples: [],
    declaredVideoBitrate: null,
    gopLengths: [],
    hasBFrames: false,
    keyframeTimestampsSec: [],
    keyframeSeekTimesSec: [],
    keyframesUnstartable: false,
    decodeLagSec: 0,
    unreadableFromSec: null,
    wholeDuration: null,
    frameTimesSec: [],
    rawShiftSec: null,
    videoTrackId: null,
    audioTrackId: null,
    audioFitsMp4: true,
    cutContainer: "mp4",
    seekResults: null,
    reencodeResult: null,
  };
}

/** A new file's matrix starts empty: any earlier sweep's sizes were measured on video that is gone. */
function initialMatrix(): SampledEncodeState["matrix"] {
  return {
    qualities: [...DEFAULT_MATRIX_QUALITIES],
    presets: [...DEFAULT_MATRIX_PRESETS],
    scales: [...DEFAULT_MATRIX_SCALES],
    scalers: [...DEFAULT_MATRIX_SCALERS],
    fpsFractions: [...DEFAULT_MATRIX_FPS_FRACTIONS],
    cells: [],
    segmentStart: 0,
    segmentLength: 5,
    windows: [],
    cli: null,
    running: false,
    selectedKey: null,
  };
}

function initialSampledEncode(matrix: SampledEncodeState["matrix"]): SampledEncodeState {
  return {
    startTime: 0,
    sampleStart: 0,
    // Five stretches of five seconds: 25 seconds spread across the file, which is enough of it for
    // the projection to mean something on a recording whose content varies. It is also 5x the encoding
    // one stretch would cost, which the cut stretches and the core pool are what make affordable.
    duration: 5,
    segments: 5,
    windows: [],
    sampled: [],
    originalSink: null,
    abSegments: [],
    encodedInputs: [],
    encodedSize: null,
    activeCombo: null,
    upscaleSmoothing: false,
    matrix,
  };
}

export const state: AppState = initialAppState();

export const cli: CliState = {
  quality: "medium",
  crf: 25,
  preset: "superfast",
  keyframeInterval: 1.0,
  noBFrames: true,
  pad: true,
  faststart: false,
  audioMode: "copy",
  fps: null,
  scale: 1,
  scaler: DEFAULT_SCALER,
  customScale: 60,
};

export const sampledEncode: SampledEncodeState = initialSampledEncode(initialMatrix());

/** How many times the state has been let go of (see resetState). */
let generation = 0;

/**
 * Which file the state is about, as a number that changes at every file load and Reset. Work that
 * awaits (a load, a seeking run) compares it with the one it started under: once they differ, what
 * it would write belongs to a file that is no longer open, so it writes nothing.
 */
export function stateGeneration(): number {
  return generation;
}

/** Back to the pre-load defaults for everything but the command builder, whose settings are the reader's. */
export function resetState(): void {
  generation++;
  // A run still encoding is stopped first: everything it reads and writes is about to be another
  // file's, or nothing's.
  abandonEncoderRun();
  // Disposed before the references go: an Input holds a decoder and whatever it was reading from,
  // and a page that loads one file after another would otherwise keep every one of them. Nothing
  // still in use reads from it: the A/B window's sink over it goes with sampledEncode below (a frame
  // it was part-way through is cancelled, which its own error handling reports), encodes read the
  // source's bytes rather than this Input, a seeking run stops at the generation bumped above, and
  // the sample picker's preview sink belongs to tabs the next load rebuilds (a preview it was
  // part-way through only reports a missing frame until then).
  state.input?.dispose();
  for (const input of sampledEncode.encodedInputs) input.dispose();
  Object.assign(state, initialAppState());
  Object.assign(sampledEncode.matrix, initialMatrix());
  Object.assign(sampledEncode, initialSampledEncode(sampledEncode.matrix));
}

/** The loaded file's video track, the one the tabs read (listed first among the video tracks, see
 * loadMediabunnyMetadata), or null before a file is open or when it has none. */
export function videoTrackInfo(): TrackInfo | null {
  return state.tracks?.find((t) => t.kind === "video") ?? null;
}

/** The loaded file's audio track, the one ffmpeg copies (listed first among the audio tracks, see
 * loadMediabunnyMetadata), or null before a file is open or when it has none. */
export function audioTrackInfo(): TrackInfo | null {
  return state.tracks?.find((t) => t.kind === "audio") ?? null;
}

/** Basic video-track info shared by the FFmpeg Command Builder and the encoding runs, or null pre-load. */
export function currentVideoInfo(): VideoInfo | null {
  const vt = videoTrackInfo();
  if (!vt || vt.codedWidth == null || vt.codedHeight == null) return null;
  return { fps: state.fps, width: vt.codedWidth, height: vt.codedHeight, audioFitsMp4: state.audioFitsMp4 };
}
