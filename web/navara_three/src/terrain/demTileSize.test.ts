import { describe, expect, it } from "vitest";

import { demTileSize } from "./demTileSize";

const rgba = (width: number, height = width) =>
  new Uint8Array(width * height * 4);

describe("demTileSize", () => {
  it("returns the width of the image, whatever tileSize the source declares", () => {
    // MapLibre's terrain/tile-transparency-overlap-* serve this size with
    // `tileSize: 1024`.
    expect(demTileSize(rgba(256))).toBe(256);
    expect(demTileSize(rgba(512))).toBe(512);
  });

  it("rejects pixels Martini cannot mesh", () => {
    expect(() => demTileSize(new Uint8Array(0))).toThrow();
    // Not square.
    expect(() => demTileSize(rgba(256, 128))).toThrow();
    // Square, but not a power of two.
    expect(() => demTileSize(rgba(300))).toThrow();
    // Not whole RGBA pixels.
    expect(() => demTileSize(new Uint8Array(256 * 256 * 4 + 1))).toThrow();
  });
});
