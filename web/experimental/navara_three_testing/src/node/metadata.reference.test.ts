/* eslint-disable @typescript-eslint/no-explicit-any */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import {
  Cesium,
  cesiumGet,
  cesiumPropertyTables,
  cesiumValues,
  mismatches,
  present,
  type CesiumEntity,
} from "./cesium.test-helper.js";
import {
  collectTilesetExpectations,
  resolveEntity,
  type MetadataSchema,
} from "./metadata.js";
import { syntheticCorpus } from "./metadataCorpus.test-helper.js";

// standard: 3D Metadata (normalized, offset/scale, noData, default) and
// 3D Tiles tileset, tile, content and group metadata (1.1, and 1.0
// 3DTILES_metadata). Cross-checked against CesiumJS (@cesium/engine), run on
// the same entities and tilesets.
// ref: https://github.com/CesiumGS/3d-tiles/tree/main/specification/Metadata
// ref: https://github.com/CesiumGS/3d-tiles/tree/main/extensions/3DTILES_metadata

type Json = Record<string, any>;

const ROOT = fileURLToPath(
  new URL("../../fixtures/cesium-specs-data/", import.meta.url),
);

/** CesiumJS's view of a JSON entity: class ID and resolved values. */
function cesiumEntity(e: CesiumEntity | undefined) {
  if (!e) return undefined;
  const cls = (e as any).class;
  return {
    class: cls.id as string,
    properties: cesiumValues(Object.keys(cls.properties), (id) =>
      e.getProperty(id),
    ),
  };
}

const presentEntity = (e: ReturnType<typeof resolveEntity> | undefined) =>
  e && { class: e.class, properties: present(e.properties) };

// --- resolveEntity on synthetic JSON entities -----------------------------

const toJson = (v: unknown): unknown =>
  typeof v === "bigint" ? Number(v) : Array.isArray(v) ? v.map(toJson) : v;

describe("resolveEntity against CesiumJS: synthetic entities", () => {
  // The property-table corpus as JSON entities (3D Tiles 1.1 tile, content,
  // group and tileset metadata); a table's own offset/scale does not apply.
  it.each([1, 2, 3])("matches MetadataEntity on seed %i", (seed) => {
    const { schema, tables } = syntheticCorpus(seed, 5);
    const cls = Cesium.MetadataSchema.fromJson(schema).classes.all;
    const ids = Object.keys(schema.classes.all.properties);
    const ours = [];
    const cesium = [];
    for (let r = 0; r < tables[0].count; r++) {
      const properties: Json = {};
      for (const [k, p] of Object.entries(tables[0].properties)) {
        properties[k] = toJson(p.rows[r]);
      }
      const tile = { class: "all", properties };
      ours.push(
        present(resolveEntity(schema as MetadataSchema, tile).properties),
      );
      const entity = new Cesium.TileMetadata({ tile, class: cls });
      cesium.push(cesiumValues(ids, (id) => entity.getProperty(id)));
    }
    expect(mismatches({ ours, cesium })).toEqual([]);
  });
});

// --- CesiumJS's own expectations -----------------------------------------

const resolveOne = (property: Json, value: unknown) =>
  resolveEntity(
    { classes: { c: { properties: { p: property } } } },
    { class: "c", properties: value === undefined ? {} : { p: value } },
  ).properties.p ?? undefined;

describe("resolveEntity meets CesiumJS's MetadataClassPropertySpec", () => {
  // ref: https://github.com/CesiumGS/cesium/blob/49f9cfe7c2c06a853748df48f7dd11e240e541cc/packages/engine/Specs/Scene/MetadataClassPropertySpec.js
  it.each([
    ["INT8", [-127, 0, 127], [-1, 0, 1]],
    ["UINT8", [0, 51, 255], [0, 0.2, 1]],
    ["INT16", [-32767, 0, 32767], [-1, 0, 1]],
    ["UINT16", [0, 13107, 65535], [0, 0.2, 1]],
    ["INT32", [-2147483647, 0, 2147483647], [-1, 0, 1]],
    ["UINT32", [0, 858993459, 4294967295], [0, 0.2, 1]],
    ["INT64", [-(2n ** 63n - 1n), 0n, 2n ** 63n - 1n].map(Number), [-1, 0, 1]],
    [
      "UINT64",
      [0n, 3689348814741910528n, 2n ** 64n - 1n].map(Number),
      [0, 0.2, 1],
    ],
  ])("normalizes %s scalars", (componentType, values, expected) => {
    const p = { type: "SCALAR", componentType, normalized: true };
    expect(values.map((v) => resolveOne(p, v))).toEqual(expected);
  });

  it.each([
    [
      { type: "SCALAR", componentType: "INT8", array: true },
      [[-127, 0], [127], []],
      [[-1, 0], [1], []],
    ],
    [
      { type: "SCALAR", componentType: "UINT8", array: true, count: 2 },
      [
        [0, 255],
        [0, 51],
        [255, 255],
      ],
      [
        [0, 1],
        [0, 0.2],
        [1, 1],
      ],
    ],
    [
      { type: "VEC4", componentType: "INT8" },
      [
        [-127, 0, 127, 0],
        [-127, -127, -127, 0],
        [127, 127, 127, 127],
      ],
      [
        [-1, 0, 1, 0],
        [-1, -1, -1, 0],
        [1, 1, 1, 1],
      ],
    ],
    [
      { type: "MAT2", componentType: "UINT8" },
      [
        [0, 255, 0, 0],
        [0, 51, 51, 0],
      ],
      [
        [0, 1, 0, 0],
        [0, 0.2, 0.2, 0],
      ],
    ],
    [
      { type: "VEC3", componentType: "UINT8", array: true, count: 2 },
      [
        [
          [255, 0, 0],
          [0, 255, 0],
        ],
      ],
      [
        [
          [1, 0, 0],
          [0, 1, 0],
        ],
      ],
    ],
    [
      { type: "MAT2", componentType: "UINT8", array: true },
      [
        [
          [255, 255, 255, 255],
          [51, 0, 0, 51],
        ],
        [],
      ],
      [
        [
          [1, 1, 1, 1],
          [0.2, 0, 0, 0.2],
        ],
        [],
      ],
    ],
  ])("normalizes arrays, vectors and matrices: %j", (p, values, expected) => {
    expect(
      values.map((v) => resolveOne({ ...p, normalized: true }, v)),
    ).toEqual(expected);
  });

  it.each([
    [{ type: "ENUM", enumType: "e" }, "Other"],
    [{ type: "ENUM", enumType: "e", array: true }, ["Other", "ValueA"]],
    [{ type: "STRING" }, "bc"],
    [{ type: "BOOLEAN" }, true],
  ])("leaves non-integer types: %j", (p, value) => {
    expect(resolveOne({ ...p, normalized: true }, value)).toEqual(value);
  });

  // The spec's inputs are normalized values; the transform alone applies to
  // FLOAT64, which `normalized` leaves as is.
  it.each([
    [{ offset: 1, scale: 2 }, [-1, 0, 1], [-1, 1, 3]],
    [{ offset: 2, scale: 2 }, [0, 0.5, 1], [2, 3, 4]],
    [{ scale: 2 }, [-1, 0, 1], [-2, 0, 2]],
    [{ offset: 4 }, [0, 0.5, 1], [4, 4.5, 5]],
    [{ offset: 0, scale: 1 }, [-1, 0, 1], [-1, 0, 1]],
    [{ offset: -1, scale: 0.5 }, [-1, 0, 1], [-1.5, -1, -0.5]],
    [{ offset: 8, scale: 4 }, [-8, 3, 256], [-24, 20, 1032]],
    [{ offset: 4, scale: 2 }, [-4.5, 0, 45], [-5, 4, 94]],
  ])("applies the value transform %j", (t, values, expected) => {
    const p = { type: "SCALAR", componentType: "FLOAT64", ...t };
    expect(values.map((v) => resolveOne(p, v))).toEqual(expected);
  });

  it.each([
    [
      { array: true, count: 3, offset: [1, 2, 3], scale: [2, 2, 2] },
      [
        [-1, 0, 1],
        [1, 1, 1],
        [0, 0.5, 1],
      ],
      [
        [-1, 2, 5],
        [3, 4, 5],
        [1, 3, 5],
      ],
    ],
    [
      { array: true, count: 2, offset: [-1, -1], scale: [2, 1] },
      [
        [0, 1],
        [0, 0.125],
        [1, 1],
      ],
      [
        [-1, 0],
        [-1, -0.875],
        [1, 0],
      ],
    ],
    [
      { array: true, count: 2, scale: [2, 2] },
      [
        [-1, 1],
        [-0.5, 0.5],
      ],
      [
        [-2, 2],
        [-1, 1],
      ],
    ],
    [
      { array: true, count: 2, offset: [1, 2] },
      [
        [-1, 1],
        [-0.5, 0.5],
      ],
      [
        [0, 3],
        [0.5, 2.5],
      ],
    ],
    [
      { type: "VEC4", offset: [3, 3, 0, 1], scale: [2, 8, 4, 1] },
      [
        [-1, 0, 1, 0],
        [1, 1, 1, 1],
      ],
      [
        [1, 3, 4, 1],
        [5, 11, 4, 2],
      ],
    ],
    [
      { type: "MAT2", scale: [0.25, 0.25, 1, 1] },
      [[0, 0.25, 0.25, 0]],
      [[0, 0.0625, 0.25, 0]],
    ],
    [
      {
        type: "VEC3",
        array: true,
        count: 2,
        offset: [
          [2, 2, 2],
          [0, 1, 2],
        ],
      },
      [
        [
          [1, 0, 0],
          [0, 1, 0],
        ],
      ],
      [
        [
          [3, 2, 2],
          [0, 2, 2],
        ],
      ],
    ],
    [
      {
        type: "MAT2",
        array: true,
        count: 2,
        scale: [
          [2, 2, 2, 1],
          [1, 1, 1, 1],
        ],
      },
      [
        [
          [0, -1, 1, 0],
          [2, 0, 0, 2],
        ],
      ],
      [
        [
          [0, -2, 2, 0],
          [2, 0, 0, 2],
        ],
      ],
    ],
    // Variable-length arrays are not transformed.
    [
      { array: true, offset: [1, 2, 3], scale: [2, 2, 2] },
      [[-1, 0, 5, 4]],
      [[-1, 0, 5, 4]],
    ],
  ])("applies the value transform to %j", (t, values, expected) => {
    const p = { type: "SCALAR", componentType: "FLOAT64", ...t };
    expect(values.map((v) => resolveOne(p, v))).toEqual(expected);
  });

  const noData = {
    float: { type: "SCALAR", componentType: "FLOAT64", noData: -1 },
    array: {
      type: "SCALAR",
      componentType: "UINT8",
      array: true,
      count: 4,
      noData: [255, 255, 255, 255],
    },
    variableLengthArray: { type: "STRING", array: true, noData: [] },
    arrayOfVector: {
      type: "VEC2",
      componentType: "FLOAT32",
      array: true,
      count: 2,
      noData: [
        [0, 0],
        [0, 0],
      ],
    },
  };
  it.each([
    ["float", 1, -1],
    ["array", [0, 0, 0, 255], [255, 255, 255, 255]],
    ["variableLengthArray", ["Hello", "World"], []],
    [
      "arrayOfVector",
      [
        [1, 1],
        [2, -1],
      ],
      [
        [0, 0],
        [0, 0],
      ],
    ],
  ] as [keyof typeof noData, unknown, unknown][])(
    "handles noData of %s",
    (name, valid, sentinel) => {
      expect(resolveOne(noData[name], valid)).toEqual(valid);
      expect(resolveOne(noData[name], sentinel)).toBeUndefined();
    },
  );
});

describe("resolveEntity meets CesiumJS's MetadataEntitySpec", () => {
  // ref: https://github.com/CesiumGS/cesium/blob/49f9cfe7c2c06a853748df48f7dd11e240e541cc/packages/engine/Specs/Scene/MetadataEntitySpec.js
  const schema: MetadataSchema = {
    classes: {
      building: {
        properties: {
          name: { type: "STRING" },
          height: { type: "SCALAR", componentType: "FLOAT32", default: 10 },
          position: {
            type: "SCALAR",
            componentType: "FLOAT32",
            array: true,
            count: 3,
          },
          axisColors: {
            type: "VEC3",
            componentType: "UINT8",
            array: true,
            count: 3,
            normalized: true,
          },
          temperature: {
            type: "SCALAR",
            componentType: "UINT8",
            normalized: true,
            offset: 32,
            scale: 180,
          },
          temperatureArray: {
            type: "SCALAR",
            componentType: "UINT8",
            array: true,
            count: 4,
            normalized: true,
            offset: [32, 32, 32, 32],
            scale: [180, 180, 180, 180],
          },
        },
      },
      noData: {
        properties: {
          noDefault: { type: "SCALAR", componentType: "INT32", noData: -1 },
          hasDefault: {
            type: "SCALAR",
            componentType: "INT32",
            noData: -1,
            default: 100,
          },
          noDefaultVector: {
            type: "VEC2",
            componentType: "FLOAT32",
            noData: [0, 0],
          },
          hasDefaultVector: {
            type: "VEC2",
            componentType: "FLOAT32",
            noData: [0, 0],
            default: [100, 100],
          },
          noDefaultArray: {
            type: "SCALAR",
            componentType: "UINT8",
            array: true,
            count: 3,
            noData: [0, 0, 0],
          },
          hasDefaultArray: {
            type: "SCALAR",
            componentType: "UINT8",
            array: true,
            noData: [],
            default: [1, 1, 1],
          },
          noDefaultArrayOfVector: {
            type: "VEC2",
            componentType: "FLOAT32",
            array: true,
            count: 3,
            noData: [
              [0, 0],
              [0, 0],
              [0, 0],
            ],
          },
          hasDefaultArrayOfVector: {
            type: "VEC2",
            componentType: "FLOAT32",
            array: true,
            noData: [],
            default: [
              [1, 1],
              [1, 1],
            ],
          },
        },
      },
    } as MetadataSchema["classes"],
  };

  it("resolves values, defaults, offset/scale and arrays of vectors", () => {
    const { properties } = resolveEntity(schema, {
      class: "building",
      properties: {
        name: "Building A",
        position: [0, 0, 0],
        axisColors: [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
        ],
        temperature: 0,
        temperatureArray: [0, 255, 255, 0],
      },
    });
    expect(properties).toEqual({
      name: "Building A",
      height: 10,
      position: [0, 0, 0],
      axisColors: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      temperature: 32,
      temperatureArray: [32, 212, 212, 32],
    });
  });

  it("handles noData", () => {
    const { properties } = resolveEntity(schema, {
      class: "noData",
      properties: {
        noDefault: -1,
        hasDefault: -1,
        noDefaultVector: [0, 0],
        hasDefaultVector: [0, 0],
        noDefaultArray: [0, 0, 0],
        hasDefaultArray: [],
        noDefaultArrayOfVector: [
          [0, 0],
          [0, 0],
          [0, 0],
        ],
        hasDefaultArrayOfVector: [],
      },
    });
    expect(present(properties)).toEqual({
      hasDefault: 100,
      hasDefaultVector: [100, 100],
      hasDefaultArray: [1, 1, 1],
      hasDefaultArrayOfVector: [
        [1, 1],
        [1, 1],
      ],
    });
  });
});

// --- collectTilesetExpectations on Specs/Data tilesets --------------------

/** A one-feature B3DM, served for the tile contents the fixtures omit. */
function oneFeatureB3dm() {
  const enc = new TextEncoder();
  const ft = enc.encode(JSON.stringify({ BATCH_LENGTH: 1 }).padEnd(24));
  const bt = enc.encode(JSON.stringify({ id: [7] }).padEnd(16));
  const b3dm = new Uint8Array(28 + ft.length + bt.length);
  b3dm.set(enc.encode("b3dm"));
  const dv = new DataView(b3dm.buffer);
  dv.setUint32(8, b3dm.length, true);
  dv.setUint32(12, ft.length, true);
  dv.setUint32(20, bt.length, true);
  b3dm.set(ft, 28);
  b3dm.set(bt, 28 + ft.length);
  return b3dm;
}

// Files from the fixtures; a missing B3DM or I3DM content as a one-feature
// B3DM, so every content of the tileset yields a row.
const tilesetFetch = (async (input: string | URL) => {
  const url = new URL(String(input));
  try {
    return new Response(new Uint8Array(readFileSync(url)));
  } catch {
    if (/\.(b3dm|i3dm)$/.test(url.pathname)) {
      return new Response(oneFeatureB3dm());
    }
    return new Response(null, { status: 404 });
  }
}) as typeof fetch;

type ReadJson = (url: string | URL) => Json;
const read: ReadJson = (url) => JSON.parse(readFileSync(new URL(url), "utf8"));
const DECODED = /\.(b3dm|i3dm|pnts|glb|gltf)$/;

/**
 * CesiumJS's metadata of a tileset: the metadata JSON and schema picked as
 * Cesium3DTileset's processMetadataExtension picks them (`schemaUri` read
 * relative to the tileset), Cesium3DTilesetMetadata, then findTileMetadata,
 * findContentMetadata and findGroupMetadata on every tile and content.
 */
function cesiumTilesetMetadata(url: string, readJson: ReadJson) {
  const ts = readJson(url);
  const metadataJson = ts.extensions?.["3DTILES_metadata"] ?? ts;
  const schemaJson = metadataJson.schemaUri
    ? readJson(new URL(metadataJson.schemaUri, url))
    : metadataJson.schema;
  const schema = schemaJson && Cesium.MetadataSchema.fromJson(schemaJson);
  const metadataExtension =
    schema && new Cesium.Cesium3DTilesetMetadata({ metadataJson, schema });
  const tileset = { schema, metadataExtension };
  // MetadataEntity.getProperty copies only the outer array of a value, then
  // normalizes and transforms it in place, so a second read of an array of
  // vectors or matrices is normalized again. Each entity is read once.
  const views = new Map<CesiumEntity, ReturnType<typeof cesiumEntity>>();
  const view = (e: CesiumEntity | undefined) => {
    if (e && !views.has(e)) views.set(e, cesiumEntity(e));
    return e && views.get(e);
  };
  type Entity = ReturnType<typeof cesiumEntity>;
  const tiles: Entity[] = [];
  const contents: {
    uri: string;
    expected: { tile: Entity; content: Entity; group: Entity };
  }[] = [];
  const walk = (tile: Json) => {
    const tm = Cesium.findTileMetadata(tileset, tile);
    if (tm) tiles.push(view(tm));
    for (const c of (tile.contents ??
      (tile.content ? [tile.content] : [])) as Json[]) {
      const cm = Cesium.findContentMetadata(tileset, c);
      contents.push({
        uri: c.uri as string,
        expected: {
          tile: view(tm),
          content: view(cm),
          group: view(Cesium.findGroupMetadata(tileset, c)),
        },
      });
    }
    for (const child of (tile.children ?? []) as Json[]) walk(child);
  };
  walk(ts.root);
  const groupIds = metadataExtension?.groupIds ?? [];
  return {
    tileset: view(metadataExtension?.tileset),
    tiles,
    contents: contents.filter((c) => DECODED.test(c.uri)),
    groups: (metadataExtension?.groups ?? []).map(
      (g: CesiumEntity, i: number) => ({
        id: groupIds[i] ?? i,
        entity: view(g),
      }),
    ),
  };
}

const TILESETS = (function list(dir: string): string[] {
  return readdirSync(dir).flatMap((f) =>
    statSync(dir + f).isDirectory()
      ? list(`${dir + f}/`)
      : /^tileset.*\.json$/.test(f)
        ? [(dir + f).slice(ROOT.length)]
        : [],
  );
})(`${ROOT}Cesium3DTiles/`);

/**
 * Requires the oracle to resolve the tileset, tile, group and content
 * metadata of a tileset, and each decoded content row's, as CesiumJS does.
 */
async function expectTilesetLikeCesium(
  url: string,
  fetchImpl: typeof fetch,
  readJson: ReadJson,
) {
  const ours = await collectTilesetExpectations(url, fetchImpl);
  const ref = cesiumTilesetMetadata(url, readJson);

  expect(presentEntity(ours.tileset)).toEqual(ref.tileset);
  expect(ours.entities.tile.map(presentEntity)).toEqual(ref.tiles);
  // A 1.0 group is referenced by its ID; CesiumJS lists them sorted.
  const ts = readJson(url);
  const rawGroups = ts.groups ?? ts.extensions?.["3DTILES_metadata"]?.groups;
  const ourIds = Array.isArray(rawGroups)
    ? rawGroups.map((_: unknown, i: number) => i)
    : Object.keys(rawGroups ?? {});
  const groups = ours.entities.group.map((g, i) => ({
    id: ourIds[i],
    entity: presentEntity(g),
  }));
  const byId = (a: { id: unknown }, b: { id: unknown }) =>
    String(a.id).localeCompare(String(b.id));
  expect(groups.sort(byId)).toEqual(ref.groups.sort(byId));

  // Every decoded content's rows report its tile, content and group.
  const uris = [...new Set(ours.rows.map((r) => r.uri))];
  expect(uris).toEqual(ref.contents.map((c) => c.uri));
  for (const row of ours.rows) {
    const want = ref.contents.find((c) => c.uri === row.uri)?.expected;
    expect({
      tile: presentEntity(row.expected.tile),
      content: presentEntity(row.expected.content),
      group: presentEntity(row.expected.group),
    }).toEqual(want);
  }
}

describe("collectTilesetExpectations against CesiumJS: Specs/Data tilesets", () => {
  it("covers every fixture tileset", () => {
    expect(TILESETS.length).toBe(18);
  });

  it.each(TILESETS)("%s", (file) =>
    expectTilesetLikeCesium(
      pathToFileURL(ROOT + file).href,
      tilesetFetch,
      read,
    ),
  );

  it("decodes a glTF content's property table as CesiumJS does", async () => {
    const url = pathToFileURL(
      `${ROOT}Cesium3DTiles/Metadata/StructuralMetadata/tileset.json`,
    ).href;
    const { rows } = await collectTilesetExpectations(url, tilesetFetch);
    const gltfUrl = new URL(rows[0].uri, url);
    const { tables } = await cesiumPropertyTables(
      new Uint8Array(readFileSync(gltfUrl)),
      gltfUrl.href,
    );
    const ids = Object.keys(
      read(gltfUrl).extensions.EXT_structural_metadata.schema.classes.building
        .properties,
    );
    expect(rows.length).toBe(10);
    expect(
      mismatches({
        ours: rows.map((r) => present(r.row)),
        cesium: rows.map((_, i) =>
          cesiumValues(ids, (id) => cesiumGet(tables[0], i, id)),
        ),
      }),
    ).toEqual([]);
  });
});

/**
 * A tileset over the synthetic corpus, with its schema behind `schemaUri`:
 * the tileset, two groups (1.0: by ID, not in sorted order), two tiles and a
 * content each carry one corpus row as their metadata.
 */
function syntheticTileset(version: "1.0" | "1.1") {
  const { schema, tables } = syntheticCorpus(4, 6);
  const entity = (r: number) => ({
    class: "all",
    properties: Object.fromEntries(
      Object.entries(tables[0].properties).map(([k, p]) => [
        k,
        toJson(p.rows[r]),
      ]),
    ),
  });
  const box = { boundingVolume: { sphere: [0, 0, 0, 1] }, geometricError: 0 };
  const tileset =
    version === "1.1"
      ? {
          asset: { version },
          schemaUri: "schema.json",
          metadata: entity(0),
          groups: [entity(1), entity(2)],
          geometricError: 1,
          root: {
            ...box,
            metadata: entity(3),
            content: { uri: "a.b3dm", metadata: entity(4), group: 1 },
            children: [
              {
                ...box,
                metadata: entity(5),
                content: { uri: "b.b3dm", group: 0 },
              },
            ],
          },
        }
      : {
          asset: { version },
          extensions: {
            "3DTILES_metadata": {
              schemaUri: "schema.json",
              tileset: entity(0),
              groups: { b: entity(1), a: entity(2) },
            },
          },
          geometricError: 1,
          root: {
            ...box,
            extensions: { "3DTILES_metadata": entity(3) },
            content: {
              uri: "a.b3dm",
              extensions: { "3DTILES_metadata": { ...entity(4), group: "a" } },
            },
            children: [
              {
                ...box,
                extensions: { "3DTILES_metadata": entity(5) },
                content: {
                  uri: "b.b3dm",
                  extensions: { "3DTILES_metadata": { group: "b" } },
                },
              },
            ],
          },
        };
  const base = `https://synthetic.test/${version}/`;
  const files: Record<string, Json> = {
    [`${base}tileset.json`]: tileset,
    [`${base}schema.json`]: schema,
  };
  const readJson: ReadJson = (url) =>
    JSON.parse(JSON.stringify(files[String(url)]));
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    if (url.endsWith(".b3dm")) return new Response(oneFeatureB3dm());
    return files[url]
      ? new Response(JSON.stringify(files[url]))
      : new Response(null, { status: 404 });
  }) as typeof fetch;
  return { url: `${base}tileset.json`, fetchImpl, readJson };
}

describe("collectTilesetExpectations against CesiumJS: synthetic tilesets", () => {
  it.each(["1.0", "1.1"] as const)("matches on a %s tileset", (version) => {
    const { url, fetchImpl, readJson } = syntheticTileset(version);
    return expectTilesetLikeCesium(url, fetchImpl, readJson);
  });
});
