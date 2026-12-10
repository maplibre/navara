import ThreeView, {
  MotionDesc,
  eastNorthUpToFixedFrame,
  encodePositionRTE,
  geodeticToVector3,
  type MotionConfig,
  type MotionSource,
  type MotionUpdate,
  type ViewContext,
} from "@navaramap/three";
import type { InstancedGltfModelMeshDesc } from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { TileJsonPlugin } from "@navaramap/three-plugins";
import { Vector3 } from "three";

import { addButton } from "../../../../helpers/button";
import { LOCAL_DATASETS } from "../../../../helpers/constants";
import { initializeExample } from "../../../../helpers/initialize";

// Custom motion

type OrbitDescription = {
  center: { lng: number; lat: number; height: number };
  radius: number; // meters
  period: number; // seconds per turn
  count: number;
};
type OrbitMotionConfig = MotionConfig & { orbit?: OrbitDescription };
type OrbitMotionUpdate = MotionUpdate & { orbit?: Partial<OrbitDescription> };

// Places object `object` of ORBIT_COUNT on the circle, facing the way it goes.
const POSE = /* glsl */ `
uniform vec3 orbitCenterHigh;
uniform vec3 orbitCenterLow;
uniform vec3 orbitEast;
uniform vec3 orbitNorth;
uniform vec3 orbitUp;
uniform float orbitRadius;
uniform float orbitAngle;

bool nvr_motionPose(int object, out vec3 positionHigh, out vec3 positionLow, out mat3 axes) {
    float a = orbitAngle + 6.28318530718 * float(object) / float(ORBIT_COUNT);
    positionHigh = orbitCenterHigh;
    positionLow = orbitCenterLow + (orbitEast * cos(a) + orbitNorth * sin(a)) * orbitRadius;
    vec3 ahead = orbitNorth * cos(a) - orbitEast * sin(a);
    axes = mat3(cross(orbitUp, ahead), orbitUp, ahead);
    return true;
}
`;

class OrbitMotionDesc extends MotionDesc<OrbitMotionConfig, OrbitMotionUpdate> {
  private orbit: OrbitDescription;
  private uniforms = {
    orbitCenterHigh: { value: new Vector3() },
    orbitCenterLow: { value: new Vector3() },
    orbitEast: { value: new Vector3() },
    orbitNorth: { value: new Vector3() },
    orbitUp: { value: new Vector3() },
    orbitRadius: { value: 0 },
    orbitAngle: { value: 0 },
  };

  constructor(view: ThreeView, ctx: ViewContext, config: OrbitMotionConfig) {
    super(view, ctx, config);
    if (!config.orbit) throw new Error("orbit config is required");
    this.orbit = config.orbit;
  }

  protected createSource(): MotionSource {
    const { center, radius, count } = this.orbit;
    const u = this.uniforms;
    const origin = geodeticToVector3(center);
    encodePositionRTE(origin, u.orbitCenterHigh.value, u.orbitCenterLow.value);
    const frame = eastNorthUpToFixedFrame(origin);
    u.orbitEast.value.setFromMatrixColumn(frame, 0).normalize();
    u.orbitNorth.value.setFromMatrixColumn(frame, 1).normalize();
    u.orbitUp.value.setFromMatrixColumn(frame, 2).normalize();
    u.orbitRadius.value = radius;
    return {
      shader: {
        vertex: POSE,
        uniforms: u,
        defines: { ORBIT_COUNT: count },
        cacheKey: `orbit|${count}`,
      },
      objects: Int32Array.from({ length: count }, (_, i) => i),
      object: (index) => ({ id: index, properties: {} }),
    };
  }

  protected disposeSource(): void {
    // Nothing to free: the uniforms are reused by the next source.
  }

  override onUpdateConfig(updates: OrbitMotionUpdate): void {
    super.onUpdateConfig(updates);
    if (!updates.orbit) return;
    this.orbit = { ...this.orbit, ...updates.orbit };
    this.rebuild();
  }

  // Advances by the time since the last frame, so a new period changes the
  // speed without moving anyone.
  private lastTime?: number;
  update(time: number): void {
    if (this.lastTime !== undefined) {
      this.uniforms.orbitAngle.value +=
        (((time - this.lastTime) / 1000) * 2 * Math.PI) / this.orbit.period;
    }
    this.lastTime = time;
  }
}

const view = new ThreeView<DefaultDescriptions | { motion: OrbitMotionConfig }>(
  { shadow: true },
);

const defaultPlugin = new DefaultPlugin();
view.addPlugin(defaultPlugin);
const tilejson = new TileJsonPlugin();
view.addPlugin(tilejson);

await view.init();

view.registerMotion("orbit", OrbitMotionDesc);
// The orbit and the walk only advance while the view keeps rendering.
view.animation = true;

view.atmosphere.date = new Date("2026-07-16T05:00:00Z");
view.addLight({ ambient: { intensity: 0.5 } });
view.addLight({ sun: { intensity: 2, applyColor: true } });

const CENTER = { lng: 139.7652, lat: 35.6812, height: 0 };

view.setCamera({ ...CENTER, distance: 95, heading: 30, pitch: -32, roll: 0 });
view.camera.fov = 30;

const basemap = await tilejson.addSource({
  type: "raster-tile",
  url: "https://papers.reearth.land/styles/papers-light/tilejson.json",
});
view.addLayer({ type: "raster", source: basemap });

const people = view.addMesh<InstancedGltfModelMeshDesc>({
  gltfModels: {
    url: LOCAL_DATASETS.personGLB.url,
    castShadow: true,
    animationActiveClip: "walk0",
    animationAutoPlay: true,
  },
});

// 25 m around in 110 s is a walk of about 1.4 m/s.
const orbit = view.addMotion<OrbitMotionDesc>({
  orbit: { center: CENTER, radius: 25, period: 110, count: 24 },
  targets: [people],
});

let crowded = false;
const button = addButton("More people", () => {
  crowded = !crowded;
  orbit.update({ orbit: { count: crowded ? 72 : 24 } });
  button.textContent = crowded ? "Fewer people" : "More people";
});

initializeExample(view, [people]);
