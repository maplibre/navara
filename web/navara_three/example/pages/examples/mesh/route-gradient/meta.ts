import type { ExampleMeta } from "../../sections";

export default {
  section: "3d",
  order: 4.5,
  title: { en: "Route gradient", ja: "ルートのグラデーション" },
  description: {
    en: "Style a navigation route up Nikko's Irohazaka with a gradient that glows at the car's front and fades over the road just driven.",
    ja: "日光いろは坂を登るナビ風のルートを、車の前で最も明るく、通った道に沿って暗くなるグラデーションで描く。",
  },
  docs: "three_default_descs/mesh-desc/polyline-mesh-desc#gradient",
  since: "0.3.2",
} satisfies ExampleMeta;
