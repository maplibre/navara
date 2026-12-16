---
title: Converting Data
description: Writing the Zarr group TimeSeriesFloodMeshDesc reads from flood simulation output, with the navara-flood-zarr command or the convert API.
sidebar:
  order: 4
since: 0.3.2
---

The `@navaramap/three-flood-mesh/convert` entry writes the Zarr group this package reads, with a precomputed `signed_distance`. It runs in browsers and Node alike and needs neither `three` nor `@navaramap/three`. The inputs are files read on demand: a browser `File`, or a `{ name, read }` pair. The output is an empty, writable zarrita store, such as a `Map` in the browser or a `FileSystemStore` in Node. The `navara-flood-zarr` command (Node) runs the converters over paths, as a configuration file says (see [The Command](#the-command)). The browser entry `@navaramap/three-flood-mesh` includes neither.

[Preparing Flood Data](../preparing-data/) converts a real dataset of each kind and helps choose the converter.

| Converter         | `"type"`     | `"format"`          | Input                                                                                           |
| ----------------- | ------------ | ------------------- | ----------------------------------------------------------------------------------------------- |
| `convertRasters`  | `"rasters"`  | `"csv"`, `"netcdf"` | Values on a regular grid per time step: CSV files of the wet cells, or a netCDF raster per step |
| `convertMesh`     | `"mesh"`     | `"csv"`, `"netcdf"` | The values on an unstructured mesh per time step, as CSV files or a netCDF file                 |
| `convertPolygons` | `"polygons"` | `"czml"`            | A CZML file of the wet-area outlines per time step                                              |

`"type"` is the shape of the data, which picks the converter, and `"format"` the format it is read from, by default the one the extension of the input names (`.csv` or `.txt` for CSV, `.nc`, `.nc4`, `.cdf`, `.grd` or `.sww` for netCDF, and `.czml` or `.json` for CZML).

Each converter's options are listed in [Converters](../api/converters/).

Each resolves to what it wrote (`FloodZarrInfo`): the grid size, the frames kept, the cells ever wet, and `textureBytes`, the GPU memory a viewer needs for the water surface and for each stored property while shown (see [GPU Memory](../how-it-works/#gpu-memory)).

## Heights

`loadTimeSeriesFlood` takes heights above the WGS84 ellipsoid. A `VerticalDatum` converts the input heights to them by adding its height above the ellipsoid, which the converter samples once, at the center of every cell ever wet. `TileGeoid` reads it from a `raster-dem` source, the way the command samples terrain. `convertRasters` and `convertMesh`, from CSV and netCDF alike, default to orthometric heights over EGM2008 (`Egm2008Geoid`), as in Japanese simulation outputs, and `convertPolygons` to the ellipsoid (`Ellipsoid`), as in CZML. In Node, the EGM2008 tiles are read with the optional peer dependency `sharp`. A browser decodes them itself.

Given the ground height, a converter stores it as the `ground` property, in the same datum as the levels, and names it in the group's `ground` attribute, so `loadTimeSeriesFlood` derives `depth` from it. Given the sea level too (`seaLevel`), the converter stores `depth` itself, on land only unless `seaDepth` asks for the depth above the sea surface on the sea, as a tsunami's depth on land needs (see [Converters](../api/converters/#common-options)).

Data without the ground height, such as a CZML whose vertices carry only the water surface, can sample it from terrain (`terrain`, for `convertRasters` and `convertPolygons`). The terrain is a `raster-dem` source shaped like the one `addSource` takes, of heights above the ellipsoid, whose decoder may also be given by name, which only the converters read; or a `TerrainSampler`. The converter samples it once, at the center of every cell ever wet, and stores the heights. A `raster-dem` source is sampled as `sampleTerrainMostDetailed` of `@navaramap/three` does, with the engine's WASM, in a browser and in Node, where `ThreeView` does not run; Node decodes the tiles with `sharp`. Without a `maxZoom`, it is read from zoom 20 down to the zoom the server has, and each zoom it lacks costs a request per tile, so give the `maxZoom` its tiles stop at. A `TerrainSampler` has the shape of `sampleTerrainMostDetailed`, so with a `ThreeView`, `(positions) => view.sampleTerrainMostDetailed(terrainSource, positions)` samples the terrain the view shows, as long as no terrain layer exaggerates it. The terrain is not the ground the simulation ran on, so where the water is shallow, its difference from that ground outweighs the depth: a cell can be wet with its water surface below the terrain, and its depth is then 0.

Coordinates in a projection are converted with a `Projection` (`projection`). `PlaneRectangular` is the Japan Plane Rectangular Coordinate System of JGD2011 (EPSG:6669 to EPSG:6687), which takes each pair as easting and northing: the survey's Y column, then its X column.

## The Command

The command takes one argument, a configuration file holding the options of a converter (`ConvertConfig`) with its `"type"`, and `"format"` where the extension does not tell it. Paths and glob patterns are relative to the file. A JSON file covers the common case. A JavaScript module default-exporting the same object may also hold a `properties` callback, a `VerticalDatum` and a `Projection` instance.

The configuration writes some options differently from the API:

- `interval`: seconds, or a duration such as `"30m"` or `"1h"`.
- `maxLevelError` and `maxErrorShare` (default `0.01`): the fields of `tolerance`.
- `properties`: maps each name to its source name, or to its `source`, `precision`, `units` and `label`.
- `datum`: `"egm2008"`, `"ellipsoid"` or the path of a module default-exporting a `VerticalDatum`.
- `terrain`: a `raster-dem` source shaped like the one `addSource` takes. Its `elevationDecoder` names one of the engine's, such as `"terrarium"` for `ElevationDecoder.terrarium()` (`"japanGSI"`, `"mapbox"` or `"terrarium"`), or gives every field of one. A module may give a `TerrainSampler` instead.
- `projection`: a JGD2011 plane rectangular zone by its EPSG code (`"EPSG:6669"` to `"EPSG:6687"`), or the path of a module default-exporting a `Projection`.
- `timePattern`: the pattern as a string.
- `epoch`: a date string.

It prints what the converter wrote, and replaces the group at `output` only once the conversion succeeds. A directory at `output` that holds a Zarr group (a `zarr.json` or `.zgroup` file) is deleted whole, and any other directory there is refused. A key the converter does not take, at any level of the configuration, is an error that names the nearest valid key. It needs Node 22 or later. The optional peer dependencies are not installed with the package: install `sharp` to convert heights over EGM2008 or to sample terrain, and `h5wasm` to read netCDF-4.

```sh
# With the package installed:
npx navara-flood-zarr flood.json
# Without:
npx -p @navaramap/three-flood-mesh -p sharp navara-flood-zarr flood.json
```

A module that imports from `@navaramap/three-flood-mesh/convert`, such as one exporting a `VerticalDatum`, needs the package installed in the project. Node looks for that import from the module's own directory upward, where a one-off `npx -p` run has not installed it.

```json
{
  "type": "rasters",
  "inputs": ["csv/flood_*m.csv"],
  "output": "flood.zarr",
  "corners": [
    ["west", "south"],
    ["east", "north"]
  ],
  "ground": "ground",
  "depth": "depth",
  "timePattern": "_(\\d+)m\\.csv$",
  "timeUnit": "minutes",
  "epoch": "2026-01-01T00:00:00Z",
  "interval": "30m",
  "maxLevelError": 0.05,
  "properties": {
    "speed": {
      "source": "speed",
      "precision": 0.001,
      "units": "m/s",
      "label": "flow speed"
    }
  }
}
```

A CZML without the ground height, with the ground from [Re:Earth Terrain](https://terrain.reearth.land/)'s Mapbox Terrain-RGB tiles of heights above the ellipsoid:

```json
{
  "type": "polygons",
  "input": "flood-simulation.czml",
  "output": "flood.zarr",
  "terrain": {
    "type": "raster-dem",
    "url": "https://terrain.reearth.land/mapterhorn-egm08/mapbox/ellipsoid/{z}/{x}/{y}.webp",
    "maxZoom": 14,
    "elevationDecoder": "mapbox"
  }
}
```

Cells of a 25 m grid in plane rectangular zone 9, with T.P. heights:

```json
{
  "type": "rasters",
  "inputs": ["result_*.csv"],
  "output": "flood.zarr",
  "center": ["Y", "X"],
  "projection": "EPSG:6677",
  "resolution": 25,
  "level": "level",
  "timePattern": "_(\\d+)\\.csv$",
  "timeUnit": "minutes",
  "epoch": "2024-06-01T00:00:00Z"
}
```

netCDF rasters of a tsunami simulation, storing the flow velocity from its rasters under the names of the flow, from which the flow speed is derived on load:

```json
{
  "type": "rasters",
  "output": "tsunami.zarr",
  "inputs": ["eta/eta_*.nc"],
  "series": { "u": ["u/u_*.nc"], "v": ["v/v_*.nc"] },
  "ground": "bathymetry.nc",
  "groundScale": -1,
  "projection": "EPSG:6674",
  "resolution": 5,
  "timePattern": "_(\\d+)\\.nc$",
  "timeUnit": "seconds",
  "epoch": "2026-01-01T00:00:00Z",
  "interval": 20,
  "properties": { "flow_east": "u", "flow_north": "v" },
  "precision": { "flow_east": 0.01, "flow_north": 0.01 },
  "units": { "flow_east": "m/s", "flow_north": "m/s" }
}
```

### Checking the Group

Before it replaces `output`, the command loads the new group as the viewer would and checks it. It fails, leaving `output` as it was, when the viewer could not show the group on a device profile, or when the data looks wrong:

- `desktop` and `mobile`: the frames and the cells the water reaches, with their neighbors, must fit the textures of the least capable desktops (Windows and macOS) and phones (Android) in [Web3D Survey](https://web3dsurvey.com/webgl2/parameters/MAX_ARRAY_TEXTURE_LAYERS), and the textures must fit 1024 MB and 300 MB of GPU memory. A phone shows at most 255 frames, and loading the group must take at most 300 MB of memory on it (see [Showing the Flood on Phones](#showing-the-flood-on-phones)); a desktop only reports that memory.
- Water below the ground in most of the wet cells, as when the levels and the ground are on different vertical datums or in different units.
- A ground height without any value where the water is.

It also notes, without failing, a group with a ground height but no depth, as when every wet cell lies below `seaLevel` and `seaDepth` leaves the sea without one, and a flow component running against the spreading water, as when a model's axis counts south or west, or the two components are swapped. Water filling ponds uphill, as rain on the grid does, also runs against its spread. Each problem comes with its likely cause, a setting or the source data, and what to try. `--warn-only` reports the problems as warnings and writes the group anyway, and `--profile=desktop` or `--profile=mobile` checks one profile only. `navara-flood-zarr check` runs the same check on a group already written, given its directory or URL.

```sh
npx navara-flood-zarr flood.json --profile=desktop
npx navara-flood-zarr check https://example.com/flood.zarr
```

### Showing the Flood on Phones

A phone closes a page that takes too much memory, without an error. The memory loading a group takes is the most the viewer holds while it reads the arrays, or, once the textures are uploaded, the series it keeps together with those textures, whichever is larger. It grows with the frames, the cells the water reaches, and the flow, and the check reports it on each profile. On an iPhone 12 beside a photorealistic map, a tsunami that took 358 MB showed and one that took over 400 MB closed the page, so the `mobile` profile allows 300 MB.

Thin the frames first. The water surface is interpolated between frames, so fewer of them change the picture least. A 30-minute tsunami kept every 10 s (168 frames) took 709 MB; kept every 30 s (60 frames), it took 257 MB, and side by side the two differed only by a slight shift of the water's edge. Raise `interval` for this. `maxLevelError` keeps the steps the others do not interpolate to, which in a fast tsunami is nearly all of them: at 0.1 m it still kept 164 of 181. Fewer frames also coarsen what is counted over them. The arrival time steps by the interval, and a peak of the speed between two frames is missed.

If that is not enough, convert a copy for phones without the flow, which leaves the flow's arrays out: the same tsunami every 20 s took 374 MB with the flow and 216 MB without, and half the download. The waves then do not drift with the flow, and the speed cannot be colored. A coarser `resolution` comes last. Twice the cell size leaves about a quarter of the nodes, but the shoreline moves by a cell and the small land between buildings merges or disappears.

## Using the API

In Node, through the API, over files:

```typescript
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

import FileSystemStore from "@zarrita/storage/fs";
import {
  convertRasters,
  VerticalDatum,
  type TerrainPosition,
} from "@navaramap/three-flood-mesh/convert";

// Orthometric heights over a geoid 40 m above the ellipsoid.
class ConstantGeoid extends VerticalDatum {
  readonly name = "geoid at 40 m";
  offsets(positions: TerrainPosition[]) {
    return positions.map(() => 40);
  }
}

await convertRasters({
  inputs: ["flood.csv"].map((path) => ({
    name: basename(path),
    read: () => readFile(path),
  })),
  output: new FileSystemStore("flood.zarr"),
  corners: [
    ["west", "south"],
    ["east", "north"],
  ],
  level: "level",
  time: "time",
  datum: new ConstantGeoid(),
  // The name each column is stored under.
  properties: { flow_east: "vx", flow_north: "vy" },
  precision: { flow_east: 0.01, flow_north: 0.01 },
  units: { flow_east: "m/s", flow_north: "m/s" },
});
```

In a browser, from a file the user picked, into memory with the ground from the terrain a `ThreeView` shows, then shown:

```typescript
import { convertPolygons } from "@navaramap/three-flood-mesh/convert";
import { loadTimeSeriesFlood } from "@navaramap/three-flood-mesh";

const store = new Map<string, Uint8Array>();
await convertPolygons({
  input: fileInput.files[0],
  output: store,
  resolution: 25,
  terrain: (positions) =>
    view.sampleTerrainMostDetailed(terrainSource, positions),
  properties: ["depth"],
  precision: { depth: 0.01 },
});
const series = await loadTimeSeriesFlood({ store });
```
