import { NamedIndexMap } from "@navaramap/core";
import { EffectComposer, Pass as PostProcessingPass } from "postprocessing";
import {
  FloatType,
  HalfFloatType,
  Scene,
  WebGLRenderer,
  Group,
  type DepthTexture,
} from "three";

import {
  estimateFixedGpuBytes,
  listRenderTargets,
  type RenderTargetEntry,
} from "../utils/fixedGpuFootprint";

/** postprocessing's own depth texture setup, which it does not type. */
type ComposerDepthTextures = {
  createDepthTexture(): void;
  depthRenderTarget: { depthTexture: DepthTexture | null } | null;
};

/**
 * Adjusts the depth textures the composer creates for its buffers (input,
 * output and the stable copy):
 * - With `floatDepth`, they are made `DEPTH32F_STENCIL8`, as a reversed
 *   depth buffer is only precise in floating point and the composer gives
 *   buffers with stencil 24-bit depth. This covers the ones it already has,
 *   before anything is drawn, and the ones it creates later.
 * - The input and output buffers are allocated right away (and again after
 *   each resize, see {@link allocateBuffers}). The composer copies the input
 *   buffer's depth into the stable copy before the first pass draws into it;
 *   unallocated, that copy reads the canvas instead, whose depth format a
 *   float one cannot be copied from.
 */
function setupDepthTextures(
  composer: EffectComposer,
  renderer: WebGLRenderer,
  floatDepth: boolean,
): void {
  const c = composer as unknown as ComposerDepthTextures;
  const toFloat = () => {
    if (!floatDepth) return;
    for (const texture of [
      composer.inputBuffer.depthTexture,
      composer.outputBuffer.depthTexture,
      c.depthRenderTarget?.depthTexture,
    ]) {
      if (texture) texture.type = FloatType;
    }
  };
  toFloat();
  const create = c.createDepthTexture.bind(c);
  c.createDepthTexture = () => {
    create();
    toFloat();
    allocateBuffers(composer, renderer);
  };
}

/**
 * Allocates the composer's input and output buffers while it keeps a stable
 * depth copy (see {@link setupDepthTextures}). Resizing disposes them, so
 * this runs after each resize too.
 */
function allocateBuffers(
  composer: EffectComposer,
  renderer: WebGLRenderer,
): void {
  const c = composer as unknown as ComposerDepthTextures;
  if (!c.depthRenderTarget) return;
  renderer.initRenderTarget(composer.inputBuffer);
  renderer.initRenderTarget(composer.outputBuffer);
}

export type RenderPassOrchestratorOptions = {
  halfFloat?: boolean;
  multisampling?: number;
};

export type NamedPass = {
  name: string;
  pass: PostProcessingPass;
};

// Implementation policy:
// - Here we only manage Pass with an ordered Map mechanism.
// - When a Layer inserts with insertBefore/After, it inserts in the appropriate place.
// - If we render in order from the top, we can render while preserving dependencies.
// - As a preliminary step to the Layer mechanism, we want to be able to just freely add Pass from the ThreeView to the RenderPassOrchestrator.
// - Use NamedIndexMap for Pass management.

/**
 * Orchestrate rendering passes with ordered management and flexible insertion.
 */
export class RenderPassOrchestrator {
  lights = new Group();
  scenes = {
    mrt: new Scene(),
    globe: new Scene(),
    background: new Scene(),
    draped: new Scene(),
    opaque: new Scene(),
    transparent: new Scene(),
    skyEnvMap: new Scene(),
  };
  effectComposer: EffectComposer;

  /**
   * Invoked whenever the pass list changes (add/insert/remove/clear), so the
   * owner can re-report the fixed GPU footprint to the memory ledger.
   */
  onPassesChanged?: () => void;

  private passMap = new NamedIndexMap<NamedPass>();

  constructor(
    private readonly renderer: WebGLRenderer,
    options: RenderPassOrchestratorOptions,
  ) {
    // Setup render pass
    this.effectComposer = new EffectComposer(renderer, {
      stencilBuffer: true,
      frameBufferType: (options.halfFloat ?? true) ? HalfFloatType : undefined,
      multisampling: options.multisampling,
    });
    setupDepthTextures(
      this.effectComposer,
      renderer,
      renderer.capabilities.reversedDepthBuffer,
    );
  }

  setSize(width: number, height: number) {
    this.effectComposer.setSize(width, height);
    allocateBuffers(this.effectComposer, this.renderer);
  }

  render() {
    this.effectComposer.render();
  }

  /**
   * Add a named pass to the end of the pass list.
   */
  addPass(name: string, pass: PostProcessingPass): void {
    const namedPass: NamedPass = { name, pass };
    this.passMap.add(namedPass);
    this.effectComposer.addPass(pass);
    this.onPassesChanged?.();
  }

  /**
   * Insert a pass before the specified target pass.
   */
  insertPassBefore(
    targetName: string,
    name: string,
    pass: PostProcessingPass,
  ): void {
    const namedPass: NamedPass = { name, pass };
    const targetIndex = this.passMap.insertBefore(targetName, namedPass);
    this.effectComposer.addPass(pass, targetIndex);
    this.onPassesChanged?.();
  }

  /**
   * Insert a pass after the specified target pass.
   */
  insertPassAfter(
    targetName: string,
    name: string,
    pass: PostProcessingPass,
  ): void {
    const namedPass: NamedPass = { name, pass };
    const targetIndex = this.passMap.insertAfter(targetName, namedPass);
    this.effectComposer.addPass(pass, targetIndex);
    this.onPassesChanged?.();
  }

  /**
   * Remove a pass by name.
   */
  removePass(name: string): void {
    const targetPass = this.passMap.list.find((p) => p.name === name);
    if (!targetPass) {
      throw new Error(`Pass not found: ${name}`);
    }

    this.effectComposer.removePass(targetPass.pass);
    this.passMap.list = this.passMap.list.filter((p) => p.name !== name);
    this.rebuildIndexMap();
    this.onPassesChanged?.();
  }

  /**
   * Get a pass by name.
   */
  getPass(name: string): PostProcessingPass | undefined {
    return this.passMap.list.find((p) => p.name === name)?.pass;
  }

  /**
   * Get all pass names in order.
   */
  getPassNames(): string[] {
    return this.passMap.list.map((p) => p.name);
  }

  /**
   * Estimates the resident GPU bytes of the fixed, screen-sized render-target
   * stack (composer buffers + every target reachable from the passes), for
   * reporting into the memory ledger's `fixed_gpu_bytes` term.
   */
  estimateFixedGpuBytes(): number {
    return estimateFixedGpuBytes(this.effectComposer, this.passMap.list);
  }

  /** Every render target of the fixed stack, attributed to its owning pass. */
  listRenderTargets(): RenderTargetEntry[] {
    return listRenderTargets(this.effectComposer, this.passMap.list);
  }

  /**
   * Dispose all GPU resources held by the effect composer, including the
   * passes still in the pipeline.
   */
  dispose(): void {
    // `effectComposer.dispose()` disposes only the passes still in its list,
    // and `removePass` does not dispose, so the list is not cleared first.
    this.effectComposer.dispose();
    this.passMap.list = [];
    this.passMap.indexMap = {};
    this.onPassesChanged?.();
  }

  /**
   * Rebuild the index map after manual list modification.
   */
  private rebuildIndexMap(): void {
    this.passMap.indexMap = {};
    for (let i = 0; i < this.passMap.list.length; i++) {
      this.passMap.indexMap[this.passMap.list[i].name] = i;
    }
  }
}
