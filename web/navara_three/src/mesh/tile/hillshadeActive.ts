/**
 * Whether any hillshade slot shades the tile: a hillshade at opacity 0 is
 * drawn as no hillshade at all, so it neither needs normal-based lighting nor
 * compiles the hillshade branch. A missing opacity entry is the default 1.
 */
export function hasActiveHillshade(
  isHillshades: ArrayLike<number | boolean> | undefined,
  opacities: ArrayLike<number> | undefined,
): boolean {
  if (!isHillshades) return false;
  for (let i = 0; i < isHillshades.length; i++) {
    if (isHillshades[i] && (opacities?.[i] ?? 1) > 0) return true;
  }
  return false;
}
