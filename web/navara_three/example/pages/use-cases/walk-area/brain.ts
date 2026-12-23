import type { LocalPoint } from "./walkArea";
import type { AreaWalker } from "./walker";
import { ZERO, type WalkField } from "./walkField";

/** Seconds a walker stands where it arrives: the least and the most. */
export const PAUSE = { least: 1, most: 3 };
/** Walking speeds as factors of the crowd's: the slowest and the fastest. */
export const PACE = { slowest: 0.7, fastest: 1.2 };

export type Brain = {
  walker: AreaWalker;
  /** Where it walks to; none while it stands. */
  target?: LocalPoint;
  /** The clock at which it leaves again. */
  leavesAt: number;
};

/** A speed of the crowd's spread around `speed`. */
export const pace = (speed: number, random: () => number) =>
  speed * (PACE.slowest + (PACE.fastest - PACE.slowest) * random());

/** The clock at which a walker standing at `clock` leaves again. */
export const leavesAt = (clock: number, random: () => number) =>
  clock + PAUSE.least + (PAUSE.most - PAUSE.least) * random();

/** Makes a walking walker stand, from `clock`, for a pause; one already standing keeps its pause. */
export const stand = (brain: Brain, clock: number, random: () => number) => {
  if (!brain.target) return;
  brain.target = undefined;
  brain.leavesAt = leavesAt(clock, random);
};

/**
 * The velocity the walker wants at `clock`: toward its target at its speed;
 * once there (within its radius) it stands for a pause, then heads for
 * another random point of the polygons `island`.
 */
export const decide = (
  brain: Brain,
  field: WalkField | undefined,
  island: string[],
  clock: number,
  random: () => number,
): LocalPoint => {
  const { walker } = brain;
  const p = walker.position;
  if (
    brain.target &&
    Math.hypot(brain.target.east - p.east, brain.target.north - p.north) <
      walker.radius
  ) {
    stand(brain, clock, random);
  }
  if (!brain.target) {
    if (clock < brain.leavesAt) return ZERO;
    brain.target = field?.randomPoint(walker.radius, island);
    if (!brain.target) return ZERO;
  }
  const east = brain.target.east - p.east;
  const north = brain.target.north - p.north;
  const length = Math.hypot(east, north);
  return {
    east: (east / length) * walker.maxSpeed,
    north: (north / length) * walker.maxSpeed,
  };
};
