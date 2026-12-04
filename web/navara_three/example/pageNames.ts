// Page-name rules shared by the Vite config, the scripts and the dev
// launcher, so this module must not import Node built-ins.

/** Whether a page is a curated gallery example, with an `ExampleMeta`. */
export const isGalleryExample = (name: string) => name.startsWith("examples/");

/**
 * Whether a page belongs to the curated gallery: its examples and the gallery
 * index. Every other page is a development or verification page with a
 * `DevPageMeta`.
 */
export const isGalleryPage = (name: string) =>
  name === "index" || isGalleryExample(name);

/**
 * URL name of a page outside `examples/`: dash-separated, with a trailing
 * "/index" collapsed to its parent ("dev/index" -> "dev").
 */
export const toDashUrlName = (name: string) =>
  name.replace(/\/index$/, "").replace(/\//g, "-");

/** The dev index served at `/dev`, which lists every development page. */
export const DEV_INDEX_PAGE = "dev/index";

/** Whether the dev index lists the page as a card. */
export const isDevIndexCard = (name: string) =>
  !isGalleryPage(name) && name !== DEV_INDEX_PAGE;

/**
 * Whether an index page shows the page as a card with its screenshot: the
 * gallery index shows each curated example, the dev index every other page.
 */
export const hasIndexCard = (name: string) =>
  isGalleryExample(name) || isDevIndexCard(name);

/**
 * Screenshot of a page, relative to `example/public/screenshots/` and without
 * the `.avif` extension: a curated example's path below `examples/`, any other
 * page's URL name.
 */
export const toScreenshotKey = (name: string) =>
  isGalleryExample(name) ? name.slice("examples/".length) : toDashUrlName(name);
