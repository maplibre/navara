/** `lods` of a configuration file, whose levels of detail the command makes. */
import { addModelLods, checkTriangles } from "./lods";
import type { ScatterTilesModel, ScatterTilesOptions } from "./scatterTiles";

/** `true` to draw far tiles with coarser levels of detail, or the triangles of
 * those levels, finest first, for the models that hold none. */
export type ConfigLods = boolean | { triangles: number[] };

/** The fields of a configuration file besides `input` and `output`. */
export type ConfigOptions = Omit<ScatterTilesOptions, "lods" | "models"> & {
  lods?: ConfigLods;
  models?: (Omit<ScatterTilesModel, "lods"> & { lods?: ConfigLods })[];
};

/** Whether `lods` is on, and the triangles it names. */
function read(lods: ConfigLods) {
  if (typeof lods === "boolean") return { on: lods };
  const keys = typeof lods === "object" && lods ? Object.keys(lods) : [];
  if (keys.length !== 1 || keys[0] !== "triangles")
    throw new Error(
      '"lods" must be true, false or { "triangles": [finest, …, coarsest] }',
    );
  checkTriangles(lods.triangles);
  return { on: true, triangles: lods.triangles };
}

/**
 * `options` as `buildScatterTiles` takes them, and `models` (the GLB files of
 * `url` or `models`, in that order) with levels of detail where `lods` asks
 * for them.
 */
export async function withConfigLods(
  options: ConfigOptions,
  models: Uint8Array[],
): Promise<{ options: ScatterTilesOptions; models: Uint8Array[] }> {
  const all = read(options.lods === undefined ? false : options.lods);
  const own = options.models?.map((m) =>
    m.lods === undefined ? undefined : read(m.lods),
  );
  return {
    options: {
      ...options,
      lods: all.on,
      models: options.models?.map((m, i) => ({ ...m, lods: own?.[i]?.on })),
    },
    models: await Promise.all(
      models.map((model, i) => {
        const { on, triangles } = own?.[i] ?? all;
        return on
          ? addModelLods(model, triangles ?? all.triangles)
          : Promise.resolve(model);
      }),
    ),
  };
}
