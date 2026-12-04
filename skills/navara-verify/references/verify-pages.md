# Pages to check for a change

Pages are directories under `web/navara_three/example/pages/`. The dev
server's base is `/examples/`: dev pages are served at `/examples/<dir with
/ replaced by ->` (`/examples/debug-3dtiles`), curated pages
(`examples/<section>/<slug>`) at `/examples/demo/<section>/<slug>`.

## Choosing the pages

Every dev page has a `meta.ts` whose `covers` globs name the code it
exercises (navara-add-example), and `pnpm pages:for` reads them:

```sh
pnpm pages:for $(git diff --name-only <base>) $(git ls-files --others --exclude-standard)
```

`<base>` is the branch point (iteration.md); the second list adds the new
files `git diff` leaves out. It lists the pages for the changed files, best match first, with what to
look for and the query parameters each page reads; files every page
depends on (`src/core/**`, `index.ts`, …) select a page only through a
glob that names them.

1. Pages the diff adds or edits come first: they were written to show the
   change. Then the list's first entries, up to three pages.
2. When it lists nothing, or no listed page exercises the changed behaviour
   (a `*Desc` or `*Plugin`, an option or material key, behaviour over
   time), grep `pages/` for the class, option or key. A page found this way
   gets the missing glob in its `covers` in the same change; with no page
   at all, the change adds a debug page (navara-add-example).
3. A change to a public API that a gallery page uses: also open that page
   (`rg <name> web/navara_three/example/pages/examples`).

## Pick checks

A page's initial camera may leave the data a few pixels wide, so every
click lands on the ground (navara-page-testing, "Pick checks need the
target on screen"). For a change on a pick path, use a page that frames the
data, and report how many clicks hit a feature:

| Data | Page and view |
|---|---|
| 3D Tiles (b3dm, i3dm, pnts, glTF with `EXT_mesh_features`) | `debug/3dtiles?url=<tileset>` (frames the root bounding volume on load; probe action `frame()` re-frames), then `pick-oracle` or a grid of clicks |
| Vector layers, polygons, lines, labels | `debug/picking-layers` at its initial camera |
| Meshes and custom descriptors | `debug/mesh-picking` at its initial camera |
| Terrain and depth (where a pick lands, not what) | `navara-testing pick-accuracy` cases (analytic ellipsoid oracle) |
| The coordinate system of a pick's input (client vs canvas) | `debug/pick-offset-canvas`: the canvas is offset from the page origin on load. Offsetting `#navara-root` on a running page resizes the canvas and can move the camera |

A change to on-demand rendering (what happens on a map that renders only
when something changes) needs a page that renders on demand and changes
the state from a control or a probe, without camera input: a page with
`animation: true`, or one where every action forces a render, hides the
bug.

## Probe pages

A page that calls `exposeDebugProbe` (`@navaramap/three-testing`; `rg -l
exposeDebugProbe web/navara_three/example` lists them) can be checked by a
script instead of by eye. For such a
page, tier 2 runs its dataset sweep and oracles (navara-page-testing). When a
change adds a visual feature, give its debug page a probe in the same
change.

- **Datasets:** `example/pages/debug/3dtiles/datasets.ts` is the reference
  for a dataset list with expectations and pinned sources.
- **G-buffer reads:** the `debug/buffers` page shows how to read back the
  attachments.
- **An export a check needs** from `@navaramap/three-testing` or another
  published package is a public API change: ask the user before adding
  it, or keep the helper in the script.

A page without a probe is driven with Playwright or in the user's Chrome.
Record responses ≥ 400, failed requests and console errors next to the
screenshot: a resource bug shows in the network log, and a screenshot
cannot tell a texture that failed to load from a model that has none.
A 404 on a `{z}/{x}/{y}` tile URL is not a resource bug but a source with
no data there: count it per URL template, and ask the user when the
counts look wrong (navara-page-testing, "Choose the check").
