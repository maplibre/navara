---
name: navara-shader-quality
description: >
  Balancing image quality and speed for shaders and effects on Navara
  (@navaramap/three): custom EffectDesc / MeshDesc materials, post-processing
  passes, and quality options or presets of built-in effects. Use when
  writing or tuning a shader or effect for performance, adding a `quality`
  option, choosing what a lower quality level may degrade, or judging
  whether a change made an effect look worse or run slower. Not for how to
  write a descriptor in the first place (navara-usage
  `references/custom-desc.md`) or for making the page measurable
  (navara-page-testing).
---

# Shader quality vs. speed

A shader has no external standard for "good enough": what may be given up
for speed is a decision the user makes, and the result is a project design
rule (what each quality level drops). The measurements below make
that decision concrete; they do not replace it.

## The quality contract

- Expose a single `quality: Quality` (`"low" | "medium" | "high" | "ultra"`,
  exported by `@navaramap/three`) rather than a boolean or a library-specific
  preset type, and let fine-grained knobs override it. An explicit knob
  keeps its value when `quality` changes later, after the effect is mounted
  too; check that path, since a setter that reapplies the preset breaks it.
- An effect that wraps a library with its own presets maps them onto the
  four levels: say which preset (and knob values) each level uses, and
  which presets are left out and why. The mapping is part of the decision
  the user approves.
- Replacing a library preset type with `Quality`, or changing the default
  level, changes the public API or what existing pages render: offer the
  migration options (keep the old option as a deprecated alias, accept both,
  break) and recommend one.
- Document, per level, which **quality axis** it gives up. Quality is not one
  number; the axes that matter are:
  - **shape** — silhouettes, edges, structure;
  - **density / coverage** — how much of the effect is there;
  - **temporal stability** — flicker or crawling between frames;
  - **resolution** — blur, aliasing, banding;
  - **color** — hue and tone shifts.
- A lower level that degrades the axis the user asked to keep is not a
  valid level; drop it or change what it trades.

## Procedure

1. **Ask what the effect must preserve**, and on which hardware (desktop,
   mobile) it must hit which frame cost. Write both down; they are the
   acceptance criteria. Ask together with the measurement plan, so the
   user approves both at once. The plan is a table with every cell filled
   ("none" is an answer):

   | Item                                                                                                                    | Plan |
   | ----------------------------------------------------------------------------------------------------------------------- | ---- |
   | Axes to preserve, hardware and frame-cost budget                                                                        |      |
   | Pose and the mask's share of the frame (step 2)                                                                         |      |
   | Idle wait and the frame-clock inputs frozen, and how (step 2)                                                           |      |
   | A/A floor: captures and page loads (step 3)                                                                             |      |
   | Cost formula and rounds (`shader-sweep --rounds`, at least 3)                                                           |      |
   | What bounds the cost (fill rate, texture fetches, passes, samples)                                                      |      |
   | Metrics (step 4) and the reference config                                                                               |      |
   | Candidate configs and their count                                                                                       |      |
   | Build measured (dev or release WASM), viewport and DPR                                                                  |      |
   | Open decisions, each with a recommendation (API migration, preset mapping, default level, other public API or defaults) |      |

2. **Fix the conditions.** A pose where the effect covers the screen (report
   the mask's share of the frame; a pose where the effect touches a tenth
   of it measures mostly the rest of the frame), all
   streaming settled (wait for `idle`), and everything driven by the frame
   clock stopped or fixed: animations, transitions, time of day, any
   `uTime`. Without that, two captures of the same
   build differ more than two quality levels do.
3. **Measure the noise floor:** capture the same configuration twice, in
   separate page loads, averaging 8 frames each. Only differences above
   this floor count. One capture can be an outlier (a tile that arrived
   late), so a config you would reject or pick for a level is decided only
   if a second run of the sweep agrees; `ab-visual` does this itself by
   capturing every variant at least twice (A/A and B/B).
4. **Sweep the candidates** (quality levels, iteration counts, resolution
   scale, sample counts). Start from the levels and vary one knob at a time
   around them; a full grid multiplies captures without telling you more.
   For each: the effect's cost per frame, and inside
   the effect mask (pixels the effect changes at all): SSIM, PSNR, the
   99th-percentile difference, the worst window's SSIM (a local shape break
   hides in the mean), and the temporal standard deviation over the 8 frames.
   - **Cost** is the synchronized frame time minus that of the effect-off
     config. A saving claimed for a level names what bounds the cost there
     (fill rate, texture fetches, passes, samples) and shows the knob
     reduces it. A GPU timer query is only usable when its value is below the
     frame interval; on some drivers (ANGLE on Metal) it measures a span
     that includes CPU work and overstates differences several times.
     `gpu-time` and `shader-sweep` report both and say which to trust.
   - **The reference** is the most expensive setting, captured the way the
     candidates are: a temporally jittered candidate compared with an
     unjittered reference is penalized for its noise twice. State which
     reference you used.
   - **A metric you write yourself** (motion crawl, a custom score) is an
     oracle: see it separate a known bad case from the reference (planted
     noise, a config you know crawls) before reading its numbers, and see
     it stay low on a difference of another axis (the reference blurred,
     dimmed or shifted, stable over time). A metric that fires on both
     mixes the axes. Report every calibration case with its value, the
     ones that fired included, and say which conclusions they limit. An A/A of zero on a deterministic render proves
     nothing about it.
   - **Compare like with like:** a claim that one knob causes a change
     comes from configs that differ in that knob only.
5. **Decide**
   - within the noise floor → accept the faster one;
   - a cost above the base build's floor (GL calls, allocations, bytes,
     frame time) → only if the plan names it and the user agrees;
   - degradation only on axes the user did not prioritize → show the
     comparison sheet and let the user decide;
   - degradation on a prioritized axis → reject, or show the sheet and let
     the user decide. Judging a measured drop as "about the same" yourself
     is not a decision.
   - An acceptance criterion (a cost budget) is met only when every pose
     and every repeated run agrees. Report each run with its min–max, the
     ones that disagree included; when runs disagree beyond the floor, the
     criterion is undecided, not met.
6. **When no single setting fits,** make the points of the quality/speed
   frontier the `quality` levels, and document what each one drops.
   Present the levels as a table, every cell filled:

   | Level | Config | Cost (min–max per run) | Each prioritized axis's metric vs the reference, and vs the config it replaces | Axis it gives up | Within the floor? |
   | ----- | ------ | ---------------------- | ------------------------------------------------------------------------------ | ---------------- | ----------------- |

   A prioritized axis that drops beyond the floor goes to the user with
   the sheet, whatever a crop looks like to you. "A dominates B" holds
   only when every metric in the row agrees, the worst window included.

7. **Mobile decisions are confirmed on a device**; desktop GPU numbers do not
   transfer.
8. **Report** the scope: release or dev WASM, GPU and driver, viewport and
   DPR, poses with their mask share, and runs per config. A check that
   the shipped `quality` path renders like the measured knobs is rerun
   after the last code change.

## Tools (`@navaramap/three-testing`)

The sweep, the A/A floor, the masks and the comparison sheets come from the
`navara-testing` CLI; run each command with `--help` and treat it as a black
box. Making the page measurable (probe, freezing animation, poses) is in the
navara-page-testing skill.

```sh
navara-testing shader-sweep --url <page> --configs sweep.json --effect <key> --out <dir>
navara-testing gpu-time --cases cases.json --variants a=<port>,b=<port> --rounds 3
navara-testing ab-visual --cases cases.json --variants a=<port>,b=<port> --out <dir>
```

A sweep file names a `reference` config, a `maskFrom` config with the
effect off, and `configs`, each a `name` and the fields `set` assigns on the
effect's raw object. The reference is captured again on a separate page load
for the A/A floor, and each config starts from the page-load values, so
configs do not leak into each other.
[references/clouds-sweep.json](references/clouds-sweep.json) is a complete one.

## Judging images with an LLM

Metrics say _that_ two images differ, not _how_. For a flagged case, let a
reviewer (a person or a model) compare the blind sheets that `ab-visual`
writes — the two crops in random X/Y order with a difference heatmap — and
describe the difference: hue, position, shape, noise. Then confirm the
explanation with a measurement (re-capture with the suspected cause frozen
or removed). The verdict comes from the re-measurement, never from the
description alone; a described difference that disappears when the
suspected cause is frozen was a harness problem.

## Red flags

- A/A SSIM well below 0.99 inside the mask: something still animates or
  streams; fix the conditions before comparing.
- A single "quality score" for an effect: split it into axes.
- FPS or the engine's self-reported timings as the speed metric: use the
  synchronized frame time, and alternate A/B for at least 3 rounds.
- SSIM read as a ranking across kinds of change: it ranks blur, noise, JPEG
  and shift like dssim, but weighs a brightness offset lighter than noise.
  Compare like with like.
- Only the mean SSIM compared: a stepped (contour-like) edge can keep the
  mean high and drop the worst window far below the others.
