import type ThreeView from "@navaramap/three";
import type { ViewContext } from "@navaramap/three";
import { Scene } from "three";

import type { TextureLimits } from "../layout";
import {
  TimeSeriesFloodMeshDesc,
  type TimeSeriesFloodMeshConfig,
} from "../TimeSeriesFloodMeshDesc";

/** The view a descriptor is created in: scenes, a GPU's limits, cores. */
export const createFakeView = ({
  maxTextureSize = 16384,
  maxLayers = 2048,
}: Partial<TextureLimits> = {}) => {
  const cores = { reserved: 0, released: 0 };
  const ctx = {
    scenes: { opaque: new Scene(), mrt: new Scene(), transparent: new Scene() },
    reserveWorkerCore: () => {
      cores.reserved++;
      return () => cores.released++;
    },
    getRenderer: () => ({
      capabilities: { maxTextureSize },
      getContext: () => ({
        MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
        getParameter: () => maxLayers,
      }),
    }),
    applyShadowMaterial: () => {},
    removeShadowMaterial: () => {},
    getWaterState: () => ({}),
    getGlobeDepthTextureUniform: () => ({ value: null }),
  } as unknown as ViewContext;
  const view = { toneMappingExposure: 1 } as unknown as ThreeView;

  /**
   * Adds a mesh as `ThreeView.addMesh` does: creates it and reports an
   * asynchronous creation's failure as its `error` event. Counts its events
   * from when the mesh is returned, where a caller starts listening.
   */
  const addMesh = (style: TimeSeriesFloodMeshConfig["timeSeriesFlood"]) => {
    const desc = new TimeSeriesFloodMeshDesc(view, ctx, {
      id: "flood",
      timeSeriesFlood: style,
    });
    const created = desc.onCreate();
    if (created instanceof Promise) {
      created.catch((error: unknown) =>
        (desc.emit as (event: string, error: unknown) => void)("error", error),
      );
    }
    // As a caller does, once `addMesh` has returned the handle.
    const events = {
      loads: 0,
      errors: [] as unknown[],
      progress: 0,
      needsUpdate: 0,
    };
    desc.on("load", () => events.loads++);
    desc.on("error", (error) => events.errors.push(error));
    desc.on("progress", () => events.progress++);
    desc.on("needsUpdate", () => events.needsUpdate++);
    return { desc, events };
  };
  return { ctx, view, cores, addMesh };
};

/** Lets promise callbacks run. */
export const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
