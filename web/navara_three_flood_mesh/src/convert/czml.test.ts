/**
 * standard: CZML `Packet.availability`, `Polygon`, `PositionList` and
 * `PositionListOfLists`: availability is an interval or an array of them,
 * and positions are given in degrees, radians or Earth-fixed meters.
 * ref: https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/Packet
 * ref: https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/PositionList
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { sampleTimeSeriesFlood } from "../sample";
import { loadTimeSeriesFlood } from "../series";

import { geodeticOfCartesian } from "./czml";
import { Ellipsoid } from "./datum";
import { convertPolygons } from "./polygons";

// WGS84.
const A = 6378137;
const E2 = (1 / 298.257223563) * (2 - 1 / 298.257223563);

/** Earth-fixed meters of a position in degrees and meters on WGS84. */
const cartesianOf = (lng: number, lat: number, height: number) => {
  const phi = (lat * Math.PI) / 180;
  const lambda = (lng * Math.PI) / 180;
  const n = A / Math.sqrt(1 - E2 * Math.sin(phi) ** 2);
  return [
    (n + height) * Math.cos(phi) * Math.cos(lambda),
    (n + height) * Math.cos(phi) * Math.sin(lambda),
    (n * (1 - E2) + height) * Math.sin(phi),
  ];
};

// One 0.001° cell, its corners as `[lng, lat]`, closed.
const CORNERS = [
  [139, 35],
  [139.001, 35],
  [139.001, 35.001],
  [139, 35.001],
  [139, 35],
];

const convert = async (packets: unknown[], time?: "start" | "end") => {
  const store = new Map<string, Uint8Array>();
  await convertPolygons({
    input: {
      name: "flood.czml",
      read: () =>
        JSON.stringify([{ id: "document", version: "1.0" }, ...packets]),
    },
    output: store,
    datum: new Ellipsoid(),
    time,
  });
  return loadTimeSeriesFlood({ store });
};

const levelOf = (
  series: Awaited<ReturnType<typeof loadTimeSeriesFlood>>,
  frame = 0,
) =>
  sampleTimeSeriesFlood(series, { lng: 139.0005, lat: 35.0005 }, frame)?.level;

describe("convertPolygons", () => {
  it("reads positions in degrees, radians and Earth-fixed meters alike", async () => {
    const degrees = CORNERS.flatMap(([lng, lat]) => [lng, lat, 10]);
    const radians = CORNERS.flatMap(([lng, lat]) => [
      (lng * Math.PI) / 180,
      (lat * Math.PI) / 180,
      10,
    ]);
    const cartesian = CORNERS.flatMap(([lng, lat]) =>
      cartesianOf(lng, lat, 10),
    );
    const availability = "2024-01-01T00:00:00Z/2024-01-01T01:00:00Z";
    for (const positions of [
      { cartographicDegrees: degrees },
      { cartographicRadians: radians },
      { cartesian },
    ]) {
      const series = await convert([
        { id: "a", availability, polygon: { positions } },
      ]);
      expect(Math.abs((levelOf(series) ?? NaN) - 10)).toBeLessThan(0.005);
    }
  });

  it("takes an open-ended availability, as CesiumJS writes it", async () => {
    const ring = CORNERS.flatMap(([lng, lat]) => [lng, lat, 10]);
    const series = await convert([
      {
        id: "a",
        availability: "2024-01-01T00:00:00Z/9999-12-31T24:00:00Z",
        polygon: { positions: { cartographicDegrees: ring } },
      },
    ]);
    expect(series.times.map((t) => t.toISOString())).toEqual([
      "2024-01-01T00:00:00.000Z",
    ]);
  });

  /**
   * standard: CZML `Packet.availability` as an ISO 8601 interval, of a start
   * and a duration or a duration and an end (ISO 8601-1:2019 §5.5.3.2,
   * §5.5.3.3), timed by either end.
   * ref: https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/Packet
   */
  it("times steps by either end of an interval given by a duration", async () => {
    const at = (h: number) => CORNERS.flatMap(([lng, lat]) => [lng, lat, h]);
    const packets = [
      {
        id: "first",
        availability: "2011-03-11T05:46:00Z/PT10M",
        polygon: { positions: { cartographicDegrees: at(1) } },
      },
      {
        id: "second",
        availability: "PT10M/2011-03-11T06:06:00Z",
        polygon: { positions: { cartographicDegrees: at(2) } },
      },
    ];
    for (const [time, expected] of [
      ["start", ["2011-03-11T05:46:00.000Z", "2011-03-11T05:56:00.000Z"]],
      ["end", ["2011-03-11T05:56:00.000Z", "2011-03-11T06:06:00.000Z"]],
    ] as const) {
      const series = await convert(packets, time);
      expect(series.times.map((t) => t.toISOString())).toEqual(expected);
    }
  });

  it("refuses a duration in months, whose length the calendar decides", async () => {
    await expect(
      convert([
        {
          id: "monthly",
          availability: "2011-01-31T00:00:00Z/P1M",
          polygon: {
            positions: {
              cartographicDegrees: CORNERS.flatMap(([lng, lat]) => [
                lng,
                lat,
                0,
              ]),
            },
          },
        },
      ]),
    ).rejects.toThrow(/CZML packet monthly: .*P1M.*months/);
  });

  it("takes an availability given as an array of intervals", async () => {
    const ring = CORNERS.flatMap(([lng, lat]) => [lng, lat, 10]);
    const series = await convert([
      {
        id: "a",
        availability: [
          "2024-01-01T00:00:00Z/2024-01-01T00:30:00Z",
          "2024-01-01T00:30:00Z/2024-01-01T01:00:00Z",
        ],
        polygon: { positions: { cartographicDegrees: ring } },
      },
    ]);
    expect(series.times.map((t) => t.toISOString())).toEqual([
      "2024-01-01T00:00:00.000Z",
    ]);
  });

  it("orders the steps by the instant they start, whatever their notation", async () => {
    const at = (h: number) => CORNERS.flatMap(([lng, lat]) => [lng, lat, h]);
    // 00:30 UTC written in +09:00 sorts after 01:00 UTC as a string.
    const series = await convert([
      {
        id: "later",
        availability: "2024-01-01T01:00:00Z/2024-01-01T02:00:00Z",
        polygon: { positions: { cartographicDegrees: at(2) } },
      },
      {
        id: "earlier",
        availability: "2024-01-01T09:30:00+09:00/2024-01-01T10:00:00+09:00",
        polygon: { positions: { cartographicDegrees: at(1) } },
      },
    ]);
    expect(series.times.map((t) => t.toISOString())).toEqual([
      "2024-01-01T00:30:00.000Z",
      "2024-01-01T01:00:00.000Z",
    ]);
    expect(levelOf(series, 0)).toBeCloseTo(1, 2);
    expect(levelOf(series, 1)).toBeCloseTo(2, 2);
  });

  it("names the packet whose positions are references", async () => {
    await expect(
      convert([
        {
          id: "linked",
          availability: "2024-01-01T00:00:00Z/2024-01-01T01:00:00Z",
          polygon: { positions: { references: ["a#position", "b#position"] } },
        },
      ]),
    ).rejects.toThrow(/CZML packet linked: positions given by references/);
  });

  it("names the packet whose heights are not at its positions", async () => {
    await expect(
      convert([
        {
          id: "flat",
          availability: "2024-01-01T00:00:00Z/2024-01-01T01:00:00Z",
          polygon: {
            perPositionHeight: false,
            positions: {
              cartographicDegrees: CORNERS.flatMap(([lng, lat]) => [
                lng,
                lat,
                0,
              ]),
            },
          },
        },
      ]),
    ).rejects.toThrow(/CZML packet flat: perPositionHeight is false/);
  });

  it("names the packet whose availability is not two dates", async () => {
    await expect(
      convert([
        {
          id: "soon",
          availability: "soon/later",
          polygon: {
            positions: {
              cartographicDegrees: CORNERS.flatMap(([lng, lat]) => [
                lng,
                lat,
                0,
              ]),
            },
          },
        },
      ]),
    ).rejects.toThrow(/CZML packet soon: availability "soon\/later"/);
  });
});

/**
 * standard: WGS84 geodetic and Earth-fixed coordinates (NGA.STND.0036 §4):
 * converting a position to Earth-fixed meters and back returns it.
 */
describe("geodeticOfCartesian", () => {
  it("inverts the Earth-fixed position of a geodetic one", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: -180, max: 180, noNaN: true }),
        fc.double({ min: -89.9, max: 89.9, noNaN: true }),
        fc.double({ min: -500, max: 10_000, noNaN: true }),
        (lng, lat, height) => {
          const [x, y, z] = cartesianOf(lng, lat, height);
          const [l, a, h] = geodeticOfCartesian(x, y, z);
          expect(Math.abs(((l - lng + 540) % 360) - 180)).toBeLessThan(1e-9);
          expect(Math.abs(a - lat)).toBeLessThan(1e-9);
          expect(Math.abs(h - height)).toBeLessThan(1e-3);
        },
      ),
      { seed: 42, numRuns: 500 },
    );
  });
});
