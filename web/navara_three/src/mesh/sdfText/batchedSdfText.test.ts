import type {
  TextMesh as NavaraTextMesh,
  TextMaterial as NavaraTextMaterial,
} from "@navaramap/engine";
import type { ShapeTextResult } from "@navaramap/font";
import {
  Color,
  PerspectiveCamera,
  type ShaderMaterial,
  type WebGLRenderer,
} from "three";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  batchBaseIndex,
  flushBatchTextureUpdates,
  getBatchDataTexture,
  getBatchTextureLayout,
  readBatchScalar,
  readBatchShowOpacity,
  readBatchVec3,
  tickBatchTransitions,
  unpackOrientation,
} from "../../batchTexture";
import { getBatchTextureState } from "../../batchTexture/material";
import { mockRenderer } from "../../batchTexture/test-utils";
import { Color as NavaraColor } from "../../Color";
import type { DeclutterCandidate } from "../../declutter/types";
import { FeatureEvaluator } from "../../evaluations";
import type { EvaluatedResult } from "../../evaluations/FeatureEvaluator";
import type { EventContext, FeatureHandler } from "../../event/context";
import type { Anchor, VariableAnchor } from "../../type";

import { BatchedSdfTextMesh } from "./batchedSdfText";
import { LabelRow, type LabelDataTexture } from "./labelData";

vi.mock("@navaramap/worker", () => ({}));

// `labelVisibility` derives its Earth radius band from the WASM ellipsoid
// getters, which only answer after `view.init()`. Keep the rest of the module
// real and stub just those two with the engine's f32 values, and the degree
// conversion the per-frame update reads.
vi.mock("@navaramap/three-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@navaramap/three-api")>()),
  getWGS84SemiMajorAxis: () => 6_378_137,
  getWGS84SemiMinorAxis: () => 6_356_752.5,
  // Read by the per-frame update `drawFrame` runs.
  degreeToRadian: (degree: number) => (degree * Math.PI) / 180,
}));

/** Drains chained `.then` callbacks of the async font-preparation path. */
const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** One square atlas glyph per character — enough for a non-empty layout. */
function shapeResult(text: string): ShapeTextResult {
  return {
    glyphs: [...text].map((_, i) => ({
      glyphId: i + 1,
      fontIndex: 0,
      compositeKey: BigInt(i + 1),
      xAdvance: 500,
      yAdvance: 0,
      xOffset: 0,
      yOffset: 0,
      charClass: 0,
    })),
    metrics: [...text].map((_, i) => ({
      glyphId: i + 1,
      fontIndex: 0,
      compositeKey: BigInt(i + 1),
      atlasX: i * 32,
      atlasY: 0,
      atlasW: 32,
      atlasH: 32,
      bearingX: 0,
      bearingY: 32,
      isColor: false,
    })),
    unitsPerEm: 1000,
    ascender: 800,
    descender: -200,
    lineGap: 0,
    allowsLetterSpacing: true,
  };
}

function makeFontManager() {
  return {
    onAtlasEvicted: vi.fn(() => () => {}),
    isTextPrepared: vi.fn((_font: string, _text: string) => true),
    prepareText: vi.fn(async (_font: string, _text: string) => {}),
    shapeText: vi.fn((_font: string, text: string) => shapeResult(text)),
    retainGlyphs: vi.fn(),
    releaseGlyphs: vi.fn(),
    getAtlasTexture: vi.fn(() => null),
    getColorAtlasTexture: vi.fn(() => null),
    isFamily: vi.fn(() => true),
    loadFont: vi.fn(async () => {}),
    unloadFont: vi.fn(async () => {}),
  };
}

/** A layer material with the fields this fix gates on spelled out. */
function material(over: Partial<NavaraTextMaterial> = {}): NavaraTextMaterial {
  return {
    size: 16,
    color: 0xffffff,
    opacity: 1,
    height: 0,
    show: true,
    ...over,
  } as unknown as NavaraTextMaterial;
}

/** A two-feature text mesh event, as the engine hands it over. */
function textMeshEvent(mat: NavaraTextMaterial): NavaraTextMesh {
  return {
    material: mat,
    transform: { tx: 0, ty: 0, tz: 0 },
    batch_length: 2,
    geometry: {
      batch_ids: { data: new Float32Array([0, 1]), size: 1 },
      position: { data: new Float32Array([0, 0, 0, 10, 0, 0]), size: 3 },
    },
  } as unknown as NavaraTextMesh;
}

/** viewContext mock: no real renderer, so the batch texture flushes freely. */
const viewContext = { getRenderer: () => undefined };
const uniforms = { horizonMinHeight: { value: 0 } };

function makeMesh(mat = material()) {
  const fontManager = makeFontManager();
  const ctx = {
    buf: { removeF32: (d: Float32Array) => d },
    fontManager,
    renderFlag: { forceUpdate: false },
    viewContext,
    uniforms,
  } as unknown as EventContext;
  const mesh = new BatchedSdfTextMesh(ctx, textMeshEvent(mat), "font", {
    layerId: "layer",
  });
  return { mesh, fontManager };
}

// Read back what the vertex shader would sample, rather than the private
// LabelRecord — these are the writes the fix is about. Style lives in the
// shared batch data texture (keyed by the label's feature index); show stays
// in the label data texture's STATE row.
const store = (mesh: BatchedSdfTextMesh) =>
  (mesh as unknown as { _labelData: LabelDataTexture })._labelData;
const batchMat = (mesh: BatchedSdfTextMesh) => mesh.material as ShaderMaterial;
/** Renders the mesh's material for one frame, as the view does. */
const drawFrame = (mesh: BatchedSdfTextMesh) =>
  batchMat(mesh).onBeforeRender(
    {
      getDrawingBufferSize: (out: { set(x: number, y: number): unknown }) =>
        out.set(800, 600),
      getPixelRatio: () => 1,
    } as unknown as WebGLRenderer,
    undefined as never,
    new PerspectiveCamera(),
    mesh.geometry,
    mesh,
    undefined as never,
  );
const batchIndexOf = (mesh: BatchedSdfTextMesh, slot: number) =>
  (mesh as unknown as { _labels: { batchIndex: number }[] })._labels[slot]
    .batchIndex;
const sizeOf = (mesh: BatchedSdfTextMesh, slot: number) =>
  readBatchScalar(batchMat(mesh), batchIndexOf(mesh, slot), "size");
const heightOf = (mesh: BatchedSdfTextMesh, slot: number) =>
  readBatchScalar(batchMat(mesh), batchIndexOf(mesh, slot), "height");
const opacityOf = (mesh: BatchedSdfTextMesh, slot: number) =>
  readBatchShowOpacity(batchMat(mesh), batchIndexOf(mesh, slot))?.opacity;
const _readColor = new Color();
const redOf = (mesh: BatchedSdfTextMesh, slot: number) =>
  readBatchVec3(batchMat(mesh), batchIndexOf(mesh, slot), "color", _readColor)
    ?.r;
const showOf = (mesh: BatchedSdfTextMesh, slot: number) =>
  store(mesh).getComponent(slot, LabelRow.STATE, 2);

// The engine re-sends the whole material on any change event — including ones
// that only moved geometry (terrain heights resolving) or flipped activation.
// Overwriting per-feature values from an unchanged material made every such
// event reset evaluator-set styling to the layer default for a few frames,
// pulsing label sizes until the app's evaluator ran again.
describe("BatchedSdfTextMesh material updates vs per-feature values", () => {
  it("leaves evaluator-set values alone when nothing in the material changed", async () => {
    const { mesh } = makeMesh();
    mesh.setFeatureSizeByBatchIndex(0, 32);
    mesh.setFeatureHeightByBatchIndex(0, 50);
    mesh.setFeatureOpacityByBatchIndex(0, 0.25);
    mesh.setFeatureColorByBatchIndex(0, new Color(0xff0000));

    // A fresh material object carrying identical values (a terrain-height event).
    await mesh._update(textMeshEvent(material()));

    expect(sizeOf(mesh, 0)).toBe(32);
    expect(heightOf(mesh, 0)).toBe(50);
    expect(opacityOf(mesh, 0)).toBe(0.25);
    expect(redOf(mesh, 0)).toBe(1);
  });

  it("keeps an evaluator-set show through an unchanged material", async () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    expect(showOf(mesh, 0)).toBe(1);
    mesh.setFeatureShowByBatchIndex(0, false);
    expect(showOf(mesh, 0)).toBe(0);

    await mesh._update(textMeshEvent(material()));

    expect(showOf(mesh, 0)).toBe(0);
  });

  it("still applies a genuinely changed material value to every label", async () => {
    const { mesh } = makeMesh();
    mesh.setFeatureSizeByBatchIndex(0, 32);
    mesh.setFeatureSizeByBatchIndex(1, 8);

    // A real `layer.update`: the new default overrides per-feature sizes.
    await mesh._update(textMeshEvent(material({ size: 24 })));

    expect(sizeOf(mesh, 0)).toBe(24);
    expect(sizeOf(mesh, 1)).toBe(24);
  });

  it("applies a changed material show to every label", async () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureShowByBatchIndex(0, false);

    await mesh._update(textMeshEvent(material({ show: false })));
    expect(showOf(mesh, 0)).toBe(0);

    await mesh._update(textMeshEvent(material({ show: true })));
    expect(showOf(mesh, 0)).toBe(1);
  });

  it("does not reset unrelated per-feature values when one field changes", async () => {
    const { mesh } = makeMesh();
    mesh.setFeatureSizeByBatchIndex(0, 32);
    mesh.setFeatureHeightByBatchIndex(0, 50);

    // Only the colour moved; size and height must survive it.
    await mesh._update(textMeshEvent(material({ color: 0x00ff00 })));

    expect(sizeOf(mesh, 0)).toBe(32);
    expect(heightOf(mesh, 0)).toBe(50);
    expect(redOf(mesh, 0)).toBe(0);
  });

  it("compares against the pre-update material on the async font path", async () => {
    const { mesh, fontManager } = makeMesh();
    mesh.setFeatureSizeByBatchIndex(0, 32);
    // Force the branch that defers _applyUpdate behind prepareText: the
    // comparison must use the material captured before `this._material` was
    // reassigned, or the size change is lost by the time the promise lands.
    fontManager.isTextPrepared.mockReturnValueOnce(false);

    await mesh._update(textMeshEvent(material({ text: "AB", size: 24 })));
    await flushMicrotasks();

    expect(fontManager.prepareText).toHaveBeenCalled();
    expect(sizeOf(mesh, 0)).toBe(24);
  });
});

describe("BatchedSdfTextMesh outline", () => {
  const outlineOf = (mesh: BatchedSdfTextMesh, batchIndex: number) => {
    const read = (key: "outlineOpacity" | "outlineWidth" | "outlineBlur") =>
      readBatchScalar(batchMat(mesh), batchIndex, key);
    return {
      red: readBatchVec3(batchMat(mesh), batchIndex, "outlineColor", _readColor)
        ?.r,
      opacity: read("outlineOpacity"),
      width: read("outlineWidth"),
      blur: read("outlineBlur"),
    };
  };

  it("allocates no outline slots while nothing is outlined", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    expect(outlineOf(mesh, 0).width).toBeUndefined();
  });

  it("writes the material's outline", () => {
    const { mesh } = makeMesh(
      material({
        outlineColor: 0xff0000,
        outlineOpacity: 0.5,
        outlineWidth: 7,
        outlineBlur: 3.5,
      }),
    );
    mesh.setTextByBatchIndex(0, "AB");

    const outline = outlineOf(mesh, 0);
    expect(outline.red).toBe(1);
    expect(outline.opacity).toBe(0.5);
    expect(outline.width).toBe(7);
    expect(outline.blur).toBe(3.5);
  });

  it("outlines one feature without touching the others", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setTextByBatchIndex(1, "CD");
    mesh.setFeatureOutlineByBatchIndex(1, { color: 0xff0000, width: 7 });

    expect(outlineOf(mesh, 1)).toMatchObject({ red: 1, opacity: 1, width: 7 });
    expect(outlineOf(mesh, 0)).toMatchObject({ red: 0, width: 0, blur: 0 });
  });

  it("skips the write when a feature's outline is unchanged", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureOutlineByBatchIndex(0, { color: 0xff0000, width: 7 });
    const writeOutline = vi.spyOn(
      mesh as unknown as { _writeOutline(record: unknown): void },
      "_writeOutline",
    );

    mesh.setFeatureOutlineByBatchIndex(0, { color: 0xff0000, width: 7 });
    expect(writeOutline).not.toHaveBeenCalled();

    mesh.setFeatureOutlineByBatchIndex(0, { width: 8 });
    expect(writeOutline).toHaveBeenCalledTimes(1);
  });

  it("overwrites only the outline fields a material change touches", async () => {
    const { mesh } = makeMesh();
    mesh.setFeatureOutlineByBatchIndex(0, { color: 0xff0000, width: 7 });

    await mesh._update(textMeshEvent(material({ outlineBlur: 3.5 })));

    const outline = outlineOf(mesh, 0);
    expect(outline.red).toBe(1);
    expect(outline.width).toBe(7);
    expect(outline.blur).toBe(3.5);
  });
});

// Letter spacing is baked into the glyph quads, so it shows up in the label's
// block width (500 font units per glyph at 1000 units/em: "AB" is 1 em wide).
describe("BatchedSdfTextMesh letter spacing", () => {
  const widthOf = (mesh: BatchedSdfTextMesh, slot: number) =>
    (mesh as unknown as { _labels: { widthEm: number }[] })._labels[slot]
      .widthEm;

  it("re-lays out a label when its per-feature spacing changes", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    expect(widthOf(mesh, 0)).toBeCloseTo(1);

    mesh.setFeatureLetterSpacingByBatchIndex(0, 0.25);
    expect(widthOf(mesh, 0)).toBeCloseTo(1.25);
  });

  it("uses spacing set before the text arrives", () => {
    const { mesh } = makeMesh();
    mesh.setFeatureLetterSpacingByBatchIndex(0, 0.25);
    mesh.setTextByBatchIndex(0, "AB");
    expect(widthOf(mesh, 0)).toBeCloseTo(1.25);
  });

  it("skips the re-layout when the value is unchanged", () => {
    const { mesh, fontManager } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureLetterSpacingByBatchIndex(0, 0.25);
    const shapes = fontManager.shapeText.mock.calls.length;

    // Zoom-dependent styles re-evaluate every label on each zoom step.
    mesh.setFeatureLetterSpacingByBatchIndex(0, 0.25);
    expect(fontManager.shapeText.mock.calls.length).toBe(shapes);
  });

  it("lays out once when spacing changes alongside unchanged text", () => {
    const { mesh, fontManager } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    const shapes = fontManager.shapeText.mock.calls.length;

    // The evaluator's order: spacing first, then the (same) text.
    mesh.setFeatureLetterSpacingByBatchIndex(0, 0.25);
    mesh.setTextByBatchIndex(0, "AB");
    expect(fontManager.shapeText.mock.calls.length).toBe(shapes + 1);
    expect(widthOf(mesh, 0)).toBeCloseTo(1.25);
  });

  it("starts labels at the material's spacing", () => {
    const { mesh } = makeMesh(material({ letterSpacing: 0.5 }));
    mesh.setTextByBatchIndex(0, "AB");
    expect(widthOf(mesh, 0)).toBeCloseTo(1.5);
  });

  it("keeps per-feature spacing through an unchanged material", async () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureLetterSpacingByBatchIndex(0, 0.25);

    await mesh._update(textMeshEvent(material()));
    expect(widthOf(mesh, 0)).toBeCloseTo(1.25);
  });

  it("applies a changed material spacing to every label", async () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setTextByBatchIndex(1, "AB");
    mesh.setFeatureLetterSpacingByBatchIndex(0, 0.25);

    await mesh._update(textMeshEvent(material({ letterSpacing: 1 })));
    expect(widthOf(mesh, 0)).toBeCloseTo(2);
    expect(widthOf(mesh, 1)).toBeCloseTo(2);
  });
});

// "AB" lays out 1 em wide in a font whose line box spans [-0.2, 0.8] em, so
// a centred label shifts by (-0.5, -0.3).
describe("BatchedSdfTextMesh anchor and offset", () => {
  const shiftOf = (mesh: BatchedSdfTextMesh, slot: number) => [
    store(mesh).getComponent(slot, LabelRow.POSITION_HIGH, 3),
    store(mesh).getComponent(slot, LabelRow.POSITION_LOW, 3),
  ];
  const labels = (mesh: BatchedSdfTextMesh) =>
    (mesh as unknown as { _labels: unknown[] })._labels;

  it("writes the centred block's shift to the position rows", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    const [x, y] = shiftOf(mesh, 0);
    expect(x).toBeCloseTo(-0.5);
    expect(y).toBeCloseTo(-0.3);
  });

  it("moves a feature's label by its own anchor and offset without re-shaping", () => {
    const { mesh, fontManager } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setTextByBatchIndex(1, "AB");
    const shapes = fontManager.shapeText.mock.calls.length;

    mesh.setFeatureAnchorByBatchIndex(0, "top-left");
    mesh.setFeatureOffsetByBatchIndex(0, 1, 2);
    const [x, y] = shiftOf(mesh, 0);
    expect(x).toBeCloseTo(1);
    expect(y).toBeCloseTo(-2.8);
    expect(fontManager.shapeText.mock.calls.length).toBe(shapes);
    // The other feature keeps the material's placement.
    expect(shiftOf(mesh, 1)[0]).toBeCloseTo(-0.5);
  });

  it("ignores a per-feature anchor that names no anchor", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureAnchorByBatchIndex(0, "middle" as Anchor);
    expect(shiftOf(mesh, 0)[0]).toBeCloseTo(-0.5);
  });

  it("lays out once when the anchor and text change in one evaluation", () => {
    const { mesh, fontManager } = makeMesh(material({ textAlign: "auto" }));
    mesh.setTextByBatchIndex(0, "AB");
    const shapes = fontManager.shapeText.mock.calls.length;
    mesh.deferLayout(() => {
      mesh.setFeatureAnchorByBatchIndex(0, "left");
      mesh.setTextByBatchIndex(0, "BA");
    });
    expect(fontManager.shapeText.mock.calls.length).toBe(shapes + 1);
    expect(shiftOf(mesh, 0)[0]).toBeCloseTo(0);
  });

  it("lays out a deferred anchor change once the evaluation ends", () => {
    const { mesh, fontManager } = makeMesh(material({ textAlign: "auto" }));
    mesh.setTextByBatchIndex(0, "AB");
    const shapes = fontManager.shapeText.mock.calls.length;
    mesh.deferLayout(() => {
      mesh.setFeatureAnchorByBatchIndex(0, "right");
      expect(fontManager.shapeText.mock.calls.length).toBe(shapes);
    });
    expect(fontManager.shapeText.mock.calls.length).toBe(shapes + 1);
    expect(shiftOf(mesh, 0)[0]).toBeCloseTo(-1);
  });

  it("keeps the shift when the anchor position is rewritten", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureAnchorByBatchIndex(0, "right");
    (mesh as unknown as { _writeAnchor(r: unknown): void })._writeAnchor(
      labels(mesh)[0],
    );
    expect(shiftOf(mesh, 0)[0]).toBeCloseTo(-1);
  });

  it("re-lays out on an anchor change only when the justification follows it", () => {
    const { mesh, fontManager } = makeMesh(material({ textAlign: "auto" }));
    mesh.setTextByBatchIndex(0, "AB");
    let shapes = fontManager.shapeText.mock.calls.length;
    mesh.setFeatureAnchorByBatchIndex(0, "left");
    expect(fontManager.shapeText.mock.calls.length).toBe(shapes + 1);

    mesh.setFeatureTextAlignByBatchIndex(0, "left");
    shapes = fontManager.shapeText.mock.calls.length;
    mesh.setFeatureAnchorByBatchIndex(0, "top-left");
    expect(fontManager.shapeText.mock.calls.length).toBe(shapes);
  });

  it("keeps per-feature placement through an unchanged material", async () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureAnchorByBatchIndex(0, "left");

    await mesh._update(textMeshEvent(material()));
    expect(shiftOf(mesh, 0)[0]).toBeCloseTo(0);
  });

  it("applies a changed material anchor and offset to every label", async () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setTextByBatchIndex(1, "AB");
    mesh.setFeatureAnchorByBatchIndex(0, "left");

    await mesh._update(
      textMeshEvent(
        material({
          anchor: "bottom",
          offset: { x: 0, y: -1 },
        } as unknown as Partial<NavaraTextMaterial>),
      ),
    );
    for (const slot of [0, 1]) {
      const [x, y] = shiftOf(mesh, slot);
      expect(x).toBeCloseTo(-0.5);
      expect(y).toBeCloseTo(0.2 + 1);
    }
  });
});

// Same font as above: "AB" is 1 em wide in a line box spanning [-0.2, 0.8]
// em, so a left anchor shifts it by (0, -0.3) and a right one by (-1, -0.3).
describe("BatchedSdfTextMesh variable anchors", () => {
  type Candidate = DeclutterCandidate & { variants: number; variant: number };
  const shiftOf = (mesh: BatchedSdfTextMesh) => [
    store(mesh).getComponent(0, LabelRow.POSITION_HIGH, 3),
    store(mesh).getComponent(0, LabelRow.POSITION_LOW, 3),
  ];
  const sides: VariableAnchor[] = [
    { anchor: "left" },
    { anchor: "right", offset: { x: 0, y: 1 } },
    { anchor: "center" },
  ];
  function labelWithSides(mat = material()) {
    const made = makeMesh(mat);
    made.mesh.setTextByBatchIndex(0, "AB");
    made.mesh.setFeatureVariableAnchorsByBatchIndex(0, sides);
    return made;
  }

  it("places a label by its first anchor until declutter picks another", () => {
    const { mesh } = labelWithSides();
    expect(shiftOf(mesh)[0]).toBeCloseTo(0);

    mesh.applyDeclutter(0, false, 1);
    const [x, y] = shiftOf(mesh);
    expect(x).toBeCloseTo(-1);
    expect(y).toBeCloseTo(-1.3);
  });

  it("keeps a hidden label at the anchor it had", () => {
    const { mesh } = labelWithSides();
    mesh.applyDeclutter(0, true, 1);
    expect(shiftOf(mesh)[0]).toBeCloseTo(0);
  });

  it("offers declutter one row per anchor, the one in use first", () => {
    const { mesh } = labelWithSides();
    mesh.applyDeclutter(0, false, 2);
    const out: DeclutterCandidate[] = [];
    mesh.collectDeclutterCandidates(out);

    const rows = out as Candidate[];
    expect(rows.map((c) => [c.variants, c.variant, c.isShown])).toEqual([
      [3, 2, true],
      [0, 0, false],
      [0, 1, false],
    ]);
    // Each row is the block moved by its own anchor, at 16 px.
    expect(rows.map((c) => c.minX)).toEqual([-8, 0, -16]);
    // The right anchor's offset is 1 em down.
    expect(rows[2].minY - rows[1].minY).toBeCloseTo(-16);
  });

  it("stays at the anchor in use when the list is evaluated again", () => {
    const { mesh } = labelWithSides();
    mesh.applyDeclutter(0, false, 1);
    mesh.setFeatureVariableAnchorsByBatchIndex(0, [
      { anchor: "right" },
      { anchor: "left" },
    ]);
    const [x, y] = shiftOf(mesh);
    expect(x).toBeCloseTo(-1);
    expect(y).toBeCloseTo(-0.3);
  });

  it("re-lays out a move only when the justification follows the anchor", () => {
    const auto = labelWithSides(material({ textAlign: "auto" }));
    let shapes = auto.fontManager.shapeText.mock.calls.length;
    auto.mesh.applyDeclutter(0, false, 1);
    expect(auto.fontManager.shapeText.mock.calls.length).toBe(shapes + 1);

    const centred = labelWithSides();
    shapes = centred.fontManager.shapeText.mock.calls.length;
    centred.mesh.applyDeclutter(0, false, 1);
    expect(centred.fontManager.shapeText.mock.calls.length).toBe(shapes);
  });

  it("drops per-feature entries that name no anchor", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureVariableAnchorsByBatchIndex(0, [
      { anchor: "Top" as Anchor },
      ...sides,
    ]);
    const out: DeclutterCandidate[] = [];
    mesh.collectDeclutterCandidates(out);
    expect(out).toHaveLength(3);
    expect(shiftOf(mesh)[0]).toBeCloseTo(0);
  });

  it("keeps a layer that may overlap freely in declutter for its anchors", () => {
    const { mesh } = makeMesh(
      material({
        overlap: "always",
        ignorePlacement: true,
        standalone: true,
      } as unknown as Partial<NavaraTextMaterial>),
    );
    mesh.setTextByBatchIndex(0, "AB");
    const out: DeclutterCandidate[] = [];
    mesh.collectDeclutterCandidates(out);
    expect(out).toHaveLength(0);

    mesh.setFeatureVariableAnchorsByBatchIndex(0, sides);
    mesh.collectDeclutterCandidates(out);
    expect(out).toHaveLength(3);
    // Shown before it joined, so the pass takes it as an incumbent.
    expect(out[0].isShown).toBe(true);
  });

  it("takes over the anchor a swapped-out tile showed its label at", () => {
    const { mesh } = labelWithSides();
    (mesh.ctx as { declutter?: unknown }).declutter = {
      markDirty: vi.fn(),
      recentlyShownVariant: vi.fn(() => 1),
    };
    mesh.setActive(true);
    expect(shiftOf(mesh)[0]).toBeCloseTo(-1);
  });
});

// The evaluator applies `show` before `text`. A show:false for a feature with
// no label yet must survive until the text setter creates the label — labels
// stay lazily allocated, so the intent is parked, not applied.
describe("BatchedSdfTextMesh show:false before the first text", () => {
  it("keeps the label hidden when show:false precedes the first text", () => {
    const { mesh } = makeMesh();
    mesh.setFeatureShowByBatchIndex(0, false);
    mesh.setTextByBatchIndex(0, "AB");
    expect(showOf(mesh, 0)).toBe(0);
  });

  it("keeps a parked show:false through an unchanged material", async () => {
    const { mesh } = makeMesh();
    mesh.setFeatureShowByBatchIndex(0, false);

    await mesh._update(textMeshEvent(material()));

    mesh.setTextByBatchIndex(0, "AB");
    expect(showOf(mesh, 0)).toBe(0);
  });

  it("lets a later show:true supersede the parked hide", () => {
    const { mesh } = makeMesh();
    mesh.setFeatureShowByBatchIndex(0, false);
    mesh.setFeatureShowByBatchIndex(0, true);
    mesh.setTextByBatchIndex(0, "AB");
    expect(showOf(mesh, 0)).toBe(1);
  });
});

// A feature owns several anchors for MultiPoint geometry and for labels
// derived from line/polygon vertices via `geometryTypes`. Per-feature setters
// address features (batch indices), so they must fan out to every anchor the
// feature owns via the geometry's per-anchor `batch_index` buffer.
describe("BatchedSdfTextMesh multi-instance fan-out", () => {
  /** Feature 0 owns anchors 0 and 1 (MultiPoint); feature 1 owns anchor 2. */
  function multiInstanceMeshEvent(mat: NavaraTextMaterial): NavaraTextMesh {
    return {
      material: mat,
      transform: { tx: 0, ty: 0, tz: 0 },
      batch_length: 2,
      geometry: {
        batch_ids: { data: new Float32Array([7, 8, 9]), size: 1 },
        batch_index: { data: new Uint32Array([0, 0, 1]), size: 1 },
        position: {
          data: new Float32Array([0, 0, 0, 10, 0, 0, 20, 0, 0]),
          size: 3,
        },
      },
    } as unknown as NavaraTextMesh;
  }

  function makeMultiInstanceMesh() {
    const fontManager = makeFontManager();
    const ctx = {
      buf: {
        removeF32: (d: Float32Array) => d,
        u32: (d: Uint32Array) => d,
      },
      fontManager,
      renderFlag: { forceUpdate: false },
      viewContext,
      uniforms,
    } as unknown as EventContext;
    const mesh = new BatchedSdfTextMesh(
      ctx,
      multiInstanceMeshEvent(material()),
      "font",
      { layerId: "layer" },
    );
    return { mesh, fontManager };
  }

  it("applies text and styles to every anchor the feature owns", () => {
    const { mesh } = makeMultiInstanceMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setFeatureSizeByBatchIndex(0, 32);

    // Feature 0's two anchors got labels (slots 0 and 1), both styled.
    expect(showOf(mesh, 0)).toBe(1);
    expect(showOf(mesh, 1)).toBe(1);
    expect(sizeOf(mesh, 0)).toBe(32);
    expect(sizeOf(mesh, 1)).toBe(32);
  });

  it("does not leak styling into other features' anchors", () => {
    const { mesh } = makeMultiInstanceMesh();
    mesh.setTextByBatchIndex(0, "AB");
    mesh.setTextByBatchIndex(1, "CD");
    mesh.setFeatureShowByBatchIndex(1, false);

    expect(showOf(mesh, 0)).toBe(1);
    expect(showOf(mesh, 1)).toBe(1);
    // Feature 1 = anchor 2 = the third label slot.
    expect(showOf(mesh, 2)).toBe(0);
  });
});

describe("BatchedSdfTextMesh per-feature spreadGlyphs", () => {
  /** How far a label's widest rigid piece reaches: its whole word, or one
   *  glyph once spread. */
  const reachOf = (mesh: BatchedSdfTextMesh, slot: number) =>
    (mesh as unknown as { _labels: { maxWordHalfEm: number }[] })._labels[slot]
      .maxWordHalfEm;
  const spreadOf = (mesh: BatchedSdfTextMesh, batchIndex: number) =>
    unpackOrientation(
      readBatchScalar(batchMat(mesh), batchIndex, "orientation") ?? NaN,
    ).spreadGlyphs;

  it("lays out only the overridden feature glyph by glyph", () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "ABCD");
    mesh.setTextByBatchIndex(1, "ABCD");
    const word = reachOf(mesh, 0);
    expect(reachOf(mesh, 1)).toBe(word);

    mesh.setFeatureSpreadGlyphsByBatchIndex(0, true);
    expect(reachOf(mesh, 0)).toBeLessThan(word);
    expect(reachOf(mesh, 1)).toBe(word);
  });

  it("lets a feature opt out of the material's spreadGlyphs", () => {
    const { mesh } = makeMesh(material({ spreadGlyphs: true }));
    mesh.setTextByBatchIndex(0, "ABCD");
    mesh.setTextByBatchIndex(1, "ABCD");
    const glyph = reachOf(mesh, 0);

    mesh.setFeatureSpreadGlyphsByBatchIndex(1, false);
    expect(reachOf(mesh, 1)).toBeGreaterThan(glyph);
    // Feature 0, never styled, keeps the material's value from the backfill.
    expect(reachOf(mesh, 0)).toBe(glyph);
  });

  it("keeps a feature's override through a material change to another field", async () => {
    const { mesh } = makeMesh(material({ spreadGlyphs: true }));
    mesh.setTextByBatchIndex(0, "ABCD");
    mesh.setTextByBatchIndex(1, "ABCD");
    mesh.setFeatureSpreadGlyphsByBatchIndex(1, false);
    const word = reachOf(mesh, 1);

    // Only the facing changed: the override must survive, and with it the
    // word-by-word layout the label was given.
    await mesh._update(
      textMeshEvent(material({ spreadGlyphs: true, textFacing: "flat" })),
    );
    expect(spreadOf(mesh, 1)).toBe(false);
    expect(reachOf(mesh, 1)).toBe(word);
  });

  it("writes a material change through to features with no label yet", async () => {
    const { mesh } = makeMesh();
    mesh.setTextByBatchIndex(0, "ABCD");
    const word = reachOf(mesh, 0);
    // Allocates the orientation slot, backfilling feature 1 with the
    // material's `spreadGlyphs: false`.
    mesh.setFeatureRotateWithCameraByBatchIndex(0, true);

    await mesh._update(textMeshEvent(material({ spreadGlyphs: true })));
    // Feature 1's label is created only now, and must be laid out spread.
    mesh.setTextByBatchIndex(1, "ABCD");
    expect(spreadOf(mesh, 1)).toBe(true);
    expect(reachOf(mesh, 1)).toBeLessThan(word);
  });
});

// Unprepared text costs a worker round-trip and font-face fetches, and a
// low-zoom tile spans far more world than the screen shows. With declutter on,
// `setTextByBatchIndex` therefore parks preparation until a placement pass
// confirms the anchor could actually appear on screen.
describe("BatchedSdfTextMesh deferred font preparation", () => {
  /** Camera framing the origin, so anchors near it count as in view. */
  function makeCamera(lookAtZ = 0): PerspectiveCamera {
    const cam = new PerspectiveCamera(60, 1, 1, 1e9);
    cam.position.set(0, 0, 100);
    cam.lookAt(0, 0, lookAtZ);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    return cam;
  }

  /**
   * Font manager whose `isTextPrepared` starts false and flips once
   * `prepareText` resolves, as the real one does — a fake that answers false
   * forever would make the re-prepare-on-show path loop.
   */
  function makeLazyFontManager() {
    const prepared = new Set<string>();
    const fontManager = {
      ...makeFontManager(),
      isTextPrepared: vi.fn((_font: string, text: string) =>
        prepared.has(text),
      ),
      prepareText: vi.fn(async (_font: string, text: string) => {
        prepared.add(text);
      }),
    };
    return { fontManager, prepared };
  }

  function makeCtx(fontManager: unknown, declutter?: unknown) {
    return {
      buf: { removeF32: (d: Float32Array) => d },
      fontManager,
      declutter,
      renderFlag: { forceUpdate: false },
      viewContext,
      uniforms,
    } as unknown as EventContext;
  }

  /** As `makeMesh`, but with a declutter manager present so parking engages. */
  function makeDeclutteredMesh() {
    const { fontManager, prepared } = makeLazyFontManager();
    const declutter = {
      register: vi.fn(),
      unregister: vi.fn(),
      markDirty: vi.fn(),
      recentlyShownVariant: vi.fn(() => undefined),
    };
    const mesh = new BatchedSdfTextMesh(
      makeCtx(fontManager, declutter),
      textMeshEvent(material()),
      "font",
      { layerId: "layer" },
    );
    return { mesh, fontManager, prepared };
  }

  const deferredCount = (mesh: BatchedSdfTextMesh) =>
    (mesh as unknown as { _deferredCount: number })._deferredCount;

  it("does not start preparation when declutter is enabled", async () => {
    const { mesh, fontManager } = makeDeclutteredMesh();

    mesh.setTextByBatchIndex(0, "Tokyo");
    await flushMicrotasks();

    expect(fontManager.prepareText).not.toHaveBeenCalled();
    expect(deferredCount(mesh)).toBe(1);
    // Nothing drawable yet, so the label stays hidden.
    expect(showOf(mesh, 0)).toBe(0);
  });

  it("prepares immediately when there is no declutter pass to park on", async () => {
    const { fontManager } = makeLazyFontManager();
    const mesh = new BatchedSdfTextMesh(
      makeCtx(fontManager),
      textMeshEvent(material()),
      "font",
      { layerId: "layer" },
    );

    mesh.setTextByBatchIndex(0, "Tokyo");
    await flushMicrotasks();

    expect(fontManager.prepareText).toHaveBeenCalledTimes(1);
  });

  it("promotes a parked label once its anchor is potentially visible", async () => {
    const { mesh, fontManager } = makeDeclutteredMesh();
    mesh.setActive(true);
    mesh.setTextByBatchIndex(0, "Tokyo");
    await flushMicrotasks();
    expect(fontManager.prepareText).not.toHaveBeenCalled();

    // Anchor 0 sits at the origin; this camera frames it.
    mesh.prepareDeferredLabels(makeCamera());
    await flushMicrotasks();

    expect(fontManager.prepareText).toHaveBeenCalledTimes(1);
    expect(deferredCount(mesh)).toBe(0);
    // The promoted text is applied, so the label becomes drawable.
    expect(showOf(mesh, 0)).toBe(1);
  });

  it("leaves a parked label alone while its anchor is out of view", async () => {
    const { mesh, fontManager } = makeDeclutteredMesh();
    mesh.setActive(true);
    mesh.setTextByBatchIndex(0, "Tokyo");
    await flushMicrotasks();

    // Looking away puts the anchor behind the camera.
    mesh.prepareDeferredLabels(makeCamera(500));
    await flushMicrotasks();

    expect(fontManager.prepareText).not.toHaveBeenCalled();
    // Still parked, so a later pass can promote it.
    expect(deferredCount(mesh)).toBe(1);
  });

  // Promotion requires `this.visible`, which the tile-LOD swap only sets after
  // the batch reports rendered — and that report waits on `whenLabelsSettled`.
  // Counting parked labels as "in flight" would therefore deadlock that cycle
  // until the timeout, stalling every text tile's swap. The gate deliberately
  // covers only started preparations; see whenLabelsSettled's docs.
  it("does not let parked labels hold the render-completion gate", async () => {
    const { mesh } = makeDeclutteredMesh();
    mesh.setTextByBatchIndex(0, "Tokyo");
    await flushMicrotasks();

    let settled = false;
    void mesh.whenLabelsSettled(2000).then(() => (settled = true));
    await flushMicrotasks();

    expect(settled).toBe(true);
  });

  it("holds the gate while a promoted preparation is in flight", async () => {
    const { mesh, fontManager } = makeDeclutteredMesh();
    let finishPrepare!: () => void;
    fontManager.prepareText = vi.fn(
      (_font: string, _text: string) =>
        new Promise<void>((r) => (finishPrepare = r)),
    );

    mesh.setActive(true);
    mesh.setTextByBatchIndex(0, "Tokyo");
    mesh.prepareDeferredLabels(makeCamera());
    await flushMicrotasks();

    let settled = false;
    void mesh.whenLabelsSettled(2000).then(() => (settled = true));
    await flushMicrotasks();
    expect(settled).toBe(false);

    finishPrepare();
    await flushMicrotasks();
    expect(settled).toBe(true);
  });
});

// `_applyUpdate` rebuilds the enhancer's props from scratch, and the state
// merge reads `props.x ?? currentState.x` — so a field left out of that object
// is not "unchanged", it is unreachable forever.
describe("BatchedSdfTextMesh style updates reach the enhancer", () => {
  const enhancerState = (mesh: BatchedSdfTextMesh) =>
    (
      mesh as unknown as {
        _enhancer: { states: () => { lineOffset: number } };
      }
    )._enhancer.states();

  it("applies a changed lineOffset", async () => {
    const { mesh } = makeMesh(material({ lineOffset: 0 } as never));
    expect(enhancerState(mesh).lineOffset).toBe(0);

    await mesh._update(textMeshEvent(material({ lineOffset: 12 } as never)));

    expect(enhancerState(mesh).lineOffset).toBe(12);
  });

  it("treats a dropped lineOffset as the default rather than keeping the old one", async () => {
    // Clearing the field in a style update must return the label to the line,
    // not strand it at whatever offset it last had.
    const { mesh } = makeMesh(material({ lineOffset: 12 } as never));
    expect(enhancerState(mesh).lineOffset).toBe(12);

    await mesh._update(textMeshEvent(material()));

    expect(enhancerState(mesh).lineOffset).toBe(0);
  });
});

// user: transition-blends-or-applies-at-once
describe("BatchedSdfTextMesh transitions", () => {
  const handler = {
    readAllBatchedProperties: vi.fn((_, callback) => {
      callback(0, 0, {});
      callback(1, 1, {});
    }),
  } as unknown as FeatureHandler;
  const red = new NavaraColor().setRGB(1, 0, 0);
  const white = new NavaraColor().setRGB(1, 1, 1);

  /** The vec3 row `key` of feature `id`. */
  const readRow = (mesh: BatchedSdfTextMesh, id: number, key: string) => {
    const texture = getBatchDataTexture(batchMat(mesh));
    const layout = getBatchTextureLayout(batchMat(mesh));
    if (!texture || !layout) throw new Error("no batch texture");
    const row = layout.getVec3Row(key as never);
    if (row === undefined) throw new Error(`no ${key} row`);
    const base = batchBaseIndex(2, 1, id, row);
    return [...(texture.image.data as Float32Array).subarray(base, base + 3)];
  };

  it("enters a label's color from the layer's color", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh(material({ color: 0x00ff00 }));
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);

    evaluator.evaluate(() => ({
      text: "AB",
      color: red,
      transition: { color: { duration: 300 } },
    }));

    expect(readRow(mesh, 0, "colorFrom")).toEqual([0, 1, 0]);
    expect(readRow(mesh, 0, "colorTiming")[1]).toBe(300);
    vi.restoreAllMocks();
  });

  it("enters emissive from the material's emissive color and intensity", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh(
      material({ emissiveColor: 0x0000ff, emissiveIntensity: 2 } as never),
    );
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);

    evaluator.evaluate(() => ({
      text: "AB",
      emissive: red,
      emissiveIntensity: 3,
      transition: {
        emissive: { duration: 300 },
        emissiveIntensity: { duration: 400 },
      },
    }));

    expect(readRow(mesh, 0, "emissiveFrom")).toEqual([0, 0, 1]);
    expect(readRow(mesh, 0, "emissiveTiming")[1]).toBe(300);
    expect(readRow(mesh, 0, "emissiveIntensityTiming")[1]).toBe(400);
    const slot = getBatchTextureLayout(batchMat(mesh))?.getScalarSlot(
      "emissiveIntensityFrom",
    );
    if (!slot) throw new Error("no emissiveIntensityFrom slot");
    const data = getBatchDataTexture(batchMat(mesh))?.image
      .data as Float32Array;
    expect(data[batchBaseIndex(2, 1, 0, slot.row) + slot.comp]).toBe(2);
    expect(batchMat(mesh).userData.defines.USE_BATCH_TRANSITION_EMISSIVE).toBe(
      true,
    );
    vi.restoreAllMocks();
  });

  it("starts the emissive of a drawn label without one from the material's", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh(
      material({ emissiveColor: 0x0000ff, emissiveIntensity: 2 } as never),
    );
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(({ batchId }) =>
      batchId === 1 ? { text: "AB", emissive: red } : { text: "AB" },
    );

    evaluator.evaluate(({ batchId }) =>
      batchId === 0
        ? { emissive: red, transition: { emissive: { duration: 300 } } }
        : {},
    );

    // The material's blue × 2, folded with the intensity of 1 the label now
    // has.
    expect(readRow(mesh, 0, "emissiveFrom")).toEqual([0, 0, 2]);
    expect(readRow(mesh, 0, "emissiveTiming")[1]).toBe(300);
    vi.restoreAllMocks();
  });

  it("keeps a color transition running when only the opacity is written", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({ text: "AB", color: white }));
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));

    evaluator.evaluate(() => ({ opacity: 0.5 }));

    expect(readRow(mesh, 0, "colorTiming").slice(0, 2)).toEqual([0, 300]);
    expect(redOf(mesh, 0)).toBe(1);
    vi.restoreAllMocks();
  });

  it("fades a label in from `enter` when it is shown again", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({ text: "AB", opacity: 1 }));
    evaluator.evaluate(() => ({ show: false }));

    evaluator.evaluate(() => ({
      show: true,
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));

    expect(readRow(mesh, 0, "opacityTiming")[1]).toBe(500);
    const slot = getBatchTextureLayout(batchMat(mesh))?.getScalarSlot(
      "opacityFrom",
    );
    if (!slot) throw new Error("no opacityFrom slot");
    const data = getBatchDataTexture(batchMat(mesh))?.image
      .data as Float32Array;
    expect(data[batchBaseIndex(2, 1, 0, slot.row) + slot.comp]).toBe(0);
    vi.restoreAllMocks();
  });

  it("applies at once the values of a label that stays hidden", () => {
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({ text: "AB", color: white }));
    evaluator.evaluate(() => ({ show: false }));

    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 500 } },
    }));

    expect(
      getBatchTextureLayout(batchMat(mesh))?.getVec3Row("colorTiming"),
    ).toBeUndefined();
    expect(redOf(mesh, 0)).toBe(1);
  });

  it("enters the labels of the material's text on their first evaluation", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh(material({ text: "Label" }));
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);

    evaluator.evaluate(() => ({
      opacity: 1,
      transition: { opacity: { duration: 400, enter: 0 } },
    }));

    expect(readRow(mesh, 0, "opacityTiming")[1]).toBe(400);
    vi.restoreAllMocks();
  });

  it("applies show at once, as declutter reads it", () => {
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({ text: "AB" }));

    evaluator.evaluate(() => ({
      show: false,
      transition: { show: { duration: 300 } },
    }));

    expect(showOf(mesh, 0)).toBe(0);
  });

  it("tells the layer when its transitions start and end", () => {
    vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    const onChange = vi.fn();
    evaluator._onTransitionChange(onChange);
    evaluator.evaluate(() => ({ text: "AB", color: white }));
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));
    const renderer = mockRenderer();
    tickBatchTransitions(renderer, 100);
    tickBatchTransitions(renderer, 300);

    expect(onChange.mock.calls).toEqual([[true], [false]]);
    vi.restoreAllMocks();
  });
});

// user: transition-blends-or-applies-at-once
describe("BatchedSdfTextMesh transitions wait for the label to draw", () => {
  const handler = {
    readAllBatchedProperties: vi.fn((_, callback) => {
      callback(0, 0, {});
      callback(1, 1, {});
    }),
  } as unknown as FeatureHandler;
  const red = new NavaraColor().setRGB(1, 0, 0);

  /** Timing row `key` of feature 0: start, duration, easing. */
  const timingOf = (mesh: BatchedSdfTextMesh, key: string) => {
    const texture = getBatchDataTexture(batchMat(mesh));
    const row = getBatchTextureLayout(batchMat(mesh))?.getVec3Row(key as never);
    if (!texture || row === undefined) throw new Error(`no ${key} row`);
    const base = batchBaseIndex(2, 1, 0, row);
    return [...(texture.image.data as Float32Array).subarray(base, base + 2)];
  };

  /** Makes text preparation wait until the returned function is called. */
  const holdFonts = (fontManager: ReturnType<typeof makeFontManager>) => {
    let prepared = false;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = () => {
        prepared = true;
        resolve();
      };
    });
    fontManager.isTextPrepared.mockImplementation(() => prepared);
    fontManager.prepareText.mockImplementation(() => ready);
    return async () => {
      release();
      await flushMicrotasks();
    };
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts a fade when the glyphs are first drawn", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));

    now.mockReturnValue(800);
    await glyphsLand();

    drawFrame(mesh);
    expect(timingOf(mesh, "opacityTiming")).toEqual([800, 500]);
  });

  it("plays what was asked of an empty label once it gets text", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "",
      color: red,
      transition: { color: { duration: 300 } },
    }));

    now.mockReturnValue(1000);
    evaluator.evaluate(() => ({ text: "AB" }));

    drawFrame(mesh);
    expect(timingOf(mesh, "colorTiming")).toEqual([1000, 300]);
  });

  it("plays each waiting transition as if asked at the first draw", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));
    now.mockReturnValue(100);
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300, delay: 50 } },
    }));

    now.mockReturnValue(400);
    await glyphsLand();

    drawFrame(mesh);
    expect(timingOf(mesh, "opacityTiming")).toEqual([400, 500]);
    expect(timingOf(mesh, "colorTiming")).toEqual([450, 300]);
  });

  it("tells the layer of a waiting fade only when it plays", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    const onChange = vi.fn();
    evaluator._onTransitionChange(onChange);
    const renderer = mockRenderer();
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));
    tickBatchTransitions(renderer, 100);
    tickBatchTransitions(renderer, 600);
    expect(onChange).not.toHaveBeenCalled();

    now.mockReturnValue(800);
    await glyphsLand();
    drawFrame(mesh);
    tickBatchTransitions(renderer, 900);
    tickBatchTransitions(renderer, 1300);

    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });

  it("tells the layer a delayed fade starts when it plays, not before", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    const onChange = vi.fn();
    evaluator._onTransitionChange(onChange);
    const renderer = mockRenderer();
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, delay: 300, enter: 0 } },
    }));
    now.mockReturnValue(100);
    await glyphsLand();
    drawFrame(mesh);

    tickBatchTransitions(renderer, 350);
    expect(onChange).not.toHaveBeenCalled();
    tickBatchTransitions(renderer, 450);
    expect(onChange.mock.calls).toEqual([[true]]);
  });

  it("leaves ended a held transition a plain write ended", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "AB",
      color: red,
      transition: { color: { duration: 300 } },
    }));
    evaluator.evaluate(() => ({ color: new NavaraColor().setRGB(0, 0, 1) }));

    now.mockReturnValue(10_000);
    await glyphsLand();
    drawFrame(mesh);

    // Ended transitions hold a large negative start.
    expect(timingOf(mesh, "colorTiming")[0]).toBeLessThan(-1e38);
  });

  it("plays from the draw a transition asked in the evaluation that shows the label", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));
    evaluator.evaluate(() => ({ show: false }));

    now.mockReturnValue(30_000);
    evaluator.evaluate(() => ({
      show: true,
      text: "AB",
      color: red,
      transition: { color: { duration: 300 } },
    }));

    drawFrame(mesh);
    expect(timingOf(mesh, "colorTiming")).toEqual([30_000, 300]);
  });

  it("leaves where it was a transition asked while the label drew", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({ text: "AB" }));
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300, delay: 5000 } },
    }));
    now.mockReturnValue(100);
    evaluator.evaluate(() => ({ text: "" }));
    now.mockReturnValue(200);
    evaluator.evaluate(() => ({
      opacity: 0.5,
      transition: { opacity: { duration: 300 } },
    }));

    now.mockReturnValue(1000);
    evaluator.evaluate(() => ({ text: "AB" }));

    drawFrame(mesh);
    expect(timingOf(mesh, "colorTiming")).toEqual([5000, 300]);
    expect(timingOf(mesh, "opacityTiming")).toEqual([1000, 300]);
  });

  it("keeps a fade waiting across a move of the clock's epoch", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));
    // Past the epoch span: this transition moves the epoch to now.
    const later = 2 * 60 * 60 * 1000;
    now.mockReturnValue(later);
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));

    await glyphsLand();

    drawFrame(mesh);
    expect(timingOf(mesh, "opacityTiming")).toEqual([0, 500]);
    expect(timingOf(mesh, "colorTiming")).toEqual([0, 300]);
  });

  it("starts the labels one frame first draws at the same time", async () => {
    let time = 0;
    // A clock that moves on every read, as it does while labels lay out.
    vi.spyOn(performance, "now").mockImplementation(() => time++);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));
    await glyphsLand();
    drawFrame(mesh);

    const row = getBatchTextureLayout(batchMat(mesh))?.getVec3Row(
      "opacityTiming",
    );
    if (row === undefined) throw new Error("no opacityTiming row");
    const data = getBatchDataTexture(batchMat(mesh))?.image
      .data as Float32Array;
    expect(data[batchBaseIndex(2, 1, 1, row)]).toBe(
      data[batchBaseIndex(2, 1, 0, row)],
    );
  });

  it("keeps waiting a label that stops drawing before its first frame", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    const glyphsLand = holdFonts(fontManager);
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }));
    now.mockReturnValue(1000);
    await glyphsLand();
    evaluator.evaluate(() => ({ text: "" }));
    drawFrame(mesh);

    now.mockReturnValue(2000);
    evaluator.evaluate(() => ({ text: "AB" }));
    drawFrame(mesh);

    expect(timingOf(mesh, "opacityTiming")).toEqual([2000, 500]);
  });

  it("plays what was asked of a whitespace label once it gets glyphs", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh, fontManager } = makeMesh();
    // A space shapes to a glyph with no atlas pixels, which draws nothing.
    fontManager.shapeText.mockImplementation((_font: string, text: string) => {
      const result = shapeResult(text);
      result.metrics.forEach((m, i) => {
        if (text[i] === " ") m.atlasW = m.atlasH = 0;
      });
      return result;
    });
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "  ",
      color: red,
      transition: { color: { duration: 300 } },
    }));
    drawFrame(mesh);

    now.mockReturnValue(1000);
    evaluator.evaluate(() => ({ text: "AB" }));
    drawFrame(mesh);

    expect(timingOf(mesh, "colorTiming")).toEqual([1000, 300]);
  });

  it("starts at once the transitions of a label already drawn", () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const { mesh } = makeMesh();
    const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
    evaluator.evaluate(() => ({
      text: "AB",
      opacity: 0.5,
      transition: { opacity: { duration: 100 } },
    }));
    drawFrame(mesh);
    expect(timingOf(mesh, "opacityTiming")).toEqual([0, 100]);

    now.mockReturnValue(200);
    evaluator.evaluate(() => ({
      color: red,
      transition: { color: { duration: 300 } },
    }));

    drawFrame(mesh);
    expect(timingOf(mesh, "colorTiming")).toEqual([200, 300]);
  });
});

// user: transition-blends-or-applies-at-once
// Every sequence of the events a label sees, up to `DEPTH` long, each ending
// with the glyphs landing, or with the layer disposed and then the glyphs
// landing.
describe("BatchedSdfTextMesh transitions across label event orders", () => {
  const DEPTH = 4;
  // A plain function: a mock would keep every evaluation, and through it
  // every mesh of the run.
  const handler = {
    readAllBatchedProperties: (
      _: unknown,
      callback: (batchId: number, batchIndex: number, p: object) => void,
    ) => {
      callback(0, 0, {});
      callback(1, 1, {});
    },
  } as unknown as FeatureHandler;
  const red = new NavaraColor().setRGB(1, 0, 0);

  type Action =
    | "fade"
    | "color"
    | "empty"
    | "blank"
    | "hide"
    | "show"
    | "plain"
    | "land"
    | "tick";
  const ACTIONS: Action[] = [
    "fade",
    "color",
    "empty",
    "blank",
    "hide",
    "show",
    "plain",
    "land",
    "tick",
  ];
  /** The transition key each evaluation asks for. */
  const ASKS: Partial<Record<Action, "color" | "opacity">> = {
    fade: "opacity",
    color: "color",
  };
  const EVALUATIONS: Partial<Record<Action, () => EvaluatedResult>> = {
    fade: () => ({
      text: "AB",
      opacity: 1,
      transition: { opacity: { duration: 500, enter: 0 } },
    }),
    color: () => ({ color: red, transition: { color: { duration: 300 } } }),
    empty: () => ({ text: "" }),
    // Shown, with text that draws nothing.
    blank: () => ({ text: "  " }),
    hide: () => ({ show: false }),
    show: () => ({ show: true }),
    plain: () => ({ color: new NavaraColor().setRGB(0, 0, 1) }),
  };

  function* sequences(depth: number): Generator<Action[]> {
    if (depth === 0) {
      yield [];
      return;
    }
    for (const rest of sequences(depth - 1)) {
      for (const action of ACTIONS) yield [...rest, action];
    }
  }

  /**
   * A text mesh whose text preparation lands only when `land` is called. Its
   * font manager is plain functions: mocks stay registered for the whole
   * file, and with them every mesh of the run.
   */
  function heldFontMesh() {
    const prepared = new Set<string>();
    let pending: { text: string; resolve: () => void }[] = [];
    const noop = () => {};
    const fontManager = {
      onAtlasEvicted: () => noop,
      isTextPrepared: (_font: string, text: string) => prepared.has(text),
      prepareText: (_font: string, text: string) =>
        new Promise<void>((resolve) => pending.push({ text, resolve })),
      // A space shapes to a glyph with no atlas pixels.
      shapeText: (_font: string, text: string) => {
        const result = shapeResult(text);
        result.metrics.forEach((m, i) => {
          if (text[i] === " ") m.atlasW = m.atlasH = 0;
        });
        return result;
      },
      retainGlyphs: noop,
      releaseGlyphs: noop,
      getAtlasTexture: () => null,
      getColorAtlasTexture: () => null,
      isFamily: () => true,
      loadFont: async () => {},
      unloadFont: async () => {},
    };
    const ctx = {
      buf: { removeF32: (d: Float32Array) => d },
      fontManager,
      renderFlag: { forceUpdate: false },
      viewContext,
      uniforms,
    } as unknown as EventContext;
    const mesh = new BatchedSdfTextMesh(
      ctx,
      textMeshEvent(material()),
      "font",
      {
        layerId: "layer",
      },
    );
    const land = async () => {
      const landing = pending;
      pending = [];
      for (const { text, resolve } of landing) {
        prepared.add(text);
        resolve();
      }
      await flushMicrotasks();
    };
    return { mesh, land };
  }

  /** Absolute start of feature 0's `key` transition, or null once ended. */
  const startOf = (mesh: BatchedSdfTextMesh, key: string) => {
    const state = getBatchTextureState(batchMat(mesh));
    const row = state?.layout.getVec3Row(`${key}Timing` as never);
    if (!state || row === undefined) return null;
    const data = getBatchDataTexture(batchMat(mesh))?.image
      .data as Float32Array;
    const start = data[batchBaseIndex(2, 1, 0, row)];
    // Ended transitions hold a large negative start.
    return start < -1e38 ? null : start + state.epoch;
  };

  /**
   * Whether feature 0's label draws glyphs, read from the label itself (shown
   * and owning glyph slots) rather than from the mesh's own test of it.
   */
  const drawn = (mesh: BatchedSdfTextMesh) => {
    const label = (
      mesh as unknown as {
        _labelByInstance: ({ show: boolean; run: unknown } | undefined)[];
      }
    )._labelByInstance[0];
    return !!label && label.show && label.run !== null;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("plays each waiting transition from the label's first draw, and settles", async () => {
    // Plain functions too, and a flush after each run, which drops the
    // textures waiting for their upload.
    const renderer = { initTexture: () => {} } as unknown as WebGLRenderer;
    let runs = 0;
    for (const actions of sequences(DEPTH)) {
      for (const dispose of [false, true]) {
        runs++;
        let time = 0;
        vi.spyOn(performance, "now").mockImplementation(() => time);
        const error = vi.spyOn(console, "error");
        const { mesh, land } = heldFontMesh();
        const evaluator = new FeatureEvaluator(handler, "layer", 0n, mesh);
        const changes: boolean[] = [];
        evaluator._onTransitionChange((running) => changes.push(running));
        /**
         * Keys whose transition started while the feature drew nothing, not
         * drawn since. A request equal to the target starts nothing.
         */
        const waiting = new Set<string>();
        const trace = `${actions.join(",")}${dispose ? ",dispose" : ""}`;
        let everDrawn = false;
        /** Keys a plain write ended, not asked since. */
        const ended = new Set<string>();

        const step = async (action: Action | "dispose") => {
          // Every event comes later than the one before, so a wait shifts.
          time += 100;
          const before = drawn(mesh);
          const asked = action !== "dispose" && ASKS[action];
          const startBefore = asked ? startOf(mesh, asked) : null;
          const evaluation = action !== "dispose" && EVALUATIONS[action];
          if (evaluation) evaluator.evaluate(evaluation);
          else if (action === "land") await land();
          else if (action === "tick") {
            time += 200;
            tickBatchTransitions(renderer, time);
          } else if (action === "dispose") mesh.dispose();
          // The view draws a frame after every event.
          if (action !== "dispose") drawFrame(mesh);
          if (asked && !before) {
            const start = startOf(mesh, asked);
            if (start === null) waiting.delete(asked);
            else if (start !== startBefore) waiting.add(asked);
          }
          // A plain write ends the transition, which no draw restarts.
          if (action === "plain" && startOf(mesh, "color") === null) {
            waiting.delete("color");
            ended.add("color");
          }
          if (asked && startOf(mesh, asked) !== null) ended.delete(asked);
          if (action !== "dispose" && drawn(mesh)) everDrawn = true;
          // Nothing the layer hears of before a label first draws.
          expect({ trace, changes: everDrawn ? [] : changes }).toEqual({
            trace,
            changes: [],
          });
          if (action === "dispose" || before || !drawn(mesh)) return;
          for (const key of waiting) {
            // Waiting transitions have no delay: each plays from the draw.
            expect(startOf(mesh, key), `${trace}: ${key}`).toBe(time);
          }
          for (const key of ended) {
            expect(startOf(mesh, key), `${trace}: ${key} ended`).toBeNull();
          }
          waiting.clear();
        };

        for (const action of actions) await step(action);
        if (dispose) await step("dispose");
        await step("land");
        time += 10_000;
        tickBatchTransitions(renderer, time);
        tickBatchTransitions(renderer, time + 1);

        changes.forEach((running, i) =>
          expect(running, `${trace}: change ${i}`).toBe(i % 2 === 0),
        );
        expect(changes.length % 2, `${trace}: settles`).toBe(0);
        if (!dispose) mesh.dispose();
        flushBatchTextureUpdates(renderer);
        // The trace shows in the diff of a failure.
        expect(error.mock.calls.map((call) => [trace, ...call])).toEqual([]);
        vi.restoreAllMocks();
      }
    }
    expect(runs).toBe(2 * ACTIONS.length ** DEPTH);
  }, 120_000);
});
