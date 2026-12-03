// Faults planted by hand in scenario.ts, each caught here: parseScenario
// accepting an unknown key (`warmupMs` for `warmupTimeoutMs`), fewer than two
// keyframes, a path of no frame, a non-integer or negative frames, or a pose
// without a field.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  parseScenario,
  poseAt,
  totalFrames,
  type Scenario,
} from "./scenario.js";

const s: Scenario = {
  keyframes: [
    { pose: { lng: 0, lat: 0, height: 100, heading: 350, pitch: -30 } },
    {
      frames: 10,
      pose: { lng: 10, lat: 5, height: 10000, heading: 10, pitch: -50 },
    },
  ],
};

describe("poseAt", () => {
  it("interpolates by frame index, height geometrically, heading the short way", () => {
    expect(totalFrames(s)).toBe(10);
    const start = poseAt(s, 0);
    expect(start.heading).toBe(350);
    expect(start.height).toBeCloseTo(100, 9);
    const mid = poseAt(s, 5);
    expect(mid.lng).toBe(5);
    expect(mid.height).toBeCloseTo(1000, 6);
    expect(mid.heading).toBeCloseTo(360, 9);
    expect(poseAt(s, 99)).toMatchObject({ lng: 10, pitch: -50, roll: 0 });
  });
});

describe("parseScenario", () => {
  const pose = { lng: 0, lat: 0, height: 100, heading: 0, pitch: -30 };
  const path = (extra: Record<string, unknown> = {}) => ({
    keyframes: [{ pose }, { frames: 10, pose }],
    ...extra,
  });

  it("reads the examples' scenario", () => {
    const file = fileURLToPath(
      new URL(
        "../../examples/cases/fuji-to-tokyo.scenario.json",
        import.meta.url,
      ),
    );
    const s = parseScenario(JSON.parse(readFileSync(file, "utf8")), file);
    expect(totalFrames(s)).toBe(720);
  });

  it("keeps what it reads", () => {
    expect(parseScenario(path({ settleTimeoutMs: 5000 }))).toEqual(
      path({ settleTimeoutMs: 5000 }),
    );
  });

  it.each([
    [path({ warmupMs: 3000 }), /unknown key "warmupMs" in the scenario/],
    [
      { keyframes: [{ pose: { ...pose, alt: 1 } }, { frames: 1, pose }] },
      /unknown key "alt" in keyframes\[0\]\.pose/,
    ],
    [{ keyframes: [] }, /needs at least two keyframes, not 0/],
    [{ keyframes: [{ pose }] }, /needs at least two keyframes, not 1/],
    [{}, /needs at least two keyframes, not undefined/],
    [{ keyframes: [{ pose }, { pose }] }, /the path has no frames/],
    [
      { keyframes: [{ pose }, { frames: 1.5, pose }] },
      /keyframes\[1\]\.frames must be an integer >= 0, not 1\.5/,
    ],
    [
      { keyframes: [{ pose }, { frames: -1, pose }] },
      /keyframes\[1\]\.frames must be an integer >= 0/,
    ],
    [
      { keyframes: [{ pose: { ...pose, lat: "35" } }, { frames: 1, pose }] },
      /keyframes\[0\]\.pose\.lat must be a number, not "35"/,
    ],
    [path({ settleTimeoutMs: 0 }), /settleTimeoutMs must be an integer >= 1/],
  ])("rejects %j", (json, message) => {
    expect(() => parseScenario(json)).toThrow(message);
  });
});
