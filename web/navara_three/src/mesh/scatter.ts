import type {
  ScatterMaterial as NavaraScatterMaterial,
  ScatterMesh as NavaraScatterMesh,
} from "@navaramap/engine";
import {
  Box3,
  BufferGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  Quaternion,
  Sphere,
  Vector2,
  Vector3,
  type Material,
  type Object3D,
  type WebGLRenderer,
} from "three";

import type { Color } from "../Color";
import type { EventContext } from "../event/context";
import { createGltfLoader } from "../loaders";
import { createReplacer } from "../utils";

import { bakeImpostor, IMPOSTOR_GLSL, type Impostor } from "./impostor";
import {
  ModelMesh,
  type ModelBatchedAttributeName,
  type ModelMaterial,
  type ModelMeshMaterial,
} from "./model";
import { headingWithoutModel, modelOfHeading } from "./scatterHeading";
import { ScatterRows } from "./scatterRows";
import { canopyColorOf, type ModelPart } from "./treeCanopyColor";

/**
 * A model, loaded once per URL and shared by every tile: its levels of
 * detail, finest first (`MSFT_lod`, or the one model), each a list of parts
 * in model space (the file's node transforms baked into their geometry).
 */
type LoadedModel = {
  levels: ModelPart[][];
  height: number;
  /** Per level, the instance height on screen (CSS pixels) from which it is
   * drawn, taking over from the next coarser representation. */
  edges: number[];
  /** Roughness and metalness of its finest level, averaged over the parts'
   * surfaces: the impostor's, which has one of each. */
  surface: { roughness: number; metalness: number };
};

const IDENTITY = new Matrix4();

/** The averaged surface of `parts`, each weighted by its triangles' area. */
function surfaceOf(parts: ModelPart[]): LoadedModel["surface"] {
  let total = 0;
  let roughness = 0;
  let metalness = 0;
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  for (const { geometry, material } of parts) {
    const position = geometry.attributes.position;
    const index = geometry.index;
    const count = index ? index.count : position.count;
    let area = 0;
    for (let k = 0; k + 2 < count; k += 3) {
      const [i, j, l] = index
        ? [index.getX(k), index.getX(k + 1), index.getX(k + 2)]
        : [k, k + 1, k + 2];
      a.fromBufferAttribute(position, i);
      b.fromBufferAttribute(position, j).sub(a);
      c.fromBufferAttribute(position, l).sub(a);
      area += b.cross(c).length() / 2;
    }
    const m = material as Partial<MeshStandardMaterial>;
    total += area;
    roughness += area * (m.roughness ?? 1);
    metalness += area * (m.metalness ?? 0);
  }
  return total > 0
    ? { roughness: roughness / total, metalness: metalness / total }
    : { roughness: 1, metalness: 0 };
}

/** The meshes under `root`, their world transform baked in. */
function partsOf(root: Object3D): ModelPart[] {
  root.updateMatrixWorld(true);
  const parts: ModelPart[] = [];
  root.traverse((object) => {
    if (!(object instanceof Mesh) || object instanceof InstancedMesh) return;
    let geometry = object.geometry as BufferGeometry;
    if (!object.matrixWorld.equals(IDENTITY)) {
      geometry = geometry.clone().applyMatrix4(object.matrixWorld);
    }
    // Bounds before tiles share it: they release its CPU arrays.
    geometry.computeBoundingSphere();
    const materials = Array.isArray(object.material)
      ? object.material
      : [object.material];
    parts.push({ geometry, material: materials[0], matrix: new Matrix4() });
  });
  return parts;
}

async function readScatterModel(url: string): Promise<LoadedModel | undefined> {
  const gltf = await createGltfLoader().loadAsync(url);
  const levels: ModelPart[][] = [partsOf(gltf.scene)];
  // `MSFT_lod` on a node of the scene names its coarser levels, which no
  // scene holds.
  const nodes = (gltf.parser.json.nodes ?? []) as {
    extensions?: { MSFT_lod?: { ids?: number[] } };
  }[];
  const lods: number[][] = [];
  gltf.scene.traverse((object) => {
    const index = gltf.parser.associations.get(object)?.nodes;
    const ids =
      index === undefined ? undefined : nodes[index]?.extensions?.MSFT_lod?.ids;
    if (Array.isArray(ids)) lods.push(ids);
  });
  for (const ids of lods) {
    for (const [k, id] of ids.entries()) {
      const node = (await gltf.parser.getDependency("node", id)) as Object3D;
      (levels[k + 1] ??= []).push(...partsOf(node));
    }
  }
  const height = new Box3().setFromObject(gltf.scene).max.y;
  const kept = levels.filter((parts) => parts.length > 0);
  return kept.length > 0 && height > 0
    ? {
        levels: kept,
        height,
        edges: levelEdges(kept),
        surface: surfaceOf(kept[0]),
      }
    : undefined;
}

/**
 * Where each level takes over. The coarsest takes over from the impostor at
 * `IMPOSTOR_EDGE`, past which the impostor's views blur, however many
 * triangles it has. A finer level of `T` triangles is drawn only for
 * instances at least `√(T / TRIANGLES_PER_PIXEL)` pixels tall, so a detailed
 * level never draws more triangles than pixels can show, and each edge is
 * `EDGE_GAP` times the next coarser one or more, so hand-overs never meet.
 */
function levelEdges(levels: ModelPart[][]): number[] {
  const triangles = levels.map((parts) =>
    parts.reduce(
      (n, part) =>
        n +
        (part.geometry.index?.count ??
          part.geometry.attributes.position.count) /
          3,
      0,
    ),
  );
  const edges = new Array<number>(levels.length);
  edges[levels.length - 1] = IMPOSTOR_EDGE;
  for (let k = levels.length - 2; k >= 0; k--) {
    edges[k] = Math.max(
      Math.sqrt(triangles[k] / TRIANGLES_PER_PIXEL),
      EDGE_GAP * edges[k + 1],
    );
  }
  return edges;
}

const modelCache = new Map<string, Promise<LoadedModel | undefined>>();

/** The model at `url`, loaded on first use. */
function loadScatterModel(url: string): Promise<LoadedModel | undefined> {
  let model = modelCache.get(url);
  if (!model) {
    model = readScatterModel(url).catch((e: unknown) => {
      console.warn(`Failed to load scatter model: ${url}`, e);
      return undefined;
    });
    modelCache.set(url, model);
  }
  return model;
}

/**
 * A tile's geometry of one model part: the model's own vertex attributes,
 * shared by every tile, plus the tile's instance attributes. Disposing it
 * frees only what is the tile's own.
 */
class TileGeometry extends BufferGeometry {
  private readonly shared: BufferGeometry;

  constructor(shared: BufferGeometry) {
    super();
    this.shared = shared;
    for (const [name, attribute] of Object.entries(shared.attributes)) {
      this.setAttribute(name, attribute);
    }
    this.setIndex(shared.index);
    this.boundingSphere = shared.boundingSphere;
  }

  override dispose() {
    for (const name of Object.keys(this.shared.attributes)) {
      this.deleteAttribute(name);
    }
    this.setIndex(null);
    super.dispose();
  }
}

/** A stable number in [0, 1) from an instance's heading. */
const unitOf = (bearing: number) => {
  const x = Math.sin(bearing * 12.9898) * 43758.5453;
  return x - Math.floor(x);
};

/**
 * Instance heights on screen, in CSS pixels, where representations hand over
 * (see `levelEdges`). Each hand-over dithers across `[edge, HANDOVER × edge]`.
 * Below `IMPOSTOR_EDGE` the impostor's views (128 texels) are sharp enough.
 */
const IMPOSTOR_EDGE = 64;
/** Height on screen (CSS pixels) below which an instance with no impostor
 * to stand in for it fades out, by `HANDOVER × SMALLEST`: a model drawn at a
 * pixel or two costs all its triangles and shows nothing. */
const SMALLEST = 2;
const HANDOVER = 1.5;
const EDGE_GAP = 1.6;
/** Triangles per square pixel of instance height a level may draw. */
const TRIANGLES_PER_PIXEL = 0.25;
/**
 * Crowns a view ray may pass through in a far forest. A forest seen at a
 * grazing angle stacks many rows of impostors on each pixel, and every one
 * is shaded (the logarithmic depth buffer writes depth per fragment, so the
 * GPU cannot skip hidden ones): small instances keep only the levels whose
 * spacing lets about this many crowns cover a pixel, which still hides what
 * lies behind (all of them miss with odds e^-6).
 */
const LAYERS = 6;
/** Instance height on screen (CSS pixels) below which far forests thin to
 * `LAYERS`, fully at two thirds of it: nearer instances keep their density. */
const THIN_BELOW = 48;
/** The grazing angle's sine below which rows stack no deeper. */
const MIN_SINE = 0.02;
/** Ground spacing between instances of a level, per meter per pixel its instances
 * fade at (see `FADE_OUT_SPACING_PX` in the engine). */
const SPACING_PER_FADE_MPP = 8;

/** The camera the fade is measured from, in the shadow pass: the main
 * camera's view from the shadow camera (both near the scene, so it keeps its
 * precision as float32), and the main projection's `[1][1]`. */
type FadeCamera = {
  fromShadow: { value: Matrix4 };
  projection11: { value: number };
};

/** Uniforms of a model's instances in one layer, shared by all its tiles. */
type ScatterUniforms = {
  screenHeight: { value: number | null | undefined };
  /** Milliseconds, the view's clock. */
  time: { value: number | null | undefined };
  /** Sway of an instance top, as a fraction of the instance's height. */
  wind: { value: number };
  /** The model's height in model units. */
  modelHeight: { value: number };
  /** Instance height on screen (CSS pixels) below which far forests thin out
   * to a few layers (see `THIN_BELOW`). */
  thinBelow: { value: number };
};

/**
 * Patches the material of one representation of the instances: a part of a
 * model level, or (with `impostor`) the impostor quad. Instance matrices
 * place the instance itself: model space, Y up, origin at the foot.
 *
 * - Fade: each instance fades out as the instances of its level close up on screen,
 *   drawn in full until the ground under it is half its `instanceFadeMpp` meters
 *   per pixel, gone past it, and dithered (no blending, so it stays in the
 *   G-buffer) in between. An instance faded out is moved off screen.
 * - Levels: `edges` are the instance heights on screen (CSS pixels) where this
 *   representation takes over from the next coarser one (`x`, 0 for none)
 *   and hands over to the next finer one (`y`, 0 for none), each over
 *   `HANDOVER` times the edge. Neighbors keep complementary ranges of the
 *   same noise, so no pixel shows both or neither.
 * - Wind: a model's instance bends away from the wind, more with height, and
 *   sways around that lean, fully from the impostor's hand-over up and not
 *   at all below it. Impostors stand still.
 * - Impostor: the quad faces the view of the impostor grid nearest the
 *   camera's direction, textured with that view's base color and normal.
 *
 * With `shadowOf`, it patches a shadow depth material instead, which is drawn
 * from the light: the fade and levels are then measured from the main
 * camera, so an instance casts a shadow exactly where and as it is drawn, and an
 * impostor faces the light.
 */
function applyScatterShader(
  material: Material,
  tree: ScatterUniforms,
  edges: { value: Vector2 },
  shadowOf?: FadeCamera,
  impostor?: Impostor,
) {
  const transform = material.onBeforeCompile.bind(material);
  const programCacheKey = material.customProgramCacheKey.bind(material);
  const [modelView, projection11] = shadowOf
    ? ["nvrScatterMainModelView", "nvrScatterMainProjection11"]
    : ["modelViewMatrix", "projectionMatrix[1][1]"];
  material.onBeforeCompile = (shader, renderer) => {
    transform(shader, renderer);
    Object.assign(shader.uniforms, {
      nvrScatterScreenHeight: tree.screenHeight,
      nvrScatterTime: tree.time,
      nvrScatterWind: tree.wind,
      nvrScatterModelHeight: tree.modelHeight,
      nvrScatterThinBelow: tree.thinBelow,
      nvrScatterEdges: edges,
      ...(shadowOf && {
        nvrScatterMainFromShadow: shadowOf.fromShadow,
        nvrScatterMainProjection11: shadowOf.projection11,
      }),
      ...(impostor && {
        nvrImpostorAlbedo: { value: impostor.albedo },
        nvrImpostorNormal: { value: impostor.normal },
        nvrImpostorCenter: { value: impostor.sphere.center },
        nvrImpostorRadius: { value: impostor.sphere.radius },
        nvrImpostorFrames: { value: impostor.frames },
      }),
    });
    let vertex = createReplacer(shader.vertexShader).replace(
      "void main() {",
      `in float instanceFadeMpp;
uniform float nvrScatterScreenHeight;
uniform float nvrScatterTime;
uniform float nvrScatterWind;
uniform float nvrScatterModelHeight;
uniform float nvrScatterThinBelow;
uniform vec2 nvrScatterEdges;
${shadowOf ? "uniform mat4 nvrScatterMainFromShadow;\nuniform float nvrScatterMainProjection11;" : ""}
${
  impostor
    ? `uniform vec3 nvrImpostorCenter;
uniform float nvrImpostorRadius;
uniform float nvrImpostorFrames;
out vec2 nvrImpostorUv;
out vec3 nvrImpostorX;
out vec3 nvrImpostorY;
out vec3 nvrImpostorZ;
${IMPOSTOR_GLSL}`
    : ""
}
/** The range of the dither noise this fragment keeps. */
out vec2 nvrScatterKeep;
void main() {`,
    );
    if (impostor) {
      vertex = vertex
        .replace(
          "#include <beginnormal_vertex>",
          `#include <beginnormal_vertex>
// The camera's direction in the instance's space, from the current camera: the
// light's in the shadow pass, so the shadow is the view the light sees.
vec3 nvrViewDirection = projectionMatrix[3][3] == 1.0
  ? transpose(mat3(modelViewMatrix)) * vec3(0.0, 0.0, 1.0)
  : -transpose(mat3(modelViewMatrix)) * modelViewMatrix[3].xyz -
    (instanceMatrix * vec4(nvrImpostorCenter, 1.0)).xyz;
nvrViewDirection = normalize(inverse(mat3(instanceMatrix)) * nvrViewDirection);
nvrViewDirection = normalize(vec3(nvrViewDirection.x, max(nvrViewDirection.y, 1e-3), nvrViewDirection.z));
// The view nearest the direction: a point of the grid of views.
vec2 nvrCell = clamp(round(nvrHemiOctEncode(nvrViewDirection) * (nvrImpostorFrames - 1.0)), 0.0, nvrImpostorFrames - 1.0);
vec3 nvrFrameZ = nvrHemiOctDecode(nvrCell / (nvrImpostorFrames - 1.0));
vec3 nvrFrameX = normalize(vec3(nvrFrameZ.z, 0.0, -nvrFrameZ.x));
vec3 nvrFrameY = cross(nvrFrameZ, nvrFrameX);
objectNormal = nvrFrameZ;
{
  mat3 toView = normalMatrix * mat3(instanceMatrix);
  nvrImpostorX = normalize(toView * vec3(1.0, 0.0, 0.0));
  nvrImpostorY = normalize(toView * vec3(0.0, 1.0, 0.0));
  nvrImpostorZ = normalize(toView * vec3(0.0, 0.0, 1.0));
}`,
        )
        .replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
transformed = nvrImpostorCenter + nvrImpostorRadius * (position.x * nvrFrameX + position.y * nvrFrameY);
nvrImpostorUv = (nvrCell + position.xy * 0.5 + 0.5) / nvrImpostorFrames;`,
        );
    }
    shader.vertexShader = vertex
      .replace(
        "#include <project_vertex>",
        `{
${shadowOf ? "  mat4 nvrScatterMainModelView = nvrScatterMainFromShadow * modelViewMatrix;" : ""}
  vec3 foot = instanceMatrix[3].xyz;
  // Ground meters per CSS pixel at the instance's foot.
  float depth = -(${modelView} * vec4(foot, 1.0)).z;
  float mpp = depth * 2.0 / (${projection11} * max(nvrScatterScreenHeight, 1.0));
  // The instance's up axis in the tile's frame, its length the instance's scale.
  vec3 up = instanceMatrix[1].xyz;
  float fade = 1.0 - smoothstep(0.5 * instanceFadeMpp, instanceFadeMpp, mpp);
  float scale2 = dot(up, up);
  float instanceHeight = sqrt(scale2) * nvrScatterModelHeight;
  float pixels = depth > 0.0 ? instanceHeight / mpp : -1.0;
  {
    // Small instances of a forest seen at a grazing angle keep only the levels
    // that stack about LAYERS crowns on a pixel (see LAYERS).
    vec3 eye = -transpose(mat3(${modelView})) * ${modelView}[3].xyz;
    float sine = max(abs(dot(normalize(foot - eye), normalize(up))), ${MIN_SINE.toFixed(3)});
    float spacing = ${SPACING_PER_FADE_MPP.toFixed(1)} * instanceFadeMpp;
    float least = instanceHeight / sqrt(${LAYERS.toFixed(1)} * sine);
    float small = 1.0 - smoothstep(0.667 * nvrScatterThinBelow, nvrScatterThinBelow, pixels);
    fade *= mix(1.0, smoothstep(0.7 * least, least, spacing), small);
  }
  float rise = nvrScatterEdges.x > 0.0 ? smoothstep(nvrScatterEdges.x, ${HANDOVER.toFixed(1)} * nvrScatterEdges.x, pixels) : 1.0;
  float fall = nvrScatterEdges.y > 0.0 ? smoothstep(nvrScatterEdges.y, ${HANDOVER.toFixed(1)} * nvrScatterEdges.y, pixels) : 0.0;
  nvrScatterKeep = vec2(fade * fall, fade * rise);
${
  impostor
    ? ""
    : `  if (nvrScatterWind > 0.0) {
    vec3 fromFoot = (instanceMatrix * vec4(transformed, 1.0)).xyz - foot;
    float along = clamp(dot(fromFoot, up) / (scale2 * nvrScatterModelHeight), 0.0, 1.5);
    float phase = 6.2831853 * fract(sin(dot(foot.xy + foot.z, vec2(12.9898, 78.233))) * 43758.5453);
    float t = nvrScatterTime * 0.001;
    float sway = 0.65 + 0.3 * sin(1.7 * t + phase) + 0.05 * sin(4.3 * t + 2.0 * phase);
    // East of the instance: the tile's axes are the earth's.
    vec3 offset = normalize(cross(vec3(0.0, 0.0, 1.0), up)) * (nvrScatterWind * instanceHeight * along * along * sway *
      smoothstep(${IMPOSTOR_EDGE.toFixed(1)}, ${(HANDOVER * IMPOSTOR_EDGE).toFixed(1)}, pixels));
    transformed += inverse(mat3(instanceMatrix)) * offset;
  }`
}
}
#include <project_vertex>`,
      )
      .replace(
        "#include <logdepthbuf_vertex>",
        `#include <logdepthbuf_vertex>
if (nvrScatterKeep.y <= nvrScatterKeep.x) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);`,
      ).source;

    let fragment = createReplacer(shader.fragmentShader).replace(
      "void main() {",
      `in vec2 nvrScatterKeep;
${
  impostor
    ? `uniform sampler2D nvrImpostorAlbedo;
uniform sampler2D nvrImpostorNormal;
in vec2 nvrImpostorUv;
in vec3 nvrImpostorX;
in vec3 nvrImpostorY;
in vec3 nvrImpostorZ;`
    : ""
}
void main() {
  if (nvrScatterKeep.x > 0.0 || nvrScatterKeep.y < 1.0) {
    // Interleaved gradient noise: an even screen-door pattern.
    float noise = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if (noise < nvrScatterKeep.x || noise >= nvrScatterKeep.y) discard;
  }
${
  impostor
    ? `  // Linear filtering mixes in the empty texels' zeros: divide by coverage.
  vec4 nvrImpostorBase = texture(nvrImpostorAlbedo, nvrImpostorUv);
  if (nvrImpostorBase.a < 0.5) discard;`
    : ""
}`,
    );
    if (impostor && !shadowOf) {
      fragment = fragment
        .replace(
          "#include <color_fragment>",
          `#include <color_fragment>
diffuseColor.rgb *= nvrImpostorBase.rgb / nvrImpostorBase.a;`,
        )
        .replace(
          "#include <normal_fragment_maps>",
          `#include <normal_fragment_maps>
{
  vec4 encoded = texture(nvrImpostorNormal, nvrImpostorUv);
  vec3 n = encoded.rgb / max(encoded.a, 1e-3) * 2.0 - 1.0;
  normal = normalize(n.x * nvrImpostorX + n.y * nvrImpostorY + n.z * nvrImpostorZ);
}`,
        );
    }
    shader.fragmentShader = fragment.source;
  };
  material.customProgramCacheKey = () =>
    `${programCacheKey()}|nvr-tree${impostor ? "-impostor" : ""}${shadowOf ? "-shadow" : ""}`;
}

const WGS84_A2 = 6378137 ** 2;
const WGS84_B2 = 6356752.314245 ** 2;
const Z_AXIS = new Vector3(0, 0, 1);

/**
 * How far an instance's height on screen may drift before the tile re-sorts its
 * instances: each instance goes to every representation it may need within this
 * share, and the tile re-sorts before the camera can move it further.
 */
const MARGIN = 0.15;
/**
 * How far an instance's shadow reaches, in instance heights: as far as a sun
 * 10° above the horizon casts it. An instance out of view further than this
 * from the view's edge casts no shadow into it, so it is not drawn.
 */
const SHADOW_REACH = 6;
/**
 * Terrain samples between two neighbouring places of a moving row: a gap of
 * 30 m is sampled every 3.75 m, about the spacing of a fine terrain mesh's
 * vertices.
 */
const BUMP_SAMPLES = 7;

const _p = new Vector3();
const _up = new Vector3();
const _east = new Vector3();
const _north = new Vector3();
const _frame = new Matrix4();
const _yaw = new Quaternion();
const _instance = new Matrix4();
const _scale = new Vector3();
const _camera = new Vector3();
const _forward = new Vector3();
const _right = new Vector3();
const _cameraUp = new Vector3();
const _inverse = new Matrix4();

function modelMaterial(m: NavaraScatterMaterial): ModelMeshMaterial {
  return {
    show: m.show,
    color: m.color,
    castShadow: m.castShadow,
    receiveShadow: m.receiveShadow,
    lit: m.lit,
  } as ModelMeshMaterial;
}

/** The impostor quad's material, lit like the model's surface on average:
 * a part's metal no longer darkens the whole model (a car's chrome trim spans
 * the car). */
function impostorMaterial(model: LoadedModel): MeshStandardMaterial {
  return new MeshStandardMaterial(model.surface);
}

/**
 * The instances of a tile that one representation (a model level or the
 * impostor) draws: their instance data packed at the front of buffers shared
 * by the representation's meshes. The buffers are made when the
 * representation first has instances, sized for all of the tile's.
 */
class Bucket {
  readonly meshes: InstancedMesh[];
  /** Screen heights where it takes over and hands over, see the shader. */
  readonly edges: { value: Vector2 };
  /** `edges` for the shadow pass: the coarsest model level casts the
   * shadows of the finer ones, so it hands over to none there. */
  readonly shadowEdges: { value: Vector2 };
  /** Instances the representation draws; in the shadow pass, `shadowCount`. */
  count = 0;
  shadowCount = 0;
  /** Whether this level casts the shadows of the finer levels. */
  castsFinerShadows = false;
  /** Whether a finer level, whose shadows a coarser one casts. */
  skipsShadows = false;
  matrices?: Float32Array;
  featureIndices?: Float32Array;
  batchIds?: Float32Array;
  fadeOutMpp?: Float32Array;

  constructor(
    meshes: InstancedMesh[],
    edges: { value: Vector2 },
    shadowEdges: { value: Vector2 },
  ) {
    this.meshes = meshes;
    this.edges = edges;
    this.shadowEdges = shadowEdges;
    for (const mesh of meshes) {
      mesh.count = 0;
      mesh.visible = false;
      // Read by `ModelMesh` to set up per-feature styling; replaced when the
      // buffers are made, before the mesh is first drawn.
      mesh.geometry.setAttribute(
        "_batchid",
        new InstancedBufferAttribute(new Float32Array(1), 1),
      );
      mesh.geometry.setAttribute(
        "instanceFadeMpp",
        new InstancedBufferAttribute(new Float32Array(1), 1),
      );
    }
  }

  /** Whether an instance `pixels` tall on screen may show here, within `MARGIN`. */
  wants(pixels: number): boolean {
    const { x: rise, y: fall } = this.edges.value;
    return (
      pixels * (1 + MARGIN) >= rise &&
      (fall === 0 || pixels * (1 - MARGIN) <= HANDOVER * fall)
    );
  }

  /** Makes the buffers for `capacity` instances; false when they exist. */
  allocate(capacity: number): boolean {
    if (this.matrices) return false;
    // At least one instance: a model the tile has no instance of still uploads
    // (an empty draw) the front of its buffers.
    capacity = Math.max(capacity, 1);
    this.matrices = new Float32Array(capacity * 16);
    this.featureIndices = new Float32Array(capacity);
    this.batchIds = new Float32Array(capacity);
    this.fadeOutMpp = new Float32Array(capacity);
    this.attributes = {
      matrices: new InstancedBufferAttribute(this.matrices, 16),
      featureIndices: new InstancedBufferAttribute(this.featureIndices, 1),
      batchIds: new InstancedBufferAttribute(this.batchIds, 1),
      fadeOutMpp: new InstancedBufferAttribute(this.fadeOutMpp, 1),
    };
    this.bind();
    return true;
  }

  private attributes?: Record<
    "matrices" | "featureIndices" | "batchIds" | "fadeOutMpp",
    InstancedBufferAttribute
  >;

  /** Points the meshes at the buffers (again after `ModelMesh` set up its
   * own `batchId`). */
  bind() {
    if (!this.attributes) return;
    const { matrices, featureIndices, batchIds, fadeOutMpp } = this.attributes;
    for (const mesh of this.meshes) {
      mesh.instanceMatrix = matrices;
      mesh.geometry.setAttribute("_batchid", featureIndices);
      mesh.geometry.setAttribute("batchId", batchIds);
      mesh.geometry.setAttribute("instanceFadeMpp", fadeOutMpp);
      // three keeps the instance count of the first draw otherwise.
      delete (mesh.geometry as { _maxInstanceCount?: number })
        ._maxInstanceCount;
      mesh.visible = true;
    }
  }

  /** Uploads the packed front of the buffers and sets the draw count. */
  commit() {
    if (!this.attributes) return;
    for (const a of Object.values(this.attributes)) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, Math.max(this.shadowCount, 1) * a.itemSize);
      a.needsUpdate = true;
    }
    for (const mesh of this.meshes) mesh.count = this.count;
  }

  /** Sets the draw count for the main (`false`) or the shadow pass. */
  drawFor(shadow: boolean) {
    const count = !shadow
      ? this.count
      : this.skipsShadows
        ? 0
        : this.shadowCount;
    for (const mesh of this.meshes) mesh.count = count;
  }
}

/** One part of a representation (a model level or the impostor), as the
 * tiles of a layer share it. */
type SharedPart = {
  geometry: BufferGeometry;
  /** A new copy of the model's own material, for a tile that takes its own
   * (see `ScatterMesh.ownMaterials`). */
  source: () => Material;
  material: Material;
  /** `material`'s shadow depth material. */
  depth: Material | undefined;
};

/**
 * A model's materials for the tiles of one layer in one view, set up
 * once by `ModelMesh` and patched once: the renderer then sets each up once
 * per pass, not once per tile. Each tile still has its own shadow depth
 * materials, and takes its own copies of the rest for per-feature styling
 * (the batch texture is indexed by the tile's features).
 */
class ScatterMaterials extends ModelMesh {
  readonly model: LoadedModel;
  readonly impostor: Impostor | undefined;
  readonly uniforms: ScatterUniforms;
  /** Set by each tile before it casts its shadows. */
  readonly shadowOf: FadeCamera = {
    fromShadow: { value: new Matrix4() },
    projection11: { value: 1 },
  };
  /** Per representation (the levels finest first, then the impostor). */
  readonly parts: SharedPart[][];
  readonly edges: { value: Vector2 }[];
  /** `edges` for the shadow pass: the coarsest model level casts the
   * shadows of the finer ones, so it hands over to none there. */
  readonly shadowEdges: { value: Vector2 }[];
  private tiles = 0;
  private readonly disposers: (() => void)[] = [];
  private readonly forget: () => void;

  constructor(
    ctx: EventContext,
    model: LoadedModel,
    impostor: Impostor | undefined,
    material: NavaraScatterMaterial,
    forget: () => void,
  ) {
    const sources: { geometry: BufferGeometry; source: () => Material }[][] =
      model.levels.map((parts) =>
        parts.map((part) => ({
          geometry: part.geometry,
          source: () => part.material.clone(),
        })),
      );
    if (impostor) {
      sources.push([
        { geometry: impostor.quad, source: () => impostorMaterial(model) },
      ]);
    }
    const group = new Group();
    const templates = sources.map((parts) =>
      parts.map(({ geometry, source }) => {
        const mesh = new Mesh(geometry, source());
        group.add(mesh);
        return mesh;
      }),
    );
    super(
      ctx,
      { scene: group },
      { material: modelMaterial(material), batchLength: 0, batchIds: null },
    );
    this.model = model;
    this.impostor = impostor;
    this.forget = forget;
    this.uniforms = {
      screenHeight: ctx.uniforms.screenHeightPx,
      time: ctx.uniforms.time,
      wind: { value: material.wind ?? 0 },
      modelHeight: { value: model.height },
      thinBelow: { value: THIN_BELOW },
    };
    const levels = model.levels.length;
    const edge = (level: number) => model.edges[level];
    this.edges = model.levels.map((_, level) => ({
      value: new Vector2(
        level === levels - 1 && !impostor ? SMALLEST : edge(level),
        level === 0 ? 0 : edge(level - 1),
      ),
    }));
    if (impostor) this.edges.push({ value: new Vector2(0, edge(levels - 1)) });
    this.shadowEdges = [...this.edges];
    if (levels > 1) {
      this.shadowEdges[levels - 1] = {
        value: new Vector2(this.edges[levels - 1].value.x, 0),
      };
    }
    this.parts = templates.map((meshes, r) =>
      meshes.map((mesh, i) => {
        const shared = mesh.material as Material;
        const depth = mesh.customDepthMaterial;
        applyScatterShader(
          shared,
          this.uniforms,
          this.edges[r],
          undefined,
          r === levels ? impostor : undefined,
        );
        if (depth) {
          applyScatterShader(
            depth,
            this.uniforms,
            this.shadowEdges[r],
            this.shadowOf,
            r === levels ? impostor : undefined,
          );
        }
        // Removing a tile disposes its meshes' materials: these go with the
        // last tile instead.
        const dispose = shared.dispose.bind(shared);
        shared.dispose = () => {};
        this.disposers.push(dispose, () => depth?.dispose());
        return {
          geometry: mesh.geometry,
          source: sources[r][i].source,
          material: shared,
          depth,
        };
      }),
    );
  }

  /** The model's vertex arrays are shared by every tile and kept. */
  protected override _releaseGeometryArrays() {}

  retain() {
    this.tiles++;
  }

  /** Lets go of a tile; the last one disposes the materials. */
  release() {
    if (--this.tiles > 0) return;
    this.dispose();
    for (const dispose of this.disposers) dispose();
    this.forget();
  }

  /** Applies the layer's changed material. */
  update(material: NavaraScatterMaterial) {
    this.uniforms.wind.value = material.wind ?? 0;
    this._update(modelMaterial(material), true);
  }
}

/** The layer's shared materials per renderer, layer and model. */
const scatterMaterials = new WeakMap<
  WebGLRenderer,
  Map<string, Map<LoadedModel | Impostor, ScatterMaterials>>
>();

function scatterMaterialsOf(
  ctx: EventContext,
  layerId: string,
  model: LoadedModel,
  impostor: Impostor | undefined,
  material: NavaraScatterMaterial,
): ScatterMaterials {
  const renderer = ctx.viewContext.getRenderer();
  let byLayer = scatterMaterials.get(renderer);
  if (!byLayer) scatterMaterials.set(renderer, (byLayer = new Map()));
  let byModel = byLayer.get(layerId);
  if (!byModel) byLayer.set(layerId, (byModel = new Map()));
  // With and without its impostor, a model draws with different materials
  // (tiles built before and after an `impostor` update coexist). An impostor
  // belongs to one model, so it keys the model's materials that use it.
  const key = impostor ?? model;
  let shared = byModel.get(key);
  if (!shared) {
    const models = byModel;
    const layers = byLayer;
    shared = new ScatterMaterials(ctx, model, impostor, material, () => {
      models.delete(key);
      if (models.size === 0) layers.delete(layerId);
    });
    byModel.set(key, shared);
  }
  return shared;
}

/** A model of a tile, with its impostor when it has one, and the instance
 * height and spread of its own when it has them. */
type ModelEntry = {
  model: LoadedModel;
  impostor: Impostor | undefined;
  size?: number;
  sizeVariation?: number;
};

/**
 * The instances of a tile that draw one model: the model's representations (its
 * levels, finest first, then its impostor) and which instances they are.
 */
class ModelInstances {
  readonly shared: ScatterMaterials;
  /** Its own instance height and spread, over the material's. */
  readonly size?: number;
  readonly sizeVariation?: number;
  readonly buckets: Bucket[];
  /** The tile's indices of the instances of this model. */
  readonly instances: Uint32Array;

  /** Draws with `shared`, which it holds until `ScatterMesh.dispose`. */
  constructor(
    shared: ScatterMaterials,
    { size, sizeVariation }: ModelEntry,
    instances: Uint32Array,
  ) {
    shared.retain();
    this.shared = shared;
    this.size = size;
    this.sizeVariation = sizeVariation;
    this.instances = instances;
    this.buckets = shared.parts.map(
      (parts, r) =>
        new Bucket(
          parts.map(
            (part) =>
              new InstancedMesh(
                new TileGeometry(part.geometry),
                part.material,
                1,
              ),
          ),
          shared.edges[r],
          shared.shadowEdges[r],
        ),
    );
    // Shadows come from the coarsest model level (and the impostor): a
    // detailed level would be drawn again for each shadow cascade.
    const levels = shared.model.levels.length;
    this.buckets[levels - 1].castsFinerShadows = levels > 1;
    for (const bucket of this.buckets.slice(0, levels - 1))
      bucket.skipsShadows = true;
    // The coarsest representation has buffers from the start: its meshes
    // are drawn, so their callbacks sort the tile.
    this.coarsest.allocate(instances.length);
  }

  get model(): LoadedModel {
    return this.shared.model;
  }

  get impostor(): Impostor | undefined {
    return this.shared.impostor;
  }

  get uniforms(): ScatterUniforms {
    return this.shared.uniforms;
  }

  get coarsest(): Bucket {
    return this.buckets[this.buckets.length - 1];
  }

  /** The level that casts the finer levels' shadows, when there is one. */
  get caster(): Bucket | undefined {
    const bucket = this.buckets[this.model.levels.length - 1];
    return bucket.castsFinerShadows ? bucket : undefined;
  }
}

/**
 * A tile's instances: each instance upright on the ellipsoid normal at its position,
 * turned to its heading and scaled to its height, drawn by its model's
 * model level or impostor its height on screen calls for. The object sits at
 * the tile's RTC center.
 *
 * The tile sorts its instances into the representations on the CPU, again only
 * when the camera has moved or turned enough to change which one an instance may
 * need: a representation then draws only its own instances, so a detailed level
 * costs nothing for the instances too small for it.
 */
export class ScatterMesh extends ModelMesh {
  /** Per model index of the material's `models`; `undefined` when the
   * tile has no instance of it, or its model could not be loaded (its instances are
   * not drawn). */
  private readonly perModel: (ModelInstances | undefined)[];
  /** Per instance, its model's index in `perModel`. */
  private readonly modelIndex: Uint8Array;
  /** See `ScatterUniforms.thinBelow`. */
  private readonly thinBelow = THIN_BELOW;
  private readonly sphere = new Sphere();
  private bearings: Float32Array;
  /** Per instance, its foot (3 floats, relative to the tile's center): where
   * it stands, or drives to this frame along its row. */
  private positions: Float32Array;
  /** Per instance, the foot the engine placed it at: its place in its row. */
  private anchors: Float32Array;
  /** The rows the instances along lines drive along, when the tile has any. */
  private readonly rows?: ScatterRows;
  /** Per instance in a row: its heading less the row's direction at its own
   * place, which it keeps while driving. */
  private headingOffsets?: Float32Array;
  /** Per instance, 1 while it is off its row this frame. */
  private offRow?: Uint8Array;
  /** Per instance in a row: its row's direction where it drives this frame
   * (3 floats), and 1 while its matrix is not yet turned to it. Matrices are
   * built only for the instances drawn. */
  private directions?: Float32Array;
  private stale?: Uint8Array;
  /** Per driven instance: the instances whose places it drives between this
   * frame, and how far from the first. */
  private gapFrom?: Int32Array;
  private gapTo?: Int32Array;
  private gapFraction?: Float32Array;
  /** Per instance, for the gap from its place to the next of its row: the
   * terrain's height over the straight line between the two places at
   * `BUMP_SAMPLES` points evenly along the way, once `bumped`. Sampled the
   * first time an instance is drawn there. */
  private bumps?: Float32Array;
  private bumped?: Uint8Array;
  /** The frame time the instances were last driven for; `undefined` while
   * they stand at their places. */
  private drivenAt?: number;
  /** The tallest instance's height, meters. */
  private tallest = 0;
  /** The largest ground meters per pixel any instance is drawn at. */
  private readonly farthestFade: number;
  private readonly featureIndices: Uint32Array;
  /** Per feature, its global batch id. */
  private readonly perFeature: Uint32Array;
  /** Per instance, the batch id of its feature. */
  private readonly instanceBatchIds: Float32Array;
  private readonly fadeOutMpp: Float32Array;
  private material: NavaraScatterMaterial;
  /** Per instance: its matrix (instance space to the tile's) and height, meters. */
  private matrices: Float32Array;
  private heights: Float32Array;
  /** The camera the instances were last sorted for, `undefined` to re-sort. */
  private sortedFor?: { position: Vector3; forward: Vector3; scale: number };
  /** Whether the meshes draw with the tile's own materials. */
  private ownsMaterials = false;
  /** Per feature, 1 when per-feature styling hides it. */
  private readonly hiddenFeatures: Uint8Array;

  constructor(
    ctx: EventContext,
    /** Per model of the material's `models` (or its one `url`). */
    models: (ModelEntry | undefined)[],
    t: NavaraScatterMesh,
    layerId: string,
    data: {
      /** The tile's RTC center, which `positions` are relative to. */
      center: Vector3;
      positions: Float32Array;
      bearings: Float32Array;
      /** Per instance: ground meters per pixel past which it is not drawn. */
      fadeOutMpp: Float32Array;
      /** Per instance: the index step to the next instance of its row,
       * `0` for none. */
      steps: Float32Array;
      featureIndices: Uint32Array;
      batchIds: Uint32Array;
    },
  ) {
    const count = data.featureIndices.length;
    // The engine picked each instance's model while scattering.
    const modelIndex = Uint8Array.from(data.bearings, modelOfHeading);
    // A model with no instance in the tile makes no meshes.
    const perModel = models.map((m, k) => {
      const trees = Uint32Array.from({ length: count }, (_, i) => i).filter(
        (i) => modelIndex[i] === k,
      );
      return m && trees.length > 0
        ? new ModelInstances(
            scatterMaterialsOf(ctx, layerId, m.model, m.impostor, t.material),
            m,
            trees,
          )
        : undefined;
    });

    const perFeature = new Uint32Array(
      data.featureIndices.reduce((max, i) => Math.max(max, i + 1), 0),
    );
    data.featureIndices.forEach((feature, i) => {
      perFeature[feature] = data.batchIds[i];
    });
    // The meshes join the group after `ModelMesh` set up its (none): they
    // draw with the shared materials.
    const group = new Group();
    super(
      ctx,
      { scene: group },
      {
        material: modelMaterial(t.material),
        batchLength: perFeature.length,
        batchIds: perFeature,
      },
    );
    this.perModel = perModel;
    this.modelIndex = modelIndex;
    this.perFeature = perFeature;
    this.hiddenFeatures = new Uint8Array(perFeature.length);
    this.bearings = data.bearings;
    this.anchors = data.positions;
    this.rows = ScatterRows.from(data.steps, data.positions);
    // Driving writes the feet: keep the engine's apart.
    this.positions = this.rows ? data.positions.slice() : data.positions;
    if (this.rows) {
      this.offRow = new Uint8Array(count);
      this.directions = new Float32Array(count * 3);
      this.stale = new Uint8Array(count);
      this.gapFrom = new Int32Array(count);
      this.gapTo = new Int32Array(count);
      this.gapFraction = new Float32Array(count);
      this.bumps = new Float32Array(count * BUMP_SAMPLES);
      this.bumped = new Uint8Array(count);
    }
    this.featureIndices = data.featureIndices;
    this.instanceBatchIds = Float32Array.from(
      data.featureIndices,
      (f) => perFeature[f],
    );
    this.fadeOutMpp = data.fadeOutMpp;
    this.farthestFade = data.fadeOutMpp.reduce((a, b) => Math.max(a, b), 0);
    this.material = t.material;
    this.matrices = new Float32Array(count * 16);
    this.heights = new Float32Array(count);
    this.position.copy(data.center);
    for (const s of this.loadedModels) {
      s.buckets.forEach((bucket, r) => {
        bucket.meshes.forEach((mesh, i) => {
          group.add(mesh);
          mesh.customDepthMaterial = s.shared.parts[r][i].depth;
          this.hook(mesh, s, bucket);
        });
        bucket.bind();
      });
    }
    this.applyShadows(t.material);
    this.placeInstances();
    this.measureRows();
  }

  /** Measures the rows over the instances' places, and the heading each
   * instance keeps relative to the way it drives: the material's `heading`
   * (a row left of the line drives against it, already turned half a turn),
   * or its own random heading. */
  private measureRows() {
    const { rows, anchors } = this;
    if (!rows) return;
    rows.measure(anchors);
    const { heading } = this.material;
    this.headingOffsets ??= Float32Array.from(
      this.bearings,
      (b) => heading ?? headingWithoutModel(b),
    );
  }

  /** The heading of direction `(dx, dy, dz)` at foot `p` (relative to the
   * tile's center), in degrees clockwise from north. */
  private bearingOf(p: Vector3, dx: number, dy: number, dz: number) {
    upAt(p, this.position, _up);
    _east.crossVectors(Z_AXIS, _up).normalize();
    _north.crossVectors(_up, _east);
    const east = dx * _east.x + dy * _east.y + dz * _east.z;
    const north = dx * _north.x + dy * _north.y + dz * _north.z;
    return (Math.atan2(east, north) * 180) / Math.PI;
  }

  /**
   * Drives the instances along their rows to where they are at frame time
   * `time` (ms), `speed` meters per second, or puts them back at their
   * places when `speed` is `0`. Returns whether they moved.
   */
  private drive(
    time: number,
    speed: number,
    shows: (x: number, y: number, z: number, radius: number) => boolean,
  ): boolean {
    const { rows, offRow, directions, stale, gapFrom, gapTo, gapFraction } =
      this;
    if (
      !rows ||
      !offRow ||
      !directions ||
      !stale ||
      !gapFrom ||
      !gapTo ||
      !gapFraction
    ) {
      return false;
    }
    if (speed === 0) {
      if (this.drivenAt === undefined) return false;
      this.drivenAt = undefined;
      offRow.fill(0);
      stale.fill(0);
      this.positions.set(this.anchors);
      this.placeInstances();
      return true;
    }
    if (time === this.drivenAt) return false;
    this.drivenAt = time;
    const { positions } = this;
    rows.drive(
      (speed * time) / 1000,
      this.anchors,
      (i, x, y, z, dx, dy, dz, from, to, f) => {
        if (
          x === undefined ||
          y === undefined ||
          z === undefined ||
          dx === undefined ||
          dy === undefined ||
          dz === undefined ||
          from === undefined ||
          to === undefined ||
          f === undefined
        ) {
          offRow[i] = 1;
          return;
        }
        offRow[i] = 0;
        stale[i] = 1;
        positions[i * 3] = x;
        positions[i * 3 + 1] = y;
        positions[i * 3 + 2] = z;
        directions[i * 3] = dx;
        directions[i * 3 + 1] = dy;
        directions[i * 3 + 2] = dz;
        gapFrom[i] = from;
        gapTo[i] = to;
        gapFraction[i] = f;
      },
      shows,
    );
    return true;
  }

  /** Turns a driven instance's matrix to where it drives this frame, the
   * first time it is drawn in the frame. */
  private turn(i: number) {
    const { stale, directions, headingOffsets } = this;
    if (!stale?.[i] || !directions || !headingOffsets) return;
    stale[i] = 0;
    const entry = this.perModel[this.modelIndex[i]];
    if (!entry) return;
    this.followTerrain(i);
    _p.fromArray(this.positions, i * 3);
    const bearing =
      this.bearingOf(
        _p,
        directions[i * 3],
        directions[i * 3 + 1],
        directions[i * 3 + 2],
      ) + headingOffsets[i];
    this.placeOne(i, entry, bearing);
  }

  private get loadedModels(): ModelInstances[] {
    return this.perModel.filter((s) => s !== undefined);
  }

  /** Every mesh of the tile, with its model and representation. */
  private forEachMesh(
    callback: (mesh: InstancedMesh, s: ModelInstances, bucket: Bucket) => void,
  ) {
    for (const s of this.loadedModels) {
      for (const bucket of s.buckets) {
        for (const mesh of bucket.meshes) callback(mesh, s, bucket);
      }
    }
  }

  /** The shared materials' meshes follow the layer's shadow flags (`ModelMesh`
   * sets those of the tile's own). */
  private applyShadows(m: NavaraScatterMaterial) {
    // Off-screen instances are sorted in only for shadows.
    this.sortedFor = undefined;
    if (this.ownsMaterials) return;
    this.forEachMesh((mesh) => {
      mesh.castShadow = !!m.castShadow;
      mesh.receiveShadow = !!m.receiveShadow;
    });
  }

  /**
   * Sorts the instances before three lists and uploads what to draw: it updates
   * the world matrices first. Sorting later (in a mesh's `onBeforeRender`)
   * would draw this frame's counts with the last frame's buffers, and miss
   * the meshes the sort makes buffers for.
   */
  override updateMatrixWorld(force?: boolean) {
    super.updateMatrixWorld(force);
    if (this.visible) this.sortInstances();
  }

  /** Keeps the tile sorted before `mesh` draws. */
  private hook(mesh: InstancedMesh, s: ModelInstances, bucket: Bucket) {
    // Every tile mesh's buffers hold the whole tile.
    mesh.boundingSphere = this.sphere;
    mesh.onBeforeRender = () => {
      this.sortInstances();
      bucket.drawFor(false);
    };
    // `camera` is the main camera: the one the frame is rendered with. The
    // value is the same for every tile, and three uploads it when the shadow
    // camera changes, before the cascade's first draw of each material.
    mesh.onBeforeShadow = (_renderer, _object, camera, shadowCamera) => {
      const { fromShadow, projection11 } = s.shared.shadowOf;
      fromShadow.value.multiplyMatrices(
        camera.matrixWorldInverse,
        shadowCamera.matrixWorld,
      );
      projection11.value = camera.projectionMatrix.elements[5];
      this.sortInstances();
      bucket.drawFor(true);
    };
  }

  /**
   * Gives the tile its own copies of the shared materials, set up as any
   * `ModelMesh`'s, for per-feature styling other than `show`: it writes a
   * batch texture indexed by the tile's features into them.
   */
  private ownMaterials() {
    if (this.ownsMaterials) return;
    this.ownsMaterials = true;
    const meshes: InstancedMesh[] = [];
    for (const s of this.loadedModels) {
      s.buckets.forEach((bucket, r) => {
        bucket.meshes.forEach((mesh, i) => {
          mesh.customDepthMaterial = undefined;
          mesh.material = s.shared.parts[r][i].source();
          meshes.push(mesh);
        });
      });
    }
    // The buckets set the meshes' batch id attributes themselves.
    this._setupMeshes(meshes, {
      material: modelMaterial(this.material),
      batchLength: this.perFeature.length,
      batchIds: null,
    });
    this.forEachMesh((mesh, s, bucket) => {
      applyScatterShader(
        mesh.material as Material,
        s.uniforms,
        bucket.edges,
        undefined,
        bucket === s.coarsest ? s.impostor : undefined,
      );
      if (mesh.customDepthMaterial) {
        applyScatterShader(
          mesh.customDepthMaterial,
          s.uniforms,
          bucket.shadowEdges,
          s.shared.shadowOf,
          bucket === s.coarsest ? s.impostor : undefined,
        );
      }
    });
    this.traverseMesh((mesh) => super._initBatchDataTexture(mesh));
  }

  override _initBatchDataTexture(mesh: Mesh<BufferGeometry, ModelMaterial>) {
    if (this.ownsMaterials) super._initBatchDataTexture(mesh);
  }

  /** `show` leaves a feature's instances out of the sort, so the materials stay
   * shared; the other attributes take the tile's own. */
  override _updateBatchAttribute(
    mesh: Mesh<BufferGeometry, ModelMaterial>,
    batchId: number,
    attribute: ModelBatchedAttributeName,
    value: number | number[] | boolean,
  ): void {
    if (attribute === "show") {
      const hidden = value ? 0 : 1;
      if (this.hiddenFeatures[batchId] === hidden) return;
      this.hiddenFeatures[batchId] = hidden;
      this.sortedFor = undefined;
      this.requestFrame();
      return;
    }
    this.ownMaterials();
    super._updateBatchAttribute(mesh, batchId, attribute, value);
  }

  override onBeforePicking(): void {
    super.onBeforePicking();
    for (const s of this.loadedModels) s.shared.onBeforePicking();
  }

  override onAfterPicking(): void {
    super.onAfterPicking();
    for (const s of this.loadedModels) s.shared.onAfterPicking();
  }

  override dispose() {
    super.dispose();
    if (this.ownsMaterials) {
      this.forEachMesh((mesh) => mesh.customDepthMaterial?.dispose());
    }
    for (const s of this.loadedModels) s.shared.release();
  }

  /** The model's vertex arrays are shared by every tile and kept: another
   * view may still need to upload them. */
  protected override _releaseGeometryArrays() {}

  /** Bytes of the instance data on the GPU (the model's own are shared):
   * the buffers made so far, 19 floats per instance (matrix, `_batchid`,
   * `batchId`, `instanceFadeMpp`). */
  instanceBytes(): number {
    let trees = 0;
    for (const s of this.loadedModels) {
      for (const bucket of s.buckets) {
        trees += bucket.matrices ? bucket.matrices.length / 16 : 0;
      }
    }
    return trees * 19 * 4;
  }

  /** Applies a changed event: new positions (terrain) and material. Which
   * models draw the instances is fixed when the tile is built. */
  updateInstances(t: NavaraScatterMesh, positions: Float32Array | undefined) {
    const placed = this.material;
    this.material = t.material;
    for (const s of this.loadedModels) s.shared.update(t.material);
    this.applyShadows(t.material);
    this._update(modelMaterial(t.material), t.active);
    const resized =
      placed.size !== t.material.size ||
      placed.sizeVariation !== t.material.sizeVariation ||
      placed.height !== t.material.height;
    if (resized) {
      if (positions) this.setAnchors(positions);
      this.placeInstances();
    } else if (positions) {
      this.moveInstances(positions);
    }
  }

  /**
   * Sorts the instances into the representations for the main camera, when it
   * has moved or turned enough since the last sort to change which ones a
   * instance may need (see `MARGIN`). A representation that gets its first instances
   * makes its buffers and asks for one more frame: this one has passed it.
   */
  private sortInstances() {
    const camera = this.ctx.camera.raw;
    const screenHeight = this.ctx.uniforms.screenHeightPx.value;
    if (!screenHeight) return;
    _inverse.copy(this.matrixWorld).invert();
    _camera.setFromMatrixPosition(camera.matrixWorld).applyMatrix4(_inverse);
    _forward
      .set(0, 0, -1)
      .transformDirection(camera.matrixWorld)
      .transformDirection(_inverse);
    _right
      .set(1, 0, 0)
      .transformDirection(camera.matrixWorld)
      .transformDirection(_inverse);
    _cameraUp
      .set(0, 1, 0)
      .transformDirection(camera.matrixWorld)
      .transformDirection(_inverse);
    // Ground meters per CSS pixel per meter of depth.
    const scale = 2 / (camera.projectionMatrix.elements[5] * screenHeight);
    // Half-widths of the view per meter of depth, grown by the margin.
    const tanX = (1 + MARGIN) / camera.projectionMatrix.elements[0];
    const tanY = (1 + MARGIN) / camera.projectionMatrix.elements[5];
    // Moving instances are sorted again each frame, unless the tile shows
    // none of them: then they need not even drive.
    const speed = this.material.speed ?? 0;
    const { center, radius } = this.sphere;
    if (
      speed !== 0 &&
      this.rows &&
      !this.mayShow(center.x, center.y, center.z, radius, scale, tanX, tanY)
    ) {
      if (this.sortedFor) {
        this.sortedFor = undefined;
        for (const s of this.loadedModels) {
          for (const bucket of s.buckets) {
            bucket.count = 0;
            bucket.shadowCount = 0;
          }
        }
      }
      return;
    }
    if (
      this.drive(this.ctx.uniforms.time.value ?? 0, speed, (x, y, z, r) =>
        this.mayShow(x, y, z, r, scale, tanX, tanY),
      )
    ) {
      this.sortedFor = undefined;
    }
    const last = this.sortedFor;
    const near = Math.max(
      _camera.distanceTo(this.sphere.center) - this.sphere.radius,
      1,
    );
    if (
      last &&
      last.position.distanceTo(_camera) < 0.05 * near &&
      last.forward.angleTo(_forward) < 0.035 &&
      Math.abs(scale / last.scale - 1) < 0.02
    ) {
      return;
    }
    this.sortedFor = {
      position: _camera.clone(),
      forward: _forward.clone(),
      scale,
    };
    for (const s of this.loadedModels) this.sortModels(s, scale, tanX, tanY);
  }

  /**
   * Whether a moving instance inside the sphere at `(x, y, z)` of `radius`
   * (relative to the tile's center) may be drawn for the camera set in
   * `sortInstances`: the sphere (grown by the shadows' reach, when the layer
   * casts them) touches the view, and its nearest point is near enough for
   * the tile's coarsest instances not to have faded out and for its tallest
   * to be 2 pixels tall.
   */
  private mayShow(
    x: number,
    y: number,
    z: number,
    radius: number,
    scale: number,
    tanX: number,
    tanY: number,
  ): boolean {
    const reach =
      radius + (this.material.castShadow ? SHADOW_REACH * this.tallest : 0);
    const dx = x - _camera.x;
    const dy = y - _camera.y;
    const dz = z - _camera.z;
    const depth = dx * _forward.x + dy * _forward.y + dz * _forward.z;
    const across = Math.abs(dx * _right.x + dy * _right.y + dz * _right.z);
    const up = Math.abs(dx * _cameraUp.x + dy * _cameraUp.y + dz * _cameraUp.z);
    if (
      depth < -reach ||
      across - reach * (1 + tanX) > depth * tanX ||
      up - reach * (1 + tanY) > depth * tanY
    ) {
      return false;
    }
    const mpp = Math.max(Math.hypot(dx, dy, dz) - radius, 1) * scale;
    return (
      mpp * (1 - MARGIN) < this.farthestFade &&
      (this.tallest / mpp) * (1 + MARGIN) >= SMALLEST
    );
  }

  private sortModels(
    s: ModelInstances,
    scale: number,
    tanX: number,
    tanY: number,
  ) {
    const { positions, heights, matrices, fadeOutMpp } = this;
    const { buckets, coarsest, caster } = s;
    for (const bucket of buckets) bucket.count = 0;
    const castsShadow = !!this.material.castShadow;
    /** Height on screen the coarsest representation starts at: `SMALLEST`
     * with no impostor, else 0. */
    const smallest = coarsest.edges.value.x;
    /** Instances a finer level draws that the shadow caster does not. */
    const finerOnly: number[] = [];
    const put = (bucket: Bucket, i: number) => {
      this.turn(i);
      if (bucket.allocate(s.instances.length)) this.requestFrame();
      const k = bucket.count++;
      bucket.matrices?.set(matrices.subarray(i * 16, i * 16 + 16), k * 16);
      if (bucket.featureIndices)
        bucket.featureIndices[k] = this.featureIndices[i];
      if (bucket.batchIds) bucket.batchIds[k] = this.instanceBatchIds[i];
      if (bucket.fadeOutMpp) bucket.fadeOutMpp[k] = fadeOutMpp[i];
    };
    const { offRow } = this;
    const moving = this.drivenAt !== undefined;
    for (const i of s.instances) {
      if (this.hiddenFeatures[this.featureIndices[i]]) continue;
      if (offRow?.[i]) continue;
      const dx = positions[i * 3] - _camera.x;
      const dy = positions[i * 3 + 1] - _camera.y;
      const dz = positions[i * 3 + 2] - _camera.z;
      const depth = dx * _forward.x + dy * _forward.y + dz * _forward.z;
      // Out of view an instance only casts a shadow: the coarsest will do,
      // when the layer casts shadows and the instance would show at its
      // distance. Its bounds: a sphere as large as the instance is tall,
      // around its foot.
      const r = heights[i];
      const x = Math.abs(dx * _right.x + dy * _right.y + dz * _right.z);
      const y = Math.abs(
        dx * _cameraUp.x + dy * _cameraUp.y + dz * _cameraUp.z,
      );
      if (
        depth <= 0 ||
        x - r * (1 + tanX) > depth * tanX ||
        y - r * (1 + tanY) > depth * tanY
      ) {
        if (!castsShadow) continue;
        // A shadow under 2 pixels shows nothing, impostor or not.
        const pixels = heights[i] / (Math.hypot(dx, dy, dz) * scale);
        if (pixels * (1 + MARGIN) < Math.max(smallest, SMALLEST)) continue;
        // Nor does one that cannot fall in view: it reaches at most
        // `SHADOW_REACH` heights from the instance.
        const reach = r * (1 + SHADOW_REACH);
        if (
          depth < -reach ||
          x - reach * (1 + tanX) > depth * tanX ||
          y - reach * (1 + tanY) > depth * tanY
        ) {
          continue;
        }
        put(coarsest, i);
        continue;
      }
      const mpp = depth * scale;
      if (mpp * (1 - MARGIN) >= fadeOutMpp[i]) continue;
      const pixels = heights[i] / mpp;
      // A moving instance under 2 pixels shows no motion, and would be
      // sorted again every frame: it is not drawn, impostor or not.
      if (moving && pixels * (1 + MARGIN) < SMALLEST) continue;
      // Small instances in a forest seen at a grazing angle: few layers (see
      // `LAYERS` and the shader).
      if (pixels * (1 - MARGIN) < this.thinBelow) {
        const m = i * 16;
        const sine = Math.abs(
          (dx * matrices[m + 4] + dy * matrices[m + 5] + dz * matrices[m + 6]) /
            (Math.hypot(dx, dy, dz) *
              Math.hypot(matrices[m + 4], matrices[m + 5], matrices[m + 6])),
        );
        const spacing = SPACING_PER_FADE_MPP * fadeOutMpp[i];
        const least = heights[i] / Math.sqrt(LAYERS * Math.max(sine, MIN_SINE));
        if (spacing * (1 + MARGIN) < 0.7 * least) continue;
      }
      let finer = false;
      for (const bucket of buckets) {
        if (!bucket.wants(pixels)) continue;
        put(bucket, i);
        if (bucket.skipsShadows) finer = true;
      }
      if (finer && caster && !caster.wants(pixels)) finerOnly.push(i);
    }
    // The shadow caster draws the finer levels' instances after its own, in the
    // shadow pass only.
    for (const bucket of buckets) bucket.shadowCount = bucket.count;
    if (caster) {
      const own = caster.count;
      for (const i of finerOnly) put(caster, i);
      caster.shadowCount = caster.count;
      caster.count = own;
    }
    for (const bucket of buckets) if (bucket.matrices) bucket.commit();
  }

  /** Asks for a frame after this one (the flag is cleared after a render). */
  private requestFrame() {
    const flag = this.ctx.renderFlag;
    if (framesRequested.has(flag)) return;
    framesRequested.add(flag);
    setTimeout(() => {
      framesRequested.delete(flag);
      flag.forceUpdate = true;
    }, 0);
  }

  /**
   * Moves the instances to new `positions` of their feet (the terrain under them
   * changed), keeping their heading and size: only the matrices' translation
   * changes, along each instance's up axis.
   */
  private moveInstances(positions: Float32Array) {
    this.setAnchors(positions);
    const { height = 0 } = this.material;
    const { matrices } = this;
    const box = new Box3();
    let tallest = 0;
    for (let i = 0; i < this.bearings.length; i++) {
      if (!this.perModel[this.modelIndex[i]]) continue;
      const m = i * 16;
      // The matrix's Y column is the instance's up axis, scaled.
      _up.fromArray(matrices, m + 4).normalize();
      _p.fromArray(positions, i * 3).addScaledVector(_up, height);
      _p.toArray(matrices, m + 12);
      box.expandByPoint(_p);
      tallest = Math.max(tallest, this.heights[i]);
    }
    box.getBoundingSphere(this.sphere);
    this.sphere.radius += tallest;
    this.tallest = tallest;
    this.sortedFor = undefined;
    this.requestFrame();
  }

  private placeInstances() {
    const { size, sizeVariation = 0, height = 0 } = this.material;
    const box = new Box3();
    let tallest = 0;
    for (let i = 0; i < this.bearings.length; i++) {
      const entry = this.perModel[this.modelIndex[i]];
      if (!entry) continue;
      const bearing = headingWithoutModel(this.bearings[i]);
      // No size anywhere: the model's own height. The size comes from the
      // engine's heading, which an instance keeps while it drives.
      const instanceSize = entry.size ?? size ?? entry.model.height;
      const variation = entry.sizeVariation ?? sizeVariation;
      const instanceHeight =
        instanceSize * (1 + variation * (2 * unitOf(bearing) - 1));
      this.heights[i] = instanceHeight;
      tallest = Math.max(tallest, instanceHeight);
      this.placeOne(i, entry, bearing);
      _p.fromArray(this.positions, i * 3);
      box.expandByPoint(
        _p.addScaledVector(upAt(_p, this.position, _up), height),
      );
    }
    // Every instance's foot, grown by the tallest instance: crowns spread and lean.
    box.getBoundingSphere(this.sphere);
    this.sphere.radius += tallest;
    this.tallest = tallest;
    this.sortedFor = undefined;
    this.requestFrame();
  }

  /**
   * Lifts or lowers a driven instance's foot onto the terrain: the straight
   * line between two places cuts through a bump of the ground between them,
   * or floats over a dip. Only on terrain (`clampToGround`).
   */
  private followTerrain(i: number) {
    const { gapFrom, gapTo, gapFraction, bumps, bumped } = this;
    if (!gapFrom || !gapTo || !gapFraction || !bumps || !bumped) return;
    if (this.material.clampToGround === false) return;
    const a = gapFrom[i];
    if (!bumped[a]) this.sampleBumps(a, gapTo[i]);
    if (!bumped[a]) return;
    // Piecewise linear through 0 at both places and the samples.
    const steps = BUMP_SAMPLES + 1;
    const t = gapFraction[i] * steps;
    const k = Math.min(Math.floor(t), steps - 1);
    const at = (q: number) =>
      q === 0 || q === steps ? 0 : bumps[a * BUMP_SAMPLES + q - 1];
    const lift = at(k) + (t - k) * (at(k + 1) - at(k));
    _p.fromArray(this.positions, i * 3);
    upAt(_p, this.position, _up);
    _p.addScaledVector(_up, lift).toArray(this.positions, i * 3);
  }

  /** Samples the terrain over the gap from instance `a`'s place to `b`'s. */
  private sampleBumps(a: number, b: number) {
    const { anchors, bumps, bumped } = this;
    if (!bumps || !bumped) return;
    const center = this.position;
    for (let q = 1; q <= BUMP_SAMPLES; q++) {
      const f = q / (BUMP_SAMPLES + 1);
      const x = anchors[a * 3] + f * (anchors[b * 3] - anchors[a * 3]);
      const y =
        anchors[a * 3 + 1] + f * (anchors[b * 3 + 1] - anchors[a * 3 + 1]);
      const z =
        anchors[a * 3 + 2] + f * (anchors[b * 3 + 2] - anchors[a * 3 + 2]);
      const [lat, lng, height] = geodeticOf(
        x + center.x,
        y + center.y,
        z + center.z,
      );
      const ground = this.ctx.viewContext.sampleTerrainHeight(lat, lng);
      // No terrain there yet: try again when next drawn.
      if (ground === undefined) return;
      bumps[a * BUMP_SAMPLES + q - 1] = ground - height;
    }
    bumped[a] = 1;
  }

  /** Takes the engine's new feet: the instances' places, which a moving
   * tile drives between from the next frame on. */
  private setAnchors(positions: Float32Array) {
    this.anchors = positions;
    if (!this.rows) {
      this.positions = positions;
      return;
    }
    this.positions = positions.slice();
    this.offRow?.fill(0);
    this.stale?.fill(0);
    // The terrain changed: sample its bumps again.
    this.bumped?.fill(0);
    this.drivenAt = undefined;
    this.measureRows();
  }

  /** Writes instance `i`'s matrix: standing on its foot in `positions`,
   * turned to `bearing` (degrees clockwise from north), at its height. */
  private placeOne(i: number, entry: ModelEntry, bearing: number) {
    const { height = 0 } = this.material;
    _p.fromArray(this.positions, i * 3);
    upAt(_p, this.position, _up);
    _east.crossVectors(Z_AXIS, _up).normalize();
    _north.crossVectors(_up, _east);
    // glTF is Y up and faces +Z: +X west, +Y up, +Z north, so heading 0
    // faces north and headings turn clockwise.
    _frame.makeBasis(_east.negate(), _up, _north);
    _frame.setPosition(_p.addScaledVector(_up, height));
    _yaw.setFromAxisAngle(_up.set(0, 1, 0), (-bearing * Math.PI) / 180);
    _scale.setScalar(this.heights[i] / entry.model.height);
    _instance.compose(_p.set(0, 0, 0), _yaw, _scale).premultiply(_frame);
    _instance.toArray(this.matrices, i * 16);
  }
}

/** Latitude and longitude (radians) and height above the WGS84 ellipsoid of
 * an Earth-centered point (Bowring's formula, sub-millimeter near the
 * ground). */
function geodeticOf(x: number, y: number, z: number): [number, number, number] {
  const a = 6378137;
  const b = 6356752.314245179;
  const e2 = 1 - (b * b) / (a * a);
  const ep2 = (a * a) / (b * b) - 1;
  const p = Math.hypot(x, y);
  const theta = Math.atan2(z * a, p * b);
  const lat = Math.atan2(
    z + ep2 * b * Math.sin(theta) ** 3,
    p - e2 * a * Math.cos(theta) ** 3,
  );
  const sin = Math.sin(lat);
  const n = a / Math.sqrt(1 - e2 * sin * sin);
  return [lat, Math.atan2(y, x), p / Math.cos(lat) - n];
}

/** Up at foot `p` (relative to the tile's `center`): the ellipsoid normal at
 * its absolute position, written to `out`. */
function upAt(p: Vector3, center: Vector3, out: Vector3): Vector3 {
  return out
    .set(
      (p.x + center.x) / WGS84_A2,
      (p.y + center.y) / WGS84_A2,
      (p.z + center.z) / WGS84_B2,
    )
    .normalize();
}

/** Views whose next frame a tile has asked for (see `requestFrame`). */
const framesRequested = new WeakSet<object>();

/** Impostors per renderer (a texture belongs to one GL context) and model,
 * `null` when baking failed. Kept for the page's life, like the models. */
const impostors = new WeakMap<
  WebGLRenderer,
  Map<LoadedModel, Impostor | null>
>();

/** The model's impostor, baked from its finest level on first use. */
function impostorOf(
  model: LoadedModel,
  renderer: WebGLRenderer,
): Impostor | undefined {
  let byModel = impostors.get(renderer);
  if (!byModel) impostors.set(renderer, (byModel = new Map()));
  if (!byModel.has(model)) {
    try {
      byModel.set(model, bakeImpostor(renderer, model.levels[0]));
    } catch (e: unknown) {
      console.warn(
        "Failed to bake the scatter impostor: far instances draw the model",
        e,
      );
      byModel.set(model, null);
    }
  }
  return byModel.get(model) ?? undefined;
}

/** Builds a tile's instances from the engine's event, or nothing when the
 * model cannot be loaded. Takes the event's point buffers. */
export async function createScatterMesh(
  ctx: EventContext,
  t: NavaraScatterMesh,
  layerId: string,
): Promise<ScatterMesh | undefined> {
  const { buf } = ctx;
  const g = t.geometry;
  // Taken now, while the handles are live; the model loads asynchronously.
  const positions = g.position ? buf.removeF32(g.position.data) : undefined;
  const batchIds = buf.removeF32(g.batch_ids.data);
  const bearings = g.bearings ? buf.removeF32(g.bearings.data) : undefined;
  // `[min, max]` ground meters per pixel per instance; an instance always drawn has an
  // infinite `max`, which the shader takes as the largest float.
  const bands = g.scale_bands ? buf.removeF32(g.scale_bands.data) : undefined;
  const featureIndices = buf.u32(g.batch_index.data)?.slice();
  if (!positions || !batchIds || !bearings || !bands || !featureIndices) return;
  const fadeOutMpp = Float32Array.from(
    { length: featureIndices.length },
    (_, i) => Math.min(bands[i * 2 + 1], 3.4e38),
  );
  // An instance's lower bound, always 0, carries the step to the next
  // instance of its row instead.
  const steps = Float32Array.from(
    { length: featureIndices.length },
    (_, i) => bands[i * 2],
  );
  const renderer = ctx.viewContext.getRenderer();
  const models = await Promise.all(
    entriesOf(t.material).map(async ({ url, size, sizeVariation }) => {
      const model = url ? await loadScatterModel(url) : undefined;
      return (
        model && {
          model,
          impostor: t.material.impostor
            ? impostorOf(model, renderer)
            : undefined,
          size,
          sizeVariation,
        }
      );
    }),
  );
  if (models.every((m) => m === undefined)) return;
  const { tx, ty, tz } = t.transform;
  return new ScatterMesh(ctx, models, t, layerId, {
    center: new Vector3(tx, ty, tz),
    positions,
    bearings,
    fadeOutMpp,
    steps,
    featureIndices,
    batchIds: Uint32Array.from(batchIds),
  });
}

/** The material's models in their order (an instance's model is an index of
 * it): `models`, or else `url` alone. */
function entriesOf(
  m: NavaraScatterMaterial,
): { url?: string; size?: number; sizeVariation?: number }[] {
  if (m.models?.length) {
    return m.models.map((s) => ({
      url: s.url,
      size: s.size,
      sizeVariation: s.sizeVariation,
    }));
  }
  return [{ url: m.url }];
}

/**
 * The color of a tree model seen from above, to paint the forest it stands
 * in with a draped canopy polygon under the trees, which carries the forest
 * where few trees are drawn. It is the average base color of the model's
 * upward-facing surfaces (finest level), weighted by the area they show from
 * above (texture and vertex colors averaged in) and darkened by the cosine of
 * their tilt, so trunk sides and the undersides of crowns count for nothing.
 * It matches the trees' hue, not their lighting: crowns seen from the side
 * render darker than flat ground under most lights. `undefined` when the
 * model cannot be loaded or shows nothing from above.
 */
export async function treeCanopyColor(url: string): Promise<Color | undefined> {
  const model = await loadScatterModel(url);
  return model && canopyColorOf({ parts: model.levels[0] });
}
