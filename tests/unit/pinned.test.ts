// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FFMPEG_CORE } from "../../src/lib/ffmpegEngine";
import { pinnedBlobUrls } from "../../src/lib/pinned";

/** The files of the installed `@ffmpeg/core`, by the URL the app fetches each from. */
const GENUINE = new Map(
  FFMPEG_CORE.map(({ url }) => {
    const [, path] = url.split(/@ffmpeg\/core@[\d.]+\//);
    return [url, new Uint8Array(readFileSync(new URL(`../../node_modules/@ffmpeg/core/${path}`, import.meta.url)))];
  }),
);
const [SCRIPT, WASM] = FFMPEG_CORE;

let served: Map<string, Uint8Array<ArrayBuffer> | null>;
let made: Blob[];

beforeEach(() => {
  served = new Map(GENUINE);
  made = [];
  vi.stubGlobal("fetch", (url: string) => {
    const body = served.get(url);
    return Promise.resolve(body ? new Response(body) : new Response(null, { status: 503 }));
  });
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => `blob:${made.push(blob as Blob)}`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the ffmpeg core's pins", () => {
  // Fails when the version is changed without the digests, or the other way round.
  it("are of the installed package, at the version the app asks the CDN for", async () => {
    const { version } = JSON.parse(
      readFileSync(new URL("../../node_modules/@ffmpeg/core/package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(FFMPEG_CORE.map(({ url }) => url)).toEqual([
      `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${version}/dist/esm/ffmpeg-core.js`,
      `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${version}/dist/esm/ffmpeg-core.wasm`,
    ]);
    expect(await pinnedBlobUrls(FFMPEG_CORE)).toEqual(["blob:1", "blob:2"]);
    expect(made.map(({ type, size }) => [type, size])).toEqual([
      ["text/javascript", GENUINE.get(SCRIPT.url)!.length],
      ["application/wasm", GENUINE.get(WASM.url)!.length],
    ]);
  });

  it("are checked on an insecure origin too, where there is no Web Crypto to do it", async () => {
    vi.stubGlobal("crypto", {});
    expect(await pinnedBlobUrls(FFMPEG_CORE)).toHaveLength(2);
  });

  it.each([
    ["ffmpeg-core.js", SCRIPT.url],
    ["ffmpeg-core.wasm", WASM.url],
  ])("refuse a %s with one byte changed, making neither file loadable", async (name, url) => {
    const changed = GENUINE.get(url)!.slice();
    changed[changed.length - 1] ^= 1;
    served.set(url, changed);
    await expect(pinnedBlobUrls(FFMPEG_CORE)).rejects.toThrow(
      `${name} from cdn.jsdelivr.net is not the file this app expects, so it was not loaded. ` +
        "Try again later, and report it if this keeps happening.",
    );
    expect(made).toEqual([]);
  });

  it("report a download that failed as that, not as the wrong file", async () => {
    served.set(WASM.url, null);
    await expect(pinnedBlobUrls(FFMPEG_CORE)).rejects.toThrow(
      "ffmpeg-core.wasm could not be downloaded from cdn.jsdelivr.net (HTTP 503)",
    );
  });
});
