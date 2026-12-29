// The encoding engine: ffmpeg.wasm, lazy-loaded on first use, single-thread core.
//
// The original CDN-based version of this app loaded ffmpeg.wasm's UMD build via a raw <script> tag
// and hand-rolled a `classWorkerURL`/`importScripts` polyfill to make its worker chunk (itself
// fetched from a foreign CDN origin) work as a same-origin blob: URL (see the app's git history for
// the gory details). Now that `@ffmpeg/ffmpeg` is a proper ESM package dependency, Vite bundles its
// worker as part of the app's own same-origin build output and handles worker loading itself
// (`createViteConfig` from @brain-bbqs/config, which configs/vite.config.ts builds on, sets
// `worker: { format: "es" }` for exactly this), so none of that is needed anymore: `new FFmpeg()`
// + `ffmpeg.load()` just works.
//
// The ffmpeg-core.js/.wasm binaries themselves are still fetched from the jsdelivr CDN at runtime
// rather than bundled: they are ~30 MB and only needed by the minority of visits that actually run an
// encode. They are code from somewhere else, so each is held to its SHA-256 (see FFMPEG_CORE below).
//
// Must be the ESM core build, not the UMD one: @ffmpeg/ffmpeg's own worker (dist/esm/worker.js) is
// bundled by Vite as a module worker (`worker: { format: "es" }`), where `importScripts()` throws
// immediately, so the worker always falls into its `await import(coreURL)` branch. The UMD build
// isn't a valid ES module (no `default` export), so that import silently resolves to `undefined`
// and the worker throws "failed to import ffmpeg-core.js". The ESM build is a real module with a
// `default` export, matching what `import()` expects.
import { errorMessage } from "@brain-bbqs/utils";
import { FFmpeg } from "@ffmpeg/ffmpeg";
import { pinnedBlobUrls, type PinnedFile } from "./pinned";

// GitHub Pages serves no COOP/COEP headers, so only the single-threaded core can be used (no
// SharedArrayBuffer support), the same constraint the original CDN version worked under.
const FFMPEG_CORE_BASE = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm";

/**
 * The core's script and its WebAssembly. The version and the digests move together: one changed
 * without the other fails every encode. The digests are of the files in the npm package, which the CDN
 * serves unchanged; the `@ffmpeg/core` devDependency is that package at that version, and the tests
 * hold it to them.
 */
export const FFMPEG_CORE: readonly [script: PinnedFile, wasm: PinnedFile] = [
  {
    url: `${FFMPEG_CORE_BASE}/ffmpeg-core.js`,
    sha256: "67a48f11645f85439f3fde4f2119042c16b374b910206b7a7a24f342e28dcae3",
    mimeType: "text/javascript",
  },
  {
    url: `${FFMPEG_CORE_BASE}/ffmpeg-core.wasm`,
    sha256: "9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7",
    mimeType: "application/wasm",
  },
];

type FfmpegLogHandler = (message: string) => void;
type FfmpegProgressHandler = (ratio: number) => void;

/**
 * What the core prints on its way out. ffmpeg finishes by calling `exit()`, which Emscripten
 * reports by calling `abort()`, so this line ends a perfectly successful run as often as a failed
 * one and says nothing about which it was. It is kept out of the console rather than left sitting
 * under a completed encode looking like a crash; a run that really did fail rejects, and the
 * message it throws says so in words.
 */
const CORE_EXIT_NOISE = /^Aborted\(\)$/;

/**
 * Seconds at the `time=HH:MM:SS.mm` of an ffmpeg status line, or null for a line without one.
 *
 * Needed because the core's own progress events are a fraction of the *input's* duration: ask it
 * for 3 seconds out of a 30-second file and it reports 10% at the moment it finishes. Its status
 * lines carry the output timestamp itself, which divided by the length actually asked for is the
 * fraction of the work done.
 */
export function parseFfmpegTimeSeconds(line: string): number | null {
  const m = /time=\s*(-?)(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(line);
  if (!m) return null;
  // The first status line of a run reports a huge negative time, before anything has been written.
  if (m[1] === "-") return 0;
  return Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

let logHandler: FfmpegLogHandler | null = null;

/**
 * The core's two blob: URLs, shared by every instance. A crashed core has to be replaced by a fresh
 * one (see `guarded` below) and a pool runs several at once, and re-fetching ~30 MB for each would
 * make both prohibitive. The download happens once per page.
 */
let coreUrls: Promise<{ coreURL: string; wasmURL: string }> | null = null;

function loadCoreUrls(): Promise<{ coreURL: string; wasmURL: string }> {
  if (coreUrls) return coreUrls;
  logHandler?.("Downloading ffmpeg-core (~30 MB, first use only)…");
  coreUrls = pinnedBlobUrls(FFMPEG_CORE)
    .then(([coreURL, wasmURL]) => ({ coreURL, wasmURL }))
    // A failed download must not be remembered as the answer for every later attempt.
    .catch((err) => {
      coreUrls = null;
      throw err;
    });
  return coreUrls;
}

interface FfmpegRunResult {
  data: Uint8Array<ArrayBuffer>;
}

/** What a terminated core fails its calls with, in the library's own words, so a load that a reset
 * ended fails the same way as every other call the reset ended. */
function terminatedError(): Error {
  return new Error("called FFmpeg.terminate()");
}

/**
 * One loaded ffmpeg.wasm core, with its own virtual filesystem and its own log/progress callbacks.
 *
 * The core is single-threaded WebAssembly, so one of these can only ever encode one thing at a
 * time, but a machine has more than one CPU, and several instances encode side by side on them.
 * Everything an instance needs is per-instance for that reason: two encodes running at once cannot
 * share a filesystem they both write outputs into, nor a progress callback that would report each
 * other's frames.
 */
export interface FfmpegWorker {
  /** 0 for the app's default core; a pool numbers the rest from 1, for the log's benefit. */
  readonly id: number;
  /** Rebinds the log/progress callbacks for this core's next run. */
  setHandlers(onLog: FfmpegLogHandler | null, onProgress: FfmpegProgressHandler | null): void;
  load(): Promise<void>;
  /** Puts `data` in this core's filesystem as `name`, unless it already holds it. A reset meanwhile
   * fails it at once, as it fails every call in flight but a delete, whether the core was still
   * loading or already writing. */
  ensureInput(name: string, data: Uint8Array): Promise<void>;
  has(name: string): boolean;
  /** Runs `args` and reads the output back, leaving none of it in this core's filesystem. When ffmpeg
   * exits non-zero it fails with ffmpeg's own reason, reading none of it back, and the core is
   * replaced (see execToEnd in createFfmpegWorker). */
  run(args: string[], outputName: string): Promise<FfmpegRunResult>;
  /** Runs `args` and leaves the output in this core's filesystem for a later run to read. When ffmpeg
   * exits non-zero it fails as `run` does, the core replaced with everything it held. */
  runToFile(args: string[], outputName: string): Promise<void>;
  readFile(name: string): Promise<Uint8Array<ArrayBuffer>>;
  /** Removes `name` from this core's filesystem. Resolves whatever the core makes of it, a reset
   * meanwhile included, since a core thrown away holds nothing anyway: so code awaiting a delete
   * has to check for itself whether its run was stopped meanwhile. */
  deleteFile(name: string): Promise<void>;
  /** Throws the core away, closing one still loading too and failing every call waiting on either
   * but a delete (see deleteFile), so the next run builds a new one. */
  reset(): void;
}

export function createFfmpegWorker(id: number): FfmpegWorker {
  let instance: FFmpeg | null = null;
  let onLog: FfmpegLogHandler | null = null;
  let onProgress: FfmpegProgressHandler | null = null;
  /**
   * The names this core's filesystem is known to hold, so an input written once can be reused by
   * later runs instead of being sent over again. Cleared with the instance itself: a replaced core
   * starts with an empty filesystem, whatever the one before it held.
   */
  const files = new Set<string>();
  /** The first line the exec in flight has logged that says why a run would fail (see execToEnd and
   * exitReasonOf), cleared as each exec starts. Only the first is kept: later lines are mostly what
   * followed from it ("Error marking filters as finished"), and one line is all a message needs.
   * ffmpeg only logs while it runs, so every line read here is the exec's own. */
  let execReason: string | null = null;

  /** The load in flight, shared by every caller while it lasts. */
  let loading: Promise<FFmpeg> | null = null;
  /**
   * Ends the load in flight on the spot, for a reset. Closing the core it is loading fails that
   * core's load, as closing a core fails every call still in flight; a load still waiting on the
   * download of the core's files stops waiting, and the download carries on for the next load.
   */
  let abandonLoad: (() => void) | null = null;
  /**
   * How many times the core has been reset, which a load compares against at each step to learn it
   * was overtaken. A reset can land after the download or the load has finished but before the step
   * after it has run: past the download, that step would start a core nothing closes again, and past
   * the load, it would install the core the reset has just closed, for the next call to fail on.
   */
  let generation = 0;

  const ensureLoaded = (): Promise<FFmpeg> => {
    if (instance) return Promise.resolve(instance);
    if (loading) return loading;
    const ffmpeg = new FFmpeg();
    ffmpeg.on("log", ({ message }) => {
      if (execReason == null) execReason = exitReasonOf(message);
      if (!CORE_EXIT_NOISE.test(message.trim())) onLog?.(message);
    });
    ffmpeg.on("progress", ({ progress }) => onProgress?.(progress));
    const started = generation;
    const current = (): boolean => started === generation;
    const abandoned = new Promise<never>((_, reject) => {
      abandonLoad = () => {
        ffmpeg.terminate();
        reject(terminatedError());
      };
    });
    loading = (async () => {
      try {
        const urls = await Promise.race([loadCoreUrls(), abandoned]);
        if (!current()) throw terminatedError();
        await ffmpeg.load(urls);
        if (!current()) throw terminatedError();
      } catch (err) {
        // A reset has closed the core already and left `loading` to the next load. Any other failure
        // closes it here, so a core that will never be used leaves no worker behind.
        if (current()) {
          ffmpeg.terminate();
          loading = null;
          abandonLoad = null;
        }
        throw err;
      }
      loading = null;
      abandonLoad = null;
      instance = ffmpeg;
      return ffmpeg;
    })();
    return loading;
  };

  const deleteFile = async (name: string): Promise<void> => {
    files.delete(name);
    await instance?.deleteFile(name).catch(() => {});
  };

  const reset = (): void => {
    generation++;
    abandonLoad?.();
    abandonLoad = null;
    loading = null;
    instance?.terminate();
    instance = null;
    files.clear();
  };

  /**
   * One call into the core. Anything that rejects here reached us through the worker's catch-all,
   * which means the call into wasm threw rather than ffmpeg merely exiting non-zero. The instance is
   * not to be trusted afterwards, so it goes rather than being left to fail every later run.
   */
  const guarded = async <T>(attempt: () => Promise<T>): Promise<T> => {
    try {
      return await attempt();
    } catch (err) {
      reset();
      throw new Error(describeFfmpegFailure(err), { cause: err });
    }
  };

  /**
   * Runs `args`, failing unless ffmpeg exits 0, with the first line ffmpeg logged that says why
   * (see describeFfmpegExit). ffmpeg refusing a command, or giving up on one part-way, exits non-zero
   * rather than rejecting, and can leave part of an output behind: kept, it would be saved or
   * measured as the encode, or skipped by later runs as already written.
   *
   * The core goes too, with that output and everything else it held. FFmpeg's own globals outlive an
   * exec in @ffmpeg/core, whose reset between runs sets only the exit code and the timeout: after a
   * run whose decodes failed (an AV1 file, which this core cannot decode), a cut and an encode of an
   * H.264 file on the same core wrote all of their output and still exited 69, as if most of their
   * frames had failed to decode, and went on doing so after another file was loaded. A core built
   * afresh holds none of that, and the runs that use one write their inputs into it again (see
   * ensureInput).
   */
  const execToEnd = async (ffmpeg: FFmpeg, args: string[]): Promise<void> => {
    execReason = null;
    const code = await guarded(() => ffmpeg.exec(args));
    if (code !== 0) {
      const reason = execReason;
      reset();
      throw new Error(describeFfmpegExit(code, reason));
    }
  };

  // ffmpeg.wasm's FileData type is generically `Uint8Array<ArrayBufferLike> | string`; copying into a
  // fresh Uint8Array guarantees a plain ArrayBuffer-backed view, which is what Blob/BlobPart expect.
  const readCopy = async (ffmpeg: FFmpeg, name: string): Promise<Uint8Array<ArrayBuffer>> =>
    new Uint8Array((await ffmpeg.readFile(name)) as Uint8Array);

  return {
    id,
    setHandlers(log, progress) {
      onLog = log;
      onProgress = progress;
      // The core download announces itself through whichever handler is current.
      if (id === 0) logHandler = log;
    },
    async load() {
      await ensureLoaded();
    },
    /**
     * A *copy* goes over, because `writeFile` posts the array to the worker with its buffer in the
     * transfer list, which detaches the caller's own array: without the copy, a second write of the
     * same input fails with "an ArrayBuffer is detached and could not be cloned", and a second
     * write is exactly what a crashed core (replaced, with an empty filesystem), a fresh run, or a
     * second core in the pool asks for.
     */
    async ensureInput(name, data) {
      if (files.has(name)) return;
      const ffmpeg = await ensureLoaded();
      await ffmpeg.writeFile(name, new Uint8Array(data));
      files.add(name);
    },
    has(name) {
      return files.has(name);
    },
    async run(args, outputName) {
      const ffmpeg = await ensureLoaded();
      await execToEnd(ffmpeg, args);
      const data = await guarded(() => readCopy(ffmpeg, outputName));
      // Only on the way out of a healthy run: a dead instance has no filesystem left to tidy.
      await deleteFile(outputName);
      return { data };
    },
    async runToFile(args, outputName) {
      await execToEnd(await ensureLoaded(), args);
      files.add(outputName);
    },
    async readFile(name) {
      return readCopy(await ensureLoaded(), name);
    },
    deleteFile,
    reset,
  };
}

/**
 * The core every part of the app reaches for by default, and the one a pool's extra cores are extra
 * to. setFfmpegHandlers, ensureFfmpegLoaded and runFfmpegEncode below drive it for the whole-file
 * encode (ui/inBrowserEncode), which runs on this core alone; sample runs and sweeps take pooled
 * workers.
 */
export const defaultFfmpegWorker = createFfmpegWorker(0);

export function setFfmpegHandlers(onLog: FfmpegLogHandler | null, onProgress: FfmpegProgressHandler | null): void {
  defaultFfmpegWorker.setHandlers(onLog, onProgress);
}

export async function ensureFfmpegLoaded(): Promise<void> {
  await defaultFfmpegWorker.load();
}

/**
 * Writes `inputData` to ffmpeg.wasm's virtual filesystem, runs `args` (which must reference
 * `inputName`/`outputName`), reads the result back out, and cleans up both virtual files.
 */
export async function runFfmpegEncode(
  args: string[],
  inputName: string,
  inputData: Uint8Array,
  outputName: string,
): Promise<FfmpegRunResult> {
  await defaultFfmpegWorker.ensureInput(inputName, inputData);
  try {
    return await defaultFfmpegWorker.run(args, outputName);
  } finally {
    await defaultFfmpegWorker.deleteFile(inputName);
  }
}

/** What a line of ffmpeg's log has to say for it to be a reason a run failed. */
const FAILURE_WORDS =
  /error|fail|invalid|not found|not supported|not implemented|unsupported|cannot|could not|no such|doesn't|unable/i;

/** The lines that end a failed run whatever failed it, so they say nothing about why. The second ends
 * every run (see CORE_EXIT_NOISE). */
const NO_REASON = /^Conversion failed!?$|^Aborted\(\)$/;

/**
 * Why a run failed, if this line of ffmpeg's log says: the line, without the "[decoder @ 0x…]"
 * prefix that names the part of ffmpeg speaking or the full stop it ends on, and without the "Last
 * message repeated" tallies ffmpeg runs on after a line it repeated. Null for a line that names no
 * failure, such as a status line or the "Conversion failed!" that ends every failed run.
 *
 * Measured on the in-browser core: an AV1 encode's first such line is the decoder saying the
 * platform has no hardware acceleration for AV1, and a cut of a codec the core has no parser for
 * gives "Could not find codec parameters for stream 0 (…): unknown codec". The last such line is
 * what followed from the first ("Error marking filters as finished"), which says nothing a reader
 * can act on.
 */
export function exitReasonOf(line: string): string | null {
  const text = line.replace(/(\s*Last message repeated \d+ times)+/g, "").trim();
  if (!text || NO_REASON.test(text) || !FAILURE_WORDS.test(text)) return null;
  return text.replace(/^\[[^\]]*@ 0x[0-9a-f]+\]\s*/i, "").replace(/\.+$/, "");
}

/**
 * The message a run ffmpeg exited `code` from fails with: the code and `reason`, the first line of
 * its log that said why (see exitReasonOf). An exit of 69 with no such line is ffmpeg's own limit on
 * frames that failed to decode, more than two thirds of them, which it says no more about.
 */
export function describeFfmpegExit(code: number, reason: string | null): string {
  if (reason) return `ffmpeg exited with code ${code}: ${reason}`;
  if (code === 69) return "ffmpeg exited with code 69: more than two thirds of the frames it decoded had errors";
  return `ffmpeg exited with code ${code}`;
}

/** What either crash message ends with: the command is not to blame, and the core was replaced. */
const CRASH_REMAINDER =
  "The command itself is sound: run it outside the browser for the exact result. " +
  "The encoder has been reset, so the next run starts from a fresh core.";

/**
 * Turns a crash inside the core into something a reader can act on. Emscripten's `abort()` says
 * only "Aborted()": the encode it was running is gone, and the reason for it is inside a 30 MB
 * binary we did not build, so the useful part of the message is what to try instead.
 */
function describeFfmpegFailure(err: unknown): string {
  const raw = errorMessage(err).trim();
  // The core's own words for running out of memory, which say nothing about what to do about it.
  if (/memory access out of bounds|out of memory|allocation failed/i.test(raw)) {
    return (
      `ffmpeg.wasm ran out of memory (${raw}). The core gets a fixed slice of the tab's memory, and ` +
      `x264 asks for more of it the larger the frame, the longer the segment and the slower the ` +
      `preset. A smaller resolution, fewer or shorter segments, or a quicker preset usually gets ` +
      `through. ${CRASH_REMAINDER}`
    );
  }
  if (!/abort/i.test(raw)) return raw;
  return (
    `ffmpeg.wasm crashed part-way through (${raw}). The in-browser core is a single-threaded build, ` +
    `and the slowest x264 presets ask far more of it than the faster ones; a quicker preset or a ` +
    `shorter segment usually gets through. ${CRASH_REMAINDER}`
  );
}
