export { DescRegistry } from "./DescRegistry";
export { Registries } from "./Registries";
export * from "./errors";
export {
  BaseDesc,
  type BaseDescConfig,
  type BaseDescConfigUpdate,
} from "./BaseDesc";
export {
  MeshDesc,
  assertNoTransformConflict,
  mergeGeodetic,
  type MeshUpdate,
  type MeshConfig,
  type PassKey,
} from "./MeshDesc";
export {
  MeshDescWithSelectiveEffect,
  type MeshUpdateWithSelectiveEffect,
  type MeshConfigWithSelectiveEffect,
} from "./MeshDescWithSelectiveEffect";
export {
  InstancedMeshDesc,
  createInstancedMesh,
  type InstanceLayout,
  type InstancedMeshConfig,
  type InstancedMeshUpdate,
  type InstancedChildConfig,
} from "./InstancedMeshDesc";
export {
  MeshDescRegistry,
  type MeshDescConstructor,
  type AnyMeshConfig,
} from "./MeshDescRegistry";
export { type AnyMeshDesc } from "./BaseHandle";
export { LightDesc, type LightUpdate, type LightConfig } from "./LightDesc";
export {
  LightDescRegistry,
  type LightDescConstructor,
} from "./LightDescRegistry";
export { EffectDesc, type EffectUpdate, type EffectConfig } from "./EffectDesc";
export {
  EffectDescRegistry,
  type EffectDescConstructor,
} from "./EffectDescRegistry";
export {
  MotionDesc,
  isMotionTarget,
  type MotionBinding,
  type MotionConfig,
  type MotionObject,
  type MotionShader,
  type MotionSource,
  type MotionTarget,
  type MotionTargetConfig,
  type MotionUpdate,
} from "./MotionDesc";
export {
  MotionDescRegistry,
  type MotionDescConstructor,
} from "./MotionDescRegistry";
export {
  BaseHandle,
  MeshHandle,
  LightHandle,
  EffectHandle,
  MotionHandle,
} from "./BaseHandle";
export * from "./ViewContext";
export { SelectiveEffectRegistry } from "./SelectiveEffectRegistry";
export { setupSelectiveEffectUniforms } from "../material/selectiveEffectMaterialSetup";
export {
  defineMeshShaderCases,
  shaderEnvOf,
  type MeshShaderCase,
  type MeshShaderCases,
  type ShaderEnv,
} from "./shaderCases";
