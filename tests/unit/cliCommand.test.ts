import { describe, expect, it } from "vitest";
import { BASE_CLI } from "../fixtures/state";
import {
  buildFfmpegArgs,
  computeGop,
  CRF_MAP,
  describeScale,
  encodedFileName,
  formatCliCommand,
  isDownscale,
  scaledDimensions,
  scaleFilter,
} from "../../src/lib/cliCommand";
import type { CliState, VideoInfo } from "../../src/lib/types";

function baseCli(overrides: Partial<CliState> = {}): CliState {
  return { ...BASE_CLI, ...overrides };
}

const info: VideoInfo = { fps: 30, width: 640, height: 480 };

describe("computeGop", () => {
  it("rounds keyframeInterval * fps to the nearest frame", () => {
    expect(computeGop(baseCli({ keyframeInterval: 2 }), 30)).toBe(60);
  });

  it("is never less than 1 frame", () => {
    expect(computeGop(baseCli({ keyframeInterval: 0.001 }), 1)).toBe(1);
  });
});

describe("buildFfmpegArgs", () => {
  it("maps named quality presets to their CRF value", () => {
    const args = buildFfmpegArgs(baseCli({ quality: "high" }), info);
    expect(args[args.indexOf("-crf") + 1]).toBe(String(CRF_MAP.high));
  });

  it("uses the custom CRF value when quality is 'custom'", () => {
    const args = buildFfmpegArgs(baseCli({ quality: "custom", crf: 19 }), info);
    expect(args[args.indexOf("-crf") + 1]).toBe("19");
  });

  it("omits -bf 0 when B-frames are allowed", () => {
    const args = buildFfmpegArgs(baseCli({ noBFrames: false }), info);
    expect(args).not.toContain("-bf");
  });

  it("includes the padding filter only when pad is enabled", () => {
    expect(buildFfmpegArgs(baseCli({ pad: true }), info)).toContain("-vf");
    expect(buildFfmpegArgs(baseCli({ pad: false }), info)).not.toContain("-vf");
  });

  it("scales with lanczos when a fraction of the source resolution is asked for", () => {
    const args = buildFfmpegArgs(baseCli({ scale: 0.5 }), info);
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=trunc(iw*0.5/2)*2:-2:flags=lanczos");
  });

  it("resamples with the kernel the scaler field picked", () => {
    const args = buildFfmpegArgs(baseCli({ scale: 0.25, scaler: "bicubic" }), info);
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=trunc(iw*0.25/2)*2:-2:flags=bicubic");
  });

  // The kernel only resamples something when there is a downscale to resample, so at full
  // resolution it must not reach the command at all.
  it("keeps the scaler out of the command at full resolution", () => {
    const args = buildFfmpegArgs(baseCli({ scale: 1, pad: true, scaler: "bicubic" }), info);
    expect(args.join(" ")).not.toContain("bicubic");
  });

  it("leaves the resolution alone at scale 1", () => {
    const args = buildFfmpegArgs(baseCli({ scale: 1, pad: false }), info);
    expect(args).not.toContain("-vf");
  });

  // scale's `-2` already lands on even dimensions, so padding after it would be a no-op, and a
  // second -vf would silently replace the first rather than adding to it.
  it("replaces the pad with the scale rather than emitting -vf twice", () => {
    const args = buildFfmpegArgs(baseCli({ scale: 0.5, pad: true }), info);
    expect(args.filter((a) => a === "-vf")).toHaveLength(1);
    expect(args[args.indexOf("-vf") + 1]).toBe("scale=trunc(iw*0.5/2)*2:-2:flags=lanczos");
  });

  it("includes +faststart only when faststart is enabled", () => {
    const args = buildFfmpegArgs(baseCli({ faststart: true }), info);
    expect(args[args.indexOf("-movflags") + 1]).toBe("+faststart");
  });

  it("strips audio with -an when audioMode is 'strip'", () => {
    const args = buildFfmpegArgs(baseCli({ audioMode: "strip" }), info);
    expect(args).toContain("-an");
    expect(args).not.toContain("-c:a");
  });

  it("copies audio with -c:a copy when audioMode is 'copy'", () => {
    const args = buildFfmpegArgs(baseCli({ audioMode: "copy" }), info);
    expect(args[args.indexOf("-c:a") + 1]).toBe("copy");
  });

  // With no rate from the field or the file, the GOP is sized for the 30 fps a source usually is.
  it("assumes 30 fps for the GOP when neither the field nor the file gives a rate", () => {
    const args = buildFfmpegArgs(baseCli({ fps: null, keyframeInterval: 2 }), {
      ...info,
      fps: null,
    });
    expect(args[args.indexOf("-g") + 1]).toBe("60");
  });

  // Output frame k of a typed rate N stands for the instant k/N, and the frame on screen then is the
  // latest source frame that started at or before it. The fps filter's round=up picks exactly that
  // one; its default rounding picks one starting up to half an output frame later, and an output -r
  // keeps every frame until it has fallen more than a frame behind (50 fps taken to 25 showed the
  // frame three before the one on screen).
  it("samples a typed rate with an fps filter that keeps the frame on screen at each instant", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 24, pad: false }), info);
    expect(args[args.indexOf("-vf") + 1]).toBe("fps=24:round=up");
  });

  it("passes a fractional rate to the filter as it was given", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 14.985, pad: false }), info);
    expect(args[args.indexOf("-vf") + 1]).toBe("fps=14.985:round=up");
  });

  it("never asks for the rate with -r", () => {
    expect(buildFfmpegArgs(baseCli({ fps: 24 }), info)).not.toContain("-r");
    expect(buildFfmpegArgs(baseCli({ fps: null }), info)).not.toContain("-r");
  });

  it("leaves the frame rate alone when none is set", () => {
    expect(buildFfmpegArgs(baseCli({ fps: null }), info).join(" ")).not.toContain("fps=");
  });

  // Ahead of the scale or the pad, in the same -vf: a second -vf would replace the first rather than
  // add to it, and a frame the rate drops is then never scaled.
  it.each([
    { scale: 0.5, pad: true, rest: "scale=trunc(iw*0.5/2)*2:-2:flags=lanczos" },
    { scale: 1, pad: true, rest: "pad=ceil(iw/2)*2:ceil(ih/2)*2" },
  ])("puts the rate ahead of $rest in the one -vf", ({ scale, pad, rest }) => {
    const args = buildFfmpegArgs(baseCli({ fps: 25, scale, pad }), info);
    expect(args.filter((a) => a === "-vf")).toHaveLength(1);
    expect(args[args.indexOf("-vf") + 1]).toBe(`fps=25:round=up,${rest}`);
  });

  // A stretch copy-cut out of the source can have its video start after zero; the sampled encodes
  // of one move it back first, so the rate is counted from the stretch's first frame.
  it("starts the video at zero ahead of every other filter when asked to", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 25, scale: 0.5 }), info, "snip.mp4", "out.mp4", {
      startVideoAtZero: true,
    });
    expect(args.filter((a) => a === "-vf")).toHaveLength(1);
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "setpts=PTS-STARTPTS,fps=25:round=up,scale=trunc(iw*0.5/2)*2:-2:flags=lanczos",
    );
  });

  it("starts the video at zero even when nothing else filters it", () => {
    const args = buildFfmpegArgs(baseCli({ pad: false }), info, "snip.mp4", "out.mp4", { startVideoAtZero: true });
    expect(args[args.indexOf("-vf") + 1]).toBe("setpts=PTS-STARTPTS");
  });

  // The command shown and the whole-file encode run on the source itself, whose timestamps are its own.
  it.each([{}, { startVideoAtZero: false }])("leaves the video's timestamps alone otherwise (%o)", (options) => {
    const args = buildFfmpegArgs(baseCli({ fps: 25 }), info, "in.mp4", "out.mp4", options);
    expect(args[args.indexOf("-vf") + 1]).toBe("fps=25:round=up,pad=ceil(iw/2)*2:ceil(ih/2)*2");
    expect(buildFfmpegArgs(baseCli({ fps: 25 }), info).join(" ")).not.toContain("setpts");
  });

  // The encoder sees frames at the typed rate, so the keyframe interval is counted in those.
  it("sizes the GOP for the typed rate", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 24, keyframeInterval: 2 }), info);
    expect(args[args.indexOf("-g") + 1]).toBe("48");
    expect(args[args.indexOf("-keyint_min") + 1]).toBe("48");
  });

  it("uses provided input/output names, falling back to defaults", () => {
    expect(buildFfmpegArgs(baseCli(), info, "custom-in.mp4", "custom-out.mp4")).toEqual(
      expect.arrayContaining(["custom-in.mp4", "custom-out.mp4"]),
    );
    const defaults = buildFfmpegArgs(baseCli(), info);
    expect(defaults).toContain("in.mp4");
    expect(defaults).toContain("video-reencoded.mp4");
  });
});

describe("encodedFileName", () => {
  // The verb is the whole point of the name: an MP4 that comes back an MP4 was reencoded, and
  // anything else changed container on the way, which is a transcode.
  it("names the file for the operation the source is going through", () => {
    expect(encodedFileName("MP4")).toBe("video-reencoded.mp4");
    expect(encodedFileName("MOV")).toBe("video-transcoded.mp4");
    expect(encodedFileName(null)).toBe("video-transcoded.mp4");
  });

  it("keeps the source's own name where there is one", () => {
    expect(encodedFileName("MP4", "cage-4-2026-08-30")).toBe("cage-4-2026-08-30-reencoded.mp4");
  });
});

describe("isDownscale", () => {
  it("is true only for a fraction below the source's resolution", () => {
    expect(isDownscale(0.5)).toBe(true);
    expect(isDownscale(1)).toBe(false);
  });

  it("rejects values a field could produce but the filter could not use", () => {
    expect(isDownscale(0)).toBe(false);
    expect(isDownscale(-0.5)).toBe(false);
    expect(isDownscale(NaN)).toBe(false);
    expect(isDownscale(2)).toBe(false);
  });
});

describe("scaleFilter", () => {
  it("scales with lanczos and leaves the height to -2", () => {
    expect(scaleFilter(0.5)).toBe("scale=trunc(iw*0.5/2)*2:-2:flags=lanczos");
  });

  it("passes the picked kernel through as flags=", () => {
    expect(scaleFilter(0.5, "bicubic")).toBe("scale=trunc(iw*0.5/2)*2:-2:flags=bicubic");
  });
});

describe("scaledDimensions", () => {
  it("leaves the source alone at full resolution", () => {
    expect(scaledDimensions(1920, 1080, 1)).toEqual({ width: 1920, height: 1080 });
  });

  it("halves both dimensions and keeps the aspect ratio", () => {
    expect(scaledDimensions(1920, 1080, 0.5)).toEqual({ width: 960, height: 540 });
    expect(scaledDimensions(640, 480, 0.25)).toEqual({ width: 160, height: 120 });
  });

  it("lands on even dimensions from an odd source, as yuv420p needs", () => {
    const { width, height } = scaledDimensions(1919, 1081, 0.75);
    expect(width % 2).toBe(0);
    expect(height % 2).toBe(0);
  });

  it("never scales a tiny source below a 2×2 frame", () => {
    expect(scaledDimensions(4, 4, 0.25)).toEqual({ width: 2, height: 2 });
  });
});

describe("describeScale", () => {
  it("names the source and the size each fraction comes out at", () => {
    expect(describeScale(1, { width: 640, height: 480 })).toBe("Source (100%) (640×480)");
    expect(describeScale(0.5, { width: 640, height: 480 })).toBe("50% (320×240)");
  });

  it("falls back to the bare fraction with no file loaded", () => {
    expect(describeScale(0.5, null)).toBe("50%");
  });
});

describe("formatCliCommand", () => {
  it("prefixes the command with 'ffmpeg'", () => {
    expect(formatCliCommand(["-y", "-i", "in.mp4", "out.mp4"]).startsWith("ffmpeg")).toBe(true);
  });

  it("quotes tokens containing whitespace", () => {
    const formatted = formatCliCommand(["-i", "my video.mp4", "out.mp4"]);
    expect(formatted).toContain('"my video.mp4"');
  });

  it("does not append a trailing line-continuation after the last token", () => {
    const formatted = formatCliCommand(["-i", "in.mp4", "out.mp4"]);
    const lines = formatted.split("\n");
    expect(lines[lines.length - 1].endsWith("\\")).toBe(false);
  });

  // With no arguments the loop never flushes a line, so the bare command still has to come out.
  it("prints the bare command for an empty argument list", () => {
    expect(formatCliCommand([])).toBe("ffmpeg");
  });

  it("escapes quotes and backslashes inside a quoted token", () => {
    expect(formatCliCommand(['say "hi"\\now'])).toBe('ffmpeg "say \\"hi\\"\\\\now"');
  });
});
