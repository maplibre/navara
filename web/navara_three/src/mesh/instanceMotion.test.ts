import { encodePositionRTE } from "@navaramap/three-api";
import { CascadedShadowMaps } from "@navaramap/three-csm";
import {
  Bone,
  BoxGeometry,
  BufferAttribute,
  Group,
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  MeshDepthMaterial,
  MeshLambertMaterial,
  MeshMatcapMaterial,
  MeshNormalMaterial,
  MeshPhongMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  MeshToonMaterial,
  PerspectiveCamera,
  RawShaderMaterial,
  ShaderLib,
  Scene,
  ShaderMaterial,
  Skeleton,
  SkinnedMesh,
  Texture,
  Vector2,
  Vector3,
  type IUniform,
  type Material,
  type Object3D,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";
import { describe, expect, it, vi } from "vitest";

import type { ViewContext } from "../core/ViewContext";
import { setupMaterialForMRT } from "../material/overrideMaterialsForMRT";
import { setupSelectiveEffectUniforms } from "../material/selectiveEffectMaterialSetup";
import {
  compileMaterial,
  compileShaders,
  lastParameters,
} from "../test-utils/compileShaders";
import {
  matrixReads,
  testBinding as binding,
  withoutMotion,
} from "../test-utils/motionShader";

import { applyInstanceMotion, checkInstanceMotion } from "./instanceMotion";
import { PickableInstancedMeshWrapper } from "./pickableMeshWrapper";

// Cameras are encoded for the GPU in a WASM these tests do not load.
vi.mock("@navaramap/three-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@navaramap/three-api")>()),
  encodePositionRTE: vi.fn(),
}));

function compile(
  material: MeshBasicMaterial | MeshStandardMaterial,
  lib: "basic" | "standard" = "basic",
) {
  const shader = {
    vertexShader: ShaderLib[lib].vertexShader,
    fragmentShader: ShaderLib[lib].fragmentShader,
    uniforms: {},
    defines: {},
  } as unknown as WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as WebGLRenderer);
  return shader;
}

describe("applyInstanceMotion with modelMatrixIsLocal", () => {
  it("places instances by their matrix times the mesh's, which the caller writes", () => {
    const material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    const plain = applyInstanceMotion([mesh], binding, { radius: 1 });
    const plainKey = material.customProgramCacheKey();
    expect(compile(material).defines?.NVR_MOTION_MODEL_LOCAL).toBeUndefined();
    expect(mesh.matrixWorldAutoUpdate).toBe(true);
    plain();

    const undo = applyInstanceMotion([mesh], binding, {
      radius: 1,
      modelMatrixIsLocal: true,
    });
    const shader = compile(material);
    expect(shader.defines?.NVR_MOTION_MODEL_LOCAL).toBe(1);
    expect(shader.vertexShader).toContain("instanceMatrix * modelMatrix");
    expect(material.customProgramCacheKey()).not.toBe(plainKey);
    // three leaves matrixWorld to the caller.
    expect(mesh.matrixAutoUpdate).toBe(false);
    expect(mesh.matrixWorldAutoUpdate).toBe(false);
    mesh.matrixWorld.makeTranslation(3, 0, 0);
    mesh.updateMatrixWorld(true);
    expect(mesh.matrixWorld.elements[12]).toBe(3);

    undo();
    expect(mesh.matrixAutoUpdate).toBe(true);
    expect(mesh.matrixWorldAutoUpdate).toBe(true);
    // The next update derives it from the mesh's own transform again.
    mesh.updateMatrixWorld();
    expect(mesh.matrixWorld.elements[12]).toBe(0);
  });
});

/** A box bound to one bone, with its skin attributes. */
function skinnedBox(): SkinnedMesh {
  const geometry = new BoxGeometry();
  const count = geometry.getAttribute("position").count;
  geometry.setAttribute(
    "skinIndex",
    new BufferAttribute(new Uint16Array(count * 4), 4),
  );
  geometry.setAttribute(
    "skinWeight",
    new BufferAttribute(
      Float32Array.from({ length: count * 4 }, (_, i) => (i % 4 ? 0 : 1)),
      4,
    ),
  );
  const mesh = new SkinnedMesh(geometry, new MeshBasicMaterial());
  const bone = new Bone();
  mesh.add(bone);
  mesh.bind(new Skeleton([bone]));
  return mesh;
}

describe("applyInstanceMotion with a skin", () => {
  it("draws the mesh and its shadow with three's skinning and the skin's uniforms while bound", () => {
    const source = skinnedBox();
    const material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(source.geometry, material, 2);
    const plainKey = material.customProgramCacheKey();
    const undo = applyInstanceMotion([mesh], binding, {
      radius: 1,
      skin: () => source,
    });
    const depth = mesh.customDepthMaterial as MeshDepthMaterial;
    for (const [drawn, lib] of [
      [material, "basic"],
      [depth, "depth"],
    ] as const) {
      const shader = {
        vertexShader: ShaderLib[lib].vertexShader,
        fragmentShader: ShaderLib[lib].fragmentShader,
        uniforms: {},
        defines: {},
      } as unknown as WebGLProgramParametersWithUniforms;
      drawn.onBeforeCompile(shader, {} as WebGLRenderer);
      expect(shader.defines?.USE_SKINNING).toBe("");
      expect(shader.uniforms.bindMatrix.value).toBe(source.bindMatrix);
      expect(shader.uniforms.bindMatrixInverse.value).toBe(
        source.bindMatrixInverse,
      );
      expect(shader.uniforms.boneTexture.value).toBe(
        source.skeleton.boneTexture,
      );
    }
    expect(source.skeleton.boneTexture).not.toBeNull();
    expect(material.customProgramCacheKey()).toContain("_skin");

    undo();
    expect(compile(material).defines?.USE_SKINNING).toBeUndefined();
    expect(material.customProgramCacheKey()).toBe(plainKey);
  });

  it("leaves a mesh the skin function gives none to unskinned", () => {
    const material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    const undo = applyInstanceMotion([mesh], binding, {
      radius: 1,
      skin: () => undefined,
    });
    const shader = compile(material);
    expect(shader.defines?.USE_SKINNING).toBeUndefined();
    // No skin uniforms join its uniform map: a SkinnedMesh drawing it keeps three's own.
    expect(shader.uniforms.bindMatrix).toBeUndefined();
    expect(shader.uniforms.boneTexture).toBeUndefined();
    expect(material.customProgramCacheKey()).not.toContain("_skin");
    undo();
  });

  it("refuses a geometry without the skin's attributes", () => {
    const mesh = new InstancedMesh(
      new BoxGeometry(),
      new MeshBasicMaterial(),
      2,
    );
    const source = skinnedBox();
    expect(() =>
      applyInstanceMotion([mesh], binding, { radius: 1, skin: () => source }),
    ).toThrow(/no `skinIndex` and `skinWeight`/);
    expect(() =>
      checkInstanceMotion(checkingContext().ctx, [mesh], binding, {
        skin: () => source,
      }),
    ).toThrow(/no `skinIndex` and `skinWeight`/);
  });

  it("refuses a SkinnedMesh without a skeleton", () => {
    const source = skinnedBox();
    const unbound = new SkinnedMesh(source.geometry, new MeshBasicMaterial());
    const mesh = new InstancedMesh(source.geometry, new MeshBasicMaterial(), 2);
    expect(() =>
      applyInstanceMotion([mesh], binding, { radius: 1, skin: () => unbound }),
    ).toThrow(/has no skeleton/);
  });

  it("refuses a material shared by meshes of different skins, or with an unskinned mesh", () => {
    const a = skinnedBox();
    const b = skinnedBox();
    const shared = new MeshBasicMaterial();
    const meshA = new InstancedMesh(a.geometry, shared, 2);
    const meshB = new InstancedMesh(b.geometry, shared, 2);
    const skins = new Map<InstancedMesh, SkinnedMesh>([
      [meshA, a],
      [meshB, b],
    ]);
    expect(() =>
      applyInstanceMotion([meshA, meshB], binding, {
        radius: 1,
        skin: (mesh) => skins.get(mesh),
      }),
    ).toThrow(/give each skinned mesh its own material/);
    skins.delete(meshB);
    expect(() =>
      applyInstanceMotion([meshA, meshB], binding, {
        radius: 1,
        skin: (mesh) => skins.get(mesh),
      }),
    ).toThrow(/give each skinned mesh its own material/);
    // Nothing was bound.
    expect(meshA.customDepthMaterial).toBeUndefined();
  });
});

describe("applyInstanceMotion on the meshes of a glTF", () => {
  it("sizes for minimumPixelSize by the instance's scale alone, one factor for every mesh", () => {
    const material = new MeshBasicMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    applyInstanceMotion([mesh], binding, {
      radius: 1,
      modelMatrixIsLocal: true,
    });
    const vertex = compile(material).vertexShader;
    // A node's own scale (a car body stretched 6×) would give each mesh
    // its own factor and pull the parts of a small model apart.
    expect(vertex).toContain("mat3 local = mat3(instanceMatrix);");
    expect(vertex).not.toContain("mat3 local = mat3(own);");
  });

  it("leaves three's normal and tangent chunk to read the moved matrices", () => {
    const material = new MeshStandardMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    applyInstanceMotion([mesh], binding, { radius: 1 });
    const vertex = compile(material, "standard").vertexShader;
    expect(vertex).toContain("#include <defaultnormal_vertex>");
    expect(vertex).toContain(
      "#define modelViewMatrix nvr_motionModelViewMatrix",
    );
    expect(vertex).toContain("#define normalMatrix nvr_motionNormalMatrix");
  });

  it("gives a geometry two meshes share one object index, sized for the most instances they draw", () => {
    const geometry = new BoxGeometry();
    const a = new InstancedMesh(geometry, new MeshBasicMaterial(), 2);
    const b = new InstancedMesh(geometry, new MeshBasicMaterial(), 5);
    b.count = 2;
    applyInstanceMotion([a, b], binding, { radius: 1 });
    const index = geometry.getAttribute("nvr_motionObject");
    expect(index?.count).toBe(5);
    expect(Array.from(index.array).slice(0, 2)).toEqual([0, 1]);
  });

  it("keeps the object index on the geometry when undone and reuses it on the next bind, so the geometry holds one buffer", () => {
    const geometry = new BoxGeometry();
    const mesh = new InstancedMesh(geometry, new MeshBasicMaterial(), 2);
    applyInstanceMotion([mesh], binding, { radius: 1 })();
    const index = geometry.getAttribute("nvr_motionObject") as BufferAttribute;
    expect(index).toBeDefined();
    const version = index.version;

    const other = { ...binding, objects: Int32Array.from([1, 0]) };
    applyInstanceMotion([mesh], other, { radius: 1 });
    expect(geometry.getAttribute("nvr_motionObject")).toBe(index);
    expect(Array.from(index.array)).toEqual([1, 0]);
    expect(index.version).toBeGreaterThan(version);
  });

  it("refuses a geometry another bind moves, the same mesh bound twice included, until that bind is undone", () => {
    const geometry = new BoxGeometry();
    const a = new InstancedMesh(geometry, new MeshBasicMaterial(), 2);
    const b = new InstancedMesh(geometry, new MeshBasicMaterial(), 2);
    const undo = applyInstanceMotion([a], binding, { radius: 1 });
    expect(() => applyInstanceMotion([b], binding, { radius: 1 })).toThrow(
      /shares its geometry with a mesh another bind moves/,
    );
    expect(() =>
      checkInstanceMotion(checkingContext().ctx, [b], binding),
    ).toThrow(/pass meshes that share a geometry to one bind/);
    // The mesh already moved may be checked before it is bound again, but
    // not bound twice.
    expect(() =>
      checkInstanceMotion(checkingContext().ctx, [a], binding),
    ).not.toThrow();
    expect(() => applyInstanceMotion([a], binding, { radius: 1 })).toThrow(
      /another bind moves/,
    );
    undo();
    expect(() =>
      applyInstanceMotion([b], binding, { radius: 1 }),
    ).not.toThrow();
  });
});

/**
 * A view context whose renderer has drawn each material of `drawn` with its
 * uniform map. It cannot compile: the check runs on the source alone.
 */
function checkingContext(
  drawn = new Map<Material, Record<string, IUniform>>(),
) {
  const renderer = {
    properties: {
      get: (material: Material) => ({ uniforms: drawn.get(material) }),
    },
  };
  const ctx = { getRenderer: () => renderer } as unknown as ViewContext;
  return { ctx };
}

/** A material whose own hook runs `edit` over its vertex shader. */
function withVertex(edit: (vertex: string) => string): MeshStandardMaterial {
  const material = new MeshStandardMaterial();
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = edit(shader.vertexShader);
  };
  return material;
}

type CompileHook = (
  shader: WebGLProgramParametersWithUniforms,
  renderer: WebGLRenderer,
) => void;

const checkOf = (mesh: Object3D) => () =>
  checkInstanceMotion(checkingContext().ctx, [mesh], binding);

describe("the moved vertex shader", () => {
  it.each([
    MeshBasicMaterial,
    MeshLambertMaterial,
    MeshStandardMaterial,
    MeshPhysicalMaterial,
    MeshDepthMaterial,
  ])(
    "is $name's own source with the motion's right after <common> and one line at the start of main()",
    (Material) => {
      const material = new Material();
      const own = compileMaterial(material);
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      applyInstanceMotion([mesh], binding, { radius: 1 });
      const vertex = compileMaterial(material);
      expect(vertex.match(/nvr_motionSetup\(\)\)/g)).toHaveLength(1);
      expect(withoutMotion(vertex)).toBe(own);
      // After <common>, whose definitions the motion's GLSL may use.
      expect(vertex).toContain(`#include <common>\n${binding.shader.vertex}\n`);
      expect(vertex).toMatch(/void main\(\) \{\n[^\n]*nvr_motionSetup\(\)\)/);
    },
  );
});

describe("checkInstanceMotion", () => {
  it("refuses a mesh that is not an InstancedMesh", () => {
    const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    expect(checkOf(mesh)).toThrow(/not an InstancedMesh/);
  });

  it("refuses a RawShaderMaterial, which has none of three's chunks", () => {
    const mesh = new InstancedMesh(
      new BoxGeometry(),
      new RawShaderMaterial({ vertexShader: "void main() {}" }),
      2,
    );
    expect(checkOf(mesh)).toThrow(/RawShaderMaterial/);
  });

  it("refuses a mesh with its own customDepthMaterial, which the motion replaces", () => {
    const mesh = new InstancedMesh(
      new BoxGeometry(),
      new MeshBasicMaterial(),
      2,
    );
    mesh.customDepthMaterial = new MeshDepthMaterial();
    expect(checkOf(mesh)).toThrow(/customDepthMaterial/);
  });

  // The vertex shader the docs show for a ShaderMaterial a motion can move.
  const minimalVertex = [
    "varying vec3 vNormal;",
    "void main() {",
    "  vNormal = normalize(normalMatrix * mat3(instanceMatrix) * normal);",
    "  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);",
    "}",
  ].join("\n");

  it("moves a ShaderMaterial written without three's chunks", () => {
    const material = new ShaderMaterial({ vertexShader: minimalVertex });
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    expect(checkOf(mesh)).not.toThrow();
    applyInstanceMotion([mesh], binding, { radius: 1 });
    const vertex = compileMaterial(material);
    expect(vertex).toContain("#define instanceMatrix nvr_motionInstanceMatrix");
    expect(vertex.startsWith(`\n${binding.shader.vertex}`)).toBe(true);
    expect(withoutMotion(vertex)).toBe(minimalVertex);
  });

  it("moves the minimal ShaderMaterial set up for the G-buffer, its matrices read after the motion's", () => {
    const material = new ShaderMaterial({
      vertexShader: minimalVertex,
      fragmentShader: "varying vec3 vNormal;\nvoid main() {}",
    });
    setupMaterialForMRT(material, { normal: "vNormal" });
    const own = material.vertexShader;
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).not.toThrow();
    applyInstanceMotion([mesh], binding, { radius: 1 });
    const vertex = compileMaterial(material);
    expect(withoutMotion(vertex)).toBe(own);
    const reads = matrixReads(vertex);
    const pi = reads.expanded.indexOf("#define PI 3.141592653589793");
    expect(pi).toBeGreaterThanOrEqual(0);
    expect(reads.start).toBeGreaterThan(pi);
    expect(reads.before).toEqual([]);
  });

  it.each(["instanceMatrix", "modelViewMatrix", "modelMatrix", "normalMatrix"])(
    "refuses %s read before <common>, where the moved matrices do not reach yet, with its line",
    (name) => {
      const material = withVertex(
        (v) => `mat3 nvr_own() { return mat3(${name}); }\n${v}`,
      );
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      expect(checkOf(mesh)).toThrow(
        new RegExp(
          `reads \`${name}\` before \`#include <common>\` \\(line 1\\)`,
        ),
      );
    },
  );

  it("refuses a vertex shader without main()", () => {
    const noMain = withVertex((v) =>
      v.replace("void main() {", "void nvr_main() {"),
    );
    expect(checkOf(new InstancedMesh(new BoxGeometry(), noMain, 2))).toThrow(
      /void main\(\) \{/,
    );
  });

  it.each(["modelMatrix", "modelViewMatrix"])(
    "accepts own code that reads %s, which holds the moved place",
    (name) => {
      const material = withVertex((v) =>
        v.replace(
          "#include <worldpos_vertex>",
          `#include <worldpos_vertex>\nvec4 nvr_own = ${name} * vec4(position, 1.0);`,
        ),
      );
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      mesh.castShadow = true;
      expect(checkOf(mesh)).not.toThrow();
    },
  );

  it("names the line of the shader, comments spanning lines included", () => {
    const material = new ShaderMaterial({
      vertexShader: [
        "#include <common>",
        "/* a comment",
        "   over two lines */",
        "void main() {",
        "  #include <begin_vertex>",
        "  transformed.y += 1.0;",
        "  #include <project_vertex>",
        "}",
      ].join("\n"),
    });
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).toThrow("`transformed` (line 6)");
  });

  it.each([
    "transformed = transformed * 2.0;",
    "transformed.xz *= 2.0;",
    "transformed+= vec3(1.0);",
  ])("refuses a shadow caster whose own code runs %s", (line) => {
    const material = withVertex((v) =>
      v.replace("#include <begin_vertex>", `#include <begin_vertex>\n${line}`),
    );
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).toThrow(/moves `transformed`/);
  });

  it("accepts three's chunks indented or spaced as three reads them", () => {
    const material = new ShaderMaterial({
      vertexShader: [
        "  #include  <common>",
        "void  main ( ) {",
        "\t#include <begin_vertex>",
        "\t#include  <project_vertex>",
        "}",
      ].join("\n"),
    });
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    expect(checkOf(mesh)).not.toThrow();
    applyInstanceMotion([mesh], binding, { radius: 1 });
    const vertex = compileMaterial(material);
    expect(vertex).toMatch(
      /void {2}main \( \) \{\n[^\n]*nvr_motionSetup\(\)\)/,
    );
    expect(vertex).toContain("\t#include  <project_vertex>");
  });

  it.each(["instanceMatrix", "normalMatrix", "modelViewMatrix"])(
    "accepts %s read in a function before main(), which reads the moved matrix",
    (name) => {
      const material = withVertex((v) =>
        v.replace(
          "void main() {",
          `mat3 nvr_own() { return mat3(${name}); }\nvoid main() {`,
        ),
      );
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      expect(checkOf(mesh)).not.toThrow();
      applyInstanceMotion([mesh], binding, { radius: 1 });
      const vertex = compileMaterial(material);
      expect(vertex.indexOf(`#define ${name} `)).toBeLessThan(
        vertex.indexOf("mat3 nvr_own()"),
      );
    },
  );

  it("refuses own vertex displacement on a mesh that casts a shadow, and allows it without", () => {
    const material = withVertex((v) =>
      v.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\ntransformed.y += 1.0;",
      ),
    );
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    expect(checkOf(mesh)).not.toThrow();
    mesh.castShadow = true;
    expect(checkOf(mesh)).toThrow(/castShadow/);
  });

  it.each([
    MeshBasicMaterial,
    MeshLambertMaterial,
    MeshPhongMaterial,
    MeshStandardMaterial,
    MeshPhysicalMaterial,
    MeshToonMaterial,
    MeshNormalMaterial,
    MeshMatcapMaterial,
  ])("accepts three's %o as it is, casting a shadow", (Material) => {
    const mesh = new InstancedMesh(new BoxGeometry(), new Material(), 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).not.toThrow();
  });

  it.each([
    "vec3 transformed = vec3( position ) + vec3( 0.0, 1.0, 0.0 );",
    "vec3 transformed = position * 2.0;",
  ])("refuses a shadow caster that declares transformed as %s", (line) => {
    const material = withVertex((v) =>
      v.replace("#include <begin_vertex>", line),
    );
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).toThrow(/moves `transformed`/);
  });

  it.each([
    "transformed[1] = 1.0;",
    "transformed.y++;",
    "--transformed.y;",
    "transformed.rgb -= vec3(1.0);",
  ])("refuses a shadow caster whose own code runs %s", (line) => {
    const material = withVertex((v) =>
      v.replace("#include <begin_vertex>", `#include <begin_vertex>\n${line}`),
    );
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).toThrow(/moves `transformed`/);
  });

  it.each([
    "vec3 transformed = position;",
    "vec3  transformed=vec3(position);",
  ])("accepts a shadow caster that declares transformed as %s", (line) => {
    const material = withVertex((v) =>
      v.replace("#include <begin_vertex>", line),
    );
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).not.toThrow();
  });

  it("accepts a shadow caster with the cascaded shadows hook", () => {
    const material = new MeshLambertMaterial();
    new CascadedShadowMaps(new PerspectiveCamera()).setupMaterial(material);
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).not.toThrow();
  });

  it("accepts the material of a built-in instanced target, with its hooks", () => {
    // As the spheres, boxes, cylinders and planes Descriptors make theirs.
    const material = new MeshLambertMaterial();
    setupSelectiveEffectUniforms(material);
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    const ctx = {
      ...checkingContext().ctx,
      genGlobalBatchId: () => 1,
    } as unknown as ViewContext;
    const selective = material.onBeforeCompile;
    new PickableInstancedMeshWrapper(mesh, 2, ctx);
    expect(material.onBeforeCompile).not.toBe(selective);
    expect(() => checkInstanceMotion(ctx, [mesh], binding)).not.toThrow();
  });

  it("accepts the names in comments, longer names, matrices in main() and a declared transformed", () => {
    const material = new ShaderMaterial({
      vertexShader: [
        "#include <common>",
        "// modelMatrix is not used; /* nor modelViewMatrix */",
        "/* instanceMatrix before main",
        "   in a comment */",
        "uniform mat4 modelViewMatrixRTE;",
        "void main() {",
        "  vec3  transformed = vec3(position);",
        "  mat3 r = mat3(instanceMatrix) * normalMatrix;",
        "  #include <project_vertex>",
        "}",
      ].join("\n"),
    });
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).not.toThrow();
  });

  it("refuses a RawShaderMaterial among a mesh's materials, naming the mesh", () => {
    const mesh = new InstancedMesh(
      new BoxGeometry(),
      [new MeshBasicMaterial(), new RawShaderMaterial()],
      2,
    );
    mesh.name = "wheels";
    expect(checkOf(mesh)).toThrow(/^- "wheels" uses a RawShaderMaterial/);
  });

  it("lists a problem two meshes share once", () => {
    const material = withVertex((v) =>
      v.replace("void main() {", "void nvr_main() {"),
    );
    const a = new InstancedMesh(new BoxGeometry(), material, 2);
    const b = new InstancedMesh(new BoxGeometry(), material, 2);
    let message = "";
    try {
      checkInstanceMotion(checkingContext().ctx, [a, b], binding);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message.split("\n")).toEqual([
      expect.stringMatching(/^- its vertex shader has no `void main\(\) \{`/),
    ]);
  });

  it("runs the hook of a material that meshes share once", () => {
    const material = new MeshBasicMaterial();
    const hook = vi.spyOn(material, "onBeforeCompile");
    const a = new InstancedMesh(new BoxGeometry(), material, 2);
    const b = new InstancedMesh(new BoxGeometry(), material, 2);
    const key = material.customProgramCacheKey();
    checkInstanceMotion(checkingContext().ctx, [a, b], binding);
    expect(material.customProgramCacheKey()).toBe(key);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("checks without compiling: the context gives it no way to", () => {
    const material = new MeshStandardMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    const renderer = { properties: { get: vi.fn(() => ({})) } };
    const ctx = { getRenderer: () => renderer } as unknown as ViewContext;
    expect(() => checkInstanceMotion(ctx, [mesh], binding)).not.toThrow();
    expect(renderer.properties.get).toHaveBeenCalledWith(material);
  });

  it("refuses a material three has no shader for", () => {
    class OwnMaterial extends MeshBasicMaterial {
      override type = "OwnMaterial";
    }
    const mesh = new InstancedMesh(new BoxGeometry(), new OwnMaterial(), 2);
    expect(checkOf(mesh)).toThrow(/uses a OwnMaterial, which is neither/);
  });

  it("checks a shared material for a shadow when any of its meshes casts one", () => {
    const material = withVertex((v) =>
      v.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\ntransformed.y += 1.0;",
      ),
    );
    const caster = new InstancedMesh(new BoxGeometry(), material, 2);
    caster.castShadow = true;
    const other = new InstancedMesh(new BoxGeometry(), material, 2);
    expect(() =>
      checkInstanceMotion(checkingContext().ctx, [other, caster], binding),
    ).toThrow(/castShadow/);
  });

  it("hands a hook the uniforms the material draws with", () => {
    // A hook that keeps the parameters it is given, as cascaded shadows do:
    // three draws a cached program with the uniforms of its last compile.
    let kept: WebGLProgramParametersWithUniforms | undefined;
    const material = new MeshStandardMaterial();
    material.onBeforeCompile = (shader) => {
      kept = shader;
    };
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    const drawn = { diffuse: { value: 1 } };
    const { ctx } = checkingContext(new Map([[material, drawn]]));
    checkInstanceMotion(ctx, [mesh], binding);
    expect(kept?.uniforms).toBe(drawn);
    expect(kept?.vertexShader).toContain("#include <common>");
  });

  it("hands a hook of a material never drawn three's own uniforms", () => {
    let kept: WebGLProgramParametersWithUniforms | undefined;
    const material = new ShaderMaterial({
      vertexShader:
        "#include <common>\nvoid main() {\n#include <project_vertex>\n}",
      uniforms: { own: { value: 1 } },
    });
    material.onBeforeCompile = (shader) => {
      kept = shader;
    };
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    checkInstanceMotion(checkingContext().ctx, [mesh], binding);
    expect(kept?.uniforms).toBe(material.uniforms);
  });

  it("lists every problem of every mesh", () => {
    const a = new InstancedMesh(new BoxGeometry(), new RawShaderMaterial(), 2);
    const b = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    expect(() =>
      checkInstanceMotion(checkingContext().ctx, [a, b], binding),
    ).toThrow(/RawShaderMaterial[\s\S]*not an InstancedMesh/);
  });

  it("leaves the mesh and its material drawing as they did", () => {
    const material = withVertex((v) => v);
    const key = material.customProgramCacheKey();
    const geometry = new BoxGeometry();
    const mesh = new InstancedMesh(geometry, material, 2);
    const version = material.version;
    checkInstanceMotion(checkingContext().ctx, [mesh], binding);
    expect(material.customProgramCacheKey()).toBe(key);
    expect(material.version).toBe(version);
    expect(compileMaterial(material)).not.toContain("nvr_motionSetup");
    expect(mesh.customDepthMaterial).toBeUndefined();
    expect(geometry.getAttribute("nvr_motionObject")).toBeUndefined();
  });

  it("checks a moved material with a new binding and leaves it bound to the old one", () => {
    const material = withVertex((v) => v);
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    applyInstanceMotion([mesh], binding, { radius: 1 });
    const key = material.customProgramCacheKey();
    const other = {
      ...binding,
      shader: { ...binding.shader, cacheKey: "other" },
    };
    checkInstanceMotion(checkingContext().ctx, [mesh], other);
    expect(material.customProgramCacheKey()).toBe(key);
    expect(key).toContain("|test");
  });

  it("finds anchors outside comments and takes main(void)", () => {
    const material = new ShaderMaterial({
      vertexShader: [
        "#include <common>",
        "/* void main() { is below",
        "#include <project_vertex> */",
        "void main(void) {",
        "  #include <begin_vertex>",
        "  #include <project_vertex>",
        "}",
      ].join("\n"),
    });
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    expect(checkOf(mesh)).not.toThrow();
    applyInstanceMotion([mesh], binding, { radius: 1 });
    const vertex = compileMaterial(material);
    expect(vertex).toContain(
      "/* void main() { is below\n#include <project_vertex> */",
    );
    expect(vertex.indexOf("nvr_motionSetup()) {")).toBeGreaterThan(
      vertex.indexOf("is below"),
    );
  });

  it("checks a material already moved by a motion with its own hook, not the motion's", () => {
    const material = withVertex((v) => v);
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    applyInstanceMotion([mesh], binding, { radius: 1 });
    // The motion's own depth material is not the mesh's.
    expect(checkOf(mesh)).not.toThrow();
  });
});

describe("refusals after a check", () => {
  const broken = () =>
    withVertex((v) => v.replace("void main() {", "void nvr_main() {"));

  it("still reports and hides a refusal found while drawing after a check passed", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // A hook whose output changes after the bind, as a swapped one would.
      let broke = false;
      const material = withVertex((v) =>
        broke ? v.replace("void main() {", "void nvr_main() {") : v,
      );
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      checkInstanceMotion(checkingContext().ctx, [mesh], binding);
      applyInstanceMotion([mesh], binding, { radius: 1 });
      broke = true;
      compileMaterial(material);
      expect(error).toHaveBeenCalledTimes(1);
      expect(mesh.count).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it("forgets a refused program once the material's programs are freed", () => {
    let broke = true;
    const material = withVertex((v) =>
      broke ? v.replace("void main() {", "void nvr_main() {") : v,
    );
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const undo = applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      undo();
      expect(error).toHaveBeenCalledTimes(1);
      broke = false;
      material.dispose();
      // The bind itself no longer finds the key refused.
      applyInstanceMotion([mesh], binding, { radius: 1 })();
      expect(error).toHaveBeenCalledTimes(1);
      expect(mesh.count).toBe(2);
    } finally {
      error.mockRestore();
    }
  });

  it("compiles a refused program afresh on the next bind, so a fixed hook moves the mesh", () => {
    let broke = true;
    const material = withVertex((v) =>
      broke ? v.replace("void main() {", "void nvr_main() {") : v,
    );
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const refused = applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      refused();
      expect(error).toHaveBeenCalledTimes(1);
      broke = false;
      expect(checkOf(mesh)).not.toThrow();
      applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      expect(lastParameters.get(material)?.vertexShader).toContain(
        "nvr_motionSetup",
      );
      expect(error).toHaveBeenCalledTimes(1);
      expect(mesh.count).toBe(2);
    } finally {
      error.mockRestore();
    }
  });

  it("hides every mesh passed together when one material is refused", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const material = broken();
      const refused = new InstancedMesh(new BoxGeometry(), material, 2);
      const other = new InstancedMesh(
        new BoxGeometry(),
        new MeshBasicMaterial(),
        2,
      );
      applyInstanceMotion([refused, other], binding, { radius: 1 });
      compileMaterial(material);
      expect(refused.count).toBe(0);
      expect(other.count).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it("leaves a shadow caster without its own displacement drawn", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const material = new MeshStandardMaterial();
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      applyInstanceMotion([mesh], binding, { radius: 1 });
      compileMaterial(material);
      mesh.castShadow = true;
      const shadow = new PerspectiveCamera();
      mesh.onBeforeShadow(
        {} as WebGLRenderer,
        new Scene(),
        shadow,
        shadow,
        mesh.geometry,
        new MeshDepthMaterial(),
        new Group(),
      );
      expect(error).not.toHaveBeenCalled();
      expect(mesh.count).toBe(2);
    } finally {
      error.mockRestore();
    }
  });

  it("hides by the instance count, leaving visible to its owner", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const material = broken();
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      const undo = applyInstanceMotion([mesh], binding, { radius: 1 });
      compileMaterial(material);
      expect(mesh.visible).toBe(true);
      expect(mesh.count).toBe(0);
      undo();
      expect(mesh.count).toBe(2);
    } finally {
      error.mockRestore();
    }
  });

  it("reads code after a line comment that opens a block comment", () => {
    const material = new ShaderMaterial({
      vertexShader: [
        "#include <common>",
        "// a note /* not a block",
        "void main() {",
        "  #include <begin_vertex>",
        "  #include <worldpos_vertex>",
        "  #include <project_vertex>",
        "}",
        "/* end */",
      ].join("\n"),
    });
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    expect(checkOf(mesh)).not.toThrow();
  });
});

describe("a material whose hook changes between binds", () => {
  const withoutMain: CompileHook = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      "void main() {",
      "void nvr_main() {",
    );
  };

  it("checks and draws a hook set in place of the one it was bound with", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const material = new MeshStandardMaterial();
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      applyInstanceMotion([mesh], binding, { radius: 1 })();
      material.onBeforeCompile = withoutMain;
      expect(checkOf(mesh)).toThrow(/void main\(\) \{/);
      applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      expect(error).toHaveBeenCalledTimes(1);
      expect(mesh.count).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it("checks and draws a hook that chains the one it was bound with, patching once", () => {
    const material = new MeshStandardMaterial();
    const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
    applyInstanceMotion([mesh], binding, { radius: 1 })();
    const bound = material.onBeforeCompile;
    material.onBeforeCompile = (shader, renderer) => {
      bound(shader, renderer);
      shader.vertexShader = shader.vertexShader.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\nfloat nvr_chained = 1.0;",
      );
    };
    expect(checkOf(mesh)).not.toThrow();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      applyInstanceMotion([mesh], binding, { radius: 1 });
      const vertex = compileMaterial(material);
      expect(error).not.toHaveBeenCalled();
      expect(vertex).toContain("nvr_chained");
      expect(vertex.split("bool nvr_motionSetup()")).toHaveLength(2);
      expect(mesh.count).toBe(2);
    } finally {
      error.mockRestore();
    }
  });
});

describe("a shadow caster with several materials", () => {
  const cutOut = () =>
    new MeshStandardMaterial({ map: new Texture(), alphaTest: 0.5 });

  it("refuses materials whose shadows the one depth material cannot follow", () => {
    const mesh = new InstancedMesh(
      new BoxGeometry(),
      [new MeshStandardMaterial(), cutOut()],
      2,
    );
    expect(checkOf(mesh)).not.toThrow();
    mesh.castShadow = true;
    expect(checkOf(mesh)).toThrow(/cut it out or displace it differently/);
  });

  it("accepts materials that cut the shadow out alike", () => {
    const a = cutOut();
    const b = new MeshStandardMaterial({ map: a.map, alphaTest: 0.5 });
    const mesh = new InstancedMesh(new BoxGeometry(), [a, b], 2);
    mesh.castShadow = true;
    expect(checkOf(mesh)).not.toThrow();
  });

  it("reports and hides them when castShadow turns on after the bind", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const mesh = new InstancedMesh(
        new BoxGeometry(),
        [new MeshStandardMaterial(), cutOut()],
        2,
      );
      applyInstanceMotion([mesh], binding, { radius: 1 });
      mesh.castShadow = true;
      const shadow = new PerspectiveCamera();
      for (let i = 0; i < 2; i++) {
        mesh.onBeforeShadow(
          {} as WebGLRenderer,
          new Scene(),
          shadow,
          shadow,
          mesh.geometry,
          new MeshDepthMaterial(),
          new Group(),
        );
      }
      expect(error).toHaveBeenCalledTimes(1);
      expect(mesh.count).toBe(0);
    } finally {
      error.mockRestore();
    }
  });
});

describe("applyInstanceMotion refusals", () => {
  const displaced = () =>
    withVertex((v) =>
      v.replace(
        "#include <begin_vertex>",
        "#include <begin_vertex>\ntransformed.y += 1.0;",
      ),
    );
  const drawShadow = (mesh: InstancedMesh) => {
    const shadow = new PerspectiveCamera();
    mesh.onBeforeShadow(
      {} as WebGLRenderer,
      new Scene(),
      shadow,
      shadow,
      mesh.geometry,
      new MeshDepthMaterial(),
      new Group(),
    );
  };

  it("draws the shadow of a program compiled again under its key without displacement", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let displace = true;
      const material = withVertex((v) =>
        displace
          ? v.replace(
              "#include <begin_vertex>",
              "#include <begin_vertex>\ntransformed.y += 1.0;",
            )
          : v,
      );
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      applyInstanceMotion([mesh], binding, { radius: 1 });
      const key = material.customProgramCacheKey();
      compileMaterial(material);
      displace = false;
      compileMaterial(material);
      expect(material.customProgramCacheKey()).toBe(key);
      mesh.castShadow = true;
      drawShadow(mesh);
      expect(error).not.toHaveBeenCalled();
      expect(mesh.count).toBe(2);
    } finally {
      error.mockRestore();
    }
  });

  it("refuses own displacement when castShadow turns on after a check and a bind", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const material = displaced();
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      checkInstanceMotion(checkingContext().ctx, [mesh], binding);
      applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      mesh.castShadow = true;
      drawShadow(mesh);
      expect(error).toHaveBeenCalledTimes(1);
      expect(mesh.count).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it("refuses own displacement of a program drawn from the cache when castShadow turns on", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let compiles = 0;
      const material = withVertex((v) => {
        compiles++;
        return v.replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\ntransformed.y += 1.0;",
        );
      });
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      const first = applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      first();
      const undo = applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      expect(compiles).toBe(1);
      mesh.castShadow = true;
      drawShadow(mesh);
      expect(error).toHaveBeenCalledTimes(1);
      undo();
    } finally {
      error.mockRestore();
    }
  });

  it("reports and hides own displacement once when a mesh casts a shadow it did not cast when bound", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const material = withVertex((v) =>
        v.replace(
          "#include <begin_vertex>",
          "#include <begin_vertex>\ntransformed.y += 1.0;",
        ),
      );
      const mesh = new InstancedMesh(new BoxGeometry(), material, 2);
      applyInstanceMotion([mesh], binding, { radius: 1, label: "buses" });
      expect(compileMaterial(material)).toContain("nvr_motionSetup");
      mesh.castShadow = true;
      const shadow = new PerspectiveCamera();
      const draw = () =>
        mesh.onBeforeShadow(
          {} as WebGLRenderer,
          new Scene(),
          shadow,
          shadow,
          mesh.geometry,
          new MeshDepthMaterial(),
          new Group(),
        );
      draw();
      draw();
      expect(error).toHaveBeenCalledTimes(1);
      expect(String(error.mock.calls[0][0])).toMatch(/moves `transformed`/);
      expect(mesh.count).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it("reports a refusal again after the mesh is bound again", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken = withVertex((v) =>
        v.replace("void main() {", "void nvr_main() {"),
      );
      const mesh = new InstancedMesh(new BoxGeometry(), broken, 2);
      const undo = applyInstanceMotion([mesh], binding, { radius: 1 });
      compileMaterial(broken);
      compileMaterial(broken);
      expect(error).toHaveBeenCalledTimes(1);
      undo();
      // A new program key: three compiles it, and the patch refuses again.
      applyInstanceMotion([mesh], binding, { radius: 1 });
      compileShaders(mesh);
      expect(error).toHaveBeenCalledTimes(2);
      expect(mesh.count).toBe(0);
    } finally {
      error.mockRestore();
    }
  });

  it.each([
    [true, 1],
    [false, 0],
  ])(
    "refuses own displacement when the shadow is drawn (castShadow %s)",
    (castShadow, errors) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const material = withVertex((v) =>
          v.replace(
            "#include <begin_vertex>",
            "#include <begin_vertex>\ntransformed.y += 1.0;",
          ),
        );
        const caster = new InstancedMesh(new BoxGeometry(), material, 2);
        caster.castShadow = castShadow;
        const other = new InstancedMesh(
          new BoxGeometry(),
          new MeshBasicMaterial(),
          2,
        );
        other.castShadow = true;
        applyInstanceMotion([caster, other], binding, { radius: 1 });
        compileMaterial(material);
        // three draws a shadow only for a mesh that casts one.
        if (caster.castShadow) drawShadow(caster);
        expect(error).toHaveBeenCalledTimes(errors);
      } finally {
        error.mockRestore();
      }
    },
  );

  it("throws before changing anything for a mesh a check refuses", () => {
    const geometry = new BoxGeometry();
    const material = new RawShaderMaterial();
    const hook = material.onBeforeCompile;
    const mesh = new InstancedMesh(geometry, material, 2);
    expect(() =>
      applyInstanceMotion([mesh], binding, { radius: 1, label: "buses" }),
    ).toThrow(
      /Motion "motion" cannot move mesh "buses":\n- .*RawShaderMaterial/,
    );
    expect(material.onBeforeCompile).toBe(hook);
    expect(mesh.customDepthMaterial).toBeUndefined();
    expect(geometry.getAttribute("nvr_motionObject")).toBeUndefined();
  });

  it("throws when the instance count is not the number of objects", () => {
    const mesh = new InstancedMesh(
      new BoxGeometry(),
      new MeshBasicMaterial(),
      3,
    );
    expect(() => applyInstanceMotion([mesh], binding, { radius: 1 })).toThrow(
      'Motion "motion" cannot move the mesh:\n- draws 3 instances for 2 objects',
    );
  });

  it("reports a refusal found while drawing once and hides the mesh until undone", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken = withVertex((v) =>
        v.replace("void main() {", "void nvr_main() {"),
      );
      const moved = new InstancedMesh(new BoxGeometry(), broken, 2);
      const undo = applyInstanceMotion([moved], binding, {
        radius: 1,
        label: "buses",
      });
      const first = compileMaterial(broken);
      compileMaterial(broken);
      expect(first).not.toContain("nvr_motionSetup");
      expect(moved.count).toBe(0);
      expect(error).toHaveBeenCalledTimes(1);
      undo();
      expect(moved.count).toBe(2);
      expect(String(error.mock.calls[0][0])).toMatch(
        /Motion "motion" cannot move mesh "buses":\n- .*`void main\(\) \{`/,
      );
    } finally {
      error.mockRestore();
    }
  });
});

describe("applyInstanceMotion camera uniforms", () => {
  it("encodes a camera once for the meshes of one bind, again for another position", () => {
    const encode = vi.mocked(encodePositionRTE);
    encode.mockReset();
    // The high half takes the position, so the uniforms show which camera
    // was encoded last.
    encode.mockImplementation(
      (position, high = new Vector3(), low = new Vector3()) => {
        high.copy(position);
        low.set(0, 0, 0);
        return { high, low };
      },
    );
    const material = new MeshBasicMaterial();
    const meshes = [0, 1, 2].map(
      () => new InstancedMesh(new BoxGeometry(), material, 2),
    );
    const undo = applyInstanceMotion(meshes, binding, { radius: 1 });
    try {
      compileMaterial(material);
      const uniforms = lastParameters.get(material)?.uniforms ?? {};
      const camera = (name: string) =>
        (uniforms[name].value as Vector3).toArray();
      const renderer = {
        getDrawingBufferSize: (size: Vector2) => size.set(800, 600),
        getPixelRatio: () => 1,
      } as unknown as WebGLRenderer;
      const main = new PerspectiveCamera();
      main.position.set(1, 2, 3);
      main.updateMatrixWorld();
      const shadow = new PerspectiveCamera();
      shadow.position.set(4, 5, 6);
      shadow.updateMatrixWorld();
      const draw = () => {
        for (const mesh of meshes) {
          mesh.onBeforeRender(
            renderer,
            new Scene(),
            main,
            mesh.geometry,
            material,
            new Group(),
          );
        }
      };
      const drawShadow = () => {
        for (const mesh of meshes) {
          mesh.onBeforeShadow(
            renderer,
            new Scene(),
            main,
            shadow,
            mesh.geometry,
            new MeshDepthMaterial(),
            new Group(),
          );
        }
      };

      draw();
      expect(encode).toHaveBeenCalledTimes(1);
      expect(camera("nvr_motionCameraHigh")).toEqual([1, 2, 3]);
      expect(camera("nvr_motionViewHigh")).toEqual([1, 2, 3]);

      drawShadow();
      expect(encode).toHaveBeenCalledTimes(2);
      expect(camera("nvr_motionCameraHigh")).toEqual([4, 5, 6]);
      expect(camera("nvr_motionViewHigh")).toEqual([1, 2, 3]);

      draw();
      expect(encode).toHaveBeenCalledTimes(3);
      expect(camera("nvr_motionCameraHigh")).toEqual([1, 2, 3]);

      main.position.x = 7;
      main.updateMatrixWorld();
      draw();
      expect(encode).toHaveBeenCalledTimes(4);
      expect(camera("nvr_motionCameraHigh")).toEqual([7, 2, 3]);
      expect(camera("nvr_motionViewHigh")).toEqual([7, 2, 3]);

      // A failed encode leaves nothing cached: the next draw encodes again.
      main.position.x = 8;
      main.updateMatrixWorld();
      encode.mockImplementationOnce(() => {
        throw new Error("not ready");
      });
      expect(draw).toThrow("not ready");
      draw();
      expect(encode).toHaveBeenCalledTimes(6);
      expect(camera("nvr_motionCameraHigh")).toEqual([8, 2, 3]);
    } finally {
      undo();
      encode.mockReset();
    }
  });
});
