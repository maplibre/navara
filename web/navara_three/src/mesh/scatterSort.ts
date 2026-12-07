// How far what the scatter shader sees of an instance may drift before its
// tile re-sorts, and which representations the sort may leave it out of.
// Only plain math: tested without three.js or the glTF loader.

import type { Quality } from "../quality";

/**
 * Crowns a view ray may pass through in a far forest. A forest seen at a
 * grazing angle stacks many rows of impostors on each pixel, and every one
 * is shaded (the logarithmic depth buffer writes depth per fragment, so the
 * GPU cannot skip hidden ones): small instances keep only the levels whose
 * spacing lets about this many crowns cover a pixel, which still hides what
 * lies behind (all of them miss with odds e^-6).
 */
export const LAYERS = 6;

/** The grazing angle's sine below which rows stack no deeper. */
export const MIN_SINE = 0.02;

/** Share of `thinBelow` (an instance's height on screen) at and below which a
 * far forest is fully thinned: the shader's thinning ramp starts here. */
export const THIN_FULL = 0.667;

/** Share of the least spacing (the spacing that stacks `LAYERS` crowns on a
 * pixel) at and below which a level is fully thinned: the shader's spacing
 * ramp starts here. */
export const THIN_SPACING = 0.7;

/**
 * When a tile re-sorts its instances (`ScatterMesh.sortInstances`): once the
 * camera has moved `RESORT_MOVE` of its distance to the tile's bounds, its
 * view direction or its up axis has turned `RESORT_TURN` radians, or the
 * ground meters per pixel per meter of depth, or the tangent of the view's
 * half angle on either axis, have changed by a share of `RESORT_SCALE`.
 */
export const RESORT_MOVE = 0.05;
export const RESORT_TURN = 0.035;
export const RESORT_SCALE = 0.02;

/**
 * The farthest the camera moves before the tile re-sorts, `near` being its
 * distance to the tile's bounds at the sort. The re-sort comes once it has
 * moved `RESORT_MOVE` of its distance to the bounds where it is then, at
 * most `near` plus the move: so it moves less than this.
 */
export function cameraMove(near: number): number {
  return (RESORT_MOVE / (1 - RESORT_MOVE)) * near;
}

/**
 * The most the camera turns before the tile re-sorts, in radians: any
 * direction of its frame (a side of the view included) turns less than
 * this. Its view direction and up axis each turn less than `RESORT_TURN`,
 * and a rotation by `θ` about an axis turns a direction square to that axis
 * by `θ`; of two square directions, one is at least 45° from any axis, and
 * turns by `2 asin(sin(θ / 2) sin 45°)` or more.
 */
export const CAMERA_TURN =
  2 * Math.asin(Math.SQRT2 * Math.sin(RESORT_TURN / 2));

const COS_TURN = Math.cos(RESORT_TURN);
const SIN_TURN = Math.sin(RESORT_TURN);

/**
 * The spacing (meters) at which instances `height` meters tall stack
 * `LAYERS` crowns on a view ray whose angle with the ground has this sine.
 */
export function leastSpacing(height: number, sine: number): number {
  return height / Math.sqrt(LAYERS * Math.max(sine, MIN_SINE));
}

/**
 * How much the sine of the angle between the ground and the view ray to an
 * instance `distance` meters away may grow before the tile re-sorts, `near`
 * being the camera's distance to the tile's bounds at the sort: the ray
 * turns less than the asin of `cameraMove(near)` over `distance`, and a sine
 * changes no faster than its angle. Turning or zooming the camera leaves the
 * ray alone.
 */
export function sineDrift(near: number, distance: number): number {
  return Math.asin(Math.min(1, cameraMove(near) / distance));
}

/**
 * The heights on screen (CSS pixels) the scatter shader may give an
 * instance before the tile re-sorts, into `out` as `[least, most]`: the
 * instance is `height` meters tall, its foot `depth` meters ahead along the
 * view direction and `distance` meters away, `scale` the ground meters per
 * pixel per meter of depth and `near` the camera's distance to the tile's
 * bounds. The shader takes `height / (depth × scale)`, or -1 once the foot
 * is at or behind the camera's plane. After the camera moves less than
 * `cameraMove(near)` and turns its view direction less than `RESORT_TURN`,
 * the depth lies between `distance × cos(α ± RESORT_TURN)` widened by the
 * move, `α` being the foot's angle off the view direction, and `scale`
 * changes by less than `RESORT_SCALE`. `least` is -1 when the foot may reach
 * the camera's plane, and `most` is `Infinity` when it may also lie in
 * front, just past the plane (-1 when it stays behind).
 */
export function pixelRange(
  height: number,
  depth: number,
  distance: number,
  scale: number,
  near: number,
  out: [number, number],
): void {
  const move = cameraMove(near);
  const cos = Math.min(Math.max(depth / distance, -1), 1);
  const sin = Math.sqrt(1 - cos * cos);
  // cos(α + turn), or -1 past π; cos(α - turn), or 1 below 0.
  const farther = cos <= -COS_TURN ? -1 : cos * COS_TURN - sin * SIN_TURN;
  const nearer = cos >= COS_TURN ? 1 : cos * COS_TURN + sin * SIN_TURN;
  const least = distance * farther - move;
  const most = distance * nearer + move;
  out[0] = least > 0 ? height / (most * scale * (1 + RESORT_SCALE)) : -1;
  out[1] =
    most <= 0
      ? -1
      : least > 0
        ? height / (least * scale * (1 - RESORT_SCALE))
        : Infinity;
}

/**
 * Whether a sphere `radius` meters wide around a point stays outside one
 * side of the view until the tile re-sorts: the point lies `side` meters
 * from the view's axis toward that side (along the camera's right or up
 * axis, as a magnitude), `depth` meters ahead and `distance` meters away;
 * `tanHalf` is the tangent of the view's half angle on that side, which
 * may widen by `RESORT_SCALE` first. Its distance to the side's plane,
 * through the camera, changes by less than the camera's move, and by less
 * than `distance` plus the move times the turn of the plane (`CAMERA_TURN`)
 * as the camera turns.
 */
export function surelyOutside(
  side: number,
  depth: number,
  tanHalf: number,
  radius: number,
  distance: number,
  near: number,
): boolean {
  const move = cameraMove(near);
  const tan = tanHalf * (1 + RESORT_SCALE);
  const toPlane = (side - depth * tan) / Math.hypot(1, tan);
  return toPlane > radius + move + (distance + move) * CAMERA_TURN;
}

/**
 * Whether a sphere `radius` meters wide around a point `depth` meters ahead
 * (negative: behind) and `distance` meters away stays behind the camera's
 * plane until the tile re-sorts: its distance to that plane changes by less
 * than the camera's move, and by less than `distance` plus the move times
 * `RESORT_TURN` as the view direction turns.
 */
export function surelyBehind(
  depth: number,
  radius: number,
  distance: number,
  near: number,
): boolean {
  const move = cameraMove(near);
  return depth < -(radius + move + (distance + move) * RESORT_TURN);
}

/**
 * Whether a representation the shader shows from `rise` to `handover ×
 * fall` pixels (`rise` 0: from any height, -1 included; `fall` 0: no upper
 * end) may show an instance whose height on screen stays within
 * `[least, most]` until the tile re-sorts ({@link pixelRange}).
 */
export function mayShow(
  least: number,
  most: number,
  rise: number,
  fall: number,
  handover: number,
): boolean {
  return (
    (rise === 0 || most >= rise) && (fall === 0 || least <= handover * fall)
  );
}

/**
 * Whether an instance `height` meters tall has surely faded out until the
 * tile re-sorts, its height on screen staying at most `most` pixels
 * ({@link pixelRange}): it fades out once the ground under it is
 * `fadeOutMpp` meters per pixel, and its meters per pixel stay at least
 * `height / most` (any, at the camera's plane or behind it, where the shader
 * fades nothing).
 */
export function fadedOut(
  height: number,
  most: number,
  fadeOutMpp: number,
): boolean {
  // At or behind the camera's plane (`most` -1) the shader fades nothing,
  // and this is negative.
  return height / most >= fadeOutMpp;
}

/**
 * The view of instance `i` from `eye` the shader thins it by, into `out`:
 * `[sine, distance]`, the sine of the angle between the ground (the plane
 * square to the instance's up axis) and the ray to its foot, and the
 * distance to that foot. The foot is the one the shader draws at, the
 * translation of its matrix in `matrices` (16 numbers per instance, column
 * major), lifted by the layer's height above the ground; its up axis is the
 * matrix's Y column.
 */
export function instanceView(
  matrices: ArrayLike<number>,
  i: number,
  eye: { x: number; y: number; z: number },
  out: [number, number],
): void {
  const m = i * 16;
  const dx = matrices[m + 12] - eye.x;
  const dy = matrices[m + 13] - eye.y;
  const dz = matrices[m + 14] - eye.z;
  const distance = Math.hypot(dx, dy, dz);
  const up = Math.hypot(matrices[m + 4], matrices[m + 5], matrices[m + 6]);
  out[0] = Math.abs(
    (dx * matrices[m + 4] + dy * matrices[m + 5] + dz * matrices[m + 6]) /
      (distance * up),
  );
  out[1] = distance;
}

/**
 * Whether the scatter shader's forest thinning surely draws nothing of an
 * instance until the tile re-sorts, so the CPU may drop it. The instance
 * stays at most `most` pixels tall on screen ({@link pixelRange}; -1, at or
 * behind the camera's plane, thins as a small one), is `height` meters
 * tall, `distance` meters from the camera whose distance to the tile's
 * bounds is `near`, seen at an angle with the ground whose sine is `sine`;
 * its level's instances are `spacing` meters apart. The CPU must never drop
 * an instance the shader still draws.
 */
export function thinnedOut(
  most: number,
  spacing: number,
  height: number,
  sine: number,
  near: number,
  distance: number,
  thinBelow: number,
): boolean {
  // Fully thinned at its largest on screen before the re-sort, and its
  // level packed tighter than the spacing ramp starts even at the steepest
  // view of it, where `least` is smallest. A step without dithering
  // switches halfway through each ramp, past where these hold.
  return (
    most <= THIN_FULL * thinBelow &&
    spacing <
      THIN_SPACING * leastSpacing(height, sine + sineDrift(near, distance))
  );
}

/**
 * Instance heights on screen (CSS pixels) where representations hand over:
 * each hand-over dithers across `[edge, HANDOVER × edge]`.
 */
export const HANDOVER = 1.5;

/** Height on screen (CSS pixels) below which an instance with no impostor
 * to stand in for it fades out, by `HANDOVER × SMALLEST`: a model drawn at a
 * pixel or two costs all its triangles and shows nothing. */
export const SMALLEST = 2;

/** Each level's edge is at least this many times the next coarser one's, so
 * hand-overs never meet. */
export const EDGE_GAP = 1.6;

/**
 * What each `quality` level draws: a model level of `T` triangles only for
 * instances at least `√(T / trianglesPerPixel)` CSS pixels tall, and the
 * impostor below `impostorEdge`. The impostor's views (128 texels) are sharp
 * below 64 px; `medium` and `low` draw them blurred up to their edge.
 */
export const LEVEL_DETAIL: Record<
  Quality,
  { trianglesPerPixel: number; impostorEdge: number }
> = {
  ultra: { trianglesPerPixel: 0.25, impostorEdge: 64 },
  high: { trianglesPerPixel: 0.0625, impostorEdge: 64 },
  medium: { trianglesPerPixel: 0.0625, impostorEdge: 96 },
  low: { trianglesPerPixel: 0.03125, impostorEdge: 128 },
};

/**
 * Where each model level takes over (CSS pixels of instance height), finest
 * first, from its triangle count `triangles` at `quality`. The coarsest takes
 * over from the impostor at the level's `impostorEdge`, however many
 * triangles it has. A finer level stays within the level's triangle budget
 * and is `EDGE_GAP` times the next coarser one or more.
 */
export function levelEdges(
  triangles: readonly number[],
  quality: Quality,
): number[] {
  const { trianglesPerPixel, impostorEdge } = LEVEL_DETAIL[quality];
  const edges = new Array<number>(triangles.length);
  edges[triangles.length - 1] = impostorEdge;
  for (let k = triangles.length - 2; k >= 0; k--) {
    edges[k] = Math.max(
      Math.sqrt(triangles[k] / trianglesPerPixel),
      EDGE_GAP * edges[k + 1],
    );
  }
  return edges;
}

/**
 * How far an instance's shadow reaches, in instance heights: as far as a sun
 * 10° above the horizon casts it. An instance out of view further than this
 * from the view's edge casts no shadow into it, so it is not drawn.
 */
export const SHADOW_REACH = 6;

/**
 * How far the wind moves a model's vertex, in instance heights per unit of
 * wind: the shader moves it by `wind × height × along² × sway`, `along` at
 * most 1.5 and `sway` at most 1.
 */
export const WIND_REACH = 2.25;

/**
 * How far any representation of an instance reaches from its foot, per
 * meter of the instance's height: its model's levels reach `reach` model
 * units from the origin, the model is `height` model units tall, the wind
 * sways a model's vertex by up to `WIND_REACH × wind` heights, and the
 * impostor's quad, square to the view through its sphere's `center`
 * (`center` model units from the origin), spans the sphere's `radius` on
 * both of its axes from it.
 */
export function radiusPerHeight(
  reach: number,
  height: number,
  impostor: { center: number; radius: number } | undefined,
  wind: number,
): number {
  const quad = impostor ? impostor.center + Math.SQRT2 * impostor.radius : 0;
  return Math.max(reach, quad) / height + WIND_REACH * Math.abs(wind);
}

/**
 * The heights on screen (CSS pixels) where a representation's shader draws
 * an instance: from `rise` (0: from any height) to `fall` (0: no upper
 * end), each widened by its hand-over. In the shadow pass, `shadow`, or
 * none when the representation casts no shadows there.
 */
export type Representation = {
  rise: number;
  fall: number;
  shadow?: { rise: number; fall: number };
};

/**
 * The representations of a model whose levels (finest first) take over at
 * `edges` pixels, followed by the impostor when there is one: each level
 * draws from its own edge to the next finer level's, the coarsest from
 * `SMALLEST` with no impostor, and the impostor below the coarsest level's
 * edge. Shadows come from the coarsest level, which casts the finer levels'
 * too (a detailed level would be drawn again for each shadow cascade), and
 * from the impostor.
 */
export function representations(
  edges: readonly number[],
  impostor: boolean,
): Representation[] {
  const levels = edges.length;
  const out: Representation[] = edges.map((edge, level) => ({
    rise: level === levels - 1 && !impostor ? SMALLEST : edge,
    fall: level === 0 ? 0 : edges[level - 1],
  }));
  if (impostor) out.push({ rise: 0, fall: edges[levels - 1] });
  out.forEach((r, k) => {
    if (k === levels - 1 && levels > 1) r.shadow = { rise: r.rise, fall: 0 };
    else if (k >= levels - 1) r.shadow = { rise: r.rise, fall: r.fall };
  });
  return out;
}

/** The camera at a tile's sort, as {@link sortInstance} reads it. */
export type SortView = {
  /** Ground meters per CSS pixel per meter of depth. */
  scale: number;
  /** Tangents of the view's half angles, across and up. */
  tanX: number;
  tanY: number;
  /** The camera's distance to the tile's bounds (at least 1 m). */
  near: number;
  /** The shader's `thinBelow` (pixels). */
  thinBelow: number;
  /** Whether the layer casts shadows. */
  castsShadow: boolean;
};

/** An instance as {@link sortInstance} reads it, from the camera at the sort. */
export type SortInstance = {
  /** Its foot (the one the shader draws at): meters ahead along the view
   * direction, and from the view's axis across and up (magnitudes). */
  depth: number;
  across: number;
  up: number;
  /** Meters from the camera to its foot. */
  distance: number;
  /** Its height (meters). */
  height: number;
  /** Meters from its foot that any of its representations reaches, the
   * wind included. */
  radius: number;
  /** Ground meters per pixel it fades out at, and its level's spacing. */
  fadeOutMpp: number;
  spacing: number;
  /** The sine of the angle between its ground and the ray to its foot
   * ({@link instanceView}); read only for a small instance. */
  sine(): number;
};

const _range: [number, number] = [0, 0];

/** Whether a sphere `r` meters wide around an instance's foot may be in
 * view before the tile re-sorts. */
function mayBeSeen(inst: SortInstance, view: SortView, r: number): boolean {
  const { depth, distance } = inst;
  const { near } = view;
  return (
    !surelyBehind(depth, r, distance, near) &&
    !surelyOutside(inst.across, depth, view.tanX, r, distance, near) &&
    !surelyOutside(inst.up, depth, view.tanY, r, distance, near)
  );
}

/**
 * Which representations of `reps` must hold an instance until the tile
 * re-sorts, into `main` (drawn in the main pass) and `shadow` (in the shadow
 * pass), one flag per representation: every one whose shader may draw it
 * where it may be seen, or its shadow may fall in view, for any camera the
 * re-sort rule lets through. True when any flag is.
 */
export function sortInstance(
  inst: SortInstance,
  view: SortView,
  reps: readonly Representation[],
  main: boolean[],
  shadow: boolean[],
): boolean {
  for (let k = 0; k < reps.length; k++) main[k] = shadow[k] = false;
  const { distance, height, radius } = inst;
  const { near } = view;
  pixelRange(height, inst.depth, distance, view.scale, near, _range);
  const [least, most] = _range;
  if (fadedOut(height, most, inst.fadeOutMpp)) return false;
  if (
    most <= THIN_FULL * view.thinBelow &&
    thinnedOut(
      most,
      inst.spacing,
      height,
      inst.sine(),
      near,
      distance,
      view.thinBelow,
    )
  ) {
    return false;
  }
  const seen = mayBeSeen(inst, view, radius);
  const shadowSeen =
    view.castsShadow && mayBeSeen(inst, view, radius + SHADOW_REACH * height);
  let any = false;
  for (let k = 0; k < reps.length; k++) {
    const r = reps[k];
    main[k] = seen && mayShow(least, most, r.rise, r.fall, HANDOVER);
    shadow[k] =
      shadowSeen &&
      !!r.shadow &&
      mayShow(least, most, r.shadow.rise, r.shadow.fall, HANDOVER);
    any ||= main[k] || shadow[k];
  }
  return any;
}
