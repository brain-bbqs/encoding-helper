// A stand-in for @ffmpeg/ffmpeg's FFmpeg class that fakes the core alone: the real engine, pool and
// run code sit between a test and this class, so what a test drives is what the page runs. Each
// exec is scripted through the control object a test file hoists, and the core keeps to the real
// one's contract where the engine relies on it:
//
// - exec hands the script what prints a line to the core's log, and resolves ffmpeg's exit code;
// - terminate() rejects every call still in flight with "called FFmpeg.terminate()";
// - readFile hands back as many bytes as the control's `sizeOf` says the last exec's output came to;
// - with the control's `leaky` set, an exec exiting non-zero leaves its core exiting 69 from then on.
//
// Unlike helpers/realisticCore, nothing is answered in a macrotask of its own and there is no
// filesystem: a call finishes as soon as its script does.
//
// Imports nothing, so a test file's vi.mock factory can import it.

/** What the faked cores were asked to do, and what a test wants the next call to do. */
export interface FakeCoreControl {
  execs: string[][];
  terminated: number;
  /** How many bytes a readFile hands back, read off the core's last exec, so outputs can differ. */
  sizeOf: (args: string[]) => number;
  /** Stands in for the encode itself; unset, it finishes at once with nothing said. It is handed what
   * prints a line to the core's log, and resolves the exit code, as the real core's exec does: 0
   * when it resolves nothing. */
  exec: ((args: string[], handle: { log(message: string): void }) => Promise<number | void>) | null;
  /** Stand in for a core's load, an input written to it and a file deleted from it while set, so a
   * test can hold one part-way through. All finish at once while unset. */
  load?: (() => Promise<void>) | null;
  writeFile?: ((path: string) => Promise<void>) | null;
  deleteFile?: ((path: string) => Promise<void>) | null;
  /** Where present, the paths written into the cores, and deleted from them, in order. */
  writes?: string[];
  deletes?: string[];
  /**
   * Where set, a core that has run an exec exiting non-zero exits 69 from every exec after it, as the
   * real core was measured to: FFmpeg's count of frames that failed to decode outlives a run, so the
   * runs after a failed one wrote all of their output and still exited 69.
   */
  leaky?: boolean;
}

export interface FakeCoreOptions {
  /** Detaches the array each writeFile is handed, as the real client does by transferring its
   * buffer to the worker. */
  detachWrites?: boolean;
  /** Counts an exec in flight before its script runs, as the real core does from the moment it is
   * called, so a Stop pressed inside the script rejects that exec with the core's own error. Unset,
   * the exec is counted only once its script has returned, and such a Stop leaves it to finish. */
  execInFlightBeforeScript?: boolean;
}

export function makeFakeCore(core: FakeCoreControl, options: FakeCoreOptions = {}): new () => unknown {
  return class FakeFFmpeg {
    private onLog: ((payload: { message: string }) => void) | null = null;
    /** The command whose output the next read hands back. */
    private lastExec: string[] = [];
    /** Whether an exec of this core has exited non-zero (see `leaky`). */
    private failed = false;
    /** The calls still in flight, which terminate() fails the way the real core does. */
    private pending: ((err: Error) => void)[] = [];

    /** Settles as `outcome` does, unless the core is terminated first. A call whose script ends the
     * run (Stop pressed inside it) is counted in flight only once that script has returned; see
     * `execInFlightBeforeScript` for an exec counted before. */
    private inFlight<T>(outcome: Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        this.pending.push(reject);
        outcome.then(resolve, reject);
      });
    }

    on(event: string, handler: (payload: { message: string }) => void): void {
      if (event === "log") this.onLog = handler;
    }

    load(): Promise<void> {
      return core.load ? this.inFlight(core.load()) : Promise.resolve();
    }

    terminate(): void {
      core.terminated++;
      for (const reject of this.pending) reject(new Error("called FFmpeg.terminate()"));
      this.pending = [];
    }

    writeFile(path: string, data: Uint8Array): Promise<void> {
      if (options.detachWrites) structuredClone(data, { transfer: [data.buffer] });
      core.writes?.push(path);
      return core.writeFile ? this.inFlight(core.writeFile(path)) : Promise.resolve();
    }

    exec(args: string[]): Promise<number> {
      core.execs.push(args);
      this.lastExec = args;
      const log = (message: string): void => this.onLog?.({ message });
      const exitCode = (code: number | void): number => {
        const exit = core.leaky && this.failed ? 69 : (code ?? 0);
        if (exit !== 0) this.failed = true;
        return exit;
      };
      const script = (): Promise<number> => (core.exec ? core.exec(args, { log }) : Promise.resolve()).then(exitCode);
      if (options.execInFlightBeforeScript) {
        return new Promise<number>((resolve, reject) => {
          this.pending.push(reject);
          script().then(resolve, reject);
        });
      }
      return this.inFlight(script());
    }

    readFile(): Promise<Uint8Array> {
      return Promise.resolve(new Uint8Array(core.sizeOf(this.lastExec)));
    }

    deleteFile(path: string): Promise<void> {
      core.deletes?.push(path);
      return core.deleteFile ? this.inFlight(core.deleteFile(path)) : Promise.resolve();
    }
  };
}
