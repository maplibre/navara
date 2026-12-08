/**
 * The converters' terrain types are copies of `@navaramap/three`'s, which
 * the `/convert` entry cannot import (ISSUES.md). These checks run when the
 * package type-checks (`pnpm type-check`, part of `pnpm build`).
 */
import type ThreeView from "@navaramap/three";
import type {
  LatLng,
  RasterDemSource,
  SampledTerrainPosition,
} from "@navaramap/three";
import { expectTypeOf, it } from "vitest";

import type {
  ElevationDecoder,
  RasterDemTerrain,
  TerrainPosition,
  TerrainSampler,
} from "./terrain";

it("keeps the terrain types assignable to and from @navaramap/three's", () => {
  // A raster-dem terrain with its decoder as an object is a source
  // `addSource` takes; `addSource` takes no decoder by name.
  expectTypeOf<
    Omit<RasterDemTerrain, "elevationDecoder"> & {
      elevationDecoder: ElevationDecoder;
    }
  >().toExtend<RasterDemSource>();
  expectTypeOf<RasterDemTerrain>().not.toExtend<RasterDemSource>();
  // Positions pass between the two unchanged.
  expectTypeOf<TerrainPosition>().toExtend<LatLng>();
  expectTypeOf<LatLng>().toExtend<TerrainPosition>();
  // A view's sampleTerrainMostDetailed samples for the converters.
  expectTypeOf<SampledTerrainPosition>().toExtend<{
    height: number | undefined;
  }>();
  const samplerOf =
    (view: ThreeView, source: string): TerrainSampler =>
    (positions) =>
      view.sampleTerrainMostDetailed(source, positions);
  expectTypeOf(samplerOf).returns.toEqualTypeOf<TerrainSampler>();
});
