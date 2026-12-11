import type { ExampleMeta } from "../../sections";

export default {
  section: "3d",
  order: 9.5,
  title: { en: "Custom Motion", ja: "カスタム Motion" },
  description: {
    en: "Add a custom MotionDesc that walks people around a circle on the GPU.",
    ja: "人を円周に沿って GPU で歩かせる、カスタム MotionDesc を追加する。",
  },
  docs: "three/core/motion",
  since: "0.3.2",
} satisfies ExampleMeta;
