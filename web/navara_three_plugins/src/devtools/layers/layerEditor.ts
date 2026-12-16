import {
  MATERIAL_SCHEMA,
  materialField,
  type MaterialField,
} from "@navaramap/material-schema";
import { Color, type Layer, type LayerDescription } from "@navaramap/three";
import type { BindingParams, ButtonApi, FolderApi } from "tweakpane";

import { descriptionOf, isPlainObject } from "../../MaterialSchemaPlugin";
import { hint } from "../util/html";

const RELOAD_HINT =
  "↻ Applies to what is already drawn only after Reload layer: the engine reads it when it builds the layer. MVT and tiled layers also use it for tiles loaded later.";
const NEVER_HINT = "∅ No effect: the engine does not read this field.";

/** Materials shown first, in this order; the others follow in schema order. */
const DISPLAY_FIRST = ["polygon", "polyline"];

const displayRank = (key: string): number => {
  const i = DISPLAY_FIRST.indexOf(key);
  return i < 0 ? DISPLAY_FIRST.length : i;
};

/**
 * Material keys each layer type can carry (`MATERIAL_SCHEMA.layers`), in
 * display order.
 */
export const MATERIAL_KEYS: Record<string, string[]> = Object.fromEntries(
  Object.entries(MATERIAL_SCHEMA.layers).map(([type, keys]) => [
    type,
    [...keys].sort((a, b) => displayRank(a) - displayRank(b)),
  ]),
);

/** Keys shown even when the description does not carry them. */
const ALWAYS_SHOWN = new Set(["raster", "terrain", "model"]);

/** The fields most edited; the rest go under "More". Unknown names are skipped. */
export const COMMON: Record<string, string[]> = {
  point: [
    "show",
    "color",
    "size",
    "sizeInMeters",
    "opacity",
    "height",
    "clampToGround",
    "declutter",
  ],
  billboard: [
    "show",
    "url",
    "color",
    "size",
    "sizeInMeters",
    "opacity",
    "anchor",
    "height",
    "clampToGround",
  ],
  text: [
    "show",
    "text",
    "font",
    "color",
    "size",
    "outlineColor",
    "outlineWidth",
    "backgroundColor",
    "anchor",
    "offset",
    "declutter",
  ],
  polyline: [
    "show",
    "color",
    "width",
    "opacity",
    "clampToGround",
    "height",
    "dashArray",
    "cap",
  ],
  polygon: [
    "show",
    "color",
    "opacity",
    "transparent",
    "height",
    "extrudedHeight",
    "clampToGround",
    "outlineShow",
    "outlineColor",
    "outlineWidth",
    "wireframe",
  ],
  model: [
    "show",
    "color",
    "opacity",
    "transparent",
    "metalness",
    "roughness",
    "castShadow",
    "receiveShadow",
    "showBoundingBox",
  ],
  scatter: [
    "show",
    "url",
    "density",
    "size",
    "sizeVariation",
    "wind",
    "quality",
    "color",
    "castShadow",
    "receiveShadow",
  ],
  raster: ["show", "color", "opacity", "showBoundingBox"],
  terrain: [
    "show",
    "exaggeration",
    "exaggerationRelativeHeight",
    "skirt",
    "castShadow",
    "receiveShadow",
    "showBoundingBox",
  ],
  hillshade: ["exaggeration"],
  heatmap: ["show", "radius", "weight", "intensity", "opacity"],
  elevationHeatmap: [
    "minHeight",
    "maxHeight",
    "logarithmic",
    "logBoundary",
    "filter",
  ],
};

/** Slider ranges for fields whose meaning bounds them. */
export const RANGES: Record<
  string,
  { min: number; max: number; step?: number }
> = {
  opacity: { min: 0, max: 1, step: 0.01 },
  outlineOpacity: { min: 0, max: 1, step: 0.01 },
  metalness: { min: 0, max: 1, step: 0.01 },
  roughness: { min: 0, max: 1, step: 0.01 },
  reflectivity: { min: 0, max: 1, step: 0.01 },
  borderWidth: { min: 0, max: 0.5, step: 0.01 },
  sizeVariation: { min: 0, max: 1, step: 0.01 },
  wind: { min: 0, max: 0.2, step: 0.005 },
  rotation: { min: -180, max: 180, step: 1 },
  outlineWidth: { min: 0, max: 20, step: 0.5 },
  outlineBlur: { min: 0, max: 10, step: 0.5 },
  exaggeration: { min: 0, max: 10, step: 0.1 },
  skirtExaggeration: { min: 0, max: 10, step: 0.1 },
  pointSize: { min: 0, max: 10, step: 0.1 },
  waveExaggeration: { min: 0, max: 5, step: 0.1 },
  waveDirection: { min: 0, max: 360, step: 1 },
  emissiveIntensity: { min: 0, max: 20, step: 0.1 },
};

const AUTO = "(auto)";

function toHex(value: unknown): string | undefined {
  if (value instanceof Color) {
    return `#${value.toHex().toString(16).padStart(6, "0")}`;
  }
  if (typeof value === "number") {
    return `#${value.toString(16).padStart(6, "0")}`;
  }
  return undefined;
}

/** A default for a tooltip; only a color field's number is a hex color. */
function show(value: unknown, kind: MaterialField["kind"]): string {
  if (value === undefined) return "decided by the engine";
  const hex = kind === "color" ? toHex(value) : undefined;
  return hex ?? JSON.stringify(value);
}

/** The material keys an editor shows for a layer. */
export function materialKeys(layer: Layer): string[] {
  const desc = descriptionOf(layer) as unknown as Record<string, unknown>;
  return (MATERIAL_KEYS[desc.type as string] ?? []).filter(
    (key) => isPlainObject(desc[key]) || ALWAYS_SHOWN.has(key),
  );
}

/** Material keys a vector layer could add. */
function missingKeys(layer: Layer): string[] {
  const desc = descriptionOf(layer) as unknown as Record<string, unknown>;
  if (desc.type !== "vector") return [];
  return MATERIAL_KEYS.vector.filter((key) => !isPlainObject(desc[key]));
}

export type StyleEditorOptions = {
  /** Values of fields before this session first changed them, by `key.field`. */
  originals: Map<string, unknown>;
  /** This layer's folder open / closed state, kept across rebuilds. */
  expanded: Map<string, boolean>;
  /** Called after a change that adds a material (the form must be rebuilt). */
  onStructureChange: () => void;
  /**
   * Reload fields this session changed, by `key.field`, with the value the
   * layer was built with (see {@link recordBuiltValue}). Those whose value
   * now differs need a reload.
   */
  built: Map<string, unknown>;
  /** Re-adds the layer so every field applies. */
  onReload: () => void;
};

type Patch = Record<string, Record<string, unknown>>;

/**
 * A form for a layer's style, generated from the engine's material schema:
 * every field the material accepts, showing the layer's value or, when the
 * layer leaves it unset, the engine's default. A `•` after a name marks a
 * value set on the layer, `↻` one that applies only after a reload, `∅` one
 * the engine ignores (`MaterialField.applies`). Changes apply as you edit,
 * merged into at most one `layer.update()` per frame.
 */
export class StyleEditor {
  /** Top-level controls this editor added to the container. */
  private readonly controls: { dispose(): void }[] = [];
  private pending: Patch | undefined;
  private frame: number | undefined;
  private applyingNow = false;
  private undoButton: ButtonApi;
  private reloadButton: ButtonApi;

  constructor(
    private readonly container: FolderApi,
    private readonly layer: Layer,
    private readonly options: StyleEditorOptions,
  ) {
    for (const key of materialKeys(layer)) this.addMaterial(key);
    const missing = missingKeys(layer);
    if (missing.length > 0) {
      const state = { add: "" };
      const add = this.container
        .addBinding(state, "add", {
          label: "add style",
          options: {
            "choose…": "",
            ...Object.fromEntries(missing.map((k) => [k, k])),
          },
        })
        .on("change", (ev) => {
          if (!ev.value) return;
          this.applyNow({ [ev.value]: { show: true } });
          this.options.onStructureChange();
        });
      add.element.title =
        "Draws this layer's data with another style as well, e.g. outlines (polyline) under fills (polygon). Polylines draw polygon edges only with geometryTypes: line + polygon.";
      this.controls.push(add);
    }
    this.undoButton = this.container
      .addButton({ title: "Undo my changes" })
      .on("click", () => this.undo());
    this.controls.push(this.undoButton);
    this.reloadButton = this.container
      .addButton({ title: "Reload layer" })
      .on("click", () => this.options.onReload());
    // A layer added before descriptions were tracked has none to re-add.
    this.reloadButton.disabled = !descriptionOf(layer).type;
    this.reloadButton.element.title = this.reloadButton.disabled
      ? "Cannot reload: the layer was added before this panel started recording layer descriptions."
      : "Deletes the layer and adds it back with its current settings, so settings marked ↻ apply to everything. It comes back as a new layer (new id, drawn on top), as with Delete + Restore.";
    this.controls.push(this.reloadButton);
    this.syncUndo();
    this.syncReload();
  }

  /** True while this editor's own `layer.update()` runs. */
  isApplying(): boolean {
    return this.applyingNow;
  }

  /** Applies the change still queued for this frame. */
  flush(): void {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    const patch = this.pending;
    this.pending = undefined;
    if (patch) this.applyNow(patch);
  }

  dispose(): void {
    this.flush();
    for (const control of this.controls) control.dispose();
    this.controls.length = 0;
  }

  private addMaterial(key: string): void {
    const fields = MATERIAL_SCHEMA.materials[key];
    if (!fields) return;
    const desc = descriptionOf(this.layer) as unknown as Record<
      string,
      unknown
    >;
    const values = (isPlainObject(desc[key]) ? desc[key] : {}) as Record<
      string,
      unknown
    >;
    const folder = this.container.addFolder({
      title: key,
      expanded: this.options.expanded.get(key) ?? true,
    });
    folder.on("fold", (ev) => this.options.expanded.set(key, ev.expanded));
    this.controls.push(folder);

    const common = new Set(COMMON[key] ?? []);
    const commonFields = (COMMON[key] ?? [])
      .map((name) => fields.find((f) => f.name === name))
      .filter((f): f is MaterialField => f !== undefined);
    const otherFields = fields.filter((f) => !common.has(f.name));
    for (const field of commonFields) this.addField(folder, key, field, values);
    if (otherFields.length > 0) {
      const moreId = `${key}:more`;
      const more = folder.addFolder({
        title: `More (${otherFields.length})`,
        expanded: this.options.expanded.get(moreId) ?? false,
      });
      more.on("fold", (ev) => this.options.expanded.set(moreId, ev.expanded));
      for (const field of otherFields) this.addField(more, key, field, values);
    }
  }

  private addField(
    folder: FolderApi,
    key: string,
    field: MaterialField,
    values: Record<string, unknown>,
  ): void {
    const set = field.name in values && values[field.name] !== undefined;
    const value = set ? values[field.name] : field.default;
    const reload = field.applies === "reload";
    const mark = reload ? " ↻" : field.applies === "never" ? " ∅" : "";
    const label = `${field.name}${set ? " •" : ""}${mark}`;
    const autoLabel = `${field.name} ${AUTO}${mark}`;
    const title = [
      field.doc ?? "",
      `Default: ${show(field.default, field.kind)}.`,
      set
        ? "Set on this layer (•)."
        : "Not set on this layer: the default applies.",
      reload ? RELOAD_HINT : "",
      field.applies === "never" ? NEVER_HINT : "",
      field.note ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    const state: Record<string, unknown> = {};
    const change = (v: unknown, live: boolean) => {
      if (reload) {
        recordBuiltValue(this.options.built, this.layer, key, field.name);
      }
      if (live) this.apply(key, field.name, v, values);
      else this.applyNow(this.patchFor(key, field.name, v, values));
    };

    let api: { element: HTMLElement } | undefined;
    switch (field.kind) {
      case "boolean":
        state.v = value === true;
        api = folder
          .addBinding(state, "v", { label })
          .on("change", (ev) => change(ev.value, false));
        break;
      case "number": {
        state.v = typeof value === "number" ? value : 0;
        const params: BindingParams = { label, ...(RANGES[field.name] ?? {}) };
        api = folder
          .addBinding(state, "v", params)
          .on("change", (ev) => change(ev.value, !ev.last));
        if (value === undefined) {
          (api as { label?: string }).label = autoLabel;
        }
        break;
      }
      case "color":
        state.v = toHex(value) ?? "#ffffff";
        api = folder
          .addBinding(state, "v", {
            label: value === undefined ? autoLabel : label,
          })
          .on("change", (ev) =>
            change(new Color().setStyle(ev.value as string), !ev.last),
          );
        break;
      case "enum": {
        const options = Object.fromEntries(
          (field.options ?? []).map((o) => [o, o]),
        );
        state.v = typeof value === "string" ? value : "";
        api = folder
          .addBinding(state, "v", {
            label,
            options: value === undefined ? { [AUTO]: "", ...options } : options,
          })
          .on("change", (ev) => {
            if (ev.value) change(ev.value, false);
          });
        break;
      }
      case "enumList": {
        const current = new Set(
          Array.isArray(value) ? (value as string[]) : [],
        );
        const sub = folder.addFolder({ title: label, expanded: true });
        for (const option of field.options ?? []) {
          const s = { on: current.has(option) };
          sub.addBinding(s, "on", { label: option }).on("change", (ev) => {
            if (ev.value) current.add(option);
            else current.delete(option);
            change(
              (field.options ?? []).filter((o) => current.has(o)),
              false,
            );
          });
        }
        api = sub;
        break;
      }
      case "point": {
        const p = (value ?? { x: 0, y: 0 }) as { x: number; y: number };
        state.v = { x: p.x, y: p.y };
        api = folder.addBinding(state, "v", { label }).on("change", (ev) => {
          const v = ev.value as { x: number; y: number };
          change({ x: v.x, y: v.y }, !ev.last);
        });
        break;
      }
      case "string":
        state.v = typeof value === "string" ? value : "";
        api = folder.addBinding(state, "v", { label }).on("change", (ev) => {
          if (ev.last) change(ev.value, false);
        });
        break;
      case "list":
      case "path": {
        const kind = field.kind;
        state.v = value === undefined ? "" : JSON.stringify(listValue(value));
        const binding = folder.addBinding(state, "v", { label });
        binding.on("change", (ev) => {
          if (!ev.last) return;
          const parsed = parseJsonField(kind, String(ev.value));
          if (parsed === undefined) {
            binding.label = `${field.name} ✗`;
            return;
          }
          binding.label = label;
          change(parsed, false);
        });
        api = binding;
        break;
      }
    }
    if (api) {
      hint(
        api,
        field.kind === "list"
          ? `${title}\nEnter a JSON list, e.g. [1, 2].`
          : field.kind === "path"
            ? `${title}\nEnter a JSON key or list of keys, e.g. "class" or ["attrs", "class"].`
            : title,
      );
    }
  }

  private patchFor(
    key: string,
    name: string,
    value: unknown,
    values: Record<string, unknown>,
  ): Patch {
    const path = `${key}.${name}`;
    if (!this.options.originals.has(path)) {
      this.options.originals.set(path, values[name]);
      this.syncUndo();
    }
    return { [key]: { [name]: value } };
  }

  /** Queues a live change; drags and color picks apply once per frame. */
  private apply(
    key: string,
    name: string,
    value: unknown,
    values: Record<string, unknown>,
  ): void {
    const patch = this.patchFor(key, name, value, values);
    this.pending ??= {};
    this.pending[key] = { ...this.pending[key], ...patch[key] };
    this.frame ??= requestAnimationFrame(() => this.flush());
  }

  private applyNow(patch: Patch): void {
    this.applyingNow = true;
    try {
      this.layer.update({
        type: descriptionOf(this.layer).type,
        ...patch,
      } as unknown as LayerDescription);
    } finally {
      this.applyingNow = false;
    }
    this.syncReload();
  }

  private syncUndo(): void {
    const n = this.options.originals.size;
    this.undoButton.title =
      n > 0 ? `Undo my changes (${n})` : "Undo my changes";
    this.undoButton.disabled = n === 0;
    // `layer.update` cannot unset a field (undefined is skipped when merged),
    // so one that was unset and has no default can't be put back in place.
    const stuck = Array.from(this.options.originals)
      .filter(([path, original]) => revertValue(path, original) === undefined)
      .map(([path]) => path);
    this.undoButton.element.title =
      "Puts back every value this panel changed on this layer. A field that was unset gets its engine default." +
      (stuck.length > 0
        ? `\nCannot unset again (the engine derives them): ${stuck.join(", ")}. Delete and restore the layer to reset those.`
        : "");
  }

  private syncReload(): void {
    const desc = descriptionOf(this.layer) as unknown as Record<
      string,
      unknown
    >;
    let n = 0;
    for (const [path, built] of this.options.built) {
      const [key, name] = path.split(".");
      const group = desc[key];
      const now = isPlainObject(group) ? group[name] : undefined;
      if (!sameValue(revertValue(path, now), revertValue(path, built))) n++;
    }
    this.reloadButton.title =
      n > 0 ? `↻ Reload layer to apply (${n})` : "Reload layer";
  }

  private undo(): void {
    const patch: Patch = {};
    for (const [path, original] of this.options.originals) {
      const value = revertValue(path, original);
      if (value === undefined) continue;
      const [key, name] = path.split(".");
      patch[key] = { ...patch[key], [name]: value };
    }
    this.options.originals.clear();
    this.applyNow(patch);
    this.options.onStructureChange();
  }
}

/**
 * The value that reverts `key.field` to `original`: the original itself, or
 * the engine default when it was unset; `undefined` when the field has no
 * default (the engine derives it), which an update cannot restore.
 */
function revertValue(path: string, original: unknown): unknown {
  if (original !== undefined) return original;
  const [key, name] = path.split(".");
  return materialField(key, name)?.default;
}

/**
 * Records the value `key.name` has on `layer` as the one it was built with,
 * unless one is recorded already. Call it before changing a reload field.
 */
export function recordBuiltValue(
  built: Map<string, unknown>,
  layer: Layer,
  key: string,
  name: string,
): void {
  const path = `${key}.${name}`;
  if (built.has(path)) return;
  const group = (descriptionOf(layer) as unknown as Record<string, unknown>)[
    key
  ];
  built.set(path, isPlainObject(group) ? group[name] : undefined);
}

/** Equal field values: `Color`s by hex, lists item by item. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a instanceof Color && b instanceof Color) return a.toHex() === b.toHex();
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  }
  return false;
}

/**
 * The value of a `list` field (a JSON list) or a `path` field (a JSON
 * string, or a list of strings) typed as `text`; `undefined` when it is not
 * one.
 *
 * @internal
 */
export function parseJsonField(kind: "list" | "path", text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    return undefined;
  }
  if (kind === "list") return Array.isArray(parsed) ? parsed : undefined;
  const isPath =
    typeof parsed === "string" ||
    (Array.isArray(parsed) && parsed.every((k) => typeof k === "string"));
  return isPath ? parsed : undefined;
}

/** Typed arrays as plain arrays, for display. */
function listValue(value: unknown): unknown {
  return ArrayBuffer.isView(value)
    ? Array.from(value as unknown as Iterable<number>)
    : value;
}

/**
 * Source text that re-creates the layer: `Color`s as `setHex`, typed arrays
 * as constructors, the source as its id string.
 */
export function describeLayerAsCode(layer: Layer): string {
  const write = (value: unknown, indent: string): string => {
    if (value instanceof Color) {
      return `new Color().setHex(0x${value.toHex().toString(16).padStart(6, "0")})`;
    }
    if (ArrayBuffer.isView(value)) {
      const array = Array.from(value as unknown as Iterable<number>);
      return `new ${value.constructor.name}([${array.join(", ")}])`;
    }
    if (Array.isArray(value)) {
      return `[${value.map((v) => write(v, indent)).join(", ")}]`;
    }
    if (isPlainObject(value)) {
      const inner = indent + "  ";
      const entries = Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(
          ([k, v]) =>
            `${inner}${/^\w+$/.test(k) ? k : JSON.stringify(k)}: ${write(v, inner)},`,
        );
      return `{\n${entries.join("\n")}\n${indent}}`;
    }
    return JSON.stringify(value);
  };
  return `view.addLayer(${write(descriptionOf(layer), "")});`;
}
