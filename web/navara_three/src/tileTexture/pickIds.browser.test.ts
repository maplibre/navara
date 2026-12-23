/**
 * A pick composite on a WebGL2 driver keeps the ids it is given: each texel of
 * the pick atlas holds the id of one texel of the baked layer, the one at the
 * latitude the reprojection asks for, never a mix of two. The real compositor
 * composites a texture of ids with the linear filter its bake targets have,
 * as WebMercator terrain (no reprojection) and as Geographic terrain. The
 * texel the reprojection asks for is worked out here in f64.
 *
 * Faults planted by hand (2026-12-23, SwiftShader), failing the Geographic
 * case: the ids sampled through the linear filter, the row above fetched, and
 * the texel not clamped to the texture (a polar tile; on ANGLE Metal too).
 * Failing the display test: single texels still read after a pick.
 */
import * as fc from "fast-check";
import {
  Color,
  DataTexture,
  LinearFilter,
  Vector2,
  WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import { afterAll, describe, expect, it } from "vitest";

import { TexturizedSceneByTileCoordinates } from "../scene";

import { DEFAULT_LAYER_SETTINGS } from "./layerSettings";
import { planSlots } from "./SlotPlanner";
import { TileTextureCompositor } from "./TileTextureCompositor";
import type { CompositeLayer } from "./types";

const SIZE = 64;
const HANDLE = 1n;
/** The latitude WebMercator ends at. */
const MAX_LAT = Math.atan(Math.sinh(Math.PI));
/** Clamped, as `TileHandler.mercatorY` is. */
const mercatorY = (lat: number) =>
  Math.asinh(Math.tan(Math.min(Math.max(lat, -MAX_LAT), MAX_LAT)));

const renderer = new WebGLRenderer({ antialias: false });
const compositor = new TileTextureCompositor({
  renderer,
  texturizedSceneByTileCoordinates: new TexturizedSceneByTileCoordinates(
    renderer,
  ),
  mercatorY,
  size: SIZE,
});
const outputs = compositor.acquire(HANDLE);

afterAll(() => {
  compositor.dispose();
  renderer.dispose();
});

type Band = [south: number, north: number];

/** The plan of one vector layer baked as `ids`, one per texel. */
function planOf(ids: ArrayLike<number>, reproject: Band | undefined) {
  const data = new Uint8Array(SIZE * SIZE * 4);
  for (let i = 0; i < SIZE * SIZE; i++) {
    const id = ids[i];
    data.set([id >> 16, (id >> 8) & 255, id & 255, 255], i * 4);
  }
  const texture = new DataTexture(data, SIZE, SIZE);
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.needsUpdate = true;
  const layer: CompositeLayer = {
    kind: "raster",
    region: "vector",
    absSlot: 4,
    texture,
    uvOffset: new Vector2(0, 0),
    uvScale: new Vector2(1, 1),
    color: new Color(1, 1, 1),
    opacity: 1,
    settings: DEFAULT_LAYER_SETTINGS,
    reproject,
  };
  return { plan: planSlots([layer], 4, 8), texture };
}

function readIds(): number[] {
  const px = new Uint8Array(SIZE * SIZE * 4);
  const target = (outputs.color as unknown as { renderTarget?: unknown })
    .renderTarget as WebGLRenderTarget;
  renderer.readRenderTargetPixels(target, 0, 0, SIZE, SIZE, px);
  return Array.from(
    { length: SIZE * SIZE },
    (_, i) => (px[i * 4] << 16) | (px[i * 4 + 1] << 8) | px[i * 4 + 2],
  );
}

/** Where the center of atlas row `y` lies in the baked layer, in rows. */
function bakedRow(y: number, band: Band | undefined): number {
  const v = (y + 0.5) / SIZE;
  if (!band) return v * SIZE;
  const [south, north] = band.map(mercatorY);
  const at = mercatorY(band[0] + v * (band[1] - band[0]));
  return ((at - south) / (north - south)) * SIZE;
}

/** How far, in rows, the shader's f32 `log` and `tan` may put a position from
 * the one worked out here. */
const ROW_EPSILON = 0.1;

const id = fc.integer({ min: 1, max: 0xffffff });
/** Tiles of levels 1 to 5, whose Mercator span the shader reprojects. Those at
 * the poles reach past WebMercator's last row, which then covers the rest. */
const band: fc.Arbitrary<Band> = fc
  .record({ level: fc.integer({ min: 1, max: 5 }), at: fc.nat() })
  .map(({ level, at }) => {
    const rows = 2 ** level;
    const south = -Math.PI / 2 + ((at % rows) * Math.PI) / rows;
    return [south, south + Math.PI / rows];
  });

describe("TileTextureCompositor.compositePick", () => {
  it.each([
    ["WebMercator", fc.constant(undefined)],
    ["Geographic", band],
  ] as const)(
    "gives each texel on %s terrain the id of the baked texel it shows",
    async (_name, bands) => {
      await fc.assert(
        fc.property(
          fc.array(id, { minLength: SIZE, maxLength: SIZE }),
          bands,
          (rowIds, reproject) => {
            const at = (x: number, y: number) =>
              (rowIds[y] + x * 0x010101) & 0xffffff;
            const ids = Array.from({ length: SIZE * SIZE }, (_, i) =>
              at(i % SIZE, Math.floor(i / SIZE)),
            );
            const { plan, texture } = planOf(ids, reproject);
            compositor.compositePick(HANDLE, plan);
            const picked = readIds();
            compositor.endPick(HANDLE);
            texture.dispose();
            const wrong: string[] = [];
            for (let y = 0; y < SIZE; y++) {
              const row = bakedRow(y, reproject);
              const rows = [row - ROW_EPSILON, row + ROW_EPSILON].map((r) =>
                Math.min(Math.max(Math.floor(r), 0), SIZE - 1),
              );
              for (let x = 0; x < SIZE; x++) {
                const actual = picked[y * SIZE + x];
                if (!rows.some((r) => at(x, r) === actual)) {
                  wrong.push(`(${x}, ${y}): ${actual} from row ${row}`);
                }
              }
            }
            expect(wrong.slice(0, 3)).toEqual([]);
          },
        ),
        { seed: 20261223, numRuns: 32 },
      );
    },
  );

  it("keeps filtering the layers in the display composite after a pick", () => {
    // Two rows of the bake alternate, so a filtered fetch between them gives
    // a value neither has.
    const ids = Array.from({ length: SIZE * SIZE }, (_, i) =>
      Math.floor(i / SIZE) % 2 ? 0xff0000 : 0x00ff00,
    );
    const { plan } = planOf(ids, [0.5, 0.5 + Math.PI / 8]);
    compositor.compositePick(HANDLE, plan);
    expect(new Set(readIds())).toEqual(new Set([0xff0000, 0x00ff00]));
    compositor.endPick(HANDLE);

    compositor.markDirty(HANDLE, "vector-revision");
    compositor.runCompositePassIfDirty(
      HANDLE,
      plan,
      { watermask: null, colorMapTexture: null },
      { hasHillshade: false, hasElevationHeatmap: false, hasWatermask: false },
      false,
    );
    expect(new Set(readIds()).size).toBeGreaterThan(2);
  });
});
