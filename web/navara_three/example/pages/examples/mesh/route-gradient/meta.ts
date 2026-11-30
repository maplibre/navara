import type { ExampleMeta } from "../../sections";

export default {
  section: "3d",
  order: 4.5,
  title: { en: "Route gradient", ja: "ルートのグラデーション" },
  description: {
    en: "Fade a route in just ahead of a moving vehicle with a gradient along the line.",
    ja: "ライン上のグラデーションで、走る車両のすぐ先からルートをフェードインさせる。",
  },
  docs: "three_default_descs/mesh-desc/polyline-mesh-desc#gradient",
  since: "0.3.2",
} satisfies ExampleMeta;
