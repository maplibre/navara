// Faults planted by hand in metadata.ts, each caught here: the tileset, the
// schema or a content fetched without checking the status, external
// tilesets and CMPT left out of `skipped`, decoded contents listed in it.
// `pnpm mutants --ts --files web/experimental/navara_three_testing/src/node/metadata.ts`
// (StrykerJS, with metadata.reference.test.ts): 137 killed, 25 survived,
// 2 without coverage. Equivalent on valid input: the optional chaining on
// the schema and entity (lines 69, 73, 204), `p.noData !== undefined`
// (a defined raw never stringifies like undefined), `startsWith("U")` (an
// unsigned value is never below -1), a missing group (201). Missing
// assertions, open: `entities.content` (180, 194), a 1.1 group referenced by
// index next to 1.0 ids (197), the `$` anchor of the content extension
// (204), a GLB content in a tileset (210), the feature ID sets and `gltf`
// info of a tileset's glTF contents (184, 217-227).
import { describe, expect, it } from "vitest";

import {
  collectTilesetExpectations,
  resolveEntity,
  type MetadataSchema,
} from "./metadata.js";

const schema: MetadataSchema = {
  classes: {
    building: {
      properties: {
        level: {
          componentType: "UINT8",
          normalized: true,
          scale: 10,
          offset: 1,
        },
        pos: { componentType: "FLOAT32", scale: [2, 3], offset: [1, 0] },
        height: { componentType: "FLOAT32", noData: -1, default: 0 },
        tag: { componentType: "INT32", noData: -9 },
        name: {},
        missing: { default: "none" },
      },
    },
  },
};

describe("resolveEntity", () => {
  it("applies normalized, then scale, then offset per component", () => {
    const r = resolveEntity(schema, {
      class: "building",
      properties: { level: 51, pos: [1, 1], height: 5, name: "x" },
    });
    expect(r.properties.level).toBeCloseTo(3, 12);
    expect(r.properties.pos).toEqual([3, 3]);
    expect(r.properties.height).toBe(5);
    expect(r.properties.name).toBe("x");
  });

  it("turns noData into the default, or null without one", () => {
    const r = resolveEntity(schema, {
      class: "building",
      properties: { level: 0, pos: [0, 0], height: -1, tag: -9 },
    });
    expect(r.properties.height).toBe(0);
    expect(r.properties.tag).toBeNull();
    expect(r.properties.missing).toBe("none");
    expect("name" in r.properties).toBe(false);
  });

  it("clamps signed normalized values at -1", () => {
    const s: MetadataSchema = {
      classes: {
        c: { properties: { v: { componentType: "INT8", normalized: true } } },
      },
    };
    expect(
      resolveEntity(s, { class: "c", properties: { v: -128 } }).properties.v,
    ).toBe(-1);
  });

  it("returns entities of unknown classes as is", () => {
    expect(
      resolveEntity(schema, { class: "other", properties: { a: 1 } }),
    ).toEqual({
      class: "other",
      properties: { a: 1 },
    });
  });
});

/** A B3DM whose batch table has one feature, `{ id: 42 }`. */
function oneFeatureB3dm() {
  const enc = new TextEncoder();
  const ft = enc.encode(JSON.stringify({ BATCH_LENGTH: 1 }).padEnd(24));
  const bt = enc.encode(JSON.stringify({ id: [42] }).padEnd(16));
  const b3dm = new Uint8Array(28 + ft.length + bt.length);
  b3dm.set(enc.encode("b3dm"));
  const dv = new DataView(b3dm.buffer);
  dv.setUint32(12, ft.length, true);
  dv.setUint32(20, bt.length, true);
  b3dm.set(ft, 28);
  b3dm.set(bt, 28 + ft.length);
  return b3dm;
}

const serve =
  (files: Record<string, unknown>): typeof fetch =>
  async (input: string | URL | Request) => {
    const body = files[String(input)];
    if (body === undefined) return new Response(null, { status: 404 });
    return new Response(
      body instanceof Uint8Array
        ? new Blob([body as Uint8Array<ArrayBuffer>])
        : JSON.stringify(body),
    );
  };

describe("collectTilesetExpectations", () => {
  const base = "https://example.test/ts/";

  it("resolves 1.0 3DTILES_metadata groups by id and a schemaUri", async () => {
    const b3dm = oneFeatureB3dm();
    const files: Record<string, unknown> = {
      [`${base}tileset.json`]: {
        asset: { version: "1.0" },
        extensions: {
          "3DTILES_metadata": {
            schemaUri: "schema.json",
            tileset: { class: "ts", properties: { year: 2 } },
            groups: {
              east: { class: "area", properties: { code: 1 } },
              west: { class: "area", properties: { code: 2 } },
            },
          },
        },
        root: {
          extensions: {
            "3DTILES_metadata": { class: "tile", properties: { lod: 0 } },
          },
          content: {
            uri: "a.b3dm",
            extensions: { "3DTILES_metadata": { group: "west" } },
          },
        },
      },
      [`${base}schema.json`]: {
        classes: {
          ts: {
            properties: { year: { componentType: "UINT16", offset: 2000 } },
          },
          area: { properties: { code: { componentType: "UINT8", scale: 10 } } },
          tile: { properties: { lod: {} } },
        },
      },
      [`${base}a.b3dm`]: b3dm,
    };
    const got = await collectTilesetExpectations(
      `${base}tileset.json`,
      serve(files),
    );
    expect(got.tileset).toEqual({ class: "ts", properties: { year: 2002 } });
    expect(got.entities.group.map((g) => g.properties.code)).toEqual([10, 20]);
    expect(got.rows).toEqual([
      {
        row: { id: 42 },
        uri: "a.b3dm",
        expected: {
          tile: { class: "tile", properties: { lod: 0 } },
          content: undefined,
          group: { class: "area", properties: { code: 20 } },
        },
      },
    ]);
  });

  it("lists the contents it does not follow: external tilesets and CMPT", async () => {
    const got = await collectTilesetExpectations(
      `${base}tileset.json`,
      serve({
        [`${base}tileset.json`]: {
          asset: { version: "1.1" },
          root: {
            contents: [
              { uri: "external.json" },
              { uri: "c.cmpt?v=1" },
              { uri: "a.b3dm?v=1" },
            ],
          },
        },
        [`${base}a.b3dm?v=1`]: oneFeatureB3dm(),
      }),
    );
    expect(got.rows.map((r) => r.uri)).toEqual(["a.b3dm?v=1"]);
    expect(got.skipped).toEqual(["external.json", "c.cmpt?v=1"]);
  });

  it.each([
    ["the tileset", {}],
    [
      "the schema",
      {
        [`${base}tileset.json`]: {
          asset: { version: "1.1" },
          schemaUri: "schema.json",
          root: {},
        },
      },
    ],
    [
      "a content",
      {
        [`${base}tileset.json`]: {
          asset: { version: "1.1" },
          root: { content: { uri: "missing.b3dm" } },
        },
      },
    ],
  ])("throws when %s cannot be fetched", async (_, files) => {
    await expect(
      collectTilesetExpectations(`${base}tileset.json`, serve(files)),
    ).rejects.toThrow(/^404 fetching https:\/\/example\.test\/ts\//);
  });
});
