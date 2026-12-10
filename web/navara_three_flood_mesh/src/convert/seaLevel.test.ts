// @vitest-environment node
// The engine's WASM, which samples the water mask, is read as Node reads it.
import { afterEach, describe, expect, it, vi } from "vitest";

import { sampleTimeSeriesFlood } from "../sample";
import { loadTimeSeriesFlood } from "../series";
import { classic } from "../testing/netcdfFiles";
import {
  quantizedMeshTile,
  serveQuantizedMesh,
  tmsTileOf,
} from "../testing/quantizedMeshTiles";

import { Ellipsoid, VerticalDatum } from "./datum";
import { convertMesh, sampleMesh } from "./mesh";
import { convertPolygons } from "./polygons";
import { convertRasters, sampleRasters } from "./rasters";
import type { SeaDepth } from "./seaLevel";
import type { TerrainPosition } from "./terrain";
import type { WaterMask } from "./waterMask";

const SEA_LEVEL = 1;

/**
 * A row of cells, 0.0001° apart, as `[ground, level]` in the datum: the sea
 * (ground below the sea level) above and below its surface, the sea floor
 * just under the sea level, land, and dry land. Each with the depth stored
 * on it with `seaDepth: "surface"`: above the sea surface at sea, above the
 * ground on land; and whether it is the sea, which by default has none.
 */
const CELLS: [number, number, number | undefined, boolean][] = [
  [-10, 1.5, 0.5, true],
  [-10, 0.5, 0, true],
  [0.5, 2, 1, true],
  [2, 3, 1, false],
  [5, NaN, undefined, false],
];
const lngOf = (c: number) => 139.00005 + c * 0.0001;
const LAT = 35.00005;

/** Offsets that differ per cell: 1 m per 0.00001° east of 139°. */
class SlopedDatum extends VerticalDatum {
  readonly name = "sloped";
  offsets(positions: TerrainPosition[]) {
    return positions.map(({ lng }) => (lng - 139) * 1e5);
  }
}

/** A netCDF raster of `values` over `CELLS`, two identical rows. */
const raster = (name: string, values: number[]) => {
  const bytes = classic(
    [
      ["lat", 2],
      ["lon", values.length],
    ],
    0,
    [
      {
        name: "lon",
        dimensions: ["lon"],
        type: 6,
        data: values.map((_, c) => lngOf(c)),
      },
      { name: "lat", dimensions: ["lat"], type: 6, data: [LAT, LAT + 1e-4] },
      {
        name: "z",
        dimensions: ["lat", "lon"],
        type: 5,
        data: [...values, ...values],
        attributes: { _FillValue: [NaN] },
      },
    ],
  );
  return { name, read: () => bytes };
};

type Store = Map<string, Uint8Array>;

/** The depth stored at cell `c` of `CELLS`. */
const depthsOf = async (store: Store, lng = lngOf, lat = LAT) => {
  const series = await loadTimeSeriesFlood({ store });
  return CELLS.map(
    (_, c) =>
      sampleTimeSeriesFlood(series, { lng: lng(c), lat }, 0)?.properties.depth,
  );
};

const expectDepths = (
  depths: (number | undefined)[],
  seaDepth: SeaDepth = "none",
) => {
  CELLS.forEach(([, , surfaceDepth, sea], c) => {
    const expected = sea && seaDepth === "none" ? undefined : surfaceDepth;
    if (expected === undefined) expect(depths[c], `cell ${c}`).toBeUndefined();
    else expect(depths[c], `cell ${c}`).toBeCloseTo(expected, 2);
  });
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * A mesh of a 0.0001° square of two triangles per cell of `CELLS`, apart
 * from each other, with the cell's ground and level at its nodes.
 */
const squares = () => {
  const wet = CELLS.filter(([, level]) => !Number.isNaN(level));
  const corners = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  const x = wet.flatMap((_, c) => corners.map(([dx]) => lngOf(c) + dx * 4e-5));
  const y = wet.flatMap(() => corners.map(([, dy]) => LAT + dy * 4e-5));
  const grounds = wet.flatMap(([ground]) => corners.map(() => ground));
  const levels = wet.flatMap(([, level]) => corners.map(() => level));
  const triangles = wet.flatMap((_, c) =>
    [0, 1, 2, 0, 2, 3].map((k) => 4 * c + k),
  );
  return { x, y, grounds, levels, triangles };
};

/** `squares()` as a netCDF of triangles in `volumes` (a `.sww`). */
const sww = () => {
  const { x, y, grounds, levels, triangles } = squares();
  const bytes = classic(
    [
      ["number_of_volumes", triangles.length / 3],
      ["number_of_vertices", 3],
      ["number_of_points", x.length],
      ["number_of_timesteps", 0],
    ],
    1,
    [
      { name: "x", dimensions: ["number_of_points"], type: 6, data: x },
      { name: "y", dimensions: ["number_of_points"], type: 6, data: y },
      {
        name: "volumes",
        dimensions: ["number_of_volumes", "number_of_vertices"],
        type: 4,
        data: triangles,
      },
      {
        name: "elevation",
        dimensions: ["number_of_points"],
        type: 5,
        data: grounds,
      },
      {
        name: "time",
        dimensions: ["number_of_timesteps"],
        type: 6,
        data: [0],
      },
      {
        name: "stage",
        dimensions: ["number_of_timesteps", "number_of_points"],
        type: 5,
        data: levels,
      },
    ],
  );
  return { name: "a.sww", read: () => bytes };
};

describe("seaLevel", () => {
  const DATUMS = [
    ["the ellipsoid", new Ellipsoid(), 0],
    ["a datum whose offset varies per cell", new SlopedDatum(), 0],
    ["levels counting from a datumOffset", new Ellipsoid(), 0.917],
  ] as const;
  it.each([
    ...DATUMS.map(
      ([name, datum, datumOffset]) =>
        [
          `stores the depth above the ground on land and none on the sea by default, over ${name}`,
          datum,
          datumOffset,
          undefined,
        ] as const,
    ),
    ...DATUMS.map(
      ([name, datum, datumOffset]) =>
        [
          `stores the depth above the sea surface on the sea with seaDepth "surface", over ${name}`,
          datum,
          datumOffset,
          "surface",
        ] as const,
    ),
  ])("%s", async (_, datum, datumOffset, seaDepth?: SeaDepth) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: Store = new Map();
    await convertRasters({
      inputs: [
        raster(
          "eta_0.nc",
          CELLS.map(([, level]) => level),
        ),
      ],
      ground: raster(
        "ground.nc",
        CELLS.map(([ground]) => ground),
      ),
      datumOffset,
      seaLevel: SEA_LEVEL + datumOffset,
      seaDepth,
      output: store,
      timePattern: /_(\d+)\.nc$/,
      epoch: new Date(0),
      datum,
    });
    expectDepths(await depthsOf(store), seaDepth);
    const series = await loadTimeSeriesFlood({ store });
    expect(series.properties.depth).toMatchObject({
      units: "m",
      label: "Depth",
    });
  });

  it("is loaded as stored with a list of properties that leaves it out", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: Store = new Map();
    await convertRasters({
      inputs: [raster("eta_0.nc", [1.5, 3])],
      ground: raster("ground.nc", [-10, 2]),
      seaLevel: SEA_LEVEL,
      seaDepth: "surface",
      output: store,
      timePattern: /_(\d+)\.nc$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });
    const series = await loadTimeSeriesFlood({
      store,
      variables: { properties: [] },
    });
    expect(
      sampleTimeSeriesFlood(series, { lng: lngOf(0), lat: LAT }, 0)?.properties
        .depth,
    ).toBeCloseTo(0.5, 2);
  });

  it("warns once of the wet cells without the ground height, whose depth is unknown", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: Store = new Map();
    await convertRasters({
      inputs: [raster("eta_0.nc", [1.5, 3])],
      ground: raster("ground.nc", [NaN, 2]),
      seaLevel: SEA_LEVEL,
      output: store,
      timePattern: /_(\d+)\.nc$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });
    const messages = warn.mock.calls.map(([message]) => String(message));
    expect(messages.filter((m) => m.includes("no ground height"))).toEqual([
      expect.stringMatching(
        /\b2 wet cells have no ground height; their depth is unknown/,
      ),
    ]);
    const series = await loadTimeSeriesFlood({ store });
    const depth = sampleTimeSeriesFlood(series, { lng: lngOf(0), lat: LAT }, 0)
      ?.properties.depth;
    expect(Number.isFinite(depth ?? NaN)).toBe(false);
  });

  it.each([
    ["no depth", undefined],
    ["too small a depth", "surface"],
  ] as const)(
    "takes every cell below the sea level as sea without a water mask, warning once that land among them gets %s with seaDepth %s",
    async (consequence, seaDepth) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await convertRasters({
        inputs: [raster("eta_0.nc", [1.5, 3])],
        ground: raster("ground.nc", [-10, 2]),
        seaLevel: SEA_LEVEL,
        seaDepth,
        output: new Map(),
        timePattern: /_(\d+)\.nc$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("waterMask");
      expect(warn.mock.calls[0][0]).toMatch(/\b2 cells below the sea level\b/);
      expect(warn.mock.calls[0][0]).toContain(`gets ${consequence}.`);
    },
  );

  it("stores it from CSV cells", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: Store = new Map();
    await convertRasters({
      inputs: [
        {
          name: "flood_0.csv",
          read: () =>
            [
              "lng,lat,level,ground",
              // Two rows, as the cells need two distinct latitudes.
              ...[LAT, LAT + 1e-4].flatMap((lat) =>
                CELLS.flatMap(([ground, level], c) =>
                  Number.isNaN(level)
                    ? []
                    : [`${lngOf(c)},${lat},${level},${ground}`],
                ),
              ),
            ].join("\n"),
        },
      ],
      center: ["lng", "lat"],
      level: "level",
      ground: "ground",
      seaLevel: SEA_LEVEL,
      output: store,
      timePattern: /_(\d+)\.csv$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });
    expectDepths(await depthsOf(store));
  });

  it("stores it from a mesh in CSV", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { x, y, grounds, levels, triangles } = squares();
    const store: Store = new Map();
    await convertMesh({
      nodes: {
        name: "nodes.csv",
        read: () =>
          [
            "id,lng,lat,ground",
            ...x.map((_, n) => `n${n},${x[n]},${y[n]},${grounds[n]}`),
          ].join("\n"),
      },
      faces: {
        name: "faces.csv",
        read: () =>
          [
            "id,a,b,c",
            ...Array.from(
              { length: triangles.length / 3 },
              (_, f) =>
                `f${f},n${triangles[3 * f]},n${triangles[3 * f + 1]},n${triangles[3 * f + 2]}`,
            ),
          ].join("\n"),
      },
      faceNodes: ["a", "b", "c"],
      inputs: [
        {
          name: "level_0.csv",
          read: () =>
            ["id,level", ...levels.map((level, n) => `n${n},${level}`)].join(
              "\n",
            ),
        },
      ],
      position: ["lng", "lat"],
      level: "level",
      ground: "ground",
      seaLevel: SEA_LEVEL,
      resolution: 2,
      output: store,
      timePattern: /_(\d+)\.csv$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });
    expectDepths(await depthsOf(store));
  });

  it.each([undefined, "surface"] as const)(
    "stores it from a mesh in netCDF with seaDepth %s",
    async (seaDepth) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const store: Store = new Map();
      await convertMesh({
        input: sww(),
        seaLevel: SEA_LEVEL,
        seaDepth,
        resolution: 2,
        output: store,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      });
      expectDepths(await depthsOf(store), seaDepth);
    },
  );

  it("leaves a sea of no depth missing on load, not derived from the ground", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: Store = new Map();
    await convertRasters({
      inputs: [raster("eta_0.nc", [1.5, 0.5])],
      ground: raster("ground.nc", [-10, -10]),
      seaLevel: SEA_LEVEL,
      output: store,
      timePattern: /_(\d+)\.nc$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });
    const series = await loadTimeSeriesFlood({ store });
    expect(series.properties.depth).toBeUndefined();
    for (const c of [0, 1]) {
      expect(
        sampleTimeSeriesFlood(series, { lng: lngOf(c), lat: LAT }, 0)
          ?.properties.depth,
        `cell ${c}`,
      ).toBeUndefined();
    }
  });

  it.each([
    ["listed", undefined],
    ["left out of the properties", { properties: [] }],
  ])(
    "leaves the sea of no depth out of the arrival and duration, with the depth %s",
    async (_, variables) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const store: Store = new Map();
      await convertRasters({
        inputs: [raster("eta_0.nc", [1.5, 3]), raster("eta_60.nc", [2, 3.5])],
        ground: raster("ground.nc", [-10, 2]),
        seaLevel: SEA_LEVEL,
        output: store,
        timePattern: /_(\d+)\.nc$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      });
      const series = await loadTimeSeriesFlood({ store, variables });
      const at = (c: number) =>
        sampleTimeSeriesFlood(series, { lng: lngOf(c), lat: LAT }, 0)
          ?.properties;
      expect(at(0)?.arrival, "sea").toBeUndefined();
      expect(at(0)?.duration, "sea").toBeUndefined();
      expect(at(1)?.arrival, "land").toBe(0);
    },
  );

  it.each([
    ["", undefined],
    [", with a property of its own named ground", ["ground"]],
  ])("stores it from polygons over terrain%s", async (_, properties) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // One 0.001° cell per entry of `CELLS`, its outline at its level.
    const lng = (c: number) => 139.0005 + c * 0.001;
    const packets = CELLS.flatMap(([, level], c) =>
      Number.isNaN(level)
        ? []
        : [
            {
              id: `c${c}`,
              properties: { ground: 100 },
              availability: "2024-01-01T00:00:00Z/2024-01-01T01:00:00Z",
              polygon: {
                positions: {
                  cartographicDegrees: [
                    [0, 0],
                    [1, 0],
                    [1, 1],
                    [0, 1],
                    [0, 0],
                  ].flatMap(([dx, dy]) => [
                    139 + (c + dx) * 0.001,
                    35 + dy * 0.001,
                    level,
                  ]),
                },
              },
            },
          ],
    );
    const store: Store = new Map();
    await convertPolygons({
      input: {
        name: "flood.czml",
        read: () =>
          JSON.stringify([{ id: "document", version: "1.0" }, ...packets]),
      },
      terrain: (positions) =>
        Promise.resolve(
          positions.map((position) => ({
            height: CELLS[Math.floor((position.lng - 139) / 0.001)][0],
          })),
        ),
      properties,
      seaLevel: SEA_LEVEL,
      output: store,
    });
    expectDepths(await depthsOf(store, lng, 35.0005));
    // A group whose `ground` is a property of its own names no ground; its
    // stored depth is read even when the list leaves it out, so the sea has
    // none rather than one derived from the ground.
    const listed = await loadTimeSeriesFlood({
      store,
      variables: { properties: [] },
    });
    const listedDepth = (c: number) =>
      sampleTimeSeriesFlood(listed, { lng: lng(c), lat: 35.0005 }, 0)
        ?.properties.depth;
    expect(listedDepth(0)).toBeUndefined();
    expect(listedDepth(3)).toBeCloseTo(1, 2);
  });

  it('stores a drawdown below the sea surface as 0 with seaDepth "surface"', async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const store: Store = new Map();
    await convertRasters({
      inputs: [raster("eta_0.nc", [-3, 0.99])],
      ground: raster("ground.nc", [-10, -10]),
      seaLevel: SEA_LEVEL,
      seaDepth: "surface",
      output: store,
      timePattern: /_(\d+)\.nc$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });
    const series = await loadTimeSeriesFlood({ store });
    for (const c of [0, 1]) {
      expect(
        sampleTimeSeriesFlood(series, { lng: lngOf(c), lat: LAT }, 0)
          ?.properties.depth,
      ).toBe(0);
    }
  });

  describe("refuses", () => {
    const options = {
      inputs: [raster("eta_0.nc", [1.5, 3])],
      output: new Map(),
      timePattern: /_(\d+)\.nc$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    };

    it("a sea level that is not a number", async () => {
      await expect(
        convertRasters({
          ...options,
          ground: raster("ground.nc", [-10, 2]),
          seaLevel: "1" as unknown as number,
        }),
      ).rejects.toThrow(/seaLevel 1 is not a height/);
    });

    it("a sea level without the ground", async () => {
      await expect(
        convertRasters({ ...options, seaLevel: SEA_LEVEL }),
      ).rejects.toThrow(/seaLevel needs the ground/);
    });

    it("a sea level without the ground of a mesh", async () => {
      const { x, y, levels } = squares();
      await expect(
        convertMesh({
          inputs: [
            {
              name: "level_0.csv",
              read: () =>
                [
                  "lng,lat,level",
                  ...levels.map((level, n) => `${x[n]},${y[n]},${level}`),
                ].join("\n"),
            },
          ],
          position: ["lng", "lat"],
          level: "level",
          maxEdge: 100,
          seaLevel: SEA_LEVEL,
          resolution: 2,
          output: new Map(),
          timePattern: /_(\d+)\.csv$/,
          epoch: new Date(0),
          datum: new Ellipsoid(),
        }),
      ).rejects.toThrow(/seaLevel needs the ground/);
    });

    it.each([
      ["named", { depth: "h" }],
      ["derived", () => ({ depth: 1 })],
    ])(
      "a sea level with a depth among the properties, %s",
      async (_, properties) => {
        await expect(
          convertRasters({
            ...options,
            ground: raster("ground.nc", [-10, 2]),
            series: { h: [raster("h_0.nc", [11.5, 1])] },
            properties,
            seaLevel: SEA_LEVEL,
          }),
        ).rejects.toThrow(/properties already hold a depth/);
      },
    );

    it("a sea level with a depth among the properties of a mesh", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(
        convertMesh({
          input: sww(),
          properties: () => ({ depth: 1 }),
          seaLevel: SEA_LEVEL,
          resolution: 2,
          output: new Map(),
          epoch: new Date(0),
          datum: new Ellipsoid(),
        }),
      ).rejects.toThrow(/properties already hold a depth/);
    });

    const throwingRead = () =>
      vi.fn(() => {
        throw new Error("read");
      });
    const BEFORE_READING = [
      [
        "CSV cells",
        (read: () => string, extra: object) =>
          convertRasters({
            inputs: [{ name: "flood_0.csv", read }],
            center: ["lng", "lat"],
            level: "level",
            ground: "ground",
            output: new Map(),
            timePattern: /_(\d+)\.csv$/,
            epoch: new Date(0),
            datum: new Ellipsoid(),
            ...extra,
          }),
      ],
      [
        "a netCDF mesh",
        (read: () => string, extra: object) =>
          convertMesh({
            input: { name: "a.sww", read },
            resolution: 2,
            output: new Map(),
            epoch: new Date(0),
            datum: new Ellipsoid(),
            ...extra,
          }),
      ],
      [
        "CZML polygons",
        (read: () => string, extra: object) =>
          convertPolygons({
            input: { name: "flood.czml", read },
            terrain: (positions) =>
              Promise.resolve(positions.map(() => ({ height: 0 }))),
            output: new Map(),
            ...extra,
          }),
      ],
    ] as const;

    it.each(BEFORE_READING)(
      "a sea depth other than none or surface before reading %s",
      async (_, convert) => {
        const read = throwingRead();
        await expect(
          convert(read, { seaLevel: SEA_LEVEL, seaDepth: "sea" }),
        ).rejects.toThrow('seaDepth "sea" is not "none" or "surface".');
        expect(read).not.toHaveBeenCalled();
      },
    );

    it.each(BEFORE_READING)(
      "a sea depth without the sea level before reading %s",
      async (_, convert) => {
        const read = throwingRead();
        await expect(convert(read, { seaDepth: "none" })).rejects.toThrow(
          /seaDepth needs the seaLevel/,
        );
        expect(read).not.toHaveBeenCalled();
      },
    );

    it("a water mask without the sea level", async () => {
      await expect(
        convertRasters({
          ...options,
          ground: raster("ground.nc", [-10, 2]),
          waterMask: {
            type: "quantized-mesh",
            url: "https://qm/{z}/{x}/{y}.terrain",
          },
        }),
      ).rejects.toThrow(/waterMask needs the seaLevel/);
    });
  });
});

describe("waterMask", () => {
  // Cells 0.022° apart, each column in a z14 tile of its own, in two rows of
  // one tile row: the south row in the tile's southern half, the north row in
  // its northern half.
  const COLUMNS = [139.005, 139.027, 139.049, 139.071];
  const ROWS = [34.994, 34.999];
  const NORTH_HALF_WATER = (() => {
    const mask = new Uint8Array(256 * 256);
    // Rows from the north: the northern half water.
    mask.fill(255, 0, 128 * 256);
    return mask;
  })();
  // Per column, its tile's mask: land, water, the northern half water, none.
  const MASKS = [0, 255, NORTH_HALF_WATER, undefined];
  /**
   * Per cell, by column and row: ground, level and the depth stored, none on
   * the sea.
   */
  const MASKED_CELLS: [number, number, number, number, number | undefined][] = [
    // Land below the sea level, behind a seawall: above the ground.
    [0, 0, -5, 2, 7],
    // A lake above the sea level: above the ground.
    [1, 0, 3, 4, 1],
    // The sea: none.
    [1, 1, -5, 2, undefined],
    [2, 1, -5, 2, undefined],
    [2, 0, -5, 2, 7],
    // No mask in the tile: by the ground alone, the sea.
    [3, 0, -5, 2, undefined],
  ];

  const serve = () =>
    serveQuantizedMesh(
      Object.fromEntries(
        COLUMNS.map((lng, k) => {
          const { x, y } = tmsTileOf(lng, ROWS[0], 14);
          return [`14/${x}/${y}`, quantizedMeshTile(MASKS[k])];
        }),
      ),
    );

  const QUANTIZED_MESH: WaterMask = {
    type: "quantized-mesh",
    url: "https://qm/{z}/{x}/{y}.terrain",
  };

  const convert = (store: Store, waterMask = QUANTIZED_MESH) =>
    convertRasters({
      inputs: [
        {
          name: "flood_0.csv",
          read: () =>
            [
              "lng,lat,level,ground",
              ...MASKED_CELLS.map(
                ([c, r, ground, level]) =>
                  `${COLUMNS[c]},${ROWS[r]},${level},${ground}`,
              ),
            ].join("\n"),
        },
      ],
      center: ["lng", "lat"],
      level: "level",
      ground: "ground",
      seaLevel: SEA_LEVEL,
      waterMask,
      output: store,
      timePattern: /_(\d+)\.csv$/,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });

  it("takes as sea the cells below the sea level the mask says are water", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    serve();
    const store: Store = new Map();
    await convert(store);
    const series = await loadTimeSeriesFlood({ store });
    // To the centimeter the depth is stored at.
    const stored = MASKED_CELLS.map(([c, r]) => {
      const depth = sampleTimeSeriesFlood(
        series,
        { lng: COLUMNS[c], lat: ROWS[r] },
        0,
      )?.properties.depth;
      return depth === undefined ? undefined : Math.round(depth * 100) / 100;
    });
    expect(stored).toEqual(MASKED_CELLS.map(([, , , , depth]) => depth));
    // The cell whose tile has no mask is counted.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/\b1 cell below the sea level\b/);
    expect(warn.mock.calls[0][0]).toContain("no water mask");
  });

  it("reads the tiles at the layer's maxzoom, asking for the water mask", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests = serve();
    await convert(new Map());
    expect(requests[0].url).toBe("https://qm/layer.json");
    const tiles = requests.slice(1);
    expect(tiles.map(({ url }) => url).sort()).toEqual(
      COLUMNS.map((lng) => {
        const { x, y } = tmsTileOf(lng, ROWS[0], 14);
        return `https://qm/14/${x}/${y}.terrain?extensions=watermask`;
      }).sort(),
    );
    for (const { accept } of tiles) {
      expect(accept).toMatch(
        /^application\/vnd\.quantized-mesh;extensions=watermask\b/,
      );
    }
  });

  it("sends its token with the layer and tile requests", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests = serve();
    await convert(new Map(), { ...QUANTIZED_MESH, token: "secret" });
    expect(requests.length).toBe(1 + COLUMNS.length);
    for (const { url, authorization } of requests) {
      expect({ url, authorization }).toEqual({
        url,
        authorization: "Bearer secret",
      });
    }
  });

  it("reads the tiles at the maxZoom given, without the layer", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The z13 tiles holding the cells.
    const tiles = Object.fromEntries(
      COLUMNS.map((lng) => {
        const { x, y } = tmsTileOf(lng, ROWS[0], 13);
        return [`13/${x}/${y}`, quantizedMeshTile(255)];
      }),
    );
    const requests = serveQuantizedMesh(tiles);
    await convert(new Map(), { ...QUANTIZED_MESH, maxZoom: 13 });
    expect(requests.map(({ url }) => url).sort()).toEqual(
      Object.keys(tiles)
        .map((address) => `https://qm/${address}.terrain?extensions=watermask`)
        .sort(),
    );
  });

  it.each([
    [
      "a layer without the water mask extension",
      { maxzoom: 14, extensions: ["octvertexnormals"] },
      /no watermask extension/,
    ],
    [
      "a layer without its maxzoom",
      { extensions: ["watermask"] },
      /has no maxzoom; give the waterMask its maxZoom/,
    ],
  ])("refuses %s", async (_, layer, error) => {
    serveQuantizedMesh({}, layer);
    await expect(convert(new Map())).rejects.toThrow(error);
  });

  it("asks for the maxZoom of a layer it cannot read", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: 404 })),
    );
    await expect(convert(new Map())).rejects.toThrow(
      /layer\.json failed: 404; give the waterMask its maxZoom/,
    );
  });

  it("refuses a tile that is not quantized-mesh", async () => {
    const { x, y } = tmsTileOf(COLUMNS[0], ROWS[0], 14);
    serveQuantizedMesh({ [`14/${x}/${y}`]: new Uint8Array([1, 2, 3]) });
    await expect(convert(new Map())).rejects.toThrow(
      new RegExp(
        `14/${x}/${y}\\.terrain\\?extensions=watermask is not quantized-mesh`,
      ),
    );
  });

  it("refuses a water mask of another source type", async () => {
    await expect(
      convert(new Map(), {
        ...QUANTIZED_MESH,
        type: "raster-dem" as "quantized-mesh",
      }),
    ).rejects.toThrow(/waterMask must be a "quantized-mesh" source/);
  });

  it.each([
    ["given", { maxZoom: 3, minZoom: 5 }, {}],
    ["read from the layer", { minZoom: 15 }, undefined],
  ])("refuses a minZoom above the maxZoom %s", async (_, zooms, layer) => {
    serveQuantizedMesh({}, layer);
    await expect(
      convert(new Map(), { ...QUANTIZED_MESH, ...zooms }),
    ).rejects.toThrow(
      /The waterMask minZoom (5|15) is above its maxZoom (3|14)\./,
    );
  });

  it.each([
    ["minZoom", { minZoom: -1, maxZoom: 14 }, undefined, "-1"],
    ["maxZoom", { maxZoom: Number.NaN }, undefined, "NaN"],
    ["maxZoom", { maxZoom: 1.5 }, undefined, "1.5"],
    ["maxZoom", {}, { maxzoom: 1.5, extensions: ["watermask"] }, "1.5"],
  ])(
    "refuses a %s that is not a non-negative integer (%j, layer %j)",
    async (key, zooms, layer, value) => {
      serveQuantizedMesh({}, layer);
      await expect(
        convert(new Map(), { ...QUANTIZED_MESH, ...zooms }),
      ).rejects.toThrow(
        `The waterMask ${key} ${value} is not a non-negative integer.`,
      );
    },
  );

  it.each(["/terrain/{z}/{x}/{y}.terrain", "https://[qm/{z}/{x}/{y}.terrain"])(
    "refuses the url %s that is not absolute",
    async (url) => {
      await expect(
        convert(new Map(), { ...QUANTIZED_MESH, url }),
      ).rejects.toThrow(`The waterMask url ${url} is not an absolute URL.`);
    },
  );

  it("refuses a bad layer before reading the CSV input", async () => {
    serveQuantizedMesh({}, { maxzoom: 14, extensions: [] });
    const read = vi.fn(() => {
      throw new Error("read");
    });
    await expect(
      convertRasters({
        inputs: [{ name: "flood_0.csv", read }],
        center: ["lng", "lat"],
        level: "level",
        ground: "ground",
        seaLevel: SEA_LEVEL,
        waterMask: QUANTIZED_MESH,
        output: new Map(),
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    ).rejects.toThrow(/no watermask extension/);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a bad layer before reading the netCDF mesh", async () => {
    serveQuantizedMesh({}, { maxzoom: 14, extensions: [] });
    const read = vi.fn(() => {
      throw new Error("read");
    });
    await expect(
      convertMesh({
        input: { name: "a.sww", read },
        seaLevel: SEA_LEVEL,
        waterMask: QUANTIZED_MESH,
        resolution: 2,
        output: new Map(),
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    ).rejects.toThrow(/no watermask extension/);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a bad layer before reading the CZML", async () => {
    serveQuantizedMesh({}, { maxzoom: 14, extensions: [] });
    const read = vi.fn(() => {
      throw new Error("read");
    });
    await expect(
      convertPolygons({
        input: { name: "flood.czml", read },
        terrain: (positions) =>
          Promise.resolve(positions.map(() => ({ height: 0 }))),
        seaLevel: SEA_LEVEL,
        waterMask: QUANTIZED_MESH,
        output: new Map(),
      }),
    ).rejects.toThrow(/no watermask extension/);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a sea level that is not a number before reading the input", async () => {
    const read = vi.fn(() => {
      throw new Error("read");
    });
    await expect(
      convertRasters({
        inputs: [{ name: "flood_0.csv", read }],
        center: ["lng", "lat"],
        level: "level",
        ground: "ground",
        seaLevel: Number.NaN,
        output: new Map(),
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    ).rejects.toThrow(/seaLevel NaN is not a height/);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a url without the tile placeholders", async () => {
    await expect(
      convert(new Map(), { ...QUANTIZED_MESH, url: "https://qm/terrain" }),
    ).rejects.toThrow(/https:\/\/qm\/terrain lacks \{z\}, \{x\}, \{y\}/);
  });

  it("reads the layer beside the tiles, keeping only a query without placeholders", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests = serveQuantizedMesh({});
    await convert(new Map(), {
      ...QUANTIZED_MESH,
      url: "https://qm/tiles?z={z}&x={x}&y={y}&key=abc",
    }).catch(() => {});
    expect(requests[0].url).toBe("https://qm/layer.json?key=abc");
  });

  it("refuses a bad layer before reading any step", async () => {
    serveQuantizedMesh({}, { maxzoom: 14, extensions: [] });
    const step = vi.fn(() => ({ levels: [1.5, 3], fields: {} }));
    await expect(
      sampleRasters(
        {
          source: "spy",
          width: 2,
          height: 1,
          x0: lngOf(0),
          y0: LAT,
          dx: 1e-4,
          dy: 1e-4,
          ground: [-10, 2],
          times: [0],
          step,
        },
        {
          output: new Map(),
          seaLevel: SEA_LEVEL,
          waterMask: QUANTIZED_MESH,
          datum: new Ellipsoid(),
        },
      ),
    ).rejects.toThrow(/no watermask extension/);
    expect(step).not.toHaveBeenCalled();
  });

  it("refuses a bad layer before reading any step of a mesh", async () => {
    serveQuantizedMesh({}, { maxzoom: 14, extensions: [] });
    const step = vi.fn(() => ({
      index: [0, 1, 2],
      levels: [1, 1, 1],
      properties: {},
    }));
    await expect(
      sampleMesh(
        {
          source: "spy",
          x: [139, 139.001, 139],
          y: [35, 35, 35.001],
          faces: {
            starts: Int32Array.from([0, 3]),
            nodes: Int32Array.from([0, 1, 2]),
          },
          valuesOn: "nodes",
          ground: [-10, -10, -10],
          times: [0],
          step,
        },
        {
          output: new Map(),
          resolution: 10,
          seaLevel: SEA_LEVEL,
          waterMask: QUANTIZED_MESH,
          datum: new Ellipsoid(),
        },
      ),
    ).rejects.toThrow(/no watermask extension/);
    expect(step).not.toHaveBeenCalled();
  });
});

describe("waterMask on meshes and polygons", () => {
  /** Serves a tile of land wherever `CELLS` lie, at z14 of `layer.json`. */
  const serveLand = () => {
    const { x, y } = tmsTileOf(lngOf(0), LAT, 14);
    serveQuantizedMesh({ [`14/${x}/${y}`]: quantizedMeshTile(0) });
  };
  const LAND: WaterMask = {
    type: "quantized-mesh",
    url: "https://qm/{z}/{x}/{y}.terrain",
  };

  it("tells the sea by the mask on a mesh", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    serveLand();
    const store: Store = new Map();
    await convertMesh({
      input: sww(),
      seaLevel: SEA_LEVEL,
      waterMask: LAND,
      resolution: 2,
      output: store,
      epoch: new Date(0),
      datum: new Ellipsoid(),
    });
    // Below the sea level, but land by the mask: above the ground.
    expect((await depthsOf(store))[0]).toBeCloseTo(11.5, 2);
  });

  it("tells the sea by the mask on polygons", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { x, y } = tmsTileOf(139.0005, 35.0005, 14);
    serveQuantizedMesh({ [`14/${x}/${y}`]: quantizedMeshTile(0) });
    const store: Store = new Map();
    await convertPolygons({
      input: {
        name: "flood.czml",
        read: () =>
          JSON.stringify([
            { id: "document", version: "1.0" },
            {
              id: "a",
              availability: "2024-01-01T00:00:00Z/2024-01-01T01:00:00Z",
              polygon: {
                positions: {
                  cartographicDegrees: [
                    139, 35, 1.5, 139.001, 35, 1.5, 139.001, 35.001, 1.5, 139,
                    35.001, 1.5, 139, 35, 1.5,
                  ],
                },
              },
            },
          ]),
      },
      terrain: (positions) =>
        Promise.resolve(positions.map(() => ({ height: -10 }))),
      seaLevel: SEA_LEVEL,
      waterMask: LAND,
      output: store,
    });
    const series = await loadTimeSeriesFlood({ store });
    expect(
      sampleTimeSeriesFlood(series, { lng: 139.0005, lat: 35.0005 }, 0)
        ?.properties.depth,
    ).toBeCloseTo(11.5, 2);
  });
});
