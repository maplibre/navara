import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/core/MotionDesc.ts",
    "web/navara_three/src/mesh/instanceMotion.ts",
    "web/navara_three_default_descs/src/motions/**",
    "web/navara_three_default_descs/src/meshes/Instanced*MeshDesc.ts",
    "web/navara_three_default_descs/src/meshes/gltf/**",
    "shaders/glsl/chunks/moving_object_*",
    "shaders/glsl/chunks/sampled_position_motion_pars_vertex.glsl",
    "shaders/glsl/movingObjectEvaluate.*",
    "crates/navara_wasm_api/src/moving_object.rs",
    "web/navara_three_plugins/src/CZMLPlugin/**",
  ],
  lookFor:
    "Objects circling Tokyo Station move as the time slider plays: one `sampledPositions` motion moves a car mesh, a lantern mesh and the walkers' mesh, each taking the objects of its `kind`. Each faces the way it moves, every mesh but the `points`, `planes` and `chunkless` walkers casts a shadow, and a click picks the object's id. The pane switches the walkers' mesh, shows or hides the cars and the lanterns, and turns those shadows on and off, so the cost of each can be compared.",
  params: {
    n: "Number of objects (default 2000).",
    target:
      "Mesh that first draws the walkers, which the pane's `target` switches: `points` (default), `spheres`, `boxes`, `cylinders`, `planes`, `skinned` (the skinned Soldier glTF playing its walk in `phases` groups), or `chunkless`, a `ShaderMaterial` that projects through `modelViewMatrix` and `instanceMatrix` itself, with only the chunks `setupMaterialForMRT` adds (`<common>` and logarithmic depth).",
    phases:
      "With `target=skinned`, the `motionPhases` of the walkers' mesh (default 8).",
    case: "`long-span` adds an object sampled a year before the others, so the times the GPU compares are a year from the epoch.",
    czml: "URL of a CZML document to show instead, paused at its start (`window.movingObjects.doc`).",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
