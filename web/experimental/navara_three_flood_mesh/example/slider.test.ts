// Faults planted by hand in slider.ts, each caught here:
// | # | Fault                                                         | Caught by                                   |
// | - | ------------------------------------------------------------- | ------------------------------------------- |
// | 1 | `input` calls onChange without the slider (label, value stale) | moves the slider through its input event    |
// | 2 | `input` keeps the unsnapped value instead of the slider's      | moves the slider through its input event    |
// | 3 | `input` runs while the slider is disabled                      | refuses while the slider is disabled        |
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addTimeSlider } from "./slider";

/**
 * The part of an element the slider uses. Like a DOM element, it calls its
 * `on<type>` handler on dispatch, and a range input snaps its value to its
 * step within [min, max].
 */
class FakeElement extends EventTarget {
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  type = "";
  min = "";
  max = "";
  step = "";
  disabled = false;
  textContent = "";
  title = "";
  private raw = "";
  get value() {
    return this.raw;
  }
  set value(v: string) {
    if (this.type !== "range") {
      this.raw = v;
      return;
    }
    const step = Number(this.step) || 1;
    const snapped = Math.round(Number(v) / step) * step;
    this.raw = String(
      Math.min(Number(this.max), Math.max(Number(this.min), snapped)),
    );
  }
  append(...children: FakeElement[]) {
    this.children.push(...children);
  }
  appendChild(child: FakeElement) {
    this.children.push(child);
    return child;
  }
  remove() {}
  getBoundingClientRect() {
    return { width: 10 };
  }
  override dispatchEvent(event: Event) {
    const result = super.dispatchEvent(event);
    const handler = (this as unknown as Record<string, unknown>)[
      `on${event.type}`
    ];
    if (typeof handler === "function") handler.call(this, event);
    return result;
  }
}

let body: FakeElement;
beforeEach(() => {
  body = new FakeElement();
  vi.stubGlobal("document", {
    body,
    createElement: () => new FakeElement(),
  });
  vi.stubGlobal(
    "Option",
    class extends FakeElement {
      constructor(label: string, value: string) {
        super();
        this.textContent = label;
        this.value = value;
      }
    },
  );
  vi.stubGlobal("cancelAnimationFrame", () => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const slider = () => {
  const onChange = vi.fn();
  const timeline = addTimeSlider({
    max: 100,
    value: 0,
    step: 10,
    playSpeed: () => 1,
    format: (minutes) => `${minutes} min`,
    disabledLabel: "Whole flood",
    onChange,
  });
  const bar = body.children[0];
  const range = bar.children.find((c) => c.type === "range");
  if (!range) throw new Error("no range input");
  const label = bar.children[bar.children.indexOf(range) + 1];
  return { timeline, onChange, range, label };
};

describe("addTimeSlider input", () => {
  it("moves the slider through its input event", () => {
    const { timeline, onChange, range, label } = slider();
    timeline.input(37);
    expect(range.value).toBe("40");
    expect(label.textContent).toBe("40 min");
    expect(onChange).toHaveBeenCalledExactlyOnceWith(40);
  });

  it("refuses while the slider is disabled", () => {
    const { timeline, onChange, range, label } = slider();
    timeline.setEnabled(false);
    expect(() => timeline.input(40)).toThrow(/disabled/);
    expect(onChange).not.toHaveBeenCalled();
    expect(range.value).toBe("0");
    expect(label.textContent).toBe("Whole flood");
    timeline.setEnabled(true);
    timeline.input(20);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(20);
  });
});
