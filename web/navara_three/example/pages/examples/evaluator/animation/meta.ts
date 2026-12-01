import type { ExampleMeta } from "../../sections";

export default {
  section: "styling",
  order: 6,
  title: { en: "City Growth Timelapse", ja: "都市の成長タイムラプス" },
  description: {
    en: "Raise 20,000 Manhattan buildings in the order they were built: each rises and glows as a transition delayed to its year, blended on the GPU.",
    ja: "マンハッタンの建物 2 万棟を建築年の順に立ち上げる。建物ごとに建築年まで遅らせた transition で高さと発光を変え、GPU 上で補間する。",
  },
  docs: "three/api/feature-evaluator",
  since: "0.3.2",
} satisfies ExampleMeta;
