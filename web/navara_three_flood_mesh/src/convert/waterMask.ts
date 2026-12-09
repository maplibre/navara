/**
 * The water mask of quantized-mesh terrain, which tells the sea from land
 * below the sea level, read with the engine's own tile decoder.
 */
import { sampleQuantizedMeshWaterMask } from "@navaramap/engine-api";

import { errorFrom } from "./input";
import {
  radiansOf,
  sampleTilesMostDetailed,
  type TileSource,
} from "./rasterDem";
import type { TerrainPosition } from "./terrain";

/**
 * Quantized-mesh terrain with the water mask extension, shaped like the
 * `quantized-mesh` source `addSource` of `@navaramap/three` takes: `url` has
 * `{z}`, `{x}` and `{y}`, the tiles are geographic and TMS unless `geographic`
 * and `tms` say otherwise. The mask is read at `maxZoom`, by default the
 * `maxzoom` of the `layer.json` beside the tiles, where the terrain has it at
 * its finest; a tile the server does not have falls back to its parents.
 */
export type WaterMask = {
  type: "quantized-mesh";
  url: string;
  minZoom?: number;
  maxZoom?: number;
  tms?: boolean;
  geographic?: boolean;
  /** Sent as a bearer token with the `layer.json` and tile requests. */
  token?: string;
};

// The rendering fetch's content negotiation, asking for the water mask, and
// its query parameter, which keeps a cache keyed by URL from answering with a
// tile fetched without the mask.
const ACCEPT =
  "application/vnd.quantized-mesh;extensions=watermask,application/octet-stream;q=0.9,*/*;q=0.01";
const SEARCH_PARAMS = { extensions: "watermask" };

/** A `WaterMask` checked, with the zoom its tiles are read at. */
export type ResolvedWaterMask = TileSource & { geographic: boolean };

/**
 * The `layer.json` in the directory of the path the tiles of `url` start
 * from, with the query parameters of `url` that hold no placeholder.
 */
const layerUrlOf = (url: string) => {
  const q = url.indexOf("?");
  const path = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? [] : url.slice(q + 1).split("&");
  const brace = path.indexOf("{");
  const directory = path.slice(
    0,
    path.lastIndexOf("/", brace === -1 ? path.length : brace) + 1,
  );
  const kept = query.filter((p) => p && !p.includes("{"));
  return `${directory}layer.json${kept.length ? `?${kept.join("&")}` : ""}`;
};

/** The layer's `maxzoom`, refusing a layer without a mask. */
const layerMaxZoomOf = async (
  url: string,
  headers: Record<string, string> | undefined,
) => {
  const layerUrl = layerUrlOf(url);
  let layer: { maxzoom?: unknown; extensions?: unknown };
  try {
    const response = await fetch(layerUrl, headers && { headers });
    if (!response.ok) throw new Error(String(response.status));
    layer = (await response.json()) as typeof layer;
  } catch (error) {
    throw errorFrom(
      `Reading ${layerUrl} failed: ${(error as Error).message}; give the waterMask its maxZoom.`,
      error,
    );
  }
  if (
    !Array.isArray(layer.extensions) ||
    !layer.extensions.includes("watermask")
  ) {
    throw new Error(
      `${layerUrl} lists no watermask extension: the terrain has no water mask.`,
    );
  }
  if (typeof layer.maxzoom !== "number") {
    throw new Error(
      `${layerUrl} has no maxzoom; give the waterMask its maxZoom.`,
    );
  }
  return layer.maxzoom;
};

/**
 * Checks `mask` and resolves the zoom it is read at, from `layer.json` when
 * `maxZoom` is not given, before anything is converted.
 */
export const resolveWaterMask = async (
  mask: WaterMask,
): Promise<ResolvedWaterMask> => {
  if (mask.type !== "quantized-mesh" || typeof mask.url !== "string") {
    throw new Error(
      'waterMask must be a "quantized-mesh" source with its url.',
    );
  }
  const { url, minZoom = 0, tms = true, geographic = true, token } = mask;
  const authorization = token
    ? { Authorization: `Bearer ${token}` }
    : undefined;
  // Relative to the page in a browser, as the engine fetches tiles.
  try {
    new URL(url, globalThis.location?.href);
  } catch (error) {
    throw errorFrom(`The waterMask url ${url} is not an absolute URL.`, error);
  }
  const missing = ["{z}", "{x}", "{y}"].filter((p) => !url.includes(p));
  if (missing.length) {
    throw new Error(`The waterMask url ${url} lacks ${missing.join(", ")}.`);
  }
  const zoomOf = (key: string, zoom: number) => {
    if (!Number.isInteger(zoom) || zoom < 0) {
      throw new Error(
        `The waterMask ${key} ${zoom} is not a non-negative integer.`,
      );
    }
    return zoom;
  };
  zoomOf("minZoom", minZoom);
  const maxZoom = zoomOf(
    "maxZoom",
    mask.maxZoom ?? (await layerMaxZoomOf(url, authorization)),
  );
  if (minZoom > maxZoom) {
    throw new Error(
      `The waterMask minZoom ${minZoom} is above its maxZoom ${maxZoom}.`,
    );
  }
  return {
    url,
    geographic,
    tms,
    minZoom,
    maxZoom,
    headers: { Accept: ACCEPT, ...authorization },
    searchParams: SEARCH_PARAMS,
  };
};

/**
 * Whether `mask` says water at each of `positions`, in order: `undefined`
 * where the terrain has no tile with a water mask.
 */
export const sampleWaterMask = async (
  mask: ResolvedWaterMask,
  positions: TerrainPosition[],
): Promise<(boolean | undefined)[]> => {
  const water: (boolean | undefined)[] = positions.map(() => undefined);
  if (!positions.length) return water;
  await sampleTilesMostDetailed(
    mask,
    radiansOf(positions),
    async (response) => new Uint8Array(await response.arrayBuffer()),
    (bytes, { x, y, level, url: address }, groupPositions, indices) => {
      let values: Uint8Array | undefined;
      try {
        values = sampleQuantizedMeshWaterMask(
          bytes,
          mask.geographic,
          x,
          y,
          level,
          groupPositions,
        );
      } catch (error) {
        throw errorFrom(
          `${address} is not quantized-mesh: ${(error as Error).message}`,
          error,
        );
      }
      if (!values) return;
      indices.forEach((i, k) => {
        water[i] = values[k] === 1;
      });
    },
  );
  return water;
};
