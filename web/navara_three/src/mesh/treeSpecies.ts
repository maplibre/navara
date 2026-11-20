// Only plain math: tested without three.js or the glTF loader.

/**
 * A tree's species, as the engine sends it: the heading carries it in whole
 * turns (`heading + 360 × species`), which do not turn the tree. The engine
 * picks it while scattering, from the feature's `speciesProperty` value and
 * the weights of `models`.
 */
export function speciesOfHeading(heading: number): number {
  return Math.max(Math.floor(heading / 360), 0);
}

/** The heading without the species' whole turns, in [0, 360). */
export function headingWithoutSpecies(heading: number): number {
  return heading - 360 * speciesOfHeading(heading);
}
