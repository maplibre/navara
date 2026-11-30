import ThreeView, {
  TERRARIUM_ELEVATION_DECODER,
  type LayerDescription,
} from "@navaramap/three";
import { ToneMappingMode } from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { Pane } from "tweakpane";

import { TERRAIN_DATASETS, TILE_DATASETS } from "../../../helpers/constants";
import { addCameraControl, addDateControl } from "../../../helpers/control";

export type CustomDeclarations = DefaultDescriptions;

export const run = async (view: ThreeView<CustomDeclarations>) => {
  view.addPlugin(new DefaultPlugin());

  const attribution = view.attribution;

  await view.init();

  view.toneMappingExposure = 3;
  view.addEffect({
    toneMapping: {
      mode: ToneMappingMode.NEUTRAL,
    },
  });

  view.addEffect({
    smaa: {},
  });

  view.addLight({
    sun: {
      intensity: 1,
    },
  });
  view.addMesh({
    sky: {},
  });

  view.addLight({
    ambient: {
      intensity: 0.1,
    },
  });

  const osmSource = view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.openstreetmap.url,
    maxZoom: 23,
  });
  view.addLayer({
    type: "raster",
    source: osmSource,
  });

  // Add terrain layer for 3D surface
  const mapterhornTerrainDem = view.addSource({
    type: "raster-dem",
    url: TERRAIN_DATASETS.mapterhorn.url,
    elevationDecoder: TERRARIUM_ELEVATION_DECODER(),
    tileSize: 512,
    maxZoom: 17,
    minZoom: 5,
  });
  view.addLayer({
    type: "terrain",
    source: mapterhornTerrainDem,
    terrain: {
      castShadow: false,
      receiveShadow: false,
    },
  });

  const query = new URLSearchParams(location.search);
  const params = {
    enable: query.get("hillshade") !== "0",
    exaggeration: 0.5,
    opacity: Number(query.get("opacity") ?? 1),
  };

  const layerDef: LayerDescription = {
    type: "raster",
    source: mapterhornTerrainDem,
    raster: {
      opacity: params.opacity,
    },
    hillshade: {
      exaggeration: params.exaggeration,
    },
  };

  // Add hillshade layer
  let hillshadeLayer: ReturnType<typeof view.addLayer> | null = params.enable
    ? view.addLayer(layerDef)
    : null;

  view.setCamera({
    lng: 173.8798307478,
    lat: -39.4173953796,
    height: 5562.8,
    heading: 48.2357314422,
    pitch: -17.7300470005,
    roll: 360.0,
  });

  // Create control panel
  const pane = new Pane();
  const date = new Date();
  date.setUTCHours(20);

  addDateControl(view, pane, date);
  addCameraControl(view, pane);
  attribution?.add([TERRAIN_DATASETS.mapterhorn, TILE_DATASETS.openstreetmap]);

  const changeFunc = () => {
    if (!layerDef.hillshade || !layerDef.raster) {
      return;
    }
    layerDef.hillshade.exaggeration = params.exaggeration;
    layerDef.raster.opacity = params.opacity;

    if (hillshadeLayer) {
      view.updateLayerById(hillshadeLayer.id, layerDef);
    }
  };

  const folder = pane.addFolder({
    title: "Hillshade",
  });

  folder.addBinding(params, "enable").on("change", () => {
    if (params.enable) {
      // Add hillshade layer
      hillshadeLayer = view.addLayer(layerDef);
    } else {
      // Remove hillshade layer
      if (hillshadeLayer) {
        view.deleteLayerById(hillshadeLayer.id);
        hillshadeLayer = null;
      }
    }
  });

  folder
    .addBinding(params, "exaggeration", {
      min: 0.1,
      max: 5.0,
      step: 0.1,
    })
    .on("change", changeFunc);

  folder
    .addBinding(params, "opacity", {
      min: 0,
      max: 1,
      step: 0.05,
    })
    .on("change", changeFunc);
};
