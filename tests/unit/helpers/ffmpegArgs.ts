// Reading an ffmpeg call's arguments. Imports nothing, so no test file's vi.mock reaches it.

/** What comes after `-i` in an encode's arguments: the input, and the trim when there is one. */
export function afterInput(args: string[], count: number): string[] {
  const at = args.indexOf("-i");
  return args.slice(at, at + count);
}
