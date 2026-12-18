import type { Object3D, WebGLRenderer } from "three";

/**
 * What a descriptor's shaders depend on in the view, passed explicitly so
 * that what it draws can be built without a view: by its `createMesh()`
 * from the view's renderer ({@link shaderEnvOf}), and by a test from a
 * renderer of its own.
 */
export type ShaderEnv = {
  /** The renderer draws with a reversed depth buffer (`EXT_clip_control`). */
  readonly reversedDepthBuffer: boolean;
  /** The renderer draws with a logarithmic depth buffer. */
  readonly logarithmicDepthBuffer: boolean;
};

/** The {@link ShaderEnv} of what `renderer` draws. */
export function shaderEnvOf(renderer: WebGLRenderer): ShaderEnv {
  const { reversedDepthBuffer, logarithmicDepthBuffer } = renderer.capabilities;
  return { reversedDepthBuffer, logarithmicDepthBuffer };
}

/** One configuration of a mesh descriptor, whose shaders differ from the others'. */
export type MeshShaderCase<Config> = {
  /** What the configuration turns on, as a test names it. */
  name: string;
  config: Config;
  /**
   * The pass keys its `getPassKey()` returns with this configuration: the
   * scene decides the G-buffer defines the view gives its materials.
   */
  passKeys: readonly string[];
  /**
   * Its `createMesh()` wraps what it draws in a `PickableMeshWrapper` with
   * this configuration, which adds the picking code to its shaders: a test
   * wraps it too.
   */
  pickable?: boolean;
};

/**
 * The shader paths of a mesh descriptor that its tests cover. `build` makes
 * what the descriptor draws from a configuration and a {@link ShaderEnv},
 * by the same function its `createMesh()` calls, so a test draws the
 * programs the view draws without one.
 */
export type MeshShaderCases<Config> = {
  /** The descriptor class, as registered with `registerMesh`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- any descriptor constructor
  desc: abstract new (...args: any[]) => unknown;
  /**
   * Synchronous, from data already loaded: where the descriptor fetches
   * (a URL in its config), the case passes a small fixture of that data.
   */
  build: (config: Config, env: ShaderEnv) => Object3D;
  cases: readonly MeshShaderCase<Config>[];
};

/** Types `cases` against their configuration. */
export function defineMeshShaderCases<Config>(
  cases: MeshShaderCases<Config>,
): MeshShaderCases<Config> {
  return cases;
}
