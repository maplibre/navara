import { Vector2, type DataTexture } from "three";
import { describe, expect, it } from "vitest";

import { Color } from "../../../../Color";
import { DRAPE_TEXELS_PER_PIXEL_UNIFORM } from "../../../../tileTexture/drapeLineScale";
import type { ShaderUniforms } from "../../MaterialEnhancer";

import { packLineGradient } from "./gradient";
import { createBaseMutates } from "./mutates";
import { DEFAULT_BASE_STATE } from "./state";
import type { PolylineBaseState } from "./types";

describe("polylineBaseEnhancer/mutates", () => {
  describe("RTE uniforms", () => {
    it("should assign RTE refs to shader.uniforms when useRTE=true", () => {
      const state: PolylineBaseState = { ...DEFAULT_BASE_STATE, useRTE: true };
      const mutates = createBaseMutates(true);
      mutates.update(state);

      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);

      expect(uniforms.modelViewMatrixRTE).toBeDefined();
      expect(uniforms.u_cameraPositionHigh).toBeDefined();
      expect(uniforms.u_cameraPositionLow).toBeDefined();
    });

    it("should not assign RTE refs to shader.uniforms when useRTE=false", () => {
      const state: PolylineBaseState = { ...DEFAULT_BASE_STATE, useRTE: false };
      const mutates = createBaseMutates(false);
      mutates.update(state);

      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);

      expect(uniforms.modelViewMatrixRTE).toBeUndefined();
      expect(uniforms.u_cameraPositionHigh).toBeUndefined();
      expect(uniforms.u_cameraPositionLow).toBeUndefined();
    });
  });

  describe("update syncs refs from state", () => {
    it("should sync core refs from state", () => {
      const state: PolylineBaseState = {
        ...DEFAULT_BASE_STATE,
        pickable: true,
        minMaxHeight: [10, 100],
        groundHeightRange: [20, 90],
        width: 3,
        drapeRtSize: 1024,
        opacity: 0.4,
      };
      const mutates = createBaseMutates(false);
      mutates.update(state);

      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);

      expect(uniforms.minMaxHeightAndWidth?.value).toEqual([10, 100, 3]);
      expect(uniforms.nvr_uGroundHeightRange?.value).toEqual([20, 90]);
      expect(uniforms.nvr_uPickable?.value).toBe(1);
      expect(uniforms.uDrapeRtSize?.value).toBe(1024);
      expect(uniforms.uOpacity?.value).toBe(0.4);
    });

    it("should share the drape line scale every bake sets", () => {
      const mutates = createBaseMutates(false);
      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, DEFAULT_BASE_STATE);

      expect(uniforms.uDrapeTexelsPerPixel).toBe(
        DRAPE_TEXELS_PER_PIXEL_UNIFORM,
      );
    });
  });

  describe("gradient ramp", () => {
    const gradientOf = (opacity: number) => {
      const packed = packLineGradient([
        { progress: 0, color: new Color(0xff0000), opacity },
        { progress: 1, color: new Color(0x0000ff) },
      ]);
      if (!packed) throw new Error("no gradient");
      return packed;
    };

    // standard: MapLibre draws a line without line-progress (a polygon
    // outline) at progress 0.
    it("holds the color at progress 0 for lines without progress, whatever range the ramp covers", () => {
      const state: PolylineBaseState = {
        ...DEFAULT_BASE_STATE,
        gradient: gradientOf(0.25),
        gradientRange: [0.5, 0.75],
      };
      const mutates = createBaseMutates(false);
      mutates.update(state);
      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);
      const start = uniforms.nvr_uLineGradientStart?.value as number[];
      [1, 0, 0, 0.25].forEach((v, k) => expect(start[k]).toBeCloseTo(v, 6));
      expect(uniforms.nvr_uLineGradientRange?.value).toEqual([0.5, 4]);
    });

    it("keeps the ramp within the device's texture size", () => {
      const packed = packLineGradient([
        { progress: 0, color: new Color(0xff0000) },
        { progress: 1e-4, color: new Color(0x0000ff) },
      ]);
      if (!packed) throw new Error("no gradient");
      const state: PolylineBaseState = {
        ...DEFAULT_BASE_STATE,
        gradient: packed,
        gradientMaxWidth: 1024,
      };
      const mutates = createBaseMutates(false);
      mutates.update(state);
      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);
      expect(
        (uniforms.nvr_tLineGradient?.value as DataTexture).image.width,
      ).toBe(1024);
    });

    it("writes the ramp only when the gradient changes", () => {
      const first = gradientOf(0.25);
      const state: PolylineBaseState = {
        ...DEFAULT_BASE_STATE,
        gradient: first,
      };
      const mutates = createBaseMutates(false);
      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, DEFAULT_BASE_STATE);
      // No texture before the first gradient.
      expect(uniforms.nvr_tLineGradient?.value).toBeNull();

      mutates.update(state);
      const ramp = uniforms.nvr_tLineGradient?.value as DataTexture;
      const texels = ramp.image.data as Uint8Array;
      expect(texels[3]).toBe(Math.round(0.25 * 255));
      const version = ramp.version;

      // Another update with the same gradient leaves the texture as it is.
      mutates.update({ ...state, width: 5 });
      expect(ramp.version).toBe(version);

      mutates.update({ ...state, gradient: gradientOf(0.5) });
      expect(uniforms.nvr_tLineGradient?.value).toBe(ramp);
      expect(texels[3]).toBe(Math.round(0.5 * 255));
      expect(ramp.version).toBeGreaterThan(version);
    });
  });

  describe("emissiveColor uniform passthrough", () => {
    it("should pass emissiveColor=0 as vec3(0,0,0) — shader handles fallback", () => {
      const state: PolylineBaseState = {
        ...DEFAULT_BASE_STATE,
        color: 0xff9900,
        emissiveColor: 0,
        effectIdsMask: 1,
      };
      const mutates = createBaseMutates(false);
      mutates.update(state);

      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);

      const vec = uniforms.uEmissiveColor as {
        value: { x: number; y: number; z: number };
      };
      expect(vec.value.x).toBe(0);
      expect(vec.value.y).toBe(0);
      expect(vec.value.z).toBe(0);
    });

    it("should pass explicit emissiveColor through to uniform", () => {
      const state: PolylineBaseState = {
        ...DEFAULT_BASE_STATE,
        color: 0xff9900,
        emissiveColor: 0x0000ff,
        effectIdsMask: 1,
      };
      const mutates = createBaseMutates(false);
      mutates.update(state);

      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);

      const vec = uniforms.uEmissiveColor as {
        value: { x: number; y: number; z: number };
      };
      // 0x0000ff → R=0.0, G=0.0, B=1.0
      expect(vec.value.x).toBeCloseTo(0.0);
      expect(vec.value.y).toBeCloseTo(0.0);
      expect(vec.value.z).toBeCloseTo(1.0);
    });
  });

  describe("setPickingCoord", () => {
    it("should update picking coordinate uniform", () => {
      const state: PolylineBaseState = { ...DEFAULT_BASE_STATE };
      const mutates = createBaseMutates(false);

      const pickingCoord = new Vector2(100, 200);
      mutates.update(state);
      mutates.setPickingCoord(pickingCoord);

      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, state);

      const coord = uniforms.nvr_uPickingCoord as { value: Vector2 };
      expect(coord.value.x).toBe(100);
      expect(coord.value.y).toBe(200);
    });
  });

  describe("setBatchTransitionTime", () => {
    it("should bind the transition clock ref as nvr_transitionTime", () => {
      const mutates = createBaseMutates(false);
      mutates.update(DEFAULT_BASE_STATE);

      const timeRef = { value: 0 };
      mutates.setBatchTransitionTime(timeRef);

      const uniforms: ShaderUniforms = {};
      mutates.updateUniforms(uniforms, DEFAULT_BASE_STATE);

      expect(uniforms.nvr_transitionTime).toBe(timeRef);
    });
  });
});
