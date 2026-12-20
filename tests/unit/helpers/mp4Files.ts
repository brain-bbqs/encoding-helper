// MP4 bytes (tests/fixtures/mp4Writer) as the app is handed them and parses them at load, for the
// suites that read real files with the real mp4box and mediabunny.

import { ChunkedSource } from "../../../src/lib/chunkedSource";
import { parseWithMp4Box } from "../../../src/lib/mp4boxParser";

/** `bytes` as the File a reader picks. */
export function mp4File(bytes: Uint8Array<ArrayBuffer>): File {
  return new File([bytes], "v.mp4", { type: "video/mp4" });
}

/** The app's own parse of `file` (see parseWithMp4Box), as the load makes it. */
export function parseMp4(file: File): ReturnType<typeof parseWithMp4Box> {
  return parseWithMp4Box(ChunkedSource.fromFile(file));
}
