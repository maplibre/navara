import { JobDispatcher, type Globe } from "@navaramap/core";
import type { Events } from "@navaramap/engine";
import {
  Box3,
  BoxGeometry,
  Color,
  DataTexture,
  Group,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Scene,
  WebGLRenderTarget,
} from "three";
import { describe, expect, it, vi } from "vitest";

import type { EventContext } from "../../event/context";
import { tileMeshJobHandler } from "../../event/tile";
import { resolveGBufferOptions } from "../../material/gbufferLayout";
import { CustomRenderPass } from "../../passes/CustomRenderPass";
import { TexturizedSceneByTileCoordinates, type Scenes } from "../../scene";
import { DrapeLineRebakeTurns } from "../../tileTexture/drapeLineScale";
import type { CompositeLayer } from "../../tileTexture/types";

import { TerrainDrapeReport, type SendTerrainDrapes } from "./drapeReport";

import { TileMesh } from ".";

// The package barrel pulled in by tile.ts initializes a worker pool at module
// load (os.cpus()), which is unavailable in the test environment. Stub it.
vi.mock("@navaramap/worker", () => ({
  acquireWorkerPool: vi.fn(() => ({
    manager: { total: 1 },
    created: true,
    release: vi.fn(),
  })),
}));

vi.mock("@navaramap/engine", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // The real one needs the WASM module; a tile's bounds read it.
  exaggerateTerrainHeight: (height: number) => height,
}));

function createMockRenderer() {
  return {
    getContext: vi.fn(),
    getPixelRatio: vi.fn().mockReturnValue(1),
    getSize: vi.fn(),
    setSize: vi.fn(),
    render: vi.fn(),
  } as unknown as ConstructorParameters<
    typeof TexturizedSceneByTileCoordinates
  >[0];
}

function drapedMesh(): Mesh {
  return new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
}

/** A draped mesh whose bake follows the view's zoom, as a polyline's. */
function drapedLineMesh(): Mesh {
  return Object.assign(drapedMesh(), { drapeZoomDependent: true });
}

/** One Rust-resolved vector-tile state (identity WebMercator drape). */
function state(layerId: string, tileHandle: bigint) {
  return {
    layer_id: layerId,
    tile_handle: tileHandle,
    uv_offset: new Float32Array([0, 0]),
    uv_scale: new Float32Array([1, 1]),
    reproject_terrain_lat: new Float32Array([]),
    free: vi.fn(),
  };
}

function makeTile({
  atlasSize = 512,
  atlasAllocated = false,
  level = 0,
  geographic = false,
  scenes,
}: {
  atlasSize?: number;
  atlasAllocated?: boolean;
  level?: number;
  geographic?: boolean;
  /** The view's scenes, for tests that place the tile in them. */
  scenes?: Pick<Scenes, "globe">;
} = {}) {
  const texturizedScenes = new TexturizedSceneByTileCoordinates(
    createMockRenderer(),
  );
  const renderVectorScenes = vi.fn();
  const markDirty = vi.fn();
  let allocated = atlasAllocated;
  // The meshes holding the handle's atlas entry, as `TileTextureCache` counts
  // them.
  let holders = 0;
  const compositor = {
    acquire: vi.fn(() => {
      holders++;
    }),
    release: vi.fn(() => {
      holders--;
    }),
    isAtlasShared: vi.fn(() => holders > 1),
    renderVectorScenes,
    markDirty,
    // Atlas / drape RT side length the TileMesh reads to size its render
    // targets and per-tile GPU byte cost. The composite atlas is 512² on both
    // desktop and mobile; this mock is parameterized so the sizing math can be
    // exercised at other side lengths too.
    size: atlasSize,
    // The view's zoom, quantized; see `setLineZoom`.
    lineZoom: undefined as number | undefined,
    // `frame` starts each frame's turns, as `setLineZoom` does.
    lineRebakes: new DrapeLineRebakeTurns(),
    // The MRT composite pass runs only when dirty, and _onBeforeRender returns
    // right after the vector bake when it isn't.
    cache: { isDirty: vi.fn().mockReturnValue(false) },
    // A tile without hillshade: color + attr attachments.
    atlasGpuBytes: vi.fn(() => (allocated ? atlasSize * atlasSize * 4 * 2 : 0)),
    runCompositePassIfDirty: vi.fn(() => {
      allocated = true;
      return true;
    }),
    releaseAtlas: vi.fn(() => {
      if (holders > 1) return false;
      allocated = false;
      return true;
    }),
  };
  const getVectorTileStates = vi.fn().mockReturnValue([]);
  const reportTerrainDrapes = vi.fn<SendTerrainDrapes>();

  const ctx = {
    scenes,
    texturizedSceneByTileCoordinates: texturizedScenes,
    tileTextureCompositor: compositor,
    textureOptions: { maxTextures: 4, additionalTexturesInUse: {} },
    tileMapByHandle: new Map(),
    terrainDrapeReport: new TerrainDrapeReport(reportTerrainDrapes),
    tileHandler: {
      getVectorTileStates,
      getTile: vi.fn(() => ({
        coords: { x: 0, y: 0, z: level, free: vi.fn() },
        free: vi.fn(),
      })),
    },
  } as unknown as ConstructorParameters<typeof TileMesh>[0];

  const meshAdded = {
    tile_handle: 1n,
    // WebMercator tiling → the direct (no-op) raster drape resolver, keeping
    // the baked-raster machinery out of these vector-drape tests.
    globe: { isGeographicTiling: geographic, free: vi.fn() },
  } as unknown as ConstructorParameters<typeof TileMesh>[1];

  const tile = new TileMesh(ctx, meshAdded);
  // Rust lists the tile in `vector_drape_changed` when it hands new sources
  // over; the tile re-fetches its slots only then, so tests that change
  // `getVectorTileStates` must mark it too.
  const markSourcesChanged = () => tile.markVectorDrapeSourcesChanged();

  return {
    tile,
    ctx,
    meshAdded,
    compositor,
    texturizedScenes,
    renderVectorScenes,
    getVectorTileStates,
    reportTerrainDrapes,
    markSourcesChanged,
  };
}

type DrapeReport = { bytes: number; drawn: boolean };

/** What the engine was told about `handle`'s drape, report by report. */
function drapeReports(
  send: ReturnType<typeof vi.fn<SendTerrainDrapes>>,
  handle = 1n,
): DrapeReport[] {
  return send.mock.calls.flatMap(([handles, bytes, drawn]) =>
    [...handles].flatMap((h, i) =>
      h === handle ? [{ bytes: bytes[i], drawn: drawn[i] === 1 }] : [],
    ),
  );
}

function lastDrapeReport(
  send: ReturnType<typeof vi.fn<SendTerrainDrapes>>,
  handle = 1n,
): DrapeReport | undefined {
  const reports = drapeReports(send, handle);
  return reports[reports.length - 1];
}

const RT_BYTES = 512 * 512 * 4;
const ATLAS_BYTES = 512 * 512 * 4 * 2;
// A smaller 256² atlas / drape RT (a quarter of the 512² GPU cost), used to
// exercise the sizing math at a non-default side length. NOTE: the real mobile
// atlas is 512², same as desktop — 256² here is just a smaller parametric size.
const RT_BYTES_SMALL = 256 * 256 * 4;
const ATLAS_BYTES_SMALL = 256 * 256 * 4 * 2;

function renderTargetCount(tile: TileMesh): number {
  return (
    tile as unknown as {
      vectorDrape: { liveRenderTargetCount(): number };
    }
  ).vectorDrape.liveRenderTargetCount();
}

/** Render one frame that draws `tile`, as the view does: start the frame's
 * line re-bake turns, draw (the private onBeforeRender hook, whose args the
 * impl ignores), then report the drapes. */
function frame(tile: TileMesh) {
  const t = tile as unknown as {
    _onBeforeRender: () => void;
    compositor: { lineRebakes: DrapeLineRebakeTurns };
  };
  t.compositor.lineRebakes.beginFrame();
  t._onBeforeRender();
  tile.ctx.terrainDrapeReport.flush();
}

/** Render one frame that leaves `tile` out (hidden, or outside every camera). */
function frameWithout(tile: TileMesh) {
  const t = tile as unknown as {
    compositor: { lineRebakes: DrapeLineRebakeTurns };
  };
  t.compositor.lineRebakes.beginFrame();
  tile.ctx.terrainDrapeReport.flush();
}

describe("TileMesh vector bake dirty-gating", () => {
  it("bakes on the first frame, then skips frames with no change", () => {
    const { tile, texturizedScenes, renderVectorScenes, getVectorTileStates } =
      makeTile();

    // One clamp-to-ground layer resolved onto this terrain tile, backed by a
    // populated WM vector scene (handle 1n).
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedMesh(), 0);

    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);

    // Nothing changed → signature stable → no re-bake.
    frame(tile);
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);
  });

  it("re-bakes when the backing scene's revision changes", () => {
    const { tile, texturizedScenes, renderVectorScenes, getVectorTileStates } =
      makeTile();

    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedMesh(), 0);

    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);

    // The backing scene's content changed (e.g. material/visibility) bumps the scene's
    // revision. This is caught by the bake signature independently of the handed
    // sources (unchanged here, so the slots are not re-fetched).
    texturizedScenes.markDirty(1n, "a");
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);

    // Stable again.
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
  });

  it("re-bakes when the resolved slot set changes", () => {
    const {
      tile,
      texturizedScenes,
      renderVectorScenes,
      getVectorTileStates,
      markSourcesChanged,
    } = makeTile();

    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedMesh(), 0);

    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);

    // A second layer is handed over → slot set grows. Rust lists the tile in
    // `vector_drape_changed`; that's what makes the tile re-fetch its slots.
    texturizedScenes.add(2n, "b", drapedMesh(), 1);
    getVectorTileStates.mockReturnValue([state("a", 1n), state("b", 2n)]);
    markSourcesChanged();
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
  });

  it("drops the handed layers past the texture slot budget", () => {
    const {
      tile,
      texturizedScenes,
      renderVectorScenes,
      getVectorTileStates,
      markSourcesChanged,
    } = makeTile();

    // maxTextures 4 → numTexturizedVector 2. Rust hands THREE draped layers over;
    // the first two in its order take the slots.
    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    texturizedScenes.add(2n, "b", drapedMesh(), 1);
    texturizedScenes.add(3n, "c", drapedMesh(), 2);
    getVectorTileStates.mockReturnValue([
      state("a", 1n),
      state("b", 2n),
      state("c", 3n),
    ]);
    markSourcesChanged();

    frame(tile);

    const slots = (
      tile as unknown as {
        vectorDrape: { vectorSlots: { layerId: string }[] };
      }
    ).vectorDrape.vectorSlots;
    expect(slots.map((s) => s.layerId)).toEqual(["a", "b"]);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);
  });

  it("skips the per-tile fetch until Rust hands new sources over", () => {
    const { tile, texturizedScenes, getVectorTileStates } = makeTile();

    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedMesh(), 0);

    frame(tile);
    expect(getVectorTileStates).toHaveBeenCalledTimes(1);

    // Not marked → the WASM-boundary call is not made again, even though its mock
    // would now return a different set. This is the per-frame cost we removed.
    getVectorTileStates.mockReturnValue([state("a", 1n), state("b", 2n)]);
    frame(tile);
    frame(tile);
    expect(getVectorTileStates).toHaveBeenCalledTimes(1);
  });
});

describe("TileMesh draped line width", () => {
  it("re-bakes draped lines on its turn after the quantized zoom changes", () => {
    const {
      tile,
      compositor,
      texturizedScenes,
      renderVectorScenes,
      getVectorTileStates,
    } = makeTile({ level: 12 });
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedLineMesh(), 0);

    compositor.lineZoom = 12;
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);

    // The frame the zoom changes in asks for a turn; the next one grants it.
    compositor.lineZoom = 12.5;
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);
    expect(compositor.lineRebakes.waiting).toBe(true);
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
    expect(renderVectorScenes.mock.lastCall?.[2]).toMatchObject({
      lineTexelsPerPixel: expect.closeTo(2 ** -0.5, 10),
    });
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
    expect(compositor.lineRebakes.waiting).toBe(false);
  });

  it("bakes a content change at once at the current zoom", () => {
    const {
      tile,
      compositor,
      texturizedScenes,
      renderVectorScenes,
      getVectorTileStates,
    } = makeTile({ level: 12 });
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedLineMesh(), 0);

    compositor.lineZoom = 12;
    frame(tile);
    compositor.lineZoom = 12.5;
    texturizedScenes.add(1n, "a", drapedLineMesh(), 0);
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
    expect(renderVectorScenes.mock.lastCall?.[2]).toMatchObject({
      lineTexelsPerPixel: expect.closeTo(2 ** -0.5, 10),
    });
    // That bake already drew the lines at the new zoom.
    frame(tile);
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
  });

  it("keeps a bake without lines across zoom changes", () => {
    const {
      tile,
      compositor,
      texturizedScenes,
      renderVectorScenes,
      getVectorTileStates,
    } = makeTile();
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedMesh(), 0);

    compositor.lineZoom = 12;
    frame(tile);
    compositor.lineZoom = 12.5;
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);
  });

  it.each([
    // [terrain level, Geographic tiling, zoom, texels per pixel]
    [12, false, 12, 1],
    [11, false, 12, 0.5],
    [13, false, 12, 2],
    [11, true, 12, 1],
    [12, false, 12.5, 2 ** -0.5],
  ])(
    "bakes a level-%i tile (Geographic %s) at zoom %f with %f texels per pixel",
    (level, geographic, zoom, texelsPerPixel) => {
      const {
        tile,
        compositor,
        texturizedScenes,
        renderVectorScenes,
        getVectorTileStates,
      } = makeTile({ level, geographic });
      getVectorTileStates.mockReturnValue([state("a", 1n)]);
      texturizedScenes.add(1n, "a", drapedLineMesh(), 0);

      compositor.lineZoom = zoom;
      frame(tile);
      expect(renderVectorScenes.mock.lastCall?.[2]).toMatchObject({
        lineTexelsPerPixel: expect.closeTo(texelsPerPixel, 10),
      });
    },
  );

  it("keeps a bake whose line is hidden across zoom changes", () => {
    const {
      tile,
      compositor,
      texturizedScenes,
      renderVectorScenes,
      getVectorTileStates,
    } = makeTile();
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    const line = drapedLineMesh();
    line.visible = false;
    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    texturizedScenes.add(1n, "a", line, 0);

    compositor.lineZoom = 12;
    frame(tile);
    compositor.lineZoom = 12.5;
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);
  });

  it("bakes once while the tile's level cannot be read, and again once it can", () => {
    const {
      tile,
      ctx,
      compositor,
      texturizedScenes,
      renderVectorScenes,
      getVectorTileStates,
    } = makeTile({ level: 11 });
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedLineMesh(), 0);
    const getTile = (
      ctx as unknown as { tileHandler: { getTile: ReturnType<typeof vi.fn> } }
    ).tileHandler.getTile;
    const readable = getTile.getMockImplementation() as () => unknown;
    getTile.mockImplementation(() => undefined);

    compositor.lineZoom = 12;
    for (let i = 0; i < 5; i++) frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);
    expect(renderVectorScenes.mock.lastCall?.[2]).toMatchObject({
      lineTexelsPerPixel: 1,
    });
    // Each frame looks the level up again, and only that.
    expect(getTile).toHaveBeenCalledTimes(5);

    getTile.mockImplementation(readable);
    frame(tile);
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
    expect(renderVectorScenes.mock.lastCall?.[2]).toMatchObject({
      lineTexelsPerPixel: 0.5,
    });
    frame(tile);
    frame(tile);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
  });

  it("maps a pixel to a texel until the view knows its zoom", () => {
    const { tile, texturizedScenes, renderVectorScenes, getVectorTileStates } =
      makeTile({ level: 5 });
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    texturizedScenes.add(1n, "a", drapedLineMesh(), 0);

    frame(tile);
    expect(renderVectorScenes.mock.lastCall?.[2]).toMatchObject({
      lineTexelsPerPixel: 1,
    });
  });
});

describe("TileMesh drape render-target lazy allocation + accounting", () => {
  it("allocates no render targets and reports nothing while nothing drapes", () => {
    const { tile, reportTerrainDrapes } = makeTile();

    frame(tile);

    expect(renderTargetCount(tile)).toBe(0);
    // A tile that never draped reports nothing (its footprint never left 0).
    expect(reportTerrainDrapes).not.toHaveBeenCalled();
  });

  it("allocates one render target per draped layer and reports the footprint", () => {
    const {
      tile,
      texturizedScenes,
      getVectorTileStates,
      reportTerrainDrapes,
      markSourcesChanged,
    } = makeTile({ atlasAllocated: true });

    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    markSourcesChanged();
    frame(tile);

    expect(renderTargetCount(tile)).toBe(1);
    // Footprint = composite atlas + one render target per draped layer.
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES + RT_BYTES,
      drawn: true,
    });

    // A second draped layer resolves → pool grows to 2, RT footprint doubles.
    texturizedScenes.add(2n, "b", drapedMesh(), 1);
    getVectorTileStates.mockReturnValue([state("a", 1n), state("b", 2n)]);
    markSourcesChanged();
    frame(tile);

    expect(renderTargetCount(tile)).toBe(2);
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES + 2 * RT_BYTES,
      drawn: true,
    });
  });

  it("disposes render targets and re-reports when a draped layer vanishes", () => {
    const {
      tile,
      texturizedScenes,
      getVectorTileStates,
      reportTerrainDrapes,
      markSourcesChanged,
    } = makeTile({ atlasAllocated: true });

    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    texturizedScenes.add(2n, "b", drapedMesh(), 1);
    getVectorTileStates.mockReturnValue([state("a", 1n), state("b", 2n)]);
    markSourcesChanged();
    frame(tile);
    expect(renderTargetCount(tile)).toBe(2);

    // "b" is no longer draped here → pool shrinks to 1, RT footprint halves.
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    markSourcesChanged();
    frame(tile);

    expect(renderTargetCount(tile)).toBe(1);
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES + RT_BYTES,
      drawn: true,
    });
  });

  it("keeps charging the atlas when the last draped layer vanishes", () => {
    const {
      tile,
      texturizedScenes,
      getVectorTileStates,
      reportTerrainDrapes,
      markSourcesChanged,
    } = makeTile({ atlasAllocated: true });

    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    markSourcesChanged();
    frame(tile);
    expect(renderTargetCount(tile)).toBe(1);

    // All draped layers vanish → the render targets go, but the allocated
    // composite atlas is held for the tile's lifetime, so the report falls
    // back to the atlas cost, not 0.
    getVectorTileStates.mockReturnValue([]);
    markSourcesChanged();
    frame(tile);

    expect(renderTargetCount(tile)).toBe(0);
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES,
      drawn: true,
    });
  });

  it("tracks the compositor's atlas size for the atlas + drape footprint", () => {
    // Drives the compositor size to 256² to confirm the per-tile cost tracks
    // `compositor.size` (not a hardcoded 512²). This is a parametric size, not
    // the mobile default — mobile also uses a 512² atlas.
    const {
      tile,
      texturizedScenes,
      getVectorTileStates,
      reportTerrainDrapes,
      markSourcesChanged,
    } = makeTile({ atlasSize: 256, atlasAllocated: true });

    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    markSourcesChanged();
    frame(tile);

    // One draped layer → atlas + one 256² render target, a quarter of 512².
    expect(lastDrapeReport(reportTerrainDrapes)?.bytes).toBe(
      ATLAS_BYTES_SMALL + RT_BYTES_SMALL,
    );

    // Last draped layer vanishes → falls back to the atlas cost, not 0.
    getVectorTileStates.mockReturnValue([]);
    markSourcesChanged();
    frame(tile);
    expect(lastDrapeReport(reportTerrainDrapes)?.bytes).toBe(ATLAS_BYTES_SMALL);
  });

  it("frees render targets on dispose without a zero drape report", () => {
    const {
      tile,
      texturizedScenes,
      getVectorTileStates,
      reportTerrainDrapes,
      markSourcesChanged,
    } = makeTile({ atlasAllocated: true });

    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    markSourcesChanged();
    frame(tile);
    expect(lastDrapeReport(reportTerrainDrapes)?.bytes).toBe(
      ATLAS_BYTES + RT_BYTES,
    );
    const callsBeforeDispose = reportTerrainDrapes.mock.calls.length;

    tile.dispose();
    frameWithout(tile);

    // Render targets are freed, but dispose must NOT report a zero cost: the
    // handle is position-stable and reused by the replacement mesh entity, so a
    // zero report would resolve (Without<Deleted>) to the NEW live entity and
    // wipe the atlas cost it reported. The despawn of the old entity subtracts
    // the cost from the ledger instead.
    expect(renderTargetCount(tile)).toBe(0);
    expect(reportTerrainDrapes.mock.calls.length).toBe(callsBeforeDispose);
  });
});

describe("TileMesh drape memory of an undrawn tile", () => {
  function drapedTile() {
    const made = makeTile({ atlasAllocated: true });
    made.texturizedScenes.add(1n, "a", drapedMesh(), 0);
    made.getVectorTileStates.mockReturnValue([state("a", 1n)]);
    made.ctx.tileMapByHandle.set(1n, made.tile);
    frame(made.tile);
    return made;
  }

  it("keeps the render targets and the atlas of a tile the frame drew", () => {
    const { tile, compositor } = drapedTile();

    expect(renderTargetCount(tile)).toBe(1);
    expect(compositor.releaseAtlas).not.toHaveBeenCalled();
  });

  it("keeps them while frames leave the tile out, reported undrawn once", () => {
    const { tile, compositor, reportTerrainDrapes } = drapedTile();

    frameWithout(tile);
    frameWithout(tile);

    expect(renderTargetCount(tile)).toBe(1);
    expect(compositor.releaseAtlas).not.toHaveBeenCalled();
    expect(drapeReports(reportTerrainDrapes)).toEqual([
      { bytes: ATLAS_BYTES + RT_BYTES, drawn: true },
      { bytes: ATLAS_BYTES + RT_BYTES, drawn: false },
    ]);
  });

  it("draws again without allocating or baking", () => {
    const { tile, renderVectorScenes, reportTerrainDrapes } = drapedTile();
    const rt = (
      tile as unknown as { vectorDrape: { renderTargets: unknown[] } }
    ).vectorDrape.renderTargets[0];
    frameWithout(tile);

    frame(tile);

    expect(
      (tile as unknown as { vectorDrape: { renderTargets: unknown[] } })
        .vectorDrape.renderTargets[0],
    ).toBe(rt);
    expect(renderVectorScenes).toHaveBeenCalledTimes(1);
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES + RT_BYTES,
      drawn: true,
    });
  });

  it("frees them when the engine evicts the drape", () => {
    const { tile, compositor, reportTerrainDrapes } = drapedTile();
    frameWithout(tile);

    tile.evictDrape();
    frameWithout(tile);

    expect(renderTargetCount(tile)).toBe(0);
    expect(compositor.releaseAtlas).toHaveBeenCalledWith(1n);
    // The engine already counts 0 bytes for the tile: nothing to report.
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES + RT_BYTES,
      drawn: false,
    });
  });

  it("bakes the render targets again on the next render after an eviction", () => {
    const { tile, renderVectorScenes, reportTerrainDrapes } = drapedTile();
    frameWithout(tile);
    tile.evictDrape();
    frameWithout(tile);

    frame(tile);

    expect(renderTargetCount(tile)).toBe(1);
    expect(renderVectorScenes).toHaveBeenCalledTimes(2);
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: RT_BYTES,
      drawn: true,
    });
  });

  it("keeps the handed slots, so the render after an eviction fetches none", () => {
    const { tile, getVectorTileStates } = drapedTile();
    frameWithout(tile);
    tile.evictDrape();

    frame(tile);

    expect(getVectorTileStates).toHaveBeenCalledTimes(1);
  });

  it("reports again the atlas it could not free while the mesh it replaces holds it", () => {
    const { tile, compositor, reportTerrainDrapes } = makeTile({
      atlasAllocated: true,
    });
    frame(tile);
    frameWithout(tile);
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES,
      drawn: false,
    });
    const reportsBefore = drapeReports(reportTerrainDrapes).length;
    compositor.releaseAtlas.mockReturnValueOnce(false);

    tile.evictDrape();
    frameWithout(tile);

    // The engine dropped the drape to 0, but the atlas is still allocated.
    expect(drapeReports(reportTerrainDrapes).length).toBe(reportsBefore + 1);
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES,
      drawn: false,
    });
  });
});

describe("TileMesh composite atlas accounting", () => {
  it("charges no atlas before the first composite pass", () => {
    const {
      tile,
      texturizedScenes,
      getVectorTileStates,
      reportTerrainDrapes,
      markSourcesChanged,
    } = makeTile();

    texturizedScenes.add(1n, "a", drapedMesh(), 0);
    getVectorTileStates.mockReturnValue([state("a", 1n)]);
    markSourcesChanged();
    frame(tile);

    expect(lastDrapeReport(reportTerrainDrapes)?.bytes).toBe(RT_BYTES);
  });

  it("charges the atlas once the composite pass allocates it", () => {
    const { tile, compositor, reportTerrainDrapes } = makeTile();
    frame(tile);
    expect(reportTerrainDrapes).not.toHaveBeenCalled();

    compositor.cache.isDirty.mockReturnValue(true);
    frame(tile);

    expect(compositor.runCompositePassIfDirty).toHaveBeenCalledOnce();
    expect(lastDrapeReport(reportTerrainDrapes)).toEqual({
      bytes: ATLAS_BYTES,
      drawn: true,
    });
  });

  it("bakes the atlas with a normal attachment iff the main shader reads it", () => {
    const { tile, compositor } = makeTile();
    compositor.cache.isDirty.mockReturnValue(true);

    frame(tile);
    expect(compositor.runCompositePassIfDirty).toHaveBeenLastCalledWith(
      1n,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      false,
    );

    tile.material.userData.defines = { USE_HILLSHADE: 1 };
    frame(tile);
    expect(compositor.runCompositePassIfDirty).toHaveBeenLastCalledWith(
      1n,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      true,
    );
  });

  it("reports an atlas the outgoing mesh bakes through the registered mesh", () => {
    const { tile, ctx, meshAdded, compositor, reportTerrainDrapes } =
      makeTile();
    // A replacement mesh for the same handle claims it and shares the atlas.
    new TileMesh(ctx, meshAdded);
    frameWithout(tile);
    expect(reportTerrainDrapes).not.toHaveBeenCalled();

    // The outgoing mesh still renders and bakes the shared atlas; the
    // registered mesh, which the frame did not draw, reports it, counted as
    // drawn while the outgoing mesh holds it.
    compositor.cache.isDirty.mockReturnValue(true);
    frame(tile);

    expect(drapeReports(reportTerrainDrapes)).toEqual([
      { bytes: ATLAS_BYTES, drawn: true },
    ]);
  });

  it("charges an already-allocated atlas on construction", () => {
    // The mesh being replaced holds the handle's allocated atlas.
    const { ctx, meshAdded, reportTerrainDrapes } = makeTile({
      atlasAllocated: true,
    });
    const incoming = new TileMesh(ctx, meshAdded);

    frameWithout(incoming);

    expect(drapeReports(reportTerrainDrapes)).toEqual([
      { bytes: ATLAS_BYTES, drawn: true },
    ]);
  });

  it("counts an atlas it has not drawn as undrawn once the replaced mesh is gone", () => {
    const { tile, ctx, meshAdded, reportTerrainDrapes } = makeTile({
      atlasAllocated: true,
    });
    const incoming = new TileMesh(ctx, meshAdded);
    frameWithout(incoming);

    tile.dispose(ctx.tileMapByHandle);
    frameWithout(incoming);

    expect(drapeReports(reportTerrainDrapes)).toEqual([
      { bytes: ATLAS_BYTES, drawn: true },
      { bytes: ATLAS_BYTES, drawn: false },
    ]);
  });
});

describe("TileMesh handle registration", () => {
  it("keeps the replacing mesh registered when the outgoing one is disposed", () => {
    const { tile, ctx, meshAdded } = makeTile();
    // A replacement mesh for the same position-stable handle is constructed
    // before the outgoing one is disposed.
    const incoming = new TileMesh(ctx, meshAdded);

    tile.dispose(ctx.tileMapByHandle);
    expect(ctx.tileMapByHandle.get(1n)).toBe(incoming);

    incoming.dispose(ctx.tileMapByHandle);
    expect(ctx.tileMapByHandle.has(1n)).toBe(false);
  });
});

describe("TileMesh start timing", () => {
  /**
   * The guarantee the drape report's rule for a shared atlas
   * (`TileMesh.drapeCountsAsDrawn`) relies on: a tile mesh's start settles in
   * the microtasks of the task that ran it, so it is no longer in flight at
   * the next animation frame, and the frame whose events replace the mesh
   * tears it down in `JobDispatcher.tick`, before that frame's render; no
   * render then reports a drape while two meshes hold the handle's atlas. The
   * drape exploration (`crates/navara_ecs/src/drape_budget_tests`) defers no
   * teardown past a frame for this reason.
   *
   * The start runs `createMesh` with every step it calls, on a flat tile with
   * no skirt, normals, watermask or draped layer. The test fails when, on the
   * paths these inputs take, the start waits on anything that settles in a
   * later task (a worker, a fetch, a decode, a compile), and when the start
   * fails instead of building the mesh. Paths these inputs do not take are
   * not checked.
   */
  it("tears a replaced mesh down in the tick that replaces it", async () => {
    const scenes = { globe: new Scene() };
    const { tile, ctx } = makeTile({ scenes });
    // The meshes here are the dispatcher's.
    tile.dispose(ctx.tileMapByHandle);
    const setTileMeshPrepared = vi.fn();
    // One flat triangle, as the engine's buffer store hands it over.
    const buffers = new Map<number, Float32Array | Uint32Array>([
      [1, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])],
      [2, new Uint32Array([0, 1, 2])],
      [3, new Float32Array([0, 0, 1, 0, 0, 1])],
    ]);
    Object.assign(ctx, {
      buf: {
        f32: (handle: number) => buffers.get(handle),
        u32: (handle: number) => buffers.get(handle),
      },
      meshes: new Map(),
      loadedTexs: new Map(),
      uniforms: {
        terrainExaggeration: { value: [1, 0] },
        tSkyEnvMap: { value: null },
        water: {
          uniforms: {},
          createWaves: () => ({ waves: {}, set: vi.fn(), dispose: vi.fn() }),
        },
      },
      viewContext: {
        retainGeometryArrays: true,
        applyShadowMaterial: vi.fn(),
        removeShadowMaterial: vi.fn(),
      },
      meshHandler: { setTileMeshPrepared },
    });
    Object.assign(ctx.tileTextureCompositor, {
      // Before the first composite pass picks an atlas.
      acquireOutputs: () => ({ color: null, attr: null, normal: null }),
    });
    const dispatcher = new JobDispatcher();
    dispatcher.register(tileMeshJobHandler(ctx as unknown as EventContext));
    const meshAdded = (ind: number) => ({
      ind,
      gen: 0,
      tile_handle: 1n,
      mesh: {
        aabb: { center: { x: 0, y: 0, z: 0 }, extent: { x: 1, y: 1, z: 1 } },
        vertices: 1,
        indices: 2,
        uvs: 3,
        min_height: 0,
        max_height: 0,
        render_order: 0,
      },
      material: {
        texture_fragments: () => [],
        layerUvTransforms: () => [],
        shows: [],
        colors: [],
        opacities: [],
        isHillshades: [],
        hillshadeExaggeration: 1,
        waveStrength: 0,
        waveDirection: 0,
        flowSpeed: 0,
        waveExaggeration: 1,
      },
      globe: { isGeographicTiling: false, color: 0xffffff, free: vi.fn() },
    });
    const frame = (added: object[], removed: object[]) =>
      ({
        take_mesh_added: () => added,
        take_mesh_removed: () => removed,
        take_mesh_updated: () => [],
      }) as unknown as Events;
    // The microtask checkpoint after the frame's task; no later task runs.
    const checkpoint = async () => {
      for (let i = 0; i < 100 && dispatcher.inFlight() > 0; i++) {
        await Promise.resolve();
      }
    };

    dispatcher.tick(frame([meshAdded(1)], []));
    await checkpoint();
    expect(dispatcher.inFlight()).toBe(0);
    // The start built the mesh: a start that fails settles too, and reports
    // the tile prepared all the same.
    const outgoing = ctx.meshes.get("1_0");
    expect(outgoing).toBeInstanceOf(TileMesh);
    expect(outgoing?.parent).toBe(scenes.globe);
    expect(ctx.tileMapByHandle.get(1n)).toBe(outgoing);
    expect(setTileMeshPrepared).toHaveBeenCalledWith(1n);

    // The next frame's update rebuilt the tile: its tick starts the incoming
    // mesh and tears the one it replaces down, and its render follows in the
    // same task.
    dispatcher.tick(frame([meshAdded(2)], [{ ind: 1, gen: 0 }]));
    expect(ctx.meshes.has("1_0")).toBe(false);
    expect(ctx.tileTextureCompositor.isAtlasShared(1n)).toBe(false);
    await checkpoint();
    expect(ctx.meshes.get("2_0")).toBe(ctx.tileMapByHandle.get(1n));
  });
});

describe("TileMesh shadow casting", () => {
  it("leaves the skirt out of the shadow draw only", () => {
    const { tile } = makeTile();
    tile["terrainIndexCount"] = 6;

    tile["_onBeforeShadow"]();
    expect(tile.geometry.drawRange).toEqual({ start: 0, count: 6 });

    tile["_onAfterShadow"]();
    expect(tile.geometry.drawRange).toEqual({ start: 0, count: Infinity });
  });
});

describe("TileMesh scene placement", () => {
  /** A `mesh_updated` event that shows (`active`) or hides the tile. */
  const changed = (active: boolean) =>
    ({
      globe: { color: 0xffffff, transparent: false, opacity: 1 },
      material: { showMesh: true, texture_fragments: () => [] },
      mesh: { active, fill_quadrants: 0 },
    }) as unknown as Parameters<TileMesh["_update"]>[0];

  /** A tile drawn in the globe scene. Showing a tile also rebinds its
   * material and textures, which these tests leave out. */
  function shownTile(scenes: Pick<Scenes, "globe">): TileMesh {
    const { tile } = makeTile({ scenes });
    Object.assign(tile, {
      ensureCorrectMaterialType: vi.fn(),
      setupTextureFragments: vi.fn(),
      setUniforms: vi.fn(),
      setupTextures: vi.fn(),
    });
    scenes.globe.add(tile);
    tile._update(changed(true));
    return tile;
  }

  it("leaves hidden tiles out of the render's define stamping and matrix update", () => {
    const scenes: Scenes = {
      light: new Group(),
      mrt: new Scene(),
      globe: new Scene(),
      draped: new Scene(),
      opaque: new Scene(),
      transparent: new Scene(),
      skyEnvMap: new Scene(),
    };
    const tiles = Array.from({ length: 1001 }, () => shownTile(scenes));
    for (const tile of tiles.slice(1)) tile._update(changed(false));
    let stamped = 0;
    let updated = 0;
    for (const tile of tiles) {
      const material = tile.material;
      Object.defineProperty(tile, "material", {
        get: () => {
          stamped++;
          return material;
        },
      });
      const update = tile.updateMatrixWorld.bind(tile);
      tile.updateMatrixWorld = (force) => {
        updated++;
        update(force);
      };
    }
    const pass = new CustomRenderPass(
      scenes,
      new PerspectiveCamera(),
      new WebGLRenderTarget(1, 1),
      {} as Globe,
      { buffers: resolveGBufferOptions({ shadow: true }) },
    );

    pass["stampGBufferDefines"]();
    // What three's `renderer.render` does to the scene it draws.
    scenes.globe.updateMatrixWorld();

    expect({ stamped, updated }).toEqual({ stamped: 1, updated: 1 });
  });

  it("keeps a hidden tile under the globe scene, out of what it draws", () => {
    const scenes = { globe: new Scene() };
    const tile = shownTile(scenes);

    tile._update(changed(false));

    const all: unknown[] = [];
    const drawn: unknown[] = [];
    scenes.globe.traverse((o) => all.push(o));
    scenes.globe.traverseVisible((o) => drawn.push(o));
    expect(all).toContain(tile);
    expect(drawn).not.toContain(tile);
    expect(tile.visible).toBe(false);
  });

  // Its first update can come after the render of the frame that built it
  // (once `_init` settles), and a pick render can draw it before the next one:
  // that render must have stamped it.
  it("keeps a new tile hidden in the globe scene until its first update", async () => {
    const scenes = { globe: new Scene() };
    const { tile, ctx } = makeTile({ scenes });
    Object.assign(ctx, {
      meshes: new Map(),
      uniforms: { terrainExaggeration: { value: [1, 0] } },
    });
    Object.assign(tile, {
      installGeometry: () => new Box3(),
      initMaterial: () => new MeshBasicMaterial(),
      setUniforms: vi.fn(),
      setupTextureFragments: vi.fn(),
      setupTextures: vi.fn(),
    });

    const createMesh = tile["createMesh"].bind(tile) as unknown as (
      ...args: unknown[]
    ) => Promise<void>;
    await createMesh(
      "tile",
      { render_order: 0 },
      { texture_fragments: () => [] },
      undefined,
      {},
    );

    expect(tile.parent).toBe(scenes.globe);
    expect(tile.visible).toBe(false);
  });

  it("puts a tile shown again back in the globe scene", () => {
    const scenes = { globe: new Scene() };
    const tile = shownTile(scenes);
    tile._update(changed(false));

    tile._update(changed(true));

    expect(tile.parent).toBe(scenes.globe);
    expect(tile.visible).toBe(true);
  });
});

describe("TileMesh geometry replacement", () => {
  /** Replace the geometry with one that does or does not carry a watermask. */
  function replaceWith(tile: TileMesh, watermask: boolean) {
    const internals = tile as unknown as {
      installGeometry: () => unknown;
    };
    vi.spyOn(internals, "installGeometry").mockImplementation(() => {
      tile.userData.watermask = watermask
        ? {
            data: new Uint8Array(1),
            isUniform: true,
            texture: new DataTexture(),
          }
        : undefined;
      tile.userData.hasNormalAttribute = false;
      return new Box3();
    });
    tile.replaceGeometry(
      {} as unknown as Parameters<TileMesh["replaceGeometry"]>[0],
    );
  }

  it("recompiles and rebakes when a watermask appears", () => {
    const { tile, ctx } = makeTile();
    const version = tile.material.version;

    replaceWith(tile, true);

    expect(tile.material.version).toBeGreaterThan(version);
    expect(ctx.tileTextureCompositor.markDirty).toHaveBeenCalledWith(
      1n,
      "watermask",
    );
  });

  it("rebakes without recompiling when the watermask is replaced", () => {
    const { tile, ctx } = makeTile();
    replaceWith(tile, true);
    const version = tile.material.version;
    vi.mocked(ctx.tileTextureCompositor.markDirty).mockClear();

    replaceWith(tile, true);

    expect(tile.material.version).toBe(version);
    expect(ctx.tileTextureCompositor.markDirty).toHaveBeenCalledWith(
      1n,
      "watermask",
    );
  });

  it("leaves a tile without a watermask alone", () => {
    const { tile, ctx } = makeTile();
    const version = tile.material.version;

    replaceWith(tile, false);

    expect(tile.material.version).toBe(version);
    expect(ctx.tileTextureCompositor.markDirty).not.toHaveBeenCalled();
  });
});

describe("TileMesh composite layers", () => {
  // `raster.opacity` reaches the imagery, elevation heatmap and hillshade
  // slots; `raster.color` only the imagery.
  it("gives every slot kind its layer's raster opacity", () => {
    const { tile } = makeTile();
    const texture = new DataTexture();
    tile.material.userData = {
      shows: { value: [1, 1, 1, 0] },
      textures: { value: [texture, texture, texture, null] },
      opacities: { value: [0.25, 0.5, 0.75, 1] },
      colors: { value: [new Color(1, 0, 0), new Color(0, 1, 0)] },
      isHillshades: { value: [true, false, false, false] },
      isElevationHeatmaps: { value: [false, true, false, false] },
    };

    const { layers } = (
      tile as unknown as {
        buildCompositeLayers(): { layers: CompositeLayer[] };
      }
    ).buildCompositeLayers();

    expect(layers.map((l) => [l.kind, "opacity" in l && l.opacity])).toEqual([
      ["hillshade", 0.25],
      ["elevationHeatmap", 0.5],
      ["raster", 0.75],
    ]);
  });

  it("shades a tile as without the hillshade while its opacity is 0", () => {
    const { tile } = makeTile();
    const shouldUseNormal = (opacity: number) =>
      (
        tile as unknown as {
          shouldUseNormal(mat: object, globe: object): boolean;
        }
      ).shouldUseNormal(
        {
          isHillshades: Uint8Array.of(1),
          opacities: Float32Array.of(opacity),
        },
        {},
      );

    expect(shouldUseNormal(0)).toBe(false);
    expect(shouldUseNormal(0.01)).toBe(true);
  });
});
