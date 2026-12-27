import { defineConfig, devices } from "@playwright/test";
import { createArgosReporterOptions } from "@argos-ci/playwright/reporter";
import { createPlaywrightConfig } from "@brain-bbqs/config/playwright";
import { fileURLToPath } from "node:url";
import { chromiumLaunchOptions } from "./argosLaunchOptions.ts";

// The screen sizes are the tests' own (VIEWPORTS in @brain-bbqs/test-utils/playwright), not projects:
// Chromium takes every page at each of them. The other engines take every page once, at the desktop
// size, which covers what differs between browsers without multiplying the screenshots by three.
// Argos puts the project's name before a screenshot's, so each browser has its own baselines.
const DESKTOP_ONLY = /\[desktop\]/;

export default defineConfig(
  createPlaywrightConfig({
    rootDir: new URL("..", import.meta.url),
    testDir: "../tests/chromatic",
    // Builds the video the tests load; see playwright.chromatic.config.ts.
    globalSetup: fileURLToPath(new URL("../tests/fixtures/globalSetup.ts", import.meta.url)),
    overrides: {
      projects: [
        { name: "chromium", use: { ...devices["Desktop Chrome"], launchOptions: chromiumLaunchOptions } },
        { name: "firefox", grep: DESKTOP_ONLY, use: { ...devices["Desktop Firefox"] } },
        { name: "webkit", grep: DESKTOP_ONLY, use: { ...devices["Desktop Safari"] } },
      ],
      reporter: [
        ["list"],
        [
          "@argos-ci/playwright/reporter",
          // Its own build name, so the pages and the stories (vitest.argos.config.ts) are compared
          // and reviewed separately within the one Argos project.
          createArgosReporterOptions({ uploadToArgos: !!process.env.CI, buildName: "playwright" }),
        ],
      ],
    },
  }),
);
