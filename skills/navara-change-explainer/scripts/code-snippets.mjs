// Fills the code snippets of an explainer page from the repository, so the
// reader sees the lines a statement cites without opening the code.
//
//   node code-snippets.mjs <page.html>
//
// Each marker comment in the page
//
//   <!-- code: crates/a/src/lib.rs:10-20 rev=main~1 mark=main~1 "What it shows" -->
//
// is followed by a collapsed <details class="src"> holding those lines, and
// closed by <!-- /code -->. `rev` reads the file at a commit (the working tree
// when left out); `mark` highlights the lines added since that commit; `open`
// shows it unfolded. Run it again after the code moves: it replaces what it
// wrote before.
//
// The first fill adds `sha=` to the marker, a hash of the lines it read. When
// a later run reads other lines from the same range (code added or removed
// above it), it keeps that marker's snippet as it was, names it on stderr, and
// exits 1 after writing the rest: fix the range, or delete `sha=` to take the
// new lines.
//
// The lines are syntax-highlighted with Shiki (from `web/navara_three`): each
// token carries its light color in `color` and its dark one in `--shiki-dark`,
// which the template's CSS switches with the theme.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(
  new URL("../../../web/navara_three/package.json", import.meta.url),
);
const { codeToTokens } = await import(require.resolve("shiki"));

const file = process.argv[2];
if (!file) {
  console.error("usage: code-snippets.mjs <page.html>");
  process.exit(2);
}
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], {
  encoding: "utf8",
}).trim();
const git = (...args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
const escape = (text) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const LANGS = {
  rs: "rust",
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  glsl: "glsl",
  wgsl: "wgsl",
  json: "json",
  toml: "toml",
  md: "markdown",
  astro: "astro",
  css: "css",
  html: "html",
};
const THEMES = { light: "github-light", dark: "github-dark" };
// The theme's plain-text colors: left to the page's own text color.
const PLAIN = new Set(["#24292E", "#E1E4E8"]);

/** Line numbers of `path` at `rev` (or the working tree) added since `base`. */
function addedLines(path, base, rev) {
  const range = rev ? [base, rev] : [base];
  const diff = git("diff", "-U0", ...range, "--", path);
  const added = new Set();
  for (const [, start, count] of diff.matchAll(
    /^@@ .* \+(\d+)(?:,(\d+))? @@/gm,
  )) {
    const n = count === undefined ? 1 : Number(count);
    for (let i = 0; i < n; i++) added.add(Number(start) + i);
  }
  return added;
}

/** The whole file as lines of tokens, so comments spanning lines stay right. */
const highlighted = new Map();
async function tokenLines(path, rev) {
  const key = `${rev ?? ""}:${path}`;
  if (!highlighted.has(key)) {
    const source = rev
      ? git("show", `${rev}:${path}`)
      : readFileSync(`${root}/${path}`, "utf8");
    const lang = LANGS[path.split(".").pop()];
    const lines = lang
      ? (await codeToTokens(source, { lang, themes: THEMES })).tokens
      : source.split("\n").map((content) => [{ content }]);
    highlighted.set(key, lines);
  }
  return highlighted.get(key);
}

/** One line's tokens as HTML, without its first `indent` characters. */
function lineHtml(tokens, indent) {
  let skip = indent;
  let html = "";
  for (const token of tokens) {
    let text = token.content;
    if (skip > 0) {
      const cut = Math.min(skip, text.length);
      text = text.slice(cut);
      skip -= cut;
    }
    if (!text) continue;
    const style = token.htmlStyle;
    html +=
      style && !PLAIN.has(style.color)
        ? `<span style="color:${style.color};--shiki-dark:${style["--shiki-dark"]}">${escape(text)}</span>`
        : escape(text);
  }
  return html || " ";
}

async function snippet(spec) {
  const summary = spec.match(/"([^"]*)"/)?.[1] ?? "";
  const words = spec.replace(/"[^"]*"/, "").trim().split(/\s+/);
  const options = Object.fromEntries(words.slice(1).map((w) => w.split("=")));
  const [, path, from, to] = words[0].match(/^(.+):(\d+)(?:-(\d+))?$/) ?? [];
  if (!path) throw new Error(`not path:start-end: ${words[0]}`);
  const start = Number(from);
  const end = Number(to ?? from);
  const lines = (await tokenLines(path, options.rev)).slice(start - 1, end);
  if (lines.length !== end - start + 1) {
    throw new Error(`${path} has no lines ${start}-${end}`);
  }
  const texts = lines.map((tokens) => tokens.map((t) => t.content).join(""));
  const sha = createHash("sha1").update(texts.join("\n")).digest("hex").slice(0, 8);
  const indent = Math.min(
    ...texts.filter((t) => t.trim()).map((t) => t.match(/^ */)[0].length),
  );
  const added = options.mark
    ? addedLines(path, options.mark, options.rev)
    : new Set();
  const rows = lines
    .map((tokens, i) => {
      const n = start + i;
      const cls = added.has(n) ? "row add" : "row";
      return `<span class="${cls}"><span class="ln">${n}</span>${lineHtml(tokens, indent)}</span>`;
    })
    .join("");
  const where = `${path}:${start}${end === start ? "" : `-${end}`}`;
  const at = options.rev
    ? ` <span class="rev">@ ${escape(options.rev)}</span>`
    : "";
  const label = summary ? `<span class="what">${escape(summary)}</span> ` : "";
  const open = "open" in options ? " open" : "";
  const html = `<details class="src"${open}><summary>${label}<code>${escape(where)}</code>${at}</summary><pre class="code">${rows}</pre></details>`;
  if (options.sha && options.sha !== sha) {
    return { changed: `${where}: its lines changed since sha=${options.sha} (now ${sha})` };
  }
  const marker = options.sha
    ? spec
    : spec.replace(/\s*("[^"]*")?\s*$/, (quoted) =>
        quoted.trim() ? ` sha=${sha} ${quoted.trim()}` : ` sha=${sha}`,
      );
  return { marker, html };
}

const MARKER =
  /<!-- code: (.*?) -->(?:<details class="src"[^>]*>[\s\S]*?<\/details><!-- \/code -->)?/g;
const page = readFileSync(file, "utf8");
const specs = [...page.matchAll(MARKER)].map((match) => match[1]);
const results = await Promise.all(specs.map(snippet));
let i = 0;
writeFileSync(
  file,
  page.replace(MARKER, (whole) => {
    const { marker, html } = results[i++];
    return html ? `<!-- code: ${marker} -->${html}<!-- /code -->` : whole;
  }),
);
const changed = results.filter((r) => r.changed).map((r) => r.changed);
for (const message of changed) {
  console.error(`${message}: kept as it was; fix the range, or delete sha= to take the new lines`);
}
console.log(`${specs.length - changed.length} snippets filled, ${changed.length} kept`);
if (changed.length > 0) process.exitCode = 1;
