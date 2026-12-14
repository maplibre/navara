/* eslint-disable @typescript-eslint/no-explicit-any */
import { approxEqual } from "../node/approxEqual.js";
import { launchBrowser, openPage } from "../node/browser.js";
import {
  collectTilesetExpectations,
  type ExpectedRow,
  type GltfContentInfo,
  type TilesetExpectations,
} from "../node/metadata.js";

import {
  browserOptions,
  exitCode,
  judge,
  pageProblems,
  parse,
  parseGrid,
  problemsSince,
  required,
  type Verdict,
} from "./common.js";
import { clickGridPicks } from "./gridPicks.js";

/** The CesiumJS commit the default --base and the debug page's datasets pin. */
const CESIUM_COMMIT = "49f9cfe7c2c06a853748df48f7dd11e240e541cc";

export const usage =
  "pick-oracle --url http://localhost:5173/examples/debug-3dtiles.html [--base url] [--grid 19x15] <dataset id>...";

export const help = `Standard-spec oracle for 3D Tiles picking on a probe page. Independently
of the engine, decodes the batch table of every B3DM, I3DM and PNTS content
the tileset.json lists and the EXT_structural_metadata property tables of
every GLB/glTF content (all component types, strings, booleans, enums, fixed
and variable-length arrays; noData, default, normalized, offset and scale
resolved per the class, with the table's offset/scale overriding it), and
resolves tileset, tile, content and group metadata (3D Tiles 1.1, and 1.0
3DTILES_metadata). It clicks a grid and requires every picked feature to
equal one decoded row, its content.metadata the entities of that row's
content, and the labels of its content.featureIdSets those of the
EXT_mesh_features sets that content's glTF declares.

Not followed: external tilesets (a content that is a tileset.json) and CMPT
(composite) contents are not decoded, so their features have no row and a
pick on one is a mismatch; the output lists them as "notFollowed". A
dataset whose tileset, schema or content cannot be fetched (status outside
2xx) is "not run".

Feature ID textures (EXT_mesh_features) get a coverage check instead of a
per-pixel oracle: the distinct IDs in each texture (nullFeatureId excluded)
are decoded, and the distinct features picked must not outnumber them (a
pick reports a global batch id, not the texture's ID). "featureIdTexture"
reports present vs hit; IDs present but nothing picked is printed as a
support-table overclaim candidate. Buffers compressed with
EXT_meshopt_compression are not decoded ("undecoded").

Verdict per dataset: "fail" on any mismatch, or when the page logged an
error or a failed request (status >= 400, or no response) while the dataset
loaded and was clicked; else "not run" when its data could not be fetched,
settle(30000) returned false (the view never went idle) or no click picked a
feature; else "pass". Exit 1
on any failure (errors or failed requests of the page's own load included),
else 2 on any "not run", else 0.

The probe's page state must give "datasetUrls" ([{ id, url, featureIdLabels? }],
the last being the dataset's source option, which nests a glTF row per
feature ID set label), "tileset"
and "picked" (JSON strings); its actions select(id), setMaterial(m) and
settle(ms), which resolves true once the view is idle (waitIdle).

Arguments: <dataset id>... (tileset URL from datasetUrls, where an id it
lacks is a usage error, exit 2; only a page without datasetUrls falls back
to <base>/<id>/tileset.json)

Options:
  --url <url>         probe page (required)
  --base <url>        default: CesiumJS's Specs/Data/Cesium3DTiles on GitHub,
                      at commit ${CESIUM_COMMIT}
  --grid <c>x<r>      click grid, default 19x15`;

/** The verdict of one dataset (see the command's help). */
export function judgePicks(r: {
  settled: boolean;
  picked: number;
  mismatches: number;
  tilesetMismatch: boolean;
  problems: string[];
}): Verdict {
  return judge(
    [
      ...r.problems,
      r.mismatches > 0 && `${r.mismatches} mismatches`,
      r.tilesetMismatch && "tileset metadata differs",
    ],
    [!r.settled && "did not settle", r.picked === 0 && "no feature picked"],
  );
}

/**
 * Checks one picked feature against the decoded rows: its properties
 * (without `batchId` and `content`) must equal a row, and its
 * `content.metadata` that row's tile, content and group entities. Equal rows
 * can sit in several contents, so the pick matches when any of them has
 * equal metadata; otherwise the first equal row's differences are reported.
 */
export function checkPick(
  picked: Record<string, any>,
  rows: ExpectedRow[],
): { row: number; metaChecked: number; bad: Record<string, unknown>[] } {
  const { batchId: _batchId, content, ...props } = picked;
  if (!rows.length) {
    return {
      row: -1,
      metaChecked: 0,
      bad: Object.keys(props).length
        ? [{ kind: "row", got: props, want: "(no batch table)" }]
        : [],
    };
  }
  const equal: number[] = [];
  rows.forEach((r, i) => {
    if (approxEqual(props, r.row)) equal.push(i);
  });
  if (!equal.length) {
    return {
      row: -1,
      metaChecked: 0,
      bad: [
        {
          kind: "row",
          closest: closestRowDiff(
            props,
            rows.map((r) => r.row),
          ),
        },
      ],
    };
  }
  const diffs = equal.map((i) => metaDiff(content?.metadata, rows[i]));
  const match = diffs.findIndex((m) => !m.bad.length);
  const pick = match >= 0 ? match : 0;
  return {
    row: equal[pick],
    metaChecked: diffs[pick].checked,
    bad: diffs[pick].bad,
  };
}

function metaDiff(
  metadata: Record<string, unknown> | undefined,
  row: ExpectedRow,
) {
  const bad: Record<string, unknown>[] = [];
  let checked = 0;
  for (const kind of ["tile", "content", "group"] as const) {
    const got = metadata?.[kind];
    const expected = row.expected[kind];
    if (!got && !expected) continue;
    checked++;
    if (!got || !expected || !approxEqual(got, expected)) {
      bad.push({
        kind: `meta.${kind}`,
        uri: row.uri,
        got: got ?? null,
        want: expected ?? null,
      });
    }
  }
  return { bad, checked };
}

/**
 * The picked feature's `content.featureIdSets` must name the
 * `EXT_mesh_features` sets its glTF content declares, each once (their
 * feature counts are the engine's, so they are not compared). `undefined`
 * when they match.
 */
export function featureIdSetsDiff(
  content: Record<string, any> | undefined,
  gltf: GltfContentInfo,
): Record<string, unknown> | undefined {
  const want = [...(gltf.declaredLabels ?? [])].sort();
  const sets = content?.featureIdSets as { label: string }[] | undefined;
  const got = (sets ?? []).map((s) => s.label).sort();
  if (
    want.length === got.length &&
    want.every((label, i) => label === got[i])
  ) {
    return undefined;
  }
  return { kind: "featureIdSets", uri: gltf.uri, got, want };
}

/**
 * Coverage of the feature ID textures of a dataset's glTF contents: the
 * distinct features picked must not outnumber the distinct IDs the textures
 * hold. A pick reports the engine's global batch id, not the texture's
 * feature ID, so the subset check is by count. `undefined` without texture
 * sets.
 */
export function textureCoverage(
  gltf: GltfContentInfo[],
  hit: number,
):
  | {
      sets: number;
      undecodedSets: number;
      present: number;
      hit: number;
      ok: boolean;
    }
  | undefined {
  const sets = gltf.flatMap((g) =>
    g.featureIdSets.filter((s) => s.kind === "texture"),
  );
  if (!sets.length) return undefined;
  const present = new Set<number>();
  let undecodedSets = 0;
  for (const s of sets) {
    if (!s.presentIds) undecodedSets++;
    for (const id of s.presentIds ?? []) present.add(id);
  }
  // Attribute and implicit sets can be picked as well.
  const others = gltf.some((g) =>
    g.featureIdSets.some((s) => s.kind !== "texture"),
  );
  return {
    sets: sets.length,
    undecodedSets,
    present: present.size,
    hit,
    ok: others || undecodedSets > 0 || hit <= present.size,
  };
}

/**
 * The keys where `got` differs from the decoded row that matches it on the
 * most keys: `{ key: [got, want] }`, a missing side as `"(absent)"`.
 */
export function closestRowDiff(
  got: Record<string, unknown>,
  rows: Record<string, unknown>[],
): Record<string, [unknown, unknown]> {
  let best: Record<string, [unknown, unknown]> = {};
  let bestSame = -1;
  for (const row of rows) {
    const diff: Record<string, [unknown, unknown]> = {};
    let same = 0;
    for (const k of new Set([...Object.keys(got), ...Object.keys(row)])) {
      if (approxEqual(got[k], row[k])) same++;
      else
        diff[k] = [
          k in got ? got[k] : "(absent)",
          k in row ? row[k] : "(absent)",
        ];
    }
    if (same > bestSame) {
      bestSame = same;
      best = diff;
    }
  }
  return best;
}

/** The default --base, pinned so a change upstream cannot change a run. */
export const DEFAULT_BASE = `https://raw.githubusercontent.com/CesiumGS/cesium/${CESIUM_COMMIT}/Specs/Data/Cesium3DTiles`;

/**
 * Standard-spec oracle for 3D Tiles picking on a probe page. Independently
 * of the engine, decodes every content's batch table and resolves tileset /
 * tile / content / group metadata; each feature clicked on a grid must equal
 * one decoded row, and its `content.metadata` the entities of that row's
 * content. The page state must give `datasetUrls`, `tileset` and `picked`
 * (JSON strings), and its actions `select`, `setMaterial` and `settle`.
 */
export async function run(argv: string[]) {
  const { values, positionals } = parse(argv, {
    url: { type: "string" },
    base: { type: "string", default: DEFAULT_BASE },
    grid: { type: "string", default: "19x15" },
  });
  const [cols, rows] = parseGrid(values.grid, "grid");
  const url = required(values.url, "url");
  if (!positionals.length) throw new Error("missing <dataset id>");
  const browser = await launchBrowser(browserOptions(values));
  const verdicts: Verdict[] = [];
  try {
    const opened = await openPage(browser, url, {
      viewport: { width: 1024, height: 768 },
      waitFor: "probe",
    });
    const { page } = opened;
    const loadProblems = pageProblems(opened);
    if (loadProblems.length) {
      verdicts.push(judge(loadProblems));
      console.log(`page load: ${loadProblems.join("; ")}`);
    }
    const datasetUrls: {
      id: string;
      url: string;
      featureIdLabels?: string[] | "all";
    }[] = await page.evaluate(
      () => (globalThis as any).__navaraProbe.state().page.datasetUrls ?? [],
    );
    // Before any dataset runs, so a mistyped id never follows a full run.
    const unknown = datasetUrls.length
      ? positionals.filter((id) => !datasetUrls.some((d) => d.id === id))
      : [];
    if (unknown.length) {
      throw new Error(
        `dataset ${unknown.map((id) => `"${id}"`).join(", ")} is not in the page's datasetUrls: ${datasetUrls.map((d) => d.id).join(", ")}`,
      );
    }
    for (const id of positionals) {
      const dataset = datasetUrls.find((d) => d.id === id);
      const tsUrl = dataset?.url ?? `${values.base}/${id}/tileset.json`;
      let want: TilesetExpectations;
      try {
        want = await collectTilesetExpectations(
          tsUrl,
          fetch,
          dataset?.featureIdLabels,
        );
      } catch (e) {
        // Judged with the other datasets, so their findings still count.
        const verdict = judge(
          [],
          [`data not read: ${e instanceof Error ? e.message : String(e)}`],
        );
        verdicts.push(verdict);
        console.log(JSON.stringify({ id, ...verdict }));
        continue;
      }
      const problems = problemsSince(opened);
      const settled: boolean = await page.evaluate(async (id) => {
        const pr = (globalThis as any).__navaraProbe;
        pr.actions.select(id);
        // Points large enough to hit on the grid.
        pr.actions.setMaterial({ pointSize: 20 });
        return (await pr.actions.settle(30000)) === true;
      }, id);
      const gotTs: string = await page.evaluate(
        () => (globalThis as any).__navaraProbe.state().page.tileset,
      );
      const tilesetMeta =
        want.tileset || gotTs
          ? gotTs &&
            want.tileset &&
            approxEqual(JSON.parse(gotTs), want.tileset)
            ? "ok"
            : `MISMATCH got=${gotTs} want=${JSON.stringify(want.tileset)}`
          : "-";
      const seen = await clickGridPicks(page, cols, rows);
      const bad: Record<string, unknown>[] = [];
      const rowsHit = new Set<number>();
      let metaChecked = 0;
      let featureIdSetsChecked = 0;
      for (const [bid, o] of seen) {
        const r = checkPick(o, want.rows);
        if (r.row >= 0) rowsHit.add(r.row);
        metaChecked += r.metaChecked;
        for (const b of r.bad) bad.push({ bid, ...b });
        // The content of the matched row, or the only one there is.
        const gltf =
          r.row >= 0
            ? want.gltf.find((g) => g.uri === want.rows[r.row].uri)
            : want.gltf.length === 1 &&
                want.rows.every((row) => row.uri === want.gltf[0].uri)
              ? want.gltf[0]
              : undefined;
        if (gltf) {
          featureIdSetsChecked++;
          const diff = featureIdSetsDiff(o.content, gltf);
          if (diff) bad.push({ bid, ...diff });
        }
      }
      const textures = textureCoverage(want.gltf, seen.size);
      if (textures && !textures.ok) {
        bad.push({ kind: "featureIdTexture", ...textures });
      }
      const verdict = judgePicks({
        settled,
        picked: seen.size,
        mismatches: bad.length,
        tilesetMismatch: tilesetMeta.startsWith("MISMATCH"),
        problems: problems(),
      });
      verdicts.push(verdict);
      const undecoded = want.gltf.flatMap((g) => [
        ...g.tables.flatMap((t) => t.undecoded.map((u) => `${g.uri}#${u}`)),
        ...(g.labeledUndecoded ?? []).map((u) => `${g.uri}#${u}`),
      ]);
      console.log(
        JSON.stringify({
          id,
          ...verdict,
          rows: want.rows.length,
          gltfTables: want.gltf.reduce((n, g) => n + g.tables.length, 0),
          picked: seen.size,
          rowsHit: rowsHit.size,
          metaChecked,
          featureIdSetsChecked,
          tilesetMeta,
          ...(textures && { featureIdTexture: textures }),
          ...(undecoded.length && { undecoded: undecoded.slice(0, 5) }),
          ...(want.skipped.length && {
            notFollowed: want.skipped.slice(0, 5),
          }),
          mismatches: bad.length,
        }),
      );
      if (textures && textures.present > 0 && textures.hit === 0) {
        console.log(
          "    feature ID texture: IDs present but no feature picked (support-table overclaim candidate)",
        );
      }
      for (const b of bad.slice(0, 3))
        console.log("   ", JSON.stringify(b).slice(0, 600));
    }
    await opened.close();
  } finally {
    await browser.close();
  }
  return exitCode(verdicts);
}
