/**
 * `?case=row-edge`: caps of draped lines ending just south of a WebMercator
 * tile row edge (the red line) on Geographic (quantized-mesh) terrain, where
 * one terrain tile drapes the vector tiles on both sides of the edge.
 *
 * Each column is a 100 px line with round caps running north and ending 15,
 * 25 and 35 px south of the edge, so its cap (50 px) reaches over it. The
 * west group's layer also has a non-draped tiled polygon appearance and keeps
 * the 1/64 clip buffer, so the tile north of the edge holds none of these
 * ends: only the tile south of it draws their caps, and they must not be cut
 * at the edge. The east group's layer drapes only, with the 1/4 buffer.
 * Each layer also has a short line far north in the tile north of the edge,
 * out of view: a tile with no data of a layer is drawn from a coarser
 * ancestor, whose wider buffer would hold the ends.
 *
 * Each group sits in the middle of its own z12 tile column, so no column
 * edge runs along a line at any viewport: a line of the west group along a
 * column edge, within its half width but beyond the 1/64 buffer, would have
 * its side cut there.
 */
import ThreeView, { Color } from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";

import { TERRAIN_DATASETS } from "../../../helpers/constants";

const view = new ThreeView<DefaultDescriptions>();
view.addPlugin(new DefaultPlugin());
await view.init();

const terrain = view.addSource({
  type: "quantized-mesh",
  url: TERRAIN_DATASETS.reearthQuantizedMesh.url,
  maxZoom: 18,
});
view.addLayer({ type: "terrain", source: terrain });
view.globe.color = new Color().setStyle("#ffffff");

// The north edge of WebMercator z12 row 1616, an edge down to z8.
const ROW = 1616;
const rowNorthLat = (row: number) =>
  (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / 4096))) * 180) / Math.PI;
const edgeLat = rowNorthLat(ROW);
// The edge between z12 columns 3637 and 3638.
const COLUMN = 360 / 4096;
const lng0 = (3638 * 360) / 4096 - 180;
const HEIGHT = 12_000;
const FOV = 50;
const metersPerPx =
  (2 * HEIGHT * Math.tan(((FOV / 2) * Math.PI) / 180)) /
  view.canvas.clientHeight;
const latPerPx = metersPerPx / 111_320;
const lngPerPx = latPerPx / Math.cos((edgeLat * Math.PI) / 180);

view.setCamera({
  lng: lng0,
  lat: edgeLat,
  height: HEIGHT,
  heading: 0,
  pitch: -90,
  roll: 0,
  fov: FOV,
});

/** Distances of the line ends south of the edge, in px. */
const DISTANCES = [15, 25, 35];
/** Lines 200 px long, one per distance, 0.28 of a column apart around the
 * middle of the column `center` columns east of the camera, and a short line
 * near the north edge of the tile north of the edge. */
const lines = (center: number): GeoJSON.FeatureCollection => {
  const lng = (offset: number) => lng0 + (center + offset) * COLUMN;
  const line = (
    properties: GeoJSON.GeoJsonProperties,
    from: number[],
    to: number[],
  ): GeoJSON.Feature => ({
    type: "Feature",
    properties,
    geometry: { type: "LineString", coordinates: [from, to] },
  });
  const farNorth = edgeLat + 0.95 * (rowNorthLat(ROW - 1) - edgeLat);
  return {
    type: "FeatureCollection",
    features: [
      ...DISTANCES.map((d, i) =>
        line(
          { d },
          [lng((i - 1) * 0.28), edgeLat - (d + 200) * latPerPx],
          [lng((i - 1) * 0.28), edgeLat - d * latPerPx],
        ),
      ),
      line({ d: "far-north" }, [lng(-0.1), farNorth], [lng(0.1), farNorth]),
    ],
  };
};
const polyline = {
  color: new Color().setStyle("#000000"),
  width: 100,
  cap: "round" as const,
  clampToGround: true,
};
view.addLayer({
  type: "vector",
  source: view.addSource({ type: "geojson", data: lines(-0.5) }),
  polyline,
  polygon: { tiled: true, clampToGround: false, color: new Color(0xff00ff) },
});
view.addLayer({
  type: "vector",
  source: view.addSource({ type: "geojson", data: lines(0.5) }),
  polyline,
});

const edge = view.addSource({
  type: "geojson",
  data: {
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: [
        [lng0 - 700 * lngPerPx, edgeLat],
        [lng0 + 700 * lngPerPx, edgeLat],
      ],
    },
  },
});
view.addLayer({
  type: "vector",
  source: edge,
  polyline: {
    color: new Color().setStyle("#ff0000"),
    width: 1,
    clampToGround: true,
  },
});
