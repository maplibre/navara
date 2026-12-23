import ThreeView, { Color } from "@navaramap/three";
import type { DefaultDescriptions } from "@navaramap/three-default-plugin";
import type { Feature, FeatureCollection } from "geojson";
import type { FolderApi } from "tweakpane";

import { addHandles } from "./handles";
import type { LocalFrame, LocalPoint } from "./walkArea";
import { offset, type WalkField } from "./walkField";

const HANDLE = "#ffffff";
const GIZMO = "#ff6b2c";
/** Length of the drawn normal, in metres. */
const NORMAL_LENGTH = 1;

const mm = (metres: number) => Math.round(metres * 1000) / 1000;
const text = (p: LocalPoint) => `(${mm(p.east)}, ${mm(p.north)})`;

/**
 * A point the field is asked about: the readout shows its answer there (the
 * signed distance, the foot on the boundary, the normal and the polygons
 * holding it). Once shown, a handle drags the point over the area and a line
 * to the foot with the normal drawn out of it shows the answer on the ground.
 */
export const addFieldProbe = (
  view: ThreeView<DefaultDescriptions>,
  folder: FolderApi,
  frame: LocalFrame,
  initial: WalkField | undefined,
) => {
  const options = { show: false };
  let field = initial;
  let p: LocalPoint = field?.randomPoint(0) ?? { east: 0, north: 0 };
  const readout = { text: "" };

  const answer = () => {
    if (!field) return undefined;
    const { d, foot, normal } = field.distance(p);
    return { d, foot, normal, polygons: field.polygonsAt(p) };
  };
  const line = (a: LocalPoint, b: LocalPoint): Feature => ({
    type: "Feature",
    properties: {},
    geometry: {
      type: "LineString",
      coordinates: [frame.toPosition(a), frame.toPosition(b)],
    },
  });
  const gizmo = (): FeatureCollection => {
    const at = options.show ? answer() : undefined;
    const features =
      at && Number.isFinite(at.d)
        ? [
            line(p, at.foot),
            line(at.foot, offset(at.foot, at.normal, NORMAL_LENGTH)),
            {
              type: "Feature" as const,
              properties: {},
              geometry: {
                type: "Point" as const,
                coordinates: frame.toPosition(at.foot),
              },
            },
          ]
        : [];
    return { type: "FeatureCollection", features };
  };
  const describe = () => {
    const at = answer();
    return [
      `p ${text(p)}`,
      ...(!at
        ? ["no field"]
        : [
            `d ${mm(at.d)} (${at.d < 0 ? "standable" : "off"})`,
            `foot ${text(at.foot)}`,
            `normal ${text(at.normal)}`,
            `polygons ${at.polygons.join(", ") || "-"}`,
          ]),
    ].join("\n");
  };

  const source = view.addSource({ type: "geojson", data: gizmo() });
  view.addLayer({
    type: "vector",
    source,
    polyline: {
      color: new Color().setStyle(GIZMO),
      width: 2,
      clampToGround: true,
    },
    point: {
      color: new Color().setStyle(GIZMO),
      size: 8,
      sizeInMeters: false,
      clampToGround: true,
    },
  });
  // Esc puts the point back where the drag found it.
  let before = p;
  const handles = addHandles(view, HANDLE, (_, ground, phase) => {
    if (phase === "start") {
      before = p;
      return;
    }
    p = phase === "cancel" ? before : frame.toLocal(ground);
    refresh();
  });
  const refresh = () => {
    handles.set(options.show ? [frame.toPosition(p)] : []);
    source.update({ type: "geojson", data: gizmo() });
    readout.text = describe();
  };
  refresh();

  const own = folder.addFolder({ title: "Field probe (drag the handle)" });
  own.addBinding(options, "show").on("change", refresh);
  own.addBinding(readout, "text", {
    label: "at p",
    readonly: true,
    multiline: true,
    rows: 6,
  });
  own
    .addButton({ title: "Move to a random standable point" })
    .on("click", () => {
      const next = field?.randomPoint(0);
      if (next) {
        p = next;
        refresh();
      }
    });

  return {
    setField(next: WalkField | undefined) {
      field = next;
      refresh();
    },
    // Refreshing the folder fires `change` on the box when its value moved.
    show(on: boolean) {
      options.show = on;
      own.refresh();
    },
    place(next: LocalPoint) {
      p = next;
      refresh();
    },
    /** Where the handle is on screen, in client pixels. */
    screen: () => handles.screenPosition(0),
    state: () => {
      const at = answer();
      return {
        shown: options.show,
        p: { east: mm(p.east), north: mm(p.north) },
        ...(at && {
          d: mm(at.d),
          foot: { east: mm(at.foot.east), north: mm(at.foot.north) },
          normal: { east: mm(at.normal.east), north: mm(at.normal.north) },
          polygons: at.polygons,
        }),
      };
    },
  };
};
