import type { LocalPoint } from "./walkArea";

export type Speeds = { walk: number; dash: number };

/**
 * The velocity the pressed keys (by `KeyboardEvent.code`) ask for, in the
 * area's metres: W/S along `headingDeg` (a clockwise compass bearing), A/D
 * across it, Shift at the dash speed. Opposite keys cancel; a diagonal is no
 * faster.
 */
export const wantedFrom = (
  pressed: ReadonlySet<string>,
  headingDeg: number,
  speeds: Speeds,
): LocalPoint => {
  const ahead = (pressed.has("KeyW") ? 1 : 0) - (pressed.has("KeyS") ? 1 : 0);
  const right = (pressed.has("KeyD") ? 1 : 0) - (pressed.has("KeyA") ? 1 : 0);
  const length = Math.hypot(ahead, right);
  if (length === 0) return { east: 0, north: 0 };
  const dash = pressed.has("ShiftLeft") || pressed.has("ShiftRight");
  const speed = (dash ? speeds.dash : speeds.walk) / length;
  const heading = (headingDeg * Math.PI) / 180;
  // Ahead is (sin, cos) of the bearing in (east, north); right is a quarter
  // turn clockwise from it.
  return {
    east: (ahead * Math.sin(heading) + right * Math.cos(heading)) * speed,
    north: (ahead * Math.cos(heading) - right * Math.sin(heading)) * speed,
  };
};

/** Whether a key event is typing into a field, not driving the page. */
export const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.isContentEditable);

/**
 * The keys held down on the document, by code, ignoring input fields; all
 * released when the window loses focus.
 */
export const listenKeys = (): ReadonlySet<string> => {
  const pressed = new Set<string>();
  document.addEventListener("keydown", (event) => {
    if (!typing(event.target)) pressed.add(event.code);
  });
  document.addEventListener("keyup", (event) => pressed.delete(event.code));
  window.addEventListener("blur", () => pressed.clear());
  return pressed;
};
