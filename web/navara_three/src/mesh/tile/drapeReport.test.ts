/**
 * `TerrainDrapeReport` keeps the engine's record of every terrain tile's
 * drape equal to what the registered tile holds, after each rendered frame,
 * with one call and by looking only at the tiles drawn in this frame or the
 * previous rendered one and the tiles noted changed.
 *
 * The exploration drives the real class with random sequences of what the
 * view and the engine do (frames drawing any tiles, baking new bytes into
 * them, changes to undrawn tiles, the engine freeing a drape the tile may
 * not be able to free, a mesh replaced by a new one for its handle, a mesh
 * disposed). Each tile is a stand-in for `TileMesh`, the engine a map that
 * applies a report as `App::report_terrain_drapes` does and resets a handle
 * to 0 bytes when it frees the drape or attaches a new mesh.
 *
 * Rules checked after every flush:
 * - ledgerMirrorsFrontend: for every handle the engine has a mesh for, its
 *   record is the registered tile's bytes and whether the frame drew it or
 *   a replaced mesh still shares its atlas (a tile holding 0 bytes is the
 *   same drawn or not);
 * - oneCall: a flush calls the engine at most once;
 * - touchesOnlyRecent: a flush reads the bytes of no tile outside the ones
 *   drawn in this frame or the previous rendered one and the ones noted
 *   changed since the last flush.
 *
 * Faults (each planted by hand in `drapeReport.ts`, then reverted; the PR
 * seed failed on each):
 * - `noteFreedByEngine` keeps the record: ledgerMirrorsFrontend.
 * - `flush` leaves out the tiles the previous frame drew:
 *   ledgerMirrorsFrontend.
 * - `flush` compares the bytes only, not the drawn state:
 *   ledgerMirrorsFrontend.
 * - `flush` visits every tile it ever saw: touchesOnlyRecent.
 * - `flush` ignores `drapeCountsAsDrawn`: ledgerMirrorsFrontend.
 * - `forget` leaves the record (a later tile object reported against it):
 *   none, the record is keyed by the tile object and a forgotten tile never
 *   reports again (the TileMesh tests cover that dispose reports nothing).
 *
 * Run deeper with `FC_NUM_RUNS=2000 FC_SEED=<n>`.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
  TerrainDrapeReport,
  type DrapeReportTile,
  type SendTerrainDrapes,
} from "./drapeReport";

const PR_SEED = 20261217;

class Tile implements DrapeReportTile {
  reads = 0;
  owns = true;
  shared = false;
  constructor(
    readonly handle: bigint,
    public bytes: number,
  ) {}
  ownsHandle() {
    return this.owns;
  }
  drapeGpuBytes() {
    this.reads++;
    return this.bytes;
  }
  drapeCountsAsDrawn() {
    return this.shared;
  }
}

function recorder() {
  const send = vi.fn<SendTerrainDrapes>();
  const entries = () =>
    send.mock.calls.flatMap(([handles, bytes, drawn]) =>
      [...handles].map((handle, i) => ({
        handle,
        bytes: bytes[i],
        drawn: drawn[i] === 1,
      })),
    );
  return { send, entries };
}

describe("TerrainDrapeReport", () => {
  it("reports a drawn tile once, then nothing while it stays the same", () => {
    const { send, entries } = recorder();
    const report = new TerrainDrapeReport(send);
    const tile = new Tile(1n, 10);

    report.noteDrawn(tile);
    report.flush();
    report.noteDrawn(tile);
    report.flush();

    expect(entries()).toEqual([{ handle: 1n, bytes: 10, drawn: true }]);
  });

  it("reports a tile the frame left out as undrawn, once", () => {
    const { send, entries } = recorder();
    const report = new TerrainDrapeReport(send);
    const tile = new Tile(1n, 10);
    report.noteDrawn(tile);
    report.flush();

    report.flush();
    report.flush();

    expect(entries()).toEqual([
      { handle: 1n, bytes: 10, drawn: true },
      { handle: 1n, bytes: 10, drawn: false },
    ]);
  });

  it("carries every tile of a frame in one call", () => {
    const { send } = recorder();
    const report = new TerrainDrapeReport(send);

    report.noteDrawn(new Tile(1n, 10));
    report.noteDrawn(new Tile(2n, 20));
    report.noteChanged(new Tile(3n, 30));
    report.flush();

    expect(send).toHaveBeenCalledOnce();
    const [handles, bytes, drawn] = send.mock.calls[0];
    expect([...handles]).toEqual([1n, 2n, 3n]);
    expect([...bytes]).toEqual([10, 20, 30]);
    expect([...drawn]).toEqual([1, 1, 0]);
  });

  it("reports again what a tile still holds after the engine freed it", () => {
    const { send, entries } = recorder();
    const report = new TerrainDrapeReport(send);
    const tile = new Tile(1n, 10);
    report.noteChanged(tile);
    report.flush();

    // The atlas is shared with a mesh being replaced: nothing was freed.
    report.noteFreedByEngine(tile);
    report.flush();

    expect(entries()).toEqual([
      { handle: 1n, bytes: 10, drawn: false },
      { handle: 1n, bytes: 10, drawn: false },
    ]);
  });

  it("reports a drape another mesh shares as drawn though the frame left the tile out", () => {
    const { send, entries } = recorder();
    const report = new TerrainDrapeReport(send);
    const tile = new Tile(1n, 10);
    tile.shared = true;
    report.noteChanged(tile);
    report.flush();

    tile.shared = false;
    report.noteChanged(tile);
    report.flush();

    expect(entries()).toEqual([
      { handle: 1n, bytes: 10, drawn: true },
      { handle: 1n, bytes: 10, drawn: false },
    ]);
  });

  it("reports nothing for a tile that does not own its handle", () => {
    const { send } = recorder();
    const report = new TerrainDrapeReport(send);
    const tile = new Tile(1n, 10);
    tile.owns = false;

    report.noteDrawn(tile);
    report.noteChanged(tile);
    report.flush();

    expect(send).not.toHaveBeenCalled();
  });

  it("forgets a disposed tile", () => {
    const { send } = recorder();
    const report = new TerrainDrapeReport(send);
    const tile = new Tile(1n, 10);
    report.noteDrawn(tile);
    report.flush();

    report.forget(tile);
    report.flush();

    expect(send).toHaveBeenCalledOnce();
    expect(tile.reads).toBe(1);
  });
});

type Action =
  | { kind: "Frame"; drawn: number[]; bake: number }
  | { kind: "Change"; slot: number; bytes: number }
  | { kind: "Evict"; slot: number; keep: boolean }
  | { kind: "Replace"; slot: number; shared: boolean }
  | { kind: "Dispose"; slot: number }
  // A macro step for a state single steps rarely line up: the mesh is
  // replaced by one sharing its allocated atlas, and the engine frees the
  // new mesh's drape while the replaced one still holds the atlas.
  | { kind: "SharedEvict"; slot: number };

type Reached =
  | "undrawnReported"
  | "drawnAgain"
  | "freedButHeld"
  | "replacedDrawn"
  | "disposed";

const SLOTS = 3;
const bytes = fc.constantFrom(0, 2, 3, 5);
const slot = fc.integer({ min: 0, max: SLOTS - 1 });
const action: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("Frame" as const),
      drawn: fc.uniqueArray(fc.integer({ min: 0, max: 2 * SLOTS - 1 }), {
        maxLength: 2 * SLOTS,
      }),
      bake: bytes,
    }),
  },
  fc.record({ kind: fc.constant("Change" as const), slot, bytes }),
  fc.record({
    kind: fc.constant("Evict" as const),
    slot,
    keep: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("Replace" as const),
    slot,
    shared: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("Dispose" as const), slot }),
  fc.record({ kind: fc.constant("SharedEvict" as const), slot }),
);

/** Per handle (slot), the registered tile and a replaced one that has not
 * been disposed yet. */
type Slot = { registered?: Tile; replaced?: Tile };

function explore(actions: Action[], reached: Set<Reached>) {
  const { send, entries } = recorder();
  const report = new TerrainDrapeReport(send);
  // The engine: per handle with a live mesh, what it holds for the drape.
  const engine = new Map<bigint, { bytes: number; drawn: boolean }>();
  const slots: Slot[] = Array.from({ length: SLOTS }, () => ({}));
  let drawnLast = new Set<Tile>();
  let changed = new Set<Tile>();
  const add = (i: number, held: number) => {
    const tile = new Tile(BigInt(i + 1), held);
    if (slots[i].registered) slots[i].registered.owns = false;
    slots[i].replaced = slots[i].registered;
    slots[i].registered = tile;
    // `TileMesh.drapeCountsAsDrawn`: the replaced mesh shares the atlas.
    tile.shared = slots[i].replaced !== undefined;
    engine.set(tile.handle, { bytes: 0, drawn: false });
    report.noteChanged(tile);
    changed.add(tile);
  };
  for (let i = 0; i < SLOTS; i++) add(i, 0);

  // A rendered frame: each drawn tile bakes `bake` bytes in. A replaced
  // tile drawn bakes the shared atlas into the registered one's bytes.
  const renderFrame = (drawnSlots: number[], bake: number) => {
    const drawn = new Set<Tile>();
    for (const n of drawnSlots) {
      const s = slots[n % SLOTS];
      const tile = n < SLOTS ? s.registered : s.replaced;
      if (!tile) continue;
      report.noteDrawn(tile);
      if (tile === s.registered) {
        if (!drawnLast.has(tile) && tile.bytes > 0) reached.add("drawnAgain");
        tile.bytes = bake;
        drawn.add(tile);
      } else if (s.registered) {
        s.registered.bytes = Math.max(s.registered.bytes, bake);
        report.noteChanged(s.registered);
        changed.add(s.registered);
        reached.add("replacedDrawn");
      }
    }
    const owned = slots.flatMap((s) => (s.registered ? [s.registered] : []));
    for (const tile of owned) tile.reads = 0;
    const callsBefore = send.mock.calls.length;
    const before = entries().length;

    report.flush();

    expect(send.mock.calls.length - callsBefore, "oneCall").toBeLessThanOrEqual(
      1,
    );
    for (const entry of entries().slice(before)) {
      if (!engine.has(entry.handle)) continue;
      engine.set(entry.handle, { bytes: entry.bytes, drawn: entry.drawn });
      if (entry.bytes > 0 && !entry.drawn) reached.add("undrawnReported");
    }
    for (const tile of owned) {
      if (tile.reads > 0) {
        expect(
          drawn.has(tile) || drawnLast.has(tile) || changed.has(tile),
          "touchesOnlyRecent",
        ).toBe(true);
      }
      const record = engine.get(tile.handle);
      if (!record) continue;
      expect(
        { bytes: record.bytes, drawn: record.bytes > 0 && record.drawn },
        "ledgerMirrorsFrontend",
      ).toEqual({
        bytes: tile.bytes,
        drawn: (drawn.has(tile) || tile.shared) && tile.bytes > 0,
      });
    }
    drawnLast = drawn;
    changed = new Set();
  };
  // The engine frees the registered tile's drape; it keeps `held` bytes.
  const evict = (tile: Tile, held: number) => {
    engine.set(tile.handle, { bytes: 0, drawn: false });
    if (held > 0) reached.add("freedButHeld");
    tile.bytes = held;
    report.noteFreedByEngine(tile);
    changed.add(tile);
  };

  for (const step of actions) {
    if (step.kind === "SharedEvict") {
      if (slots[step.slot].replaced) continue;
      add(step.slot, Math.max(slots[step.slot].registered?.bytes ?? 0, 2));
      // The frame after the replacement reports the shared atlas; the next
      // engine update frees it.
      renderFrame([], 0);
      const tile = slots[step.slot].registered;
      if (tile) evict(tile, tile.bytes);
    } else if (step.kind === "Change") {
      const tile = slots[step.slot].registered;
      if (!tile) continue;
      tile.bytes = step.bytes;
      report.noteChanged(tile);
      changed.add(tile);
    } else if (step.kind === "Evict") {
      const tile = slots[step.slot].registered;
      if (!tile) continue;
      evict(tile, step.keep && slots[step.slot].replaced ? tile.bytes : 0);
    } else if (step.kind === "Replace") {
      const old = slots[step.slot].registered;
      if (slots[step.slot].replaced) continue;
      add(step.slot, step.shared && old ? old.bytes : 0);
    } else if (step.kind === "Dispose") {
      const { registered, replaced } = slots[step.slot];
      const tile = replaced ?? registered;
      if (!tile) continue;
      tile.owns = false;
      report.forget(tile);
      if (tile === registered) {
        engine.delete(tile.handle);
        slots[step.slot].registered = undefined;
      } else {
        slots[step.slot].replaced = undefined;
        // `TileMesh.dispose` has the registered mesh's report looked at again.
        if (registered) {
          registered.shared = false;
          report.noteChanged(registered);
          changed.add(registered);
        }
      }
      reached.add("disposed");
    } else {
      renderFrame(step.drawn, step.bake);
    }
  }
}

const runs = Number(process.env.FC_NUM_RUNS ?? 128);
const seed = Number(process.env.FC_SEED ?? PR_SEED);

describe("TerrainDrapeReport under random sequences", () => {
  it("keeps the engine's record equal to the registered tiles, in one call, touching only recent tiles", () => {
    const counts = new Map<Reached, number>();
    fc.assert(
      fc.property(fc.array(action, { maxLength: 32 }), (actions) => {
        const reached = new Set<Reached>();
        explore(actions, reached);
        for (const state of reached) {
          counts.set(state, (counts.get(state) ?? 0) + 1);
        }
      }),
      { seed, numRuns: runs },
    );
    // Reachability: a rule over a state no case reaches proves nothing.
    console.info(
      "drape report exploration reached",
      Object.fromEntries(counts),
    );
    for (const state of [
      "undrawnReported",
      "drawnAgain",
      "freedButHeld",
      "replacedDrawn",
      "disposed",
    ] satisfies Reached[]) {
      expect(
        counts.get(state) ?? 0,
        `reached ${state} in ${runs} runs`,
      ).toBeGreaterThanOrEqual(Math.max(1, Math.floor(runs / 32)));
    }
  });
});
