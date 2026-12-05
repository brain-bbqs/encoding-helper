import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evenSamples, sample } from "../fixtures/samples";
import { MB_FILE_INPUT } from "../fixtures/sizeEstimate";
import { sampledEncode, resetState, state } from "../../src/lib/state";
import {
  currentSizeEstimate,
  describeSavings,
  estimateSizeSavings,
  fmtChangeFactor,
  fmtPct,
  fmtSignedChange,
  pickSampleWindows,
  windowsFitFile,
  windowsForRun,
  type SizeEstimate,
  type SizeEstimateInput,
} from "../../src/lib/sizeEstimate";

const BASE: SizeEstimateInput = { ...MB_FILE_INPUT, encodedSegmentBytes: 50_000 };

describe("estimateSizeSavings", () => {
  it("returns null when an input cannot support a projection", () => {
    expect(estimateSizeSavings({ ...BASE, originalTotalBytes: 0 })).toBeNull();
    expect(estimateSizeSavings({ ...BASE, totalSeconds: 0 })).toBeNull();
    expect(estimateSizeSavings({ ...BASE, segmentSeconds: 0 })).toBeNull();
    expect(estimateSizeSavings({ ...BASE, encodedSegmentBytes: 0 })).toBeNull();
    expect(estimateSizeSavings({ ...BASE, totalSeconds: NaN })).toBeNull();
  });

  // A duration with no end, as a live stream reports, leaves the sampled stretch no share of the
  // file, and a ratio over nothing is not a projection.
  it("returns null when the stretch is no share of the file at all", () => {
    expect(estimateSizeSavings({ ...BASE, totalSeconds: Infinity })).toBeNull();
  });

  // A sample table whose frames all sit past the last whole window leaves nothing to measure a
  // spread across, so the stretch's own cost is still read from it but no band is claimed.
  it("gives no band when the file's windows hold no frames to compare", () => {
    const samples = [sample(9, 1000, true), sample(9.5, 1000)];
    const est = estimateSizeSavings({
      originalTotalBytes: 2000,
      totalSeconds: 10,
      segmentStartSeconds: 9,
      segmentSeconds: 3,
      encodedSegmentBytes: 1000,
      samples,
    })!;
    expect(est.originalSegmentBytes).toBe(2000);
    expect(est.projectedRange).toBeNull();
  });

  it("projects from the one stretch given, spreading the file evenly over its time without a sample table", () => {
    // 10 s of a 100 s, 1 MB file is 100 KB of source; 50 KB of encode halves it.
    const est = estimateSizeSavings(BASE);
    expect(est).not.toBeNull();
    // No list of windows, so the start and length given are the one stretch measured.
    expect(est!.windowCount).toBe(1);
    expect(est!.segmentSeconds).toBe(10);
    expect(est!.originalSegmentBytes).toBe(100_000);
    expect(est!.ratio).toBe(0.5);
    expect(est!.savedFraction).toBe(0.5);
    expect(est!.projectedTotalBytes).toBe(500_000);
    expect(est!.projectedSavedBytes).toBe(500_000);
    expect(est!.sampledFraction).toBe(0.1);
    // Without a sample table there are no windows to measure a spread across.
    expect(est!.projectedRange).toBeNull();
  });

  it("reads the sampled stretch's real cost out of the sample table", () => {
    // 10 s at 30 fps: the first second costs 2000 bytes a frame, the rest 1000.
    const samples = evenSamples(300, 10, (_, t) => (t < 1 ? 2000 : 1000));
    const est = estimateSizeSavings({
      originalTotalBytes: 330_000,
      totalSeconds: 10,
      segmentStartSeconds: 0,
      segmentSeconds: 1,
      encodedSegmentBytes: 30_000,
      samples,
    });
    expect(est).not.toBeNull();
    expect(est!.originalSegmentBytes).toBe(60_000);
    expect(est!.ratio).toBe(0.5);
    // Not 30,000 × 10 = 300,000: the sampled second is nearly twice as expensive as the file's
    // average, and dividing by what the source spends on it is what takes that back out.
    expect(est!.projectedTotalBytes).toBe(165_000);
  });

  it("gives the sampled stretch its share of the audio and container bytes", () => {
    // Same video samples as above, inside a file 100,000 bytes larger than its video track.
    const samples = evenSamples(300, 10, (_, t) => (t < 1 ? 2000 : 1000));
    const est = estimateSizeSavings({
      originalTotalBytes: 430_000,
      totalSeconds: 10,
      segmentStartSeconds: 0,
      segmentSeconds: 1,
      encodedSegmentBytes: 30_000,
      samples,
    });
    // 60,000 bytes of video for that second, plus a tenth of the 100,000 non-video bytes.
    expect(est!.originalSegmentBytes).toBe(70_000);
  });

  it("measures a stretch taken from the middle of the file, not from the start", () => {
    const samples = evenSamples(300, 10, (_, t) => (t >= 5 && t < 6 ? 3000 : 1000));
    const est = estimateSizeSavings({
      originalTotalBytes: 360_000,
      totalSeconds: 10,
      segmentStartSeconds: 5,
      segmentSeconds: 1,
      encodedSegmentBytes: 45_000,
      samples,
    });
    expect(est!.originalSegmentBytes).toBe(90_000);
    expect(est!.ratio).toBe(0.5);
  });

  it("falls back to the even spread when the sample table does not cover the stretch", () => {
    const samples = evenSamples(300, 10, () => 1000);
    const est = estimateSizeSavings({
      originalTotalBytes: 300_000,
      totalSeconds: 10,
      // Past the last frame, so summing the window would give zero bytes rather than a measurement.
      segmentStartSeconds: 20,
      segmentSeconds: 1,
      encodedSegmentBytes: 15_000,
      samples,
    });
    expect(est!.originalSegmentBytes).toBe(30_000);
  });

  it("bands the projection by how much the file's own windows differ", () => {
    const varying = evenSamples(300, 10, (_, t) => (t < 1 ? 2000 : 1000));
    const est = estimateSizeSavings({
      originalTotalBytes: 330_000,
      totalSeconds: 10,
      segmentStartSeconds: 0,
      segmentSeconds: 1,
      encodedSegmentBytes: 30_000,
      samples: varying,
    })!;
    expect(est.projectedRange).not.toBeNull();
    expect(est.projectedRange!.low).toBeLessThan(est.projectedTotalBytes);
    expect(est.projectedRange!.high).toBeGreaterThan(est.projectedTotalBytes);

    // A file whose every window costs the same leaves almost nothing for the band to be wide about.
    const flat = evenSamples(300, 10, () => 1000);
    const flatEst = estimateSizeSavings({
      originalTotalBytes: 300_000,
      totalSeconds: 10,
      segmentStartSeconds: 0,
      segmentSeconds: 1,
      encodedSegmentBytes: 15_000,
      samples: flat,
    })!;
    const width = (e: typeof est): number => (e.projectedRange!.high - e.projectedRange!.low) / e.projectedTotalBytes;
    expect(width(flatEst)).toBeLessThan(width(est));
  });

  it("drops the band once the whole file has been encoded", () => {
    const samples = evenSamples(300, 10, (_, t) => (t < 1 ? 2000 : 1000));
    const est = estimateSizeSavings({
      originalTotalBytes: 330_000,
      totalSeconds: 10,
      segmentStartSeconds: 0,
      segmentSeconds: 10,
      encodedSegmentBytes: 165_000,
      samples,
    })!;
    expect(est.sampledFraction).toBe(1);
    expect(est.projectedRange).toBeNull();
    expect(est.projectedTotalBytes).toBe(165_000);

    // The same file covered by five two-second stretches: enough windows, over frames that vary, for
    // a spread to be measured, and still no band, since none of the file is left unsampled.
    const inFive = estimateSizeSavings({
      originalTotalBytes: 330_000,
      totalSeconds: 10,
      segmentStartSeconds: 0,
      segmentSeconds: 10,
      windows: [0, 2, 4, 6, 8].map((startSeconds) => ({ startSeconds, seconds: 2 })),
      encodedSegmentBytes: 165_000,
      samples,
    })!;
    expect(inFive.sampledFraction).toBe(1);
    expect(inFive.projectedRange).toBeNull();
  });

  it("narrows the band as more of the file is sampled", () => {
    const samples = evenSamples(600, 20, (_, t) => (Math.floor(t) % 2 === 0 ? 2000 : 1000));
    // The band's half-width, as a share of the projection.
    const forSegment = (segmentSeconds: number): number => {
      const est = estimateSizeSavings({
        originalTotalBytes: 900_000,
        totalSeconds: 20,
        segmentStartSeconds: 0,
        segmentSeconds,
        encodedSegmentBytes: 10_000 * segmentSeconds,
        samples,
      })!;
      return (est.projectedRange!.high - est.projectedRange!.low) / 2 / est.projectedTotalBytes;
    };
    // One-second windows alternate 60,000 and 30,000 bytes, a spread (standard deviation over mean)
    // of 1/3; five-second windows alternate 240,000 and 210,000, a spread of 1/15. Each band is that
    // spread scaled by the square root of the share of the file left unsampled.
    expect(forSegment(1)).toBeCloseTo(Math.sqrt(1 - 1 / 20) / 3, 6);
    expect(forSegment(5)).toBeCloseTo(Math.sqrt(1 - 5 / 20) / 15, 6);
  });

  it("reports settings that grew the file rather than clamping them to a saving", () => {
    const est = estimateSizeSavings({ ...BASE, encodedSegmentBytes: 120_000 })!;
    expect(est.ratio).toBe(1.2);
    expect(est.savedFraction).toBeCloseTo(-0.2, 10);
    expect(est.projectedTotalBytes).toBe(1_200_000);
    expect(est.projectedSavedBytes).toBe(-200_000);
    expect(describeSavings(est)).toBe("20% larger");
    expect(fmtSignedChange(est.ratio)).toBe("+20%");
  });
});

describe("savings wording", () => {
  it("names the direction of the change", () => {
    const est = estimateSizeSavings(BASE)!;
    expect(describeSavings(est)).toBe("50% smaller");
    expect(fmtSignedChange(est.ratio)).toBe("-50%");
  });

  // One form for every signed change the app prints: an ASCII minus, the readout's precision, and
  // a plus for a change that rounds to nothing, which has no direction to show.
  it("signs a change the one way everywhere, zero included", () => {
    expect(fmtSignedChange(0.58)).toBe("-42%");
    expect(fmtSignedChange(1.25)).toBe("+25%");
    expect(fmtSignedChange(1)).toBe("+0.0%");
    expect(fmtSignedChange(0.9996)).toBe("+0.0%");
    expect(fmtSignedChange(0.9)).toBe("-10%");
  });

  it("has nothing to state for a ratio no encode could produce", () => {
    expect(fmtSignedChange(Infinity)).toBe("–");
    expect(fmtSignedChange(NaN)).toBe("–");
  });

  it("calls a change too small to matter what it is", () => {
    const est = estimateSizeSavings({ ...BASE, encodedSegmentBytes: 100_200 })!;
    expect(describeSavings(est)).toBe("about the same size");
  });

  it("keeps a decimal place on percentages small enough for one to matter", () => {
    expect(fmtPct(0.0625)).toBe("6.3%");
    expect(fmtPct(0.62)).toBe("62%");
    expect(fmtPct(0.005)).toBe("0.5%");
    expect(fmtPct(1)).toBe("100%");
  });

  // The precision is chosen on the figure as it prints, so 9.96% does not read as "10.0%".
  it("rounds before it decides on the decimal", () => {
    expect(fmtPct(0.0996)).toBe("10%");
    expect(fmtPct(0.1004)).toBe("10%");
    expect(fmtPct(0.0994)).toBe("9.9%");
  });
});

describe("fmtChangeFactor", () => {
  it("names the original as the larger file when the encode shrank it", () => {
    expect(fmtChangeFactor(0.5)).toBe("original 2.0× larger");
  });

  it("names the encode as the larger file when it grew", () => {
    expect(fmtChangeFactor(1.3)).toBe("encoded 1.3× larger");
  });

  // Where a percentage flattens out is exactly where the factor separates: 90% and 95% smaller are
  // 10× and 20×, one file twice the size of the other.
  it("keeps the deep end apart, where percentages crowd together", () => {
    expect(fmtChangeFactor(0.1)).toBe("original 10× larger");
    expect(fmtChangeFactor(0.05)).toBe("original 20× larger");
  });

  it("drops the decimal once the digits before it carry the number", () => {
    expect(fmtChangeFactor(0.09)).toBe("original 11× larger");
    expect(fmtChangeFactor(0.4)).toBe("original 2.5× larger");
  });

  it("rounds before it decides on the decimal", () => {
    expect(fmtChangeFactor(1 / 9.96)).toBe("original 10× larger");
    expect(fmtChangeFactor(9.96)).toBe("encoded 10× larger");
    expect(fmtChangeFactor(1 / 9.94)).toBe("original 9.9× larger");
  });

  it("says so plainly when nothing changed", () => {
    expect(fmtChangeFactor(1)).toBe("no size change");
  });

  it("has nothing to state for a ratio no encode could produce", () => {
    expect(fmtChangeFactor(0)).toBe("–");
    expect(fmtChangeFactor(NaN)).toBe("–");
  });
});

describe("pickSampleWindows", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // One stretch is the same stratified draw with one band, so it can land anywhere in the file.
  it("places a single stretch anywhere in the file", () => {
    const starts = new Set<number>();
    for (let i = 0; i < 40; i++) {
      const [only] = pickSampleWindows(100, 3, 1);
      expect(only.seconds).toBe(3);
      expect(only.startSeconds).toBeGreaterThanOrEqual(0);
      expect(only.startSeconds).toBeLessThanOrEqual(97);
      starts.add(only.startSeconds);
    }
    // Not pinned to one spot, which is the whole difference from a start field.
    expect(starts.size).toBeGreaterThan(1);
  });

  // Stratified, so the stretches cover the file end to end instead of clumping wherever the draws
  // happened to land.
  it("draws one stretch inside each equal band of the file", () => {
    // Every draw at the far end of its band's room, where a stretch comes closest to running on into
    // the next band.
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    const windows = pickSampleWindows(100, 4, 4);
    expect(windows).toHaveLength(4);
    windows.forEach((w, i) => {
      expect(w.startSeconds).toBeGreaterThanOrEqual(i * 25);
      expect(w.startSeconds + w.seconds).toBeLessThanOrEqual((i + 1) * 25);
      expect(w.seconds).toBe(4);
    });

    // And at the near end, where a stretch starts exactly on its band's edge.
    vi.spyOn(Math, "random").mockReturnValue(0);
    expect(pickSampleWindows(100, 4, 4).map((w) => w.startSeconds)).toEqual([0, 25, 50, 75]);
  });

  it("never runs a stretch off the end of the file", () => {
    for (const w of pickSampleWindows(10, 3, 5)) {
      expect(w.startSeconds + w.seconds).toBeLessThanOrEqual(10.0001);
    }
  });

  it("asks for no more stretches than the file has room for", () => {
    expect(pickSampleWindows(10, 4, 8)).toHaveLength(2);
  });

  it("has nothing to sample from a file with no duration", () => {
    expect(pickSampleWindows(0, 3, 2)).toEqual([]);
  });
});

describe("windowsFitFile", () => {
  const two = [
    { startSeconds: 0, seconds: 5 },
    { startSeconds: 12.5, seconds: 5 },
  ];

  it("takes stretches the file still has room for, as many and as long as asked", () => {
    expect(windowsFitFile(two, 25, 5, 2)).toBe(true);
    // Ending on the file's last second is inside it, and so is ending less than a millisecond past
    // it, the tolerance a stretch's length is held to as well.
    expect(windowsFitFile(two, 17.5, 5, 2)).toBe(true);
    expect(windowsFitFile(two, 17.4995, 5, 2)).toBe(true);
  });

  // pickSampleWindows fits fewer, shorter stretches into a file too short for what was asked, so
  // those are what fit it.
  it("takes the fewer or shorter stretches a short file has room for", () => {
    expect(windowsFitFile([{ startSeconds: 0.5, seconds: 2 }], 3, 2, 3)).toBe(true);
    expect(windowsFitFile([{ startSeconds: 0, seconds: 1.5 }], 1.5, 2, 1)).toBe(true);
  });

  it("refuses fewer stretches than the file has room for", () => {
    expect(windowsFitFile([{ startSeconds: 0.5, seconds: 2 }], 30, 2, 3)).toBe(false);
  });

  it("refuses stretches shorter or longer than the file now has room for", () => {
    expect(windowsFitFile([{ startSeconds: 0, seconds: 1.5 }], 30, 2, 1)).toBe(false);
    expect(windowsFitFile([{ startSeconds: 0, seconds: 2 }], 1.5, 2, 1)).toBe(false);
  });

  it("refuses a stretch that starts before the file or runs past its end", () => {
    expect(windowsFitFile(two, 17.4, 5, 2)).toBe(false);
    expect(windowsFitFile([{ startSeconds: -1, seconds: 5 }, two[1]], 25, 5, 2)).toBe(false);
  });

  it("has nothing that fits a file with no duration", () => {
    expect(windowsFitFile(two, 0, 5, 2)).toBe(false);
  });
});

describe("estimateSizeSavings over several windows", () => {
  it("sums the sampled seconds and reports how many places they came from", () => {
    const est = estimateSizeSavings({
      ...BASE,
      windows: [
        { startSeconds: 0, seconds: 10 },
        { startSeconds: 50, seconds: 10 },
      ],
      encodedSegmentBytes: 100_000,
    })!;
    expect(est.segmentSeconds).toBe(20);
    expect(est.windowCount).toBe(2);
    expect(est.sampledFraction).toBe(0.2);
  });

  // Sampling a second stretch of the same length averages one unlucky window against another
  // instead of letting it be the whole measurement, so the projection's range tightens.
  it("narrows the band when a run samples more places", () => {
    // Frame sizes climb across the file, so its ten-second windows genuinely differ from each other
    // and there is a spread for the band to be derived from.
    const samples = evenSamples(
      100,
      100,
      (i) => 1_000 + i * 500,
      (i) => i % 10 === 0,
    );
    const one = estimateSizeSavings({
      ...BASE,
      windows: [{ startSeconds: 0, seconds: 10 }],
      encodedSegmentBytes: 50_000,
      samples,
    })!;
    const three = estimateSizeSavings({
      ...BASE,
      windows: [
        { startSeconds: 0, seconds: 10 },
        { startSeconds: 40, seconds: 10 },
        { startSeconds: 80, seconds: 10 },
      ],
      encodedSegmentBytes: 150_000,
      samples,
    })!;
    // The band's half-width, as a share of the projection.
    const band = (e: SizeEstimate): number =>
      (e.projectedRange!.high - e.projectedRange!.low) / 2 / e.projectedTotalBytes;
    // Ten-second windows of these frames hold 32,500 + 50,000k bytes for k = 0 to 9: a mean of
    // 257,500 and a standard deviation of 50,000 × √8.25.
    const spread = (50_000 * Math.sqrt(8.25)) / 257_500;
    // One stretch, a tenth of the file: the spread, scaled by √0.9 for the share left unsampled.
    expect(band(one)).toBeCloseTo(spread * Math.sqrt(0.9), 6);
    // Three stretches, three tenths: divided by √3 for the three places, and scaled by √0.7.
    expect(band(three)).toBeCloseTo((spread / Math.sqrt(3)) * Math.sqrt(0.7), 6);
  });
});

describe("windowsForRun", () => {
  const kept = [
    { startSeconds: 10, seconds: 3 },
    { startSeconds: 60, seconds: 3 },
  ];

  // Two settings are only comparable if they were measured over the same seconds, so a re-run at
  // another CRF keeps the last run's stretches (which are also still cut and waiting).
  it("keeps the stretches when the run asks for the same shape", () => {
    expect(windowsForRun(kept, 100, 3, 2)).toBe(kept);
  });

  it("draws fresh ones when the length changes", () => {
    expect(windowsForRun(kept, 100, 5, 2)).not.toBe(kept);
  });

  it("draws fresh ones when the count changes", () => {
    const drawn = windowsForRun(kept, 100, 3, 3);
    expect(drawn).not.toBe(kept);
    expect(drawn).toHaveLength(3);
  });

  // A single stretch is kept for the same reason several are: two settings are only comparable
  // measured over the same seconds, and nothing about the fields says where it should be.
  it("keeps a single stretch across runs too", () => {
    const one = [{ startSeconds: 10, seconds: 3 }];
    expect(windowsForRun(one, 100, 3, 1)).toBe(one);
  });

  it("snaps drawn starts onto what the source can be cut at", () => {
    const snap = (t: number): number => Math.floor(t / 10) * 10;
    for (const w of windowsForRun([], 100, 3, 4, snap)) {
      expect(w.startSeconds % 10).toBe(0);
    }
  });
});

// The A/B window shows one stretch while the byte count behind it is every stretch the run
// encoded, so the source side has to be read over all of them.
describe("currentSizeEstimate", () => {
  beforeEach(() => {
    resetState();
    state.source = { kind: "file", name: "clip.mp4", size: 30_000_000 } as never;
    state.duration = 30;
    state.samples = evenSamples(900, 30, () => 33_000);
  });

  it("measures every stretch the run covered, not just the one on screen", () => {
    sampledEncode.encodedSize = 5_000_000;
    sampledEncode.windows = [0, 5, 10, 15, 20].map((startSeconds) => ({ startSeconds, seconds: 5 }));
    const est = currentSizeEstimate()!;
    expect(est.segmentSeconds).toBe(25);
    expect(est.sampledFraction).toBeCloseTo(25 / 30, 5);
    // 25 of the file's 30 seconds went in and came out a fifth the size, so the whole file does too.
    expect(est.ratio).toBeCloseTo(0.2, 2);
  });

  // The grid square and the card the square opens are the same measurement, so they cannot report
  // different numbers: they did, by a factor of the segment count, until the card read the windows.
  it("reports what the matrix square that opened it reports", () => {
    const windows = [0, 5, 10, 15, 20].map((startSeconds) => ({ startSeconds, seconds: 5 }));
    sampledEncode.encodedSize = 5_000_000;
    sampledEncode.windows = windows;
    const square = estimateSizeSavings({
      originalTotalBytes: 30_000_000,
      totalSeconds: 30,
      segmentStartSeconds: 0,
      segmentSeconds: 25,
      windows,
      encodedSegmentBytes: 5_000_000,
      samples: state.samples,
    })!;
    const card = currentSizeEstimate()!;
    expect(card.ratio).toBe(square.ratio);
    expect(card.projectedTotalBytes).toBe(square.projectedTotalBytes);
    expect(card.savedFraction).toBe(square.savedFraction);
  });

  it("has nothing to project before a comparison has run", () => {
    sampledEncode.encodedSize = null;
    expect(currentSizeEstimate()).toBeNull();
  });
});
