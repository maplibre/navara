import { type Material, MeshBasicMaterial, type WebGLRenderer } from "three";
import invariant from "tiny-invariant";
import { describe, expect, test, vi } from "vitest";

import {
  flushBatchTextureUpdates,
  getBatchDataTexture,
  hasOwnBatchEmissive,
  isBatchShown,
  packOrientation,
  packShowOpacity,
  readBatchScalar,
  readBatchShowOpacity,
  releaseBatchTransitions,
  setBatchTextureBytesListener,
  setBatchTransitionListener,
  tickBatchTransitions,
  unpackOrientation,
  unpackShowOpacity,
  updateBatchAttribute,
  updateBatchTransition,
  writeEvaluatedBatchValues,
  type BatchTransitionStart,
} from "./core";
import { EASINGS, ease } from "./easing";
import { MAX_BATCH_TEXTURE_WIDTH, batchBaseIndex } from "./layout";
import {
  getBatchTextureLayout,
  getBatchTextureUniform,
  getBatchTransitionTimeUniform,
  initBatchedMaterial,
  setBatchTextureRenderer,
} from "./material";
import { mockRenderer, setupBatchMaterial } from "./test-utils";
import type { BatchedAttributeName } from "./types";

/** A value an evaluation gave the feature, as `FeatureEvaluator` writes it. */
const evaluated = (
  material: Material,
  batchId: number,
  attribute: BatchedAttributeName,
  value: number | number[] | boolean,
) => {
  writeEvaluatedBatchValues(() =>
    updateBatchAttribute(material, batchId, attribute, value),
  );
};

describe("packShowOpacity / unpackShowOpacity", () => {
  test("round-trip preserves show and opacity at full float precision", () => {
    const testCases = [
      { show: 1, opacity: 0.0 },
      { show: 1, opacity: 0.25 },
      { show: 1, opacity: 0.5 },
      { show: 1, opacity: 1.0 },
      { show: 0, opacity: 0.0 },
      { show: 0, opacity: 0.5 },
      { show: 0, opacity: 1.0 },
    ];

    for (const { show, opacity } of testCases) {
      const packed = packShowOpacity(show, opacity);
      const unpacked = unpackShowOpacity(packed);
      expect(unpacked.show).toBe(show);
      expect(unpacked.opacity).toBeCloseTo(opacity, 6);
    }
  });

  test("sign is never ambiguous: show=0 with opacity=0 still unpacks as hidden", () => {
    // Magnitude stays >= 1, so the sign survives even at opacity 0
    // (a plain `-opacity` encoding would collapse -0 to +0 and lose show).
    const packed = packShowOpacity(0, 0);
    expect(packed).toBeLessThan(0);
    expect(unpackShowOpacity(packed).show).toBe(0);
  });

  test("clamps opacity to 0-1 range", () => {
    expect(unpackShowOpacity(packShowOpacity(1, -0.5)).opacity).toBeCloseTo(
      0.0,
    );
    expect(unpackShowOpacity(packShowOpacity(1, 1.5)).opacity).toBeCloseTo(1.0);
  });

  test("shader decode matches: step(0, a) for show, abs(a)-1 for opacity", () => {
    // Mirrors nvr_batchShowOpacity in batch_texture_pars.glsl — keep in sync.
    for (const { show, opacity } of [
      { show: 1, opacity: 0.3 },
      { show: 0, opacity: 0.7 },
    ]) {
      const a = packShowOpacity(show, opacity);
      const glslShow = a >= 0 ? 1 : 0; // step(0.0, a)
      const glslOpacity = Math.min(Math.max(Math.abs(a) - 1, 0), 1);
      expect(glslShow).toBe(show);
      expect(glslOpacity).toBeCloseTo(opacity, 6);
    }
  });
});

describe("lazy allocation", () => {
  test("first write creates the texture with only the rows actually used", () => {
    const { material } = setupBatchMaterial(10);
    updateBatchAttribute(material, 2, "height", 5);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    expect(texture.image.width).toBe(10);
    expect(texture.image.height).toBe(1); // scalar row only — no color row
    expect((texture.image.data as Float32Array)[2 * 4]).toBe(5);

    const defines = material.userData.defines;
    expect(defines.BATCHED_TEXTURE_ROW_HEIGHT).toBe("0.0");
    expect(defines.BATCHED_TEXTURE_COMP_HEIGHT).toBe("0");
    expect(defines.BATCHED_TEXTURE_ROW_COUNT).toBe("1.0");
    expect(defines.USE_BATCH_TEXTURE).toBe(true);
    expect(defines.USE_BATCH_HEIGHT).toBe(true);
    expect(defines.BATCHED_TEXTURE_ROW_COLOR).toBeUndefined();
  });

  test("a texture without transitions keeps no spare room", () => {
    const { material } = setupBatchMaterial(2, ["height"], ["color"], true);
    updateBatchAttribute(material, 1, "color", [0.5, 0.5, 0.5]);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    const data = texture.image.data as Float32Array;
    expect(data.buffer.byteLength).toBe(data.byteLength);
  });

  test("once a transition starts, a new row within the spare room grows the texture without copying", () => {
    const { material } = setupBatchMaterial(
      2,
      ["height"],
      ["color", "emissive"],
      true,
    );
    updateBatchTransition(
      material,
      1,
      "color",
      [0.5, 0.5, 0.5],
      startOf(undefined, false, [0, 0, 0]),
      { start: 0, duration: 1000, easing: "linear" },
      0,
    );
    // The transition's own rows fill the room it reserves; the next row
    // reserves room again.
    updateBatchAttribute(material, 0, "emissive", [1, 0, 0]);
    const before = getBatchDataTexture(material);
    invariant(before);

    updateBatchTransition(
      material,
      0,
      "height",
      [3],
      startOf(undefined, false, [0]),
      { start: 0, duration: 1000, easing: "linear" },
      0,
    );

    const after = getBatchDataTexture(material);
    invariant(after);
    expect(after).not.toBe(before);
    expect(after.image.height).toBe(before.image.height + 1);
    const data = after.image.data as Float32Array;
    expect(data.buffer).toBe((before.image.data as Float32Array).buffer);
    expect(data[4]).toBe(0.5);
  });

  test("caps texture width at MAX_BATCH_TEXTURE_WIDTH for large batch counts", () => {
    const batchLength = 20000;
    const { material } = setupBatchMaterial(batchLength);
    updateBatchAttribute(material, 0, "color", [1, 0, 0]);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    expect(texture.image.width).toBe(MAX_BATCH_TEXTURE_WIDTH);
    // ceil(20000/4096)=5 batch-row groups, one attribute row → 5 physical rows
    expect(texture.image.height).toBe(
      Math.ceil(batchLength / MAX_BATCH_TEXTURE_WIDTH),
    );
  });

  test("color allocation fills every batch with the fixed default (white)", () => {
    const { material } = setupBatchMaterial(4);
    updateBatchAttribute(material, 1, "color", [1, 0, 0]);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    const data = texture.image.data as Float32Array;

    // Batch 3 was never written: reads the fixed default (white).
    const untouched = batchBaseIndex(4, 1, 3, 0);
    expect(data[untouched]).toBe(1);
    expect(data[untouched + 1]).toBe(1);
    expect(data[untouched + 2]).toBe(1);
  });

  test("showOpacity allocation backfills packed(visible, 1) for every batch", () => {
    const { material } = setupBatchMaterial(4);
    updateBatchAttribute(material, 1, "show", false);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    expect(texture.image.height).toBe(1); // one scalar slot, no color row
    const data = texture.image.data as Float32Array;

    // Batch 3 was never written: visible and opaque.
    expect(unpackShowOpacity(data[batchBaseIndex(4, 1, 3, 0)])).toEqual({
      show: 1,
      opacity: 1,
    });
    // Batch 1: hidden.
    expect(unpackShowOpacity(data[batchBaseIndex(4, 1, 1, 0)]).show).toBe(0);
  });

  test("show-only styling does not enable vertexColors or a color row", () => {
    const { material } = setupBatchMaterial(4);
    updateBatchAttribute(material, 1, "show", false);

    expect(material.vertexColors).toBe(false);
    expect(material.userData.defines.USE_BATCH_COLOR).toBeUndefined();
    expect(material.userData.defines.BATCHED_TEXTURE_ROW_COLOR).toBeUndefined();
    expect(material.userData.defines.USE_BATCH_SHOW_OPACITY).toBe(true);
  });

  test("show shares the color row's leftover component when color comes first", () => {
    const { material } = setupBatchMaterial(4);
    updateBatchAttribute(material, 1, "color", [1, 0, 0]);
    updateBatchAttribute(material, 1, "show", false);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    // color (comps 0-2) and packed show/opacity (comp 3) share one texel.
    expect(texture.image.height).toBe(1);
    const defines = material.userData.defines;
    expect(defines.BATCHED_TEXTURE_ROW_COLOR).toBe("0.0");
    expect(defines.BATCHED_TEXTURE_ROW_SHOW_OPACITY).toBe("0.0");
    expect(defines.BATCHED_TEXTURE_COMP_SHOW_OPACITY).toBe("3");

    const data = texture.image.data as Float32Array;
    const base = batchBaseIndex(4, 1, 1, 0);
    expect(data[base]).toBe(1);
    expect(unpackShowOpacity(data[base + 3]).show).toBe(0);
  });

  test("texture growth preserves data and keeps the shared uniform ref", () => {
    const { material } = setupBatchMaterial(10);
    updateBatchAttribute(material, 3, "height", 42);

    const uniform = getBatchTextureUniform(material);
    invariant(uniform);
    const first = uniform.value;
    invariant(first);
    expect(first.image.height).toBe(1);

    // color always needs a fresh row (comps 0-2) → the texture grows.
    updateBatchAttribute(material, 3, "color", [0.1, 0.2, 0.3]);

    const second = uniform.value;
    invariant(second);
    expect(second).not.toBe(first);
    expect(second.image.height).toBe(2);
    const data = second.image.data as Float32Array;
    // The height row (row 0) survived the copy unchanged.
    expect(data[batchBaseIndex(10, 1, 3, 0)]).toBe(42);
    // The color row was appended as row 1.
    expect(data[batchBaseIndex(10, 1, 3, 1)]).toBeCloseTo(0.1);

    const defines = material.userData.defines;
    expect(defines.BATCHED_TEXTURE_ROW_HEIGHT).toBe("0.0");
    expect(defines.BATCHED_TEXTURE_ROW_COLOR).toBe("1.0");
    expect(defines.BATCHED_TEXTURE_ROW_COUNT).toBe("2.0");
  });

  test("lineWidth allocated into an open scalar row backfills its sentinel for every batch", () => {
    const { material } = setupBatchMaterial(6, ["height", "lineWidth"]);
    updateBatchAttribute(material, 0, "height", 1);
    updateBatchAttribute(material, 2, "lineWidth", 4);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    // Shares the height row — no extra row allocated.
    expect(texture.image.height).toBe(1);
    const data = texture.image.data as Float32Array;
    expect(data[batchBaseIndex(6, 1, 2, 0) + 1]).toBe(4);
    // Untouched batches read the "use material default" sentinel, not 0.
    expect(data[batchBaseIndex(6, 1, 5, 0) + 1]).toBe(-1);
  });

  test("lineBlur backfills the material-blur sentinel and keeps a written 0", () => {
    const { material } = setupBatchMaterial(6, ["lineWidth", "lineBlur"]);
    updateBatchAttribute(material, 2, "lineBlur", 5);
    updateBatchAttribute(material, 3, "lineBlur", 0);

    expect(material.userData.defines.USE_BATCH_LINE_BLUR).toBeDefined();
    expect(material.userData.defines.USE_BATCH_LINE_WIDTH).toBeUndefined();
    expect(readBatchScalar(material, 2, "lineBlur")).toBe(5);
    // A styled 0 is a hard edge; untouched batches follow the material.
    expect(readBatchScalar(material, 3, "lineBlur")).toBe(0);
    expect(readBatchScalar(material, 5, "lineBlur")).toBe(-1);
  });

  test("lineDash leaves untouched batches on the solid row", () => {
    const { material } = setupBatchMaterial(6, ["lineDash"]);
    updateBatchAttribute(material, 2, "lineDash", 3);

    expect(material.userData.defines.USE_BATCH_LINE_DASH).toBeDefined();
    const texture = getBatchDataTexture(material);
    invariant(texture);
    const data = texture.image.data as Float32Array;
    expect(data[batchBaseIndex(6, 1, 2, 0)]).toBe(3);
    expect(data[batchBaseIndex(6, 1, 5, 0)]).toBe(0);
  });

  test("ignores scalars outside the capability list and leaves the define unset", () => {
    // Polyline-style capabilities: no extrudedHeight. Setting the attribute
    // must be a no-op — enabling USE_BATCH_EXTRUDED_HEIGHT would reference
    // the undeclared `addExtrudedHeight` receiver and fail shader compilation.
    const { material } = setupBatchMaterial(10, ["height", "lineWidth"]);
    updateBatchAttribute(material, 5, "height", 1);
    const texture = getBatchDataTexture(material);
    invariant(texture);
    const before = Float32Array.from(texture.image.data as Float32Array);

    updateBatchAttribute(material, 5, "extrudedHeight", 120);

    expect(material.userData.defines.USE_BATCH_EXTRUDED_HEIGHT).toBeUndefined();
    expect(
      material.userData.defines.BATCHED_TEXTURE_ROW_EXTRUDED_HEIGHT,
    ).toBeUndefined();
    expect(getBatchDataTexture(material)).toBe(texture);
    expect(texture.image.data as Float32Array).toEqual(before);
  });

  test("writes to correct 2D position when batchId exceeds texWidth", () => {
    const { material } = setupBatchMaterial(10000);

    // batchId=5000 → col=904, batchRow=1, batchRowGroups=ceil(10000/4096)=3
    // color row 0 → physicalRow=0*3+1=1; height reuses the row's comp 3.
    updateBatchAttribute(material, 5000, "color", [0.1, 0.2, 0.3]);
    updateBatchAttribute(material, 5000, "height", 7);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    const data = texture.image.data as Float32Array;
    const colorIndex = (1 * MAX_BATCH_TEXTURE_WIDTH + 904) * 4;
    expect(data[colorIndex]).toBeCloseTo(0.1);
    expect(data[colorIndex + 1]).toBeCloseTo(0.2);
    expect(data[colorIndex + 2]).toBeCloseTo(0.3);
    expect(data[colorIndex + 3]).toBe(7);
    expect(material.userData.defines.BATCHED_TEXTURE_COMP_HEIGHT).toBe("3");
  });
});

describe("emissive", () => {
  test("emissive write allocates the vec3 row and intensity slot together, sharing one texel", () => {
    const { material } = setupBatchMaterial(4, [], ["color", "emissive"]);
    updateBatchAttribute(material, 1, "emissive", [1, 0, 0]);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    // emissive rgb (comps 0-2) + intensity (comp 3) → exactly one row.
    expect(texture.image.height).toBe(1);

    const defines = material.userData.defines;
    expect(defines.BATCHED_TEXTURE_ROW_EMISSIVE).toBe("0.0");
    expect(defines.BATCHED_TEXTURE_ROW_EMISSIVE_INTENSITY).toBe("0.0");
    expect(defines.BATCHED_TEXTURE_COMP_EMISSIVE_INTENSITY).toBe("3");
    expect(defines.USE_BATCH_EMISSIVE).toBe(true);

    const data = texture.image.data as Float32Array;
    // Untouched batch 3 reads black with a negative intensity: no value of
    // its own, so the shaders draw the material's emissive.
    const untouched = batchBaseIndex(4, 1, 3, 0);
    expect(data[untouched]).toBe(0);
    expect(data[untouched + 1]).toBe(0);
    expect(data[untouched + 2]).toBe(0);
    expect(data[untouched + 3]).toBeLessThan(0);
    // Written batch 1: new rgb at intensity 1.
    const written = batchBaseIndex(4, 1, 1, 0);
    expect(data[written]).toBe(1);
    expect(data[written + 3]).toBe(1);
  });

  test("emissiveIntensity-only write also allocates the pair with the default emissive color", () => {
    const { material } = setupBatchMaterial(4, [], ["color", "emissive"]);
    updateBatchAttribute(material, 2, "emissiveIntensity", 4);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    expect(texture.image.height).toBe(1);

    const data = texture.image.data as Float32Array;
    const written = batchBaseIndex(4, 1, 2, 0);
    expect(data[written]).toBe(0); // default emissive color (black) backfilled
    expect(data[written + 3]).toBe(4);
  });

  test("emissive is ignored for mesh types without the capability", () => {
    // Default vec3 capability list is ["color"] — no emissive receiver.
    const { material } = setupBatchMaterial(4);
    updateBatchAttribute(material, 1, "emissive", [1, 0, 0]);

    expect(getBatchDataTexture(material)).toBeUndefined();
    expect(material.userData.defines?.USE_BATCH_EMISSIVE).toBeUndefined();
  });
});

describe("outline", () => {
  const readOutline = (
    data: Float32Array,
    defines: Record<string, string>,
    batchId: number,
  ) => {
    const scalar = (suffix: string) =>
      data[
        batchBaseIndex(
          4,
          1,
          batchId,
          Number(defines[`BATCHED_TEXTURE_ROW_OUTLINE_${suffix}`]),
        ) + Number(defines[`BATCHED_TEXTURE_COMP_OUTLINE_${suffix}`])
      ];
    const colorBase = batchBaseIndex(
      4,
      1,
      batchId,
      Number(defines.BATCHED_TEXTURE_ROW_OUTLINE_COLOR),
    );
    return [
      data[colorBase],
      data[colorBase + 1],
      data[colorBase + 2],
      scalar("OPACITY"),
      scalar("WIDTH"),
      scalar("BLUR"),
    ];
  };

  test("one write allocates the color row and its three scalars together", () => {
    const { material } = setupBatchMaterial(4, [], ["color", "outlineColor"]);
    updateBatchAttribute(material, 1, "outline", [1, 0.5, 0, 0.8, 0.2, 0.1]);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    // color rgb + opacity fill one row; width and blur open a second.
    expect(texture.image.height).toBe(2);
    const defines = material.userData.defines;
    expect(defines.USE_BATCH_OUTLINE).toBe(true);

    const data = texture.image.data as Float32Array;
    const written = readOutline(data, defines, 1);
    expect(written.map((v) => Math.fround(v))).toEqual(
      [1, 0.5, 0, 0.8, 0.2, 0.1].map(Math.fround),
    );
    // Untouched features draw no outline: black, opaque, zero width and blur.
    expect(readOutline(data, defines, 3)).toEqual([0, 0, 0, 1, 0, 0]);
  });

  test("backfills the material's halo given in defaults (sprites)", () => {
    const { material } = setupBatchMaterial(4, [], ["color", "outlineColor"]);
    const halo = [1, 1, 1, 0.5, 3, 1] as const;
    updateBatchAttribute(material, 1, "outline", [1, 0, 0, 1, 4, 0], {
      outline: halo,
    });

    const texture = getBatchDataTexture(material);
    invariant(texture);
    const data = texture.image.data as Float32Array;
    const defines = material.userData.defines;
    expect(readOutline(data, defines, 1)).toEqual([1, 0, 0, 1, 4, 0]);
    expect(readOutline(data, defines, 3)).toEqual([...halo]);
  });

  test("non-finite components fall back to the defaults", () => {
    const { material } = setupBatchMaterial(4, [], ["color", "outlineColor"]);
    updateBatchAttribute(material, 0, "outline", [NaN, 0, 0, NaN, NaN, NaN]);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    expect(
      readOutline(
        texture.image.data as Float32Array,
        material.userData.defines,
        0,
      ),
    ).toEqual([0, 0, 0, 1, 0, 0]);
  });

  test("is ignored for mesh types without the capability", () => {
    const { material } = setupBatchMaterial(4, [], ["color", "emissive"]);
    expect(
      updateBatchAttribute(material, 1, "outline", [1, 1, 1, 1, 1, 1]),
    ).toBe(false);
    expect(getBatchDataTexture(material)).toBeUndefined();
    expect(material.userData.defines?.USE_BATCH_OUTLINE).toBeUndefined();
  });
});

describe("read-back", () => {
  test("readBatchScalar returns undefined before allocation, then written values and the backfilled sentinel", () => {
    const { material } = setupBatchMaterial(4, ["height", "size"]);
    expect(readBatchScalar(material, 0, "size")).toBeUndefined();

    updateBatchAttribute(material, 1, "size", 24);

    expect(material.userData.defines.USE_BATCH_SIZE).toBe(true);
    expect(readBatchScalar(material, 1, "size")).toBe(24);
    // Untouched batch reads the "use material default" sentinel the
    // allocation backfilled — the CPU sees what the shader sees.
    expect(readBatchScalar(material, 3, "size")).toBe(-1);
  });

  test("a heatmap kernel's weight has its own slot, defaulting to the material's", () => {
    const { material } = setupBatchMaterial(4, ["size", "weight"]);

    updateBatchAttribute(material, 2, "weight", 0.5);

    expect(material.userData.defines.USE_BATCH_WEIGHT).toBe(true);
    expect(readBatchScalar(material, 2, "weight")).toBe(0.5);
    expect(readBatchScalar(material, 0, "weight")).toBe(-1);
  });

  test("readBatchShowOpacity unpacks independent show and opacity writes", () => {
    const { material } = setupBatchMaterial(4);
    expect(readBatchShowOpacity(material, 0)).toBeUndefined();

    updateBatchAttribute(material, 2, "show", false);
    updateBatchAttribute(material, 2, "opacity", 0.25);

    expect(readBatchShowOpacity(material, 2)).toEqual({
      show: 0,
      opacity: 0.25,
    });
    // Untouched batch reads the backfilled default (visible, opacity 1).
    expect(readBatchShowOpacity(material, 0)).toEqual({ show: 1, opacity: 1 });
  });
});

describe("updateBatchAttribute", () => {
  test("out-of-range batch ids are rejected without stamping defines", () => {
    const { material } = setupBatchMaterial(4);
    expect(updateBatchAttribute(material, 4, "height", 1)).toBe(false);
    expect(updateBatchAttribute(material, -1, "height", 1)).toBe(false);
    expect(material.userData.defines?.USE_BATCH_HEIGHT).toBeUndefined();
  });

  test("show and opacity share one channel and preserve each other", () => {
    const { material } = setupBatchMaterial(10);
    const texture = () => {
      const t = getBatchDataTexture(material);
      invariant(t);
      return t.image.data as Float32Array;
    };
    // First write is opacity → the showOpacity slot is row 0, comp 0.
    const alphaIndex = batchBaseIndex(10, 1, 5, 0);

    updateBatchAttribute(material, 5, "opacity", 0.5);
    expect(unpackShowOpacity(texture()[alphaIndex])).toEqual({
      show: 1,
      opacity: 0.5,
    });

    updateBatchAttribute(material, 5, "show", false);
    expect(unpackShowOpacity(texture()[alphaIndex])).toEqual({
      show: 0,
      opacity: 0.5,
    });

    updateBatchAttribute(material, 5, "show", true);
    expect(unpackShowOpacity(texture()[alphaIndex])).toEqual({
      show: 1,
      opacity: 0.5,
    });
  });

  test("color write preserves a previously written show bit", () => {
    const { material } = setupBatchMaterial(10);

    // show first → showOpacity at row 0 comp 0; color lands in row 1.
    updateBatchAttribute(material, 3, "show", false);
    updateBatchAttribute(material, 3, "color", [0.1, 0.2, 0.3]);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    const data = texture.image.data as Float32Array;
    expect(data[batchBaseIndex(10, 1, 3, 1)]).toBeCloseTo(0.1);
    // show=false must survive the color write
    expect(unpackShowOpacity(data[batchBaseIndex(10, 1, 3, 0)]).show).toBe(0);
  });

  test("bumps material.version only when a define actually changes", () => {
    const { material } = setupBatchMaterial(10);

    updateBatchAttribute(material, 0, "height", 1);
    const versionAfterFirst = material.version;

    // Repeated writes must not trigger further program rebuilds
    updateBatchAttribute(material, 1, "height", 2);
    updateBatchAttribute(material, 2, "height", 3);
    expect(material.version).toBe(versionAfterFirst);
  });
});

describe("flushBatchTextureUpdates", () => {
  test("first flush uploads a new texture in full and drops its spans", () => {
    // The WebGL2 texStorage2D allocation is zero-filled and the allocation
    // defaults are not zero, so a partial first upload would corrupt
    // untouched texels.
    const { material } = setupBatchMaterial(10);
    const renderer = mockRenderer();

    updateBatchAttribute(material, 5, "height", 42);
    const texture = getBatchDataTexture(material);
    invariant(texture);
    flushBatchTextureUpdates(renderer);

    // Full synchronous upload; the write is part of the image data, so no
    // partial range must be emitted for it.
    expect(renderer.initTexture).toHaveBeenCalledWith(texture);
    expect(texture.updateRanges).toEqual([]);
  });

  test("growth within one frame uploads only the final texture", () => {
    const { material } = setupBatchMaterial(10);
    const renderer = mockRenderer();

    updateBatchAttribute(material, 0, "height", 1);
    updateBatchAttribute(material, 0, "color", [1, 0, 0]); // grows → new texture
    const texture = getBatchDataTexture(material);
    invariant(texture);
    flushBatchTextureUpdates(renderer);

    // The pre-growth texture was disposed before ever uploading.
    expect(renderer.initTexture).toHaveBeenCalledTimes(1);
    expect(renderer.initTexture).toHaveBeenCalledWith(texture);
  });

  test("a write of the value a texel holds uploads nothing", () => {
    const { material } = setupBatchMaterial(10);
    const renderer = mockRenderer();
    updateBatchAttribute(material, 0, "height", 1.1);
    updateBatchAttribute(material, 0, "color", [0.3, 1, 1]);
    updateBatchAttribute(material, 0, "show", true);
    flushBatchTextureUpdates(renderer);
    const texture = getBatchDataTexture(material);
    invariant(texture);
    const versionBefore = texture.version;

    updateBatchAttribute(material, 0, "height", 1.1);
    updateBatchAttribute(material, 0, "color", [0.3, 1, 1]);
    updateBatchAttribute(material, 0, "show", true);
    flushBatchTextureUpdates(renderer);

    expect(texture.updateRanges).toEqual([]);
    expect(texture.version).toBe(versionBefore);
  });

  test("after the first upload, flush merges writes into per-row update ranges", () => {
    const { material } = setupBatchMaterial(10);
    const renderer = mockRenderer();
    // height opens row 0; color opens row 1; then drain the full upload.
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchAttribute(material, 0, "color", [1, 1, 1]);
    flushBatchTextureUpdates(renderer);
    const texture = getBatchDataTexture(material);
    invariant(texture);

    updateBatchAttribute(material, 3, "color", [1, 0, 0]);
    updateBatchAttribute(material, 7, "color", [0, 1, 0]);
    updateBatchAttribute(material, 5, "height", 42);
    expect(texture.updateRanges).toEqual([]); // nothing until flush
    const versionBefore = texture.version;
    flushBatchTextureUpdates(renderer);

    // color row (physical row 1): cols 3..7 merged into one span.
    // scalar row (physical row 0): col 5 only.
    expect(texture.updateRanges).toEqual([
      { start: (1 * 10 + 3) * 4, count: 5 * 4 },
      { start: 5 * 4, count: 4 },
    ]);
    expect(texture.version).toBe(versionBefore + 1);

    // Flush drains the spans: a second flush adds nothing
    texture.updateRanges.length = 0;
    flushBatchTextureUpdates(renderer);
    expect(texture.updateRanges).toEqual([]);
    expect(texture.version).toBe(versionBefore + 1);
  });

  test("writes alone do not bump texture.version", () => {
    const { material } = setupBatchMaterial(10);
    updateBatchAttribute(material, 0, "height", 1);
    flushBatchTextureUpdates(mockRenderer());
    const texture = getBatchDataTexture(material);
    invariant(texture);
    const versionBefore = texture.version;

    updateBatchAttribute(material, 1, "height", 2);
    updateBatchAttribute(material, 2, "height", 3);
    expect(texture.version).toBe(versionBefore);
  });
});

describe("packOrientation / unpackOrientation", () => {
  test("round-trips all eight combinations", () => {
    for (const flatFacing of [false, true]) {
      for (const rotateWithCamera of [false, true]) {
        for (const spreadGlyphs of [false, true]) {
          expect(
            unpackOrientation(
              packOrientation(flatFacing, rotateWithCamera, spreadGlyphs),
            ),
          ).toEqual({ flatFacing, rotateWithCamera, spreadGlyphs });
        }
      }
    }
  });

  test("packs to exact floats so the thresholds are never borderline", () => {
    expect(packOrientation(false, false)).toBe(0);
    expect(packOrientation(false, true)).toBe(1);
    expect(packOrientation(true, false)).toBe(2);
    expect(packOrientation(true, true)).toBe(3);
    expect(packOrientation(true, true, true)).toBe(7);
  });
});

describe("orientation and rotation attributes", () => {
  const SPRITE_SCALARS = ["height", "size", "rotation", "orientation"] as const;

  test("the two orientation booleans share one component", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    updateBatchAttribute(material, 1, "flatFacing", true);
    updateBatchAttribute(material, 1, "rotateWithCamera", false);

    const texture = getBatchDataTexture(material);
    invariant(texture);
    // One attribute row, not two: the pair packs into a single component.
    expect(texture.image.height).toBe(1);

    const defines = material.userData.defines;
    expect(defines.USE_BATCH_ORIENTATION).toBe(true);
    expect(readBatchScalar(material, 1, "orientation")).toBe(
      packOrientation(true, false),
    );
  });

  test("writing one boolean preserves the other", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    updateBatchAttribute(material, 0, "rotateWithCamera", false);
    updateBatchAttribute(material, 0, "flatFacing", true);

    const { flatFacing, rotateWithCamera } = unpackOrientation(
      readBatchScalar(material, 0, "orientation") ?? NaN,
    );
    expect(flatFacing).toBe(true);
    expect(rotateWithCamera).toBe(false);
  });

  test("spreadGlyphs shares the component and preserves the other two", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    updateBatchAttribute(material, 0, "flatFacing", true);
    updateBatchAttribute(material, 0, "rotateWithCamera", false);
    updateBatchAttribute(material, 0, "spreadGlyphs", true);
    updateBatchAttribute(material, 0, "flatFacing", false);

    expect(
      unpackOrientation(readBatchScalar(material, 0, "orientation") ?? NaN),
    ).toEqual({
      flatFacing: false,
      rotateWithCamera: false,
      spreadGlyphs: true,
    });
    // A new slot backfills the material's value for features nobody styled.
    const { material: other } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    updateBatchAttribute(other, 0, "spreadGlyphs", false, {
      rotation: 0,
      flatFacing: false,
      rotateWithCamera: true,
      spreadGlyphs: true,
    });
    expect(
      unpackOrientation(readBatchScalar(other, 1, "orientation") ?? NaN)
        .spreadGlyphs,
    ).toBe(true);
  });

  test("rotation stores per-feature radians independently", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    updateBatchAttribute(material, 0, "rotation", Math.PI / 2);
    updateBatchAttribute(material, 3, "rotation", Math.PI);

    expect(readBatchScalar(material, 0, "rotation")).toBeCloseTo(Math.PI / 2);
    expect(readBatchScalar(material, 3, "rotation")).toBeCloseTo(Math.PI);
    // Untouched features keep the backfilled material default.
    expect(readBatchScalar(material, 1, "rotation")).toBe(0);
  });

  test("a new slot backfills the material defaults the mesh passes", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    const defaults = {
      rotation: Math.PI / 4,
      flatFacing: true,
      rotateWithCamera: false,
    };
    updateBatchAttribute(material, 0, "rotation", Math.PI, defaults);
    updateBatchAttribute(material, 0, "flatFacing", false, defaults);

    // Untouched features hold the material values, not the fixed defaults.
    expect(readBatchScalar(material, 2, "rotation")).toBeCloseTo(Math.PI / 4);
    expect(readBatchScalar(material, 2, "orientation")).toBe(
      packOrientation(true, false),
    );
    // The written feature keeps its own value, the other boolean backfilled.
    expect(readBatchScalar(material, 0, "rotation")).toBeCloseTo(Math.PI);
    expect(readBatchScalar(material, 0, "orientation")).toBe(
      packOrientation(false, false),
    );
  });

  test("a mesh type that declares no support ignores the write", () => {
    // Polygon capabilities: no rotation / orientation receivers in its shaders.
    const { material } = setupBatchMaterial(4);
    expect(updateBatchAttribute(material, 0, "rotation", 1)).toBe(false);
    expect(updateBatchAttribute(material, 0, "flatFacing", true)).toBe(false);
    // Rejected before any allocation, so no texture and no defines exist.
    expect(getBatchDataTexture(material)).toBeUndefined();
    expect(material.userData.defines).toBeUndefined();
  });
});

describe("anchor and offset attributes", () => {
  const SPRITE_SCALARS = [
    "height",
    "size",
    "rotation",
    "orientation",
    "anchor",
    "offsetX",
    "offsetY",
  ] as const;
  const defaults = {
    rotation: 0,
    flatFacing: false,
    rotateWithCamera: true,
    anchor: 7,
    offset: [3, -4] as const,
  };

  test("a new anchor slot backfills the material's anchor code", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    expect(updateBatchAttribute(material, 1, "anchor", 0, defaults)).toBe(true);

    expect(material.userData.defines.USE_BATCH_ANCHOR).toBe(true);
    expect(readBatchScalar(material, 1, "anchor")).toBe(0);
    expect(readBatchScalar(material, 2, "anchor")).toBe(7);
  });

  test("the offset halves are allocated and backfilled together", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    updateBatchAttribute(material, 0, "offset", [10, 20], defaults);

    expect(material.userData.defines.USE_BATCH_OFFSET).toBe(true);
    expect(readBatchScalar(material, 0, "offsetX")).toBe(10);
    expect(readBatchScalar(material, 0, "offsetY")).toBe(20);
    expect(readBatchScalar(material, 3, "offsetX")).toBe(3);
    expect(readBatchScalar(material, 3, "offsetY")).toBe(-4);
  });

  test("a non-finite offset component falls back to zero", () => {
    const { material } = setupBatchMaterial(4, [...SPRITE_SCALARS]);
    updateBatchAttribute(material, 0, "offset", [Number.NaN, 5]);
    expect(readBatchScalar(material, 0, "offsetX")).toBe(0);
    expect(readBatchScalar(material, 0, "offsetY")).toBe(5);
  });

  test("text does not declare the slots, so the write is ignored", () => {
    const { material } = setupBatchMaterial(4, [
      "height",
      "size",
      "rotation",
      "orientation",
    ]);
    expect(updateBatchAttribute(material, 0, "anchor", 0)).toBe(false);
    expect(updateBatchAttribute(material, 0, "offset", [1, 1])).toBe(false);
  });
});

/** A start that enters from `enter`; without it, from the value shown. */
const startOf = (
  from: number[] | undefined,
  restart: boolean,
  enter: number[] = [],
  entering = false,
  hidden = false,
): BatchTransitionStart => ({ from, restart, enter, entering, hidden });

describe("setBatchTextureBytesListener", () => {
  // width 2, one RGBA float texel per batch and attribute row
  const rowBytes = 2 * 4 * 4;

  test("tells the bytes of the CPU buffer and the texture as rows are added, then 0", () => {
    const { material } = setupBatchMaterial(2, ["height"], ["color"]);
    const listener = vi.fn();
    setBatchTextureBytesListener(material, listener);
    expect(listener).not.toHaveBeenCalled();

    updateBatchAttribute(material, 0, "color", [1, 0, 0]);
    expect(listener).toHaveBeenLastCalledWith(rowBytes * 2);
    // height takes the free fourth component of the color row.
    updateBatchAttribute(material, 0, "height", 5);
    expect(listener).toHaveBeenCalledTimes(1);
    updateBatchAttribute(material, 0, "show", true);
    expect(listener).toHaveBeenLastCalledWith(rowBytes * 2 * 2);

    material.dispose();
    expect(listener).toHaveBeenLastCalledWith(0);
  });

  test("tells the bytes at once when the texture exists", () => {
    const { material } = setupBatchMaterial(2, ["height"], ["color"]);
    updateBatchAttribute(material, 0, "color", [1, 0, 0]);
    const listener = vi.fn();

    setBatchTextureBytesListener(material, listener);

    expect(listener).toHaveBeenCalledWith(rowBytes * 2);
  });
});

describe("transitions", () => {
  const setupTransitions = (batchLength: number, transitions = true) =>
    setupBatchMaterial(
      batchLength,
      ["height", "extrudedHeight", "lineWidth"],
      ["color"],
      transitions,
    );
  const timing = (start: number, duration: number) =>
    ({ start, duration, easing: "linear" }) as const;
  /** Components 0-2 of a vec3 row, or one scalar slot, of batch `id`. */
  const read = (
    material: Parameters<typeof getBatchDataTexture>[0],
    id: number,
    key: string,
  ) => {
    const texture = getBatchDataTexture(material);
    const layout = getBatchTextureLayout(material);
    invariant(texture && layout);
    const data = texture.image.data as Float32Array;
    const width = texture.image.width;
    const groups = 1;
    const row = layout.getVec3Row(key as never);
    if (row != null) {
      const base = batchBaseIndex(width, groups, id, row);
      return [...data.subarray(base, base + 3)];
    }
    const slot = layout.getScalarSlot(key as never);
    invariant(slot);
    return [data[batchBaseIndex(width, groups, id, slot.row) + slot.comp]];
  };

  test("tells which features have an emissive of their own", () => {
    const { material } = setupBatchMaterial(3, [], ["color", "emissive"]);
    expect(hasOwnBatchEmissive(material, 0)).toBe(false);

    evaluated(material, 0, "emissive", [1, 0, 0]);
    evaluated(material, 1, "emissiveIntensity", 0);

    expect(hasOwnBatchEmissive(material, 0)).toBe(true);
    expect(read(material, 0, "emissiveIntensity")).toEqual([1]);
    expect(hasOwnBatchEmissive(material, 1)).toBe(true);
    expect(hasOwnBatchEmissive(material, 2)).toBe(false);
  });

  test("keeps a negative emissive intensity from reading as none of its own", () => {
    const { material } = setupBatchMaterial(1, [], ["color", "emissive"]);

    evaluated(material, 0, "emissiveIntensity", -0.5);

    expect(hasOwnBatchEmissive(material, 0)).toBe(true);
    expect(read(material, 0, "emissiveIntensity")).toEqual([0]);
  });

  test("starts from the value written before and stores the timing from the epoch", () => {
    const { material } = setupTransitions(2);
    updateBatchAttribute(material, 0, "extrudedHeight", 2);

    expect(
      updateBatchTransition(
        material,
        0,
        "extrudedHeight",
        [10],
        startOf(undefined, false),
        { start: 150, duration: 1000, easing: "quad-out" },
        100,
      ),
    ).toBe(true);

    expect(readBatchScalar(material, 0, "extrudedHeight")).toBe(10);
    expect(read(material, 0, "extrudedHeightFrom")).toEqual([2]);
    // The first transition of a texture starts its epoch at `now`.
    expect(read(material, 0, "extrudedHeightTiming")).toEqual([50, 1000, 2]);
    expect(getBatchTransitionTimeUniform(material)?.value).toBe(0);
    expect(material.userData.defines.USE_BATCH_TRANSITION_EXTRUDED_HEIGHT).toBe(
      true,
    );
  });

  test("enters a feature's first value from `enter`", () => {
    const { material } = setupTransitions(2);
    const start = (to: number, now: number) =>
      updateBatchTransition(
        material,
        0,
        "height",
        [to],
        startOf(undefined, false, [3]),
        timing(now, 1000),
        now,
      );

    let started = false;
    writeEvaluatedBatchValues(() => (started = start(10, 0)));
    expect(started).toBe(true);
    expect(read(material, 0, "heightFrom")).toEqual([3]);
    expect(read(material, 0, "heightTiming")[1]).toBe(1000);

    // The next value starts from the value shown.
    expect(start(20, 1000)).toBe(true);
    expect(read(material, 0, "heightFrom")).toEqual([10]);
  });

  test("a feature given a value of another attribute does not enter", () => {
    const { material } = setupTransitions(1);
    evaluated(material, 0, "show", true);

    expect(
      updateBatchTransition(
        material,
        0,
        "height",
        [5],
        startOf(undefined, false, [3]),
        timing(0, 1000),
        0,
      ),
    ).toBe(true);
    expect(read(material, 0, "heightFrom")).toEqual([0]);
  });

  test("a write alone leaves the feature entering", () => {
    const { material } = setupTransitions(1);
    // A mesh writing its material's value through to every feature.
    updateBatchAttribute(material, 0, "height", 2);

    updateBatchTransition(
      material,
      0,
      "height",
      [5],
      startOf(undefined, false, [3]),
      timing(0, 1000),
      0,
    );

    expect(read(material, 0, "heightFrom")).toEqual([3]);
  });

  test("a feature no evaluation has given a value enters, whatever other features received", () => {
    const { material } = setupTransitions(2);
    evaluated(material, 0, "height", 5);
    const start = (batchId: number) =>
      updateBatchTransition(
        material,
        batchId,
        "height",
        [5],
        startOf(undefined, false, [3]),
        timing(0, 1000),
        0,
      );

    expect(start(0)).toBe(false);
    expect(start(1)).toBe(true);
    expect(read(material, 1, "heightFrom")).toEqual([3]);
  });

  test("applies a value at once when it enters from the same value", () => {
    const { material } = setupTransitions(1);

    updateBatchTransition(
      material,
      0,
      "height",
      [10],
      startOf(undefined, false, [10]),
      timing(0, 1000),
      0,
    );

    expect(readBatchScalar(material, 0, "height")).toBe(10);
    expect(read(material, 0, "heightTiming")[1]).toBe(0);
  });

  test("an entering feature starts from `enter` even towards its target", () => {
    const { material } = setupTransitions(1);
    evaluated(material, 0, "height", 10);
    const start = (entering: boolean) =>
      updateBatchTransition(
        material,
        0,
        "height",
        [10],
        startOf(undefined, false, [0], entering),
        timing(0, 1000),
        0,
      );

    expect(start(false)).toBe(false);
    expect(start(true)).toBe(true);
    expect(read(material, 0, "heightFrom")).toEqual([0]);
  });

  test("`from` takes precedence over `enter`", () => {
    const { material } = setupTransitions(1);

    updateBatchTransition(
      material,
      0,
      "height",
      [10],
      startOf([5], true, [0], true),
      timing(0, 1000),
      0,
    );

    expect(read(material, 0, "heightFrom")).toEqual([5]);
  });

  test("a feature entering hidden takes its visibility at once", () => {
    const { material } = setupTransitions(1);

    updateBatchTransition(
      material,
      0,
      "show",
      [0],
      startOf(undefined, false, [1]),
      timing(0, 1000),
      0,
    );

    expect(readBatchShowOpacity(material, 0)?.show).toBe(0);
    expect(read(material, 0, "showTiming")[1]).toBe(0);
  });

  test("starts nothing towards the value it already moves to, unless restarted", () => {
    const { material } = setupTransitions(1);
    evaluated(material, 0, "height", 0);
    const start = (from: number[] | undefined) =>
      updateBatchTransition(
        material,
        0,
        "height",
        [0.1],
        startOf(from, from !== undefined),
        timing(0, 1000),
        0,
      );
    expect(start(undefined)).toBe(true);
    expect(start(undefined)).toBe(false);
    expect(start([5])).toBe(true);
    expect(read(material, 0, "heightFrom")).toEqual([5]);
  });

  test("an interrupted transition starts from the value shown", () => {
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [10],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );

    updateBatchTransition(
      material,
      0,
      "height",
      [20],
      startOf(undefined, false),
      timing(500, 1000),
      500,
    );

    expect(read(material, 0, "heightFrom")).toEqual([5]);
    expect(read(material, 0, "heightTiming")).toEqual([500, 1000, 0]);
  });

  test("a value written without a transition ends the running one", () => {
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "color", [0, 0, 0]);
    updateBatchTransition(
      material,
      0,
      "color",
      [1, 0, 0],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );

    updateBatchAttribute(material, 0, "color", [0, 1, 0]);

    const [start, duration] = read(material, 0, "colorTiming");
    expect(start).toBeLessThan(-1e38);
    expect(duration).toBe(0);
  });

  test("shows a feature for the whole blend between shown and hidden", () => {
    const { material } = setupTransitions(1);
    evaluated(material, 0, "show", true);
    // Fading out: shown with a falling opacity until the end.
    const fade = (show: number, opacity: number, now: number) => {
      for (const [key, to] of [
        ["show", show],
        ["opacity", opacity],
      ] as const) {
        updateBatchTransition(
          material,
          0,
          key,
          [to],
          startOf(undefined, false),
          timing(now, 1000),
          now,
        );
      }
    };
    fade(0, 0, 0);

    fade(1, 1, 250);

    expect(read(material, 0, "showFrom")).toEqual([1]);
    expect(read(material, 0, "opacityFrom")[0]).toBeCloseTo(0.75, 6);
  });

  test("show and opacity keep each other's target and timing", () => {
    const { material } = setupTransitions(1);
    evaluated(material, 0, "opacity", 0.5);
    updateBatchTransition(
      material,
      0,
      "opacity",
      [1],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );

    updateBatchTransition(
      material,
      0,
      "show",
      [0],
      startOf(undefined, false),
      timing(100, 200),
      100,
    );

    expect(readBatchShowOpacity(material, 0)).toEqual({ show: 0, opacity: 1 });
    expect(read(material, 0, "opacityTiming").slice(0, 2)).toEqual([0, 1000]);
    expect(read(material, 0, "showTiming").slice(0, 2)).toEqual([100, 200]);
    expect(read(material, 0, "opacityFrom")).toEqual([0.5]);
  });

  test("a value without a timing ends only its own key's transition", () => {
    const { material } = setupTransitions(1);
    evaluated(material, 0, "show", true);
    for (const key of ["show", "opacity"] as const) {
      updateBatchTransition(
        material,
        0,
        key,
        [0],
        startOf(undefined, false),
        timing(0, 1000),
        0,
      );
    }

    updateBatchAttribute(material, 0, "opacity", 0.25);

    expect(read(material, 0, "opacityTiming")[0]).toBeLessThan(-1e38);
    expect(read(material, 0, "showTiming").slice(0, 2)).toEqual([0, 1000]);
  });

  test("a width standing for the material's switches when the blend starts", () => {
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "lineWidth", 2);
    updateBatchTransition(
      material,
      0,
      "lineWidth",
      [-1],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );

    updateBatchTransition(
      material,
      0,
      "lineWidth",
      [4],
      startOf(undefined, false),
      timing(1, 1000),
      1,
    );

    expect(read(material, 0, "lineWidthFrom")).toEqual([-1]);
  });

  test("keeps the target of a component left undefined", () => {
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "color", [1, 0, 0]);

    updateBatchTransition(
      material,
      0,
      "color",
      [undefined, 1, undefined],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );

    expect(read(material, 0, "color")).toEqual([1, 1, 0]);
  });

  test("a listed key whose attribute the mesh type does not receive is not blended", () => {
    const material = new MeshBasicMaterial();
    initBatchedMaterial(material, {
      scalars: ["height"],
      vec3s: ["color"],
      transitions: ["emissive", "lineWidth", "height"],
      batchLength: 1,
    });

    for (const key of ["emissive", "lineWidth"] as const) {
      expect(
        updateBatchTransition(
          material,
          0,
          key,
          key === "emissive" ? [1, 0, 0] : [3],
          startOf(undefined, false),
          timing(0, 1000),
          0,
        ),
      ).toBe(false);
    }
    expect(material.userData.defines?.USE_BATCH_EMISSIVE).toBeUndefined();
    expect(material.userData.defines?.USE_BATCH_LINE_WIDTH).toBeUndefined();
    expect(
      updateBatchTransition(
        material,
        0,
        "height",
        [1],
        startOf(undefined, false),
        timing(0, 1000),
        0,
      ),
    ).toBe(true);
  });

  test("a mesh type that cannot blend writes nothing", () => {
    const { material } = setupTransitions(1, false);
    updateBatchAttribute(material, 0, "height", 0);

    expect(
      updateBatchTransition(
        material,
        0,
        "height",
        [1],
        startOf(undefined, false),
        timing(0, 1000),
        0,
      ),
    ).toBe(false);
    expect(material.userData.defines.USE_BATCH_TRANSITION_HEIGHT).toBe(
      undefined,
    );
  });

  test("moves the epoch an hour on, shifting the running transitions along", () => {
    const { material } = setupTransitions(2);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchAttribute(material, 1, "height", 0);
    const hour = 60 * 60 * 1000;
    const start = (id: number, now: number, duration: number) =>
      updateBatchTransition(
        material,
        id,
        "height",
        [now],
        startOf(undefined, false),
        timing(now, duration),
        now,
      );
    start(1, 1000, 2 * hour);

    // Within the hour: the epoch stays.
    start(0, 1500, 1000);
    expect(read(material, 0, "heightTiming")[0]).toBe(500);

    start(0, 1000 + hour + 1, 1000);
    expect(read(material, 0, "heightTiming")[0]).toBe(0);
    expect(read(material, 1, "heightTiming")[0]).toBe(-hour - 1);
    expect(getBatchTransitionTimeUniform(material)?.value).toBe(0);
  });

  test("a start value or timing that is not finite falls back", () => {
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "color", [0, 0, 0]);

    updateBatchTransition(
      material,
      0,
      "color",
      [1, 1, 1],
      startOf([Number.NaN, 0.5, Number.POSITIVE_INFINITY], true),
      {
        start: Number.NaN,
        duration: Number.POSITIVE_INFINITY,
        easing: "linear",
      },
      100,
    );

    expect(read(material, 0, "colorFrom")).toEqual([0, 0.5, 0]);
    const [start, duration] = read(material, 0, "colorTiming");
    expect(start).toBe(0);
    expect(duration).toBe(0);
  });

  test("ends a texture's run when a write ends its last transition early", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(0, 60 * 60 * 1000),
      0,
    );
    expect(tickBatchTransitions(renderer, 100)).toBe(true);

    updateBatchAttribute(material, 0, "height", 0.5);

    expect(tickBatchTransitions(renderer, 200)).toBe(true);
    expect(listener.end).toHaveBeenCalledOnce();
    expect(tickBatchTransitions(renderer, 300)).toBe(false);
  });

  test("ticks only the textures of the renderer's view", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    setBatchTextureRenderer(material, renderer);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );

    expect(tickBatchTransitions(mockRenderer(), 2000)).toBe(false);
    expect(tickBatchTransitions(renderer, 2000)).toBe(true);
  });

  test("applies values at once when transitions could outgrow the device's texture size", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { material } = setupTransitions(4 * MAX_BATCH_TEXTURE_WIDTH);
    const renderer = {
      ...mockRenderer(),
      capabilities: { maxTextureSize: 8 },
    } as unknown as WebGLRenderer;
    setBatchTextureRenderer(material, renderer);
    updateBatchAttribute(material, 0, "height", 0);

    expect(
      updateBatchTransition(
        material,
        0,
        "height",
        [1],
        startOf(undefined, false),
        timing(0, 1000),
        0,
      ),
    ).toBe(true);
    expect(read(material, 0, "height")).toEqual([1]);
    expect(
      getBatchTextureLayout(material)?.getVec3Row("heightTiming"),
    ).toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  test("ticks the clock of a running texture until its last transition ends", () => {
    // Earlier tests leave textures running.
    tickBatchTransitions(mockRenderer(), Infinity);
    const { material } = setupTransitions(1);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(100, 1000),
      100,
    );

    expect(tickBatchTransitions(mockRenderer(), 600)).toBe(true);
    expect(getBatchTransitionTimeUniform(material)?.value).toBe(500);
    expect(tickBatchTransitions(mockRenderer(), 1100)).toBe(true);
    expect(tickBatchTransitions(mockRenderer(), 1200)).toBe(false);
    expect(listener.start).toHaveBeenCalledOnce();
    expect(listener.frame).toHaveBeenCalledTimes(2);
    expect(listener.end).toHaveBeenCalledOnce();
    expect(listener.end.mock.invocationCallOrder[0]).toBeGreaterThan(
      listener.frame.mock.invocationCallOrder[1],
    );
  });

  test("a transition replaced by a shorter one ends with it", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "height", 0);
    const rise = (to: number, duration: number) =>
      updateBatchTransition(
        material,
        0,
        "height",
        [to],
        startOf(undefined, false),
        timing(0, duration),
        0,
      );
    rise(1, 10_000);
    expect(tickBatchTransitions(renderer, 100)).toBe(true);

    rise(2, 200);

    expect(tickBatchTransitions(renderer, 200)).toBe(true);
    expect(tickBatchTransitions(renderer, 300)).toBe(false);
  });

  test("the clock does not run back to a frame time before a transition's start", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(100, 0),
      100,
    );

    expect(tickBatchTransitions(renderer, 90)).toBe(true);
    expect(getBatchTransitionTimeUniform(material)?.value).toBe(0);
    expect(tickBatchTransitions(renderer, 110)).toBe(false);
  });

  test("a transition waiting for its delay does not run", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(1000, 500),
      0,
    );

    expect(tickBatchTransitions(renderer, 999)).toBe(false);
    expect(listener.start).not.toHaveBeenCalled();
    expect(getBatchTransitionTimeUniform(material)?.value).toBe(0);
    expect(tickBatchTransitions(renderer, 1000)).toBe(true);
    expect(listener.start).toHaveBeenCalledOnce();
    expect(tickBatchTransitions(renderer, 1500)).toBe(true);
    expect(listener.end).toHaveBeenCalledOnce();
  });

  test("a waiting transition ended by a write stops its texture", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(1000, 500),
      0,
    );

    updateBatchAttribute(material, 0, "height", 2);

    tickBatchTransitions(renderer, 100);
    expect(tickBatchTransitions(renderer, 1200)).toBe(false);
    expect(listener.start).not.toHaveBeenCalled();
    expect(listener.end).not.toHaveBeenCalled();
  });

  test("a waiting transition replaced by a later one waits for it", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "height", 0);
    const rise = (start: number) =>
      updateBatchTransition(
        material,
        0,
        "height",
        [start],
        startOf(undefined, false),
        timing(start, 500),
        0,
      );
    rise(1000);

    rise(2000);

    expect(tickBatchTransitions(renderer, 1500)).toBe(false);
    expect(tickBatchTransitions(renderer, 2000)).toBe(true);
  });

  test("a transition that has ended does not start the next run early", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(2);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchAttribute(material, 1, "height", 0);
    const rise = (batchId: number, start: number, now: number) =>
      updateBatchTransition(
        material,
        batchId,
        "height",
        [start + 1],
        startOf(undefined, false),
        timing(start, 500),
        now,
      );
    rise(0, 0, 0);
    tickBatchTransitions(renderer, 500);
    expect(listener.end).toHaveBeenCalledOnce();

    rise(1, 1000, 600);
    rise(1, 2000, 700);

    expect(tickBatchTransitions(renderer, 800)).toBe(false);
    expect(listener.start).toHaveBeenCalledOnce();
    expect(tickBatchTransitions(renderer, 2000)).toBe(true);
    expect(listener.start).toHaveBeenCalledTimes(2);
  });

  test("a run whose last transitions end in one frame, by a write and by themselves, shows their end", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(2);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchAttribute(material, 1, "height", 0);
    const rise = (batchId: number, duration: number) =>
      updateBatchTransition(
        material,
        batchId,
        "height",
        [1],
        startOf(undefined, false),
        timing(0, duration),
        0,
      );
    rise(0, 100);
    rise(1, 10_000);
    tickBatchTransitions(renderer, 50);

    updateBatchAttribute(material, 1, "height", 2);

    expect(tickBatchTransitions(renderer, 150)).toBe(true);
    expect(getBatchTransitionTimeUniform(material)?.value).toBe(150);
    expect(listener.frame).toHaveBeenCalledTimes(2);
    expect(listener.end).toHaveBeenCalledOnce();
    expect(tickBatchTransitions(renderer, 200)).toBe(false);
  });

  test("a zero-length transition after a delay moves the clock to its start", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(1000, 0),
      0,
    );

    expect(tickBatchTransitions(renderer, 500)).toBe(false);
    expect(tickBatchTransitions(renderer, 1016)).toBe(true);
    expect(getBatchTransitionTimeUniform(material)?.value).toBe(1016);
    expect(tickBatchTransitions(renderer, 1032)).toBe(false);
  });

  test("a disposed view's running transitions are released", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    setBatchTextureRenderer(material, renderer);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );

    releaseBatchTransitions(renderer);

    expect(tickBatchTransitions(renderer, 100)).toBe(false);
    expect(listener.start).not.toHaveBeenCalled();
    expect(listener.end).not.toHaveBeenCalled();
  });

  test("releasing a disposed view ends the transitions that ran", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const { material } = setupTransitions(1);
    setBatchTextureRenderer(material, renderer);
    const listener = { start: vi.fn(), frame: vi.fn(), end: vi.fn() };
    setBatchTransitionListener(material, listener);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );
    tickBatchTransitions(renderer, 100);
    expect(listener.start).toHaveBeenCalledTimes(1);

    releaseBatchTransitions(renderer);

    expect(listener.end).toHaveBeenCalledTimes(1);
    expect(tickBatchTransitions(renderer, 200)).toBe(false);
  });

  test("a listener that throws while a disposed view is released does not keep the others running", () => {
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, Infinity);
    const run = (end: () => void) => {
      const { material } = setupTransitions(1);
      setBatchTextureRenderer(material, renderer);
      setBatchTransitionListener(material, {
        start: vi.fn(),
        frame: vi.fn(),
        end,
      });
      updateBatchAttribute(material, 0, "height", 0);
      updateBatchTransition(
        material,
        0,
        "height",
        [1],
        startOf(undefined, false),
        timing(0, 1000),
        0,
      );
    };
    const end = vi.fn();
    run(() => {
      throw new Error("handler");
    });
    run(end);
    tickBatchTransitions(renderer, 100);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() => releaseBatchTransitions(renderer)).not.toThrow();

    expect(end).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(tickBatchTransitions(renderer, 200)).toBe(false);
    error.mockRestore();
  });

  test("a feature entering hidden takes every value at once", () => {
    const { material } = setupTransitions(1);

    updateBatchTransition(
      material,
      0,
      "height",
      [10],
      startOf(undefined, false, [0], true, true),
      timing(0, 1000),
      0,
    );

    expect(read(material, 0, "height")).toEqual([10]);
    expect(read(material, 0, "heightTiming")[0]).toBe(Math.fround(-3e38));
  });

  test("a write leaves a timing that has ended as it is", () => {
    const { material } = setupTransitions(1);
    updateBatchAttribute(material, 0, "height", 0);
    updateBatchTransition(
      material,
      0,
      "height",
      [1],
      startOf(undefined, false),
      timing(0, 1000),
      0,
    );
    updateBatchAttribute(material, 0, "height", 2);
    flushBatchTextureUpdates(mockRenderer());
    const texture = getBatchTextureUniform(material)?.value;
    invariant(texture);
    const flushed = vi.spyOn(texture, "addUpdateRange");

    updateBatchAttribute(material, 0, "height", 3);
    flushBatchTextureUpdates(mockRenderer());

    // Only the target's texel.
    expect(flushed).toHaveBeenCalledOnce();
  });
});

describe("isBatchShown", () => {
  test("shows every batch of a material without per-feature visibility", () => {
    const { material } = setupBatchMaterial(1, [], ["color"], true);
    expect(isBatchShown(material, 0, 0)).toBe(true);
  });

  test("keeps a fading feature shown until its transition ends", () => {
    const { material } = setupBatchMaterial(1, [], ["color"], true);
    evaluated(material, 0, "show", true);
    updateBatchTransition(
      material,
      0,
      "show",
      [0],
      startOf(undefined, false),
      { start: 0, duration: 1000, easing: "linear" },
      0,
    );

    expect(isBatchShown(material, 0, 999)).toBe(true);
    expect(isBatchShown(material, 0, 1000)).toBe(false);
  });

  test("shows a feature from the start of a blend that shows it", () => {
    const { material } = setupBatchMaterial(1, [], ["color"], true);
    updateBatchAttribute(material, 0, "show", false);
    updateBatchTransition(
      material,
      0,
      "show",
      [1],
      startOf(undefined, false),
      { start: 500, duration: 1000, easing: "linear" },
      0,
    );

    expect(isBatchShown(material, 0, 499)).toBe(false);
    expect(isBatchShown(material, 0, 500)).toBe(true);
  });
});

describe("ease", () => {
  test("every curve runs from 0 to 1 and clamps its progress", () => {
    for (const easing of EASINGS) {
      expect(ease(easing, 0)).toBe(0);
      expect(ease(easing, 1)).toBe(1);
      expect(ease(easing, -1)).toBe(0);
      expect(ease(easing, 2)).toBe(1);
    }
  });

  test("cubic-in-out is 4t³ up to the middle and 1 - 4(1 - t)³ after it", () => {
    // ref: https://github.com/maplibre/maplibre-gl-js/blob/main/src/util/util.ts (easeCubicInOut)
    const easeCubicInOut = (t: number) => {
      const t2 = t * t;
      const t3 = t2 * t;
      return 4 * (t < 0.5 ? t3 : 3 * (t - t2) + t3 - 0.75);
    };
    for (const t of [0.1, 0.25, 0.5, 0.75, 0.9]) {
      expect(ease("cubic-in-out", t)).toBeCloseTo(easeCubicInOut(t), 12);
    }
  });
});
