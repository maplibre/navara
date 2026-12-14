/**
 * Samples a time-series flood simulation (CZML) onto a regular grid. Each
 * time step outlines its wet area with polygons whose vertices carry the
 * water-surface height; a cell is wet where its center lies inside one.
 *
 * Outlines that follow a grid are the outlines of the simulation cells: that
 * grid is detected and reused, so the cells come back exactly. Other
 * outlines are sampled at a given resolution.
 */
import earcut from "earcut";

import { parseUtc } from "../utc";

import { fitGrid, forEachCellIn, gridOfResolution, type Grid } from "./grid";
import { unwrapCzmlProperties, type PropertyCollector } from "./properties";
import { unionBoundary } from "./shoreline";

// A vertex further than this, in cells, from a grid node is off the grid.
const NODE_TOLERANCE = 0.05;

// WGS84, as CZML's `cartesian` positions are on it.
const WGS84_A = 6378137;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

/** A CZML `PositionList` or `PositionListOfLists`, as far as it is read. */
type Positions<T> = {
  cartographicDegrees?: T;
  cartographicRadians?: T;
  cartesian?: T;
  references?: unknown;
};

/** A CZML packet, as far as it is read. */
export type CzmlPacket = {
  id?: string;
  availability?: string | string[];
  properties?: Record<string, unknown>;
  polygon?: {
    positions?: Positions<number[]>;
    holes?: Positions<number[][]>;
    perPositionHeight?: boolean | { boolean?: boolean };
  };
};

/**
 * Longitude and latitude in degrees and the height of an Earth-fixed
 * position on WGS84, by Bowring's formula, within a millimeter at the
 * heights a flood is at.
 */
export const geodeticOfCartesian = (x: number, y: number, z: number) => {
  const b = WGS84_A * (1 - WGS84_F);
  const ep2 = (WGS84_A * WGS84_A - b * b) / (b * b);
  const p = Math.hypot(x, y);
  const theta = Math.atan2(z * WGS84_A, p * b);
  const lat = Math.atan2(
    z + ep2 * b * Math.sin(theta) ** 3,
    p - WGS84_E2 * WGS84_A * Math.cos(theta) ** 3,
  );
  const sin = Math.sin(lat);
  const height =
    p * Math.cos(lat) + z * sin - WGS84_A * Math.sqrt(1 - WGS84_E2 * sin * sin);
  return [
    (Math.atan2(y, x) * 180) / Math.PI,
    (lat * 180) / Math.PI,
    height,
  ] as const;
};

/** A packet's polygon outlines with its step, as read from it. */
type Outline = {
  packet: CzmlPacket;
  /** Its rings, the outer one first, as `lng, lat, height` in degrees. */
  rings: number[][];
  /** Milliseconds since the Unix epoch its availability spans. */
  start: number;
  end: number;
};

/** The flat `lng, lat, height` list in degrees of one list of positions. */
const degreesOf = (positions: Positions<number[]>, where: string): number[] => {
  if (positions.references !== undefined) {
    throw new Error(
      `${where}: positions given by references are not read; give them as coordinates.`,
    );
  }
  const { cartographicDegrees, cartographicRadians, cartesian } = positions;
  if (Array.isArray(cartographicDegrees)) return cartographicDegrees;
  if (Array.isArray(cartographicRadians)) {
    return cartographicRadians.map((v, i) =>
      i % 3 === 2 ? v : (v * 180) / Math.PI,
    );
  }
  if (Array.isArray(cartesian)) {
    const out: number[] = [];
    for (let i = 0; i + 2 < cartesian.length; i += 3) {
      out.push(
        ...geodeticOfCartesian(
          cartesian[i],
          cartesian[i + 1],
          cartesian[i + 2],
        ),
      );
    }
    return out;
  }
  throw new Error(
    `${where}: the positions are none of cartographicDegrees, cartographicRadians and cartesian.`,
  );
};

/** The lists of `positions` of a `PositionListOfLists`, in degrees. */
const listsOf = (holes: Positions<number[][]>, where: string) => {
  if (holes.references !== undefined) {
    return [degreesOf({ references: holes.references }, where)];
  }
  const key = holes.cartographicDegrees
    ? "cartographicDegrees"
    : holes.cartographicRadians
      ? "cartographicRadians"
      : "cartesian";
  return (holes[key] ?? []).map((list) => degreesOf({ [key]: list }, where));
};

// An ISO 8601 duration: weeks, or years, months and days and a time of
// hours, minutes and seconds; the last given may have a fraction.
const DURATION =
  /^P(?:(\d+(?:[.,]\d+)?)W|(?:(\d+(?:[.,]\d+)?)Y)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)D)?(?:T(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?)?)$/;
// Seconds in a week, day, hour, minute and second, by the groups above.
const DURATION_SECONDS = [604800, NaN, NaN, 86400, 3600, 60, 1];

/**
 * Milliseconds in an ISO 8601 duration such as `PT10M`; `undefined` when it
 * is not one. Years and months, whose lengths the calendar decides, are
 * refused.
 */
const durationOf = (text: string, where: string) => {
  const match = DURATION.exec(text);
  if (!match || text.endsWith("T")) return undefined;
  const fields = match.slice(1);
  const given = fields.flatMap((field, i) => (field === undefined ? [] : [i]));
  // Only the last field given may have a fraction.
  if (
    !given.length ||
    given.slice(0, -1).some((i) => /[.,]/.test(fields[i] as string))
  ) {
    return undefined;
  }
  if (fields[1] !== undefined || fields[2] !== undefined) {
    throw new Error(
      `${where}: the duration ${text} counts years or months, whose length depends on the calendar; give the end, or the duration in weeks, days, hours, minutes and seconds.`,
    );
  }
  let seconds = 0;
  for (const i of given) {
    seconds +=
      Number((fields[i] as string).replace(",", ".")) * DURATION_SECONDS[i];
  }
  return seconds * 1000;
};

/**
 * The instants an availability spans, from the start of its first interval
 * to the end of its last. An interval is two instants, or an instant and a
 * duration on either side.
 */
const spanOf = (availability: string | string[], where: string) => {
  let start = Infinity;
  let end = -Infinity;
  for (const interval of [availability].flat()) {
    const [from, to, ...rest] = String(interval).split("/");
    let a = parseUtc(from);
    let b = to === undefined ? NaN : parseUtc(to);
    if (!rest.length && to !== undefined) {
      if (Number.isNaN(b) && Number.isFinite(a)) {
        b = a + (durationOf(to, where) ?? NaN);
      } else if (Number.isNaN(a) && Number.isFinite(b)) {
        a = b - (durationOf(from, where) ?? NaN);
      }
    }
    if (rest.length || !Number.isFinite(a) || !Number.isFinite(b)) {
      throw new Error(
        `${where}: availability ${JSON.stringify(interval)} is not an interval of two dates, or of a date and a duration.`,
      );
    }
    start = Math.min(start, a);
    end = Math.max(end, b);
  }
  if (start === Infinity) {
    throw new Error(`${where}: the availability has no interval.`);
  }
  return { start, end };
};

/** The outlines of the packets with a polygon and an availability. */
export const outlinesOf = (packets: CzmlPacket[]): Outline[] => {
  const outlines: Outline[] = [];
  packets.forEach((packet, index) => {
    const { polygon, availability } = packet;
    if (!polygon || availability === undefined) return;
    const where = `CZML packet ${packet.id ?? `#${index}`}`;
    const perPositionHeight =
      typeof polygon.perPositionHeight === "object"
        ? polygon.perPositionHeight.boolean
        : polygon.perPositionHeight;
    if (perPositionHeight === false) {
      throw new Error(
        `${where}: perPositionHeight is false, so the positions do not carry the water-surface height.`,
      );
    }
    if (!polygon.positions || Array.isArray(polygon.positions)) {
      throw new Error(`${where}: the polygon has no list of positions.`);
    }
    outlines.push({
      packet,
      rings: [
        degreesOf(polygon.positions, where),
        ...(polygon.holes ? listsOf(polygon.holes, where) : []),
      ],
      ...spanOf(availability, where),
    });
  });
  return outlines;
};

type Ring = { x: number; y: number; h: number }[];

/**
 * The grid the outlines follow, or `undefined` when an edge runs off the grid
 * lines or a vertex off the grid nodes. Axis-aligned edges span whole cells,
 * so the shortest one is a cell.
 */
export const detectGrid = (outlines: Outline[]): Grid | undefined => {
  const lngEdges: number[] = [];
  const latEdges: number[] = [];
  const lngs: number[] = [];
  const lats: number[] = [];
  for (const flat of outlines.flatMap(({ rings }) => rings)) {
    for (let i = 0; i + 5 < flat.length; i += 3) {
      const dx = Math.abs(flat[i + 3] - flat[i]);
      const dy = Math.abs(flat[i + 4] - flat[i + 1]);
      if (dx === 0 && dy === 0) continue;
      if (dx > 100 * dy) lngEdges.push(dx);
      else if (dy > 100 * dx) latEdges.push(dy);
      else return undefined;
      lngs.push(flat[i]);
      lats.push(flat[i + 1]);
    }
  }
  if (!lngEdges.length || !latEdges.length) return undefined;
  const cellOf = (edges: number[]) => {
    const shortest = edges.reduce((a, b) => Math.min(a, b));
    const ones = edges.filter((e) => e < 1.5 * shortest);
    return ones.reduce((a, b) => a + b, 0) / ones.length;
  };
  return fitGrid(
    cellOf(lngEdges),
    cellOf(latEdges),
    lngs,
    lats,
    0,
    NODE_TOLERANCE,
  );
};

// A grid of `meters`-sized cells at the outlines' mean latitude.
const gridOfOutlines = (outlines: Outline[], meters: number): Grid => {
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const flat of outlines.flatMap(({ rings }) => rings)) {
    for (let i = 1; i < flat.length; i += 3) {
      minLat = Math.min(minLat, flat[i]);
      maxLat = Math.max(maxLat, flat[i]);
    }
  }
  return gridOfResolution(meters, (minLat + maxLat) / 2);
};

// Ring vertices in grid-node units; with `snap`, rounded onto the nodes.
const toRing = (flat: number[], grid: Grid, snap: boolean): Ring => {
  const ring: Ring = [];
  for (let i = 0; i + 2 < flat.length; i += 3) {
    const x = (flat[i] - grid.lngOffset) / grid.lngStep;
    const y = (flat[i + 1] - grid.latOffset) / grid.latStep;
    ring.push({
      x: snap ? Math.round(x) : x,
      y: snap ? Math.round(y) : y,
      h: flat[i + 2],
    });
  }
  return ring;
};

// Cells whose center lies inside the polygon, by even-odd scanline over all
// rings (so holes are excluded naturally). Cells are keyed `x,y`.
const fillCells = (rings: Ring[], minY: number, maxY: number) => {
  const inside: string[] = [];
  for (let y = Math.ceil(minY - 0.5); y + 0.5 <= maxY; y++) {
    const cy = y + 0.5;
    const crossings: number[] = [];
    for (const ring of rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const a = ring[i];
        const b = ring[j];
        if (a.y > cy !== b.y > cy) {
          crossings.push(((b.x - a.x) * (cy - a.y)) / (b.y - a.y) + a.x);
        }
      }
    }
    crossings.sort((a, b) => a - b);
    for (let k = 0; k + 1 < crossings.length; k += 2) {
      for (
        let x = Math.ceil(crossings[k] - 0.5);
        x + 0.5 < crossings[k + 1];
        x++
      ) {
        inside.push(`${x},${y}`);
      }
    }
  }
  return inside;
};

type Vertex = { x: number; y: number; h: number };

/**
 * Sets the linearly interpolated height of every cell in `cells` whose center
 * lies in the triangle and has no height yet. Neighboring triangles agree on
 * their shared edge, so the first one to claim a cell is as good as any.
 */
const interpolateTriangle = (
  a: Vertex,
  b: Vertex,
  c: Vertex,
  cells: Map<string, number | undefined>,
) =>
  forEachCellIn(a, b, c, (x, y, wa, wb) => {
    const key = `${x},${y}`;
    if (!cells.has(key) || cells.get(key) !== undefined) return;
    cells.set(key, wa * a.h + wb * b.h + (1 - wa - wb) * c.h);
  });

/**
 * Step availability spans (sorted by start), in milliseconds since the Unix
 * epoch, and, per cell `x,y`, its water-surface
 * height (ellipsoidal, meters) per step — `undefined` while dry. `uncovered`
 * counts the cell-steps the triangulation missed and the neighbor fill took.
 * With a `collector`, `cellProperties` holds per property and cell its value
 * per step, taken from the packet's `properties` of the polygon covering it.
 *
 * Without `resolution`, the outlines must follow a grid, which becomes the
 * cells. With it, the cells are `resolution` meters wide, and `shorelines`
 * holds each step's shoreline in grid-node units for the exact distance to
 * it, since the cells no longer resolve it.
 */
export const readFloodCells = (
  packets: CzmlPacket[],
  resolution?: number,
  collector?: PropertyCollector,
) => {
  const outlines = outlinesOf(packets);
  let grid: Grid;
  if (resolution === undefined) {
    const detected = detectGrid(outlines);
    if (!detected) {
      throw new Error(
        "The outlines do not follow a grid; pass a resolution to sample them.",
      );
    }
    grid = detected;
  } else {
    grid = gridOfOutlines(outlines, resolution);
  }
  const snap = resolution === undefined;
  const stepOf = new Map<string, { start: number; end: number }>();
  for (const { start, end } of outlines) {
    stepOf.set(`${start}/${end}`, { start, end });
  }
  const steps = [...stepOf.values()].sort(
    (a, b) => a.start - b.start || a.end - b.end,
  );
  const stepIndex = new Map(steps.map((s, i) => [`${s.start}/${s.end}`, i]));

  const cells = new Map<string, (number | undefined)[]>();
  const cellProperties = new Map<string, Map<string, (number | undefined)[]>>();
  const stepRings = steps.map((): Ring[] => []);
  let uncovered = 0;

  for (const { packet, rings: flats, start, end } of outlines) {
    const step = stepIndex.get(`${start}/${end}`) as number;
    const values = collector?.collect(unwrapCzmlProperties(packet.properties));
    const rings = [
      toRing(flats[0], grid, snap),
      ...flats
        .slice(1)
        .filter((r) => r.length >= 9)
        .map((r) => toRing(r, grid, snap)),
    ];
    if (!snap) stepRings[step].push(...rings);

    // Heights are given only at ring vertices (grid nodes on the boundary).
    // Like a viewer drawing the polygon with per-position heights, triangulate
    // it and interpolate the vertex heights linearly at each cell center.
    let minY = Infinity;
    let maxY = -Infinity;
    for (const ring of rings) {
      for (const { y } of ring) {
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
    }
    const local = new Map<string, number | undefined>(
      fillCells(rings, minY, maxY).map((key) => [key, undefined]),
    );
    // The rings without their closing vertex, end to end, with where each
    // hole starts.
    const vertices: Vertex[] = [];
    const holeIndices: number[] = [];
    rings.forEach((ring, r) => {
      const first = ring[0];
      const last = ring[ring.length - 1];
      const open =
        ring.length > 1 && first.x === last.x && first.y === last.y
          ? ring.slice(0, -1)
          : ring;
      if (r > 0) holeIndices.push(vertices.length);
      vertices.push(...open);
    });
    const faces = earcut(
      vertices.flatMap(({ x, y }) => [x, y]),
      holeIndices,
    );
    for (let i = 0; i < faces.length; i += 3) {
      interpolateTriangle(
        vertices[faces[i]],
        vertices[faces[i + 1]],
        vertices[faces[i + 2]],
        local,
      );
    }

    // Cells no triangle covers (degenerate rings): fill them from known
    // neighbors, breadth-first.
    uncovered += [...local.values()].filter((h) => h === undefined).length;
    let frontier = [...local].filter(([, h]) => h !== undefined);
    while (frontier.length) {
      const next: [string, number][] = [];
      for (const [key] of frontier) {
        const [x, y] = key.split(",").map(Number);
        for (const n of [
          `${x - 1},${y}`,
          `${x + 1},${y}`,
          `${x},${y - 1}`,
          `${x},${y + 1}`,
        ]) {
          if (!local.has(n) || local.get(n) !== undefined) continue;
          const [nx, ny] = n.split(",").map(Number);
          const known = [
            local.get(`${nx - 1},${ny}`),
            local.get(`${nx + 1},${ny}`),
            local.get(`${nx},${ny - 1}`),
            local.get(`${nx},${ny + 1}`),
          ].filter((h) => h !== undefined);
          const h = known.reduce((a, b) => a + b, 0) / known.length;
          local.set(n, h);
          next.push([n, h]);
        }
      }
      frontier = next;
    }

    for (const [key, h] of local) {
      if (h === undefined) continue;
      let series = cells.get(key);
      if (!series) {
        series = new Array<number | undefined>(steps.length);
        cells.set(key, series);
      }
      series[step] = h;
      for (const [name, value] of Object.entries(values ?? {})) {
        if (Number.isNaN(value)) continue;
        let byCell = cellProperties.get(name);
        if (!byCell) cellProperties.set(name, (byCell = new Map()));
        let list = byCell.get(key);
        if (!list) byCell.set(key, (list = new Array(steps.length)));
        list[step] = value;
      }
    }
  }
  collector?.report();

  const shorelines = snap ? undefined : stepRings.map(unionBoundary);
  return { grid, steps, cells, cellProperties, uncovered, shorelines };
};
