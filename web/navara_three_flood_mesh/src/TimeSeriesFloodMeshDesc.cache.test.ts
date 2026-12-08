/**
 * The property textures and lookup textures of `TimeSeriesFloodMeshDesc`
 * over any sequence of `colorBy` changes, cross-fades and a delete: no
 * texture a slot shows is disposed, at most three property textures stay
 * cached, and by the delete every texture created was disposed exactly once.
 */
import { Color } from "@navaramap/three";
import fc from "fast-check";
import { Texture, type DataTexture } from "three";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { TimeSeriesFloodSeries } from "./series";
import { createFakeView } from "./testing/fakeView";
import { loadRow } from "./testing/rowSeries";
import type {
  TimeSeriesFloodColorBy,
  TimeSeriesFloodMeshDesc,
} from "./TimeSeriesFloodMeshDesc";

vi.mock("@navaramap/three", () => import("./testing/threeStub"));

/** The textures the descriptor holds, read off its private state. */
type Internal = {
  slots: { Map: { value: Texture | null }; Lut: { value: Texture | null } }[];
  textures: Map<string, Texture>;
  contents: ({ texture: Texture; lut: DataTexture | null } | null)[];
};

let series: TimeSeriesFloodSeries;
beforeAll(async () => {
  // Five properties: a, b, arrival, duration, rate.
  series = await loadRow([
    { cells: [0, 1], level: [10, 10], properties: { a: [1, 2], b: [3, 4] } },
    {
      cells: [0, 1, 2],
      level: [10, 11, 10],
      properties: { a: [2, 2, 1], b: [1, 1, 1] },
    },
  ]);
});

let now = 0;
afterEach(() => vi.restoreAllMocks());

const color = (style: string) => new Color().setStyle(style);
const colorByOf = (
  property: string,
  linear: boolean,
  transition: number,
): TimeSeriesFloodColorBy => ({
  property,
  scale: linear
    ? {
        type: "linear",
        stops: [
          [0, color("#000000")],
          [1, color("#ffffff")],
        ],
      }
    : {
        type: "threshold",
        breaks: [1],
        colors: [color("#000000"), color("#ffffff")],
      },
  transition,
});

type Model = { disposed: Map<Texture, number>; seen: Set<Texture> };
type Real = { desc: TimeSeriesFloodMeshDesc };

/** Records the textures in use and checks the rules that hold at every step. */
const check = (model: Model, { desc }: Real) => {
  const internal = desc as unknown as Internal;
  const bound = internal.slots.flatMap((slot) => [
    slot.Map.value,
    slot.Lut.value,
  ]);
  for (const texture of [...bound, ...internal.textures.values()]) {
    if (!texture) continue;
    model.seen.add(texture);
    expect(
      model.disposed.get(texture) ?? 0,
      "a texture in use is disposed",
    ).toBe(0);
  }
  for (const content of internal.contents) {
    if (content?.lut) model.seen.add(content.lut);
  }
  expect(internal.textures.size).toBeLessThanOrEqual(3);
};

class ShowCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly colorBy: TimeSeriesFloodColorBy | null) {}
  check = () => true;
  async run(model: Model, real: Real) {
    real.desc.onUpdateConfig({ timeSeriesFlood: { colorBy: this.colorBy } });
    check(model, real);
  }
  toString = () =>
    `show(${this.colorBy ? `${this.colorBy.property}, ${this.colorBy.scale.type}, ${this.colorBy.transition}` : "null"})`;
}

class FrameCommand implements fc.AsyncCommand<Model, Real> {
  constructor(readonly ms: number) {}
  check = () => true;
  async run(model: Model, real: Real) {
    now += this.ms;
    real.desc.update();
    check(model, real);
  }
  toString = () => `frame(+${this.ms} ms)`;
}

const commands = [
  fc
    .record({
      property: fc.constantFrom("a", "b", "arrival", "duration", "rate"),
      linear: fc.boolean(),
      transition: fc.constantFrom(0, 300),
    })
    .map(
      ({ property, linear, transition }) =>
        new ShowCommand(colorByOf(property, linear, transition)),
    ),
  fc.constant(new ShowCommand(null)),
  fc.constantFrom(100, 400).map((ms) => new FrameCommand(ms)),
];

describe("TimeSeriesFloodMeshDesc's textures", () => {
  it("are never disposed while shown, stay at most three cached, and are all disposed once by the delete", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.commands(commands, { maxCommands: 30 }),
        async (cmds) => {
          now = 0;
          vi.spyOn(performance, "now").mockImplementation(() => now);
          const disposed = new Map<Texture, number>();
          const dispose = vi
            .spyOn(Texture.prototype, "dispose")
            .mockImplementation(function (this: Texture) {
              disposed.set(this, (disposed.get(this) ?? 0) + 1);
            });
          const { addMesh } = createFakeView();
          const { desc } = addMesh({ series });
          const model: Model = { disposed, seen: new Set() };
          await fc.asyncModelRun(() => ({ model, real: { desc } }), cmds);
          // Deleted, also in the middle of a cross-fade.
          desc.onDestroy();
          for (const texture of model.seen) {
            expect(disposed.get(texture), "each texture disposed once").toBe(1);
          }
          dispose.mockRestore();
        },
      ),
      { seed: 7, numRuns: 200 },
    );
  });
});
