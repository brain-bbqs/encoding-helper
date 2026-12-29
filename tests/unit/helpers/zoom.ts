// The zoom row under a video view, and the panes it zooms. Imports nothing but vitest itself, so no test
// file's vi.mock reaches it.

import { vi } from "vitest";

/** The panes as laid out on a real page, so the zoom buttons have a pane centre to hold still. Until
 * vi.restoreAllMocks, every element reports this rectangle, save one the test gave a stub of its own. */
export function layOutPanes(width: number, height: number): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    width,
    height,
    right: width,
    bottom: height,
    toJSON: () => ({}),
  });
}

/** The zoom row's buttons under `root`: zoom out, zoom in, Fit and Actual Size, in that order. */
export function zoomButtons(root: ParentNode): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>(".zoom-buttons button"));
}
