/**
 * Builds the traffic played by the `examples/mesh/motion` example: cars
 * driving on the OpenStreetMap roads around Tokyo Station and Marunouchi,
 * buses on its main roads, and people walking on its sidewalks and footways,
 * for 3 minutes. The paths are random walks over the
 * street graph, made to look busy rather than to model real traffic.
 *
 * Usage:
 *   pnpm tsx scripts/build-city-traffic.ts <output.json> [overpass.json]
 *
 * Without `overpass.json` the streets, and the outlines of the parks of
 * `PARK_WEIGHTS`, are downloaded from the Overpass API; with it, they are
 * read from a response of the same query.
 * Heights are GSI DEM5A elevations, always downloaded, plus a geoid height
 * that is constant over the area. The output is the same for the same
 * streets and DEM tiles. The output is
 * `{ epochMs, origin: [lng, lat], objects: [{ kind, t, p }] }`, where
 * `origin` is in 1e-6°, `kind` is `"car"`, `"bus"` or `"person"`, `t` holds the
 * sample times in 0.1 s since `epochMs` and `p` the positions as
 * `lng, lat` in 1e-6° and the height in 0.1 m above the ellipsoid, each as
 * the difference from the previous sample (the first from `origin`, time 0
 * and height 0).
 */
import { readFileSync, writeFileSync } from "node:fs";

import sharp from "sharp";

const OVERPASS = "https://overpass-api.de/api/interpreter";
// south, west, north, east
const BBOX = [35.674, 139.757, 35.688, 139.775] as const;
const DEM = "https://cyberjapandata.gsi.go.jp/xyz/dem5a_png";
const DEM_ZOOM = 15;
// Geoid height around Tokyo Station (GSIGEO2011), in meters.
const GEOID = 36.7;

// 17:30 JST, July 16, 2026.
const EPOCH_MS = Date.UTC(2026, 6, 16, 8, 30);
const DURATION_S = 180;
// One vehicle in twenty is a bus.
const CARS = 2280;
const BUSES = 120;
const PEOPLE = 8000;
const SEED = 20261207;

const CAR_ROADS = new Set([
  "trunk",
  "trunk_link",
  "primary",
  "primary_link",
  "secondary",
  "secondary_link",
  "tertiary",
  "tertiary_link",
  "unclassified",
  "residential",
]);
// Buses drive only here, in the leftmost lane.
const BUS_ROADS = new Set([
  "trunk",
  "trunk_link",
  "primary",
  "primary_link",
  "secondary",
  "secondary_link",
]);
// People walk only here: OSM maps the sidewalks around Tokyo Station as
// footways of their own (`footway=sidewalk`, `footway=crossing`).
const WALKWAYS = new Set(["footway", "pedestrian", "path", "living_street"]);
// Lanes of a car road without a `lanes` tag, both directions together.
const DEFAULT_LANES: Record<string, number> = {
  trunk: 6,
  primary: 4,
  secondary: 4,
  tertiary: 2,
};
const LANE_WIDTH = 3.5;
const WALKWAY_JITTER = 1;
// How many people walk a meter of path in the parks by the Imperial Palace,
// relative to the streets: none in the East Gardens, behind the palace's
// gates, and a third in the open squares of the Outer Garden.
const PARK_WEIGHTS: Record<string, number> = {
  皇居東御苑: 0,
  皇居外苑: 1 / 3,
};
const CAR_SPEED = [8, 13] as const;
const BUS_SPEED = [6, 10] as const;
const WALK_SPEED = [1.0, 1.6] as const;

const [output, input] = process.argv.slice(2);
if (!output) {
  console.error("Usage: build-city-traffic.ts <output.json> [overpass.json]");
  process.exit(1);
}

/** mulberry32: the same seed gives the same traffic. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = random(SEED);
const between = ([lo, hi]: readonly [number, number]) =>
  lo + (hi - lo) * rand();

type OsmNode = { type: "node"; id: number; lat: number; lon: number };
type OsmWay = {
  type: "way";
  id: number;
  nodes: number[];
  tags?: Record<string, string>;
};
type OsmRelation = {
  type: "relation";
  id: number;
  members: { type: string; ref: number; role: string }[];
  tags?: Record<string, string>;
};

const readStreets = async (): Promise<(OsmNode | OsmWay | OsmRelation)[]> => {
  if (input) return JSON.parse(readFileSync(input, "utf8")).elements;
  const parks = Object.keys(PARK_WEIGHTS).join("|");
  const query = `[out:json][timeout:90];(way["highway"](${BBOX.join(",")});relation["leisure"="park"]["name"~"^(${parks})$"](${BBOX.join(",")}););(._;>;);out body;`;
  const response = await fetch(OVERPASS, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      // Overpass refuses requests without a client name.
      "User-Agent": "navara-example-build",
    },
    body: `data=${encodeURIComponent(query)}`,
  });
  if (!response.ok) throw new Error(`${response.status} ${OVERPASS}`);
  return (await response.json()).elements;
};

// Local meters east and north of the center of the area.
const ORIGIN = [(BBOX[1] + BBOX[3]) / 2, (BBOX[0] + BBOX[2]) / 2] as const;
const M_PER_DEG_LAT = 111_320;
const M_PER_DEG_LNG = M_PER_DEG_LAT * Math.cos((ORIGIN[1] * Math.PI) / 180);
const toLocal = (lng: number, lat: number): [number, number] => [
  (lng - ORIGIN[0]) * M_PER_DEG_LNG,
  (lat - ORIGIN[1]) * M_PER_DEG_LAT,
];
const toLngLat = (x: number, y: number): [number, number] => [
  ORIGIN[0] + x / M_PER_DEG_LNG,
  ORIGIN[1] + y / M_PER_DEG_LAT,
];

/** A street segment one may go along, from node `from` to node `to`. */
type Edge = {
  from: number;
  to: number;
  length: number;
  /** Lanes the way has for this direction, cars keeping left. */
  lanes: number;
  /** Whether lanes of the other direction are right of these. */
  twoWay: boolean;
  /** Half the carriageway's width for a road; 0 for a walkway. */
  halfWidth: number;
  /** How likely a walk is to start on or turn onto it, per meter. */
  weight: number;
};

type Graph = { out: Map<number, Edge[]>; edges: Edge[]; total: number };

function graph(): Graph {
  return { out: new Map(), edges: [], total: 0 };
}

function addEdge(g: Graph, e: Edge) {
  if (e.length < 0.01) return;
  const list = g.out.get(e.from) ?? [];
  list.push(e);
  g.out.set(e.from, list);
  g.edges.push(e);
  g.total += e.length * e.weight;
}

const elements = await readStreets();
const nodes = new Map<number, [number, number]>();
for (const e of elements) {
  if (e.type === "node") nodes.set(e.id, toLocal(e.lon, e.lat));
}

const ways = new Map<number, OsmWay>();
for (const e of elements) if (e.type === "way") ways.set(e.id, e);

/** Closed rings of the outer ways of `r`, joined end to end. */
function outerRings(r: OsmRelation): [number, number][][] {
  const open = r.members
    .filter((m) => m.type === "way" && m.role === "outer")
    .map((m) => ways.get(m.ref)?.nodes ?? [])
    .filter((n) => n.length > 1);
  const rings: number[][] = [];
  while (open.length > 0) {
    let ring = open.shift() ?? [];
    for (let joined = true; joined && ring[0] !== ring[ring.length - 1];) {
      joined = false;
      for (let i = 0; i < open.length; i++) {
        const w = open[i];
        const end = ring[ring.length - 1];
        if (w[0] === end) ring = [...ring, ...w.slice(1)];
        else if (w[w.length - 1] === end)
          ring = [...ring, ...w.slice(0, -1).reverse()];
        else continue;
        open.splice(i, 1);
        joined = true;
        break;
      }
    }
    if (ring[0] === ring[ring.length - 1]) rings.push(ring);
  }
  return rings.map((ring) => ring.map(node));
}

function inRing([x, y]: [number, number], ring: [number, number][]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

const parks: { rings: [number, number][][]; weight: number }[] = [];
for (const e of elements) {
  const name = e.type === "relation" ? e.tags?.name : undefined;
  if (e.type !== "relation" || name === undefined) continue;
  const weight = PARK_WEIGHTS[name];
  if (weight !== undefined) parks.push({ rings: outerRings(e), weight });
}
if (parks.length !== Object.keys(PARK_WEIGHTS).length) {
  throw new Error(
    `found ${parks.length} of the parks ${Object.keys(PARK_WEIGHTS)}`,
  );
}

/** The weight of a walkway whose middle is at `p`. */
const walkWeight = (p: [number, number]) =>
  parks.find((park) => park.rings.some((r) => inRing(p, r)))?.weight ?? 1;

const cars = graph();
const buses = graph();
const walks = graph();
for (const e of elements) {
  if (e.type !== "way") continue;
  const tags = e.tags ?? {};
  const highway = tags.highway ?? "";
  // Under or over the ground: no height for them here.
  if (tags.bridge || tags.tunnel || tags.indoor === "yes") continue;
  if ((tags.layer ?? "0") !== "0" || tags.area === "yes") continue;
  const car = CAR_ROADS.has(highway);
  const walk = WALKWAYS.has(highway);
  if (!car && !walk) continue;
  const lanes = Math.max(
    1,
    Number.parseInt(tags.lanes ?? "", 10) || (DEFAULT_LANES[highway] ?? 2),
  );
  const halfWidth = car ? (lanes * LANE_WIDTH) / 2 : 0;
  const oneway =
    tags.oneway === "-1"
      ? -1
      : tags.oneway === "yes" ||
          tags.oneway === "1" ||
          tags.junction === "roundabout"
        ? 1
        : 0;
  for (let i = 0; i + 1 < e.nodes.length; i++) {
    const a = e.nodes[i];
    const b = e.nodes[i + 1];
    const pa = nodes.get(a);
    const pb = nodes.get(b);
    if (!pa || !pb) continue;
    const length = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
    if (car) {
      const twoWay = oneway === 0;
      const own = twoWay ? Math.max(1, Math.floor(lanes / 2)) : lanes;
      const edge = { length, lanes: own, twoWay, halfWidth, weight: 1 };
      const graphs = BUS_ROADS.has(highway) ? [cars, buses] : [cars];
      for (const g of graphs) {
        if (oneway >= 0) addEdge(g, { from: a, to: b, ...edge });
        if (oneway <= 0) addEdge(g, { from: b, to: a, ...edge });
      }
    }
    if (!walk) continue;
    const weight = walkWeight([(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2]);
    if (weight === 0) continue;
    for (const [from, to] of [
      [a, b],
      [b, a],
    ]) {
      addEdge(walks, {
        from,
        to,
        length,
        lanes: 0,
        twoWay: true,
        halfWidth: 0,
        weight,
      });
    }
  }
}

/** An edge picked with probability proportional to its length × weight. */
function pickEdge(g: Graph): Edge {
  let r = rand() * g.total;
  for (const e of g.edges) {
    r -= e.length * e.weight;
    if (r <= 0) return e;
  }
  return g.edges[g.edges.length - 1];
}

/**
 * The next edge after `e`, by weight: any but the way back, unless it is
 * the only one.
 */
function nextEdge(g: Graph, e: Edge): Edge | undefined {
  const out = g.out.get(e.to) ?? [];
  const onward = out.filter((n) => n.to !== e.from);
  const choices = onward.length > 0 ? onward : out;
  let r = rand() * choices.reduce((sum, n) => sum + n.weight, 0);
  for (const n of choices) {
    r -= n.weight;
    if (r <= 0) return n;
  }
  return choices[choices.length - 1];
}

/** Every edge's nodes were read with it. */
function node(id: number): [number, number] {
  const p = nodes.get(id);
  if (!p) throw new Error(`node ${id} missing`);
  return p;
}

function leftNormal(e: Edge): [number, number] {
  const a = node(e.from);
  const b = node(e.to);
  return [-(b[1] - a[1]) / e.length, (b[0] - a[0]) / e.length];
}

/** A point `lateral` meters left of `e` at `u` along it. */
function along(e: Edge, u: number, lateral: number): [number, number] {
  const a = node(e.from);
  const b = node(e.to);
  const n = leftNormal(e);
  return [
    a[0] + (b[0] - a[0]) * u + n[0] * lateral,
    a[1] + (b[1] - a[1]) * u + n[1] * lateral,
  ];
}

type Path = { t: number[]; xy: [number, number][] };

/**
 * A random walk over `g` for the whole duration, starting somewhere along a
 * random edge; one sample where it starts and one at each node it reaches.
 */
function walk(g: Graph, speed: number, lateralOf: (e: Edge) => number): Path {
  let e = pickEdge(g);
  const u0 = rand();
  const path: Path = { t: [0], xy: [along(e, u0, lateralOf(e))] };
  let t = ((1 - u0) * e.length) / speed;
  for (;;) {
    const next = nextEdge(g, e);
    const here = along(e, 1, lateralOf(e));
    if (!next) {
      path.t.push(Math.min(t, DURATION_S));
      path.xy.push(here);
      break;
    }
    // Where the sides of the two edges meet, roughly: the mean of the two.
    const there = along(next, 0, lateralOf(next));
    path.t.push(t);
    path.xy.push([(here[0] + there[0]) / 2, (here[1] + there[1]) / 2]);
    if (t >= DURATION_S) break;
    e = next;
    t += e.length / speed;
  }
  return path;
}

// Heights from the GSI DEM5A tiles around the area.
const tileOf = (lng: number, lat: number) => {
  const n = 2 ** DEM_ZOOM;
  const x = ((lng + 180) / 360) * n;
  const s = Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  const y = ((1 - s / Math.PI) / 2) * n;
  return [x, y];
};
const tiles = new Map<string, Float64Array | undefined>();
async function loadTile(x: number, y: number) {
  const key = `${x}/${y}`;
  if (tiles.has(key)) return;
  const response = await fetch(`${DEM}/${DEM_ZOOM}/${x}/${y}.png`);
  // GSI has no tile over the sea; any other failure would change the output.
  if (response.status === 404) {
    tiles.set(key, undefined);
    return;
  }
  if (!response.ok) throw new Error(`${response.status} ${response.url}`);
  const { data, info } = await sharp(Buffer.from(await response.arrayBuffer()))
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const heights = new Float64Array(info.width * info.height);
  for (let i = 0; i < heights.length; i++) {
    const v = (data[i * 3] << 16) | (data[i * 3 + 1] << 8) | data[i * 3 + 2];
    heights[i] =
      v === 0x800000 ? NaN : (v < 0x800000 ? v : v - 0x1000000) * 0.01;
  }
  tiles.set(key, heights);
}
{
  const [x0, y0] = tileOf(BBOX[1], BBOX[2]).map(Math.floor);
  const [x1, y1] = tileOf(BBOX[3], BBOX[0]).map(Math.floor);
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) await loadTile(x, y);
  }
}
let fallbackHeight = 3.5;
function elevation(lng: number, lat: number): number {
  const [fx, fy] = tileOf(lng, lat);
  const px = (fx % 1) * 256;
  const py = (fy % 1) * 256;
  const heights = tiles.get(`${Math.floor(fx)}/${Math.floor(fy)}`);
  if (!heights) return fallbackHeight;
  const at = (x: number, y: number) =>
    heights[
      Math.min(255, Math.max(0, y)) * 256 + Math.min(255, Math.max(0, x))
    ];
  const x = Math.floor(px - 0.5);
  const y = Math.floor(py - 0.5);
  const u = px - 0.5 - x;
  const v = py - 0.5 - y;
  const h =
    (at(x, y) * (1 - u) + at(x + 1, y) * u) * (1 - v) +
    (at(x, y + 1) * (1 - u) + at(x + 1, y + 1) * u) * v;
  if (Number.isFinite(h)) fallbackHeight = h;
  return Number.isFinite(h) ? h : fallbackHeight;
}

const ORIGIN_MICRO = [
  Math.round(ORIGIN[0] * 1e6),
  Math.round(ORIGIN[1] * 1e6),
] as const;

function encode(kind: string, path: Path) {
  const t: number[] = [];
  const p: number[] = [];
  let prev = [0, ORIGIN_MICRO[0], ORIGIN_MICRO[1], 0];
  path.t.forEach((time, i) => {
    const [lng, lat] = toLngLat(...path.xy[i]);
    const q = [
      Math.round(time * 10),
      Math.round(lng * 1e6),
      Math.round(lat * 1e6),
      Math.round((elevation(lng, lat) + GEOID) * 10),
    ];
    t.push(q[0] - prev[0]);
    p.push(q[1] - prev[1], q[2] - prev[2], q[3] - prev[3]);
    prev = q;
  });
  return { kind, t, p };
}

const objects = [];
for (let i = 0; i < CARS; i++) {
  // The lane counted from the center of a two-way road, or from the left
  // edge of a one-way one; kept on roads with fewer lanes.
  const lane = rand();
  objects.push(
    encode(
      "car",
      walk(cars, between(CAR_SPEED), (e) => {
        const k = Math.floor(lane * e.lanes) + 0.5;
        return e.twoWay ? k * LANE_WIDTH : e.halfWidth - k * LANE_WIDTH;
      }),
    ),
  );
}
for (let i = 0; i < BUSES; i++) {
  // The leftmost lane: counted from the center of a two-way road, from the
  // left edge of a one-way one.
  objects.push(
    encode(
      "bus",
      walk(buses, between(BUS_SPEED), (e) =>
        e.twoWay
          ? (e.lanes - 0.5) * LANE_WIDTH
          : e.halfWidth - 0.5 * LANE_WIDTH,
      ),
    ),
  );
}
for (let i = 0; i < PEOPLE; i++) {
  const jitter = (rand() * 2 - 1) * WALKWAY_JITTER;
  objects.push(
    encode(
      "person",
      walk(walks, between(WALK_SPEED), () => jitter),
    ),
  );
}

const json = JSON.stringify({
  epochMs: EPOCH_MS,
  origin: ORIGIN_MICRO,
  objects,
});
writeFileSync(output, json);
const samples = objects.reduce((n, o) => n + o.t.length, 0);
console.log(
  `${objects.length} objects, ${samples} samples, ${(json.length / 1e6).toFixed(2)} MB, ` +
    `${cars.edges.length} car, ${buses.edges.length} bus and ${walks.edges.length} walk edges`,
);
