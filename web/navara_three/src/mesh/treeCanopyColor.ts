import {
  Color as ThreeColor,
  SRGBColorSpace,
  Vector3,
  type BufferGeometry,
  type Material,
  type Matrix4,
  type MeshStandardMaterial,
  type Texture,
} from "three";

import { Color } from "../Color";

/** One mesh of a tree model, placed in model space. */
export type ModelPart = {
  geometry: BufferGeometry;
  material: Material;
  matrix: Matrix4;
};

// Only `three`: tested without the glTF loader's worker chain.

/** A texture's average color in linear RGB; white when it cannot be read. */
function averageTextureColor(texture: Texture): ThreeColor {
  const white = new ThreeColor(1, 1, 1);
  const image = texture.image as CanvasImageSource | undefined;
  if (!image || typeof OffscreenCanvas === "undefined") return white;
  const size = 16;
  const context = new OffscreenCanvas(size, size).getContext("2d");
  if (!context) return white;
  try {
    context.drawImage(image, 0, 0, size, size);
  } catch {
    return white;
  }
  const pixels = context.getImageData(0, 0, size, size).data;
  let [r, g, b, n] = [0, 0, 0, 0];
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] === 0) continue;
    [r, g, b, n] = [r + pixels[i], g + pixels[i + 1], b + pixels[i + 2], n + 1];
  }
  if (n === 0) return white;
  const color = new ThreeColor();
  return texture.colorSpace === SRGBColorSpace
    ? color.setRGB(r / n / 255, g / n / 255, b / n / 255, SRGBColorSpace)
    : color.setRGB(r / n / 255, g / n / 255, b / n / 255);
}

/** The color of a tree model seen from above: see `treeCanopyColor`. */
export function canopyColorOf(model: {
  parts: ModelPart[];
}): Color | undefined {
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const sum = new ThreeColor(0, 0, 0);
  const triangle = new ThreeColor();
  let weight = 0;
  for (const part of model.parts) {
    const material = part.material as Partial<MeshStandardMaterial>;
    const base = material.color?.clone() ?? new ThreeColor(1, 1, 1);
    if (material.map) base.multiply(averageTextureColor(material.map));
    const position = part.geometry.attributes.position;
    const colors = part.geometry.attributes.color;
    const index = part.geometry.index;
    const count = index ? index.count : position.count;
    const vertex = (k: number) => (index ? index.getX(k) : k);
    for (let k = 0; k + 2 < count; k += 3) {
      const [i, j, l] = [vertex(k), vertex(k + 1), vertex(k + 2)];
      a.fromBufferAttribute(position, i).applyMatrix4(part.matrix);
      b.fromBufferAttribute(position, j).applyMatrix4(part.matrix);
      c.fromBufferAttribute(position, l).applyMatrix4(part.matrix);
      // Twice the area the triangle shows from above (+Y is up in glTF),
      // and how a light from above shades it against flat ground.
      const normal = b.sub(a).cross(c.sub(a));
      const up = normal.y;
      if (up <= 0) continue;
      const shade = up / normal.length();
      triangle.copy(base);
      if (colors) {
        triangle.multiply(
          new ThreeColor(
            (colors.getX(i) + colors.getX(j) + colors.getX(l)) / 3,
            (colors.getY(i) + colors.getY(j) + colors.getY(l)) / 3,
            (colors.getZ(i) + colors.getZ(j) + colors.getZ(l)) / 3,
          ),
        );
      }
      sum.add(triangle.multiplyScalar(up * shade));
      weight += up;
    }
  }
  if (weight === 0) return undefined;
  return new Color().setRGBLinear(
    sum.r / weight,
    sum.g / weight,
    sum.b / weight,
  );
}
