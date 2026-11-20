#!/usr/bin/env node
/**
 * `navara-forest-tiles <config>`: writes a 3D Tiles tileset of instanced
 * trees from GeoJSON points and tree models, as a configuration file says.
 */
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { buildTreeLods } from "./lods";

import { buildTreeTiles, treesFromGeoJson } from "./index";

const USAGE = `Usage: navara-forest-tiles <config.json | config.mjs>
       navara-forest-tiles lods <model.gltf | model.glb> <out.glb>
                                [--node <name>] [--triangles 150000,30000,6000]

Writes a 3D Tiles 1.1 tileset of instanced trees (EXT_mesh_gpu_instancing)
from the Point and MultiPoint features of a GeoJSON file. "model" is the
tree model of every tree, or "models" maps the values of the "species"
property to models ("default" for trees without one). A model is a GLB, Y up,
in meters, with its origin at the foot of the trunk. Paths are relative to
the configuration; "output" must not exist or be empty. For example:

{
  "input": "trees.geojson",
  "output": "forest",
  "models": { "default": "broadleaf.glb", "pine": "pine.glb" },
  "species": "species",
  "size": "height",
  "rotation": "heading",
  "properties": ["species", "height"],
  "maxTreesPerTile": 2000
}

"lods" writes one GLB holding the model's levels of detail, finest first,
as MSFT_lod, with about the given number of triangles each. Leaves (alpha
materials) are thinned and the kept leaves grown, so crowns keep their cover;
blended materials become alpha-tested. --node picks the model when the file
holds several; its translation is dropped so the model stands at the origin.
`;

async function lods(args: string[]) {
  const [input, output, ...rest] = args;
  if (!input || !output) {
    process.stdout.write(USAGE);
    process.exit(1);
  }
  const option = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const triangles = (option("--triangles") ?? "150000,30000,6000")
    .split(",")
    .map(Number);
  if (triangles.some((n) => !Number.isFinite(n) || n <= 0)) {
    throw new Error("--triangles takes positive numbers, finest first");
  }
  const report = await buildTreeLods(resolve(input), resolve(output), {
    node: option("--node"),
    triangles,
  });
  process.stdout.write(
    `${report.map((l) => `LOD${l.level}: ${l.triangles} triangles`).join("\n")}\n`,
  );
}

type Config = {
  input: string;
  output: string;
  model?: string;
  models?: Record<string, string>;
  species?: string;
  size?: string;
  rotation?: string;
  properties?: string[] | Record<string, string>;
  maxTreesPerTile?: number;
};

async function loadConfig(path: string): Promise<Config> {
  const config = path.endsWith(".json")
    ? JSON.parse(await readFile(path, "utf8"))
    : ((await import(pathToFileURL(path).href)) as { default: unknown })
        .default;
  if (typeof config !== "object" || config === null) {
    throw new Error("the configuration must be an object");
  }
  const { input, output, model, models } = config as Config;
  if (typeof input !== "string" || typeof output !== "string") {
    throw new Error('the configuration needs "input" and "output"');
  }
  if (!model === !models) {
    throw new Error('the configuration needs one of "model" and "models"');
  }
  return config as Config;
}

async function main(args: string[]) {
  if (args[0] === "lods") return lods(args.slice(1));
  if (args.length !== 1 || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(USAGE);
    process.exit(args.length === 1 ? 0 : 1);
  }
  const configPath = resolve(args[0]);
  const config = await loadConfig(configPath);
  const base = dirname(configPath);
  const output = resolve(base, config.output);
  if (existsSync(output) && readdirSync(output).length > 0) {
    throw new Error(`the output ${output} is not empty`);
  }

  const modelPaths = config.models ?? { default: config.model as string };
  const models: Record<string, Uint8Array> = {};
  for (const [key, path] of Object.entries(modelPaths)) {
    models[key] = new Uint8Array(await readFile(resolve(base, path)));
  }
  const geojson = JSON.parse(
    await readFile(resolve(base, config.input), "utf8"),
  );
  const { trees, skipped } = treesFromGeoJson(geojson, {
    species: config.species,
    size: config.size,
    rotation: config.rotation,
  });
  const result = buildTreeTiles(trees, models, {
    maxTreesPerTile: config.maxTreesPerTile,
    properties: config.properties,
  });

  let bytes = 0;
  for (const [path, data] of result.files) {
    const target = join(output, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    bytes += data.byteLength;
  }
  const lines = [
    `${trees.length} trees, ${result.files.size} files, ${(bytes / 1e6).toFixed(1)} MB in ${output}`,
    ...result.species.map(
      (s) =>
        `  ${s.species}: ${s.trees} trees, ${s.tiles} tiles, ${s.levels} levels (${s.directory}/)`,
    ),
    `  properties: ${
      result.properties
        .map((p) => (p.id === p.source ? p.id : `${p.id} (from "${p.source}")`))
        .join(", ") || "none"
    }`,
  ];
  if (skipped > 0)
    lines.push(`  skipped ${skipped} features that are not points`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `navara-forest-tiles: ${error instanceof Error ? error.message : error}\n`,
  );
  process.exit(1);
});
