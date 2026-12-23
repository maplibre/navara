import ThreeView, {
  Color,
  eastNorthUpToFixedFrame,
  geodeticToVector3,
  vector3ToGeodetic,
} from "@navaramap/three";
import type {
  CylinderChildConfig,
  InstancedCylinderMeshDesc,
} from "@navaramap/three-default-descs";
import type { DefaultDescriptions } from "@navaramap/three-default-plugin";
import { Matrix4 } from "three";
import type { FolderApi } from "tweakpane";

import { type Brain, decide, leavesAt, pace, PACE, stand } from "./brain";
import { handleDragging } from "./handles";
import type { LocalFrame, LocalPoint } from "./walkArea";
import {
  AreaWalker,
  resolveContacts,
  separation,
  WalkerGrid,
  type WalkerOptions,
} from "./walker";
import { offset, type WalkField } from "./walkField";

const INSIDE = new Color().setStyle("#19e6a8");
const OUTSIDE = new Color().setStyle("#ff2d2d");
const PERSONAL_SPACE = new Color().setStyle("#4aa8ff");
// The puck under a walker showing its personal space (m).
const PUCK_HEIGHT = 0.1;

type Walking = Brain & {
  /** The terrain height sampled under the walker, and where. */
  ground?: { at: LocalPoint; height: number };
};
// How far a walker moves before the terrain under it is sampled again (m).
const RESAMPLE = 0.1;
type Spawn = "area" | "click";
type WalkerOptionsLike = WalkerOptions & {
  count: number;
  height: number;
  paused: boolean;
  stepSeconds: number;
  showPersonalSpace: boolean;
  /** Seconds between judgements; every frame while 0. */
  interval: number;
};

const mm = (metres: number) => Math.round(metres * 1000) / 1000;

// The walkable polygon holding the start point, or the first one.
const startArea = (field: WalkField | undefined) => {
  if (!field) return "";
  const start = field.pointByName("start");
  const at = start
    ? field.polygonsAt(start).find((name) => field.walkable.includes(name))
    : undefined;
  return at ?? field.walkable[0] ?? "";
};

/**
 * Cylinders walking the field as a crowd: each heads for a random standable
 * point of the polygon chosen as their area and the polygons it reaches
 * through the overlaps, at its own pace, stands a moment where it arrives or
 * touches the boundary, keeps its personal space from the others and from
 * the walkers it is given (the player, which it yields to on contact), and
 * stands on the terrain under it. Judgements run every `interval` seconds
 * (capped at the time to walk a radius), the walkers coasting on their
 * velocity in between.
 */
export const addCrowd = (
  view: ThreeView<DefaultDescriptions>,
  pane: FolderApi,
  frame: LocalFrame,
  initial: WalkField | undefined,
  others: () => AreaWalker[],
  jumpTo: (name: string) => void,
) => {
  const options: { area: string; spawn: Spawn } & WalkerOptionsLike = {
    // The name of the walkers' polygon; none while empty.
    area: startArea(initial),
    spawn: "area",
    count: 200,
    radius: 0.3,
    personalSpace: 0.6,
    height: 1.7,
    maxSpeed: 1.4,
    interval: 0,
    paused: false,
    stepSeconds: 1 / 60,
    showPersonalSpace: false,
  };
  const random = Math.random;
  const readout = { text: "" };
  const details = { text: "" };
  let field = initial;
  let brains: Walking[] = [];
  let requested = 0;
  let crossings = { entered: 0, exited: 0 };
  let stepMs = { last: 0, max: 0, total: 0 };
  let judgements = 0;
  // Seconds of judgements so far: the walkers' clock.
  let clock = 0;
  // Seconds since the last judgement, which the walkers coast through on
  // their velocity, and the most they are left to: the time the fastest
  // walks a radius.
  let sinceJudge = 0;
  let period = Infinity;
  let note = "";
  // The polygon the walkers were spawned in, with their radius, and the
  // polygons they roam: it and those their radius fits through to.
  let home = { polygon: "", radius: 0 };
  let island: string[] = [];
  const roam = () => {
    island =
      field && home.polygon ? field.island(home.polygon, home.radius) : [];
  };
  // Whether the next click on the ground places the walkers.
  let armed = false;

  // The meshes' frame, east-up-south at the origin on the ellipsoid: a
  // cylinder placed in it from its geodetic position stands on the curved
  // ground however far from the origin it is.
  const stage = eastNorthUpToFixedFrame(
    geodeticToVector3({ ...frame.origin, height: 0 }),
  ).multiply(new Matrix4().makeRotationX(Math.PI / 2));
  const toStage = stage.clone().invert();
  const cylinders = view.addMesh<InstancedCylinderMeshDesc>({
    cylinders: { children: [] },
    matrixWorld: stage,
  });
  const pucks = view.addMesh<InstancedCylinderMeshDesc>({
    cylinders: {
      children: [],
      color: PERSONAL_SPACE,
      opacity: 0.3,
      transparent: true,
    },
    matrixWorld: stage,
  });

  const clear = (why = "") => {
    brains = [];
    requested = 0;
    crossings = { entered: 0, exited: 0 };
    stepMs = { last: 0, max: 0, total: 0 };
    judgements = 0;
    note = why;
    home = { polygon: "", radius: 0 };
    island = [];
  };
  // Walkers of `polygon` where `at` says, until it has no place for one,
  // each at its own pace and standing a while before it leaves.
  const place = (polygon: string, at: () => LocalPoint | undefined) => {
    clear();
    home = { polygon, radius: options.radius };
    period = options.radius / (options.maxSpeed * PACE.fastest);
    roam();
    requested = options.count;
    for (let i = 0; i < requested; i++) {
      const p = at();
      if (!p) break;
      const walker = new AreaWalker(
        p,
        {
          radius: options.radius,
          personalSpace: options.personalSpace,
          maxSpeed: pace(options.maxSpeed, random),
        },
        field,
      );
      brains.push({ walker, leavesAt: leavesAt(clock, random) });
    }
    if (brains.length < requested) note = " (no room for more)";
  };
  const spawn = () => {
    armed = options.spawn === "click";
    if (armed) {
      clear(" (click inside a polygon)");
    } else if (!options.area) {
      clear(" (no area)");
    } else {
      const { area, radius } = options;
      place(area, () => field?.randomPoint(radius, area));
    }
  };

  // The wish with the separation added, no faster than the walker walks.
  const wanted = (brain: Brain, grid: WalkerGrid): LocalPoint => {
    const to = decide(brain, field, island, clock, random);
    const apart = separation(brain.walker, grid);
    const v = { east: to.east + apart.east, north: to.north + apart.north };
    const speed = Math.hypot(v.east, v.north);
    const scale =
      speed > brain.walker.maxSpeed ? brain.walker.maxSpeed / speed : 1;
    return { east: v.east * scale, north: v.north * scale };
  };

  const describe = () => {
    let outside = 0;
    for (const { walker } of brains) if (walker.outside) outside++;
    const short = field ? note : " (no field)";
    return [
      `${brains.length} walkers${short}`,
      ...(home.polygon
        ? [`in ${home.polygon}`, `roam ${island.length} polygons`]
        : []),
      `outside ${outside}`,
    ].join("\n");
  };
  const detail = () => {
    const counts = new Map<string, number>();
    for (const { walker } of brains) {
      for (const name of walker.inside) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
    }
    return [
      ...(home.polygon ? [`roam ${island.join(", ")}`] : []),
      `entered ${crossings.entered} / exited ${crossings.exited}`,
      `${judgements} judgements, step ${stepMs.last.toFixed(2)} ms (max ${stepMs.max.toFixed(2)})`,
      ...[...counts].map(([name, count]) => `${name}: ${count}`),
    ].join("\n");
  };

  // The terrain height under `p`, or the origin's while none is loaded there.
  let base = 0;
  const terrain = (p: LocalPoint) => {
    const [lng, lat] = frame.toPosition(p);
    return view.sampleTerrainHeight({ lng, lat });
  };
  const ground = (p: LocalPoint) => terrain(p) ?? base;
  // Sampled again once the walker has moved RESAMPLE, or while none was loaded.
  const brainGround = (brain: Walking, p: LocalPoint) => {
    const last = brain.ground;
    if (
      !last ||
      Math.hypot(p.east - last.at.east, p.north - last.at.north) >= RESAMPLE
    ) {
      const height = terrain(p);
      brain.ground = height === undefined ? undefined : { at: p, height };
    }
    return brain.ground?.height ?? base;
  };
  // The point `height` above the ellipsoid over `p`, in the meshes' frame.
  const stand3d = (p: LocalPoint, height: number) => {
    const [lng, lat] = frame.toPosition(p);
    const v = geodeticToVector3({ lng, lat, height }).applyMatrix4(toStage);
    return { x: v.x, y: v.y, z: v.z };
  };
  // Where a walker is drawn: coasting since the last judgement.
  const at = (brain: Brain) =>
    offset(brain.walker.position, brain.walker.velocity, sinceJudge);
  const child = (brain: Walking): CylinderChildConfig => {
    const p = at(brain);
    return {
      position: stand3d(p, brainGround(brain, p) + options.height / 2),
      radius: brain.walker.radius,
      height: options.height,
      color: brain.walker.outside ? OUTSIDE : INSIDE,
    };
  };
  const everyone = () => [...brains.map((brain) => brain.walker), ...others()];
  const puck = (
    p: LocalPoint,
    walker: AreaWalker,
    ground: number,
  ): CylinderChildConfig => ({
    position: stand3d(p, ground + PUCK_HEIGHT / 2),
    radius: walker.personalSpace,
    height: PUCK_HEIGHT,
  });

  const draw = () => {
    base = view.sampleTerrainHeight(frame.origin) ?? base;
    cylinders.update({ cylinders: { children: brains.map(child) } });
    pucks.update({
      cylinders: {
        children: options.showPersonalSpace
          ? [
              ...brains.map((brain) =>
                puck(at(brain), brain.walker, brainGround(brain, at(brain))),
              ),
              ...others().map((walker) =>
                puck(walker.position, walker, ground(walker.position)),
              ),
            ]
          : [],
      },
    });
    // Culling keeps the bounding sphere of the mesh's first, empty frame, and
    // growing past the capacity makes a new mesh.
    for (const mesh of [cylinders, pucks]) {
      const raw = mesh.ref.raw;
      if (raw) raw.frustumCulled = false;
    }
    readout.text = describe();
    details.text = detail();
  };

  /** A judgement: moves every walker by `dt` seconds and redraws them. */
  const tick = (dt: number) => {
    const started = performance.now();
    clock += dt;
    const walkers = everyone();
    const grid = new WalkerGrid(walkers);
    const wishes = brains.map((brain) => wanted(brain, grid));
    brains.forEach((brain, i) => {
      const step = brain.walker.step(wishes[i], dt);
      crossings.entered += step.entered.length;
      crossings.exited += step.exited.length;
      if (step.touching) stand(brain, clock, random);
    });
    resolveContacts(walkers);
    stepMs.last = performance.now() - started;
    stepMs.max = Math.max(stepMs.max, stepMs.last);
    stepMs.total += stepMs.last;
    judgements++;
    sinceJudge = 0;
    draw();
  };

  let last: number | undefined;
  view.on("preUpdate", (time) => {
    const dt = last === undefined ? 0 : (time - last) / 1000;
    last = time;
    if (options.paused) return;
    sinceJudge += dt;
    if (sinceJudge >= Math.min(options.interval, period)) tick(sinceJudge);
    else draw();
  });

  const folder = pane.addFolder({ title: "Crowd" });
  let extra: FolderApi | undefined;
  const refresh = () => {
    folder.refresh();
    extra?.refresh();
  };
  // The walkable polygons to choose the area from, listed again when the
  // field changes.
  const addAreaList = (names: string[]) =>
    folder.addBinding(options, "area", {
      view: "list",
      index: 0,
      options: [
        { text: "none", value: "" },
        ...names.map((name) => ({ text: name, value: name })),
      ],
    });
  let areaList = addAreaList(field?.walkable ?? []);
  const offerAreas = () => {
    const names = field?.walkable ?? [];
    if (!names.includes(options.area)) options.area = "";
    areaList.dispose();
    areaList = addAreaList(names);
  };
  // A number field, not a slider: scripts spawn thousands.
  folder.addBinding(options, "count", { min: 1, step: 1 });
  folder.addButton({ title: "Respawn" }).on("click", spawn);
  folder.addButton({ title: "Clear" }).on("click", () => {
    clear();
    draw();
  });
  folder.addBinding(readout, "text", {
    label: "walkers",
    readonly: true,
    multiline: true,
    rows: 4,
  });

  // The walkers go where the ground is clicked, in the polygon there.
  view.on("click", (event) => {
    if (!armed || !field || handleDragging()) return;
    const picked = view.pickTerrainPosition(event.clientX, event.clientY);
    if (!picked) return;
    const { lng, lat } = vector3ToGeodetic(picked);
    const at = frame.toLocal([lng, lat]);
    const { walkable } = field;
    const polygon = field
      .polygonsAt(at)
      .find((name) => walkable.includes(name));
    if (polygon === undefined) return;
    armed = false;
    options.area = polygon;
    refresh();
    place(polygon, () => at);
  });

  spawn();

  return {
    /** Adds the crowd's mechanism and its instruments to the `debug` folder. */
    debug(debug: FolderApi) {
      extra = debug.addFolder({ title: "Crowd", expanded: false });
      extra.addBinding(options, "spawn", {
        view: "list",
        options: {
          "anywhere in the area": "area",
          "next click": "click",
        },
      });
      extra.addBinding(options, "radius", { min: 0.1, max: 5, step: 0.1 });
      extra.addBinding(options, "personalSpace", {
        label: "personal space",
        min: 0,
        max: 10,
        step: 0.1,
      });
      extra.addBinding(options, "maxSpeed", {
        label: "speed",
        min: 0.1,
        max: 20,
        step: 0.1,
      });
      extra.addBinding(options, "height", { min: 0.5, max: 5, step: 0.1 });
      extra.addBinding(options, "interval", {
        label: "interval (s)",
        min: 0,
        max: 2,
        step: 0.01,
      });
      extra
        .addBinding(options, "showPersonalSpace", {
          label: "show personal space",
        })
        .on("change", () => draw());
      extra
        .addButton({ title: "Jump to area" })
        .on("click", () => jumpTo(options.area));
      extra.addBinding(details, "text", {
        label: "details",
        readonly: true,
        multiline: true,
        rows: 5,
      });
      const stepping = extra.addFolder({ title: "Stepping", expanded: false });
      stepping.addBinding(options, "paused");
      stepping.addBinding(options, "stepSeconds", {
        label: "step s",
        min: 0.001,
        max: 0.5,
        step: 0.001,
      });
      stepping
        .addButton({ title: "Step (while paused)" })
        .on("click", () => tick(options.stepSeconds));
    },
    /**
     * Gives the walkers a new field, keeping them where they are unless their
     * polygon is gone from it, takes the polygons they roam from it, and
     * offers its polygons as areas.
     */
    setField(next: WalkField | undefined) {
      field = next;
      if (home.polygon && !next?.walkable.includes(home.polygon)) {
        clear(" (area gone)");
      }
      roam();
      offerAreas();
      for (const brain of brains) {
        brain.walker.field = next;
        brain.target = undefined;
      }
    },
    /** Chooses the polygon the next Respawn fills. */
    setArea(name: string) {
      options.area = name;
      refresh();
    },
    spawn(count?: number) {
      if (count !== undefined) options.count = count;
      refresh();
      spawn();
    },
    clear() {
      clear();
      draw();
    },
    step: tick,
    setPaused(on: boolean) {
      options.paused = on;
      refresh();
    },
    showPersonalSpace(on: boolean) {
      options.showPersonalSpace = on;
      refresh();
      draw();
    },
    /** Seconds between judgements; every frame while 0. */
    setInterval(seconds: number) {
      options.interval = seconds;
      refresh();
    },
    state: () => ({
      area: home.polygon,
      island,
      count: brains.length,
      requested,
      interval: options.interval,
      judgements,
      paused: options.paused,
      crossings: { ...crossings },
      stepMs: { ...stepMs },
      outside: brains.filter((b) => b.walker.outside).length,
      walkers: brains.map(({ walker, target, leavesAt }) => ({
        east: mm(walker.position.east),
        north: mm(walker.position.north),
        speed: mm(Math.hypot(walker.velocity.east, walker.velocity.north)),
        maxSpeed: mm(walker.maxSpeed),
        outside: walker.outside,
        inside: walker.inside,
        target: target && { east: mm(target.east), north: mm(target.north) },
        standing: target === undefined && clock < leavesAt,
      })),
    }),
  };
};
