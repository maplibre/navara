import ThreeView, { Color, type Source } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Pane } from "tweakpane";

import { TERRAIN_DATASETS, TILE_DATASETS } from "../../helpers/constants";
import { addCtrlPanel, type MaterialDesc } from "../../helpers/panel";

/**
 * Updates of the top layer while its reset is pending: `Source.update()` and
 * a re-point tear a layer down and re-add it a few frames later, and an
 * update in that window must still land. `?scenario=<id>` runs one once the
 * tiles load; `?expect=<id>` builds the state it should end in, without a
 * reset, for an image comparison.
 */
const SCENARIOS = {
  "update-source-then-hide": "Source update, then hide (one task)",
  "update-source-hide-next-frame": "Source update, hide next frame",
  "re-point-and-back": "Re-point to OSM and back (one task)",
  "re-point-then-update-source": "Re-point to OSM, then update OSM (one task)",
  "re-point-then-hide": "Re-point to OSM, then hide (one task)",
  "hide-without-reset": "Control: hide, no reset",
} as const;
type ScenarioId = keyof typeof SCENARIOS;

/** Where the top layer ends: on its own source or OSM, shown or hidden. */
const OUTCOMES: Record<ScenarioId, { onOsm: boolean; hidden: boolean }> = {
  "update-source-then-hide": { onOsm: false, hidden: true },
  "update-source-hide-next-frame": { onOsm: false, hidden: true },
  "re-point-and-back": { onOsm: false, hidden: false },
  "re-point-then-update-source": { onOsm: true, hidden: false },
  "re-point-then-hide": { onOsm: true, hidden: true },
  "hide-without-reset": { onOsm: false, hidden: true },
};

const isScenario = (id: string | null): id is ScenarioId =>
  id !== null && id in SCENARIOS;

export const run = async (view: ThreeView<DefaultDescriptions>) => {
  const attribution = view.attribution;
  const query = new URLSearchParams(location.search);
  const scenario = query.get("scenario");
  const expect = query.get("expect");
  const outcome = isScenario(expect) ? OUTCOMES[expect] : undefined;

  view.addPlugin(new DefaultPlugin());

  await view.init();

  view.addLight({ ambient: {} });
  if (isScenario(scenario) || outcome) {
    view.setCamera({
      lng: 139.75,
      lat: 35.68,
      height: 20000,
      heading: 0,
      pitch: -90,
      roll: 0,
    });
  }

  const terrainSource = view.addSource({
    type: "quantized-mesh",
    url: TERRAIN_DATASETS.reearthQuantizedMesh.url,
    maxZoom: 18,
    requestVertexNormals: true,
    requestWaterMask: true,
  });
  view.addLayer({
    type: "terrain",
    source: terrainSource,
    terrain: { castShadow: true, receiveShadow: true },
  });

  const osmSource = view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.openstreetmap.url,
    maxZoom: 23,
  });
  const gsiStdSource = view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.gsiStd.url,
    maxZoom: 18,
  });
  const gsiSeamlessphotoSource = view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.gsiSeamlessphoto.url,
    maxZoom: 18,
  });

  const pane = new Pane({ title: "Parameters", expanded: true });
  pane.element.style.position = "absolute";
  pane.element.style.width = "340px";
  pane.element.style.right = "0px";

  const layers = addCtrlPanel(
    [
      {
        type: "raster",
        source: osmSource,
        raster: {
          color: new Color().setStyle("#ffffff"),
          opacity: 1,
        },
      },
      {
        type: "raster",
        source: gsiStdSource,
        raster: {
          color: new Color().setStyle("#ffffff"),
          opacity: 1,
        },
      },
      {
        type: "raster",
        source: outcome?.onOsm ? osmSource : gsiSeamlessphotoSource,
        raster: {
          color: new Color().setStyle("#ffffff"),
          opacity: outcome?.hidden ? 0 : 1,
        },
      },
    ] satisfies MaterialDesc[],
    view,
    pane,
  );
  const top = Array.from(layers.values())[2];

  // `Source.update()` resets every layer on the source; toggling `maxZoom`
  // keeps the tiles the same.
  const maxZooms = new Map<Source, [number, number]>([
    [osmSource, [23, 22]],
    [gsiSeamlessphotoSource, [18, 17]],
  ]);
  const versions = new Map<Source, number>();
  const updateSource = (source: Source, url: string) => {
    const version = (versions.get(source) ?? 0) + 1;
    versions.set(source, version);
    source.update({
      type: "raster-tile",
      url,
      maxZoom: maxZooms.get(source)?.[version % 2],
    });
  };
  const hide = () => top.update({ type: "raster", raster: { opacity: 0 } });
  const rePoint = (source: Source) => top.update({ type: "raster", source });

  const steps: Record<ScenarioId, () => void | Promise<void>> = {
    "update-source-then-hide": () => {
      updateSource(gsiSeamlessphotoSource, TILE_DATASETS.gsiSeamlessphoto.url);
      hide();
    },
    "update-source-hide-next-frame": async () => {
      updateSource(gsiSeamlessphotoSource, TILE_DATASETS.gsiSeamlessphoto.url);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      hide();
    },
    "re-point-and-back": () => {
      rePoint(osmSource);
      rePoint(gsiSeamlessphotoSource);
    },
    "re-point-then-update-source": () => {
      rePoint(osmSource);
      updateSource(osmSource, TILE_DATASETS.openstreetmap.url);
    },
    "re-point-then-hide": () => {
      rePoint(osmSource);
      hide();
    },
    "hide-without-reset": hide,
  };

  const readout = { ran: "", expected: "" };
  const runScenario = async (id: ScenarioId) => {
    await steps[id]();
    const { onOsm, hidden } = OUTCOMES[id];
    readout.ran = SCENARIOS[id];
    readout.expected = hidden
      ? "top layer hidden"
      : `top layer on ${onOsm ? "OpenStreetMap" : "the aerial photo"}`;
  };

  const folder = pane.addFolder({
    title: "Update during reset (top layer; reload between runs)",
  });
  for (const [id, title] of Object.entries(SCENARIOS)) {
    folder
      .addButton({ title })
      .on("click", () => void runScenario(id as ScenarioId));
  }
  folder.addBinding(readout, "ran", { readonly: true, interval: 200 });
  folder.addBinding(readout, "expected", { readonly: true, interval: 200 });

  // Read by capture scripts.
  Object.assign(window, {
    multipleTilesDebug: { view, readout, runScenario },
  });
  if (isScenario(scenario)) {
    view.once("idle", () => void runScenario(scenario));
  }

  attribution?.add([
    TILE_DATASETS.openstreetmap,
    TILE_DATASETS.gsiStd,
    TILE_DATASETS.gsiSeamlessphoto,
    TERRAIN_DATASETS.reearthQuantizedMesh,
  ]);
};
