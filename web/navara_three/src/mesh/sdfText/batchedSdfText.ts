import type {
  TextMesh as NavaraTextMesh,
  TextMaterial as NavaraTextMaterial,
  Transform,
} from "@navaramap/engine";
import { lineLabelFit, lineLabelPlace } from "@navaramap/engine-api";
import type { FontManager } from "@navaramap/font";
import { degreeToRadian } from "@navaramap/three-api";
import {
  Color,
  type PerspectiveCamera,
  MathUtils,
  Object3D,
  ShaderMaterial,
  Vector2,
} from "three";
import invariant from "tiny-invariant";

import {
  batchTransitionDefault,
  getBatchTransitionTimeUniform,
  hasBatchScalarSlot,
  holdBatchTransition,
  readBatchScalar,
  registerBatchedMaterial,
  releaseBatchTransition,
  TEXT_BATCH_SUPPORT,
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
import { isAnchor, resolveTranslate } from "../../material/anchor";
import type { MaterialEnhancer } from "../../material/enhancer/MaterialEnhancer";
import {
  createSdfTextMaterialEnhancer,
  type SdfTextBaseMutates,
  type SdfTextBaseProps,
  type SdfTextBaseState,
} from "../../material/enhancer/sdfText";
import {
  resolveOrientation,
  type ResolvedOrientation,
} from "../../material/orientation";
import type { Anchor, Overlap, TextAlign, VariableAnchor } from "../../type";
import { buildBatchIndexMap } from "../batchIndexMap";
import {
  createBatchTransitionTarget,
  type BatchTransitionTarget,
} from "../batchTransitionTarget";
import { GEOMETRY_TYPES } from "../constants";
import { InstancedMesh, type InstancedMeshOptions } from "../instanced";
import type { PickableMesh } from "../pickableMesh";

import { backgroundSliceCount, GlyphBuffers } from "./glyphBuffers";
import { GlyphSlotAllocator, type GlyphRun } from "./glyphSlots";
import { LabelDataTexture, LabelRow } from "./labelData";
import {
  createAnchorVisibilityState,
  isAnchorPotentiallyVisible,
  syncAnchorVisibilityState,
} from "./labelVisibility";
import {
  anchorShiftEm,
  buildLabelLayout,
  resolveTextAlign,
  type LayoutOptions,
} from "./layout";
import {
  LINE_LABEL_RESULT_STRIDE,
  type LabelOrientation,
  type LinePath,
  PATH_META_STRIDE,
  findRepeatedLabels,
  lineGlyphMode,
  packLineLabelFits,
  packLineLabels,
  takeLinePath,
} from "./linePlacement";
import { PendingSettlement } from "./pendingSettlement";

/** Reusable scratch to avoid per-frame / per-write allocations. */
const _tmpSize = new Vector2();
const _tmpColor = new Color();
const _tmpColorArray: [number, number, number] = [0, 0, 0];
const _visibility = createAnchorVisibilityState();

type PositionsInfoBase = {
  batchIDs: Float32Array<ArrayBufferLike> | null;
  positionSize: number;
  batchIDSize: number;
  nPositions: number;
  /** Per-anchor east/north metre offsets sampling the line the anchor sits on,
   *  at `pathStride` floats per anchor. Only present under line placement. */
  pathSamples: Float32Array<ArrayBufferLike> | null;
  /** Floats per anchor in {@link pathSamples} — twice the sample count. */
  pathStride: number;
  /** Per-anchor `(metres between path samples, metres of real line either side
   *  of the anchor)`. */
  pathMeta: Float32Array<ArrayBufferLike> | null;
  /** Per-anchor tangent bearing in degrees clockwise from north. */
  bearings: Float32Array<ArrayBufferLike> | null;
  /** Per-anchor `(min, max]` ground metres per screen pixel it is shown over,
   *  `SCALE_BAND_STRIDE` floats each. Present exactly when `bearings` is. */
  scaleBands: Float32Array<ArrayBufferLike> | null;
};

type PositionsInfo = PositionsInfoBase &
  (
    | {
        RTE: true;
        position: {
          high: Float32Array<ArrayBufferLike>;
          low: Float32Array<ArrayBufferLike>;
        };
      }
    | {
        RTE: false;
        position: Float32Array<ArrayBufferLike>;
      }
  );

/** One placement a label may take, its offset in ems, x right and y down. */
type Placement = { anchor: Anchor; offsetEm: readonly [number, number] };

/** A feature's packed orientation, as `unpackOrientation` returns it. */
type Orientation = ReturnType<typeof unpackOrientation>;

/** A label's outline: hex color, opacity, and width and blur in 1/64 em. */
export type TextOutline = {
  color: number;
  opacity: number;
  width: number;
  blur: number;
};

const OUTLINE_KEYS = ["color", "opacity", "width", "blur"] as const;

/**
 * One label in the batch.
 *
 * This replaces what used to be a whole `Mesh` + `ShaderMaterial` +
 * `InstancedBufferGeometry` per label. Fields that the shader reads are
 * mirrored into the label data texture on write; they are kept here too
 * because the declutter pass and the glyph-retain bookkeeping need them on the
 * CPU every frame.
 */
type LabelRecord = {
  /** Row block in the label data texture, and this label's declutter handle. */
  slot: number;
  /** Anchor (position) slot this label sits on, NOT the feature index: a
   * feature spans several anchors for MultiPoint geometry and for labels
   * derived from line/polygon geometry via `geometryTypes`. */
  instanceIndex: number;
  batchId: number;
  /** Feature index — the column in the shared batch data texture holding
   *  this label's style (color/opacity/size/height). */
  batchIndex: number;
  /** The text currently laid out into the glyph run. */
  text: string;
  /**
   * The most recent text asked for. Differs from {@link text} only while an
   * async font preparation is in flight or parked (see
   * {@link prepareDeferred}); the prepare callback compares against it so a
   * slow prepare can't clobber a newer text that landed meanwhile.
   */
  requestedText: string;
  /**
   * True while {@link requestedText} awaits font preparation parked on anchor
   * visibility: unprepared text is not shaped — and its font faces not
   * fetched — until a placement pass finds the anchor potentially visible
   * (inside the frustum and not behind the globe's horizon). See
   * `prepareDeferredLabels`.
   */
  prepareDeferred: boolean;
  /** Glyph-instance slots this label owns, or null when it has no text. */
  run: GlyphRun | null;
  /** Unique atlas glyphs the current text renders. */
  glyphKeys: bigint[];
  /** The set currently retained in the atlas, or null when holding none. */
  retainedKeys: bigint[] | null;
  /**
   * Visibility asked for by the material's `show` or the evaluator, held
   * separately from {@link show} because it routinely arrives *before* the
   * label has any text (the evaluator emits `show` ahead of `text`). Folding
   * the two together would drop it.
   */
  requestedShow: boolean;
  /** Effective visibility: `requestedShow && text !== ""`. Mirrors the STATE
   *  row's `show` channel. */
  show: boolean;
  fontSize: number;
  /** Extra space between characters in ems. Per label (MapLibre's
   *  `text-letter-spacing` is data-driven) and baked into the glyph quads, so
   *  a change re-lays out the label. */
  letterSpacing: number;
  addHeight: number;
  colorHex: number;
  opacity: number;
  /** Per label: MapLibre's `text-halo-*` are data-driven. */
  outline: TextOutline;
  /** Part of the block placed at the anchor point, and the shift after it
   *  (x right, y down, ems). Per label: MapLibre's `text-anchor` and
   *  `text-offset` are data-driven. */
  placeAnchor: Anchor;
  offsetEm: [number, number];
  /** Placements the declutter pass picks from, overriding
   *  {@link placeAnchor} and {@link offsetEm} when not empty, except along a
   *  line; `variant` is the one in use. */
  variableAnchors: readonly Placement[];
  variant: number;
  /** Shift of each of {@link variableAnchors}, `[x0, y0, x1, y1, …]` ems. */
  variantShiftsEm: number[];
  /** `textAlign` name; `"auto"` follows the anchor in use. Baked into the
   *  glyph quads, so a change of the resolved factor re-lays out the label. */
  textAlign: string | undefined;
  /** Where the shader moves the block from its layout origin, in ems; mirrors
   *  the `w` of both position rows. */
  shiftEm: [number, number];
  /** Block metrics in ems; `widthEm === 0` means "no collision box". */
  widthEm: number;
  /** See `LabelLayout.topEm`. */
  topEm: number;
  bottomEm: number;
  minYEm: number;
  maxYEm: number;
  /** See `LabelLayout.minXEm`. */
  minXEm: number;
  maxXEm: number;
  /** See `LabelLayout.maxWordHalfEm`. */
  maxWordHalfEm: number;
  /** See `LabelLayout.maxGlyphHalfEm`. */
  maxGlyphHalfEm: number;
  /** Current animated hide factor and the placement target it fades toward. */
  declutterHide: number;
  declutterTarget: number;
  /** Per-feature placement priority; overrides the layer value when defined. */
  priorityOverride: number | undefined;
  /** World-space anchor in ECEF meters (f64), for the declutter pass. */
  anchor: Float64Array;
};

/** Whether a label draws glyphs: shown, and its text has some (not blank). */
const isDrawn = (record: LabelRecord): boolean =>
  record.show && record.run !== null;

/**
 * Every text label in a tile-layer, drawn in a single call.
 *
 * Instances are glyphs, not labels: each label owns a contiguous run of glyph
 * slots ({@link GlyphSlotAllocator}) and one row block in a float texture
 * ({@link LabelDataTexture}) that the vertex shader reads through the
 * `labelIndex` attribute. A label changing its text rewrites only its own run
 * — and not even that when the new glyph count stays inside the run's
 * power-of-two size class.
 *
 * Still extends {@link InstancedMesh} because `FeatureEvaluator` dispatches
 * per-feature styling on `instanceof InstancedMesh`; the inherited child-mesh
 * machinery (`allMeshes`, `markVisibility`) is deliberately unused.
 */
export class BatchedSdfTextMesh
  extends InstancedMesh<Object3D>
  implements PickableMesh, DeclutterParticipant
{
  /**
   * Geometry type of this mesh.
   */
  readonly geometryType = GEOMETRY_TYPES.Text;

  readonly ctx: EventContext;
  /** The font identifier from material — may be a family name or a URL. */
  private _fontIdentifier: string;
  /** Per-batch text quality. All labels in the batch share it because they
   *  sample the same atlas texture; flipping quality requires a new batch. */
  private _highQuality: boolean;
  /** The material's `spacing` the engine built this batch's scale bands for,
   *  so as fixed as the bands. */
  private readonly _spacingPx: number;
  private _fontManager: FontManager;
  private _needRender?: () => void;
  /** Unsubscribe from the font manager's atlas-eviction notifications. */
  private _unsubscribeEvict?: () => void;
  /**
   * Face URLs loaded by this mesh for font-family fonts.
   * Each URL in this set has had loadFont() called exactly once by this mesh
   * and must be balanced with unloadFont() on dispose or font change.
   */
  private _loadedFaceUrls: Set<string>;
  private _positions: PositionsInfo | null = null;
  private _material: NavaraTextMaterial;
  private _transform: Transform;

  /** Labels in slot order — `_labels[slot]` is also the declutter handle map. */
  private _labels: LabelRecord[] = [];
  /** Sparse anchor slot → label; labels are created on first per-feature touch. */
  private _labelByInstance: (LabelRecord | undefined)[] = [];
  /**
   * Anchors whose evaluator said `show:false` before any label existed. The
   * evaluator applies `show` before `text`, so without parking the intent
   * here a later text setter would create the label visible.
   */
  private _hiddenBeforeLabel = new Set<number>();
  /**
   * Feature (batch) index → this feature's anchor slots. A feature owns
   * multiple anchors for MultiPoint geometry and for labels derived from
   * line/polygon geometry via `geometryTypes`, so per-feature styling must fan
   * out to all of them. `null` means anchors and features are 1:1.
   */
  private _batchIndexToInstances: Map<number, number[]> | null = null;
  /** Per-anchor feature index; `null` means anchors and features are 1:1. */
  private _instanceBatchIndex: Float32Array | null = null;
  /** Feature count — the batch data texture's column count. */
  private _batchLength = 0;

  /** In-flight per-feature text preparations; see {@link whenLabelsSettled}. */
  private _pendingTextPrepares = new PendingSettlement();

  private _glyphs: GlyphBuffers;
  private _slots = new GlyphSlotAllocator();
  private _labelData: LabelDataTexture;
  /** Per-label resampled line, only allocated under along-line placement. Uses
   *  the same slotted-float-texture machinery as `_labelData`, with its own
   *  much wider stride: two samples per RGBA texel. */
  private _pathData: LabelDataTexture | null = null;
  /**
   * The resampled line each anchor sits on, held apart from {@link _positions}.
   *
   * A geometry update replaces the position info wholesale, and its buffers are
   * consumed out of the store on extraction — so re-extracting for a terrain
   * height change can hand back position data with no path attached. The path
   * itself never changes for a given tile, so it is kept here and only replaced
   * when an update actually brings a new one. Losing it would leave every label
   * unvalidated, and therefore culled, for the life of the batch.
   */
  private _path: LinePath | null = null;
  /** Per-label screen-space collision box from the last placement pass, four
   *  values per slot (minX, maxX, minY, maxY). A line label is turned to follow
   *  its road, so the unrotated block metrics would model a north-south street
   *  name as a wide horizontal box and let its neighbours sit on top of it. */
  private _lineBoxes: Float64Array | null = null;
  /** Per-label rejection from the same pass: the label's level is not the one
   *  on screen, it does not fit its road, or the road bends too far under it.
   *  Such labels draw nothing, so they must not claim declutter space either. */
  private _lineRejected: Uint8Array | null = null;
  /** {@link _lineRejected} as the previous pass left it, to tell which labels a
   *  pass turned on or off. */
  private _linePrevRejected: Uint8Array | null = null;
  /** Reused gather buffer for the labels a placement pass actually has to
   *  judge. */
  private _linePlaceable: LabelRecord[] = [];
  /** The subset of those that passed the fit phase and so need their path sent
   *  to the full placement. */
  private _linePlaceSurvivors: LabelRecord[] = [];
  /** Reused copy of the view matrix both kernel phases read. */
  private _lineViewMatrix = new Float64Array(16);

  /** Layout inputs baked into glyph quads; a change forces a re-layout. */
  private _maxWidth: number;
  private _lineHeight: number | undefined;
  /** The material's `offset`, `variableAnchors` and outline, read once: wasm
   *  getters clone. */
  private _materialOffset: [number, number];
  private _materialVariableAnchors: readonly Placement[];
  private _materialOutline: Readonly<TextOutline>;
  private _spreadGlyphs: boolean;

  /** Inside {@link deferLayout}: labels waiting for their re-layout. */
  private _layoutDeferred = false;
  private readonly _layoutQueue = new Set<LabelRecord>();

  /** Labels currently parked in `prepareDeferred`, so the per-pass promotion
   *  scan can bail without touching `_labels` when nothing is parked. */
  private _deferredCount = 0;

  /** Layer-level declutter settings, mirrored from the material. */
  private _declutter: boolean;
  /** Set once a feature gets more than one variable anchor of its own: it
   *  keeps the batch in the declutter pass whatever the material says (see
   *  `resolveDeclutterSettings`). */
  private _featureVariants = false;
  private _declutterRank: number;
  private _declutterPriority: number;
  private _overlap: Overlap;
  private _ignorePlacement: boolean;
  private _declutterPadding: readonly number[];
  private _standalone: boolean;
  /** Declutter pair group shared with the layer's billboards in this tile;
   *  `0` when unpaired. */
  private readonly _pairGroup: number;
  /** Skips the per-frame fade walk entirely once everything has settled. */
  private _declutterAnimating = false;

  /** Where the evaluator starts transitions; set by `_setupMaterial`. */
  private _transitions!: BatchTransitionTarget;
  /** Told when the transitions of this mesh start running and when they end. */
  _onTransitionChange?: (running: boolean) => void;
  /**
   * The delay of each transition of a feature asked while none of its labels
   * drew, by key. They are held until a label draws.
   */
  private _waitingTransitions = new Map<
    number,
    Map<BatchTransitionKey, number>
  >();
  /** Features with held transitions a label of which has started to draw. */
  private _drawnWaiting = new Set<number>();

  private _enhancer: MaterialEnhancer<
    ShaderMaterial,
    { base?: SdfTextBaseProps },
    SdfTextBaseState,
    SdfTextBaseMutates,
    readonly ["shader"]
  >;

  constructor(
    ctx: EventContext,
    m: NavaraTextMesh,
    fontIdentifier: string,
    options: InstancedMeshOptions & { pairGroup?: number },
    loadedFaceUrls?: Set<string>,
  ) {
    super(options);
    this.ctx = ctx;
    this._pairGroup = options.pairGroup ?? 0;
    this._fontIdentifier = fontIdentifier;
    invariant(ctx.fontManager);
    this._fontManager = ctx.fontManager;
    this._loadedFaceUrls = loadedFaceUrls ?? new Set();

    // One getter call each: wasm getters clone, so these snapshots are owned
    // by this batch and safe to use after the event object is freed.
    const material = m.material;
    this._material = material;
    this._transform = m.transform;
    this._highQuality = material.highQuality ?? false;
    this._spacingPx = material.spacing ?? 250;

    this._maxWidth = material.maxWidth ?? 0;
    this._lineHeight = material.lineHeight;
    this._materialOffset = vec2Tuple(material.offset);
    this._materialVariableAnchors = toPlacements(material.variableAnchors);
    this._materialOutline = materialOutline(material);
    this._spreadGlyphs = material.spreadGlyphs ?? false;
    const declutter = resolveDeclutterSettings(material);
    this._declutter = declutter.participates;
    this._declutterRank = declutter.rank;
    this._declutterPriority = declutter.priority;
    this._overlap = declutter.overlap;
    this._ignorePlacement = declutter.ignorePlacement;
    this._declutterPadding = declutter.padding;
    this._standalone = declutter.standalone;

    this._positions = this.extractPositions(m);
    this._path = takeLinePath(this._positions);
    this._rebuildBatchIndexMap(m);
    this._batchLength = m.batch_length;
    this._glyphs = new GlyphBuffers();
    this._labelData = new LabelDataTexture();
    // The stride comes from the data the engine actually sent, so the GLSL
    // define and the texture layout are both derived from the Rust constant
    // rather than restating it.
    const pathTexels = this._path ? this._path.stride / 4 : 0;
    this._pathData =
      pathTexels > 0 ? new LabelDataTexture(16, pathTexels) : null;

    this.geometry = this._glyphs.geometry;
    const mat = new ShaderMaterial({
      transparent: true,
      // depthWrite must stay enabled: the fragment shader's per-pixel outline
      // depth offset (sdfText.frag.glsl) relies on fills writing a nearer depth
      // so a neighbouring glyph's fill occludes this glyph's outline at overlaps
      // — without depth writes that outline-seam fix becomes a no-op.
      depthWrite: true,
    });
    this._enhancer = createSdfTextMaterialEnhancer(mat);
    this._setupMaterial(mat, material);
    this.material = mat;
    this.renderOrder = options.renderOrder ?? this.renderOrder;
    // Geometry positions are unit quads; the real transform happens in the
    // shader, so a three.js bounding sphere would be meaningless here.
    this.frustumCulled = false;

    this._syncLabelDataUniform();
    this._syncPathDataUniform();
    this._initLabels();

    // When the shared atlas evicts glyphs, a still-in-flight glyph this batch
    // already baked into a visible label may have had its rect reused. Rebuild
    // any such stale label so its UVs and retains refresh.
    this._unsubscribeEvict = this._fontManager.onAtlasEvicted(
      this._fontIdentifier,
      this._highQuality,
      () => this._revalidateStaleLabels(),
    );
    ctx.declutter?.register(this);
  }

  get fontIdentifier(): string {
    return this._fontIdentifier;
  }

  get highQuality(): boolean {
    return this._highQuality;
  }

  // --- Material ---

  /** Mount the enhancer and install the batch's single per-frame hook. */
  private _setupMaterial(
    mat: ShaderMaterial,
    material: NavaraTextMaterial,
  ): void {
    this._enhancer.mount({
      base: {
        useRTE: this._positions?.RTE ?? false,
        useMsdf: this._highQuality,
        // Driven by the geometry rather than by `material.placement`: the
        // engine only ships a path when it actually resampled a line, so the
        // shader branch and the data it reads can never disagree.
        linePlacement: this._pathData !== null,
        pathSamples: (this._path?.stride ?? 0) / 2,
        lineOffset: material.lineOffset ?? 0,
        spreadGlyphs: this._spreadGlyphs,
        ...textOrientation(material),
        rotation: material.rotation ?? 0,
        ...resolveTranslate(material),
        sizeInMeters: material.sizeInMeters ?? true,
        offsetDepth: material.offsetDepth ?? true,
        showBackground: material.backgroundColor !== undefined,
        backgroundColor: material.backgroundColor,
        backgroundOutlineColor: material.borderColor ?? 0x000000,
        backgroundOutlineWidth: material.borderWidth ?? 0.1,
        depthTest: material.depthTest ?? true,
        backfaceCulling: material.backfaceCulling ?? false,
        transparent: material.transparent ?? true,
        effectIdsMask: this._computeEffectIdsMask(material),
        emissiveColor: material.emissiveColor ?? 0,
        emissiveIntensity: material.emissiveIntensity ?? 0,
        rtcCenter: [this._transform.tx, this._transform.ty, this._transform.tz],
      },
    });

    // Populate uniforms early (before onBeforeCompile fires).
    const mutates = this._enhancer.mutates();
    mutates.updateUniforms(mat.uniforms, this._enhancer.states());
    mat.uniforms.nvrHorizonMinHeight = this.ctx.uniforms.horizonMinHeight;

    mat.onBeforeCompile = this._enhancer.transformShader;
    mat.customProgramCacheKey = this._enhancer.programCacheKey;

    // Register for per-feature styling: every label's style (color/opacity/
    // size/height) is written through to the shared batch data texture, keyed
    // by the feature index in the label's STATE row.
    const batchUniform = registerBatchedMaterial(
      mat,
      { ...this._getBatchTextureSupport(), batchLength: this._batchLength },
      this.ctx.viewContext.getRenderer(),
    );
    this._enhancer.mutates().setBatchDataTexture(batchUniform);
    const batchTransitionTime = getBatchTransitionTimeUniform(mat);
    invariant(batchTransitionTime);
    this._enhancer.mutates().setBatchTransitionTime(batchTransitionTime);
    const target = createBatchTransitionTarget(
      mat,
      (key, out) => this._layerTransitionValue(key, out),
      (running) => this._onTransitionChange?.(running),
    );
    this._transitions = {
      ...target,
      _updateBatchTransition: (batchId, key, to, start, timing, now) => {
        // Labels keep their color and opacity, which later writes of the
        // label (a new label, a material change) write through.
        if (
          (key === "color" || key === "opacity") &&
          !this._setLabelStyle(batchId, key, to)
        ) {
          return false;
        }
        if (
          !target._updateBatchTransition(batchId, key, to, start, timing, now)
        ) {
          return false;
        }
        if (!this._isFeatureDrawn(batchId)) {
          let waiting = this._waitingTransitions.get(batchId);
          if (!waiting) {
            waiting = new Map();
            this._waitingTransitions.set(batchId, waiting);
          }
          waiting.set(
            key,
            Number.isFinite(timing.start) ? timing.start - now : 0,
          );
          holdBatchTransition(mat, batchId, key);
        }
        return true;
      },
      _isShown: (batchIndex) => this._isFeatureShown(batchIndex),
    };

    // One closure for the whole batch, where there used to be one per label.
    const state = this._enhancer.states();
    mat.onBeforeRender = (renderer, _scene, camera) => {
      const pCam = camera as PerspectiveCamera;
      mutates.updatePerFrame(
        degreeToRadian(pCam.fov),
        renderer.getDrawingBufferSize(_tmpSize).y / renderer.getPixelRatio(),
        pCam.far,
        camera.position.x,
        camera.position.y,
        camera.position.z,
        camera.matrixWorldInverse,
        state,
      );
      // Keep atlas-size uniforms in sync with the (possibly resized) shared
      // DataTexture so glyph pixel rects always normalize to the right UV.
      mutates.updateAtlasSizes();
      if (this._drawnWaiting.size > 0) {
        this._releaseDrawnTransitions(performance.now());
      }
    };
  }

  private _computeEffectIdsMask(material: NavaraTextMaterial): number {
    return (
      this.ctx.viewContext.selectiveEffectRegistry?.computeMask(
        material.effectIds ?? [],
      ) ?? 0
    );
  }

  /** Re-point the shader at the label texture (it is swapped on grow). */
  private _syncLabelDataUniform(): void {
    const { texture, size } = this._labelData;
    this._enhancer.mutates().setLabelDataTexture(texture, size.x, size.y);
  }

  /**
   * Re-decide which way each line label reads and whether it still fits.
   *
   * Both answers move with the camera — a pixel-sized label grows in world
   * metres as the camera pulls back — so they are resolved here, at the
   * placement pass's cadence, rather than baked when the tile was parsed. The
   * numeric work is the Rust `lineLabelPlace`, which mirrors the vertex
   * shader's own sizing; see `crates/navara_wasm_api/src/line_label.rs`.
   *
   * Only labels that could become declutter candidates are judged, under the
   * same two conditions {@link collectDeclutterCandidates} applies — an
   * invisible batch, and a label with no shaped text, are both dropped there a
   * moment later. Whatever marks those conditions dirty already has to mark
   * the declutter pass dirty for collection to be correct, so this filter
   * inherits that guarantee — keep the two predicates identical.
   *
   * What survives that filter then goes through the kernel in two phases. The
   * fit test needs no path samples, so it runs first over a compact array;
   * only survivors have their path points gathered and sent. See the "Two
   * phases" section of `line_label.rs`.
   *
   * The fit test also rejects every anchor whose level is not the one on
   * screen. Each position along a line carries one anchor per level, each with
   * a path sized for it, so zooming across a level boundary retires one label
   * and admits its stack-mate at the same spot — see {@link _handOffLineLabel}.
   */
  placeLineLabels(camera: PerspectiveCamera, heightPx: number): void {
    const line = this._path;
    if (!this.visible) return;
    if (!this._pathData || !line || this._labels.length === 0) return;

    const placeable = this._linePlaceable;
    placeable.length = 0;
    for (const record of this._labels) {
      if (!record.show || record.widthEm <= 0 || record.fontSize <= 0) continue;
      // A plain point sharing the batch has no path to be placed along.
      if (!this._isAlongLine(record)) continue;
      placeable.push(record);
    }
    if (placeable.length === 0) return;

    // Sized by the label count, not the placed count: both arrays are addressed
    // by slot, and the labels skipped above still occupy slots between the ones
    // that were placed.
    const slotCount = this._labels.length;
    if ((this._lineBoxes?.length ?? 0) < slotCount * 4) {
      this._lineBoxes = new Float64Array(slotCount * 4);
      // Kept across the grow: the next pass compares against it.
      const grown = new Uint8Array(slotCount);
      if (this._lineRejected) grown.set(this._lineRejected);
      this._lineRejected = grown;
      this._linePrevRejected = new Uint8Array(slotCount);
    }
    const boxes = this._lineBoxes;
    const rejected = this._lineRejected;
    const prevRejected = this._linePrevRejected;
    invariant(boxes && rejected && prevRejected, "line placement buffers");
    prevRejected.set(rejected);

    const sizeInMeters = this._material.sizeInMeters ?? true;
    const spacingPx = this._spacingPx;
    const fovRad = MathUtils.degToRad(camera.fov);
    camera.updateMatrixWorld();
    const view = this._lineViewMatrix;
    view.set(camera.matrixWorldInverse.elements);

    const state = this._enhancer.states();

    const materialOrientation = this._orientationDefaults();
    const readOrientation = (slot: number): LabelOrientation => {
      const o = this._resolveOrientation(
        this._labels[slot]?.batchIndex,
        materialOrientation,
      );
      return {
        flatFacing: o.flatFacing,
        mode: lineGlyphMode(o),
        rotation: this._resolveRotation(
          this._labels[slot]?.batchIndex,
          materialOrientation.rotation,
        ),
      };
    };

    // Phase one: which labels are short enough to sit on their line at all.
    const fits = lineLabelFit(
      packLineLabelFits(placeable, line, {
        sizeInMeters,
        readOrientation,
      }),
      view,
      heightPx,
      fovRad,
      spacingPx,
    );

    const survivors = this._linePlaceSurvivors;
    survivors.length = 0;
    for (let i = 0; i < placeable.length; i++) {
      const slot = placeable[i].slot;
      if (fits[i] !== 0) {
        survivors.push(placeable[i]);
        continue;
      }
      // Rejected here, so it never reaches phase two. Its box is left alone:
      // `collectDeclutterCandidates` skips rejected labels, and the shader
      // culls them, so nothing reads it.
      this._labelData.setComponent(slot, LabelRow.PATH, 3, 1);
      rejected[slot] = 1;
    }
    if (survivors.length > 0)
      this._placeLineSurvivors(survivors, view, {
        heightPx,
        fovRad,
        spacingPx,
        sizeInMeters,
        lineOffset: state.lineOffset,
        readOrientation,
      });

    for (const record of placeable) {
      if (!rejected[record.slot]) continue;
      if (!prevRejected[record.slot]) this._handOffLineLabel(record);
      this._hideRejectedLineLabel(record);
    }
  }

  /** Phase two of {@link placeLineLabels}: reading direction, curvature and
   *  the collision box — all of which need the path — then the repeat test. */
  private _placeLineSurvivors(
    survivors: LabelRecord[],
    view: Float64Array,
    pass: {
      heightPx: number;
      fovRad: number;
      spacingPx: number;
      sizeInMeters: boolean;
      lineOffset: number;
      readOrientation: (slot: number) => LabelOrientation;
    },
  ): void {
    const line = this._path;
    const boxes = this._lineBoxes;
    const rejected = this._lineRejected;
    invariant(line && boxes && rejected, "line placement buffers");
    const { heightPx, fovRad, spacingPx, sizeInMeters } = pass;

    const packed = packLineLabels(survivors, line, {
      sizeInMeters,
      maxAngleDeg: this._material.maxAngle ?? 45,
      keepUpright: this._material.keepUpright ?? true,
      lineOffset: pass.lineOffset,
      readFlip: (slot) =>
        this._labelData.getComponent(slot, LabelRow.PATH, 2) !== 0,
      readOrientation: pass.readOrientation,
    });

    const result = lineLabelPlace(
      packed.labels,
      packed.paths,
      line.stride / 2,
      view,
      heightPx,
      fovRad,
      spacingPx,
    );

    const accepted: LabelRecord[] = [];
    const metersPerPx: number[] = [];
    for (let i = 0; i < survivors.length; i++) {
      const slot = survivors[i].slot;
      const r = i * LINE_LABEL_RESULT_STRIDE;
      this._labelData.setComponent(slot, LabelRow.PATH, 2, result[r]);
      this._labelData.setComponent(slot, LabelRow.PATH, 3, result[r + 1]);
      rejected[slot] = result[r + 1] > 0.5 ? 1 : 0;
      boxes[slot * 4] = result[r + 2];
      boxes[slot * 4 + 1] = result[r + 3];
      boxes[slot * 4 + 2] = result[r + 4];
      boxes[slot * 4 + 3] = result[r + 5];
      if (!rejected[slot]) {
        accepted.push(survivors[i]);
        metersPerPx.push(result[r + 6]);
      }
    }

    // Last, as in MapLibre: a label dropped for its angle must not have hidden
    // a same-name neighbour first.
    for (const i of findRepeatedLabels(accepted, metersPerPx, spacingPx)) {
      const slot = accepted[i].slot;
      this._labelData.setComponent(slot, LabelRow.PATH, 3, 1);
      rejected[slot] = 1;
    }
  }

  /**
   * Whether this label sits on a line, as opposed to a plain point sharing the
   * batch (`geometryTypes: ["point", "line"]`). The engine keeps the path
   * buffers one entry per point and marks plain points with a zero sample
   * step, which the shader tests the same way.
   */
  private _isAlongLine(record: LabelRecord): boolean {
    const meta = this._path?.meta;
    return !!meta && meta[record.instanceIndex * PATH_META_STRIDE] > 0;
  }

  /**
   * Pass a label's declutter state to the stack-mate that takes over its
   * position, when a placement pass has just rejected it.
   *
   * Crossing a level boundary retires the anchor sized for the old level and
   * admits the one sized for the new, at the same spot with the same text.
   * Left alone the newcomer would enter declutter as a fresh candidate and fade
   * in while the label it replaces snaps out — a blink along every line on
   * screen at once. The stack's anchors are adjacent instances sharing one
   * anchor point.
   */
  private _handOffLineLabel(from: LabelRecord): void {
    if (!this._declutter) return;
    const rejected = this._lineRejected;
    const prevRejected = this._linePrevRejected;
    invariant(rejected && prevRejected, "line placement buffers");
    const [x, y, z] = from.anchor;
    for (const direction of [-1, 1]) {
      for (let i = from.instanceIndex + direction; ; i += direction) {
        const to = this._labelByInstance[i];
        if (
          !to ||
          to.anchor[0] !== x ||
          to.anchor[1] !== y ||
          to.anchor[2] !== z
        )
          break;
        if (rejected[to.slot] || !prevRejected[to.slot]) continue;
        to.declutterHide = from.declutterHide;
        to.declutterTarget = from.declutterTarget;
        this._writeDeclutterHide(to);
        if (to.declutterHide !== to.declutterTarget) {
          this._declutterAnimating = true;
        }
        return;
      }
    }
  }

  /**
   * Drop a rejected line label to hidden in the declutter pass's eyes.
   *
   * The shader culls it and `collectDeclutterCandidates` skips it, so the
   * declutter pass never gets to tell it that it lost. Left alone its target
   * would still say "shown", and when it fits again it would come back as an
   * incumbent — winning equal-priority ties and the sticky collision shrink
   * over labels that really were on screen. Snapped rather than faded: it
   * draws nothing either way, so it comes back as a fresh candidate and fades
   * in like one.
   */
  private _hideRejectedLineLabel(record: LabelRecord): void {
    if (!this._declutter) return;
    record.declutterTarget = 1;
    if (record.declutterHide === 1) return;
    record.declutterHide = 1;
    this._writeDeclutterHide(record);
  }

  /**
   * A feature's facing, camera following and glyph spreading, as the shader
   * resolves them: the feature's own once any feature has one (the batch
   * texture then governs every feature), the material's until then.
   */
  /** A feature's rotation in radians: its own once it has a slot, otherwise
   *  the material's. */
  private _resolveRotation(
    batchIndex: number | undefined,
    material: number,
  ): number {
    if (batchIndex === undefined) return material;
    return (
      readBatchScalar(
        this.material as ShaderMaterial,
        batchIndex,
        "rotation",
      ) ?? material
    );
  }

  private _resolveOrientation(
    batchIndex: number | undefined,
    material: Orientation = this._orientationDefaults(),
  ): Orientation {
    const packed =
      batchIndex === undefined
        ? undefined
        : readBatchScalar(
            this.material as ShaderMaterial,
            batchIndex,
            "orientation",
          );
    return packed === undefined ? material : unpackOrientation(packed);
  }

  /** Same, for the path texture. */
  private _syncPathDataUniform(): void {
    if (!this._pathData) return;
    const { texture, size } = this._pathData;
    this._enhancer.mutates().setPathDataTexture(texture, size.x, size.y);
  }

  /**
   * Copy this anchor's resampled line into the path texture and record where it
   * landed, so the vertex shader can find it from the label's PATH row.
   *
   * Texels per label are fixed, so the label's own slot index addresses its
   * path run too — no second allocator.
   */
  private _writePath(record: LabelRecord): void {
    const line = this._path;
    const path = this._pathData;
    if (!line || !path) return;

    const texelsPerLabel = line.stride / 4;
    if (path.ensureCapacity(record.slot + 1)) this._syncPathDataUniform();

    const src = record.instanceIndex * line.stride;
    for (let texel = 0; texel < texelsPerLabel; texel++) {
      const i = src + texel * 4;
      path.setRow(
        record.slot,
        texel,
        line.samples[i],
        line.samples[i + 1],
        line.samples[i + 2],
        line.samples[i + 3],
      );
    }

    const alongLine = this._isAlongLine(record);
    this._labelData.setRow(
      record.slot,
      LabelRow.PATH,
      record.slot * texelsPerLabel,
      // Zero for a plain point, which is what tells the shader to lay it out
      // as an ordinary label.
      line.meta[record.instanceIndex * PATH_META_STRIDE],
      0, // flip — decided per pass by `placeLineLabels`
      // Rejected until that pass has judged it. A label drawn before its first
      // placement runs has no flip yet, so it would appear for a frame or two
      // reading backwards — and while tiles stream in there is always a fresh
      // batch in that state. A plain point is never judged, so never waits.
      alongLine ? 1 : 0,
    );
  }

  // --- Label lifecycle ---

  /**
   * A material-level text renders without the evaluator ever setting text, so
   * that case needs a label per anchor up front. With per-feature texts (MVT)
   * most features never receive one, so labels are otherwise created lazily on
   * the first per-feature setter — a label slot is just an index plus a few
   * float writes, unlike the mesh-per-label this replaced.
   */
  private _initLabels(): void {
    const info = this._positions;
    if (!info || !this._material.text) return;
    for (let i = 0; i < info.nPositions; i++) this._ensureLabel(i);
  }

  private _ensureLabel(instanceIndex: number): LabelRecord | undefined {
    const existing = this._labelByInstance[instanceIndex];
    if (existing) return existing;

    const info = this._positions;
    if (!info || instanceIndex < 0 || instanceIndex >= info.nPositions) {
      return undefined;
    }

    const material = this._material;
    const slot = this._labels.length;
    if (this._labelData.ensureCapacity(slot + 1)) {
      this._syncLabelDataUniform();
    }

    const record: LabelRecord = {
      slot,
      instanceIndex,
      batchId: info.batchIDs
        ? info.batchIDs[instanceIndex * info.batchIDSize]
        : 0,
      batchIndex: this._instanceBatchIndex
        ? this._instanceBatchIndex[instanceIndex]
        : instanceIndex,
      text: "",
      requestedText: "",
      prepareDeferred: false,
      run: null,
      glyphKeys: [],
      retainedKeys: null,
      requestedShow: this._hiddenBeforeLabel.delete(instanceIndex)
        ? false
        : (material.show ?? true),
      // No text yet, so nothing is shown regardless of `requestedShow`.
      show: false,
      fontSize: material.size ?? 16.0,
      letterSpacing: material.letterSpacing ?? 0,
      addHeight: material.height ?? 0.0,
      colorHex: material.color ?? 0xffffff,
      opacity: clamp01(material.opacity ?? 1.0),
      outline: { ...this._materialOutline },
      placeAnchor: materialAnchor(material),
      offsetEm: [...this._materialOffset],
      variableAnchors: this._materialVariableAnchors,
      variant: 0,
      variantShiftsEm: [],
      textAlign: material.textAlign,
      shiftEm: [0, 0],
      widthEm: 0,
      topEm: 0,
      bottomEm: 0,
      minYEm: 0,
      maxYEm: 1,
      minXEm: 0,
      maxXEm: 0,
      maxWordHalfEm: 0,
      maxGlyphHalfEm: 0,
      // Decluttered labels start hidden and fade in once the placement pass
      // grants them space — otherwise dense tiles flash their full clutter for
      // a frame before the first pass runs.
      declutterHide: this._declutter ? 1 : 0,
      declutterTarget: this._declutter ? 1 : 0,
      priorityOverride: undefined,
      anchor: new Float64Array(3),
    };

    this._labels.push(record);
    this._labelByInstance[instanceIndex] = record;

    this._writeAnchor(record);
    this._writePath(record);
    this._writeStyle(record);
    this._writeOutline(record);
    this._writeFontSize(record);
    this._writeAddHeight(record);
    this._writeBox(record);
    this._writeState(record);
    return record;
  }

  // --- Label data texture writes ---

  private _writeAnchor(record: LabelRecord): void {
    const info = this._positions;
    if (!info) return;
    const idx = record.instanceIndex * info.positionSize;
    const anchor = record.anchor;

    if (info.RTE) {
      const { high, low } = info.position;
      const hx = high[idx];
      const hy = high[idx + 1];
      const hz = high[idx + 2] ?? 0;
      const lx = low[idx];
      const ly = low[idx + 1];
      const lz = low[idx + 2] ?? 0;
      this._labelData.setRow(
        record.slot,
        LabelRow.POSITION_HIGH,
        hx,
        hy,
        hz,
        record.shiftEm[0],
      );
      this._labelData.setRow(
        record.slot,
        LabelRow.POSITION_LOW,
        lx,
        ly,
        lz,
        record.shiftEm[1],
      );
      anchor[0] = hx + lx;
      anchor[1] = hy + ly;
      anchor[2] = hz + lz;
    } else {
      const p = info.position;
      const px = p[idx];
      const py = p[idx + 1];
      const pz = p[idx + 2] ?? 0;
      const { tx, ty, tz } = this._transform;
      this._labelData.setRow(
        record.slot,
        LabelRow.POSITION_HIGH,
        px,
        py,
        pz,
        record.shiftEm[0],
      );
      this._labelData.setRow(
        record.slot,
        LabelRow.POSITION_LOW,
        0,
        0,
        0,
        record.shiftEm[1],
      );
      anchor[0] = px + tx;
      anchor[1] = py + ty;
      anchor[2] = pz + tz;
    }
  }

  // --- Batch data texture writes (per-feature style) ---

  _getBatchTextureSupport(): BatchTextureSupport {
    return TEXT_BATCH_SUPPORT;
  }

  /** Write one per-feature style into the shared batch data texture (bounds
   *  and value validation live in {@link updateBatchAttribute}). */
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

  /** The material's orientation/rotation, backfilled into a new batch slot. */
  private _orientationDefaults(): Required<
    Omit<BatchAttributeDefaults, "anchor" | "offset" | "outline">
  > {
    return {
      rotation: (this._material.rotation ?? 0) * MathUtils.DEG2RAD,
      ...textOrientation(this._material),
      spreadGlyphs: this._spreadGlyphs,
    };
  }

  private _writeStyle(record: LabelRecord): void {
    this._writeColor(record);
    this._writeOpacity(record);
  }

  private _writeColor(record: LabelRecord): void {
    _tmpColor.setHex(record.colorHex);
    this._updateBatchAttribute(
      record.batchIndex,
      "color",
      _tmpColor.toArray(_tmpColorArray),
    );
  }

  private _writeOpacity(record: LabelRecord): void {
    this._updateBatchAttribute(record.batchIndex, "opacity", record.opacity);
  }

  /**
   * Whether a label of the feature is shown, or would be when created: show
   * lives on the labels, not in the batch data texture.
   */
  private _isFeatureShown(batchIndex: number): boolean {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._labelByInstance[instanceIndex];
      const shown = record
        ? record.requestedShow
        : !this._hiddenBeforeLabel.has(instanceIndex) &&
          (this._material.show ?? true);
      if (shown) return true;
    }
    return false;
  }

  /** Whether a label of the feature draws its glyphs. */
  private _isFeatureDrawn(batchIndex: number): boolean {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._labelByInstance[instanceIndex];
      if (record && isDrawn(record)) return true;
    }
    return false;
  }

  /**
   * Marks the held transitions of the feature of `record`, which has just
   * started to draw, to start on the frame that draws it.
   */
  private _startWaitingTransitions(record: LabelRecord): void {
    if (this._waitingTransitions.has(record.batchIndex)) {
      this._drawnWaiting.add(record.batchIndex);
    }
  }

  /**
   * Starts at `now`, after their delays, the held transitions of the features
   * that still draw since `_startWaitingTransitions` marked them: one time for
   * every label a frame first draws.
   */
  private _releaseDrawnTransitions(now: number): void {
    for (const batchIndex of this._drawnWaiting) {
      const waiting = this._waitingTransitions.get(batchIndex);
      if (!waiting || !this._isFeatureDrawn(batchIndex)) continue;
      this._waitingTransitions.delete(batchIndex);
      for (const [key, delay] of waiting) {
        releaseBatchTransition(
          this.material as ShaderMaterial,
          batchIndex,
          key,
          now + delay,
          now,
        );
      }
    }
    this._drawnWaiting.clear();
  }

  /** Where the evaluator starts transitions. */
  _transitionTarget(): BatchTransitionTarget {
    return this._transitions;
  }

  /**
   * Records the target of a color or opacity transition on the labels of
   * `batchIndex`, creating them as a plain write would. Returns whether the
   * feature has a label.
   */
  private _setLabelStyle(
    batchIndex: number,
    key: "color" | "opacity",
    to: ArrayLike<number | undefined>,
  ): boolean {
    let labeled = false;
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      labeled = true;
      if (key === "color") {
        record.colorHex = _tmpColor
          .setRGB(to[0] ?? 0, to[1] ?? 0, to[2] ?? 0)
          .getHex();
      } else {
        record.opacity = clamp01(to[0] ?? 1);
      }
    }
    return labeled;
  }

  /** The value of `key` the material draws a feature with without batch values. */
  private _layerTransitionValue(key: BatchTransitionKey, out: number[]) {
    switch (key) {
      case "color":
        _tmpColor.setHex(this._material.color ?? 0xffffff).toArray(out);
        return;
      case "opacity":
        out[0] = clamp01(this._material.opacity ?? 1);
        return;
      case "emissive":
        _tmpColor.setHex(this._enhancer.states().emissiveColor).toArray(out);
        return;
      case "emissiveIntensity":
        out[0] = this._enhancer.states().emissiveIntensity;
        return;
      default:
        batchTransitionDefault(key, out);
    }
  }

  /** A batch nobody outlines allocates no slots. */
  private _writeOutline(record: LabelRecord): void {
    const { color, opacity, width, blur } = record.outline;
    if (
      width === 0 &&
      blur === 0 &&
      !hasBatchScalarSlot(this.material as ShaderMaterial, "outlineWidth")
    ) {
      return;
    }
    _tmpColor.setHex(color);
    this._updateBatchAttribute(record.batchIndex, "outline", [
      _tmpColor.r,
      _tmpColor.g,
      _tmpColor.b,
      opacity,
      width,
      blur,
    ]);
  }

  private _writeBox(record: LabelRecord): void {
    this._labelData.setRow(
      record.slot,
      LabelRow.BOX,
      record.widthEm,
      0,
      record.minYEm,
      record.maxYEm,
    );
  }

  /** Whether the label is placed by one of its variable anchors. */
  private _usesVariants(record: LabelRecord): boolean {
    return record.variableAnchors.length > 0 && !this._isAlongLine(record);
  }

  /** The placement the label is drawn with. */
  private _placementOf(record: LabelRecord): Placement {
    return this._usesVariants(record)
      ? record.variableAnchors[record.variant]
      : { anchor: record.placeAnchor, offsetEm: record.offsetEm };
  }

  /** Recompute where the anchor and offset move the block, from its current
   *  layout — for each variable anchor too — and write the one in use to the
   *  position rows' `w`. */
  private _writeShift(record: LabelRecord): void {
    const shift = (p: Placement) =>
      anchorShiftEm(
        p.anchor,
        p.offsetEm[0],
        p.offsetEm[1],
        record.widthEm,
        record.topEm,
        record.bottomEm,
      );
    record.variantShiftsEm = this._usesVariants(record)
      ? record.variableAnchors.flatMap(shift)
      : [];
    record.shiftEm = shift(this._placementOf(record));
    this._labelData.setComponent(
      record.slot,
      LabelRow.POSITION_HIGH,
      3,
      record.shiftEm[0],
    );
    this._labelData.setComponent(
      record.slot,
      LabelRow.POSITION_LOW,
      3,
      record.shiftEm[1],
    );
  }

  /** The label's resolved justification factor (see `resolveTextAlign`). */
  private _alignOf(record: LabelRecord): number {
    return resolveTextAlign(record.textAlign, this._placementOf(record).anchor);
  }

  /** Switch a label to another of its variable anchors. */
  private _setVariant(record: LabelRecord, variant: number): void {
    if (variant === record.variant) return;
    const prevAlign = this._alignOf(record);
    record.variant = variant;
    this._replace(record, prevAlign);
  }

  /**
   * Re-place a label whose anchor, offset or `textAlign` changed: a new
   * justification is baked into the glyph quads and needs a re-layout,
   * anything else only moves the block.
   */
  private _replace(record: LabelRecord, prevAlign: number): void {
    if (record.text && this._alignOf(record) !== prevAlign) {
      this._relayout(record);
    } else {
      this._writeShift(record);
    }
  }

  /** Lay the label's current text out again, or queue it inside
   *  {@link deferLayout}. */
  private _relayout(record: LabelRecord): void {
    if (this._layoutDeferred) {
      this._layoutQueue.add(record);
    } else {
      this._applyText(record, record.text);
    }
  }

  private _writeState(record: LabelRecord): void {
    this._labelData.setRow(
      record.slot,
      LabelRow.STATE,
      record.declutterHide,
      record.batchId,
      record.show ? 1 : 0,
      record.batchIndex,
    );
  }

  private _writeFontSize(record: LabelRecord): void {
    this._updateBatchAttribute(record.batchIndex, "size", record.fontSize);
  }

  private _writeAddHeight(record: LabelRecord): void {
    this._updateBatchAttribute(record.batchIndex, "height", record.addHeight);
  }

  private _writeShow(record: LabelRecord): void {
    this._labelData.setComponent(
      record.slot,
      LabelRow.STATE,
      2,
      record.show ? 1 : 0,
    );
  }

  private _writeDeclutterHide(record: LabelRecord): void {
    this._labelData.setComponent(
      record.slot,
      LabelRow.STATE,
      0,
      record.declutterHide,
    );
  }

  // --- Glyph runs ---

  private _layoutOptions(record: LabelRecord): LayoutOptions {
    return {
      maxWidth: this._maxWidth,
      lineHeight: this._lineHeight,
      textAlign: this._alignOf(record),
      spreadGlyphs: this._resolveOrientation(record.batchIndex).spreadGlyphs,
      letterSpacing: record.letterSpacing,
    };
  }

  /**
   * Shape `text`, lay it out, and write the label's glyph run. Assumes the
   * text is already prepared in the font worker.
   */
  private _applyText(record: LabelRecord, text: string): void {
    // `requestedText` is deliberately not touched here: it belongs to the
    // intent-setting paths (`setTextByBatchIndex`, the material-text update).
    // A re-layout of the *current* text (font/layout change) must not clobber
    // a newer intent that is still in flight or parked on visibility.
    record.text = text;
    this._layoutQueue.delete(record);

    if (!text) {
      this._releaseRun(record);
      record.widthEm = 0;
      this._writeBox(record);
      this._setGlyphKeys(record, []);
      this._recomputeShow(record);
      return;
    }

    const shapeResult = this._fontManager.shapeText(
      this._fontIdentifier,
      text,
      this._highQuality,
    );
    if (!shapeResult) {
      this._releaseRun(record);
      record.widthEm = 0;
      this._writeBox(record);
      this._setGlyphKeys(record, []);
      this._recomputeShow(record);
      return;
    }

    const layout = buildLabelLayout(shapeResult, this._layoutOptions(record));

    record.widthEm = layout.widthEm;
    record.topEm = layout.topEm;
    record.bottomEm = layout.bottomEm;
    record.minYEm = layout.minYEm;
    record.maxYEm = layout.maxYEm;
    record.minXEm = layout.minXEm;
    record.maxXEm = layout.maxXEm;
    record.maxWordHalfEm = layout.maxWordHalfEm;
    record.maxGlyphHalfEm = layout.maxGlyphHalfEm;
    this._writeBox(record);
    this._writeShift(record);

    if (layout.quads.length === 0) {
      this._releaseRun(record);
      this._setGlyphKeys(record, layout.glyphKeys);
      this._recomputeShow(record);
      return;
    }

    // Extra slots for the background strips, which always lead the run so they
    // draw before the label's glyphs.
    const needed =
      layout.quads.length + backgroundSliceCount(layout.quads.length);
    const previous = record.run;
    const run = this._slots.realloc(previous, needed);
    record.run = run;

    this._glyphs.ensureCapacity(this._slots.highWater);
    this._glyphs.setInstanceCount(this._slots.highWater);

    // A relocated run leaves its old slots live in the buffer; blank them so
    // they don't keep drawing the previous text.
    if (previous && previous.start !== run.start) {
      this._glyphs.clearRun(previous.start, previous.capacity);
    }

    this._glyphs.writeRun(
      run.start,
      run.capacity,
      record.slot,
      layout.quads,
      true,
    );

    this._setGlyphKeys(record, layout.glyphKeys);
    this._recomputeShow(record);
  }

  /** Return a label's glyph slots and blank them. */
  private _releaseRun(record: LabelRecord): void {
    if (!record.run) return;
    this._glyphs.clearRun(record.run.start, record.run.capacity);
    this._slots.free(record.run);
    record.run = null;
  }

  // --- Atlas glyph references ---

  /** Replace the retained glyph set, releasing the old references and (if
   *  shown) retaining the new ones. */
  private _setGlyphKeys(record: LabelRecord, keys: bigint[]): void {
    if (record.retainedKeys) {
      this._fontManager.releaseGlyphs(
        this._fontIdentifier,
        this._highQuality,
        record.retainedKeys,
      );
      record.retainedKeys = null;
    }
    record.glyphKeys = keys;
    this._syncGlyphRefs(record);
  }

  /**
   * Reconcile atlas references with visibility: retain glyphs while the label
   * is shown, release them when hidden. If shown after the glyphs were evicted
   * (cache no longer prepared), re-prepare to re-rasterize them and rebuild
   * with fresh metrics.
   */
  private _syncGlyphRefs(record: LabelRecord): void {
    const visible = record.show && record.glyphKeys.length > 0;

    if (visible && !record.retainedKeys) {
      if (
        !this._fontManager.isTextPrepared(
          this._fontIdentifier,
          record.text,
          this._highQuality,
        )
      ) {
        // Glyphs were evicted while hidden; re-rasterize then rebuild (which
        // re-enters here with the fresh set and retains it).
        const text = record.text;
        this._fontManager
          .prepareText(
            this._fontIdentifier,
            text,
            this._highQuality,
            this._loadedFaceUrls,
          )
          .then(() => {
            if (record.text !== text) return;
            this._applyText(record, text);
            this._markDeclutterDirty();
            this._needRender?.();
          })
          .catch((err: unknown) => {
            console.error("SDF text: re-prepare on show failed:", err);
          });
        return;
      }
      this._fontManager.retainGlyphs(
        this._fontIdentifier,
        this._highQuality,
        record.glyphKeys,
      );
      record.retainedKeys = record.glyphKeys;
    } else if (!visible && record.retainedKeys) {
      this._fontManager.releaseGlyphs(
        this._fontIdentifier,
        this._highQuality,
        record.retainedKeys,
      );
      record.retainedKeys = null;
    }
  }

  /**
   * Fold `requestedShow` and "has text" into the effective visibility, pushing
   * it to the shader and reconciling atlas retains when it flips.
   */
  private _recomputeShow(record: LabelRecord): void {
    const next = record.requestedShow && !!record.text;
    if (record.show !== next) {
      record.show = next;
      // A hidden label is not placed, so by the time it shows again its last
      // decision is stale: it waits to be judged, as a new label does.
      if (!next && this._isAlongLine(record)) {
        this._labelData.setComponent(record.slot, LabelRow.PATH, 3, 1);
        if (this._lineRejected) this._lineRejected[record.slot] = 1;
      }
      this._writeShow(record);
      this._syncGlyphRefs(record);
    }
    // Also after a layout: a shown label of blank text draws once its text
    // has glyphs.
    if (isDrawn(record)) this._startWaitingTransitions(record);
  }

  /**
   * After an atlas eviction, re-lay-out any shown label whose text is now
   * stale (its pinned glyphs may have been evicted before the retain landed
   * and its rect reused). Fresh labels short-circuit on the cheap
   * `isTextPrepared` check, so this is inexpensive to run per eviction.
   */
  private _revalidateStaleLabels(): void {
    const q = this._highQuality;
    for (const record of this._labels) {
      const text = record.text;
      if (!record.show || !text) continue;
      if (this._fontManager.isTextPrepared(this._fontIdentifier, text, q)) {
        continue;
      }
      this._fontManager
        .prepareText(this._fontIdentifier, text, q, this._loadedFaceUrls)
        .then(() => {
          // Text may have changed (or the label hidden) while re-preparing.
          if (record.text !== text || !record.show) return;
          this._refreshAtlasTextures();
          // Force a rebuild even though the text string is unchanged: the
          // baked atlas rects and glyph retains must refresh.
          this._applyText(record, text);
          this._markDeclutterDirty();
          this._needRender?.();
        })
        .catch((err: unknown) => {
          console.error("Failed to revalidate text after eviction:", err);
        });
    }
  }

  private _refreshAtlasTextures(): void {
    const mutates = this._enhancer.mutates();
    const tex = this._fontManager.getAtlasTexture(
      this._fontIdentifier,
      this._highQuality,
    );
    if (tex) mutates.setAtlasTexture({ value: tex });
    mutates.setColorAtlasTexture({
      value: this._fontManager.getColorAtlasTexture(
        this._fontIdentifier,
        this._highQuality,
      ),
    });
  }

  // --- DeclutterParticipant ---

  /**
   * Build each shown label's collision box. The local box mirrors the vertex
   * shader's layout: glyphs span [0, textWidth] x [bgMinY, bgMaxY] in em
   * units, moved by the label's `shiftEm` and scaled by the font size.
   */
  collectDeclutterCandidates(out: DeclutterCandidate[]): void {
    if (!this.visible || !this._declutter) return;
    const state = this._enhancer.states();

    const boxes = this._lineBoxes;
    const defaults = this._orientationDefaults();
    for (const record of this._labels) {
      if (!record.show || record.widthEm <= 0) continue;
      const size = record.fontSize;
      if (size <= 0) continue;
      // A rejected line label draws nothing, so it must not evict a label that
      // does.
      if (this._lineRejected?.[record.slot]) continue;

      const w = record.widthEm;
      // Line labels are turned to follow their road, so the placement pass
      // hands back the box they actually cover; everything else is its block
      // around the anchor, which the kernel turns as the shader does.
      //
      // A label created since the last pass has no box yet. Falling back to the
      // unrotated block matters: reading past the array would put `undefined`
      // — and then NaN — into the packed candidate, and a NaN box never
      // registers a collision, so the label would silently overlap everything.
      // A plain point in a line batch is a block like any other point label.
      const b = record.slot * 4;
      const alongLine = this._isAlongLine(record);
      const hasBox = boxes !== null && b + 3 < boxes.length && alongLine;
      const orientation = alongLine
        ? defaults
        : this._resolveOrientation(record.batchIndex, defaults);
      // The row for the placement in use, which alone carries the group's
      // size and the shown bit.
      const shifts = record.variantShiftsEm;
      const rows = Math.max(1, shifts.length / 2);
      const [shiftX, shiftY] = record.shiftEm;
      const candidate: DeclutterCandidate = {
        anchorX: record.anchor[0],
        anchorY: record.anchor[1],
        anchorZ: record.anchor[2],
        addHeight: record.addHeight,
        minX: hasBox ? boxes[b] : shiftX * size,
        maxX: hasBox ? boxes[b + 1] : (w + shiftX) * size,
        minY: hasBox ? boxes[b + 2] : (record.minYEm + shiftY) * size,
        maxY: hasBox ? boxes[b + 3] : (record.maxYEm + shiftY) * size,
        sizeInMeters: state.sizeInMeters,
        rank: this._declutterRank,
        priority: record.priorityOverride ?? this._declutterPriority,
        isShown: record.declutterTarget === 0,
        overlap: this._overlap,
        ignorePlacement: this._ignorePlacement,
        padding: this._declutterPadding,
        pairGroup: this._pairGroup,
        featureIndex: record.batchIndex,
        pairRole: "label",
        standalone: this._standalone,
        flatFacing: !alongLine && orientation.flatFacing,
        rotateWithCamera: alongLine || orientation.rotateWithCamera,
        translate: state.translate,
        translateViewport: state.translateViewport,
        rotation: alongLine
          ? 0
          : this._resolveRotation(record.batchIndex, defaults.rotation),
        owner: this,
        handle: record.slot,
        contentKey: record.text,
        variants: rows,
        variant: record.variant,
      };
      out.push(candidate);
      // Then one row for each other variable anchor, in their order, so the
      // pass moves a label only when it must. A label along a line has none.
      for (let n = 1; n < rows; n++) {
        const variant = n <= record.variant ? n - 1 : n;
        const x = shifts[variant * 2];
        const y = shifts[variant * 2 + 1];
        out.push({
          ...candidate,
          minX: x * size,
          maxX: (w + x) * size,
          minY: (record.minYEm + y) * size,
          maxY: (record.maxYEm + y) * size,
          isShown: false,
          variants: 0,
          variant,
        });
      }
    }
  }

  applyDeclutter(handle: number, hidden: boolean, variant: number): void {
    const record = this._labels[handle];
    if (!record) return;
    if (!hidden) this._setVariant(record, variant);
    const target = hidden ? 1 : 0;
    if (record.declutterTarget === target) return;
    record.declutterTarget = target;
    if (record.declutterHide !== target) this._declutterAnimating = true;
  }

  stepDeclutterFade(deltaMs: number): boolean {
    if (!this._declutterAnimating) return false;

    const step = deltaMs / DECLUTTER_FADE_MS;
    let stillAnimating = false;
    for (const record of this._labels) {
      const target = record.declutterTarget;
      let value = record.declutterHide;
      if (value === target) continue;
      value =
        value < target
          ? Math.min(value + step, target)
          : Math.max(value - step, target);
      record.declutterHide = value;
      this._writeDeclutterHide(record);
      if (value !== target) stillAnimating = true;
    }
    this._declutterAnimating = stillAnimating;
    return stillAnimating;
  }

  /** Candidates changed (text, style, position, visibility): ask the shared
   *  declutter pass to re-place on its next update. */
  private _markDeclutterDirty(): void {
    this.ctx.declutter?.markDirty();
  }

  override setActive(active: boolean) {
    const activating = active && !this.active;
    super.setActive(active);
    // Tile-swap handoff: this batch replaces another (its parent tile is
    // hidden in the same swap), so any label whose content the previous
    // declutter pass already showed nearby starts granted instead of fading
    // in from hidden — otherwise every swap blinks the whole tile's labels
    // out for a throttled pass plus a fade-in. Genuinely new labels keep the
    // fade; the next pass re-places everything and corrects any misseed.
    if (activating && this._declutter) {
      const declutter = this.ctx.declutter;
      if (declutter) {
        for (const record of this._labels) {
          if (!record.show || record.declutterHide === 0) continue;
          const a = record.anchor;
          const variant = declutter.recentlyShownVariant(
            record.text,
            a[0],
            a[1],
            a[2],
          );
          if (variant !== undefined) {
            if (variant < record.variableAnchors.length) {
              this._setVariant(record, variant);
            }
            record.declutterHide = 0;
            record.declutterTarget = 0;
            this._writeDeclutterHide(record);
          }
        }
      }
    }
    // Line labels are culled until placed, and a hidden batch is never
    // placed, so the swap must not wait out the throttle.
    this.ctx.declutter?.markDirty(activating && this._path !== null);
  }

  /**
   * Resolves once every per-feature text preparation currently in flight has
   * landed (glyph runs written), bounded by `timeoutMs`.
   *
   * The tile-LOD swap on the Rust side hides a parent tile the moment its
   * children report rendered, so the caller must not report this batch
   * rendered while labels are still shaping — the swap would show a batch
   * that draws nothing (a tile-shaped blank).
   *
   * Only preparations already started are awaited. With declutter enabled,
   * `setTextByBatchIndex` parks unprepared text until a placement pass
   * confirms the anchor is on screen, so those labels are not yet in flight
   * and this resolves immediately — cached text (the common case for a child
   * tile repeating its parent's strings) applies synchronously and needs no
   * wait either. The gate therefore only bites on the non-decluttered path;
   * decluttered swaps rely on the placement handoff in {@link setActive}.
   */
  whenLabelsSettled(timeoutMs: number): Promise<void> {
    return this._pendingTextPrepares.whenSettled(timeoutMs);
  }

  // --- Picking ---

  override onBeforePicking() {
    this._enhancer.update({ base: { pickable: true } });
  }

  override onAfterPicking() {
    this._enhancer.update({ base: { pickable: false } });
  }

  override getRenderable(): Object3D {
    return this;
  }

  // --- Geometry / material updates from the engine ---

  private extractPositions(m: NavaraTextMesh): PositionsInfo | null {
    const { buf } = this.ctx;
    const g = m.geometry;

    const batchIdsData = g.batch_ids;
    const batchIDs = buf.removeF32(batchIdsData.data);
    const batchIDSize = batchIdsData.size;

    // Present only for along-line placement, where the engine resampled each
    // anchor's line so the shader can bend glyphs onto it.
    const pathSamplesData = g.path_samples;
    const pathSamples = pathSamplesData
      ? buf.removeF32(pathSamplesData.data)
      : null;
    const pathStride = pathSamplesData?.size ?? 0;
    const pathMeta = g.path_meta ? buf.removeF32(g.path_meta.data) : null;
    const bearings = g.bearings ? buf.removeF32(g.bearings.data) : null;
    const scaleBands = g.scale_bands ? buf.removeF32(g.scale_bands.data) : null;

    const positionData = g.position;
    const position = positionData
      ? buf.removeF32(positionData.data)
      : undefined;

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
        pathSamples,
        pathStride,
        pathMeta,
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
        pathSamples,
        pathStride,
        pathMeta,
        bearings,
        scaleBands,
      };
    }

    return null;
  }

  /** See {@link buildBatchIndexMap} (anchor slots play the instance role). */
  private _rebuildBatchIndexMap(m: NavaraTextMesh): void {
    const batchIndexData = m.geometry.batch_index?.data;
    const built = buildBatchIndexMap(
      batchIndexData !== undefined ? this.ctx.buf.u32(batchIndexData) : null,
    );
    this._instanceBatchIndex = built?.perInstance ?? null;
    this._batchIndexToInstances = built?.byBatchIndex ?? null;
  }

  /** All anchor slots owned by the feature at `batchIndex`. */
  private _instancesOfBatchIndex(batchIndex: number): number[] {
    if (this._batchIndexToInstances) {
      return this._batchIndexToInstances.get(batchIndex) ?? [];
    }
    const nPositions = this._positions?.nPositions ?? 0;
    return batchIndex >= 0 && batchIndex < nPositions ? [batchIndex] : [];
  }

  async _update(m: NavaraTextMesh, needRender?: () => void) {
    if (needRender) this._needRender = needRender;

    const material = m.material;
    const text = material.text ?? "";
    // Kept so _applyUpdate can tell which material fields actually changed:
    // engine change events re-send the full material even when only geometry
    // or activation moved, and only genuine changes may overwrite per-feature
    // (evaluator-set) values.
    const prevMaterial = this._material;
    this._material = material;
    this._transform = m.transform;

    const positionInfo = this.extractPositions(m);
    if (positionInfo) {
      invariant(
        this._positions === null ||
          positionInfo.nPositions === this._positions.nPositions,
        "Number of positions in the updated geometry must match the initial geometry",
      );
      this._positions = positionInfo;
      this._path = takeLinePath(positionInfo) ?? this._path;
      this._rebuildBatchIndexMap(m);
      this._enhancer
        .mutates()
        .setRtcCenter([m.transform.tx, m.transform.ty, m.transform.tz]);
      for (const record of this._labels) this._writeAnchor(record);
      // Anchors moved (e.g. terrain height resolution) — re-place labels.
      this._markDeclutterDirty();
    }

    // A non-empty default text renders without per-feature setText calls, so
    // any lazily-skipped labels must exist before `_applyUpdate`.
    if (text) this._initLabels();

    const fontIdentifier = m.material.font ?? this._fontIdentifier;
    const needFontUpdate = fontIdentifier !== this._fontIdentifier;

    // Quality is immutable per batch (see _highQuality docs); use the batch's
    // quality everywhere, ignoring `m.material.highQuality` on updates.
    const q = this._highQuality;

    if (needFontUpdate) {
      // Unload old font resources.
      if (this._loadedFaceUrls.size > 0) {
        await Promise.all(
          [...this._loadedFaceUrls].map((url) =>
            this._fontManager.unloadFont(url, q),
          ),
        );
        this._loadedFaceUrls.clear();
      } else if (!this._fontManager.isFamily(this._fontIdentifier)) {
        await this._fontManager.unloadFont(this._fontIdentifier, q);
      }
      // For standalone new fonts load upfront; family faces are loaded lazily
      // by prepareText below.
      if (!this._fontManager.isFamily(fontIdentifier)) {
        await this._fontManager.loadFont(fontIdentifier, q);
      }
    }
    this._fontIdentifier = fontIdentifier;

    // If the text hasn't been prepared in the worker yet, schedule async preparation
    if (
      (needFontUpdate || text) &&
      !this._fontManager.isTextPrepared(this._fontIdentifier, text, q)
    ) {
      this._fontManager
        .prepareText(this._fontIdentifier, text, q, this._loadedFaceUrls)
        .then(() => {
          this._applyUpdate(material, prevMaterial, needRender, needFontUpdate);
        })
        .catch((err: unknown) => {
          console.error("Failed to prepare text:", err);
          needRender?.();
        });
      return;
    }

    this._applyUpdate(material, prevMaterial, needRender, needFontUpdate);
  }

  private _applyUpdate(
    material: NavaraTextMaterial,
    prevMaterial: NavaraTextMaterial,
    needRender?: () => void,
    forceUpdate = false,
  ) {
    this._refreshAtlasTextures();

    // Layout properties are baked into the glyph instances, so a change forces
    // a re-layout even when the text itself is unchanged.
    const nextMaxWidth = material.maxWidth ?? 0;
    const nextLineHeight = material.lineHeight;
    const nextSpreadGlyphs = material.spreadGlyphs ?? false;
    const layoutChanged =
      nextMaxWidth !== this._maxWidth ||
      nextLineHeight !== this._lineHeight ||
      nextSpreadGlyphs !== this._spreadGlyphs;
    this._maxWidth = nextMaxWidth;
    this._lineHeight = nextLineHeight;
    this._spreadGlyphs = nextSpreadGlyphs;

    // Read before applying visibility: the declutter pass consults these even
    // while other style state is skipped for hidden labels.
    const declutter = resolveDeclutterSettings(material, this._featureVariants);
    if (this._declutter && !declutter.participates) {
      // Leaving declutter mode: clear any hide the pass applied — the batch
      // stops producing candidates, so nothing else would ever re-show it.
      for (const record of this._labels) {
        record.declutterTarget = 0;
        if (record.declutterHide !== 0) this._declutterAnimating = true;
      }
    }
    this._declutter = declutter.participates;
    this._declutterRank = declutter.rank;
    this._declutterPriority = declutter.priority;
    this._overlap = declutter.overlap;
    this._ignorePlacement = declutter.ignorePlacement;
    this._declutterPadding = declutter.padding;
    this._standalone = declutter.standalone;

    this._enhancer.update({
      base: {
        // `useRTE` / `useMsdf` / `linePlacement` / `pathSamples` are absent on
        // purpose: they pick the shader program and are driven by the geometry,
        // so they are settled at mount and on re-init, not by a style update.
        // Everything else the material owns belongs here — a field left out
        // keeps its mounted value forever, since the state merge reads
        // `props.x ?? currentState.x`.
        lineOffset: material.lineOffset ?? 0,
        spreadGlyphs: this._spreadGlyphs,
        ...textOrientation(material),
        rotation: material.rotation ?? 0,
        ...resolveTranslate(material),
        sizeInMeters: material.sizeInMeters ?? true,
        offsetDepth: material.offsetDepth ?? true,
        showBackground: material.backgroundColor !== undefined,
        backgroundColor: material.backgroundColor,
        backgroundOutlineColor: material.borderColor ?? 0x000000,
        backgroundOutlineWidth: material.borderWidth ?? 0,
        depthTest: material.depthTest ?? true,
        backfaceCulling: material.backfaceCulling ?? false,
        transparent: material.transparent ?? true,
        effectIdsMask: this._computeEffectIdsMask(material),
        emissiveColor: material.emissiveColor ?? 0,
        emissiveIntensity: material.emissiveIntensity ?? 0,
      },
    });

    // Per-label values the material supplies defaults for. A *changed*
    // material value overwrites whatever the evaluator had set per feature
    // (mirroring the pre-batching behaviour for real `layer.update` calls) —
    // but engine change events re-send the whole material for geometry or
    // activation updates too, and stomping evaluator values with an unchanged
    // material made labels visibly pulse: every terrain-height event reset
    // per-feature sizes to the default for a few frames until the app's
    // evaluator ran again.
    const materialText = material.text;
    const materialShow = material.show ?? true;
    const colorHex = material.color ?? 0xffffff;
    const opacity = clamp01(material.opacity ?? 1.0);
    const fontSize = material.size ?? 16.0;
    const addHeight = material.height ?? 0;
    const showChanged = materialShow !== (prevMaterial.show ?? true);
    const styleChanged =
      colorHex !== (prevMaterial.color ?? 0xffffff) ||
      opacity !== clamp01(prevMaterial.opacity ?? 1.0);
    const fontSizeChanged = fontSize !== (prevMaterial.size ?? 16.0);
    const outline = materialOutline(material);
    const outlineChanges = OUTLINE_KEYS.filter(
      (key) => outline[key] !== this._materialOutline[key],
    );
    this._materialOutline = outline;
    const letterSpacing = material.letterSpacing ?? 0;
    const letterSpacingChanged =
      letterSpacing !== (prevMaterial.letterSpacing ?? 0);
    const addHeightChanged = addHeight !== (prevMaterial.height ?? 0);
    const anchor = materialAnchor(material);
    const anchorChanged = anchor !== materialAnchor(prevMaterial);
    const prevOffset = this._materialOffset;
    const offset = vec2Tuple(material.offset);
    this._materialOffset = offset;
    const offsetChanged =
      offset[0] !== prevOffset[0] || offset[1] !== prevOffset[1];
    const variableAnchors = toPlacements(material.variableAnchors);
    const variableAnchorsChanged = !samePlacements(
      variableAnchors,
      this._materialVariableAnchors,
    );
    this._materialVariableAnchors = variableAnchors;
    const textAlignChanged =
      (material.textAlign ?? "center") !== (prevMaterial.textAlign ?? "center");
    const mat = this.material as ShaderMaterial;
    const rotationDeg = material.rotation ?? 0;
    const orientation = textOrientation(material);
    const prevOrientation = textOrientation(prevMaterial);
    // Orientation/rotation are uniform-driven until some feature gets its own
    // value. Once a slot exists every feature reads the texture, so a changed
    // material value must be written through or evaluator overrides would
    // outlive it — the same "a material update overwrites per-feature style"
    // rule the style/size writes above follow. Only the fields that changed,
    // and for every feature: one without a label yet reads the texture when its
    // label is created.
    const hasOrientation = hasBatchScalarSlot(mat, "orientation");
    const writeThrough = {
      rotation:
        rotationDeg !== (prevMaterial.rotation ?? 0) &&
        hasBatchScalarSlot(mat, "rotation"),
      flatFacing:
        orientation.flatFacing !== prevOrientation.flatFacing && hasOrientation,
      rotateWithCamera:
        orientation.rotateWithCamera !== prevOrientation.rotateWithCamera &&
        hasOrientation,
      spreadGlyphs:
        nextSpreadGlyphs !== (prevMaterial.spreadGlyphs ?? false) &&
        hasOrientation,
    };
    if (Object.values(writeThrough).some(Boolean)) {
      const defaults = this._orientationDefaults();
      for (let batchIndex = 0; batchIndex < this._batchLength; batchIndex++) {
        if (writeThrough.rotation) {
          this._updateBatchAttribute(
            batchIndex,
            "rotation",
            defaults.rotation,
            defaults,
          );
        }
        for (const key of [
          "flatFacing",
          "rotateWithCamera",
          "spreadGlyphs",
        ] as const) {
          if (writeThrough[key]) {
            this._updateBatchAttribute(
              batchIndex,
              key,
              defaults[key],
              defaults,
            );
          }
        }
      }
    }

    // A changed material show clobbers evaluator overrides — including hide
    // intents parked on anchors that never got a label.
    if (showChanged) this._hiddenBeforeLabel.clear();

    for (const record of this._labels) {
      if (styleChanged) {
        record.colorHex = colorHex;
        record.opacity = opacity;
        this._writeStyle(record);
      }
      if (fontSizeChanged) {
        record.fontSize = fontSize;
        this._writeFontSize(record);
      }
      if (outlineChanges.length > 0) {
        for (const key of outlineChanges) record.outline[key] = outline[key];
        this._writeOutline(record);
      }
      if (letterSpacingChanged) record.letterSpacing = letterSpacing;
      if (addHeightChanged) {
        record.addHeight = addHeight;
        this._writeAddHeight(record);
      }
      if (showChanged) record.requestedShow = materialShow;
      const prevAlign = this._alignOf(record);
      if (anchorChanged) record.placeAnchor = anchor;
      if (offsetChanged) record.offsetEm = [...offset];
      if (variableAnchorsChanged) setPlacements(record, variableAnchors);
      if (textAlignChanged) record.textAlign = material.textAlign;
      if (materialText !== undefined && materialText !== "") {
        // The material text overrides whatever the evaluator asked for —
        // including a prepare that is in flight or parked on visibility.
        record.requestedText = materialText;
        this._clearDeferred(record);
        this._applyText(record, materialText);
      } else if (forceUpdate || layoutChanged || letterSpacingChanged) {
        // Font or layout changed — re-lay-out existing text.
        this._applyText(record, record.text);
      } else if (
        anchorChanged ||
        offsetChanged ||
        variableAnchorsChanged ||
        textAlignChanged
      ) {
        this._replace(record, prevAlign);
      }
      this._recomputeShow(record);
    }

    this._markDeclutterDirty();
    if (needRender) needRender();
  }

  // --- Per-feature API (the FeatureEvaluator contract) ---

  /**
   * Run `apply` with the re-layouts its setters cause postponed to its end,
   * so a label whose spacing, anchor or justification changes along with its
   * text is laid out once, with the new text, rather than once per change.
   */
  deferLayout(apply: () => void): void {
    if (this._layoutDeferred) {
      apply();
      return;
    }
    this._layoutDeferred = true;
    try {
      apply();
    } finally {
      this._layoutDeferred = false;
      // A label the text setter laid out has already left the queue.
      for (const record of this._layoutQueue) {
        this._applyText(record, record.text);
      }
      this._layoutQueue.clear();
    }
  }

  setTextByBatchIndex(batchIndex: number, text: string) {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      this._setTextByInstance(instanceIndex, text);
    }
  }

  private _setTextByInstance(instanceIndex: number, text: string) {
    // An empty text on a label that doesn't exist yet changes nothing (a
    // lazily-skipped label is exactly an invisible empty-text label); only a
    // non-empty text forces one into existence.
    const record = text
      ? this._ensureLabel(instanceIndex)
      : this._labelByInstance[instanceIndex];
    if (!record) return;

    // Record the intent up front so a slower prepare for an older text can
    // detect that it has been superseded.
    record.requestedText = text;

    if (
      text &&
      !this._fontManager.isTextPrepared(
        this._fontIdentifier,
        text,
        this._highQuality,
      )
    ) {
      // Unprepared text costs a worker round-trip and possibly font-face
      // fetches, and low-zoom tiles span far more world than the screen shows
      // (a z0 tile carries every country's name). Park preparation until a
      // placement pass confirms the anchor can actually appear on screen
      // (`prepareDeferredLabels`). Deciding here instead would race camera
      // initialization: early tiles evaluate before the first render commits
      // the camera pose to `matrixWorld`, wrongly passing far-side labels.
      // The pass runs with the render camera on the next frame, so visible
      // labels start preparing at most one throttle window later.
      if (this.ctx.declutter) {
        if (!record.prepareDeferred) {
          record.prepareDeferred = true;
          this._deferredCount++;
        }
        this._markDeclutterDirty();
        this._needRender?.();
        return;
      }
      this._prepareAndApply(record, text);
      return;
    }

    this._clearDeferred(record);
    // Prepared text that is already showing is already laid out: whatever else
    // the layout bakes in (spacing, glyph pieces, font) re-lays out from its own
    // setter. Zoom-dependent styles re-run the evaluator for every label on
    // every zoom step, so this skips a shaping pass per label per step.
    if (text === record.text) return;
    this._applyText(record, text);
    this._markDeclutterDirty();
    this._needRender?.();
  }

  /** Kick off async font preparation for `text`, then lay it out — unless a
   *  newer text supersedes it while the fonts load. */
  private _prepareAndApply(record: LabelRecord, text: string): void {
    // Tracked so `whenLabelsSettled` can gate the tile's render-completion
    // report on the glyphs actually being written (this chain ends after
    // `_applyText`), not merely on the font round-trip finishing. This is the
    // single point where preparation starts — both the inline path above and
    // the promotion of a parked label in `prepareDeferredLabels` route here.
    this._pendingTextPrepares.track(
      this._fontManager
        .prepareText(
          this._fontIdentifier,
          text,
          this._highQuality,
          this._loadedFaceUrls,
        )
        .then(() => {
          // A newer text may have landed while the font loaded.
          if (record.requestedText !== text) return;
          this._refreshAtlasTextures();
          this._applyText(record, text);
          this._markDeclutterDirty();
          this._needRender?.();
        })
        .catch((err: unknown) => {
          console.error("Failed to prepare text:", err);
          this._needRender?.();
        }),
    );
  }

  private _clearDeferred(record: LabelRecord): void {
    if (record.prepareDeferred) {
      record.prepareDeferred = false;
      this._deferredCount--;
    }
  }

  /**
   * Promote parked labels whose anchor became potentially visible: start
   * their font preparation and apply the text when it lands. Runs at the
   * start of every placement pass (see {@link DeclutterParticipant}) — the
   * cadence at which visibility can actually change.
   */
  prepareDeferredLabels(camera: PerspectiveCamera): void {
    if (this._deferredCount === 0 || !this.visible) return;
    const state = syncAnchorVisibilityState(camera, _visibility);
    for (const record of this._labels) {
      if (!record.prepareDeferred) continue;
      const a = record.anchor;
      if (!isAnchorPotentiallyVisible(state, a[0], a[1], a[2])) continue;
      this._clearDeferred(record);

      const text = record.requestedText;
      // Parked intent may have gone stale: cleared, or applied via another
      // path (e.g. a material-level text update).
      if (!text || text === record.text) continue;
      if (
        this._fontManager.isTextPrepared(
          this._fontIdentifier,
          text,
          this._highQuality,
        )
      ) {
        this._applyText(record, text);
        this._markDeclutterDirty();
        this._needRender?.();
        continue;
      }
      this._prepareAndApply(record, text);
    }
  }

  override setFeatureColorByBatchIndex(batchIndex: number, color: Color) {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      record.colorHex = color.getHex();
      this._writeColor(record);
    }
  }

  override setFeatureShowByBatchIndex(batchIndex: number, rawVisible: boolean) {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      // A label that doesn't exist yet is already effectively `show:false`, so
      // only `show:true` needs to force one into existence — the common MVT
      // case is thousands of features that stay hidden and never get a label.
      const record = rawVisible
        ? this._ensureLabel(instanceIndex)
        : this._labelByInstance[instanceIndex];
      if (!record) {
        if (!rawVisible) this._hiddenBeforeLabel.add(instanceIndex);
        continue;
      }
      record.requestedShow = rawVisible;
      this._recomputeShow(record);
    }
    this._markDeclutterDirty();
  }

  override setFeatureHeightByBatchIndex(batchIndex: number, height: number) {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      record.addHeight = height;
      this._writeAddHeight(record);
    }
    this._markDeclutterDirty();
  }

  /**
   * Orientation and in-plane rotation for one feature, overriding the
   * material's. `rotation` is in degrees, clockwise seen from the front; it is
   * converted to the radians the shader wants here, matching the material path.
   */
  setFeatureFacingByBatchIndex(batchIndex: number, facing: "upright" | "flat") {
    this._updateBatchAttribute(
      batchIndex,
      "flatFacing",
      facing === "flat",
      this._orientationDefaults(),
    );
    // Both decide an along-line label's collision box.
    this._markDeclutterDirty();
  }

  setFeatureRotateWithCameraByBatchIndex(batchIndex: number, follow: boolean) {
    this._updateBatchAttribute(
      batchIndex,
      "rotateWithCamera",
      follow,
      this._orientationDefaults(),
    );
    this._markDeclutterDirty();
  }

  /** Whether one feature's labels place each glyph on its own along their
   *  line, overriding the material's `spreadGlyphs`. Glyph pieces are baked
   *  into the layout, so the feature's labels are laid out again. */
  setFeatureSpreadGlyphsByBatchIndex(batchIndex: number, spread: boolean) {
    if (this._resolveOrientation(batchIndex).spreadGlyphs === spread) return;
    this._updateBatchAttribute(
      batchIndex,
      "spreadGlyphs",
      spread,
      this._orientationDefaults(),
    );
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._labelByInstance[instanceIndex];
      if (record) this._relayout(record);
    }
    this._markDeclutterDirty();
  }

  setFeatureRotationByBatchIndex(batchIndex: number, degrees: number) {
    this._updateBatchAttribute(
      batchIndex,
      "rotation",
      degrees * MathUtils.DEG2RAD,
      this._orientationDefaults(),
    );
    // An along-line label's collision box covers its spun glyphs.
    this._markDeclutterDirty();
  }

  setFeatureSizeByBatchIndex(batchIndex: number, size: number) {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      record.fontSize = Number.isFinite(size)
        ? Math.max(0.0, size)
        : record.fontSize;
      this._writeFontSize(record);
    }
    this._markDeclutterDirty();
  }

  /**
   * Letter spacing for one feature, in ems, overriding the material's. Unlike
   * size this is baked into the glyph quads, so a real change re-lays the
   * label out; an unchanged value is a no-op, because zoom-dependent styles
   * re-run the evaluator for every label on every zoom step.
   */
  setFeatureLetterSpacingByBatchIndex(batchIndex: number, ems: number) {
    if (!Number.isFinite(ems)) return;
    let changed = false;
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record || record.letterSpacing === ems) continue;
      record.letterSpacing = ems;
      // Text still being prepared or parked picks the value up when its
      // `_applyText` eventually runs.
      if (record.text) {
        this._relayout(record);
        changed = true;
      }
    }
    if (changed) {
      this._markDeclutterDirty();
      this._needRender?.();
    }
  }

  /**
   * Part of the block placed at the anchor point for one feature, overriding
   * the material's. Only moves the label, unless `textAlign: "auto"` makes
   * its justification follow and the lines need laying out again.
   */
  setFeatureAnchorByBatchIndex(batchIndex: number, anchor: Anchor) {
    if (!isAnchor(anchor)) return;
    let changed = false;
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record || record.placeAnchor === anchor) continue;
      const prevAlign = this._alignOf(record);
      record.placeAnchor = anchor;
      this._replace(record, prevAlign);
      changed = true;
    }
    if (changed) {
      this._markDeclutterDirty();
      this._needRender?.();
    }
  }

  /** Shift from the anchor point for one feature, in ems, x right and y
   *  down, overriding the material's. */
  setFeatureOffsetByBatchIndex(batchIndex: number, x: number, y: number) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    let changed = false;
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      if (record.offsetEm[0] === x && record.offsetEm[1] === y) continue;
      record.offsetEm = [x, y];
      this._writeShift(record);
      changed = true;
    }
    if (changed) {
      this._markDeclutterDirty();
      this._needRender?.();
    }
  }

  /**
   * Placements the declutter pass picks from for one feature, overriding the
   * material's `variableAnchors`. A label keeps the anchor it is placed by if
   * the new list has it, so a re-evaluated list doesn't make it jump.
   */
  setFeatureVariableAnchorsByBatchIndex(
    batchIndex: number,
    anchors: readonly VariableAnchor[],
  ) {
    const placements = toPlacements(anchors);
    let changed = false;
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record || samePlacements(record.variableAnchors, placements)) {
        continue;
      }
      const prevAlign = this._alignOf(record);
      setPlacements(record, placements);
      this._replace(record, prevAlign);
      changed = true;
    }
    if (changed && placements.length > 1 && !this._featureVariants) {
      // Labels shown so far stay shown: the pass takes them as incumbents.
      this._featureVariants = true;
      this._declutter = resolveDeclutterSettings(
        this._material,
        true,
      ).participates;
    }
    if (changed) {
      this._markDeclutterDirty();
      this._needRender?.();
    }
  }

  /** Line justification for one feature, overriding the material's
   *  `textAlign`. */
  setFeatureTextAlignByBatchIndex(batchIndex: number, textAlign: TextAlign) {
    let changed = false;
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record || record.textAlign === textAlign) continue;
      const prevAlign = this._alignOf(record);
      record.textAlign = textAlign;
      this._replace(record, prevAlign);
      changed = true;
    }
    if (changed) {
      this._markDeclutterDirty();
      this._needRender?.();
    }
  }

  setFeatureOpacityByBatchIndex(batchIndex: number, opacity: number) {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      record.opacity = clamp01(opacity);
      this._writeOpacity(record);
    }
  }

  /** Outline for one feature, overriding the material's fields it sets.
   *  `record.outline` mirrors what is written, so an unchanged outline (an
   *  evaluator re-run on zoom) skips the texel writes. */
  setFeatureOutlineByBatchIndex(
    batchIndex: number,
    outline: Partial<TextOutline>,
  ) {
    const patch = sanitizeOutline(outline);
    const keys = OUTLINE_KEYS.filter((key) => patch[key] !== undefined);
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      if (keys.every((key) => record.outline[key] === patch[key])) continue;
      Object.assign(record.outline, patch);
      this._writeOutline(record);
    }
  }

  /** Per-feature emissive (fill only; drives selective bloom). Style-only:
   *  no label has to exist — the write lands in the batch data texture. */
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

  setFeatureDeclutterPriorityByBatchIndex(
    batchIndex: number,
    priority: number,
  ) {
    for (const instanceIndex of this._instancesOfBatchIndex(batchIndex)) {
      const record = this._ensureLabel(instanceIndex);
      if (!record) continue;
      record.priorityOverride = priority;
    }
    this._markDeclutterDirty();
  }

  /**
   * Labels are no longer three.js objects, so there is no child mesh to hand
   * back. Overridden to stop the base class returning an unrelated object from
   * its (unused) `allMeshes` array.
   */
  override getMeshByBatchIndex(): undefined {
    return undefined;
  }

  // --- Cleanup ---

  dispose() {
    this.ctx.declutter?.unregister(this);
    this._unsubscribeEvict?.();
    this._unsubscribeEvict = undefined;

    const q = this._highQuality;
    // Release every label's atlas retains. The per-label meshes this replaced
    // were never disposed (they were detached from `children` while hidden),
    // so these references used to leak.
    for (const record of this._labels) {
      if (!record.retainedKeys) continue;
      this._fontManager.releaseGlyphs(
        this._fontIdentifier,
        q,
        record.retainedKeys,
      );
      record.retainedKeys = null;
    }
    this._labels.length = 0;
    this._labelByInstance.length = 0;
    this._batchIndexToInstances = null;
    this._instanceBatchIndex = null;

    this._labelData.dispose();
    this._pathData?.dispose();
    this._glyphs.dispose();
    (this.material as ShaderMaterial).dispose();

    const unload =
      this._loadedFaceUrls.size > 0
        ? Promise.all(
            [...this._loadedFaceUrls].map((url) =>
              this._fontManager.unloadFont(url, q),
            ),
          )
        : this._fontManager.unloadFont(this._fontIdentifier, q);
    void unload.catch((err: unknown) => {
      console.error("Failed to unload font during dispose:", err);
    });
  }
}

/** Clamp to [0, 1], treating non-finite input as fully opaque. */
function textOrientation(material: NavaraTextMaterial): ResolvedOrientation {
  return resolveOrientation(
    material.textFacing,
    material.rotateWithCamera,
    material.placement,
  );
}

/** The material's anchor. The engine sends a name it parsed, so it is always
 *  one of the {@link Anchor} values. */
function materialAnchor(material: NavaraTextMaterial): Anchor {
  return (material.anchor ?? "center") as Anchor;
}

function vec2Tuple(v: { x: number; y: number } | undefined): [number, number] {
  return [v?.x ?? 0, v?.y ?? 0];
}

/** Variable anchors as placements, dropping any whose anchor is no anchor
 *  name — an evaluator's are unchecked. */
function toPlacements(
  anchors:
    | readonly { anchor: string; offset?: { x: number; y: number } }[]
    | undefined,
): Placement[] {
  const placements: Placement[] = [];
  for (const v of anchors ?? []) {
    if (isAnchor(v.anchor)) {
      placements.push({ anchor: v.anchor, offsetEm: vec2Tuple(v.offset) });
    }
  }
  return placements;
}

function samePlacements(
  a: readonly Placement[],
  b: readonly Placement[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (p, i) =>
        p.anchor === b[i].anchor &&
        p.offsetEm[0] === b[i].offsetEm[0] &&
        p.offsetEm[1] === b[i].offsetEm[1],
    )
  );
}

/** Give a label new variable anchors, staying at the anchor it is placed by
 *  if the list has it. */
function setPlacements(record: LabelRecord, placements: readonly Placement[]) {
  const current = record.variableAnchors[record.variant]?.anchor;
  record.variableAnchors = placements;
  record.variant = Math.max(
    0,
    placements.findIndex((p) => p.anchor === current),
  );
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1.0;
}

function materialOutline(material: NavaraTextMaterial): TextOutline {
  return {
    color: 0x000000,
    opacity: 1,
    width: 0,
    blur: 0,
    ...sanitizeOutline({
      color: material.outlineColor,
      opacity: material.outlineOpacity,
      width: material.outlineWidth,
      blur: material.outlineBlur,
    }),
  };
}

/** The fields of `outline` that hold usable values: opacity clamped to
 *  [0, 1], width and blur to non-negative. */
function sanitizeOutline(outline: Partial<TextOutline>): Partial<TextOutline> {
  const patch: Partial<TextOutline> = {};
  if (outline.color !== undefined) patch.color = outline.color;
  if (outline.opacity !== undefined) patch.opacity = clamp01(outline.opacity);
  for (const key of ["width", "blur"] as const) {
    const value = outline[key];
    if (value !== undefined && Number.isFinite(value)) {
      patch[key] = Math.max(0, value);
    }
  }
  return patch;
}
