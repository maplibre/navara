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

/**
 * One box to draw instanced, once per segment of the line: `position` and
 * `indices` are the box, and the other arrays hold one entry per segment.
 */
export type PolylineGeometryData = {
  /**
   * The box's eight corners. `x`: 0 at the segment's start and 1 at its end,
   * `y`: height above the segment in meters, `z`: 1 on the right side of the
   * line and -1 on the left.
   */
  position: Float32Array;
  startHigh: Float32Array;
  startLow: Float32Array;
  endHigh: Float32Array;
  endLow: Float32Array;
  /**
   * `xyz`: normal of the plane the segment starts at, `w`: the length so far
   * along the line at the segment's start in meters, its high part.
   */
  startNormalAndLengthHigh: Float32Array;
  /**
   * `xyz`: normal of the plane the segment ends at, `w`: the segment's length
   * in meters.
   */
  endNormalAndSegmentLength: Float32Array;
  /** `xyz`: normal to the line's right, `w`: the low part of the length so far. */
  rightNormalAndLineLength: Float32Array;
  /** The box's twelve triangles. */
  indices: Uint32Array;
  /** One entry of three RGBA texels per segment, for a dash pattern. */
  lineSegments: Float32Array;
  /**
   * The progress along the line (its length so far over `lineLength`) at the
   * segment's start and end, for a gradient.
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
 * `[bottom, top]` offsets in meters by which the shader raises the bottom and
 * the top cap of an unclamped polygon built by {@link buildPolygonGeometry}
 * along its extrusion direction. An unset `height` or `extrudedHeight` reads
 * as 0.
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
