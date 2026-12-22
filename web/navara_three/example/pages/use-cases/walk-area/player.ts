import ThreeView, {
  Color,
  eastNorthUpToFixedFrame,
  geodeticToVector3,
} from "@navaramap/three";
import type {
  GLTFModelDesc,
  InstancedCylinderMeshDesc,
} from "@navaramap/three-default-descs";
import type { DefaultDescriptions } from "@navaramap/three-default-plugin";
import { Matrix4 } from "three";
import type { FolderApi } from "tweakpane";

import { LOCAL_DATASETS } from "../../../helpers/constants";

import { groundAt, handleDragging } from "./handles";
import { listenKeys, typing, wantedFrom } from "./input";
import type { LocalFrame, LocalPoint } from "./walkArea";
import { AreaWalker } from "./walker";
import { ZERO, type WalkField } from "./walkField";

export type PlayerMode = "overview" | "fps" | "tps";

const RADIUS = 0.3;
// The translucent cylinder of the body's radius, shown on request.
const BODY_HEIGHT = 1.8;
const BODY_COLOR = new Color().setStyle("#4aa8ff");
const SPEEDS = { walk: 1.4, dash: 4 };
const EYE_HEIGHT = 1.6;
// The point the TPS camera looks at, and the chase behind it (m, degrees).
const CHEST_HEIGHT = 1;
const CHASE = { distance: 6, pitch: -20 };
// Degrees of look per pixel of drag.
const LOOK_PER_PIXEL = 0.25;
const GOAL_RADIUS = 1;
// Below this speed (m/s) the model keeps its facing and stands idle.
const STILL = 0.1;
const RUN = 2;

const mm = (metres: number) => Math.round(metres * 1000) / 1000;
const radians = (degrees: number) => (degrees * Math.PI) / 180;
const degrees = (rad: number) => (rad * 180) / Math.PI;

/**
 * The player: one walker on the field, driven by the keys along the camera's
 * heading, seen from its eyes (FPS) or from behind (TPS), or left standing
 * while the camera is the map's own (overview). The crowd cannot push it.
 * The model (the Soldier glTF) faces where it walks and plays Idle, Walk or
 * Run by its speed.
 */
export const addPlayer = (
  view: ThreeView<DefaultDescriptions>,
  pane: FolderApi,
  frame: LocalFrame,
  initial: WalkField | undefined,
  fitArea: () => void,
) => {
  let field = initial;
  const options: {
    mode: PlayerMode;
    radius: number;
    personalSpace: number;
    walkArea: boolean;
    showBody: boolean;
  } = {
    mode: "overview",
    radius: RADIUS,
    personalSpace: 2 * RADIUS,
    walkArea: true,
    showBody: false,
  };
  // The dash is the body's top speed, the unit of its dynamics.
  const bodyOptions = () => ({
    radius: options.radius,
    personalSpace: options.personalSpace,
    pushable: false,
    maxSpeed: SPEEDS.dash,
  });
  // The field that confines the player, or none while the walk area is off.
  const confine = () => (options.walkArea ? field : undefined);
  // The `start` point, or a point of the field drawn once.
  const start: LocalPoint =
    field?.pointByName("start") ?? field?.randomPoint(options.radius) ?? ZERO;
  let walker = new AreaWalker(start, bodyOptions(), confine());
  let mode: PlayerMode = "overview";
  // Whether the next click on the ground places the player.
  let placing = false;
  // Clockwise from north, in radians.
  let facing = 0;
  let clip = "Idle";
  let animated = false;
  // The last terrain height under the player, kept where no terrain is loaded.
  let ground = 0;
  let crossings = { entered: 0, exited: 0 };
  const readout = { text: "" };
  const details = { text: "" };
  const pressed = listenKeys();
  const folder = pane.addFolder({ title: "Player" });
  let extra: FolderApi | undefined;
  const refresh = () => {
    folder.refresh();
    extra?.refresh();
  };

  const model = view.addMesh<GLTFModelDesc>({
    gltfModel: {
      url: LOCAL_DATASETS.soldierGLTF.url,
      animationEnabled: true,
      animationAutoPlay: true,
      animationActiveClip: clip,
      animationLoop: true,
    },
    // Model space is y-up; the frame below is ENU, z-up.
    rotation: { x: Math.PI / 2, y: 0, z: 0 },
  });
  model.ref.on("animationReady", () => {
    animated = true;
  });
  const body = view.addMesh<InstancedCylinderMeshDesc>({
    cylinders: {
      children: [],
      color: BODY_COLOR,
      opacity: 0.3,
      transparent: true,
    },
    rotation: { x: Math.PI / 2, y: 0, z: 0 },
  });

  const turn = new Matrix4();
  // The look of the walking camera: a drag turns it, and the page sets the
  // camera on every frame the player or the look moves. The engine's follow
  // drops a move under about 3 cm a frame, so it is not used.
  const look = { heading: 0, pitch: 0 };
  let drag: { x: number; y: number } | undefined;
  let cameraDirty = false;
  // What the camera was last set from.
  let shown = { east: NaN, north: NaN, ground: NaN };
  const here = () => {
    const [lng, lat] = frame.toPosition(walker.position);
    ground = view.sampleTerrainHeight({ lng, lat }) ?? ground;
    return { lng, lat };
  };
  const clampPitch = (pitch: number) =>
    mode === "tps"
      ? Math.min(-5, Math.max(-85, pitch))
      : Math.min(85, Math.max(-85, pitch));

  view.canvas.addEventListener("pointerdown", (event) => {
    if (mode === "overview" || event.button !== 0) return;
    // No compatibility mouse events follow, so the map does not start a drag.
    event.preventDefault();
    drag = { x: event.clientX, y: event.clientY };
  });
  window.addEventListener("pointermove", (event) => {
    if (!drag) return;
    if (handleDragging()) {
      drag = undefined;
      return;
    }
    const turned = (event.clientX - drag.x) * LOOK_PER_PIXEL;
    look.heading = (((look.heading + turned) % 360) + 360) % 360;
    look.pitch = clampPitch(
      look.pitch - (event.clientY - drag.y) * LOOK_PER_PIXEL,
    );
    drag = { x: event.clientX, y: event.clientY };
    cameraDirty = true;
  });
  window.addEventListener("pointerup", () => {
    drag = undefined;
  });

  // The camera at the player's eyes, or on the chase behind it, along the look.
  const placeCamera = (lng: number, lat: number) => {
    const { heading, pitch } = look;
    if (mode === "fps") {
      view.setCamera({ lng, lat, height: ground + EYE_HEIGHT, heading, pitch });
      return;
    }
    const h = radians(heading);
    const p = radians(pitch);
    const back = CHASE.distance * Math.cos(p);
    const [clng, clat] = frame.toPosition({
      east: walker.position.east - Math.sin(h) * back,
      north: walker.position.north - Math.cos(h) * back,
    });
    view.setCamera({
      lng: clng,
      lat: clat,
      height: ground + CHEST_HEIGHT - CHASE.distance * Math.sin(p),
      heading,
      pitch,
    });
  };

  /** Points the walking camera along `heading` (degrees). */
  const aim = (heading: number) => {
    look.heading = heading;
    look.pitch = mode === "tps" ? CHASE.pitch : 0;
    cameraDirty = true;
  };

  const setMode = (next: PlayerMode) => {
    if (next === mode) return;
    // FPS and TPS turn into each other along the camera; from the overview,
    // the camera starts along the model's facing.
    const heading = mode === "overview" ? degrees(facing) : look.heading;
    mode = next;
    options.mode = next;
    refresh();
    model.visible = next !== "fps";
    body.visible = next !== "fps";
    if (next === "overview") {
      view.camera.options = {
        enableCollisionDetection: true,
        enableZoom: true,
      };
      fitArea();
      return;
    }
    // The walker and the terrain sample decide the height; the engine's own
    // lift above the terrain would fight them, and its wheel zoom would leave
    // the eyes or the chase until the next step.
    view.camera.options = {
      enableCollisionDetection: false,
      enableZoom: false,
    };
    aim(heading);
  };

  document.addEventListener("keydown", (event) => {
    if (event.repeat || typing(event.target)) return;
    if (event.code === "Escape") setMode("overview");
    // From the overview, V walks from behind; while walking it switches views.
    if (event.code === "KeyV") setMode(mode === "tps" ? "fps" : "tps");
  });

  /** Puts the player at `at`, standing, with the crossings counted afresh. */
  const place = (at: LocalPoint) => {
    walker = new AreaWalker(at, bodyOptions(), confine());
    crossings = { entered: 0, exited: 0 };
  };
  view.on("click", (event) => {
    if (!placing || handleDragging()) return;
    const ground = groundAt(view, event.clientX, event.clientY);
    if (!ground) return;
    placing = false;
    place(frame.toLocal(ground));
  });

  const goal = () => field?.pointByName("goal");
  const atGoal = () => {
    const g = goal();
    const p = walker.position;
    return g
      ? Math.hypot(g.east - p.east, g.north - p.north) <= GOAL_RADIUS
      : walker.inside.includes("goal");
  };

  const describe = () =>
    [
      placing
        ? "click the map to place the player"
        : mode === "overview"
          ? "overview: V walks"
          : mode.toUpperCase(),
      options.walkArea
        ? `inside ${walker.inside.join(", ") || "-"}`
        : "free of the walk area",
      walker.outside ? "OUTSIDE" : "",
      atGoal() ? "GOAL" : "",
    ]
      .filter((line) => line !== "")
      .join("\n");
  const detail = () => {
    const p = walker.position;
    return [
      `at (${p.east.toFixed(1)}, ${p.north.toFixed(1)}) m, facing ${degrees(facing).toFixed(0)}`,
      `entered ${crossings.entered} / exited ${crossings.exited}`,
    ].join("\n");
  };

  let last: number | undefined;
  view.on("preUpdate", (time) => {
    const dt = last === undefined ? 0 : (time - last) / 1000;
    last = time;
    const wanted =
      mode === "overview" ? ZERO : wantedFrom(pressed, look.heading, SPEEDS);
    const step = walker.step(wanted, dt);
    crossings.entered += step.entered.length;
    crossings.exited += step.exited.length;

    const { east, north } = walker.velocity;
    const speed = Math.hypot(east, north);
    if (speed > STILL) facing = Math.atan2(east, north);
    const { lng, lat } = here();
    const stance = eastNorthUpToFixedFrame(
      geodeticToVector3({ lng, lat, height: ground }),
    ).multiply(turn.makeRotationZ(-facing));
    model.update({ matrixWorld: stance });
    body.update({
      matrixWorld: stance,
      cylinders: {
        children: options.showBody
          ? [
              {
                position: { x: 0, y: BODY_HEIGHT / 2, z: 0 },
                radius: walker.radius,
                height: BODY_HEIGHT,
              },
            ]
          : [],
      },
    });
    const raw = body.ref.raw;
    if (raw) raw.frustumCulled = false;
    const next = speed <= STILL ? "Idle" : speed < RUN ? "Walk" : "Run";
    if (animated && next !== clip) {
      clip = next;
      model.update({ gltfModel: { animationActiveClip: clip } });
    }

    if (mode !== "overview") {
      const moved =
        shown.east !== walker.position.east ||
        shown.north !== walker.position.north ||
        shown.ground !== ground;
      if (moved || cameraDirty) {
        shown = {
          east: walker.position.east,
          north: walker.position.north,
          ground,
        };
        cameraDirty = false;
        placeCamera(lng, lat);
      }
    }
    readout.text = describe();
    details.text = detail();
  });

  folder
    .addBinding(options, "mode", {
      view: "list",
      options: { overview: "overview", FPS: "fps", TPS: "tps" },
    })
    .on("change", (event) => setMode(event.value));
  folder.addButton({ title: "Back to start" }).on("click", () => place(start));
  folder.addBinding(readout, "text", {
    label: "player",
    readonly: true,
    multiline: true,
    rows: 4,
  });
  // A new body on the spot, keeping the position, the velocity and the
  // polygons it is in, so that the crossings do not count it again.
  const rebody = () => {
    const old = walker;
    walker = new AreaWalker(old.position, bodyOptions(), old.field);
    walker.velocity = old.velocity;
    walker.inside = old.inside;
  };

  return {
    /** Adds the body's settings and its instruments to the `debug` folder. */
    debug(debug: FolderApi) {
      extra = debug.addFolder({ title: "Player", expanded: false });
      extra
        .addBinding(options, "radius", { min: 0.1, max: 5, step: 0.1 })
        .on("change", rebody);
      extra
        .addBinding(options, "personalSpace", {
          label: "personal space",
          min: 0,
          max: 10,
          step: 0.1,
        })
        .on("change", rebody);
      extra
        .addBinding(options, "walkArea", { label: "walk area" })
        .on("change", () => {
          walker.field = confine();
        });
      extra.addBinding(options, "showBody", { label: "show body" });
      extra.addButton({ title: "Place (click the map)" }).on("click", () => {
        placing = true;
      });
      extra.addBinding(details, "text", {
        label: "details",
        readonly: true,
        multiline: true,
        rows: 2,
      });
    },
    /** Gives the player a new field, keeping it where it is. */
    setField(next: WalkField | undefined) {
      field = next;
      walker.field = confine();
    },
    /** The body, for the crowd to keep its personal space from and bump into. */
    walker: () => walker,
    /** Where the player started: the `start` point, or a point of the field drawn at load. */
    startPoint: () => start,
    mode: () => mode,
    setMode,
    showBody(on: boolean) {
      options.showBody = on;
      refresh();
    },
    /** Confines the player to the walk area, or lets it walk freely. */
    setWalkArea(on: boolean) {
      options.walkArea = on;
      walker.field = confine();
      refresh();
    },
    /** Turns the walking camera to `heading` degrees. */
    look: aim,
    place,
    state: () => ({
      mode,
      position: {
        east: mm(walker.position.east),
        north: mm(walker.position.north),
      },
      facing: degrees(facing),
      radius: walker.radius,
      personalSpace: walker.personalSpace,
      walkArea: options.walkArea,
      heading: view.camera.orientation.heading,
      cameraHeight: view.camera.positionGeographic.height,
      ground,
      clip,
      inside: walker.inside,
      outside: walker.outside,
      goal: atGoal(),
      crossings: { ...crossings },
    }),
  };
};
