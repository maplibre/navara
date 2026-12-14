import type { ExampleMeta } from "../../sections";

export default {
  section: "showcase",
  order: 5,
  title: { en: "Flood and Tsunami", ja: "洪水と津波" },
  description: {
    en: "Play a simulated Arakawa levee breach or a tsunami at Minami, Tokushima over terrain and buildings, and color the water by depth, arrival time or flow speed.",
    ja: "荒川の破堤による洪水と徳島県美波町の津波のシミュレーションを地形と建物の上で再生し、水を深さ・到達時間・流速で色分けする。",
  },
  docs: "three_flood_mesh/about",
  since: "0.3.2",
} satisfies ExampleMeta;
