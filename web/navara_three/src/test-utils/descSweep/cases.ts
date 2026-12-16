import { ToneMappingMode } from "@navaramap/three-default-descs";

import { Color, geodeticToVector3, TERRARIUM_ELEVATION_DECODER } from "../..";

import type { BootedView, RegisteredKind, SweepView } from "./harness";

type MeshInput = Parameters<SweepView["addMesh"]>[0];
type EffectInput = Parameters<SweepView["addEffect"]>[0];
type LightInput = Parameters<SweepView["addLight"]>[0];

type Deletable = { delete(): void };

/**
 * One configuration of a descriptor, drawn by the sweep on its own: it adds
 * what it draws, the sweep renders until a program it binds was not bound
 * before, and deletes it again.
 */
export type SweepCase = {
  kind: RegisteredKind | "layer" | "view";
  /** The registered key it covers. */
  key: string;
  /** What the case selects, e.g. `transparent`; `default` for none. */
  variant: string;
  /**
   * Adds what the case needs drawn before what it checks (the lit box a
   * light shades), before the programs the view binds are noted: their own
   * programs do not count as the case's.
   */
  setup?(booted: BootedView): Deletable[] | Promise<Deletable[]>;
  /** Adds what the case checks, and returns what to delete after it. */
  add(booted: BootedView): Deletable[] | Promise<Deletable[]>;
  /** Where the camera looks from during the case, when not {@link CAMERA}. */
  camera?: typeof CAMERA;
  /**
   * Why the case binds no program of its own, when what it changes is a
   * uniform or a draw state rather than shader code: the case then checks
   * only that it draws without an error.
   */
  sameProgramsBecause?: string;
};

/** The camera every case draws from: 400 m over Tokyo, 30° down, facing north. */
export const CAMERA = {
  lng: 139.76,
  lat: 35.68,
  height: 400,
  heading: 0,
  pitch: -30,
  roll: 0,
};

/**
 * Where the camera's view meets the ground, 400 m / tan 30° ≈ 693 m north
 * of it (1° of latitude ≈ 110.9 km there).
 */
export const CAMERA_TARGET = { lng: 139.76, lat: 35.68 + 693 / 110_940 };
const TARGET = CAMERA_TARGET;

/** Places a mesh at the target, `height` metres up. */
const at = (height = 0) => ({ geodetic: { ...TARGET, height } });

/** Offsets in metres from the target, as lng/lat/height. */
const offset = (east: number, north: number, height = 0) => ({
  lng: TARGET.lng + east / (111_320 * Math.cos((TARGET.lat * Math.PI) / 180)),
  lat: TARGET.lat + north / 110_940,
  height,
});

/** A square of `size` metres around the target, as a ring. */
const square = (size: number, height = 0) => [
  offset(-size / 2, -size / 2, height),
  offset(size / 2, -size / 2, height),
  offset(size / 2, size / 2, height),
  offset(-size / 2, size / 2, height),
];

const ACCENT = new Color().setStyle("#0091ff");

/** A 2×2 block of instances 60 m apart in the mesh's local frame. */
const BLOCK = [-30, 30].flatMap((x) => [-30, 30].map((z) => ({ x, y: 0, z })));

/**
 * The 2×2 block around the target as ECEF positions, for `points`; a
 * function, as the conversion needs the engine the view loads.
 */
const ecefBlock = () =>
  [-30, 30].flatMap((east) =>
    [-30, 30].map((north) => {
      const { x, y, z } = geodeticToVector3(offset(east, north, 10));
      return { x, y, z };
    }),
  );

/**
 * This module's URL. Held apart from `new URL(…)`: Vite rewrites
 * `new URL(path, import.meta.url)` at build time, and to `undefined` for a
 * path outside the package's assets.
 */
const here = import.meta.url;

/** A file of the example pages' public assets, served by Vite. */
const asset = (path: string) =>
  new URL(`../../../example/public/${path}`, here).href;

/** A fixture next to the sweep. */
const fixture = (name: string) => new URL(`./fixtures/${name}`, here).href;

const mesh =
  (config: MeshInput) =>
  ({ view }: BootedView): Deletable[] => [view.addMesh(config)];

const effect =
  (config: EffectInput) =>
  ({ view }: BootedView): Deletable[] => [view.addEffect(config)];

/**
 * Resolves once `handle` emits `load`, or rejects after `ms`: within the
 * sweep's deadline for a case, so a case that times out still deletes it.
 */
function loaded(
  handle: { ref: { on(event: "load", listener: () => void): unknown } },
  what: string,
  ms = 45_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${what} did not load in ${ms} ms`)),
      ms,
    );
    handle.ref.on("load", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Resolves once the colorGradingLUT effect of `handle` holds a LUT of
 * `size` (the neutral one it starts with is 8), or rejects after `ms`.
 */
async function lutOfSize(
  handle: { ref: { raw?: unknown } },
  size: number,
  what: string,
  ms = 45_000,
): Promise<void> {
  const deadline = performance.now() + ms;
  for (;;) {
    const raw = handle.ref.raw as
      { rawEffect?: { lut?: { image?: { width?: number } } } } | undefined;
    if (raw?.rawEffect?.lut?.image?.width === size) return;
    if (performance.now() > deadline) {
      throw new Error(`${what} did not load in ${ms} ms`);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

/** A lit box at the target, for the cases that change lighting. */
const litBox = (view: SweepView, castShadow = false) =>
  view.addMesh({
    ...at(75),
    box: { width: 150, height: 150, depth: 150, color: ACCENT, castShadow },
  });

/** A box that takes part in `effectId`, so selective effects have a mask. */
const selectiveBox = (view: SweepView, effectId: string) =>
  view.addMesh({
    ...at(75),
    box: {
      width: 150,
      height: 150,
      depth: 150,
      color: ACCENT,
      emissiveColor: new Color(1, 0.5, 0),
      emissiveIntensity: 2,
    },
    effectIds: [effectId],
  });

const box = { width: 150, height: 150, depth: 150, color: ACCENT };

/** Every mesh case: each registered key, and the options that change its shaders. */
export const MESH_CASES: SweepCase[] = [
  { kind: "mesh", key: "rain", variant: "default", add: mesh({ rain: {} }) },
  {
    kind: "mesh",
    key: "rain",
    variant: "followCamera false",
    add: mesh({ rain: { followCamera: false } }),
  },
  { kind: "mesh", key: "snow", variant: "default", add: mesh({ snow: {} }) },
  { kind: "mesh", key: "sky", variant: "default", add: mesh({ sky: {} }) },
  {
    kind: "mesh",
    key: "sky",
    variant: "envMap",
    add: mesh({ sky: { envMap: true } }),
  },
  {
    kind: "mesh",
    key: "sky",
    variant: "no sun or moon",
    add: mesh({ sky: { sun: false, moon: false } }),
  },
  {
    kind: "mesh",
    key: "skyBox",
    variant: "default",
    add: mesh({ skyBox: {} }),
  },
  { kind: "mesh", key: "stars", variant: "default", add: mesh({ stars: {} }) },
  {
    kind: "mesh",
    key: "stars",
    variant: "background false",
    add: mesh({ stars: { background: false } }),
  },
  {
    kind: "mesh",
    key: "box",
    variant: "default",
    add: mesh({ ...at(75), box }),
  },
  {
    kind: "mesh",
    key: "box",
    variant: "transparent",
    add: mesh({ ...at(75), box: { ...box, transparent: true, opacity: 0.5 } }),
  },
  {
    kind: "mesh",
    key: "box",
    variant: "draped",
    add: mesh({ ...at(0), box: { ...box, draped: true } }),
  },
  {
    kind: "mesh",
    key: "box",
    variant: "lit false",
    add: mesh({ ...at(75), box, lit: false }),
  },
  {
    kind: "mesh",
    key: "box",
    variant: "lit true",
    add: mesh({ ...at(75), box, lit: true }),
  },
  {
    kind: "mesh",
    key: "box",
    variant: "pickable",
    add: mesh({ ...at(75), box, pickable: true }),
  },
  {
    kind: "mesh",
    key: "sphere",
    variant: "default",
    add: mesh({ ...at(75), sphere: { radius: 75, color: ACCENT } }),
  },
  {
    kind: "mesh",
    key: "cylinder",
    variant: "default",
    add: mesh({
      ...at(75),
      cylinder: { radiusTop: 60, radiusBottom: 60, height: 150, color: ACCENT },
    }),
  },
  {
    kind: "mesh",
    key: "cylinder",
    variant: "draped",
    add: mesh({
      ...at(0),
      cylinder: {
        radiusTop: 60,
        radiusBottom: 60,
        height: 150,
        color: ACCENT,
        draped: true,
      },
    }),
  },
  {
    kind: "mesh",
    key: "plane",
    variant: "default",
    add: mesh({ ...at(75), plane: { width: 150, height: 150, color: ACCENT } }),
  },
  {
    kind: "mesh",
    key: "tube",
    variant: "default",
    add: mesh({
      ...at(0),
      tube: {
        points: [
          { x: -60, y: 0, z: 0 },
          { x: 0, y: 100, z: 0 },
          { x: 60, y: 0, z: 0 },
        ],
        radius: 15,
        color: ACCENT,
      },
    }),
  },
  {
    kind: "mesh",
    key: "glowGlobe",
    variant: "default",
    add: mesh({ glowGlobe: {} }),
  },
  {
    kind: "mesh",
    key: "axesHelper",
    variant: "default",
    add: mesh({ ...at(50), axesHelper: { size: 150 } }),
  },
  {
    kind: "mesh",
    key: "arrowHelper",
    variant: "default",
    add: mesh({
      ...at(0),
      arrowHelper: { direction: { x: 0, y: 1, z: 0 }, length: 150 },
    }),
  },
  {
    kind: "mesh",
    key: "gltfModel",
    variant: "static model",
    async add({ view }) {
      const handle = view.addMesh({
        ...at(0),
        gltfModel: { url: asset("glTF/motion/car.glb") },
        scale: { x: 20, y: 20, z: 20 },
      });
      await loaded(handle, "car.glb");
      return [handle];
    },
  },
  {
    kind: "mesh",
    key: "gltfModel",
    variant: "skinned model, castShadow",
    async add({ view }) {
      const handle = view.addMesh({
        ...at(0),
        gltfModel: { url: asset("glTF/Fox/Fox.glb"), castShadow: true },
        scale: { x: 1, y: 1, z: 1 },
      });
      await loaded(handle, "Fox.glb");
      return [handle];
    },
  },
  {
    kind: "mesh",
    key: "splat",
    variant: "default",
    async add({ view }) {
      const handle = view.addMesh({
        ...at(20),
        splat: {
          url: asset("splat/Pencil sharpener shaped like a duck/duck.spz"),
          lod: false,
        },
        scale: { x: 50, y: 50, z: 50 },
      });
      return [handle];
    },
  },
  {
    kind: "mesh",
    key: "text3D",
    variant: "default",
    async add({ view }) {
      const handle = view.addMesh({
        ...at(20),
        text3D: {
          text: "Navara",
          font: asset("fonts/roboto/Roboto[wdth,wght].ttf"),
          size: 60,
          depth: 20,
          color: ACCENT,
        },
      });
      return [handle];
    },
  },
  {
    kind: "mesh",
    key: "arcLines",
    variant: "default",
    add: mesh({
      arcLines: {
        geometry: [offset(-300, 0), offset(300, 0)],
        thickness: 4,
      },
    }),
  },
  {
    kind: "mesh",
    key: "arcLines",
    variant: "dashed, transparent",
    add: mesh({
      arcLines: {
        geometry: [offset(-300, 0), offset(300, 0)],
        thickness: 4,
        dashed: true,
        transparent: true,
        opacity: 0.5,
      },
    }),
  },
  {
    kind: "mesh",
    key: "smoothLines",
    variant: "default",
    add: mesh({
      smoothLines: {
        points: [offset(-200, 0, 50), offset(0, 0, 150), offset(200, 0, 50)],
        lineWidth: 6,
      },
    }),
  },
  {
    kind: "mesh",
    key: "smoothLines",
    variant: "dashed, no points",
    add: mesh({
      smoothLines: {
        points: [offset(-200, 0, 50), offset(0, 0, 150), offset(200, 0, 50)],
        lineWidth: 6,
        dashed: true,
        showPoints: false,
      },
    }),
  },
  {
    kind: "mesh",
    key: "polygon",
    variant: "default (clamped)",
    add: mesh({ polygon: { positions: square(300), color: ACCENT } }),
  },
  {
    kind: "mesh",
    key: "polygon",
    variant: "clamped, ellipsoid normals",
    add: mesh({
      polygon: {
        positions: square(300),
        color: ACCENT,
        useGroundNormals: false,
      },
    }),
  },
  {
    kind: "mesh",
    key: "polygon",
    variant: "extruded",
    add: mesh({
      polygon: {
        positions: square(300),
        color: ACCENT,
        clampToGround: false,
        extrudedHeight: 100,
      },
    }),
  },
  {
    kind: "mesh",
    key: "polygon",
    variant: "extruded, sides shaded as surface, transparent",
    add: mesh({
      polygon: {
        positions: square(300),
        color: ACCENT,
        clampToGround: false,
        extrudedHeight: 100,
        shadeSidesAsSurface: true,
        transparent: true,
        opacity: 0.5,
      },
    }),
  },
  {
    kind: "mesh",
    key: "polygon",
    variant: "water",
    add: mesh({
      polygon: {
        positions: square(300),
        color: ACCENT,
        water: true,
      },
    }),
  },
  {
    kind: "mesh",
    key: "polyline",
    variant: "default (clamped)",
    add: mesh({
      polyline: { positions: square(300), color: ACCENT, width: 6 },
    }),
  },
  {
    kind: "mesh",
    key: "polyline",
    variant: "unclamped, dashed",
    add: mesh({
      polyline: {
        positions: square(300, 50),
        color: ACCENT,
        width: 6,
        clampToGround: false,
        dashArray: [4, 2],
      },
    }),
  },
  {
    kind: "mesh",
    key: "polyline",
    variant: "blur, gradient",
    add: mesh({
      polyline: {
        positions: square(300),
        color: ACCENT,
        width: 6,
        blur: 2,
        gradient: [
          { progress: 0, color: new Color(1, 0, 0) },
          { progress: 1, color: new Color(0, 0, 1) },
        ],
      },
    }),
  },
  {
    kind: "mesh",
    key: "boxes",
    variant: "default",
    add: mesh({
      ...at(30),
      boxes: {
        color: ACCENT,
        children: BLOCK.map((position) => ({
          position,
          width: 40,
          height: 60,
          depth: 40,
        })),
      },
    }),
  },
  {
    kind: "mesh",
    key: "boxes",
    variant: "transparent",
    add: mesh({
      ...at(30),
      boxes: {
        color: ACCENT,
        children: BLOCK.map((position) => ({
          position,
          width: 40,
          height: 60,
          depth: 40,
        })),
        transparent: true,
        opacity: 0.5,
      },
    }),
  },
  {
    kind: "mesh",
    key: "spheres",
    variant: "default",
    add: mesh({
      ...at(30),
      spheres: {
        color: ACCENT,
        children: BLOCK.map((position) => ({ position, radius: 25 })),
      },
    }),
  },
  {
    kind: "mesh",
    key: "planes",
    variant: "default",
    add: mesh({
      ...at(30),
      planes: {
        color: ACCENT,
        children: BLOCK.map((position) => ({
          position,
          width: 50,
          height: 50,
        })),
      },
    }),
  },
  {
    kind: "mesh",
    key: "cylinders",
    variant: "default",
    add: mesh({
      ...at(30),
      cylinders: {
        color: ACCENT,
        children: BLOCK.map((position) => ({
          position,
          radius: 20,
          height: 60,
        })),
      },
    }),
  },
  {
    kind: "mesh",
    key: "gltfModels",
    variant: "static model",
    async add({ view }) {
      const handle = view.addMesh({
        ...at(0),
        gltfModels: {
          url: asset("glTF/motion/car.glb"),
          children: BLOCK.map((position) => ({
            position,
            scale: { x: 10, y: 10, z: 10 },
          })),
        },
      });
      await loaded(handle, "car.glb");
      return [handle];
    },
  },
  {
    kind: "mesh",
    key: "gltfModels",
    variant: "skinned model",
    async add({ view }) {
      const handle = view.addMesh({
        ...at(0),
        gltfModels: {
          url: asset("glTF/Fox/Fox.glb"),
          children: BLOCK.map((position) => ({ position })),
        },
      });
      await loaded(handle, "Fox.glb");
      return [handle];
    },
  },
  {
    kind: "mesh",
    key: "points",
    variant: "default",
    add: ({ view }) => [
      view.addMesh({
        points: {
          color: ACCENT,
          pixelSize: 12,
          children: ecefBlock().map((position) => ({ position })),
        },
      }),
    ],
  },
  {
    kind: "mesh",
    key: "points",
    variant: "child colors",
    add: ({ view }) => [
      view.addMesh({
        points: {
          color: ACCENT,
          pixelSize: 12,
          children: ecefBlock().map((position, i) => ({
            position,
            color: new Color(i & 1, (i >> 1) & 1, 1),
          })),
        },
      }),
    ],
  },
];

/** A motion over the instanced meshes it can move. */
export const MOTION_CASES: SweepCase[] = [
  (() => {
    // Added before the motion, which changes how their vertices are placed.
    let targets: [Deletable, Deletable, Deletable] | undefined;
    return {
      kind: "motion",
      key: "sampledPositions",
      variant: "boxes, points and gltfModels",
      async setup({ view }) {
        const boxes = view.addMesh({
          ...at(30),
          boxes: {
            color: ACCENT,
            children: [{ width: 40, height: 60, depth: 40 }],
          },
        });
        const points = view.addMesh({
          points: {
            color: ACCENT,
            pixelSize: 12,
            children: [{ position: ecefBlock()[0] }],
          },
        });
        const models = view.addMesh({
          ...at(0),
          gltfModels: {
            url: asset("glTF/motion/car.glb"),
            children: [{ scale: { x: 10, y: 10, z: 10 } }],
          },
        });
        targets = [boxes, points, models];
        await loaded(models, "car.glb");
        return targets;
      },
      add({ view }) {
        const t0 = Date.UTC(2026, 0, 1);
        const track = [offset(-100, 0, 20), offset(100, 0, 20)].flatMap((p) => [
          p.lng,
          p.lat,
          p.height,
        ]);
        return [
          view.addMotion({
            sampledPositions: {
              objects: [
                { id: "a", times: [t0, t0 + 10_000], positions: track },
              ],
              time: t0 + 5_000,
            },
            targets: targets as unknown as Parameters<
              typeof view.addMotion
            >[0]["targets"],
          }),
        ];
      },
    } satisfies SweepCase;
  })(),
];

/** Every light, over a lit box. */
export const LIGHT_CASES: SweepCase[] = [
  ...(
    [
      ["sun", { sun: {} }],
      ["ambient", { ambient: {} }],
      ["skyLightProbe", { skyLightProbe: {} }],
      ["lightProbe", { lightProbe: {} }],
    ] as [string, LightInput][]
  ).map(([key, config]): SweepCase => ({
    kind: "light",
    key,
    variant: "default",
    setup: ({ view }) => [litBox(view)],
    add: ({ view }) => [view.addLight(config)],
    ...(key === "ambient" && {
      sameProgramsBecause:
        "an ambient light is a uniform of the programs the lit box has",
    }),
  })),
  {
    kind: "light",
    key: "sun",
    variant: "castShadow",
    setup: ({ view }) => [litBox(view, true)],
    add: ({ view }) => [view.addLight({ sun: { castShadow: true } })],
  },
];

/** A selective effect with a box that takes part in it. */
const selective =
  (config: EffectInput) =>
  ({ view }: BootedView): Deletable[] => {
    const handle = view.addEffect(config);
    return [selectiveBox(view, handle.id), handle];
  };

/** Every effect, and the options that change its shaders. */
export const EFFECT_CASES: SweepCase[] = [
  {
    kind: "effect",
    key: "aerialPerspective",
    variant: "default",
    add: effect({ aerialPerspective: {} }),
  },
  {
    kind: "effect",
    key: "aerialPerspective",
    variant: "irradiance",
    add: effect({ aerialPerspective: { irradiance: true } }),
  },
  {
    kind: "effect",
    key: "aerialPerspective",
    variant: "irradiance, shadow, specular",
    setup: ({ view }) => [litBox(view)],
    add: effect({
      aerialPerspective: { irradiance: true, shadow: true, specular: true },
    }),
  },
  {
    kind: "effect",
    key: "aerialPerspective",
    variant: "no normal buffer",
    add: effect({ aerialPerspective: { useNormalBuffer: false } }),
  },
  {
    kind: "effect",
    key: "buildingWindows",
    variant: "default",
    add: selective({ buildingWindows: {} }),
  },
  {
    kind: "effect",
    key: "rainDrop",
    variant: "default",
    add: effect({ rainDrop: {} }),
  },
  {
    kind: "effect",
    key: "selectiveBloom",
    variant: "default",
    add: selective({ selectiveBloom: {} }),
  },
  {
    kind: "effect",
    key: "selectiveOutline",
    variant: "default",
    add: selective({ selectiveOutline: {} }),
  },
  {
    kind: "effect",
    key: "selectiveOutline",
    variant: "innerEdges",
    add: selective({ selectiveOutline: { innerEdges: true } }),
  },
  ...(["low", "medium", "high", "ultra"] as const).map(
    (qualityPreset): SweepCase => ({
      kind: "effect",
      key: "clouds",
      variant: `qualityPreset ${qualityPreset}`,
      add: effect({ clouds: { qualityPreset } }),
    }),
  ),
  {
    kind: "effect",
    key: "fogLight",
    variant: "no lights",
    add: effect({ fogLight: {} }),
  },
  {
    kind: "effect",
    key: "fogLight",
    variant: "a light, downsample 1",
    add: ({ view }) => [
      view.addEffect({
        fogLight: {
          lights: [
            {
              position: view.camera.raw.position.clone(),
              color: 0xffaa55,
              intensity: 5,
              radius: 500,
            },
          ],
          downsample: 1,
        },
      }),
    ],
  },
  {
    kind: "effect",
    key: "lensFlare",
    variant: "default",
    add: effect({ lensFlare: {} }),
  },
  ...(["Performance", "Low", "High", "Ultra"] as const).map(
    (quality): SweepCase => ({
      kind: "effect",
      key: "ssao",
      variant: `quality ${quality}`,
      add: effect({ ssao: { quality } }),
    }),
  ),
  {
    kind: "effect",
    key: "ssao",
    variant: "halfRes",
    add: effect({ ssao: { halfRes: true } }),
  },
  { kind: "effect", key: "ssr", variant: "default", add: effect({ ssr: {} }) },
  {
    kind: "effect",
    key: "ssr",
    variant: "no cone tracing",
    add: effect({ ssr: { useConeTracing: false } }),
  },
  {
    kind: "effect",
    key: "colorGradingLUT",
    variant: "neutral",
    add: effect({ colorGradingLUT: {} }),
  },
  ...(
    [
      [".cube", "identity.cube", 2],
      [".3dl", "identity.3dl", 2],
      ["8-bit image", "identity-4.png", 4],
    ] as const
  ).map(([variant, file, size]): SweepCase => ({
    kind: "effect",
    key: "colorGradingLUT",
    variant,
    async add({ view }) {
      const handle = view.addEffect({
        colorGradingLUT: { url: fixture(file) },
      });
      await lutOfSize(handle, size, file);
      return [handle];
    },
  })),
  ...Object.entries(ToneMappingMode)
    .filter(([, mode]) => typeof mode === "number")
    .map(([name, mode]): SweepCase => ({
      kind: "effect",
      key: "toneMapping",
      variant: `mode ${name}`,
      add: effect({ toneMapping: { mode: mode as ToneMappingMode } }),
    })),
  ...(["low", "medium", "high", "ultra"] as const).map(
    (quality): SweepCase => ({
      kind: "effect",
      key: "smaa",
      variant: `quality ${quality}`,
      add: effect({ smaa: { quality } }),
    }),
  ),
  ...(["luma", "depth"] as const).map((edgeDetectionMode): SweepCase => ({
    kind: "effect",
    key: "smaa",
    variant: `edgeDetectionMode ${edgeDetectionMode}`,
    add: effect({ smaa: { edgeDetectionMode } }),
  })),
  {
    kind: "effect",
    key: "fxaa",
    variant: "default",
    add: effect({ fxaa: {} }),
  },
  {
    kind: "effect",
    key: "underwaterFog",
    variant: "camera under water",
    // The camera is 400 m up, so a water level at 1000 m puts it under water.
    add: effect({ underwaterFog: { waterLevel: 1000 } }),
  },
];

/**
 * The depthOfField case, kept apart: it throws `Cannot read properties of
 * null (reading 'elements')` every frame, and the sweep runs it as a known
 * bug until that is fixed.
 */
export const DEPTH_OF_FIELD_CASE: SweepCase = {
  kind: "effect",
  key: "depthOfField",
  variant: "default",
  add: effect({ depthOfField: {} }),
};

/** Settings of the view that change many programs at once. */
export const VIEW_CASES: SweepCase[] = [
  {
    kind: "view",
    key: "lit",
    variant: "view.lit false",
    setup: ({ view }) => [
      litBox(view),
      view.addMesh({ polygon: { positions: square(300), color: ACCENT } }),
      view.addMesh({
        polyline: { positions: square(300), color: ACCENT, width: 6 },
      }),
    ],
    add({ view }) {
      view.lit = false;
      return [{ delete: () => (view.lit = true) }];
    },
  },
  {
    kind: "view",
    key: "addDefaultPhotorealScene",
    variant: "deferredLighting, shadow, specular",
    setup: ({ view }) => [litBox(view)],
    add({ view, plugin }) {
      const scene = plugin.addDefaultPhotorealScene({
        deferredLighting: true,
        shadow: true,
        specular: true,
      });
      return [
        ...Object.values(scene).filter((h) => h !== undefined),
        { delete: () => (view.lit = true) },
      ];
    },
  },
];

/** A GeoJSON feature of `geometry`, for the layer cases. */
const feature = (geometry: GeoJSON.Geometry): GeoJSON.Feature => ({
  type: "Feature",
  properties: {},
  geometry,
});

/** The engine's vector layers whose materials only a layer builds. */
export const LAYER_CASES: SweepCase[] = [
  {
    kind: "layer",
    key: "heatmap",
    variant: "points of a GeoJSON source",
    add({ view }) {
      const source = view.addSource({
        type: "geojson",
        data: {
          type: "FeatureCollection",
          features: [-100, 0, 100].map((east) =>
            feature({
              type: "Point",
              coordinates: [offset(east, 0).lng, offset(east, 0).lat],
            }),
          ),
        },
      });
      const layer = view.addLayer({
        type: "vector",
        source,
        heatmap: { radius: 30 },
      });
      return [layer, source];
    },
  },
  {
    kind: "layer",
    key: "polygon outline",
    variant: "extruded polygon of a GeoJSON source",
    add({ view }) {
      const source = view.addSource({
        type: "geojson",
        data: feature({
          type: "Polygon",
          coordinates: [
            [...square(300), square(300)[0]].map((p) => [p.lng, p.lat]),
          ],
        }),
      });
      const layer = view.addLayer({
        type: "vector",
        source,
        polygon: {
          color: ACCENT,
          clampToGround: false,
          extrudedHeight: 100,
          outline: true,
        },
      });
      return [layer, source];
    },
  },
];

/** A terrarium DEM, the same ramp (0 m west to 255 m east) on every tile. */
const addDem = (view: SweepView) =>
  view.addSource({
    type: "raster-dem",
    url: fixture("terrarium-ramp.png"),
    elevationDecoder: TERRARIUM_ELEVATION_DECODER(),
    tileSize: 256,
    maxZoom: 15,
  });

/** The globe's tiles: terrain, imagery and what is composited onto them. */
export const TILE_CASES: SweepCase[] = [
  {
    kind: "layer",
    key: "terrain",
    variant: "raster-dem source",
    add({ view }) {
      const dem = addDem(view);
      return [view.addLayer({ type: "terrain", source: dem }), dem];
    },
  },
  {
    kind: "layer",
    key: "raster",
    variant: "imagery",
    add({ view }) {
      const imagery = view.addSource({
        type: "raster-tile",
        url: fixture("checker.png"),
        maxZoom: 15,
      });
      return [view.addLayer({ type: "raster", source: imagery }), imagery];
    },
  },
  {
    kind: "layer",
    key: "raster",
    variant: "hillshade over terrain",
    add({ view }) {
      const dem = addDem(view);
      return [
        view.addLayer({ type: "terrain", source: dem }),
        view.addLayer({ type: "raster", source: dem, hillshade: {} }),
        dem,
      ];
    },
  },
  {
    kind: "layer",
    key: "raster",
    variant: "elevationHeatmap",
    add({ view }) {
      const dem = addDem(view);
      return [
        view.addLayer({
          type: "raster",
          source: dem,
          elevationHeatmap: {
            colorMap: new Float32Array([0, 0, 1, 1, 1, 0, 0, 1]),
            minHeight: 0,
            maxHeight: 255,
          },
        }),
        dem,
      ];
    },
  },
  {
    kind: "layer",
    key: "vector",
    variant: "clamped polygon, polyline and points of a GeoJSON source",
    add({ view }) {
      const ring = [...square(300), square(300)[0]].map((p) => [p.lng, p.lat]);
      const source = view.addSource({
        type: "geojson",
        data: {
          type: "FeatureCollection",
          features: [
            feature({ type: "Polygon", coordinates: [ring] }),
            feature({ type: "LineString", coordinates: ring }),
            feature({ type: "Point", coordinates: [TARGET.lng, TARGET.lat] }),
          ],
        },
      });
      const layer = view.addLayer({
        type: "vector",
        source,
        polygon: { color: ACCENT, clampToGround: true },
        polyline: { color: ACCENT, width: 4, clampToGround: true },
        point: { color: ACCENT, size: 10 },
      });
      return [layer, source];
    },
  },
  {
    kind: "layer",
    key: "vector",
    variant: "extruded polygon and polyline of a GeoJSON source",
    add({ view }) {
      const ring = [...square(300), square(300)[0]].map((p) => [p.lng, p.lat]);
      const source = view.addSource({
        type: "geojson",
        data: {
          type: "FeatureCollection",
          features: [
            feature({ type: "Polygon", coordinates: [ring] }),
            feature({ type: "LineString", coordinates: ring }),
          ],
        },
      });
      const layer = view.addLayer({
        type: "vector",
        source,
        polygon: { color: ACCENT, clampToGround: false, extrudedHeight: 50 },
        polyline: { color: ACCENT, width: 4, clampToGround: false, height: 60 },
      });
      return [layer, source];
    },
  },
  {
    kind: "layer",
    key: "vector",
    variant: "text labels with an outline",
    add({ view }) {
      const source = view.addSource({
        type: "geojson",
        data: feature({
          type: "Point",
          coordinates: [TARGET.lng, TARGET.lat],
        }),
      });
      const layer = view.addLayer({
        type: "vector",
        source,
        text: {
          text: "Navara",
          font: asset("fonts/roboto/Roboto[wdth,wght].ttf"),
          size: 24,
          color: ACCENT,
          outlineColor: new Color(1, 1, 1),
          outlineWidth: 2,
        },
      });
      return [layer, source];
    },
  },
  {
    kind: "layer",
    key: "vector",
    variant: "water polygons of a local PMTiles archive",
    // The archive's center, from 3 km up and 2 km south.
    camera: {
      lng: 139.6033,
      lat: 35.8801 - 2_000 / 110_940,
      height: 3_000,
      heading: 0,
      pitch: -55,
      roll: 0,
    },
    add({ view }) {
      const source = view.addSource({
        type: "vector-tile",
        url: asset("pmtiles/saitama-flood-bp002.pmtiles"),
        maxZoom: 14,
      });
      const layer = view.addLayer({
        type: "vector",
        source,
        polygon: {
          color: ACCENT,
          clampToGround: false,
          water: true,
          transparent: true,
          opacity: 0.85,
        },
      });
      return [layer, source];
    },
  },
];

/** Globe settings that change how the globe and the MRT scene are drawn. */
export const GLOBE_CASES: SweepCase[] = (
  [
    [
      "transparent",
      { transparent: true },
      "the globe's opacity is a uniform; how the pass blends it is CustomRenderPass.browser.test.ts",
    ],
    ["hideUnderground false", { hideUnderground: false }, undefined],
    ["wireframe", { wireframe: true }, "wireframe is a draw mode"],
  ] as const
).map(([variant, settings, sameProgramsBecause]): SweepCase => ({
  kind: "view",
  key: "globe",
  variant,
  sameProgramsBecause,
  // An MRT mesh under and over the surface, which the settings draw differently.
  setup: ({ view }) => [litBox(view)],
  add({ view }) {
    const globe = view.globe as unknown as Record<string, unknown>;
    const before = Object.fromEntries(
      Object.keys(settings).map((name) => [name, globe[name]]),
    );
    Object.assign(globe, settings);
    return [{ delete: () => Object.assign(globe, before) }];
  },
}));

/** Registered by the view itself, added by it, and drawn by the cases named. */
export const VIEW_INTERNAL_EFFECTS: Record<string, string> = {
  mrt: "every case: the MRT pass the view always adds",
  transparent: "every case: the transparent pass the view always adds",
  final: "every case: the final copy the view always adds",
  skyEnvMap: "mesh sky (envMap)",
  heatmap: "layer heatmap",
};
