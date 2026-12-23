import ThreeView, { Color } from "@navaramap/three";
import type { PolygonMeshDesc } from "@navaramap/three-default-descs";
import type { DefaultDescriptions } from "@navaramap/three-default-plugin";
import type { Feature, Polygon, Position } from "geojson";
import { ListInputBindingApi, type Pane } from "tweakpane";

import { addHandles, geodetic, groundAt, handleDragging } from "./handles";
import {
  nextDraft,
  polygonFeature,
  rectangleRing,
  round,
  type Rectangle,
} from "./rectangle";
import type { WalkAreaGeoJson, WalkAreaProperties } from "./walkArea";

const HANDLE = "#ffffff";
const WALKABLE = "#0091ff";
const BLOCKED = "#ff6b2c";
const SELECTED = "#ffd400";
const FILL_OPACITY = 0.5;
const FILE_NAME = "walk-area.geojson";

type GeoJsonFeature = WalkAreaGeoJson["features"][number];
type PolygonFeature = Feature<Polygon, WalkAreaProperties>;

const isPolygon = (feature: GeoJsonFeature): feature is PolygonFeature =>
  feature.geometry.type === "Polygon";

const download = (name: string, text: string) => {
  const link = document.createElement("a");
  const href = URL.createObjectURL(
    new Blob([text], { type: "application/geo+json" }),
  );
  link.href = href;
  link.download = name;
  link.click();
  // Revoked once the click has started the download.
  setTimeout(() => URL.revokeObjectURL(href));
};

/**
 * Edits the polygons of a WalkArea collection over the imagery, each drawn as
 * a draped polygon mesh: walkable blue, blocked orange, the selected one
 * yellow with corner and centre handles. A click inside a polygon selects it;
 * dragging a corner moves that corner and dragging the centre moves the whole
 * polygon (Esc puts a drag back), the sliders lay the selected polygon down as
 * a rectangle. Create arms the next click to add a rectangle there (Esc
 * disarms), Remove deletes the selected polygon and Save downloads the
 * collection. `onChange` gets the collection after every edit. Mouse only: a
 * touch still pans the camera.
 */
export const addPolygonBuilder = (
  view: ThreeView<DefaultDescriptions>,
  pane: Pane,
  geojson: WalkAreaGeoJson,
  onChange: (collection: WalkAreaGeoJson) => void,
) => {
  const features = [...geojson.features];
  // The rectangle the sliders describe, laid around `anchor`.
  const rect: Omit<Rectangle, "lng" | "lat"> = {
    heading: -9.5,
    north: 15,
    south: 15,
    east: 20,
    west: 20,
  };
  let anchor: Position = [];
  const state = { selected: -1 };
  // The selected polygon's name and corners, as the pane and handles edit them.
  const draft: { name: string; corners: Position[] } = {
    name: "",
    corners: [],
  };
  const output = { geojson: "" };
  let drag: { before: Position[]; last: Position } | undefined;
  let created = 0;
  let placing = false;
  const setPlacing = (on: boolean) => {
    placing = on;
    view.canvas.style.cursor = on ? "crosshair" : "";
  };

  const center = (corners: Position[]): Position => [
    round(corners.reduce((sum, [lng]) => sum + lng, 0) / corners.length),
    round(corners.reduce((sum, [, lat]) => sum + lat, 0) / corners.length),
  ];
  const handlePositions = () =>
    draft.corners.length ? [...draft.corners, center(draft.corners)] : [];
  const rectangleAt = (at: Position) =>
    rectangleRing({ ...rect, lng: at[0], lat: at[1] });
  // Ray casting.
  const contains = (ring: Position[], [lng, lat]: Position) => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (
        yi > lat !== yj > lat &&
        lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
      ) {
        inside = !inside;
      }
    }
    return inside;
  };
  // The last hit: the polygon painted on top.
  const polygonAt = (at: Position) =>
    features
      .map(
        (feature) =>
          isPolygon(feature) && contains(feature.geometry.coordinates[0], at),
      )
      .lastIndexOf(true);

  // One draped polygon per feature, in the collection's order.
  const fillColor = (index: number) =>
    new Color().setStyle(
      index === state.selected
        ? SELECTED
        : features[index].properties.blocked === true
          ? BLOCKED
          : WALKABLE,
    );
  const addFill = (feature: GeoJsonFeature, index: number) =>
    isPolygon(feature)
      ? view.addMesh<PolygonMeshDesc>({
          polygon: {
            positions: feature.geometry.coordinates[0].map(geodetic),
            color: fillColor(index),
            opacity: FILL_OPACITY,
            transparent: true,
          },
          lit: false,
        })
      : undefined;
  const fills = features.map(addFill);
  const paint = (index: number) =>
    fills[index]?.update({ polygon: { color: fillColor(index) } });

  // A corner handle moves its corner; the centre handle carries them all.
  const handles = addHandles(
    view,
    HANDLE,
    (index, ground, phase) => {
      if (phase === "start") {
        drag = { before: draft.corners, last: ground };
        return;
      }
      if (!drag) return;
      if (phase === "move") {
        const dLng = ground[0] - drag.last[0];
        const dLat = ground[1] - drag.last[1];
        const centre = index === draft.corners.length;
        draft.corners = draft.corners.map(([lng, lat], i) =>
          centre || i === index
            ? [round(lng + dLng), round(lat + dLat)]
            : [lng, lat],
        );
        drag.last = ground;
        place();
        return;
      }
      if (phase === "cancel") draft.corners = drag.before;
      drag = undefined;
      anchor = center(draft.corners);
      place();
      if (phase === "end") commit();
    },
    () => (placing ? "crosshair" : ""),
  );
  const place = () => {
    handles.set(handlePositions());
    fills[state.selected]?.update({
      polygon: {
        positions: [...draft.corners, draft.corners[0]].map(geodetic),
      },
    });
  };

  const collection = (): WalkAreaGeoJson => ({
    type: "FeatureCollection",
    features: [...features],
  });
  const serialize = () => {
    output.geojson = JSON.stringify(collection(), null, 2);
  };
  const emit = () => {
    serialize();
    onChange(collection());
  };
  // With none selectable: a list without the value shown selects its first.
  const polygonOptions = () => [
    { text: "none", value: -1 },
    ...features.flatMap((feature, index) =>
      isPolygon(feature)
        ? [{ text: feature.properties.name, value: index }]
        : [],
    ),
  ];

  const folder = pane.addFolder({
    title: "Polygons (GeoJSON builder)",
    expanded: false,
  });
  const list = folder.addBinding(state, "selected", {
    view: "list",
    label: "polygon",
    options: polygonOptions(),
  });
  if (!(list instanceof ListInputBindingApi)) {
    throw new Error("The polygon list is not a list binding");
  }
  const select = (index: number) => {
    const feature = features[index];
    state.selected = feature && isPolygon(feature) ? index : -1;
    if (feature && isPolygon(feature)) {
      draft.name = feature.properties.name;
      draft.corners = feature.geometry.coordinates[0].slice(0, -1);
      anchor = center(draft.corners);
    } else {
      draft.name = "";
      draft.corners = [];
    }
    // The list binding writes `state.selected` before its change event, so
    // the previous selection is not known here.
    features.forEach((_, i) => paint(i));
    handles.set(handlePositions());
  };
  // Refreshing the pane fires `change` on the bindings whose value moved.
  let syncing = false;
  const syncPane = () => {
    syncing = true;
    folder.refresh();
    syncing = false;
  };
  list.on("change", () => {
    if (syncing) return;
    select(state.selected);
    syncPane();
  });
  // Writes the draft into the selected polygon's outer ring; holes stay.
  const commit = () => {
    const feature = features[state.selected];
    if (!feature || !isPolygon(feature)) return;
    features[state.selected] = {
      ...feature,
      properties: { ...feature.properties, name: draft.name },
      geometry: {
        type: "Polygon",
        coordinates: [
          [...draft.corners, draft.corners[0]],
          ...feature.geometry.coordinates.slice(1),
        ],
      },
    };
    list.options = polygonOptions();
    emit();
  };
  folder.addBinding(draft, "name").on("change", () => {
    if (!syncing) commit();
  });
  const rectangle = folder.addFolder({ title: "Rectangle" });
  rectangle.addBinding(rect, "heading", { min: -90, max: 90, step: 0.5 });
  for (const edge of ["north", "south", "east", "west"] as const) {
    rectangle.addBinding(rect, edge, { min: 0, max: 100, step: 0.5 });
  }
  rectangle.on("change", (ev) => {
    if (state.selected < 0) return;
    draft.corners = rectangleAt(anchor).slice(0, -1);
    place();
    if (ev.last) commit();
  });
  const create = (at: Position) => {
    created = nextDraft(features, created);
    // Painted after every polygon so far, as it is drawn on top of them.
    const order =
      Math.max(0, ...features.map((f) => f.properties.order ?? 0)) + 1;
    const feature = polygonFeature(rectangleAt(at), `draft-${created}`, {
      name: `polygon-${created}`,
      order,
    });
    features.push(feature);
    fills.push(addFill(feature, features.length - 1));
    list.options = polygonOptions();
    select(features.length - 1);
    syncPane();
    emit();
  };
  folder
    .addButton({ title: "Create (click the map)" })
    .on("click", () => setPlacing(true));
  folder.addButton({ title: "Remove" }).on("click", () => {
    if (state.selected < 0) return;
    fills[state.selected]?.delete();
    fills.splice(state.selected, 1);
    features.splice(state.selected, 1);
    state.selected = -1;
    list.options = polygonOptions();
    select(polygonOptions()[0]?.value ?? -1);
    syncPane();
    emit();
  });
  folder.addBinding(output, "geojson", {
    readonly: true,
    multiline: true,
    rows: 4,
  });
  folder
    .addButton({ title: "Save" })
    .on("click", () => download(FILE_NAME, output.geojson));
  folder
    .addButton({ title: "Copy GeoJSON" })
    .on("click", () => navigator.clipboard.writeText(output.geojson));

  view.on("click", (event) => {
    if (handleDragging()) return;
    const ground = groundAt(view, event.clientX, event.clientY);
    if (!ground) return;
    if (placing) {
      setPlacing(false);
      create(ground);
      return;
    }
    const index = polygonAt(ground);
    if (index >= 0 && index !== state.selected) {
      select(index);
      syncPane();
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setPlacing(false);
  });

  select(polygonOptions()[0]?.value ?? -1);
  syncPane();
  serialize();
};
