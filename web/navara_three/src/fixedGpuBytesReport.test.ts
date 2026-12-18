/**
 * When the view reports its fixed GPU footprint to the memory ledger: a drape
 * bake that creates a bake target the terrain tiles share reaches the ledger
 * at once, not at the periodic resync 120 rendered frames later.
 */
import { BoxGeometry, LinearFilter, Mesh, MeshBasicMaterial } from "three";
import { expect, it, vi } from "vitest";

import { TexturizedSceneByTileCoordinates } from "./scene";
import { createTestTileHandler } from "./test-utils/engine";
import type { TileTextureCompositor } from "./tileTexture/TileTextureCompositor";

// The worker package spins up its pool at module load, which needs Node's
// `os`; these tests never reach it.
vi.mock("@navaramap/worker", () => ({}));

const { default: ThreeView } = await import("./index");

/** The bytes of the view's screen-sized render targets. */
const SCREEN_BYTES = 1000;

/** The renderer methods a drape bake touches. */
function makeRenderer() {
  const renderer = {
    autoClear: true,
    currentTarget: null as unknown,
    getRenderTarget: vi.fn(() => renderer.currentTarget),
    setRenderTarget: vi.fn((t: unknown) => {
      renderer.currentTarget = t;
    }),
    getClearColor: vi.fn().mockImplementation((c) => c),
    getClearAlpha: vi.fn().mockReturnValue(1),
    setClearColor: vi.fn(),
    clear: vi.fn(),
    render: vi.fn(),
  };
  return renderer;
}

it("reports a bake target a drape bake creates before the next periodic resync", async () => {
  const renderer = makeRenderer();
  const scenes = new TexturizedSceneByTileCoordinates(
    renderer as unknown as ConstructorParameters<
      typeof TexturizedSceneByTileCoordinates
    >[0],
  );
  const setFixedGpuBytes = vi.fn();
  const view = Object.create(ThreeView.prototype) as {
    _createTileTextureCompositor(): TileTextureCompositor;
    _reportFixedGpuBytes(): void;
  };
  // Class fields, which `Object.create` leaves out, and what the report and
  // the compositor read.
  Object.assign(view, {
    _disposed: false,
    _options: {},
    _renderer: renderer,
    _texturizedSceneByTileCoordinates: scenes,
    _tileHandler: createTestTileHandler(),
    _core: { setFixedGpuBytes },
    renderPassOrchestrator: { estimateFixedGpuBytes: () => SCREEN_BYTES },
    lastReportedFixedGpuBytes: -1,
    fixedGpuBytesReportScheduled: false,
    fixedGpuBytesResyncPending: false,
    framesSinceFixedGpuBytesReport: 0,
  });
  const compositor = view._createTileTextureCompositor();
  Object.assign(view, { _tileTextureCompositor: compositor });
  view._reportFixedGpuBytes();
  expect(setFixedGpuBytes).toHaveBeenLastCalledWith(SCREEN_BYTES);

  // A layer drapes a tile: its pick bake (no MSAA target) creates the first
  // shared vector bake target.
  scenes.add(
    1n,
    "a",
    new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()),
    0,
  );
  compositor.renderVectorScenes(
    [
      {
        layerId: "a",
        sources: [{ tileHandle: 1n, uvOffset: [0, 0], uvScale: [1, 1] }],
      },
    ],
    {
      maxAnisotropy: 1,
      minFilter: LinearFilter,
      magFilter: LinearFilter,
      useMipmaps: false,
      maxTextures: 8,
    },
    { antialias: false },
  );
  await Promise.resolve();

  expect(setFixedGpuBytes).toHaveBeenLastCalledWith(
    SCREEN_BYTES + compositor.size * compositor.size * 4,
  );
});
