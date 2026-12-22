# View setup and camera

Embedding the view in a page, constructor options, asset bundling, and moving/observing the camera. Setup order and init-only options: [SKILL.md](../SKILL.md).

## Embedding and sizing

- **Embedding in a page: pass `container` and give it its own size.** `new ThreeView({ container })` adds an absolutely positioned canvas (a `position: static` container becomes `relative` until dispose), follows the container's size without a window resize, mounts the attribution UI inside it, and removes its canvas on `dispose()`. With `{ canvas }` instead, the view follows the canvas's **parent** and writes that size onto the canvas in px, so in a flex/grid layout the parent needs `min-width: 0; min-height: 0` (or `overflow: hidden`) or it never shrinks. With neither, a `100vw` x `100vh` root is appended to `<body>`. The wheel over the map does not scroll the page while `camera.options.enableZoom` is on. `disableAutoResize: true` hands sizing to you: call `view.resize()`.
- **Several views on one page: one canvas each, and the first `init()` sizes the shared worker pool.** Every `ThreeView` shares one pool of tile workers; the first view to initialize creates it with its pool size (`workerPoolSize`, or the `mobileOptimization` default) and `memoryBudget.maxWorkerHeapBytes`, and a later view's values are ignored (with a console warning) until the last view is disposed. Everything else is per view (WebGL context, `cacheBytes`, the other `memoryBudget` limits, the font worker), so memory grows with the view count; lower `cacheBytes` per view on mobile. `dispose()` is safe while `init()` is pending, and that `init()` then resolves without starting the view, so check that the view is still current after `await view.init()`.

## Constructor options and bundled assets

- **Effect compatibility:** `hideUnderground: false` and `logarithmicDepthBuffer` break some effect descriptors — test, and prefer defaults.
- **Runtime assets (atmosphere/cloud/noise) bundle automatically** — each file is referenced via a static `new URL(..., import.meta.url)`, so Vite/webpack emit them into the app build; no copying or config needed. To self-host instead, pass `atmosphereAssetsUrl` (Atmosphere) / `assetsUrl` (Clouds) pointing at a directory that keeps the **original filenames** (`transmittance.exr`, `local_weather.png`, …); both default to `undefined` = bundled assets. There are no directory URL constants (appending filenames to a directory can't survive bundler hashing) — only per-file constants exist (`ATMOSPHERE_TRANSMITTANCE_URL`, `CLOUD_LOCAL_WEATHER_URL`, `STBN_URL`, `STARS_ASSETS_URL`, …).

## Camera

```typescript
view.setCamera({ lng, lat, height, heading, pitch, roll }); // no animation, applied next frame; `distance` option = frame a target; optional `fov` (1–179); cancels a flight unless only `fov` is given
const camera = view.getCamera(); // { lng, lat, height, heading, pitch, roll, fov } of the last frame; undefined before the first frame
if (camera) localStorage.setItem("camera", JSON.stringify(camera));
const saved = localStorage.getItem("camera");
if (saved) view.setCamera(JSON.parse(saved)); // restores it, fov included
const ok = await view.flyTo(
  { lng, lat, height },
  { duration, maxHeight, easing: "quinticInOut" },
);
// animated arc; resolves true on completion, false when interrupted by
// another camera operation (a newer flyTo, setCamera, etc.). duration
// defaults to 2–3 s derived from flight distance; easing defaults to
// quinticInOut (cubicOut when descending from high altitude).
await view.fitBounds(positions /* or { west, south, east, north } */, {
  padding: { left: 360, top: 40, right: 40, bottom: 40 }, // CSS px, e.g. clear of a side panel
  heading: 0,
  pitch: -45, // in [-90, 0); default: the current camera's
  duration, // + maxHeight, easing as flyTo; resolves like flyTo
});
view.lookAt(target, offsetENU);
view.camera.on("moveend", () => console.log(view.camera.positionGeographic));
view.camera.fov = 50; // use setters, never camera.raw.fov
view.camera.fov; // degrees; vertical fov
```

- **Camera events: listen to `move`, not `movestart`.** User interaction and the camera movement methods emit events, but instantaneous ones (`setCamera`, `lookAt`, `rotateAroundAxis`, `flyTo` with `duration: 0`) finish inside one frame and emit only `move` + `moveend` — no `movestart`, since there is no movement to open. Continuous movement (gestures, their inertia, an animated `flyTo`) emits the full `movestart` -> `move`... -> `moveend`. Each event fires at most once per frame, but an instantaneous change emits `move` and `moveend` in the _same_ frame, so a handler bound to both runs twice for one `setCamera` — keep it idempotent. **Follow mode emits nothing:** while `cameraFollow`/`cameraFreeLook` is active the camera is repositioned every frame with no status pushed, so poll `positionGeographic` on `preRender` instead of listening for `move`.
- **Framing several points: `fitBounds`, not a distance estimated for `flyTo`.** It computes the closest camera for the heading, pitch, field of view, canvas aspect and padding, on the curved Earth (a box is sampled along its edges; `west > east` crosses the antimeridian). It does not sample terrain: positions without `height` sit at 0 m on the ellipsoid, so pass heights from `sampleTerrainMostDetailed` for hilly ground. `heading`/`pitch` are the camera's own at its position (`getCamera()` matches at city scale, within ~0.1° for continental extents). Every point stays at least 300 m in front of the camera (a single point is seen from 300 m). Works right after `init()` (before the first frame it uses heading 0 / pitch -90 unless given). Applies in call order with `setCamera`/`flyTo` (a later one overrides it); a resize during the flight refits, a resize after it does not. Cost grows with the position count: pass a box or a few representative positions for large features. Resolves `false` without moving when the padding leaves no room, the pitch is outside [-90, 0), or no camera sees every point over the Earth's horizon (e.g. most of a continent at pitch -45: fit top-down or a smaller extent); without a terrain layer that has a source, the camera must also stand at least 1 m above the ellipsoid.
- **`getCamera()` is `undefined` until the engine camera exists** — during plugin `init()` and until the first frame after `view.init()` resolves. Read it from a `move` handler or later, not right after `init()`.
- **The camera stays above the loaded terrain by default** (`enableCollisionDetection: true`): drags, flights, follow mode, `setCamera`/`lookAt`/`flyTo`/`moveCamera`/`rotateAroundAxis` are lifted to the near plane distance above it, only while the ground needs it (a drag comes back down past a ridge; `positionGeographic` reports the lifted camera). Only terrain counts: 3D Tiles and models do not, and without a terrain layer nothing is lifted. Wheel and pinch zoom never pass the surface at the center of the view: each input moves the camera at most half way to it, and zoom-in stops at the near plane distance. To go below the ground (underground models), set `view.camera.options = { enableCollisionDetection: false }` together with `view.globe.hideUnderground = false`; `minimumZoomDistance` (measured from the Earth's center, by default the WGS84 semi-minor axis, lowered by 11,034 m (exaggerated) while a terrain layer with a source exists, otherwise by as much as the exaggeration sinks sea level) limits how deep the camera goes.
- **Terrain below the ellipsoid (sea floor) is ground like any other:** a camera above it is not underground. Where nothing is measured at the center of the view, zoom, tilt and `rotateAround` scale with the loaded terrain under the camera (the ellipsoid where none is loaded). While a terrain layer with a source exists, `setCamera`/`flyTo`/`fitBounds` take negative heights as given; without one (no terrain layer, or the flat `ellipsoid` one), they place the camera at least 1 m above the ellipsoid (`flyTo` with `distance` too; `setCamera` with `distance` places it where the distance puts it).
- **A flight to N m above the ground samples the ground first.** `setCamera`/`flyTo` heights are absolute: one under the terrain is lifted to the near plane distance above it, not to the N m meant, and before the tiles there load nothing lifts it at all. Take the height from `sampleTerrainMostDetailed` and add N (`example/pages/use-cases/walk-area/run.ts`).
- **Never write to `view.camera.raw` frustum fields** (`fov` etc.) — the engine overwrites them and Rust-side culling desyncs. Use the `view.camera.fov/near/far` setters.
