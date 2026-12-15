import {
  type BufferGeometry,
  Color,
  DataTexture,
  Mesh,
  PerspectiveCamera,
  type Scene,
  type ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
  type WebGLRenderer,
} from "three";
import { afterEach, describe, expect, it, vi } from "vitest";

import { HEATMAP_DENSITY_DOWNSCALE, HeatmapLayers } from "./HeatmapLayers";

/** The renderer calls `render` makes, recording the scenes drawn. */
function fakeRenderer() {
  const drawn: Scene[] = [];
  const renderer = {
    autoClear: true,
    extensions: { has: () => true },
    getRenderTarget: () => null,
    setRenderTarget: vi.fn(),
    getClearAlpha: () => 1,
    getClearColor: (c: Color) => c.set(0xffffff),
    setClearColor: vi.fn(),
    clear: vi.fn(),
    getSize: (v: Vector2) => v.set(200, 100),
    render: (scene: Scene) => drawn.push(scene),
  };
  return {
    renderer: renderer as unknown as WebGLRenderer,
    drawn,
    raw: renderer,
  };
}

const frame = new WebGLRenderTarget(400, 200);
const camera = new PerspectiveCamera();

function draw(layers: HeatmapLayers) {
  const fake = fakeRenderer();
  layers.render(fake.renderer, camera, frame, null, 1e7);
  return fake;
}

describe("HeatmapLayers", () => {
  afterEach(() => vi.restoreAllMocks());

  it("draws nothing until a layer has a visible kernel mesh", () => {
    const layers = new HeatmapLayers(() => 0);
    layers.scene("a");
    expect(layers.hasVisibleLayers).toBe(false);
    expect(draw(layers).drawn).toEqual([]);

    const mesh = new Mesh();
    layers.scene("a").add(mesh);
    expect(layers.hasVisibleLayers).toBe(true);
    mesh.visible = false;
    expect(layers.hasVisibleLayers).toBe(false);
  });

  it("sizes kernels by the view's height in CSS pixels, not the frame's device pixels", () => {
    const layers = new HeatmapLayers(() => 0);
    layers.scene("a").add(new Mesh());
    draw(layers);
    // The frame is 400 x 200 device pixels at a pixel ratio of 2.
    expect(layers.uniforms.uViewportHeight.value).toBe(100);
  });

  it("sizes kernels by the camera's distance to its target, and keeps the last one while it looks at none", () => {
    let distance: number | undefined = 5000;
    const layers = new HeatmapLayers(
      () => 0,
      () => distance,
    );
    layers.scene("a").add(new Mesh());
    draw(layers);
    expect(layers.uniforms.uCenterDepth.value).toBe(5000);

    distance = undefined;
    draw(layers);
    expect(layers.uniforms.uCenterDepth.value).toBe(5000);

    distance = 800;
    draw(layers);
    expect(layers.uniforms.uCenterDepth.value).toBe(800);
  });

  it("draws each layer's kernels then its color quad, in layer order", () => {
    const order: Record<string, number> = { a: 2, b: 1 };
    const layers = new HeatmapLayers((id) => order[id]);
    layers.scene("a").add(new Mesh());
    layers.scene("b").add(new Mesh());

    const { drawn, raw } = draw(layers);

    expect(drawn).toHaveLength(4);
    expect(drawn[0]).toBe(layers.scene("b"));
    expect(drawn[2]).toBe(layers.scene("a"));
    expect(drawn[1]).toBe(drawn[3]);
    // The renderer is left as it was found.
    expect(raw.autoClear).toBe(true);
    expect(raw.setRenderTarget).toHaveBeenLastCalledWith(null);
  });

  it("clips the colored heatmap to the globe only when the globe depth is bound", () => {
    const layers = new HeatmapLayers(() => 0);
    layers.scene("a").add(new Mesh());
    const colorUniforms = (globeDepth: DataTexture | null) => {
      const fake = fakeRenderer();
      layers.render(fake.renderer, camera, frame, globeDepth, 1e7);
      const quad = fake.drawn[1].children[0] as Mesh<
        BufferGeometry,
        ShaderMaterial
      >;
      return quad.material.uniforms;
    };

    const depth = new DataTexture();
    expect(colorUniforms(depth).uClipToGlobe.value).toBe(true);
    expect(colorUniforms(depth).tGlobeDepth.value).toBe(depth);
    expect(colorUniforms(null).uClipToGlobe.value).toBe(false);
  });

  it("keeps the density at a quarter of the frame's resolution", () => {
    const layers = new HeatmapLayers(() => 0);
    layers.scene("a").add(new Mesh());
    const { raw } = draw(layers);
    const density = raw.setRenderTarget.mock.calls
      .map(([t]) => t as WebGLRenderTarget | null)
      .find((t) => t && t !== frame);
    expect(density?.width).toBe(400 / HEATMAP_DENSITY_DOWNSCALE);
    expect(density?.height).toBe(200 / HEATMAP_DENSITY_DOWNSCALE);
  });

  it("removeLayer releases the layer's density target and ramp texture", () => {
    const targetDispose = vi.spyOn(WebGLRenderTarget.prototype, "dispose");
    const rampDispose = vi.spyOn(DataTexture.prototype, "dispose");
    const layers = new HeatmapLayers(() => 0);
    layers.scene("a").add(new Mesh());
    draw(layers);

    layers.removeLayer("a");

    expect(targetDispose).toHaveBeenCalledTimes(1);
    expect(rampDispose).toHaveBeenCalledTimes(1);
    expect(layers.hasVisibleLayers).toBe(false);
  });

  it("setColorMap releases the old ramp, rebuilt on the next frame", () => {
    const rampDispose = vi.spyOn(DataTexture.prototype, "dispose");
    const layers = new HeatmapLayers(() => 0);
    layers.scene("a").add(new Mesh());
    draw(layers);

    const colorMap = new Float32Array([0, 0, 0, 0, 1, 0, 0, 1]);
    layers.setColorMap("a", colorMap);

    expect(rampDispose).toHaveBeenCalledTimes(1);
    expect(layers.getColorMap("a")).toBe(colorMap);
  });

  it("dispose releases every layer", () => {
    const targetDispose = vi.spyOn(WebGLRenderTarget.prototype, "dispose");
    const layers = new HeatmapLayers(() => 0);
    layers.scene("a").add(new Mesh());
    layers.scene("b").add(new Mesh());
    draw(layers);

    layers.dispose();

    expect(targetDispose).toHaveBeenCalledTimes(2);
    expect(layers.getColorMap("a")).toBeUndefined();
  });
});
