import {
  PointMesh as NavaraPointMesh,
  BillboardMesh as NavaraBillboardMesh,
} from "@navaramap/engine";
import { lineAnchorPlace } from "@navaramap/engine-api";
import { degreeToRadian } from "@navaramap/three-api";
import {
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Mesh,
  Object3D,
  ShaderMaterial,
  BufferAttribute,
  type BufferGeometry,
  Color,
  type Material,
  MathUtils,
  PerspectiveCamera,
  Vector2,
} from "three";
import invariant from "tiny-invariant";

import {
  batchTransitionDefault,
  getBatchTransitionTimeUniform,
  hasBatchScalarSlot,
  readBatchScalar,
  readBatchShowOpacity,
  readBatchVec3,
  registerBatchedMaterial,
  SPRITE_BATCH_SUPPORT,
  unpackOrientation,
  updateBatchAttribute,
  type BatchAttributeDefaults,
  type BatchedAttributeName,
  type BatchTextureSupport,
  type BatchTransitionKey,
} from "../../batchTexture";
import {
  DECLUTTER_FADE_MS,
  resolveDeclutterSettings,
} from "../../declutter/participant";
import type {
  DeclutterCandidate,
  DeclutterParticipant,
} from "../../declutter/types";
import type { EventContext } from "../../event/context";
import {
  anchorCode,
  isAnchor,
  resolveTranslate,
  spriteCenter,
  spriteCenterFromCode,
} from "../../material/anchor";
import { createInstancedSpriteMaterialEnhancer } from "../../material/enhancer";
import type { InstancedSpriteBaseState } from "../../material/enhancer/instancedSprite/instancedSpriteBaseEnhancer/types";
import { resolveOrientation } from "../../material/orientation";
import type { CustomObject3DEventMap } from "../../object3DEvent";
import type { Anchor, Overlap } from "../../type";
import { buildBatchIndexMap } from "../batchIndexMap";
import {
  createBatchTransitionTarget,
  type BatchTransitionTarget,
} from "../batchTransitionTarget";
import { GEOMETRY_TYPES, type GeometryType } from "../constants";
import { PickableMesh } from "../pickableMesh";

import {
  BillboardAtlas,
  type AtlasImage,
  type AtlasRect,
} from "./billboardAtlas";
import { loadAtlasImageFromUrl } from "./billboardAtlasImageLoader";
import type { SpriteIcons, SpriteSheetRef } from "./spriteCache";

type SpriteGeometryType = Extract<
  GeometryType,
  typeof GEOMETRY_TYPES.Point | typeof GEOMETRY_TYPES.Billboard
>;

export type InstancedSpriteOptions = {
  renderOrder?: number;
  ctx: EventContext;
  geometryType: SpriteGeometryType;
  /** Declutter pair group shared with the layer's labels in this tile; set
   *  for billboards only (see `declutterPairGroup`). */
  pairGroup?: number;
};

export type PositionsInfo = {
  position:
    | Float32Array<ArrayBufferLike>
    | {
        high: Float32Array<ArrayBufferLike>;
        low: Float32Array<ArrayBufferLike>;
      };
  batchIDs: Float32Array<ArrayBufferLike> | null;
  positionSize: number;
  batchIDSize: number;
  nPositions: number;
  RTE: boolean;
  /** Per-anchor tangent bearing in degrees clockwise from north, present only
   *  when the engine placed these anchors along a line. */
  bearings: Float32Array<ArrayBufferLike> | null;
  /** Per-anchor `(min, max]` ground metres per screen pixel it is shown over,
   *  two floats each. Present exactly when `bearings` is. */
  scaleBands: Float32Array<ArrayBufferLike> | null;
};

/** `f64` values per anchor in `lineAnchorPlace`'s input and output. Must match
 *  `LINE_ANCHOR_STRIDE` / `LINE_ANCHOR_RESULT_STRIDE` in
 *  `crates/navara_wasm_api/src/line_label.rs`. */
const LINE_ANCHOR_STRIDE = 15;
const LINE_ANCHOR_RESULT_STRIDE = 5;

type SpriteMaterial = (NavaraPointMesh | NavaraBillboardMesh)["material"];

/** Scratch for `_quadBox`: read straight back into each candidate. */
const _tmpQuadBox = new Float64Array(4);

/** Which of the quad's placement inputs have a batch slot, so `_quadBox`
 *  reads the texture only for them. Checked once per pass. */
type PlacementSlots = { anchor: boolean; offset: boolean };

/** The box `lineAnchorPlace` resolved for an along-line anchor, in the same
 *  scratch as `_quadBox`. */
function placedQuadBox(placed: Float64Array, offset: number): Float64Array {
  _tmpQuadBox[0] = placed[offset + 1];
  _tmpQuadBox[1] = placed[offset + 2];
  _tmpQuadBox[2] = placed[offset + 3];
  _tmpQuadBox[3] = placed[offset + 4];
  return _tmpQuadBox;
}

/** A sprite material's orientation options, with their defaults resolved. */
type SpriteOrientation = {
  /** Degrees, as the material gives it. */
  rotation: number;
  facing: "upright" | "flat";
  follow: boolean;
};

/** Where a sprite material puts the quad relative to its anchor point. */
type SpritePlacement = {
  anchor: Anchor;
  /** x right, y down, in the unit of the size. */
  offset: [number, number];
};

function spritePlacement(material: SpriteMaterial): SpritePlacement {
  // The engine sends an anchor name it parsed, so it is always an `Anchor`.
  const anchor = (material.anchor ?? "center") as Anchor;
  const offset = material.offset;
  return { anchor, offset: [offset?.x ?? 0, offset?.y ?? 0] };
}

function spriteOrientation(material: SpriteMaterial): SpriteOrientation {
  const { flatFacing, rotateWithCamera } = resolveOrientation(
    "billboardFacing" in material
      ? material.billboardFacing
      : material.pointFacing,
    material.rotateWithCamera,
    material.placement,
  );
  return {
    rotation: material.rotation ?? 0,
    facing: flatFacing ? "flat" : "upright",
    follow: rotateWithCamera,
  };
}

/**
 * Grid resolution of the sprite quad while any feature can be flat.
 *
 * A flat sprite is wrapped onto the globe per vertex (`nvr_quadOffset` in
 * `quad_orientation.glsl`), and a plain two-triangle quad has only its four
 * corners to bend: it stays one flat plane, a tangent plane lowered onto the
 * surface, and a large sprite at globe scale visibly fails to follow the
 * curvature. A grid bends across its whole area. Upright sprites keep the
 * plain quad, since a planar grid would only cost vertices.
 */
const FLAT_QUAD_SEGMENTS = 4;

/**
 * Set the per-vertex attributes of a unit quad (`[-0.5, 0.5]²`, uv `[0, 1]²`)
 * split into `segments × segments` cells. Every cell is triangulated along the
 * same diagonal as the one-cell quad, so a planar grid draws the same pixels.
 * The shaders read only `position.xy` and `uv`, so the grid resolution is
 * invisible to them.
 */
function setQuadGrid(geometry: BufferGeometry, segments: number): void {
  const side = segments + 1;
  const positions = new Float32Array(side * side * 3);
  const uvs = new Float32Array(side * side * 2);
  for (let j = 0; j < side; j++) {
    for (let i = 0; i < side; i++) {
      const v = j * side + i;
      const u = i / segments;
      const w = j / segments;
      positions[v * 3] = u - 0.5;
      positions[v * 3 + 1] = w - 0.5;
      uvs[v * 2] = u;
      uvs[v * 2 + 1] = w;
    }
  }
  const index = new Uint16Array(segments * segments * 6);
  let k = 0;
  for (let j = 0; j < segments; j++) {
    for (let i = 0; i < segments; i++) {
      const bl = j * side + i;
      const br = bl + 1;
      const tl = bl + side;
      const tr = tl + 1;
      index.set([bl, br, tr, bl, tr, tl], k);
      k += 6;
    }
  }
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new BufferAttribute(uvs, 2));
  geometry.setIndex(new BufferAttribute(index, 1));
}

/** Reusable Vector2 to avoid per-frame allocations in onBeforeRender. */
const _tmpSize = new Vector2();

/** Reusable scratch for per-feature style writes. */
const _tmpColorArray: [number, number, number] = [0, 0, 0];
const _tmpOutlineColor = new Color();
const _scratchLayerColor = new Color();

// Coupled with crates/navara_feature/src/geometry/point.rs::pixel_to_world
export class InstancedSpriteMesh
  extends Mesh<BufferGeometry, Material | Material[], CustomObject3DEventMap>
  implements PickableMesh, DeclutterParticipant
{
  private _geometryType: SpriteGeometryType = GEOMETRY_TYPES.Point;
  /**
   * Feature (batch) index → this feature's instance ids. A feature owns
   * multiple instances for MultiPoint geometry and for points derived from
   * line/polygon geometry via `geometryTypes`, so per-feature styling must
   * fan out to all of them. `null` means instances and features are 1:1.
   */
  private _batchIndexToInstances: Map<number, number[]> | null = null;
  /**
   * Per-instance feature (batch) index, mirroring the `_batchid` attribute for
   * CPU-side reads (declutter). `null` means instances and features are 1:1.
   */
  private _instanceBatchIndex: Float32Array | null = null;
  /** Feature count — the batch data texture's column count. */
  private _batchLength = 0;
  /**
   * The material's current orientation/rotation: change detection for the
   * write-through, and the backfill for a freshly allocated batch slot.
   */
  private _orientation?: SpriteOrientation;
  private _placement?: SpritePlacement;
  /** The material's SDF halo; undefined for a point mesh. */
  private _outline?: SpriteOutline;
  /** Current grid resolution of the sprite quad (see {@link FLAT_QUAD_SEGMENTS}). */
  private _quadSegments = 1;
  /** Instance count of the current geometry; bounds the identity fallback. */
  private _instanceCount = 0;
  private _atlas?: BillboardAtlas;
  /** Atlas key of the material's image: its `icon` (see {@link _iconImage}),
   *  else its `url`. */
  private _defaultKey?: string;
  /** Atlas rect of the current default image; re-applied to an instance when
   * its per-feature override is cleared. */
  private _defaultRect?: AtlasRect;
  /** Instance ids whose image was overridden per-feature; the default image
   * from the material no longer applies to them. */
  private _imageOverrides = new Set<number>();
  /** Latest override key requested per instance. An async pack only applies
   * if it still matches, so a newer override or a clear wins over slow loads. */
  private _requestedImageKeys = new Map<number, string>();
  /** The material's image: its `icon` name, else its `url`. */
  private _defaultIcon?: string;
  private _defaultUrl?: string;
  /** The material's `sprite`. */
  private _spriteSheets: SpriteSheetRef[] = [];
  /** Whether the `@2x` sheets of the sprite are in use. */
  private _spriteHighDpi = false;
  /** The sprite's sheets and resolution as a comparable string; part of
   *  every icon's atlas key, so each sprite keeps its own rects and switching
   *  back to one reuses them. */
  private _spriteKey?: string;
  /** Icons of the material's `sprite`; undefined on a point mesh. */
  private _spriteIcons?: Promise<SpriteIcons>;
  /** Per-feature icon names by batch index, resolved again when the sprite
   *  changes. */
  private _featureIcons = new Map<number, string>();
  /** Forwards the atlas byte footprint to the engine's memory ledger; wired
   * by the feature-added handler once the owning entity bits are known. */
  private _atlasBytesReporter?: (bytes: number) => void;
  private _reportedAtlasBytes = 0;
  private _active = true;
  readonly ctx: EventContext;
  /** Material enhancer for encapsulated state management */
  private _enhancedMaterial?: ReturnType<
    typeof createInstancedSpriteMaterialEnhancer
  >;
  /** Where the evaluator starts transitions, once the material exists. */
  private _transitions?: BatchTransitionTarget;
  /** The material's color, kept after batch colors stop the uniform's updates. */
  private _layerColor = 0xffffff;
  /** Told when the transitions of this mesh start running and when they end. */
  _onTransitionChange?: (running: boolean) => void;
  /** Per-instance world anchors in ECEF meters (f64, 3 per instance), kept in
   *  sync with the position attributes for the declutter pass. */
  private _anchors: Float64Array | null = null;
  /** Whether this mesh's instances participate in screen-space decluttering. */
  private _declutter = false;
  /** Layer-level placement rank and priority from the material. */
  private _declutterRank = 0;
  private _declutterPriority = 0;
  private _overlap: Overlap = "never";
  private _ignorePlacement = false;
  private _declutterPadding: readonly number[] = [];
  private _standalone = true;
  private _pairGroup: number;
  /** Per-instance priorities set through the evaluator (NaN = no override,
   *  fall back to the layer value). Lazily allocated on first use. */
  private _declutterPriorityOverrides: Float32Array | null = null;
  /** Per-instance fade targets for `instanceDeclutterHide` (0 = shown,
   *  1 = hidden); the attribute animates toward these in stepDeclutterFade. */
  private _declutterTargets: Float32Array | null = null;
  /** True while any instance's hide factor may differ from its target. */
  private _declutterAnimating = false;
  /** Along-line anchors' scale bands, kept from the geometry that brought
   *  them: a terrain-height update re-sends positions without them. */
  private _scaleBands: Float32Array<ArrayBufferLike> | null = null;
  /** Along-line anchors' line bearings in radians, kept like the bands. */
  private _bearings: Float32Array | null = null;
  /** The last `lineAnchorPlace` result: per instance whether its level is on
   *  screen, then the box its turned quad covers, which the declutter pass
   *  uses in place of the unrotated one. */
  private _linePlacement: Float64Array | null = null;
  /** The material's `spacing` the bands were built for. */
  private _spacingPx = 250;
  /** Per instance, whether the last placement pass found its level off
   *  screen. Such instances fade out and take no declutter space. */
  private _outOfBand: Uint8Array | null = null;
  /** Reused `lineAnchorPlace` input. */
  private _bandInput = new Float64Array(0);
  private _bandViewMatrix = new Float64Array(16);

  constructor(options: InstancedSpriteOptions) {
    super();
    this.renderOrder = options.renderOrder ?? this.renderOrder;
    this.ctx = options.ctx;
    this._geometryType = options.geometryType;
    this._pairGroup = options.pairGroup ?? 0;
    this.ctx.declutter?.register(this);
    // `processObjectRemoved` dispatches this for every removed mesh; it is the
    // reliable teardown signal (this class's dispose() is not called there).
    this.addEventListener("removedFromWorld", () => {
      this.ctx.declutter?.unregister(this);
    });
  }

  setActive(active: boolean) {
    const activating = active && !this._active;
    this._active = active;
    this.updateVisibility();
    // Along-line anchors stay hidden until placed, and a hidden batch is never
    // placed, so the swap must not wait out the throttle.
    this.ctx.declutter?.markDirty(activating && this._scaleBands !== null);
  }

  /**
   * Set the geometry type for this mesh.
   *
   * This affects how FeatureEvaluator provides meshGeomType to evaluators,
   * which is used by MapLibreStylePlugin to determine which properties to apply
   * (e.g., billboard vs text rendering for symbol layers).
   *
   * Changing this after initialization is supported and will affect subsequent
   * feature evaluations, but does NOT automatically trigger re-evaluation.
   * Call layer.forceUpdate() if you need to re-evaluate existing features.
   */
  setGeometryType(type: SpriteGeometryType): void {
    this._geometryType = type;
  }

  /**
   * Get the geometry type of this mesh.
   * Defaults to GEOMETRY_TYPES.Point if not explicitly set.
   */
  get geometryType(): SpriteGeometryType {
    return this._geometryType;
  }

  // --- DeclutterParticipant ---

  /**
   * Show each along-line anchor only while its level is the one on screen, so
   * `spacing` holds in screen pixels at every depth of the view. A sprite
   * longer along its line than about three quarters of `spacing` asks for a
   * sparser level, as MapLibre stretches `symbol-spacing` for an icon. Also
   * resolves the box each turned quad covers on screen, for
   * `collectDeclutterCandidates`. Runs at the placement pass's cadence,
   * before candidates are collected, whether or not this mesh declutters.
   */
  placeLineLabels(camera: PerspectiveCamera, heightPx: number): void {
    const bands = this._scaleBands;
    const bearings = this._bearings;
    const anchors = this._anchors;
    const outOfBand = this._outOfBand;
    const material = this.material as ShaderMaterial;
    const enhancer = this._enhancedMaterial;
    if (
      !this.visible ||
      !bands ||
      !bearings ||
      !anchors ||
      !outOfBand ||
      !enhancer
    ) {
      return;
    }

    const count = Math.min(this._instanceCount, anchors.length / 3);
    if (this._bandInput.length < count * LINE_ANCHOR_STRIDE) {
      this._bandInput = new Float64Array(count * LINE_ANCHOR_STRIDE);
    }
    const input = this._bandInput;
    const batchIndices = this._instanceBatchIndex;
    const state = enhancer.states();
    const slots = this._placementSlots();
    // The quad's box, as in `collectDeclutterCandidates`.
    const uvRect = state.billboard
      ? (this.geometry?.getAttribute("instanceUvRect") as
          InstancedBufferAttribute | undefined)
      : undefined;
    const imageInfo = uvRect
      ? this.geometry.getAttribute("instanceImageInfo")
      : undefined;
    for (let i = 0; i < count; i++) {
      const o = i * LINE_ANCHOR_STRIDE;
      const batchIndex = batchIndices ? batchIndices[i] : i;
      const batchSize = readBatchScalar(material, batchIndex, "size");
      const size =
        batchSize !== undefined && batchSize >= 0.0 ? batchSize : state.scale;
      const rectH = uvRect ? uvRect.getW(i) : 0;
      const aspect = uvRect && rectH > 0 ? uvRect.getZ(i) / rectH : 1.0;
      const imageHeight = imageInfo ? rectH / imageInfo.getX(i) : 0;
      input[o] = anchors[i * 3];
      input[o + 1] = anchors[i * 3 + 1];
      input[o + 2] = anchors[i * 3 + 2];
      input[o + 3] =
        readBatchScalar(material, batchIndex, "height") ?? state.addHeight;
      input[o + 4] = bands[i * 2];
      input[o + 5] = bands[i * 2 + 1];
      input[o + 6] = state.sizeInMeters ? 1 : 0;
      const box = this._quadBox(
        material,
        state,
        slots,
        batchIndex,
        aspect,
        size,
        imageHeight,
      );
      input[o + 7] = box[0];
      input[o + 8] = box[1];
      input[o + 9] = box[2];
      input[o + 10] = box[3];
      // Mirror of instancedSprite.vert.glsl: the batch texture's rotation and
      // orientation, falling back to the material's, plus the bearing when
      // the quad follows its line.
      const rotation =
        readBatchScalar(material, batchIndex, "rotation") ?? state.rotation;
      input[o + 11] = state.instanceBearing ? rotation + bearings[i] : rotation;
      input[o + 12] = bearings[i];
      const packed = readBatchScalar(material, batchIndex, "orientation");
      const orientation =
        packed === undefined ? state : unpackOrientation(packed);
      input[o + 13] = orientation.flatFacing ? 1 : 0;
      input[o + 14] = orientation.rotateWithCamera ? 1 : 0;
    }

    camera.updateMatrixWorld();
    this._bandViewMatrix.set(camera.matrixWorldInverse.elements);
    const placed = lineAnchorPlace(
      input.subarray(0, count * LINE_ANCHOR_STRIDE),
      this._bandViewMatrix,
      heightPx,
      MathUtils.degToRad(camera.fov),
      this._spacingPx,
    );
    this._linePlacement = placed;

    for (let i = 0; i < count; i++) {
      const out = placed[i * LINE_ANCHOR_RESULT_STRIDE] === 0 ? 1 : 0;
      if (outOfBand[i] === out) continue;
      outOfBand[i] = out;
      // Coming back in band, a decluttered instance waits for the pass to
      // grant it space like any fresh candidate.
      if (out || !this._declutter) this.setDeclutterHiddenByInstance(i, !!out);
    }
  }

  collectDeclutterCandidates(out: DeclutterCandidate[]): void {
    if (!this.visible || !this._declutter || !this._anchors) return;
    const enhancer = this._enhancedMaterial;
    if (!enhancer) return;
    const material = this.material as ShaderMaterial;

    const state = enhancer.states();
    // Mirror of instancedSprite.vert.glsl — aspect is per-instance
    // (from the atlas rect), not a material-level uniform; there is no
    // material-wide "aspect" state to read.
    const uvRect = state.billboard
      ? (this.geometry?.getAttribute("instanceUvRect") as
          InstancedBufferAttribute | undefined)
      : undefined;
    const imageInfo = uvRect
      ? this.geometry.getAttribute("instanceImageInfo")
      : undefined;
    const anchors = this._anchors;
    const batchIndices = this._instanceBatchIndex;
    const overrides = this._declutterPriorityOverrides;
    const targets = this._declutterTargets;
    const outOfBand = this._outOfBand;
    const placed = this._linePlacement;
    const bearings = state.instanceBearing ? this._bearings : null;
    const slots = this._placementSlots();
    const count = Math.min(this._instanceCount, anchors.length / 3);

    for (let i = 0; i < count; i++) {
      if (outOfBand?.[i]) continue;
      // Style values mirror the shader: read the batch data texture, falling
      // back to the material-level state where a slot was never allocated.
      const batchIndex = batchIndices ? batchIndices[i] : i;
      const showOpacity = readBatchShowOpacity(material, batchIndex);
      if (showOpacity && showOpacity.show < 0.5) continue; // hidden by user `show`
      const batchSize = readBatchScalar(material, batchIndex, "size");
      const size =
        batchSize !== undefined && batchSize >= 0.0 ? batchSize : state.scale;
      if (size <= 0.0) continue;
      const addHeight =
        readBatchScalar(material, batchIndex, "height") ?? state.addHeight;

      const override = overrides ? overrides[i] : Number.NaN;
      const rectH = uvRect ? uvRect.getW(i) : 0;
      const rectW = uvRect ? uvRect.getZ(i) : 0;
      // Mirror of the shader's empty-rect cull: an instance with no image
      // packed yet is not drawn, so it must not reserve declutter space and
      // hide the labels around it.
      if (uvRect && (rectW <= 0.0 || rectH <= 0.0)) continue;
      const aspect = uvRect ? rectW / rectH : 1.0;

      // Mirror of instancedSprite.vert.glsl — the quad spans
      // `_quadBox` around the anchor, turned as `placeLineLabels` resolved for an along-line anchor, and by
      // the kernel from the feature's own orientation (plus the line bearing
      // the shader adds) otherwise.
      const p = i * LINE_ANCHOR_RESULT_STRIDE;
      const packed = placed
        ? undefined
        : readBatchScalar(material, batchIndex, "orientation");
      const orientation =
        packed === undefined ? state : unpackOrientation(packed);
      const rotation = placed
        ? 0
        : (readBatchScalar(material, batchIndex, "rotation") ??
            state.rotation) + (bearings ? bearings[i] : 0);
      const box = placed
        ? placedQuadBox(placed, p)
        : this._quadBox(
            material,
            state,
            slots,
            batchIndex,
            aspect,
            size,
            imageInfo ? rectH / imageInfo.getX(i) : 0,
          );
      out.push({
        anchorX: anchors[i * 3],
        anchorY: anchors[i * 3 + 1],
        anchorZ: anchors[i * 3 + 2],
        addHeight,
        minX: box[0],
        maxX: box[1],
        minY: box[2],
        maxY: box[3],
        sizeInMeters: state.sizeInMeters,
        rank: this._declutterRank,
        // NaN-safe: an unset override falls back to the layer priority.
        priority: Number.isNaN(override) ? this._declutterPriority : override,
        isShown: targets ? targets[i] === 0 : true,
        overlap: this._overlap,
        ignorePlacement: this._ignorePlacement,
        padding: this._declutterPadding,
        pairGroup: this._pairGroup,
        featureIndex: batchIndex,
        pairRole: "billboard",
        standalone: this._standalone,
        flatFacing: !placed && orientation.flatFacing,
        rotateWithCamera: placed !== null || orientation.rotateWithCamera,
        translate: state.translate,
        translateViewport: state.translateViewport,
        rotation,
        owner: this,
        handle: i,
      });
    }
  }

  applyDeclutter(handle: number, hidden: boolean): void {
    this.setDeclutterHiddenByInstance(handle, hidden);
  }

  private _placementSlots(): PlacementSlots {
    const material = this.material as Material;
    return {
      anchor: hasBatchScalarSlot(material, "anchor"),
      offset: hasBatchScalarSlot(material, "offsetX"),
    };
  }

  /**
   * The unrotated quad around its anchor, `[minX, maxX, minY, maxY]` in the
   * unit of `size`, y up — mirror of instancedSprite.vert.glsl: the batch
   * texture's anchor and offset, falling back to the material's.
   * `imageHeight` is the image's height in CSS pixels (its atlas rect height
   * over its pixel ratio), which `sizeRelativeToImage` scales by `size`.
   */
  private _quadBox(
    material: ShaderMaterial,
    state: InstancedSpriteBaseState,
    slots: PlacementSlots,
    batchIndex: number,
    aspect: number,
    size: number,
    imageHeight: number,
  ): Float64Array {
    const code = slots.anchor
      ? readBatchScalar(material, batchIndex, "anchor")
      : undefined;
    const [cx, cy] =
      code === undefined ? state.anchor : spriteCenterFromCode(code);
    let [ox, oy] = state.offset;
    if (slots.offset) {
      ox = readBatchScalar(material, batchIndex, "offsetX") ?? ox;
      oy = readBatchScalar(material, batchIndex, "offsetY") ?? oy;
    }
    const height = state.sizeRelativeToImage ? size * imageHeight : size;
    const box = _tmpQuadBox;
    box[0] = (-0.5 - cx) * aspect * height + ox;
    box[1] = (0.5 - cx) * aspect * height + ox;
    box[2] = (-0.5 - cy) * height - oy;
    box[3] = (0.5 - cy) * height - oy;
    return box;
  }

  stepDeclutterFade(deltaMs: number): boolean {
    if (!this._declutterAnimating) return false;
    const attr = this.geometry?.getAttribute("instanceDeclutterHide") as
      InstancedBufferAttribute | undefined;
    const targets = this._declutterTargets;
    if (!attr || !targets) {
      this._declutterAnimating = false;
      return false;
    }

    const step = deltaMs / DECLUTTER_FADE_MS;
    const count = Math.min(attr.count, targets.length);
    let stillAnimating = false;
    let changed = false;
    for (let i = 0; i < count; i++) {
      let value = attr.getX(i);
      const target = targets[i];
      if (value === target) continue;
      value =
        value < target
          ? Math.min(value + step, target)
          : Math.max(value - step, target);
      attr.setX(i, value);
      changed = true;
      if (value !== target) stillAnimating = true;
    }
    if (changed) attr.needsUpdate = true;
    this._declutterAnimating = stillAnimating;
    return stillAnimating;
  }

  private _cacheDeclutterState(m: NavaraPointMesh | NavaraBillboardMesh) {
    const settings = resolveDeclutterSettings(m.material);
    if (this._declutter && !settings.participates) {
      // Leaving declutter mode: clear hides the pass applied — the mesh stops
      // producing candidates, so nothing else would ever re-show them.
      this._clearDeclutterHidden();
    }
    this._declutter = settings.participates;
    this._declutterRank = settings.rank;
    this._declutterPriority = settings.priority;
    this._overlap = settings.overlap;
    this._ignorePlacement = settings.ignorePlacement;
    this._declutterPadding = settings.padding;
    this._standalone = settings.standalone;
  }

  private _clearDeclutterHidden(): void {
    const targets = this._declutterTargets;
    if (!targets) return;
    const outOfBand = this._outOfBand;
    for (let i = 0; i < targets.length; i++) targets[i] = outOfBand?.[i] ?? 0;
    // Everything fades back in from wherever its hide factor currently is.
    this._declutterAnimating = true;
  }

  /** Reconstruct absolute ECEF anchors from the same arrays the position
   *  attributes receive (RTE high+low split, or RTC-relative + center). */
  private _cacheAnchors(
    positionsInfo: PositionsInfo,
    transform: { tx: number; ty: number; tz: number },
  ): void {
    const { nPositions, positionSize, RTE } = positionsInfo;
    const anchors =
      this._anchors && this._anchors.length === nPositions * 3
        ? this._anchors
        : new Float64Array(nPositions * 3);

    if (RTE) {
      const pos = positionsInfo.position as {
        high: Float32Array<ArrayBufferLike>;
        low: Float32Array<ArrayBufferLike>;
      };
      for (let i = 0; i < nPositions; i++) {
        const s = i * positionSize;
        anchors[i * 3] = pos.high[s] + pos.low[s];
        anchors[i * 3 + 1] = pos.high[s + 1] + pos.low[s + 1];
        anchors[i * 3 + 2] = (pos.high[s + 2] ?? 0.0) + (pos.low[s + 2] ?? 0.0);
      }
    } else {
      const pos = positionsInfo.position as Float32Array<ArrayBufferLike>;
      for (let i = 0; i < nPositions; i++) {
        const s = i * positionSize;
        anchors[i * 3] = pos[s] + transform.tx;
        anchors[i * 3 + 1] = pos[s + 1] + transform.ty;
        anchors[i * 3 + 2] = (pos[s + 2] ?? 0.0) + transform.tz;
      }
    }
    this._anchors = anchors;
  }

  async _init(m: NavaraPointMesh | NavaraBillboardMesh) {
    this._layerColor = m.material.color ?? 0xffffff;
    const positionsInfo = this.extractPositions(m);
    if (positionsInfo === null) {
      console.warn("No position data found for InstancedSpriteMesh");
      return;
    }

    this._cacheDeclutterState(m);
    this._cacheAnchors(positionsInfo, m.transform);
    this._orientation = spriteOrientation(m.material);
    this._placement = spritePlacement(m.material);
    this._outline = spriteOutline(m.material);

    // Create Geometry
    this.geometry = this._initGeometry(positionsInfo, m);

    // Create Material
    this.material = await this._initMaterial(positionsInfo, m);

    this.frustumCulled = false; // Disable since bounding box doesn't account for instance positions
    this.ctx.declutter?.markDirty();
  }

  async _update(m: NavaraPointMesh | NavaraBillboardMesh) {
    this._layerColor = m.material.color ?? 0xffffff;
    const enhancer = this.getEnhancer();
    const material = this.material as ShaderMaterial;

    this._cacheDeclutterState(m);
    const placement = spritePlacement(m.material);
    const orientation = spriteOrientation(m.material);

    if (material.visible !== m.material.show) {
      material.visible = m.material.show ?? true;
      this.updateVisibility();
    }

    // Update enhancer state for uniform-backed properties. Style defaults
    // (color/opacity/addHeight) are uniforms; per-feature overrides live in
    // the batch data texture and win once written.
    // `color` only until batch color is enabled: from then on every feature
    // reads the texture (written value or the fixed default), same semantics
    // as PolygonMesh._update.
    const batchColorEnabled = !!(
      material.userData.defines as Record<string, unknown> | undefined
    )?.USE_BATCH_COLOR;
    enhancer.update({
      base: {
        scale: m.material.size ?? 100.0,
        anchor: spriteCenter(placement.anchor),
        offset: placement.offset,
        ...resolveTranslate(m.material),
        flatFacing: orientation.facing === "flat",
        rotateWithCamera: orientation.follow,
        rotation: m.material.rotation ?? 0,
        sizeInMeters: m.material.sizeInMeters ?? true,
        sizeRelativeToImage:
          "sizeRelativeToImage" in m.material
            ? (m.material.sizeRelativeToImage ?? false)
            : false,
        tintImages:
          "tintImages" in m.material ? (m.material.tintImages ?? true) : true,
        offsetDepth: m.material.offsetDepth ?? true,
        transparent: m.material.transparent ?? true,
        depthTest: m.material.depthTest ?? true,
        backfaceCulling: m.material.backfaceCulling ?? false,
        color: batchColorEnabled ? undefined : this._layerColor,
        opacity: m.material.opacity ?? 1.0,
        addHeight: m.material.height ?? 0.0,
        effectIdsMask:
          this.ctx.viewContext.selectiveEffectRegistry?.computeMask(
            m.material.effectIds ?? [],
          ) ?? 0,
        emissiveColor: m.material.emissiveColor ?? 0,
        emissiveIntensity: m.material.emissiveIntensity ?? 0,
        ...outlineUniforms(spriteOutline(m.material)),
      },
    });

    // Orientation/rotation are uniform-driven until some feature gets its own
    // value. Once a slot exists every feature reads the texture, so a material
    // change has to be written through or evaluator overrides would outlive
    // it. Mirrors BatchedSdfTextMesh._applyUpdate.
    this._writeThroughOrientation(orientation);
    this._writeThroughPlacement(placement);
    this._writeThroughOutline(spriteOutline(m.material));

    // Position updates (per-instance attributes)
    {
      const positionsInfo = this.extractPositions(m);

      if (positionsInfo) {
        this._cacheAnchors(positionsInfo, m.transform);
        if (positionsInfo.RTE) {
          const pos = positionsInfo.position as {
            high: Float32Array<ArrayBufferLike>;
            low: Float32Array<ArrayBufferLike>;
          };
          const pLow = this.geometry.getAttribute(
            "instancePositionLOW",
          ) as InstancedBufferAttribute;
          const pHigh = this.geometry.getAttribute(
            "instancePositionHIGH",
          ) as InstancedBufferAttribute;
          pLow.copyArray(pos.low);
          pHigh.copyArray(pos.high);
          pLow.needsUpdate = true;
          pHigh.needsUpdate = true;
        } else {
          const pos = positionsInfo.position as Float32Array<ArrayBufferLike>;
          const p = this.geometry.getAttribute(
            "instancePosition",
          ) as InstancedBufferAttribute;
          p.copyArray(pos);
          p.needsUpdate = true;
        }
      }
    }

    // Billboard-specific updates
    if (m instanceof NavaraBillboardMesh) {
      enhancer.update({
        base: { alphaTest: m.material.alphaTest ?? 0.0 },
      });

      this._readImageSource(m.material);
      await this._setDefaultImage();
    }

    this.ctx.declutter?.markDirty();
  }

  private _initGeometry(
    positionsInfo: PositionsInfo,
    m: NavaraPointMesh | NavaraBillboardMesh,
  ) {
    invariant(positionsInfo.batchIDs, "Batch IDs not found!");

    const instanceCount = positionsInfo.nPositions;
    this._scaleBands = positionsInfo.scaleBands;
    this._linePlacement = null;
    this._spacingPx = m.material.spacing ?? 250;
    // Every level of an along-line pattern arrives at once; until the first
    // placement pass picks one per anchor, showing them would flash them all.
    this._outOfBand = positionsInfo.scaleBands
      ? new Uint8Array(instanceCount).fill(1)
      : null;

    // Create the Instanced Mesh
    // We use InstancedBufferGeometry to inject our custom attributes
    const instancedGeometry = new InstancedBufferGeometry();
    this._quadSegments = this._neededQuadSegments();
    setQuadGrid(instancedGeometry, this._quadSegments);
    instancedGeometry.instanceCount = instanceCount;

    this._instanceCount = instanceCount;
    this._rebuildBatchIndexMap(m);
    this._batchLength = m.batch_length;

    // Per-instance feature index for the batch data texture lookup. An
    // identity mapping (the common case) gets a plain ramp.
    let batchIdArray = this._instanceBatchIndex;
    if (!batchIdArray) {
      batchIdArray = new Float32Array(instanceCount);
      for (let i = 0; i < instanceCount; i++) batchIdArray[i] = i;
    }
    instancedGeometry.setAttribute(
      "_batchid",
      new InstancedBufferAttribute(batchIdArray, 1),
    );

    if (m instanceof NavaraBillboardMesh) {
      // instanceUvRect: vec4(x, y, w, h) — this instance's atlas sub-rect in
      // pixels. Zeroed until an image is packed; the vertex shader culls empty
      // rects, so instances stay invisible rather than garbled.
      instancedGeometry.setAttribute(
        "instanceUvRect",
        new InstancedBufferAttribute(new Float32Array(instanceCount * 4), 4),
      );
      // instanceImageInfo: vec2(pixel ratio, 1 for an SDF image) of the
      // image in instanceUvRect.
      const imageInfo = new Float32Array(instanceCount * 2);
      for (let i = 0; i < instanceCount; i++) imageInfo[i * 2] = 1;
      instancedGeometry.setAttribute(
        "instanceImageInfo",
        new InstancedBufferAttribute(imageInfo, 2),
      );
    }

    if (positionsInfo.RTE) {
      const pos = positionsInfo.position as {
        high: Float32Array<ArrayBufferLike>;
        low: Float32Array<ArrayBufferLike>;
      };
      instancedGeometry.setAttribute(
        "instancePositionLOW",
        new InstancedBufferAttribute(pos.low, positionsInfo.positionSize),
      );
      instancedGeometry.setAttribute(
        "instancePositionHIGH",
        new InstancedBufferAttribute(pos.high, positionsInfo.positionSize),
      );
    } else {
      const pos = positionsInfo.position as Float32Array<ArrayBufferLike>;
      instancedGeometry.setAttribute(
        "instancePosition",
        new InstancedBufferAttribute(pos, positionsInfo.positionSize),
      );
    }
    // Declutter hide factors (0 = shown … 1 = hidden). Decluttered instances
    // start hidden and fade in once the placement pass grants them space, so
    // dense tiles don't flash their full clutter before the first pass runs.
    const initialHide = this._declutter || this._outOfBand ? 1.0 : 0.0;
    const declutterBuffer = new Float32Array(instanceCount).fill(initialHide);
    this._declutterTargets = new Float32Array(instanceCount).fill(initialHide);
    instancedGeometry.setAttribute(
      "instanceDeclutterHide",
      new InstancedBufferAttribute(declutterBuffer, 1),
    );
    instancedGeometry.setAttribute(
      "instanceBatchID",
      new InstancedBufferAttribute(
        positionsInfo.batchIDs,
        positionsInfo.batchIDSize,
      ),
    );
    // Along-line anchors carry their line's tangent. The shader adds it to the
    // rotation the batch texture resolves, so it must be per instance: one
    // feature owns many anchors with different bearings, while the batch
    // texture is keyed per feature.
    this._bearings = null;
    if (positionsInfo.bearings) {
      const radians = new Float32Array(positionsInfo.bearings.length);
      for (let i = 0; i < radians.length; i++) {
        radians[i] = positionsInfo.bearings[i] * MathUtils.DEG2RAD;
      }
      this._bearings = radians;
      if (m.material.rotateToLine ?? true) {
        instancedGeometry.setAttribute(
          "instanceBearing",
          new InstancedBufferAttribute(radians, 1),
        );
      }
    }

    return instancedGeometry;
  }

  private async _initMaterial(
    positionsInfo: PositionsInfo,
    m: NavaraPointMesh | NavaraBillboardMesh,
  ) {
    const isBillboard = m instanceof NavaraBillboardMesh;
    const placement = spritePlacement(m.material);
    const orientation = spriteOrientation(m.material);
    // Face culling (`side`) is set by the enhancer from `backfaceCulling`.
    const material = new ShaderMaterial();

    // Create enhancer
    const enhancer = createInstancedSpriteMaterialEnhancer(material);
    this._enhancedMaterial = enhancer;

    // Mount with initial props
    enhancer.mount({
      base: {
        useRTE: positionsInfo.RTE,
        billboard: isBillboard,
        // Must agree with `_initGeometry`'s decision to upload the attribute:
        // the define is what declares it, and an undeclared attribute reads 0.
        instanceBearing: Boolean(
          positionsInfo.bearings && (m.material.rotateToLine ?? true),
        ),
        scale: m.material.size ?? 100.0,
        anchor: spriteCenter(placement.anchor),
        offset: placement.offset,
        ...resolveTranslate(m.material),
        flatFacing: orientation.facing === "flat",
        rotateWithCamera: orientation.follow,
        rotation: m.material.rotation ?? 0,
        sizeInMeters: m.material.sizeInMeters ?? true,
        sizeRelativeToImage:
          "sizeRelativeToImage" in m.material
            ? (m.material.sizeRelativeToImage ?? false)
            : false,
        tintImages:
          "tintImages" in m.material ? (m.material.tintImages ?? true) : true,
        offsetDepth: m.material.offsetDepth ?? true,
        alphaTest: isBillboard ? (m.material.alphaTest ?? 0.0) : 0.0,
        pickable: false,
        transparent: m.material.transparent ?? true,
        depthTest: m.material.depthTest ?? true,
        backfaceCulling: m.material.backfaceCulling ?? false,
        color: this._layerColor,
        opacity: m.material.opacity ?? 1.0,
        addHeight: m.material.height ?? 0.0,
        effectIdsMask:
          this.ctx.viewContext.selectiveEffectRegistry?.computeMask(
            m.material.effectIds ?? [],
          ) ?? 0,
        emissiveColor: m.material.emissiveColor ?? 0,
        emissiveIntensity: m.material.emissiveIntensity ?? 0,
        ...outlineUniforms(spriteOutline(m.material)),
        rtcCenter: [m.transform.tx, m.transform.ty, m.transform.tz],
      },
    });

    // Initialize uniforms early so they're available before onBeforeCompile
    const mutates = enhancer.mutates();
    mutates.updateUniforms(material.uniforms, enhancer.states());
    material.uniforms.nvrHorizonMinHeight = this.ctx.uniforms.horizonMinHeight;

    // Set up onBeforeRender for per-frame updates (farPlane + RTE eye position)
    material.onBeforeRender = (
      _renderer,
      _scene,
      camera,
      _geometry,
      _mat,
      _group,
    ) => {
      const pCam = camera as PerspectiveCamera;
      mutates.updateFarPlane(pCam.far);
      mutates.updateFovRad(degreeToRadian(pCam.fov));
      mutates.updateScreenHeightPx(
        _renderer.getDrawingBufferSize(_tmpSize).y / _renderer.getPixelRatio(),
      );
      this._followPixelRatio(_renderer.getPixelRatio());

      if (positionsInfo.RTE) {
        mutates.updateRteUniforms(
          camera.position.x,
          camera.position.y,
          camera.position.z,
          enhancer.states(),
        );
      } else {
        mutates.updateRtcUniforms(camera.matrixWorldInverse, enhancer.states());
      }
    };

    // Set custom program cache key and onBeforeCompile
    material.customProgramCacheKey = enhancer.programCacheKey;
    material.onBeforeCompile = enhancer.transformShader;

    // Register for per-feature styling. Slots and the texture itself are
    // allocated lazily on the first attribute write.
    const batchUniform = registerBatchedMaterial(
      material,
      { ...this._getBatchTextureSupport(), batchLength: this._batchLength },
      this.ctx.viewContext.getRenderer(),
    );
    const batchTransitionTime = getBatchTransitionTimeUniform(material);
    invariant(batchTransitionTime);
    enhancer.update({
      base: { batchDataTexture: batchUniform, batchTransitionTime },
    });
    this._transitions = createBatchTransitionTarget(
      material,
      (key, out) => this._layerTransitionValue(key, out),
      (running) => this._onTransitionChange?.(running),
    );

    // Handle billboard texture
    if (m instanceof NavaraBillboardMesh) {
      this._readImageSource(m.material);
      await this._setDefaultImage();
    }

    material.visible = m.material.show ?? true;
    this.updateVisibility();
    return material;
  }

  private updateVisibility() {
    const material = this.material;
    const materialVisible =
      material instanceof ShaderMaterial ? material.visible : true;
    this.visible = this._active && materialVisible;
  }

  private extractPositions(
    m: NavaraPointMesh | NavaraBillboardMesh,
  ): PositionsInfo | null {
    return extractPointPositions(this.ctx.buf, m);
  }

  private _ensureAtlas(): BillboardAtlas {
    this._atlas ??= new BillboardAtlas({ loadImage: loadAtlasImageFromUrl });
    return this._atlas;
  }

  /** Take the material's image and `sprite`. The `sprite` getter clones its
   *  sheets into new wasm objects, so it is read once and each is freed. */
  private _readImageSource(material: NavaraBillboardMesh["material"]): void {
    this._defaultIcon = material.icon || undefined;
    this._defaultUrl = material.url || undefined;
    this._spriteSheets = (material.sprite ?? []).map((sheet) => {
      const ref = { id: sheet.id, url: sheet.url };
      sheet.free();
      return ref;
    });
    this._applySprite(this.ctx.viewContext.getRenderer().getPixelRatio());
  }

  /** Switch between the `1x` and `@2x` sheets when the pixel ratio crosses
   *  1, as when the window moves to another screen. */
  private _followPixelRatio(pixelRatio: number): void {
    if (this._spriteSheets.length === 0) return;
    if (pixelRatio > 1 === this._spriteHighDpi) return;
    this._applySprite(pixelRatio);
    void this._setDefaultImage();
  }

  /** Load the sprite's sheets for `pixelRatio` and resolve the per-feature
   *  icons against them, unless they are already in use. */
  private _applySprite(pixelRatio: number): void {
    const sheets = this._spriteSheets;
    const highDpi = sheets.length > 0 && pixelRatio > 1;
    const key = JSON.stringify([highDpi, sheets]);
    if (key === this._spriteKey) return;
    this._spriteKey = key;
    this._spriteHighDpi = highDpi;
    // No sheets is an empty sprite, which warns about each icon asked of it.
    this._spriteIcons = this.ctx.sprites.get(sheets, pixelRatio);
    for (const [batchIndex, name] of this._featureIcons) {
      void this.setFeatureIconByBatchIndex(batchIndex, name);
    }
  }

  /** The icon `name` of the current sprite, to pack in place of a URL. */
  private _iconImage(name: string): AtlasImageSource {
    return {
      key: `${ICON_KEY_PREFIX}${this._spriteKey}:${name}`,
      load: this._loadIcon.bind(this, this._spriteIcons, name),
    };
  }

  /** Undefined for a name the sprite lacks (the sprite warns), so the icon
   *  draws nothing. */
  private async _loadIcon(
    sprite: Promise<SpriteIcons> | undefined,
    name: string,
  ): Promise<AtlasImage | undefined> {
    return (await sprite)?.get(name);
  }

  /**
   * Wire the callback that reports this mesh's atlas footprint to the
   * engine's memory ledger, and immediately report the current footprint —
   * the default image may have been packed during `_init`, before the
   * feature-added handler could wire the reporter.
   */
  setAtlasBytesReporter(reporter: (bytes: number) => void): void {
    this._atlasBytesReporter = reporter;
    this._reportAtlasBytes();
  }

  /** Report the atlas footprint if it changed since the last report. Must run
   * after every `pack()` — the atlas may have grown even when the pack failed
   * (growth up to `maxSize` happens before "no space" is decided). */
  private _reportAtlasBytes(): void {
    if (!this._atlasBytesReporter) return;
    const bytes = this._atlas?.byteLength ?? 0;
    if (bytes === this._reportedAtlasBytes) return;
    this._reportedAtlasBytes = bytes;
    this._atlasBytesReporter(bytes);
  }

  /**
   * Push the atlas texture and size to the material. The texture object is
   * replaced whenever the atlas grows, so this must run after every pack().
   */
  private _syncAtlasUniforms(): void {
    const atlas = this._atlas;
    if (!atlas) return;
    this.getEnhancer().update({
      base: {
        texture: { value: atlas.texture },
        atlasSize: [atlas.size, atlas.size],
      },
    });
  }

  /**
   * Load the material-level image — its `icon`, else its `url` — and apply
   * its rect to every instance that hasn't been overridden per-feature. An
   * icon that does not resolve, or no image at all, hides those instances; a
   * URL that fails to load keeps the previous image.
   */
  private async _setDefaultImage(): Promise<void> {
    const image: AtlasImageSource | undefined = this._defaultIcon
      ? this._iconImage(this._defaultIcon)
      : this._defaultUrl
        ? { key: this._defaultUrl }
        : undefined;
    const key = image?.key;
    if (this._defaultKey === key) return;
    this._defaultKey = key;

    let rect: AtlasRect | undefined;
    if (image) {
      rect = await this._ensureAtlas().pack(image.key, image.load);
      this._reportAtlasBytes();
      // A URL that fails keeps the previous image.
      if (!rect && !image.load) return;
      // A newer default image won the race while this one was loading.
      if (this._defaultKey !== key) return;
      this._syncAtlasUniforms();
    }

    this._defaultRect = rect;
    for (let i = 0; i < this._instanceCount; i++) {
      if (this._imageOverrides.has(i)) continue;
      this._setInstanceImage(i, rect);
    }
    this._markImagesChanged();
  }

  /** Point an instance at its atlas rect; no rect hides it (the shader
   *  culls empty rects). Pair with {@link _markImagesChanged}. */
  private _setInstanceImage(instanceId: number, rect: AtlasRect | undefined) {
    const rectAttr = this.geometry.getAttribute(
      "instanceUvRect",
    ) as InstancedBufferAttribute;
    const infoAttr = this.geometry.getAttribute(
      "instanceImageInfo",
    ) as InstancedBufferAttribute;
    rectAttr.setXYZW(
      instanceId,
      rect?.x ?? 0,
      rect?.y ?? 0,
      rect?.w ?? 0,
      rect?.h ?? 0,
    );
    infoAttr.setXY(instanceId, rect?.pixelRatio ?? 1, rect?.sdf ? 1 : 0);
  }

  private _markImagesChanged(): void {
    this.geometry.getAttribute("instanceUvRect").needsUpdate = true;
    this.geometry.getAttribute("instanceImageInfo").needsUpdate = true;
    this._onAtlasRectsChanged();
  }

  /**
   * An instance's atlas rect changed. The rect drives the quad's aspect and
   * whether the instance draws at all, so the declutter bounds computed before
   * the image landed are stale — and because packs resolve long after the
   * frame that requested them, the view has usually gone idle by now. Without
   * the render request the page keeps showing the pre-image state until the
   * next camera move.
   */
  private _onAtlasRectsChanged(): void {
    this.ctx.declutter?.markDirty();
    this.ctx.renderFlag.forceUpdate = true;
  }

  onBeforePicking(): void {
    this.getEnhancer().update({ base: { pickable: true } });
  }

  onAfterPicking(): void {
    this.getEnhancer().update({ base: { pickable: false } });
  }

  getRenderable(): Object3D {
    return this;
  }

  /**
   * Get the enhancer, throwing if not initialized.
   */
  private getEnhancer(): NonNullable<typeof this._enhancedMaterial> {
    if (!this._enhancedMaterial) {
      throw new Error(
        "InstancedSpriteMesh material enhancer is not initialized. This usually indicates a failure during construction or geometry/material setup.",
      );
    }
    return this._enhancedMaterial;
  }

  /**
   * See {@link buildBatchIndexMap}. The batch_index handle stays owned by the
   * ECS geometry, whose destroy path frees it (`remove_from_buf`).
   */
  private _rebuildBatchIndexMap(
    m: NavaraPointMesh | NavaraBillboardMesh,
  ): void {
    const batchIndexData = m.geometry.batch_index?.data;
    const built = buildBatchIndexMap(
      batchIndexData !== undefined ? this.ctx.buf.u32(batchIndexData) : null,
    );
    this._instanceBatchIndex = built?.perInstance ?? null;
    this._batchIndexToInstances = built?.byBatchIndex ?? null;
  }

  /** All instances owned by the feature at `batchIndex`; empty when unknown. */
  private instancesOfBatchIndex(batchIndex: number): number[] {
    if (this._batchIndexToInstances) {
      return this._batchIndexToInstances.get(batchIndex) ?? [];
    }
    return batchIndex >= 0 && batchIndex < this._instanceCount
      ? [batchIndex]
      : [];
  }

  _getBatchTextureSupport(): BatchTextureSupport {
    return SPRITE_BATCH_SUPPORT;
  }

  /** Where the evaluator starts transitions; none before the material exists. */
  _transitionTarget(): BatchTransitionTarget | undefined {
    return this._transitions;
  }

  /** The value of `key` the material draws a feature with without batch values. */
  private _layerTransitionValue(key: BatchTransitionKey, out: number[]) {
    const state = this._enhancedMaterial?.states();
    invariant(state);
    switch (key) {
      case "color":
        _scratchLayerColor.setHex(this._layerColor).toArray(out);
        return;
      case "opacity":
        // As the uniform clamps it.
        out[0] = Number.isFinite(state.opacity)
          ? Math.min(Math.max(state.opacity, 0), 1)
          : 1;
        return;
      case "emissive":
        _scratchLayerColor.setHex(state.emissiveColor).toArray(out);
        return;
      case "emissiveIntensity":
        out[0] = state.emissiveIntensity;
        return;
      default:
        batchTransitionDefault(key, out);
    }
  }

  /**
   * Write one per-feature style into the batch data texture (bounds and
   * value validation, slot allocation, and define stamping live in
   * {@link updateBatchAttribute}). One write covers every instance of the
   * feature — no per-instance fan-out.
   */
  private _updateBatchAttribute(
    batchIndex: number,
    attribute: BatchedAttributeName,
    value: number | number[] | boolean,
    defaults?: Partial<BatchAttributeDefaults>,
  ): boolean {
    return updateBatchAttribute(
      this.material as ShaderMaterial,
      batchIndex,
      attribute,
      value,
      defaults,
    );
  }

  setFeatureColorByBatchIndex(batchIndex: number, color: Color) {
    this._updateBatchAttribute(
      batchIndex,
      "color",
      color.toArray(_tmpColorArray),
    );
  }

  setFeatureShowByBatchIndex(batchIndex: number, rawVisible: boolean) {
    if (this._updateBatchAttribute(batchIndex, "show", rawVisible)) {
      this.ctx.declutter?.markDirty();
    }
  }

  setFeatureOpacityByBatchIndex(batchIndex: number, opacity: number) {
    this._updateBatchAttribute(batchIndex, "opacity", opacity);
  }

  setFeatureHeightByBatchIndex(batchIndex: number, height: number) {
    if (this._updateBatchAttribute(batchIndex, "height", height)) {
      this.ctx.declutter?.markDirty();
    }
  }

  setFeatureEmissiveByBatchIndex(batchIndex: number, emissive: Color) {
    this._updateBatchAttribute(
      batchIndex,
      "emissive",
      emissive.toArray(_tmpColorArray),
    );
  }

  setFeatureEmissiveIntensityByBatchIndex(
    batchIndex: number,
    intensity: number,
  ) {
    this._updateBatchAttribute(batchIndex, "emissiveIntensity", intensity);
  }

  /**
   * Set one instance's declutter fade target; the attribute animates toward
   * it in {@link stepDeclutterFade}. Deliberately separate from the batch
   * texture's `show` so user-driven visibility and declutter results compose
   * instead of clobbering each other.
   */
  setDeclutterHiddenByInstance(instanceIndex: number, hidden: boolean) {
    const targets = this._declutterTargets;
    if (!targets || instanceIndex < 0 || instanceIndex >= targets.length) {
      return;
    }
    targets[instanceIndex] = hidden ? 1.0 : 0.0;
    // Cheap over-approximation; stepDeclutterFade clears it when everything
    // has reached its target.
    this._declutterAnimating = true;
  }

  /**
   * Set a per-feature placement priority (higher wins), overriding the
   * layer-level `declutterPriority` for this instance. Driven by the feature
   * evaluator.
   */
  setFeatureDeclutterPriorityByBatchIndex(
    batchIndex: number,
    priority: number,
  ) {
    const instances = this.instancesOfBatchIndex(batchIndex);
    if (instances.length === 0) return;

    if (!this._declutterPriorityOverrides) {
      const count = this._anchors ? this._anchors.length / 3 : 0;
      if (count === 0) return;
      this._declutterPriorityOverrides = new Float32Array(count).fill(
        Number.NaN,
      );
    }
    let changed = false;
    for (const instanceId of instances) {
      if (instanceId >= this._declutterPriorityOverrides.length) continue;
      if (this._declutterPriorityOverrides[instanceId] === priority) continue;
      this._declutterPriorityOverrides[instanceId] = priority;
      changed = true;
    }
    if (changed) {
      this.ctx.declutter?.markDirty();
    }
  }

  setFeatureSizeByBatchIndex(batchIndex: number, size: number) {
    if (this._updateBatchAttribute(batchIndex, "size", size)) {
      this.ctx.declutter?.markDirty();
    }
  }

  /**
   * Orientation and in-plane rotation for one feature, overriding the
   * material's. `rotation` is in degrees, clockwise seen from the front; it is
   * converted to the radians the shader wants here, matching the material path.
   */
  setFeatureFacingByBatchIndex(batchIndex: number, facing: "upright" | "flat") {
    // Orientation turns the quad, so it moves the box the declutter pass
    // reserves and, along a line, the level the anchor asks for.
    if (
      this._updateBatchAttribute(
        batchIndex,
        "flatFacing",
        facing === "flat",
        this._batchDefaults(),
      )
    ) {
      this.ctx.declutter?.markDirty();
    }
    // The first per-feature facing allocates the orientation slot, from which
    // point any feature may be flat.
    this._syncQuadGrid();
  }

  setFeatureRotateWithCameraByBatchIndex(batchIndex: number, follow: boolean) {
    if (
      this._updateBatchAttribute(
        batchIndex,
        "rotateWithCamera",
        follow,
        this._batchDefaults(),
      )
    ) {
      this.ctx.declutter?.markDirty();
    }
  }

  setFeatureRotationByBatchIndex(batchIndex: number, degrees: number) {
    if (
      this._updateBatchAttribute(
        batchIndex,
        "rotation",
        degrees * MathUtils.DEG2RAD,
        this._batchDefaults(),
      )
    ) {
      this.ctx.declutter?.markDirty();
    }
  }

  /** Part of the quad placed at the anchor point, for one feature. */
  setFeatureAnchorByBatchIndex(batchIndex: number, anchor: Anchor) {
    if (!isAnchor(anchor)) return;
    if (
      this._updateBatchAttribute(
        batchIndex,
        "anchor",
        anchorCode(anchor),
        this._batchDefaults(),
      )
    ) {
      this.ctx.declutter?.markDirty();
    }
  }

  /** Shift from the anchor point for one feature, x right and y down, in the
   *  unit of the size. */
  setFeatureOffsetByBatchIndex(batchIndex: number, x: number, y: number) {
    if (
      this._updateBatchAttribute(
        batchIndex,
        "offset",
        [x, y],
        this._batchDefaults(),
      )
    ) {
      this.ctx.declutter?.markDirty();
    }
  }

  /**
   * Grid resolution the quad needs: the curved grid while any feature can be
   * flat (the material says so, or the evaluator has given some feature its
   * own facing), the plain quad otherwise.
   */
  private _neededQuadSegments(): number {
    const anyFlat =
      this._orientation?.facing === "flat" ||
      hasBatchScalarSlot(this.material as Material, "orientation");
    return anyFlat ? FLAT_QUAD_SEGMENTS : 1;
  }

  /** Swap the quad's vertex attributes when the needed resolution changed. */
  private _syncQuadGrid(): void {
    const segments = this._neededQuadSegments();
    if (segments === this._quadSegments || !this.geometry) return;
    this._quadSegments = segments;
    setQuadGrid(this.geometry, segments);
  }

  /** The material's uniform-backed values, backfilled into a new batch slot. */
  private _batchDefaults(): BatchAttributeDefaults | undefined {
    if (!this._orientation || !this._placement) return undefined;
    const { rotation, facing, follow } = this._orientation;
    return {
      rotation: rotation * MathUtils.DEG2RAD,
      flatFacing: facing === "flat",
      rotateWithCamera: follow,
      anchor: anchorCode(this._placement.anchor),
      offset: this._placement.offset,
      outline: this._outline && outlineTexel(this._outline),
    };
  }

  /**
   * One feature's SDF halo, overriding the fields of the material's that
   * `patch` sets (or of the feature's own, once it has one). No-op for a
   * point mesh.
   */
  setFeatureOutlineByBatchIndex(
    batchIndex: number,
    patch: Partial<SpriteOutline>,
  ): void {
    if (!this._outline) return;
    const material = this.material as ShaderMaterial;
    const current = hasBatchScalarSlot(material, "outlineWidth")
      ? this._readFeatureOutline(batchIndex)
      : outlineTexel(this._outline);
    if (!current) return;
    const next: OutlineTexel = [...current];
    if (patch.color !== undefined) {
      _tmpOutlineColor.setHex(patch.color);
      next[0] = _tmpOutlineColor.r;
      next[1] = _tmpOutlineColor.g;
      next[2] = _tmpOutlineColor.b;
    }
    if (patch.opacity !== undefined) next[3] = patch.opacity;
    if (patch.width !== undefined) next[4] = patch.width;
    if (patch.blur !== undefined) next[5] = patch.blur;
    // An evaluator re-run (on zoom) writes the same values again; compare as
    // the float32 texture stores them.
    if (next.every((v, i) => Math.fround(v) === Math.fround(current[i]))) {
      return;
    }
    this._updateBatchAttribute(
      batchIndex,
      "outline",
      next,
      this._batchDefaults(),
    );
  }

  private _readFeatureOutline(batchIndex: number): OutlineTexel | undefined {
    const material = this.material as ShaderMaterial;
    const color = readBatchVec3(
      material,
      batchIndex,
      "outlineColor",
      _tmpOutlineColor,
    );
    if (!color) return undefined;
    return [
      color.r,
      color.g,
      color.b,
      readBatchScalar(material, batchIndex, "outlineOpacity") ?? 1,
      readBatchScalar(material, batchIndex, "outlineWidth") ?? 0,
      readBatchScalar(material, batchIndex, "outlineBlur") ?? 0,
    ];
  }

  /**
   * Push the material's changed halo fields onto every feature once a slot
   * exists — the same guards, for the same reasons, as
   * {@link _writeThroughOrientation}. Fields the material did not change
   * keep each feature's own value.
   */
  private _writeThroughOutline(next: SpriteOutline | undefined): void {
    const prev = this._outline;
    this._outline = next;
    if (!prev || !next) return;
    if (!hasBatchScalarSlot(this.material as Material, "outlineWidth")) return;
    const changed: Partial<SpriteOutline> = {};
    for (const key of OUTLINE_KEYS) {
      if (next[key] !== prev[key]) changed[key] = next[key];
    }
    if (Object.keys(changed).length === 0) return;
    for (let i = 0; i < this._batchLength; i++) {
      this.setFeatureOutlineByBatchIndex(i, changed);
    }
  }

  /**
   * Push the material's anchor/offset onto every feature when the material
   * value changed and a slot exists — the same guards, for the same reasons,
   * as {@link _writeThroughOrientation}.
   */
  private _writeThroughPlacement(next: SpritePlacement): void {
    const prev = this._placement;
    this._placement = next;
    if (!prev) return;

    const mat = this.material as Material;
    const anchorChanged =
      next.anchor !== prev.anchor && hasBatchScalarSlot(mat, "anchor");
    const offsetChanged =
      (next.offset[0] !== prev.offset[0] ||
        next.offset[1] !== prev.offset[1]) &&
      hasBatchScalarSlot(mat, "offsetX");
    if (!anchorChanged && !offsetChanged) return;

    for (let i = 0; i < this._batchLength; i++) {
      if (anchorChanged) this.setFeatureAnchorByBatchIndex(i, next.anchor);
      if (offsetChanged) {
        this.setFeatureOffsetByBatchIndex(i, next.offset[0], next.offset[1]);
      }
    }
  }

  /**
   * Push the material's orientation/rotation onto every feature when the
   * material value actually **changed**, and only once a slot exists.
   *
   * Both guards matter. Without a slot the shader's uniform is still
   * governing, so writing would allocate a row the layer never needed.
   * Without the change check, the engine re-sending an unchanged material —
   * which it does for geometry and activation updates too — would stomp
   * evaluator overrides on every terrain tick. Mirrors the style/size writes
   * in `BatchedSdfTextMesh._applyUpdate`.
   */
  private _writeThroughOrientation(next: SpriteOrientation): void {
    const prev = this._orientation;
    this._orientation = next;
    // A material switched to (or away from) flat changes the quad it needs.
    this._syncQuadGrid();
    if (!prev) return;

    const mat = this.material as Material;
    const rotationChanged =
      next.rotation !== prev.rotation && hasBatchScalarSlot(mat, "rotation");
    const orientationChanged =
      (next.facing !== prev.facing || next.follow !== prev.follow) &&
      hasBatchScalarSlot(mat, "orientation");
    if (!rotationChanged && !orientationChanged) return;

    for (let i = 0; i < this._batchLength; i++) {
      if (rotationChanged) {
        this.setFeatureRotationByBatchIndex(i, next.rotation);
      }
      if (orientationChanged) {
        this.setFeatureFacingByBatchIndex(i, next.facing);
        this.setFeatureRotateWithCameraByBatchIndex(i, next.follow);
      }
    }
  }

  /**
   * Give one feature its own image, packed into this mesh's texture atlas.
   * Loads are deduplicated by URL, so styling many features with few distinct
   * images fetches each image once. On load failure the feature keeps its
   * current (default) image. Passing a nullish `url` clears the override and
   * reverts the feature to the material's default image. No-op for
   * non-billboard (point) meshes.
   */
  setFeatureImageByBatchIndex(
    batchIndex: number,
    url: string | null | undefined,
  ): Promise<void> {
    this._featureIcons.delete(batchIndex);
    return this._setFeatureImage(
      batchIndex,
      url == null ? undefined : { key: url },
    );
  }

  /**
   * Give one feature the icon `name` of the material's `sprite`, in place of
   * its image. A name the sprite lacks, or any name without a sprite, hides
   * the feature. Passing a nullish `name` clears the override and reverts the
   * feature to the material's default image. No-op for non-billboard (point)
   * meshes.
   */
  setFeatureIconByBatchIndex(
    batchIndex: number,
    name: string | null | undefined,
  ): Promise<void> {
    if (name == null) this._featureIcons.delete(batchIndex);
    else this._featureIcons.set(batchIndex, name);
    return this._setFeatureImage(
      batchIndex,
      name == null ? undefined : this._iconImage(name),
    );
  }

  private async _setFeatureImage(
    batchIndex: number,
    image: AtlasImageSource | undefined,
  ): Promise<void> {
    const instances = this.instancesOfBatchIndex(batchIndex);
    if (instances.length === 0) return;
    if (!this.geometry.getAttribute("instanceUvRect")) return;

    if (image === undefined) {
      let cleared = false;
      for (const instanceId of instances) {
        this._requestedImageKeys.delete(instanceId);
        if (!this._imageOverrides.delete(instanceId)) continue;
        // Zero rect (invisible) until the default image finishes loading,
        // same as instances that never had an override.
        this._setInstanceImage(instanceId, this._defaultRect);
        cleared = true;
      }
      if (cleared) this._markImagesChanged();
      return;
    }

    const { key, load } = image;
    for (const instanceId of instances) {
      this._requestedImageKeys.set(instanceId, key);
    }
    const rect = await this._ensureAtlas().pack(key, load);
    this._reportAtlasBytes();
    // A URL that fails keeps the current image; an icon hides.
    if (!rect && !load) return;
    let applied = false;
    for (const instanceId of instances) {
      // A newer override or a clear superseded this load while in flight.
      if (this._requestedImageKeys.get(instanceId) !== key) continue;
      this._imageOverrides.add(instanceId);
      this._setInstanceImage(instanceId, rect);
      applied = true;
    }
    if (applied) {
      this._syncAtlasUniforms();
      this._markImagesChanged();
    }
  }

  dispose(): void {
    this.ctx.declutter?.unregister(this);
    this.geometry?.dispose();

    // The material's uTexture points at the atlas texture; the atlas owns it.
    this._atlas?.dispose();
    this._atlas = undefined;

    // Clear this mesh's atlas term from the memory ledger. When disposal was
    // caused by the owning tile's eviction the entity is already gone and the
    // report is a no-op; when only this feature was removed the tile survives
    // and the term must not linger.
    if (this._reportedAtlasBytes !== 0) {
      this._reportedAtlasBytes = 0;
      this._atlasBytesReporter?.(0);
    }

    (this.material as ShaderMaterial).dispose();

    // Clear internal collections to release references
    this._batchIndexToInstances = null;
    this._instanceBatchIndex = null;
    this._anchors = null;
    this._declutterTargets = null;
    this._declutterPriorityOverrides = null;
    this._scaleBands = null;
    this._bearings = null;
    this._linePlacement = null;
    this._outOfBand = null;
    this._bandInput = new Float64Array(0);
    this._imageOverrides.clear();
    this._requestedImageKeys.clear();
    this._featureIcons.clear();
  }
}

/** The halo of SDF icons: color as 0xRRGGBB, width and blur in screen
 *  pixels. */
type SpriteOutline = {
  color: number;
  opacity: number;
  width: number;
  blur: number;
};

const OUTLINE_KEYS = ["color", "opacity", "width", "blur"] as const;

/** A point material has no halo. */
function spriteOutline(material: SpriteMaterial): SpriteOutline | undefined {
  if (!("outlineWidth" in material)) return undefined;
  return {
    color: material.outlineColor ?? 0x000000,
    opacity: material.outlineOpacity ?? 1,
    width: material.outlineWidth ?? 0,
    blur: material.outlineBlur ?? 0,
  };
}

function outlineUniforms(outline: SpriteOutline | undefined) {
  if (!outline) return {};
  return {
    outlineColor: outline.color,
    outlineOpacity: outline.opacity,
    outlineWidth: outline.width,
    outlineBlur: outline.blur,
  };
}

/** The `outline` batch value: linear RGB, opacity, width, blur. */
type OutlineTexel = [number, number, number, number, number, number];

function outlineTexel(outline: SpriteOutline): OutlineTexel {
  _tmpOutlineColor.setHex(outline.color);
  return [
    _tmpOutlineColor.r,
    _tmpOutlineColor.g,
    _tmpOutlineColor.b,
    outline.opacity,
    outline.width,
    outline.blur,
  ];
}

/** Starts an icon's atlas key. The generation that follows keeps a replaced
 *  sprite's icons apart. */
const ICON_KEY_PREFIX = "sprite icon ";

/** An image to pack: a URL, or an icon with its own loader and a key that
 *  stands in for a URL. */
type AtlasImageSource = {
  key: string;
  load?: () => Promise<AtlasImage | undefined>;
};

/**
 * Take the anchor positions, batch IDs and along-line data of a point-like
 * mesh event out of the buffer store.
 */
export function extractPointPositions(
  buf: EventContext["buf"],
  m: NavaraPointMesh | NavaraBillboardMesh,
): PositionsInfo | null {
  const g = m.geometry;

  const batchIdsData = g.batch_ids;
  const batchIDs = buf.removeF32(batchIdsData.data);
  const batchIDSize = batchIdsData.size;

  // Only present for along-line placement, where the engine resampled the
  // line and knows each anchor's tangent and scale band.
  const bearings = g.bearings ? buf.removeF32(g.bearings.data) : null;
  const scaleBands = g.scale_bands ? buf.removeF32(g.scale_bands.data) : null;

  const positionData = g.position;
  const position = positionData ? buf.removeF32(positionData.data) : undefined;

  if (position && positionData) {
    const positionSize = positionData.size;
    const nPositions = position.length / positionSize;

    return {
      position,
      batchIDs,
      batchIDSize,
      positionSize,
      nPositions,
      RTE: false,
      bearings,
      scaleBands,
    };
  }

  const positionHighData = g.position_3d_high;
  const positionLowData = g.position_3d_low;
  const positionHigh = positionHighData
    ? buf.removeF32(positionHighData.data)
    : undefined;
  const positionLow = positionLowData
    ? buf.removeF32(positionLowData.data)
    : undefined;

  if (positionHigh && positionLow && positionHighData && positionLowData) {
    const positionLowSize = positionLowData.size;
    const positionHighSize = positionHighData.size;
    invariant(
      positionLowSize === positionHighSize,
      "Position high and low size mismatch",
    );

    const nPositions = positionHigh.length / positionHighSize;

    return {
      position: { high: positionHigh, low: positionLow },
      batchIDs,
      batchIDSize,
      positionSize: positionHighSize,
      nPositions,
      RTE: true,
      bearings,
      scaleBands,
    };
  }

  return null;
}
