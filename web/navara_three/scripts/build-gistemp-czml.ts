/**
 * Builds the CZML used by the `examples/evaluator/czml` example from
 * NASA GISTEMP v4 (the 1200 km smoothed land and ocean analysis): one extruded
 * polygon per 2° grid cell whose height and color are sampled every 5 years
 * from the surface temperature anomaly against 1951–1980, averaged over the
 * 5 years centered on each sample.
 *
 * Usage:
 *   pnpm tsx scripts/build-gistemp-czml.ts <output.czml> [gistemp.nc]
 *
 * Without `gistemp.nc` the analysis is downloaded from data.giss.nasa.gov.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

const SOURCE =
  "https://data.giss.nasa.gov/pub/gistemp/gistemp1200_GHCNv4_ERSSTv5.nc.gz";

// The first year of the analysis.
const FIRST_YEAR = 1880;
const FIRST_SAMPLE_YEAR = 1880;
const LAST_SAMPLE_YEAR = 2025;
const SAMPLE_STEP = 5;
// A sample is the mean of the years within this many years of it.
const HALF_WINDOW = 2;
const MIN_MONTHS = 6;
const MIN_YEARS = 3;

// Degrees cut from each side of a cell so neighboring columns stay apart.
const INSET = 0.2;
// Meters of extrusion at an anomaly of 0 K and per kelvin, the least
// extrusion, and the anomaly above which a cell rises no further.
const BASE_HEIGHT = 120_000;
const HEIGHT_PER_KELVIN = 250_000;
const MIN_HEIGHT = 20_000;
const MAX_ANOMALY = 4;

// Anomaly in K and sRGB color, from cold to warm.
const RAMP: [number, [number, number, number]][] = [
  [-2, [40, 90, 200]],
  [-0.75, [55, 85, 130]],
  [0, [45, 52, 66]],
  [0.5, [95, 70, 60]],
  [1.25, [230, 110, 35]],
  [2.25, [220, 35, 35]],
  [3.5, [255, 225, 130]],
];

const [output, input] = process.argv.slice(2);
if (!output) {
  console.error("Usage: build-gistemp-czml.ts <output.czml> [gistemp.nc]");
  process.exit(1);
}

const readSource = async (): Promise<Buffer> => {
  if (input) return readFileSync(input);
  const response = await fetch(SOURCE);
  if (!response.ok) throw new Error(`${response.status} ${SOURCE}`);
  return gunzipSync(Buffer.from(await response.arrayBuffer()));
};

type Variable = { dims: number[]; type: number; begin: number };

/**
 * Reads the header of a NetCDF classic file: the dimension lengths and the
 * byte offset of each variable. Only fixed-size variables are read, which is
 * all GISTEMP has.
 */
const readHeader = (buf: Buffer) => {
  if (buf.toString("latin1", 0, 4) !== "CDF\x01") {
    throw new Error("Not a NetCDF classic file");
  }
  let p = 4;
  const u32 = () => {
    const value = buf.readUInt32BE(p);
    p += 4;
    return value;
  };
  const name = () => {
    const length = u32();
    const text = buf.toString("latin1", p, p + length);
    p += (length + 3) & ~3;
    return text;
  };
  const typeSize: Record<number, number> = {
    1: 1,
    2: 1,
    3: 2,
    4: 4,
    5: 4,
    6: 8,
  };
  const skipAttributes = () => {
    u32();
    const count = u32();
    for (let i = 0; i < count; i++) {
      name();
      const type = u32();
      const bytes = u32() * typeSize[type];
      p += (bytes + 3) & ~3;
    }
  };

  u32();
  const dims: number[] = [];
  const dimCount = (u32(), u32());
  for (let i = 0; i < dimCount; i++) {
    name();
    dims.push(u32());
  }
  skipAttributes();
  const variables: Record<string, Variable> = {};
  const varCount = (u32(), u32());
  for (let i = 0; i < varCount; i++) {
    const varName = name();
    const ids = Array.from({ length: u32() }, u32);
    skipAttributes();
    const type = u32();
    u32();
    variables[varName] = {
      dims: ids.map((id) => dims[id]),
      type,
      begin: u32(),
    };
  }
  return variables;
};

const buf = await readSource();
const variables = readHeader(buf);
const { tempanomaly, lat, lon } = variables;
const [months, latCount, lonCount] = tempanomaly.dims;
const cells = latCount * lonCount;
const FILL = 32767;
// GISTEMP stores hundredths of a kelvin.
const SCALE = 0.01;

const latitudes = Array.from({ length: latCount }, (_, i) =>
  buf.readFloatBE(lat.begin + i * 4),
);
const longitudes = Array.from({ length: lonCount }, (_, i) =>
  buf.readFloatBE(lon.begin + i * 4),
);
const latStep = latitudes[1] - latitudes[0];
const lonStep = longitudes[1] - longitudes[0];

// Annual mean per cell, NaN for a year with too few months.
const years = Math.ceil(months / 12);
const annual = new Float32Array(years * cells).fill(NaN);
for (let year = 0; year < years; year++) {
  for (let cell = 0; cell < cells; cell++) {
    let sum = 0;
    let count = 0;
    for (
      let month = year * 12;
      month < Math.min(months, year * 12 + 12);
      month++
    ) {
      const value = buf.readInt16BE(
        tempanomaly.begin + (month * cells + cell) * 2,
      );
      if (value === FILL) continue;
      sum += value;
      count++;
    }
    if (count >= MIN_MONTHS)
      annual[year * cells + cell] = (sum / count) * SCALE;
  }
}

const sampleYears: number[] = [];
for (
  let year = FIRST_SAMPLE_YEAR;
  year <= LAST_SAMPLE_YEAR;
  year += SAMPLE_STEP
) {
  sampleYears.push(year);
}

const sampleAt = (cell: number, sampleYear: number): number => {
  let sum = 0;
  let count = 0;
  for (let d = -HALF_WINDOW; d <= HALF_WINDOW; d++) {
    const year = sampleYear + d - FIRST_YEAR;
    if (year < 0 || year >= years) continue;
    const value = annual[year * cells + cell];
    if (Number.isNaN(value)) continue;
    sum += value;
    count++;
  }
  return count >= MIN_YEARS ? sum / count : NaN;
};

const color = (anomaly: number): number[] => {
  if (anomaly <= RAMP[0][0]) return [...RAMP[0][1], 255];
  for (let i = 1; i < RAMP.length; i++) {
    const [to, high] = RAMP[i];
    if (anomaly > to) continue;
    const [from, low] = RAMP[i - 1];
    const t = (anomaly - from) / (to - from);
    return [...low.map((c, j) => Math.round(c + (high[j] - c) * t)), 255];
  }
  return [...RAMP[RAMP.length - 1][1], 255];
};

const height = (anomaly: number): number =>
  Math.round(
    Math.max(
      MIN_HEIGHT,
      BASE_HEIGHT + Math.min(anomaly, MAX_ANOMALY) * HEIGHT_PER_KELVIN,
    ) / 100,
  ) * 100;

const iso = (year: number) => `${year}-01-01T00:00:00Z`;
const epoch = iso(FIRST_SAMPLE_YEAR);
const epochMs = Date.parse(epoch);
// Seconds from the epoch, the form CZML samples take with an `epoch`.
const offsets = sampleYears.map(
  (year) => (Date.parse(iso(year)) - epochMs) / 1000,
);
const round = (value: number) => Math.round(value * 100) / 100;

const packets: object[] = [
  {
    id: "document",
    name: "GISTEMP v4 surface temperature anomaly",
    version: "1.0",
    clock: {
      interval: `${epoch}/${iso(LAST_SAMPLE_YEAR)}`,
      currentTime: epoch,
      range: "CLAMPED",
    },
  },
];

let skipped = 0;
for (let cell = 0; cell < cells; cell++) {
  const anomalies = sampleYears.map((year) => sampleAt(cell, year));
  const first = anomalies.findIndex((value) => !Number.isNaN(value));
  if (first < 0) {
    skipped++;
    continue;
  }
  // Every sampled value shares the sample times, so the samples before the
  // first observation repeat it and later gaps hold the previous one.
  let previous = anomalies[first];
  const filled = anomalies.map((value, i) => {
    if (i >= first && !Number.isNaN(value)) previous = value;
    return i < first ? anomalies[first] : previous;
  });

  const latCenter = latitudes[Math.floor(cell / lonCount)];
  const lonCenter = longitudes[cell % lonCount];
  const south = round(latCenter - latStep / 2 + INSET);
  const north = round(latCenter + latStep / 2 - INSET);
  const west = round(lonCenter - lonStep / 2 + INSET);
  const east = round(lonCenter + lonStep / 2 - INSET);

  packets.push({
    id: `cell-${cell}`,
    ...(first > 0 && {
      availability: `${iso(sampleYears[first])}/${iso(LAST_SAMPLE_YEAR)}`,
    }),
    polygon: {
      positions: {
        cartographicDegrees: [
          west,
          south,
          0,
          east,
          south,
          0,
          east,
          north,
          0,
          west,
          north,
          0,
        ],
      },
      extrudedHeight: {
        epoch,
        number: filled.flatMap((value, i) => [offsets[i], height(value)]),
      },
      material: {
        solidColor: {
          color: {
            epoch,
            rgba: filled.flatMap((value, i) => [offsets[i], ...color(value)]),
          },
        },
      },
    },
  });
}

writeFileSync(output, JSON.stringify(packets));
console.log(
  `${packets.length - 1} cells written with ${sampleYears.length} samples, ${skipped} skipped for lacking observations.`,
);
