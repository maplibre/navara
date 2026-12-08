// An allocation guard for tests of code that reads untrusted sizes.

/** An allocation `withAllocationLimit` stopped before it was made. */
export class AllocationLimitError extends Error {
  constructor(readonly bytes: number) {
    super(`An allocation of ${bytes} bytes was stopped.`);
  }
}

const GUARDED = [
  "ArrayBuffer",
  "Array",
  "Int8Array",
  "Uint8Array",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
] as const;

/**
 * Runs `run` with every typed array, `ArrayBuffer` and `Array` made by a
 * length refused, before it is allocated, when it takes more than `limit`
 * bytes (an `Array` slot counted as 8), or when with those made before it
 * it takes more than `total` bytes. A refused one throws
 * `AllocationLimitError` where it was asked for, so code that would allocate
 * without bound stops early instead. Resolves to the largest one asked for,
 * the bytes of all of them, and what `run` threw, if anything.
 */
export const withAllocationLimit = async (
  limit: number,
  run: () => Promise<unknown>,
  { total = Infinity }: { total?: number } = {},
) => {
  const scope = globalThis as unknown as Record<string, unknown>;
  const saved = GUARDED.map((name) => scope[name]);
  let largest = 0;
  let allocated = 0;
  GUARDED.forEach((name, i) => {
    const target = saved[i] as new (...args: unknown[]) => object;
    const bytesPer =
      name === "Array"
        ? 8
        : name === "ArrayBuffer"
          ? 1
          : (target as unknown as { BYTES_PER_ELEMENT: number })
              .BYTES_PER_ELEMENT;
    scope[name] = new Proxy(target, {
      construct(constructor, args: unknown[], newTarget) {
        const bytes =
          typeof args[0] === "number" && args.length === 1
            ? args[0] * bytesPer
            : 0;
        largest = Math.max(largest, bytes);
        if (bytes > limit || allocated + bytes > total) {
          throw new AllocationLimitError(bytes);
        }
        allocated += bytes;
        return Reflect.construct(constructor, args, newTarget) as object;
      },
    });
  });
  let error: unknown;
  try {
    await run();
  } catch (thrown) {
    error = thrown;
  } finally {
    GUARDED.forEach((name, i) => (scope[name] = saved[i]));
  }
  return { largest, allocated, error };
};
