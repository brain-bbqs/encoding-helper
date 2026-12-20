// What the in-browser ffmpeg cannot do with a loaded file, said before an encode is started rather
// than after every one of them has failed: decode its video, copy its audio into an MP4, or copy its
// stretches into one.

import type { TrackInfo } from "./types";

/**
 * Why ffmpeg.wasm cannot encode from a video track, or null when nothing rules it out.
 *
 * @ffmpeg/core 0.12.10 is FFmpeg 5.1.4 built without libdav1d or libaom, so the only AV1 decoder it
 * has is FFmpeg's own, which decodes through a hardware accelerator, and WebAssembly has none: every
 * frame fails, and so does every encode, in a fraction of a second. A stream copy still goes through,
 * since it decodes nothing, but every encode starts by decoding. mediabunny names the codec "av1";
 * the codec string catches one it gives no name, by its sample entry (av01, or Dolby Vision's dav1).
 *
 * Other codecs the core cannot decode are left to fail, which then says why in ffmpeg's own words
 * (see describeFfmpegExit).
 */
export function coreDecodeRefusal(track: Pick<TrackInfo, "codec" | "codecString"> | null): string | null {
  if (!track) return null;
  const isAv1 = track.codec === "av1" || /^(av01|dav1)(\.|$)/.test(track.codecString ?? "");
  if (!isAv1) return null;
  return (
    "This video is AV1, which the in-browser ffmpeg (ffmpeg.wasm) cannot decode, so it cannot be " +
    "encoded here. The command runs as it is with ffmpeg installed on your own machine."
  );
}

/**
 * The audio sample entries @ffmpeg/core 0.12.10's FFmpeg 5.1 copies into an MP4 as they are, as
 * measured: AAC (and whatever else a file holds under `mp4a`), AC-3, E-AC-3, Opus, ALAC, QuickTime's
 * MP3 and MP2, and DTS, which a MOV holds under the entries mp4ra.org registers for it (`dtsc`, and
 * `dtsh`, `dtsl`, `dtse` for its extensions) or QuickTime's `DTS `. Its MP4 muxer refuses PCM ("Could
 * not find tag for codec pcm_s16le in stream #1, codec not currently supported in container"), which a
 * MOV holds as `sowt`, `twos`, `in24`, `fl32`, `lpcm` and the like, and G.711 (`ulaw`, `alaw`) and IMA
 * ADPCM (`ima4`) with it, and writes FLAC and TrueHD only when told to accept experimental features.
 * FFmpeg 6.1 writes PCM into an MP4 as `ipcm`, which few players read, and still refuses G.711.
 */
const MP4_AUDIO_ENTRIES = new Set([
  "mp4a",
  "ac-3",
  "ec-3",
  "Opus",
  "alac",
  ".mp3",
  ".mp2",
  "dtsc",
  "dtsh",
  "dtsl",
  "dtse",
  "DTS ",
]);

/**
 * Whether the MP4 every encode writes holds the audio of the sample entry `entry` (see
 * sampleEntryCodec) as it is, so a copy of it can keep it. An entry the parse could not read is not
 * one known to fit.
 */
export function mp4HoldsAudio(entry: string | null): boolean {
  return entry != null && MP4_AUDIO_ENTRIES.has(entry);
}

/**
 * The container a stretch of the loaded file is copied into ahead of its encodes (see
 * AppState.cutContainer), of a file whose video track `video` is (listed by mp4box or not, under the
 * sample entry `entry`, see ChosenVideoTrack and sampleEntryCodec) and whose audio fits an MP4 or not.
 *
 * An MP4 where both fit one: video mp4box lists a track for, or held under an MP4's own `mp4v`
 * (MPEG-4 Part 2, MPEG-2, Motion JPEG, PNG and JPEG 2000 alike), beside audio mp4HoldsAudio holds. A
 * MOV otherwise, whose muxer takes the ProRes, DNxHR, QuickTime Motion JPEG, PCM and G.711 an MP4's
 * refuses. ffmpeg's MOV muxer refuses the Opus and Vorbis an MP4 holds ("opus only supported in MP4"),
 * so a stretch of an MP4 has to go into an MP4.
 */
export function cutContainerFor(
  video: { listed: boolean; entry: string | null },
  audioFitsMp4: boolean,
): "mp4" | "mov" {
  const mp4v = video.entry === "mp4v" || !!video.entry?.startsWith("mp4v.");
  return (video.listed || mp4v) && audioFitsMp4 ? "mp4" : "mov";
}
