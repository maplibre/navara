import type { ExampleMeta } from "../../sections";

export default {
  section: "lighting-effect",
  order: 31,
  title: { en: "Selective Outline", ja: "Selective Outline" },
  description: {
    en: "Draw outlines around selected objects, including where they meet and along their edges.",
    ja: "指定したオブジェクトに輪郭線を付け、接する位置や面の境目にも線を引く。",
  },
  docs: "three_default_descs/effect-desc/selective-outline-effect-desc",
} satisfies ExampleMeta;
