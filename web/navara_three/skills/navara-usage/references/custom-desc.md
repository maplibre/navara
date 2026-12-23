# Custom Descriptors — meshes, effects, lights

For expression the built-ins can't produce, extend the descriptor base classes from `@navaramap/three`: `MeshDesc`, `InstancedMeshDesc`, `EffectDesc`, `LightDesc` (all extend `BaseDesc`). Register the class, then add instances declaratively — the config object's key selects the class.

Reading and writing the depth/normal/shadow G-buffers from a descriptor: [gbuffer.md](gbuffer.md).

- **`registerMesh()` / `registerEffect()` / `registerLight()` before `init()` throw** (e.g. "Cannot read properties of undefined (reading 'mesh')"): `view.init()` creates the registries. Register custom descriptors after it (or from a plugin), and type the view with a union so `addMesh` accepts their keys: `new ThreeView<DefaultDescriptions | { mesh: MyMeshConfig }>()`.

## Lifecycle hooks (all descriptor kinds)

- `constructor(view, ctx, config)` — note: the base class stores only `id`/`visible`; declare and assign your own `config` field
- Factory: `createMesh()` (mesh), `createGeometry()`+`createMaterial()` (instanced mesh only), `createPass()` (effect — returns a `postprocessing` `Pass`, or a wrapper object exposing it as `raw`; kept as `this._instance`), `createLight()` (light)
- `onUpdateConfig(updates)` — partial updates from `handle.update()`
- `update(time)` — optional hook run before each frame that renders (call `this.requestUpdate()` in it to keep rendering); `onDestroy`; `onResize` (MeshDesc only)
- `this.view` — high-level state (camera, atmosphere, globe). `this.ctx` (`ViewContext`, API stability Tier 1 — may break between minor versions) — rendering internals: scenes (background/opaque/transparent/mrt/skyEnvMap/light/draped), pass management (`getPass`/`addPass`/`insertPassBefore`/`insertPassAfter`/`removePass`), renderer, G-buffer textures, CSM shadow helpers.

## Custom effect (post-processing) with pipeline ordering

```typescript
import { EffectDesc } from "@navaramap/three";

class VignetteEffectDesc extends EffectDesc<
  VignetteEffectConfig,
  VignetteEffectUpdate,
  Vignette
> {
  static key = "vignette";
  static insertBefore = ["smaa", "fxaa", "final"]; // declare position in the render pipeline
  static allowDuplication = true;
  private config: VignetteEffectConfig; // base class keeps only id/visible — store config yourself
  constructor(view: ThreeView, ctx: ViewContext, config: VignetteEffectConfig) {
    super(view, ctx, config);
    this.config = config;
  }
  createPass() {
    return new Vignette(this.view.camera.raw, {
      ...this.config.vignette,
      enabled: this.visible ?? true,
    });
  }
  onUpdateConfig(updates) {
    super.onUpdateConfig(updates);
    // map changed config fields onto this._instance
  }
}

view.registerEffect("vignette", VignetteEffectDesc);
const handle = view.addEffect<VignetteEffectDesc>({
  vignette: { offset: 0.5, darkness: 0.5 },
});
handle.update({ vignette: { darkness: 0.7 } }); // partial merge
```

Ordering is declared statically via `key` / `insertAfter` / `insertBefore` relative to other effects' keys. Runnable reference: `example/pages/custom-effect/` (Navara repo).

- **How the position resolves:** each `insertAfter` key is tried in order and the first existing pass wins; only when none exists are the `insertBefore` keys tried; with no match the pass is appended to the end. So `insertBefore` is a fallback, not a second constraint. Insertion resolves against passes that already exist at `addEffect` time — anchor to built-ins when possible. Built-in order: `skyEnvMap` → `mrt` → … → `transparent` → `final`.
- **Placement rule:** the built-in `transparent` pass renders overlay content that writes no depth/G-buffer data, so an effect that samples depth or G-buffer textures must run **before** it (running after it paints over that content). Either `static insertAfter = ["mrt"]` (right after MRT, which is already before `transparent`) or `static insertBefore = ["transparent"]` does it; the built-ins use `insertAfter = ["mrt"]` plus `insertBefore = ["transparent"]` as the fallback. Whole-frame screen effects (vignette, grading) go after it via `insertBefore: ["smaa", "fxaa", "final"]`.
- **Registered name vs `static key`:** `view.registerEffect(name, cls)`'s `name` is the config key that selects the class in `addEffect({ [name]: … })`; `static key` is the pass identity that other effects' `insertAfter`/`insertBefore` and `find()` match. Keep the two identical, as every built-in does.
- **Looking up other descriptors:** `this.find<T>(key)` and `this.ctx.findEffect<T>(key)` are the same lookup (by `static key`, `T | undefined`); `ctx.findLight(name)` / `ctx.findMesh(name)` match the registered name (`"sun"`, `"gltfModel"`). `find`/`findEffect` also return the view's own passes (`skyEnvMap`, `mrt`, `transparent`, `final`), which `view.effects` leaves out.

## Reading scene state from a descriptor

- **A custom effect should inherit scene config, not re-declare it** — `ctx.findLight("sun")` / `findEffect` / `findMesh` resolve active descs (see the lookup rule above), so a lighting effect reads the sun's real intensity and `view.atmosphere.sunDirection` instead of growing its own options.
- **`view.atmosphere.textures.scatteringTexture` / `higherOrderScatteringTexture` are GPU-only once rendered** — their CPU data (`image.data`) is dropped after the first upload, so they can't be read on the CPU or bound in a second `WebGLRenderer`. The 2D `transmittanceTexture` / `irradianceTexture` keep their data. Get them via `view.atmosphere.onTexturesReady(cb, needs)`, never by polling `textures`, which loads lazily.

## Custom mesh

```typescript
import { MeshDesc } from "@navaramap/three";

export class MarchingCubesDesc extends MeshDesc<Config, Update, MarchingCubes> {
  createMesh() {
    /* build and return the Three.js object; apply matrix, shadows */
  }
}
view.registerMesh("marchingCubes", MarchingCubesDesc);
view.addMesh<MarchingCubesDesc>({
  marchingCubes: { resolution: 50, material, castShadow: true },
  position: { x, y, z }, // ECEF meters (or use matrixWorld + ENU frame)
  scale: new Vector3().setScalar(1500),
});
```

`InstancedMeshDesc` adds `add/removeAt/updateAt/clear/replaceAll/count` for per-instance management. Meshes can override `getPassKey()` to choose which scene/pass they render in.

**A custom mesh that overlaps see-through content returns `"mrt"`.** The default `"opaque"` scene is drawn over the finished `"mrt"` one, which holds the layers' features, the glTF models and the built-in meshes: there, your mesh overwrites a see-through model in front of it and vanishes behind a see-through extruded polygon. Built-in Three.js materials work in `"mrt"` as they are; a custom `ShaderMaterial` calls `setupMaterialForMRT(material, { normal })`. A sky-like backdrop returns `"background"` (drawn behind the globe and the rest, color only) with `depthWrite: false`.

A descriptor that attaches materials after `createMesh()` returned (a model it loads, or loads again when its URL changes) calls `this.applyLit()` once they are under `raw`: the base class applies `lit` at creation and on `update({ lit })` only.

**Objects that move over time** (people, vehicles, aircraft with timed positions): add a motion instead of updating instances per frame. A motion (`view.addMotion`, the fourth descriptor kind) moves the instances of the meshes in its `targets` and draws nothing itself; the built-in `sampledPositions` takes `objects: [{ id, times (Unix ms), positions (lng, lat, h per sample), availability?, properties?, color? }]` and moves every target with `handle.update({ sampledPositions: { time } })`, O(1) on the CPU per frame. Samples are joined linearly in ECEF; outside the samples and `availability` an object is hidden. `handle.ref.getPosition(id, time?)` gives the same position on the CPU (camera follow).

```typescript
const buses = view.addMesh({
  scale: { x: 2, y: 2, z: 2 }, // in each bus's frame while moved
  gltfModels: { url: "bus.glb", minimumPixelSize: 24 }, // never smaller on screen
  pickable: true,
});
const people = view.addMesh({ points: { pixelSize: 6 }, pickable: true });
const flow = view.addMotion({
  sampledPositions: { objects, time },
  targets: [
    { mesh: buses, filter: ({ properties }) => properties.kind === "bus" },
    { mesh: people, filter: ({ properties }) => properties.kind === "walk" },
  ],
});
flow.update({ sampledPositions: { time: nextTime } }); // every target follows
```

- Targets: `points`, `spheres`, `boxes`, `cylinders`, `planes`, `gltfModels`. Each draws one instance per selected object. While moved, the object's frame (+Y up, +Z ahead, +X to its left, glTF faces +Z) replaces the mesh's `geodetic`/`matrix`/`matrixWorld`, and the mesh's own `position`/`rotation`/`scale` place the instance in it (`handle.update()` of them moves all instances). Size comes from `scale` only: sphere radius 1, box/plane sides 1, cylinder = shared `radiusTop`/`radiusBottom` × height 1; `children` sizes are ignored. An object's `color` is multiplied into its instance's material color (glTF: the model's own colors); without one, the material color shows as it is.
- `minimumPixelSize` is a field of the mesh's own config (`spheres`/`boxes`/`cylinders`/`planes`/`gltfModels.minimumPixelSize`; pixels, bounding-sphere diameter, default 0; `points` have none). Used only while moved, where `handle.update({ spheres: { minimumPixelSize } })` applies it.
- A mesh follows one motion at a time (a second throws). While moved, its instance methods (`add`, `replaceAll`, …) throw; removing it from `targets` (or deleting the motion) brings its `children` back.
- Changing a target's look (`buses.update({ gltfModels: { … } })`) or the motion's `targets` never repacks the samples; changing `objects` does.
- Motions move pose only. A value that changes the look over time is a feature evaluator transition ([feature-evaluator.md](feature-evaluator.md)).
- Pass a mesh handle for all objects, or `{ mesh, filter }` for a subset. The predicate receives a `MotionObject` at binding and source rebuild. Pass a new function in `motion.update({ targets })` to change the selection.
- Models draw every triangle per object (no LOD); glTF clips keep playing, skinned or not; `motionPhases` (with `motionPhaseProperty`) splits the objects into groups a share of the cycle apart, each group one more draw per mesh node. Picks report the object's `id` as `featureId`, its `properties`, and the target mesh id as `layerId`.
- A custom target implements `bindMotion` with `applyInstanceMotion(meshes, binding, { radius, minimumPixelSize?, … })` (`radius` is one instance's radius) or `moveInstances(binding, { minimumPixelSize?, batchIds? })` in an `InstancedMeshDesc` (instances placed by the mesh's `position`/`rotation`/`scale`). `MeshDesc`'s `checkMotion` checks `motionMeshes()` (`raw`, or the `InstancedMesh`es under it), so `addMotion` throws for a mesh the check finds it cannot move; override `motionMeshes()` when `bindMotion` moves other meshes. Pass meshes that share a geometry to one `applyInstanceMotion` call (a geometry another call moves is refused); the geometry keeps the `nvr_motionObject` attribute after undo, reused by the next bind and freed with the geometry, so `clone()`, `toJSON()` and merging the geometry see it. Docs: https://navara.world/docs/three/core/motion/ and https://navara.world/docs/three_default_descs/motion-desc/sampled-position-motion-desc/
- Decide whether a mesh may be moved when you design it: an `InstancedMesh` with a built-in material, or a `ShaderMaterial` with `void main() {` that places the vertex through `instanceMatrix` and `modelViewMatrix` after `#include <common>` when it has one (while moved, `instanceMatrix`, `modelViewMatrix`, `modelMatrix` and `normalMatrix` hold the moved place there, and a read before `<common>` is refused; `modelMatrix` holds the position in f32, about half a meter at the Earth's radius, so project through `modelViewMatrix`), and leaves the shadow to the motion (no `customDepthMaterial`, no vertex moved by its own code on a shadow caster). `checkInstanceMotion` refuses what it can find in the source with the fix, but not a position computed from the shader's own uniforms, a moved vertex other than `transformed`, or a matrix read inside a chunk of your own included before `<common>` (it reads the source before three expands `#include`s); the motion docs list them under "Requirements of a moved mesh". It runs the material's `onBeforeCompile` as it is when called, so put a hook that changes while moved in its moved state first, and do not change the hook while moved (remove the mesh from `targets`, change it, add it back).
- The smallest `ShaderMaterial` vertex shader a motion can move (the code after the motion's GLSL cannot read the mesh's own matrices, and names starting with `nvr_mo` or `NVR_MO` are taken; the normal line assumes an `instanceMatrix` that scales every axis alike); `setupMaterialForMRT(material, { normal: "vNormal" })` then adds `#include <common>` at its start, so all of it reads the moved matrices:

  ```glsl
  varying vec3 vNormal;
  void main() {
    vNormal = normalize(normalMatrix * mat3(instanceMatrix) * normal);
    gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  }
  ```

## Testing a custom mesh's shaders without a view

Design the descriptor so its shaders can be drawn in a test without a `ThreeView` (no frames to wait for):

- **Build in a function, wire in the desc.** `createMesh()` calls a function of the config, e.g. `createMySphere(options, env)`, and does only the view wiring (`applyShadowMaterial`, picking, `getPassKey`). What the shader reads from the view goes in as a `ShaderEnv` (`shaderEnvOf(this.ctx.getRenderer())`: the depth mode), never the view or `ctx`. An `InstancedMeshDesc` builds through `createInstancedMesh(geometry, material, children, layout)`: write what `createGeometry()`, `createMaterial()`, `getInstanceScale()` and `getInstanceColor()` return as functions those hooks call, and `build` passes the same functions to `createInstancedMesh`, with at least one child (none draws nothing).
- **Declare the cases.** `defineMeshShaderCases({ desc, build, cases: [{ name, config, passKeys }] })`, one case per config whose shader source or defines differ, with the pass keys `getPassKey()` returns for it: `"mrt"`, `"globe"` and `"draped"` get the view's G-buffer outputs, `"background"`, `"opaque"` and `"transparent"` none. A case whose config makes `createMesh()` wrap the mesh for picking also sets `pickable: true`, so the test compiles the picking code the wrapper injects: an `InstancedMesh` in a `PickableInstancedMeshWrapper`, anything else in a `PickableMeshWrapper`. `build` is synchronous: a descriptor that fetches (a URL in its config) builds from the loaded data, and its cases pass a small fixture of it (`new Stars(fixture, options)`, not `Stars.fromUrl`).
- **Draw them** in a Vitest browser mode test with `@navaramap/three-testing/shaders` (nightly only): `createShaderTarget(mode)` per `DEPTH_MODES` entry (null where the browser cannot draw it), `it.each(meshShaderDraws(cases))`, and `expect(await drawMeshShaderCase(target, cases, draw)).toEqual([])`. The draws cover three G-buffer layouts (no optional buffer, normal only, all of them: they move the outputs' locations) and the view's `lit` on and off; a material in `"draped"` also gets the drape (`setupMaterialForDrape`), which throws on a shader without `#include <logdepthbuf_vertex>`. It returns thrown errors, shader compile or link logs, WebGL errors and "drew nothing" (an empty fixture); it checks that the shaders run, not what they draw. Docs: https://navara.world/docs/three/core/custom-desc/#testing-the-shaders

## Custom motion

A motion that places objects by a rule rather than by samples subclasses `MotionDesc`: `createSource()` returns the GLSL and the objects, and per-frame state lives in uniforms.

```typescript
import ThreeView, {
  MotionDesc,
  type MotionConfig,
  type MotionSource,
  type MotionUpdate,
  type ViewContext,
} from "@navaramap/three";

type Orbit = { count: number; period: number };
type OrbitMotionConfig = MotionConfig & { orbit?: Orbit };

class OrbitMotionDesc extends MotionDesc<
  OrbitMotionConfig,
  MotionUpdate & { orbit?: Partial<Orbit> }
> {
  private orbit: Orbit;
  private uniforms = { orbitAngle: { value: 0 } /* center, axes, radius … */ };
  private lastTime?: number;
  constructor(view: ThreeView, ctx: ViewContext, config: OrbitMotionConfig) {
    super(view, ctx, config);
    if (!config.orbit) throw new Error("orbit config is required");
    this.orbit = config.orbit;
  }
  protected createSource(): MotionSource {
    const count = this.orbit.count;
    return {
      shader: {
        // defines bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes)
        vertex: POSE,
        uniforms: this.uniforms,
        defines: { ORBIT_COUNT: count },
        cacheKey: `orbit|${count}`, // must differ whenever vertex or defines do
      },
      objects: Int32Array.from({ length: count }, (_, i) => i),
      object: (index) => ({ id: index, properties: {} }),
    };
  }
  protected disposeSource(): void {}
  override onUpdateConfig(
    updates: MotionUpdate & { orbit?: Partial<Orbit> },
  ): void {
    super.onUpdateConfig(updates);
    if (!updates.orbit) return;
    this.orbit = { ...this.orbit, ...updates.orbit };
    this.rebuild(); // count is a define: new source, targets rebound
  }
  update(time: number): void {
    // advance by the frame's delta: a new period changes speed, not position
    if (this.lastTime !== undefined)
      this.uniforms.orbitAngle.value +=
        (((time - this.lastTime) / 1000) * 2 * Math.PI) / this.orbit.period;
    this.lastTime = time;
    this.requestUpdate(); // render the next frame too
  }
}
view.registerMotion("orbit", OrbitMotionDesc); // after init()
view.addMotion<OrbitMotionDesc>({
  orbit: { count: 24, period: 110 },
  targets: [people],
});
```

- **The config key must be optional** (`orbit?:`), as for custom meshes: `registerMotion` takes a constructor of `MotionConfig`, so a required key fails to type-check. Throw in the constructor when it is missing.
- `nvr_motionPose` writes the ECEF position split as `encodePositionRTE` splits it, and `axes` as unit columns (+X left, +Y up, +Z ahead: a glTF model faces +Z); it returns `false` to hide the object. The base class hides everything while the motion is not `visible`.
- **`update(time)` runs only before a frame that renders**, and the view renders only frames with a change: a motion that moves by time alone calls `this.requestUpdate()` in `update(time)`, which renders the next frame (no `view.animation = true` needed); stop calling it when nothing moves and the view goes still. A motion the app drives with `motion.update(...)` every frame is driven from `view.on("preUpdate", ...)`, which fires every frame before the view decides whether to render, so the update shows in that same frame.
- Changing a uniform's `value` moves the objects without recompiling; a change to the objects or `defines` calls `this.rebuild()` (targets get the new source, then the old one is disposed).
- `objects` lists all object indices in draw order. The base class applies each target’s optional filter to that list.
- Runnable reference: `example/pages/examples/mesh/custom-motion/` (Navara repo).

## Picking for custom meshes

Simple cases: wrap with `PickableMeshWrapper` / `PickableInstancedMeshWrapper`. Custom shaders must implement the `PickableMesh` interface and encode the 24-bit `batchId` as RGB in their fragment shader:

```typescript
class PickableTorusKnot extends Object3D implements PickableMesh {
  constructor(
    public mesh,
    ctx: ViewContext,
  ) {
    super();
    this.batchId = ctx.genGlobalBatchId() ?? 0;
    mesh.material.uniforms.uBatchId.value = this.batchId;
    ctx.registerPickableMesh("torusKnot", this); // (key: string, mesh: PickableMesh & Object3D)
  }
  onBeforePicking() {
    this.mesh.material.uniforms.uPicking.value = 1;
  }
  onAfterPicking() {
    this.mesh.material.uniforms.uPicking.value = 0;
  }
  getRenderable() {
    return this.mesh;
  }
}
// fragment shader: R = high byte, G = mid byte, B = low byte of batchId
```

Reference: `example/pages/mesh-layers/custom-pickable/main.ts` (Navara repo). Full authoring guide: https://navara.world/docs/three/core/custom-desc/
