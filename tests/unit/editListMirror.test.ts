// @vitest-environment node
//
// extractSampleAnalysis times every frame the way mediabunny does, edit list and all, because the A/B
// window decodes the source with mediabunny and pairs its frames by those times. The rest of the unit
// suite mocks mediabunny, so this is the one place the two are read side by side: real files, the
// real mp4box parse the app makes, and the real mediabunny the app ships. A mediabunny that reads an
// edit list differently (1.56.0 began taking an entry of no length as the edit) fails here rather
// than moving the A/B pairing by a frame or two on the files that carry one.

import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input } from "mediabunny";
import { describe, expect, it } from "vitest";
import { ChunkedSource } from "../../src/lib/chunkedSource";
import { extractSampleAnalysis, parseWithMp4Box } from "../../src/lib/mp4boxParser";
import { COMPOSITION_DELAY_TICKS, FRAME_TICKS, type Mp4Edit, TIMESCALE, writeVideoMp4 } from "../fixtures/mp4Writer";

interface Times {
  /** Every frame's time, in presentation order. */
  frames: number[];
  keyframes: number[];
}

const ascending = (a: number, b: number): number => a - b;

function fileOf(bytes: Uint8Array<ArrayBuffer>): File {
  return new File([bytes], "edited.mp4", { type: "video/mp4" });
}

/** The times the app reads off the file at load. */
async function appTimes(bytes: Uint8Array<ArrayBuffer>): Promise<Times> {
  const { mp4boxFile, info } = await parseWithMp4Box(ChunkedSource.fromFile(fileOf(bytes)));
  const track = info.videoTracks[0];
  const analysis = extractSampleAnalysis(mp4boxFile, track.id, track.timescale);
  return {
    frames: analysis.samples.map((s) => s.ctsSec).sort(ascending),
    keyframes: analysis.keyframeTimestampsSec,
  };
}

/** The times mediabunny gives the same file's packets, which the A/B window decodes by. */
async function mediabunnyTimes(bytes: Uint8Array<ArrayBuffer>): Promise<Times> {
  const input = new Input({ source: new BlobSource(fileOf(bytes)), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  const frames: number[] = [];
  const keyframes: number[] = [];
  for await (const packet of new EncodedPacketSink(track!).packets()) {
    frames.push(packet.timestamp);
    if (packet.type === "key") keyframes.push(packet.timestamp);
  }
  input.dispose();
  return { frames: frames.sort(ascending), keyframes: keyframes.sort(ascending) };
}

/** One edit: `segmentDuration` in the movie's 1000ths of a second, `mediaTime` in the track's
 * 15360ths, at `rate` (16.16 fixed point). */
function edit(segmentDuration: number, mediaTime: number, rate = 0x10000): Mp4Edit {
  return { segmentDuration, mediaTime, rate };
}

/** Where the first frame sits in the media: x264's two-frame delay. */
const FIRST = COMPOSITION_DELAY_TICKS;

// Each list with the time the app shows the first frame at under it, which says the list reached
// both readers rather than both passing over a box they could not read.
const LISTS: { name: string; edits: Mp4Edit[] | undefined; first: number }[] = [
  { name: "no edit list", edits: undefined, first: FIRST / TIMESCALE },
  { name: "x264's edit, starting the video at its first frame", edits: [edit(900, FIRST)], first: 0 },
  // 33 ms is 506.88 of the track's ticks, so the empty edit is rounded into them.
  { name: "an empty edit ahead of the edit", edits: [edit(33, -1), edit(900, FIRST)], first: 507 / TIMESCALE },
  {
    name: "an edit of no length ahead of the others",
    edits: [edit(0, 5000), edit(0, -1), edit(900, FIRST)],
    first: (FIRST - 5000) / TIMESCALE,
  },
  // What ffmpeg's `-movflags frag_keyframe+delay_moov` writes.
  { name: "a list of one edit of no length", edits: [edit(0, FIRST)], first: 0 },
  { name: "an edit at twice the speed", edits: [edit(450, FIRST, 0x20000)], first: FIRST / TIMESCALE },
  { name: "several edits", edits: [edit(300, FIRST), edit(600, FIRST + 10 * FRAME_TICKS)], first: 0 },
];

describe("the app's frame times against mediabunny's", () => {
  it.each(LISTS)("are the same with $name", async ({ edits, first }) => {
    const bytes = writeVideoMp4(edits);
    const app = await appTimes(bytes);
    expect(app).toEqual(await mediabunnyTimes(bytes));
    expect(app.frames).toHaveLength(27);
    expect(app.frames[0]).toBe(first);
  });
});
