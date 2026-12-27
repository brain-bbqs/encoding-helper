// A sync sample table numbered from 0, repaired for mediabunny.
//
// The format numbers samples from 1, and some writers number the `stss` table's entries from 0
// instead. ffmpeg reads a table whose first entry is 0 as counting from 0 (mov.c's key_off), and so
// finds the real keyframes; mp4box finds none, which the app's own parse repairs (see
// extractSampleAnalysis). mediabunny always counts from 1: it takes the frame before each keyframe
// for the keyframe, checks each against its bytes before decoding from it, finds none it can start
// from, and every frame the A/B window and the sample preview ask it for comes back empty.
//
// So mediabunny is handed the file with every entry one higher. The new bytes come from the app's
// own parse of the table and are laid over the file by their position in it, never worked out from
// the bytes being read: mediabunny reads in pieces of its own choosing, and a read that ends part-way
// into an entry (measured in Chromium on 4 of 64 loads over a URL) leaves no whole number to add 1 to.
// ffmpeg and the state keep the file as it is.

import type { ISOFile } from "./mp4box";

/** The bytes mediabunny should read in place of a 0-based table's entries, and where they start. */
export interface StssPatch {
  at: number;
  bytes: Uint8Array<ArrayBuffer>;
}

/**
 * The repair for track `trackId`'s table, or null when it is not numbered from 0 (ffmpeg's own test:
 * its first entry is 0) or mp4box did not record where it is. The entries follow the box's header,
 * whose length mp4box counts with the version and flags, and the four-byte entry count.
 */
export function zeroBasedStssPatch(mp4boxFile: ISOFile, trackId: number): StssPatch | null {
  const trak = mp4boxFile.moov?.traks?.find((t) => t.tkhd?.track_id === trackId);
  const stss = trak?.mdia?.minf?.stbl?.stss;
  const numbers = stss?.sample_numbers;
  if (!numbers?.length || numbers[0] !== 0 || stss?.start == null || stss.hdr_size == null) return null;
  const bytes = new Uint8Array(4 * numbers.length);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < numbers.length; i++) view.setUint32(4 * i, numbers[i] + 1);
  return { at: stss.start + stss.hdr_size + 4, bytes };
}

/** Writes whatever part of `patch` falls inside `chunk`, which holds the file's bytes from
 * `chunkStart` on. An entry either end of the chunk cuts gets its share of the new bytes. */
export function overlayPatch(chunk: Uint8Array, chunkStart: number, patch: StssPatch): void {
  const from = Math.max(chunkStart, patch.at);
  const to = Math.min(chunkStart + chunk.length, patch.at + patch.bytes.length);
  if (from < to) chunk.set(patch.bytes.subarray(from - patch.at, to - patch.at), from - chunkStart);
}

/** A local file with the repaired table in place. Made of slices of the file, so nothing is read or
 * copied until mediabunny asks for it, as it reads the file itself. */
export function patchedBlob(file: Blob, patch: StssPatch): Blob {
  return new Blob([file.slice(0, patch.at), patch.bytes, file.slice(patch.at + patch.bytes.length)]);
}

/**
 * A fetch for mediabunny's UrlSource that repairs the table in every response as its body streams
 * in: a 206 from where its Content-Range starts, a 200 (a server ignoring the range) from the file's
 * start. A body whose bytes are encoded on the way (Content-Encoding) does not line up with the file,
 * and goes through as it came, as does any other answer.
 *
 * mediabunny asks for the same ranges through it as without it, which a CustomSource of the app's
 * own did not: that made several times the requests over a URL.
 */
export function patchingFetch(patch: StssPatch, base: typeof fetch = (...args) => fetch(...args)): typeof fetch {
  return async (input, init) => {
    const res = await base(input, init);
    const pos = res.body && !res.headers.has("Content-Encoding") ? bodyStart(res) : null;
    if (pos == null) return res;
    let at = pos;
    const body = res.body!.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          const copy = new Uint8Array(chunk);
          overlayPatch(copy, at, patch);
          at += copy.length;
          controller.enqueue(copy);
        },
      }),
    );
    const patched = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    // UrlSource reads these off the response (the address after a redirect, and whether a whole-file
    // answer's length can be trusted), which a new Response would give values of its own.
    Object.defineProperties(patched, {
      url: { value: res.url },
      redirected: { value: res.redirected },
      type: { value: res.type },
    });
    return patched;
  };
}

/** Where in the file a response's body starts, or null for one that is not part of the file. */
function bodyStart(res: Response): number | null {
  if (res.status === 200) return 0;
  if (res.status !== 206) return null;
  const range = /^bytes (\d+)-/.exec(res.headers.get("Content-Range") ?? "");
  return range ? Number(range[1]) : null;
}
