// @vitest-environment node
// h5wasm reads the files it writes from its own file system, which jsdom's
// typed arrays of another realm do not reach.
import * as h5wasm from "h5wasm";
import { describe, expect, it } from "vitest";

import { sampleTimeSeriesFlood } from "../sample";
import { loadTimeSeriesFlood } from "../series";
import { classic } from "../testing/netcdfFiles";

import { Ellipsoid } from "./datum";
import { convertMesh } from "./mesh";
import { meshSeriesOfNetcdf } from "./meshNetcdf";
import { withNetcdf } from "./netcdf";

/**
 * A netCDF of triangles in `x`, `y` and `volumes` (a `.sww`) of a 0.002°
 * square as four nodes and two triangles, the positions in degrees from its
 * lower left corner, over two steps.
 */
const sww = () =>
  classic(
    [
      ["number_of_volumes", 2],
      ["number_of_vertices", 3],
      ["number_of_points", 4],
      ["number_of_timesteps", 0],
    ],
    2,
    [
      {
        name: "x",
        dimensions: ["number_of_points"],
        type: 5,
        data: [0, 0.002, 0.002, 0],
      },
      {
        name: "y",
        dimensions: ["number_of_points"],
        type: 5,
        data: [0, 0, 0.002, 0.002],
      },
      {
        name: "volumes",
        dimensions: ["number_of_volumes", "number_of_vertices"],
        type: 4,
        data: [0, 1, 2, 0, 2, 3],
      },
      {
        name: "elevation",
        dimensions: ["number_of_points"],
        type: 5,
        data: [0, 0, 0, 0],
      },
      {
        name: "time",
        dimensions: ["number_of_timesteps"],
        type: 6,
        data: [0, 60],
      },
      // At 60 s, the east nodes are dry.
      {
        name: "stage",
        dimensions: ["number_of_timesteps", "number_of_points"],
        type: 5,
        data: [10, 12, 13, 11, 1, 0, 0, 1],
      },
      {
        name: "xmomentum",
        dimensions: ["number_of_timesteps", "number_of_points"],
        type: 5,
        data: [20, 24, 26, 22, 2, 0, 0, 2],
      },
    ],
    { starttime: [30], xllcorner: [139], yllcorner: [35] },
  );

const levelAt = async (
  store: Map<string, Uint8Array>,
  lng: number,
  lat: number,
  frame: number,
) =>
  sampleTimeSeriesFlood(
    await loadTimeSeriesFlood({ store }),
    { lng, lat },
    frame,
  );

const options = {
  resolution: 10,
  datum: new Ellipsoid(),
  epoch: new Date(0),
};

describe("withNetcdf", () => {
  it("reads the record variables of classic netCDF a record at a time", async () => {
    const bytes = sww();
    await withNetcdf({ name: "a.sww", read: () => bytes }, (file) => {
      const stage = file.variables.get("stage");
      expect(stage?.shape).toEqual([2, 4]);
      expect(Array.from(stage?.read(1) ?? [])).toEqual([1, 0, 0, 1]);
      expect(Array.from(stage?.read() ?? [])).toEqual([
        10, 12, 13, 11, 1, 0, 0, 1,
      ]);
      expect(Array.from(file.variables.get("time")?.read() ?? [])).toEqual([
        0, 60,
      ]);
      expect(file.attributes.starttime).toEqual([30]);
    });
  });
});

describe("convertMesh from netCDF", () => {
  it("reads triangles in volumes: stage over elevation, with properties", async () => {
    const store = new Map<string, Uint8Array>();
    const bytes = sww();
    const info = await convertMesh({
      ...options,
      input: { name: "a.sww", read: () => bytes },
      output: store,
      minDepth: 0.1,
      properties: ({ stage, elevation, xmomentum }) => ({
        speed:
          (xmomentum as number) / ((stage as number) - (elevation as number)),
      }),
    });
    expect(info).toMatchObject({
      nodeCount: 4,
      triangleCount: 2,
      stepCount: 2,
    });
    const series = await loadTimeSeriesFlood({ store });
    // The times count from the epoch and the file's start time.
    expect(series.times.map((t) => t.getTime() / 1000)).toEqual([30, 90]);
    const first = await levelAt(store, 139.001, 35.001, 0);
    expect(first?.level).toBeCloseTo(11.5, 1);
    expect(first?.properties.speed).toBeCloseTo(2, 1);
    // The water thins out towards the dry east nodes, shallower than 0.1 m
    // within about 18 m of them.
    expect((await levelAt(store, 139.0005, 35.001, 1))?.level).toBeCloseTo(
      0.75,
      1,
    );
    expect((await levelAt(store, 139.0019, 35.001, 1))?.wet).toBeFalsy();
  });

  it("reads UGRID netCDF-4 with values on the faces", async () => {
    const { FS } = await h5wasm.ready;
    const path = "/ugrid.nc";
    const file = new h5wasm.File(path, "w");
    file
      .create_dataset({ name: "mesh2d", data: new Int32Array([0]) })
      .create_attribute("cf_role", "mesh_topology");
    const mesh = file.get("mesh2d") as h5wasm.Dataset;
    mesh.create_attribute("topology_dimension", new Int32Array([2]));
    // The coordinates listed y first, as their names tell.
    mesh.create_attribute("node_coordinates", "node_lat node_lon");
    mesh.create_attribute("face_node_connectivity", "face_nodes");
    file
      .create_dataset({
        name: "node_lon",
        data: new Float64Array([139, 139.002, 139.002, 139, 139.004]),
      })
      .create_attribute("standard_name", "longitude");
    file
      .create_dataset({
        name: "node_lat",
        data: new Float64Array([35, 35, 35.002, 35.002, 35]),
      })
      .create_attribute("standard_name", "latitude");
    // A square and a triangle, 1-based, the triangle's last node a fill.
    const faces = file.create_dataset({
      name: "face_nodes",
      data: new Int32Array([1, 2, 3, 4, 2, 5, 3, -999]),
      shape: [2, 4],
    });
    faces.create_attribute("start_index", new Int32Array([1]));
    faces.create_attribute("_FillValue", new Int32Array([-999]));
    file
      .create_dataset({ name: "time", data: new Float64Array([0, 10]) })
      .create_attribute("units", "minutes since 2020-01-01 00:00:00");
    const onFaces = (name: string, data: Float32Array, shape: number[]) => {
      const dataset = file.create_dataset({ name, data, shape });
      dataset.create_attribute("mesh", "mesh2d");
      dataset.create_attribute("location", "face");
    };
    onFaces("s1", new Float32Array([5, 7, 6, 0]), [2, 2]);
    onFaces("bl", new Float32Array([0, 0]), [2]);
    file.close();
    const bytes = FS.readFile(path) as Uint8Array;
    FS.unlink(path);

    const store = new Map<string, Uint8Array>();
    const info = await convertMesh({
      ...options,
      input: { name: "ugrid.nc", read: () => bytes.slice() },
      output: store,
      level: "s1",
      ground: "bl",
    });
    // The square splits into two triangles.
    expect(info).toMatchObject({
      nodeCount: 5,
      triangleCount: 3,
      stepCount: 2,
    });
    const series = await loadTimeSeriesFlood({ store });
    expect(series.times.map((t) => t.toISOString())).toEqual([
      "2020-01-01T00:00:00.000Z",
      "2020-01-01T00:10:00.000Z",
    ]);
    expect((await levelAt(store, 139.001, 35.001, 0))?.level).toBeCloseTo(5, 1);
    expect((await levelAt(store, 139.003, 35.0005, 0))?.level).toBeCloseTo(
      7,
      1,
    );
    // The triangle is dry in the second step.
    expect((await levelAt(store, 139.003, 35.0005, 1))?.wet).toBeFalsy();
  });

  /**
   * standard: UGRID 1.0, 2D flexible mesh topology: the connectivity is
   * indexed by `face_dimension` where it names the second dimension, and
   * counts its nodes from `start_index`.
   * ref: https://ugrid-conventions.github.io/ugrid-conventions/#2d-flexible-mesh-mixed-triangles-quadrilaterals-etc-topology
   */
  it("reads a connectivity stored nodes first, by its face_dimension", async () => {
    // The square of four nodes and the triangle on its east side, the
    // table [nMaxFaceNodes, nFaces], 1-based, the triangle's last a fill.
    const bytes = classic(
      [
        ["nNodes", 5],
        ["nFaces", 2],
        ["nMax", 4],
        ["time", 0],
      ],
      1,
      [
        {
          name: "mesh",
          dimensions: [],
          type: 4,
          data: [0],
          attributes: {
            cf_role: "mesh_topology",
            topology_dimension: [2],
            node_coordinates: "lon lat",
            face_node_connectivity: "faces",
            face_dimension: "nFaces",
          },
        },
        {
          name: "lon",
          dimensions: ["nNodes"],
          type: 6,
          data: [139, 139.002, 139.002, 139, 139.004],
          attributes: { standard_name: "longitude" },
        },
        {
          name: "lat",
          dimensions: ["nNodes"],
          type: 6,
          data: [35, 35, 35.002, 35.002, 35],
          attributes: { standard_name: "latitude" },
        },
        {
          name: "faces",
          dimensions: ["nMax", "nFaces"],
          type: 4,
          data: [1, 2, 2, 5, 3, 3, 4, -999],
          attributes: { start_index: [1], _FillValue: [-999] },
        },
        {
          name: "time",
          dimensions: ["time"],
          type: 6,
          data: [0],
          attributes: { units: "seconds since 2020-01-01" },
        },
        {
          name: "s1",
          dimensions: ["time", "nFaces"],
          type: 5,
          data: [5, 7],
          attributes: { mesh: "mesh", location: "face" },
        },
      ],
    );
    const store = new Map<string, Uint8Array>();
    const info = await convertMesh({
      ...options,
      input: { name: "ugrid.nc", read: () => bytes },
      output: store,
      level: "s1",
    });
    expect(info).toMatchObject({ nodeCount: 5, triangleCount: 3 });
    expect((await levelAt(store, 139.001, 35.001, 0))?.level).toBeCloseTo(5, 1);
    expect((await levelAt(store, 139.003, 35.0005, 0))?.level).toBeCloseTo(
      7,
      1,
    );
  });

  it("refuses a renamed property whose source is missing, as a list of names does", async () => {
    const bytes = sww();
    const convert = (properties: string[] | Record<string, string>) =>
      convertMesh({
        ...options,
        input: { name: "a.sww", read: () => bytes },
        output: new Map(),
        properties,
      });
    await expect(convert(["xmomentm"])).rejects.toThrow(
      "a.sww has no xmomentm on the nodes.",
    );
    await expect(convert({ speed: "xmomentm" })).rejects.toThrow(
      "a.sww has no xmomentm on the nodes.",
    );
  });

  it("reads only the variables renamed properties name", async () => {
    const bytes = sww();
    const read: string[] = [];
    const steps = await withNetcdf(
      { name: "a.sww", read: () => bytes },
      (file) => {
        // A variable on the nodes over time that no property names.
        file.variables.set("ymomentum", {
          shape: [2, 4],
          attributes: {},
          read: () => new Float64Array(8),
        });
        for (const [key, variable] of file.variables) {
          const original = variable.read;
          variable.read = (k) => {
            read.push(key);
            return original(k);
          };
        }
        const series = meshSeriesOfNetcdf(file, {
          ...options,
          input: { name: "a.sww", read: () => bytes },
          output: new Map(),
          properties: { momentum: "xmomentum" },
        });
        return [series.step(0), series.step(1)] as const;
      },
    );
    expect(read).toContain("xmomentum");
    expect(read).not.toContain("ymomentum");
    const [first] = await Promise.all(steps);
    expect(first.properties.momentum).toEqual([20, 24, 26, 22]);
  });

  it("stores two properties renamed from one variable, each with its value", async () => {
    const bytes = sww();
    const steps = await withNetcdf(
      { name: "a.sww", read: () => bytes },
      (file) => {
        const series = meshSeriesOfNetcdf(file, {
          ...options,
          input: { name: "a.sww", read: () => bytes },
          output: new Map(),
          properties: { a: "xmomentum", b: "xmomentum" },
        });
        return series.step(0);
      },
    );
    expect((await steps).properties).toEqual({
      a: [20, 24, 26, 22],
      b: [20, 24, 26, 22],
    });
  });

  it("asks which variable is the level when no default applies", async () => {
    const bytes = sww();
    await expect(
      convertMesh({
        ...options,
        input: { name: "a.sww", read: () => bytes },
        output: new Map(),
        level: "momentum",
      }),
    ).rejects.toThrow(/no variable momentum/);
  });
});
