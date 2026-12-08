import type { ExampleMeta } from "../../sections";

export default {
  section: "showcase",
  order: 5,
  title: { en: "Flood Simulation", ja: "洪水シミュレーション" },
  description: {
    en: "Play a simulated Arakawa levee breach over terrain and buildings, and color the water by depth or arrival time.",
    ja: "荒川の破堤による洪水シミュレーションを地形と建物の上で再生し、水を深さや到達時間で色分けする。",
  },
  docs: "three_flood_mesh/about",
  since: "0.3.2",
} satisfies ExampleMeta;
