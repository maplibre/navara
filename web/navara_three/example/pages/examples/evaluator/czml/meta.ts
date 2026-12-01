import type { ExampleMeta } from "../../sections";

export default {
  section: "styling",
  order: 7,
  title: { en: "CZML", ja: "CZML" },
  description: {
    en: "Play 145 years of NASA GISTEMP temperature anomaly from a CZML document: 16,000 grid cells rise and turn red as their sampled height and color blend on the GPU.",
    ja: "NASA GISTEMP の 145 年分の気温偏差を CZML で再生する。1 万 6 千の格子セルが、サンプリングされた高さと色を GPU 上で補間しながら伸び、赤く染まっていく。",
  },
  docs: "three_plugins/czmlplugin",
  since: "0.3.2",
} satisfies ExampleMeta;
