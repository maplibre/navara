/**
 * A terrain tile on a WebGL2 driver shades each texel with the settings of
 * the layer that won it: the real composite pass writes the settings rows and
 * the atlas from a stack of layers, the real tile material draws them, and a
 * probe appended to its fragment shader writes the values it decoded. The
 * expected winner is the last layer whose texel is not transparent, worked
 * out here from the layers.
 *
 * Faults planted by hand (2026-12-22), each failing the test it names, lit
 * and unlit: a row keeping the flags of the layer before, a layer's row off
 * by one, a raster named a row, a wave index off by one, the watermask read
 * over a vector layer, rows never uploaded, row 0 recorded for every winner
 * (the property, as does a vector layer's waves replaced by the watermask's,
 * lit only); the water uniforms attached only to a program with water (a layer
 * that comes back); picking not masked by the winner's kind (picking); the
 * row's high byte dropped (past 255); the row not clamped to the texture
 * (past its rows). Planted 2026-12-23, failing "hands a pick": the outputs
 * reading the tile's own atlas in a pick, or the pick atlas after it.
 */
import * as fc from "fast-check";
import {
  Color,
  DataTexture,
  FloatType,
  Mesh,
  NearestFilter,
  OrthographicCamera,
  RedFormat,
  RGBAFormat,
  Scene,
  Vector2,
  WebGLCubeRenderTarget,
  WebGLRenderer,
  WebGLRenderTarget,
  type Texture,
} from "three";
import { afterAll, describe, expect, it } from "vitest";

import { deriveCompositeFeatures } from "../../material/enhancer/tileComposite";
import { overrideMaterialsForMRT } from "../../material/overrideMaterialsForMRT";
import { TexturizedSceneByTileCoordinates } from "../../scene";
import { IDENTITY_TERRAIN_EXAGGERATION } from "../../terrain/exaggeration";
import {
  planSlots,
  TileTextureCompositor,
  type CompositeLayer,
  type CompositeOutputs,
} from "../../tileTexture";
import {
  DEFAULT_LAYER_SETTINGS,
  type LayerSettings,
} from "../../tileTexture/layerSettings";
import {
  DEFAULT_WAVE_CONDITIONS,
  WaterState,
  type WaterWaves,
} from "../../water/waterState";

import { createTileGeometry, createTileMaterial } from "./tileMaterial";

/** Texels a side of the atlas, and pixels a side of the drawn tile. */
const SIZE = 8;
/** First vector slot, and slots in all. */
const BOUNDARY = 4;
const MAX_TEXTURES = 14;
const HANDLE = 1n;

/** What a fragment decoded, by the name of each probe's vec4. */
const PROBES = {
  lit: "vec4(tileReflectivity, tileRoughness, tileShininess, tileSpecularStrength)",
  emissive: "vec4(tileEmissiveColor, tileEmissiveIntensity)",
  water:
    "vec4(float(tileWater), tileWaveExaggeration, float(tileWaves), tileEffectIdsMask)",
  kind: "vec4(float(useSpecular), float(watermaskWater), float(isTexturizedLayer), 1.0)",
  // Declared only in a program with a water surface.
  waves: "nvrWaterWaves[tileWaves].cascades[0]",
} as const;
type Probe = keyof typeof PROBES;

overrideMaterialsForMRT();

const renderer = new WebGLRenderer({ antialias: false });
const compositor = new TileTextureCompositor({
  renderer,
  texturizedSceneByTileCoordinates: new TexturizedSceneByTileCoordinates(
    renderer,
  ),
  mercatorY: (lat) => lat,
  size: SIZE,
});
const outputs = compositor.acquire(HANDLE);
/** A second tile, drawn beside the first in a pick. */
const OTHER_HANDLE = 2n;
const otherOutputs = compositor.acquire(OTHER_HANDLE);
const water = new WaterState(1, () => new Promise<Uint8Array>(() => {}));
const maskWaves = water.createWaves(DEFAULT_WAVE_CONDITIONS).waves;
const WAVES: WaterWaves[] = [1, 2, 3].map(
  (strength) =>
    water.createWaves({ ...DEFAULT_WAVE_CONDITIONS, strength }).waves,
);
const WATERMASK_EXAGGERATION = 0.625;

const target = new WebGLRenderTarget(SIZE, SIZE, {
  type: FloatType,
  minFilter: NearestFilter,
  magFilter: NearestFilter,
});
const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
camera.position.z = 1;

const tileGeometry = () =>
  createTileGeometry({
    position: new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]),
    uv: new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
    normals: null,
    heights: null,
    indices: new Uint32Array([0, 1, 2, 2, 1, 3]),
  });

/** A tile drawing `from` whose output color is `probe`, or the shader's own. */
function tile(
  from: CompositeOutputs,
  {
    lit,
    probe,
    hasWatermask = true,
  }: { lit: boolean; probe?: Probe; hasWatermask?: boolean },
) {
  const material = createTileMaterial({
    useNormal: lit,
    color: 0x000000,
    maxTextures: MAX_TEXTURES,
    envMap: null,
    water,
    terrainExaggeration: { value: IDENTITY_TERRAIN_EXAGGERATION },
    outputs: from,
    fillQuadrants: 0,
    waterMaskWaves: () => maskWaves,
    state: () => ({
      hasNormalAttribute: false,
      features: {
        hasHillshade: false,
        hasWater: from.waves.length > 0,
        hasWatermask,
      },
    }),
  });
  material.userData.waterMaskExaggeration.value = WATERMASK_EXAGGERATION;
  const build = material.onBeforeCompile;
  const key = material.customProgramCacheKey;
  material.onBeforeCompile = (shader, r) => {
    build.call(material, shader, r);
    if (!probe) return;
    if (probe === "waves" && !shader.fragmentShader.includes("nvrWaterWaves"))
      return;
    const end = shader.fragmentShader.lastIndexOf("}");
    shader.fragmentShader = `${shader.fragmentShader.slice(0, end)}
  gl_FragColor = ${PROBES[probe]};
}`;
  };
  material.customProgramCacheKey = () => `${key.call(material)}${probe}`;
  return new Mesh(tileGeometry(), material);
}

/** Draw `mesh` and return the RGBA of each column, read in the middle row. */
function draw(mesh: Mesh): number[][] {
  renderer.setRenderTarget(target);
  renderer.setClearColor(0x000000, 0);
  renderer.clear();
  renderer.render(new Scene().add(mesh), camera);
  const pixels = new Float32Array(SIZE * 4);
  renderer.readRenderTargetPixels(target, 0, SIZE / 2, SIZE, 1, pixels);
  renderer.setRenderTarget(null);
  return Array.from({ length: SIZE }, (_, x) =>
    Array.from(pixels.subarray(x * 4, x * 4 + 4)),
  );
}

/** A layer to stack: its opaque columns, and its settings when a vector. */
type Drawn = { columns: boolean[]; color: number; settings?: LayerSettings };

const columnTexture = ({ columns, color }: Drawn): DataTexture => {
  const data = new Uint8Array(SIZE * SIZE * 4);
  for (let i = 0; i < SIZE * SIZE; i++) {
    if (!columns[i % SIZE]) continue;
    data.set([color, 0, 0, 255], i * 4);
  }
  const texture = new DataTexture(data, SIZE, SIZE);
  texture.needsUpdate = true;
  return texture;
};

const uniformMask = (value: number): Texture => {
  const mask = new DataTexture(new Uint8Array([value]), 1, 1, RedFormat);
  mask.needsUpdate = true;
  return mask;
};

/** Rasters under vectors as the layers `TileMesh` composites. */
function compositeLayers(rasters: Drawn[], vectors: Drawn[]) {
  return [...rasters, ...vectors].map((drawn, i): CompositeLayer => {
    const vector = i - rasters.length;
    return {
      kind: "raster",
      region: vector < 0 ? "raster" : "vector",
      absSlot: vector < 0 ? i : BOUNDARY + vector,
      texture: columnTexture(drawn),
      uvOffset: new Vector2(0, 0),
      uvScale: new Vector2(1, 1),
      color: new Color(1, 1, 1),
      opacity: 1,
      settings: drawn.settings,
    };
  });
}

/** Composite rasters under vectors as `TileMesh` does. */
function composite(rasters: Drawn[], vectors: Drawn[], sea: boolean) {
  const layers = compositeLayers(rasters, vectors);
  const watermask = uniformMask(sea ? 255 : 0);
  const globals = { watermask, colorMapTexture: null };
  compositor.markDirty(HANDLE, "material");
  compositor.runCompositePassIfDirty(
    HANDLE,
    planSlots(layers, BOUNDARY, MAX_TEXTURES),
    globals,
    deriveCompositeFeatures(layers, globals),
    false,
  );
  watermask.dispose();
  for (const layer of layers) layer.texture?.dispose();
}

/** What each probe of a column reads. */
function expected(winner: Drawn | undefined, sea: boolean) {
  const own = winner?.settings;
  const s = own ?? DEFAULT_LAYER_SETTINGS;
  const emissive = new Color(s.emissiveColor);
  const seaShows = sea && !own;
  const index = own?.water ? 1 + outputs.waves.indexOf(own.water) : 0;
  const waves = own?.water ?? maskWaves;
  const vec = (...values: (number | boolean)[]) =>
    values.map((v) => Math.fround(Number(v)));
  return {
    lit: vec(s.reflectivity, s.roughness, s.shininess, s.specularStrength),
    emissive: vec(emissive.r, emissive.g, emissive.b, s.emissiveIntensity),
    water: vec(
      seaShows || s.water !== undefined,
      own ? s.waveExaggeration : WATERMASK_EXAGGERATION,
      index,
      s.effectIdsMask,
    ),
    kind: vec(s.specular && !s.water, seaShows, own !== undefined, 1),
    waves: vec(...waves.cascades[0].toArray()),
  } satisfies Record<Probe, number[]>;
}

const unit = fc.float({ min: 0, max: 1, noNaN: true });
const settingsArb: fc.Arbitrary<LayerSettings> = fc.record({
  reflectivity: unit,
  roughness: unit,
  shininess: fc.float({ min: 0, max: 200, noNaN: true }),
  specularStrength: unit,
  specular: fc.boolean(),
  emissiveColor: fc.integer({ min: 0, max: 0xffffff }),
  emissiveIntensity: fc.float({ min: 0, max: 50, noNaN: true }),
  effectIdsMask: fc.integer({ min: 0, max: 255 }),
  waveExaggeration: unit,
  water: fc.option(fc.constantFrom(...WAVES), { nil: undefined }),
});
const columnsArb = fc.array(fc.boolean(), { minLength: SIZE, maxLength: SIZE });
const colorArb = fc.integer({ min: 1, max: 255 });
const rasterArb = fc.record({ columns: columnsArb, color: colorArb });
const vectorArb = fc.record({
  columns: columnsArb,
  color: colorArb,
  settings: settingsArb,
});

const winners = (stack: Drawn[]) =>
  Array.from({ length: SIZE }, (_, x) =>
    [...stack].reverse().find((drawn) => drawn.columns[x]),
  );

function disposeTile(mesh: ReturnType<typeof tile>) {
  mesh.geometry.dispose();
  mesh.material.dispose();
}

afterAll(() => {
  compositor.dispose();
  target.dispose();
  water.dispose();
  renderer.dispose();
});

describe.each([
  ["lit", true],
  ["unlit", false],
])("a %s terrain tile", (_, lit) => {
  it("shades every texel with the settings of the layer that won it, whatever the tile composited before", async () => {
    // Every run composites the same tile, so a row holds the previous run's
    // layer before it is written.
    let vectorColumns = 0;
    await fc.assert(
      fc.property(
        fc.array(rasterArb, { maxLength: BOUNDARY }),
        fc.array(vectorArb, { maxLength: MAX_TEXTURES - BOUNDARY }),
        fc.boolean(),
        (rasters, vectors, sea) => {
          composite(rasters, vectors, sea);
          const won = winners([...rasters, ...vectors]);
          vectorColumns += won.filter((w) => w?.settings).length;
          for (const probe of Object.keys(PROBES) as Probe[]) {
            if (probe === "waves" && !lit) continue;
            const mesh = tile(outputs, { lit, probe });
            const read = draw(mesh);
            disposeTile(mesh);
            expect({ [probe]: read }).toEqual({
              [probe]: won.map((winner) => expected(winner, sea)[probe]),
            });
          }
        },
      ),
      { seed: 1, numRuns: 25 },
    );
    expect(vectorColumns).toBeGreaterThan(50);
  });

  it("hands picking the color of a vector layer and nothing of a raster", () => {
    const column = (x: number) =>
      Array.from({ length: SIZE }, (_, i) => i === x);
    composite(
      [{ columns: column(1).map((on, i) => on || i === 2), color: 90 }],
      [{ columns: column(2), color: 200, settings: DEFAULT_LAYER_SETTINGS }],
      true,
    );
    const mesh = tile(outputs, { lit });
    mesh.material.userData.uPickable.value = 1;
    const read = draw(mesh);
    disposeTile(mesh);
    expect(read.map(([r]) => Math.round(r * 255))).toEqual([
      0, 0, 200, 0, 0, 0, 0, 0,
    ]);
  });

  it("hands a pick the ids of the tile drawn, also drawn again after another tile, and the display its own colors after", () => {
    const every = new Array(SIZE).fill(true);
    const vector = (color: number, columns = every): Drawn => ({
      columns,
      color,
      settings: DEFAULT_LAYER_SETTINGS,
    });
    composite([{ columns: every, color: 90 }], [vector(200)], true);
    const meshes = [outputs, otherOutputs].map((from) => tile(from, { lit }));
    const display = () => draw(meshes[0]);
    const before = display();

    /** The red bytes the pick reads of the tile, its composite run first. */
    const pick = (i: number, vectors: Drawn[]) => {
      const layers = compositeLayers([], vectors);
      compositor.compositePick(
        [HANDLE, OTHER_HANDLE][i],
        planSlots(layers, BOUNDARY, MAX_TEXTURES),
      );
      const read = draw(meshes[i]).map(([r]) => Math.round(r * 255));
      for (const layer of layers) layer.texture?.dispose();
      return read;
    };
    for (const mesh of meshes) mesh.material.userData.uPickable.value = 1;
    const half = every.map((_, x) => x < SIZE / 2);
    const first = [vector(11), vector(12, half)];
    const ids = half.map((on) => (on ? 12 : 11));
    expect(pick(0, first)).toEqual(ids);
    expect(pick(1, [vector(77)])).toEqual(every.map(() => 77));
    expect(pick(0, first)).toEqual(ids);
    expect(pick(1, [])).toEqual(every.map(() => 0));
    for (const mesh of meshes) mesh.material.userData.uPickable.value = 0;
    compositor.endPick(HANDLE);
    compositor.endPick(OTHER_HANDLE);

    expect(display()).toEqual(before);
    meshes.forEach(disposeTile);
  });

  it.each([
    {
      name: "decodes a settings row past 255 from the high byte",
      named: [0, 254, 255, 256, 511, 512, 599, 300],
      read: [0, 254, 255, 256, 511, 512, 599, 300],
    },
    {
      name: "reads the last row for a layer past the texture's rows",
      named: [598, 599, 600, 601, 767, 768, 2048, 2100],
      read: [598, 599, 599, 599, 599, 599, 599, 599],
    },
  ])("$name", ({ named, read: expected }) => {
    const rows = 600;
    const data = new Float32Array(rows * 12);
    for (let i = 0; i < rows; i++) data[i * 12] = i;
    const settings = new DataTexture(data, 3, rows, RGBAFormat, FloatType);
    settings.needsUpdate = true;
    const attr = new DataTexture(
      new Uint8Array(
        named.flatMap((i) => [(i + 1) & 255, 0, (i + 1) >> 8, 255]),
      ),
      SIZE,
      1,
    );
    attr.needsUpdate = true;
    const mesh = tile(
      { color: null, attr, normal: null, settings, waves: [] },
      { lit, probe: "lit" },
    );
    const read = draw(mesh);
    disposeTile(mesh);
    settings.dispose();
    attr.dispose();
    expect(read.map(([reflectivity]) => reflectivity)).toEqual(expected);
  });
});

it("a water layer that comes back to a tile shades with its own waves", () => {
  // The third draw reuses the first one's program, after another was built.
  const layer = (water: WaterWaves | undefined): Drawn => ({
    columns: new Array(SIZE).fill(true),
    color: 200,
    settings: { ...DEFAULT_LAYER_SETTINGS, water },
  });
  const drawWith = (drawn: Drawn) => {
    composite([], [drawn], false);
    mesh.material.needsUpdate = true;
    return draw(mesh)[0];
  };
  const [first, , last] = WAVES;
  composite([], [layer(first)], false);
  const mesh = tile(outputs, {
    lit: true,
    probe: "waves",
    hasWatermask: false,
  });
  expect(drawWith(layer(first))).toEqual(
    first.cascades[0].toArray().map(Math.fround),
  );
  drawWith(layer(undefined));
  expect(drawWith(layer(last))).toEqual(
    last.cascades[0].toArray().map(Math.fround),
  );
  disposeTile(mesh);
});

it("a tile's material lists its composite textures in userData, where the devtools count their memory", () => {
  composite([{ columns: new Array(SIZE).fill(true), color: 200 }], [], false);
  const mesh = tile(outputs, { lit: true });
  const textures = Object.values(mesh.material.userData).map(
    (uniform) => (uniform as { value?: unknown }).value,
  );
  expect(outputs.color).not.toBeNull();
  expect(textures).toContain(outputs.color);
  expect(textures).toContain(outputs.attr);
  disposeTile(mesh);
});

it("a tile with every feature leaves the cascaded shadow maps their texture units", () => {
  // WebGL 2 guarantees 16 units, 6 of which the view keeps for the cascades
  // (`tileTextureSlots`).
  const texel = new DataTexture(new Uint8Array(4), 1, 1);
  texel.needsUpdate = true;
  const material = createTileMaterial({
    useNormal: true,
    color: 0xffffff,
    maxTextures: MAX_TEXTURES,
    envMap: new WebGLCubeRenderTarget(1).texture,
    water,
    terrainExaggeration: { value: IDENTITY_TERRAIN_EXAGGERATION },
    outputs: {
      color: texel,
      attr: texel,
      normal: texel,
      settings: texel,
      waves: WAVES,
    },
    fillQuadrants: 0,
    waterMaskWaves: () => maskWaves,
    state: () => ({
      hasNormalAttribute: false,
      features: { hasHillshade: true, hasWater: true, hasWatermask: true },
    }),
  });
  const mesh = new Mesh(tileGeometry(), material);
  const known = new Set(renderer.info.programs);
  draw(mesh);
  const program = renderer.info.programs?.find((p) => !known.has(p));
  if (!program) throw new Error("the tile compiled no program of its own");

  const gl = renderer.getContext();
  const glProgram = (program as unknown as { program: WebGLProgram }).program;
  const samplers: string[] = [];
  const count = gl.getProgramParameter(glProgram, gl.ACTIVE_UNIFORMS) as number;
  for (let i = 0; i < count; i++) {
    const info = gl.getActiveUniform(glProgram, i);
    if (info?.type === gl.SAMPLER_2D || info?.type === gl.SAMPLER_CUBE) {
      samplers.push(info.name);
    }
  }
  expect(samplers).toContain("uLayerSettings");
  expect(samplers.length).toBeLessThanOrEqual(16 - 6);
  disposeTile(mesh);
});
