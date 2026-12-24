// Drops made through Chromium's own drag input, the path a drag from the desktop or another window
// takes, so the browser's default actions run: dropped text landing in a box, which jsdom does not
// have. The unit tests in tests/unit/fileLoading.test.ts cover which drags the page cancels.

import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  buildFixtureVideo,
  buildFragmentedFixtureVideo,
  buildIntraRefreshFixtureVideo,
  buildMjpegFixtureVideo,
  INTRA_REFRESH_FIXTURE_FRAMES,
  MJPEG_FIXTURE_SECONDS,
} from "../fixtures/demoVideo";
import { gotoDemos, loadDemo, REFERENCE_FILE_NAME } from "./demoArchive";
import { figure } from "./helpers";

/** What CDP's Input.dispatchDragEvent carries: the drag's data and the operations its source allows. */
interface DragData {
  items: { mimeType: string; data: string }[];
  files?: string[];
  dragOperationsMask: number;
}

const COPY = 1;
const LINK = 2;
const MOVE = 16;

function fileDrag(file = buildFixtureVideo()): DragData {
  return { items: [], files: [file], dragOperationsMask: COPY };
}

/** A link as it comes from another tab's address bar or page. */
function linkDrag(url: string): DragData {
  return {
    items: [
      { mimeType: "text/uri-list", data: url },
      { mimeType: "text/plain", data: url },
    ],
    dragOperationsMask: COPY | LINK | MOVE,
  };
}

function textDrag(text: string): DragData {
  return { items: [{ mimeType: "text/plain", data: text }], dragOperationsMask: COPY | MOVE };
}

/** Drags `data` in over the page, holds it at (x, y) and lets go there. */
async function dropAt(page: Page, x: number, y: number, data: DragData): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  for (const type of ["dragEnter", "dragOver", "drop"] as const) {
    await cdp.send("Input.dispatchDragEvent", { type, x, y, data });
  }
  await cdp.detach();
}

async function dropOn(page: Page, selector: string, data: DragData): Promise<void> {
  const box = await page.locator(selector).boundingBox();
  if (!box) throw new Error(`${selector} is not on screen`);
  await dropAt(page, box.x + box.width / 2, box.y + box.height / 2, data);
}

/** Every page the browser opens beside `page` from now on, filled in as they open. */
function collectNewPages(page: Page): Page[] {
  const opened: Page[] = [];
  page.context().on("page", (p) => opened.push(p));
  return opened;
}

/**
 * The addresses of the pages in `opened`, once a browser about to open one has had the time to.
 * There is no event for a page not opening, so this waits a fixed while for one that does: the tab
 * Chromium opens for a drop it was left arrives within tens of milliseconds.
 */
async function settledNewPages(page: Page, opened: Page[]): Promise<string[]> {
  if (!opened.length)
    await page
      .context()
      .waitForEvent("page", { timeout: 1000 })
      .catch(() => undefined);
  return opened.map((p) => p.url());
}

/** Drops `file` on the drop zone of a fresh page and waits for it to load. */
async function dropFile(page: Page, file: string): Promise<void> {
  await page.goto("/");
  await dropOn(page, "#dropZone .drop-full > div:first-child", fileDrag(file));
  await expect(page.locator("#app")).toBeVisible();
}

/** The Duration the Inspect tab's overview states. */
function overviewDuration(page: Page): Locator {
  return figure(page, "Video Container Overview", "Duration");
}

/** The Reencode tab's sample picker, once the tab is open. */
async function samplePicker(page: Page): Promise<Locator> {
  await page.locator('.tab[data-tab="encode"]').click();
  return page.locator("#panel-encode .sample-band");
}

test.describe("dropping onto the page", () => {
  test("loads a file dropped on the drop zone", async ({ page }) => {
    await page.goto("/");
    await dropOn(page, "#dropZone .drop-full > div:first-child", fileDrag());
    await expect(page.locator("#app")).toBeVisible();
    await expect(page.locator("#miniName")).toHaveText("demo-reference.mp4");
  });

  // ffmpeg's `-movflags frag_keyframe` keeps the first fragment's samples in the moov and writes the
  // rest as fragments after it. mediabunny before 1.66 read no further than the moov, so this 30 s
  // file loaded as its first 3 s: a Duration of 3.067 s and a picker with 0.1 s to move across.
  test("loads all of a fragmented file that keeps its first fragment in the moov", async ({ page }) => {
    await dropFile(page, buildFragmentedFixtureVideo());
    await expect(overviewDuration(page)).toHaveText("30.067 s");
    // The picker runs from 0 to where its 3 s window still fits.
    await expect(await samplePicker(page)).toHaveAttribute("aria-valuemax", "27.1");
  });

  // With global_sidx as well, every fragment after the first points at the wrong bytes. mediabunny
  // 1.66 reads them as frames all the same, which neither the browser nor ffmpeg decodes, so the file
  // reads as the 3 s before them, as it did when mediabunny read none of its fragments.
  test("reads a fragmented file whose fragments point at the wrong bytes as the part before them", async ({ page }) => {
    await dropFile(page, buildFragmentedFixtureVideo("frag_keyframe+global_sidx"));
    await expect(overviewDuration(page)).toHaveText("3.067 s readable");
    await expect(await samplePicker(page)).toHaveAttribute("aria-valuemax", "0.1");
  });

  // With empty_moov as well, the first fragment is a moof like the rest and points at the wrong bytes
  // too, so not one frame decodes: read as the part before them, the file would last no time at all.
  test("refuses a fragmented file none of whose fragments point at their bytes, saying why", async ({ page }) => {
    await page.goto("/");
    const file = buildFragmentedFixtureVideo("frag_keyframe+empty_moov+global_sidx");
    await dropOn(page, "#dropZone .drop-full > div:first-child", fileDrag(file));
    await expect(page.locator("#errorMsg")).toHaveText(/^No frame of this file can be read: every fragment points/);
    await expect(page.locator("#app")).toBeHidden();
  });

  // ffmpeg's QuickTime Motion JPEG, the demo set's MJPEG file: mp4box lists no video track for its
  // `jpeg` sample entry, and the file was refused with "No video track found in this file.".
  test("loads a Motion JPEG MOV, whose video mp4box lists no track for", async ({ page }) => {
    await dropFile(page, buildMjpegFixtureVideo());
    await expect(page.locator("#miniName")).toHaveText("demo-mjpeg.mov");
    await expect(page.locator("#errorMsg")).toBeHidden();
    await expect(overviewDuration(page)).toHaveText(new RegExp(`^${MJPEG_FIXTURE_SECONDS}\\.0\\d\\d s$`));
  });

  // x264's intra refresh marks a keyframe where each cycle that rebuilds the picture starts, none of which
  // but the first a decoder can start on. Side-by-Side paired the frames of a stretch cut at one with
  // others, 18 later, and the GOP card counted them as keyframes.
  test("reports no GOPs for an intra-refresh file, saying why", async ({ page }) => {
    await dropFile(page, buildIntraRefreshFixtureVideo());
    const gop = (label: string): Locator => figure(page, "GOP / Keyframe Structure", label);
    await expect(gop("Total Frames")).toHaveText(String(INTRA_REFRESH_FIXTURE_FRAMES));
    await expect(gop("Keyframes")).toHaveText("–");
    await expect(gop("Avg GOP")).toHaveText("–");
    await expect(gop("Min / Max GOP")).toHaveText("–");
    await expect(
      page.locator("#panel-inspect .teach-body", { hasText: "keyframes that a decoder cannot start on" }),
    ).toHaveText(/rebuilt over the next frames \(intra refresh\).* Its decode times still show what a seek costs\.$/);
  });

  test("puts a link dropped on the URL box into the box", async ({ page }) => {
    const url = "https://example.org/dropped.mp4";
    await page.goto("/");
    await page.locator("#showUrlBtn").click();
    await dropOn(page, "#urlInput", linkDrag(url));
    await expect(page.locator("#urlInput")).toHaveValue(url);
    await expect(page.locator("#dropZone")).not.toHaveClass(/dragover/);
    await expect(page.locator("#app")).toBeHidden();
  });

  // Off the URL box a link has nowhere to go on the zone, so the zone refuses it rather than leave
  // the browser to open it.
  test("refuses a link dropped on the drop zone beside the URL box", async ({ page }) => {
    const opened = collectNewPages(page);
    await page.goto("/");
    await page.locator("#showUrlBtn").click();
    await dropOn(page, "#dropZone .drop-full > div:first-child", linkDrag(new URL("/dropped.mp4", page.url()).href));
    expect(await settledNewPages(page, opened)).toEqual([]);
    await expect(page.locator("#urlInput")).toHaveValue("");
    await expect(page.locator("#dropZone")).not.toHaveClass(/dragover/);
    await expect(page.locator("#app")).toBeHidden();
  });

  // A drop the page leaves uncancelled is the browser's to open, which Chromium does in a tab of its
  // own, so a new page is what a missing guard shows up as.
  test("refuses a file dropped beside the drop zone", async ({ page }) => {
    const opened = collectNewPages(page);
    await page.goto("/");
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seenDrops: seen });
      window.addEventListener("drop", (e) => {
        // Read once the event is over, so the app's own listeners have run too.
        setTimeout(() => seen.push(`cancelled: ${e.defaultPrevented}`), 0);
      });
    });
    const zone = (await page.locator("#dropZone").boundingBox())!;
    await dropAt(page, 4, zone.y + zone.height + 40, fileDrag());
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { seenDrops: string[] }).seenDrops))
      .toEqual(["cancelled: true"]);
    expect(await settledNewPages(page, opened)).toEqual([]);
    await expect(page.locator("#app")).toBeHidden();
  });

  // The preview is a document of its own, so a drop on it never reaches the page's window, and it
  // takes up most of the tab.
  test("refuses a file dropped on the Full Analysis preview", async ({ page }) => {
    const opened = collectNewPages(page);
    await loadDemo(page);
    await page.locator(".tab-action").click();
    await expect(page.frameLocator("#analysisDoc").locator(".doc-head h1")).toHaveText(REFERENCE_FILE_NAME);
    const frame = page.locator("#analysisDoc");
    await frame.scrollIntoViewIfNeeded();
    // Into the middle of the part of the frame on screen: it is taller than the viewport.
    const box = (await frame.boundingBox())!;
    const top = Math.max(box.y, 0);
    const bottom = Math.min(box.y + box.height, page.viewportSize()!.height);
    await dropAt(page, box.x + box.width / 2, (top + bottom) / 2, fileDrag());
    expect(await settledNewPages(page, opened)).toEqual([]);
    await expect(page.locator("#miniName")).toHaveText(REFERENCE_FILE_NAME);
  });

  test("leaves text dropped into the demo filter to the filter", async ({ page }) => {
    await gotoDemos(page);
    await dropOn(page, "#demoSearch", textDrag("gopshort"));
    await expect(page.locator("#demoSearch")).toHaveValue("gopshort");
  });
});
