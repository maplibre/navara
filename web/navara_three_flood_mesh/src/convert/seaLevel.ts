/**
 * The depth of a tsunami's water above the sea surface at sea and above the
 * ground on land, which the converters store for a given sea level: the
 * depth `loadTimeSeriesFlood` derives from the ground counts from the sea
 * floor at sea.
 */
import { DEPTH_PROPERTY } from "./table";
import type { TerrainPosition } from "./terrain";
import {
  resolveWaterMask,
  sampleWaterMask,
  type ResolvedWaterMask,
  type WaterMask,
} from "./waterMask";

const DEPTH_PRECISION = 0.01;

export type SeaLevelOptions = {
  /**
   * Height in `datum` of the still sea surface the simulation starts at, in
   * the heights the levels are given in (after `datumOffset`). With it, the
   * depth is stored as the `depth` property: above the sea surface on the
   * sea, above the ground elsewhere, and 0 where the water is below either.
   * A cell is the sea where its ground is below the sea level and, with
   * `waterMask`, the mask says water. It needs the ground height.
   */
  seaLevel?: number;
  /**
   * Terrain whose water mask tells the sea from land below the sea level,
   * such as behind seawalls. Without it, every cell whose ground is below
   * `seaLevel` is the sea, so such land gets too small a depth.
   */
  waterMask?: WaterMask;
};

/** The sea level and its water mask, checked before the input is read. */
export type PreparedSeaLevel = {
  seaLevel?: number;
  waterMask?: ResolvedWaterMask;
};

/**
 * Checks what of `options` does not depend on the input, and resolves the
 * water mask, reading its `layer.json` when it needs one.
 */
export const prepareSeaLevel = async ({
  seaLevel,
  waterMask,
}: SeaLevelOptions): Promise<PreparedSeaLevel> => {
  if (waterMask !== undefined && seaLevel === undefined) {
    throw new Error("waterMask needs the seaLevel it tells the sea below.");
  }
  if (seaLevel !== undefined && !Number.isFinite(seaLevel)) {
    throw new Error(`seaLevel ${String(seaLevel)} is not a height in meters.`);
  }
  return {
    seaLevel,
    waterMask: waterMask && (await resolveWaterMask(waterMask)),
  };
};

/**
 * Throws for a sea level the depth cannot be stored by: without the ground,
 * or with a property already named `depth` among `propertyNames`.
 */
export const checkSeaLevel = (
  { seaLevel }: SeaLevelOptions,
  hasGround: boolean,
  propertyNames: readonly string[],
) => {
  if (seaLevel === undefined) return;
  if (!hasGround) {
    throw new Error(
      "seaLevel needs the ground height, which the depth on land counts from.",
    );
  }
  if (propertyNames.includes(DEPTH_PROPERTY)) {
    throw new Error(
      `seaLevel stores the depth, but the properties already hold a ${DEPTH_PROPERTY}; rename it or leave out seaLevel.`,
    );
  }
};

/**
 * Whether each of `cells` is the sea, by its ground above the WGS84
 * ellipsoid, the datum's offset there and the water mask at `centers`, one
 * per cell; indexed as `ground` and `offsets` are, of `count` cells. Warns
 * once of the cells without the ground, whose depth is unknown.
 */
export const seaCellsOf = async (
  { seaLevel, waterMask }: { seaLevel: number; waterMask?: ResolvedWaterMask },
  count: number,
  cells: number[],
  centers: TerrainPosition[],
  ground: (i: number) => number,
  offsets: ArrayLike<number>,
): Promise<Uint8Array> => {
  const sea = new Uint8Array(count);
  const below: number[] = [];
  const belowCenters: TerrainPosition[] = [];
  let unknown = 0;
  cells.forEach((i, k) => {
    if (Number.isNaN(ground(i))) unknown++;
    else if (ground(i) < seaLevel + offsets[i]) {
      below.push(i);
      belowCenters.push(centers[k]);
    }
  });
  const water = waterMask && (await sampleWaterMask(waterMask, belowCenters));
  let byGround = 0;
  below.forEach((i, k) => {
    const isWater = water?.[k];
    if (isWater === undefined) byGround++;
    if (isWater !== false) sea[i] = 1;
  });
  if (unknown) {
    console.warn(
      unknown === 1
        ? "1 wet cell has no ground height; its depth is unknown."
        : `${unknown} wet cells have no ground height; their depth is unknown.`,
    );
  }
  if (byGround) {
    const one = byGround === 1;
    const cellsBelow = `${byGround} cell${one ? "" : "s"} below the sea level`;
    const are = one ? "is" : "are";
    console.warn(
      (waterMask
        ? `${cellsBelow} where the terrain has no water mask ${are} taken as the sea`
        : `Without waterMask, ${cellsBelow} ${are} taken as the sea`) +
        "; land among them, such as behind seawalls, gets too small a depth.",
    );
  }
  return sea;
};

/**
 * The depth of water at `level` above the sea surface `seaSurface` on the
 * sea, else above `ground`; 0 below either.
 */
export const depthOf = (
  level: number,
  ground: number,
  isSea: boolean,
  seaSurface: number,
) => Math.max(level - (isSea ? seaSurface : ground), 0);

/**
 * The precisions, units and labels of `storage` to write, with the depth's
 * when it is stored.
 */
export const withDepth = (
  {
    precision,
    units,
    labels,
  }: {
    precision?: Record<string, number>;
    units?: Record<string, string>;
    labels?: Record<string, string>;
  },
  stored: boolean,
) =>
  stored
    ? {
        precision: { [DEPTH_PROPERTY]: DEPTH_PRECISION, ...precision },
        units: { [DEPTH_PROPERTY]: "m", ...units },
        labels: { [DEPTH_PROPERTY]: "Depth", ...labels },
      }
    : { precision, units, labels };
