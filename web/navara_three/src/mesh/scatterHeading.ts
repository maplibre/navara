// Only plain math: tested without three.js or the glTF loader.

/**
 * A scatter instance's model, as the engine sends it: the heading carries it
 * in whole turns (`heading + 360 × model`), which do not turn the instance.
 * The engine picks it while scattering, from the feature's `modelProperty`
 * value and the weights of `models`.
 */
export function modelOfHeading(heading: number): number {
  return Math.max(Math.floor(heading / 360), 0);
}

/** The heading without the model's whole turns, in [0, 360). */
export function headingWithoutModel(heading: number): number {
  return heading - 360 * modelOfHeading(heading);
}
