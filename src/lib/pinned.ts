// Files fetched from a third party at runtime, held to the SHA-256 this app was built against: what
// comes back is run in the page, so a file that is not the expected one, whoever changed it, is
// dropped before anything can load it.

/** A file pinned by its SHA-256 digest (lowercase hex, as `sha256sum` prints it). */
export interface PinnedFile {
  url: string;
  sha256: string;
  mimeType: string;
}

function hex(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Fetches a file, failing unless its bytes are the pinned ones. */
async function fetchPinned({ url, sha256, mimeType }: PinnedFile): Promise<Blob> {
  const { host, pathname } = new URL(url);
  const name = pathname.slice(pathname.lastIndexOf("/") + 1);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${name} could not be downloaded from ${host} (HTTP ${response.status})`);
  const bytes = await response.arrayBuffer();
  if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== sha256) {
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
