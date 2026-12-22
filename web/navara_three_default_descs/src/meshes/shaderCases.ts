import {
  Color,
  defineMeshShaderCases,
  type MeshShaderCases,
} from "@navaramap/three";
import {
  Data3DTexture,
  DataTexture,
  FloatType,
  Matrix4,
  RGBAFormat,
  Vector3,
} from "three";
import type { FontData } from "three/examples/jsm/loaders/FontLoader.js";

import { createArcLine, ArclineMeshDesc } from "./ArclineMeshDesc";
import { ArrowHelperDesc, createArrowHelper } from "./ArrowHelperDesc";
import { AxesHelperDesc, createAxesHelper } from "./AxesHelperDesc";
import { BoxMeshDesc, createBoxMesh } from "./BoxMeshDesc";
import { createCylinderMesh, CylinderMeshDesc } from "./CylinderMeshDesc";
import { createGlowGlobeMesh, GlowGlobeMeshDesc } from "./GlowGlobeMeshDesc";
import { gltfModel, instancedGltfModels } from "./gltf/gltfShaderCases";
import {
  createInstancedBoxes,
  InstancedBoxMeshDesc,
} from "./InstancedBoxMeshDesc";
import {
  createInstancedCylinders,
  InstancedCylinderMeshDesc,
} from "./InstancedCylinderMeshDesc";
import {
  createInstancedPlanes,
  InstancedPlaneMeshDesc,
} from "./InstancedPlaneMeshDesc";
import {
  createInstancedSpheres,
  InstancedSphereMeshDesc,
} from "./InstancedSphereMeshDesc";
import { createPlaneMesh, PlaneMeshDesc } from "./PlaneMeshDesc";
import { createRainMesh, RainMeshDesc } from "./RainMeshDesc";
import { createSkyBoxMesh, SkyBoxMeshDesc } from "./SkyBoxMeshDesc";
import type { SkyMeshOptions } from "./skyMesh";
import { createSkyMesh, SkyMeshDesc } from "./SkyMeshDesc";
import { createSmoothLine, SmoothLineMeshDesc } from "./SmoothLineMeshDesc";
import { createSnowMesh, SnowMeshDesc } from "./SnowMeshDesc";
import { createSphereMesh, SphereMeshDesc } from "./SphereMeshDesc";
import { Stars, type StarsOptions } from "./stars";
import { StarsDesc } from "./StarsDesc";
import {
  createText3DMesh,
  Text3DMeshDesc,
  type Text3DOptions,
} from "./Text3DMeshDesc";
import type { TextFont } from "./Text3DMeshDesc/font";
import { createTextGeometry } from "./Text3DMeshDesc/geometry";
import { createTubeMesh, TubeMeshDesc } from "./TubeMeshDesc";

/**
 * The textures the view's atmosphere hands a sky or stars descriptor
 * (`view.atmosphere.onTexturesReady`), as 1-texel stand-ins: their presence
 * turns on `HAS_HIGHER_ORDER_SCATTERING_TEXTURE`.
 */
function atmosphereTextures() {
  const texture3D = () => {
    const texture = new Data3DTexture(new Float32Array(4), 1, 1, 1);
    texture.format = RGBAFormat;
    texture.type = FloatType;
    texture.needsUpdate = true;
    return texture;
  };
  const texture2D = () => {
    const texture = new DataTexture(
      new Float32Array(4),
      1,
      1,
      RGBAFormat,
      FloatType,
    );
    texture.needsUpdate = true;
    return texture;
  };
  return {
    transmittanceTexture: texture2D(),
    irradianceTexture: texture2D(),
    scatteringTexture: texture3D(),
    higherOrderScatteringTexture: texture3D(),
  };
}

/** Two points about 630 m apart, for the line descriptors. */
const LINE_ENDS = [
  { lng: 139.76, lat: 35.68 },
  { lng: 139.767, lat: 35.68 },
];

const rain = defineMeshShaderCases({
  desc: RainMeshDesc,
  build: (config) => createRainMesh(config),
  cases: [
    { name: "following the camera", config: {}, passKeys: ["transparent"] },
    {
      name: "fixed in place",
      config: { followCamera: false },
      passKeys: ["opaque"],
    },
  ],
});

const snow = defineMeshShaderCases({
  desc: SnowMeshDesc,
  build: (config) => createSnowMesh(config),
  cases: [
    { name: "following the camera", config: {}, passKeys: ["transparent"] },
    {
      name: "fixed in place",
      config: { followCamera: false },
      passKeys: ["opaque"],
    },
  ],
});

/**
 * A sky's options, with what the view gives it besides: the atmosphere's
 * textures, and a shadow length (from the clouds effect), which turns on
 * `HAS_SHADOW_LENGTH`.
 */
type SkyCase = {
  sky: SkyMeshOptions;
  atmosphere?: boolean;
  shadowLength?: boolean;
};

const sky = defineMeshShaderCases<SkyCase>({
  desc: SkyMeshDesc,
  build: (config, env) => {
    const skyMesh = createSkyMesh(config.sky, env);
    if (config.atmosphere) skyMesh.setTextures(atmosphereTextures());
    if (config.shadowLength) {
      skyMesh.raw.material.shadowLength = {
        map: new DataTexture(new Float32Array(4), 1, 1, RGBAFormat, FloatType),
      };
    }
    return skyMesh.raw;
  },
  cases: [
    {
      name: "with the sun and moon",
      config: { sky: {} },
      passKeys: ["opaque"],
    },
    {
      name: "without the sun and moon",
      config: { sky: { sun: false, moon: false } },
      passKeys: ["opaque"],
    },
    {
      name: "as an environment map",
      config: { sky: { envMap: true } },
      passKeys: ["skyEnvMap"],
    },
    {
      name: "with the atmosphere's textures",
      config: { sky: {}, atmosphere: true },
      passKeys: ["opaque"],
    },
    {
      name: "with the atmosphere's textures and a shadow length",
      config: { sky: {}, atmosphere: true, shadowLength: true },
      passKeys: ["opaque"],
    },
  ],
});

/** Stars' options, and whether the atmosphere's textures are set. */
type StarsCase = { stars: StarsOptions; atmosphere?: boolean };

/**
 * Two stars in the catalogue format `StarsGeometry` reads, 10 bytes each:
 * the direction as three normalized int16, then the magnitude and the RGB
 * color as normalized uint8.
 */
function starsFixture(): ArrayBuffer {
  const data = new ArrayBuffer(20);
  const view = new DataView(data);
  const stars = [
    { direction: [1, 0, 0], magnitude: 64, color: [255, 240, 220] },
    { direction: [0, 0, -1], magnitude: 200, color: [200, 220, 255] },
  ];
  stars.forEach(({ direction, magnitude, color }, i) => {
    direction.forEach((d, axis) =>
      view.setInt16(i * 10 + axis * 2, d * 32767, true),
    );
    view.setUint8(i * 10 + 6, magnitude);
    color.forEach((c, channel) => view.setUint8(i * 10 + 7 + channel, c));
  });
  return data;
}

const stars = defineMeshShaderCases<StarsCase>({
  desc: StarsDesc,
  // `Stars.fromUrl` builds the same, then copies in the fetched catalogue.
  build: (config) => {
    const built = new Stars(starsFixture(), config.stars);
    if (config.atmosphere) built.setTextures(atmosphereTextures());
    return built.raw;
  },
  cases: [
    { name: "as the background", config: { stars: {} }, passKeys: ["opaque"] },
    {
      name: "in front of the sky",
      config: { stars: { background: false } },
      passKeys: ["opaque"],
    },
    {
      name: "with the atmosphere's textures",
      config: { stars: {}, atmosphere: true },
      passKeys: ["opaque"],
    },
  ],
});

const arcLines = defineMeshShaderCases({
  desc: ArclineMeshDesc,
  build: (config) => createArcLine(config),
  cases: [
    {
      name: "solid",
      config: { arcLines: { geometry: LINE_ENDS } },
      passKeys: ["mrt"],
    },
    {
      name: "dashed and transparent",
      config: {
        arcLines: {
          geometry: LINE_ENDS,
          dashed: true,
          transparent: true,
          opacity: 0.5,
        },
      },
      passKeys: ["mrt"],
    },
    {
      name: "pickable",
      config: { arcLines: { geometry: LINE_ENDS }, pickable: true },
      passKeys: ["mrt"],
      pickable: true,
    },
  ],
});

const smoothLines = defineMeshShaderCases({
  desc: SmoothLineMeshDesc,
  build: (config) => createSmoothLine(config),
  cases: [
    {
      name: "solid, with its points",
      config: {
        smoothLines: {
          points: LINE_ENDS.map(({ lng, lat }) => ({ lng, lat, height: 50 })),
        },
      },
      passKeys: ["mrt"],
    },
    {
      name: "dashed, without its points",
      config: {
        smoothLines: {
          points: LINE_ENDS.map(({ lng, lat }) => ({ lng, lat, height: 50 })),
          dashed: true,
          showPoints: false,
        },
      },
      passKeys: ["mrt"],
    },
    {
      name: "pickable, with its points",
      config: {
        smoothLines: {
          points: LINE_ENDS.map(({ lng, lat }) => ({ lng, lat, height: 50 })),
        },
        pickable: true,
      },
      passKeys: ["mrt"],
      pickable: true,
    },
  ],
});

const axesHelper = defineMeshShaderCases({
  desc: AxesHelperDesc,
  build: (config) => createAxesHelper(config),
  cases: [{ name: "default", config: {}, passKeys: ["opaque"] }],
});

const arrowHelper = defineMeshShaderCases({
  desc: ArrowHelperDesc,
  build: (config) => createArrowHelper(config),
  cases: [
    {
      name: "default",
      config: {
        direction: { x: 0, y: 0, z: 1 },
        color: new Color().setStyle("#ff0000"),
      },
      passKeys: ["opaque"],
    },
  ],
});

/**
 * The scenes a mesh with selective effects is drawn in: the opaque scene,
 * and the MRT scene while an effect, a G-buffer or the MRT pass needs it
 * (`MeshDescWithSelectiveEffect.getPassKey`).
 */
const SELECTIVE_EFFECT_PASS_KEYS = ["opaque", "mrt"];

/** Half opaque, which the view blends. */
const SEE_THROUGH = { transparent: true, opacity: 0.5 };

const boxes = defineMeshShaderCases({
  desc: BoxMeshDesc,
  build: (config) => createBoxMesh(config),
  cases: [
    {
      name: "opaque",
      config: { box: {} },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { box: SEE_THROUGH },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    { name: "draped", config: { box: { draped: true } }, passKeys: ["draped"] },
    {
      name: "pickable",
      config: { box: {}, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

const spheres = defineMeshShaderCases({
  desc: SphereMeshDesc,
  build: (config) => createSphereMesh(config),
  cases: [
    {
      name: "opaque",
      config: { sphere: {} },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { sphere: SEE_THROUGH },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "pickable",
      config: { sphere: {}, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

const cylinders = defineMeshShaderCases({
  desc: CylinderMeshDesc,
  build: (config) => createCylinderMesh(config),
  cases: [
    {
      name: "opaque",
      config: { cylinder: {} },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { cylinder: SEE_THROUGH },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "draped",
      config: { cylinder: { draped: true } },
      passKeys: ["draped"],
    },
    {
      name: "pickable",
      config: { cylinder: {}, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

/** Two points 1.4 m apart, the fewest a tube takes. */
const TUBE_POINTS = [
  { x: 0, y: 0, z: 0 },
  { x: 1, y: 1, z: 0 },
];

const tubes = defineMeshShaderCases({
  desc: TubeMeshDesc,
  build: (config) => createTubeMesh(config),
  cases: [
    {
      name: "opaque",
      config: { tube: { points: TUBE_POINTS } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { tube: { points: TUBE_POINTS, ...SEE_THROUGH } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "pickable",
      config: { tube: { points: TUBE_POINTS }, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

const planes = defineMeshShaderCases({
  desc: PlaneMeshDesc,
  build: (config) => createPlaneMesh(config),
  cases: [
    {
      name: "opaque",
      config: { plane: {} },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { plane: SEE_THROUGH },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "pickable",
      config: { plane: {}, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

const glowGlobe = defineMeshShaderCases({
  desc: GlowGlobeMeshDesc,
  build: (config) => createGlowGlobeMesh(config),
  cases: [{ name: "default", config: {}, passKeys: ["opaque"] }],
});

const skyBox = defineMeshShaderCases({
  desc: SkyBoxMeshDesc,
  // The view's sun direction and camera, standing in.
  build: (config) =>
    createSkyBoxMesh(config, new Vector3(0, 0, 1), new Matrix4()),
  cases: [{ name: "default", config: {}, passKeys: ["opaque"] }],
});

/** A typeface.json font of one square glyph, `a`, which also stands for `?`. */
const SQUARE_FONT: TextFont = {
  dataFor: (): FontData => {
    const square = {
      ha: 1000,
      x_min: 0,
      x_max: 1000,
      o: "m 0 0 l 0 1000 l 1000 1000 l 1000 0 ",
    };
    return {
      glyphs: { a: square, "?": square },
      familyName: "Test",
      ascender: 1250,
      descender: -500,
      underlinePosition: 0,
      underlineThickness: 0,
      boundingBox: { xMin: 0, xMax: 1000, yMin: -500, yMax: 1250 },
      resolution: 1000,
      original_font_information: {},
    };
  },
};

const text3D = defineMeshShaderCases<Text3DOptions>({
  desc: Text3DMeshDesc,
  // `Text3DMeshDesc` builds the geometry the same way once its font loads.
  build: (options) =>
    createText3DMesh(createTextGeometry(SQUARE_FONT, options), options),
  cases: [
    {
      name: "opaque",
      config: { text: "a" },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { text: "a", ...SEE_THROUGH },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
  ],
});

/** Two instances, the second with a color of its own. */
const CHILDREN = [
  { position: { x: -1, y: 0, z: 0 } },
  { position: { x: 1, y: 0, z: 0 }, color: new Color().setStyle("#ff0000") },
];

const instancedBoxes = defineMeshShaderCases({
  desc: InstancedBoxMeshDesc,
  build: (config) => createInstancedBoxes(config),
  cases: [
    {
      name: "opaque",
      config: { boxes: { children: CHILDREN } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { boxes: { children: CHILDREN, ...SEE_THROUGH } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "pickable",
      config: { boxes: { children: CHILDREN }, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

const instancedSpheres = defineMeshShaderCases({
  desc: InstancedSphereMeshDesc,
  build: (config) => createInstancedSpheres(config),
  cases: [
    {
      name: "opaque",
      config: { spheres: { children: CHILDREN } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { spheres: { children: CHILDREN, ...SEE_THROUGH } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "pickable",
      config: { spheres: { children: CHILDREN }, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

const instancedCylinders = defineMeshShaderCases({
  desc: InstancedCylinderMeshDesc,
  build: (config) => createInstancedCylinders(config),
  cases: [
    {
      name: "opaque",
      config: { cylinders: { children: CHILDREN } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { cylinders: { children: CHILDREN, ...SEE_THROUGH } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "pickable",
      config: { cylinders: { children: CHILDREN }, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

const instancedPlanes = defineMeshShaderCases({
  desc: InstancedPlaneMeshDesc,
  build: (config) => createInstancedPlanes(config),
  cases: [
    {
      name: "opaque",
      config: { planes: { children: CHILDREN } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "transparent",
      config: { planes: { children: CHILDREN, ...SEE_THROUGH } },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
    },
    {
      name: "pickable",
      config: { planes: { children: CHILDREN }, pickable: true },
      passKeys: SELECTIVE_EFFECT_PASS_KEYS,
      pickable: true,
    },
  ],
});

/** The shader cases of the mesh descriptors this package exports. */
export const MESH_SHADER_CASES = [
  rain,
  snow,
  sky,
  stars,
  arcLines,
  smoothLines,
  axesHelper,
  arrowHelper,
  boxes,
  spheres,
  cylinders,
  tubes,
  planes,
  glowGlobe,
  skyBox,
  text3D,
  instancedBoxes,
  instancedSpheres,
  instancedCylinders,
  instancedPlanes,
  gltfModel,
  instancedGltfModels,
] as MeshShaderCases<unknown>[];
