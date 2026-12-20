// A codec no browser decodes, under a sample entry mp4box lists no video track for: the demo set's
// Motion JPEG file, QuickTime's `jpeg` beside 16-bit PCM in a MOV (see buildMjpegFixtureVideo), opened
// from a link as the demos page opens it. ffmpeg.wasm decodes it, so the file loads and every tab is
// there; where a tab needs the browser to show its frames, it says it cannot, and where the MP4 every
// encode writes cannot hold its audio as it is, the builder says that.

import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { buildMjpegFixtureVideo } from "../fixtures/demoVideo";

const LINK = "https://example.org/data/clip-mjpeg.mov";

/** Fulfilled responses cross an origin, so every one of them has to say so. */
const CORS = { "Access-Control-Allow-Origin": "*" };

/** Opens the Motion JPEG fixture from a link to it, served whole, as the archive serves a demo. */
async function openByLink(page: Page): Promise<void> {
  const video = readFileSync(buildMjpegFixtureVideo());
  await page.route(LINK, async (route) => {
    // Refused, as the archive's signed storage URLs refuse it, so the app's GET fallback runs.
    if (route.request().method() === "HEAD") return route.fulfill({ status: 403, headers: CORS, body: "" });
    await route.fulfill({ status: 200, headers: CORS, contentType: "video/quicktime", body: video });
  });
  await page.goto(`/?src=${encodeURIComponent(LINK)}`);
  await expect(page.locator("#app")).toBeVisible();
}

/** The value of the figure labelled `label` in the Inspect card titled `title`. */
function figure(page: Page, title: string, label: string): Locator {
  return page
    .locator("#panel-inspect .section")
    .filter({ has: page.locator("h2", { hasText: title }) })
    .locator(".item")
    .filter({ has: page.locator(`label:text-is("${label}")`) })
    .locator(".val");
}

test.describe("a Motion JPEG MOV opened from a link", () => {
  test("is read by its video track, its codec named", async ({ page }) => {
    await openByLink(page);
    await expect(page.locator("#miniName")).toHaveText("clip-mjpeg.mov");
    await expect(figure(page, "Video Track", "Codec")).toHaveText("jpeg");
    await expect(figure(page, "Video Track", "Resolution")).toHaveText("320×240");
    await expect(figure(page, "Video Track", "Frames")).toHaveText("180");
    await expect(page.locator("#panel-inspect .teach-body", { hasText: "Motion JPEG" })).toHaveCount(1);
    await expect(figure(page, "Audio Track", "Codec")).toHaveText("pcm-s16");
  });

  test("says this browser cannot decode it where a tab needs the browser to", async ({ page }) => {
    await openByLink(page);
    await page.locator("#runSeekBtn").click();
    await expect(page.locator("#errorMsg")).toHaveText("Seeking test failed: this browser cannot decode Motion JPEG");

    await page.locator('.tab[data-tab="encode"]').click();
    await expect(page.locator("#panel-encode .sample-preview-note")).toHaveText(
      "No preview to scan: this browser cannot decode Motion JPEG.",
    );
  });

  test("encodes its audio to AAC, and says why", async ({ page }) => {
    await openByLink(page);
    await page.locator('.tab[data-tab="encode"]').click();
    await expect(page.locator("#cliAudio option").first()).toHaveText("Encode to AAC");
    await expect(page.locator("#panel-encode .field-note")).toHaveText(
      "PCM (uncompressed) audio cannot be copied into an MP4, so it is encoded to AAC instead.",
    );
    await expect(page.locator("#cmdPre")).toHaveText(/-c:a \\\n\s+aac video-transcoded\.mp4$/);
  });
});
