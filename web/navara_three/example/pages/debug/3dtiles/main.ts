import ThreeView, { Color, vector3ToGeodetic } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";
import {
  createLoadSequence,
  exposeDebugProbe,
  waitIdle,
} from "@navaramap/three-testing";
import { Matrix3, Matrix4, Vector3 } from "three";
import { Pane } from "tweakpane";

import { DATASETS } from "./datasets";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
await view.init();

view.atmosphere.date = new Date("2026-07-16T17:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
view.addLight({ sun: { intensity: 1.8 } });

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/grayscale/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const query = new URLSearchParams(location.search);
/**
 * `opacity` fades the picked feature to 0.3 and `hide` fades it out
 * (`show: false` with `opacity: 0`); both need `?transparent=1`. `show`
 * hides it with no fade.
 */
const HIGHLIGHTS = ["emissive", "color", "opacity", "hide", "show"] as const;
const params = {
  dataset: query.get("ds") ?? `${DATASETS[0].group}/${DATASETS[0].name}`,
  url: query.get("url") ?? "",
  note: "",
  asset: "",
  features: 0,
  tileset: "",
  picked: "",
  /** How the picked feature is highlighted. */
  highlight: HIGHLIGHTS.find((h) => h === query.get("highlight")) ?? "emissive",
  /** Milliseconds the highlight blends over; 0 applies it at once. */
  transition: Number(query.get("transition") ?? 0),
  /**
   * The source's `featureIdLabels`: comma-separated labels, `all`, or empty
   * for the default sets. A dataset sets its own; `?labels=` overrides it.
   */
  featureIdLabels: query.get("labels") ?? "",
};

function parseFeatureIdLabels(text: string): string[] | "all" | undefined {
  const value = text.trim();
  if (!value) return undefined;
  if (value === "all") return "all";
  return value
    .split(",")
    .map((label) => label.trim())
    .filter(Boolean);
}

function formatFeatureIdLabels(labels: string[] | "all" | undefined): string {
  return labels === undefined
    ? ""
    : labels === "all"
      ? "all"
      : labels.join(",");
}

// Kept across dataset switches.
const material = {
  pointSize: 4,
  color: 0xffffff,
  opacity: 1,
  transparent: query.get("transparent") === "1",
  depthWrite: true,
};
const modelProps = () => ({
  ...material,
  color: new Color().setHex(material.color),
});

// Emissive by default, so the highlight does not hide the feature's own color.
const HIGHLIGHT = new Color().setHex(0x00ffff);
const NONE = new Color().setHex(0x000000);
const WHITE = new Color().setHex(0xffffff);
let pickedBatchId: number | undefined;

let source: ReturnType<typeof view.addSource> | undefined;
let layer: ReturnType<typeof view.addLayer> | undefined;
/** Settled by the load that framed the camera last. */
const loads = createLoadSequence();

type TilesetJson = {
  asset?: { version?: string };
  root: {
    transform?: number[];
    boundingVolume: { region?: number[]; box?: number[]; sphere?: number[] };
  };
};

let framedTileset: TilesetJson | undefined;

/** Frames the root bounding volume, honoring the root transform. */
function frameTileset(tileset: TilesetJson) {
  framedTileset = tileset;
  const { boundingVolume: bv, transform } = tileset.root;
  const m = transform ? new Matrix4().fromArray(transform) : new Matrix4();
  let target: { lng: number; lat: number; height: number };
  let radius: number;
  if (bv.region) {
    const [w, s, east, n, minH, maxH] = bv.region;
    // Across the antimeridian, east is below west.
    const e = east < w ? east + 2 * Math.PI : east;
    const lat = (s + n) / 2;
    target = {
      lng: (((w + e) / 2) * 180) / Math.PI,
      lat: (lat * 180) / Math.PI,
      height: (minH + maxH) / 2,
    };
    const R = 6378137;
    radius = Math.hypot((e - w) * R * Math.cos(lat), (n - s) * R) / 2;
  } else if (bv.box) {
    const [x, y, z] = bv.box;
    const center = new Vector3(x, y, z).applyMatrix4(m);
    target = vector3ToGeodetic(center);
    const linear = new Matrix3().setFromMatrix4(m);
    const box = bv.box;
    radius = Math.hypot(
      ...[3, 6, 9].map((i) =>
        new Vector3(box[i], box[i + 1], box[i + 2])
          .applyMatrix3(linear)
          .length(),
      ),
    );
  } else if (bv.sphere) {
    const [x, y, z, r] = bv.sphere;
    target = vector3ToGeodetic(new Vector3(x, y, z).applyMatrix4(m));
    const scale = new Vector3().setFromMatrixScale(m);
    radius = r * Math.max(scale.x, scale.y, scale.z);
  } else {
    return;
  }
  view.setCamera({
    ...target,
    distance: Math.max(radius * 2.5, 30),
    heading: 0,
    pitch: -35,
    roll: 0,
  });
}

/** The last loaded tileset, reloaded when the highlight mode changes. */
let loaded: { url: string; note: string } | undefined;
/**
 * The `featureIdLabels` the source has, so applying them again is a no-op.
 */
let appliedLabels = "";

async function load(url: string, note = "") {
  loaded = { url, note };
  const seq = loads.begin();
  layer?.delete();
  source?.delete();
  params.note = note;
  params.asset = "";
  params.features = 0;
  params.tileset = "";
  params.picked = "";
  pickedBatchId = undefined;
  appliedLabels = params.featureIdLabels;
  resetFeatureIdSwitches();
  pane.refresh();

  source = view.addSource({
    type: "3d-tiles",
    url,
    featureIdLabels: parseFeatureIdLabels(params.featureIdLabels),
  });
  layer = view.addLayer({ type: "3d-tiles", source, model: modelProps() });
  layer.on("featureCreated", ({ content }) => {
    params.features++;
    addFeatureIdSwitches(content?.featureIdSets);
  });
  layer.on("tilesetLoaded", ({ metadata }) => {
    params.tileset = metadata ? JSON.stringify(metadata, null, 1) : "";
    pane.refresh();
  });
  layer.on("featureUpdated", ({ evaluator }) => {
    evaluator.evaluate(({ batchId }) => {
      const picked = batchId === pickedBatchId;
      const timing =
        params.transition > 0 ? { duration: params.transition } : undefined;
      switch (params.highlight) {
        case "color":
          return {
            color: picked ? HIGHLIGHT : WHITE,
            transition: timing && { color: timing },
          };
        case "opacity":
          return {
            opacity: picked ? 0.3 : 1,
            transition: timing && { opacity: timing },
          };
        case "hide":
          return {
            show: !picked,
            opacity: picked ? 0 : 1,
            transition: timing && { show: timing, opacity: timing },
          };
        case "show":
          return {
            show: !picked,
            transition: timing && { show: timing },
          };
      }
      return {
        emissive: picked ? HIGHLIGHT : NONE,
        emissiveIntensity: picked ? 0.6 : 0,
        transition: timing && {
          emissive: timing,
          emissiveIntensity: timing,
        },
      };
    });
  });

  try {
    const tileset = (await (await fetch(url)).json()) as TilesetJson;
    if (!loads.isLatest(seq)) return;
    params.asset = tileset.asset?.version ?? "?";
    frameTileset(tileset);
    loads.settle(seq);
  } catch (e) {
    if (!loads.isLatest(seq)) return;
    params.asset = `fetch failed: ${e}`;
    loads.end(seq);
  }
  pane.refresh();
}

/** `keepLabels` keeps the `featureIdLabels` of `?labels=` on the first load. */
function loadSelected(keepLabels = false) {
  const ds = DATASETS.find((d) => `${d.group}/${d.name}` === params.dataset);
  if (!ds) {
    return;
  }
  params.url = "";
  if (!keepLabels) {
    params.featureIdLabels = formatFeatureIdLabels(ds.featureIdLabels);
  }
  const search = new URLSearchParams({ ds: params.dataset });
  if (keepLabels && params.featureIdLabels) {
    search.set("labels", params.featureIdLabels);
  }
  history.replaceState(null, "", `?${search}`);
  void load(ds.url, ds.note);
}

const pane = new Pane({ title: "3D Tiles" });
pane
  .addBinding(params, "dataset", {
    options: Object.fromEntries(
      DATASETS.map((d) => [`${d.group} / ${d.name}`, `${d.group}/${d.name}`]),
    ),
  })
  .on("change", () => loadSelected());
pane.addBinding(params, "note", { readonly: true });
pane.addBinding(params, "asset", { readonly: true, label: "version" });
pane.addBinding(params, "features", { readonly: true, interval: 500 });
pane.addBinding(params, "tileset", {
  readonly: true,
  multiline: true,
  rows: 6,
  label: "tileset metadata",
});
pane.addBinding(params, "picked", {
  readonly: true,
  multiline: true,
  rows: 10,
  label: "clicked",
});
pane
  .addBinding(params, "highlight", {
    options: Object.fromEntries(HIGHLIGHTS.map((h) => [h, h])),
  })
  // A reload, so no value of the other mode stays on the features.
  .on("change", () => {
    if (loaded) void load(loaded.url, loaded.note);
  });
/**
 * Filled with a switch per set as the dataset's tiles load; the switched-on
 * sets are the source's `featureIdLabels`.
 */
const setsFolder = pane.addFolder({ title: "Feature ID sets" });
pane.addBinding(params, "transition", {
  min: 0,
  max: 3000,
  step: 50,
  label: "transition ms",
});
const materialFolder = pane.addFolder({ title: "Material" });
materialFolder.addBinding(material, "pointSize", { min: 1, max: 20, step: 1 });
materialFolder.addBinding(material, "color", { color: { type: "int" } });
materialFolder.addBinding(material, "opacity", { min: 0, max: 1, step: 0.01 });
materialFolder.addBinding(material, "transparent");
materialFolder.addBinding(material, "depthWrite");
materialFolder.on("change", () => layer?.update({ model: modelProps() }));
pane.addBinding(params, "url", { label: "custom url" });
pane.addButton({ title: "Load custom url" }).on("click", () => {
  if (!params.url) {
    return;
  }
  history.replaceState(null, "", `?url=${encodeURIComponent(params.url)}`);
  void load(params.url);
});

/**
 * One switch per feature ID set the loaded tiles declare
 * (`content.featureIdSets` of `featureCreated`), added as tiles report them.
 */
let featureIdSwitches: Record<string, boolean> = {};
let switchBindings: { dispose(): void }[] = [];
/** Set while the switches follow the field, so they do not apply it back. */
let syncingSwitches = false;

function resetFeatureIdSwitches() {
  for (const binding of switchBindings) binding.dispose();
  switchBindings = [];
  featureIdSwitches = {};
}

function switchOn(label: string): boolean {
  const labels = parseFeatureIdLabels(appliedLabels);
  return labels === "all" || (labels?.includes(label) ?? false);
}

function addFeatureIdSwitches(
  sets: { label: string; featureCount: number }[] | undefined,
) {
  for (const { label, featureCount } of sets ?? []) {
    if (Object.prototype.hasOwnProperty.call(featureIdSwitches, label))
      continue;
    featureIdSwitches[label] = switchOn(label);
    switchBindings.push(
      setsFolder
        .addBinding(featureIdSwitches, label, {
          label: `${label} (${featureCount})`,
        })
        .on("change", () => {
          if (syncingSwitches) return;
          // Out of the handler: applying refreshes the switches, which must
          // not fire their handlers again inside Tweakpane's dispatch.
          queueMicrotask(applyFeatureIdSwitches);
        }),
    );
  }
}

function syncFeatureIdSwitches() {
  syncingSwitches = true;
  for (const label of Object.keys(featureIdSwitches)) {
    featureIdSwitches[label] = switchOn(label);
  }
  setsFolder.refresh();
  syncingSwitches = false;
}

/** The switched-on sets become `featureIdLabels`; none is the default. */
function applyFeatureIdSwitches() {
  const on = Object.keys(featureIdSwitches).filter(
    (label) => featureIdSwitches[label],
  );
  setFeatureIdLabels(on.join(","));
}

/**
 * Applies `featureIdLabels` through `source.update`, which reloads the tiles;
 * none (`[]`) returns to the default sets.
 */
function setFeatureIdLabels(text: string) {
  if (text === appliedLabels) return;
  appliedLabels = text;
  params.featureIdLabels = text;
  syncFeatureIdSwitches();
  // Reopening the URL loads the same sets.
  const url = new URL(location.href);
  if (text) url.searchParams.set("labels", text);
  else url.searchParams.delete("labels");
  history.replaceState(null, "", url);
  const labels = parseFeatureIdLabels(text);
  params.picked = "";
  pickedBatchId = undefined;
  pane.refresh();
  if (source) {
    params.features = 0;
    // `[]` returns to the default sets.
    source.update({ featureIdLabels: labels ?? [] });
    // Holds settle() back until the engine has applied the update, after
    // which the reloading tiles keep the view from idling. A load in flight
    // already holds it back, and a new sequence would make that load stale.
    if (!loads.pending()) {
      const seq = loads.begin();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => loads.settle(seq)),
      );
    }
  }
}

view.on("featureClick", (info) => {
  const hit = info && info.layerId === layer?.id ? info : undefined;
  params.picked = hit
    ? JSON.stringify(
        // Properties last: the pane shows the end of the text.
        { content: hit.content, batchId: hit.batchId, ...hit.properties },
        null,
        1,
      )
    : "";
  pane.refresh();
  if (hit?.batchId !== pickedBatchId) {
    pickedBatchId = hit?.batchId;
    layer?.forceUpdate();
  }
});

exposeDebugProbe(
  view,
  () => ({
    dataset: params.dataset,
    datasets: DATASETS.map((d) => `${d.group}/${d.name}`),
    datasetUrls: DATASETS.map((d) => ({
      id: `${d.group}/${d.name}`,
      url: d.url,
      expect: d.expect,
      featureIdLabels: d.featureIdLabels,
    })),
    expect:
      DATASETS.find((d) => `${d.group}/${d.name}` === params.dataset)?.expect ??
      "",
    loadSeq: loads.state.started,
    framedSeq: loads.state.settled,
    features: params.features,
    asset: params.asset,
    tileset: params.tileset,
    picked: params.picked,
    featureIdLabels: params.featureIdLabels,
    featureIdSwitches: { ...featureIdSwitches },
    layer: !!layer,
  }),
  {
    select(id: string) {
      const seq = loads.state.started;
      params.dataset = id;
      // Refreshing fires the binding's change handler when the value changed.
      pane.refresh();
      if (loads.state.started === seq) loadSelected();
    },
    clear() {
      layer?.delete();
      source?.delete();
      layer = undefined;
      source = undefined;
      loads.invalidate();
    },
    /** Sets `featureIdLabels` as `?labels=` does, the switches following. */
    setFeatureIdLabels,
    /** Flips the switch of one feature ID set as a click does. */
    setFeatureIdSwitch(label: string, on: boolean) {
      featureIdSwitches[label] = on;
      setsFolder.refresh();
    },
    setMaterial(patch: Partial<typeof material>) {
      Object.assign(material, patch);
      pane.refresh();
      layer?.update({ model: modelProps() });
    },
    /** Moves the camera back onto the loaded tileset (for pick checks). */
    frame() {
      if (framedTileset) frameTileset(framedTileset);
    },
    // The tileset.json fetch that frames the camera is the page's own.
    settle: (timeoutMs: number) => waitIdle(view, timeoutMs, loads),
  },
);

if (params.url) {
  void load(params.url);
} else {
  loadSelected(query.has("labels"));
}
