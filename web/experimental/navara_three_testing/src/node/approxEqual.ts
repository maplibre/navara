// reference: none, a tolerance helper for comparisons, not a decoder of a standard.
/**
 * Deep equality with a relative tolerance on numbers (`1e-5`, absolute
 * below 1), for comparing float32 round trips.
 */
export function approxEqual(a: unknown, b: unknown, rel = 1e-5): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= rel * Math.max(1, Math.abs(b));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((x, i) => approxEqual(x, b[i], rel))
    );
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const A = a as Record<string, unknown>;
    const B = b as Record<string, unknown>;
    return (
      Object.keys(B).every((k) => approxEqual(A[k], B[k], rel)) &&
      Object.keys(A).every((k) => k in B)
    );
  }
  return a === b;
}
