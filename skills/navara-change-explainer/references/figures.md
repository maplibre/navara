# Mechanism figures

A mechanism figure lets the reader move the input of a mechanism and watch
each step's value change. Mermaid draws who talks to whom; it cannot draw a
texel layout or how a fraction moves with time, so those get a canvas.

## Shape

One `<figure class="mech">` per mechanism, with:

- a `<canvas>` with an `aria-label` that says what it draws;
- the controls: an `<input type="range">` with an `aria-label` for a value
  (a time, an index), or buttons that step through the stages;
- the values the reader reads, as `<output>` next to the control, and in
  the steps list above the figure (`<output data-out="…">`), so the drawing
  and the text show the same numbers;
- a `<label>` per control, and the printed values in `<output aria-live="polite">`;
- a `<figcaption>`: what to try ("move t past 30 s").

`render-check.mjs` fails the page on an uncaught error or a `console.error`,
when a figure's canvas draws nothing or its figure has no control (a
picture the reader cannot drive is an image or a diagram, not a
`figure.mech`), when one of its range inputs set to
its minimum and its maximum draws the same pixels, or when clicking one of
its buttons changes nothing. Mark a reset button `data-reset` (it changes
nothing at the defaults), and give every control an `aria-label` or text:
the check names it.

The working example is the time-axis figure in
[template.html](template.html) (`#mech-time`); copy it and change the data.

## Rules

- **The data is the worked example's.** Embed the values the steps use,
  taken from the code or a test (a fixture, a probe's output), never
  invented ones. Note where they come from in the caption when it is not
  the steps' own example.
- **Compute what the code computes.** Port the step in a few lines of JS
  (the search, the fraction, the split into high and low) and print its
  result, so a wrong port shows as a wrong number next to the code snippet.
- **One script per figure, no library.** An IIFE after the figure; read the
  colors from the page's CSS variables (`getComputedStyle`), so the figure
  follows the light and dark themes, and redraw on the
  `prefers-color-scheme` change and on resize.
- **Sharp on every screen.** Size the canvas from its CSS size times
  `devicePixelRatio` and `setTransform(dpr, …)` before drawing.
- **Keep labels inside.** Align the first and last labels of an axis to the
  edge (`textAlign`), and flip a cursor label near the right edge.
- **Open on the example.** The figure starts at the values the steps use,
  and draws from its inputs alone, so the same input always gives the same
  picture.
- **A step button builds up.** Step k draws steps 1 to k, so the earlier
  steps stay on screen.
- **Old and new side by side** when the change alters an existing
  mechanism: each step prints the old and the new value, with `rev=`
  snippets for the old code.
- **Escape embedded data.** Data inside a `<script>` that may hold
  `</script>` ends the tag early: write `<`, `>` and `&` in it as `\u003c`,
  `\u003e` and `\u0026`.
- **Show what is not drawn too.** When an input leaves the mechanism's
  range (before the first sample, an index past the end), say what happens
  ("not shown") instead of drawing nothing.

## Two layouts

### Time axis

Samples as points on an axis, the cursor at t, the interval it falls in
shaded, and the fraction printed. For searches over sorted values,
interpolation, keyframes and availability windows. See `#mech-time` in the
template.

### Grid

A data layout: one cell per texel, array element or byte, in rows and
columns as the code addresses them (`x = object, y = 0` for a per-object
texel; `(first + i) * 3 + k` for the k-th texel of sample i). The control
selects a cell; the figure highlights it and the cells it is read with, and
the readout prints its address and contents.

```html
<figure class="mech" id="mech-layout">
  <canvas aria-label="Texels of the sample texture, the selected one highlighted"></canvas>
  <div class="controls">
    <label for="mech-layout-i">sample</label>
    <input type="range" id="mech-layout-i" aria-label="sample" min="0" max="5" value="1">
    <output data-out="texel"></output>
  </div>
  <figcaption>Pick a sample: its three texels and what each holds.</figcaption>
</figure>
<script>
(() => {
  // Three texels per sample, as the packer writes them.
  const parts = ["xyz high, t high", "xyz low, t low", "heading"];
  const fig = document.getElementById("mech-layout");
  const canvas = fig.querySelector("canvas");
  const input = fig.querySelector("input");
  const color = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  function draw() {
    const dpr = devicePixelRatio || 1, w = canvas.clientWidth || 600, h = canvas.clientHeight || 180;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = color("--surface"); ctx.fillRect(0, 0, w, h);
    const i = Number(input.value), cell = (w - 24) / 18;
    for (let c = 0; c < 18; c++) {
      const mine = Math.floor(c / 3) === i;
      ctx.fillStyle = mine ? color("--accent") : color("--code-bg");
      ctx.fillRect(12 + c * cell, 40, cell - 2, cell - 2);
    }
    ctx.fillStyle = color("--fg"); ctx.font = "12px " + color("--font-mono");
    ctx.fillText(`texels ${i * 3}..${i * 3 + 2}`, 12, 24);
    fig.querySelector("output").textContent = parts.map((p, k) => `${i * 3 + k}: ${p}`).join(" · ");
  }
  input.addEventListener("input", draw);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);
  addEventListener("resize", draw);
  draw();
})();
</script>
```
