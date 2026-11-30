import { afterEach, describe, expect, it, vi } from "vitest";

import { Color } from "./Color";

const expectSameColor = (actual: Color, expected: Color) => {
  expect(actual.toArray()).toEqual(expected.toArray());
  expect(actual.toHex()).toBe(expected.toHex());
};

describe("Color constructor", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates white without arguments", () => {
    const color = new Color();
    expect(color.toArray()).toEqual([1, 1, 1]);
    expect(color.toHex()).toBe(0xffffff);
  });

  it.each([
    [0, 0, 0],
    [1, 0, 0],
    [0.2, 0.5, 0.8],
    [1, 1, 1],
  ])("takes r, g, b as setRGB(%f, %f, %f)", (r, g, b) => {
    expectSameColor(new Color(r, g, b), new Color().setRGB(r, g, b));
  });

  it("takes black as r, g, b instead of falling back to white", () => {
    expect(new Color(0, 0, 0).toHex()).toBe(0x000000);
  });

  it.each([0x000000, 0x000001, 0xff8000, 0x123456, 0xffffff])(
    "takes a hex number as setHex(%i)",
    (hex) => {
      expectSameColor(new Color(hex), new Color().setHex(hex));
      expect(new Color(hex).toHex()).toBe(hex);
    },
  );

  it.each([
    "#ff8000",
    "#f00",
    "rgb(0, 255, 0)",
    "hsl(240, 100%, 50%)",
    "coral",
    "black",
  ])("takes a CSS string as setStyle(%s)", (style) => {
    expectSameColor(new Color(style), new Color().setStyle(style));
  });

  it("treats an unknown CSS string as setStyle does: warns and stays white", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fromConstructor = new Color("not-a-color");
    expect(warn).toHaveBeenCalled();
    expectSameColor(fromConstructor, new Color().setStyle("not-a-color"));
    expect(fromConstructor.toHex()).toBe(0xffffff);
  });

  it("throws on calls that match no form", () => {
    // @ts-expect-error two components
    expect(() => new Color(0, 0)).toThrow(TypeError);
    // @ts-expect-error four components
    expect(() => new Color(0, 0, 0, 1)).toThrow(TypeError);
    // @ts-expect-error a string among the components
    expect(() => new Color("0", 0, 0)).toThrow(TypeError);
    // @ts-expect-error undefined is not a color
    expect(() => new Color(undefined)).toThrow(TypeError);
    // @ts-expect-error null is not a color
    expect(() => new Color(null)).toThrow(TypeError);
    // @ts-expect-error an array is not a color
    expect(() => new Color([0, 0, 0])).toThrow(TypeError);
  });

  it("throws on non-finite numbers", () => {
    expect(() => new Color(NaN, 0, 0)).toThrow(TypeError);
    expect(() => new Color(0, 0, Infinity)).toThrow(TypeError);
    expect(() => new Color(NaN)).toThrow(TypeError);
  });

  it.each([0.5, 1.5, -1, 0x1000000])(
    "throws on a hex number that is not an integer in 0..0xffffff (%f)",
    (hex) => {
      expect(() => new Color(hex)).toThrow(TypeError);
    },
  );

  it("points to clone() when given a Color", () => {
    const color = new Color(0xff0000);
    // @ts-expect-error a Color is not a constructor argument
    expect(() => new Color(color)).toThrow(/color\.clone\(\)/);
  });

  it("names the arguments it got in the error", () => {
    // @ts-expect-error two components
    expect(() => new Color(0.5, 1)).toThrow(/Color.*\(0\.5, 1\)/);
    expect(() => new Color(NaN, 0, 0)).toThrow(/\(NaN, 0, 0\)/);
  });
});
