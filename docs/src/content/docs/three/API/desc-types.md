---
title: Descriptor Types
description: API Reference for Layer, BaseHandle, and BaseDesc types
sidebar:
  order: 950
---

In navara_three, Descriptors are classified into the following 4 types:

1. **Resource Layers** - Layers that load and display geographic data from external data sources (raster tiles, terrain, GeoJSON, 3D Tiles, etc.)
2. **Mesh Descs** - Descriptors that add 3D mesh objects to the scene
3. **Effect Descs** - Descriptors that apply post-processing effects
4. **Light Descs** - Descriptors that manage scene lighting

Resource layers and other Descriptors (mesh, effect, light) return different handle classes.

## Layer

A handle class for controlling resource layers (imagery, terrain, GeoJSON, 3D Tiles, etc.). Returned when adding a resource layer with `ThreeView.addLayer()`.

### Properties

#### id

**Type:** `string`

**Description:** The unique identifier of the layer.

#### tileset

**Type:** `Tiles3dTileset | undefined`

**Description:** The root tileset JSON of a `3d-tiles` layer, once it has loaded (see [`tilesetLoaded`](#tilesetloaded)). `undefined` until then, while a source update reloads it, and for other layer types. See [3D Tiles metadata](../../source/3d-tiles-source/#metadata).

### Methods

#### update()

Updates the layer settings.

**Syntax:**

```typescript
update(l: LayerDescription): void
```

**Parameters:**

- `l`: New layer settings

**Example:**

```typescript
const geoJsonSource = view.addSource({
  type: "geojson",
  url: "https://example.com/data.geojson",
});

const geoJsonHandle = view.addLayer({
  type: "vector",
  source: geoJsonSource,
  point: { color: 0xff0000 },
});

// Update layer settings
geoJsonHandle.update({
  type: "vector",
  source: geoJsonSource,
  point: { color: 0x00ff00 },
});
```

#### delete()

Removes the layer from the scene and releases resources. Do not use the layer after deletion.

**Syntax:**

```typescript
delete(): void
```

**Example:**

```typescript
geoJsonHandle.delete();
```

#### forceUpdate()

Marks the layer for update on the next frame: `featureUpdated` fires for every feature set of the layer, and their evaluate callbacks run again.

**Syntax:**

```typescript
forceUpdate(options?: { batchIds?: readonly (number | undefined)[] }): void
```

**Parameters:**

- `options.batchIds` :since[0.3.2]: Re-evaluates only these features, identified by the `batchId` that evaluate callbacks and picked features carry. `featureUpdated` then fires only for the feature sets holding them, and `evaluate()` calls back only for them. Entries that are `undefined` or no longer loaded are skipped. A highlight that follows the pointer costs two features this way, however many features the layer holds. An evaluate callback returns every value on every evaluation: a value a feature already has costs no upload. A listener that keeps state between evaluations keeps it per feature, since an evaluation with `batchIds` covers only some features of a set.

**Example:**

```typescript
// Trigger re-evaluation after style changes
layer.forceUpdate();

// Re-evaluate only the feature the pointer left and the one it entered
let hovered: number | undefined;
view.on("featureHover", (info) => {
  if (info?.batchId === hovered) return;
  layer.forceUpdate({ batchIds: [hovered, info?.batchId] });
  hovered = info?.batchId;
});
```

#### getFeatureSetContent()

Returns the source content a feature set was loaded from: the same value as `content` in its [`featureCreated`](#featurecreated) event. Returns `undefined` for a feature set without source content information, and once the feature set is removed.

**Syntax:**

```typescript
getFeatureSetContent(featureSetId: FeatureSetId): FeatureSetContent | undefined
```

**Example:**

```typescript
view.on("featureClick", (info) => {
  if (info?.featureSetId === undefined) return;
  const content = layer.getFeatureSetContent(info.featureSetId);
  if (content?.type === "3d-tiles") {
    console.log(content.credit, content.metadata?.tile);
  }
});
```

### Events

:::note
For the data structure behind these events (Layer, FeatureSet, Feature, Batch), see [Layers & Descriptors](../../introduction/about-layer/#layer-data-structure). For the `FeatureEvaluator` class used in event callbacks, see [FeatureEvaluator](../feature-evaluator/).
:::

#### featureCreated

**Description:** Fires when a new feature set is created within the layer.

**Handler Type:**

```typescript
(params: FeatureCreatedParams) => void
```

**FeatureCreatedParams:**

| Property | Type | Description |
|----------|------|-------------|
| `featureSetId` | `FeatureSetId` | Unique identifier of the created feature set |
| `evaluator` | `FeatureEvaluator` | Evaluator class used for feature styling |
| `content` | `FeatureSetContent \| undefined` | The source content the feature set was loaded from, discriminated by `type`. For 3D Tiles, `{ type: "3d-tiles", credit?, metadata?, featureIdSets? }`: `credit` is the glTF `asset.copyright`, `metadata` is the 3D Tiles metadata of the tile, content and group (see [3D Tiles metadata](../../source/3d-tiles-source/#metadata)), and `featureIdSets` lists the `{ label, featureCount }` feature ID sets the glTF declares (see [Feature ID sets](../../source/3d-tiles-source/#feature-id-sets)) :since[0.3.2]. `undefined` for other layers |

**Example:**

```typescript
layer.on("featureCreated", ({ evaluator }) => {
  console.log("Feature set created:", evaluator.featureSetId);
});
```

#### featureUpdated

**Description:** Fires when a feature set within the layer is updated.

**Handler Type:**

```typescript
(params: FeatureUpdatedParams) => void
```

**FeatureUpdatedParams:**

| Property | Type | Description |
|----------|------|-------------|
| `featureSetId` | `FeatureSetId` | Unique identifier of the updated feature set |
| `evaluator` | `FeatureEvaluator` | Evaluator class used for feature styling |
| `updatedAt` | `number` | Update timestamp |
| `batchIds` :since[0.3.2] | `ReadonlySet<number> \| undefined` | The batch ids given to `forceUpdate({ batchIds })` when only those features are re-evaluated. `undefined` when every feature of the set is |

**Example:**

```typescript
layer.on("featureUpdated", ({ evaluator }) => {
  evaluator.evaluate(({ properties }) => {
    const height = properties?.["height"] as number;
    return {
      color: new Color().setStyle(height > 50 ? "#ff0000" : "#00ff00"),
    };
  });
});
```

#### featureVisibilityChanged

**Description:** Fires when the visibility of a feature set changes.

**Handler Type:**

```typescript
(params: FeatureVisibilityChangedParams) => void
```

**FeatureVisibilityChangedParams:**

| Property | Type | Description |
|----------|------|-------------|
| `featureSetId` | `FeatureSetId` | Identifier of the feature set whose visibility changed |
| `visible` | `boolean` | Whether the feature set is now visible |

#### featureRemoved

**Description:** Fires when a feature set is removed from the layer.

**Handler Type:**

```typescript
(params: FeatureRemovedParams) => void
```

**FeatureRemovedParams:**

| Property | Type | Description |
|----------|------|-------------|
| `featureSetId` | `FeatureSetId` | Identifier of the removed feature set |

#### tilesetLoaded

**Description:** Fires when a `3d-tiles` layer loads its root tileset JSON, and again when a source update reloads it. The value is also available as [`tileset`](#tileset).

**Handler Type:**

```typescript
(tileset: Tiles3dTileset) => void
```

**Tiles3dTileset:**

| Property | Type | Description |
|----------|------|-------------|
| `metadata` | `Tiles3dMetadataEntity \| undefined` | The tileset's own metadata entity |
| `schema` | `Record<string, unknown> \| undefined` | The `schema` object of the tileset JSON |

#### updated

**Description:** Fires after `update()` (or `view.updateLayerById()`) applies a new configuration. The handler receives the configuration as it was passed in.

**Handler Type:**

```typescript
(l: LayerDescription) => void
```

**Example:**

```typescript
layer.on("updated", (description) => {
  console.log("Layer updated", description);
});
```

#### deleted

**Description:** Fires when the layer is deleted.

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
layer.on("deleted", () => {
  console.log("Layer has been deleted");
});
```

#### transitionStart :since[0.3.2]

**Description:** Fires on the first frame a [transition](../feature-evaluator/#transition-type) of the layer's features blends in, after its `delay`, when none of them was blending before.

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
layer.on("transitionStart", () => {
  console.log("Features started moving");
});
```

#### transitionEnd :since[0.3.2]

**Description:** Fires after the frame the last running [transition](../feature-evaluator/#transition-type) of the layer's features ends in. A feature set removed while it moves, such as a tile that unloads, counts as ended, and so do the transitions running when the view is disposed: it fires during `view.dispose()`, after the meshes are removed.

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
// Delete the layer once its features have faded out
layer.once("transitionEnd", () => layer.delete());
layer.forceUpdate(); // Its evaluate callback now returns show: false and opacity: 0 with a transition
```

---

## BaseHandle

A handle class for controlling mesh descriptors, light descriptors, and effect descriptors. Returned when adding a Descriptor with `ThreeView.addMesh()`, `ThreeView.addLight()`, or `ThreeView.addEffect()`.

### Properties

#### id

**Type:** `string`

**Description:** The unique identifier of the object.

**Example:**

```typescript
// SkyMeshDesc must be registered
const skyHandle = view.addMesh<SkyMeshDesc>({ sky: {} });
console.log("Object ID:", skyHandle.id);
```

#### visible

**Type:** `boolean`

**Description:** Whether the object is visible in the scene.

**Example:**

```typescript
// Check visibility
console.log("Visible:", skyHandle.visible);

// Toggle visibility
skyHandle.visible = false;
```

#### ref

**Type:** `T` (subclass of BaseDesc)

**Description:** Provides direct access to the underlying Descriptor instance. Use this to access Descriptor-specific methods and properties not exposed through the handle.

**Example:**

```typescript
// SkyMeshDesc must be registered
const skyHandle = view.addMesh<SkyMeshDesc>({ sky: {} });

// Access the underlying Descriptor instance
const skyDesc = skyHandle.ref;
```

### Methods

#### update()

Updates Descriptor settings with a partial update. Only the specified properties are changed. Others remain unchanged.

**Syntax:**

```typescript
update(updates: UpdateConfig): void
```

**Parameters:**

- `updates`: A partial configuration object containing the properties to update

**Example:**

```typescript
// SkyMeshDesc must be registered
const skyHandle = view.addMesh<SkyMeshDesc>({ sky: {} });

// Update settings
skyHandle.update({ sky: { sunAngularRadius: 0.05 } });
```

#### delete()

Removes the object from the scene and releases resources. Do not use the handle after deletion.

**Syntax:**

```typescript
delete(): void
```

**Example:**

```typescript
skyHandle.delete();
```

### Events

#### deleted

**Description:** Fires when the object is deleted.

**Handler Type:**

```typescript
() => void
```

**Example:**

```typescript
skyHandle.on("deleted", () => {
  console.log("Sky object has been deleted");
});
```

---

## BaseDesc

An abstract base class for mesh descriptors, light descriptors, and effect descriptors. Extend this class to create custom descriptor types.

These descriptors differ from resource layers in that they are purely client-side and do not load data from external sources. They directly create Three.js objects.

### Type Parameters

- `Config` - The Descriptor configuration type (extends BaseDescConfig)
- `UpdateConfig` - Updatable configuration properties (extends BaseDescConfigUpdate)
- `Instance` - The underlying Three.js object type that the Descriptor creates
- `CustomEvent` - Additional custom events that the Descriptor can fire

### Properties

#### id

**Type:** `string`

**Description:** The unique identifier of the object. Specified via `config.id` or auto-generated.

#### visible

**Type:** `boolean`

**Description:** Gets or sets whether the object is currently visible.

### Methods

#### onCreate() (abstract)

Called when the Descriptor is added to the scene. Override to create Three.js objects. You must initialize `this._instance` and add it to the appropriate scene here.

**Syntax:**

```typescript
abstract onCreate(): void
```

#### onUpdateConfig()

Called when the Descriptor configuration is updated via `BaseHandle.update()`. Override to handle custom configuration updates.

**Syntax:**

```typescript
onUpdateConfig(updates: UpdateConfig): void
```

**Parameters:**

- `updates`: The configuration properties being updated

#### onDestroy()

Called when the object is removed via `BaseHandle.delete()`. Override to clean up resources. Remember to call `super.onDestroy()`.

**Syntax:**

```typescript
onDestroy(): void
```

### Example

```typescript
import { BaseDesc, type BaseDescConfig } from "@navaramap/three";
import { BoxGeometry, Mesh, MeshBasicMaterial } from "three";

// Define custom configuration type
type MyBoxConfig = BaseDescConfig & {
  size?: number;
  color?: number;
};

// Create custom Descriptor
class MyBoxDesc extends BaseDesc<MyBoxConfig, MyBoxConfig, Mesh> {
  private size: number;
  private color: number;

  constructor(view: ThreeView, ctx: ViewContext, config: MyBoxConfig) {
    super(view, ctx, config);
    this.size = config.size ?? 1;
    this.color = config.color ?? 0xff0000;
  }

  onCreate() {
    const geometry = new BoxGeometry(this.size, this.size, this.size);
    const material = new MeshBasicMaterial({ color: this.color });
    this._instance = new Mesh(geometry, material);
    this.ctx.scenes.opaque.add(this._instance);
  }

  onUpdateConfig(updates: MyBoxConfig) {
    super.onUpdateConfig(updates);

    if (updates.color !== undefined && this._instance) {
      (this._instance.material as MeshBasicMaterial).color.set(updates.color);
    }
  }

  onDestroy() {
    if (this._instance) {
      this.ctx.scenes.opaque.remove(this._instance);
      this._instance.geometry.dispose();
      (this._instance.material as MeshBasicMaterial).dispose();
    }
    super.onDestroy();
  }
}
```

### BaseDescConfig

Base configuration options common to all mesh, effect, and light descriptors.

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| `id` | `string \| undefined` | Auto-generated | Custom ID for the object |
| `visible` | `boolean \| undefined` | `true` | Whether to display the object |
