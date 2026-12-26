import { fileURLToPath } from "node:url";
import { argosVitestPlugin } from "@argos-ci/storybook/vitest-plugin";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import { chromiumLaunchOptions } from "./argosLaunchOptions.ts";

// Opens every story in Chromium and takes a screenshot of it for Argos. Kept apart from
// vitest.config.ts so the unit tests need no browser.
export default defineConfig({
  root: fileURLToPath(new URL("..", import.meta.url)),
  plugins: [
    storybookTest({ configDir: fileURLToPath(new URL("storybook", import.meta.url)) }),
    argosVitestPlugin({ uploadToArgos: !!process.env.CI, buildName: "storybook", root: "screenshots/storybook" }),
  ],
  test: {
    name: "storybook",
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({ launchOptions: chromiumLaunchOptions }),
      instances: [{ browser: "chromium" }],
    },
  },
});
