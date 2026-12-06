// @vitest-environment node
//
// Which edit lists the cuts read with the list ignored (see SampleAnalysis.rawShiftSec), on real
// files through the real mp4box parse the app makes. The parser's own suite hands it stand-ins for
// mp4box's boxes, which cannot say whether mp4box names the fields it reads the lists by (the movie's
// timescale, each entry's rate, the moov's own time-to-sample table) as the parser reads them.

import { describe, expect, it } from "vitest";
import type { SampleAnalysis } from "../../src/lib/types";
import {
  FIRST_FRAME_TICKS as FIRST,
  FRAME_TICKS,
  type Mp4Edit,
  mp4Edit as edit,
  type Mp4Options,
  TIMESCALE,
  writeVideoMp4,
} from "../fixtures/mp4Writer";
import { analysisOfMp4 } from "./helpers/mp4Files";

/** The app's reading of the file the writer makes with `edits` and `options`. */
function analysisOf(edits: Mp4Edit[] | undefined, options: Mp4Options = {}): Promise<SampleAnalysis> {
  return analysisOfMp4(writeVideoMp4(edits, options));
}

// The writer's 27 frames run 0.9 s, 540 of QuickTime's 600 ticks a second; its last frame is shown 520
// in. Each list with how far ahead of mediabunny's the clock a cut reads the file by runs, or null
// where the cut reads it as ffmpeg plays it.
const LISTS: { name: string; edits: Mp4Edit[] | undefined; options?: Mp4Options; shift: number | null }[] = [
  { name: "no edit list", edits: undefined, shift: null },
  { name: "x264's edit", edits: [edit(900, FIRST)], shift: null },
  // What ffmpeg writes for an encode without B-frames, running past where the last frame is shown.
  { name: "an edit from the media's start", edits: [edit(960, 0)], shift: null },
  { name: "an empty edit ahead of x264's", edits: [edit(33, -1), edit(900, FIRST)], shift: null },
  { name: "several edits", edits: [edit(300, FIRST), edit(600, FIRST + 10 * FRAME_TICKS)], shift: FIRST / TIMESCALE },
  { name: "an edit at twice the speed", edits: [edit(450, FIRST, 0x20000)], shift: 0 },
  { name: "an edit of no length", edits: [edit(0, FIRST)], shift: FIRST / TIMESCALE },
  {
    name: "QuickTime's edit leaving the last frame out",
    edits: [edit(520, FIRST)],
    options: { movieTimescale: 600 },
    shift: FIRST / TIMESCALE,
  },
  {
    name: "QuickTime's edit over every frame",
    edits: [edit(540, FIRST)],
    options: { movieTimescale: 600 },
    shift: null,
  },
];

describe("the clock a cut reads a real file by", () => {
  it.each(LISTS)("is read off $name", async ({ edits, options, shift }) => {
    expect((await analysisOf(edits, options)).rawShiftSec).toBe(shift);
  });

  // Read with its list ignored, the file's keyframes are found by their own decode times, less the
  // edit's start: two frames before they are shown.
  it("finds the keyframes of a file cut with its list ignored by their own decode times", async () => {
    const analysis = await analysisOf([edit(300, FIRST), edit(600, FIRST + 10 * FRAME_TICKS)]);
    expect(analysis.keyframeSeekTimesSec).toEqual([0, 9, 18].map((frame) => (frame * FRAME_TICKS - FIRST) / TIMESCALE));
  });
});
