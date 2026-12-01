/**
 * Curves mapping the linear progress of a transition, 0 to 1, to its blend
 * factor. The index of a curve is what the batch data texture stores.
 */
export const EASINGS = [
  "linear",
  "quad-in",
  "quad-out",
  "quad-in-out",
  "cubic-in",
  "cubic-out",
  "cubic-in-out",
] as const;

export type Easing = (typeof EASINGS)[number];

/**
 * The curve at index `id` of {@link EASINGS} at `t`, which is in 0..1. Any
 * other id is linear. `nvrEase` in `batch_texture_pars_vertex.glsl` computes
 * the same curves.
 */
export function easeById(id: number, t: number): number {
  switch (id) {
    case 1:
      return t * t;
    case 2:
      return 1 - (1 - t) * (1 - t);
    case 3:
      return t < 0.5 ? 2 * t * t : 1 - 2 * (1 - t) * (1 - t);
    case 4:
      return t * t * t;
    case 5:
      return 1 - (1 - t) * (1 - t) * (1 - t);
    case 6:
      return t < 0.5 ? 4 * t * t * t : 1 - 4 * (1 - t) * (1 - t) * (1 - t);
    default:
      return t;
  }
}

/** `easing` at the progress `t`, clamped to 0..1. */
export function ease(easing: Easing, t: number): number {
  return easeById(EASINGS.indexOf(easing), Math.min(Math.max(t, 0), 1));
}
