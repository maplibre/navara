import { Color as CoreColor } from "@navaramap/core";
import { NoColorSpace, SRGBColorSpace, Color as ThreeColor } from "three";

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isHex = (value: unknown): value is number =>
  isFiniteNumber(value) &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 0xffffff;

const formatArgument = (value: unknown) =>
  typeof value === "string"
    ? JSON.stringify(value)
    : typeof value === "object" && value !== null
      ? Object.prototype.toString.call(value)
      : String(value);

/**
 * Class representing a color.
 * This class assumes that the specified color represents the sRGB color space.
 *
 * ```
 * const red = new Color(1.0, 0.0, 0.0);
 * const green = new Color(0x00ff00);
 * const blue = new Color("#0000ff");
 * const white = new Color();
 * ```
 *
 * The constructor validates its arguments and throws a `TypeError` for ones
 * that match none of its forms, such as two numbers, a non-finite component or
 * a hex value that is not an integer in 0..0xffffff. The setters do not
 * validate. Unlike three.js `Color`, `new Color(r, g, b)` reads sRGB values.
 */
export class Color implements CoreColor {
  #color = new ThreeColor();

  /**
   * Creates white.
   */
  constructor();
  /**
   * Creates a color from finite RGB values in sRGB color space, then sets it as
   * `setRGB` does.
   * @param r - Red component (0.0 to 1.0)
   * @param g - Green component (0.0 to 1.0)
   * @param b - Blue component (0.0 to 1.0)
   */
  constructor(r: number, g: number, b: number);
  /**
   * Creates a color in sRGB color space from a hexadecimal value (an integer
   * in 0..0xffffff), as `setHex` does, or from a CSS style string, as
   * `setStyle` does.
   * @param hexOrStyle - Hexadecimal color value (e.g., 0xff0000 for red) or CSS color string (e.g., "#ff0000", "rgb(255, 0, 0)", "red")
   */
  // eslint-disable-next-line @typescript-eslint/unified-signatures -- an optional parameter would let `new Color(undefined)` type-check
  constructor(hexOrStyle: number | string);
  constructor(...args: unknown[]) {
    const [a, b, c] = args;
    if (args.length === 1 && typeof a === "string") {
      this.setStyle(a);
    } else if (args.length === 1 && isHex(a)) {
      this.setHex(a);
    } else if (
      args.length === 3 &&
      isFiniteNumber(a) &&
      isFiniteNumber(b) &&
      isFiniteNumber(c)
    ) {
      this.setRGB(a, b, c);
    } else if (args.length === 1 && a instanceof Color) {
      throw new TypeError(
        "Color: the constructor does not take a Color, use color.clone() to copy one",
      );
    } else if (args.length !== 0) {
      throw new TypeError(
        `Color: expected no arguments, (r, g, b) with finite numbers, (hex) as an integer in 0..0xffffff, or (style), got (${args.map(formatArgument).join(", ")})`,
      );
    }
  }

  /**
   * Sets the color using RGB values in sRGB color space.
   * @param r - Red component (0.0 to 1.0)
   * @param g - Green component (0.0 to 1.0)
   * @param b - Blue component (0.0 to 1.0)
   * @returns This color instance for chaining
   */
  setRGB(r: number, g: number, b: number) {
    this.#color.setRGB(r, g, b, SRGBColorSpace);
    return this;
  }

  /**
   * Sets the color using RGB values in linear color space (no gamma correction).
   * @param r - Red component (0.0 to 1.0)
   * @param g - Green component (0.0 to 1.0)
   * @param b - Blue component (0.0 to 1.0)
   * @returns This color instance for chaining
   */
  setRGBLinear(r: number, g: number, b: number) {
    this.#color.setRGB(r, g, b, NoColorSpace);
    return this;
  }

  /**
   * Sets the color from a hexadecimal value in sRGB color space.
   * @param hex - Hexadecimal color value (e.g., 0xff0000 for red)
   * @returns This color instance for chaining
   */
  setHex(hex: number) {
    this.#color.setHex(hex, SRGBColorSpace);
    return this;
  }

  /**
   * Sets the color from a CSS style string in sRGB color space.
   * @param style - CSS color string (e.g., "#ff0000", "rgb(255, 0, 0)", "red")
   * @returns This color instance for chaining
   */
  setStyle(style: string) {
    this.#color.setStyle(style, SRGBColorSpace);
    return this;
  }

  /**
   * Copies this color's values to another Color instance.
   * @param color - Target color to copy values into
   * @returns The target color with copied values
   */
  copy(color: Color) {
    color.#color = this.#color.clone();
    return color as this;
  }

  /**
   * Creates a new Color instance with the same values.
   * @returns A new Color instance
   */
  clone() {
    return this.copy(new Color());
  }

  /**
   * Returns the color as an RGB array.
   * @returns Tuple of [red, green, blue] values (0.0 to 1.0)
   */
  toArray(): [r: number, g: number, b: number] {
    return this.#color.toArray() as [r: number, g: number, b: number];
  }

  /**
   * Converts the color from linear to sRGB color space.
   * @returns A new Color instance in sRGB color space
   */
  srgb() {
    const copy = new Color();
    copy.#color = new ThreeColor().copyLinearToSRGB(this.#color);
    return copy as this;
  }

  /**
   * Returns the color as a hexadecimal number.
   * @returns Hexadecimal color value (e.g., 0xff0000 for red)
   */
  toHex(): number {
    return this.#color.getHex();
  }

  /**
   * Gets the underlying Three.js Color instance.
   */
  get raw() {
    return this.#color;
  }
}
