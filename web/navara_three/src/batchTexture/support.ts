import type { BatchTextureConfig, BatchTransitionKey } from "./types";

/**
 * Batch-texture capability of one mesh type: the attributes its shaders can
 * receive. These are capability lists, not preallocations — slots are still
 * allocated lazily on first write.
 *
 * A list must only contain attributes with declared receiver variables in
 * that mesh type's shaders: `updateBatchAttribute` turns the `USE_BATCH_*`
 * define on whenever the slot exists, and the shared `batch_texture_vertex`
 * chunk then assigns to the receiver — an undeclared one (e.g.
 * `addExtrudedHeight` in the polyline shaders) breaks shader compilation.
 * Writes outside the list are silently ignored.
 */
export type BatchTextureSupport = Pick<
  BatchTextureConfig,
  "scalars" | "vec3s" | "transitions"
>;

/**
 * Whether a mesh type with these capability lists receives the attribute
 * that transition `key` blends. A key it does not receive cannot blend.
 * @internal
 */
export function receivesTransition(
  support: Pick<BatchTextureConfig, "scalars" | "vec3s">,
  key: BatchTransitionKey,
): boolean {
  const vec3s = support.vec3s ?? ["color"];
  switch (key) {
    case "show":
    case "opacity":
      return true;
    case "color":
      return vec3s.includes("color");
    case "emissive":
    case "emissiveIntensity":
      return vec3s.includes("emissive");
    case "height":
    case "extrudedHeight":
    case "lineWidth":
      return support.scalars.includes(key);
  }
}

export const POLYGON_BATCH_SUPPORT: BatchTextureSupport = {
  // No lineWidth/size: the polygon shaders declare no receivers for them.
  scalars: ["height", "extrudedHeight"],
  vec3s: ["color", "emissive"],
  transitions: [
    "color",
    "emissive",
    "emissiveIntensity",
    "height",
    "extrudedHeight",
    "show",
    "opacity",
  ],
};

export const POLYLINE_BATCH_SUPPORT: BatchTextureSupport = {
  // No extrudedHeight, and no emissive: polyline.frag has no emissive
  // G-buffer output.
  scalars: ["height", "lineWidth", "lineBlur", "lineDash"],
  vec3s: ["color"],
  transitions: ["color", "height", "lineWidth", "show", "opacity"],
};

export const MODEL_BATCH_SUPPORT: BatchTextureSupport = {
  scalars: [],
  vec3s: ["color", "emissive"],
  transitions: ["color", "emissive", "emissiveIntensity", "show", "opacity"],
};

export const SPRITE_BATCH_SUPPORT: BatchTextureSupport = {
  scalars: [
    "height",
    "size",
    "rotation",
    "orientation",
    "anchor",
    "offsetX",
    "offsetY",
  ],
  vec3s: ["color", "emissive", "outlineColor"],
  // Only what the shaders alone read: the CPU reads show, height, size and
  // the placement keys back for declutter and placement.
  transitions: ["color", "opacity", "emissive", "emissiveIntensity"],
};

export const TEXT_BATCH_SUPPORT: BatchTextureSupport = {
  scalars: ["height", "size", "rotation", "orientation"],
  vec3s: ["color", "emissive", "outlineColor"],
  transitions: ["color", "opacity", "emissive", "emissiveIntensity"],
};
