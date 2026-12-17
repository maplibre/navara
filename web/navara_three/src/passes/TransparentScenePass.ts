import PostProcessingCommon from "@shaders/glsl/postprocessingCommon.vert.glsl";
import { Pass } from "postprocessing";
import {
  AlwaysDepth,
  NoBlending,
  ShaderMaterial,
  type Camera,
  type Object3D,
  type Scene,
  type Texture,
  type WebGLRenderer,
  type WebGLRenderTarget,
} from "three";
import invariant from "tiny-invariant";

import { RenderPass } from "../effects";

const depthCopyFragmentShader = /* glsl */ `
uniform highp sampler2D depth;

varying vec2 vUv;

void main() {
  gl_FragDepth = texture2D(depth, vUv).r;
}
`;

/**
 * Writes a depth texture into a target's depth buffer with `gl_FragDepth`,
 * drawing one full-screen triangle and no color.
 * A depth blit cannot do it: on a multisampled target it reaches only the
 * resolved texture, not the multisampled buffer drawing tests against.
 */
class DepthBufferCopyPass extends Pass {
  private readonly material = new ShaderMaterial({
    uniforms: { depth: { value: null } },
    vertexShader: PostProcessingCommon,
    fragmentShader: depthCopyFragmentShader,
    blending: NoBlending,
    toneMapped: false,
    colorWrite: false,
    // GL discards depth writes while the depth test is disabled.
    depthTest: true,
    depthWrite: true,
    depthFunc: AlwaysDepth,
  });

  constructor() {
    super("DepthBufferCopyPass");
    this.needsSwap = false;
    this.fullscreenMaterial = this.material;
  }

  copy(renderer: WebGLRenderer, from: Texture, to: WebGLRenderTarget): void {
    this.material.uniforms.depth.value = from;
    renderer.setRenderTarget(to);
    renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.material.dispose();
    super.dispose();
  }
}

/**
 * Renders the transparent scene over the frame, depth-tested against the
 * scene depth the `mrt` pass left.
 *
 * The composer's two buffers have separate depth textures, and only the one
 * the `mrt` pass drew into holds the scene depth. When an effect in between
 * swapped the buffers, that depth is copied into the buffer this pass draws
 * into first.
 */
export class TransparentScenePass extends RenderPass {
  readonly depthCopy = new DepthBufferCopyPass();

  constructor(
    scene: Scene,
    camera: Camera,
    /** The objects the pass draws; nothing is copied while none is visible. */
    private readonly content: Object3D,
    /** The buffer holding the scene depth this frame, if any. */
    private readonly getSceneDepthTarget: () => WebGLRenderTarget | null,
  ) {
    super(scene, camera);
    this.clear = false;
  }

  render(
    renderer: WebGLRenderer,
    inputBuffer: WebGLRenderTarget | null,
    outputBuffer: WebGLRenderTarget | null,
    deltaTime?: number,
    stencilTest?: boolean,
  ): void {
    const source = this.getSceneDepthTarget();
    if (
      source &&
      inputBuffer &&
      source !== inputBuffer &&
      this.content.children.some((child) => child.visible)
    ) {
      // The `mrt` pass sets `needsDepthTexture`, so the composer gives its
      // buffers depth textures.
      invariant(source.depthTexture);
      this.depthCopy.copy(renderer, source.depthTexture, inputBuffer);
    }
    super.render(renderer, inputBuffer, outputBuffer, deltaTime, stencilTest);
  }

  dispose(): void {
    this.depthCopy.dispose();
    super.dispose();
  }
}
