import { PointMesh as NavaraPointMesh } from "@navaramap/engine";

import { HeatmapMesh } from "../../heatmap/HeatmapMesh";
import { InstancedSpriteMesh } from "../../mesh";
import { FEATURE_RENDER_ORDER } from "../../renderOrder";
import type { EventContext } from "../context";

export async function renderPoint(ctx: EventContext, m: NavaraPointMesh) {
  const mesh = new InstancedSpriteMesh({
    renderOrder: FEATURE_RENDER_ORDER,
    ctx,
    geometryType: "point",
  });
  await mesh._init(m);
  mesh.setActive(m.active);

  return mesh;
}

/**
 * A heatmap's kernels: added to the layer's heatmap scene, which the
 * `heatmap` pass draws into the layer's density, not to the frame.
 */
export function renderHeatmap(
  ctx: EventContext,
  m: NavaraPointMesh,
  layerId: string,
): HeatmapMesh | undefined {
  const heatmaps = ctx.viewContext._heatmaps;
  if (!heatmaps) return undefined;
  const mesh = new HeatmapMesh(ctx, heatmaps, layerId);
  mesh._init(m);
  return mesh;
}

export function processPointChanged(
  obj: InstancedSpriteMesh,
  m: NavaraPointMesh,
  active: boolean,
) {
  obj._update(m);
  obj.setActive(active);
}
