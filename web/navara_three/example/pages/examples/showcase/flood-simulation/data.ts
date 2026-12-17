import type { Dataset } from "../../../../helpers/constants";

/** A simulation the page plays: its Zarr group and how it is staged. */
export type Scenario = Dataset & {
  /** Name on the scenario switch. */
  label: string;
  /** The event the elapsed time counts from, on the time readout. */
  since: string;
  /** When that event happened. */
  origin: string;
  /** Minutes after `origin` shown first. */
  start: number;
  /** Simulated minutes played per second. */
  playSpeed: number;
  waterColor: string;
  camera: {
    lng: number;
    lat: number;
    height: number;
    heading: number;
    pitch: number;
  };
};

/** The simulations on the scenario switch; the page opens on the first. */
export const SCENARIOS = {
  /**
   * Tsunami case SD07 at Minami, Tokushima, converted with navara-flood-zarr
   * from its grids of water level, ground and flow velocity, with the depth
   * stored above the ground on land and none where the ground lies below
   * the H.W.L. (`seaLevel`): the sea and a few low pockets inland. Its steps
   * run every 30 seconds from 10 to 40 minutes after the earthquake
   * (`interval: 30`, few enough for phones), timed from 2026-01-01.
   */
  minami: {
    label: "Minami tsunami",
    url: "https://assets.cms.reearth.io/assets/2e/4ab4f6-6ff7-4a95-9e12-db7c0c08cb91/minami-tsunami-sd07-i30.zarr",
    attribution:
      "Tsunami Simulation Data: Provided by the Earthquake Engineering Laboratory at Tokushima University",
    since: "After the earthquake",
    origin: "2026-01-01T00:00:00Z",
    start: 30,
    playSpeed: 1.5,
    waterColor: "#0b3d4f",
    camera: {
      lng: 134.5405,
      lat: 33.7235,
      height: 380,
      heading: 318,
      pitch: -26,
    },
  },
  /**
   * PLATEAU's time-series flood simulation of an Arakawa levee breach
   * (breach point BP002, Saitama), converted with navara-flood-zarr from
   * https://assets.cms.plateau.reearth.io/assets/c3/2822c1-a99f-46d0-9d73-766b685e2126/11100_saitama-shi_city_2024_flood-simulation_saitama-BP002.czml
   * Its steps start at the breach, hourly for a day, then every 3 and 6
   * hours up to 5 days; from a day on, the water spreads.
   */
  arakawa: {
    label: "Arakawa flood",
    url: "https://assets.cms.reearth.io/assets/86/a12032-5803-48c9-9f42-995d88323efe/saitama-flood-bp002.zarr",
    attribution:
      "PLATEAU 3D Visualization of Time-Series Flood Simulation by Levee Break Point (Arakawa River System)",
    attributionUrl: "https://www.mlit.go.jp/plateau/use-case/uc22-026/",
    since: "After the breach",
    origin: "2024-10-20T21:00:00Z",
    start: 24 * 60,
    playSpeed: 240,
    waterColor: "#5a3f1c",
    camera: {
      lng: 139.5988,
      lat: 35.8495,
      height: 600,
      heading: 0,
      pitch: -16,
    },
  },
} satisfies Record<string, Scenario>;

/** Global imagery under the GSI photo; the TileJSON carries its attribution. */
export const SATELLITE_TILEJSON =
  "https://papers.reearth.land/s2cloudless_2016/tilejson.json";

/** Google's Turbo colormap, sampled every eighth: low values blue, high red. */
export const TURBO = [
  "#30123b",
  "#4662d7",
  "#36aaf9",
  "#1ae4b6",
  "#72fe5e",
  "#c7ef34",
  "#faba39",
  "#f66b19",
  "#7a0403",
];
