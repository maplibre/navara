// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

import { sampleTimeSeriesFlood } from "../sample";
import { loadTimeSeriesFlood } from "../series";
import { classic } from "../testing/netcdfFiles";

import { Ellipsoid, VerticalDatum } from "./datum";
import { convertMesh } from "./mesh";
import { convertPolygons } from "./polygons";
import { convertRasters } from "./rasters";
import type { SeaDepth } from "./seaLevel";
import type { TerrainPosition } from "./terrain";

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
  // Meshes take no datumOffset.
  const MESH_DATUMS = DATUMS.filter(([, , datumOffset]) => datumOffset === 0);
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
    "takes every cell below the sea level as sea, warning once that land among them gets %s with seaDepth %s",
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
      expect(warn.mock.calls[0][0]).toContain("taken as the sea");
      expect(warn.mock.calls[0][0]).toMatch(/\b2 cells below the sea level\b/);
      expect(warn.mock.calls[0][0]).toContain(`gets ${consequence}.`);
    },
  );

  it.each(DATUMS)(
    "stores it from CSV cells over %s",
    async (_, datum, datumOffset) => {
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
        datumOffset,
        seaLevel: SEA_LEVEL + datumOffset,
        output: store,
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum,
      });
      expectDepths(await depthsOf(store));
    },
  );

  it.each(MESH_DATUMS)(
    "stores it from a mesh in CSV over %s",
    async (_, datum) => {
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
        datum,
      });
      expectDepths(await depthsOf(store));
    },
  );

  it.each(
    ([undefined, "surface"] as const).flatMap((seaDepth) =>
      MESH_DATUMS.map(([name, datum]) => [seaDepth, name, datum] as const),
    ),
  )(
    "stores it from a mesh in netCDF with seaDepth %s over %s",
    async (seaDepth, _, datum) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const store: Store = new Map();
      await convertMesh({
        input: sww(),
        seaLevel: SEA_LEVEL,
        seaDepth,
        resolution: 2,
        output: store,
        epoch: new Date(0),
        datum,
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
    ["", undefined, new Ellipsoid()],
    [", with a property of its own named ground", ["ground"], new Ellipsoid()],
    [
      ", over a datum whose offset varies per cell",
      undefined,
      new SlopedDatum(),
    ],
  ] as const)(
    "stores it from polygons over terrain%s",
    async (_, properties, datum) => {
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
        // Above the ellipsoid: the ground in the datum, and its offset.
        terrain: async (positions) => {
          const offsets = await datum.offsets(positions);
          return positions.map((position, k) => ({
            height:
              CELLS[Math.floor((position.lng - 139) / 0.001)][0] + offsets[k],
          }));
        },
        properties: properties && [...properties],
        datum,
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
    },
  );

  it.each(DATUMS)(
    'stores a drawdown below the sea surface as 0 with seaDepth "surface", over %s',
    async (_, datum, datumOffset) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const store: Store = new Map();
      await convertRasters({
        inputs: [raster("eta_0.nc", [-3, 0.99])],
        ground: raster("ground.nc", [-10, -10]),
        datumOffset,
        seaLevel: SEA_LEVEL + datumOffset,
        seaDepth: "surface",
        output: store,
        timePattern: /_(\d+)\.nc$/,
        epoch: new Date(0),
        datum,
      });
      const series = await loadTimeSeriesFlood({ store });
      for (const c of [0, 1]) {
        expect(
          sampleTimeSeriesFlood(series, { lng: lngOf(c), lat: LAT }, 0)
            ?.properties.depth,
        ).toBe(0);
      }
    },
  );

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

    it("a sea level without terrain before reading CZML polygons", async () => {
      const read = throwingRead();
      await expect(
        convertPolygons({
          input: { name: "flood.czml", read },
          output: new Map(),
          seaLevel: SEA_LEVEL,
        }),
      ).rejects.toThrow(/seaLevel needs the ground height/);
      expect(read).not.toHaveBeenCalled();
    });

    it.each(BEFORE_READING)(
      "a sea level that is not a number before reading %s",
      async (_, convert) => {
        const read = throwingRead();
        await expect(convert(read, { seaLevel: Number.NaN })).rejects.toThrow(
          /seaLevel NaN is not a height/,
        );
        expect(read).not.toHaveBeenCalled();
      },
    );
  });
});
