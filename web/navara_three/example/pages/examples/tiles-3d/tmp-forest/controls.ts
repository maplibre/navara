import {
  addControlsHelp,
  type ControlBinding,
} from "../../../../helpers/controlsHelp";

export type Mode = "fox" | "pigeon" | "free";

const BINDINGS: Record<Mode, ControlBinding[]> = {
  fox: [
    ["Walk", "W / S"],
    ["Turn", "A / D"],
    ["Run", "Shift"],
    ["First ⇄ third person", "V"],
    ["Look around", "Alt + drag"],
    ["Fox / pigeon / free", "1 / 2 / 3"],
  ],
  pigeon: [
    ["Fly", "W / S"],
    ["Turn", "A / D"],
    ["Up / down", "Space / Ctrl"],
    ["Flap fast", "Shift"],
    ["Look around", "Alt + drag"],
    ["Fox / pigeon / free", "1 / 2 / 3"],
  ],
  free: [
    ["Orbit", "Drag"],
    ["Zoom", "Scroll"],
    ["Fox / pigeon / free", "1 / 2 / 3"],
  ],
};

const TITLES: Record<Mode, string> = {
  fox: "Fox",
  pigeon: "Pigeon",
  free: "Free camera",
};

export const createControlsHelp = () => {
  const help = addControlsHelp(TITLES.fox, BINDINGS.fox);
  return {
    setMode(mode: Mode) {
      help.setBindings(TITLES[mode], BINDINGS[mode]);
    },
  };
};

// Median time between animation frames over the last half second.
export const watchFrameTime = (onUpdate: (ms: number) => void) => {
  const samples: number[] = [];
  let prev = performance.now();
  let lastReport = prev;
  const tick = (time: number) => {
    samples.push(time - prev);
    prev = time;
    if (time - lastReport > 500 && samples.length > 0) {
      samples.sort((a, b) => a - b);
      onUpdate(samples[samples.length >> 1]);
      samples.length = 0;
      lastReport = time;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};
