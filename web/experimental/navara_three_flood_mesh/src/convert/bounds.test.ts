// @vitest-environment node
// The allocation guard replaces the global typed array constructors, which
// jsdom's realm would not see.
import { describe, expect, it } from "vitest";

import {
  AllocationLimitError,
  withAllocationLimit,
} from "../testing/netcdfFiles";

import { Ellipsoid } from "./datum";
import { convertMesh } from "./mesh";
import { PlaneRectangular, type Projection } from "./projection";
import { convertRasters } from "./rasters";
import { writeFloodZarr } from "./zarr";

const csv = (name: string, lines: string[]) => ({
  name,
  read: () => lines.join("\n"),
});

// Far more than the converters need for these inputs, far less than a grid
// sized by a stray coordinate.
const LIMIT = 64 * 2 ** 20;

/** What `convert` threw, with no allocation over `LIMIT`. */
const thrown = async (convert: () => Promise<unknown>) => {
  const { error } = await withAllocationLimit(LIMIT, convert);
  expect(error).not.toBeInstanceOf(AllocationLimitError);
  return error as Error;
};

/**
 * A grid is sized by the extent of the data, so a coordinate far from the
 * others is refused, with the resolution that would fit, before a grid of
 * its extent is allocated.
 */
describe("the grid a stray coordinate spans", () => {
  it("refuses a mesh node far from the others", async () => {
    const error = await thrown(() =>
      convertMesh({
        output: new Map(),
        nodes: csv("nodes.csv", [
          "id,lng,lat",
          "a,139.000,35.000",
          "b,139.002,35.000",
          "c,139.002,35.002",
          "stray,159,55",
        ]),
        faces: csv("faces.csv", ["id,n1,n2,n3", "t,a,b,c"]),
        inputs: [csv("v_0.csv", ["id,level", "a,1", "b,1", "c,1"])],
        position: ["lng", "lat"],
        level: "level",
        resolution: 10,
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    );
    expect(error.message).toMatch(/give a resolution of at least \d+ m/);
  });

  it("refuses a CSV cell far from the others", async () => {
    const error = await thrown(() =>
      convertRasters({
        output: new Map(),
        inputs: [
          csv("flood_0.csv", [
            "lng,lat,level",
            "139.0005,35.0005,1",
            "139.0015,35.0015,1",
            "149.0005,45.0005,1",
          ]),
        ],
        center: ["lng", "lat"],
        level: "level",
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    );
    expect(error.message).toMatch(/far from the others/);
  });

  it("refuses a resolution far finer than the extent", async () => {
    // Stops a conversion that would visit every cell of the grid.
    const zone = new PlaneRectangular(9);
    let calls = 0;
    const projection: Projection = {
      name: zone.name,
      toGeographic: (x, y) => {
        if (++calls > 100_000) throw new Error("Projected every cell.");
        return zone.toGeographic(x, y);
      },
    };
    const lines = ["X,Y,level"];
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++)
        lines.push(`${12.5 + 25 * i},${12.5 + 25 * j},1`);
    }
    const error = await thrown(() =>
      convertRasters({
        output: new Map(),
        inputs: [csv("projected_0.csv", lines)],
        center: ["Y", "X"],
        level: "level",
        projection,
        resolution: 0.01,
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    );
    expect(error.message).toMatch(/give a resolution of at least \d+ m/);
  });

  it("refuses wet cells far apart", async () => {
    const error = await thrown(() =>
      writeFloodZarr(new Map(), {
        grid: { lngStep: 0.001, latStep: 0.001, lngOffset: 0, latOffset: 0 },
        times: Float64Array.from([0]),
        frames: [
          {
            x: Int32Array.from([0, 20_000]),
            y: Int32Array.from([0, 20_000]),
            level: Float32Array.from([1, 1]),
          },
        ],
        attributes: {},
      }),
    );
    expect(error.message).toMatch(/far from the others/);
  });

  it("asks for the projection of cells not in degrees", async () => {
    const error = await thrown(() =>
      convertRasters({
        output: new Map(),
        inputs: [
          csv("flood_0.csv", [
            "x,y,level",
            "30012.5,40012.5,1",
            "30037.5,40037.5,1",
          ]),
        ],
        center: ["x", "y"],
        level: "level",
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    );
    expect(error.message).toMatch(/not in degrees; give the projection/);
  });

  it("asks for longitudes from -180 to 180 rather than 0 to 360", async () => {
    const error = await thrown(() =>
      convertRasters({
        output: new Map(),
        inputs: [
          csv("flood_0.csv", [
            "x,y,level",
            "200.0005,35.0005,1",
            "200.0015,35.0015,1",
          ]),
        ],
        center: ["x", "y"],
        level: "level",
        timePattern: /_(\d+)\.csv$/,
        epoch: new Date(0),
        datum: new Ellipsoid(),
      }),
    );
    expect(error.message).toMatch(
      /longitude 200\.000\d* is not supported; .*-180 to 180/,
    );
  });
});
