import ThreeView, {
  Color,
  vector3ToGeodetic,
  type MeshHandle,
} from "@navaramap/three";
import type { SphereMeshDesc } from "@navaramap/three-default-descs";
import type { DefaultDescriptions } from "@navaramap/three-default-plugin";
import type { Position } from "geojson";
import { MathUtils, Vector3 } from "three";

import { round } from "./rectangle";

const HANDLE_PIXELS = 8;
const HIT_PIXELS = HANDLE_PIXELS + 4;
const DRAGGED = "#ff6b2c";

// Drags in progress over every set of handles on the page: the click that
// ends one is not a click on the map, whichever set it was on.
let dragging = 0;
export const handleDragging = () => dragging > 0;

export type DragPhase = "start" | "move" | "end" | "cancel";

/** A position on the terrain, as the meshes take it. */
export const geodetic = ([lng, lat]: Position) => ({
  lng,
  lat,
  height: 0,
  heightReference: "terrain" as const,
});

/** The terrain under a client pixel, rounded as the builder stores positions. */
export const groundAt = (
  view: ThreeView<DefaultDescriptions>,
  clientX: number,
  clientY: number,
): Position | undefined => {
  const picked = view.pickTerrainPosition(clientX, clientY);
  if (!picked) return undefined;
  const { lng, lat } = vector3ToGeodetic(picked);
  return [round(lng), round(lat)];
};

/**
 * Spheres of one size on screen that the mouse drags over the terrain. `set`
 * places them; `onDrag` gets the dragged handle's index and the ground under
 * the pointer at the press (`start`), on every move, then once more at the
 * release (`end`) or at Esc (`cancel`, with the position the drag started
 * from). A press on a handle suppresses the camera's drag; the release may
 * land off the globe, so the window's pointerup ends it. Off the handles the
 * cursor is `idleCursor`. Mouse only: a touch still pans the camera.
 */
export const addHandles = (
  view: ThreeView<DefaultDescriptions>,
  color: string,
  onDrag: (index: number, ground: Position, phase: DragPhase) => void,
  idleCursor: () => string = () => "",
) => {
  let markers: MeshHandle<SphereMeshDesc>[] = [];
  let drag: { index: number; before: Position; last: Position } | undefined;
  let hovering = false;

  const paint = (index: number, style: string) =>
    markers[index].update({ sphere: { color: new Color().setStyle(style) } });

  // The handles keep one size on screen.
  const worldPosition = new Vector3();
  view.on("postUpdate", () => {
    const camera = view.camera.raw;
    for (const marker of markers) {
      const raw = marker.ref.raw;
      if (!raw) continue;
      const metersPerPixel =
        (2 *
          camera.position.distanceTo(raw.getWorldPosition(worldPosition)) *
          Math.tan(MathUtils.degToRad(camera.fov) / 2)) /
        view.canvas.clientHeight;
      const s = metersPerPixel * HANDLE_PIXELS;
      if (Math.abs(s - raw.scale.x) > raw.scale.x * 0.01) {
        marker.update({ scale: { x: s, y: s, z: s } });
      }
    }
  });

  // Where a handle is on screen, in client pixels; nothing behind the camera,
  // where the projection mirrors.
  const screen = new Vector3();
  const toHandle = new Vector3();
  const forward = new Vector3();
  const screenPosition = (marker: MeshHandle<SphereMeshDesc>) => {
    const raw = marker.ref.raw;
    if (!raw) return undefined;
    const camera = view.camera.raw;
    raw.getWorldPosition(screen);
    const ahead = toHandle
      .subVectors(screen, camera.position)
      .dot(camera.getWorldDirection(forward));
    if (ahead < 0) return undefined;
    const canvas = view.canvas.getBoundingClientRect();
    screen.project(camera);
    return {
      x: canvas.left + ((screen.x + 1) / 2) * canvas.width,
      y: canvas.top + ((1 - screen.y) / 2) * canvas.height,
    };
  };
  // The handle under the pointer, by its distance on screen.
  const handleAt = (clientX: number, clientY: number) =>
    markers.findIndex((marker) => {
      const at = screenPosition(marker);
      return (
        at !== undefined &&
        Math.hypot(at.x - clientX, at.y - clientY) <= HIT_PIXELS
      );
    });
  const endDrag = (phase: "end" | "cancel") => {
    if (!drag) return;
    const { index, before, last } = drag;
    drag = undefined;
    dragging--;
    hovering = false;
    paint(index, color);
    view.canvas.style.cursor = idleCursor();
    onDrag(index, phase === "cancel" ? before : last, phase);
  };

  view.on("pointerdown", (event) => {
    if (event.button !== 0 || drag) return;
    const index = handleAt(event.clientX, event.clientY);
    const ground = index >= 0 && groundAt(view, event.clientX, event.clientY);
    if (!ground) return;
    // No compatibility mouse events follow, so the camera does not start a drag.
    event.preventDefault();
    drag = { index, before: ground, last: ground };
    dragging++;
    paint(index, DRAGGED);
    view.canvas.style.cursor = "grabbing";
    onDrag(index, ground, "start");
  });
  view.on("pointermove", (event) => {
    if (!drag) {
      // Only on entering or leaving a handle: another set of handles may own
      // the cursor in between.
      const over = handleAt(event.clientX, event.clientY) >= 0;
      if (over !== hovering) {
        hovering = over;
        view.canvas.style.cursor = over ? "grab" : idleCursor();
      }
      return;
    }
    const ground = groundAt(view, event.clientX, event.clientY);
    if (!ground) return;
    drag.last = ground;
    onDrag(drag.index, ground, "move");
  });
  window.addEventListener("pointerup", (event) => {
    if (event.button === 0) endDrag("end");
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") endDrag("cancel");
  });

  return {
    screenPosition: (index: number) =>
      index < markers.length ? screenPosition(markers[index]) : undefined,
    set(positions: Position[]) {
      if (markers.length !== positions.length) {
        for (const marker of markers) marker.delete();
        markers = positions.map((position) =>
          view.addMesh<SphereMeshDesc>({
            sphere: { color: new Color().setStyle(color) },
            geodetic: geodetic(position),
            lit: false,
          }),
        );
        return;
      }
      positions.forEach((position, index) =>
        markers[index].update({ geodetic: geodetic(position) }),
      );
    },
  };
};
