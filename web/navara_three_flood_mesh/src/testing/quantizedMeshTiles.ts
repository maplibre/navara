/**
 * Quantized-mesh terrain tiles and a server of them, for the tests of the
 * water mask the converters read.
 *
 * standard: quantized-mesh-1.0: an 88-byte header, the vertices as zigzag
 * deltas, high-water-mark indices, four edge lists, then extensions of an
 * id byte, a length and the payload; extension 2 is the water mask.
 * ref: https://github.com/CesiumGS/quantized-mesh
 */
import { vi } from "vitest";

/** A water mask: one byte for the tile, or 256 × 256 from the northwest. */
export type WaterMaskBytes = number | Uint8Array;

/**
 * A tile of one triangle with `mask` as its water mask extension, or no
 * extension without it.
 */
export const quantizedMeshTile = (mask?: WaterMaskBytes): Uint8Array => {
  const out: number[] = new Array<number>(88).fill(0);
  const u16 = (...values: number[]) => {
    for (const v of values) out.push(v & 255, v >> 8);
  };
  const u32 = (...values: number[]) => {
    for (const v of values) {
      out.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, v >>> 24);
    }
  };
  u32(3);
  // u 0, 32767, 0; v 0, 0, 32767; heights 0, as zigzag deltas.
  u16(0, 65534, 65533);
  u16(0, 0, 65534);
  u16(0, 0, 0);
  // One triangle 0, 1, 2, as high-water-mark codes; no edge vertices.
  u32(1);
  u16(0, 0, 0);
  u32(0, 0, 0, 0);
  if (mask !== undefined) {
    const payload = typeof mask === "number" ? [mask] : Array.from(mask);
    out.push(2);
    u32(payload.length);
    out.push(...payload);
  }
  return Uint8Array.from(out);
};

/** Width in degrees of a tile at `zoom` of the geographic scheme. */
const tileDegrees = (zoom: number) => 180 / 2 ** zoom;

/** The TMS tile at `zoom` holding `lng`, `lat`, as Cesium terrain names it. */
export const tmsTileOf = (lng: number, lat: number, zoom: number) => ({
  x: Math.floor((lng + 180) / tileDegrees(zoom)),
  y: Math.floor((lat + 90) / tileDegrees(zoom)),
});

/**
 * Serves `layer.json` at `https://qm/layer.json` with `layer` and the
 * `tiles` at `https://qm/{z}/{x}/{y}.terrain` by TMS address `"z/x/y"`, with
 * any query; any other URL is 404. Returns the URLs asked for with their headers.
 */
export const serveQuantizedMesh = (
  tiles: Record<string, Uint8Array>,
  layer: object = {
    maxzoom: 14,
    extensions: ["octvertexnormals", "watermask"],
  },
) => {
  const requests: { url: string; accept?: string; authorization?: string }[] =
    [];
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string> | undefined;
    requests.push({
      url,
      accept: headers?.Accept,
      authorization: headers?.Authorization,
    });
    if (url.split("?")[0] === "https://qm/layer.json") {
      return Promise.resolve(new Response(JSON.stringify(layer)));
    }
    const address = /^https:\/\/qm\/(\d+\/\d+\/\d+)\.terrain(\?.*)?$/.exec(
      url,
    )?.[1];
    const tile = address && tiles[address];
    return Promise.resolve(
      tile
        ? new Response(tile.slice(), {
            headers: { "content-type": "application/vnd.quantized-mesh" },
          })
        : new Response(null, { status: 404 }),
    );
  });
  return requests;
};
