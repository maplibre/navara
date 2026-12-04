import { writeFileSync } from "node:fs";

import { launchBrowser, openPage } from "../node/browser.js";
import {
  pickAlongRayError,
  toEcef,
  type PickError,
  type Vec3,
} from "../node/ellipsoid.js";
import { getCamera, goToPose, pickGrid } from "../node/page.js";

import {
  browserOptions,
  defined,
  measuredExit,
  parse,
  parseVariants,
  readCases,
  required,
  runNotCounted,
} from "./common.js";

export const usage =
  "pick-accuracy --cases cases.json --variants a=5173[,b=5174] [--out out.json] [--only names]";

export const help = `Depth-pick accuracy on a 9x7 grid at each case's pose. Every pick lies on
its camera ray; where the surface is the bare ellipsoid (|height| < 50 m),
the analytic WGS84 hit on the same ray is the truth. Prints, per case and
variant, the largest along-ray error in meters and relative to distance. A
case whose view never went idle at the pose, or whose page logged an error
or a failed request (status >= 400, or no response), is printed with
"notRun" and its reasons, and so is one where no pick landed on the bare
ellipsoid (nothing to compare). Exits 0 when a case and variant counted, 2
when none did.

Options:
  --cases <file>      JSON array of cases (required):
                        [{ "name": "tokyo", "path": "/examples/terrain-mvt.html",
                           "pose"?: { "lng", "lat", "height", "heading",
                                      "pitch", "roll"? } }]
                      path is appended to each variant's origin. Without a
                      pose, the page's own camera is used once it is idle.
  --variants <list>   name=port (http://localhost:<port>) or name=origin,
                      comma-separated (required)
  --only <names>      comma-separated case names (a name the file lacks
                      is a usage error)
  --out <file>        every pick with its camera, height and error`;

/**
 * The printed row of one case and variant. Without a pick on the bare
 * ellipsoid there is no error to report, so the row is "not run", as it is
 * for a page that did not count (`pageNotRun`).
 */
export function summarizeAccuracy(
  pts: (PickError | null)[],
  pageNotRun: string[],
) {
  const hit = pts.filter((p): p is PickError => p !== null);
  const ell = hit.filter(
    (p): p is PickError & { err: number } =>
      p.err !== null && Math.abs(p.h) < 50,
  );
  const notRun = [...pageNotRun];
  if (!hit.length) notRun.push("no pick");
  else if (!ell.length) {
    notRun.push("no pick on the bare ellipsoid (|height| < 50 m)");
  }
  const maxAbs = (xs: number[]) => Math.max(...xs.map(Math.abs));
  return {
    notRun,
    picks: hit.length,
    onEllipsoid: ell.length,
    maxAlongRayErrM: ell.length
      ? +maxAbs(ell.map((p) => p.err)).toFixed(3)
      : undefined,
    maxRelErr: ell.length
      ? +maxAbs(ell.map((p) => p.err / p.dist)).toExponential(2)
      : undefined,
    maxDistKm: hit.length
      ? +(Math.max(...hit.map((p) => p.dist)) / 1000).toFixed(1)
      : undefined,
    heights: hit.slice(0, 4).map((p) => +p.h.toFixed(1)),
  };
}

/**
 * Depth-pick accuracy on a 9x7 grid. Each pick lies on its camera ray; where
 * the surface is the bare ellipsoid (|height| < 50 m), the analytic WGS84 hit
 * on that ray is the truth.
 */
export async function run(argv: string[]) {
  const { values } = parse(argv, {
    cases: { type: "string" },
    variants: { type: "string" },
    out: { type: "string" },
    only: { type: "string" },
  });
  const cases = readCases(required(values.cases, "cases"), values.only);
  const variants = parseVariants(required(values.variants, "variants"));
  const browser = await launchBrowser(browserOptions(values));
  const out: Record<string, unknown>[] = [];
  let counted = 0;
  try {
    for (const c of cases) {
      for (const v of variants) {
        const opened = await openPage(browser, v.origin + c.path);
        let cam;
        let picks;
        let notRun: string[];
        try {
          const idle = await goToPose(opened.page, c.pose);
          await opened.page.waitForTimeout(1000);
          cam = await getCamera(opened.page);
          picks = await pickGrid(opened.page, {
            cols: 9,
            rows: 7,
            kinds: ["depth"],
          });
          notRun = runNotCounted("page", { idle, ...opened });
        } finally {
          await opened.close();
        }
        const C = toEcef(cam.lng, cam.lat, cam.height);
        const pts = picks.map((p) =>
          p.depth ? pickAlongRayError(C, p.depth as Vec3) : null,
        );
        const row = summarizeAccuracy(pts, notRun);
        if (!row.notRun.length) counted++;
        out.push({
          case: c.name,
          variant: v.name,
          ...(row.notRun.length && { notRun: row.notRun }),
          cam,
          pts,
        });
        const notRunOrNone = row.notRun.length ? row.notRun : undefined;
        console.log(
          c.name,
          v.name,
          JSON.stringify(defined({ ...row, notRun: notRunOrNone })),
        );
      }
    }
  } finally {
    await browser.close();
  }
  if (values.out) writeFileSync(values.out, JSON.stringify(out));
  return measuredExit(counted);
}
