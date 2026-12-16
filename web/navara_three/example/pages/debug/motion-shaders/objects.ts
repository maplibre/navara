/**
 * The objects the page moves, with the place each must be drawn at. It
 * imports nothing from the engine, so a check computes the expected places
 * from this data and not from the motion's own evaluation.
 */
export const T0 = Date.UTC(2026, 0, 1, 0, 0, 0);
export const T1 = T0 + 60_000;

export const CENTER = { lng: 139.7671, lat: 35.6812 };
export const CAMERA_HEIGHT = 600;
/**
 * The box each instance draws, in metres: `width` across and up, `length`
 * ahead (+Z of the object's frame), so its heading shows from above.
 */
export const BOX = { width: 20, length: 60 };
/**
 * How far ahead of its object each instance's own `instanceMatrix` moves its
 * box. Every object heads east, so the box is drawn this far east of it.
 */
export const AHEAD = 40;

const M_PER_DEG_LAT = 110_950;
const M_PER_DEG_LNG = 111_320 * Math.cos((CENTER.lat * Math.PI) / 180);
const at = (east: number, north: number) => ({
  lng: CENTER.lng + east / M_PER_DEG_LNG,
  lat: CENTER.lat + north / M_PER_DEG_LAT,
  height: 0,
});

export type ProbeObject = {
  id: string;
  from: { lng: number; lat: number; height: number };
  to: { lng: number; lat: number; height: number };
};

/** Three objects apart from each other, each moving 100 m east from T0 to T1. */
export const OBJECTS: ProbeObject[] = [
  { id: "west", from: at(-150, 0), to: at(-50, 0) },
  { id: "north", from: at(0, 120), to: at(100, 120) },
  { id: "south", from: at(0, -120), to: at(100, -120) },
];

/** Metres between the first two objects, which move alike. */
export const SPACING = Math.hypot(150, 120);

/**
 * Where the centre of `object`'s box is at `time`: the object's place,
 * interpolated linearly between its samples, `AHEAD` metres east and half a
 * box up.
 */
export function boxCentreAt(object: ProbeObject, time: number) {
  const p = positionAt(object, time);
  return {
    lng: p.lng + AHEAD / M_PER_DEG_LNG,
    lat: p.lat,
    height: p.height + BOX.width / 2,
  };
}

/** Where `object` is at `time`, interpolated linearly between its samples. */
export function positionAt(object: ProbeObject, time: number) {
  const f = Math.min(Math.max((time - T0) / (T1 - T0), 0), 1);
  const lerp = (a: number, b: number) => a + (b - a) * f;
  return {
    lng: lerp(object.from.lng, object.to.lng),
    lat: lerp(object.from.lat, object.to.lat),
    height: lerp(object.from.height, object.to.height),
  };
}
