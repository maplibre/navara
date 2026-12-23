import { Color, Vector4, type DataTexture } from "three";
import { describe, expect, it, vi } from "vitest";

import type { WaterWaves } from "../water/waterState";

import {
  DEFAULT_LAYER_SETTINGS,
  LAYER_FLAG_SPECULAR,
  LAYER_FLAG_WATER,
  LayerSettingsTable,
  MAX_SETTINGS_ROWS,
  MAX_VECTOR_WAVES,
  type LayerSettings,
} from "./layerSettings";

const waves = (): WaterWaves => ({
  taps: [],
  cascades: [],
  gust: new Vector4(),
});

const settings = (own: Partial<LayerSettings>): LayerSettings => ({
  ...DEFAULT_LAYER_SETTINGS,
  ...own,
});

/** The 12 floats of row `i`. */
function row(texture: DataTexture | null, i: number): number[] {
  const data = texture?.image.data as Float32Array;
  return Array.from(data.subarray(i * 12, (i + 1) * 12));
}

describe("LayerSettingsTable", () => {
  it("lays a layer's settings out over its row's three texels", () => {
    const table = new LayerSettingsTable();
    table.write([
      settings({
        reflectivity: 0.25,
        roughness: 0.5,
        shininess: 32,
        specularStrength: 0.75,
        specular: true,
        emissiveColor: 0xff8000,
        emissiveIntensity: 3,
        effectIdsMask: 5,
        waveExaggeration: 1.5,
        water: waves(),
      }),
    ]);

    const emissive = new Color(0xff8000);
    expect(row(table.texture, 0)).toEqual(
      [
        [0.25, 0.5, 32, 0.75],
        [emissive.r, emissive.g, emissive.b, 3],
        [LAYER_FLAG_SPECULAR | LAYER_FLAG_WATER, 1.5, 1, 5],
      ]
        .flat()
        .map(Math.fround),
    );
  });

  it("leaves nothing of the layer that had the row before", () => {
    const table = new LayerSettingsTable();
    table.write([
      settings({ reflectivity: 1, specular: true, water: waves() }),
    ]);
    const plain = settings({ effectIdsMask: 2 });
    table.write([plain]);

    const fresh = new LayerSettingsTable();
    fresh.write([plain]);
    expect(row(table.texture, 0)).toEqual(row(fresh.texture, 0));
    expect(table.waves).toEqual([]);
  });

  it("uploads each write, and keeps its texture until the rows outgrow it", () => {
    const table = new LayerSettingsTable();
    table.write([settings({})]);
    const first = table.texture;
    const version = first?.version ?? 0;
    const disposed = vi.fn();
    first?.addEventListener("dispose", disposed);

    table.write(Array.from({ length: 8 }, () => settings({})));
    expect(table.texture).toBe(first);
    expect(first?.version).toBe(version + 1);

    const rows = Array.from({ length: 9 }, (_, i) =>
      settings({ effectIdsMask: i }),
    );
    table.write(rows);
    expect(disposed).toHaveBeenCalledOnce();
    expect(table.texture?.image.height).toBe(16);
    expect(row(table.texture, 8)[11]).toBe(8);
  });

  it("counts the bytes of the texture it holds", () => {
    const table = new LayerSettingsTable();
    expect(table.gpuBytes).toBe(0);

    // 8 rows of 3 RGBA32F texels, however few of them are used.
    table.write([settings({})]);
    expect(table.gpuBytes).toBe(8 * 3 * 16);

    table.write(Array.from({ length: 9 }, () => settings({})));
    expect(table.gpuBytes).toBe(16 * 3 * 16);

    table.write([]);
    expect(table.gpuBytes).toBe(0);
  });

  it("stops at the largest texture every device has, and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const table = new LayerSettingsTable();
    const layers = Array.from({ length: MAX_SETTINGS_ROWS + 1 }, (_, i) =>
      settings({ effectIdsMask: i }),
    );
    table.write(layers.slice(0, MAX_SETTINGS_ROWS));
    expect(warn).not.toHaveBeenCalled();

    table.write(layers);
    table.write(layers);

    expect(table.texture?.image.height).toBe(MAX_SETTINGS_ROWS);
    expect(row(table.texture, MAX_SETTINGS_ROWS - 1)[11]).toBe(
      MAX_SETTINGS_ROWS - 1,
    );
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("has no texture without a vector layer", () => {
    const table = new LayerSettingsTable();
    expect(table.texture).toBeNull();
    table.write([settings({ water: waves() })]);
    const disposed = vi.fn();
    table.texture?.addEventListener("dispose", disposed);

    table.write([]);
    expect(table.texture).toBeNull();
    expect(table.waves).toEqual([]);
    expect(disposed).toHaveBeenCalledOnce();
  });

  it("gives layers with the same waves one index", () => {
    const [a, b] = [waves(), waves()];
    const table = new LayerSettingsTable();
    table.write([a, undefined, b, a].map((water) => settings({ water })));

    expect(table.waves).toHaveLength(2);
    expect(table.waves[0]).toBe(a);
    expect(table.waves[1]).toBe(b);
    expect([0, 1, 2, 3].map((i) => row(table.texture, i)[10])).toEqual([
      1, 0, 2, 1,
    ]);
  });

  it("shares the last waves among the layers past the limit, and warns once", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const table = new LayerSettingsTable();
    const rows = Array.from({ length: MAX_VECTOR_WAVES + 2 }, () =>
      settings({ water: waves() }),
    );
    table.write(rows);
    table.write(rows);

    expect(table.waves).toHaveLength(MAX_VECTOR_WAVES);
    expect(rows.map((_, i) => row(table.texture, i)[10])).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 8, 8,
    ]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
