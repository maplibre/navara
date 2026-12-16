# Where the standard specifications live

Sources for `ref: <URL>` and for oracle data. A spec missing
here is still a standard spec: find its text, a sample corpus and a
reference implementation (the library other engines read it with), and add
its row in the change that first needs it. Link a section anchor when one
exists. Pin corpus URLs to a commit SHA in tests, not to a branch. When a
spec ships JSON schemas, read them as well: they state rules the prose
omits (3D Tiles allows `extensions` / `extras` on every object).

| Spec | Text | Sample corpus / reference implementation |
| --- | --- | --- |
| 3D Tiles 1.0 / 1.1 | https://github.com/CesiumGS/3d-tiles/tree/main/specification (schemas: `specification/schema/`; extensions: https://github.com/CesiumGS/3d-tiles/tree/main/extensions) | https://github.com/CesiumGS/cesium/tree/main/Specs/Data/Cesium3DTiles, https://github.com/CesiumGS/3d-tiles-samples |
| glTF 2.0 | https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html | Khronos and ratified extensions: https://github.com/KhronosGroup/glTF/tree/main/extensions |
| `EXT_mesh_features` | https://github.com/CesiumGS/glTF/tree/proposal-EXT_mesh_features/extensions/2.0/Vendor/EXT_mesh_features (not on KhronosGroup `main`) | CesiumJS |
| `EXT_structural_metadata` | https://github.com/CesiumGS/glTF/tree/proposal-EXT_structural_metadata/extensions/2.0/Vendor/EXT_structural_metadata (not on KhronosGroup `main`) | CesiumJS |
| Quantized-mesh terrain | https://github.com/CesiumGS/quantized-mesh | CesiumJS |
| Mapbox Vector Tile 2.1 | https://github.com/mapbox/vector-tile-spec/tree/master/2.1 | — |
| PMTiles v3 | https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md | — |
| MapLibre Style Spec | https://maplibre.org/maplibre-style-spec/ | `@maplibre/maplibre-gl-style-spec` (expressions); render tests: https://github.com/maplibre/maplibre-gl-js/tree/main/test/integration/render/tests |
| TileJSON 3.0 | https://github.com/mapbox/tilejson-spec/tree/master/3.0.0 | — |
| MapLibre GL JS scroll and pinch zoom | No spec text: the handlers are the reference, https://github.com/maplibre/maplibre-gl-js/blob/v6.20.0/src/ui/handler/scroll_zoom.ts (one scroll step scales the distance by at most `maxScalePerFrame` = 2) | maplibre-gl-js |
| GeoJSON | https://datatracker.ietf.org/doc/html/rfc7946 | — |
| geojson-vt (how MapLibre's `geojson` source tiles: clipping, `buffer`, drilling down) | No text apart from the code; cite a release tag, e.g. https://github.com/maplibre/geojson-vt/blob/v7.0.1/src/clip.ts | geojson-vt itself; fixtures: https://github.com/maplibre/geojson-vt/tree/v7.0.1/test/fixtures |
| WGS84 geodesy | Karney, "Algorithms for geodesics" (2013), https://doi.org/10.1007/s00190-012-0578-z | GeographicLib (https://geographiclib.sourceforge.io/; `pip install geographiclib` computes reference values by hand; a committed test that runs it makes it a dependency, which the user decides first by navara-engine-dev `references/dependencies.md`), test set https://doi.org/10.5281/zenodo.32156 |
| CF Conventions 1.11 (netCDF metadata: time units §4.4, missing data §2.5.1, dimensions §2.4) | https://cfconventions.org/Data/cf-conventions/cf-conventions-1.11/cf-conventions.html | `netCDF4-python` / `xarray` (decoding of times and missing values); example files: https://www.unidata.ucar.edu/software/netcdf/examples/files.html |
| netCDF classic format (CDF-1, CDF-2, CDF-5) and default fill values | https://docs.unidata.ucar.edu/netcdf-c/current/file_format_specifications.html | `netcdf-c` (`ncdump`), `scipy.io.netcdf_file` |
| UGRID 1.0 (unstructured meshes in netCDF) | https://ugrid-conventions.github.io/ugrid-conventions/ | `xugrid`, `gridded`; samples: https://github.com/Deltares/xugrid/tree/main/tests |
| CZML | https://github.com/AnalyticalGraphicsInc/czml-writer/wiki/CZML-Guide (packets: `wiki/Packet`, positions: `wiki/PositionList`, sampled values: `wiki/InterpolatableProperty`, `wiki/Position`, `wiki/Model`) | CesiumJS `CzmlDataSource`, `SampledProperty` / `SampledPositionProperty` (https://github.com/CesiumGS/cesium/tree/main/packages/engine/Source/DataSources); samples: https://github.com/CesiumGS/cesium/tree/main/Apps/SampleData |
| OpenGL ES 3.0 (what WebGL 2.0 defines its methods by; blending per draw buffer, §4.1.7) | https://registry.khronos.org/OpenGL/specs/es/3.0/es_spec_3.0.pdf (3.0.6); WebGL 2.0 and its differences from ES 3.0: https://registry.khronos.org/webgl/specs/latest/2.0/ | The browser's driver (SwiftShader, ANGLE): `pnpm -C web/navara_three test:browser` / `test:gpu` (navara-verify `references/test-selection.md`, "GPU checks in Vitest browser mode"); conformance tests: https://github.com/KhronosGroup/WebGL/tree/main/sdk/tests/conformance2 |
| URI references | RFC 3986, https://www.rfc-editor.org/rfc/rfc3986 (§3.1 scheme, §5 resolution) | WHATWG `URL` |

What Navara supports of each is in the docs support tables; those, not this
list, decide a test's expectation.
