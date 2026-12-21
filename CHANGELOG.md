## v0.4.0 - 2026-12-21

### ✨ Highlights

- **Objects that move:** a new descriptor kind, [Motion](https://navara.world/docs/three/core/motion/), moves the instances of other meshes along sampled positions on the GPU, such as people and vehicles, skinned glTF models included. Add one with `view.addMotion()`.
- **Animated styling:** a `FeatureEvaluator` result can carry a [`transition`](https://navara.world/docs/three/api/feature-evaluator/#transition-type), so colors, heights, opacity and more blend on the GPU instead of jumping. It works on polygons, polylines, points, billboards, text and 3D Tiles.
- **CZML:** [CZMLPlugin](https://navara.world/docs/three_plugins/czmlplugin/) plays CZML documents over time. Part of the format is supported.
- **Flood and tsunami simulations:** the new package [`@navaramap/three-flood-mesh`](https://navara.world/docs/three_flood_mesh/about/) plays simulation results as a moving water surface, and converts CSV, netCDF and CZML output for it.
- **Forests and scattered models:** [TreesPlugin](https://navara.world/docs/three_plugins/treesplugin/) and the [`scatter`](https://navara.world/docs/three/material/scatter-material/) material place glTF models over vector tiles. The new package [`@navaramap/scatter-tiles`](https://navara.world/docs/scatter_tiles/about/) builds 3D Tiles and levels of detail for them.
- **More of 3D Tiles:** implicit tiling, instanced models, multiple contents, feature ID textures and [metadata](https://navara.world/docs/three/source/3d-tiles-source/).
- **More of MapLibre Style:** sprites, heatmaps, line gradients, line caps, global state, terrain exaggeration, and paint changes that blend with [`setPaintProperty`](https://navara.world/docs/maplibre_style/about/).
- **Developer tools:** [DevtoolsPlugin](https://navara.world/docs/three_plugins/devtoolsplugin/) shows a profiler, a layer inspector and a camera panel. [MaterialSchemaPlugin](https://navara.world/docs/three_plugins/materialschemaplugin/) and the new package `@navaramap/material-schema` describe layer styles as JSON for a style editor.
- **Faster depth:** the view renders with a reversed-Z depth buffer by default, so the GPU can skip hidden fragments.

This release has 5 breaking changes, marked **BREAKING** below with what to change. It requires three 0.187.0 or later.

### 🚀 Features

- *(example)* Add night city use case ([#898](https://github.com/maplibre/navara/pull/898))
- Allow configuring the tile worker pool size ([#930](https://github.com/maplibre/navara/pull/930))
- Add flood mesh (`@navaramap/three-flood-mesh`) ([#949](https://github.com/maplibre/navara/pull/949))
- Add Text3DMeshDesc for extruded 3D text ([#955](https://github.com/maplibre/navara/pull/955))
- Devtools plugin (profiler and layer inspector) ([#915](https://github.com/maplibre/navara/pull/915))
- Material schema plugin ([#964](https://github.com/maplibre/navara/pull/964))
- Add polygon extrusion base ([#976](https://github.com/maplibre/navara/pull/976))
- Add a Camera tool to DevtoolsPlugin, `ThreeView.getCamera` and `fov` in `setCamera` ([#982](https://github.com/maplibre/navara/pull/982))
- Support 3D Tiles multiple contents ([#991](https://github.com/maplibre/navara/pull/991))
- **BREAKING:** Add an API to read 3D Tiles metadata ([#1002](https://github.com/maplibre/navara/pull/1002))
  - `featureCreated` and the feature pointer events carry `content`. `credit` moved into it: read `content.credits`.
- **BREAKING:** Render with a reversed-Z depth buffer by default ([#992](https://github.com/maplibre/navara/pull/992))
  - Without `EXT_clip_control` or `EXT_color_buffer_float`, the view falls back to the logarithmic depth buffer. Set `reversedDepthBuffer: false` to keep using it.
  - Custom shaders that read depth must handle 1 at the near plane and 0 at the far plane.
  - `DebugBlitPass.setDepthScale(logDepth, far, refDistance)` is now `setDepthScale(encoding, near, far, refDistance)`.
- Support instanced 3D Tiles ([#1004](https://github.com/maplibre/navara/pull/1004))
- Support GeoJSON and MVT feature ids ([#1006](https://github.com/maplibre/navara/pull/1006))
- **BREAKING:** Rename FeatureEvaluator.id to featureSetId and document the identifiers ([#1018](https://github.com/maplibre/navara/pull/1018))
  - Read `evaluator.featureSetId` instead of `evaluator.id`.
- Support EXT_mesh_features feature ID textures ([#1040](https://github.com/maplibre/navara/pull/1040))
- Support sprite sheets on billboards with sprite and icon ([#1009](https://github.com/maplibre/navara/pull/1009))
- Pass the pointer event to feature event listeners ([#1036](https://github.com/maplibre/navara/pull/1036))
- Add ThreeView.fitBounds to frame a box or a set of positions ([#1034](https://github.com/maplibre/navara/pull/1034))
- Accept RGB, hex and CSS values in the Color constructor ([#1044](https://github.com/maplibre/navara/pull/1044))
- Add a blur option for soft polyline edges ([#1038](https://github.com/maplibre/navara/pull/1038))
- Support MapLibre style sprite ([#978](https://github.com/maplibre/navara/pull/978))
- Support line-cap in the MapLibre Style plugin ([#1055](https://github.com/maplibre/navara/pull/1055))
- Draw inner edges with SelectiveOutline ([#1058](https://github.com/maplibre/navara/pull/1058))
- Add per-feature transitions and the CZMLPlugin ([#1056](https://github.com/maplibre/navara/pull/1056))
- Blend per-feature transitions on 3D Tiles models ([#1068](https://github.com/maplibre/navara/pull/1068))
- Add UnderwaterFogEffectDesc for fog under a water surface ([#1059](https://github.com/maplibre/navara/pull/1059))
- Add a gradient along polylines and map MapLibre line-gradient ([#1052](https://github.com/maplibre/navara/pull/1052))
- Blend per-feature transitions on points and billboards ([#1074](https://github.com/maplibre/navara/pull/1074))
- Blend per-feature transitions on text labels ([#1076](https://github.com/maplibre/navara/pull/1076))
- Support global state in MapLibre styles ([#1075](https://github.com/maplibre/navara/pull/1075))
- Blend MapLibre Style paint changes made with setPaintProperty ([#1086](https://github.com/maplibre/navara/pull/1086))
- Add ThreeView.effects to list the effects added to a view ([#1102](https://github.com/maplibre/navara/pull/1102))
- *(maplibre-style)* Support terrain exaggeration and place the style camera on the terrain ([#1118](https://github.com/maplibre/navara/pull/1118))
- Show MapLibre Style support progress as a chart ([#1121](https://github.com/maplibre/navara/pull/1121))
- Keep the camera above the terrain, with the enableCollisionDetection option to turn it off ([#1089](https://github.com/maplibre/navara/pull/1089))
  - On by default: the camera no longer goes under loaded terrain, and `flyTo()` / `fitBounds()` can land higher than asked in mountains. Set `enableCollisionDetection: false` to turn it off; zoom then also goes on below the surface.
- *(example)* Add the flood and tsunami simulations to the gallery showcase ([#1125](https://github.com/maplibre/navara/pull/1125))
- Read several 3D Tiles feature ID sets at once with featureIdLabels ([#1135](https://github.com/maplibre/navara/pull/1135))
- *(flood-mesh)* Cover the derivation and the surface build in the loading progress ([#1137](https://github.com/maplibre/navara/pull/1137))
- *(flood-mesh)* Leave out cells without a value with colorBy.missing null ([#1142](https://github.com/maplibre/navara/pull/1142))
- *(flood-mesh)* Store the tsunami depth on land with seaLevel ([#1136](https://github.com/maplibre/navara/pull/1136))
- Support 3D Tiles implicit tiling ([#1152](https://github.com/maplibre/navara/pull/1152))
- *(flood-mesh)* Check a converted group against device profiles and data mistakes ([#1155](https://github.com/maplibre/navara/pull/1155))
- Scatter glTF models and trees over vector tile layers ([#1070](https://github.com/maplibre/navara/pull/1070))
- Support maplibre style heatmap ([#1156](https://github.com/maplibre/navara/pull/1156))
- Add Motion, a descriptor that moves the instances of other meshes along sampled positions ([#1147](https://github.com/maplibre/navara/pull/1147))
- Keep loading a flood series within a phone's memory ([#1174](https://github.com/maplibre/navara/pull/1174))
- Test a mesh descriptor's shaders without a view ([#1192](https://github.com/maplibre/navara/pull/1192))
- Test the shaders of 12 more mesh descriptors without a view ([#1194](https://github.com/maplibre/navara/pull/1194))
- Draw far tiles of navara-scatter-tiles with coarser model levels of detail (lods) ([#1188](https://github.com/maplibre/navara/pull/1188))
- Move skinned glTF models with a motion, in phase groups ([#1193](https://github.com/maplibre/navara/pull/1193))
- *(example)* Switch the moving-objects walkers, cars, lanterns and shadows from the pane ([#1204](https://github.com/maplibre/navara/pull/1204))

### 🐛 Bug Fixes

- Skip mipmap generation for drape textures that never sample mips ([#924](https://github.com/maplibre/navara/pull/924))
- Keep the clouds quality preset's shadow map size and cascade count ([#925](https://github.com/maplibre/navara/pull/925))
- Hillshade decoder, exaggeration and background fallback ([#922](https://github.com/maplibre/navara/pull/922))
- Add a geodesic option to tiled polygons and polylines ([#936](https://github.com/maplibre/navara/pull/936))
- Maplibre style validation ([#942](https://github.com/maplibre/navara/pull/942))
- Do not require the normal G-buffer when aerial perspective does not read it ([#926](https://github.com/maplibre/navara/pull/926))
- Dispose render passes and tile resources on effect delete and view dispose ([#929](https://github.com/maplibre/navara/pull/929))
- Measure 3D Tiles screen-space error in CSS pixels ([#946](https://github.com/maplibre/navara/pull/946))
  - On screens with a device pixel ratio above 1, 3D Tiles refine less for the same `maxSse`. Lower `maxSse` to get the previous detail.
- Keep drawn tiles while children load, and hold requests that get no slot ([#945](https://github.com/maplibre/navara/pull/945))
- Bundle worker chunk in flood mesh pkg ([#951](https://github.com/maplibre/navara/pull/951))
- Multiple instances of Three.js warning ([#952](https://github.com/maplibre/navara/pull/952))
- Resize the G-buffer depth texture after the G-buffer is rebuilt ([#953](https://github.com/maplibre/navara/pull/953))
- Mismatch mvt layer ledger ([#954](https://github.com/maplibre/navara/pull/954))
- Some UI issues (prevent wheel event when zooming, container resize handling, attribution absolute position) ([#956](https://github.com/maplibre/navara/pull/956))
- Remove retained draped tile textures ([#959](https://github.com/maplibre/navara/pull/959))
- Show/hide terrain mesh ([#960](https://github.com/maplibre/navara/pull/960))
- Avoid parsing the entire JSON properties before filtering ([#961](https://github.com/maplibre/navara/pull/961))
- Maplibre style default colors and fill-extrusion opacity ([#965](https://github.com/maplibre/navara/pull/965))
- Restrict min zoom in tile traversals ([#973](https://github.com/maplibre/navara/pull/973))
- Relative path in 3D tiles ([#975](https://github.com/maplibre/navara/pull/975))
- Rename text-3d example thumbnail to match its directory ([#977](https://github.com/maplibre/navara/pull/977))
- Enhance 3dtiles compatibility ([#979](https://github.com/maplibre/navara/pull/979))
- Improve the feature property read ([#981](https://github.com/maplibre/navara/pull/981))
- Improve the performance of the hover handling ([#985](https://github.com/maplibre/navara/pull/985))
- Model batch id mismatch ([#986](https://github.com/maplibre/navara/pull/986))
- Apply frustum culling in picking ([#987](https://github.com/maplibre/navara/pull/987))
- Enhance 3D Tiles pnt compatibility ([#989](https://github.com/maplibre/navara/pull/989))
- Improve MVT traversal strategy just to render matched tiles ([#990](https://github.com/maplibre/navara/pull/990))
- Apply raster layer minzoom/maxzoom and tune maxSse for 256px raster render tests ([#1001](https://github.com/maplibre/navara/pull/1001))
- Stop panicking on spec-valid or malformed B3DM batch tables ([#1015](https://github.com/maplibre/navara/pull/1015))
- Correct the series coefficients of the Vincenty direct formula ([#1016](https://github.com/maplibre/navara/pull/1016))
- Resolve URIs inside an I3DM's external glTF against the glTF's URL ([#1019](https://github.com/maplibre/navara/pull/1019))
- Read a terrain tile's body once when sampleTerrainMostDetailed groups share it ([#1029](https://github.com/maplibre/navara/pull/1029))
- **BREAKING:** Take client coordinates in pickTerrainPosition and pickDepthPosition ([#1030](https://github.com/maplibre/navara/pull/1030))
  - Pass `MouseEvent.clientX` / `clientY`. Remove any subtraction of the canvas position, and do not pass `offsetX` / `offsetY`.
- Re-project OverlayPlugin positions on an idle map after setPositions ([#1031](https://github.com/maplibre/navara/pull/1031))
- Pass all feature properties to style expressions that read them by computed name ([#1033](https://github.com/maplibre/navara/pull/1033))
- Give hidden raster layers no draped slot and reword the overflow error ([#1037](https://github.com/maplibre/navara/pull/1037))
- Stop adding the near plane to log-depth terrain picks ([#1045](https://github.com/maplibre/navara/pull/1045))
- Draw nothing for a PolylineMesh line with fewer than two positions apart on the ground ([#1046](https://github.com/maplibre/navara/pull/1046))
- Fade the hillshade with raster.opacity ([#1047](https://github.com/maplibre/navara/pull/1047))
- Maplibre style fill-extrusion-base ([#1049](https://github.com/maplibre/navara/pull/1049))
- Cap draped GeoJSON line ends on or near a tile edge ([#1065](https://github.com/maplibre/navara/pull/1065))
- Keep SSAO from losing the WebGL context on iOS ([#1067](https://github.com/maplibre/navara/pull/1067))
- Keep drawn vector tiles on a zoom-out until the parent replaces them ([#1042](https://github.com/maplibre/navara/pull/1042))
- Draw draped lines at their width at the view's zoom ([#1066](https://github.com/maplibre/navara/pull/1066))
- Apply a layer update to features whose tiles are still being built ([#1072](https://github.com/maplibre/navara/pull/1072))
- Remove only adjacent duplicate vertices from polygon rings and 3D lines ([#1077](https://github.com/maplibre/navara/pull/1077))
- Keep the layer's emissive on features given no per-feature emissive ([#1078](https://github.com/maplibre/navara/pull/1078))
- Stop re-splitting empty GeoJSON tiles and read the right ancestor in predict ([#1082](https://github.com/maplibre/navara/pull/1082))
- Cap the own ends of draped vector tile lines near tile edges ([#1081](https://github.com/maplibre/navara/pull/1081))
- Keep the drawn vector tiles until the root tile is built ([#1069](https://github.com/maplibre/navara/pull/1069))
- Keep one wheel zoom from moving the camera through the ground ([#1083](https://github.com/maplibre/navara/pull/1083))
- Keep the vector tiles drawn under a tile the min_zoom descent budget leaves out ([#1103](https://github.com/maplibre/navara/pull/1103))
- Keep the vector tiles on screen under a clamp-to-ground tile whose children load ([#1115](https://github.com/maplibre/navara/pull/1115))
- Keep the caps of draped GeoJSON lines whole near tile edges ([#1084](https://github.com/maplibre/navara/pull/1084))
- Keep a pinch above the surface after a programmatic camera move ([#1105](https://github.com/maplibre/navara/pull/1105))
- Bump serde_json to 1.0.157 for RUSTSEC-2026-0649 ([#1120](https://github.com/maplibre/navara/pull/1120))
- *(flood-mesh)* Fix silently wrong results and unbounded inputs before release ([#1122](https://github.com/maplibre/navara/pull/1122))
- Use the brand typefaces and colors on the site and link the VI Guidelines ([#1139](https://github.com/maplibre/navara/pull/1139))
- Read a class property a 3D Tiles property table omits as its default ([#1143](https://github.com/maplibre/navara/pull/1143))
- Skip implicit 3D Tiles content and test what implicit tiling will touch ([#1144](https://github.com/maplibre/navara/pull/1144))
- Fit terrain tile height ranges to sea floors so the SSE measures to the floor ([#1145](https://github.com/maplibre/navara/pull/1145))
- Re-add a layer whose source is updated before the layer spawned ([#1148](https://github.com/maplibre/navara/pull/1148))
- Keep raster slots aligned when a layer below others is reset ([#1158](https://github.com/maplibre/navara/pull/1158))
- Forget a deleted layer at once so an update in the same task cannot bring it back ([#1159](https://github.com/maplibre/navara/pull/1159))
- Bake draped lines at the zoom of the terrain drawn at the center of the view ([#1146](https://github.com/maplibre/navara/pull/1146))
- Keep terrain mesh work to the tiles in view ([#1161](https://github.com/maplibre/navara/pull/1161))
- Treat terrain below the ellipsoid as ground for the camera ([#1141](https://github.com/maplibre/navara/pull/1141))
- Render the next frame when one is requested while a frame renders ([#1173](https://github.com/maplibre/navara/pull/1173))
- Fall back to the default tiling scheme when a terrain comes and goes in the frame that deletes the last one ([#1171](https://github.com/maplibre/navara/pull/1171))
- Pin serde 1.0.230 since 1.0.229 was yanked ([#1180](https://github.com/maplibre/navara/pull/1180))
- Keep a layer update made while its reset is pending ([#1184](https://github.com/maplibre/navara/pull/1184))
- Depth-test transparent meshes against the scene depth after an effect swaps the buffers ([#1187](https://github.com/maplibre/navara/pull/1187))
- Draw a waiting 3D Tiles REPLACE tile alone and swap levels in one frame ([#1186](https://github.com/maplibre/navara/pull/1186))
- Oversized heatmap kernels when camera is near ground ([#1195](https://github.com/maplibre/navara/pull/1195))
- Stop counting Chrome's console line for a tile 404 as a page error in three-testing ([#1200](https://github.com/maplibre/navara/pull/1200))
- **BREAKING:** Require three 0.187.0 or later ([#1205](https://github.com/maplibre/navara/pull/1205))
  - Update `three` to 0.187 and `postprocessing` to 6.39.6, the version that accepts it.

### ⚡ Performance

- Keep loaded atmosphere LUTs in half float and release the 3D LUT CPU copies ([#927](https://github.com/maplibre/navara/pull/927))
- Allocate the tile atlas normal attachment only when hillshade is used ([#928](https://github.com/maplibre/navara/pull/928))
- Skip hidden terrain tiles in the per-frame render walks ([#1090](https://github.com/maplibre/navara/pull/1090))
- Walk the visited tiles and active features, not the retention pool, in the per-frame passes ([#1091](https://github.com/maplibre/navara/pull/1091))
- Go through each 3D Tiles tile once a frame when deciding what stands in for it ([#1157](https://github.com/maplibre/navara/pull/1157))
- Resolve the vector drape again only for terrain tiles a quadtree change reaches ([#1168](https://github.com/maplibre/navara/pull/1168))
- Compare the vector drape's bake inputs in place instead of building a string ([#1166](https://github.com/maplibre/navara/pull/1166))
- Compare the raster drape's bake inputs in place instead of building a string ([#1182](https://github.com/maplibre/navara/pull/1182))
- Fetch flood tiles 16 at a time and read the axes together ([#1189](https://github.com/maplibre/navara/pull/1189))
- Drop the depth buffer of the vector drape render targets ([#1185](https://github.com/maplibre/navara/pull/1185))
- Bake terrain vector drapes into targets the tiles share, and give an empty tile no atlas ([#1191](https://github.com/maplibre/navara/pull/1191))

### 🔨 Refactoring

- Prepare the 3D Tiles traversal for implicit tiling ([#1150](https://github.com/maplibre/navara/pull/1150))
- Place moved instances by the mesh's own transform instead of motionInstance ([#1197](https://github.com/maplibre/navara/pull/1197))

### 📚 Documentation

- Add OpenStreetMap Sound Demo Navara to showcases ([#939](https://github.com/maplibre/navara/pull/939))
- Add Glittering Skytree with PLATEAU to showcases ([#944](https://github.com/maplibre/navara/pull/944))
- Document the 1/pi BRDF caveat for light intensity and add a no-atmosphere recipe ([#745](https://github.com/maplibre/navara/pull/745)) ([#950](https://github.com/maplibre/navara/pull/950))
- Translate Azerbaijani brand palette captions ([#999](https://github.com/maplibre/navara/pull/999))
- Add navara-commit-and-pr skill ([#1005](https://github.com/maplibre/navara/pull/1005))
- Describe the final diff, not the chat, in PR descriptions ([#1007](https://github.com/maplibre/navara/pull/1007))
- Require screenshots as evidence for fixes in PR descriptions ([#1017](https://github.com/maplibre/navara/pull/1017))
- Say how to handle a commit signing failure in navara-commit-and-pr ([#1020](https://github.com/maplibre/navara/pull/1020))
- Link fully fixed issues with Closes in navara-commit-and-pr PR descriptions ([#1032](https://github.com/maplibre/navara/pull/1032))
- Add the navara-change-explainer skill ([#1043](https://github.com/maplibre/navara/pull/1043))
- Add a recipe for a bright basemap with the photoreal scene ([#1051](https://github.com/maplibre/navara/pull/1051))
- Add a recipe for outlining clamped polygons ([#1054](https://github.com/maplibre/navara/pull/1054))
- Make polygonCapOffsets a public API ([#1060](https://github.com/maplibre/navara/pull/1060))
- Attach MapLibre render test changes to the PR description ([#1073](https://github.com/maplibre/navara/pull/1073))
- Add humo-tech's 30DayMapChallenge 2026 maps to the showcases ([#1088](https://github.com/maplibre/navara/pull/1088))
- State how the vector settled selection differs from MapLibre ([#1100](https://github.com/maplibre/navara/pull/1100))
- *(skills)* Port reference implementation specs as conformance tests ([#1153](https://github.com/maplibre/navara/pull/1153))
- *(skills)* Keep a subsystem's state and decisions in its own class, not in ThreeView ([#1163](https://github.com/maplibre/navara/pull/1163))
- Add the flood and tsunami example to the showcases ([#1179](https://github.com/maplibre/navara/pull/1179))
- *(skills)* Time JavaScript on an iPhone over HTTPS, since WebKit drops the JIT on LAN http pages ([#1198](https://github.com/maplibre/navara/pull/1198))

### 🧪 Testing

- *(maplibre-style)* Load vector fixtures at MapLibre's tile level for symbol layers ([#1057](https://github.com/maplibre/navara/pull/1057))
- Replay traces of a Quint model of the vector tile hand-over against the traversal ([#1080](https://github.com/maplibre/navara/pull/1080))
- State the five per-feature transition behaviours in tests ([#1098](https://github.com/maplibre/navara/pull/1098))
- Use a neutral tag in check-harness's tag-only doc comment fixtures ([#1113](https://github.com/maplibre/navara/pull/1113))
- Wait for the first heavy-gate start instead of a fixed 2 s ([#1127](https://github.com/maplibre/navara/pull/1127))
- Keep the check-skills fixtures free of background git maintenance ([#1126](https://github.com/maplibre/navara/pull/1126))
- Keep the code-snippets fixture commit unsigned ([#1138](https://github.com/maplibre/navara/pull/1138))
- Check shaders on a WebGL2 driver with Vitest browser mode ([#1164](https://github.com/maplibre/navara/pull/1164))
- Count a pinch as a turn only where the touch input reads a twist in the camera exploration ([#1167](https://github.com/maplibre/navara/pull/1167))
- Check each G-buffer attachment per scene and compile Navara's own shaders on WebGL2 ([#1172](https://github.com/maplibre/navara/pull/1172))
- Check how the globe's underground and transparency settings draw the MRT scene ([#1183](https://github.com/maplibre/navara/pull/1183))
- Replace the Quint models with fast-check and proptest models in the code's language ([#1199](https://github.com/maplibre/navara/pull/1199))
- Give three-testing's CPU-heavy tests 30 s, so they pass on a loaded CI runner ([#1203](https://github.com/maplibre/navara/pull/1203))

### 🧹 Miscellaneous

- Add a meta.ts to every dev page and pages:for to find pages for changed files ([#1035](https://github.com/maplibre/navara/pull/1035))
- Add verification skills and harnesses for working on Navara ([#1087](https://github.com/maplibre/navara/pull/1087))
- Add navara-issue skill for writing issues in the template ([#1097](https://github.com/maplibre/navara/pull/1097))
- Explain changes from the outside in with navara-change-explainer ([#1104](https://github.com/maplibre/navara/pull/1104))
- Ask whether an issue is needed and why before navara-issue drafts it ([#1140](https://github.com/maplibre/navara/pull/1140))
- Add the meta.ts the maplibre-style-computed-get dev page is missing ([#1041](https://github.com/maplibre/navara/pull/1041))
- Assemble the preflight fixtures' steering comments at run time ([#1096](https://github.com/maplibre/navara/pull/1096))
- Make pnpm mutants --ts work on the web packages ([#1101](https://github.com/maplibre/navara/pull/1101))
- Let Vite load repository files from the pnpm mutants sandbox and keep Stryker's TypeScript 5 for its checker ([#1106](https://github.com/maplibre/navara/pull/1106))
- *(skills)* Run the change explainer on Sonnet only when the session runs Opus or Fable ([#1154](https://github.com/maplibre/navara/pull/1154))
- Bump pnpm/action-setup ([#931](https://github.com/maplibre/navara/pull/931))
- Bump taiki-e/install-action ([#932](https://github.com/maplibre/navara/pull/932))
- Bump the cargo-patch group with 2 updates ([#933](https://github.com/maplibre/navara/pull/933))
- Bump the npm-patch group with 10 updates ([#934](https://github.com/maplibre/navara/pull/934))
- Bump the npm-minor group across 1 directory with 9 updates ([#935](https://github.com/maplibre/navara/pull/935))
- Nightly release ([#941](https://github.com/maplibre/navara/pull/941))
- Organize docs for nightly release ([#943](https://github.com/maplibre/navara/pull/943))
- Improve skills ([#958](https://github.com/maplibre/navara/pull/958))
- Bump the actions-patch group with 2 updates ([#967](https://github.com/maplibre/navara/pull/967))
- Bump the cargo-patch group with 7 updates ([#968](https://github.com/maplibre/navara/pull/968))
- Bump the npm-patch group with 9 updates ([#969](https://github.com/maplibre/navara/pull/969))
- Bump the npm-minor group across 1 directory with 9 updates ([#971](https://github.com/maplibre/navara/pull/971))
- Bump jsdom ([#972](https://github.com/maplibre/navara/pull/972))
- Bump skrifa ([#970](https://github.com/maplibre/navara/pull/970))
- Avoid wasm-opt in development ([#980](https://github.com/maplibre/navara/pull/980))
- Bump taiki-e/install-action ([#993](https://github.com/maplibre/navara/pull/993))
- Bump step-security/harden-runner ([#994](https://github.com/maplibre/navara/pull/994))
- Bump the cargo-patch group with 4 updates ([#995](https://github.com/maplibre/navara/pull/995))
- Bump smallvec from 1.15.2 to 1.16.6 in the cargo-minor group ([#996](https://github.com/maplibre/navara/pull/996))
- Update audited deps ([#1000](https://github.com/maplibre/navara/pull/1000))
- Bump the npm-patch group across 1 directory with 13 updates ([#997](https://github.com/maplibre/navara/pull/997))
- Bump the npm-minor group across 1 directory with 9 updates ([#998](https://github.com/maplibre/navara/pull/998))
- Bump taiki-e/install-action ([#1061](https://github.com/maplibre/navara/pull/1061))
- Bump proptest ([#1062](https://github.com/maplibre/navara/pull/1062))
- Bump the npm-patch group across 1 directory with 8 updates ([#1063](https://github.com/maplibre/navara/pull/1063))
- Bump the npm-minor group across 1 directory with 5 updates ([#1064](https://github.com/maplibre/navara/pull/1064))
- Override cross-spawn to 7.1.2 for GHSA-ghv9-86vm-4v8m ([#1071](https://github.com/maplibre/navara/pull/1071))
- Override audited deps to patched versions ([#1079](https://github.com/maplibre/navara/pull/1079))
- Keep the SKILL.md body under 500 lines in check-skills ([#1094](https://github.com/maplibre/navara/pull/1094))
- Drop the user-spec labels ([#1095](https://github.com/maplibre/navara/pull/1095))
- Keep self-import grouping and the dev page meta test stable across build state and load ([#1099](https://github.com/maplibre/navara/pull/1099))
- Record every command-line tool in tools.json ([#1107](https://github.com/maplibre/navara/pull/1107))
- Override dompurify to 3.5.1 for GHSA-hrxw-jjj6-2g2j ([#1114](https://github.com/maplibre/navara/pull/1114))
- Speed up navara-code-review with frozen snapshots, fix-only rounds and a checked findings file ([#1116](https://github.com/maplibre/navara/pull/1116))
- Bump the npm-patch group across 1 directory with 8 updates ([#1110](https://github.com/maplibre/navara/pull/1110))
- Bump geo-types ([#1109](https://github.com/maplibre/navara/pull/1109))
- Bump taiki-e/install-action ([#1108](https://github.com/maplibre/navara/pull/1108))
- Bump @maplibre/maplibre-gl-style-spec ([#1112](https://github.com/maplibre/navara/pull/1112))
- Bump the npm-minor group across 1 directory with 8 updates ([#1119](https://github.com/maplibre/navara/pull/1119))
- Stop logging on WASM module start ([#1123](https://github.com/maplibre/navara/pull/1123))
- Publish @navaramap/three-flood-mesh in releases, out of web/experimental ([#1124](https://github.com/maplibre/navara/pull/1124))
- Show the code an explainer page cites as collapsed, highlighted snippets ([#1128](https://github.com/maplibre/navara/pull/1128))
- *(skills)* Take apart each mechanism with a figure the reader drives, and run the change explainer on Sonnet ([#1149](https://github.com/maplibre/navara/pull/1149))
- *(examples)* Show the Minami tsunami's depth on land, leaving the sea to the terrain ([#1151](https://github.com/maplibre/navara/pull/1151))
- Bump taiki-e/install-action ([#1132](https://github.com/maplibre/navara/pull/1132))
- Bump the actions-minor group across 1 directory with 2 updates ([#1133](https://github.com/maplibre/navara/pull/1133))
- Bump approx ([#1130](https://github.com/maplibre/navara/pull/1130))
- Bump the npm-patch group across 1 directory with 17 updates ([#1170](https://github.com/maplibre/navara/pull/1170))
- Bump the npm-minor group across 1 directory with 19 updates ([#1178](https://github.com/maplibre/navara/pull/1178))
- Declare fast-check once, in the root devDependencies ([#1196](https://github.com/maplibre/navara/pull/1196))

## v0.3.1 - 2026-11-10

### 🐛 Bug Fixes

- Duplicate mvt points ([#920](https://github.com/maplibre/navara/pull/920))

### 🧹 Miscellaneous

- Add link to Navara website in logo section ([#919](https://github.com/maplibre/navara/pull/919))
- Showcases form ([#921](https://github.com/maplibre/navara/pull/921))

## v0.3.0 - 2026-11-09

### 🚀 Features

- Support camera settings in MapLibreStylePlugin ([#853](https://github.com/maplibre/navara/pull/853))
- Line text  ([#847](https://github.com/maplibre/navara/pull/847))
- Distribute skills ([#861](https://github.com/maplibre/navara/pull/861))
- Support terrain exaggeration ([#859](https://github.com/maplibre/navara/pull/859))
- Support letter spacing ([#860](https://github.com/maplibre/navara/pull/860))
- Support dashed polyline ([#875](https://github.com/maplibre/navara/pull/875))
- Improve polygon transparent APIs ([#881](https://github.com/maplibre/navara/pull/881))
- Add getWaterTextureUniform ([#882](https://github.com/maplibre/navara/pull/882))
- **BREAKING:** Support Color-relief of maplibre style ([#873](https://github.com/maplibre/navara/pull/873))
- Text/sprite material support - maplibre style  ([#893](https://github.com/maplibre/navara/pull/893))
- **BREAKING:** Anchor, offset, translate and variable anchors for text and sprites ([#899](https://github.com/maplibre/navara/pull/899))
- Text outline and line height ([#900](https://github.com/maplibre/navara/pull/900))
- Add flowSpeed in water material ([#911](https://github.com/maplibre/navara/pull/911))
- Support multiple views ([#918](https://github.com/maplibre/navara/pull/918))

### 🐛 Bug Fixes

- Worker deps resolution ([#862](https://github.com/maplibre/navara/pull/862))
- Switch to use RustStyleEngine ([#863](https://github.com/maplibre/navara/pull/863))
- Resize and tilt reset camera roll. ([#867](https://github.com/maplibre/navara/pull/867))
- Vector tile template url handling ([#869](https://github.com/maplibre/navara/pull/869))
- Ios camera move ([#871](https://github.com/maplibre/navara/pull/871))
- Make upright facing to be viewport facing ([#872](https://github.com/maplibre/navara/pull/872))
- Hillshade interpolation ([#876](https://github.com/maplibre/navara/pull/876))
- Sync maplibre plugin with core engine support for text/sprite styling ([#864](https://github.com/maplibre/navara/pull/864))
- Avoid per-feature re-evaluation of zoom-dependent MapLibre layers ([#878](https://github.com/maplibre/navara/pull/878))
- Avoid unnecessary tile AABB computatiion ([#894](https://github.com/maplibre/navara/pull/894))
- Water artifact on tiles ([#896](https://github.com/maplibre/navara/pull/896))
- Improve event scheduler ([#895](https://github.com/maplibre/navara/pull/895))
- Improve water material ([#906](https://github.com/maplibre/navara/pull/906))
- Render MapLibre circle layers like MapLibre ([#908](https://github.com/maplibre/navara/pull/908))
- Merge MapLibre style camera over the current camera ([#909](https://github.com/maplibre/navara/pull/909))
- Accept TileJSON without a version and skip unsupported source properties ([#910](https://github.com/maplibre/navara/pull/910))
- Improve shadow drawcalls ([#912](https://github.com/maplibre/navara/pull/912))
- Tile atlas memory ledger ([#913](https://github.com/maplibre/navara/pull/913))
- Mobile crashes by shader trouble ([#916](https://github.com/maplibre/navara/pull/916))
- 

### 🧪 Testing

- Integration test for maplibre style rendering ([#870](https://github.com/maplibre/navara/pull/870))

### 🧹 Miscellaneous

- Bump taiki-e/install-action ([#865](https://github.com/maplibre/navara/pull/865))
- Bump the actions-minor group with 2 updates ([#866](https://github.com/maplibre/navara/pull/866))
- Bump taiki-e/install-action ([#874](https://github.com/maplibre/navara/pull/874))
- Fix deps meta ([#877](https://github.com/maplibre/navara/pull/877))
- Update Rust ([#879](https://github.com/maplibre/navara/pull/879))
- Update Node ([#880](https://github.com/maplibre/navara/pull/880))
- Refresh LP showcase stills for redeployed sites ([#868](https://github.com/maplibre/navara/pull/868))
- Resolve latest overturemap resource ([#889](https://github.com/maplibre/navara/pull/889))
- Bump the cargo-major group with 9 updates ([#886](https://github.com/maplibre/navara/pull/886))
- Bump the cargo-patch group across 1 directory with 6 updates ([#884](https://github.com/maplibre/navara/pull/884))
- Bump the npm-major group across 1 directory with 3 updates ([#888](https://github.com/maplibre/navara/pull/888))
- Bump the npm-patch group across 1 directory with 9 updates ([#891](https://github.com/maplibre/navara/pull/891))
- Bump the npm-minor group across 1 directory with 31 updates ([#892](https://github.com/maplibre/navara/pull/892))
- Bump the actions-patch group across 1 directory with 3 updates ([#883](https://github.com/maplibre/navara/pull/883))
- Handle browser error correctly in MapLibre test ([#897](https://github.com/maplibre/navara/pull/897))
- Bump taiki-e/install-action ([#902](https://github.com/maplibre/navara/pull/902))
- Bump step-security/harden-runner ([#901](https://github.com/maplibre/navara/pull/901))
- Bump the npm-patch group with 7 updates ([#903](https://github.com/maplibre/navara/pull/903))
- Bump skrifa from 0.48.0 to 0.49.0 in the cargo-major group ([#904](https://github.com/maplibre/navara/pull/904))
- Bump the npm-minor group with 6 updates ([#905](https://github.com/maplibre/navara/pull/905))
- Debug shader skill on mobile ([#917](https://github.com/maplibre/navara/pull/917))

## v0.2.1 - 2026-10-08

### 🐛 Bug Fixes

- Include navara_three_default_descs in navara_three_plugins ([#857](https://github.com/maplibre/navara/pull/857))

## v0.2.0 - 2026-10-08

### 🚀 Features

- **BREAKING:** Improve selective bloom to use mipmap blur ([#832](https://github.com/maplibre/navara/pull/832))

- Add scaleToGeodeticSurface function to project a position onto the geodetic surface ([#818](https://github.com/maplibre/navara/pull/818))
- Enable SIMD ([#814](https://github.com/maplibre/navara/pull/814))
- Add multiple layers to single source ([#824](https://github.com/maplibre/navara/pull/824))
- Support specular and shadow lighting in AerialPerspectiveEffect ([#838](https://github.com/maplibre/navara/pull/838))
- Add polygon and polyline meshes ([#852](https://github.com/maplibre/navara/pull/852))

- **EXPERIMENTAL:** Support parsing and displaying maplibre's demo tiles ([#820](https://github.com/maplibre/navara/pull/820))
- **EXPERIMENTAL:** Add rotation and facing options for text and sprites ([#833](https://github.com/maplibre/navara/pull/833))

### 🐛 Bug Fixes

- SSAO depth test error ([#812](https://github.com/maplibre/navara/pull/812))
- Dynamic batch texture ([#813](https://github.com/maplibre/navara/pull/813))
- Use batch texture for point-related meshes and support emissive ([#816](https://github.com/maplibre/navara/pull/816))
- Hide texts at initialization when show=false ([#817](https://github.com/maplibre/navara/pull/817))
- MSAA for texturized vector ([#819](https://github.com/maplibre/navara/pull/819))
- Improve skybox mesh ([#822](https://github.com/maplibre/navara/pull/822))
- Release global batch id properly ([#821](https://github.com/maplibre/navara/pull/821))
- Join lines for a polygon ([#827](https://github.com/maplibre/navara/pull/827))
- Polyline joint artifact ([#829](https://github.com/maplibre/navara/pull/829))
- Fill poles  ([#828](https://github.com/maplibre/navara/pull/828))
- Unify camera event emissions for instantaneous changes ([#831](https://github.com/maplibre/navara/pull/831))
- Improve the performance of the terrain picking on the wheel event ([#834](https://github.com/maplibre/navara/pull/834))
- Gbuffer stamping ([#835](https://github.com/maplibre/navara/pull/835))
- Improve tile rendering structure ([#836](https://github.com/maplibre/navara/pull/836))
- Restrict the max upsampling ([#845](https://github.com/maplibre/navara/pull/845))
- Refactor background for maplibre style ([#846](https://github.com/maplibre/navara/pull/846))
- Efficient upsampling ([#848](https://github.com/maplibre/navara/pull/848))
- Improve SSR quality ([#849](https://github.com/maplibre/navara/pull/849))
- Improve the Draco decoder and PNTS color ([#854](https://github.com/maplibre/navara/pull/854))
- Outdated tile AABB ([#855](https://github.com/maplibre/navara/pull/855))

### 📚 Documentation

- Inconsistent wording
- Add Azerbaijani landing page locale ([#815](https://github.com/maplibre/navara/pull/815))
- Add brand assets page ([#837](https://github.com/maplibre/navara/pull/837))

### 🧹 Miscellaneous

- Cancel superseded pull request runs ([#811](https://github.com/maplibre/navara/pull/811))
- Update dependency node to v24.20.0 ([#810](https://github.com/maplibre/navara/pull/810))
- Update cargo dependencies ([#808](https://github.com/maplibre/navara/pull/808))
- Update npm dependencies (patch) ([#809](https://github.com/maplibre/navara/pull/809))
- Add examples (IBL, SSAO, feature evaluator for extruded height)
- Enable dependabot ([#840](https://github.com/maplibre/navara/pull/840))
- Fix dependabot for cargo ([#841](https://github.com/maplibre/navara/pull/841))
- Bump the actions-minor group with 3 updates ([#843](https://github.com/maplibre/navara/pull/843))
- Bump step-security/harden-runner in the actions-patch group ([#842](https://github.com/maplibre/navara/pull/842))
- Add docs for maplibre_style. ([#839](https://github.com/maplibre/navara/pull/839))
- Bump taiki-e/install-action ([#850](https://github.com/maplibre/navara/pull/850))
- Feature emissive example ([#851](https://github.com/maplibre/navara/pull/851))
- Add draw example ([#856](https://github.com/maplibre/navara/pull/856))

## v0.1.1 - 2026-08-30

### 🚀 Features

- Support async onCreate in BaseMesh ([#804](https://github.com/reearth/navara/pull/804))

### 🐛 Bug Fixes

- Run forceUpdate when deleted and added ([#805](https://github.com/reearth/navara/pull/805))
- **BREAKING:** Support touch operation and unify mouse related event to pointer ([#806](https://github.com/reearth/navara/pull/806))
- Avoid batch id interpolation ([#807](https://github.com/reearth/navara/pull/807))

### 🧹 Miscellaneous

- Add 404
- Improve example page performance for mobile

## v0.1.0 - 2026-08-28

We finally released the beta version 🎉  
Please check out [our website](https://navara.world/) as well.  
We'd love to hear your feedback!

### 🚀 Features

- Add resolveStartHeight API to fix the terrain height until stable ([#796](https://github.com/reearth/navara/pull/796))
- **BREAKING:** Unify public API to use dgree ([#799](https://github.com/reearth/navara/pull/799))
- Support geometryTypes ([#801](https://github.com/reearth/navara/pull/801))
- **BREAKING:** Replace pick event with feature mouse events ([#802](https://github.com/reearth/navara/pull/802))

### 🐛 Bug Fixes

- Support missing url field from billboard material ([#794](https://github.com/reearth/navara/pull/794))
- Support multi point feature evaluation ([#800](https://github.com/reearth/navara/pull/800))
- Draw polyline based on texel ([#803](https://github.com/reearth/navara/pull/803))

### 🧹 Miscellaneous

- Update rust to v1.98.0 ([#798](https://github.com/reearth/navara/pull/798))

## v0.0.8 - 2026-08-26

### 🚀 Features

- Add easing to fly to API ([#784](https://github.com/reearth/navara/pull/784))
- Update npm dependencies (minor) ([#789](https://github.com/reearth/navara/pull/789))
- Add mesh API - geodetic frame   ([#785](https://github.com/reearth/navara/pull/785))

### 🐛 Bug Fixes

- Repair broken sibling links and stale repo URLs in the docs ([#780](https://github.com/reearth/navara/pull/780))
- Fix review
- Picking tolerance ([#781](https://github.com/reearth/navara/pull/781))
- Camera fov/fovy getters and vertical fov handling ([#782](https://github.com/reearth/navara/pull/782))
- Billboard color space ([#795](https://github.com/reearth/navara/pull/795))

### 🧹 Miscellaneous

- Update dependency node to v24.19.0 ([#790](https://github.com/reearth/navara/pull/790))
- Update actions/checkout action to v7 ([#791](https://github.com/reearth/navara/pull/791))
- Pin step-security/harden-runner action to v2.21.0 ([#786](https://github.com/reearth/navara/pull/786))
- Update cargo dependencies (minor) ([#788](https://github.com/reearth/navara/pull/788))
- Update actions/setup-node action to v7 ([#792](https://github.com/reearth/navara/pull/792))
- Update pnpm/action-setup action to v6 ([#793](https://github.com/reearth/navara/pull/793))

## v0.0.7 - 2026-08-21

### 🚀 Features

- Add sampleTerrainMostDetailed ([#774](https://github.com/reearth/navara/pull/774))

### 🐛 Bug Fixes

- Improve polygon outline jitter ([#768](https://github.com/reearth/navara/pull/768))
- SSR and FogLight order ([#769](https://github.com/reearth/navara/pull/769))
- Bump Overture tiles URL release ([#770](https://github.com/reearth/navara/pull/770))
- Mvt text flicker ([#771](https://github.com/reearth/navara/pull/771))
- Text material flicker ([#772](https://github.com/reearth/navara/pull/772))
- Lazy font face fetch ([#773](https://github.com/reearth/navara/pull/773))
- Improve pickTerrainPosition precision ([#775](https://github.com/reearth/navara/pull/775))
- Remove height from sampleTerrainHeight arg ([#776](https://github.com/reearth/navara/pull/776))
- Shadow error and horizon culling for polyline ([#777](https://github.com/reearth/navara/pull/777))
- Tiled geojson deletion ([#778](https://github.com/reearth/navara/pull/778))
- Tiled polygon and polyline on the geodesic path ([#779](https://github.com/reearth/navara/pull/779))

## v0.0.6 - 2026-08-17

### 🚀 Features

- Replace legacy data with source completely ([#756](https://github.com/reearth/navara/pull/756))
- Increase animation speed and dash speed multiplier for PersonViewPlugin ([#759](https://github.com/reearth/navara/pull/759))
- Enhance person view plugin ([#761](https://github.com/reearth/navara/pull/761))
- Set reflectivity for watermask automatically ([#762](https://github.com/reearth/navara/pull/762))
- Dynamic MRT buffers ([#765](https://github.com/reearth/navara/pull/765))

### 🐛 Bug Fixes

- Improve text rendering quality ([#754](https://github.com/reearth/navara/pull/754))
- Improve pmtiles overture example ([#755](https://github.com/reearth/navara/pull/755))
- Improve CSM precision ([#758](https://github.com/reearth/navara/pull/758))
- Interpolate terrain height sampling API ([#760](https://github.com/reearth/navara/pull/760))
- Improve fog light quality ([#766](https://github.com/reearth/navara/pull/766))
- Improve SSR quality ([#767](https://github.com/reearth/navara/pull/767))

## v0.0.5 - 2026-07-31

### 🚀 Features

- Support maplibre style's line, circle, symbol ([#741](https://github.com/reearth/navara/pull/741))
- Batch text labels ([#748](https://github.com/reearth/navara/pull/748))
- Support raster dem in TileJSON ([#753](https://github.com/reearth/navara/pull/753))

### 🐛 Bug Fixes

- Improve atmosphere assets handling ([#747](https://github.com/reearth/navara/pull/747))
- Load atmosphere assets on demand ([#749](https://github.com/reearth/navara/pull/749))
- Avoid panic when model material is none ([#750](https://github.com/reearth/navara/pull/750))
- Remove unused clamp to ground from the model material ([#751](https://github.com/reearth/navara/pull/751))
- Incorrect tileSize on page maplibre-style ([#752](https://github.com/reearth/navara/pull/752))

### 🔨 Refactoring

- Update decluttering logic to improve label visibility handling ([#742](https://github.com/reearth/navara/pull/742))

## v0.0.4 - 2026-07-28

### 🚀 Features

- Rename snake-case to kebab-case to follow NPM convention ([#740](https://github.com/reearth/navara/pull/740))

## v0.0.3 - 2026-07-28

### 🚀 Features

- Increase solar API ([#731](https://github.com/reearth/navara/pull/731))
- Add load/error events to GLTF and splat meshes ([#734](https://github.com/reearth/navara/pull/734))
- Add SSR geometryBuffer ([#735](https://github.com/reearth/navara/pull/735))

### 🐛 Bug Fixes

- Improve rte ([#727](https://github.com/reearth/navara/pull/727))
- Multiple polygon in geojson-vt ([#726](https://github.com/reearth/navara/pull/726))
- Flickering vector tile ([#728](https://github.com/reearth/navara/pull/728))
- Camera jump issue ([#733](https://github.com/reearth/navara/pull/733))
- Terrain parent flickering ([#730](https://github.com/reearth/navara/pull/730))
- Avoid unnecessary feature evaluation ([#736](https://github.com/reearth/navara/pull/736))
- Arcline RTE related bugs ([#737](https://github.com/reearth/navara/pull/737))
- Improve text rendering performance ([#738](https://github.com/reearth/navara/pull/738))
- Terrain parent flickering ([#739](https://github.com/reearth/navara/pull/739))

### 🧹 Miscellaneous

- *(example)* Credit the data sources each example displays ([#719](https://github.com/reearth/navara/pull/719))
- Move font family util to rust ([#732](https://github.com/reearth/navara/pull/732))
 
## v0.0.2 - 2026-07-22

### 🚀 Features

- Update deps ([#720](https://github.com/reearth/navara/pull/720))
- Update postprocessing ([#722](https://github.com/reearth/navara/pull/722))
- Add declutter manager to avoid collision between text/sprite. ([#717](https://github.com/reearth/navara/pull/717))

### 🐛 Bug Fixes

- Tile gaps ([#721](https://github.com/reearth/navara/pull/721))
- Update the outdated pmtiles links, and use cdn endpoints ([#723](https://github.com/reearth/navara/pull/723))
- Gltf model RTE ([#724](https://github.com/reearth/navara/pull/724))

## v0.0.1 - 2026-07-22

First release 🎉
