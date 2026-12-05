// Several ffmpeg.wasm cores at once, for work that is many independent encodes.
//
// The core is single-threaded WebAssembly, so one of them uses one CPU however many the machine
// has. A matrix sweep is dozens of encodes that do not depend on each other, which is the shape of
// work a pool exists for: N cores on N CPUs finish it in roughly a fraction N of the time.
//
// What it costs is memory. Each core compiles its own ~30 MB module and keeps its own heap and
// filesystem, so the pool is small and deliberately leaves a CPU for the page itself. Where the file
// allows it, the stretches being encoded are cut out of the video beforehand (see the snippet cutting
// in ui/segmentRun, which both encoding tabs run), a few hundred kilobytes a core. Where it does not,
// each core is handed its own copy of the whole video, so it goes to only as many cores as
// WHOLE_FILE_POOL_BYTES allows.
//
// Cores are kept between runs rather than built per run. Loading one is not free, and each carries
// the cut stretches it has already been given, which is exactly what the next run over the same
// seconds wants.

import { createFfmpegWorker, defaultFfmpegWorker, type FfmpegWorker } from "./ffmpegEngine";

/**
 * The most cores to run at once.
 *
 * Four is well past the point where a browser tab's memory is the binding constraint rather than
 * the CPU count, and a sweep long enough to want more is one to run natively from the copied
 * command anyway.
 */
export const MAX_POOL_WORKERS = 4;

/** Cores beyond the default one, created on demand and kept for later runs. */
const extraWorkers: FfmpegWorker[] = [];

/**
 * How many cores to run for `items` pieces of work.
 *
 * One CPU is left to the page, which has a progress bar to paint and a grid to redraw while the
 * encoding runs; a tab that hands every core to ffmpeg reports its own progress in lurches. There
 * is also no point in more cores than there is work.
 */
export function poolSizeFor(items: number, hardwareConcurrency = navigator.hardwareConcurrency): number {
  const cpus = Number.isFinite(hardwareConcurrency) && hardwareConcurrency > 0 ? hardwareConcurrency : 2;
  return Math.max(1, Math.min(MAX_POOL_WORKERS, cpus - 1, items));
}

/**
 * How many bytes of whole-video copies the pool's cores may hold between them while each trims its
 * stretches out of the whole video (see segmentRun's prepareRun), which every core does for a file
 * with nothing to cut stretches out at. Each holds its own copy for the run, and decodes it from the
 * start for every stretch: in Chromium a 611 MB recording took the page's renderer to 2.8 GB on one
 * core and 4.7 GB on three. Half a gigabyte keeps a short clip's run on every core and a long
 * recording's on one.
 */
export const WHOLE_FILE_POOL_BYTES = 512 * 2 ** 20;

/** How many cores a whole video of `bytes` may be handed to at once (see WHOLE_FILE_POOL_BYTES): at
 * least one, and no limit for a video whose size is not known. */
export function wholeFileCores(bytes: number): number {
  return bytes > 0 ? Math.max(1, Math.floor(WHOLE_FILE_POOL_BYTES / bytes)) : Infinity;
}

/** `count` cores, the app's default one first, the rest created once and reused after that. */
export function ffmpegPool(count: number): FfmpegWorker[] {
  const wanted = Math.max(1, count);
  while (extraWorkers.length < wanted - 1) extraWorkers.push(createFfmpegWorker(extraWorkers.length + 1));
  return [defaultFfmpegWorker, ...extraWorkers.slice(0, wanted - 1)];
}

/**
 * Runs `work` over `queue` on every core at once, each taking the next item as it frees up.
 *
 * The queue is read live rather than sliced up front, so an item appended while the run is going
 * (a square retried mid-sweep) is picked up by whichever core reaches it, and the outer loop
 * catches the case where every core had already stopped when it arrived.
 *
 * A failed item is that item's problem: `work` is expected to record the failure against it, and
 * one failure does not end the run, since finding out what this file and this browser can do is
 * usually the point. A `work` that throws anyway ends the run: no core is handed another item, the
 * ones already in flight are waited for, and the first error is rethrown, so the caller never moves
 * on while a core is still encoding for it.
 */
export async function drainWithPool<T>(
  queue: T[],
  workers: FfmpegWorker[],
  work: (item: T, worker: FfmpegWorker) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  let next = 0;
  // A list rather than a variable reassigned inside the callbacks, which type narrowing outside
  // them would still read as never set.
  const errors: unknown[] = [];
  const more = (): boolean => next < queue.length && !errors.length && !shouldStop();
  while (more()) {
    await Promise.all(
      workers.map(async (worker) => {
        // The bound is tested before an index is claimed: a core that claimed first and then found
        // the queue empty would leave `next` past the end, where an item appended later is skipped.
        while (more()) {
          // Read and claim in one step: JavaScript runs this to completion before any other core's
          // turn, so two of them cannot take the same item.
          const item = queue[next++];
          try {
            await work(item, worker);
          } catch (error) {
            errors.push(error);
            return;
          }
        }
      }),
    );
  }
  if (errors.length) throw errors[0];
}
