import ThreeView, { Color } from "@navaramap/three";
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
import {
  Color as ThreeColor,
  InstancedMesh,
  type Material,
  MeshStandardMaterial,
  type Object3D,
} from "three";
import { Pane } from "tweakpane";

import {
  type BuildInfo,
  LODS,
  MODELS,
  readSettings,
  readTriangles,
  type Settings,
  TILES_PATH,
  writeSettings,
} from "./settings";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);
await view.init();

view.atmosphere.date = new Date("2026-05-20T13:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
view.addLight({ sun: { intensity: 1.8 } });

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/grayscale/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const CAMERAS = {
  far: { distance: 2500, pitch: -35 },
  middle: { distance: 250, pitch: -25 },
  close: { distance: 60, pitch: -15 },
};
function setCamera(name: keyof typeof CAMERAS) {
  view.setCamera({
    lng: 2.2505,
    lat: 48.8625,
    heading: 20,
    roll: 0,
    ...CAMERAS[name],
  });
}
setCamera("middle");

const query = new URLSearchParams(location.search);
const settings: Settings = readSettings(query);
const params = {
  triangles: settings.triangles.join(","),
  draco: settings.draco,
  maxSse: Number(query.get("maxSse")) || 8,
  colors: query.get("colors") === "true",
  build: "",
  drawn: "",
  clicked: "",
};

let info: BuildInfo | undefined;
let source: ReturnType<typeof view.addSource> | undefined;
let layer: ReturnType<typeof view.addLayer> | undefined;
const loads = createLoadSequence();

// A tree's `batchId` differs from level to level; its `id` property does not.
let clickedId: unknown;
const HIGHLIGHT = new Color().setHex(0xff2020);
const WHITE = new Color().setHex(0xffffff);

function writeQuery() {
  const extra = `maxSse=${params.maxSse}${params.colors ? "&colors=true" : ""}`;
  history.replaceState(null, "", `?${writeSettings(settings)}&${extra}`);
}

/** Set while the pane shows values the page changed, not the user. */
let syncing = false;

/** Asks the dev server for the tileset of `settings`, and shows it. */
async function load() {
  const seq = loads.begin();
  // The settings the dev server builds, after its limits.
  Object.assign(
    settings,
    readSettings(new URLSearchParams(writeSettings(settings))),
  );
  const text = writeSettings(settings);
  // A tree of the selection that this build does not have.
  if (typeof clickedId === "number" && clickedId >= settings.trees)
    clickedId = undefined;
  if (clickedId === undefined) params.clicked = "";
  syncing = true;
  pane.refresh();
  syncing = false;
  writeQuery();
  params.build = "building…";
  pane.refresh();
  const base = `${import.meta.env.BASE_URL}${TILES_PATH}${text}/`;
  try {
    if (!import.meta.env.DEV)
      throw new Error("this page needs the dev server: pnpm navara_three dev");
    const response = await fetch(`${base}info.json`);
    if (!response.ok) throw new Error(await response.text());
    const built = (await response.json()) as BuildInfo;
    if (!loads.isLatest(seq)) return;
    info = built;
  } catch (e) {
    if (!loads.isLatest(seq)) return;
    // Nothing of the previous settings stays on screen or in the state.
    layer?.delete();
    source?.delete();
    layer = source = info = clickedId = undefined;
    params.clicked = "";
    params.build = e instanceof Error ? e.message : String(e);
    pane.refresh();
    loads.end(seq);
    return;
  }
  layer?.delete();
  source?.delete();
  source = view.addSource({
    type: "3d-tiles",
    url: new URL(`${base}tileset.json`, location.href).href,
  });
  layer = view.addLayer({
    type: "3d-tiles",
    source,
    model: { maxSse: params.maxSse },
  });
  layer.on("featureUpdated", ({ evaluator }) => {
    evaluator.evaluate(({ properties }) => ({
      color:
        clickedId !== undefined && properties?.["id"] === clickedId
          ? HIGHLIGHT
          : WHITE,
    }));
  });
  params.build = [
    info.levels.length > 0
      ? `levels ${info.levels.join("/")} tri`
      : "one level",
    ...(info.dracoInput ? ["from a Draco model"] : []),
    `${info.tiles} tiles, ${(info.bytes / 1e6).toFixed(1)} MB`,
    `built in ${info.buildMs} ms`,
  ].join("\n");
  pane.refresh();
  loads.settle(seq);
}

/** Highlights the tree of `id`, or none, at every level it is drawn with. */
function select(id: unknown, properties: object | undefined = { id }) {
  clickedId = id;
  params.clicked = id === undefined ? "" : JSON.stringify(properties, null, 1);
  pane.refresh();
  layer?.forceUpdate();
}

view.on("featureClick", (hit) => {
  const properties = hit?.layerId === layer?.id ? hit?.properties : undefined;
  select(properties?.["id"], properties);
});

// Debug only: the view keeps its scenes private.
const scenes = (view as unknown as { _scenes: Record<string, Object3D> })
  ._scenes;

/** Emissive light of each level of detail with `colors`, finest first. */
const LEVEL_COLORS = [0x0020d0, 0xe06000, 0xc00080, 0x009080].map(
  (hex) => new ThreeColor(hex),
);
const NO_LIGHT = new ThreeColor(0x000000);

/**
 * Trees and triangles of the tiles on screen, by level of detail, which the
 * dev server writes into the names of a tile's materials. With `repaint`, also
 * colors each tile's materials by level (each tile's are its own) when
 * `colors` is on, and takes the colors off when it is off.
 */
function countDrawn(repaint: boolean) {
  const levels: { trees: number; triangles: number }[] = [];
  let tiles = 0;
  const counted = new Set<Object3D | null>();
  let repainted = false;
  // The layer's material sets the emissive of a tile it builds or updates.
  const paint = (material: MeshStandardMaterial, level: number) => {
    const color = params.colors
      ? LEVEL_COLORS[Math.min(level, LEVEL_COLORS.length - 1)]
      : NO_LIGHT;
    if (!(material instanceof MeshStandardMaterial)) return;
    if (material.emissive.equals(color) && material.emissiveIntensity === 0.7)
      return;
    material.emissive.copy(color);
    material.emissiveIntensity = 0.7;
    repainted = true;
  };
  const visit = (object: Object3D) => {
    if (!object.visible) return;
    if (object instanceof InstancedMesh) {
      const level = /^lod(\d+)$/.exec((object.material as Material).name)?.[1];
      if (level !== undefined) {
        if (repaint)
          paint(object.material as MeshStandardMaterial, Number(level));
        const { index, attributes } = object.geometry;
        const count = (levels[Number(level)] ??= { trees: 0, triangles: 0 });
        count.triangles +=
          ((index ?? attributes["position"]).count / 3) * object.count;
        // A model has a mesh per material, each with all of the tile's trees.
        if (!counted.has(object.parent)) {
          counted.add(object.parent);
          count.trees += object.count;
          tiles++;
        }
      }
    }
    object.children.forEach(visit);
  };
  Object.values(scenes).forEach(visit);
  if (repainted) view.forceUpdate();
  return {
    levels: Array.from(levels, (l) => l ?? { trees: 0, triangles: 0 }),
    tiles,
  };
}
setInterval(() => {
  const { levels, tiles } = countDrawn(true);
  const total = levels.reduce((sum, level) => sum + level.triangles, 0);
  params.drawn = [
    `${(total / 1e6).toFixed(2)} M tri, ${tiles} tiles`,
    ...levels.map(
      ({ trees, triangles }, i) =>
        `L${i}: ${trees} trees ${(triangles / 1e6).toFixed(2)} M`,
    ),
  ].join("\n");
}, 500);

const pane = new Pane({ title: "Scatter tiles: levels of detail" });
pane.element.parentElement?.style.setProperty("width", "380px");
const list = (values: readonly string[]) =>
  Object.fromEntries(values.map((value) => [value, value]));
const build = pane.addFolder({ title: "Build (navara-scatter-tiles)" });
build.addBinding(settings, "model", { options: list(MODELS) });
build.addBinding(settings, "trees", { min: 1, max: 100_000, step: 1 });
build.addBinding(settings, "maxPerTile", { min: 256, max: 65_536, step: 1 });
build.addBinding(settings, "lods", {
  options: {
    off: LODS[0],
    "the model's own": LODS[1],
    "made by the tool": LODS[2],
  },
});
build.addBinding(params, "triangles", { label: "triangles (made)" });
build.addBinding(params, "draco", { label: "draco (made)" });
let loadQueued = false;
/** One load for the settings changed together (each fires a change event). */
function queueLoad() {
  if (loadQueued || syncing) return;
  loadQueued = true;
  queueMicrotask(() => {
    loadQueued = false;
    settings.triangles = readTriangles(params.triangles);
    settings.draco = params.draco;
    void load();
  });
}
// Dragging a number loads once, when it is let go.
build.on("change", ({ last }) => last && queueLoad());
// The dev server rebuilt after a change to the tool or the models.
import.meta.hot?.on("scatter-tiles:changed", queueLoad);
pane.addBinding(params, "build", { readonly: true, multiline: true, rows: 5 });
pane
  .addBinding(params, "maxSse", { min: 1, max: 64, step: 1 })
  .on("change", () => {
    writeQuery();
    layer?.update({ model: { maxSse: params.maxSse } });
  });
pane
  .addBinding(params, "colors", { label: "color by level" })
  .on("change", () => {
    writeQuery();
    countDrawn(true);
  });
pane.addBinding(params, "drawn", {
  readonly: true,
  multiline: true,
  rows: 5,
  interval: 500,
});
for (const name of Object.keys(CAMERAS) as (keyof typeof CAMERAS)[])
  pane
    .addButton({ title: `Camera: ${name}` })
    .on("click", () => setCamera(name));
pane.addBinding(params, "clicked", {
  readonly: true,
  multiline: true,
  rows: 4,
});

exposeDebugProbe(
  view,
  () => ({
    settings: { ...settings },
    colors: params.colors,
    build: params.build,
    loadSeq: loads.state.started,
    settledSeq: loads.state.settled,
    info,
    drawn: countDrawn(false),
    clicked: params.clicked,
  }),
  {
    /** Builds and shows the tileset of `patch` over the present settings. */
    set(patch: Partial<Settings>) {
      Object.assign(settings, patch);
      params.triangles = settings.triangles.join(",");
      params.draco = settings.draco;
      // Refreshing fires the build folder's change handler for each value
      // that changed; they and this call share one load.
      pane.refresh();
      queueLoad();
    },
    /** Highlights the tree whose `id` property is `id`, as a click does. */
    select: (id: number) => select(id),
    clear: () => select(undefined),
    setCamera,
    setColors(on: boolean) {
      params.colors = on;
      pane.refresh();
    },
    settle: (timeoutMs: number) => waitIdle(view, timeoutMs, loads),
  },
);

void load();
