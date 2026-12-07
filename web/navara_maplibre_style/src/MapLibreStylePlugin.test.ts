import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

import { v8, type StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import { initSync } from "@navaramap/engine";
import type ThreeView from "@navaramap/three";
import { Color, type ViewContext } from "@navaramap/three";
import {
  describe,
  it,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
  expect,
} from "vitest";

import { MapLibreStylePlugin } from "./MapLibreStylePlugin";

// Mock @navaramap/core - Plugin is imported from here
vi.mock("@navaramap/core", () => ({
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  Plugin: class Plugin {
    // Empty base class - don't define init() here to avoid shadowing subclass methods
    // Real Plugin class is abstract and subclasses provide their own init()
  },
}));

// Mock @navaramap/three - provides ThreeView default export and elevation decoders
vi.mock("@navaramap/three", async () => {
  // The engine's curves, which transitions.ts reads.
  const { ease } = await import("../../navara_three/src/batchTexture/easing");
  class MockThreeView {
    addSource = vi.fn();
    addLayer = vi.fn();
  }

  // Mock Color class with methods used by MapLibreStylePlugin
  class MockColor {
    // Private storage, like the real Color: JSON.stringify sees nothing.
    #rgb = [0, 0, 0];
    get r() {
      return this.#rgb[0];
    }
    set r(v: number) {
      this.#rgb[0] = v;
    }
    get g() {
      return this.#rgb[1];
    }
    set g(v: number) {
      this.#rgb[1] = v;
    }
    get b() {
      return this.#rgb[2];
    }
    set b(v: number) {
      this.#rgb[2] = v;
    }

    setStyle(_style: string) {
      // Simple parsing for test purposes
      return this;
    }

    setRGB(r: number, g: number, b: number) {
      this.r = r;
      this.g = g;
      this.b = b;
      return this;
    }

    toArray(): [number, number, number] {
      return [...this.#rgb] as [number, number, number];
    }

    clone(): MockColor {
      const copy = new MockColor();
      copy.r = this.r;
      copy.g = this.g;
      copy.b = this.b;
      return copy;
    }

    toHex(): number {
      return (
        (Math.round(this.r * 255) << 16) |
        (Math.round(this.g * 255) << 8) |
        Math.round(this.b * 255)
      );
    }
  }

  return {
    default: MockThreeView,
    Color: MockColor,
    TERRARIUM_ELEVATION_DECODER: () => ({ type: "terrarium" }),
    MAPBOX_ELEVATION_DECODER: () => ({ type: "mapbox" }),
    radianToDegree: (rad: number) => (rad * 180) / Math.PI,
    ease,
  };
});

// Mock TileJsonPlugin with spy methods
const mockTileJsonPluginAddSource = vi
  .fn()
  .mockResolvedValue({ delete: vi.fn() });
const mockTileJsonPluginInit = vi.fn().mockResolvedValue(undefined);
const mockTileJsonPluginDispose = vi.fn();

// Mock @navaramap/three-plugins - TileJsonPlugin is imported from here
vi.mock("@navaramap/three-plugins", () => ({
  TileJsonPlugin: class TileJsonPlugin {
    init = mockTileJsonPluginInit;
    addSource = mockTileJsonPluginAddSource;
    dispose = mockTileJsonPluginDispose;
  },
}));

// Mock ViewContext
const mockViewContext: ViewContext = {} as ViewContext;

// Create mock view
function createMockView(initialZoom = 10): ThreeView {
  const mockGlobe = {
    color: undefined as any,
    opacity: 1,
    transparent: false,
  };

  const mockCamera = {
    zoom: initialZoom,
    fov: 50, // Default FOV
    // The camera's current pose, kept for properties a style omits
    positionGeographic: { lng: 135, lat: 35, height: 1000000 },
    orientation: { heading: 10, pitch: -60, roll: 2 },
    on: vi.fn(),
    off: vi.fn(),
  };

  const view = {
    addSource: vi.fn().mockReturnValue({ delete: vi.fn() }),
    addLayer: vi
      .fn()
      .mockReturnValue({ delete: vi.fn(), on: vi.fn(), forceUpdate: vi.fn() }),
    addFontFamily: vi.fn(),
    on: vi.fn(),
    off: vi.fn(),
    globe: mockGlobe,
    camera: mockCamera,
    getZoomLevel: vi.fn(() => mockCamera.zoom),
    setCamera: vi.fn(),
    zoomLevelToCameraDistance: vi.fn((zoom: number) => {
      // Simple mock: return a distance based on zoom
      // Higher zoom = smaller distance
      return 10000000 / Math.pow(2, zoom);
    }),
  } as unknown as ThreeView;

  return view;
}

/** `value`, failing the test when it is missing. */
function must<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("missing value");
  return value;
}

// Helper to set zoom on mock view (works around readonly constraint)
function setMockZoom(view: ThreeView, zoom: number): void {
  (view.camera as { zoom: number }).zoom = zoom;
}

describe("MapLibreStylePlugin", () => {
  // Initialize WASM once before all tests
  beforeAll(() => {
    const currentDir = dirname(fileURLToPath(import.meta.url));
    const wasmPath = join(
      currentDir,
      "../../wasm/navara_engine/navara_wasm_bg.wasm",
    );
    const wasmBuffer = readFileSync(wasmPath);
    initSync({ module: wasmBuffer });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockTileJsonPluginAddSource.mockClear();
    mockTileJsonPluginInit.mockClear();
    mockTileJsonPluginDispose.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("Initialization", () => {
    it("should initialize successfully with minimal style", async () => {
      const style: StyleSpecification = {
        version: 8,
        name: "test",
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);
    });

    it("should initialize with GeoJSON sources", async () => {
      const style: StyleSpecification = {
        version: 8,
        name: "test",
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);
    });

    it("should initialize with layers", async () => {
      const style: StyleSpecification = {
        version: 8,
        name: "test",
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [
          {
            id: "test-layer",
            type: "fill",
            source: "test",
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify source was added
      expect(view.addSource).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "geojson",
          data: expect.objectContaining({
            type: "FeatureCollection",
          }),
        }),
      );

      // Verify layer was added
      expect(view.addLayer).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "vector",
          source: expect.anything(),
        }),
      );
    });

    // standard: MapLibre Style Spec sources geojson lineMetrics (default false)
    // ref: https://maplibre.org/maplibre-style-spec/sources/#geojson-lineMetrics
    it("passes a geojson source's lineMetrics, off unless the style sets it", async () => {
      const data: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [],
      };
      const style: StyleSpecification = {
        version: 8,
        sources: {
          measured: { type: "geojson", data, lineMetrics: true },
          plain: { type: "geojson", data },
          remote: {
            type: "geojson",
            data: "https://example.com/lines.geojson",
            lineMetrics: true,
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      const added = vi
        .mocked(view.addSource)
        .mock.calls.map(([source]) => source);
      expect(added).toEqual([
        expect.objectContaining({ type: "geojson", data, lineMetrics: true }),
        expect.objectContaining({ type: "geojson", data, lineMetrics: false }),
        expect.objectContaining({
          type: "geojson",
          url: "https://example.com/lines.geojson",
          lineMetrics: true,
        }),
      ]);
    });
  });

  describe("GeoJSON source maxzoom", () => {
    // standard: MapLibre Style Spec sources geojson maxzoom (default 18)
    // ref: https://maplibre.org/maplibre-style-spec/sources/#geojson-maxzoom
    it("passes a geojson source's maxzoom, or the spec's default", async () => {
      const data: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [],
      };
      const style: StyleSpecification = {
        version: 8,
        sources: {
          detailed: { type: "geojson", data, maxzoom: 14.5 },
          plain: { type: "geojson", data },
          remote: {
            type: "geojson",
            data: "https://example.com/lines.geojson",
            maxzoom: 20,
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      const specDefault = v8.source_geojson.maxzoom.default;
      const added = vi
        .mocked(view.addSource)
        .mock.calls.map(([source]) => source);
      expect(added).toEqual([
        { type: "geojson", data, lineMetrics: false, maxZoom: 14.5 },
        { type: "geojson", data, lineMetrics: false, maxZoom: specDefault },
        {
          type: "geojson",
          url: "https://example.com/lines.geojson",
          lineMetrics: false,
          maxZoom: 20,
        },
      ]);
    });
  });

  describe("GeoJSON source buffer", () => {
    // standard: MapLibre Style Spec sources geojson buffer
    // ref: https://maplibre.org/maplibre-style-spec/sources/#geojson-buffer
    it("passes a geojson source's buffer only when the style sets it", async () => {
      const data: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [],
      };
      const style: StyleSpecification = {
        version: 8,
        sources: {
          thin: { type: "geojson", data, buffer: 16 },
          plain: { type: "geojson", data },
          remote: {
            type: "geojson",
            data: "https://example.com/lines.geojson",
            buffer: 0,
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      const maxZoom = v8.source_geojson.maxzoom.default;
      const added = vi
        .mocked(view.addSource)
        .mock.calls.map(([source]) => source);
      // Unset, the source leaves the buffer to Navara's per-layer default.
      expect(added).toStrictEqual([
        { type: "geojson", data, lineMetrics: false, maxZoom, buffer: 16 },
        { type: "geojson", data, lineMetrics: false, maxZoom },
        {
          type: "geojson",
          url: "https://example.com/lines.geojson",
          lineMetrics: false,
          maxZoom,
          buffer: 0,
        },
      ]);
    });
  });

  describe("Background Layer", () => {
    it("should apply background color to globe", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background",
            type: "background",
            paint: { "background-color": "#ff0000" },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();

      // Verify color starts as undefined
      expect(view.globe.color).toBeUndefined();

      await plugin.init(view, mockViewContext);

      // Verify globe color was set to red (#ff0000)
      expect(view.globe.color).toBeDefined();
      const color = view.globe.color as unknown as {
        r: number;
        g: number;
        b: number;
      };
      expect(color.r).toBeCloseTo(1, 1);
      expect(color.g).toBeCloseTo(0, 1);
      expect(color.b).toBeCloseTo(0, 1);
    });

    it("should apply background opacity to globe", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background",
            type: "background",
            paint: {
              "background-color": "#ff0000",
              "background-opacity": 0.5,
            },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify opacity was set
      expect(view.globe.opacity).toBe(0.5);
    });

    it("should apply default background-color (#000000) when only background-opacity is set", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background",
            type: "background",
            paint: {
              // Only opacity, no color specified - should default to black
              "background-opacity": 0.8,
            },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify default black color was applied
      expect(view.globe.color).toBeDefined();
      const color = view.globe.color as unknown as {
        r: number;
        g: number;
        b: number;
      };
      expect(color.r).toBe(0);
      expect(color.g).toBe(0);
      expect(color.b).toBe(0);
      // Verify opacity was also applied
      expect(view.globe.opacity).toBe(0.8);
    });

    it("should select last background layer when multiple exist", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background-1",
            type: "background",
            paint: { "background-opacity": 0.3 },
          },
          {
            id: "background-2",
            type: "background",
            paint: { "background-opacity": 0.7 },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Should use the last layer's opacity
      expect(view.globe.opacity).toBe(0.7);
    });

    it("should respect minzoom and skip layers below threshold", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background-high-zoom",
            type: "background",
            minzoom: 10,
            paint: { "background-opacity": 0.8 },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      // Set camera zoom below minzoom
      const view = createMockView(5);
      await plugin.init(view, mockViewContext);

      // Background layer should not apply (zoom < minzoom)
      // Opacity should remain at default 1
      expect(view.globe.opacity).toBe(1);
    });

    it("should respect maxzoom and skip layers at or above threshold", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background-low-zoom",
            type: "background",
            maxzoom: 10,
            paint: { "background-opacity": 0.3 },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      // Set camera zoom at maxzoom (exclusive)
      const view = createMockView(10);
      await plugin.init(view, mockViewContext);

      // Background layer should not apply (zoom >= maxzoom)
      expect(view.globe.opacity).toBe(1);
    });

    it("should apply background layer within minzoom/maxzoom range", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background-mid-zoom",
            type: "background",
            minzoom: 5,
            maxzoom: 15,
            paint: { "background-opacity": 0.6 },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      // Set camera zoom within range
      const view = createMockView(10);
      await plugin.init(view, mockViewContext);

      // Background layer should apply
      expect(view.globe.opacity).toBe(0.6);
    });

    it("should skip background layers with visibility=none", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "hidden-background",
            type: "background",
            layout: { visibility: "none" },
            paint: { "background-opacity": 0.5 },
          },
          {
            id: "visible-background",
            type: "background",
            paint: { "background-opacity": 0.7 },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Should use the visible layer, not the hidden one
      expect(view.globe.opacity).toBe(0.7);
    });

    it("should skip background layers whose visibility reads a global state of none", async () => {
      const style: StyleSpecification = {
        version: 8,
        state: {
          shown: { default: "visible" },
          hidden: { default: "none" },
        },
        sources: {},
        layers: [
          {
            id: "shown-background",
            type: "background",
            layout: { visibility: ["global-state", "shown"] },
            paint: { "background-opacity": 0.7 },
          },
          {
            id: "hidden-background",
            type: "background",
            layout: { visibility: ["global-state", "hidden"] },
            paint: { "background-opacity": 0.5 },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.globe.opacity).toBe(0.7);
    });

    it("should extract alpha from rgba() color strings", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background",
            type: "background",
            paint: { "background-color": "rgba(255, 0, 0, 0.5)" },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Alpha from rgba should be extracted
      expect(view.globe.opacity).toBe(0.5);
    });

    it("should extract alpha from #RRGGBBAA hex colors", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background",
            type: "background",
            paint: { "background-color": "#ff0000cc" }, // cc = 204/255 ≈ 0.8
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Alpha from #RRGGBBAA should be extracted (approximately 0.8)
      expect(view.globe.opacity).toBeCloseTo(0.8, 1);
    });

    it("should multiply color alpha with background-opacity", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "background",
            type: "background",
            paint: {
              "background-color": "rgba(255, 0, 0, 0.8)", // alpha = 0.8
              "background-opacity": 0.5, // explicit opacity = 0.5
            },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Final opacity should be 0.8 * 0.5 = 0.4
      expect(view.globe.opacity).toBe(0.4);
    });

    it("should update background on zoom changes when crossing minzoom/maxzoom boundaries", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "bg-low-zoom",
            type: "background",
            maxzoom: 8,
            paint: {
              "background-color": "#ff0000", // Red for low zoom
              "background-opacity": 0.3,
            },
          },
          {
            id: "bg-mid-zoom",
            type: "background",
            minzoom: 8,
            maxzoom: 15,
            paint: {
              "background-color": "#00ff00", // Green for mid zoom
              "background-opacity": 0.6,
            },
          },
          {
            id: "bg-high-zoom",
            type: "background",
            minzoom: 15,
            paint: {
              "background-color": "#0000ff", // Blue for high zoom
              "background-opacity": 0.9,
            },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView(5); // Start in low-zoom range
      await plugin.init(view, mockViewContext);

      // Initially should use bg-low-zoom (red, 0.3)
      expect(view.globe.opacity).toBe(0.3);
      let color = view.globe.color as unknown as {
        r: number;
        g: number;
        b: number;
      };
      expect(color.r).toBeCloseTo(1, 1); // Red
      expect(color.g).toBeCloseTo(0, 1);
      expect(color.b).toBeCloseTo(0, 1);

      // Get the move listener
      const moveCall = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      );
      expect(moveCall).toBeDefined();
      const moveListener = moveCall[1];

      // First call to initialize lastZoom
      moveListener();

      // Simulate zoom crossing into mid-zoom range (5 → 10)
      setMockZoom(view, 10);
      moveListener();

      // Should now use bg-mid-zoom (green, 0.6)
      expect(view.globe.opacity).toBe(0.6);
      color = view.globe.color as unknown as {
        r: number;
        g: number;
        b: number;
      };
      expect(color.r).toBeCloseTo(0, 1);
      expect(color.g).toBeCloseTo(1, 1); // Green
      expect(color.b).toBeCloseTo(0, 1);

      // Simulate zoom crossing into high-zoom range (10 → 16)
      setMockZoom(view, 16);
      moveListener();

      // Should now use bg-high-zoom (blue, 0.9)
      expect(view.globe.opacity).toBe(0.9);
      color = view.globe.color as unknown as {
        r: number;
        g: number;
        b: number;
      };
      expect(color.r).toBeCloseTo(0, 1);
      expect(color.g).toBeCloseTo(0, 1);
      expect(color.b).toBeCloseTo(1, 1); // Blue
    });

    // BackgroundHandler-specific tests: zoom-dependency detection and caching
    describe("BackgroundHandler zoom updates and caching", () => {
      it("should not update when background has no zoom dependencies", async () => {
        const style: StyleSpecification = {
          version: 8,
          sources: {},
          layers: [
            {
              id: "bg-static",
              type: "background",
              paint: {
                "background-color": "#ff0000",
                "background-opacity": 0.5,
              },
              // No minzoom/maxzoom, no zoom expressions
            },
          ],
        };

        const plugin = new MapLibreStylePlugin(style);
        const view = createMockView(0);

        // Spy on engine to verify background is not re-evaluated on zoom changes
        const createValueFnSpy = vi.spyOn(
          (plugin as any).engine,
          "createValueFn",
        );

        await plugin.init(view, mockViewContext);
        const initCallCount = createValueFnSpy.mock.calls.length;

        // Get the move listener
        const moveCall = (view.camera.on as any).mock.calls.find(
          (call: any) => call[0] === "move",
        );
        const moveListener = moveCall[1];

        moveListener(); // Initialize lastZoom

        // Simulate zoom changes
        setMockZoom(view, 5);
        moveListener();
        setMockZoom(view, 10);
        moveListener();

        // Engine should not be called again (no zoom dependencies, no re-compilation)
        expect(createValueFnSpy.mock.calls.length).toBe(initCallCount);

        // Verify background color remains correct
        expect(view.globe.opacity).toBe(0.5);
      });

      it("should only update when zoom dependencies exist and cache evaluators", async () => {
        const style: StyleSpecification = {
          version: 8,
          sources: {},
          layers: [
            {
              id: "bg-static",
              type: "background",
              maxzoom: 5,
              paint: { "background-color": "#ff0000" }, // Static, but has maxzoom
            },
            {
              id: "bg-dynamic",
              type: "background",
              minzoom: 5,
              paint: {
                "background-opacity": [
                  "interpolate",
                  ["linear"],
                  ["zoom"],
                  5,
                  0.5,
                  10,
                  1.0,
                ],
              },
            },
          ],
        };

        const plugin = new MapLibreStylePlugin(style);
        const view = createMockView(0);

        // Spy on engine to verify caching
        const createValueFnSpy = vi.spyOn(
          (plugin as any).engine,
          "createValueFn",
        );

        await plugin.init(view, mockViewContext);
        const firstCallCount = createValueFnSpy.mock.calls.length;

        // Get the move listener
        const moveCall = (view.camera.on as any).mock.calls.find(
          (call: any) => call[0] === "move",
        );
        const moveListener = moveCall[1];

        moveListener(); // Initialize lastZoom

        // Zoom within same layer - should reuse cache
        setMockZoom(view, 2);
        moveListener();
        expect(createValueFnSpy.mock.calls.length).toBe(firstCallCount);

        // Cross layer boundary - should recompile
        setMockZoom(view, 8);
        moveListener();
        expect(createValueFnSpy.mock.calls.length).toBeGreaterThan(
          firstCallCount,
        );
        expect(view.globe.opacity).toBeCloseTo(0.8, 1); // Zoom expression evaluated
      });
    });

    // BackgroundHandler-specific tests: no applicable background layer
    it("should restore the view's globe when no layer applies", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [
          {
            id: "bg",
            type: "background",
            minzoom: 5,
            maxzoom: 10,
            paint: { "background-opacity": 0.5 },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView(7); // Within range
      // The view's own globe before the style touches it
      view.globe.color = new Color().setRGB(0.2, 0.4, 0.6);
      await plugin.init(view, mockViewContext);

      expect(view.globe.opacity).toBe(0.5); // Layer applies

      // Get the move listener
      const moveCall = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      );
      const moveListener = moveCall[1];

      moveListener(); // Initialize lastZoom

      // Zoom out of range
      setMockZoom(view, 12);
      moveListener();

      // MapLibre draws no background: the view's own globe comes back
      expect(view.globe.opacity).toBe(1.0);
      expect(view.globe.transparent).toBe(false);
      const color = view.globe.color as unknown as {
        r: number;
        g: number;
        b: number;
      };
      expect(color.r).toBe(0.2);
      expect(color.g).toBe(0.4);
      expect(color.b).toBe(0.6);
    });

    it("should leave the view's globe as is when the style has no background layer", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      view.globe.color = new Color().setRGB(1, 1, 1);
      await plugin.init(view, mockViewContext);

      const color = view.globe.color as unknown as {
        r: number;
        g: number;
        b: number;
      };
      // Not MapLibre's background-color default (#000000)
      expect([color.r, color.g, color.b]).toEqual([1, 1, 1]);
      expect(view.globe.opacity).toBe(1.0);
      expect(view.globe.transparent).toBe(false);
    });
  });

  describe("Zoom Change Detection", () => {
    it("should register multiple event listeners for zoom changes", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify all three event listeners were registered on camera
      expect(view.camera.on).toHaveBeenCalledWith("move", expect.any(Function));
      expect(view.camera.on).toHaveBeenCalledWith(
        "moveend",
        expect.any(Function),
      );
      expect(view.camera.on).toHaveBeenCalledWith(
        "frustumChanged",
        expect.any(Function),
      );
    });
  });

  describe("Camera Initialization", () => {
    it("should set MapLibre FOV and apply camera when style defines center and zoom", async () => {
      const style: StyleSpecification = {
        version: 8,
        center: [139.7, 35.7],
        zoom: 12,
        pitch: 60,
        bearing: 45,
        centerAltitude: 100,
        roll: 5,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style, {
        forceMapLibreFov: true,
      });
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify MapLibre FOV was set (0.6435011087932844 rad ≈ 36.87°)
      expect(view.camera.fov).toBeCloseTo(36.87, 1);

      // Verify setCamera was called with correct parameters
      expect(view.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({
          lng: 139.7,
          lat: 35.7,
          height: 100, // centerAltitude
          distance: expect.any(Number), // from zoomToCameraDistance
          heading: 45, // bearing → heading
          pitch: -30, // pitch 60 → Navara pitch -30
          roll: 5,
        }),
      );
    });

    it("should use Navara's default FOV when forceMapLibreFov is not set", async () => {
      const style: StyleSpecification = {
        version: 8,
        center: [100, 50],
        zoom: 5,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // FOV should not be changed (remains at mock default of 50)
      expect(view.camera.fov).toBe(50);

      // setCamera should still be called
      expect(view.setCamera).toHaveBeenCalled();
    });

    it("should keep the current orientation for omitted bearing, pitch, and roll", async () => {
      const style: StyleSpecification = {
        version: 8,
        center: [100, 50],
        zoom: 5,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({
          lng: 100,
          lat: 50,
          height: 0, // default centerAltitude
          heading: 10,
          pitch: -60,
          roll: 2,
        }),
      );
    });

    it("should keep the current center when only zoom is set", async () => {
      const style: StyleSpecification = {
        version: 8,
        zoom: 12,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({ lng: 135, lat: 35 }),
      );
      expect(view.zoomLevelToCameraDistance).toHaveBeenCalledWith(
        12,
        35,
        512,
        undefined,
      );
    });

    it("should keep the current zoom when only center is set", async () => {
      const style: StyleSpecification = {
        version: 8,
        center: [139.7, 35.7],
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView(7);
      await plugin.init(view, mockViewContext);

      expect(view.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({ lng: 139.7, lat: 35.7 }),
      );
      expect(view.zoomLevelToCameraDistance).toHaveBeenCalledWith(
        7,
        35.7,
        512,
        undefined,
      );
    });

    it("should apply pitch and bearing without center or zoom", async () => {
      const style: StyleSpecification = {
        version: 8,
        pitch: 60,
        bearing: 45,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView(7);
      await plugin.init(view, mockViewContext);

      expect(view.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({
          lng: 135,
          lat: 35,
          heading: 45,
          pitch: -30,
          roll: 2,
        }),
      );
      expect(view.zoomLevelToCameraDistance).toHaveBeenCalledWith(
        7,
        35,
        512,
        undefined,
      );
    });

    it("should keep the application's camera when the style sets no camera property", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.setCamera).not.toHaveBeenCalled();
    });

    it("should force MapLibre FOV even when the style sets no camera property", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style, {
        forceMapLibreFov: true,
      });
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.camera.fov).toBeCloseTo(36.87, 1);
      expect(view.setCamera).not.toHaveBeenCalled();
    });

    it("should pass MapLibre FOV to the zoom conversion for a partial camera", async () => {
      const style: StyleSpecification = {
        version: 8,
        zoom: 12,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style, {
        forceMapLibreFov: true,
      });
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.camera.fov).toBeCloseTo(36.87, 1);
      expect(view.zoomLevelToCameraDistance).toHaveBeenCalledWith(
        12,
        35,
        512,
        0.6435011087932844,
      );
    });

    it("should register frustumChanged listener when camera not ready", async () => {
      const style: StyleSpecification = {
        version: 8,
        center: [139.7, 35.7],
        zoom: 12,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      // Mock view where getZoomLevel returns undefined (camera not ready)
      const view = createMockView();
      (view.getZoomLevel as any).mockReturnValue(undefined);

      await plugin.init(view, mockViewContext);

      // Verify frustumChanged listener was registered
      expect(view.camera.on).toHaveBeenCalledWith(
        "frustumChanged",
        expect.any(Function),
      );
    });

    it("should apply camera when frustumChanged fires and camera becomes ready", async () => {
      const style: StyleSpecification = {
        version: 8,
        center: [139.7, 35.7],
        zoom: 12,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();

      // Start with camera not ready
      (view.getZoomLevel as any).mockReturnValue(undefined);

      await plugin.init(view, mockViewContext);
      expect(view.setCamera).not.toHaveBeenCalled();

      // Get all frustumChanged listeners (there are two: camera ready + zoom change)
      const onMock = view.camera.on as any;
      const frustumChangedCalls = onMock.mock.calls.filter(
        (call: any) => call[0] === "frustumChanged",
      );
      expect(frustumChangedCalls.length).toBeGreaterThanOrEqual(1);

      // Camera becomes ready
      (view.getZoomLevel as any).mockReturnValue(12);

      // Invoke all frustumChanged listeners to trigger camera ready
      frustumChangedCalls.forEach((call: any) => call[1]());

      // Now setCamera should have been called
      expect(view.setCamera).toHaveBeenCalled();

      // Verify that off was called for frustumChanged (the camera ready listener removed itself)
      const offMock = view.camera.off as any;
      const offCalls = offMock.mock.calls;
      const frustumOffCall = offCalls.find(
        (call: any) => call[0] === "frustumChanged",
      );
      expect(frustumOffCall).toBeDefined();
      // Verify it's one of the registered listeners
      const removedListener = frustumOffCall[1];
      const wasRegistered = frustumChangedCalls.some(
        (call: any) => call[1] === removedListener,
      );
      expect(wasRegistered).toBe(true);
    });

    it("should clean up frustumChanged listener on dispose", async () => {
      const style: StyleSpecification = {
        version: 8,
        center: [139.7, 35.7],
        zoom: 12,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      (view.getZoomLevel as any).mockReturnValue(undefined);

      await plugin.init(view, mockViewContext);

      // Get the registered listener
      const frustumChangedCalls = (view.camera.on as any).mock.calls.filter(
        (call: any) => call[0] === "frustumChanged",
      );
      expect(frustumChangedCalls).toHaveLength(2);
      const listener = frustumChangedCalls[1][1];

      plugin.dispose();

      // Verify listener was removed
      expect(view.camera.off).toHaveBeenCalledWith("frustumChanged", listener);
    });

    it("should convert pitch correctly for different angles", async () => {
      // Test pitch=0 (straight down)
      const style0: StyleSpecification = {
        version: 8,
        center: [0, 0],
        zoom: 5,
        pitch: 0,
        sources: {},
        layers: [],
      };

      const plugin0 = new MapLibreStylePlugin(style0);
      const view0 = createMockView();
      await plugin0.init(view0, mockViewContext);

      expect(view0.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({ pitch: -90 }),
      );

      // Test pitch=45
      const style45: StyleSpecification = {
        version: 8,
        center: [0, 0],
        zoom: 5,
        pitch: 45,
        sources: {},
        layers: [],
      };

      const plugin45 = new MapLibreStylePlugin(style45);
      const view45 = createMockView();
      await plugin45.init(view45, mockViewContext);

      expect(view45.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({ pitch: -45 }),
      );

      // Test pitch=90 (horizontal)
      const style90: StyleSpecification = {
        version: 8,
        center: [0, 0],
        zoom: 5,
        pitch: 90,
        sources: {},
        layers: [],
      };

      const plugin90 = new MapLibreStylePlugin(style90);
      const view90 = createMockView();
      await plugin90.init(view90, mockViewContext);

      expect(view90.setCamera).toHaveBeenCalledWith(
        expect.objectContaining({ pitch: 0 }),
      );
    });
  });

  describe("Source Creation", () => {
    it("should call tileJsonPlugin.addSource for TileJSON url sources", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "vector-source": {
            type: "vector",
            url: "https://example.com/tiles.json",
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify TileJsonPlugin.addSource was called with url
      expect(mockTileJsonPluginAddSource).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://example.com/tiles.json",
          id: "vector-source",
          type: "vector-tile",
        }),
      );
    });

    it("should call view.addSource for direct tiles array sources", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "vector-source": {
            type: "vector",
            tiles: ["https://example.com/{z}/{x}/{y}.pbf"],
            minzoom: 5,
            maxzoom: 14,
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify view.addSource was called with correct parameters including zoom limits
      expect(view.addSource).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "vector-source",
          type: "vector-tile",
          url: "https://example.com/{z}/{x}/{y}.pbf",
          minZoom: 5,
          maxZoom: 14,
        }),
      );
    });

    it("should call tileJsonPlugin.addSource for raster TileJSON url sources", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "raster-source": {
            type: "raster",
            url: "https://example.com/raster-tiles.json",
            minzoom: 0,
            maxzoom: 18,
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Verify TileJsonPlugin.addSource was called with correct type and url
      expect(mockTileJsonPluginAddSource).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://example.com/raster-tiles.json",
          id: "raster-source",
          type: "raster-tile",
          minzoom: 0,
          maxzoom: 18,
        }),
      );
    });

    it("should pass scheme tms to a raster source with a tiles array", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "raster-source": {
            type: "raster",
            tiles: ["https://example.com/{z}/{x}/{y}.png"],
            scheme: "tms",
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.addSource).toHaveBeenCalledWith(
        expect.objectContaining({ type: "raster-tile", tms: true }),
      );
    });

    it("should not set tms for a raster source with the default scheme", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "raster-source": {
            type: "raster",
            tiles: ["https://example.com/{z}/{x}/{y}.png"],
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.addSource).toHaveBeenCalledWith(
        expect.not.objectContaining({ tms: true }),
      );
    });

    it("should pass scheme to TileJsonPlugin for a raster url source", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "raster-source": {
            type: "raster",
            url: "https://example.com/raster-tiles.json",
            scheme: "tms",
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(mockTileJsonPluginAddSource).toHaveBeenCalledWith(
        expect.objectContaining({ type: "raster-tile", scheme: "tms" }),
      );
    });

    it("should not pass scheme for a vector source", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "vector-source": {
            type: "vector",
            tiles: ["https://example.com/{z}/{x}/{y}.pbf"],
            scheme: "tms",
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.addSource).toHaveBeenCalledWith(
        expect.not.objectContaining({ tms: true }),
      );
    });

    it("should call tileJsonPlugin.addSource for raster-dem TileJSON url sources", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "dem-source": {
            type: "raster-dem",
            url: "https://example.com/dem-tiles.json",
            encoding: "terrarium",
            minzoom: 0,
            maxzoom: 15,
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(mockTileJsonPluginAddSource).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "https://example.com/dem-tiles.json",
          id: "dem-source",
          type: "raster-dem",
          encoding: "terrarium",
          minzoom: 0,
          maxzoom: 15,
        }),
      );
    });

    it("should accept terrarium and mapbox encodings for raster-dem", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "dem-terrarium": {
            type: "raster-dem",
            tiles: ["https://example.com/{z}/{x}/{y}.png"],
            encoding: "terrarium",
          },
          "dem-mapbox": {
            type: "raster-dem",
            tiles: ["https://example.com/{z}/{x}/{y}.png"],
            encoding: "mapbox",
          },
        },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Both sources should be added
      expect(view.addSource).toHaveBeenCalledTimes(2);
    });
  });

  describe("Terrain", () => {
    const demSources: StyleSpecification["sources"] = {
      dem: {
        type: "raster-dem",
        tiles: ["https://example.com/{z}/{x}/{y}.png"],
        encoding: "terrarium",
      },
    };

    it("should pass terrain exaggeration to the terrain layer", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: demSources,
        terrain: { source: "dem", exaggeration: 0.45 },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.addLayer).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "terrain",
          terrain: { exaggeration: 0.45 },
        }),
      );
    });

    it("should default terrain exaggeration to 1", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: demSources,
        terrain: { source: "dem" },
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.addLayer).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "terrain",
          terrain: { exaggeration: 1 },
        }),
      );
    });

    describe("camera center on the terrain", () => {
      const terrainStyle = (
        extra: Partial<StyleSpecification> = {},
      ): StyleSpecification => ({
        version: 8,
        sources: demSources,
        terrain: { source: "dem", exaggeration: 2 },
        center: [35.38, 31.55],
        zoom: 16,
        layers: [],
        ...extra,
      });

      function viewSampling(
        sample: ThreeView["sampleTerrainMostDetailed"],
      ): ThreeView {
        const view = createMockView();
        (
          view as { sampleTerrainMostDetailed: unknown }
        ).sampleTerrainMostDetailed = vi.fn(sample);
        return view;
      }

      type Sampled = Awaited<
        ReturnType<ThreeView["sampleTerrainMostDetailed"]>
      >;
      const sampled: Sampled = [
        { lng: 35.38, lat: 31.55, height: 1600, level: 12 },
      ];

      /** A view whose sampling stays pending until the test settles it. */
      function viewSamplingLater() {
        let settle!: {
          resolve: (v: Sampled) => void;
          reject: (e: Error) => void;
        };
        let signal: AbortSignal | undefined;
        const view = viewSampling(
          (_source, _positions, options) =>
            new Promise((resolve, reject) => {
              settle = { resolve, reject };
              signal = options?.signal;
            }),
        );
        return { view, settle: () => settle, signal: () => signal };
      }

      /** Calls the camera listeners the plugin registered for `event`. */
      function emitCamera(view: ThreeView, event: string) {
        for (const [name, listener] of vi.mocked(view.camera.on).mock.calls) {
          if (name === event) (listener as () => void)();
        }
      }

      const flush = () => new Promise((r) => setTimeout(r, 0));

      it("should set the camera at sea level, then center it on the sampled terrain height", async () => {
        const view = viewSampling(async () => sampled);
        const plugin = new MapLibreStylePlugin(terrainStyle());
        await plugin.init(view, mockViewContext);

        await vi.waitFor(() => expect(view.setCamera).toHaveBeenCalledTimes(2));
        expect(view.setCamera).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ lng: 35.38, lat: 31.55, height: 0 }),
        );
        expect(view.setCamera).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ lng: 35.38, lat: 31.55, height: 1600 }),
        );
        // Sampled from the terrain's source, at the style center.
        const demSource = vi.mocked(view.addSource).mock.results[0]?.value;
        expect(view.sampleTerrainMostDetailed).toHaveBeenCalledWith(
          demSource,
          [{ lng: 35.38, lat: 31.55 }],
          { signal: expect.any(AbortSignal) },
        );
      });

      it("should keep an explicit centerAltitude without sampling", async () => {
        const view = viewSampling(async () => []);
        const plugin = new MapLibreStylePlugin(
          terrainStyle({ centerAltitude: 50 }),
        );
        await plugin.init(view, mockViewContext);

        expect(view.sampleTerrainMostDetailed).not.toHaveBeenCalled();
        expect(view.setCamera).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ height: 50 }),
        );
      });

      it("should stay at sea level when no DEM tile covers the center", async () => {
        const view = viewSampling(async () => [
          { lng: 35.38, lat: 31.55, height: undefined, level: undefined },
        ]);
        const plugin = new MapLibreStylePlugin(terrainStyle());
        await plugin.init(view, mockViewContext);
        await flush();

        expect(view.setCamera).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ height: 0 }),
        );
      });

      it("should stay at sea level and warn when sampling fails", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const view = viewSampling(async () => {
          throw new Error("network");
        });
        const plugin = new MapLibreStylePlugin(terrainStyle());
        await plugin.init(view, mockViewContext);
        await flush();

        expect(view.setCamera).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ height: 0 }),
        );
        expect(warn).toHaveBeenCalled();
      });

      it("should cancel the sampling and not move the camera when disposed", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { view, settle, signal } = viewSamplingLater();
        const plugin = new MapLibreStylePlugin(terrainStyle());
        await plugin.init(view, mockViewContext);
        expect(view.setCamera).toHaveBeenCalledOnce();

        plugin.dispose();
        expect(signal()?.aborted).toBe(true);
        settle().reject(new DOMException("aborted", "AbortError"));
        await flush();

        expect(view.setCamera).toHaveBeenCalledOnce();
        expect(warn).not.toHaveBeenCalled();
      });

      it("should cancel the sampling and not move the camera when re-initialized on the same view", async () => {
        const { view, settle, signal } = viewSamplingLater();
        const plugin = new MapLibreStylePlugin(terrainStyle());
        await plugin.init(view, mockViewContext);
        const first = settle();
        const firstSignal = signal();

        plugin.dispose();
        await plugin.init(view, mockViewContext);
        vi.mocked(view.setCamera).mockClear();
        first.resolve(sampled);
        await flush();

        expect(firstSignal?.aborted).toBe(true);
        expect(view.setCamera).not.toHaveBeenCalledWith(
          expect.objectContaining({ height: 1600 }),
        );
      });

      it("should not move the camera once the user or the app has moved it", async () => {
        const { view, settle, signal } = viewSamplingLater();
        const plugin = new MapLibreStylePlugin(terrainStyle());
        await plugin.init(view, mockViewContext);

        // The sea-level setCamera taking effect, then a drag.
        emitCamera(view, "move");
        emitCamera(view, "moveend");
        emitCamera(view, "move");
        expect(signal()?.aborted).toBe(true);
        settle().resolve(sampled);
        await flush();

        expect(view.setCamera).toHaveBeenCalledOnce();
      });

      it("should not count its own sea-level setCamera as a move", async () => {
        const { view, settle, signal } = viewSamplingLater();
        const plugin = new MapLibreStylePlugin(terrainStyle());
        await plugin.init(view, mockViewContext);

        emitCamera(view, "move");
        emitCamera(view, "moveend");
        expect(signal()?.aborted).toBe(false);
        settle().resolve(sampled);
        await flush();

        expect(view.setCamera).toHaveBeenLastCalledWith(
          expect.objectContaining({ height: 1600 }),
        );
        expect(view.setCamera).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe("Zoom Re-evaluation", () => {
    it("should call forceUpdate on zoom-dependent layers when zoom changes", async () => {
      const mockLayer = {
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
      };

      const style: StyleSpecification = {
        version: 8,
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [
          {
            id: "zoom-dependent-layer",
            type: "fill",
            source: "test",
            paint: {
              // Zoom-dependent expression
              "fill-color": [
                "interpolate",
                ["linear"],
                ["zoom"],
                5,
                "#ff0000",
                10,
                "#00ff00",
              ],
            },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      view.addLayer = vi.fn().mockReturnValue(mockLayer);

      await plugin.init(view, mockViewContext);

      // Get the move listener
      const moveCall = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      );
      expect(moveCall).toBeDefined();
      const moveListener = moveCall[1];

      // First call initializes lastZoom with current zoom
      moveListener();

      // Simulate zoom change beyond threshold
      setMockZoom(view, 15); // Changed from initial 10 by > 0.5
      moveListener();

      // forceUpdate should be called on the zoom-dependent layer
      expect(mockLayer.forceUpdate).toHaveBeenCalled();
    });

    it("should not call forceUpdate on layers without zoom-dependent expressions", async () => {
      const mockLayer = {
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
      };

      const style: StyleSpecification = {
        version: 8,
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [
          {
            id: "constant-layer",
            type: "fill",
            source: "test",
            paint: {
              // Constant color (no zoom dependency)
              "fill-color": "#ff0000",
            },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      view.addLayer = vi.fn().mockReturnValue(mockLayer);

      await plugin.init(view, mockViewContext);

      // Get the move listener
      const moveCall = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      );
      const moveListener = moveCall[1];

      // Simulate zoom change
      setMockZoom(view, 15);
      moveListener();

      // forceUpdate should NOT be called for constant layers
      expect(mockLayer.forceUpdate).not.toHaveBeenCalled();
    });

    it("re-evaluates a layer with only minzoom/maxzoom when the zoom crosses its range", async () => {
      const mockLayer = {
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
      };
      const plugin = new MapLibreStylePlugin({
        version: 8,
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [
          {
            id: "ranged",
            type: "fill",
            source: "test",
            minzoom: 5,
            maxzoom: 10,
            paint: { "fill-color": "#ff0000" },
          },
        ],
      });
      const view = createMockView(3);
      view.addLayer = vi.fn().mockReturnValue(mockLayer);

      await plugin.init(view, mockViewContext);
      const moveListener = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      )[1];

      // First valid zoom: features may have been evaluated at zoom 0.
      moveListener();
      expect(mockLayer.forceUpdate).toHaveBeenCalledTimes(1);

      // Below the range: nothing to re-evaluate.
      setMockZoom(view, 4);
      moveListener();
      expect(mockLayer.forceUpdate).toHaveBeenCalledTimes(1);

      // Into the range (minzoom is inclusive).
      setMockZoom(view, 5);
      moveListener();
      expect(mockLayer.forceUpdate).toHaveBeenCalledTimes(2);

      // Inside the range.
      setMockZoom(view, 7);
      moveListener();
      setMockZoom(view, 9.5);
      moveListener();
      expect(mockLayer.forceUpdate).toHaveBeenCalledTimes(2);

      // Out of the range (maxzoom is exclusive).
      setMockZoom(view, 10);
      moveListener();
      expect(mockLayer.forceUpdate).toHaveBeenCalledTimes(3);
    });

    const symbolStyle = (
      layout: Record<string, unknown>,
    ): StyleSpecification => ({
      version: 8,
      sources: {
        test: {
          type: "geojson",
          data: { type: "FeatureCollection", features: [] },
        },
      },
      layers: [
        {
          id: "icons",
          type: "symbol",
          source: "test",
          layout: { "icon-image": "marker", ...layout },
        } as StyleSpecification["layers"][number],
      ],
    });

    it("updates a symbol layer's materials when a zoom step is crossed", async () => {
      const mockLayer = {
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
        update: vi.fn(),
      };
      const plugin = new MapLibreStylePlugin(
        symbolStyle({
          "icon-pitch-alignment": ["step", ["zoom"], "viewport", 14, "map"],
        }),
      );
      const view = createMockView(10);
      view.addLayer = vi.fn().mockReturnValue(mockLayer);

      await plugin.init(view, mockViewContext);

      // Built at the current zoom.
      expect(
        (view.addLayer as any).mock.calls[0][0].billboard.billboardFacing,
      ).toBe("upright");

      const moveListener = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      )[1];
      moveListener();
      setMockZoom(view, 12);
      moveListener();
      expect(mockLayer.update).not.toHaveBeenCalled();

      setMockZoom(view, 15);
      moveListener();
      expect(mockLayer.update).toHaveBeenCalledTimes(1);
      expect(mockLayer.update.mock.calls[0][0].billboard.billboardFacing).toBe(
        "flat",
      );

      // Same materials past the step: no further update.
      setMockZoom(view, 16);
      moveListener();
      expect(mockLayer.update).toHaveBeenCalledTimes(1);
    });

    it("updates a symbol layer when only its line height crosses a zoom step", async () => {
      const mockLayer = {
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
        update: vi.fn(),
      };
      const plugin = new MapLibreStylePlugin({
        version: 8,
        "font-faces": { Test: "https://example.com/test.woff2" },
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [
          {
            id: "labels",
            type: "symbol",
            source: "test",
            layout: {
              "text-field": "{name}",
              "text-font": ["Test"],
              "text-line-height": ["step", ["zoom"], 1.2, 14, 1.5],
            },
          },
        ],
      } as StyleSpecification);
      const view = createMockView(10);
      view.addLayer = vi.fn().mockReturnValue(mockLayer);

      await plugin.init(view, mockViewContext);
      expect((view.addLayer as any).mock.calls[0][0].text).toBeDefined();

      const moveListener = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      )[1];
      moveListener();
      setMockZoom(view, 15);
      moveListener();

      expect(mockLayer.update).toHaveBeenCalledTimes(1);
    });

    it("re-evaluates features without a layer update when only the halo follows zoom", async () => {
      const mockLayer = {
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
        update: vi.fn(),
      };
      const plugin = new MapLibreStylePlugin({
        version: 8,
        "font-faces": { Test: "https://example.com/test.woff2" },
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [
          {
            id: "labels",
            type: "symbol",
            source: "test",
            layout: { "text-field": "{name}", "text-font": ["Test"] },
            paint: {
              "text-halo-color": ["step", ["zoom"], "#ffffff", 14, "#ffdc00"],
            },
          },
        ],
      } as StyleSpecification);
      const view = createMockView(10);
      view.addLayer = vi.fn().mockReturnValue(mockLayer);

      await plugin.init(view, mockViewContext);
      const moveListener = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      )[1];
      moveListener();
      expect(mockLayer.forceUpdate).toHaveBeenCalledTimes(1);

      setMockZoom(view, 15);
      moveListener();

      expect(mockLayer.forceUpdate).toHaveBeenCalledTimes(2);
      expect(mockLayer.update).not.toHaveBeenCalled();
    });

    it("does not update symbol layers whose layer-level properties are constant", async () => {
      const mockLayer = {
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
        update: vi.fn(),
      };
      const plugin = new MapLibreStylePlugin(
        symbolStyle({
          "icon-pitch-alignment": "map",
          "icon-size": ["interpolate", ["linear"], ["zoom"], 10, 1, 16, 2],
        }),
      );
      const view = createMockView(10);
      view.addLayer = vi.fn().mockReturnValue(mockLayer);

      await plugin.init(view, mockViewContext);

      const moveListener = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      )[1];
      moveListener();
      setMockZoom(view, 15);
      moveListener();

      // icon-size is evaluated per feature, not through layer.update().
      expect(mockLayer.forceUpdate).toHaveBeenCalled();
      expect(mockLayer.update).not.toHaveBeenCalled();
    });
  });

  describe("Cleanup", () => {
    it("should remove zoom listeners on dispose", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {},
        layers: [],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Capture the exact listener functions registered
      const onCalls = (view.camera.on as any).mock.calls;
      const moveListener = onCalls.find((call: any) => call[0] === "move")?.[1];
      const moveendListener = onCalls.find(
        (call: any) => call[0] === "moveend",
      )?.[1];
      const frustumListener = onCalls.find(
        (call: any) => call[0] === "frustumChanged",
      )?.[1];

      plugin.dispose();

      // Verify the exact same function references were removed
      expect(view.camera.off).toHaveBeenCalledWith("move", moveListener);
      expect(view.camera.off).toHaveBeenCalledWith("moveend", moveendListener);
      expect(view.camera.off).toHaveBeenCalledWith(
        "frustumChanged",
        frustumListener,
      );
    });

    it("should dispose child TileJsonPlugin to prevent memory leaks", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "raster-tiles": {
            type: "raster",
            tiles: ["https://example.com/{z}/{x}/{y}.png"],
            tileSize: 256,
          },
        },
        layers: [
          {
            id: "raster-layer",
            type: "raster",
            source: "raster-tiles",
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Clear previous calls
      mockTileJsonPluginDispose.mockClear();

      // Dispose the plugin
      plugin.dispose();

      // Verify TileJsonPlugin.dispose() was called
      expect(mockTileJsonPluginDispose).toHaveBeenCalledTimes(1);
    });
  });

  describe("layout.visibility", () => {
    it("should skip layers with visibility: none", async () => {
      const style: StyleSpecification = {
        version: 8,
        sources: {
          "vector-source": {
            type: "vector",
            tiles: ["https://example.com/{z}/{x}/{y}.mvt"],
          },
        },
        layers: [
          {
            id: "visible-layer",
            type: "fill",
            source: "vector-source",
            "source-layer": "layer1",
            layout: {
              visibility: "visible",
            },
          },
          {
            id: "hidden-layer",
            type: "fill",
            source: "vector-source",
            "source-layer": "layer2",
            layout: {
              visibility: "none",
            },
          },
          {
            id: "default-visibility-layer",
            type: "fill",
            source: "vector-source",
            "source-layer": "layer3",
            // No layout.visibility specified (defaults to "visible")
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      // Should add only 2 layers: visible-layer and default-visibility-layer
      // hidden-layer (visibility: "none") should be skipped entirely
      expect(view.addLayer).toHaveBeenCalledTimes(2);
    });

    it("should skip layers whose visibility reads a global state of none", async () => {
      const style: StyleSpecification = {
        version: 8,
        state: {
          shown: { default: "visible" },
          hidden: { default: "none" },
        },
        sources: {
          "vector-source": {
            type: "vector",
            tiles: ["https://example.com/{z}/{x}/{y}.mvt"],
          },
        },
        layers: [
          {
            id: "shown-layer",
            type: "fill",
            source: "vector-source",
            "source-layer": "layer1",
            layout: { visibility: ["global-state", "shown"] },
          },
          {
            id: "hidden-layer",
            type: "fill",
            source: "vector-source",
            "source-layer": "layer2",
            layout: { visibility: ["global-state", "hidden"] },
          },
          {
            id: "undeclared-state-layer",
            type: "fill",
            source: "vector-source",
            "source-layer": "layer3",
            // An undeclared key reads as null, so the layer takes the
            // default visibility, "visible".
            layout: { visibility: ["global-state", "missing"] },
          },
        ],
      };

      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      await plugin.init(view, mockViewContext);

      expect(view.addLayer).toHaveBeenCalledTimes(2);
    });
  });

  describe("text-font", () => {
    const fontOf = async (textFont: unknown) => {
      const plugin = new MapLibreStylePlugin({
        version: 8,
        state: { font: { default: "second" } },
        "font-faces": {
          First: "https://example.com/first.woff2",
          Second: "https://example.com/second.woff2",
        },
        sources: {
          test: {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          },
        },
        layers: [
          {
            id: "labels",
            type: "symbol",
            source: "test",
            layout: {
              "text-field": "{name}",
              "text-font": textFont as string[],
            },
          },
        ],
      } as StyleSpecification);
      const view = createMockView();
      await plugin.init(view, mockViewContext);
      return (view.addLayer as any).mock.calls[0][0].text.font;
    };

    it("uses the first available font of a text-font chosen by the global state", async () => {
      // MapLibre requires the outputs of a text-font expression to be literals.
      expect(
        await fontOf([
          "match",
          ["global-state", "font"],
          "second",
          ["literal", ["Missing", "Second"]],
          ["literal", ["First"]],
        ]),
      ).toBe("Second");
    });

    it("falls back to the first font for a text-font that reads the feature", async () => {
      expect(
        await fontOf([
          "case",
          ["get", "bold"],
          ["literal", ["Second"]],
          ["literal", ["Second"]],
        ]),
      ).toBe("First");
    });
  });

  describe("setPaintProperty", () => {
    type Evaluated = Record<string, unknown> & {
      transition?: Record<string, Record<string, unknown>>;
    };
    type MockLayer = {
      delete: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      forceUpdate: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };

    let now = 0;
    beforeEach(() => {
      now = 1000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
    });

    const source: StyleSpecification["sources"][string] = {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    };

    async function setup(
      layers: StyleSpecification["layers"],
      root: Partial<StyleSpecification> = {},
    ) {
      const style: StyleSpecification = {
        version: 8,
        sources: { test: source },
        layers,
        ...root,
      };
      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      const created = new Map<string, MockLayer>();
      let index = 0;
      view.addLayer = vi.fn().mockImplementation(() => {
        const layer: MockLayer = {
          delete: vi.fn(),
          on: vi.fn(),
          forceUpdate: vi.fn(),
          update: vi.fn(),
        };
        created.set(layers[index++].id, layer);
        return layer;
      });
      await plugin.init(view, mockViewContext);
      const evaluate = (
        id: string,
        properties: Record<string, unknown> = {},
      ): Evaluated => {
        const layer = must(created.get(id));
        const handler = must(
          layer.on.mock.calls.find((call) => call[0] === "featureUpdated"),
        )[1] as (event: unknown) => void;
        let result: Evaluated | undefined;
        handler({
          evaluator: {
            evaluate: (fn: (info: unknown) => Evaluated) => {
              result = fn({
                properties,
                featureId: 1,
                meshGeomType: "polygon",
              });
            },
          },
        });
        return must(result);
      };
      const moveListener = (view.camera.on as any).mock.calls.find(
        (call: any) => call[0] === "move",
      )[1] as () => void;
      return { plugin, view, layers: created, evaluate, moveListener };
    }

    const fill = (paint: Record<string, unknown>) =>
      ({ id: "parks", type: "fill", source: "test", paint }) as never;

    // A style without runtime changes evaluates as before.
    it("passes no transition before a paint property changes", async () => {
      const { evaluate } = await setup([fill({ "fill-color": "#ff0000" })], {
        transition: { duration: 500, delay: 0 },
      });
      expect(evaluate("parks").transition).toBeUndefined();
    });

    // standard: MapLibre Style Spec root transition (a runtime change blends over the default 300 ms with cubic-in-out)
    // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L277-L328
    it("blends a changed color from the value shown, on the change's timeline", async () => {
      const { plugin, layers, evaluate } = await setup([
        fill({ "fill-color": "#ff0000" }),
      ]);
      plugin.setPaintProperty("parks", "fill-color", "#0000ff");
      expect(must(layers.get("parks")).forceUpdate).toHaveBeenCalledTimes(1);

      const first = evaluate("parks");
      expect(first.color).toMatchObject({ r: 0, g: 0, b: 1 });
      expect(first.transition?.color).toMatchObject({
        duration: 300,
        delay: 0,
        easing: "cubic-in-out",
        from: { r: 1, g: 0, b: 0 },
      });
      // A feature evaluated later (a new tile, a zoom step) is placed on the
      // same timeline.
      now = 1150;
      expect(evaluate("parks").transition?.color).toMatchObject({
        duration: 300,
        delay: -150,
      });
      // The opacity does not change, so it does not transition.
      expect(first.transition?.opacity).toBeUndefined();
      now = 1300;
      expect(evaluate("parks").transition).toBeUndefined();
    });

    // standard: MapLibre Style Spec root transition / `*-transition`
    // ref: https://maplibre.org/maplibre-style-spec/transition/
    it("times a change by the property's -transition over the root transition", async () => {
      const { plugin, layers, evaluate } = await setup(
        [fill({ "fill-color": "#ff0000", "fill-opacity": 1 })],
        { transition: { duration: 1000, delay: 100 } },
      );
      plugin.setPaintProperty("parks", "fill-color-transition", {
        duration: 500,
      });
      expect(must(layers.get("parks")).forceUpdate).not.toHaveBeenCalled();
      plugin.setPaintProperty("parks", "fill-color", "#00ff00");
      plugin.setPaintProperty("parks", "fill-opacity", 0.5);
      const result = evaluate("parks");
      expect(result.transition?.color).toMatchObject({
        duration: 500,
        delay: 100,
      });
      // `opacity` takes the timing of fill-opacity, which ends last.
      expect(result.transition?.opacity).toMatchObject({
        duration: 1000,
        delay: 100,
        from: 1,
      });
    });

    // standard: MapLibre Style Spec root transition (an unchanged value starts nothing)
    // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/style.ts#L1437
    it("ignores a value equal to the current one", async () => {
      const { plugin, layers, evaluate } = await setup([
        fill({ "fill-color": "#ff0000" }),
      ]);
      plugin.setPaintProperty("parks", "fill-color", "#ff0000");
      expect(must(layers.get("parks")).forceUpdate).not.toHaveBeenCalled();
      expect(evaluate("parks").transition).toBeUndefined();
    });

    // standard: MapLibre Style Spec root transition (a change to a data-driven value applies at once in maplibre-gl-js; one from such a value applies at once too, a documented difference)
    // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/properties.ts#L313-L318
    it("applies a change to or from a value that reads feature data at once", async () => {
      const { plugin, layers, evaluate } = await setup([
        fill({ "fill-color": "#ff0000" }),
      ]);
      plugin.setPaintProperty("parks", "fill-color", ["get", "color"]);
      expect(must(layers.get("parks")).forceUpdate).toHaveBeenCalledTimes(1);
      const toData = evaluate("parks", { color: "#00ff00" });
      expect(toData.color).toMatchObject({ r: 0, g: 1, b: 0 });
      expect(toData.transition).toBeUndefined();

      plugin.setPaintProperty("parks", "fill-color", "#0000ff");
      expect(
        evaluate("parks", { color: "#00ff00" }).transition,
      ).toBeUndefined();
    });

    it("blends fill-extrusion-base and -height on their own timings", async () => {
      const { plugin, evaluate } = await setup([
        {
          id: "buildings",
          type: "fill-extrusion",
          source: "test",
          paint: {
            "fill-extrusion-base": 0,
            "fill-extrusion-height": 10,
            "fill-extrusion-height-transition": { duration: 1000 },
          },
        },
      ]);
      plugin.setPaintProperty("buildings", "fill-extrusion-base", 5);
      plugin.setPaintProperty("buildings", "fill-extrusion-height", 30);
      const result = evaluate("buildings");
      expect(result).toMatchObject({ height: 5, extrudedHeight: 30 });
      expect(result.transition?.height).toMatchObject({
        duration: 300,
        from: 0,
      });
      expect(result.transition?.extrudedHeight).toMatchObject({
        duration: 1000,
        from: 10,
      });
    });

    it("resets a property set to null to its default, blending to it", async () => {
      const { plugin, evaluate } = await setup([
        fill({ "fill-color": "#ff0000" }),
      ]);
      plugin.setPaintProperty("parks", "fill-color", null);
      const result = evaluate("parks");
      // The spec default, black.
      expect(result.color).toMatchObject({ r: 0, g: 0, b: 0 });
      expect(result.transition?.color).toMatchObject({ from: { r: 1 } });
    });

    it("re-evaluates on zoom while a transition starts from a zoom-dependent value", async () => {
      const { plugin, view, layers, moveListener } = await setup([
        fill({
          "fill-color": [
            "interpolate",
            ["linear"],
            ["zoom"],
            5,
            "#ff0000",
            15,
            "#0000ff",
          ],
        }),
      ]);
      const layer = must(layers.get("parks"));
      moveListener();
      plugin.setPaintProperty("parks", "fill-color", "#00ff00");
      layer.forceUpdate.mockClear();

      setMockZoom(view, 12);
      moveListener();
      expect(layer.forceUpdate).toHaveBeenCalledTimes(1);

      now = 2000;
      setMockZoom(view, 14);
      moveListener();
      expect(layer.forceUpdate).toHaveBeenCalledTimes(1);
    });

    it("updates the layer when a value the layer's material reads changes", async () => {
      const { plugin, layers } = await setup([
        {
          id: "buildings",
          type: "fill-extrusion",
          source: "test",
          paint: { "fill-extrusion-height": 10 },
        },
      ]);
      const layer = must(layers.get("buildings"));
      plugin.setPaintProperty("buildings", "fill-extrusion-height", 20);
      expect(layer.update).not.toHaveBeenCalled();
      plugin.setPaintProperty("buildings", "fill-extrusion-opacity", 0.5);
      expect(layer.update).toHaveBeenCalledTimes(1);
      expect(layer.update.mock.calls[0][0].polygon).toMatchObject({
        transparent: true,
      });
    });

    it("applies a background change at once", async () => {
      const { plugin, view } = await setup([
        {
          id: "bg",
          type: "background",
          paint: { "background-color": "#ff0000" },
        },
      ]);
      plugin.setPaintProperty("bg", "background-color", "#0000ff");
      expect(view.globe.color).toMatchObject({ b: 1 });
    });

    // standard: MapLibre Style Spec root transition (an equal value changes nothing; a style's legacy functions are compared migrated)
    // ref: https://github.com/maplibre/maplibre-gl-js/blob/397dd408d8e28790fdd7315a0a1e524a642948b9/src/style/style.ts#L1437
    it("ignores a legacy function equal to the current value", async () => {
      const stops = {
        stops: [
          [10, "#ff0000"],
          [15, "#0000ff"],
        ],
      };
      const { plugin, layers } = await setup([fill({ "fill-color": stops })]);
      plugin.setPaintProperty("parks", "fill-color", stops);
      expect(must(layers.get("parks")).forceUpdate).not.toHaveBeenCalled();
    });

    // An opacity blend to 1 is drawn blended until it ends.
    it("draws an extrusion layer opaque once its opacity has blended back to 1", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const { plugin, layers } = await setup([
          {
            id: "buildings",
            type: "fill-extrusion",
            source: "test",
            paint: { "fill-extrusion-opacity": 0.5 },
          },
        ]);
        const layer = must(layers.get("buildings"));
        plugin.setPaintProperty("buildings", "fill-extrusion-opacity", 1);
        for (const [desc] of layer.update.mock.calls) {
          expect(desc.polygon).toMatchObject({ transparent: true });
        }
        // A change made meanwhile moves the end of the blend.
        now = 1200;
        plugin.setPaintProperty("buildings", "fill-extrusion-color", "#ff0000");
        now = 1300;
        vi.advanceTimersByTime(300);
        for (const [desc] of layer.update.mock.calls) {
          expect(desc.polygon).toMatchObject({ transparent: true });
        }
        now = 1500;
        vi.advanceTimersByTime(200);
        const last = must(layer.update.mock.lastCall)[0];
        expect(last.polygon.transparent).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("draws an extrusion layer opaque at once when its opacity changes to 1 at once", async () => {
      const { plugin, layers } = await setup(
        [
          {
            id: "buildings",
            type: "fill-extrusion",
            source: "test",
            paint: { "fill-extrusion-opacity": 0.5 },
          },
        ],
        { transition: { duration: 0, delay: 0 } },
      );
      const layer = must(layers.get("buildings"));
      plugin.setPaintProperty("buildings", "fill-extrusion-opacity", 1);
      const last = must(layer.update.mock.lastCall)[0];
      expect(last.polygon.transparent).toBeUndefined();
    });

    it("follows the zoom after a layer-level value becomes a zoom expression", async () => {
      const { plugin, view, layers, moveListener } = await setup(
        [
          {
            id: "hs",
            type: "hillshade",
            source: "dem",
            paint: { "hillshade-exaggeration": 0.5 },
          },
        ],
        {
          sources: {
            dem: {
              type: "raster-dem",
              tiles: ["https://example.com/{z}/{x}/{y}.png"],
            },
          },
        },
      );
      moveListener();
      const layer = must(layers.get("hs"));
      plugin.setPaintProperty("hs", "hillshade-exaggeration", [
        "interpolate",
        ["linear"],
        ["zoom"],
        10,
        0.1,
        15,
        1,
      ]);
      layer.update.mockClear();
      setMockZoom(view, 14);
      moveListener();
      expect(layer.update).toHaveBeenCalledTimes(1);
    });

    it("writes a line-blur changed back to 0", async () => {
      const { plugin, evaluate } = await setup([
        {
          id: "roads",
          type: "line",
          source: "test",
          paint: { "line-blur": 3 },
        },
      ]);
      plugin.setPaintProperty("roads", "line-blur", 0);
      expect(evaluate("roads").blur).toBe(0);
    });

    it("keeps its own copy of a value, as maplibre-gl-js does", async () => {
      const { plugin, layers } = await setup([fill({ "fill-opacity": 1 })]);
      const value = ["interpolate", ["linear"], ["zoom"], 10, 0.2, 15, 0.4];
      plugin.setPaintProperty("parks", "fill-opacity", value);
      value[6] = 0.8;
      plugin.setPaintProperty("parks", "fill-opacity", value);
      expect(must(layers.get("parks")).forceUpdate).toHaveBeenCalledTimes(2);
    });

    it("leaves the style object it was given unchanged", async () => {
      const layers = [fill({ "fill-color": "#ff0000" })];
      const style: StyleSpecification = {
        version: 8,
        sources: { test: source },
        layers,
      };
      const plugin = new MapLibreStylePlugin(style);
      const view = createMockView();
      view.addLayer = vi.fn().mockReturnValue({
        delete: vi.fn(),
        on: vi.fn(),
        forceUpdate: vi.fn(),
        update: vi.fn(),
      });
      await plugin.init(view, mockViewContext);
      plugin.setPaintProperty("parks", "fill-color", "#0000ff");
      expect(style.layers).toBe(layers);
      expect(style.layers[0]).toMatchObject({
        paint: { "fill-color": "#ff0000" },
      });
    });

    it("warns and changes nothing for a missing layer, an unknown property or an invalid value", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { plugin, layers, evaluate } = await setup([
        fill({ "fill-color": "#ff0000" }),
      ]);
      plugin.setPaintProperty("missing", "fill-color", "#0000ff");
      plugin.setPaintProperty("parks", "line-width", 2);
      plugin.setPaintProperty("parks", "visibility", "none");
      plugin.setPaintProperty("parks", "fill-antialias-transition", {
        duration: 1,
      });
      plugin.setPaintProperty("parks", "fill-color", "not a color");
      plugin.setPaintProperty("parks", "fill-color", ["bogus"]);
      plugin.setPaintProperty("parks", "fill-color", { stops: "x" });
      plugin.setPaintProperty("parks", "fill-color", { stops: [] });
      expect(warn).toHaveBeenCalledTimes(8);
      expect(must(layers.get("parks")).forceUpdate).not.toHaveBeenCalled();
      const result = evaluate("parks");
      expect(result.color).toMatchObject({ r: 1, g: 0, b: 0 });
      expect(result.transition).toBeUndefined();
    });
  });
});
