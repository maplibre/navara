import { Color, type DataTexture, Material, type WebGLRenderer } from "three";
import invariant from "tiny-invariant";

import { createFloatDataTexture } from "../utils/floatDataTexture";

import { EASINGS, easeById, type Easing } from "./easing";
import { batchBaseIndex } from "./layout";
import {
  SCALAR_DEFINE_SUFFIX,
  enableBatchColor,
  enableDefine,
  getBatchTextureState,
  stampLayoutDefines,
  type BatchTextureState,
} from "./material";
import {
  BATCH_TRANSITION_KEYS,
  type BatchAttributeDefaults,
  type BatchScalarKey,
  type BatchScalarSlotKey,
  type BatchSlot,
  type BatchTransitionKey,
  type BatchTransitionScalarKey,
  type BatchTransitionVec3Key,
  type BatchVec3Key,
  type BatchVec3RowKey,
  type BatchedAttributeName,
} from "./types";

/** Materials whose color was already reset to white for the batch color path. */
const batchColorTouched = new WeakSet<Material>();

/**
 * Per-scalar fixed default, backfilled on slot allocation and written when a
 * value is not finite.
 */
function scalarDefault(key: BatchScalarKey): number {
  switch (key) {
    case "height":
      return 0.0;
    case "extrudedHeight":
      return 0.0;
    // Negative value indicates shader should fall back to minMaxHeightAndWidth.z
    case "lineWidth":
      return -1.0;
    // Negative: follow the material's blur. 0 is a styled hard edge.
    case "lineBlur":
      return -1.0;
    // The atlas row every view reserves for a solid line.
    case "lineDash":
      return 0.0;
    // Negative value indicates shader should fall back to the material size
    case "size":
      return -1.0;
    case "rotation":
      return 0.0;
    // Upright + following the camera, matching the material defaults.
    case "orientation":
      return packOrientation(false, true);
    // `anchorCode("center")`.
    case "anchor":
      return 4.0;
    case "offsetX":
    case "offsetY":
      return 0.0;
    // Negative: follow the material's weight. 0 is a styled empty kernel.
    case "weight":
      return -1.0;
  }
}

/**
 * Pack the orientation booleans into one component: `spreadGlyphs` (text only)
 * in the 4s place, `flatFacing` in the 2s place, `rotateWithCamera` in the 1s
 * place, giving the exact float values 0-7. Same trick as
 * {@link packShowOpacity}: per-feature booleans that would otherwise each burn
 * a texel component.
 */
export function packOrientation(
  flatFacing: boolean,
  rotateWithCamera: boolean,
  spreadGlyphs = false,
): number {
  return (
    (spreadGlyphs ? 4 : 0) + (flatFacing ? 2 : 0) + (rotateWithCamera ? 1 : 0)
  );
}

/** Unpack orientation (see {@link packOrientation}). */
export function unpackOrientation(packed: number): {
  flatFacing: boolean;
  rotateWithCamera: boolean;
  spreadGlyphs: boolean;
} {
  return {
    flatFacing: packed % 4 >= 1.5,
    rotateWithCamera: packed % 2 >= 0.5,
    spreadGlyphs: packed >= 3.5,
  };
}

/**
 * Pack show and opacity into a single float: `sign(show) * (1 + opacity)`.
 * The magnitude stays in [1, 2] so the sign is never ambiguous and opacity
 * keeps full float precision.
 */
export function packShowOpacity(show: number, opacity: number): number {
  const clamped = Math.max(0, Math.min(1, opacity));
  return (show > 0.5 ? 1 : -1) * (1 + clamped);
}

/**
 * Unpack show and opacity from a packed value (see {@link packShowOpacity}).
 */
export function unpackShowOpacity(packed: number): {
  show: number;
  opacity: number;
} {
  return {
    show: packed > 0 ? 1 : 0,
    opacity: Math.max(0, Math.min(1, Math.abs(packed) - 1)),
  };
}

type RowSpan = { min: number; max: number };

/**
 * Dirty column spans per physical texture row, per texture. Written by
 * {@link updateBatchAttribute}, drained once per frame by
 * {@link flushBatchTextureUpdates} (called between event processing and
 * render in the main loop) so a burst of per-feature writes becomes a few
 * `texSubImage2D` row uploads instead of a full-texture upload per write.
 */
const dirtySpans = new Map<DataTexture, Map<number, RowSpan>>();

/**
 * Textures created since the last flush, awaiting their first GPU upload.
 * The first upload must be full (never partial): the WebGL2 `texStorage2D`
 * allocation is zero-filled, and the defaults written at init (packed
 * show/opacity, lineWidth sentinel) are not zero. The flush uploads these
 * synchronously via `renderer.initTexture` before applying partial ranges.
 */
const pendingFirstUpload = new Set<DataTexture>();

/** Owning state per texture, for the per-view upload claim in the flush. */
const textureOwners = new WeakMap<DataTexture, BatchTextureState>();

/** Whether this renderer may upload the texture (see BatchTextureState.renderer). */
function ownedBy(texture: DataTexture, renderer: WebGLRenderer): boolean {
  const owner = textureOwners.get(texture)?.renderer;
  return owner === undefined || owner === renderer;
}

function markTexelDirty(texture: DataTexture, baseIndex: number): void {
  const texel = baseIndex / 4;
  const texWidth = texture.image.width;
  const row = Math.floor(texel / texWidth);
  const col = texel % texWidth;

  let rows = dirtySpans.get(texture);
  if (!rows) {
    rows = new Map();
    dirtySpans.set(texture, rows);
  }
  const span = rows.get(row);
  if (!span) {
    rows.set(row, { min: col, max: col });
  } else {
    if (col < span.min) span.min = col;
    if (col > span.max) span.max = col;
  }
}

/**
 * Upload pending textures and accumulated dirty spans to the GPU. Called once
 * per frame by the view's main loop, after event processing (which performs
 * the writes) and before rendering.
 */
export function flushBatchTextureUpdates(renderer: WebGLRenderer): void {
  // New textures get their initial full upload right away; writes since
  // creation are part of the image data, so their spans are dropped below.
  // Foreign textures are left for their own view's flush.
  for (const texture of pendingFirstUpload) {
    if (!ownedBy(texture, renderer)) continue;
    renderer.initTexture(texture);
    dirtySpans.delete(texture);
    pendingFirstUpload.delete(texture);
  }

  for (const [texture, rows] of dirtySpans) {
    if (!ownedBy(texture, renderer)) continue;
    const texWidth = texture.image.width;
    for (const [row, span] of rows) {
      texture.addUpdateRange(
        (row * texWidth + span.min) * 4,
        (span.max - span.min + 1) * 4,
      );
    }
    texture.needsUpdate = true;
    dirtySpans.delete(texture);
  }
}

/**
 * Ensure the texture has one physical row block per allocated attribute row,
 * creating or growing it as needed. The planar layout makes growth a plain
 * append: the new data starts with the old unchanged. The new texture does a
 * full first upload on the next flush; the old one is disposed (its pending
 * spans die with it).
 *
 * Once a transition has started, the CPU buffer keeps room for half as many
 * rows again, so the transition rows an evaluation allocates one after
 * another reuse it instead of each copying the whole texture. The texture's
 * view of it is never shorter than the rows written, so the room past the
 * view stays zero.
 */
function ensureTextureRows(state: BatchTextureState): Float32Array {
  const old = state.uniform.value;
  const height = state.groups * state.layout.rows;
  if (old && old.image.height >= height) {
    return old.image.data as Float32Array;
  }

  invariant(state.batchLength > 0);
  const length = state.width * 4 * height;
  const oldData = old?.image.data as Float32Array | undefined;
  let data: Float32Array;
  if (oldData && oldData.buffer.byteLength >= length * 4) {
    data = new Float32Array(oldData.buffer, 0, length);
  } else {
    const rows =
      state.transitions.size !== 0
        ? Math.min(
            Math.max(state.layout.rows, Math.ceil(state.layout.rows * 1.5)),
            Math.max(state.layout.rows, maxAttributeRows(state)),
          )
        : state.layout.rows;
    data = new Float32Array(
      new ArrayBuffer(state.width * 4 * state.groups * rows * 4),
      0,
      length,
    );
    if (oldData) data.set(oldData);
  }
  if (old) old.dispose();
  const texture = createFloatDataTexture(data, state.width, height);
  pendingFirstUpload.add(texture);
  textureOwners.set(texture, state);
  texture.addEventListener("dispose", () => {
    dirtySpans.delete(texture);
    pendingFirstUpload.delete(texture);
  });
  state.uniform.value = texture;
  state.bytesListener?.(textureBytes(state));
  return data;
}

/** Bytes of the texture: its CPU buffer, spare rows included, and the GPU copy. */
function textureBytes(state: BatchTextureState): number {
  const texture = state.uniform.value;
  if (!texture) return 0;
  const data = texture.image.data as Float32Array;
  return (
    data.buffer.byteLength + texture.image.width * texture.image.height * 16
  );
}

/**
 * Tell `listener` the bytes of the material's batch data texture now, when
 * it exists, and whenever they change: on growth, and 0 once the texture is
 * disposed with its last material.
 */
export function setBatchTextureBytesListener(
  material: Material,
  listener: (bytes: number) => void,
): void {
  const state = getBatchTextureState(material);
  if (!state) return;
  state.bytesListener = listener;
  if (state.uniform.value) listener(textureBytes(state));
}

/** Flat float-array index of a batch's texel in an attribute row. */
function texelIndex(
  state: BatchTextureState,
  batchId: number,
  row: number,
): number {
  return batchBaseIndex(state.width, state.groups, batchId, row);
}

const WHITE = new Color(1, 1, 1);
const BLACK = new Color(0, 0, 0);

/** Fixed vec3 default: color → white (multiplier identity), emissive and
 *  outline color → black. */
function vec3Default(key: BatchVec3Key): readonly number[] {
  return key === "color" ? [1, 1, 1] : [0, 0, 0];
}

/** Intensity of a feature given an emissive color but no intensity. */
const EMISSIVE_INTENSITY_DEFAULT = 1;

/**
 * Stored intensity of a feature with no emissive of its own: the shaders draw
 * the material's emissive for it (`nvr_batchEmissive`).
 */
const EMISSIVE_UNSET = -1;

/**
 * Row index of a vec3 attribute, allocating it on first use. Allocation fills
 * components 0-2 with `fill` for every batch. Component 3 belongs to
 * whichever scalar claims it.
 */
function ensureVec3Row(
  state: BatchTextureState,
  key: BatchVec3RowKey,
  fill: readonly number[],
): number {
  const existing = state.layout.getVec3Row(key);
  if (existing != null) return existing;

  const row = state.layout.allocateVec3(key);
  // A vec3 always opens a fresh row, so the texture was just (re)created and
  // does a full first upload — no dirty marking needed for the fill.
  const data = ensureTextureRows(state);
  for (let batchId = 0; batchId < state.batchLength; batchId++) {
    const baseIndex = texelIndex(state, batchId, row);
    data[baseIndex] = fill[0];
    data[baseIndex + 1] = fill[1];
    data[baseIndex + 2] = fill[2];
  }
  stampLayoutDefines(state);
  return row;
}

/** Row of a vec3 attribute, allocated with its fixed default. */
function ensureAttributeRow(state: BatchTextureState, key: BatchVec3Key) {
  return ensureVec3Row(state, key, vec3Default(key));
}

/** Whether one batch has no emissive of its own (see {@link EMISSIVE_UNSET}). */
function isEmissiveUnset(
  state: BatchTextureState,
  batchId: number,
  intensity: BatchSlot,
): boolean {
  const { data } = textureData(state);
  return data[texelIndex(state, batchId, intensity.row) + intensity.comp] < 0;
}

/**
 * Slots for emissive styling. The vec3 row and the intensity scalar are
 * allocated together — the shader folds them into one varying
 * (`emissive × intensity`) in the vertex stage, so both must hold valid
 * per-feature values as soon as either attribute is written. The defaults
 * (black, {@link EMISSIVE_UNSET}) keep the material's emissive for untouched
 * features.
 */
function ensureEmissiveSlots(state: BatchTextureState): {
  row: number;
  intensity: BatchSlot;
} {
  const row = ensureAttributeRow(state, "emissive");
  const intensity =
    state.layout.getScalarSlot("emissiveIntensity") ??
    allocateScalarSlot(state, "emissiveIntensity", EMISSIVE_UNSET);
  return { row, intensity };
}

/**
 * Slots for an outline (a text outline, a sprite's SDF halo): the color row
 * and its opacity, width and blur scalars, allocated together so the fragment
 * shader never mixes a written value with an unbackfilled one. Text backfills
 * the fixed defaults (black, opaque, zero width and blur), which draw no
 * outline; a sprite backfills its material's halo (`defaults.outline`).
 */
function ensureOutlineSlots(
  state: BatchTextureState,
  defaults: Partial<BatchAttributeDefaults> | undefined,
): {
  row: number;
  opacity: BatchSlot;
  width: BatchSlot;
  blur: BatchSlot;
} {
  const [r, g, b, opacity, width, blur] = defaults?.outline ?? [
    0, 0, 0, 1, 0, 0,
  ];
  const row = ensureVec3Row(state, "outlineColor", [r, g, b]);
  const scalar = (key: BatchScalarSlotKey, fallback: number) =>
    state.layout.getScalarSlot(key) ?? allocateScalarSlot(state, key, fallback);
  return {
    row,
    opacity: scalar("outlineOpacity", opacity),
    width: scalar("outlineWidth", width),
    blur: scalar("outlineBlur", blur),
  };
}

/**
 * Allocate a scalar slot and backfill a non-zero default for every batch.
 * The slot may land in an already-uploaded row (a free component of an
 * existing row), so the affected physical rows are marked dirty.
 */
function allocateScalarSlot(
  state: BatchTextureState,
  key: BatchScalarSlotKey,
  fallback: number,
): BatchSlot {
  const slot = state.layout.allocateScalar(key);
  const data = ensureTextureRows(state);
  if (fallback !== 0) {
    for (let batchId = 0; batchId < state.batchLength; batchId++) {
      data[texelIndex(state, batchId, slot.row) + slot.comp] = fallback;
    }
    markRowDirty(state, slot.row);
  }
  stampLayoutDefines(state);
  return slot;
}

/** Mark every texel of an attribute row for upload. */
function markRowDirty(state: BatchTextureState, row: number): void {
  const texture = state.uniform.value;
  invariant(texture);
  for (let group = 0; group < state.groups; group++) {
    const rowBase = (row * state.groups + group) * state.width * 4;
    markTexelDirty(texture, rowBase);
    markTexelDirty(texture, rowBase + (state.width - 1) * 4);
  }
}

/**
 * Write every batch's global pick ID into the internal `pickId` slot, for
 * shaders that resolve the feature per fragment (see `featureIdTexture.ts`).
 */
export function writeBatchPickIds(
  material: Material,
  pickIds: ArrayLike<number>,
): void {
  const state = getBatchTextureState(material);
  invariant(state && state.batchLength === pickIds.length);
  const slot =
    state.layout.getScalarSlot("pickId") ??
    allocateScalarSlot(state, "pickId", 0);
  const { data } = textureData(state);
  for (let batchId = 0; batchId < state.batchLength; batchId++) {
    data[texelIndex(state, batchId, slot.row) + slot.comp] = pickIds[batchId];
  }
  markRowDirty(state, slot.row);
  enableDefine(material, "USE_BATCH_PICK_ID");
}

/** Slot of a scalar attribute, allocating it on first use. */
function ensureScalarSlot(
  state: BatchTextureState,
  key: BatchScalarKey,
): BatchSlot {
  return (
    state.layout.getScalarSlot(key) ??
    allocateScalarSlot(state, key, scalarDefault(key))
  );
}

/**
 * Slot of the packed show/opacity component, allocating it on first use with
 * `packShowOpacity(material.visible, 1)` backfilled for every batch.
 */
function ensureShowOpacitySlot(
  state: BatchTextureState,
  material: Material,
): BatchSlot {
  return (
    state.layout.getScalarSlot("showOpacity") ??
    allocateScalarSlot(
      state,
      "showOpacity",
      packShowOpacity(material.visible ? 1 : 0, 1),
    )
  );
}

/**
 * Slot of the per-feature rotation, and of the packed orientation pair.
 *
 * Both backfill with the **material's** current value (passed in by the mesh
 * as {@link BatchAttributeDefaults}) rather than a fixed constant, because
 * `USE_BATCH_*` is a material-wide define: the moment one feature gets its own
 * value every feature starts reading the slot, so features nobody has styled
 * must already hold what the uniform was giving them. Same reasoning as
 * {@link ensureShowOpacitySlot}.
 */
function ensureRotationSlot(
  state: BatchTextureState,
  defaults: Partial<BatchAttributeDefaults> | undefined,
): BatchSlot {
  return (
    state.layout.getScalarSlot("rotation") ??
    allocateScalarSlot(
      state,
      "rotation",
      defaults?.rotation ?? scalarDefault("rotation"),
    )
  );
}

function ensureOrientationSlot(
  state: BatchTextureState,
  defaults: Partial<BatchAttributeDefaults> | undefined,
): BatchSlot {
  return (
    state.layout.getScalarSlot("orientation") ??
    allocateScalarSlot(
      state,
      "orientation",
      packOrientation(
        defaults?.flatFacing ?? false,
        defaults?.rotateWithCamera ?? true,
        defaults?.spreadGlyphs ?? false,
      ),
    )
  );
}

/** Slot of the per-feature anchor, backfilled like {@link ensureRotationSlot}. */
function ensureAnchorSlot(
  state: BatchTextureState,
  defaults: Partial<BatchAttributeDefaults> | undefined,
): BatchSlot {
  return (
    state.layout.getScalarSlot("anchor") ??
    allocateScalarSlot(
      state,
      "anchor",
      defaults?.anchor ?? scalarDefault("anchor"),
    )
  );
}

/**
 * Slots of the per-feature offset. Both halves are allocated together, so the
 * shader never reads one written component beside an unbackfilled one; they
 * backfill like {@link ensureRotationSlot}.
 */
function ensureOffsetSlots(
  state: BatchTextureState,
  defaults: Partial<BatchAttributeDefaults> | undefined,
): { x: BatchSlot; y: BatchSlot } {
  const x =
    state.layout.getScalarSlot("offsetX") ??
    allocateScalarSlot(state, "offsetX", defaults?.offset?.[0] ?? 0);
  const y =
    state.layout.getScalarSlot("offsetY") ??
    allocateScalarSlot(state, "offsetY", defaults?.offset?.[1] ?? 0);
  return { x, y };
}

/**
 * Whether an attribute's slot has already been allocated on this material.
 *
 * Meshes use this to decide whether a **material**-level change has to be
 * written through to every feature. While no slot exists the shader's uniform
 * is still governing, so there is nothing to reconcile and writing would only
 * allocate a row the layer never needed; once a slot exists every feature
 * reads the texture, so a stale per-feature value would survive the change.
 */
export function hasBatchScalarSlot(
  material: Material,
  key: BatchScalarSlotKey,
): boolean {
  return !!getBatchTextureState(material)?.layout.getScalarSlot(key);
}

export function getBatchDataTexture(
  material: Material,
): DataTexture | undefined {
  return getBatchTextureState(material)?.uniform.value ?? undefined;
}

/**
 * Read one batch's scalar attribute back from the CPU-side texture data.
 * Returns undefined when the slot was never allocated (no write happened) —
 * callers fall back to their material-level default, mirroring the shader.
 */
export function readBatchScalar(
  material: Material,
  batchId: number,
  key: BatchScalarSlotKey,
): number | undefined {
  const state = getBatchTextureState(material);
  const slot = state?.layout.getScalarSlot(key);
  const data = state?.uniform.value?.image.data as Float32Array | undefined;
  if (!state || !slot || !data) return undefined;
  return data[texelIndex(state, batchId, slot.row) + slot.comp];
}

/**
 * Read one batch's vec3 attribute back from the CPU-side texture data into
 * `target`. Returns undefined when the row was never allocated.
 */
export function readBatchVec3(
  material: Material,
  batchId: number,
  key: BatchVec3Key,
  target: Color,
): Color | undefined {
  const state = getBatchTextureState(material);
  const row = state?.layout.getVec3Row(key);
  const data = state?.uniform.value?.image.data as Float32Array | undefined;
  if (!state || row == null || !data) return undefined;
  const base = texelIndex(state, batchId, row);
  return target.setRGB(data[base], data[base + 1], data[base + 2]);
}

/**
 * Read one batch's packed show/opacity back from the CPU-side texture data.
 * Returns undefined when the slot was never allocated.
 */
export function readBatchShowOpacity(
  material: Material,
  batchId: number,
): { show: number; opacity: number } | undefined {
  const state = getBatchTextureState(material);
  const slot = state?.layout.getScalarSlot("showOpacity");
  const data = state?.uniform.value?.image.data as Float32Array | undefined;
  if (!state || !slot || !data) return undefined;
  return unpackShowOpacity(
    data[texelIndex(state, batchId, slot.row) + slot.comp],
  );
}

/** The texture and its CPU-side data. Only valid right after an ensure* call. */
function textureData(state: BatchTextureState): {
  texture: DataTexture;
  data: Float32Array;
} {
  const texture = state.uniform.value;
  invariant(texture);
  return { texture, data: texture.image.data as Float32Array };
}

/**
 * Whether {@link updateBatchAttribute} takes `value` for `attribute` on this
 * mesh type: the value has the attribute's type and the attribute is in the
 * mesh type's capability lists. Allocates and writes nothing.
 */
function acceptsBatchAttribute(
  state: BatchTextureState,
  attribute: BatchedAttributeName,
  value: unknown,
): boolean {
  switch (attribute) {
    case "color":
      return value instanceof Array && state.supportedVec3s.has("color");
    case "show":
      return typeof value === "boolean";
    case "opacity":
      return typeof value === "number";
    case "emissive":
      return value instanceof Array && state.supportedVec3s.has("emissive");
    case "emissiveIntensity":
      return typeof value === "number" && state.supportedVec3s.has("emissive");
    case "flatFacing":
    case "rotateWithCamera":
    case "spreadGlyphs":
      return typeof value === "boolean" && state.supported.has("orientation");
    case "offset":
      return (
        value instanceof Array &&
        state.supported.has("offsetX") &&
        state.supported.has("offsetY")
      );
    case "outline":
      return value instanceof Array && state.supportedVec3s.has("outlineColor");
    case "rotation":
    case "anchor":
    case "height":
    case "extrudedHeight":
    case "lineWidth":
    case "lineBlur":
    case "lineDash":
    case "size":
    case "weight":
      return typeof value === "number" && state.supported.has(attribute);
  }
}

type BatchAttributeValue = number | number[] | boolean;

/**
 * Encodes the value a write gives into a texel component. `current` is what
 * the component holds, and `arg` is the encoder's own parameter.
 */
type Encode<T> = (value: T, current: number, arg: number) => number;

/** `arg` replaces a value that is not finite. */
const finiteOr: Encode<number> = (value, _current, fallback) =>
  Number.isFinite(value) ? value : fallback;

/** The value clamped at 0, or `arg` when it is not finite. */
const nonNegativeOr: Encode<number> = (value, _current, fallback) =>
  Number.isFinite(value) ? Math.max(value, 0) : fallback;

/** Element `arg` of the value, 0 when it is not finite. */
const elementOrZero: Encode<number[]> = (value, _current, index) =>
  Number.isFinite(value[index]) ? value[index] : 0;

/** Element `arg` of the value, 1 when it is not finite. */
const elementOrOne: Encode<number[]> = (value, _current, index) =>
  Number.isFinite(value[index]) ? value[index] : 1;

/** The show bit of the packed show/opacity; the opacity stays. */
const showBit: Encode<boolean> = (show, current) =>
  packShowOpacity(show ? 1 : 0, unpackShowOpacity(current).opacity);

/** The opacity of the packed show/opacity; the show bit stays. */
const opacityPart: Encode<number> = (opacity, current) =>
  packShowOpacity(
    unpackShowOpacity(current).show,
    Number.isFinite(opacity) ? opacity : 1,
  );

/** Place value of each flag in the packed orientation (see {@link packOrientation}). */
const ORIENTATION_PLACE = {
  spreadGlyphs: 4,
  flatFacing: 2,
  rotateWithCamera: 1,
} as const;

/** The flag at place value `arg` of the packed orientation; the others stay. */
const orientationFlag: Encode<boolean> = (flag, current, place) => {
  const flags = unpackOrientation(current);
  return packOrientation(
    place === ORIENTATION_PLACE.flatFacing ? flag : flags.flatFacing,
    place === ORIENTATION_PLACE.rotateWithCamera
      ? flag
      : flags.rotateWithCamera,
    place === ORIENTATION_PLACE.spreadGlyphs ? flag : flags.spreadGlyphs,
  );
};

/** `USE_BATCH_*` define per scalar slot key. */
const SCALAR_USE_DEFINE = Object.fromEntries(
  Object.entries(SCALAR_DEFINE_SUFFIX).map(([key, suffix]) => [
    key,
    `USE_BATCH_${suffix}`,
  ]),
) as Record<BatchScalarSlotKey, string>;

/**
 * Write a vec3 attribute of one batch. A component that is not finite takes
 * `fallback`'s.
 */
function writeVec3(
  state: BatchTextureState,
  batchId: number,
  row: number,
  fallback: Color,
  vec3: number[],
): void {
  const { texture, data } = textureData(state);
  const baseIndex = texelIndex(state, batchId, row);
  const r = Math.fround(Number.isFinite(vec3[0]) ? vec3[0] : fallback.r);
  const g = Math.fround(Number.isFinite(vec3[1]) ? vec3[1] : fallback.g);
  const b = Math.fround(Number.isFinite(vec3[2]) ? vec3[2] : fallback.b);
  // An unchanged value uploads nothing.
  if (
    data[baseIndex] === r &&
    data[baseIndex + 1] === g &&
    data[baseIndex + 2] === b
  ) {
    return;
  }
  data[baseIndex] = r;
  data[baseIndex + 1] = g;
  data[baseIndex + 2] = b;
  markTexelDirty(texture, baseIndex);
}

/** Write one texel component of one batch: `encode(value, current, arg)`. */
function writeSlot<T>(
  state: BatchTextureState,
  batchId: number,
  slot: BatchSlot,
  encode: Encode<T>,
  arg: number,
  value: T,
): void {
  const { texture, data } = textureData(state);
  const baseIndex = texelIndex(state, batchId, slot.row);
  const index = baseIndex + slot.comp;
  const encoded = Math.fround(encode(value, data[index], arg));
  // An unchanged value uploads nothing.
  if (data[index] === encoded) return;
  data[index] = encoded;
  markTexelDirty(texture, baseIndex);
}

/**
 * Allocate the attribute's slots, enable its defines and write the batch's
 * texels. {@link acceptsBatchAttribute} holds for the value.
 */
function writeBatchAttribute(
  state: BatchTextureState,
  material: Material,
  batchId: number,
  attribute: BatchedAttributeName,
  value: BatchAttributeValue,
  defaults: Partial<BatchAttributeDefaults> | undefined,
): void {
  const number = value as number;
  const vec3 = value as number[];
  const flag = value as boolean;
  if (evaluating > 0 && state.transitionKeys.size !== 0) {
    markReceived(state, batchId);
  }

  switch (attribute) {
    case "color": {
      const row = ensureAttributeRow(state, "color");
      enableBatchColor(material);

      // When enabling batchTexture color, set material.color to white
      // so that it acts as a multiplier identity (white * any color = that color)
      if (!batchColorTouched.has(material)) {
        if ("color" in material) {
          (material.color as Color).setHex(0xffffff);
        }
        if ("uniforms" in material && material.uniforms) {
          const uniforms = material.uniforms as Record<string, any>;
          if (uniforms.color?.value) {
            uniforms.color.value.set(0xffffff);
          }
        }
        batchColorTouched.add(material);
      }

      writeVec3(state, batchId, row, WHITE, vec3);
      return;
    }
    case "show": {
      const slot = ensureShowOpacitySlot(state, material);
      enableDefine(material, "USE_BATCH_SHOW_OPACITY");
      writeSlot(state, batchId, slot, showBit, 0, flag);
      return;
    }
    case "opacity": {
      const slot = ensureShowOpacitySlot(state, material);
      enableDefine(material, "USE_BATCH_SHOW_OPACITY");
      writeSlot(state, batchId, slot, opacityPart, 0, number);
      return;
    }
    case "emissive": {
      const { row, intensity } = ensureEmissiveSlots(state);
      enableDefine(material, "USE_BATCH_EMISSIVE");
      // The black fallback matters: a NaN texel would poison the HDR emissive
      // G-buffer and grow through the bloom mip chain.
      writeVec3(state, batchId, row, BLACK, vec3);
      if (isEmissiveUnset(state, batchId, intensity)) {
        writeSlot(
          state,
          batchId,
          intensity,
          finiteOr,
          1,
          EMISSIVE_INTENSITY_DEFAULT,
        );
      }
      return;
    }
    case "emissiveIntensity": {
      const { intensity } = ensureEmissiveSlots(state);
      enableDefine(material, "USE_BATCH_EMISSIVE");
      // Not negative, which marks a feature without an emissive of its own.
      writeSlot(state, batchId, intensity, nonNegativeOr, 1, number);
      return;
    }
    case "flatFacing":
    case "rotateWithCamera":
    case "spreadGlyphs": {
      const slot = ensureOrientationSlot(state, defaults);
      enableDefine(material, "USE_BATCH_ORIENTATION");
      writeSlot(
        state,
        batchId,
        slot,
        orientationFlag,
        ORIENTATION_PLACE[attribute],
        flag,
      );
      return;
    }
    case "rotation": {
      const slot = ensureRotationSlot(state, defaults);
      enableDefine(material, "USE_BATCH_ROTATION");
      writeSlot(state, batchId, slot, finiteOr, 0, number);
      return;
    }
    case "anchor": {
      const slot = ensureAnchorSlot(state, defaults);
      enableDefine(material, "USE_BATCH_ANCHOR");
      writeSlot(
        state,
        batchId,
        slot,
        finiteOr,
        scalarDefault("anchor"),
        number,
      );
      return;
    }
    case "offset": {
      const { x, y } = ensureOffsetSlots(state, defaults);
      enableDefine(material, "USE_BATCH_OFFSET");
      writeSlot(state, batchId, x, elementOrZero, 0, vec3);
      writeSlot(state, batchId, y, elementOrZero, 1, vec3);
      return;
    }
    case "outline": {
      const slots = ensureOutlineSlots(state, defaults);
      enableDefine(material, "USE_BATCH_OUTLINE");
      writeVec3(state, batchId, slots.row, BLACK, vec3);
      for (const [slot, encode, index] of [
        [slots.opacity, elementOrOne, 3],
        [slots.width, elementOrZero, 4],
        [slots.blur, elementOrZero, 5],
      ] as const) {
        writeSlot(state, batchId, slot, encode, index, vec3);
      }
      return;
    }
    case "height":
    case "extrudedHeight":
    case "lineWidth":
    case "lineBlur":
    case "lineDash":
    case "size":
    case "weight": {
      const slot = ensureScalarSlot(state, attribute);
      enableDefine(material, SCALAR_USE_DEFINE[attribute]);
      writeSlot(
        state,
        batchId,
        slot,
        finiteOr,
        scalarDefault(attribute),
        number,
      );
      return;
    }
  }
}

/** The transition a write of each attribute ends: it applies at once. */
const TRANSITION_KEY: Partial<
  Record<BatchedAttributeName, BatchTransitionKey>
> = {
  color: "color",
  show: "show",
  opacity: "opacity",
  emissive: "emissive",
  emissiveIntensity: "emissiveIntensity",
  height: "height",
  extrudedHeight: "extrudedHeight",
  lineWidth: "lineWidth",
};

/**
 * Write one attribute of one batch into the material's batch data texture.
 * Returns whether the write actually landed — callers must not stamp any
 * batch define or enhancer flag for a rejected write (wrong value type,
 * unsupported attribute, or no texture yet). A rejected write allocates
 * nothing and enables no define.
 *
 * `defaults` carries the material-level values of uniform-backed attributes;
 * it is only read when this write is the one that allocates the slot (see
 * {@link BatchAttributeDefaults}).
 *
 * The value applies at once, ending a transition of the attribute.
 */
export function updateBatchAttribute(
  material: Material,
  batchId: number,
  attribute: BatchedAttributeName,
  value: BatchAttributeValue,
  defaults?: Partial<BatchAttributeDefaults>,
): boolean {
  const state = getBatchTextureState(material);
  // Without a known batchLength the texture cannot exist yet; nothing to write.
  if (!state || state.batchLength === 0) return false;
  // Out-of-range ids would land in another feature's texels.
  if (batchId < 0 || batchId >= state.batchLength) return false;
  if (!acceptsBatchAttribute(state, attribute, value)) return false;

  writeBatchAttribute(state, material, batchId, attribute, value, defaults);
  if (state.transitions.size !== 0) {
    const key = TRANSITION_KEY[attribute];
    if (key && state.transitions.has(key)) endTransition(state, batchId, key);
  }
  return true;
}

function markReceived(state: BatchTextureState, batchId: number): void {
  let bits = state.received;
  if (!bits) {
    bits = new Uint8Array(Math.ceil(state.batchLength / 8));
    state.received = bits;
  }
  bits[batchId >> 3] |= 1 << (batchId & 7);
}

/** Whether an evaluation has given one batch a value. */
function hasReceived(state: BatchTextureState, batchId: number): boolean {
  const bits = state.received;
  return (
    bits !== undefined && (bits[batchId >> 3] & (1 << (batchId & 7))) !== 0
  );
}

/** Whether the batch data texture of `material` can blend `key`. */
export function canBlendBatchTransition(
  material: Material,
  key: BatchTransitionKey,
): boolean {
  return getBatchTextureState(material)?.transitionKeys.has(key) ?? false;
}

/** How many `writeEvaluatedBatchValues` calls are running. */
let evaluating = 0;

/**
 * Runs `write`, whose writes store evaluated values: each batch a write lands
 * on no longer enters. Writes outside it mark nothing, so a mesh writing its
 * material's values through to every batch leaves its unevaluated features
 * entering, and a value the mesh type rejects marks nothing either.
 */
export function writeEvaluatedBatchValues(write: () => void): void {
  evaluating++;
  try {
    write();
  } finally {
    evaluating--;
  }
}

/**
 * Whether one batch has an emissive of its own. One without draws the
 * material's emissive, which the texture does not hold.
 * @internal
 */
export function hasOwnBatchEmissive(
  material: Material,
  batchId: number,
): boolean {
  const state = getBatchTextureState(material);
  const intensity = state?.layout.getScalarSlot("emissiveIntensity");
  if (!state || !intensity || !state.uniform.value) return false;
  if (batchId < 0 || batchId >= state.batchLength) return false;
  return !isEmissiveUnset(state, batchId, intensity);
}

/** Whether an evaluation has given one batch a value. */
export function hasBatchReceived(material: Material, batchId: number): boolean {
  const state = getBatchTextureState(material);
  return state !== undefined && hasReceived(state, batchId);
}

/** Stored start of a timing that has ended: before any clock value. */
const ENDED = -3e38;

/**
 * Stored start of a timing held until its mesh draws the feature: after any
 * clock value, so the shaders show its start value, and skipped by the span.
 */
const HELD = 3e38;

/**
 * How far the clock may run from the epoch before the next transition moves
 * the epoch, in milliseconds. float32 keeps start times this
 * far apart to well under a millisecond.
 */
const EPOCH_SPAN = 60 * 60 * 1000;

/** Layout key of each transition key's timing row. */
const TIMING_KEY = Object.fromEntries(
  BATCH_TRANSITION_KEYS.map((key) => [key, `${key}Timing`]),
) as Record<BatchTransitionKey, BatchTransitionVec3Key>;

/** Layout key of each transition key's start value: a vec3 row for a color. */
const FROM_KEY = Object.fromEntries(
  BATCH_TRANSITION_KEYS.map((key) => [key, `${key}From`]),
) as Record<
  BatchTransitionKey,
  BatchTransitionVec3Key | BatchTransitionScalarKey
>;

/** Components of each transition key's value (see {@link BatchTransitionValue}). */
const VALUE_SIZE: Record<BatchTransitionKey, number> = {
  color: 3,
  emissive: 3,
  emissiveIntensity: 1,
  height: 1,
  extrudedHeight: 1,
  lineWidth: 1,
  show: 1,
  opacity: 1,
};

// Values of the transition being written; nothing keeps them past a call.
const scratchTo = [0, 0, 0];
const scratchFrom = [0, 0, 0];
const scratchTarget = [0, 0, 0];

/** States with a transition that has not ended. */
const runningStates = new Set<BatchTextureState>();

/**
 * Running states with a transition ended or replaced by a write: their
 * `transitionStart` and `transitionEnd` may differ from what their timing
 * rows hold.
 */
const staleEnds = new Set<BatchTextureState>();

/** Timing of a transition. Times are in milliseconds on the `performance.now()` clock. */
export type BatchTransitionTiming = {
  /** When the blend starts. */
  start: number;
  duration: number;
  easing: Easing;
};

/**
 * Components of a transition key's value: rgb for `color` and `emissive`, one
 * number otherwise (`show` as 0 or 1).
 */
export type BatchTransitionValue = readonly (number | undefined)[];

/** Where a transition starts (see {@link updateBatchTransition}). */
export type BatchTransitionStart = {
  /** Components the blend starts from, whatever the feature shows. */
  from: BatchTransitionValue | undefined;
  /** Start the blend even towards the target the feature already has. */
  restart: boolean;
  /** The value the blend starts from when the feature enters. */
  enter: BatchTransitionValue;
  /** Whether the feature enters, besides by receiving its first value. */
  entering: boolean;
  /** Whether the feature is hidden once this value applies. */
  hidden: boolean;
};

/**
 * Writes into `out` the value of `key` a feature no write has set is drawn
 * with, as the batch data texture stores it; a feature counts as shown. For
 * the emissive keys, which a feature without a value of its own draws from
 * the material, it is black at intensity 1.
 * @internal
 */
export function batchTransitionDefault(
  key: BatchTransitionKey,
  out: number[],
): void {
  switch (key) {
    case "color":
    case "emissive": {
      const fill = vec3Default(key);
      out[0] = fill[0];
      out[1] = fill[1];
      out[2] = fill[2];
      return;
    }
    case "emissiveIntensity":
      out[0] = EMISSIVE_INTENSITY_DEFAULT;
      return;
    case "show":
    case "opacity":
      out[0] = 1;
      return;
    case "height":
    case "extrudedHeight":
    case "lineWidth":
      out[0] = scalarDefault(key);
  }
}

function isVec3Key(key: BatchTransitionKey): key is "color" | "emissive" {
  return key === "color" || key === "emissive";
}

/** Whether a key's target is a component of the packed `showOpacity` slot. */
function isPacked(key: BatchTransitionKey): key is "show" | "opacity" {
  return key === "show" || key === "opacity";
}

/** At least as many attribute rows as the mesh type can allocate. */
function maxAttributeRows(state: BatchTextureState): number {
  let vec3s = state.supportedVec3s.size;
  // showOpacity is supported by every mesh type.
  let scalars = state.supported.size + 1;
  if (state.supportedVec3s.has("emissive")) scalars += 1;
  if (state.supportedVec3s.has("outlineColor")) scalars += 3;
  for (const key of state.transitionKeys) {
    // The timing row, and the start value.
    vec3s += isVec3Key(key) ? 2 : 1;
    if (!isVec3Key(key)) scalars += 1;
  }
  return vec3s + Math.ceil(scalars / 4);
}

/** States whose transitions were refused for the device's texture size. */
const oversized = new WeakSet<BatchTextureState>();

/**
 * Whether the texture fits the device with every transition row the mesh type
 * can allocate. Checked before the first transition, so that a row allocated
 * by a later one always fits.
 */
function transitionsFit(state: BatchTextureState): boolean {
  if (state.transitions.size !== 0) return true;
  const max = state.renderer?.capabilities.maxTextureSize;
  const rows = state.groups * maxAttributeRows(state);
  if (max === undefined || rows <= max) return true;
  if (!oversized.has(state)) {
    oversized.add(state);
    console.error(
      `Transitions can need a batch data texture of ${rows} rows, over the device limit of ${max}; values apply at once instead.`,
    );
  }
  return false;
}

/** Where a key's target value lives, allocating it on first use. */
function ensureTargetSlot(
  state: BatchTextureState,
  material: Material,
  key: BatchTransitionKey,
): BatchSlot {
  switch (key) {
    case "color":
      return { row: ensureAttributeRow(state, "color"), comp: 0 };
    case "emissive":
      return { row: ensureEmissiveSlots(state).row, comp: 0 };
    case "emissiveIntensity":
      return ensureEmissiveSlots(state).intensity;
    case "show":
    case "opacity":
      return ensureShowOpacitySlot(state, material);
    case "height":
    case "extrudedHeight":
    case "lineWidth":
      return ensureScalarSlot(state, key);
  }
}

/** Slots of a key's transition: the timing row and the value it starts from. */
function ensureTransitionSlots(
  state: BatchTextureState,
  key: BatchTransitionKey,
): { timing: number; from: BatchSlot } {
  // Registered before its rows are allocated, so that they reserve room for
  // the next ones.
  const added = !state.transitions.has(key);
  if (added) state.transitions.add(key);
  const timing =
    state.layout.getVec3Row(TIMING_KEY[key]) ??
    ensureVec3Row(state, TIMING_KEY[key], [ENDED, 0, 0]);
  const from = isVec3Key(key)
    ? {
        row: ensureVec3Row(
          state,
          FROM_KEY[key] as BatchTransitionVec3Key,
          [0, 0, 0],
        ),
        comp: 0,
      }
    : (state.layout.getScalarSlot(FROM_KEY[key] as BatchTransitionScalarKey) ??
      allocateScalarSlot(state, FROM_KEY[key] as BatchTransitionScalarKey, 0));
  if (added) stampLayoutDefines(state);
  return { timing, from };
}

/**
 * Read a value of `key` stored at `slot` into `out`. `target` tells the
 * target slot, which packs `show` and `opacity`, from a start value slot.
 */
function readValue(
  state: BatchTextureState,
  data: Float32Array,
  batchId: number,
  key: BatchTransitionKey,
  slot: BatchSlot,
  target: boolean,
  out: number[],
): void {
  const base = texelIndex(state, batchId, slot.row);
  if (isVec3Key(key)) {
    out[0] = data[base];
    out[1] = data[base + 1];
    out[2] = data[base + 2];
  } else if (target && isPacked(key)) {
    out[0] = unpackShowOpacity(data[base + slot.comp])[key];
  } else {
    out[0] = data[base + slot.comp];
  }
}

/** Write a start value of `key` to `slot`. */
function writeFrom(
  state: BatchTextureState,
  data: Float32Array,
  batchId: number,
  key: BatchTransitionKey,
  slot: BatchSlot,
  value: readonly number[],
): void {
  const base = texelIndex(state, batchId, slot.row);
  if (isVec3Key(key)) {
    data[base] = value[0];
    data[base + 1] = value[1];
    data[base + 2] = value[2];
  } else {
    data[base + slot.comp] = value[0];
  }
  markTexelDirty(textureData(state).texture, base);
}

/** Whether `value` is the target `target` holds, as stored. */
function holds(
  state: BatchTextureState,
  data: Float32Array,
  batchId: number,
  key: BatchTransitionKey,
  target: BatchSlot,
  value: readonly number[],
): boolean {
  const base = texelIndex(state, batchId, target.row);
  if (isVec3Key(key)) {
    return (
      data[base] === Math.fround(value[0]) &&
      data[base + 1] === Math.fround(value[1]) &&
      data[base + 2] === Math.fround(value[2])
    );
  }
  const stored = data[base + target.comp];
  if (key === "show") return stored > 0 === value[0] > 0.5;
  if (key === "opacity") {
    return (
      stored === Math.fround(packShowOpacity(stored > 0 ? 1 : 0, value[0]))
    );
  }
  return stored === Math.fround(value[0]);
}

/**
 * The value of `key` the shaders show at `now`, into `out`: the mirror of the
 * blends in `batch_texture_pars.glsl` and `batch_texture_vertex.glsl`.
 */
function shownValue(
  state: BatchTextureState,
  data: Float32Array,
  batchId: number,
  key: BatchTransitionKey,
  target: BatchSlot,
  slots: { timing: number; from: BatchSlot },
  now: number,
  out: number[],
): void {
  const to = scratchTarget;
  readValue(state, data, batchId, key, target, true, to);
  readValue(state, data, batchId, key, slots.from, false, out);

  const base = texelIndex(state, batchId, slots.timing);
  const start = data[base] + state.epoch;
  const duration = data[base + 1];

  if (key === "show") {
    // Shown from the start of the blend when it shows the feature, until its
    // end when it hides it.
    if (now >= (to[0] > 0.5 ? start : start + duration)) out[0] = to[0];
    return;
  }
  const linear =
    duration > 0
      ? Math.min(Math.max((now - start) / duration, 0), 1)
      : now >= start
        ? 1
        : 0;
  const t = easeById(data[base + 2], linear);

  if (key === "lineWidth" && (out[0] < 0 || to[0] < 0)) {
    // A negative width stands for the material's, which cannot be blended.
    if (linear > 0) out[0] = to[0];
  } else {
    for (let i = 0; i < VALUE_SIZE[key]; i++) out[i] += (to[i] - out[i]) * t;
  }
}

/** Write one batch's timing: start (from the epoch), duration and easing id. */
function writeTiming(
  state: BatchTextureState,
  data: Float32Array,
  batchId: number,
  row: number,
  start: number,
  duration: number,
  easing: number,
): void {
  const base = texelIndex(state, batchId, row);
  data[base] = start;
  data[base + 1] = duration;
  data[base + 2] = easing;
  markTexelDirty(textureData(state).texture, base);
}

/** End the transition of `key` on one batch: its target shows from now on. */
function endTransition(
  state: BatchTextureState,
  batchId: number,
  key: BatchTransitionKey,
): void {
  const row = state.layout.getVec3Row(TIMING_KEY[key]);
  invariant(row != null);
  const { data } = textureData(state);
  const base = texelIndex(state, batchId, row);
  if (data[base] === Math.fround(ENDED)) return;
  writeTiming(state, data, batchId, row, ENDED, 0, 0);
  if (runningStates.has(state)) staleEnds.add(state);
}

/**
 * Set `transitionStart` and `transitionEnd` of `state` to the earliest start
 * and the latest end of the transitions its timing rows hold that have not
 * ended by `time`, on the shaders' clock.
 */
function updateTransitionSpan(state: BatchTextureState, time: number): void {
  const { data } = textureData(state);
  let start = Infinity;
  let end = -Infinity;
  for (const key of state.transitions) {
    const row = state.layout.getVec3Row(TIMING_KEY[key]);
    invariant(row != null);
    for (let batchId = 0; batchId < state.batchLength; batchId++) {
      const index = texelIndex(state, batchId, row);
      if (data[index] === Math.fround(HELD)) continue;
      // Also skips ENDED, and a transition that ended by itself, which keeps
      // its timing.
      const ends = data[index] + data[index + 1];
      if (ends < time) continue;
      start = Math.min(start, data[index]);
      end = Math.max(end, ends);
    }
  }
  state.transitionStart = start + state.epoch;
  state.transitionEnd = end + state.epoch;
}

/**
 * Before the first transition of a state, start its epoch at `now`. Once the
 * clock has run {@link EPOCH_SPAN} from it, move it to `now`, shifting the
 * stored start times and the shaders' clock along.
 */
function updateEpoch(state: BatchTextureState, now: number): void {
  if (state.transitions.size === 0) {
    state.epoch = now;
    return;
  }
  if (now - state.epoch < EPOCH_SPAN) return;
  const shift = now - state.epoch;
  const { data } = textureData(state);
  for (const key of state.transitions) {
    const row = state.layout.getVec3Row(TIMING_KEY[key]);
    invariant(row != null);
    for (let batchId = 0; batchId < state.batchLength; batchId++) {
      const index = texelIndex(state, batchId, row);
      if (
        data[index] !== Math.fround(ENDED) &&
        data[index] !== Math.fround(HELD)
      ) {
        data[index] -= shift;
      }
    }
    markRowDirty(state, row);
  }
  state.epoch = now;
  state.transitionTime.value = 0;
}

/**
 * Start a transition of one batch's `key` towards `to`. A component of `to`
 * left undefined keeps its target. Each component starts from `start.from`
 * where it is finite; otherwise from `start.enter` when the feature enters,
 * that is when `start.entering` is set or no write has given the feature a
 * value of any attribute yet; otherwise, and for a component of `to` left
 * undefined, from the value shown at `now`.
 *
 * A `to` equal to the target starts nothing unless the feature enters or
 * `start.restart` is set, and a start equal to `to` applies it at once, as
 * does a feature entering hidden (`start.hidden`, or a `show` towards
 * hidden). Returns whether anything was written.
 * Like {@link updateBatchAttribute}, it writes nothing on a mesh type that
 * cannot take the key or blend.
 */
export function updateBatchTransition(
  material: Material,
  batchId: number,
  key: BatchTransitionKey,
  to: BatchTransitionValue,
  start: BatchTransitionStart,
  timing: BatchTransitionTiming,
  now: number,
): boolean {
  const state = getBatchTextureState(material);
  if (!state || state.batchLength === 0) return false;
  if (batchId < 0 || batchId >= state.batchLength) return false;
  if (!state.transitionKeys.has(key)) return false;

  const target = ensureTargetSlot(state, material, key);
  const size = VALUE_SIZE[key];
  const resolvedTo = scratchTo;
  readValue(
    state,
    textureData(state).data,
    batchId,
    key,
    target,
    true,
    resolvedTo,
  );
  for (let i = 0; i < size; i++) resolvedTo[i] = to[i] ?? resolvedTo[i];
  if (!transitionsFit(state)) {
    writeTarget(state, material, batchId, key, resolvedTo);
    return true;
  }

  updateEpoch(state, now);
  const slots = ensureTransitionSlots(state, key);
  const { data } = textureData(state);
  const { from, enter } = start;
  const enters = start.entering || !hasReceived(state, batchId);

  if (!start.restart && !enters) {
    if (holds(state, data, batchId, key, target, resolvedTo)) {
      // A target equal to the backfill, or written through another material
      // sharing the state, still needs this material's receiver define and
      // the side effects of a write.
      if (receivesTarget(material, key)) return false;
      writeTarget(state, material, batchId, key, resolvedTo);
      return true;
    }
  }

  const resolvedFrom = scratchFrom;
  let shown = false;
  for (let i = 0; i < size && !shown; i++) {
    shown =
      !Number.isFinite(from?.[i]) &&
      (!enters || to[i] === undefined || !Number.isFinite(enter[i]));
  }
  if (shown) {
    shownValue(state, data, batchId, key, target, slots, now, resolvedFrom);
  }
  for (let i = 0; i < size; i++) {
    const value = from?.[i];
    if (value !== undefined && Number.isFinite(value)) {
      resolvedFrom[i] = value;
    } else if (enters && to[i] !== undefined) {
      const value = enter[i];
      if (value !== undefined && Number.isFinite(value))
        resolvedFrom[i] = value;
    }
  }

  writeTarget(state, material, batchId, key, resolvedTo);
  if (
    (enters && (start.hidden || (key === "show" && resolvedTo[0] <= 0))) ||
    holds(state, data, batchId, key, target, resolvedFrom)
  ) {
    // Nothing to blend.
    endTransition(state, batchId, key);
    return true;
  }
  writeFrom(state, data, batchId, key, slots.from, resolvedFrom);
  // A timing that is not finite applies at once.
  const startsAt = Number.isFinite(timing.start) ? timing.start : now;
  const duration = Number.isFinite(timing.duration)
    ? Math.max(timing.duration, 0)
    : 0;
  const timingBase = texelIndex(state, batchId, slots.timing);
  // Replacing a transition that ends later moves the latest end back, and
  // replacing one a waiting state starts with may move its start forward.
  if (
    runningStates.has(state) &&
    data[timingBase] !== Math.fround(ENDED) &&
    (data[timingBase] + data[timingBase + 1] >
      Math.fround(startsAt - state.epoch) + duration ||
      (!state.transitionTicked &&
        data[timingBase] < Math.fround(startsAt - state.epoch)))
  ) {
    staleEnds.add(state);
  }
  writeTiming(
    state,
    data,
    batchId,
    slots.timing,
    startsAt - state.epoch,
    duration,
    EASINGS.indexOf(timing.easing),
  );

  state.transitionStart = Math.min(state.transitionStart, startsAt);
  state.transitionEnd = Math.max(state.transitionEnd, startsAt + duration);
  state.transitionTime.value = now - state.epoch;
  runningStates.add(state);
  return true;
}

/**
 * Hold the transition of one batch's `key` until {@link releaseBatchTransition}:
 * the shaders show its start value, and it neither runs nor counts towards
 * the span the listener hears about. For a mesh that draws a feature only once
 * the CPU has prepared it. A transition that has ended holds nothing.
 * @internal
 */
export function holdBatchTransition(
  material: Material,
  batchId: number,
  key: BatchTransitionKey,
): void {
  const state = getBatchTextureState(material);
  if (!state || !state.transitions.has(key)) return;
  if (batchId < 0 || batchId >= state.batchLength) return;
  const { data } = textureData(state);
  const row = state.layout.getVec3Row(TIMING_KEY[key]);
  invariant(row != null);
  const base = texelIndex(state, batchId, row);
  if (data[base] === Math.fround(ENDED)) return;
  writeTiming(state, data, batchId, row, HELD, data[base + 1], data[base + 2]);
  // The next tick leaves it out of the span, once for every hold since.
  if (runningStates.has(state)) staleEnds.add(state);
}

/**
 * Start a transition {@link holdBatchTransition} holds at `start`. One that a
 * write has ended or replaced since is left as it is.
 * @internal
 */
export function releaseBatchTransition(
  material: Material,
  batchId: number,
  key: BatchTransitionKey,
  start: number,
  now: number,
): void {
  const state = getBatchTextureState(material);
  if (!state || !state.transitions.has(key)) return;
  if (batchId < 0 || batchId >= state.batchLength) return;
  const { data } = textureData(state);
  const row = state.layout.getVec3Row(TIMING_KEY[key]);
  invariant(row != null);
  const base = texelIndex(state, batchId, row);
  if (data[base] !== Math.fround(HELD)) return;
  updateEpoch(state, now);
  const duration = data[base + 1];
  writeTiming(
    state,
    data,
    batchId,
    row,
    start - state.epoch,
    duration,
    data[base + 2],
  );
  state.transitionStart = Math.min(state.transitionStart, start);
  state.transitionEnd = Math.max(state.transitionEnd, start + duration);
  state.transitionTime.value = now - state.epoch;
  runningStates.add(state);
}

/** Whether `material` has the define that reads the target of `key`. */
function receivesTarget(material: Material, key: BatchTransitionKey): boolean {
  const defines = material.userData.defines;
  switch (key) {
    case "color":
      return !!defines?.USE_BATCH_COLOR;
    case "show":
    case "opacity":
      return !!defines?.USE_BATCH_SHOW_OPACITY;
    case "emissive":
    case "emissiveIntensity":
      return !!defines?.USE_BATCH_EMISSIVE;
    case "height":
    case "extrudedHeight":
    case "lineWidth":
      return !!defines?.[SCALAR_USE_DEFINE[key]];
  }
}

/** Write the target of a transition through the attribute's own write. */
function writeTarget(
  state: BatchTextureState,
  material: Material,
  batchId: number,
  key: BatchTransitionKey,
  value: readonly number[],
): void {
  switch (key) {
    case "color":
    case "emissive":
      writeBatchAttribute(state, material, batchId, key, [...value], undefined);
      return;
    case "show":
      writeBatchAttribute(
        state,
        material,
        batchId,
        "show",
        value[0] > 0.5,
        undefined,
      );
      return;
    case "opacity":
    case "emissiveIntensity":
    case "height":
    case "extrudedHeight":
    case "lineWidth":
      writeBatchAttribute(state, material, batchId, key, value[0], undefined);
  }
}

/** What a mesh hears about the transitions of its batch data texture. */
export type BatchTransitionListener = {
  /** On the first view frame a transition of the texture runs in. */
  start: () => void;
  /** On every view frame a transition runs in, the last one included. */
  frame: () => void;
  /** After the frame the last transition ends in. */
  end: () => void;
};

export function setBatchTransitionListener(
  material: Material,
  listener: BatchTransitionListener,
): void {
  const state = getBatchTextureState(material);
  if (state) state.transitionListener = listener;
}

/**
 * Whether one batch is shown at `now`: by its show value, or between the two
 * ends of a show transition, by the rule of the shader. A material without
 * per-feature visibility shows every batch.
 */
export function isBatchShown(
  material: Material,
  batchId: number,
  now: number,
): boolean {
  const state = getBatchTextureState(material);
  const target = state?.layout.getScalarSlot("showOpacity");
  if (!state || !target) return true;
  const { data } = textureData(state);
  const shown = scratchFrom;
  if (state.transitions.has("show")) {
    const slots = ensureTransitionSlots(state, "show");
    shownValue(state, data, batchId, "show", target, slots, now, shown);
  } else {
    readValue(state, data, batchId, "show", target, true, shown);
  }
  return shown[0] > 0.5;
}

/**
 * The shaders' clock of `state` at `now`, never back past the value a
 * transition started during the frame set it to.
 */
function clock(state: BatchTextureState, now: number): number {
  return Math.max(now - state.epoch, state.transitionTime.value);
}

/** Drop a running state, telling its listener when its transitions ran. */
function stopState(state: BatchTextureState): void {
  runningStates.delete(state);
  staleEnds.delete(state);
  const ticked = state.transitionTicked;
  state.transitionTicked = false;
  state.transitionStart = Infinity;
  state.transitionEnd = -Infinity;
  if (ticked) state.transitionListener?.end();
}

/**
 * Advance the transition clock of every running state of `renderer`'s view to
 * `now` and tell their listeners. Called once per frame by the view's main
 * loop, before it decides whether to render. Returns whether a transition ran
 * this frame.
 */
export function tickBatchTransitions(
  renderer: WebGLRenderer,
  now: number,
): boolean {
  let ran = false;
  for (const state of runningStates) {
    if (state.renderer !== undefined && state.renderer !== renderer) continue;
    const listener = state.transitionListener;
    // Its last material was disposed.
    if (!state.uniform.value) {
      stopState(state);
      continue;
    }
    if (staleEnds.delete(state)) {
      updateTransitionSpan(state, clock(state, now));
      // Every transition ended, by a write or by itself since the last
      // frame, which has to show its end.
      if (state.transitionEnd === -Infinity) {
        state.transitionTime.value = clock(state, now);
        listener?.frame();
        stopState(state);
        ran = true;
        continue;
      }
    }
    // Nothing moves before the first transition starts.
    if (state.epoch + clock(state, now) < state.transitionStart) continue;
    if (!state.transitionTicked) {
      state.transitionTicked = true;
      listener?.start();
    }
    state.transitionTime.value = clock(state, now);
    listener?.frame();
    if (state.epoch + state.transitionTime.value >= state.transitionEnd) {
      stopState(state);
    }
    ran = true;
  }
  return ran;
}

/**
 * Stop the running transitions of `renderer`'s view, which is disposed and
 * ticks no more, telling the listeners of those that ran. A listener that
 * throws is logged, so the view's disposal still completes.
 */
export function releaseBatchTransitions(renderer: WebGLRenderer): void {
  for (const state of runningStates) {
    if (state.renderer !== renderer) continue;
    try {
      stopState(state);
    } catch (error) {
      console.error("A transition listener failed on dispose:", error);
    }
  }
}
