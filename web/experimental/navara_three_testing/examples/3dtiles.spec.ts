// Bombadil spec for /examples/debug-3dtiles.html (web/navara_three), whose
// page state and actions come from `exposeDebugProbe`:
//   bombadil browser test --time-limit=5m <origin>/examples/debug-3dtiles.html examples/3dtiles.spec.ts
import { always, eventually, next, now } from "@antithesishq/bombadil";
import {
  actions,
  extract,
  getFingerprint,
  registerCustomAction,
  weighted,
  type ActionTemplate,
} from "@antithesishq/bombadil/browser";

import {
  extractProbe,
  extractResult,
  latestActionWins,
  noProbeErrors as noErrors,
  recordResult,
  requireProbe,
  returnsToBaseline,
  settlesWithin,
} from "@navaramap/three-testing/bombadil";

export {
  noUncaughtExceptions,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

type Page = {
  dataset: string;
  datasets: string[];
  /** The dataset's expectation from the docs support table. */
  expect: "renders" | `unsupported:${string}` | "";
  loadSeq: number;
  framedSeq: number;
  features: number;
  asset: string;
  layer: boolean;
};
type Actions = {
  select: (id: string) => void;
  clear: () => void;
  setMaterial: (p: Record<string, unknown>) => void;
  settle: (ms: number) => Promise<boolean>;
};
const pageProbe = (w: Window) => requireProbe<Page, Actions>(w);

// ---- state -----------------------------------------------------------------
const probe = extractProbe<Page>();
const afterClear = extractResult<{ retainedTiles3d: number }>("__afterClear");
const canvas = extract((s) => {
  const c = s.document.querySelector("canvas");
  if (!c) return null;
  const r = c.getBoundingClientRect();
  return r.width > 0
    ? {
        fingerprint: getFingerprint(c),
        l: r.left,
        t: r.top,
        w: r.width,
        h: r.height,
      }
    : null;
});
const page = () => probe.current?.page;

// ---- standard spec (3D Tiles): conformance on the dataset corpus ------------
/**
 * A dataset expected to render (per the docs support table, through the
 * page's `expect`) renders at least one feature within 30 s of loading.
 */
export const supportedDatasetRenders = always(() => {
  const p = page();
  if (
    !p ||
    !p.layer ||
    p.expect !== "renders" ||
    p.asset.startsWith("fetch failed")
  ) {
    return now(() => true);
  }
  const seq = p.loadSeq;
  return eventually(() => {
    const q = page();
    return !q || q.loadSeq !== seq || q.features > 0;
  }).within(30, "seconds");
});

// ---- Navara's own behaviour (engine / page design) ---------------------------
/** No error is reported by the engine or the page. */
export const noProbeErrors = noErrors(probe);

const settle = settlesWithin(20000);
/** The view settles within 20 s once input stops. */
export const settlesAfterInput = settle.property;

/** Deleting the layer releases every retained 3D tile once the view settles. */
export const clearReleasesTiles = always(
  () => (afterClear.current?.retainedTiles3d ?? 0) === 0,
);

/**
 * Loading and deleting the same dataset twice at the same camera ends in the
 * same resource state: nothing from the first load survives its deletion.
 */
const leakCycle = returnsToBaseline<[string]>(
  "leakCycle",
  async (w, id) => {
    const p = pageProbe(w);
    p.actions.select(id);
    await p.actions.settle(30000);
    p.actions.clear();
    await p.actions.settle(30000);
    return p.state().memory;
  },
  { keys: ["geometries", "textures", "bufferCount"] },
);
export const loadClearCycleLeaksNothing = leakCycle.property;

/** A deleted layer stops contributing features. */
export const deletedLayerIsSilent = always(() => {
  const p = page();
  if (!p || p.layer) return now(() => true);
  const { loadSeq, features } = p;
  return next(() => {
    const q = page();
    return !q || q.layer || q.loadSeq !== loadSeq || q.features === features;
  });
});

/** The camera is only ever framed for the newest load, never a stale one. */
export const framesOnlyNewestLoad = latestActionWins(
  probe,
  (p) => p.loadSeq,
  (p) => p.framedSeq,
);

// ---- actions -----------------------------------------------------------------
const select = registerCustomAction("select", async (_d, w, id: string) => {
  pageProbe(w).actions.select(id);
});
const selectTwice = registerCustomAction(
  "selectTwice",
  async (_d, w, a: string, b: string) => {
    const p = pageProbe(w);
    p.actions.select(a);
    await new Promise((r) => setTimeout(r, 30));
    p.actions.select(b);
  },
);
const clearAndSettle = registerCustomAction("clearAndSettle", async (_d, w) => {
  const p = pageProbe(w);
  p.actions.clear();
  await p.actions.settle(20000);
  recordResult(w, "__afterClear", {
    retainedTiles3d: p.state().memory.retainedTiles3d,
  });
});
const setMaterial = registerCustomAction(
  "setMaterial",
  async (_d, w, patch: Record<string, number | boolean>) => {
    pageProbe(w).actions.setMaterial(patch);
  },
);

const ready = () => !!probe.current && !!canvas.current;

const datasetActions = actions(() =>
  (page()?.datasets ?? []).map((id) => select(id)),
);
const rapidSwitch = actions(() => {
  const ids = page()?.datasets ?? [];
  if (ids.length < 2) return [];
  const out: ActionTemplate[] = [];
  for (let i = 0; i < 12; i++) {
    const a = ids[Math.floor(Math.random() * ids.length)];
    const b = ids[Math.floor(Math.random() * ids.length)];
    out.push(selectTwice(a, b));
  }
  return out;
});
const cameraActions = actions(() => {
  const c = canvas.current;
  if (!c) return [];
  const cx = c.l + c.w / 2;
  const cy = c.t + c.h / 2;
  return [
    {
      MouseDrag: {
        from: { x: cx, y: cy },
        to: { x: cx + c.w * 0.2, y: cy - c.h * 0.1 },
        steps: 8,
        delayMillis: 16,
      },
    },
    {
      MouseDrag: {
        from: { x: cx, y: cy },
        to: { x: cx - c.w * 0.25, y: cy + c.h * 0.05 },
        steps: 8,
        delayMillis: 16,
      },
    },
    { ScrollUp: { origin: { x: cx, y: cy }, distance: [100, 600] } },
    { ScrollDown: { origin: { x: cx, y: cy }, distance: [100, 600] } },
    {
      Click: {
        fingerprint: c.fingerprint,
        point: {
          x: [c.l + c.w * 0.2, c.l + c.w * 0.8],
          y: [c.t + c.h * 0.2, c.t + c.h * 0.8],
        },
      },
    },
  ];
});
const materialActions = actions(() => [
  setMaterial({ opacity: 0.4, transparent: true }),
  setMaterial({ opacity: 1, transparent: false }),
  setMaterial({ pointSize: 12 }),
  setMaterial({ depthWrite: false }),
]);

export const exploration = weighted([
  [6, datasetActions.when(ready)],
  [2, rapidSwitch.when(ready)],
  [8, cameraActions.when(ready)],
  [2, materialActions.when(ready)],
  [3, actions(() => [settle.action()]).when(ready)],
  [1, actions(() => [clearAndSettle()]).when(ready)],
  [
    1,
    actions(() =>
      (page()?.datasets ?? []).map((id) => leakCycle.action(id)),
    ).when(ready),
  ],
  [1, actions(() => ["Wait" as const])],
]);
