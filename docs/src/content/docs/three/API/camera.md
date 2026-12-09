---
title: ThreeViewCamera Class
description: API Reference for ThreeViewCamera Class - manages camera position, orientation, and control behavior
sidebar:
  order: 1010
---

The `ThreeViewCamera` class manages the camera's position, orientation, projection, and interactive control behavior. It is accessed via the `camera` property of a `ThreeView` instance.

## How to Access

```typescript
import ThreeView from "@navaramap/three";

const view = new ThreeView({ container: element });
await view.init();

const camera = view.camera;
```

## Properties

### raw

**Type:** `PerspectiveCamera`

**Read-only**

The underlying Three.js `PerspectiveCamera`. Use this for **read-only** integration with Three.js APIs, such as reading the camera matrix or world position.

Do not write to `raw.fov` (or other frustum fields) directly: the engine synchronizes `raw.fov` from its internal frustum state, so direct writes will be overwritten and can leave the Rust-side culling state out of sync. Use the `fov` setter instead.

**Example:**

```typescript
// Read the camera's world position
const position = view.camera.raw.position;

// Set FOV through the ThreeViewCamera setter (keeps engine frustum in sync)
view.camera.fov = 60;
```

---

### positionECEF

**Type:** `{ x: number; y: number; z: number }`

**Read-only**

The camera's current position in Earth-Centered, Earth-Fixed (ECEF) coordinates (meters).

**Example:**

```typescript
const pos = view.camera.positionECEF;
console.log(`ECEF: ${pos.x}, ${pos.y}, ${pos.z}`);
```

---

### positionGeographic

**Type:** `{ lng: number; lat: number; height: number }`

**Read-only**

The camera's current position in geographic coordinates.

- `lng`: Longitude (degrees)
- `lat`: Latitude (degrees)
- `height`: Height above the ellipsoid (meters)

**Example:**

```typescript
const pos = view.camera.positionGeographic;
console.log(`Lng: ${pos.lng}, Lat: ${pos.lat}, Height: ${pos.height}m`);
```

---

### orientation

**Type:** `{ heading: number; pitch: number; roll: number }`

**Read-only**

The camera's current orientation.

- `heading`: Azimuth angle (degrees, 0 = North, clockwise)
- `pitch`: Elevation angle (degrees, negative = looking down)
- `roll`: Roll angle (degrees)

**Example:**

```typescript
const { heading, pitch, roll } = view.camera.orientation;
console.log(`Heading: ${heading}°, Pitch: ${pitch}°, Roll: ${roll}°`);
```

---

### fov

**Type:** `number | undefined` (getter) / `number` (setter)

The vertical field of view in degrees. The horizontal extent follows from the viewport aspect ratio.

Setting accepts the range `1`–`179`. Values outside this range (and `NaN`) are ignored. Reading returns `undefined` if the engine is not yet initialized.

**Example:**

```typescript
// Narrow FOV for a telephoto effect
view.camera.fov = 30;

// Wide FOV for a panoramic effect
view.camera.fov = 90;

console.log(`FOV: ${view.camera.fov}°`);
```

---

### near

**Type:** `number` (getter / setter)

The near clipping plane distance (meters). Must be greater than `0`.

**Example:**

```typescript
// Read the current near plane
console.log(view.camera.near);

// Set the near plane
view.camera.near = 0.5;
```

---

### far

**Type:** `number` (getter / setter)

The far clipping plane distance (meters). Must be greater than `near`.

**Example:**

```typescript
// Read the current far plane
console.log(view.camera.far);

// Set the far plane
view.camera.far = 1e9;
```

---

### options

**Type:** `CameraOptions` (setter)

Configures the camera's interactive control behavior. All fields are optional. Only the specified fields are updated.

```typescript
type CameraOptions = {
  autoAdjustNearFar?: boolean;
  minimumZoomDistance?: number;
  maximumZoomDistance?: number;
  spinSpeed?: number;
  zoomSpeed?: number;
  spinDuration?: number;
  zoomDuration?: number;
  translateDuration?: number;
  enableSpin?: boolean;
  enableZoom?: boolean;
  enableTilt?: boolean;
  enableCollisionDetection?: boolean;
};
```

| Option | Type | Default | Description |
|---|---|---|---|
| `autoAdjustNearFar` | `boolean` | `true` | Automatically adjust near/far clipping planes based on camera altitude |
| `minimumZoomDistance` | `number` | ~6,356,752 | Minimum distance from the Earth's center (meters) that zooming, moving and tilting can bring the camera to. While a terrain layer with a source exists, this distance is lowered by the depth at which [`exaggeration`](../../../three/material/terrain-material/#exaggeration) draws ground 11,034 m below the ellipsoid (deeper than the Challenger Deep; 11,034 m without exaggeration), so the camera can reach every sea floor. Otherwise, when `exaggeration` moves sea level below the ellipsoid, it is lowered by the same amount. |
| `maximumZoomDistance` | `number` | ~63,567,523 | Maximum distance from the Earth's center (meters) that zooming and moving can bring the camera to |
| `spinSpeed` | `number` | `2.0` | Multiplier for mouse drag rotation speed |
| `zoomSpeed` | `number` | `0.6` | Multiplier for scroll wheel and pinch zoom speed. Outside follow mode, one input moves the camera at most half way to the surface at the center of the view, and zooming out at most doubles that distance. Zooming in stops at the near plane distance from that surface. Where nothing is measured at the center of the view (the sky, or a hole while tiles load), that surface is the loaded terrain under the camera, taken as level, or the ellipsoid where no terrain is loaded there; when the view misses it, the distance is straight down to it, and a zoom-in, which then moves the camera away from it, moves at least as far as from 10 m above it. A zoom-out looking past that surface backs the camera down toward it, so it scales with the distance straight down when that is nearer than a surface measured ahead. Below that surface, one input moves the camera at least as far as it would 10 m from it, and a zoom-out moves it back as far as a zoom-in moves it on, unless a surface is measured nearer ahead: then the distance to that surface scales the step. With `enableCollisionDetection` set to `false`, this changes near the surface and below it. |
| `spinDuration` | `number` | `500` | Spin inertia duration after releasing mouse drag (ms) |
| `zoomDuration` | `number` | `100` | Time over which one scroll wheel or pinch input moves the camera (ms). It does not change how far the camera moves. `0` or less moves it at once. |
| `translateDuration` | `number` | `500` | Translation inertia duration (ms) |
| `enableSpin` | `boolean` | `true` | Whether drag/swipe rotation is enabled |
| `enableZoom` | `boolean` | `true` | Whether scroll wheel and pinch/spread zoom are enabled |
| `enableTilt` | `boolean` | `true` | Whether tilt interactions (Ctrl+left drag, right-click drag, double-swipe, or rotate gestures) are enabled |
| `enableCollisionDetection` :since[0.3.2] | `boolean` | `true` | Whether the camera is kept above the ground. With `true`, the camera stays at least the near plane distance (1 m below about 29 km at the equator, 36 km at latitude 35° and 50 km at the poles) above the loaded terrain at its longitude and latitude: where a drag, its inertia, a flight, follow mode, [`setCamera()`](../threeview-functions/#setcamera), [`lookAt()`](../threeview-functions/#lookat), [`flyTo()`](../threeview-functions/#flyto), [`moveCamera()`](../threeview-functions/#movecamera) or [`rotateAroundAxis()`](../threeview-functions/#rotatearoundaxis) would take it lower, it is lifted straight up, keeping its orientation. The lift lasts only while the ground needs it: a drag rides over a ridge and comes back down to its own height, follow mode keeps its offset, and a camera placed too low settles down to the height asked for once finer terrain lowers the ground. Outside follow mode, a wheel or pinch zoom, a new drag (also during the inertia of the last one) and `moveCamera()` start from the camera shown; [`positionGeographic`](#positiongeographic) reports it. Only terrain counts, not 3D Tiles or models; without a terrain layer, or in [`cameraFreeLook()`](../threeview-functions/#camerafreelook), the camera is not lifted. In follow mode, switching it off puts the camera back at its offset. Scroll wheel and pinch zoom stop at the near plane distance from the surface at the center of the view. With `false`, the camera is never lifted, and wheel and pinch zoom pass terrain and models and go on below the surface: within about 10 m of the surface on the view ray, ahead of the camera or behind it, one input moves the camera as far as it would from 10 m away. Below a surface it passed, zoom in either direction scales with the distance back to that surface (at least 10 m), so each step grows gradually with the depth and a zoom-out moves back the same way; a zoom-in scales with a surface measured ahead instead when that one is nearer. Tilts there turn about a point as far ahead, and drags scale with that distance. That surface stops counting once it lies off the line of the view by more than 10% of the distance back to it (within 10 m of it, 0.5 m plus 5% of that distance), as after a tilt or twist of more than about 3° or a drag that moves the camera that far sideways, and once a method such as `flyTo`, `moveCamera` or `rotateAroundAxis` moves the camera. Then the distance to a model ahead, or to the loaded terrain under the camera (the ellipsoid where none is loaded there), sets the step instead. The camera stops at `minimumZoomDistance`, by default about 14 km below the ellipsoid at latitude 35° and less toward the poles, and lower while a terrain layer with a source exists (see `minimumZoomDistance`): lower it to go deeper. To show models below the terrain, also set [`hideUnderground`](../globe/#hideunderground) to `false`. |

**Example:**

```typescript
// Disable all interactive controls (e.g. for programmatic camera only)
view.camera.options = {
  enableSpin: false,
  enableZoom: false,
  enableTilt: false,
};

// Tune inertia feel
view.camera.options = {
  spinDuration: 1000,
  zoomDuration: 50,
  translateDuration: 800,
};

// Keep the camera within about 500 km of the surface
// (zoom distances are measured from the Earth's center)
view.camera.options = {
  maximumZoomDistance: 6_378_137 + 500_000,
};

// Let the camera go below the ground to look at underground models
view.camera.options = {
  enableCollisionDetection: false,
};
view.globe.hideUnderground = false;
```

## Events

`ThreeViewCamera` inherits from `EventHandler` and emits the following events. Subscribe with `on()` and unsubscribe with `off()`.

User interaction and the camera movement methods all raise events. So does a frame in which only [`enableCollisionDetection`](#options) moves the camera, lifting it or letting it settle as the terrain under a still camera loads: it emits `move` and `moveend` together. Instantaneous calls — `setCamera()`, `lookAt()`, `rotateAroundAxis()` and a `flyTo()` with `duration: 0` — complete within a single frame, so they emit `move` and `moveend` together and never emit `movestart`. Each event fires at most once per frame.

Follow mode is the exception: while `cameraFollow()` or `cameraFreeLook()` is active, the camera is repositioned every frame without emitting any of these events. Poll `positionGeographic` / `orientation` (for example on the view's `preRender`) to track the camera while following.

### movestart

Fired once when the camera begins a continuous movement: a user gesture, the inertia that follows it, or an animated `flyTo()`. Instantaneous changes do not fire it, because they have no movement to open.

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("movestart", () => {
  console.log("Camera started moving");
});
```

---

### move

Fired every frame while the camera is in motion, and once for each instantaneous change. Listen to this event to keep a read-out of the camera's position in sync with every change.

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("move", () => {
  const pos = view.camera.positionGeographic;
  console.log(`Moving — height: ${pos.height.toFixed(0)}m`);
});
```

---

### moveend

Fired once when the camera stops moving, and once for each instantaneous change.

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("moveend", () => {
  const pos = view.camera.positionGeographic;
  console.log(`Stopped at lng=${pos.lng.toFixed(4)}, lat=${pos.lat.toFixed(4)}`);
});
```

---

### frustumChanged

Fired when the camera's frustum parameters change (FOV, near, or far plane).

**Handler type:** `() => void`

**Example:**

```typescript
view.camera.on("frustumChanged", () => {
  console.log(`FOV: ${view.camera.fov}°`);
});
```

## Event Methods

### on()

Subscribes to a camera event.

**Syntax:**

```typescript
on(event: CameraEventName, handler: () => void): void
```

**Example:**

```typescript
const handler = () => console.log("Camera moved");
view.camera.on("move", handler);
```

---

### off()

Unsubscribes a previously registered handler.

**Syntax:**

```typescript
off(event: CameraEventName, handler: () => void): void
```

**Example:**

```typescript
view.camera.off("move", handler);
```

---

### once()

Subscribes to a camera event for a single execution, then automatically unsubscribes.

**Syntax:**

```typescript
once(event: CameraEventName, handler: () => void): void
```

**Example:**

```typescript
view.camera.once("moveend", () => {
  console.log("First move complete");
});
```

## See Also

- [ThreeView Properties](../../../three/api/threeview-properties/): `view.camera` and other view properties
- [ThreeView Functions](../../../three/api/threeview-functions/): `setCamera()`, `flyTo()`, `fitBounds()`, `lookAt()`, and other camera movement methods
