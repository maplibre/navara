import { describe, expect, it } from "vitest";

import {
  MODEL_BATCH_SUPPORT,
  POLYGON_BATCH_SUPPORT,
  POLYLINE_BATCH_SUPPORT,
  SPRITE_BATCH_SUPPORT,
  TEXT_BATCH_SUPPORT,
  receivesTransition,
} from "./support";

describe("batch texture support", () => {
  it.each([
    ["polygon", POLYGON_BATCH_SUPPORT],
    ["polyline", POLYLINE_BATCH_SUPPORT],
    ["model", MODEL_BATCH_SUPPORT],
    ["sprite", SPRITE_BATCH_SUPPORT],
    ["text", TEXT_BATCH_SUPPORT],
  ])("lists only transitions of attributes the %s receives", (_, support) => {
    const unreceived = (support.transitions ?? []).filter(
      (key) => !receivesTransition(support, key),
    );
    expect(unreceived).toEqual([]);
  });
});
