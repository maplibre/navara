import {
  Color,
  defineMeshShaderCases,
  type MeshShaderCases,
} from "@navaramap/three";
import { Data3DTexture, DataTexture, FloatType, RGBAFormat } from "three";

import { createArcLine, ArclineMeshDesc } from "./ArclineMeshDesc";
import { ArrowHelperDesc, createArrowHelper } from "./ArrowHelperDesc";
import { AxesHelperDesc, createAxesHelper } from "./AxesHelperDesc";
import { createRainMesh, RainMeshDesc } from "./RainMeshDesc";
import type { SkyMeshOptions } from "./skyMesh";
import { createSkyMesh, SkyMeshDesc } from "./SkyMeshDesc";
import { createSmoothLine, SmoothLineMeshDesc } from "./SmoothLineMeshDesc";
import { createSnowMesh, SnowMeshDesc } from "./SnowMeshDesc";
import { Stars, type StarsOptions } from "./stars";
import { StarsDesc } from "./StarsDesc";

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
] as MeshShaderCases<unknown>[];
