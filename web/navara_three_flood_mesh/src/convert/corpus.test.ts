// @vitest-environment node
// The netCDF files are read as Node reads them.
/**
 * The input forms the standards the converters read define, each from the
 * spec's own text or examples, with the value a reader must take from it:
 * every form is read exactly, or refused on purpose, with the reason.
 *
 * standard: RFC 3339 §5.6 and ISO 8601-1:2019 (date-times), CF 1.11 §4.4
 * (reference times), RFC 7231 §7.1.1.1 (IMF-fixdate), CZML `Packet` and
 * `PositionList`, the netCDF classic format and the NUG default fill values.
 * ref: https://www.rfc-editor.org/rfc/rfc3339#section-5.6
 * ref: https://www.iso.org/standard/70907.html
 * ref: https://cfconventions.org/Data/cf-conventions/cf-conventions-1.11/cf-conventions.html#time-coordinate
 * ref: https://www.rfc-editor.org/rfc/rfc7231#section-7.1.1.1
 * ref: https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/Packet
 * ref: https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/PositionList
 * ref: https://docs.unidata.ucar.edu/netcdf-c/current/file_format_specifications.html
 * ref: https://docs.unidata.ucar.edu/nug/current/attribute_conventions.html
 */
import { describe, expect, it } from "vitest";

import { classic } from "../testing/netcdfFiles";
import { parseUtc } from "../utc";

import { geodeticOfCartesian, outlinesOf, type CzmlPacket } from "./czml";
import { meshSeriesOfNetcdf } from "./meshNetcdf";
import { unpack, withNetcdf } from "./netcdf";

// A zone away from UTC, where reading a date-time as local time shows.
process.env.TZ = "Asia/Tokyo";

/**
 * What `run` returns, or the message of what it throws: `true` for a message
 * `refused` matches, so that a refusal for the expected reason compares as
 * `{ error: true }`.
 */
const outcomeOf = (run: () => unknown, refused?: RegExp) => {
  try {
    return { value: run() };
  } catch (error) {
    const { message } = error as Error;
    return { error: refused?.test(message) ? true : message };
  }
};

/** A form a spec defines that the converter refuses, and why. */
type Refused = { refused: RegExp | true; reason: string };

/** The message pattern of a refusal, or none for an accepted form. */
const refusal = (expected: unknown) =>
  typeof expected === "object" &&
  expected !== null &&
  "refused" in expected &&
  expected.refused instanceof RegExp
    ? expected.refused
    : undefined;

/** Date-times, as the time columns, `epoch` and CZML intervals take them. */
const TIMES: [source: string, text: string, expected: number | Refused][] = [
  [
    "RFC 3339 §5.6",
    "1985-04-12T23:20:50.52Z",
    Date.UTC(1985, 3, 12, 23, 20, 50, 520),
  ],
  [
    "RFC 3339 §5.6",
    "1996-12-19T16:39:57-08:00",
    Date.UTC(1996, 11, 20, 0, 39, 57),
  ],
  [
    "RFC 3339 §5.6",
    "1937-01-01T12:00:27.87+00:20",
    Date.UTC(1937, 0, 1, 11, 40, 27, 870),
  ],
  [
    "RFC 3339 §5.6 (space for T)",
    "1985-04-12 23:20:50Z",
    Date.UTC(1985, 3, 12, 23, 20, 50),
  ],
  [
    "ISO 8601-1:2019 (comma as the decimal sign)",
    "1985-04-12T23:20:50,52Z",
    Date.UTC(1985, 3, 12, 23, 20, 50, 520),
  ],
  [
    "ISO 8601-1:2019 (time shift ±hhmm)",
    "1996-12-19T16:39:57-0800",
    Date.UTC(1996, 11, 20, 0, 39, 57),
  ],
  [
    "ISO 8601-1:2019 (time shift ±hh)",
    "1996-12-19T16:39:57-08",
    Date.UTC(1996, 11, 20, 0, 39, 57),
  ],
  [
    "ISO 8601-1:2019 (time shift, the largest in use, +14:00)",
    "2024-01-01T14:00:00+14:00",
    Date.UTC(2024, 0, 1),
  ],
  [
    "ISO 8601-1:2019/Amd 1:2022 §5.3.2 (24:00)",
    "2024-01-01T24:00:00Z",
    Date.UTC(2024, 0, 2),
  ],
  [
    "ISO 8601-1:2019 (calendar date alone)",
    "1985-04-12",
    Date.UTC(1985, 3, 12),
  ],
  [
    "RFC 3339 §5.6 (leap second)",
    "1990-12-31T23:59:60Z",
    {
      refused: true,
      reason:
        "CF time coordinates (§4.4.1) and JavaScript time have no leap seconds",
    },
  ],
  [
    "ISO 8601-1:2019 (basic format)",
    "19850412T232050Z",
    {
      refused: true,
      reason:
        "a basic-format date in a time column reads as a number counted from epoch",
    },
  ],
  [
    "ISO 8601-1:2019 (a time shift beyond any zone in use)",
    "2024-01-01T00:00:00+15:00",
    {
      refused: true,
      reason:
        "no zone is more than 14 hours from UTC; a larger offset is a typo",
    },
  ],
  [
    "CF 1.11 §4.4",
    "1992-10-8 15:15:42.5 -6:00",
    Date.UTC(1992, 9, 8, 21, 15, 42, 500),
  ],
  ["CF 1.11 §4.4 (Example 4.4)", "1990-1-1 0:0:0", Date.UTC(1990, 0, 1)],
  [
    "CF 1.11 §4.4 (zone of one or two digits)",
    "1992-10-8 15:15:42.5 -6",
    Date.UTC(1992, 9, 8, 21, 15, 42, 500),
  ],
  [
    "CF 1.11 §4.4 (zone of one or two digits)",
    "1992-10-8 15:15:42.5 -06",
    Date.UTC(1992, 9, 8, 21, 15, 42, 500),
  ],
  [
    "CF 1.11 §4.4 (zone of three or four digits)",
    "1992-10-8 15:15:42.5 -600",
    Date.UTC(1992, 9, 8, 21, 15, 42, 500),
  ],
  [
    "CF 1.11 §4.4 (zone of three or four digits)",
    "1992-10-8 15:15:42.5 -0600",
    Date.UTC(1992, 9, 8, 21, 15, 42, 500),
  ],
  [
    "CF 1.11 §4.4.1 (a year of fewer than 4 digits)",
    "1-1-1 0:0:0",
    {
      refused: true,
      reason:
        "a day/month/year date with a 2-digit year would otherwise read as the year 1-99",
    },
  ],
  [
    "RFC 7231 §7.1.1.1 (IMF-fixdate)",
    "Sun, 06 Nov 1994 08:49:37 GMT",
    Date.UTC(1994, 10, 6, 8, 49, 37),
  ],
  [
    "RFC 7231 §7.1.1.1 (obsolete RFC 850 form)",
    "Sunday, 06-Nov-94 08:49:37 GMT",
    {
      refused: true,
      reason:
        "an obsolete HTTP form with a 2-digit year; the converter reads what toUTCString writes",
    },
  ],
  [
    "RFC 7231 §7.1.1.1 (obsolete asctime form)",
    "Sun Nov  6 08:49:37 1994",
    { refused: true, reason: "an obsolete HTTP form that names no zone" },
  ],
];

describe("date-time corpus", () => {
  it.each(TIMES)("%s: %s", (_, text, expected) => {
    // NaN where refused.
    expect(parseUtc(text)).toBe(typeof expected === "number" ? expected : NaN);
  });
});

/** A `.sww` of one triangle whose `time` has `units`, its one value `value`. */
const swwTimed = (units: string, value: number) =>
  classic(
    [
      ["number_of_volumes", 1],
      ["number_of_vertices", 3],
      ["number_of_points", 3],
      ["number_of_timesteps", 0],
    ],
    1,
    [
      { name: "x", dimensions: ["number_of_points"], type: 6, data: [0, 1, 0] },
      { name: "y", dimensions: ["number_of_points"], type: 6, data: [0, 0, 1] },
      {
        name: "volumes",
        dimensions: ["number_of_volumes", "number_of_vertices"],
        type: 4,
        data: [0, 1, 2],
      },
      {
        name: "elevation",
        dimensions: ["number_of_points"],
        type: 6,
        data: [0, 0, 0],
      },
      {
        name: "time",
        dimensions: ["number_of_timesteps"],
        type: 6,
        data: [value],
        attributes: { units },
      },
      {
        name: "stage",
        dimensions: ["number_of_timesteps", "number_of_points"],
        type: 6,
        data: [1, 1, 1],
      },
    ],
  );

/** CF time units and the instant, in seconds, their value stands for. */
const TIME_UNITS: [
  source: string,
  units: string,
  value: number,
  expected: number,
][] = [
  [
    "CF 1.11 §4.4",
    "seconds since 1992-10-8 15:15:42.5 -6:00",
    10,
    Date.UTC(1992, 9, 8, 21, 15, 52, 500) / 1000,
  ],
  [
    "CF 1.11 §4.4 (Example 4.4)",
    "days since 1990-1-1 0:0:0",
    2,
    Date.UTC(1990, 0, 3) / 1000,
  ],
  [
    "CF 1.11 §4.4 (abbreviated unit)",
    "hr since 1990-1-1",
    3,
    Date.UTC(1990, 0, 1, 3) / 1000,
  ],
  [
    "CF 1.11 §4.4 (plural unit, date alone)",
    "minutes since 1990-01-01",
    90,
    Date.UTC(1990, 0, 1, 1, 30) / 1000,
  ],
];

describe("CF time units corpus", () => {
  it.each(TIME_UNITS)("%s: %s", async (_, units, value, expected) => {
    const bytes = swwTimed(units, value);
    const times = await withNetcdf(
      { name: "t.sww", read: () => bytes },
      (file) =>
        Array.from(
          meshSeriesOfNetcdf(file, {
            input: { name: "t.sww", read: () => bytes },
            output: new Map(),
            resolution: 10,
          }).times,
        ),
    );
    expect(times).toEqual([expected]);
  });
});

/** CZML availabilities and the start and end of the step they give, in ms. */
const AVAILABILITIES: [
  source: string,
  availability: string | string[],
  expected: [number, number] | Refused,
][] = [
  [
    "CZML Packet.availability (one interval)",
    "2012-03-15T10:00:00Z/2012-03-16T10:00:00Z",
    [Date.UTC(2012, 2, 15, 10), Date.UTC(2012, 2, 16, 10)],
  ],
  [
    "CZML Packet.availability (an array of intervals)",
    [
      "2012-03-15T10:00:00Z/2012-03-15T11:00:00Z",
      "2012-03-15T12:00:00Z/2012-03-15T13:00:00Z",
    ],
    [Date.UTC(2012, 2, 15, 10), Date.UTC(2012, 2, 15, 13)],
  ],
  [
    "CZML Packet.availability with ISO 8601-1:2019 §5.5.3.2 (start and duration)",
    "2011-03-11T05:46:00Z/PT10M",
    [Date.UTC(2011, 2, 11, 5, 46), Date.UTC(2011, 2, 11, 5, 56)],
  ],
  [
    "CZML Packet.availability with ISO 8601-1:2019 §5.5.3.2 (a duration of days and a fraction)",
    "2011-03-11T05:46:00Z/P1DT0.5S",
    [Date.UTC(2011, 2, 11, 5, 46), Date.UTC(2011, 2, 12, 5, 46, 0, 500)],
  ],
  [
    "CZML Packet.availability with ISO 8601-1:2019 §5.5.3.3 (duration and end)",
    "PT1H/2011-03-11T06:46:00Z",
    [Date.UTC(2011, 2, 11, 5, 46), Date.UTC(2011, 2, 11, 6, 46)],
  ],
  [
    "CZML Packet.availability (open-ended, as CesiumJS's Iso8601.MAXIMUM_VALUE)",
    "2011-03-11T05:46:00Z/9999-12-31T24:00:00Z",
    [Date.UTC(2011, 2, 11, 5, 46), Date.UTC(10000, 0, 1)],
  ],
  [
    "ISO 8601-1:2019 (duration, a fraction before the last component)",
    "2011-03-11T05:46:00Z/PT0.5H30M",
    {
      refused: /not an interval/,
      reason:
        "only the lowest-order component of a duration may take a fraction",
    },
  ],
  [
    "ISO 8601-1:2019 (duration in months)",
    "2011-01-31T00:00:00Z/P1M",
    {
      refused: /months/,
      reason:
        "a month or year has no fixed length, so the end would depend on the calendar",
    },
  ],
  [
    "CZML Packet.availability (the default over all time)",
    "0000-00-00T00:00:00Z/9999-12-31T24:00:00Z",
    {
      refused: /not an interval/,
      reason: "month 0 is no date, and a step over all time has no time",
    },
  ],
];

describe("CZML availability corpus", () => {
  it.each(AVAILABILITIES)("%s", (_, availability, expected) => {
    const packet: CzmlPacket = {
      id: "p",
      availability,
      polygon: {
        positions: { cartographicDegrees: [0, 0, 0, 1, 0, 0, 1, 1, 0] },
      },
    };
    expect(
      outcomeOf(() => {
        const [{ start, end }] = outlinesOf([packet]);
        return [start, end];
      }, refusal(expected)),
    ).toEqual(Array.isArray(expected) ? { value: expected } : { error: true });
  });
});

// The degrees of one vertex, 139° E 35° N 10 m, in each list form.
const VERTEX = { lng: 139, lat: 35, height: 10 };
const A = 6378137;
const E2 = (1 / 298.257223563) * (2 - 1 / 298.257223563);
const cartesian = () => {
  const phi = (VERTEX.lat * Math.PI) / 180;
  const lambda = (VERTEX.lng * Math.PI) / 180;
  const n = A / Math.sqrt(1 - E2 * Math.sin(phi) ** 2);
  return [
    (n + VERTEX.height) * Math.cos(phi) * Math.cos(lambda),
    (n + VERTEX.height) * Math.cos(phi) * Math.sin(lambda),
    (n * (1 - E2) + VERTEX.height) * Math.sin(phi),
  ];
};

/** CZML position lists of one vertex. */
const POSITIONS: [
  source: string,
  positions: Record<string, unknown>,
  expected: true | Refused,
][] = [
  [
    "CZML PositionList.cartographicDegrees",
    { cartographicDegrees: [139, 35, 10] },
    true,
  ],
  [
    "CZML PositionList.cartographicRadians",
    { cartographicRadians: [(139 * Math.PI) / 180, (35 * Math.PI) / 180, 10] },
    true,
  ],
  ["CZML PositionList.cartesian", { cartesian: cartesian() }, true],
  [
    "CZML PositionList.references",
    { references: ["a#position"] },
    {
      refused: /references/,
      reason: "positions of other packets are not resolved",
    },
  ],
];

describe("CZML positions corpus", () => {
  it.each(POSITIONS)("%s", (_, positions, expected) => {
    const packet = {
      id: "p",
      availability: "2012-03-15T10:00:00Z/2012-03-16T10:00:00Z",
      polygon: { positions },
    } as CzmlPacket;
    // Whether the vertex is 139° E 35° N 10 m, within a nanodegree and a
    // millimeter.
    expect(
      outcomeOf(() => {
        const [lng, lat, height] = outlinesOf([packet])[0].rings[0];
        return [
          Math.abs(lng - 139) < 1e-9,
          Math.abs(lat - 35) < 1e-9,
          Math.abs(height - 10) < 1e-3,
        ];
      }, refusal(expected)),
    ).toEqual(
      expected === true ? { value: [true, true, true] } : { error: true },
    );
  });
  // The Earth-fixed oracle above, checked against the reader's own inverse.
  it("places the cartesian vertex where the oracle does", () => {
    const [x, y, z] = cartesian();
    expect(geodeticOfCartesian(x, y, z)[2]).toBeCloseTo(10, 3);
  });
});

/** The default fill values the NUG gives, by classic type code; byte has none. */
const DEFAULT_FILLS: [
  type: 1 | 3 | 4 | 5 | 6,
  name: string,
  fill: number | undefined,
][] = [
  [1, "byte", undefined],
  [3, "short", -32767],
  [4, "int", -2147483647],
  [5, "float", Math.fround(9.969209968386869e36)],
  [6, "double", 9.969209968386869e36],
];

/** Classic netCDF versions, types and fill values, and the values read. */
const NETCDF: [
  source: string,
  version: 1 | 2,
  type: 1 | 3 | 4 | 5 | 6,
  data: number[],
  fill: number[] | undefined,
  expected: number[],
][] = [];
for (const version of [1, 2] as const) {
  for (const [type, name, fill] of DEFAULT_FILLS) {
    // Byte values span -128 to 127: -127 is the byte type's would-be fill.
    const special = fill ?? -127;
    NETCDF.push(
      [
        `netCDF CDF-${version}, ${name}, default fill (NUG Attribute Conventions)`,
        version,
        type,
        [special, 7],
        undefined,
        [fill === undefined ? special : NaN, 7],
      ],
      [
        `netCDF CDF-${version}, ${name}, _FillValue (CF 1.11 §2.5.1)`,
        version,
        type,
        [-99, 7],
        [-99],
        [NaN, 7],
      ],
    );
  }
}

describe("classic netCDF corpus", () => {
  it.each(NETCDF)("%s", async (_, version, type, data, fill, expected) => {
    const bytes = classic(
      [["n", 2]],
      0,
      [
        {
          name: "v",
          dimensions: ["n"],
          type,
          data,
          ...(fill && { attributes: { _FillValue: fill } }),
        },
      ],
      {},
      version,
    );
    const values = await withNetcdf(
      { name: "v.nc", read: () => bytes },
      ({ variables }) => {
        const variable = variables.get("v");
        if (!variable) throw new Error("no v");
        return Array.from(unpack(variable, variable.read()));
      },
    );
    expect(values).toEqual(expected);
  });

  it("refuses CDF-5, whose 64-bit types and counts are not read", async () => {
    const bytes = Uint8Array.from([
      67,
      68,
      70,
      5,
      ...new Array<number>(28).fill(0),
    ]);
    await expect(
      withNetcdf({ name: "big.nc", read: () => bytes }, () => undefined),
    ).rejects.toThrow(/CDF-5, which is not supported/);
  });
});
