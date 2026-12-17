/** A terrain tile as {@link TerrainDrapeReport} sees it. */
export type DrapeReportTile = {
  readonly handle: bigint;
  /** Whether the tile is the one registered for its handle: a mesh being
   * replaced or disposed does not report. */
  ownsHandle(): boolean;
  /** GPU bytes the tile's drape holds: the composite atlas and the drape
   * render targets. */
  drapeGpuBytes(): number;
  /** Whether the drape counts as drawn though the frame left the tile out:
   * while a mesh being replaced still holds the handle's atlas, so the
   * budget keeps charging it as it did before the replacement. */
  drapeCountsAsDrawn(): boolean;
};

/** Hands a report to the engine (`Core.reportTerrainDrapes`): per tile, its
 * handle, its drape bytes and whether the frame drew it (1) or not (0). */
export type SendTerrainDrapes = (
  handles: BigUint64Array,
  bytes: Float64Array,
  drawn: Uint8Array,
) => void;

type Reported = { bytes: number; drawn: boolean };

/**
 * Tells the engine after each rendered frame what each terrain tile's drape
 * holds and whether the frame drew it. The engine keeps an undrawn drape out
 * of the budget's usage and asks for it back (`terrain_drape_evicted`) when
 * the budget needs the room. A report looks only at the tiles drawn in this
 * frame or the previous rendered one and the tiles whose drape changed, and
 * one call carries every tile whose bytes or drawn state the engine has not
 * seen.
 */
export class TerrainDrapeReport {
  private drawn = new Set<DrapeReportTile>();
  private drawnLast = new Set<DrapeReportTile>();
  private readonly changed = new Set<DrapeReportTile>();
  /** What the engine holds for each tile; a tile it holds 0 bytes for is
   * absent. */
  private readonly reported = new Map<DrapeReportTile, Reported>();

  constructor(private readonly send: SendTerrainDrapes) {}

  /** The frame being rendered draws `tile`. */
  noteDrawn(tile: DrapeReportTile): void {
    this.drawn.add(tile);
  }

  /** `tile`'s drape bytes may have changed. */
  noteChanged(tile: DrapeReportTile): void {
    this.changed.add(tile);
  }

  /** The engine freed `tile`'s drape and now holds 0 bytes for it; what the
   * tile could not free is reported again. */
  noteFreedByEngine(tile: DrapeReportTile): void {
    this.reported.delete(tile);
    this.changed.add(tile);
  }

  /** `tile` was disposed: the engine drops its record with the mesh. */
  forget(tile: DrapeReportTile): void {
    this.drawn.delete(tile);
    this.drawnLast.delete(tile);
    this.changed.delete(tile);
    this.reported.delete(tile);
  }

  /** Reports what the engine has not seen; called once after each rendered
   * frame. */
  flush(): void {
    const handles: bigint[] = [];
    const bytes: number[] = [];
    const drawn: number[] = [];
    const visit = (tile: DrapeReportTile) => {
      if (!tile.ownsHandle()) return;
      const now = tile.drapeGpuBytes();
      const isDrawn = this.drawn.has(tile) || tile.drapeCountsAsDrawn();
      const prev = this.reported.get(tile);
      const prevBytes = prev?.bytes ?? 0;
      // With no bytes, drawn and undrawn are the same to the engine.
      if (
        now === prevBytes &&
        (now > 0 && isDrawn) === (prevBytes > 0 && !!prev?.drawn)
      ) {
        return;
      }
      if (now > 0) this.reported.set(tile, { bytes: now, drawn: isDrawn });
      else this.reported.delete(tile);
      handles.push(tile.handle);
      bytes.push(now);
      drawn.push(isDrawn ? 1 : 0);
    };
    for (const tile of this.drawn) visit(tile);
    for (const tile of this.drawnLast) {
      if (!this.drawn.has(tile)) visit(tile);
    }
    for (const tile of this.changed) {
      if (!this.drawn.has(tile) && !this.drawnLast.has(tile)) visit(tile);
    }
    if (handles.length > 0) {
      this.send(
        BigUint64Array.from(handles),
        Float64Array.from(bytes),
        Uint8Array.from(drawn),
      );
    }
    const last = this.drawnLast;
    this.drawnLast = this.drawn;
    this.drawn = last;
    this.drawn.clear();
    this.changed.clear();
  }
}
