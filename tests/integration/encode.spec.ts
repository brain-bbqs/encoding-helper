// The in-browser encoder with the real ffmpeg.wasm core, served from the `@ffmpeg/core` devDependency
// in the CDN's place, so no run depends on the CDN being reachable. The app holds these files to the
// digests it holds the CDN's to.

import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { loadDemo } from "./demoArchive";
import { CORS } from "./helpers";

const CORE = new URL("../../node_modules/@ffmpeg/core/dist/esm/", import.meta.url);

/** Loads a demo with the core at hand, each of its files passed through `alter`, and starts a sample run. */
async function runSample(page: Page, alter: (name: string, body: Buffer) => Buffer = (_, body) => body): Promise<void> {
  await page.route("https://cdn.jsdelivr.net/npm/@ffmpeg/core@*/dist/esm/*", (route) => {
    const name = new URL(route.request().url()).pathname.split("/").pop()!;
    return route.fulfill({
      headers: CORS,
      contentType: name.endsWith(".wasm") ? "application/wasm" : "text/javascript",
      body: alter(name, readFileSync(new URL(name, CORE))),
    });
  });
  await loadDemo(page);
  await page.locator('.tab[data-tab="encode"]').click();
  await page.getByRole("button", { name: "Run Comparison" }).click();
}

test("encodes a sample with the core the app is pinned to", async ({ page }) => {
  test.setTimeout(120_000);
  await runSample(page);
  await expect(page.locator("#panel-encode").getByText("Encoded Segment Size")).toBeVisible({ timeout: 100_000 });
});

test("runs nothing of a core that is not the one the app is pinned to, and says so", async ({ page }) => {
  const ran: string[] = [];
  page.on("console", (message) => ran.push(message.text()));
  // The script still works as it did, with a line of someone else's added to it.
  await runSample(page, (name, body) =>
    name.endsWith(".js") ? Buffer.concat([body, Buffer.from('\nconsole.log("tampered core ran");\n')]) : body,
  );
  await expect(page.locator("#panel-encode")).toContainText(
    "ffmpeg-core.js from cdn.jsdelivr.net is not the file this app expects, so it was not loaded.",
  );
  await expect(page.getByRole("button", { name: "Run Comparison" })).toBeEnabled();
  expect(ran).not.toContain("tampered core ran");
});
