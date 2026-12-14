import ThreeView, {
  Color,
  geodeticToVector3,
  type MeshHandle,
  type MotionHandle,
} from "@navaramap/three";
import type {
  SampledPositionMotionDesc,
  SampledPositionObject,
  SunLightDesc,
} from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import { exposeDebugProbe, waitIdle } from "@navaramap/three-testing";
import { ShaderLib, type Material, type WebGLRenderer } from "three";
import { Pane } from "tweakpane";

import {
  MATERIALS,
  MaterialMeshDesc,
  NOT_TARGETS,
  type MaterialConfig,
  type MaterialName,
} from "./materialTarget";
import {
  BOX,
  CAMERA_HEIGHT,
  CENTER,
  OBJECTS,
  SPACING,
  T0,
  T1,
  boxCentreAt,
} from "./objects";

type Descriptions = DefaultDescriptions | { mesh: MaterialConfig };

const params = new URLSearchParams(location.search);

const view = new ThreeView<Descriptions>({ shadow: true, useNormal: true });
view.addPlugin(new DefaultPlugin());
await view.init();
view.registerMesh("material", MaterialMeshDesc);
// Debug only: the view keeps its renderer private.
const renderer = (view as unknown as { _renderer: WebGLRenderer })._renderer;
if (params.get("direct") === "1") {
  const extensions = renderer.extensions;
  const has = extensions.has.bind(extensions);
  extensions.has = (name: string) =>
    name === "EXT_color_buffer_float" ? false : has(name);
}
const shaderErrors: string[] = [];
renderer.debug.onShaderError = (gl, program, vertex, fragment) => {
  shaderErrors.push(
    [
      gl.getProgramInfoLog(program),
      gl.getShaderInfoLog(vertex),
      gl.getShaderInfoLog(fragment),
    ]
      .filter(Boolean)
      .join("\n"),
  );
};

view.globe.color = new Color().setStyle("#5a5f66");
// The ground shows the boxes' shadows only as a terrain layer with
// `receiveShadow`, lit with the normals of `useNormal`.
view.addLayer({ type: "terrain", ellipsoid: { receiveShadow: true } });
view.atmosphere.date = new Date("2026-01-01T03:00:00Z");
view.addLight({ ambient: { intensity: 0.6 } });
const sun = view.addLight<SunLightDesc>({
  sun: { intensity: 2, castShadow: true, shadowFar: 3000 },
});

const CAMERAS = {
  top: { height: CAMERA_HEIGHT, pitch: -90 },
  oblique: { height: CAMERA_HEIGHT * 0.6, pitch: -40 },
};
function setCamera(kind: keyof typeof CAMERAS) {
  const { height, pitch } = CAMERAS[kind];
  // Seen from the south for the oblique view, so the objects stay in front.
  const back =
    kind === "oblique" ? height / Math.tan((-pitch * Math.PI) / 180) : 0;
  view.setCamera({
    lng: CENTER.lng,
    lat: CENTER.lat - back / 110_950,
    height,
    heading: 0,
    pitch,
    roll: 0,
  });
}

const objects: SampledPositionObject[] = OBJECTS.map((o) => ({
  id: o.id,
  times: [T0, T1],
  positions: [
    o.from.lng,
    o.from.lat,
    o.from.height,
    o.to.lng,
    o.to.lat,
    o.to.height,
  ],
  properties: {},
}));

const state = {
  material: null as MaterialName | null,
  /** The error a motion threw when it was added with the material. */
  refusal: "",
  time: T0,
  playing: true,
  shadow: true,
  /** Crosses where each box's centre must be, computed from the data. */
  expectedMarks: true,
};
let mesh: MeshHandle | undefined;
let motion: MotionHandle<SampledPositionMotionDesc> | undefined;

function select(name: MaterialName | null) {
  motion?.delete();
  mesh?.delete();
  motion = undefined;
  mesh = undefined;
  state.material = name;
  state.refusal = "";
  shaderErrors.length = 0;
  if (!name) return;
  mesh = view.addMesh<MaterialMeshDesc>({
    material: { name, capacity: OBJECTS.length },
  });
  try {
    motion = view.addMotion<SampledPositionMotionDesc>({
      sampledPositions: { objects, time: state.time },
      targets: [mesh],
    });
  } catch (error) {
    state.refusal = (error as Error).message;
  }
}

function setTime(time: number) {
  state.time = time;
  motion?.update({ sampledPositions: { time } });
  pane.refresh();
}

function setShadow(on: boolean) {
  state.shadow = on;
  sun.update({ sun: { castShadow: on } });
  pane.refresh();
}

function setPlaying(on: boolean) {
  state.playing = on;
  pane.refresh();
}

function showExpected(on: boolean) {
  state.expectedMarks = on;
  for (const mark of marks) mark.style.display = on ? "" : "none";
  pane.refresh();
}

/** Page CSS pixels where each object's box centre must be drawn now. */
function expected() {
  const rect = view.canvas.getBoundingClientRect();
  return OBJECTS.map((object) => {
    const v = geodeticToVector3(boxCentreAt(object, state.time)).project(
      view.camera.raw,
    );
    return {
      id: object.id,
      x: rect.left + ((v.x + 1) / 2) * rect.width,
      y: rect.top + ((1 - v.y) / 2) * rect.height,
    };
  });
}

/** Crosses over the canvas at the places `expected()` gives. */
const marks = OBJECTS.map(() => {
  const mark = document.createElement("div");
  Object.assign(mark.style, {
    position: "fixed",
    width: "16px",
    height: "16px",
    margin: "-8px 0 0 -8px",
    pointerEvents: "none",
    background:
      "linear-gradient(#ff2d55, #ff2d55) center / 2px 100% no-repeat, linear-gradient(#ff2d55, #ff2d55) center / 100% 2px no-repeat",
  });
  document.body.append(mark);
  return mark;
});

// Back and forth between the samples, 4 seconds each way, and the crosses
// moved with the camera, on every frame of the page.
let last = performance.now();
let forward = true;
function tick(now: number) {
  if (state.playing && motion) {
    const step = ((now - last) * (T1 - T0)) / 4000;
    let time = state.time + (forward ? step : -step);
    if (time >= T1 || time <= T0) {
      forward = time <= T0;
      time = Math.min(Math.max(time, T0), T1);
    }
    setTime(time);
  }
  last = now;
  if (state.expectedMarks) {
    expected().forEach((p, i) => {
      marks[i].style.left = `${p.x}px`;
      marks[i].style.top = `${p.y}px`;
    });
  }
  // Shader errors arrive when three compiles, after the material is selected.
  const status = describe();
  if (status !== panel.status) {
    panel.status = status;
    pane.refresh();
  }
  requestAnimationFrame(tick);
}

const LABELS: Record<MaterialName, string> = {
  basic: "MeshBasicMaterial",
  lambert: "MeshLambertMaterial",
  phong: "MeshPhongMaterial",
  standard: "MeshStandardMaterial",
  physical: "MeshPhysicalMaterial",
  toon: "MeshToonMaterial",
  matcap: "MeshMatcapMaterial",
  normal: "MeshNormalMaterial",
  depth: "MeshDepthMaterial",
  shadow: "ShadowMaterial (draws only the shadows on the boxes)",
  points: "PointsMaterial (refused)",
  dashed: "LineDashedMaterial (refused)",
  sprite: "SpriteMaterial (refused)",
  minimal: "ShaderMaterial (the docs' minimal shader)",
};

const panel = {
  material: "standard" as MaterialName,
  status: "",
  path:
    params.get("direct") === "1" ? "per vertex (?direct=1)" : "evaluation pass",
};
const describe = () => {
  if (state.refusal) return `refused:\n${state.refusal}`;
  if (shaderErrors.length > 0) return `shader error:\n${shaderErrors[0]}`;
  return state.material ? "moved" : "";
};

const pane = new Pane({ title: "Motion shaders" });
pane
  .addBinding(panel, "material", {
    options: Object.fromEntries(
      Object.keys(MATERIALS).map((name) => [
        LABELS[name as MaterialName],
        name,
      ]),
    ),
  })
  .on("change", ({ value }) => {
    select(value);
    panel.status = describe();
    pane.refresh();
  });
pane.addBinding(panel, "status", { readonly: true, multiline: true, rows: 4 });
pane.addBinding(panel, "path", { readonly: true });
pane.addBinding(state, "shadow").on("change", ({ value }) => setShadow(value));
pane
  .addBinding(state, "expectedMarks", { label: "expected places" })
  .on("change", ({ value }) => showExpected(value));
pane.addBinding(state, "playing");
pane
  .addBinding(state, "time", { min: T0, max: T1, step: 100 })
  .on("change", ({ value }) => setTime(value));
pane.addButton({ title: "Top view" }).on("click", () => setCamera("top"));
pane
  .addButton({ title: "Oblique view" })
  .on("click", () => setCamera("oblique"));
const initial = params.get("material") ?? "standard";
panel.material = initial in MATERIALS ? (initial as MaterialName) : "standard";
select(panel.material);
setCamera("oblique");
pane.refresh();
requestAnimationFrame(tick);

/**
 * The program three last drew `material` with: whether the motion patched it
 * and whether it evaluates the objects per vertex.
 */
function programOf(material: Material | undefined) {
  const program = material
    ? (
        renderer.properties.get(material) as {
          currentProgram?: { cacheKey: string };
        }
      ).currentProgram
    : undefined;
  if (!program) return null;
  return {
    moved: program.cacheKey.includes("sampledPositions|"),
    direct: program.cacheKey.includes("NVR_MO_DIRECT"),
  };
}

/** The boxes' material and the depth material their shadow is drawn with. */
function programs() {
  const raw = mesh?.ref.raw as
    { material: Material; customDepthMaterial?: Material } | undefined;
  return {
    material: programOf(raw?.material),
    depth: programOf(raw?.customDepthMaterial),
  };
}

exposeDebugProbe(
  view,
  () => ({
    ...state,
    shaderErrors: [...shaderErrors],
    programs: programs(),
    shaderLib: Object.keys(ShaderLib),
    materials: Object.keys(MATERIALS),
    notTargets: NOT_TARGETS,
    times: { t0: T0, t1: T1 },
    box: { width: BOX.width, length: BOX.length, spacing: SPACING },
  }),
  {
    select,
    setTime,
    setShadow,
    setPlaying,
    showExpected,
    topView: () => setCamera("top"),
    showPanel: (on: boolean) => {
      pane.hidden = !on;
    },
    expected,
    settle: (ms: number) => waitIdle(view, ms),
  },
);
