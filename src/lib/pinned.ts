// Files fetched from a third party at runtime, held to the SHA-256 this app was built against: what
// comes back is run in the page, so a file that is not the expected one, whoever changed it, is
// dropped before anything can load it.

import { sha256 as digest } from "hash-wasm";

/** A file pinned by its SHA-256 digest (lowercase hex, as `sha256sum` prints it). */
export interface PinnedFile {
  url: string;
  sha256: string;
  mimeType: string;
}

/** Fetches a file, failing unless its bytes are the pinned ones. hash-wasm rather than Web Crypto, which
 * a page on an insecure origin does not have: a dev server opened from another machine, say. */
async function fetchPinned({ url, sha256, mimeType }: PinnedFile): Promise<Blob> {
  const { host, pathname } = new URL(url);
  const name = pathname.slice(pathname.lastIndexOf("/") + 1);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${name} could not be downloaded from ${host} (HTTP ${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if ((await digest(bytes)) !== sha256) {
    throw new Error(
      `${name} from ${host} is not the file this app expects, so it was not loaded. ` +
        "Try again later, and report it if this keeps happening.",
    );
  }
  return new Blob([bytes], { type: mimeType });
}

/** A blob: URL for each of `files`, in order, made only once every one of them has been checked. */
export async function pinnedBlobUrls(files: readonly PinnedFile[]): Promise<string[]> {
  const blobs = await Promise.all(files.map(fetchPinned));
  return blobs.map((blob) => URL.createObjectURL(blob));
}
