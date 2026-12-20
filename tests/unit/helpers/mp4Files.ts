// MP4 bytes (tests/fixtures/mp4Writer) as the app is handed them and parses them at load, for the
// suites that read real files with the real mp4box and mediabunny.

import { ChunkedSource } from "../../../src/lib/chunkedSource";
import { extractSampleAnalysis, parseWithMp4Box } from "../../../src/lib/mp4boxParser";
import type { SampleAnalysis } from "../../../src/lib/types";

/** `bytes` as the File a reader picks. */
export function mp4File(bytes: Uint8Array<ArrayBuffer>): File {
  return new File([bytes], "v.mp4", { type: "video/mp4" });
}

/** The app's own parse of `file` (see parseWithMp4Box), as the load makes it. */
export function parseMp4(file: File): ReturnType<typeof parseWithMp4Box> {
  return parseWithMp4Box(ChunkedSource.fromFile(file));
}

/** The app's reading of the first video track of `bytes` at load (see extractSampleAnalysis). */
export async function analysisOfMp4(bytes: Uint8Array<ArrayBuffer>): Promise<SampleAnalysis> {
  const { mp4boxFile, info } = await parseMp4(mp4File(bytes));
  const track = info.videoTracks[0];
  return extractSampleAnalysis(mp4boxFile, track.id, track.timescale);
}
