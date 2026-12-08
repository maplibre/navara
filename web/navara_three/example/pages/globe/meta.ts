import type { DevPageMeta } from "../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_core/src/globe/**",
    "crates/navara_globe",
    "crates/navara_wasm_types/src/globe.rs",
    "web/navara_three/src/passes/CustomRenderPass.ts",
    "crates/navara_camera/src/system.rs",
  ],
  lookFor:
    'The `view.globe` settings (color, hideUnderground, transparent, opacity, wireframe) on a GSI terrain + 3D Tiles scene: each pane control should change the globe live, e.g. a transparent globe shows what is under the ground and hideUnderground hides it again. With the camera option enableCollisionDetection off, wheel zoom passes the terrain and reaches the underground buildings (with hideUnderground off; the "Underground mall view" button looks at them from 46 m at a shallow angle); with it on (the default), zoom stops above the ground and the camera stays above the terrain.',
  params: {},
  evidenceFor: [315, 354, 403, 432, 1089],
} satisfies DevPageMeta;
