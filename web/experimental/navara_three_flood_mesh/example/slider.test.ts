// Faults planted by hand in slider.ts, each caught here:
// | # | Fault                                                         | Caught by                                   |
// | - | ------------------------------------------------------------- | ------------------------------------------- |
// | 1 | `input` calls onChange without the slider (label, value stale) | moves the slider through its input event    |
// | 2 | `input` keeps the unsnapped value instead of the slider's      | moves the slider through its input event    |
// | 3 | `input` runs while the slider is disabled                      | refuses while the slider is disabled        |
// | 4 | the input snaps to its step, so the end is out of reach        | reaches the end, off the step               |
// | 5 | an arrow key moves by 1/100 of the range, rounded back          | moves a step per arrow key and a tenth ...  |
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addTimeSlider } from "./slider";

/**
 * The part of an element the slider uses. Like a DOM element, it calls its
 * `on<type>` handler on dispatch, and a range input snaps its value to its
 * step within [min, max], as the HTML range state does.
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
    // The nearest value on the step within [min, max]; `"any"` takes any.
    // ref: https://html.spec.whatwg.org/multipage/input.html#range-state-(type=range)
    const max = Number(this.max);
    const clamped = Math.min(max, Math.max(Number(this.min), Number(v)));
    if (this.step === "any") {
      this.raw = String(clamped);
      return;
    }
    const step = Number(this.step) || 1;
    const snapped = Math.round(clamped / step) * step;
    this.raw = String(snapped > max ? Math.floor(max / step) * step : snapped);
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

const slider = (max = 100) => {
  const onChange = vi.fn();
  const timeline = addTimeSlider({
    max,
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

  it("reaches the end, off the step", () => {
    const { timeline, onChange, label } = slider(105);
    timeline.input(105);
    expect(label.textContent).toBe("105 min");
    expect(onChange).toHaveBeenLastCalledWith(105);
    timeline.input(103);
    expect(onChange).toHaveBeenLastCalledWith(100);
  });

  it("moves a step per arrow key and a tenth of the range per page key", () => {
    const { timeline, onChange, range } = slider(360);
    timeline.input(90);
    const press = (key: string) => {
      const event = new KeyboardEvent("keydown", { key, cancelable: true });
      range.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(press("ArrowRight")).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(100);
    press("ArrowUp");
    expect(onChange).toHaveBeenLastCalledWith(110);
    press("ArrowLeft");
    press("ArrowDown");
    expect(onChange).toHaveBeenLastCalledWith(90);
    press("PageUp");
    expect(onChange).toHaveBeenLastCalledWith(130);
    press("PageDown");
    expect(onChange).toHaveBeenLastCalledWith(90);
    // Other keys keep the input's own handling.
    expect(press("Home")).toBe(false);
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
