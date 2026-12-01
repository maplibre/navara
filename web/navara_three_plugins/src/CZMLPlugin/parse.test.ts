import { describe, expect, it } from "vitest";

import { parseCZML, type CZMLGroup, type CZMLPacket } from "./parse";

/** The group as the kind a test expects it to be. */
function ofKind<K extends CZMLGroup["kind"]>(
  group: CZMLGroup,
  kind: K,
): Extract<CZMLGroup, { kind: K }> {
  if (group.kind !== kind) throw new Error(`not a ${kind} group`);
  return group as Extract<CZMLGroup, { kind: K }>;
}

const DOCUMENT: CZMLPacket = {
  id: "document",
  name: "Test",
  version: "1.0",
  clock: {
    interval: "2022-11-25T08:00:00+09:00/2022-11-25T19:00:00+09:00",
    currentTime: "2022-11-25T08:00:00+09:00",
    multiplier: 60,
    range: "CLAMPED",
  },
};

const SQUARE = [139, 35, 0, 139, 36, 0, 140, 36, 0, 140, 35, 0, 139, 35, 0];

const BASE = "https://example/docs/a.czml";

const T0 = "2011-03-03T23:00:00+09:00";
const T1 = "2011-03-04T00:00:00+09:00";

describe("parseCZML", () => {
  it("reads the document packet's name and clock", () => {
    const { name, clock } = parseCZML([DOCUMENT]);

    expect(name).toBe("Test");
    expect(clock.interval?.start.toISOString()).toBe(
      "2022-11-24T23:00:00.000Z",
    );
    expect(clock.interval?.stop.toISOString()).toBe("2022-11-25T10:00:00.000Z");
    expect(clock.currentTime?.toISOString()).toBe("2022-11-24T23:00:00.000Z");
    expect(clock.multiplier).toBe(60);
    expect(clock.range).toBe("CLAMPED");
  });

  it("reads a polygon whose height and color are sampled", () => {
    const { times, groups, bounds } = parseCZML([
      DOCUMENT,
      {
        id: 7,
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          extrudedHeight: { number: [T0, 0, T1, 100] },
          material: {
            solidColor: {
              color: { rgba: [T0, 0, 255, 0, 51, T1, 255, 0, 0, 255] },
            },
          },
        },
      },
    ]);

    expect([...times]).toEqual([Date.parse(T0), Date.parse(T1)]);
    expect(bounds).toEqual({ west: 139, south: 35, east: 140, north: 36 });
    expect(groups).toHaveLength(1);
    const group = ofKind(groups[0], "polygon");
    expect(group.samples).toBe(2);
    expect([...(group.extrudedHeight ?? [])]).toEqual([0, 100]);
    expect([...group.color]).toEqual([0, 1, 0, 1, 0, 0]);
    expect(group.opacity[0]).toBeCloseTo(0.2);
    expect(group.opacity[1]).toBe(1);
    expect(group.translucent).toBe(true);
    expect(group.geojson.features[0]).toEqual({
      type: "Feature",
      properties: { id: 7, index: 0 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139, 35],
            [139, 36],
            [140, 36],
            [140, 35],
            [139, 35],
          ],
        ],
      },
    });
  });

  it("closes a polygon ring that is left open", () => {
    const { groups } = parseCZML([
      {
        id: "open",
        polygon: {
          positions: { cartographicDegrees: SQUARE.slice(0, 12) },
          extrudedHeight: 10,
        },
      },
    ]);

    const geometry = groups[0].geojson.features[0].geometry;
    expect(geometry.type === "Polygon" && geometry.coordinates[0]).toEqual([
      [139, 35],
      [139, 36],
      [140, 36],
      [140, 35],
      [139, 35],
    ]);
  });

  it("repeats a constant value over the samples of its group", () => {
    const { groups } = parseCZML([
      {
        id: "sampled",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          extrudedHeight: { number: [T0, 0, T1, 100] },
        },
      },
      {
        id: "constant",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          extrudedHeight: 30,
          material: { solidColor: { color: { rgbaf: [1, 0, 0, 0.5] } } },
        },
      },
    ]);

    const group = ofKind(groups[0], "polygon");
    expect([...(group.extrudedHeight ?? [])]).toEqual([0, 100, 30, 30]);
    // An unset material is CZML's opaque white.
    expect([...group.color]).toEqual([1, 1, 1, 1, 1, 1, 1, 0, 0, 1, 0, 0]);
    expect([...group.opacity]).toEqual([1, 1, 0.5, 0.5]);
  });

  it("reads a polyline with its heights, width and availability", () => {
    const { times, groups } = parseCZML([
      {
        id: "line",
        availability: `${T0}/${T1}`,
        polyline: {
          width: { number: 2 },
          positions: { cartographicDegrees: [139, 35, 70, 140, 36, 72] },
          material: { solidColor: { color: { rgba: [70, 134, 251, 255] } } },
        },
      },
    ]);

    expect(times).toHaveLength(0);
    const group = ofKind(groups[0], "polyline");
    expect(group.samples).toBe(1);
    expect([...group.width]).toEqual([2]);
    expect([...(group.availability ?? [])]).toEqual([
      Date.parse(T0),
      Date.parse(T1),
    ]);
    expect(group.translucent).toBe(false);
    expect(group.geojson.features[0].geometry).toEqual({
      type: "LineString",
      coordinates: [
        [139, 35, 70],
        [140, 36, 72],
      ],
    });
  });

  it("reads sample times given in seconds from an epoch", () => {
    const { times } = parseCZML([
      {
        id: "epoch",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          extrudedHeight: { epoch: T0, number: [0, 1, 1800, 2] },
        },
      },
    ]);

    expect([...times]).toEqual([Date.parse(T0), Date.parse(T0) + 1_800_000]);
  });

  it("converts positions given in radians", () => {
    const { bounds } = parseCZML([
      {
        id: "radians",
        polyline: {
          positions: { cartographicRadians: [0, 0, 0, Math.PI / 2, 0, 0] },
        },
      },
    ]);

    expect(bounds?.east).toBeCloseTo(90);
  });

  it("rejects sampled values whose sample times differ", () => {
    const polygon = (number: unknown[]) => ({
      id: "p",
      polygon: {
        positions: { cartographicDegrees: SQUARE },
        extrudedHeight: { number },
      },
    });

    expect(() =>
      parseCZML([
        polygon([T0, 0, T1, 1]),
        polygon([T0, 0, "2011-03-04T02:00:00+09:00", 1]),
      ]),
    ).toThrow(/same sample times/);
  });

  it("rejects sample times that do not increase", () => {
    expect(() =>
      parseCZML([
        {
          id: "p",
          polygon: {
            positions: { cartographicDegrees: SQUARE },
            extrudedHeight: { number: [T1, 0, T0, 1] },
          },
        },
      ]),
    ).toThrow(/must increase/);
  });

  it("reads both the polygon and the polyline of one packet", () => {
    const { groups, skipped } = parseCZML([
      {
        id: "outlined",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          extrudedHeight: 10,
        },
        polyline: { positions: { cartographicDegrees: SQUARE } },
      },
    ]);

    expect(groups.map((group) => group.kind)).toEqual(["polygon", "polyline"]);
    for (const group of groups) {
      expect(group.geojson.features[0].properties).toEqual({
        id: "outlined",
        index: 0,
      });
    }
    expect(skipped.size).toBe(0);
  });

  it("counts what it leaves out of a packet whose other shape it reads", () => {
    const { groups, skipped } = parseCZML([
      {
        id: "marked",
        model: { gltf: "marker.glb" },
        polygon: { positions: { cartographicDegrees: SQUARE } },
        polyline: { positions: { cartographicDegrees: SQUARE } },
      },
    ]);

    expect(groups.map((group) => group.kind)).toEqual(["polyline"]);
    expect(Object.fromEntries(skipped)).toEqual({
      model: 1,
      "polygon without extrudedHeight or perPositionHeight": 1,
    });
  });

  it("leaves out packets it cannot show and counts them by reason", () => {
    const model = { model: { gltf: "ball.glb" }, position: {} };
    const { groups, skipped } = parseCZML([
      { id: "a", ...model },
      { id: "b", ...model },
      { id: "flat", polygon: { positions: { cartographicDegrees: SQUARE } } },
      {
        id: "raised",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          height: 10,
          extrudedHeight: 20,
        },
      },
      {
        id: "moving",
        polyline: {
          positions: {
            epoch: T0,
            cartographicDegrees: [0, 139, 35, 0, 60, 140, 36, 0],
          },
        },
      },
      {
        id: "pulsing",
        polyline: {
          positions: { cartographicDegrees: [139, 35, 0, 140, 36, 0] },
          width: { number: [T0, 1, T1, 4] },
        },
      },
      { id: "no graphics" },
    ]);

    expect(groups).toHaveLength(0);
    expect(Object.fromEntries(skipped)).toEqual({
      model: 2,
      "polygon without extrudedHeight or perPositionHeight": 1,
      "polygon height": 1,
      "polyline positions that are sampled or not cartographic": 1,
      "polyline width that is sampled": 1,
    });
  });

  it("leaves out a packet whose times it cannot read and reads the others", () => {
    const polygon = {
      positions: { cartographicDegrees: SQUARE },
      extrudedHeight: 20,
    };
    const { clock, groups, skipped } = parseCZML([
      { ...DOCUMENT, clock: { interval: "20221125T080000Z/", multiplier: 2 } },
      { id: "basic format", availability: `20120804T160000Z/${T1}`, polygon },
      { id: "no stop", availability: T0, polygon },
      {
        id: "no epoch",
        polygon: { ...polygon, extrudedHeight: { number: [0, 1, 60, 2] } },
      },
      { id: "kept", availability: `${T0}/${T1}`, polygon },
    ]);

    // The interval spans the availabilities read instead.
    expect(clock.multiplier).toBe(2);
    expect(clock.interval?.start.getTime()).toBe(Date.parse(T0));
    expect(Object.fromEntries(skipped)).toEqual({
      "clock interval with a time of this form": 1,
      "availability with a time of this form": 2,
      "polygon extrudedHeight with sample times in seconds and no epoch": 1,
    });
    expect(groups).toHaveLength(1);
    expect(
      ofKind(groups[0], "polygon").geojson.features.map(
        (feature) => feature.properties?.id,
      ),
    ).toEqual(["kept"]);
  });

  it("reads a polygon whose height is the default, or unused below its positions' heights", () => {
    const { groups, skipped } = parseCZML([
      {
        id: "zero",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          height: { number: 0 },
          extrudedHeight: 20,
        },
      },
      {
        id: "per position",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          height: 10,
          perPositionHeight: true,
        },
      },
    ]);

    expect(skipped.size).toBe(0);
    expect(
      groups.map((group) => ofKind(group, "polygon").geojson.features.length),
    ).toEqual([1, 1]);
  });

  it("groups the polylines on the ground apart from the ones at their heights", () => {
    const line = (id: string, clampToGround?: unknown): CZMLPacket => ({
      id,
      polyline: {
        clampToGround,
        positions: { cartographicDegrees: [139, 35, 70, 140, 36, 72] },
      },
    });
    const { groups } = parseCZML([
      line("raised"),
      line("draped", true),
      line("draped too", { boolean: "True" }),
    ]);

    expect(
      groups
        .map((group) => ofKind(group, "polyline"))
        .map((group) => [
          group.clampToGround,
          group.geojson.features.map(({ properties }) => properties),
        ]),
    ).toEqual([
      [false, [{ id: "raised", index: 0 }]],
      [
        true,
        [
          { id: "draped", index: 0 },
          { id: "draped too", index: 1 },
        ],
      ],
    ]);
  });

  it("reads a polygon at the heights of its positions, with its holes", () => {
    const { groups } = parseCZML([
      {
        id: "water",
        polygon: {
          perPositionHeight: true,
          positions: {
            cartographicDegrees: [139, 35, 5, 139, 36, 6, 140, 36, 7],
          },
          holes: {
            cartographicDegrees: [
              [139.2, 35.6, 5, 139.2, 35.8, 5, 139.4, 35.8, 5],
            ],
          },
        },
      },
      {
        id: "extruded",
        polygon: {
          positions: { cartographicDegrees: SQUARE },
          holes: {
            cartographicRadians: [
              [0, 0, 0, 0, Math.PI / 4, 0, Math.PI / 4, 0, 0],
            ],
          },
          extrudedHeight: 10,
        },
      },
    ]);

    const [water, extruded] = groups.map((group) => ofKind(group, "polygon"));
    expect(water.perPositionHeight).toBe(true);
    expect(water.extrudedHeight).toBeUndefined();
    expect(water.geojson.features[0].geometry).toEqual({
      type: "Polygon",
      coordinates: [
        [
          [139, 35, 5],
          [139, 36, 6],
          [140, 36, 7],
          [139, 35, 5],
        ],
        [
          [139.2, 35.6, 5],
          [139.2, 35.8, 5],
          [139.4, 35.8, 5],
          [139.2, 35.6, 5],
        ],
      ],
    });
    expect(extruded.perPositionHeight).toBe(false);
    const geometry = extruded.geojson.features[0].geometry;
    expect(geometry.type === "Polygon" && geometry.coordinates[1]).toEqual([
      [0, 0],
      [0, 45],
      [45, 0],
      [0, 0],
    ]);
  });

  it("reads a polygon at its positions' heights above a flat extruded height", () => {
    const { groups } = parseCZML([
      {
        id: "flood",
        polygon: {
          perPositionHeight: true,
          extrudedHeight: { number: [T0, 0, T1, 5] },
          positions: {
            cartographicDegrees: [139, 35, 40, 139, 36, 41, 140, 36, 42],
          },
        },
      },
      {
        id: "surface",
        polygon: {
          perPositionHeight: true,
          positions: { cartographicDegrees: SQUARE },
        },
      },
    ]);

    const [flood, surface] = groups.map((group) => ofKind(group, "polygon"));
    expect(flood.perPositionHeight).toBe(true);
    expect([...(flood.extrudedHeight ?? [])]).toEqual([0, 5]);
    const geometry = flood.geojson.features[0].geometry;
    expect(geometry.type === "Polygon" && geometry.coordinates[0][1]).toEqual([
      139, 36, 41,
    ]);
    expect(surface.perPositionHeight).toBe(true);
    expect(surface.extrudedHeight).toBeUndefined();
  });

  it("draws no hidden graphic, and leaves out the ones only an outline draws or whose show changes", () => {
    const polygon = { positions: { cartographicDegrees: SQUARE } };
    const extruded = { ...polygon, extrudedHeight: 10 };
    const line = {
      positions: { cartographicDegrees: [139, 35, 0, 140, 36, 0] },
    };
    const { groups, skipped } = parseCZML([
      { id: "hidden polygon", polygon: { ...extruded, show: false } },
      { id: "unfilled", polygon: { ...extruded, fill: { boolean: false } } },
      {
        id: "outline",
        polygon: { ...extruded, fill: false, outline: true },
      },
      { id: "hidden line", polyline: { ...line, show: false } },
      {
        id: "hidden label",
        position: { cartographicDegrees: [139, 35, 0] },
        label: { text: "a", show: false },
      },
      {
        id: "blinking",
        polyline: {
          ...line,
          show: [
            { interval: `${T0}/${T1}`, boolean: true },
            { interval: `${T1}/${T1}`, boolean: false },
          ],
        },
      },
      { id: "shown", polyline: { ...line, show: true } },
    ]);

    expect(Object.fromEntries(skipped)).toEqual({
      "polygon outline": 1,
      "polyline show of several intervals": 1,
    });
    expect(groups).toHaveLength(1);
    expect(
      ofKind(groups[0], "polyline").geojson.features.map(
        (feature) => feature.properties?.id,
      ),
    ).toEqual(["shown"]);
  });

  it("turns a boolean on for any truthy constant and leaves out empty holes", () => {
    const polygon = (id: string, perPositionHeight: unknown): CZMLPacket => ({
      id,
      polygon: {
        perPositionHeight,
        positions: { cartographicDegrees: SQUARE },
        holes: { cartographicDegrees: [[]] },
        ...(perPositionHeight ? {} : { extrudedHeight: 10 }),
      },
    });
    const { groups, skipped } = parseCZML([
      polygon("true", "True"),
      polygon("false", "False"),
      polygon("off", false),
      polygon("empty", ""),
    ]);

    expect(skipped.size).toBe(0);
    expect(
      groups
        .map((group) => ofKind(group, "polygon"))
        .map((group) => [
          group.perPositionHeight,
          group.geojson.features.map(({ properties, geometry }) => [
            properties?.id,
            geometry.type === "Polygon" && geometry.coordinates.length,
          ]),
        ]),
    ).toEqual([
      [
        true,
        [
          ["true", 1],
          ["false", 1],
        ],
      ],
      [
        false,
        [
          ["off", 1],
          ["empty", 1],
        ],
      ],
    ]);
  });

  it("reads a label with its text, font, colors, offset and origin", () => {
    const { groups, bounds } = parseCZML([
      {
        id: "shelter",
        availability: `${T0}/${T1}`,
        position: { cartographicDegrees: [139.5, 35.5, 200] },
        label: {
          text: "Shelter\n34 min",
          font: "bold 12pt 'Lucida Console', monospace",
          fillColor: { rgba: [255, 0, 0, 128] },
          showBackground: true,
          backgroundColor: { rgba: [0, 190, 190, 255] },
          pixelOffset: { cartesian2: [8, -4] },
          horizontalOrigin: "LEFT",
          verticalOrigin: "BASELINE",
        },
      },
    ]);

    expect(bounds).toEqual({
      west: 139.5,
      south: 35.5,
      east: 139.5,
      north: 35.5,
    });
    const group = ofKind(groups[0], "label");
    expect(group.font).toBe("Lucida Console");
    expect(group.background?.[1]).toBeCloseTo(190 / 255);
    expect(group.text).toEqual(["Shelter\n34 min"]);
    expect([...group.size]).toEqual([16]);
    expect([...group.offset]).toEqual([0.5, -0.25]);
    expect(group.anchor).toEqual(["bottom-left"]);
    expect([...group.color]).toEqual([1, 0, 0]);
    expect(group.opacity[0]).toBeCloseTo(128 / 255);
    expect([...(group.availability ?? [])]).toEqual([
      Date.parse(T0),
      Date.parse(T1),
    ]);
    expect(group.geojson.features[0]).toEqual({
      type: "Feature",
      properties: { id: "shelter", index: 0 },
      geometry: { type: "Point", coordinates: [139.5, 35.5, 200] },
    });
  });

  it("gives a label CZML's defaults", () => {
    const { groups } = parseCZML([
      {
        id: "plain",
        position: { cartographicRadians: [Math.PI / 2, 0, 10] },
        label: {
          text: { string: "A" },
          showBackground: { boolean: true },
          horizontalOrigin: { horizontalOrigin: "CENTER" },
        },
      },
    ]);

    const group = ofKind(groups[0], "label");
    expect(group.font).toBe("sans-serif");
    expect([...group.size]).toEqual([30]);
    expect(group.anchor).toEqual(["center"]);
    expect([...group.color]).toEqual([1, 1, 1]);
    expect([...group.opacity]).toEqual([1]);
    expect(group.background?.[0]).toBeCloseTo(42 / 255);
    const geometry = group.geojson.features[0].geometry;
    expect(geometry.type === "Point" && geometry.coordinates[0]).toBeCloseTo(
      90,
    );
  });

  it("groups labels by font family and background", () => {
    const label = (id: string, label: object): CZMLPacket => ({
      id,
      position: { cartographicDegrees: [139, 35, 0] },
      label: { text: id, ...label },
    });
    const { groups } = parseCZML([
      label("a", { font: "16px Roboto" }),
      label("b", { font: "16px Borel" }),
      label("c", { font: "24px Roboto" }),
      label("d", { font: "16px Roboto", showBackground: true }),
    ]);

    expect(groups.map((group) => ofKind(group, "label").text)).toEqual([
      ["a", "c"],
      ["b"],
      ["d"],
    ]);
  });

  it("leaves out the labels it cannot show", () => {
    const { groups, skipped } = parseCZML([
      { id: "nowhere", label: { text: "A" } },
      {
        id: "moving",
        position: { epoch: T0, cartographicDegrees: [0, 139, 35, 0] },
        label: { text: "A" },
      },
      {
        id: "cartesian",
        position: { cartesian: [1, 2, 3] },
        label: { text: "A" },
      },
      {
        id: "empty",
        position: { cartographicDegrees: [139, 35, 0] },
        label: {},
      },
      {
        id: "upside down",
        position: { cartographicDegrees: [139, 35, 0] },
        label: { text: "A", verticalOrigin: "UNDER" },
      },
      {
        id: "relative",
        position: { cartographicDegrees: [139, 35, 0] },
        label: { text: "A", font: "1.5em serif" },
      },
      {
        id: "blinking",
        position: { cartographicDegrees: [139, 35, 0] },
        label: {
          text: "A",
          fillColor: { rgba: [T0, 0, 255, 0, 255, T1, 255, 0, 0, 255] },
        },
      },
    ]);

    expect(groups).toHaveLength(0);
    expect(Object.fromEntries(skipped)).toEqual({
      "label without a position": 1,
      "label position that is sampled or not cartographic": 2,
      "label without a constant text": 1,
      "label verticalOrigin of this form": 1,
      "label font of this form": 1,
      "label fillColor that is sampled": 1,
    });
  });

  it("reads a point with its size and color", () => {
    const { groups, bounds } = parseCZML([
      {
        id: "stop",
        availability: `${T0}/${T1}`,
        position: { cartographicDegrees: [139.5, 35.5, 20] },
        point: { pixelSize: 12, color: { rgba: [255, 0, 0, 128] } },
      },
      {
        id: "plain",
        position: { cartographicDegrees: [139.6, 35.6, 0] },
        point: {},
      },
    ]);

    expect(bounds).toEqual({
      west: 139.5,
      south: 35.5,
      east: 139.6,
      north: 35.6,
    });
    expect(groups).toHaveLength(1);
    const group = ofKind(groups[0], "point");
    expect([...group.size]).toEqual([12, 1]);
    expect([...group.color]).toEqual([1, 0, 0, 1, 1, 1]);
    expect(group.opacity[0]).toBeCloseTo(128 / 255);
    expect(group.opacity[1]).toBe(1);
    expect(group.translucent).toBe(true);
    expect([...(group.availability ?? [])]).toEqual([
      Date.parse(T0),
      Date.parse(T1),
      -Infinity,
      Infinity,
    ]);
    expect(group.geojson.features[0]).toEqual({
      type: "Feature",
      properties: { id: "stop", index: 0 },
      geometry: { type: "Point", coordinates: [139.5, 35.5, 20] },
    });
  });

  it("reads a billboard with its image, scale, offset, origin, rotation and color", () => {
    const { groups } = parseCZML(
      [
        {
          id: "pin",
          position: { cartographicDegrees: [139.5, 35.5, 20] },
          billboard: {
            image: { uri: "pin.png" },
            scale: 0.5,
            pixelOffset: { cartesian2: [0, -8] },
            horizontalOrigin: "LEFT",
            verticalOrigin: "BOTTOM",
            rotation: Math.PI / 2,
            color: { rgba: [0, 255, 0, 255] },
          },
        },
      ],
      BASE,
    );

    const group = ofKind(groups[0], "billboard");
    expect(group.sizeInMeters).toBe(false);
    expect(group.image).toEqual(["https://example/docs/pin.png"]);
    expect([...group.scale]).toEqual([0.5]);
    expect([...group.offset]).toEqual([0, -8]);
    expect(group.anchor).toEqual(["bottom-left"]);
    expect([...group.rotation]).toEqual([-90]);
    expect([...group.color]).toEqual([0, 1, 0]);
    expect([...group.opacity]).toEqual([1]);
  });

  it("gives a billboard CZML's defaults and groups billboards by sizeInMeters", () => {
    const billboard = (id: string, billboard: object): CZMLPacket => ({
      id,
      position: { cartographicDegrees: [139, 35, 0] },
      billboard: { image: `${id}.png`, ...billboard },
    });
    const { groups } = parseCZML(
      [
        billboard("a", {}),
        billboard("b", { sizeInMeters: true }),
        billboard("c", {}),
      ],
      BASE,
    );

    expect(groups.map((group) => ofKind(group, "billboard").image)).toEqual([
      ["https://example/docs/a.png", "https://example/docs/c.png"],
      ["https://example/docs/b.png"],
    ]);
    const group = ofKind(groups[0], "billboard");
    expect([...group.scale]).toEqual([1, 1]);
    expect([...group.offset]).toEqual([0, 0, 0, 0]);
    expect(group.anchor).toEqual(["center", "center"]);
    expect([...group.rotation]).toEqual([-0, -0]);
    expect([...group.color]).toEqual([1, 1, 1, 1, 1, 1]);
    expect(ofKind(groups[1], "billboard").sizeInMeters).toBe(true);
  });

  it("leaves out the points and billboards it cannot show", () => {
    const at = { cartographicDegrees: [139, 35, 0] };
    const { groups, skipped } = parseCZML(
      [
        { id: "nowhere", point: {} },
        {
          id: "blinking",
          position: at,
          point: { color: { rgba: [T0, 0, 255, 0, 255, T1, 255, 0, 0, 255] } },
        },
        {
          id: "growing",
          position: at,
          point: { pixelSize: { number: [T0, 1, T1, 10] } },
        },
        { id: "imageless", position: at, billboard: {} },
        {
          id: "stretched",
          position: at,
          billboard: { image: "a.png", width: 32, height: 16 },
        },
        {
          id: "offset in meters",
          position: at,
          billboard: {
            image: "a.png",
            sizeInMeters: true,
            pixelOffset: { cartesian2: [0, 4] },
          },
        },
        {
          id: "upside down",
          position: at,
          billboard: { image: "a.png", verticalOrigin: "UNDER" },
        },
        {
          id: "broken",
          position: at,
          billboard: { image: "http://[" },
        },
      ],
      BASE,
    );

    expect(groups).toHaveLength(0);
    expect(Object.fromEntries(skipped)).toEqual({
      "point without a position": 1,
      "point color that is sampled": 1,
      "point pixelSize that is sampled": 1,
      "billboard without a constant image": 1,
      "billboard width or height": 1,
      "billboard pixelOffset with sizeInMeters": 1,
      "billboard verticalOrigin of this form": 1,
      "billboard image that is not a URL": 1,
    });
    expect(
      parseCZML([{ position: at, billboard: { image: "a.png" } }]).skipped,
    ).toEqual(new Map([["billboard image that is not a URL", 1]]));
  });

  it("spans the availabilities with the clock of a document that has none", () => {
    const line = (id: string, availability?: string): CZMLPacket => ({
      id,
      availability,
      polyline: {
        positions: { cartographicDegrees: [139, 35, 70, 140, 36, 72] },
      },
    });

    const { clock } = parseCZML([
      { id: "document", version: "1.0" },
      line("late", `${T1}/2011-03-04T02:00:00+09:00`),
      line("early", `${T0}/${T1}`),
      line("always"),
    ]);
    expect(clock.interval).toEqual({
      start: new Date(T0),
      stop: new Date("2011-03-04T02:00:00+09:00"),
    });

    expect(
      parseCZML([DOCUMENT, line("early", `${T0}/${T1}`)]).clock.interval?.start,
    ).toEqual(new Date("2022-11-25T08:00:00+09:00"));
    expect(parseCZML([line("always")]).clock.interval).toBeUndefined();
  });
});
