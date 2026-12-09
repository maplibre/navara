import {
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  type Object3D,
} from "three";
import { describe, expect, it } from "vitest";

import {
  featureIdTextureSet,
  featureIndexAttribute,
  gltfFeatureIdsOf,
  shareAttributes,
  NO_FEATURE_ID,
  vertexFeatureIds,
  vertexGlobalBatchIds,
} from "./modelBatchIds";

describe("vertexGlobalBatchIds", () => {
  const globalBatchIds = [100, 200, 300];

  it("maps each vertex's feature index to its global batch id", () => {
    const featureIndices = new BufferAttribute(new Uint16Array([2, 0, 1]), 1);

    expect(
      Array.from(vertexGlobalBatchIds(featureIndices, globalBatchIds)),
    ).toEqual([300, 100, 200]);
  });

  it("reads 1-byte indices padded to a 4-byte stride", () => {
    // The padding bytes are not indices.
    const bytes = new Uint8Array([2, 9, 9, 9, 0, 9, 9, 9, 1, 9, 9, 9]);
    const featureIndices = new InterleavedBufferAttribute(
      new InterleavedBuffer(bytes, 4),
      1,
      0,
    );

    expect(
      Array.from(vertexGlobalBatchIds(featureIndices, globalBatchIds)),
    ).toEqual([300, 100, 200]);
  });

  it("gives 0 to an index without a global batch id", () => {
    const featureIndices = new BufferAttribute(new Uint8Array([5]), 1);

    expect(
      Array.from(vertexGlobalBatchIds(featureIndices, globalBatchIds)),
    ).toEqual([0]);
  });
});

describe("featureIndexAttribute", () => {
  const gltf = { propertyTable: undefined };

  const geometry = () => {
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(new Float32Array(9), 3));
    return g;
  };

  const withFeatureIds = <T extends Object3D>(
    object: T,
    extension: "EXT_instance_features" | "EXT_mesh_features",
    set: object,
  ) => {
    object.userData.gltfExtensions = { [extension]: { featureIds: [set] } };
    return object;
  };

  it("reads the named instance attribute, not the vertex one", () => {
    const g = geometry();
    const instance = new InstancedBufferAttribute(new Float32Array([1, 0]), 1);
    g.setAttribute("_FEATURE_ID_1", instance);
    g.setAttribute(
      "_feature_id_1",
      new BufferAttribute(new Float32Array(3), 1),
    );
    const mesh = withFeatureIds(
      new InstancedMesh(g, undefined, 2),
      "EXT_instance_features",
      { attribute: 1 },
    );

    expect(featureIndexAttribute(mesh, gltf)).toBe(instance);
  });

  it("numbers instances for implicit instance feature IDs of a group node", () => {
    const mesh = new InstancedMesh(geometry(), undefined, 3);
    withFeatureIds(new Group(), "EXT_instance_features", {}).add(mesh);

    const indices = featureIndexAttribute(mesh, gltf);
    expect(indices).toBeInstanceOf(InstancedBufferAttribute);
    expect(Array.from(indices?.array ?? [])).toEqual([0, 1, 2]);
  });

  it("numbers vertices for implicit vertex feature IDs", () => {
    const mesh = withFeatureIds(new Mesh(geometry()), "EXT_mesh_features", {});

    const indices = featureIndexAttribute(mesh, gltf);
    expect(indices).not.toBeInstanceOf(InstancedBufferAttribute);
    expect(Array.from(indices?.array ?? [])).toEqual([0, 1, 2]);
  });

  it("reads the vertex feature IDs of a mesh next to instanced ones", () => {
    const g = geometry();
    const vertex = new BufferAttribute(new Float32Array(3), 1);
    g.setAttribute("_feature_id_0", vertex);
    const mesh = withFeatureIds(new Mesh(g), "EXT_mesh_features", {
      attribute: 0,
    });
    withFeatureIds(new Group(), "EXT_instance_features", {}).add(mesh);

    expect(featureIndexAttribute(mesh, gltf)).toBe(vertex);
  });

  it("gives no feature IDs for a set of another property table", () => {
    const g = geometry();
    g.setAttribute(
      "_feature_id_0",
      new BufferAttribute(new Float32Array(3), 1),
    );
    const mesh = withFeatureIds(new Mesh(g), "EXT_mesh_features", {
      attribute: 0,
      propertyTable: 1,
    });

    expect(featureIndexAttribute(mesh, { propertyTable: 0 })).toBeUndefined();
  });

  it("gives no feature IDs for IDs in a texture", () => {
    const mesh = withFeatureIds(new Mesh(geometry()), "EXT_mesh_features", {
      texture: { index: 0 },
    });

    expect(featureIndexAttribute(mesh, gltf)).toBeUndefined();
  });

  describe("featureIdTextureSet", () => {
    it("gives the default set when it reads a texture", () => {
      const mesh = withFeatureIds(new Mesh(geometry()), "EXT_mesh_features", {
        featureCount: 4,
        texture: { index: 1, channels: [0] },
        propertyTable: 0,
      });

      expect(featureIdTextureSet(mesh, { propertyTable: 0 })).toMatchObject({
        featureCount: 4,
        texture: { index: 1 },
      });
    });

    it("gives none for an attribute set", () => {
      const mesh = withFeatureIds(new Mesh(geometry()), "EXT_mesh_features", {
        attribute: 0,
      });

      expect(featureIdTextureSet(mesh, gltf)).toBeUndefined();
    });

    it("gives none when the node's instance set takes precedence", () => {
      const mesh = withFeatureIds(
        new InstancedMesh(geometry(), undefined, 2),
        "EXT_mesh_features",
        { texture: { index: 0 } },
      );
      withFeatureIds(new Group(), "EXT_instance_features", {}).add(mesh);

      expect(featureIdTextureSet(mesh, gltf)).toBeUndefined();
    });

    it("gives the set of the first label when it reads a texture", () => {
      const mesh = withSets(new Mesh(geometry()), [
        { attribute: 0 },
        { label: "facade", texture: { index: 2 }, propertyTable: 1 },
      ]);

      expect(
        featureIdTextureSet(mesh, {
          propertyTable: undefined,
          labels: ["facade"],
        }),
      ).toMatchObject({ texture: { index: 2 } });
    });
  });

  /** A mesh whose primitive declares `sets` in `EXT_mesh_features`. */
  const withSets = <T extends Object3D>(object: T, sets: object[]) => {
    object.userData.gltfExtensions = {
      EXT_mesh_features: { featureIds: sets },
    };
    return object;
  };

  const attribute = (values: number[]) =>
    new BufferAttribute(new Float32Array(values), 1);

  /** Three vertices: building IDs on set 0, unlabeled part IDs on set 1. */
  const buildingsAndParts = () => {
    const g = geometry();
    g.setAttribute("_feature_id_0", attribute([0, 0, 1]));
    g.setAttribute("_feature_id_1", attribute([4, 5, 6]));
    return withSets(new Mesh(g), [
      { label: "building", attribute: 0, propertyTable: 0 },
      { attribute: 1, propertyTable: 1 },
    ]);
  };

  it("gives no feature IDs to a glTF mesh without feature ID sets", () => {
    expect(featureIndexAttribute(new Mesh(geometry()), gltf)).toBeUndefined();
  });

  describe("with labels", () => {
    // standard: EXT_mesh_features "Feature ID" (label)
    // ref: https://github.com/CesiumGS/glTF/tree/proposal-EXT_mesh_features/extensions/2.0/Vendor/EXT_mesh_features#feature-id
    it("reads the set of the first label, an unlabeled one by its index", () => {
      const mesh = buildingsAndParts();

      expect(
        featureIndexAttribute(mesh, {
          propertyTable: undefined,
          labels: ["featureId_1", "building"],
        }),
      ).toBe(mesh.geometry.attributes._feature_id_1);
      expect(
        featureIndexAttribute(mesh, {
          propertyTable: undefined,
          labels: ["building"],
        }),
      ).toBe(mesh.geometry.attributes._feature_id_0);
    });

    it("gives no feature IDs to a mesh without the first label's set", () => {
      const mesh = buildingsAndParts();

      expect(
        featureIndexAttribute(mesh, {
          propertyTable: undefined,
          labels: ["roof"],
        }),
      ).toBeUndefined();
      expect(
        featureIndexAttribute(mesh, { propertyTable: undefined, labels: [] }),
      ).toBeUndefined();
    });

    it("gives no feature IDs to a set of the label indexing another table", () => {
      const mesh = buildingsAndParts();

      expect(
        featureIndexAttribute(mesh, {
          propertyTable: undefined,
          labels: ["building"],
          tables: [1],
        }),
      ).toBeUndefined();
      expect(
        featureIndexAttribute(mesh, {
          propertyTable: undefined,
          labels: ["building"],
          tables: [0],
        }),
      ).toBe(mesh.geometry.attributes._feature_id_0);
      expect(
        Array.from(
          vertexFeatureIds(mesh, {
            propertyTable: undefined,
            labels: ["featureId_1", "building"],
            tables: [1, 7],
          }) ?? [],
        ),
      ).toEqual([4, NO_FEATURE_ID, 5, NO_FEATURE_ID, 6, NO_FEATURE_ID]);
    });

    it("reads mesh features even on an instanced mesh", () => {
      const g = geometry();
      g.setAttribute("_feature_id_0", attribute([0, 1, 2]));
      g.setAttribute(
        "_FEATURE_ID_0",
        new InstancedBufferAttribute(new Float32Array([7, 8]), 1),
      );
      const mesh = withSets(new InstancedMesh(g, undefined, 2), [
        { label: "a", attribute: 0 },
      ]);
      mesh.userData.gltfExtensions.EXT_instance_features = {
        featureIds: [{ attribute: 0 }],
      };

      expect(
        featureIndexAttribute(mesh, {
          propertyTable: undefined,
          labels: ["a"],
        }),
      ).toBe(g.attributes._feature_id_0);
    });
  });

  describe("vertexFeatureIds", () => {
    it("interleaves the IDs of every label per vertex", () => {
      const mesh = buildingsAndParts();

      expect(
        Array.from(
          vertexFeatureIds(mesh, {
            propertyTable: undefined,
            labels: ["featureId_1", "building"],
          }) ?? [],
        ),
      ).toEqual([4, 0, 5, 0, 6, 1]);
    });

    it("leaves out a vertex whose IDs repeat the previous vertex's", () => {
      const g = new BufferGeometry();
      g.setAttribute("position", new BufferAttribute(new Float32Array(18), 3));
      g.setAttribute("_feature_id_0", attribute([0, 0, 0, 0, 1, 0]));
      g.setAttribute("_feature_id_1", attribute([4, 4, 5, 5, 6, 4]));
      const mesh = withSets(new Mesh(g), [
        { label: "building", attribute: 0 },
        { label: "part", attribute: 1 },
      ]);

      expect(
        Array.from(
          vertexFeatureIds(mesh, {
            propertyTable: undefined,
            labels: ["part", "building"],
          }) ?? [],
        ),
      ).toEqual([4, 0, 5, 0, 6, 1, 4, 0]);
    });

    it("gives an implicit set the vertex index", () => {
      const g = geometry();
      g.setAttribute("_feature_id_0", attribute([1, 1, 0]));
      const mesh = withSets(new Mesh(g), [
        { label: "coarse", attribute: 0 },
        { label: "vertex" },
      ]);

      expect(
        Array.from(
          vertexFeatureIds(mesh, {
            propertyTable: undefined,
            labels: ["vertex", "coarse"],
          }) ?? [],
        ),
      ).toEqual([0, 1, 1, 1, 2, 0]);
    });

    it("marks a set the mesh lacks, so the others still relate", () => {
      const mesh = buildingsAndParts();

      expect(
        Array.from(
          vertexFeatureIds(mesh, {
            propertyTable: undefined,
            labels: ["featureId_1", "roof", "building"],
          }) ?? [],
        ),
      ).toEqual([
        4,
        NO_FEATURE_ID,
        0,
        5,
        NO_FEATURE_ID,
        0,
        6,
        NO_FEATURE_ID,
        1,
      ]);
    });

    it("gives none for one label or when the mesh lacks the first", () => {
      const mesh = buildingsAndParts();

      expect(
        vertexFeatureIds(mesh, {
          propertyTable: undefined,
          labels: ["building"],
        }),
      ).toBeUndefined();
      expect(
        vertexFeatureIds(mesh, {
          propertyTable: undefined,
          labels: ["roof", "building"],
        }),
      ).toBeUndefined();
      expect(
        vertexFeatureIds(mesh, { propertyTable: undefined }),
      ).toBeUndefined();
    });
  });
});

describe("shareAttributes", () => {
  it("shares the attributes but not their set", () => {
    const source = new BufferGeometry();
    const position = new BufferAttribute(new Float32Array(9), 3);
    source.setAttribute("position", position);

    const shared = shareAttributes(source);
    shared.setAttribute("batchId", new BufferAttribute(new Float32Array(3), 1));

    expect(shared.attributes.position).toBe(position);
    expect(source.attributes.batchId).toBeUndefined();
  });
});

describe("gltfFeatureIdsOf", () => {
  it("carries the property table and the labels of glTF content only", () => {
    expect(
      gltfFeatureIdsOf({
        gltfFeatureIds: true,
        gltfPropertyTable: 1,
        gltfFeatureIdLabels: ["a"],
      }),
    ).toEqual({ propertyTable: 1, labels: ["a"] });
    expect(gltfFeatureIdsOf({ gltfFeatureIds: false })).toBeUndefined();
    expect(gltfFeatureIdsOf(undefined)).toBeUndefined();
  });
});
