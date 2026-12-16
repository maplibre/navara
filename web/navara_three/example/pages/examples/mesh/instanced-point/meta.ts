import type { ExampleMeta } from "../../sections";

export default {
  section: "3d",
  order: 4.1,
  title: { en: "Instanced Points", ja: "インスタンス描画の点" },
  description: {
    en: "Draw points of a fixed size on screen at any position in one draw call.",
    ja: "画面上で一定の大きさの点を、任意の位置に 1 draw call で描く。",
  },
  docs: "three_default_descs/mesh-desc/instanced-point-mesh-desc",
  since: "0.3.2",
} satisfies ExampleMeta;
