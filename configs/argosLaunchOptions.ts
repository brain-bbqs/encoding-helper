// How both Argos runs (playwright.argos.config.ts and vitest.argos.config.ts) start Chromium.
export const chromiumLaunchOptions = {
  // Argos's recommended flags: plain grayscale antialiasing and no hinting, so that text comes out the
  // same on every run.
  args: ["--disable-lcd-text", "--font-render-hinting=none"],
  // Reuses a pre-installed browser, as the shared Playwright config does.
  ...(process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {}),
};
