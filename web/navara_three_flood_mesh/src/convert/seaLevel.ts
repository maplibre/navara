/**
 * The depth of a tsunami's water above the ground on land, and none or the
 * depth above the sea surface at sea, which the converters store for a given
 * sea level: the depth `loadTimeSeriesFlood` derives from the ground counts
 * from the sea floor at sea.
 */
import { DEPTH_PROPERTY } from "./table";

const DEPTH_PRECISION = 0.01;
const SEA_DEPTHS = ["none", "surface"] as const;

/**
 * The depth stored on the sea: none (missing), or above the sea surface
 * (`"surface"`).
 */
export type SeaDepth = (typeof SEA_DEPTHS)[number];

export type SeaLevelOptions = {
  /**
   * Height in `datum` of the still sea surface the simulation starts at, in
   * the heights the levels are given in (after `datumOffset`). With it, the
   * depth is stored as the `depth` property: above the ground on land (0
   * where the water is below it), and on the sea as `seaDepth` says. A
   * cell is the sea where its ground is below the sea level, so land below
   * it, such as behind seawalls, gets no depth (too small a one with
   * `seaDepth` `"surface"`). It needs the ground height; a wet cell
   * without one gets no depth.
   */
  seaLevel?: number;
  /**
   * The depth stored on the sea: `"none"` (the default) leaves it missing,
   * so the depth shows the inundation on land only; `"surface"` stores it
   * above the sea surface, 0 below it. It needs `seaLevel`.
   */
  seaDepth?: SeaDepth;
};

/** The sea level, checked, with its default `seaDepth`. */
export type PreparedSeaLevel = {
  seaLevel?: number;
  seaDepth: SeaDepth;
};

/**
 * Checks what of `options` does not depend on the input, so the converters
 * throw before they read it.
 */
export const prepareSeaLevel = ({
  seaLevel,
  seaDepth,
}: SeaLevelOptions): PreparedSeaLevel => {
  if (seaDepth !== undefined && !SEA_DEPTHS.includes(seaDepth)) {
    throw new Error(
      `seaDepth ${JSON.stringify(seaDepth)} is not "none" or "surface".`,
    );
  }
  if (seaDepth !== undefined && seaLevel === undefined) {
    throw new Error("seaDepth needs the seaLevel that tells the sea.");
  }
  if (seaLevel !== undefined && !Number.isFinite(seaLevel)) {
    throw new Error(`seaLevel ${String(seaLevel)} is not a height in meters.`);
  }
  return { seaLevel, seaDepth: seaDepth ?? "none" };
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
 * ellipsoid and the datum's offset there; indexed as `ground` and `offsets`
 * are, of `count` cells. Warns once of the cells without the ground, whose
 * depth is unknown, and once of those taken as the sea.
 */
export const seaCellsOf = (
  { seaLevel, seaDepth }: { seaLevel: number; seaDepth: SeaDepth },
  count: number,
  cells: number[],
  ground: (i: number) => number,
  offsets: ArrayLike<number>,
): Uint8Array => {
  const sea = new Uint8Array(count);
  let unknown = 0;
  let below = 0;
  for (const i of cells) {
    if (Number.isNaN(ground(i))) unknown++;
    else if (ground(i) < seaLevel + offsets[i]) {
      sea[i] = 1;
      below++;
    }
  }
  if (unknown) {
    console.warn(
      unknown === 1
        ? "1 wet cell has no ground height; its depth is unknown."
        : `${unknown} wet cells have no ground height; their depth is unknown.`,
    );
  }
  if (below) {
    const one = below === 1;
    console.warn(
      `${below} cell${one ? "" : "s"} below the sea level ${one ? "is" : "are"} taken as the sea` +
        `; land among them, such as behind seawalls, gets ${seaDepth === "none" ? "no depth" : "too small a depth"}.`,
    );
  }
  return sea;
};

/**
 * The depth of water at `level` above `ground` on land; on the sea, none
 * (NaN) or, with `seaDepth` `"surface"`, above the sea surface `seaSurface`;
 * 0 below either.
 */
export const depthOf = (
  level: number,
  ground: number,
  isSea: boolean,
  seaSurface: number,
  seaDepth: SeaDepth,
) =>
  !isSea
    ? Math.max(level - ground, 0)
    : seaDepth === "surface"
      ? Math.max(level - seaSurface, 0)
      : NaN;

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
