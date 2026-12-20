// Playwright global setup: builds the videos the integration and Chromatic runs load, once, before
// any worker starts (see tests/fixtures/demoVideo.ts for why they are not committed files). Built
// here rather than by the first test that asks, so two workers never write the same file at once.

import { buildFixtureVideo, buildMjpegFixtureVideo } from "./demoVideo";

export default function globalSetup(): void {
  buildFixtureVideo();
  buildMjpegFixtureVideo();
}
