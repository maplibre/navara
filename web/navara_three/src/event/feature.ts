import { type JobHandler, generate_id_from_entity } from "@navaramap/core";
import {
  type RenderableFeatureAddedEvent,
  type RenderableFeature,
  RenderableFeatureChangedEvent,
  type RenderableFeatureRemovedEvent,
} from "@navaramap/engine";
import { Mesh, Sprite, Object3D, Scene, type Material } from "three";

import { setBatchTextureBytesListener } from "../batchTexture";
import { declutterPairGroup } from "../declutter/participant";
import { HeatmapMesh } from "../heatmap/HeatmapMesh";
import { Layer } from "../layer";
import {
  BatchedSdfTextMesh,
  InstancedSpriteMesh,
  ModelMesh,
  PolygonMesh,
  PolylineMesh,
} from "../mesh";
import { createScatterMesh, ScatterMesh } from "../mesh/scatter";
import { FEATURE_RENDER_ORDER, STROKE_RENDER_ORDER } from "../renderOrder";
import type { Scenes } from "../scene";

import type { EventContext } from "./context";
import {
  handleFeatureCreatedEventByLayerId,
  handleFeatureUpdatedEventByLayerId,
  handleFeatureVisibilityChangedEventByLayerId,
} from "./featureEvent";
import { renderBillboard, processBillboardChanged } from "./features/billboard";
import { renderModel, processModelChanged } from "./features/model";
import { sumModelGpuBytes } from "./features/modelGpuBytes";
import {
  renderHeatmap,
  renderPoint,
  processPointChanged,
} from "./features/point";
import { renderPolygon, processPolygonChanged } from "./features/polygon";
import {
  renderPolygonOutline,
  processPolygonOutlineChanged,
} from "./features/polygonOutline";
import { renderPolyline, processPolylineChanged } from "./features/polyline";
import { renderText, processTextChanged } from "./features/text";
import { processObjectRemoved } from "./objectRemoved";

import { setTransform } from ".";

/**
 * Upper bound on how long a text batch's render-completion report waits for
 * label shaping (see processRenderableFeatureAdded). Settling normally takes
 * tens of milliseconds; the cap exists so a hung font fetch cannot stall the
 * tile LOD indefinitely.
 */
const TEXT_LABELS_SETTLE_TIMEOUT_MS = 2000;

/**
 * Choose the render scene for a non-draped feature based on its material.
 *
 * Sprites (billboards/points) and SDF text configured with `depthTest: false`
 * are meant to render always-on-top. Left in the MRT scene they draw before the
 * depth-based post-processing effects (aerial perspective, clouds, ssao,
 * atmosphere), which sample the depth buffer — where these features wrote
 * nothing — and composite over them, painting them out. Route them into the
 * transparent scene, which TransparentPassEffectDesc renders (clear=false)
 * after those effects. Every other non-draped feature stays in the MRT scene.
 *
 * The material comes straight from the engine event (the source of truth): text
 * applies its Three material asynchronously (behind font preparation), so the
 * live mesh material can lag behind the intended `depthTest`.
 */
function overlayScene(
  material: { depthTest?: boolean } | undefined,
  scenes: Scenes,
): Scene {
  return material?.depthTest === false ? scenes.transparent : scenes.mrt;
}

export function renderFeature(
  ctx: EventContext,
  f: RenderableFeature,
  layerId: string,
  pairGroup?: number,
  signal?: AbortSignal,
): Promise<Mesh | Sprite | Object3D | undefined> | undefined {
  if (f.point) {
    // `heatmap` is a getter that clones; free the probe.
    const heatmap = f.point.heatmap;
    if (heatmap) {
      heatmap.free();
      return Promise.resolve(renderHeatmap(ctx, f.point, layerId));
    }
    return renderPoint(ctx, f.point);
  }
  if (f.billboard) {
    return renderBillboard(ctx, f.billboard, pairGroup);
  }
  if (f.model) {
    return renderModel(ctx, f.model);
  }
  if (f.polyline) {
    return renderPolyline(ctx, f.polyline);
  }
  if (f.polygon) {
    return renderPolygon(ctx, f.polygon, layerId);
  }
  if (f.text) {
    return renderText(ctx, f.text, layerId, pairGroup);
  }
  if (f.scatter) {
    return createScatterMesh(ctx, f.scatter, layerId, signal);
  }
}

export const isModelFeature = (feature: RenderableFeature): boolean =>
  !!feature.model;

/**
 * Reports what the feature's JS mesh allocates and grows lazily, its batch
 * data texture and a billboard's image atlas (CPU buffer + GPU texture each),
 * whenever either changes; the ledger folds the sum into the owning vector
 * tile's cost. A standalone function, so the listeners that live as long as
 * the mesh capture only its arguments and not the WASM event objects of the
 * caller's scope. `featureBits` is a plain bigint because the reports fire
 * long after the event object is freed.
 */
function reportFeatureJsBytes(
  featureHandler: EventContext["featureHandler"],
  featureBits: bigint,
  material: Material,
  sprite: InstancedSpriteMesh | undefined,
): void {
  let batchBytes = 0;
  let atlasBytes = 0;
  let reportQueued = false;
  // The batch data texture grows during an evaluation, which can run inside a
  // call into the WASM core; calling back into it there throws "recursive use
  // of an object", so the report waits for a microtask.
  const report = () => {
    if (reportQueued) return;
    reportQueued = true;
    queueMicrotask(() => {
      reportQueued = false;
      featureHandler.reportFeatureGpuBytes(
        featureBits,
        batchBytes + atlasBytes,
      );
    });
  };
  setBatchTextureBytesListener(material, (bytes) => {
    batchBytes = bytes;
    report();
  });
  sprite?.setAtlasBytesReporter((bytes) => {
    atlasBytes = bytes;
    report();
  });
}
/** Products whose `featureCreated` was emitted; only those get a matching
 * `featureRemoved`. */
const createdFeatures = new WeakSet<Object3D>();

export const renderableFeatureJobHandler = (
  ctx: EventContext,
): JobHandler<
  RenderableFeatureAddedEvent,
  RenderableFeatureChangedEvent,
  RenderableFeatureRemovedEvent,
  Mesh | Sprite | Object3D
> => ({
  name: "renderable feature",
  events: {
    requested: "renderable_feature_added",
    changed: "renderable_feature_changed",
    removed: "renderable_feature_removed",
  },
  start: (ev, abort) => processRenderableFeatureAdded(ctx, ev, abort),
  change: (obj, ev) => processRenderableFeatureChanged(ctx, obj, ev),
  teardown: (obj, ev) => {
    // A start that threw after `featureCreated` left its object indexed only.
    const created =
      obj ?? (ev ? ctx.meshes.get(generate_id_from_entity(ev)) : undefined);
    if (ev && created && createdFeatures.has(created)) {
      const layer = ctx.layersManager.get(ev.layer_id);
      if (layer && layer instanceof Layer) {
        layer._unregisterFeatureEvaluator(ev.bits);
        layer.emit("featureRemoved", { featureSetId: ev.bits });
      }
    }
    processObjectRemoved(ctx, obj, ev);
  },
});

export async function processRenderableFeatureAdded(
  ctx: EventContext,
  ev: RenderableFeatureAddedEvent,
  abort: AbortController,
): Promise<Mesh | Sprite | Object3D | undefined> {
  const {
    scenes,
    meshes,
    texturizedSceneByTileCoordinates,
    featureHandler,
    viewEvents,
    layersManager,
    updatedAt,
    layerHandler,
  } = ctx;
  const id = generate_id_from_entity(ev);
  const feature = ev.feature;

  const { point, billboard, text, polyline, polygon, model, scatter } = feature;

  const overscaledTileHandle = ev.overscaled_tile_handle;

  const tileHandle = overscaledTileHandle?.handle;

  const featureLayerId = ev.layer_id;

  // Captured once: the render-completion report is deferred until the mesh is
  // in its render/bake scene (see below), by which point `ev` may be gone.
  const bits = ev.bits;
  const renderedType =
    point || billboard || text || scatter
      ? "point"
      : model
        ? "model"
        : polyline
          ? "polyline"
          : polygon
            ? "polygon"
            : undefined;

  // A layer's labels and billboards in one tile share a pair group, so the
  // declutter pass can place each label with its billboard.
  const pairGroup = declutterPairGroup(featureLayerId, tileHandle);
  const obj = await renderFeature(
    ctx,
    feature,
    featureLayerId,
    pairGroup,
    abort.signal,
  )?.then((r) => {
    if (abort.signal.aborted) return r;
    // The glTF/Draco decode happened on the JS side, so report the actual
    // decoded GPU size back to the ledger (its compressed-payload estimate
    // undercounts Draco content). Draco decode inflates geometry markedly.
    if (model && r) {
      featureHandler.reportFeatureGpuBytes(ev.bits, sumModelGpuBytes(r));
      // Before `featureCreated` below, so evaluators read every set.
      const ids = r instanceof ModelMesh ? r._takeFeatureIds() : undefined;
      if (ids && featureHandler.reportFeatureIds(ev.bits, ids)) {
        console.warn(
          "Feature ID sets of featureIdLabels do not nest: a feature of the finest set lies in several features of another, and reads the first.",
        );
      }
    }
    // A tile's scatter shares the model's buffers; only their instances are
    // the tile's own, and their buffers are made as representations first
    // draw. `bits` is captured as a plain number: the reporter fires long
    // after this WASM event object is freed.
    if (scatter && r instanceof ScatterMesh) {
      const featureBits = ev.bits;
      r.setBytesReporter((bytes) =>
        featureHandler.reportFeatureGpuBytes(featureBits, bytes),
      );
    }
    if (!model && r instanceof Mesh) {
      reportFeatureJsBytes(
        featureHandler,
        ev.bits,
        r.material as Material,
        billboard && r instanceof InstancedSpriteMesh ? r : undefined,
      );
    }
    return r;
  });

  // Removed while the mesh was being built: the dispatcher tears the product
  // down, and the engine no longer waits for a report.
  if (abort.signal.aborted) return obj;

  if (!obj) {
    // renderFeature produced no mesh (e.g. empty geometry); still report
    // rendered so the tile's LOD/activation can advance, as before.
    if (renderedType) featureHandler.markFeatureIsRendered(renderedType, bits);
    return;
  }

  // Sprite should be handled by mesh itself.
  const transform = (polyline ?? polygon ?? model)?.transform;
  if (transform) {
    setTransform(obj, transform);
  }

  // Strokes draw after fills: sibling meshes are created asynchronously in
  // arbitrary order, and a fill drawn after a coplanar stroke either paints
  // over it (bake scene) or z-fights against its depth (MRT scene), so the
  // stacking must come from renderOrder, not insertion order. Only polylines
  // stroking polygon rings sit on a sibling fill; standalone line strokes
  // keep the base order — elevated, they would deterministically composite
  // over every marker and outline they merely cross (PolylineMesh skips the
  // depth test in the MRT scene).
  const strokesSiblingFills =
    polyline?.material.geometryTypes?.includes("polygon") ?? false;
  obj.renderOrder =
    obj instanceof PolylineMesh && strokesSiblingFills
      ? STROKE_RENDER_ORDER
      : FEATURE_RENDER_ORDER;

  // Tag the root for per-layer accounting (debug tooling walks the scenes).
  obj.userData.layerId = featureLayerId;

  // Add to MRT scene if not draped (draped features render to texturized scene)
  const isDraped =
    (obj instanceof PolygonMesh && obj.clampToGround) ||
    (obj instanceof PolylineMesh && obj.draped);

  if (obj instanceof HeatmapMesh) {
    ctx.viewContext._heatmaps?.scene(featureLayerId).add(obj);
  } else if (!isDraped) {
    const material = point?.material ?? billboard?.material ?? text?.material;
    overlayScene(material, scenes).add(obj);
  }

  meshes.set(id, obj);

  // `!= null` (not truthiness): the root vector tile's handle is 0, which is
  // falsy — a truthy check silently dropped root-tile draped meshes from the
  // texturized scene cache, leaving small datasets that render at z0 blank.
  if (isDraped && tileHandle != null) {
    // Insert the bakeable draped mesh into the per-tile cache now (it is fully built at
    // this point). Readiness/ancestor-fallback is decided entirely on the Rust side from
    // the ECS lifecycle, so no `scene_ready` is reported. Insert even when invisible —
    // the offscreen bake skips invisible meshes.
    const layerIndex = layerHandler?.getLayerIndex(featureLayerId);
    // Timing: the layer may have been removed before this event; skip the insert then (the
    // mesh object still exists, it just won't be baked for this layer).
    if (layerIndex != null) {
      texturizedSceneByTileCoordinates.add(
        tileHandle,
        featureLayerId,
        obj as Mesh,
        layerIndex,
      );
    }
    obj.addEventListener("removedFromWorld", () => {
      texturizedSceneByTileCoordinates.removeMesh(
        tileHandle,
        featureLayerId,
        obj as Mesh,
      );
    });
    obj.addEventListener("needsUpdate", () => {
      texturizedSceneByTileCoordinates.markDirty(tileHandle, featureLayerId);
    });
  }

  // Report render-completion to Rust only now that the mesh is in its render
  // (MRT) or bake (texturized) scene. For draped features this must follow the
  // `texturizedSceneByTileCoordinates.add` above: the Rust drape resolve flips a
  // terrain tile's vector source to this tile once its features report rendered,
  // so reporting before the offscreen scene existed left the terrain tile's
  // vector drape blank until a camera-move re-traverse.
  //
  // Text batches are the exception: the report drives the Rust tile-LOD swap,
  // and a text batch draws nothing until its labels finish async font shaping,
  // which the evaluator only kicks off further down. Reporting here swapped
  // the parent tile out for a child that couldn't draw yet — a tile-shaped
  // blank on every LOD refinement. Their report is deferred below.
  const isTextBatch = obj instanceof BatchedSdfTextMesh;
  if (renderedType && !isTextBatch) {
    featureHandler.markFeatureIsRendered(renderedType, bits);
  }

  if (obj instanceof PolygonMesh && polygon && polygon.outline_geometry) {
    const outline = await renderPolygonOutline(ctx, polygon);
    if (abort.signal.aborted) {
      outline.clear();
      return obj;
    }
    outline.renderOrder = FEATURE_RENDER_ORDER;
    outline.userData.layerId = featureLayerId;
    scenes.mrt.add(outline);

    obj.outline = outline;

    obj.addEventListener("removedFromWorld", () => {
      obj.outline?.clear();
      obj.outline?.removeFromParent();
    });
  }

  createdFeatures.add(obj);
  handleFeatureCreatedEventByLayerId(
    featureHandler,
    obj,
    viewEvents,
    layersManager,
    featureLayerId,
    ev.bits,
  );
  // Text batches also get their initial `featureUpdated` while still
  // invisible: tiles spawn inactive, and apps that style text through
  // `featureUpdated` must be able to populate label texts *before* the
  // tile-LOD swap flips this batch visible (per-label writes persist in the
  // label data texture, so styling hidden batches is safe). Otherwise labels
  // could not exist until after the swap, guaranteeing a blank activation.
  if (obj.visible || isTextBatch) {
    handleFeatureUpdatedEventByLayerId(
      viewEvents,
      layersManager,
      featureLayerId,
      ev.bits,
      updatedAt,
    );
  }

  // The evaluator runs synchronously inside the emits above, so any font
  // preparation it *started* is in flight now. Report the text batch rendered
  // only once those land, so the Rust swap waits until this batch can draw.
  // The timeout only bounds a hung font fetch — a late or post-removal report
  // is a safe no-op on the Rust side.
  //
  // With declutter on, the evaluator's setters park unprepared text on anchor
  // visibility instead of preparing it (BatchedSdfTextMesh.setTextByBatchIndex),
  // so nothing is in flight here and this resolves immediately. That is
  // deliberate and must stay that way: promotion needs the batch visible,
  // visibility needs this report, so waiting on parked labels would deadlock
  // the cycle until the timeout and stall every text tile's swap. Continuity
  // across decluttered swaps comes from the placement handoff in `setActive`.
  if (renderedType && obj instanceof BatchedSdfTextMesh) {
    void obj.whenLabelsSettled(TEXT_LABELS_SETTLE_TIMEOUT_MS).then(() => {
      if (abort.signal.aborted) return;
      featureHandler.markFeatureIsRendered(renderedType, bits);
      ctx.renderFlag.forceUpdate = true;
    });
  }

  return obj;
}

export async function processRenderableFeatureChanged(
  ctx: EventContext,
  obj: Mesh | Sprite | Object3D,
  ev: RenderableFeatureChangedEvent,
) {
  const {
    scenes,
    texturizedSceneByTileCoordinates,
    viewEvents,
    layersManager,
    updatedAt,
  } = ctx;

  const layerId = ev.layer_id;

  const overscaledTileHandle = ev.overscaled_tile_handle;
  const tileHandle = overscaledTileHandle?.handle;

  const { point, billboard, text, polyline, polygon, model, scatter } =
    ev.feature;

  const active =
    (point ?? billboard ?? text ?? polyline ?? polygon ?? model ?? scatter)
      ?.active ?? true;

  // Capture visibility before material updates to detect changes
  const prevVisible = obj.visible;

  if (obj instanceof InstancedSpriteMesh && point) {
    processPointChanged(obj, point, active);
  }
  if (obj instanceof HeatmapMesh && point) {
    obj._update(point);
  }
  if (obj instanceof InstancedSpriteMesh && billboard) {
    await processBillboardChanged(obj, billboard, active);
  }

  if (obj instanceof BatchedSdfTextMesh && text) {
    await processTextChanged(obj, text, active);
  }

  // `depthTest` may have flipped at runtime, changing which scene a sprite or
  // text feature belongs to (transparent for always-on-top overlays, MRT
  // otherwise). Re-route based on the incoming material; Three's `add()`
  // reparents safely, and the guard keeps draped/model/polygon/polyline
  // features untouched.
  if (obj instanceof InstancedSpriteMesh || obj instanceof BatchedSdfTextMesh) {
    const material = point?.material ?? billboard?.material ?? text?.material;
    const target = overlayScene(material, scenes);
    if (obj.parent !== target) {
      target.add(obj);
      ctx.renderFlag.forceUpdate = true;
    }
  }
  if (obj instanceof ModelMesh && model) {
    processModelChanged(obj, model, active);
  }
  if (obj instanceof ScatterMesh && scatter) {
    // Fresh positions after a terrain update; none when only the material
    // changed while the instances were hidden.
    const position = scatter.geometry.position;
    obj.updateInstances(
      scatter,
      (position && ctx.buf.removeF32(position.data)) || undefined,
    );
  }
  if (obj instanceof PolylineMesh && polyline) {
    processPolylineChanged(obj, polyline, active);
  }
  if (obj instanceof PolygonMesh && polygon) {
    processPolygonChanged(obj, polygon, active);

    if (obj.outline) {
      processPolygonOutlineChanged(obj.outline, polygon, active);
    }
  }

  // A draped feature's material/visibility changed: bump the layer scene's revision so the
  // consuming TileMesh re-bakes (invisible meshes stay in the scene and are skipped at bake).
  // Cache membership is owned by CREATE / `removedFromWorld`; a runtime `clampToGround` flip
  // is not handled here (rare — the flag is set once at mesh init).
  if (
    ((obj instanceof PolygonMesh && obj.clampToGround) ||
      (obj instanceof PolylineMesh && obj.draped)) &&
    tileHandle != null // the root tile's handle is 0 (falsy)
  ) {
    texturizedSceneByTileCoordinates.markDirty(tileHandle, layerId);
  }

  // Emit visibility changed event if visibility actually changed after material updates
  if (prevVisible !== obj.visible) {
    handleFeatureVisibilityChangedEventByLayerId(
      layersManager,
      layerId,
      ev.bits,
      obj.visible,
    );
  }

  // Point, billboard and text should be handled by their mesh.
  const transform = (polyline ?? polygon ?? model)?.transform;

  // This should be handled after the asynchronous process to avoid a conflict.
  if (transform) {
    setTransform(obj, transform);
  }

  obj.updateMatrix();

  // Re-emit `featureUpdated` (which re-runs the layer's registered evaluator
  // over this whole feature set) only when the set is actually displayed at the
  // current LOD. `obj.visible` is not that signal for draped meshes: they stay
  // visible while built so they remain stable bakeable drape sources (see
  // PolygonMesh._update), so gating on it alone re-evaluated every built draped
  // tile on every activation flip during zoom. The evaluator's per-feature
  // values persist in the batch data texture, and user-driven restyles reach
  // inactive sets through `Layer.forceUpdate`, so skipping inactive sets here
  // is safe.
  if (obj.visible && active) {
    handleFeatureUpdatedEventByLayerId(
      viewEvents,
      layersManager,
      layerId,
      ev.bits,
      updatedAt,
    );
  }
}
