import type { DataTexture } from "three";

/** Attributes writable through `updateBatchAttribute`. */
export const BATCHED_ATTRIBUTE_NAMES = [
  "color",
  "show",
  "opacity",
  "height",
  "extrudedHeight",
  "lineWidth",
  "lineBlur",
  "lineDash",
  "size",
  "rotation",
  "flatFacing",
  "rotateWithCamera",
  "spreadGlyphs",
  "emissive",
  "emissiveIntensity",
  /** `anchorCode` of the sprite's anchor (see `material/anchor.ts`). */
  "anchor",
  /** `[x, y]`, x right and y down, in the unit of the sprite's size. */
  "offset",
  /**
   * Text only: `[r, g, b, opacity, width, blur]`, width and blur in 1/64 em.
   */
  "outline",
  /** Heatmap only: how much a point adds to the density. */
  "weight",
] as const;

export type BatchedAttributeName = (typeof BATCHED_ATTRIBUTE_NAMES)[number];

/**
 * Material-level values the mesh passes to `updateBatchAttribute`, used to
 * backfill a slot for every feature when that slot is first allocated.
 *
 * Only attributes whose material value lives in a shader uniform need one:
 * `USE_BATCH_*` is a material-wide define, so the moment one feature gets its
 * own value every feature starts reading the slot, and features nobody styled
 * must already hold what the uniform was giving them. Attributes left out fall
 * back to the fixed defaults in `core.ts`.
 */
export type BatchAttributeDefaults = {
  /** Radians, clockwise seen from the front. */
  rotation: number;
  flatFacing: boolean;
  rotateWithCamera: boolean;
  /** Text only. */
  spreadGlyphs?: boolean;
  /** Sprites only: `anchorCode` of the material's anchor. */
  anchor?: number;
  /** Sprites only: the material's offset. */
  offset?: readonly [number, number];
  /** Sprites only: the material's SDF halo as written to the `outline`
   *  slots: linear RGB, opacity, width and blur. */
  outline?: readonly [number, number, number, number, number, number];
};

/** vec3 attributes: three components of a row (component 3 stays scalar-poolable). */
export const BATCH_VEC3_KEYS = ["color", "emissive", "outlineColor"] as const;

export type BatchVec3Key = (typeof BATCH_VEC3_KEYS)[number];

/**
 * Attributes that can transition. `show` and `opacity` share the packed
 * `showOpacity` target slot, each with its own timing and start value.
 */
export const BATCH_TRANSITION_KEYS = [
  "color",
  "emissive",
  "emissiveIntensity",
  "height",
  "extrudedHeight",
  "lineWidth",
  "show",
  "opacity",
] as const;

export type BatchTransitionKey = (typeof BATCH_TRANSITION_KEYS)[number];

/**
 * vec3 rows of transitions: the value a color transition starts from, and the
 * `(start, duration, easing)` timing of every transition key.
 */
export type BatchTransitionVec3Key =
  "colorFrom" | "emissiveFrom" | `${BatchTransitionKey}Timing`;

/** Scalar slots holding the value a scalar transition starts from. */
export type BatchTransitionScalarKey = `${Exclude<
  BatchTransitionKey,
  "color" | "emissive"
>}From`;

/** Every vec3 row key of the layout. */
export type BatchVec3RowKey = BatchVec3Key | BatchTransitionVec3Key;

/** Scalar attributes, one texel component each. */
export const BATCH_SCALAR_KEYS = [
  "height",
  "extrudedHeight",
  "lineWidth",
  "lineBlur",
  /** Row of the feature's dash pattern in the view's `LineDashAtlas`. */
  "lineDash",
  "size",
  "rotation",
  /**
   * Packed orientation: `facing`, `rotateWithCamera` and (text only)
   * `spreadGlyphs` share one component (see `packOrientation`). It is a slot key rather than a public attribute
   * — callers write the two booleans by name — but it lives here so a mesh
   * type can declare support for it, which gates allocation to the shaders
   * that actually declare receivers.
   */
  "orientation",
  /** Packed anchor, `anchorCode` in `material/anchor.ts`. */
  "anchor",
  /**
   * The two halves of the public `offset` attribute, always allocated
   * together (see `ensureOffsetSlots`).
   */
  "offsetX",
  "offsetY",
  /** A heatmap kernel's weight. */
  "weight",
] as const;

export type BatchScalarKey = (typeof BATCH_SCALAR_KEYS)[number];

/**
 * Scalar slot keys: the public scalar attributes plus internal components —
 * packed show/opacity (written through `show`/`opacity`), the emissive
 * intensity paired with the emissive vec3 row, the outline scalars paired
 * with the outline color row (written through `outline`), the pick IDs
 * (written through `writeBatchPickIds`), and the start values of transitions.
 */
export type BatchScalarSlotKey =
  | BatchScalarKey
  | "showOpacity"
  | "emissiveIntensity"
  | "outlineOpacity"
  | "outlineWidth"
  | "outlineBlur"
  /** Global pick ID per feature, read when features resolve per fragment. */
  | "pickId"
  | BatchTransitionScalarKey;

export type BatchTextureConfig = {
  /**
   * Scalar properties this mesh type supports, in allocation order.
   * Must only contain attributes the mesh's shaders declare receiver variables
   * for: `updateBatchAttribute` turns the `USE_BATCH_*` define on whenever the
   * slot exists, and the shared `batch_texture_vertex` chunk then assigns to
   * the receiver — an undeclared one breaks shader compilation.
   */
  scalars: BatchScalarKey[];
  /**
   * vec3 attributes this mesh type supports, defaulting to `["color"]`.
   * Same receiver rule as `scalars`.
   */
  vec3s?: BatchVec3Key[];
  /**
   * Keys this mesh type can blend (see `updateBatchTransition`), none by
   * default. A key whose attribute is in neither `scalars` nor `vec3s`
   * (`show` and `opacity` always are) is ignored. The shaders must bind the
   * transition time uniform, and a key the CPU reads back must not be listed:
   * the blend exists in the vertex shader only.
   */
  transitions?: readonly BatchTransitionKey[];
  batchLength: number;
};

/** Position of an attribute in the batch data texture: attribute row + texel component. */
export type BatchSlot = { row: number; comp: number };

/** Shared sampler ref: texture growth swaps `.value`, every holder sees the new texture. */
export type BatchTextureUniform = { value: DataTexture | null };

/**
 * Shared ref of the transition clock every holder's shader reads: the current
 * time minus the state's epoch, in milliseconds.
 */
export type BatchTransitionTimeUniform = { value: number };
