#!/usr/bin/env node
/**
 * `navara-scatter-tiles <config>`: writes a 3D Tiles tileset of instanced
 * models from GeoJSON points, as a configuration file says.
 */
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { type ConfigOptions, withConfigLods } from "./configLods";
import { buildLods } from "./lods";
import { buildScatterTiles } from "./scatterTiles";

const USAGE = `Usage: navara-scatter-tiles <config.json | config.mjs>
       navara-scatter-tiles lods <model.gltf | model.glb> <out.glb>
                                 [--node <name>] [--triangles 150000,30000,6000]

Writes a 3D Tiles 1.1 tileset of instanced models (EXT_mesh_gpu_instancing)
from the Point and MultiPoint features of a GeoJSON file. The fields after
"input" and "output" are those of the scatter material: "url" is the model
of every instance, or "models" a mix picked by weight and by the value of
"modelProperty" (a key, or a path of keys into nested objects). A model is a
GLB, Y up, in meters, with its origin at its foot. Paths are relative to the
configuration; "output" must not exist or be empty. For example:

{
  "input": "trees.geojson",
  "output": "forest",
  "models": [
    { "url": "broadleaf.glb", "weight": 3 },
    { "url": "conifer.glb", "values": ["needleleaved"] }
  ],
  "modelProperty": "leaf_type",
  "sizeProperty": "height",
  "headingProperty": "heading",
  "properties": ["species", "height"],
  "maxPerTile": 4096,
  "lods": true
}

"lods": true (default false) draws far tiles with coarser levels of detail.
Models that hold none (MSFT_lod) get levels of about 150000, 30000, 6000 and
1000 triangles, or of { "triangles": [finest, ..., coarsest] }. A model of
"models" may have its own "lods".

The "lods" command writes one GLB holding the model's levels of detail, finest first,
as MSFT_lod, with about the given number of triangles each. Leaves (small
separate pieces) are thinned and the kept ones grown, so crowns keep their cover;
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
  const report = await buildLods(resolve(input), resolve(output), {
    node: option("--node"),
    triangles,
  });
  process.stdout.write(
    `${report.map((l) => `LOD${l.level}: ${l.triangles} triangles`).join("\n")}\n`,
  );
}

type Config = ConfigOptions & { input: string; output: string };

async function loadConfig(path: string): Promise<Config> {
  const config = path.endsWith(".json")
    ? JSON.parse(await readFile(path, "utf8"))
    : ((await import(pathToFileURL(path).href)) as { default: unknown })
        .default;
  if (typeof config !== "object" || config === null) {
    throw new Error("the configuration must be an object");
  }
  const { input, output } = config as Config;
  if (typeof input !== "string" || typeof output !== "string") {
    throw new Error('the configuration needs "input" and "output"');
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
  const {
    input,
    output: outputPath,
    ...options
  } = await loadConfig(configPath);
  const base = dirname(configPath);
  const output = resolve(base, outputPath);
  if (existsSync(output) && readdirSync(output).length > 0) {
    throw new Error(`the output ${output} is not empty`);
  }

  // As the build reads them: `models` win when not empty. Neither: the
  // build reports it.
  const urls = options.models?.length
    ? options.models.map((m) => m.url)
    : options.url
      ? [options.url]
      : [];
  const files = await Promise.all(
    urls.map(async (url) => new Uint8Array(await readFile(resolve(base, url)))),
  );
  const geojson = await readFile(resolve(base, input), "utf8");
  const built = await withConfigLods(options, files);
  const result = buildScatterTiles(geojson, built.models, built.options);

  let bytes = 0;
  for (const [path, data] of result.files) {
    const target = join(output, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
    bytes += data.byteLength;
  }
  const instances = result.models.reduce((sum, m) => sum + m.instances, 0);
  const lines = [
    `${instances} instances, ${result.files.size} files, ${(bytes / 1e6).toFixed(1)} MB in ${output}`,
    ...result.models.map((m) => {
      const lods = m.lods.length
        ? `, levels of detail of ${m.lods.join(", ")} triangles`
        : "";
      return `  ${m.url}: ${m.instances} instances, ${m.tiles} tiles, ${m.levels} levels${lods} (${m.directory}/)`;
    }),
    `  properties: ${
      result.properties
        .map((p) => (p.id === p.source ? p.id : `${p.id} (from "${p.source}")`))
        .join(", ") || "none"
    }`,
  ];
  if (result.skipped > 0)
    lines.push(`  skipped ${result.skipped} features that are not points`);
  if (result.unplaced > 0)
    lines.push(`  ${result.unplaced} points where no model may be placed`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `navara-scatter-tiles: ${error instanceof Error ? error.message : error}\n`,
  );
  process.exit(1);
});
