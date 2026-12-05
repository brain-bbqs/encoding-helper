// @vitest-environment node
//
// A sync sample table numbered from 0, repaired for mediabunny, read by the real mediabunny the app
// ships over a file written byte by byte (tests/fixtures/mp4Writer). mediabunny reads the table in
// whatever pieces its reads come in, so the repair is checked over a read split at every byte of it,
// and over responses arriving a few bytes at a time.

import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input, UrlSource, type Source } from "mediabunny";
import { describe, expect, it, vi } from "vitest";
import { ChunkedSource } from "../../src/lib/chunkedSource";
import { parseWithMp4Box } from "../../src/lib/mp4boxParser";
import { overlayPatch, patchedBlob, patchingFetch, type StssPatch, zeroBasedStssPatch } from "../../src/lib/stssRepair";
import { writeVideoMp4 } from "../fixtures/mp4Writer";

function fileOf(bytes: Uint8Array<ArrayBuffer>): File {
  return new File([bytes], "v.mp4", { type: "video/mp4" });
}

/** The repair the app builds from its own parse of `bytes`. */
async function patchOf(bytes: Uint8Array<ArrayBuffer>): Promise<StssPatch | null> {
  const { mp4boxFile, info } = await parseWithMp4Box(ChunkedSource.fromFile(fileOf(bytes)));
  return zeroBasedStssPatch(mp4boxFile, info.videoTracks[0].id);
}

/** mediabunny's keyframe times, and whether it finds a frame it can start decoding from. */
async function keysOf(source: Source): Promise<{ keys: number[]; startable: boolean }> {
  const input = new Input({ source, formats: ALL_FORMATS });
  const sink = new EncodedPacketSink((await input.getPrimaryVideoTrack())!);
  const keys: number[] = [];
  for await (const p of sink.packets(undefined, undefined, { metadataOnly: true })) {
    if (p.type === "key") keys.push(p.timestamp);
  }
  const startable = (await sink.getFirstKeyPacket({ verifyKeyPackets: true })) != null;
  input.dispose();
  return { keys: keys.sort((a, b) => a - b), startable };
}

/** A server answering mediabunny's range requests for `bytes`, each response arriving `chunk` bytes
 * at a time and holding at most `cap` bytes, as some servers cap a range, so later reads start
 * part-way in. `status` is what it answers with; `encoding` a Content-Encoding it says it used. */
function serve(
  bytes: Uint8Array<ArrayBuffer>,
  chunk: number,
  options: { cap?: number; status?: number; encoding?: string } = {},
): typeof fetch {
  const { cap = Infinity, status = 206, encoding } = options;
  return async (_input, init) => {
    const range = new Headers(init?.headers).get("Range") ?? "bytes=0-";
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range)!;
    const start = status === 200 ? 0 : Number(from);
    const end = Math.min(to && status !== 200 ? Number(to) + 1 : bytes.length, bytes.length, start + cap);
    let at = start;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= end) return controller.close();
        controller.enqueue(bytes.slice(at, Math.min(at + chunk, end)));
        at += chunk;
      },
    });
    const headers: Record<string, string> = { "Content-Length": String(end - start) };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end - 1}/${bytes.length}`;
    if (encoding) headers["Content-Encoding"] = encoding;
    return new Response(body, { status, headers });
  };
}

/** Everything a response's body holds. */
async function bodyOf(res: Response): Promise<number[]> {
  return Array.from(new Uint8Array(await res.arrayBuffer()));
}

describe("the 0-based stss repair", () => {
  const plain = writeVideoMp4();
  const zeroBased = writeVideoMp4(undefined, { zeroBasedStss: true });

  it("is built only for a table numbered from 0", async () => {
    expect(await patchOf(plain)).toBeNull();
    const patch = (await patchOf(zeroBased))!;
    expect(Array.from(patch.bytes)).toEqual([0, 0, 0, 1, 0, 0, 0, 10, 0, 0, 0, 19]);
    // The entries are where the 1-based file holds its own, which differ only there.
    expect(Array.from(plain.subarray(patch.at, patch.at + 12))).toEqual(Array.from(patch.bytes));
  });

  it("is built for no table at all, an empty one, or one whose place mp4box did not record", () => {
    const stbl = (stss: unknown): Parameters<typeof zeroBasedStssPatch>[0] =>
      ({ moov: { traks: [{ tkhd: { track_id: 1 }, mdia: { minf: { stbl: { stss } } } }] } }) as never;
    expect(zeroBasedStssPatch({ boxes: [] } as never, 1)).toBeNull();
    expect(zeroBasedStssPatch(stbl(undefined), 1)).toBeNull();
    expect(zeroBasedStssPatch(stbl({ start: 10, hdr_size: 12, sample_numbers: [] }), 1)).toBeNull();
    expect(zeroBasedStssPatch(stbl({ hdr_size: 12, sample_numbers: [0] }), 1)).toBeNull();
    expect(zeroBasedStssPatch(stbl({ start: 10, sample_numbers: [0] }), 1)).toBeNull();
    // Another track's table is not this one's.
    expect(zeroBasedStssPatch(stbl({ start: 10, hdr_size: 12, sample_numbers: [0] }), 2)).toBeNull();
  });

  it("gives a read split at any byte the same bytes as one read", async () => {
    const patch = (await patchOf(zeroBased))!;
    const whole = zeroBased.slice();
    overlayPatch(whole, 0, patch);
    expect(Array.from(whole)).toEqual(Array.from(plain));
    for (let cut = patch.at - 3; cut <= patch.at + patch.bytes.length + 3; cut++) {
      const a = zeroBased.slice(0, cut);
      const b = zeroBased.slice(cut);
      overlayPatch(a, 0, patch);
      overlayPatch(b, cut, patch);
      expect(Array.from([...a, ...b])).toEqual(Array.from(plain));
    }
  });

  it("is what mediabunny misreads without it", async () => {
    const want = await keysOf(new BlobSource(fileOf(plain)));
    // Each group's first frame, shown two frames late with no edit list to take that off.
    expect(want.keys).toEqual([2 / 30, 11 / 30, 20 / 30]);
    expect(want.startable).toBe(true);
    const unrepaired = await keysOf(new BlobSource(fileOf(zeroBased)));
    expect(unrepaired.keys).not.toEqual(want.keys);
    expect(unrepaired.startable).toBe(false);
  });

  it("reaches mediabunny reading a local file", async () => {
    const patch = (await patchOf(zeroBased))!;
    const got = await keysOf(new BlobSource(patchedBlob(fileOf(zeroBased), patch)));
    expect(got).toEqual(await keysOf(new BlobSource(fileOf(plain))));
  });

  it.each([1, 3, 5, 7, 4096])(
    "reaches mediabunny reading a URL whose responses arrive %i bytes at a time",
    async (chunk) => {
      const patch = (await patchOf(zeroBased))!;
      const source = new UrlSource("https://example.test/v.mp4", {
        fetchFn: patchingFetch(patch, serve(zeroBased, chunk)),
      });
      expect(await keysOf(source)).toEqual(await keysOf(new BlobSource(fileOf(plain))));
    },
  );

  it.each([50, 333])("reaches mediabunny reading a URL whose server sends %i bytes a response", async (cap) => {
    const patch = (await patchOf(zeroBased))!;
    const source = new UrlSource("https://example.test/v.mp4", {
      fetchFn: patchingFetch(patch, serve(zeroBased, 7, { cap })),
    });
    expect(await keysOf(source)).toEqual(await keysOf(new BlobSource(fileOf(plain))));
  });

  // A server that ignores the range sends the whole file from its first byte.
  it("repairs a whole-file response by the file's own positions", async () => {
    const patch = (await patchOf(zeroBased))!;
    const res = await patchingFetch(patch, serve(zeroBased, 5, { status: 200 }))("https://example.test/v.mp4", {
      headers: { Range: "bytes=600-" },
    });
    expect(res.status).toBe(200);
    expect(await bodyOf(res)).toEqual(Array.from(plain));
  });

  // Compressed on the way, the body's bytes are not the file's, so no position in it is the table's.
  it("passes a response through as it came when its bytes are not the file's", async () => {
    const patch = (await patchOf(zeroBased))!;
    const encoded = await patchingFetch(patch, serve(zeroBased, 64, { encoding: "gzip" }))("https://x.test/v.mp4");
    expect(await bodyOf(encoded)).toEqual(Array.from(zeroBased));
    const failed = await patchingFetch(patch, serve(zeroBased, 64, { status: 404 }))("https://x.test/v.mp4");
    expect(failed.status).toBe(404);
    const unbounded = serve(zeroBased, 64);
    const noRange: typeof fetch = async (input, init) => {
      const res = await unbounded(input, init);
      return new Response(res.body, { status: 206, headers: { "Content-Length": "1" } });
    };
    expect(await bodyOf(await patchingFetch(patch, noRange)("https://x.test/v.mp4"))).toEqual(Array.from(zeroBased));
    const empty: typeof fetch = async () => new Response(null, { status: 204 });
    expect((await patchingFetch(patch, empty)("https://x.test/v.mp4")).status).toBe(204);
  });

  // UrlSource reads these off a response, which a new Response would set to its own.
  it("keeps the address, redirect and type of the response it repairs", async () => {
    const patch = (await patchOf(zeroBased))!;
    const original = await serve(zeroBased, 64)("https://x.test/v.mp4");
    Object.defineProperties(original, {
      url: { value: "https://cdn.x.test/v.mp4" },
      redirected: { value: true },
      type: { value: "cors" },
    });
    const res = await patchingFetch(patch, async () => original)("https://x.test/v.mp4");
    expect([res.url, res.redirected, res.type]).toEqual(["https://cdn.x.test/v.mp4", true, "cors"]);
  });

  // Looked up as each request is made, so the fetch a page has then is the one used.
  it("goes through the page's own fetch when given none", async () => {
    const patch = (await patchOf(zeroBased))!;
    vi.stubGlobal("fetch", serve(zeroBased, 64));
    try {
      expect(await bodyOf(await patchingFetch(patch)("https://x.test/v.mp4"))).toEqual(Array.from(plain));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // What a patch made per read, each entry patched only where it fits whole in one, gets wrong: the
  // one a read boundary cuts stays numbered from 0.
  it("is needed for every entry: patching each read's whole entries alone misses one a read cuts", async () => {
    const patch = (await patchOf(zeroBased))!;
    const perChunk: typeof fetch = async (input, init) => {
      const res = await serve(zeroBased, 3)(input, init);
      let pos = Number(/^bytes (\d+)-/.exec(res.headers.get("Content-Range")!)![1]);
      const body = res.body!.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(c, controller) {
            const out = new Uint8Array(c);
            const view = new DataView(out.buffer);
            for (let i = 0; i < patch.bytes.length / 4; i++) {
              const at = patch.at + 4 * i - pos;
              if (at < 0 || at + 4 > out.length) continue;
              view.setUint32(at, view.getUint32(at) + 1);
            }
            pos += out.length;
            controller.enqueue(out);
          },
        }),
      );
      return new Response(body, { status: 206, headers: res.headers });
    };
    const got = await keysOf(new UrlSource("https://example.test/v.mp4", { fetchFn: perChunk }));
    expect(got.keys).not.toEqual((await keysOf(new BlobSource(fileOf(plain)))).keys);
    expect(got.startable).toBe(false);
  });
});
