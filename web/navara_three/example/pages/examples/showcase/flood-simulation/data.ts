import type { Dataset } from "../../../../helpers/constants";

/**
 * PLATEAU's time-series flood simulation of an Arakawa levee breach
 * (breach point BP002, Saitama), converted with navara-flood-zarr from
 * https://assets.cms.plateau.reearth.io/assets/c3/2822c1-a99f-46d0-9d73-766b685e2126/11100_saitama-shi_city_2024_flood-simulation_saitama-BP002.czml
 * Its steps count from the breach.
 */
export const FLOOD = {
  url: "https://assets.cms.reearth.io/assets/86/a12032-5803-48c9-9f42-995d88323efe/saitama-flood-bp002.zarr",
  attribution:
    "PLATEAU 3D Visualization of Time-Series Flood Simulation by Levee Break Point (Arakawa River System)",
  attributionUrl: "https://www.mlit.go.jp/plateau/use-case/uc22-026/",
} satisfies Dataset;

/** Global imagery under the GSI photo; the TileJSON carries its attribution. */
export const SATELLITE_TILEJSON =
  "https://papers.reearth.land/s2cloudless_2016/tilejson.json";

/** MLIT's hazard-map colors for depths up to 0.5, 3, 5, 10, 20 m and deeper. */
export const HAZARD_COLORS = [
  "#f7f5a9",
  "#ffd8c0",
  "#ffb7b7",
  "#ff9191",
  "#f285c9",
  "#dc7adc",
];

/** Google's Turbo colormap, reversed so the cells reached first are red. */
export const ARRIVAL_COLORS = [
  "#7a0403",
  "#f66b19",
  "#faba39",
  "#c7ef34",
  "#72fe5e",
  "#1ae4b6",
  "#36aaf9",
  "#4662d7",
  "#30123b",
];
