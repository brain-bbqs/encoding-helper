// mediabunny metadata extraction: flattens a mediabunny Input's format/tracks/tags into the
// TrackInfo[] shape the Inspect tab and the Full Analysis document render.

import type { Input, InputTrack } from "mediabunny";
import { describeChromaFormat } from "./chromaFormat";
import { describeCodec, describeSampleEntry } from "./codecKb";
import type { MediabunnyMetadata, TrackInfo } from "./types";

/**
 * The video track the load chose off the app's own parse of the file (see chooseVideoTrack), as
 * mediabunny is to find it: its place among the file's video tracks, counting from 1 as mediabunny
 * numbers them, or null where the parse could not say; and what its sample entry calls its codec (see
 * sampleEntryCodec), which names a codec mediabunny has no name for.
 */
export interface ParsedVideoTrack {
  number: number | null;
  sampleEntry: string | null;
}

/** Describes `t`; `sampleEntry` is what the parse read its sample entry as, for the track the tabs
 * read, which names its codec where mediabunny does not (see ParsedVideoTrack). */
async function describeTrack(t: InputTrack, sampleEntry: string | null): Promise<TrackInfo> {
  const [codecString, stats] = await Promise.all([
    t.getCodecParameterString().catch(() => null),
    t.computePacketStats().catch(() => null),
  ]);
  const named = !!t.codec;
  const d: TrackInfo = {
    kind: t.isVideoTrack() ? "video" : t.isAudioTrack() ? "audio" : "other",
    codec: t.codec || "unknown",
    codecString: named ? codecString : (codecString ?? sampleEntry),
    codecInfo: named ? describeCodec(t.codec, codecString) : describeSampleEntry(sampleEntry),
    packetRate: stats ? stats.averagePacketRate : null,
    bitrate: stats ? stats.averageBitrate : null,
  };
  if (t.isVideoTrack()) {
    // The decoder config is fetched for its `description`, the container's codec configuration
    // record, which is where the chroma format is stated when it is stated at all.
    const [color, hdr, config] = await Promise.all([
      t.getColorSpace().catch(() => null),
      t.hasHighDynamicRange().catch(() => false),
      t.getDecoderConfig().catch(() => null),
    ]);
    d.codedWidth = t.codedWidth;
    d.codedHeight = t.codedHeight;
    d.displayWidth = t.displayWidth;
    d.displayHeight = t.displayHeight;
    d.rotation = t.rotation;
    d.colorSpace = color;
    d.chroma = describeChromaFormat(t.codec, codecString, config?.description ?? null);
    d.hdr = hdr;
  }
  if (t.isAudioTrack()) {
    d.sampleRate = t.sampleRate;
    d.channels = t.numberOfChannels;
  }
  return d;
}

/**
 * Everything the app reads off `input`. The video track the tabs read is `video`'s, found by its place
 * among the video tracks, else the first: mediabunny's own primary track is not always the one ffmpeg
 * encodes, which the load's choice is (see chooseVideoTrack). The audio track they read is the one at
 * `audioNumber` among the audio tracks (counting from 1, as mediabunny does), else the first: the one
 * ffmpeg copies (see defaultAudioTrackId). Each is listed first among its kind in `tracks`, which every
 * tab finds it by (see videoTrackInfo and audioTrackInfo); the kinds keep their order.
 */
export async function loadMediabunnyMetadata(
  input: Input,
  video: ParsedVideoTrack | null = null,
  audioNumber: number | null = null,
): Promise<MediabunnyMetadata> {
  const [format, mimeType, duration, tracks, tags] = await Promise.all([
    input.getFormat(),
    input.getMimeType(),
    input.computeDuration(),
    input.getTracks(),
    input.getMetadataTags(),
  ]);
  const videos = tracks.filter((t) => t.isVideoTrack());
  const audios = tracks.filter((t) => t.isAudioTrack());
  const videoTrack = videos.find((t) => t.number === video?.number) ?? videos.at(0) ?? null;
  const audioTrack = audios.find((t) => t.number === audioNumber) ?? audios.at(0);
  // Each chosen track and the first of its kind trade places, which leaves every other where it was.
  const swap = new Map<InputTrack, InputTrack>();
  for (const [chosen, first] of [
    [videoTrack, videos.at(0)],
    [audioTrack, audios.at(0)],
  ]) {
    if (chosen && first) swap.set(first, chosen).set(chosen, first);
  }
  const ordered = tracks.map((t) => swap.get(t) ?? t);

  const result: MediabunnyMetadata = {
    format: format.name,
    mimeType,
    duration,
    tags,
    tracks: [],
    videoTrack,
    fps: null,
  };

  for (const t of ordered) {
    const d = await describeTrack(t, t === videoTrack ? (video?.sampleEntry ?? null) : null);
    // The rate of the track the tabs read, rather than of whichever video track came last.
    if (t === videoTrack) result.fps = d.packetRate;
    result.tracks.push(d);
  }
  return result;
}
