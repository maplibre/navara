import {
  ShaderLib,
  type Material,
  type Object3D,
  type ShaderMaterial,
  type WebGLProgramParametersWithUniforms,
  type WebGLRenderer,
} from "three";

const LIBRARY: Record<string, keyof typeof ShaderLib> = {
  MeshBasicMaterial: "basic",
  MeshLambertMaterial: "lambert",
  MeshPhongMaterial: "phong",
  MeshStandardMaterial: "standard",
  MeshPhysicalMaterial: "physical",
  MeshToonMaterial: "toon",
  MeshNormalMaterial: "normal",
  MeshMatcapMaterial: "matcap",
  MeshDepthMaterial: "depth",
  MeshDistanceMaterial: "distance",
};

const compiled = new WeakMap<Material, Set<string>>();

/** The parameters each material's hook was last called with. */
export const lastParameters = new WeakMap<
  Material,
  WebGLProgramParametersWithUniforms
>();

/**
 * The vertex source three would hand `material.onBeforeCompile` (its
 * `ShaderLib` entry, or a `ShaderMaterial`'s own), run through the hook.
 */
export function compileMaterial(material: Material): string {
  const shaderMaterial = material as ShaderMaterial;
  const library = LIBRARY[material.type];
  const shader = {
    vertexShader: shaderMaterial.isShaderMaterial
      ? shaderMaterial.vertexShader
      : ShaderLib[library].vertexShader,
    fragmentShader: shaderMaterial.isShaderMaterial
      ? shaderMaterial.fragmentShader
      : ShaderLib[library].fragmentShader,
    uniforms: {},
    defines: { ...shaderMaterial.defines },
  } as unknown as WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as WebGLRenderer);
  lastParameters.set(material, shader);
  return shader.vertexShader;
}

/**
 * Stands in for `WebGLRenderer.compile`: runs the compile hooks of every
 * material under `object` once per material and program cache key, as
 * `getProgram` does on a program cache miss.
 */
export function compileShaders(object: Object3D): void {
  object.traverse((child) => {
    const materials = [(child as { material?: Material | Material[] }).material]
      .flat()
      .filter((m): m is Material => m !== undefined);
    for (const material of materials) {
      const key = material.customProgramCacheKey();
      let keys = compiled.get(material);
      if (!keys) {
        compiled.set(material, (keys = new Set()));
        // three frees a material's programs on dispose.
        material.addEventListener("dispose", () => compiled.delete(material));
      }
      if (keys.has(key)) continue;
      keys.add(key);
      compileMaterial(material);
    }
  });
}
