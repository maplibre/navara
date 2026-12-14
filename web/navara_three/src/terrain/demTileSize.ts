/**
 * Width in pixels of a decoded raster-DEM tile (square RGBA), which the
 * worker meshes as a `width + 1` Martini grid.
 *
 * Taken from the image rather than the source's `tileSize`, which in the
 * MapLibre spec is the size a tile is displayed at (it picks the tile level),
 * not the size of its image: a style may serve 256 px DEM images with
 * `tileSize: 1024`, as the MapLibre render tests
 * `terrain/tile-transparency-overlap-fill` and `-line` do. Sizing the grid
 * from `tileSize` there built a 1025² grid over a 256² image, which read past
 * its pixels and aborted the worker. maplibre-gl-js likewise sizes the DEM
 * from the image, as do the engine's own DEM readers (`nodata_system.rs`,
 * `navara_wasm_api`'s `decode_dem_grid`).
 *
 * @param rgba - Decoded RGBA pixels of the tile
 * @returns The tile width
 * @throws When the pixels are not a square image with a power-of-two width,
 *   which Martini cannot mesh
 */
export function demTileSize(rgba: Uint8Array): number {
  const width = Math.round(Math.sqrt(rgba.length / 4));
  if (
    width === 0 ||
    width * width * 4 !== rgba.length ||
    (width & (width - 1)) !== 0
  ) {
    throw new Error(
      `A raster DEM tile must be a square RGBA image with a power-of-two width, got ${rgba.length} bytes`,
    );
  }
  return width;
}
