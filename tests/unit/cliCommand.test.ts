import { describe, expect, it } from "vitest";
import { frameTimes } from "../fixtures/samples";
import { BASE_CLI } from "../fixtures/state";
import {
  buildCutArgs,
  buildFfmpegArgs,
  buildTrimArgs,
  computeGop,
  CRF_MAP,
  describeScale,
  encodedFileName,
  formatCliCommand,
  isDownscale,
  samplingLeadSeconds,
  scaledDimensions,
  scaleFilter,
  type CutTimeline,
  ffmpegSeconds,
  type TrimTimeline,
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

// An eighth of a source frame: clear of timestamps rounded to the millisecond or jittered by a couple,
// and of the quarter and the sixth of a frame that 30 fps taken to 24, or 25 taken to 30, leaves
// between an output instant and the next source frame.
describe("samplingLeadSeconds", () => {
  it.each([
    { label: "30 fps", fps: 30, lead: 0.004167 },
    { label: "50 fps", fps: 50, lead: 0.0025 },
    { label: "29.97 fps", fps: 30000 / 1001, lead: 0.004171 },
    { label: "an unknown rate, taken as 30 fps", fps: null, lead: 0.004167 },
  ])("is an eighth of a frame of $label", ({ fps, lead }) => {
    expect(samplingLeadSeconds(fps, null)).toBe(lead);
  });

  // A lead of a whole typed frame or more moves the first source frame before zero, and the encode
  // then starts a frame or more later than the A/B pairs it: a 30 fps source typed 240, at a lead of
  // an eighth of its own frame, paired 59 of 480 frames with the source frame after the one shown.
  it.each([
    { label: "30 fps typed 24, the source's", fps: 30, typed: 24, lead: 0.004167 },
    { label: "30 fps typed 240, the typed one's", fps: 30, typed: 240, lead: 0.000521 },
    { label: "3 fps typed 30, the typed one's", fps: 3, typed: 30, lead: 0.004167 },
    { label: "an unknown rate typed 240, the typed one's", fps: null, typed: 240, lead: 0.000521 },
  ])("is an eighth of a frame of the faster of the source's rate and a typed one: $label", ({ fps, typed, lead }) => {
    expect(samplingLeadSeconds(fps, typed)).toBe(lead);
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

  // The output is an MP4, which cannot hold the PCM a MOV can (see mp4HoldsAudio): copied as it is,
  // every encode of such a file failed. AAC at ffmpeg's own rate is what an MP4's audio usually is.
  it("encodes the audio to AAC where an MP4 cannot hold it as it is", () => {
    const args = buildFfmpegArgs(baseCli({ audioMode: "copy" }), { ...info, audioFitsMp4: false });
    expect(args.slice(-3)).toEqual(["-c:a", "aac", "video-reencoded.mp4"]);
    expect(buildFfmpegArgs(baseCli({ audioMode: "copy" }), { ...info, audioFitsMp4: true }).slice(-3)).toEqual([
      "-c:a",
      "copy",
      "video-reencoded.mp4",
    ]);
  });

  it("strips audio an MP4 cannot hold as it strips any", () => {
    const args = buildFfmpegArgs(baseCli({ audioMode: "strip" }), { ...info, audioFitsMp4: false });
    expect(args).toContain("-an");
    expect(args).not.toContain("-c:a");
  });

  // With no rate from the field or the file, the GOP is sized for the 30 fps a source usually is.
  it("assumes 30 fps for the GOP when neither the field nor the file gives a rate", () => {
    const args = buildFfmpegArgs(baseCli({ fps: null, keyframeInterval: 2 }), {
      ...info,
      fps: null,
    });
    expect(args[args.indexOf("-g") + 1]).toBe("60");
  });

  // Output frame k of a typed rate N stands for the instant k/N, and shows the latest source frame
  // that started at or before that instant plus samplingLeadSeconds: the frame on screen just after
  // it, where the A/B window reads the original. The fps filter's round=up keeps exactly the latest
  // frame started by each instant, so every frame is first moved the lead earlier. Without the lead a
  // source whose timestamps are rounded to the millisecond (frame 2 of 30 fps at 67ms, just past
  // 1/15s) gave every other output frame of 15 fps the frame before. Its default rounding picks one
  // starting up to half an output frame later, and an output -r keeps every frame until it has
  // fallen more than a frame behind (50 fps taken to 25 showed the frame three before). settb=AVTB
  // is there because setpts truncates to a whole tick of the time base it is given, and a source
  // timed in thirtieths of a second would then lose a whole frame rather than the lead.
  it("samples a typed rate a lead after each instant with an fps filter", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 24, pad: false }), info);
    expect(args[args.indexOf("-vf") + 1]).toBe("settb=AVTB,setpts=PTS-0.004167/TB,fps=24:round=up");
  });

  it("takes the lead from the source's own rate, or from 30 fps when that is not known", () => {
    const at50 = buildFfmpegArgs(baseCli({ fps: 25, pad: false }), { ...info, fps: 50 });
    expect(at50[at50.indexOf("-vf") + 1]).toBe("settb=AVTB,setpts=PTS-0.0025/TB,fps=25:round=up");
    const unknown = buildFfmpegArgs(baseCli({ fps: 25, pad: false }), { ...info, fps: null });
    expect(unknown[unknown.indexOf("-vf") + 1]).toBe("settb=AVTB,setpts=PTS-0.004167/TB,fps=25:round=up");
  });

  // An eighth of a 30 fps frame is a whole frame at 240, which put the first source frame at -1/240s
  // and the encode a frame behind where the A/B reads the original.
  it("keeps the lead under one output frame at a typed rate eight times the source's", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 240, pad: false }), info);
    expect(args[args.indexOf("-vf") + 1]).toBe("settb=AVTB,setpts=PTS-0.000521/TB,fps=240:round=up");
  });

  it("passes a fractional rate to the filter as it was given", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 14.985, pad: false }), info);
    expect(args[args.indexOf("-vf") + 1]).toBe("settb=AVTB,setpts=PTS-0.004167/TB,fps=14.985:round=up");
  });

  it("never asks for the rate with -r", () => {
    expect(buildFfmpegArgs(baseCli({ fps: 24 }), info)).not.toContain("-r");
    expect(buildFfmpegArgs(baseCli({ fps: null }), info)).not.toContain("-r");
  });

  // Re-encoded at the source's own rate, every frame is kept, so there is nothing to sample a lead
  // after.
  it("leaves the frame rate and the timestamps alone when none is set", () => {
    const command = buildFfmpegArgs(baseCli({ fps: null }), info).join(" ");
    expect(command).not.toContain("fps=");
    expect(command).not.toContain("setpts");
    expect(command).not.toContain("settb");
  });

  // Ahead of the scale or the pad, in the same -vf: a second -vf would replace the first rather than
  // add to it, and a frame the rate drops is then never scaled.
  it.each([
    { scale: 0.5, pad: true, rest: "scale=trunc(iw*0.5/2)*2:-2:flags=lanczos" },
    { scale: 1, pad: true, rest: "pad=ceil(iw/2)*2:ceil(ih/2)*2" },
  ])("puts the rate ahead of $rest in the one -vf", ({ scale, pad, rest }) => {
    const args = buildFfmpegArgs(baseCli({ fps: 25, scale, pad }), info);
    expect(args.filter((a) => a === "-vf")).toHaveLength(1);
    expect(args[args.indexOf("-vf") + 1]).toBe(`settb=AVTB,setpts=PTS-0.004167/TB,fps=25:round=up,${rest}`);
  });

  // A stretch copy-cut out of the source can have its video start after zero; the sampled encodes
  // of one move it back first, in the same setpts as the lead, so the rate is counted from the
  // stretch's first frame.
  it("starts the video at zero with the lead, ahead of the rate, when asked to", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 25, scale: 0.5 }), info, "snip.mp4", "out.mp4", {
      startVideoAtZero: true,
    });
    expect(args.filter((a) => a === "-vf")).toHaveLength(1);
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "settb=AVTB,setpts=PTS-STARTPTS-0.004167/TB,fps=25:round=up,scale=trunc(iw*0.5/2)*2:-2:flags=lanczos",
    );
  });

  // The cut holds frames shown after the stretch's end (the P-frame a B-frame file decodes ahead of
  // the B-frames before it, and whatever a decode lag ran it on by); an encode at a constant rate
  // filled the frames missing among them with repeats, which the A/B window played past the stretch.
  it("stops a cut stretch's encode at the stretch's length, right after its filters", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 25 }), info, "snip.mp4", "out.mp4", {
      startVideoAtZero: true,
      stretchSeconds: 2,
    });
    expect(args.slice(args.indexOf("-vf") + 2, args.indexOf("-vf") + 4)).toEqual(["-t", "2"]);
    expect(args.filter((a) => a === "-t")).toHaveLength(1);
    expect(args.at(-1)).toBe("out.mp4");
  });

  // The command shown and the whole-file encode run to the end of the source, and a stretch trimmed
  // out of the whole video carries its own -t (see segmentRun's encodeSegment).
  it.each([
    { label: "none given", options: undefined },
    { label: "the video moved to zero alone", options: { startVideoAtZero: true } },
  ])("leaves the encode's length alone otherwise ($label)", ({ options }) => {
    expect(buildFfmpegArgs(baseCli(), info, "in.mp4", "out.mp4", options)).not.toContain("-t");
  });

  // ffmpeg counts the frames its decoder hands over, so dropping a number of them starts the video on
  // that frame whatever timestamps they carry; ahead of every other filter, so the rate and the
  // rebase to zero start from it.
  it("drops the frames ahead of the first one asked for, before any other filter", () => {
    const args = buildFfmpegArgs(baseCli({ fps: 15, scale: 0.5 }), info, "in.mp4", "out.mp4", {
      startVideoAtZero: true,
      firstFrame: 45,
    });
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "trim=start_frame=45,settb=AVTB,setpts=PTS-STARTPTS-0.004167/TB,fps=15:round=up,scale=trunc(iw*0.5/2)*2:-2:flags=lanczos",
    );
    // From the first frame too, which still says where the trim is.
    const fromFirst = buildFfmpegArgs(baseCli({ pad: false }), info, "in.mp4", "out.mp4", { firstFrame: 0 });
    expect(fromFirst[fromFirst.indexOf("-vf") + 1]).toBe("trim=start_frame=0");
  });

  // A stretch's length can come out of arithmetic as a number String() writes in exponent form,
  // which ffmpeg refuses as an option value.
  it("writes the stretch's length in a form ffmpeg reads", () => {
    const args = buildFfmpegArgs(baseCli(), info, "in.mp4", "out.mp4", { stretchSeconds: 1e-7 });
    expect(args[args.indexOf("-t") + 1]).toBe("0.000000");
  });

  it("starts the video at zero even when nothing else filters it", () => {
    const args = buildFfmpegArgs(baseCli({ pad: false }), info, "snip.mp4", "out.mp4", { startVideoAtZero: true });
    expect(args[args.indexOf("-vf") + 1]).toBe("setpts=PTS-STARTPTS");
  });

  // The command shown and the whole-file encode run on the source itself, whose timestamps are its
  // own: only the lead moves them.
  it.each([
    { label: "none given", options: undefined },
    { label: "false", options: { startVideoAtZero: false } },
  ])("starts the video where the source does otherwise ($label)", ({ options }) => {
    const args = buildFfmpegArgs(baseCli({ fps: 25 }), info, "in.mp4", "out.mp4", options);
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "settb=AVTB,setpts=PTS-0.004167/TB,fps=25:round=up,pad=ceil(iw/2)*2:ceil(ih/2)*2",
    );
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

describe("buildCutArgs", () => {
  /** The file's keyframes as the cut reads them: where each is shown, the times ffmpeg's seek finds
   * them by (their own unless given), how much later than it is shown a frame can be decoded, and how
   * far ahead the file's raw clock runs where its edit list is ignored (null where it is not); and the
   * tracks a cut with the list ignored maps, video 1 and audio 2. */
  function timeline(
    keyframes: number[],
    seekTimes = keyframes,
    decodeLagSec = 0,
    rawShiftSec: number | null = null,
  ): CutTimeline {
    return {
      keyframeTimestampsSec: keyframes,
      keyframeSeekTimesSec: seekTimes,
      decodeLagSec,
      rawShiftSec,
      videoTrackId: 1,
      audioTrackId: 2,
    };
  }

  /** Where the cut of `window` seeks to and how long it runs for, given the file's keyframes and the
   * times ffmpeg's seek finds them by, which are the keyframes' own unless given. */
  function seekAndLength(
    window: { startSeconds: number; seconds: number },
    keyframes: number[],
    seekTimes = keyframes,
    decodeLagSec = 0,
    rawShiftSec: number | null = null,
  ): string[] {
    const args = buildCutArgs(window, timeline(keyframes, seekTimes, decodeLagSec, rawShiftSec), "in.mp4", "cut.mp4");
    return [args[args.indexOf("-ss") + 1], args[args.indexOf("-t") + 1]];
  }

  it("copies the stretch out without decoding it, seeking ahead of the input on the file's own clock", () => {
    const keyframes = [0, 2, 4, 6, 8, 10];
    expect(buildCutArgs({ startSeconds: 6, seconds: 2 }, timeline(keyframes), "in.mp4", "cut.mp4")).toEqual([
      "-y",
      "-seek_timestamp",
      "1",
      "-ss",
      "7",
      "-i",
      "in.mp4",
      "-t",
      "1",
      "-c",
      "copy",
      "-avoid_negative_ts",
      "make_zero",
      "cut.mp4",
    ]);
  });

  // ffmpeg goes back to the keyframe from a seek anywhere in its GOP and the copy keeps every packet
  // from there on, so a seek part-way in cuts what one on the keyframe would; on a file whose edit
  // list starts part-way into a GOP, a seek on the keyframe was taken a whole GOP back.
  it("seeks half way to the next keyframe, and ends the cut where the stretch ends", () => {
    expect(seekAndLength({ startSeconds: 12, seconds: 4 }, [0, 3, 6, 9, 12, 15])).toEqual(["13.5", "2.5"]);
    expect(seekAndLength({ startSeconds: 1.5, seconds: 2 }, [-1.5, 1.5, 2.5])).toEqual(["2", "1.5"]);
  });

  it("goes no further than half way into the stretch when the next keyframe is beyond it, or there is none", () => {
    expect(seekAndLength({ startSeconds: 0, seconds: 2 }, [0, 10])).toEqual(["1", "1"]);
    expect(seekAndLength({ startSeconds: 10, seconds: 3 }, [0, 10])).toEqual(["11.5", "1.5"]);
  });

  // A B-frame file without an edit list: each keyframe is decoded two frames (at 30 fps) before it is
  // shown, and ffmpeg's seek finds it by that, so a seek a frame and a half past this one, as half way
  // to the next by when they are shown would be, already finds the next one, three frames on.
  it("seeks half way between the times ffmpeg's seek finds the keyframe and the next one by", () => {
    expect(seekAndLength({ startSeconds: 2.0667, seconds: 2 }, [0.0667, 2.0667, 2.1667], [0, 2, 2.1])).toEqual([
      "2.05",
      "2.0167",
    ]);
    // Short by as much as the seek is, so the cut still ends where the stretch does: at 2.0667.
    expect(seekAndLength({ startSeconds: 0.0667, seconds: 2 }, [0.0667, 2.0667, 2.1667], [0, 2, 2.1])).toEqual([
      "1",
      "1.0667",
    ]);
  });

  // A fragmented file written with negative composition offsets decodes some frames after they are
  // shown, and a stream copy stops at the first packet decoded at or after its end: ended at the
  // stretch's end, the cut lost the frame shown last inside it. The seek stays where it was.
  it("runs the cut on past the stretch's end by how much later than it is shown a frame is decoded", () => {
    expect(seekAndLength({ startSeconds: 6, seconds: 2 }, [0, 2, 4, 6, 8, 10], undefined, 2 / 30)).toEqual([
      "7",
      String(8 + 2 / 30 - 7),
    ]);
  });

  // A list ffmpeg plays otherwise than mediabunny (several edits, another rate, one ending early): the
  // video is read with its list ignored, every frame at its own time, which runs ahead of mediabunny's
  // by the edit mediabunny reads. The seek moves onto that raw clock; the cut's length, counted from
  // the seek, stays as it was. The audio is read again under its own list, seeked to the stretch's
  // start: a trim that QuickTime or AVFoundation passes through starts the video's media at the
  // keyframe before the trim point and the audio's at the trim point, so on the video's raw clock the
  // audio ends that much early, and stretches near the end were cut with little or none of it. The
  // audio is moved onto the seek's clock, so both start where they did in a single reading.
  it("reads the video of a file whose edit list ffmpeg plays otherwise on its raw clock, the audio under its list", () => {
    const keyframes = [0, 2, 4, 6, 8, 10];
    const shift = 1024 / 15360;
    expect(
      buildCutArgs({ startSeconds: 6, seconds: 2 }, timeline(keyframes, keyframes, 0, shift), "in.mp4", "cut.mp4"),
    ).toEqual([
      "-y",
      "-ignore_editlist",
      "1",
      "-seek_timestamp",
      "1",
      "-ss",
      String(7 + shift),
      "-i",
      "in.mp4",
      "-seek2any",
      "1",
      "-seek_timestamp",
      "1",
      "-ss",
      "6",
      "-itsoffset",
      "-1",
      "-i",
      "in.mp4",
      "-map",
      "0:#1",
      "-map",
      "1:#2?",
      "-t",
      "1",
      "-c",
      "copy",
      "-avoid_negative_ts",
      "make_zero",
      "cut.mp4",
    ]);
    // A clock behind mediabunny's, where an empty edit holds the video back further than the edit
    // starts it, and the file's raw clock itself, where mediabunny ignores a list at another rate.
    expect(seekAndLength({ startSeconds: 6, seconds: 2 }, keyframes, keyframes, 0, -0.25)).toEqual(["6.75", "1"]);
    const unmoved = buildCutArgs({ startSeconds: 6, seconds: 2 }, timeline(keyframes, keyframes, 0, 0), "a", "b");
    expect(unmoved.slice(0, 7)).toEqual(["-y", "-ignore_editlist", "1", "-seek_timestamp", "1", "-ss", "7"]);
  });

  it("reads such a file once, mapping its video alone, where it has no audio to copy", () => {
    const flagged = { ...timeline([0, 2, 4, 6], undefined, 0, 0.5), audioTrackId: null };
    expect(buildCutArgs({ startSeconds: 2, seconds: 2 }, flagged, "in.mp4", "cut.mp4")).toEqual([
      "-y",
      "-ignore_editlist",
      "1",
      "-seek_timestamp",
      "1",
      "-ss",
      "3.5",
      "-i",
      "in.mp4",
      "-map",
      "0:#1",
      "-t",
      "1",
      "-c",
      "copy",
      "-avoid_negative_ts",
      "make_zero",
      "cut.mp4",
    ]);
  });

  it("maps the first video stream of such a file where its track id is not known", () => {
    const flagged = { ...timeline([0, 2, 4, 6], undefined, 0, 0.5), videoTrackId: null };
    const args = buildCutArgs({ startSeconds: 2, seconds: 2 }, flagged, "in.mp4", "cut.mp4");
    expect(args.slice(args.indexOf("-map"), args.indexOf("-map") + 4)).toEqual(["-map", "0:v:0", "-map", "1:#2?"]);
  });

  it("takes the keyframes' own times where the file gives no times for its seek", () => {
    expect(seekAndLength({ startSeconds: 2, seconds: 2 }, [0, 2, 2.2], [])).toEqual(["2.1", "1.9"]);
  });

  // Stretches always start on a keyframe (see snapToKeyframe), so this is only the backstop: a seek
  // on the start keeps the stretch in the cut, from whatever keyframe ffmpeg goes back to.
  it("seeks to the stretch's own start when it is not one of the keyframes", () => {
    expect(seekAndLength({ startSeconds: 5, seconds: 2 }, [0, 10])).toEqual(["5", "2"]);
  });

  // Half way between -0.3 and 0.1 + 0.2 comes out of the arithmetic as 2.8e-17, which String() writes
  // in exponent form and ffmpeg refuses as a time.
  it("writes a seek a hair off zero in a form ffmpeg reads", () => {
    expect(seekAndLength({ startSeconds: 0, seconds: 2 }, [0, 0.3], [-0.3, 0.1 + 0.2])[0]).toBe("0.000000");
    // And the audio's offset from it, where the audio is read again.
    const flagged = timeline([0, 0.3], [-0.3, 0.1 + 0.2], 0, 0);
    const args = buildCutArgs({ startSeconds: 0, seconds: 2 }, flagged, "in.mp4", "cut.mp4");
    expect(args[args.indexOf("-itsoffset") + 1]).toBe("-0.000000");
  });
});

describe("ffmpegSeconds", () => {
  it("writes seconds as they are when ffmpeg can read them so", () => {
    expect(ffmpegSeconds(2)).toBe("2");
    expect(ffmpegSeconds(0.23333333333333334)).toBe("0.23333333333333334");
    expect(ffmpegSeconds(-1.5)).toBe("-1.5");
  });

  // ffmpeg's time parser reads digits, a point and digits, and keeps microseconds.
  it("writes a number String() would put in exponent form to the microsecond", () => {
    expect(ffmpegSeconds(4.440892098500626e-16)).toBe("0.000000");
    expect(ffmpegSeconds(-2.5e-7)).toBe("-0.000000");
    expect(ffmpegSeconds(9.5e-7)).toBe("0.000001");
    expect(ffmpegSeconds(1.25e-5)).toBe("0.0000125");
  });
});

describe("buildTrimArgs", () => {
  /** 20 s of 30 fps frames, and the tracks a trim maps: video 1, audio 2. */
  const FRAMES = frameTimes(600);
  function timeline(over: Partial<TrimTimeline> = {}): TrimTimeline {
    return { frameTimesSec: FRAMES, videoTrackId: 1, audioTrackId: 2, ...over };
  }

  // The whole file decoded from its first frame with its edit list ignored, the frames ahead of the
  // stretch dropped by their count, the video moved to zero and stopped at the stretch's length. The
  // audio a copy keeps comes from a second reading of the same file, seeked to the stretch.
  it("trims a stretch out of the whole video by its frames, its audio from a second, seeked reading", () => {
    expect(buildTrimArgs(baseCli(), info, { startSeconds: 6, seconds: 2 }, timeline(), "et_in.mp4", "out.mp4")).toEqual(
      [
        "-y",
        "-ignore_editlist",
        "1",
        "-i",
        "et_in.mp4",
        "-seek2any",
        "1",
        "-seek_timestamp",
        "1",
        "-ss",
        "6",
        "-i",
        "et_in.mp4",
        "-map",
        "0:#1",
        "-map",
        "1:#2?",
        "-c:v",
        "libx264",
        "-crf",
        "25",
        "-preset",
        "superfast",
        "-g",
        "30",
        "-keyint_min",
        "30",
        "-sc_threshold",
        "0",
        "-bf",
        "0",
        "-pix_fmt",
        "yuv420p",
        "-vf",
        "trim=start_frame=180,setpts=PTS-STARTPTS,pad=ceil(iw/2)*2:ceil(ih/2)*2",
        "-t",
        "2",
        "-c:a",
        "copy",
        "out.mp4",
      ],
    );
  });

  it("counts the frames up to the one on screen at the stretch's start", () => {
    const vf = (startSeconds: number, frameTimesSec = FRAMES): string => {
      const args = buildTrimArgs(baseCli(), info, { startSeconds, seconds: 2 }, timeline({ frameTimesSec }), "a", "b");
      return args[args.indexOf("-vf") + 1].split(",")[0];
    };
    expect(vf(0)).toBe("trim=start_frame=0");
    expect(vf(6.01)).toBe("trim=start_frame=180");
    // Frames ffmpeg decodes before zero, which a copy trimmed part-way into a GOP keeps, count too.
    expect(vf(0, [-0.1, -0.05, 0, 0.05])).toBe("trim=start_frame=2");
    // A start before every frame drops none.
    expect(vf(0, [0.02, 0.07])).toBe("trim=start_frame=0");
  });

  it("drops the frames at a typed rate and a scale before rating, rebasing or scaling them", () => {
    const args = buildTrimArgs(
      baseCli({ fps: 7.5, scale: 0.5 }),
      info,
      { startSeconds: 1, seconds: 3 },
      timeline(),
      "a",
      "b",
    );
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "trim=start_frame=30,settb=AVTB,setpts=PTS-STARTPTS-0.004167/TB,fps=7.5:round=up,scale=trunc(iw*0.5/2)*2:-2:flags=lanczos",
    );
    expect(args.filter((a) => a === "-t")).toEqual(["-t"]);
    expect(args[args.indexOf("-t") + 1]).toBe("3");
  });

  it("encodes the stretch's audio to AAC where an MP4 cannot hold it as it is", () => {
    const args = buildTrimArgs(
      baseCli(),
      { ...info, audioFitsMp4: false },
      { startSeconds: 6, seconds: 2 },
      timeline(),
      "a",
      "b",
    );
    expect(args.slice(-3)).toEqual(["-c:a", "aac", "b"]);
    expect(args.filter((a) => a === "-i")).toHaveLength(2);
  });

  // Nothing of the audio is kept, so there is nothing to read it from.
  it("reads the file once when the audio is stripped, or there is none to copy", () => {
    for (const [cli, over] of [
      [baseCli({ audioMode: "strip" }), {}],
      [baseCli(), { audioTrackId: null }],
    ] as const) {
      const args = buildTrimArgs(cli, info, { startSeconds: 6, seconds: 2 }, timeline(over), "a", "b");
      expect(args.slice(0, 7)).toEqual(["-y", "-ignore_editlist", "1", "-i", "a", "-map", "0:#1"]);
      expect(args.filter((a) => a === "-i")).toHaveLength(1);
    }
  });

  it("maps the first video and audio streams where the file's track ids are not known", () => {
    const args = buildTrimArgs(
      baseCli(),
      info,
      { startSeconds: 6, seconds: 2 },
      timeline({ videoTrackId: null }),
      "a",
      "b",
    );
    expect(args.slice(args.indexOf("-map"), args.indexOf("-map") + 4)).toEqual(["-map", "0:v:0", "-map", "1:#2?"]);
  });

  it("writes the audio's seek in a form ffmpeg reads", () => {
    const args = buildTrimArgs(baseCli(), info, { startSeconds: 4e-16, seconds: 2 }, timeline(), "a", "b");
    expect(args[args.indexOf("-ss") + 1]).toBe("0.000000");
  });

  // Two frames at one time leave no count to trim by (see framesDecodedFrom), so the stretch is
  // trimmed by time, as every keyframe-less stretch was before frames were counted.
  it("trims by time where there are no frames to count", () => {
    const args = buildTrimArgs(
      baseCli({ fps: 15 }),
      info,
      { startSeconds: 6, seconds: 2 },
      timeline({ frameTimesSec: [] }),
      "a",
      "b",
    );
    expect(args.slice(0, 7)).toEqual(["-y", "-i", "a", "-ss", "6", "-t", "2"]);
    expect(args[args.indexOf("-vf") + 1]).toBe(
      "settb=AVTB,setpts=PTS-0.004167/TB,fps=15:round=up,pad=ceil(iw/2)*2:ceil(ih/2)*2",
    );
    expect(args.filter((a) => a === "-t")).toHaveLength(1);
    const nearZero = buildTrimArgs(
      baseCli(),
      info,
      { startSeconds: 4e-16, seconds: 2 },
      timeline({ frameTimesSec: [] }),
      "a",
      "b",
    );
    expect(nearZero.slice(3, 5)).toEqual(["-ss", "0.000000"]);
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
