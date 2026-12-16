import ThreeView from "@navaramap/three";
import {
  DefaultPlugin,
  type DefaultDescriptions,
} from "@navaramap/three-default-plugin";
import {
  CZMLPlugin,
  TileJsonPlugin,
  type CZMLDocument,
} from "@navaramap/three-plugins";
import { Pane } from "tweakpane";

import { CZML_DATASETS, FONT_DATASETS } from "../../../helpers/constants";

export type CustomDescriptions = DefaultDescriptions;

const TIME_FORMAT = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  dateStyle: "short",
  timeStyle: "short",
});

const URL_PARAM = "url";
const CUSTOM = "custom";

export async function run() {
  const view = new ThreeView<CustomDescriptions>({});
  view.addPlugin(new DefaultPlugin());
  const tilejson = new TileJsonPlugin();
  view.addPlugin(tilejson);
  const czml = new CZMLPlugin();
  view.addPlugin(czml);

  await view.init();

  // A CZML label names a font by its CSS family, which is registered here
  // under that name with the font the labels are drawn in.
  view.addFontFamily({
    family: "Lucida Console",
    faces: [{ url: FONT_DATASETS.LineSeedJP.url, unicodeRanges: [] }],
  });

  view.atmosphere.date = new Date("2026-07-16T03:00:00Z");
  view.addLight({ ambient: { intensity: 1 } });
  view.addLight({ sun: { intensity: Math.PI } });

  const basemap = await tilejson.addSource({
    type: "raster-tile",
    url: "https://papers.reearth.land/styles/papers-dark/tilejson.json",
  });
  view.addLayer({ type: "raster", source: basemap });

  const customUrl = new URLSearchParams(location.search).get(URL_PARAM);

  const params = {
    dataset: (customUrl ? CUSTOM : "plateauStrandedCommuters") as
      keyof typeof CZML_DATASETS | typeof CUSTOM,
    playing: true,
    duration: 20,
    progress: 0,
    time: "",
  };

  let doc: CZMLDocument | undefined;

  const play = () => {
    if (!doc) return;
    if (!params.playing) {
      doc.pause();
      return;
    }
    const last = doc.times.length - 1;
    const interval = doc.clock.interval;
    if (last > 0) {
      // The samples are unevenly spaced (an hour to days apart), so the
      // playback moves through them by index rather than by time.
      doc.play({ sampleDuration: (params.duration * 1000) / last });
    } else if (interval) {
      // Without samples the document only changes where an availability
      // starts or stops, so the playback moves through its clock interval.
      const length = interval.stop.getTime() - interval.start.getTime();
      doc.play({ speed: length / (params.duration * 1000) });
    }
  };

  const seek = () => {
    if (!doc) return;
    const last = doc.times.length - 1;
    const interval = doc.clock.interval;
    if (last > 0) {
      doc.setSample(params.progress * last);
    } else if (interval) {
      const start = interval.start.getTime();
      doc.setTime(start + params.progress * (interval.stop.getTime() - start));
    }
  };

  // Set while the pane shows the playback, which is not a seek.
  let showing = false;
  const showPlayback = () => {
    if (!doc) return;
    const last = doc.times.length - 1;
    const interval = doc.clock.interval;
    const time = doc.time;
    if (last > 0) {
      params.progress = (doc.sample ?? 0) / last;
    } else if (interval && time) {
      const start = interval.start.getTime();
      params.progress =
        (time.getTime() - start) / (interval.stop.getTime() - start);
    }
    params.time = time ? TIME_FORMAT.format(time) : "";
    showing = true;
    pane.refresh();
    showing = false;
  };

  const pane = new Pane({ title: "CZML" });
  const datasetBinding = pane.addBinding(params, "dataset", {
    options: {
      "Stranded commuters (polygons)": "plateauStrandedCommuters",
      "Pedestrian volume (polylines)": "plateauPedestrianVolume",
      "Temperature anomaly (polygons)": "gistempWarming",
      "People flow in Shibuya (moving models)": "plateauShibuyaPeopleFlow",
      ...(customUrl ? { [`?${URL_PARAM}=`]: CUSTOM } : {}),
    },
  });
  pane.addBinding(params, "playing").on("change", play);
  pane.addBinding(params, "duration", { min: 5, max: 120 }).on("change", () => {
    if (!showing) play();
  });
  pane.addBinding(params, "progress", { min: 0, max: 1 }).on("change", () => {
    if (!showing) seek();
  });
  pane.addBinding(params, "time", { readonly: true });

  let loads = 0;
  const load = async () => {
    const dataset =
      params.dataset === CUSTOM ? undefined : CZML_DATASETS[params.dataset];
    const url = dataset?.url ?? customUrl;
    if (!url) return;
    const current = ++loads;
    doc?.delete();
    doc = undefined;
    view.attribution?.remove(Object.values(CZML_DATASETS));
    const loaded = await czml.load({ url });
    if (current !== loads) {
      loaded.delete();
      return;
    }
    doc = loaded;
    if (dataset) view.attribution?.add([dataset]);

    params.progress = 0;
    seek();
    play();

    if (doc.bounds) {
      const { west, south, east, north } = doc.bounds;
      view.setCamera({
        lng: (west + east) / 2,
        lat: (south + north) / 2,
        height: 0,
        // Far enough to take in the extent, 111 km per degree of latitude.
        distance: (north - south) * 111_000 * 2,
        heading: 20,
        pitch: -35,
        roll: 0,
      });
    }
  };
  datasetBinding.on("change", () => void load());
  await load();

  const tick = () => {
    requestAnimationFrame(tick);
    showPlayback();
  };
  requestAnimationFrame(tick);
}
