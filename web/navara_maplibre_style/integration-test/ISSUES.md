# Issues found by the MapLibre render tests

Found by visually reviewing `render/results.html` (Navara vs. MapLibre
expected images) for 224 supported cases at maplibre-gl-js `397dd408`.
Marking `projection`, `transition`, `sky.atmosphere-blend`, and
`raster-fade-duration` as ignored (⚠️) in supported.json has since made 38
more cases, mostly raster, supported; those are not reviewed yet.
Supporting `sprite` has made 110 more cases supported; the entries below cover
the ones reviewed (`sprites/*`, `icon-*`, `symbol-*`, `visibility/*`).

Each entry lists representative case ids (directories under
`maplibre-gl-js/test/integration/render/tests/`). "Verified" marks
causes confirmed in code or by experiment; everything else is an observation.
Delete an entry once its cases match, and narrow it when they match only
partly.

## Rendering

### Only the top-most background layer is used

Background layers are not composited. The top-most one alone sets the globe
color.

- `regressions/mapbox-gl-js#3819`: an opacity-0 green background above an
  opaque red one leaves the globe transparent; MapLibre shows red.
- `combinations/background-translucent--background-translucent`: Navara shows
  only the upper layer.

### Circles draw above layers listed after them

Circles are sprites drawn above the globe, while backgrounds, fills, and lines
are draped into its surface, so a circle shows on top whatever the layer
order.

- `combinations/circle-translucent--background-opaque`: the opaque blue
  background listed after the circles should cover them; Navara shows red
  circles on blue.
- `combinations/circle-translucent--fill-opaque`: the blue fill should cover
  the inner quarter of each red circle; Navara draws whole circles over it.

### Translucent colors are blended in linear space

- `combinations/background-opaque--fill-translucent`: a 50% blue fill over red
  is `(187, 0, 188)` in Navara and `(128, 0, 128)` in MapLibre.
- 0.5 composited in linear space and encoded back to sRGB gives ≈188, which
  matches Navara's value.
- Also visible in `fill-opacity/*`, `line-opacity/*`, `combinations/*`,
  `projection/globe/antimeridian-overdraw/wide-band-closeup`,
  `projection/globe/antimeridian-overdraw/line-gradient`, and
  `regressions/mapbox-gl-native#7714`.
- Also in `line-blur/*`, the only difference left there: converted to
  opacity with each engine's own blending, the fades match (the alpha summed
  across a line is 1.03, 1.05 and 1.00 times MapLibre's in `literal`,
  `function` and `property-function`), but a faint dark fade over white
  shows about 2.2 times lighter in Navara. Mean ink (255 minus the mean RGB)
  is 2.72 against MapLibre's 5.98 in `literal`, 0.98 against 2.26 in
  `function` and 55.2 against 70.6 in `property-function`.
- Also in `fill-extrusion-opacity/*`: a 75% black extrusion over white is ≈137
  in Navara and 64 in MapLibre. Those cases still differ by about 66%, since
  the extrusion's sides are shaded differently too (see "Lighting").
- Also in `line-gradient/color-interpolation-transparent` and
  `line-gradient/translucent`: gradients that fade a dark color in from
  transparent show lighter than MapLibre's.

### At most five draped line layers show per tile

Verified: the page logs `[TileMesh] Exceeded maximum MVT texture slots: 6
layers requested, but only 5 slots available`, and the layers past the fifth
are not drawn.

- `line-gradient/color-interpolation-rgb-hcl-lab` (9 line layers): the rows
  drawn match MapLibre's colors to within 2 of 255 at the center of each line
  (`(95, 61, 122)` against `(94, 59, 122)`), the rest are missing.
- `line-gradient/color-interpolation-transparent` (9 line layers).

### Draped features inherit a translucent background's opacity

- `combinations/background-translucent--fill-opaque`: an opaque blue fill over
  a 50% red background is `(137, 137, 255)` in Navara and pure blue in
  MapLibre.
- Fills and lines appear to be baked into the globe texture, which is then
  drawn with the background opacity.

### fill-extrusion draws above later 2D layers

The extrusions render once the scene has lights, which the harness adds
(see "Lighting" below); without them every extrusion is black.

- `combinations/fill-extrusion--fill-opaque` and
  `combinations/fill-extrusion-translucent--background-opaque`: a height-0
  extrusion listed below a fill or background still shows on top. MapLibre
  follows the layer order and shows only the upper layer.

### `interpolate-hcl` (legacy `colorSpace: "hcl"`) yields a different color

- `background-color/colorSpace-hcl`: Navara draws `(224, 38, 88)` and MapLibre
  `(245, 7, 53)`.
- `colorSpace-lab` matches.

### Symbol text is never drawn

Verified: the styles load fonts through `glyphs` (PBF glyph ranges), which the
plugin does not read, and `lib/test-page.ts` passes no font overrides, so the
plugin skips every `text-field` ("no font was provided"). Text layout and
placement are therefore untested here; a low `diffRatio` on a text-only case
only means both images are mostly background.

- Cases: `text-anchor/*`, `text-offset/*`, `text-variable-anchor/*`,
  `text-variable-anchor-offset/*`, `text-radial-offset/basic`.

### A background change does not blend

Verified: `setPaintProperty` applies `background` (and `raster`, `hillshade`,
`color-relief`) changes at once. The harness cannot show a blend either: it
waits `wait <ms>` in real time and captures once the view is quiet, so a
case expecting a frame part way through a transition sees the final value.

- `background-color/transition`, `regressions/mapbox-gl-js#6706`: MapLibre
  shows pink half way from red to white; Navara shows white.

### Terrain with failing DEM tiles stays blank under a raster `minzoom`

When every DEM request fails and a raster source has
`minzoom` above 0, the map stays blank until the camera moves, and each
camera move advances it one step. The root tile is below the raster's min
zoom, so the terrain traversal neither shows nor prepares it and waits for
its children's meshes (`crates/navara_tile/src/tile/system.rs`, the
`!is_over_min_z` arm after `traverse_terrain`). A child with a landed DEM
triggers the next pass when its mesh arrives; a child whose DEM failed
triggers none, so no further pass runs.

- `projection/globe/terrain/raster-planet`, `projection/globe/terrain/atmosphere/base`:
  blank. A DEM that loads (`local://tiles/zero-elevation-terrain-tile.png`),
  no terrain, or a raster without `minzoom` shows the globe at once;
  `exaggeration: 1` or `zoom: 3` stays blank. The satellite tiles load
  (304); they only have nothing to drape on.

## Style parsing and evaluation

### `within` always evaluates to false

- `within/paint-circle` and `within/paint-icon` draw the point inside the
  polygon in the `false` color (blue) where MapLibre draws red. Not related to
  the layer type.

## Packaging and docs

### `@navaramap/three` bundles part of three

- `web/navara_three/dist/index.js` contains three's
  `Multiple instances of Three.js being imported` registration code.
- Every page that also imports `three` logs the warning, even with
  `resolve.dedupe: ["three"]`.

## Expected differences (not bugs)

- **Lighting.** Navara lights fill-extrusion and hillshade only through scene
  lights, and the plugin adds none, so `lib/test-page.ts` adds a white `sun`
  (pinned to 60° elevation over the style center, no shadows) and an
  `ambient`. Shading therefore approximates MapLibre's default `light` but
  does not match it: MapLibre anchors the light to the viewport (azimuth
  210°).
- **Globe vs. Web Mercator.** Navara always renders a globe. At low zoom,
  straight lines bow and shorten (`line-opacity/*`, `line-cap/property-function`,
  `regressions/mapbox-gl-native#7714`) and
  the globe's limb is visible inside 256 px canvases at z0
  (`sparse-tileset/*`, `line-join/default`). Near the limb, lines and their
  caps are foreshortened along the line: in `line-cap/property-function` the
  round and square caps reach about 2 px past the line's end instead of 5.
  A line keeps the width on the ground its `line-width` has at the center of
  the view, so away from the center the globe draws it narrower: at z2 the
  sides of the square in `extent/65536-line-overzoomed` are about 7.6 px wide
  instead of 10.
- **Soft edges in small canvases.** Draped fills and lines have blurred edges
  in 64 px fixtures (`fill-color/*`, `line-layer-opacity/default`) and in the
  100 px z2 line-gradient fixtures (`line-gradient/gradient`,
  `line-layer-opacity/line-gradient`, rendered with
  `RENDER_INCLUDE_UNSUPPORTED=1`).
- **Draping blur at z0.** Small polygons are rounded at z0
  (`projection/globe/antimeridian-overdraw/geojson-z0`).
- **Vector tile zoom.** Navara picks vector tiles by screen-space error and
  can load a zoom level above MapLibre's. It shows only where every tile has
  the same content: `projection/globe/fill-seams/checkerboard` draws squares
  half the size.
- **404s for terrain tiles.** Navara requests `*.terrain.png` tiles MapLibre's
  fixtures do not ship; maplibre-gl-js's test server 404s them too.
