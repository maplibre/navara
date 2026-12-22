import type { LocalPoint, WalkArea, WalkAreaFeature } from "./walkArea";
import { buildWalkField } from "./walkField";

export const square = (
  west: number,
  south: number,
  east: number,
  north: number,
): LocalPoint[] => [
  { east: west, north },
  { east: west, north: south },
  { east, north: south },
  { east, north },
  { east: west, north },
];

export const polygon = (
  name: string,
  rings: LocalPoint[][],
  blocked = false,
  order = 0,
): WalkAreaFeature => ({
  id: name,
  name,
  blocked,
  order,
  kind: "polygon",
  rings,
});

export const area = (features: WalkAreaFeature[]): WalkArea => ({
  origin: { lng: 0, lat: 0 },
  features,
});

export const field = (features: WalkAreaFeature[]) => {
  const built = buildWalkField(area(features));
  if (!built) throw new Error("no field");
  return built;
};
