import type ThreeView from "../index";

import { DescRegistry } from "./DescRegistry";
import type { MotionConfig, MotionDesc } from "./MotionDesc";
import type { ViewContext } from "./ViewContext";

export type MotionDescConstructor = new (
  view: ThreeView,
  ctx: ViewContext,
  config: MotionConfig,
) => MotionDesc;

export class MotionDescRegistry extends DescRegistry<
  MotionDescConstructor,
  MotionDesc,
  MotionConfig
> {
  create(name: string, config: MotionConfig): MotionDesc {
    const MotionClass = this.getConstructor(name);
    if (!MotionClass) {
      throw new Error(`Unknown motion type: ${name}`);
    }
    return new MotionClass(this.view, this.ctx, config);
  }
}
