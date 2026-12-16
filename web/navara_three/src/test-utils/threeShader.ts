import { ShaderChunk } from "three";

// three's `resolveIncludes` pattern.
const INCLUDE = /^[ \t]*#include +<([\w\d./]+)>/gm;

/** `source` with its `#include`s expanded from `ShaderChunk`, as three compiles it. */
export function resolveIncludes(source: string): string {
  return source.replace(INCLUDE, (_, name: string) => {
    const chunk = (ShaderChunk as Record<string, string | undefined>)[name];
    if (chunk === undefined) throw new Error(`three has no chunk <${name}>`);
    return resolveIncludes(chunk);
  });
}

export const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
