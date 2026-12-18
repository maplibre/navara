import { readFileSync } from "fs";
import { resolve } from "path";

import { normalizePath, type Plugin, type ViteDevServer } from "vite";

import {
  type BuildInfo,
  readSettings,
  type Settings,
  TILES_PATH,
  writeSettings,
} from "./example/pages/debug/scatter-tiles-lods/settings";

type Build = { etag: string; files: Map<string, Uint8Array>; bytes: number };
type Tool = typeof import("../navara_scatter_tiles/src/index");
type DracoFixture =
  typeof import("../navara_scatter_tiles/src/__fixtures__/dracoCompressed");
type Accessor = {
  bufferView: number;
  byteOffset?: number;
  count: number;
  type: string;
  componentType: number;
};
type BufferView = {
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
};
type Gltf = {
  extensionsUsed?: string[];
  nodes?: { extensions?: Record<string, unknown> }[];
  meshes?: {
    primitives: { indices?: number; attributes: Record<string, number> }[];
  }[];
  accessors?: Accessor[];
  images?: { bufferView: number }[];
  bufferViews?: BufferView[];
  buffers?: { uri?: string; byteLength: number }[];
  materials?: { name?: string }[];
};

/** Bytes of the builds kept in memory: the newest ones, and always the last. */
const KEPT_BYTES = 1e9;
/** The files the builds come from: a change to one makes every build stale. */
const SOURCES = [
  "../navara_scatter_tiles/src",
  "../navara_scatter_tiles/wasm",
  "example/public/glTF/trees",
].map((dir) => normalizePath(resolve(__dirname, dir)));
/** The trees stand in a square around this point, about one in 100 m². */
const CENTER = { lng: 2.2505, lat: 48.8625 };
const SPACING = 10;
/**
 * Dev server only: builds the tilesets of the `debug/scatter-tiles-lods` page
 * with `@navaramap/scatter-tiles` when the page asks for them, from the
 * settings in the URL, and serves them from memory. The tool runs in Node and
 * one tileset takes tens of megabytes, so none is in the repository.
 */
export function scatterTilesPlugin(): Plugin {
  const builds = new Map<string, Promise<Build>>();
  const sizes = new Map<string, number>();
  return {
    name: "scatter-tiles",
    apply: "serve",
    configureServer(server) {
      const prefix = server.config.base + TILES_PATH;
      server.watcher.add(SOURCES);
      server.watcher.on("all", (_event, file) => {
        if (!SOURCES.some((dir) => normalizePath(file).startsWith(dir))) return;
        builds.clear();
        sizes.clear();
        // The tool keeps its WASM instance in a module: load it again too.
        const graph = server.environments.ssr.moduleGraph;
        for (const module of graph.idToModuleMap.values())
          if (module.file?.startsWith(SOURCES[0].replace(/src$/, "")))
            graph.invalidateModule(module);
        // Open pages load their tileset again (main.ts of the page).
        server.ws.send("scatter-tiles:changed");
      });
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?", 1)[0];
        if (!url.startsWith(prefix)) return next();
        const [text, ...rest] = url.slice(prefix.length).split("/");
        const settings = readSettings(new URLSearchParams(text));
        // The same build for every text of the same settings.
        const key = writeSettings(settings);
        let build = builds.get(key);
        if (!build) {
          const made = makeBuild(server, settings);
          build = made;
          builds.set(key, made);
          made.then(
            ({ bytes }) => {
              if (builds.get(key) !== made) return;
              sizes.set(key, bytes);
              let total = [...sizes.values()].reduce((a, b) => a + b, 0);
              for (const [old, size] of sizes) {
                if (total <= KEPT_BYTES || old === key) break;
                builds.delete(old);
                sizes.delete(old);
                total -= size;
              }
            },
            () => builds.get(key) === made && builds.delete(key),
          );
        }
        build.then(
          ({ etag, files }) => {
            const path = rest.join("/");
            const file = files.get(path);
            // Tiles share their models' files: the browser keeps them, and
            // asks again only whether they changed.
            res.setHeader("Cache-Control", "no-cache");
            res.setHeader("ETag", etag);
            res.setHeader(
              "Content-Type",
              path.endsWith(".json")
                ? "application/json"
                : path.endsWith(".glb")
                  ? "model/gltf-binary"
                  : "application/octet-stream",
            );
            if (!file) res.statusCode = 404;
            else if (req.headers["if-none-match"] === etag)
              res.statusCode = 304;
            res.end(res.statusCode === 200 ? file : undefined);
          },
          (error: unknown) => {
            res.statusCode = 500;
            res.setHeader("Content-Type", "text/plain");
            res.end(error instanceof Error ? error.message : String(error));
          },
        );
      });
    },
  };
}

async function makeBuild(
  server: ViteDevServer,
  settings: Settings,
): Promise<Build> {
  // From source, as the dev server loads the other packages.
  const { addModelLods, buildScatterTiles } = (await server.ssrLoadModule(
    normalizePath(resolve(__dirname, "../navara_scatter_tiles/src/index.ts")),
  )) as Tool;
  const start = performance.now();
  const url = `${settings.model}.glb`;
  let model: Uint8Array = readFileSync(
    resolve(__dirname, "example/public/glTF/trees", url),
  );
  if (settings.lods !== "own") model = editGltf(model, removeLevels);
  if (settings.draco) {
    const { dracoCompressed } = (await server.ssrLoadModule(
      normalizePath(
        resolve(
          __dirname,
          "../navara_scatter_tiles/src/__fixtures__/dracoCompressed.ts",
        ),
      ),
    )) as DracoFixture;
    model = await dracoCompressed(model);
  }
  const dracoInput =
    readGltf(model).extensionsUsed?.includes("KHR_draco_mesh_compression") ??
    false;
  if (settings.lods === "made") {
    model = await addModelLods(
      model,
      settings.triangles.length > 0 ? settings.triangles : undefined,
    );
  }
  const { files, models } = buildScatterTiles(
    makeTrees(settings.trees),
    [model],
    {
      url,
      sizeProperty: "height",
      maxPerTile: settings.maxPerTile,
      lods: settings.lods !== "off",
    },
  );
  const info: BuildInfo = {
    dracoInput,
    levels: models[0].lods,
    tiles: models[0].tiles,
    files: files.size,
    bytes: [...files.values()].reduce((sum, file) => sum + file.length, 0),
    buildMs: Math.round(performance.now() - start),
  };
  for (const [path, file] of files) {
    if (path.endsWith(".glb")) files.set(path, editGltf(file, markLevel));
  }
  files.set("info.json", new TextEncoder().encode(JSON.stringify(info)));
  return { etag: `"${Date.now()}"`, files, bytes: info.bytes };
}

/** `trees` points with an `id` and a `height`, the same for the same count. */
function makeTrees(trees: number): string {
  // mulberry32
  let state = 1;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const side = (SPACING * Math.sqrt(trees)) / 111_320;
  const lngSide = side / Math.cos((CENTER.lat * Math.PI) / 180);
  return JSON.stringify({
    type: "FeatureCollection",
    features: Array.from({ length: trees }, (_, id) => ({
      type: "Feature",
      geometry: {
        type: "Point",
        coordinates: [
          CENTER.lng + (random() - 0.5) * lngSide,
          CENTER.lat + (random() - 0.5) * side,
          0,
        ],
      },
      properties: { id, height: Math.round(80 + random() * 80) / 10 },
    })),
  });
}

const COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
};
const COMPONENT_BYTES: Record<number, number> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};

/**
 * Leaves the finest level of a model that holds levels of detail, as if it
 * never had others: the tool refuses such a model with `lods` off, as each
 * tile would hold the bytes of levels it never draws. The models of this page
 * have one node and mesh per level, finest first, and no skin or animation;
 * their levels may share an index view.
 */
function removeLevels(gltf: Gltf, bin: Uint8Array): Uint8Array {
  const { nodes = [], meshes = [], accessors = [], images = [] } = gltf;
  const views = gltf.bufferViews ?? [];
  if (!nodes[0].extensions?.["MSFT_lod"]) return bin;
  delete nodes[0].extensions;
  gltf.extensionsUsed = gltf.extensionsUsed?.filter((e) => e !== "MSFT_lod");
  nodes.length = 1;
  meshes.length = 1;
  // The bytes each kept accessor and image reads, copied into new views.
  const parts: Uint8Array[] = [];
  const newViews: BufferView[] = [];
  let length = 0;
  const copy = (view: BufferView, from: number, byteLength: number) => {
    const part = new Uint8Array(Math.ceil(byteLength / 4) * 4);
    part.set(bin.subarray(from, from + byteLength));
    parts.push(part);
    newViews.push({ ...view, byteOffset: length, byteLength });
    length += part.length;
    return newViews.length - 1;
  };
  const wholeViews = new Map<number, number>();
  const wholeView = (i: number) => {
    const view = views[i];
    let copied = wholeViews.get(i);
    if (copied === undefined) {
      copied = copy(view, view.byteOffset ?? 0, view.byteLength);
      wholeViews.set(i, copied);
    }
    return copied;
  };
  const kept: Accessor[] = [];
  const keptIndex = new Map<number, number>();
  const keep = (i: number) => {
    let index = keptIndex.get(i);
    if (index !== undefined) return index;
    const accessor = accessors[i];
    const view = views[accessor.bufferView];
    // An interleaved view holds one level's vertices only.
    kept.push(
      view.byteStride
        ? { ...accessor, bufferView: wholeView(accessor.bufferView) }
        : {
            ...accessor,
            byteOffset: 0,
            bufferView: copy(
              view,
              (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0),
              accessor.count *
                COMPONENTS[accessor.type] *
                COMPONENT_BYTES[accessor.componentType],
            ),
          },
    );
    index = kept.length - 1;
    keptIndex.set(i, index);
    return index;
  };
  for (const primitive of meshes[0].primitives) {
    if (primitive.indices !== undefined)
      primitive.indices = keep(primitive.indices);
    for (const name of Object.keys(primitive.attributes))
      primitive.attributes[name] = keep(primitive.attributes[name]);
  }
  for (const image of images) image.bufferView = wholeView(image.bufferView);
  gltf.accessors = kept;
  gltf.bufferViews = newViews;
  if (gltf.buffers) gltf.buffers[0].byteLength = length;
  return concat(parts);
}

/**
 * Names a tile's materials after the level of detail it draws, which the page
 * counts trees by. A tile refers to its level's geometry as `lod<n>.bin`.
 */
function markLevel(gltf: Gltf, bin: Uint8Array): Uint8Array {
  const uris = (gltf.buffers ?? []).map(({ uri }) => uri ?? "").join(" ");
  const level = Number(/lod(\d+)\.bin/.exec(uris)?.[1] ?? 0);
  for (const material of gltf.materials ?? []) {
    material.name = `lod${level}`;
  }
  return bin;
}

/**
 * The GLB `glb` with `edit` applied to its JSON, and the binary chunk that
 * `edit` returns.
 */
function editGltf(
  glb: Uint8Array,
  edit: (gltf: Gltf, bin: Uint8Array) => Uint8Array,
): Uint8Array {
  const gltf = readGltf(glb);
  const end = 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
  const bin = glb.subarray(end + 8);
  const newBin = edit(gltf, bin);
  const text = new TextEncoder().encode(JSON.stringify(gltf));
  const json = new Uint8Array(Math.ceil(text.length / 4) * 4).fill(0x20);
  json.set(text);
  const head = new Uint32Array([
    0x46546c67, // "glTF"
    2,
    28 + json.length + newBin.length,
    json.length,
    0x4e4f534a, // "JSON"
  ]);
  const binHead = new Uint32Array([newBin.length, 0x004e4942]); // "BIN"
  return concat([
    new Uint8Array(head.buffer),
    json,
    new Uint8Array(binHead.buffer),
    newBin,
  ]);
}

/** The JSON chunk of the GLB `glb`. */
function readGltf(glb: Uint8Array): Gltf {
  const end = 20 + new DataView(glb.buffer, glb.byteOffset).getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(glb.subarray(20, end))) as Gltf;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
