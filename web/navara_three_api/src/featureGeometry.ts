import type { NormalizeWASMClass } from "@navaramap/core";
import {
  buildPolygonGeometry as buildPolygonGeometryWasm,
  buildPolylineGeometry as buildPolylineGeometryWasm,
  polygonCapOffsets as polygonCapOffsetsWasm,
  polygonGroundVolume as polygonGroundVolumeWasm,
  polylineGroundVolume as polylineGroundVolumeWasm,
  angleToDegree,
  angleToRadian,
  type PolygonMaterial,
  type PolylineMaterial,
} from "@navaramap/engine-api";

/**
 * Geometry builders for standalone polygon and polyline meshes, using the
 * vector layer's construction. Positions are RTE-encoded.
 */

/** A polygon layer material, as a plain object. */
export type PolygonGeometryMaterial = NormalizeWASMClass<PolygonMaterial>;

/** A polyline layer material, as a plain object. */
export type PolylineGeometryMaterial = NormalizeWASMClass<PolylineMaterial>;

/** A geographic bounding box, in degrees. */
export type GeographicExtent = {
  west: number;
  south: number;
  east: number;
  north: number;
};

export type PolygonGeometryData = {
  positionHigh: Float32Array;
  positionLow: Float32Array;
  /** Absent for a `clampToGround` polygon. */
  normal?: Float32Array;
  /** `xyz` = extrusion direction, `w` = 0 on the bottom cap, 1 on the top. */
  scaleNormalAndCap: Float32Array;
  indices: Uint32Array;
  extent: GeographicExtent;
};

export type PolylineGeometryData = {
  position: Float32Array;
  positionHigh: Float32Array;
  positionLow: Float32Array;
  startHigh: Float32Array;
  startLow: Float32Array;
  endHigh: Float32Array;
  endLow: Float32Array;
  startNormalAndLengthHigh: Float32Array;
  endNormalAndSegmentLength: Float32Array;
  rightNormalAndLineLength: Float32Array;
  indices: Uint32Array;
  /** One entry of three RGBA texels per segment, for a dash pattern. */
  lineSegments: Float32Array;
  /**
   * Per vertex, the progress along the line (its length so far over
   * `lineLength`) at the vertex's segment's start and end, for a gradient.
   */
  lineProgress: Float32Array;
  /**
   * The line's length in meters, measured like the lengths so far in the
   * attributes: where its last segment ends.
   */
  lineLength: number;
  extent: GeographicExtent;
};

/** Flat `[lng, lat, height, ...]`, or ECEF `[x, y, z, ...]` when geocentric. */
export type GeometryRing = Float64Array;

function toDegrees(extent: {
  west: number;
  south: number;
  east: number;
  north: number;
}): GeographicExtent {
  return {
    west: angleToDegree(extent.west),
    south: angleToDegree(extent.south),
    east: angleToDegree(extent.east),
    north: angleToDegree(extent.north),
  };
}

/** Concatenates rings; the builder splits them by `ringLengths`. */
function concatRings(rings: readonly GeometryRing[]): Float64Array {
  let total = 0;
  for (const ring of rings) total += ring.length;

  const coordinates = new Float64Array(total);
  let offset = 0;
  for (const ring of rings) {
    coordinates.set(ring, offset);
    offset += ring.length;
  }
  return coordinates;
}

function ringLengths(rings: readonly GeometryRing[]): Uint32Array {
  const lengths = new Uint32Array(rings.length);
  for (let i = 0; i < rings.length; i++) {
    lengths[i] = rings[i].length / 3;
  }
  return lengths;
}

/**
 * Builds the geometry of one standalone polygon.
 *
 * @param rings - Outer ring first, then holes.
 * @param geocentric - Read the positions as ECEF metres.
 * @param material - A `polygon` layer material. Outline options are ignored.
 * @throws When `material` does not deserialize.
 * @returns `undefined` when the outer ring has fewer than three vertices or is
 *   collinear.
 */
export function buildPolygonGeometry(
  rings: readonly GeometryRing[],
  geocentric: boolean,
  material: PolygonGeometryMaterial,
): PolygonGeometryData | undefined {
  const built = buildPolygonGeometryWasm(
    concatRings(rings),
    ringLengths(rings),
    geocentric,
    material,
  );
  if (!built) return undefined;

  try {
    const positionHigh = built.position_3d_high();
    const positionLow = built.position_3d_low();
    const extent = built.extent;
    if (!positionHigh || !positionLow || !extent) {
      throw new Error("buildPolygonGeometry: incomplete RTE geometry");
    }

    const scaleNormalAndCap = built.scale_normal_and_cap();
    if (!scaleNormalAndCap) {
      throw new Error("buildPolygonGeometry: missing extrusion attribute");
    }

    return {
      positionHigh,
      positionLow,
      normal: built.normal(),
      scaleNormalAndCap,
      indices: built.indices(),
      extent: toDegrees(extent),
    };
  } finally {
    built.free();
  }
}

/**
 * Builds the geometry of one standalone polyline.
 *
 * @param positions - Flat `[lng, lat, height, ...]`, or ECEF when `geocentric`.
 * @param geocentric - Read the positions as ECEF metres.
 * @param ring - Join a repeated first vertex as a seam instead of two caps.
 * @param material - A `polyline` layer material.
 * @throws When `material` does not deserialize.
 * @returns `undefined` when fewer than two distinct positions remain.
 */
export function buildPolylineGeometry(
  positions: Float64Array,
  geocentric: boolean,
  ring: boolean,
  material: PolylineGeometryMaterial,
): PolylineGeometryData | undefined {
  const built = buildPolylineGeometryWasm(
    positions,
    geocentric,
    ring,
    material,
  );
  if (!built) return undefined;

  try {
    const positionHigh = built.position_high();
    const positionLow = built.position_low();
    const startHigh = built.start_high();
    const startLow = built.start_low();
    const endHigh = built.end_high();
    const endLow = built.end_low();
    const startNormalAndLengthHigh = built.start_normal_and_length_high();
    const endNormal = built.end_normal_and_segment_length();
    const lineSegments = built.line_segments();
    const lineProgress = built.line_progress();
    const lineLength = built.lineLength;
    const extent = built.extent;
    if (
      !positionHigh ||
      !positionLow ||
      !startHigh ||
      !startLow ||
      !endHigh ||
      !endLow ||
      !startNormalAndLengthHigh ||
      !endNormal ||
      !lineSegments ||
      !lineProgress ||
      lineLength === undefined ||
      !extent
    ) {
      throw new Error("buildPolylineGeometry: incomplete RTE geometry");
    }

    return {
      position: built.position(),
      positionHigh,
      positionLow,
      startHigh,
      startLow,
      endHigh,
      endLow,
      startNormalAndLengthHigh,
      endNormalAndSegmentLength: endNormal,
      rightNormalAndLineLength: built.right_normal_and_line_length(),
      indices: built.indices(),
      lineSegments,
      lineProgress,
      lineLength,
      extent: toDegrees(extent),
    };
  } finally {
    built.free();
  }
}

/** A height range in metres, relative to the ellipsoid. */
export type HeightRange = { min: number; max: number };

function groundVolume(
  build: typeof polygonGroundVolumeWasm,
  range: HeightRange,
  extent: GeographicExtent,
): [number, number] {
  const heights = build(
    range.min,
    range.max,
    angleToRadian(extent.west),
    angleToRadian(extent.south),
    angleToRadian(extent.east),
    angleToRadian(extent.north),
  );
  return [heights[0], heights[1]];
}

/**
 * `[bottom, top]` offsets by which the shader raises the caps of an unclamped
 * polygon built by {@link buildPolygonGeometry}, by the vector layer's rule.
 * An unset `height` or `extrudedHeight` reads as 0.
 * @internal For `PolygonMeshDesc`.
 */
export function polygonCapOffsets(
  material: Pick<
    PolygonGeometryMaterial,
    "height" | "extrudedHeight" | "perPositionHeight" | "extrusionBase"
  >,
): [number, number] {
  const offsets = polygonCapOffsetsWasm(
    material.height ?? 0,
    material.extrudedHeight ?? 0,
    material.perPositionHeight ?? false,
    material.extrusionBase,
  );
  return [offsets[0], offsets[1]];
}

/**
 * `[min, max]` height a clamp-to-ground polygon volume over `extent` must
 * span to enclose the ground heights `range`, given the flat cap triangles
 * {@link buildPolygonGeometry} produces.
 */
export function polygonGroundVolume(
  range: HeightRange,
  extent: GeographicExtent,
): [number, number] {
  return groundVolume(polygonGroundVolumeWasm, range, extent);
}

/**
 * `[min, max]` height a clamp-to-ground polyline volume over `extent` must
 * span to enclose the ground heights `range`, given the straight segments
 * {@link buildPolylineGeometry} produces.
 */
export function polylineGroundVolume(
  range: HeightRange,
  extent: GeographicExtent,
): [number, number] {
  return groundVolume(polylineGroundVolumeWasm, range, extent);
}
