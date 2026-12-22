import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";
import { exposeDebugProbe, waitIdle } from "@navaramap/three-testing";
import { type FolderApi, Pane } from "tweakpane";

import {
  TERRAIN_DATASETS,
  TILES_3D_DATASETS,
} from "../../../helpers/constants";

import { addPolygonBuilder } from "./builder";
import { addCrowd } from "./crowd";
import { credit, data } from "./data";
import { addFieldProbe } from "./fieldProbe";
import { addFieldView } from "./fieldView";
import { typing } from "./input";
import { addPlayer, type PlayerMode } from "./player";
import {
  loadWalkArea,
  localFrame,
  type LocalPoint,
  type WalkAreaFeature,
  type WalkAreaLoad,
} from "./walkArea";
import { bounds, buildWalkField } from "./walkField";

export type CustomDescriptions = DefaultDescriptions;

// Short lines: the pane's readout does not wrap.
const KEYS = [
  "V: walk (TPS), V: FPS",
  "WASD move, Shift dash",
  "drag: look, Esc: back",
  "F: fit the area",
].join("\n");
// The way in from the overview: behind the start point, looking down over it
// (metres, degrees, milliseconds).
const INTRO = { back: 10, height: 8, pitch: -40, duration: 1500 };

const fetchJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};

const extent = (rings: LocalPoint[][]) => {
  const box = bounds(rings);
  const size = (metres: number) => metres.toFixed(1);
  return `bbox ${size(box.east - box.west)} × ${size(box.north - box.south)} m`;
};

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const describe = ({ area, skipped }: WalkAreaLoad) =>
  [
    `origin ${area.origin.lng.toFixed(6)}, ${area.origin.lat.toFixed(6)}`,
    ...area.features.map((f) =>
      f.kind === "point"
        ? `${f.order} ${f.name}: point at (${f.position.east.toFixed(1)}, ${f.position.north.toFixed(1)}) m`
        : `${f.order} ${f.name}: ${f.blocked ? "blocked" : "walkable"} ${extent(f.rings)}`,
    ),
    ...skipped.map((s) => `skipped ${s.name}: ${s.reason}`),
  ].join("\n");

export const run = async (view: ThreeView<CustomDescriptions>) => {
  const defaultPlugin = new DefaultPlugin();
  view.addPlugin(defaultPlugin);
  const tilejson = new TileJsonPlugin();
  view.addPlugin(tilejson);
  await view.init();
  defaultPlugin.addDefaultPhotorealScene();
  view.atmosphere.date = new Date("2026-07-16T03:00:00Z");

  const terrain = view.addSource({
    type: "quantized-mesh",
    url: TERRAIN_DATASETS.reearthQuantizedMesh.url,
    maxZoom: 18,
  });
  view.addLayer({ type: "terrain", source: terrain });
  // The basemap's own attribution comes with its TileJSON.
  const basemap = await tilejson.addSource({
    type: "raster-tile",
    url: "https://papers.reearth.land/styles/grayscale/tilejson.json",
  });
  view.addLayer({ type: "raster", source: basemap });
  const buildings = view.addSource({
    type: "3d-tiles",
    url: TILES_3D_DATASETS.reearthBuildings.url,
  });
  view.addLayer({
    type: "3d-tiles",
    source: buildings,
    model: {
      color: new Color().setStyle("#ffffff"),
      metalness: 0,
      roughness: 0.5,
    },
  });
  view.attribution?.add([
    TERRAIN_DATASETS.reearthQuantizedMesh,
    TILES_3D_DATASETS.reearthBuildings,
  ]);

  const pane = new Pane({ title: "Walk area" });
  // Scrolls: with Debug open, the folders outgrow the window.
  pane.element.style.maxHeight = "98vh";
  pane.element.style.overflowY = "auto";
  pane.addBinding({ text: KEYS }, "text", {
    label: "keys",
    readonly: true,
    multiline: true,
    rows: 3,
  });

  const url = new URLSearchParams(location.search).get("geojson");
  const loadedFrom = url ?? "data.ts";
  // The builder's collection, kept in this browser across reloads of the
  // same source.
  const storedKey = `walk-area/geojson:${loadedFrom}`;
  const stored = localStorage.getItem(storedKey);
  const label = stored === null ? loadedFrom : `edits of ${loadedFrom}`;
  const readout = { text: "" };
  // What was loaded, and the way to forget the edits: in Debug.
  const addData = (debug: FolderApi) => {
    debug.addBinding(readout, "text", {
      label: "features",
      readonly: true,
      multiline: true,
      rows: 5,
    });
    debug.addButton({ title: "Reset edits" }).on("click", () => {
      localStorage.removeItem(storedKey);
      location.reload();
    });
  };
  let loaded: WalkAreaLoad;
  try {
    const input: unknown =
      stored !== null
        ? JSON.parse(stored)
        : url !== null
          ? await fetchJson(url)
          : data;
    loaded = loadWalkArea(input);
  } catch (error) {
    readout.text = `${label}\n${errorText(error)}`;
    addData(pane.addFolder({ title: "Debug" }));
    return;
  }
  readout.text = `${label}\n${describe(loaded)}`;
  if (url === null) view.attribution?.add([credit]);

  // Polygons are drawn by the builder; the layer draws the points.
  const source = view.addSource({ type: "geojson", data: loaded.geojson });
  view.addLayer({
    type: "vector",
    source,
    point: {
      color: new Color().setStyle("#ffffff"),
      size: 12,
      sizeInMeters: false,
      clampToGround: true,
    },
  });

  const fit = (box: WalkAreaLoad["bounds"], duration?: number) =>
    view.fitBounds(box, { padding: 80, pitch: -60, duration });
  // The box around the collection as the builder leaves it.
  let fitTo = loaded.bounds;
  const fitArea = (duration?: number) => fit(fitTo, duration);
  // Straight to the area, no flight from the globe.
  fitArea(0);
  pane.addButton({ title: "Fit area (F)" }).on("click", () => fitArea());
  window.addEventListener("keydown", (event) => {
    if (
      event.key === "f" &&
      !typing(event.target) &&
      player.mode() === "overview"
    ) {
      fitArea();
    }
  });

  const frame = localFrame(loaded.area.origin);
  const field = buildWalkField(loaded.area);
  const player = addPlayer(view, pane, frame, field, () => fitArea());
  // Edits keep the first load's origin, so the walkers keep their local
  // coordinates; a collection emptied of features throws and is not kept.
  let edited = loaded;
  // Frames the named polygon as edited, from the overview.
  const jumpTo = (name: string) => {
    const polygon = edited.area.features.find(
      (f): f is Extract<WalkAreaFeature, { kind: "polygon" }> =>
        f.kind === "polygon" && f.name === name,
    );
    if (!polygon || player.mode() !== "overview") return;
    const box = bounds(polygon.rings);
    const [west, south] = frame.toPosition({
      east: box.west,
      north: box.south,
    });
    const [east, north] = frame.toPosition({
      east: box.east,
      north: box.north,
    });
    fit({ west, south, east, north });
  };
  const crowd = addCrowd(
    view,
    pane,
    frame,
    field,
    () => [player.walker()],
    jumpTo,
  );
  addPolygonBuilder(view, pane, loaded.geojson, (collection) => {
    let next;
    try {
      edited = loadWalkArea(collection, frame.origin);
      next = buildWalkField(edited.area);
      readout.text = `${label} + builder\n${describe(edited)}`;
      fitTo = edited.bounds;
      // Last: a storage error then loses only the persistence.
      localStorage.setItem(storedKey, JSON.stringify(collection));
    } catch (error) {
      readout.text = `${label} + builder\n${errorText(error)}`;
    }
    crowd.setField(next);
    player.setField(next);
    fieldView.set({ area: edited.area, field: next });
    probe.setField(next);
  });

  // The mechanism and the instruments, drawn once their boxes are ticked.
  const debug = pane.addFolder({ title: "Debug", expanded: false });
  addData(debug);
  player.debug(debug);
  crowd.debug(debug);
  const fieldView = addFieldView(view, debug, frame, {
    area: loaded.area,
    field,
  });
  const probe = addFieldProbe(view, debug, frame, field);

  exposeDebugProbe(
    view,
    () => ({
      loadedFrom: label,
      features: edited.area.features.map((f) => f.name),
      field: fieldView.state(),
      crowd: crowd.state(),
      probe: probe.state(),
      player: player.state(),
    }),
    {
      /** Moves the crowd by `dt` seconds, paused or not; each walker caps `dt` at its period r / vmax. */
      step: (dt: number) => crowd.step(dt),
      pause: (on: boolean) => crowd.setPaused(on),
      respawn: (count?: number) => crowd.spawn(count),
      clear: () => crowd.clear(),
      /** Chooses the polygon the next respawn fills. */
      area: (name: string) => crowd.setArea(name),
      /** Frames the whole area, as the Fit area button does. */
      frame: () => fitArea(),
      /** Frames the named polygon from the overview. */
      jump: (name: string) => jumpTo(name),
      showField: (boundary: boolean, grid: boolean) =>
        fieldView.show({ boundary, grid }),
      showProbe: (on: boolean) => probe.show(on),
      /** Puts the probe point at local metres from the origin. */
      place: (east: number, north: number) => probe.place({ east, north }),
      probeScreen: () => probe.screen(),
      mode: (mode: PlayerMode) => player.setMode(mode),
      /** Holds or releases a key, by `KeyboardEvent.code`. */
      press: (code: string, on: boolean) =>
        document.dispatchEvent(
          new KeyboardEvent(on ? "keydown" : "keyup", { code }),
        ),
      look: (heading: number) => player.look(heading),
      /** Puts the player at local metres from the origin. */
      placePlayer: (east: number, north: number) =>
        player.place({ east, north }),
      showPersonalSpace: (on: boolean) => crowd.showPersonalSpace(on),
      interval: (seconds: number) => crowd.setInterval(seconds),
      showBody: (on: boolean) => player.showBody(on),
      walkArea: (on: boolean) => player.setWalkArea(on),
      settle: (timeoutMs: number) => waitIdle(view, timeoutMs),
    },
  );

  // Down behind the start once the terrain there is known: a camera asked
  // for a height before that is only lifted to just above the terrain.
  const start = player.startPoint();
  const [lng, lat] = frame.toPosition(start);
  const [sampled] = await view.sampleTerrainMostDetailed(terrain, [
    { lng, lat },
  ]);
  if (sampled.height !== undefined && player.mode() === "overview") {
    const [clng, clat] = frame.toPosition({
      east: start.east,
      north: start.north - INTRO.back,
    });
    view.flyTo(
      {
        lng: clng,
        lat: clat,
        height: sampled.height + INTRO.height,
        heading: 0,
        pitch: INTRO.pitch,
      },
      { duration: INTRO.duration },
    );
  }
};
