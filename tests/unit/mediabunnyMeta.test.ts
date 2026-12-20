// The mediabunny Input is stubbed rather than a real one: this module is the flattening between
// mediabunny's API and the TrackInfo[] the tabs render, so what it has to get right is which
// fields come from where and what happens when one of them is unreadable.

import type { Input, InputTrack } from "mediabunny";
import { describe, expect, it } from "vitest";
import { loadMediabunnyMetadata } from "../../src/lib/mediabunnyMeta";

const AVC_DESCRIPTION = new Uint8Array([1, 100, 0, 32, 255, 225, 0, 0, 1, 0, 0, 253, 248, 248, 0]);

interface TrackOptions {
  kind: "video" | "audio" | "other";
  codec?: string | null;
  codecString?: string | null | Error;
  stats?: { averagePacketRate: number; averageBitrate: number } | Error;
  colorSpace?: unknown;
  hdr?: boolean | Error;
  description?: Uint8Array | Error;
  /** Its place among the file's tracks of its kind, counting from 1. */
  number?: number;
}

/** Resolves to `value`, or rejects when the test wants that read to fail. */
function reads<T>(value: T | Error): Promise<T> {
  return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
}

function track(o: TrackOptions): InputTrack {
  return {
    codec: o.codec === undefined ? (o.kind === "audio" ? "aac" : "avc") : o.codec,
    number: o.number ?? 1,
    codedWidth: 640,
    codedHeight: 480,
    displayWidth: 640,
    displayHeight: 360,
    rotation: 90,
    sampleRate: 48_000,
    numberOfChannels: 2,
    isVideoTrack: () => o.kind === "video",
    isAudioTrack: () => o.kind === "audio",
    getCodecParameterString: () => reads(o.codecString === undefined ? "avc1.640020" : o.codecString),
    computePacketStats: () => reads(o.stats ?? { averagePacketRate: 30, averageBitrate: 500_000 }),
    getColorSpace: () => reads(o.colorSpace ?? { primaries: "bt709" }),
    hasHighDynamicRange: () => reads(o.hdr ?? false),
    getDecoderConfig: () =>
      o.description instanceof Error
        ? reads(o.description)
        : Promise.resolve({ description: o.description ?? AVC_DESCRIPTION }),
  } as unknown as InputTrack;
}

function input(tracks: InputTrack[]): Input {
  return {
    getFormat: () => Promise.resolve({ name: "MP4" }),
    getMimeType: () => Promise.resolve('video/mp4; codecs="avc1.640020"'),
    computeDuration: () => Promise.resolve(12.5),
    getTracks: () => Promise.resolve(tracks),
    getMetadataTags: () => Promise.resolve({ title: "Session 1" }),
  } as unknown as Input;
}

describe("loadMediabunnyMetadata", () => {
  it("reports the container alongside the tracks in it", async () => {
    const meta = await loadMediabunnyMetadata(input([track({ kind: "video" })]));
    expect(meta.format).toBe("MP4");
    expect(meta.mimeType).toBe('video/mp4; codecs="avc1.640020"');
    expect(meta.duration).toBe(12.5);
    expect(meta.tags).toEqual({ title: "Session 1" });
  });

  it("describes a video track down to its chroma format and colour", async () => {
    const [video] = (await loadMediabunnyMetadata(input([track({ kind: "video" })]))).tracks;
    expect(video).toMatchObject({
      kind: "video",
      codec: "avc",
      codecString: "avc1.640020",
      packetRate: 30,
      bitrate: 500_000,
      codedWidth: 640,
      codedHeight: 480,
      displayWidth: 640,
      displayHeight: 360,
      rotation: 90,
      hdr: false,
      colorSpace: { primaries: "bt709" },
    });
    expect(video.codecInfo).not.toBeNull();
    expect(video.chroma).not.toBeNull();
    // Audio-only fields stay off a video track rather than being carried as nulls.
    expect(video.sampleRate).toBeUndefined();
    expect(video.channels).toBeUndefined();
  });

  it("describes an audio track with its rate and channel count and nothing visual", async () => {
    const [audio] = (await loadMediabunnyMetadata(input([track({ kind: "audio", codecString: "mp4a.40.2" })]))).tracks;
    expect(audio).toMatchObject({ kind: "audio", codec: "aac", sampleRate: 48_000, channels: 2 });
    expect(audio.codedWidth).toBeUndefined();
    expect(audio.chroma).toBeUndefined();
  });

  it("calls a track that is neither video nor audio what it is", async () => {
    const [other] = (await loadMediabunnyMetadata(input([track({ kind: "other", codec: "tx3g" })]))).tracks;
    expect(other.kind).toBe("other");
  });

  it("takes the frame rate from the video track, and the video track itself for the tabs", async () => {
    const video = track({ kind: "video" });
    const meta = await loadMediabunnyMetadata(input([track({ kind: "audio" }), video]));
    expect(meta.fps).toBe(30);
    expect(meta.videoTrack).toBe(video);
    expect(meta.tracks.map((t) => t.kind)).toEqual(["audio", "video"]);
  });

  // The tabs read the first video track (its card, its sample table), so the rate the GOP seconds and
  // the command's -g are worked out from is that track's too, not the last one's.
  it("takes the frame rate from the first video track when there are several", async () => {
    const first = track({ kind: "video", stats: { averagePacketRate: 30, averageBitrate: 500_000 } });
    const second = track({ kind: "video", stats: { averagePacketRate: 60, averageBitrate: 900_000 } });
    const meta = await loadMediabunnyMetadata(input([first, second]));
    expect(meta.videoTrack).toBe(first);
    expect(meta.fps).toBe(30);
    expect(meta.tracks.map((t) => t.packetRate)).toEqual([30, 60]);
  });

  // The load chooses the video track off its own parse of the file (see chooseVideoTrack), as ffmpeg
  // chooses the one it encodes, and hands over its place among the video tracks, which mediabunny
  // numbers them by too.
  it("reads the video track the load chose, by its place among the video tracks", async () => {
    const first = track({ kind: "video", number: 1 });
    const chosen = track({ kind: "video", number: 2, stats: { averagePacketRate: 60, averageBitrate: 900_000 } });
    const meta = await loadMediabunnyMetadata(input([track({ kind: "audio" }), first, chosen]), {
      number: 2,
      sampleEntry: null,
    });
    expect(meta.videoTrack).toBe(chosen);
    expect(meta.fps).toBe(60);
    // First among the video tracks, which is the one the tabs read; the kinds keep their order.
    expect(meta.tracks.map((t) => [t.kind, t.packetRate])).toEqual([
      ["audio", 30],
      ["video", 60],
      ["video", 30],
    ]);
  });

  it("reads the first video track where the load gave no place, or one no track has", async () => {
    const first = track({ kind: "video", number: 1 });
    const second = track({ kind: "video", number: 2 });
    expect((await loadMediabunnyMetadata(input([first, second]), { number: null, sampleEntry: null })).videoTrack).toBe(
      first,
    );
    expect((await loadMediabunnyMetadata(input([first, second]), { number: 3, sampleEntry: null })).videoTrack).toBe(
      first,
    );
  });

  // mediabunny names only the codecs on its own list (H.264, HEVC, VP8, VP9, AV1 and ProRes among
  // video), not ffmpeg's QuickTime Motion JPEG, MPEG-2 and the rest, so such a track is named by its
  // sample entry, which the load reads off its own parse (see sampleEntryCodec).
  it("names a codec mediabunny does not by the track's sample entry", async () => {
    const plain = (await loadMediabunnyMetadata(input([track({ kind: "video", codec: null, codecString: null })])))
      .tracks[0];
    const meta = await loadMediabunnyMetadata(input([track({ kind: "video", codec: null, codecString: null })]), {
      number: 1,
      sampleEntry: "jpeg",
    });
    expect(meta.tracks[0]).toMatchObject({ codec: "unknown", codecString: "jpeg" });
    expect(meta.tracks[0].codecInfo?.family).toBe("Motion JPEG");
    // The chroma format is read as mediabunny reads the track, the entry's name or not.
    expect(meta.tracks[0].chroma).toEqual(plain.chroma);
  });

  it("keeps a codec string mediabunny gives a codec it does not name", async () => {
    const meta = await loadMediabunnyMetadata(input([track({ kind: "video", codec: null, codecString: "mp4v.6c" })]), {
      number: 1,
      sampleEntry: "jpeg",
    });
    expect(meta.tracks[0].codecString).toBe("mp4v.6c");
    expect(meta.tracks[0].codecInfo?.family).toBe("Motion JPEG");
  });

  it("leaves a codec mediabunny names to mediabunny, and the other tracks alone", async () => {
    const meta = await loadMediabunnyMetadata(
      input([track({ kind: "video" }), track({ kind: "video", number: 2, codec: null, codecString: null })]),
      { number: 1, sampleEntry: "jpeg" },
    );
    expect(meta.tracks.map((t) => [t.codecString, t.codecInfo?.family ?? null])).toEqual([
      ["avc1.640020", "H.264 / AVC"],
      [null, null],
    ]);
  });

  // The load hands over the place among the audio tracks of the one ffmpeg copies (see
  // defaultAudioTrackId), which the Inspect tab describes and the builder names the codec of.
  it("lists the audio track the load chose first among the audio tracks", async () => {
    const aac = track({ kind: "audio", number: 1 });
    const pcm = track({ kind: "audio", number: 2, codec: "pcm-s16", codecString: "pcm-s16" });
    const video = track({ kind: "video" });
    const meta = await loadMediabunnyMetadata(input([video, aac, pcm]), { number: 1, sampleEntry: null }, 2);
    expect(meta.tracks.map((t) => [t.kind, t.codec])).toEqual([
      ["video", "avc"],
      ["audio", "pcm-s16"],
      ["audio", "aac"],
    ]);
    expect(meta.videoTrack).toBe(video);
  });

  it("lists the audio tracks as they are where the load gave no place, or one no track has", async () => {
    const tracks = [track({ kind: "audio", number: 1 }), track({ kind: "audio", number: 2, codec: "opus" })];
    for (const number of [null, 3]) {
      const meta = await loadMediabunnyMetadata(input(tracks), null, number);
      expect(meta.tracks.map((t) => t.codec)).toEqual(["aac", "opus"]);
    }
  });

  it("has no frame rate and no video track for an audio-only file", async () => {
    const meta = await loadMediabunnyMetadata(input([track({ kind: "audio" })]));
    expect(meta.fps).toBeNull();
    expect(meta.videoTrack).toBeNull();
  });

  it("calls a codec the file does not name 'unknown'", async () => {
    const [t] = (await loadMediabunnyMetadata(input([track({ kind: "video", codec: null })]))).tracks;
    expect(t.codec).toBe("unknown");
  });

  it("still describes a track whose per-field reads fail", async () => {
    const meta = await loadMediabunnyMetadata(
      input([
        track({
          kind: "video",
          codecString: new Error("no config"),
          stats: new Error("unreadable"),
          colorSpace: new Error("unreadable"),
          hdr: new Error("unreadable"),
          description: new Error("unreadable"),
        }),
      ]),
    );
    expect(meta.tracks[0]).toMatchObject({
      kind: "video",
      codecString: null,
      packetRate: null,
      bitrate: null,
      colorSpace: null,
      hdr: false,
    });
    expect(meta.fps).toBeNull();
  });

  it("reports a file with no tracks at all as empty rather than failing", async () => {
    const meta = await loadMediabunnyMetadata(input([]));
    expect(meta.tracks).toEqual([]);
    expect(meta.videoTrack).toBeNull();
  });
});
