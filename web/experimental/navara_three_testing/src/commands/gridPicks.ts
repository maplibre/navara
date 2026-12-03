/* eslint-disable @typescript-eslint/no-explicit-any */
import type { Page } from "playwright";

/**
 * Clicks a `cols` x `rows` grid of interior canvas points and collects the
 * probe's `page.picked` (a JSON string) after each, keyed by `batchId`.
 * Points where the view's canvas is not the topmost element (a settings
 * panel over it) are skipped, so a click never changes the page's UI.
 */
export async function clickGridPicks(
  page: Pick<Page, "locator" | "evaluate" | "mouse" | "waitForTimeout">,
  cols: number,
  rows: number,
): Promise<Map<number, any>> {
  const box = await page.locator("canvas").first().boundingBox();
  if (!box) throw new Error("no visible canvas");
  const seen = new Map<number, any>();
  for (let gy = 1; gy <= rows; gy++) {
    for (let gx = 1; gx <= cols; gx++) {
      const x = box.x + (box.width * gx) / (cols + 1);
      const y = box.y + (box.height * gy) / (rows + 1);
      const onCanvas: boolean = await page.evaluate(
        ({ x, y }) =>
          document.elementFromPoint(x, y) === document.querySelector("canvas"),
        { x, y },
      );
      if (!onCanvas) continue;
      await page.mouse.click(x, y);
      await page.waitForTimeout(50);
      const picked: string = await page.evaluate(
        () => (globalThis as any).__navaraProbe.state().page.picked,
      );
      if (picked) {
        const o = JSON.parse(picked);
        seen.set(o.batchId, o);
      }
    }
  }
  return seen;
}
