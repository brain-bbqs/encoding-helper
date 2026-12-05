// Which loaded videos the in-browser ffmpeg cannot encode from, said before an encode is started
// rather than after every one of them has failed.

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
