// What the in-browser core (@ffmpeg/core 0.12.10, which is FFmpeg 5.1.4) logged on runs measured to
// fail, line by line as its log events hand them over, for the tests of how a failure is described.
// Each is abridged to the lines around the ones that matter: the banner, the first failures, the end.

/** An AV1 file encoded with libx264. The core's only AV1 decoder needs a hardware accelerator, which
 * WebAssembly has none of, so every frame fails and ffmpeg exits 1. */
export const AV1_ENCODE_LOG: readonly string[] = [
  "ffmpeg version 5.1.4 Copyright (c) 2000-2023 the FFmpeg developers",
  "  configuration: --target-os=none --arch=x86_32 --enable-cross-compile --disable-asm --enable-gpl --enable-libx264",
  // FFmpeg's own spelling.
  "[av1 @ 0xdeee10] Your platform doesn't suppport hardware accelerated AV1 decoding.", // codespell:ignore suppport
  "[av1 @ 0xdeee10] Failed to get pixel format.",
  "[av1 @ 0xdeee10] Missing Sequence Header.",
  "    Last message repeated 1 times    Last message repeated 2 times    Last message repeated 3 times",
  "Stream mapping:",
  "  Stream #0:0 -> #0:0 (av1 (native) -> h264 (libx264))",
  "Error while decoding stream #0:0: Function not implemented",
  "Cannot determine format of input stream 0:0 after EOF",
  "Error marking filters as finished",
  "Conversion failed!",
  "Aborted()",
];

/** What the run above is said to have failed with: its first line naming a failure, without the
 * decoder's prefix or its full stop. */
export const AV1_EXIT_REASON = "Your platform doesn't suppport hardware accelerated AV1 decoding"; // codespell:ignore suppport

/** A stream copy of an H.265 file whose sample entry was renamed to vvc1, a codec the core has no
 * decoder for (nor a parser), so even a cut fails, exiting 1. */
export const UNKNOWN_CODEC_CUT_LOG: readonly string[] = [
  "ffmpeg version 5.1.4 Copyright (c) 2000-2023 the FFmpeg developers",
  "[mov,mp4,m4a,3gp,3g2,mj2 @ 0xdeea80] Could not find codec parameters for stream 0 (Video: none (vvc1 / 0x31637676), none(progressive), 320x240, 207 kb/s): unknown codec",
  "Consider increasing the value for the 'analyzeduration' (0) and 'probesize' (5000000) options",
  "[mp4 @ 0xe02420] Could not find tag for codec none in stream #0, codec not currently supported in container",
  "Could not write header for output file #0 (incorrect codec parameters ?): Invalid argument",
  "Error initializing output stream 0:1 -- ",
  "    Last message repeated 1 times    Last message repeated 1 times",
  "Aborted()",
];

/** A cut of an H.264 file on a core whose previous run decoded an AV1 file: the cut wrote all of its
 * output, but FFmpeg's count of frames that failed to decode outlives a run, so it exited 69 with no
 * line saying why. */
export const LEFTOVER_ERRORS_CUT_LOG: readonly string[] = [
  "Stream mapping:",
  "  Stream #0:0 -> #0:0 (copy)",
  "  Stream #0:1 -> #0:1 (copy)",
  "frame=   62 fps=0.0 q=-1.0 Lsize=     100kB time=00:00:01.52 bitrate= 536.9kbits/s speed= 533x    ",
  "video:80kB audio:16kB subtitle:0kB other streams:0kB global headers:0kB muxing overhead: 3.685072%",
  "Conversion failed!",
  "Aborted()",
];
