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

describe("parseCZML moving packets", () => {
  const T2 = "2011-03-04T01:00:00+09:00";
  const ms = (iso: string) => Date.parse(iso);

  it("reads a sampled position with ISO times or seconds from its epoch", () => {
    const { moving, groups, skipped } = parseCZML(
      [
        {
          id: "iso",
          position: {
            cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 10],
          },
          point: { pixelSize: 6, color: { rgba: [255, 0, 0, 255] } },
        },
        {
          id: "epoch",
          position: {
            epoch: T0,
            cartographicRadians: [0, Math.PI / 2, 0, 5, 60, Math.PI, 0, 5],
          },
          point: { pixelSize: 6 },
        },
      ],
      BASE,
    );

    expect(groups).toHaveLength(0);
    expect(skipped.size).toBe(0);
    expect(moving).toHaveLength(1);
    const [group] = moving;
    expect(group.ids).toEqual(["iso", "epoch"]);
    expect(group.times).toEqual([
      [ms(T0), ms(T1)],
      [ms(T0), ms(T0) + 60_000],
    ]);
    expect(group.positions[0]).toEqual([139, 35, 0, 140, 36, 10]);
    expect(group.positions[1]).toEqual([90, 0, 5, 180, 0, 5]);
    expect(group.color[0]).toEqual([255, 0, 0, 255]);
    expect(group.model).toEqual([-1, -1]);
    expect(group.pixelSize).toBe(6);
  });

  it("reads LINEAR and LAGRANGE of degree 1 as lines and leaves out other interpolations", () => {
    const at = (position: Record<string, unknown>): CZMLPacket => ({
      id: JSON.stringify(position),
      position: {
        cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0],
        ...position,
      },
      point: {},
    });
    const { moving, skipped } = parseCZML([
      at({}),
      at({ interpolationAlgorithm: "LINEAR" }),
      at({ interpolationAlgorithm: "LAGRANGE" }),
      at({ interpolationAlgorithm: "LAGRANGE", interpolationDegree: 1 }),
      at({ interpolationAlgorithm: "LAGRANGE", interpolationDegree: 5 }),
      at({ interpolationAlgorithm: "HERMITE" }),
      at({ referenceFrame: "INERTIAL" }),
    ]);

    expect(moving[0].ids).toHaveLength(4);
    expect(Object.fromEntries(skipped)).toEqual({
      "point position with LAGRANGE interpolation of degree 5": 1,
      "point position with HERMITE interpolation of degree 1": 1,
      "point position in the INERTIAL frame": 1,
    });
  });

  it("reads a model with its glTF resolved against the document, scale, minimum size and color", () => {
    const model = (gltf: unknown, extra: Record<string, unknown> = {}) => ({
      id: String(gltf),
      position: { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] },
      model: { gltf, ...extra },
    });
    const { moving, skipped } = parseCZML(
      [
        model("ball.glb", { scale: 2, minimumPixelSize: 4 }),
        model("../models/car.glb", { color: { rgba: [0, 255, 0, 255] } }),
        model("https://other.example/bus.glb"),
        model({ uri: "data:model/gltf-binary;base64,AAAA" }),
        model("ball.glb", { scale: 2, minimumPixelSize: 4 }),
        model("http://["),
      ],
      BASE,
    );

    expect(Object.fromEntries(skipped)).toEqual({
      "model gltf that is not a URL": 1,
    });
    const [group] = moving;
    expect(group.models).toEqual([
      { url: "https://example/docs/ball.glb", scale: 2, minimumPixelSize: 4 },
      { url: "https://example/models/car.glb", scale: 1, minimumPixelSize: 0 },
      { url: "https://other.example/bus.glb", scale: 1, minimumPixelSize: 0 },
      {
        url: "data:model/gltf-binary;base64,AAAA",
        scale: 1,
        minimumPixelSize: 0,
      },
    ]);
    expect(group.model).toEqual([0, 1, 2, 3, 0]);
    expect(group.color[1]).toEqual([0, 255, 0, 255]);
    expect(group.pixelSize).toBeUndefined();
  });

  it("reads a negative model minimumPixelSize as 0, which draws the model at its own size", () => {
    const { moving } = parseCZML(
      [
        {
          id: "ball",
          position: { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] },
          model: { gltf: "ball.glb", minimumPixelSize: -4 },
        },
      ],
      BASE,
    );
    expect(moving[0].models[0].minimumPixelSize).toBe(0);
  });

  it("turns a model along its velocity with velocityReference and to the east without an orientation", () => {
    const packet = (id: string, orientation?: unknown): CZMLPacket => ({
      id,
      position: { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] },
      model: { gltf: "ball.glb" },
      orientation,
    });
    const { moving, skipped } = parseCZML(
      [
        packet("velocity", { velocityReference: "#position" }),
        packet("none"),
        packet("empty", { interpolationAlgorithm: "LAGRANGE" }),
        packet("quaternion", { unitQuaternion: [0, 0, 0, 1] }),
      ],
      BASE,
    );

    expect(moving.map((g) => [g.heading, g.ids])).toEqual([
      ["direction", ["velocity"]],
      [90, ["none", "empty", "quaternion"]],
    ]);
    expect(Object.fromEntries(skipped)).toEqual({
      "orientation other than velocityReference": 1,
    });
  });

  it("draws a packet with a model and a point by its model, and keeps a constant-position model left out", () => {
    const { moving, skipped } = parseCZML(
      [
        {
          id: "both",
          position: { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] },
          model: { gltf: "ball.glb" },
          point: {},
        },
        {
          id: "still",
          position: { cartographicDegrees: [139, 35, 0] },
          model: { gltf: "ball.glb" },
        },
        {
          id: "hidden",
          position: { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] },
          model: { gltf: "ball.glb", show: false },
        },
      ],
      BASE,
    );

    expect(moving.flatMap((g) => g.ids)).toEqual(["both"]);
    expect(Object.fromEntries(skipped)).toEqual({
      "point of a packet drawn by its model": 1,
      model: 1,
    });
  });

  it("draws a packet by its point when its model cannot be read", () => {
    const { moving, skipped } = parseCZML(
      [
        {
          id: "sampled-gltf",
          position: { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] },
          model: { gltf: { reference: "other#gltf" } },
          point: { pixelSize: 6 },
        },
      ],
      BASE,
    );

    expect(moving.flatMap((g) => g.ids)).toEqual(["sampled-gltf"]);
    expect(moving[0].models).toEqual([]);
    expect(moving[0].pixelSize).toBe(6);
    expect(Object.fromEntries(skipped)).toEqual({
      "model without a constant gltf": 1,
    });
  });

  it("drops a sample whose value is not a number instead of placing it at 0", () => {
    const { moving } = parseCZML([
      {
        id: "gap",
        position: {
          epoch: T0,
          cartographicDegrees: [0, 139.7, 35.6, 10, 10, null, 35.6, 10],
        },
        point: {},
      },
    ]);
    expect(moving[0].positions[0].slice(3)).toEqual([Number.NaN, 35.6, 10]);
  });

  it("counts a translucent moving color and a sampled cartesian position as left out", () => {
    const at = { cartographicDegrees: [T0, 139, 35, 0, T1, 140, 36, 0] };
    const { moving, skipped } = parseCZML([
      { id: "a", position: at, point: { color: { rgba: [255, 0, 0, 128] } } },
      {
        id: "b",
        position: at,
        model: { gltf: "https://x/b.glb", color: { rgba: [0, 0, 255, 0] } },
      },
      {
        id: "c",
        position: { cartesian: [T0, 1, 2, 3, T1, 4, 5, 6] },
        model: { gltf: "https://x/c.glb" },
      },
    ]);
    expect(moving.flatMap((g) => g.ids)).toEqual(["a", "b"]);
    expect(Object.fromEntries(skipped)).toEqual({
      "moving point color opacity": 1,
      "model color opacity": 1,
      "model position that is not cartographic": 1,
    });
  });

  it("spans the moving packets with the clock and the bounds of a document that has none", () => {
    const { clock, bounds } = parseCZML([
      {
        id: "a",
        availability: `${T1}/${T2}`,
        position: {
          cartographicDegrees: [T0, 139, 35, 0, T2, 140, 36, 0],
        },
        point: {},
      },
    ]);
    expect(clock.interval).toEqual({ start: new Date(T1), stop: new Date(T2) });
    expect(bounds).toEqual({ west: 139, south: 35, east: 140, north: 36 });
  });

  it("spans and bounds only the moving samples it draws, at any sample count", () => {
    const t0 = Date.parse(T0);
    const many = 200_000;
    const long: number[] = [];
    for (let i = 0; i < many; i++) long.push(i, 139 + i * 1e-7, 35, 0);
    const { clock, bounds } = parseCZML([
      {
        id: "long",
        position: { epoch: T0, cartographicDegrees: long },
        point: {},
      },
      {
        id: "gap",
        position: {
          epoch: T0,
          cartographicDegrees: [0, 139.5, 35.5, 0, 1e7, null, 50, 0],
        },
        point: {},
      },
      {
        id: "never",
        availability: "2030-01-01T00:00:00Z/2030-01-02T00:00:00Z",
        position: {
          epoch: T0,
          cartographicDegrees: [0, 139.5, 35.5, 0, 10, 139.6, 35.6, 0],
        },
        point: {},
      },
    ]);
    expect(clock.interval).toEqual({
      start: new Date(t0),
      stop: new Date(t0 + (many - 1) * 1000),
    });
    expect(bounds?.west).toBe(139);
    expect(Number.isFinite(bounds?.east)).toBe(true);
    expect(bounds?.north).toBe(35.6);
  });

  it("spans unsorted moving samples by their earliest and latest time", () => {
    const { clock } = parseCZML([
      {
        id: "backwards",
        position: { cartographicDegrees: [T2, 140, 36, 0, T0, 139, 35, 0] },
        point: {},
      },
    ]);
    expect(clock.interval).toEqual({ start: new Date(T0), stop: new Date(T2) });
  });
});
