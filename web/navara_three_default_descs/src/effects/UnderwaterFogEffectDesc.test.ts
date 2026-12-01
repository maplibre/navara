import ThreeView, { type ViewContext } from "@navaramap/three";
import { Matrix4, Vector3 } from "three";
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_UNDERWATER_FOG_OPTIONS } from "./underwaterFog/options";
import { UnderwaterFogEffectDesc } from "./UnderwaterFogEffectDesc";

// Importing the real @navaramap/three touches WASM at module load. The desc
// only needs its base class here; the effect is never built.
/* eslint-disable @typescript-eslint/no-extraneous-class */
vi.mock("@navaramap/three", () => ({
  default: class ThreeView {},
  Color: class Color {
    setStyle() {
      return this;
    }
    clone() {
      return new Color();
    }
  },
  Effect: class Effect {},
  EffectDesc: class EffectDesc {
    visible = true;
    constructor(
      readonly view: unknown,
      readonly ctx: unknown,
    ) {}
    onUpdateConfig() {}
  },
}));
/* eslint-enable @typescript-eslint/no-extraneous-class */

const view = new ThreeView();
// ViewContext has private members, so no object literal can satisfy it
// structurally; this desc reads none of it until createPass().
const ctx: ViewContext = {} as ViewContext;
const create = (
  config: ConstructorParameters<typeof UnderwaterFogEffectDesc>[2],
) => new UnderwaterFogEffectDesc(view, ctx, config);

describe("UnderwaterFogEffectDesc options", () => {
  it("fill the defaults and merge updates", () => {
    const desc = create({ underwaterFog: { waterLevel: 5, waterFalloff: 1 } });
    expect(desc.options).toEqual({
      ...DEFAULT_UNDERWATER_FOG_OPTIONS,
      waterLevel: 5,
      waterFalloff: 1,
    });

    desc.onUpdateConfig({ underwaterFog: { waterLevel: 7, sunIntensity: 0 } });
    expect(desc.options).toEqual({
      ...DEFAULT_UNDERWATER_FOG_OPTIONS,
      waterLevel: 7,
      waterFalloff: 1,
      sunIntensity: 0,
    });
  });

  it("keep an option left undefined, except bottomColor", () => {
    const desc = create({
      underwaterFog: {
        waterLevel: 5,
        bottomColor: DEFAULT_UNDERWATER_FOG_OPTIONS.color,
      },
    });
    desc.onUpdateConfig({
      underwaterFog: { waterLevel: undefined, bottomColor: undefined },
    });
    expect(desc.options.waterLevel).toBe(5);
    expect(desc.options.bottomColor).toBeUndefined();
  });

  it("keep the default for an option given as undefined", () => {
    const desc = create({ underwaterFog: { waterLevel: 5, color: undefined } });
    expect(desc.options.color).toEqual(DEFAULT_UNDERWATER_FOG_OPTIONS.color);
  });

  it("require the water level", () => {
    expect(() => create({})).toThrow("waterLevel is required");
    // @ts-expect-error a JavaScript caller can leave the level out
    expect(() => create({ underwaterFog: {} })).toThrow(
      "waterLevel is required",
    );
  });
});

describe("UnderwaterFogEffectDesc frame", () => {
  // A level water surface over a camera at the origin, with the up vector z.
  const frame = (waterLevel: number) => {
    const scene = { height: 0, terrain: 0 as number | undefined };
    const sun = new Vector3(0, 0, 1);
    const view = Object.assign(new ThreeView(), {
      camera: {
        get positionGeographic() {
          return { lat: 0, lng: 0, height: scene.height };
        },
        raw: { matrixWorld: new Matrix4(), matrixWorldInverse: new Matrix4() },
      },
      sampleTerrainHeight: () => scene.terrain,
      atmosphere: {
        sunDirection: sun,
        ellipsoid: {
          getSurfaceNormal: (_: Vector3, out: Vector3) => out.set(0, 0, 1),
        },
      },
    });
    const effect = {
      setWaterColumn: vi.fn(),
      setUpDirection: vi.fn(),
      setSun: vi.fn(),
    };
    const instance = { visible: false, rawEffect: effect };
    const desc = Object.assign(
      new UnderwaterFogEffectDesc(view, ctx, { underwaterFog: { waterLevel } }),
      { _instance: instance },
    );
    return { scene, sun, effect, instance, desc };
  };

  it("enter under the level and leave 0.2 m above it", () => {
    const { scene, instance, desc } = frame(10);
    scene.height = 10.1;
    desc.update();
    expect(instance.visible).toBe(false);
    scene.height = 9.9;
    desc.update();
    expect(instance.visible).toBe(true);
    scene.height = 10.1;
    desc.update();
    expect(instance.visible).toBe(true);
    scene.height = 10.3;
    desc.update();
    expect(instance.visible).toBe(false);
  });

  it("find no water where the level is at or under the terrain", () => {
    const { scene, instance, desc } = frame(10);
    scene.height = 9;
    scene.terrain = 12;
    desc.update();
    expect(instance.visible).toBe(false);
  });

  it("measure the column from the terrain, or 10 m without one", () => {
    const { scene, effect, desc } = frame(10);
    scene.height = 8;
    scene.terrain = 5;
    desc.update();
    expect(effect.setWaterColumn).toHaveBeenLastCalledWith(desc.options, 2, -3);
    scene.terrain = undefined;
    desc.update();
    expect(effect.setWaterColumn).toHaveBeenLastCalledWith(desc.options, 2, -8);
    // Terrain above the camera: the map surface is kept at the camera.
    scene.terrain = 9;
    desc.update();
    expect(effect.setWaterColumn).toHaveBeenLastCalledWith(desc.options, 2, 0);
  });

  it("light the water by the sun's elevation", () => {
    const { scene, sun, effect, desc } = frame(10);
    scene.height = 8;
    desc.update();
    expect(effect.setSun).toHaveBeenLastCalledWith(expect.any(Vector3), 1);
    sun.set(0, 0, -1);
    desc.update();
    expect(effect.setSun).toHaveBeenLastCalledWith(expect.any(Vector3), 0);
  });
});
