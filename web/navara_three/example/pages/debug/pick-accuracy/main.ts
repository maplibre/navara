// Where depth picks land on the bare WGS84 ellipsoid, against the analytic
// hit and the hit on the drawn triangles along the same camera ray.
import ThreeView, { Color, vector3ToGeodetic } from "@navaramap/three";
import type { SphereMeshDesc } from "@navaramap/three-default-descs";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import {
  BufferAttribute,
  Mesh,
  Raycaster,
  Vector3,
  type Object3D,
} from "three";
import { Pane } from "tweakpane";

import { TILE_DATASETS } from "../../../helpers/constants";

type Depth = "reversed" | "logarithmic" | "standard";

const query = new URLSearchParams(location.search);
const depth = (query.get("depth") ?? "reversed") as Depth;

// Keep the CPU copies of the geometry, which the engine frees after upload,
// so the drawn triangles can be ray cast.
BufferAttribute.prototype.onUpload = function () {
  return this;
};

const view = new ThreeView<DefaultDescriptions>({
  reversedDepthBuffer: depth === "reversed",
  logarithmicDepthBuffer: depth === "logarithmic",
});
view.addPlugin(new DefaultPlugin());
await view.init();

view.addLight({ ambient: { intensity: 1 } });
view.addLight({ sun: { intensity: 3 } });
// The globe draws its tiles once a layer covers them; a raster layer keeps
// the geometry the bare ellipsoid.
view.addLayer({
  type: "raster",
  source: view.addSource({
    type: "raster-tile",
    url: TILE_DATASETS.openstreetmap.url,
    maxZoom: 19,
  }),
});
view.attribution?.add([TILE_DATASETS.openstreetmap]);

view.setCamera({
  lng: 139.767,
  lat: 35.681,
  height: Number(query.get("height") ?? 10000),
  heading: 0,
  pitch: Number(query.get("pitch") ?? -45),
  roll: 0,
});

const A = 6378137;
const F = 1 / 298.257223563;
const B = A * (1 - F);
const E2 = F * (2 - F);

/** Height above the WGS84 ellipsoid of an ECEF point. */
const geodeticHeight = ({ x, y, z }: Vector3) => {
  const p = Math.hypot(x, y);
  let lat = Math.atan2(z, p * (1 - E2));
  let h = 0;
  for (let i = 0; i < 8; i++) {
    const n = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
    h = p / Math.cos(lat) - n;
    lat = Math.atan2(z, p * (1 - (E2 * n) / (n + h)));
  }
  return h;
};

/** Nearest positive distance along a unit ray to the WGS84 ellipsoid. */
const hitEllipsoid = (origin: Vector3, dir: Vector3) => {
  const c = new Vector3(origin.x / A, origin.y / A, origin.z / B);
  const e = new Vector3(dir.x / A, dir.y / A, dir.z / B);
  const qa = e.dot(e);
  const qb = 2 * c.dot(e);
  const qc = c.dot(c) - 1;
  const disc = qb * qb - 4 * qa * qc;
  if (disc < 0) return null;
  const t = (-qb - Math.sqrt(disc)) / (2 * qa);
  return t > 0 ? t : null;
};

type Hit = {
  /** Camera-to-hit distance, meters. */
  dist: number;
  /** Geodetic height of the hit, meters. */
  h: number;
  /** `dist` minus the analytic ellipsoid distance on the same ray. */
  err: number | null;
};

const camera = view.camera.raw;
const globeScene = (view as unknown as { _scenes: { globe: Object3D } })._scenes
  .globe;
const raycaster = new Raycaster();

/** The drawn globe triangles hit by a ray, nearest first. */
const hitTriangles = (origin: Vector3, dir: Vector3) => {
  raycaster.set(origin, dir);
  raycaster.far = Infinity;
  const meshes: Mesh[] = [];
  globeScene.traverseVisible((o) => {
    if (o instanceof Mesh) meshes.push(o);
  });
  return raycaster.intersectObjects(meshes, false)[0]?.distance ?? null;
};

/**
 * Picks at client coordinates and compares, along the pick's own camera ray,
 * with the analytic ellipsoid hit and with the drawn triangles.
 */
const measure = (clientX: number, clientY: number) => {
  const origin = new Vector3().setFromMatrixPosition(camera.matrixWorld);
  const describe = (p: Vector3 | null | undefined) => {
    if (!p) return null;
    const d = p.clone().sub(origin);
    const dist = d.length();
    const dir = d.divideScalar(dist);
    const t = hitEllipsoid(origin, dir);
    const tri = hitTriangles(origin, dir);
    const hit: Hit = { dist, h: geodeticHeight(p), err: t && dist - t };
    const triangle: Hit | null =
      tri === null
        ? null
        : {
            dist: tri,
            h: geodeticHeight(origin.clone().addScaledVector(dir, tri)),
            err: t && tri - t,
          };
    return { pick: hit, triangle, near: camera.near, far: camera.far };
  };
  return {
    terrain: describe(view.pickTerrainPosition(clientX, clientY)),
    depth: describe(view.pickDepthPosition(clientX, clientY)),
  };
};

(window as { pickAccuracy?: unknown }).pickAccuracy = { view, measure };

const result = {
  distance: "-",
  height: "-",
  alongRay: "-",
  triangles: "-",
};
const pane = new Pane({ title: `Pick accuracy (${depth} depth)` });
pane.addBinding(result, "distance", { readonly: true, label: "distance (m)" });
pane.addBinding(result, "height", { readonly: true, label: "pick h (m)" });
pane.addBinding(result, "alongRay", {
  readonly: true,
  label: "pick err (m)",
});
pane.addBinding(result, "triangles", {
  readonly: true,
  label: "triangle err (m)",
});

view.on("click", (event) => {
  const m = measure(event.clientX, event.clientY).terrain;
  if (!m) return;
  result.distance = m.pick.dist.toFixed(1);
  result.height = m.pick.h.toFixed(4);
  result.alongRay = m.pick.err?.toFixed(4) ?? "-";
  result.triangles = m.triangle?.err?.toFixed(4) ?? "-";
  pane.refresh();
  const picked = view.pickTerrainPosition(event.clientX, event.clientY);
  if (!picked) return;
  view.addMesh<SphereMeshDesc>({
    sphere: { radius: m.pick.dist / 200, color: new Color("#0091ff") },
    geodetic: vector3ToGeodetic(picked),
  });
});
