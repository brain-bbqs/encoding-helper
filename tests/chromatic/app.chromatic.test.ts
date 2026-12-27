import { argosScreenshot } from "@argos-ci/playwright";
// Chromatic's `test`, so that these same specs serve both services: it archives each page for
// playwright.chromatic.config.ts, and argosScreenshot takes the picture for playwright.argos.config.ts.
import { test, expect } from "@chromatic-com/playwright";
import { expectNoHorizontalOverflow, forEachViewport } from "@brain-bbqs/test-utils/playwright";
import { gotoDemos, loadDemo } from "../integration/demoArchive";

forEachViewport(test, "Main page - default", async ({ page }, viewport) => {
  await page.goto("/");
  await expect(page.locator("#dropZone")).toBeVisible();
  await expect(page.locator("#app")).toBeHidden();
  await expectNoHorizontalOverflow(page);
  await argosScreenshot(page, `default [${viewport.name}]`);
});

forEachViewport(test, "Demos page", async ({ page }, viewport) => {
  await gotoDemos(page);
  await expect(page.locator("#dropZone")).toBeHidden();
  await expect(page.locator(".demos-group").first()).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await argosScreenshot(page, `demos [${viewport.name}]`);
});

forEachViewport(test, "Main page - demo file loaded", async ({ page }, viewport) => {
  await loadDemo(page);
  await expect(page.locator("#app")).toBeVisible();
  await expect(page.locator(".tab.on")).toContainText("Inspect");
  await expectNoHorizontalOverflow(page);
  await argosScreenshot(page, `demo file loaded [${viewport.name}]`);
});
