/**
 * Width of draped (clamp-to-ground) lines in the vector bake.
 *
 * A line's width is in CSS pixels at the view's zoom, as MapLibre's
 * `line-width`: a terrain tile spans `512 · 2^zoom · mercatorWidth` pixels of
 * a MapLibre world 512 pixels wide at zoom 0, and its drape render target
 * spans `size` texels, so one pixel of width is `size / (512 · 2^zoom ·
 * mercatorWidth)` texels. Every terrain tile then draws a line at the same
 * width on the ground, whichever level the terrain picked for it.
 *
 * The zoom is quantized to {@link DRAPE_LINE_ZOOM_STEP}: a tile re-bakes its
 * lines only when the quantized zoom changes. It changes once the zoom is more
 * than half a step and {@link DRAPE_LINE_ZOOM_HYSTERESIS} away, so a zoom
 * wavering around a rounding boundary does not re-bake every frame, and a line
 * is drawn up to `2^(STEP / 2 + HYSTERESIS)` (about 23%) wider or narrower than
 * its width.
 *
 * A line thinner than one drape texel is drawn one texel wide and fades by
 * its width instead (see `flatPolyline.vert.glsl`), as a coverage sample
 * would miss most of it.
 */

/** Zoom step at which draped lines are baked again. */
export const DRAPE_LINE_ZOOM_STEP = 0.5;

/** How far past a rounding boundary the zoom must move before the quantized
 * zoom follows it. */
export const DRAPE_LINE_ZOOM_HYSTERESIS = 0.05;

/** World width in pixels at zoom 0 of the zoom a line's width refers to
 * (MapLibre's 512-pixel tiles). */
const WORLD_PIXELS_AT_ZOOM_0 = 512;

/**
 * Drape texels per pixel of line width for the bake being drawn. The
 * compositor sets it before each vector bake, and every flat polyline material
 * shares it, so a bake needs no per-material update.
 */
export const DRAPE_TEXELS_PER_PIXEL_UNIFORM = { value: 1 };

/** The zoom a draped line is baked at, `zoom` rounded to the nearest step. */
export function quantizeDrapeLineZoom(zoom: number): number {
  return Math.round(zoom / DRAPE_LINE_ZOOM_STEP) * DRAPE_LINE_ZOOM_STEP;
}

/** The quantized zoom to bake at next: `current` while `zoom` stays within
 * half a step and the hysteresis of it, `zoom` quantized otherwise. */
export function nextDrapeLineZoom(
  current: number | undefined,
  zoom: number,
): number {
  if (
    current !== undefined &&
    Math.abs(zoom - current) <=
      DRAPE_LINE_ZOOM_STEP / 2 + DRAPE_LINE_ZOOM_HYSTERESIS
  ) {
    return current;
  }
  return quantizeDrapeLineZoom(zoom);
}

/**
 * Width of a terrain tile as a fraction of the world's width (Mercator x and
 * longitude alike). A Geographic tiling has two root tiles side by side.
 */
export function terrainTileMercatorWidth(
  level: number,
  geographicTiling: boolean,
): number {
  return 2 ** -(level + (geographicTiling ? 1 : 0));
}

/** Drape texels per pixel of line width on a terrain tile `mercatorWidth`
 * wide, for a render target `size` texels across at `zoom`. */
export function drapeTexelsPerPixel(
  size: number,
  zoom: number,
  mercatorWidth: number,
): number {
  return size / (WORLD_PIXELS_AT_ZOOM_0 * 2 ** zoom * mercatorWidth);
}
