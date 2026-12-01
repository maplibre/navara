import type { ExampleMeta } from "../../sections";

export default {
  section: "styling",
  order: 5,
  title: { en: "Transitions", ja: "トランジション" },
  description: {
    en: "Raise vector tile buildings as they load, and blend the color of a building on hover and click.",
    ja: "ベクタタイルの建物を読み込まれた時に立ち上げ、ホバーとクリックで建物の色を補間して切り替える。",
  },
  docs: "three/api/feature-evaluator",
  since: "0.3.2",
} satisfies ExampleMeta;
