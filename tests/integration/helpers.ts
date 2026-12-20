// What more than one browser suite reads the page by, or answers its requests with.

import type { Locator, Page } from "@playwright/test";

/** Fulfilled responses cross an origin, so every one of them has to say so. */
export const CORS = { "Access-Control-Allow-Origin": "*" };

/** The value of the figure labelled `label` in the Inspect card titled `title`. */
export function figure(page: Page, title: string, label: string): Locator {
  return page
    .locator("#panel-inspect .section")
    .filter({ has: page.locator("h2", { hasText: title }) })
    .locator(".item")
    .filter({ has: page.locator(`label:text-is("${label}")`) })
    .locator(".val");
}
