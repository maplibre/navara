import { describe, expect, it } from "vitest";

import { DEFAULT_BASE_STATE, updateState } from "./state";

describe("instancedSpriteBaseEnhancer / state", () => {
  describe("updateState", () => {
    it("initializes state from props with defaults", () => {
      const state = updateState({ scale: 50 }, DEFAULT_BASE_STATE);
      expect(state.scale).toBe(50);
      expect(state.anchor).toEqual([0.0, 0.0]);
      expect(state.offset).toEqual([0.0, 0.0]);
      expect(state.sizeInMeters).toBe(true);
    });

    it("preserves immutable fields (useRTE) from currentState", () => {
      const currentState = { ...DEFAULT_BASE_STATE, useRTE: true };
      const state = updateState({ useRTE: false }, currentState);
      expect(state.useRTE).toBe(true);
    });

    it("preserves immutable fields (billboard) from currentState", () => {
      const currentState = { ...DEFAULT_BASE_STATE, billboard: true };
      const state = updateState({ billboard: false }, currentState);
      expect(state.billboard).toBe(true);
    });

    it("updates scale", () => {
      const state = updateState({ scale: 200 }, DEFAULT_BASE_STATE);
      expect(state.scale).toBe(200);
    });

    it("updates anchor and offset", () => {
      const state = updateState(
        { anchor: [0.5, -0.5], offset: [2, 3] },
        DEFAULT_BASE_STATE,
      );
      expect(state.anchor).toEqual([0.5, -0.5]);
      expect(state.offset).toEqual([2, 3]);
    });

    it("updates sizeInMeters", () => {
      const state = updateState({ sizeInMeters: false }, DEFAULT_BASE_STATE);
      expect(state.sizeInMeters).toBe(false);
    });

    it("updates sizeRelativeToImage", () => {
      expect(DEFAULT_BASE_STATE.sizeRelativeToImage).toBe(false);
      const state = updateState(
        { sizeRelativeToImage: true },
        DEFAULT_BASE_STATE,
      );
      expect(state.sizeRelativeToImage).toBe(true);
    });

    it("updates tintImages, defaulting to true", () => {
      expect(DEFAULT_BASE_STATE.tintImages).toBe(true);
      const state = updateState({ tintImages: false }, DEFAULT_BASE_STATE);
      expect(state.tintImages).toBe(false);
    });

    it("updates offsetDepth", () => {
      const state = updateState({ offsetDepth: false }, DEFAULT_BASE_STATE);
      expect(state.offsetDepth).toBe(false);
    });

    it("updates the SDF halo, defaulting to an opaque black ring of width 0", () => {
      expect(DEFAULT_BASE_STATE).toMatchObject({
        outlineColor: 0x000000,
        outlineOpacity: 1,
        outlineWidth: 0,
        outlineBlur: 0,
      });
      const state = updateState(
        { outlineColor: 0xffd400, outlineWidth: 3, outlineBlur: 1 },
        DEFAULT_BASE_STATE,
      );
      expect(state).toMatchObject({
        outlineColor: 0xffd400,
        outlineOpacity: 1,
        outlineWidth: 3,
        outlineBlur: 1,
      });
    });

    it("updates alphaTest", () => {
      const state = updateState({ alphaTest: 0.5 }, DEFAULT_BASE_STATE);
      expect(state.alphaTest).toBe(0.5);
    });

    it("updates pickable", () => {
      const state = updateState({ pickable: true }, DEFAULT_BASE_STATE);
      expect(state.pickable).toBe(true);
    });

    it("updates transparent", () => {
      const state = updateState({ transparent: false }, DEFAULT_BASE_STATE);
      expect(state.transparent).toBe(false);
    });

    it("updates depthTest", () => {
      const state = updateState({ depthTest: false }, DEFAULT_BASE_STATE);
      expect(state.depthTest).toBe(false);
    });

    it("updates backfaceCulling, defaulting to off", () => {
      expect(DEFAULT_BASE_STATE.backfaceCulling).toBe(false);
      const state = updateState({ backfaceCulling: true }, DEFAULT_BASE_STATE);
      expect(state.backfaceCulling).toBe(true);
    });

    it("updates atlasSize", () => {
      const state = updateState({ atlasSize: [512, 256] }, DEFAULT_BASE_STATE);
      expect(state.atlasSize).toEqual([512, 256]);
    });

    it("falls back to currentState for missing props", () => {
      const currentState = {
        ...DEFAULT_BASE_STATE,
        scale: 42,
        anchor: [0.5, 0.5] as [number, number],
      };
      const state = updateState({}, currentState);
      expect(state.scale).toBe(42);
      expect(state.anchor).toEqual([0.5, 0.5]);
    });
  });
});
