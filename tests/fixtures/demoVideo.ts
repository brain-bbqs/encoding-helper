// The video the integration tests load, built on the spot rather than committed.
//
// The app no longer ships a sample file: the demo set lives on the EMBER archive (see
// src/lib/demoArchive.ts), and a video blob committed here to stand in for it would sit in the git
// history forever, which is the thing the move to the archive was for. So the tests mock the
// archive (tests/integration/demoArchive.ts) and serve these bytes, generated once per checkout by
// the Playwright global setup and kept out of git.
//
// It is deliberately shaped like the reference demo: thirty seconds, a three-second GOP, a CRF
// encode (so the bitrate plot has a shape rather than a flat line), AAC audio, and faststart. The
// same video written as fragments sits beside it for the tests of how such files are read, a short one
// in the demo set's Motion JPEG for those of a codec no browser decodes, and a short one encoded with
// intra refresh for those of keyframes a decoder cannot start on.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURE_DIR = join(fileURLToPath(new URL(".", import.meta.url)), ".generated");

const FIXTURE_PATH = join(FIXTURE_DIR, "demo-reference.mp4");

/** The fixture's length, which the bitrate plot's one-window-per-second binning is read against. */
export const FIXTURE_SECONDS = 30;

/** The fixtures' frame rate. */
export const FIXTURE_FPS = 30;

/** Builds the fixture if it is not already there, and returns its path. */
export function buildFixtureVideo(): string {
  return buildVideo(FIXTURE_PATH, FIXTURE_SECONDS, h264Output("+faststart"));
}

/**
 * The same video as ffmpeg's `-movflags frag_keyframe` writes it, built if it is not already there:
 * a fragment from every keyframe, with no empty moov ahead of them, so the first fragment's samples
 * (its first GOP, three seconds) are in the moov's own sample table and the rest in moof boxes after
 * it. With `global_sidx` as well, ffmpeg inserts its sidx boxes ahead of the fragments once they are
 * written and leaves each moof pointing where its data was before that: short of it, so past the first
 * fragment nothing decodes. With `empty_moov` too, the first fragment is a moof like the rest, and
 * nothing decodes at all. Returns its path.
 */
export function buildFragmentedFixtureVideo(
  movflags: "frag_keyframe" | "frag_keyframe+global_sidx" | "frag_keyframe+empty_moov+global_sidx" = "frag_keyframe",
): string {
  return buildVideo(
    join(FIXTURE_DIR, `demo-reference-${movflags.replace(/\+/g, "-")}.mp4`),
    FIXTURE_SECONDS,
    h264Output(movflags),
  );
}

/** How long the Motion JPEG fixture runs: every frame is a whole JPEG, so it is kept short. */
export const MJPEG_FIXTURE_SECONDS = 6;

/**
 * The demo set's Motion JPEG file as scripts/generate-demos.sh writes it, from six seconds of the same
 * picture and tone, built if it is not already there: every frame a JPEG, under QuickTime's `jpeg`
 * sample entry (which mp4box lists no video track for), beside 16-bit PCM, in a MOV. No browser
 * decodes its video, and an MP4 cannot hold its audio as it is. Returns its path.
 */
export function buildMjpegFixtureVideo(): string {
  const output = ["-c:v", "mjpeg", "-q:v", "6", "-pix_fmt", "yuvj420p", "-c:a", "pcm_s16le"];
  return buildVideo(join(FIXTURE_DIR, "demo-mjpeg.mov"), MJPEG_FIXTURE_SECONDS, output);
}

/** How many frames the intra-refresh fixture has. */
export const INTRA_REFRESH_FIXTURE_FRAMES = 6 * FIXTURE_FPS;

/**
 * Six seconds of the same video encoded with x264's intra refresh, built if it is not already there:
 * after its first frame no picture stands on its own, and each cycle that rebuilds the picture, one
 * strip a frame, starts on a recovery point that ffmpeg marks a keyframe. Returns its path.
 */
export function buildIntraRefreshFixtureVideo(): string {
  const seconds = INTRA_REFRESH_FIXTURE_FRAMES / FIXTURE_FPS;
  return buildVideo(join(FIXTURE_DIR, "intra-refresh.mp4"), seconds, h264Output("+faststart", "intra-refresh=1"));
}

/** The reference encode's output options, written into the container `movflags` describe, with any
 * further `x264Params` on top. */
function h264Output(movflags: string, ...x264Params: string[]): string[] {
  return [
    "-c:v",
    "libx264",
    // x264 splits a frame across its worker threads, and how it splits depends on how many
    // there are, which is the runner's core count. Left to itself the same command re-encodes
    // to different bytes on a differently-sized machine, and those bytes are on screen in the
    // snapshots (box offsets, sizes, the bitrate plot's shape), so the run reads as a visual
    // change with no code change behind it. One thread is slower and deterministic.
    "-threads",
    "1",
    // x264 also picks some algorithms by CPU (its float mbtree propagation and an asm-only
    // intra mode search), so an AVX-512 runner and an AVX2 one encoded different bytes and a
    // few bitrate-plot steps moved between builds. This pins both to the portable versions,
    // at no measurable cost; -cpuflags above does not reach x264, which detects the CPU itself.
    "-x264-params",
    ["cpu-independent=1", ...x264Params].join(":"),
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(FIXTURE_FPS * 3),
    "-c:a",
    "aac",
    "-b:a",
    "64k",
    "-movflags",
    movflags,
  ];
}

/**
 * Encodes `seconds` of the test picture and tone to `path` with the output options `output`, unless
 * the file is already there.
 *
 * ffmpeg is taken from FFMPEG_PATH or the PATH. It is a hard requirement rather than a skip: a
 * silently skipped suite is worse than a loud missing dependency, and this repository already needs
 * ffmpeg to generate the demo set it is standing in for.
 */
function buildVideo(path: string, seconds: number, output: string[]): string {
  if (existsSync(path)) return path;
  mkdirSync(FIXTURE_DIR, { recursive: true });
  const ffmpeg = process.env.FFMPEG_PATH ?? "ffmpeg";
  try {
    execFileSync(
      ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        // FFmpeg's own SIMD in the AAC encoder rounds differently by CPU level (a runner without
        // AVX2/FMA3 writes other audio bytes), and the audio's bytes move the file size and the
        // atom offsets on screen. The plain C paths cost about a tenth of a second here.
        "-cpuflags",
        "0",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=320x240:rate=${FIXTURE_FPS}:duration=${seconds}`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=440:duration=${seconds}`,
        ...output,
        path,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
  } catch (err) {
    throw new Error(
      `Could not build the test video with "${ffmpeg}". The integration tests need ffmpeg on the ` +
        `PATH, or FFMPEG_PATH pointing at one.\n${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return path;
}
