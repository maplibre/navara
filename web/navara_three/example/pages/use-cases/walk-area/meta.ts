import type { DevPageMeta } from "../../../helpers/devPageMeta";

export default {
  covers: [
    "web/navara_three/src/fitBounds.ts",
    "web/navara_three/src/terrain/sampleTerrainMostDetailed.ts",
    "web/navara_three_default_descs/src/meshes/PolygonMeshDesc.ts",
    "web/navara_three_default_descs/src/meshes/InstancedCylinderMeshDesc.ts",
    "web/navara_three_default_descs/src/meshes/GLTFModelDesc.ts",
  ],
  lookFor:
    "A walk through the crowd in front of Hachiko at Shibuya station. The page opens over the whole area and, once the terrain under the start point is known, flies down to 8 m above it, looking north over the square: 200 green cylinders are already walking it and the crossing and plaza it joins through the overlaps, each at its own pace, standing a moment where it arrives or meets an edge, keeping its personal space from the others and from the player, standing on the terrain under it, and turning red while outside. The pane lists the keys at its top. V walks from behind the soldier (TPS; V again for its eyes, FPS; drag to look; Esc back to the overview, F to frame the area): W/S/A/D along the camera, Shift dashes; it stops at the edges and slides along them, crosses the road only on the crossing, and parts the crowd, which steps aside before it touches and yields when it does; the player is not pushed, and stops short of a walker pinned to an edge with no room to yield. The Player folder has the mode list, Back to start and a readout of its polygons, OUTSIDE and GOAL (by the statue and across the crossing). The polygons are draped (walkable blue, blocked orange); the Polygons folder edits them (the selected one yellow with drag handles), kept per source in this browser. The Crowd folder sets the count and the area (none leaves the next Respawn empty), with Respawn and Clear and the counts in its readout. The collapsed Debug folder holds the data readout and Reset edits, the crowd's mechanism (spawn on the next click, radius, personal space, speed, height, interval (s) to judge less often with the walkers coasting on their velocity in between, pucks of every personal space, Jump to area, crossings, judgement time and counts per polygon, Stepping), the player's body (radius, personal space, walk area off to walk freely, show body, Place by a click), the field the walkers see (boundary runs, standable grid) and a draggable probe with the field's answer at that point; window.__navaraProbe drives the page from scripts.",
  params: {
    geojson:
      "URL of a Re:Earth CMS public-API .geojson (one item per Feature) to load instead of data.ts, with its own stored edits; a load error shows in the pane",
  },
  evidenceFor: [],
} satisfies DevPageMeta;
