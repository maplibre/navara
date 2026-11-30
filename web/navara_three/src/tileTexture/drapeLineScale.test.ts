import { describe, expect, it } from "vitest";

import {
  drapeTexelsPerPixel,
  nextDrapeLineZoom,
  quantizeDrapeLineZoom,
  terrainTileMercatorWidth,
} from "./drapeLineScale";

describe("drapeTexelsPerPixel", () => {
  it("maps a pixel to a texel on a WebMercator tile at the view's zoom", () => {
    expect(
      drapeTexelsPerPixel(512, 12, terrainTileMercatorWidth(12, false)),
    ).toBe(1);
  });

  it("follows the terrain level the view picked", () => {
    // A coarser tile is larger on screen: fewer texels per pixel.
    expect(
      drapeTexelsPerPixel(512, 12, terrainTileMercatorWidth(11, false)),
    ).toBe(0.5);
    expect(
      drapeTexelsPerPixel(512, 12, terrainTileMercatorWidth(9, false)),
    ).toBe(0.125);
    expect(
      drapeTexelsPerPixel(512, 12, terrainTileMercatorWidth(13, false)),
    ).toBe(2);
  });

  it("follows the zoom between levels", () => {
    expect(
      drapeTexelsPerPixel(512, 12.5, terrainTileMercatorWidth(12, false)),
    ).toBeCloseTo(2 ** -0.5);
  });

  it("scales with the render target's size", () => {
    expect(
      drapeTexelsPerPixel(1024, 12, terrainTileMercatorWidth(12, false)),
    ).toBe(2);
  });

  it("takes a Geographic tile as half as wide as the WebMercator one of its level", () => {
    expect(terrainTileMercatorWidth(0, true)).toBe(0.5);
    expect(
      drapeTexelsPerPixel(512, 12, terrainTileMercatorWidth(11, true)),
    ).toBe(1);
  });
});

describe("quantizeDrapeLineZoom", () => {
  it("rounds to the nearest half zoom", () => {
    expect(quantizeDrapeLineZoom(12)).toBe(12);
    expect(quantizeDrapeLineZoom(12.2)).toBe(12);
    expect(quantizeDrapeLineZoom(12.3)).toBe(12.5);
    expect(quantizeDrapeLineZoom(12.74)).toBe(12.5);
    expect(quantizeDrapeLineZoom(12.76)).toBe(13);
  });
});

describe("nextDrapeLineZoom", () => {
  it("quantizes the first zoom", () => {
    expect(nextDrapeLineZoom(undefined, 12.3)).toBe(12.5);
  });

  it("keeps the step until the zoom is past its boundary by the hysteresis", () => {
    expect(nextDrapeLineZoom(12, 12.26)).toBe(12);
    expect(nextDrapeLineZoom(12, 12.29)).toBe(12);
    expect(nextDrapeLineZoom(12, 12.31)).toBe(12.5);
    expect(nextDrapeLineZoom(12.5, 12.24)).toBe(12.5);
    expect(nextDrapeLineZoom(12.5, 12.19)).toBe(12);
  });

  it("jumps to the zoom's own step on a large change", () => {
    expect(nextDrapeLineZoom(12, 14.1)).toBe(14);
  });
});
