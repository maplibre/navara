import type { WalkAreaGeoJson } from "./walkArea";

// The square in front of Hachiko at Shibuya station, the scramble crossing
// and the plaza across it in front of Q-FRONT, walkable; the roads between
// them blocked; a start point by the statue and a goal across the crossing.
// Outlines traced from OpenStreetMap (© OpenStreetMap contributors, ODbL)
// and simplified, in the shape `loadWalkArea` reads.
export const credit = {
  attribution: "© OpenStreetMap contributors",
  attributionUrl: "https://www.openstreetmap.org/copyright",
};

export const data: WalkAreaGeoJson = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "sample-hachiko-square",
      properties: { name: "hachiko-square" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.700642, 35.659366],
            [139.700617, 35.659338],
            [139.700471, 35.658948],
            [139.700459, 35.658893],
            [139.70106, 35.658958],
            [139.701004, 35.659369],
            [139.700712, 35.65939],
            [139.70068, 35.659386],
            [139.700642, 35.659366],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "sample-scramble-crossing",
      properties: { name: "scramble-crossing" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.700271, 35.659669],
            [139.700282, 35.65963],
            [139.700273, 35.65962],
            [139.700186, 35.659621],
            [139.700149, 35.659444],
            [139.700249, 35.659415],
            [139.700278, 35.659373],
            [139.700279, 35.659324],
            [139.700605, 35.659263],
            [139.700632, 35.659331],
            [139.700666, 35.659366],
            [139.700696, 35.659376],
            [139.700809, 35.65937],
            [139.700846, 35.659536],
            [139.700766, 35.659555],
            [139.700734, 35.659584],
            [139.700726, 35.659616],
            [139.700747, 35.659702],
            [139.700552, 35.659728],
            [139.700537, 35.659678],
            [139.700512, 35.659655],
            [139.700457, 35.659631],
            [139.700393, 35.659619],
            [139.700353, 35.659705],
            [139.700263, 35.659774],
            [139.70015, 35.659775],
            [139.700271, 35.659669],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "sample-qfront",
      properties: { name: "qfront" },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.700256, 35.659761],
            [139.700339, 35.659697],
            [139.700382, 35.659603],
            [139.700405, 35.659603],
            [139.700463, 35.659618],
            [139.700523, 35.659644],
            [139.700552, 35.659672],
            [139.700581, 35.659765],
            [139.700512, 35.659781],
            [139.700381, 35.65976],
            [139.700316, 35.659767],
            [139.700256, 35.659761],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "sample-jingu-dori",
      properties: { name: "jingu-dori", blocked: true, order: 1 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.700609, 35.659338],
            [139.700284, 35.659318],
            [139.700251, 35.659237],
            [139.700207, 35.65912],
            [139.700163, 35.658976],
            [139.700163, 35.658759],
            [139.700405, 35.658759],
            [139.700451, 35.658893],
            [139.700609, 35.659338],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "sample-dogenzaka",
      properties: { name: "dogenzaka", blocked: true, order: 1 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.699671, 35.659507],
            [139.700168, 35.659471],
            [139.700168, 35.659597],
            [139.699671, 35.659633],
            [139.699671, 35.659507],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "sample-kyu-oyama-kaido",
      properties: { name: "kyu-oyama-kaido", blocked: true, order: 1 },
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [139.700832, 35.659399],
            [139.701495, 35.659395],
            [139.701495, 35.659512],
            [139.700832, 35.659516],
            [139.700832, 35.659399],
          ],
        ],
      },
    },
    {
      type: "Feature",
      id: "sample-start",
      properties: { name: "start" },
      geometry: { type: "Point", coordinates: [139.700699, 35.65912] },
    },
    {
      type: "Feature",
      id: "sample-goal",
      properties: { name: "goal" },
      geometry: { type: "Point", coordinates: [139.700434, 35.659714] },
    },
  ],
};
