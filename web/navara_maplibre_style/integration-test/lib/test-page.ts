import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { MapLibreStylePlugin } from "@navaramap/maplibre-style";
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";

/**
 * Render activity polled by the Playwright spec, which also tracks network
 * requests, to decide when a frame is final.
 */
type HarnessState = {
  lastRender: number;
  idleCount: number;
};

declare global {
  // eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- global augmentation needs declaration merging
  interface Window {
    harness: {
      state: HarnessState;
      run: (style: object | string) => Promise<void>;
      /** A `setPaintProperty` operation of the case's `metadata.test`. */
      setPaintProperty: (layerId: string, name: string, value: unknown) => void;
    };
  }
}

const state: HarnessState = {
  lastRender: performance.now(),
  idleCount: 0,
};

/** The checkout made by render/setup.ts, served by Vite. */
const UPSTREAM_URL = `${location.origin}/maplibre-gl-js/test/integration`;
/** maplibre-gl-js serves `local://` from test/integration/assets the same way. */
const ASSETS_URL = `${UPSTREAM_URL}/assets/`;

function localizeUrls(value: unknown): unknown {
  if (typeof value === "string") {
    return value.startsWith("local://")
      ? ASSETS_URL + value.slice("local://".length)
      : value;
  }
  if (Array.isArray(value)) return value.map(localizeUrls);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, localizeUrls(v)]),
    );
  }
  return value;
}

/**
 * Navara shades fill-extrusion and hillshade only through scene lights. The
 * sun follows `atmosphere.date`, so it is pinned to the equinox at noon over
 * 30°N (60° elevation, from the south, like MapLibre's default 30° polar
 * light) and shifted to the same elevation over the style center.
 */
const SUN_DATE = new Date("2024-03-20T12:00:00Z");
const SUN_REFERENCE = { lat: 30, lng: 0 };
// Tuned so lit faces keep the style color (three's Lambert divides by π).
const SUN_INTENSITY = 1.8;
const AMBIENT_INTENSITY = 1.6;

/**
 * MapLibre loads a raster source at tile level `round(zoom + log2(512 / tileSize))`,
 * so a 256 px source is one level deeper than the map zoom. Navara descends until a
 * tile's screen-space error is within `maxSse`, which for the default 512 px
 * calibration is `error ≈ (128 / 65) * 2^(zoom - level)` (0.25 heightmap quality x
 * 512 px / 65 samples, with terrain). Solving `level = round(zoom + levelsDeeper)`
 * gives `maxSse = (128 / 65) * 2^(0.5 - levelsDeeper)`: 1.39 for a 256 px source.
 *
 * Only sources smaller than 512 px are tuned; the rest keep the default.
 */
function rasterMaxSse(style: StyleSpecification): number | undefined {
  const sizes = Object.values(style.sources ?? {}).flatMap((source) =>
    source.type === "raster" && typeof source.tileSize === "number"
      ? [source.tileSize]
      : [],
  );
  const smallest = Math.min(...sizes.filter((size) => size > 0 && size < 512));
  if (!Number.isFinite(smallest)) return undefined;
  return (128 / 65) * 2 ** (0.5 - Math.log2(512 / smallest));
}

/**
 * MapLibre loads a vector source at tile level `floor(zoom)`, and the fixtures
 * ship only that level. Navara's vector error is a tile's on-screen width over
 * 256 px, 2 for a tile at the map zoom, and a layer drawing only symbols,
 * points or circles allows twice `maxSse` (`SYMBOL_SSE_SCALE`). With the
 * default of 2 such a layer stops a level early, where every request fails,
 * and a failed tile is not refined, so nothing draws. Keeping the doubled
 * budget under 4 (a tile one level coarser) selects `floor(zoom)`, with a
 * margin for the relaxation LOD fog adds. Geometry layers that are not draped
 * then want a level past the source's `maxzoom` and fall back to it.
 */
const VECTOR_TILE_MAX_SSE = 1.75;

/**
 * Takes the style itself (the spec reads it from disk) or, for manual runs in
 * the dev server, a case id (a directory under render/tests/) without `#`.
 */
async function run(input: object | string) {
  const raw: unknown =
    typeof input === "string"
      ? await (
          await fetch(`${UPSTREAM_URL}/render/tests/${input}/style.json`)
        ).json()
      : input;
  const style = localizeUrls(raw) as StyleSpecification;
  // The plugin keeps the current camera for root camera properties the style
  // omits, as MapLibre's jumpTo(style) does. maplibre-gl-js starts from a new
  // Map, so start from its defaults.
  style.center ??= [0, 0];
  style.zoom ??= 0;
  style.bearing ??= 0;
  style.pitch ??= 0;
  style.roll ??= 0;
  const [lng, lat] = style.center;

  const rasterSse = rasterMaxSse(style);
  const view = new ThreeView<DefaultDescriptions>({
    // Matches pixelmatch, which blends transparent expected pixels onto white.
    backgroundColor: new Color().setRGB(1, 1, 1),
    defaultAttribution: false,
    picking: false,
    idleThreshold: 300,
    // Raster sources smaller than 512 px load one level deeper, as in MapLibre.
    ...(rasterSse !== undefined && { maxSse: rasterSse }),
    // The DEM fixtures ship only the level MapLibre loads, one below the map
    // zoom for a 256 px source. Navara picks a level by screen-space error and
    // would stop one or two levels above it: the default maxSse of 2 is just
    // met a level early, and LOD fog relaxes SSE by ~2 px more.
    //
    // A raster draped over `terrain` keeps the raster value instead: maxSse 1
    // loads it about half a level deeper than 1.39, which rounds to one level
    // past MapLibre's (`terrain/field-of-view-number` shows 18/19 for 17/18).
    ...(Object.values(style.sources ?? {}).some(
      (s) => s.type === "raster-dem",
    ) && {
      maxSse: style.terrain && rasterSse !== undefined ? rasterSse : 1,
      lodFog: { enabled: false },
    }),
  });
  // The plugin adds the style's sources itself, so set this on the way in.
  const addSource = view.addSource.bind(view);
  view.addSource = ((desc) =>
    addSource(
      desc.type === "vector-tile"
        ? { ...desc, maxSse: VECTOR_TILE_MAX_SSE }
        : desc,
    )) as typeof view.addSource;
  view.on("postRender", () => {
    state.lastRender = performance.now();
  });
  view.on("idle", () => {
    state.idleCount++;
  });
  view.atmosphere.date = SUN_DATE;
  view.atmosphere.setElevationAt(SUN_REFERENCE, { lng, lat });
  view.addPlugin(new DefaultPlugin());
  plugin = new MapLibreStylePlugin(style, { forceMapLibreFov: true });
  view.addPlugin(plugin);
  await view.init();
  view.addLight({
    // A fixed white sun; MapLibre casts no shadows.
    sun: {
      intensity: SUN_INTENSITY,
      applyColor: true,
      castShadow: false,
    },
  });
  view.addLight({ ambient: { intensity: AMBIENT_INTENSITY } });
  if (!style.terrain) {
    view.addLayer({ type: "terrain", ellipsoid: {} });
  }
}

let plugin: MapLibreStylePlugin | undefined;

function setPaintProperty(layerId: string, name: string, value: unknown) {
  plugin?.setPaintProperty(layerId, name, localizeUrls(value));
}

window.harness = { state, run, setPaintProperty };
