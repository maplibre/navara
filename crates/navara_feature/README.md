# navara_feature

ECS-based feature rendering plugin for Navara. Handles the lifecycle of geographic features (point, billboard, text, polyline, polygon, model) — from batched geometry components to renderable entities consumed by the rendering engine.

## Architecture Overview

```mermaid
graph TB
    subgraph "External Crates (navara_geojson, navara_mvt, etc.)"
        EXT[Spawn entity with<br/>BatchedFeature + geometry + material + marker]
        EXT_MODEL[Spawn entity with<br/>ModelGeometry + ModelMaterial + ModelBin]
    end

    subgraph "navara_feature (FeaturePlugin)"
        subgraph "Point / Billboard / Text (Update, chained)"
            T1["transfer_batched_mesh<br/>Detects Added&lt;BatchedFeature&gt;<br/>Direct transfer via From trait"]
            U1[update_height_by_terrain_for_batched<br/>Adjusts height from terrain tiles]
            R1[remove_batched_feature<br/>Cleans up on Deleted]
            T1 --> U1 --> R1
        end
        subgraph "Polyline (Update, chained)"
            T2["transfer_batched_mesh<br/>Spawns worker task, then reads result"]
            U2[update_height_by_terrain]
            R2[remove_batched_feature]
            T2 --> U2 --> R2
        end
        subgraph "Polygon (Update, chained)"
            T4["transfer_batched_mesh<br/>Spawns worker task, then reads result"]
            UP[update_polygon<br/>Apply material changes]
            U4[update_height_by_terrain<br/>Recalculate min_max_heights]
            R4[remove_batched_feature]
            T4 --> UP --> U4 --> R4
        end
        subgraph "Model (Update, chained)"
            T3["transfer_mesh<br/>Detects Added&lt;ModelGeometry&gt;<br/>Direct transfer"]
            R3[remove_batched_feature]
            T3 --> R3
        end
        subgraph "Events"
            C[event::commit — PostUpdate<br/>Push added/changed/removed to EventStore]
            D[event::despawn — PreUpdate<br/>Despawn Deleted RenderableFeature entities]
        end
    end

    RF[RenderableFeature entity]
    ES[EventStore → Rendering Engine]

    EXT --> T1
    EXT --> T2
    EXT --> T4
    EXT_MODEL --> T3
    T1 -->|spawn| RF
    T2 -->|spawn| RF
    T4 -->|spawn| RF
    T3 -->|spawn| RF
    RF --> C --> ES
```

## How to Trigger Rendering

Other crates trigger `navara_feature`'s systems by spawning an ECS entity with the right set of components. The systems detect new entities and spawn a corresponding `RenderableFeature`.

### Required Components (Point / Billboard / Text / Polyline / Polygon)

| Component | Description |
|-----------|-------------|
| **Marker** (`PointMarker`, `BillboardMarker`, `TextMarker`, `PolylineMarker`, `PolygonMarker`) | Identifies the feature type for system queries |
| **Material** (`PointMaterial`, `BillboardMaterial`, `TextMaterial`, `PolylineMaterial`, `PolygonMaterial`) | Visual appearance configuration |
| **`BatchedFeature`** | Triggers `transfer_batched_mesh` — detected via `Added<BatchedFeature>` (point types) or a missing worker task (polyline/polygon) |
| **Batched Geometry** (`BatchedPointGeometry`, `BatchedPolylineGeometry`, `BatchedPolygonGeometry`) | Geometry data stored as handles into `BufferStore` |
| **`FeatureBatchId`** | Batch ID linking to BatchTable properties |
| **`GlobalBatchIds`** | Per-vertex batch IDs (handle into BufferStore) |
| **`FeatureId`** | Mutable — set by `transfer_batched_mesh` to point to the spawned RenderableFeature |
| **`LayerId`** | Layer identifier for grouping and lifecycle management |

### Required Components (Model)

Model features follow a different pattern — they don't use `BatchedFeature` or batched geometry components:

| Component | Description |
|-----------|-------------|
| **`ModelGeometry`** | Coordinates and CRS — triggers `transfer_mesh` via `Added<ModelGeometry>` |
| **`ModelMaterial`** | Visual appearance (size, rotation, etc.) |
| **`ModelBin`** | Binary model data (GLB) |
| **`FeatureBatchId`** | Optional batch ID |
| **`GlobalBatchIds`** | Optional per-vertex batch IDs |
| **`FeatureId`** | Mutable — set to point to spawned RenderableFeature |
| **`LayerId`** | Layer identifier |

### Example (conceptual)

```rust,ignore
commands.spawn((
    PointMarker,
    point_material.clone(),
    BatchedFeature::default(),
    batched_point_geometry,  // built via PointGeometryAccumulator
    FeatureBatchId(batch_id),
    global_batch_ids,
    FeatureId::default(),
    LayerId("my_layer".to_string()),
));
// navara_feature's transfer_batched_mesh will automatically detect this
// and spawn a RenderableFeature::Point entity.
```

> In practice, you don't spawn these manually — `GeometryGroups::finalize()` in `navara_feature_component` handles it. See `navara_geojson` and `navara_mvt` for real usage.

## System Pipeline

The `transfer_batched_mesh` systems form `FeatureTransferSet`, which runs before the layer updates in `VectorTileSet::Prepare` (`navara_ecs`): an update then sees the `RenderableFeature`s transferred in the same frame. A feature not transferred yet (a polyline or polygon whose tessellation is still in a worker task, or a feature built in the frame of the update) takes its `BatchedFeature`'s material when it is transferred, so a layer update writes that material through `UntransferredFeatureMaterials` (`navara_feature_component::batch`). `update_polygon` forms `UpdatePolygonSet`, which runs after the layer updates, so the `UpdatePolygon` an update spawns applies in the same frame.

### Point / Billboard / Text — Direct Transfer (3-stage chain)

1. **`transfer_batched_mesh`** — Queries `Added<BatchedFeature>` with the appropriate marker. Converts `BatchedPointGeometry` → `TransferablePointGeometry` via the `From` trait (zero-copy handle forwarding) and spawns `RenderableFeature::Point` / `Billboard` / `Text` immediately.

2. **`update_height_by_terrain_for_batched`** — Adjusts feature positions based on terrain tile data. Runs when new terrain tiles are loaded (`Added<TileMeshMarker>`), the feature's `should_recalculate_height` flag is set, or the feature uses `clamp_to_ground`.

3. **`remove_batched_feature`** — Triggered when `Deleted` is inserted on a `BatchedFeature` entity. Destroys RenderableFeature geometry buffers, removes batch ID mappings, cleans up BufferStore handles, and despawns entities.

### Polyline — Worker-based Transfer (3-stage chain)

1. **`transfer_batched_mesh`** — Spawns a worker task entity (`ConstructPolylineBatchedFeatureWorkerTaskBundle`) for tessellation for a feature that has none yet. On subsequent frames, checks if the worker task has completed. When the result is ready, reads the tessellated geometry and spawns `RenderableFeature::Polyline`.

2. **`update_height_by_terrain`** — Samples terrain height within the polyline's extent and updates `min_max_heights` for the shader.

3. **`remove_batched_feature`** — Same as point types, plus cleans up worker task results if tessellation completed but the RenderableFeature was not yet created.

### Polygon — Worker-based Transfer (4-stage chain)

1. **`transfer_batched_mesh`** — Spawns a worker task entity (`ConstructPolygonBatchedFeatureWorkerTaskBundle`) for tessellation for a feature that has none yet. When the result is ready, reads the tessellated geometry and spawns `RenderableFeature::Polygon`.

2. **`update_polygon`** — Applies material changes (e.g., from `UpdatePolygon` events) to existing rendered polygons.

3. **`update_height_by_terrain`** — Recalculates `min_max_heights` from material height/extruded_height and updates bounding sphere.

4. **`remove_batched_feature`** — Same as point types, plus cleans up worker task results if tessellation completed but the RenderableFeature was not yet created.

### Model — Direct Transfer (2-stage chain)

1. **`transfer_mesh`** — Queries `Added<ModelGeometry>` (not `Added<BatchedFeature>`). Computes world-space position and rotation from coordinates, CRS, and material settings. Supports both standard model placement (with optional rotation to align with globe surface) and point cloud mode. Spawns `RenderableFeature::Model` with the GLB binary data (`ModelBin`).

2. **`remove_batched_feature`** — Cleans up `ModelBin` buffer handle, batch IDs, and despawns entities.

> Note: Model has **no terrain height update system** — height adjustment is handled at spawn time via material settings.

### Features of pooled tiles (`Dormant`)

The features of a vector tile in the memory budget's retention pool are marked `Dormant` (batched and renderable entities alike), so the systems that run every frame do not visit them: polygon and polyline `transfer_batched_mesh` start no construction for them, the `update_height_by_terrain` systems skip them, and `event::commit` scans only the features without the marker. Every change such a feature takes still reaches the frontend:

- `clear_caches` (`navara_vector_tile`) marks the features of a tile it pools `DormantAfterCommit`: the commit of that frame emits their deactivation, then makes them `Dormant`.
- A layer update of a dormant feature calls `emit_dormant_change`, which swaps `Dormant` for `DormantAfterCommit` for that frame: the frontend re-applies the feature (and re-bakes a drape the pooled tile may still back).
- A construction that lands while the tile is pooled is handed over at once; its `RenderableFeature` is spawned `DormantAfterCommit`, so its add is emitted.
- When the traversal reaches the tile again, `clear_caches` removes the markers, and a feature pooled before its construction started gets it then.

## Event System

| Schedule | System | Purpose |
|----------|--------|---------|
| `PreUpdate` | `event::despawn` | Despawns `RenderableFeature` entities marked `Deleted` |
| `PostUpdate` | `event::commit` | Pushes added/changed/removed `RenderableFeature` entities to `EventStore` for the rendering engine, skipping `Dormant` ones, then turns `DormantAfterCommit` features `Dormant` |

## Supported Feature Types

| Type | Marker | Trigger | Geometry Source | Transfer Method |
|------|--------|---------|----------------|-----------------|
| Point | `PointMarker` | `Added<BatchedFeature>` | `BatchedPointGeometry` | Direct (From trait) |
| Billboard | `BillboardMarker` | `Added<BatchedFeature>` | `BatchedPointGeometry` | Direct (From trait) |
| Text | `TextMarker` | `Added<BatchedFeature>` | `BatchedPointGeometry` | Direct (From trait) |
| Polyline | `PolylineMarker` | No worker task yet | `BatchedPolylineGeometry` | Worker task |
| Polygon | `PolygonMarker` | No worker task yet | `BatchedPolygonGeometry` | Worker task |
| Model | `ModelMarker` | `Added<ModelGeometry>` | `ModelGeometry` + `ModelBin` | Direct |

## Cross-Crate Relationship

```mermaid
graph LR
    GJ[navara_geojson] -->|"GeometryGroups::finalize()"| FC[navara_feature_component<br/>BatchedFeature entities]
    MVT[navara_mvt] -->|"GeometryGroups::finalize()"| FC
    FC --> F[navara_feature<br/>RenderableFeature]
    F -->|"EventStore"| RE[Rendering Engine]
```
