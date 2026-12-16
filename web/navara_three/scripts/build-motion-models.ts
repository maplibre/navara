/**
 * Builds the models the `examples/mesh/motion` and `examples/mesh/custom-motion`
 * examples move, as light as a crowd of thousands needs: each stands on its
 * origin, faces +Z (the front of an object a motion moves) and is in meters.
 * They load them from `example/public/glTF/motion/`, `examples/mesh/motion`
 * all three and `examples/mesh/custom-motion` the person, and play the clips
 * by name (`walk0` to `walk3`).
 *
 * - `person.glb`: a pictogram 1.7 m tall, a sphere for the head and cylinders
 *   for the body, arms and legs. The arms and legs are nodes of their own
 *   that turn at the shoulder and the hip, and the clips `walk0` to `walk3`
 *   swing them through one stride a second, each a quarter of a stride after
 *   the one before.
 * - `car.glb`: a car 4.6 m long, a box for the body, a cabin whose sides
 *   are trapezoids, a flat roof and cylinders for the wheels.
 * - `bus.glb`: a bus 10.5 m long in the car's color, a box for the body, a
 *   band of windows around it, a taller windscreen and cylinders for the
 *   wheels.
 *
 * Usage:
 *   pnpm tsx scripts/build-motion-models.ts example/public/glTF/motion
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  AnimationClip,
  BoxGeometry,
  BufferGeometry,
  CylinderGeometry,
  ExtrudeGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Quaternion,
  QuaternionKeyframeTrack,
  Shape,
  SphereGeometry,
  Vector2,
  Vector3,
} from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";

const output = process.argv[2];
if (!output) {
  console.error("Usage: build-motion-models.ts <output-directory>");
  process.exit(1);
}
mkdirSync(output, { recursive: true });

const _up = new Vector3(0, 1, 0);

/** A cylinder of `radius` from `a` to `b`, with positions and normals only. */
function cylinder(
  a: Vector3,
  b: Vector3,
  radius: number,
  segments = 8,
): BufferGeometry {
  const axis = new Vector3().subVectors(b, a);
  const geometry = new CylinderGeometry(
    radius,
    radius,
    axis.length(),
    segments,
    1,
  );
  geometry.applyQuaternion(
    new Quaternion().setFromUnitVectors(_up, axis.clone().normalize()),
  );
  const middle = new Vector3().addVectors(a, b).multiplyScalar(0.5);
  geometry.translate(middle.x, middle.y, middle.z);
  geometry.deleteAttribute("uv");
  return geometry;
}

/** A box from `min` to `max`, with positions and normals only. */
function box(min: Vector3, max: Vector3): BufferGeometry {
  const size = new Vector3().subVectors(max, min);
  const geometry = new BoxGeometry(size.x, size.y, size.z);
  const center = new Vector3().addVectors(min, max).multiplyScalar(0.5);
  geometry.translate(center.x, center.y, center.z);
  geometry.deleteAttribute("uv");
  return geometry;
}

function merge(parts: BufferGeometry[]): BufferGeometry {
  // Indexed and non-indexed parts only merge once all are non-indexed.
  const mixed = parts.some((g) => g.index) && parts.some((g) => !g.index);
  const merged = mergeGeometries(
    mixed ? parts.map((g) => (g.index ? g.toNonIndexed() : g)) : parts,
  );
  if (!merged) throw new Error("the parts do not share their attributes");
  return merged;
}

const material = (color: number) =>
  new MeshStandardMaterial({ color, roughness: 0.6, metalness: 0 });

// The person.
const STRIDE_S = 1;
const PHASES = 4;
// Largest swing either way, in degrees.
const LEG_SWING = 25;
const ARM_SWING = 20;
const KEYS = 16;

const personMaterial = material(0x0091ff);
const person = new Group();
person.name = "person";
const hip = new Vector3(0, 0.88, 0);
const shoulder = new Vector3(0, 1.36, 0);
const head = new SphereGeometry(0.13, 12, 8);
head.translate(0, 1.57, 0);
head.deleteAttribute("uv");
const torso = new Mesh(
  merge([head, cylinder(hip, new Vector3(0, 1.42, 0), 0.09)]),
  personMaterial,
);
torso.name = "torso";
person.add(torso);

/**
 * A limb from `at` to `end` as a node at `at` that turns about X, which
 * swings it forward and back.
 */
function joint(name: string, at: Vector3, end: Vector3): Group {
  const node = new Group();
  node.name = name;
  node.position.copy(at);
  const mesh = new Mesh(
    cylinder(new Vector3(), end.clone().sub(at), 0.055),
    personMaterial,
  );
  mesh.name = `${name}Mesh`;
  node.add(mesh);
  person.add(node);
  return node;
}

const legs = [
  joint("legLeft", hip, new Vector3(0.17, 0, 0)),
  joint("legRight", hip, new Vector3(-0.17, 0, 0)),
];
const arms = [
  joint("armLeft", shoulder, new Vector3(0.3, 0.92, 0)),
  joint("armRight", shoulder, new Vector3(-0.3, 0.92, 0)),
];

/** The walk starting `phase` strides in: each arm swings with the other leg. */
function walk(name: string, phase: number): AnimationClip {
  const times = Array.from(
    { length: KEYS + 1 },
    (_, i) => (i / KEYS) * STRIDE_S,
  );
  const _q = new Quaternion();
  const _x = new Vector3(1, 0, 0);
  const track = (node: Group, degrees: number, side: number) => {
    const values = times.flatMap((t) => {
      const angle =
        side *
        Math.sin(2 * Math.PI * (t / STRIDE_S + phase)) *
        ((degrees * Math.PI) / 180);
      return _q.setFromAxisAngle(_x, angle).toArray();
    });
    return new QuaternionKeyframeTrack(
      `${node.name}.quaternion`,
      times,
      values,
    );
  };
  return new AnimationClip(name, STRIDE_S, [
    track(legs[0], LEG_SWING, 1),
    track(legs[1], LEG_SWING, -1),
    track(arms[0], ARM_SWING, -1),
    track(arms[1], ARM_SWING, 1),
  ]);
}

// The car: x is its width, y its height, z its length, the front at +Z.
const WHEEL_RADIUS = 0.33;
const BODY = { bottom: 0.36, top: 0.82, halfWidth: 0.88, halfLength: 2.3 };
// The cabin seen from the side, as [z, y]: a windscreen leaning back from
// the hood and a steeper rear window.
const CABIN = {
  halfWidth: 0.76,
  profile: [
    [0.95, BODY.top],
    [0.3, 1.38],
    [-1.0, 1.38],
    [-1.45, BODY.top],
  ] as [number, number][],
};
const ROOF = 0.02;

/** A prism of `profile` ([z, y] points) from x = -halfWidth to +halfWidth. */
function prism(profile: [number, number][], halfWidth: number) {
  const shape = new Shape(profile.map(([z, y]) => new Vector2(z, y)));
  const geometry = new ExtrudeGeometry(shape, {
    depth: halfWidth * 2,
    bevelEnabled: false,
  });
  // The shape's x is the car's z, and it is extruded along the car's -x.
  geometry.rotateY(-Math.PI / 2);
  geometry.translate(halfWidth, 0, 0);
  geometry.deleteAttribute("uv");
  geometry.clearGroups();
  return geometry;
}

const car = new Group();
car.name = "car";
// The body and the roof share its color; the cabin under the roof is glass.
const roofTop = CABIN.profile[1];
const roofBack = CABIN.profile[2];
const body = new Mesh(
  merge([
    box(
      new Vector3(-BODY.halfWidth, BODY.bottom, -BODY.halfLength),
      new Vector3(BODY.halfWidth, BODY.top, BODY.halfLength),
    ),
    box(
      new Vector3(-CABIN.halfWidth, roofTop[1], roofBack[0]),
      new Vector3(CABIN.halfWidth, roofTop[1] + ROOF, roofTop[0]),
    ),
  ]),
  material(0xe8742c),
);
body.name = "body";
const cabin = new Mesh(
  prism(CABIN.profile, CABIN.halfWidth),
  material(0x2b3440),
);
cabin.name = "cabin";
const wheels = new Mesh(
  merge(
    // Out past the body's sides, which would hide them in flickers.
    [-1.45, 1.5].flatMap((z) =>
      [-0.8, 0.8].map((x) =>
        cylinder(
          new Vector3(x - 0.12, WHEEL_RADIUS, z),
          new Vector3(x + 0.12, WHEEL_RADIUS, z),
          WHEEL_RADIUS,
          12,
        ),
      ),
    ),
  ),
  material(0x1a1a1a),
);
wheels.name = "wheels";
car.add(body, cabin, wheels);

// The bus, in the car's axes: x its width, y its height, z its length.
const BUS = { bottom: 0.35, top: 3.1, halfWidth: 1.25, halfLength: 5.25 };
const BUS_WHEEL_RADIUS = 0.48;
// The glass stands out of the body by this much, so that their faces never
// meet in one plane.
const GLASS_OUT = 0.02;

const bus = new Group();
bus.name = "bus";
const busBody = new Mesh(
  box(
    new Vector3(-BUS.halfWidth, BUS.bottom, -BUS.halfLength),
    new Vector3(BUS.halfWidth, BUS.top, BUS.halfLength),
  ),
  material(0xe8742c),
);
busBody.name = "body";
const busGlass = new Mesh(
  merge([
    // The side and rear windows, a band around the body.
    box(
      new Vector3(
        -BUS.halfWidth - GLASS_OUT,
        1.75,
        -BUS.halfLength - GLASS_OUT,
      ),
      new Vector3(BUS.halfWidth + GLASS_OUT, 2.75, BUS.halfLength + GLASS_OUT),
    ),
    // The windscreen, reaching lower than the side windows. Its back and top
    // lie inside the body and the band.
    box(
      new Vector3(-BUS.halfWidth + 0.15, 1.1, BUS.halfLength - GLASS_OUT),
      new Vector3(BUS.halfWidth - 0.15, 2.74, BUS.halfLength + GLASS_OUT * 2),
    ),
  ]),
  material(0x2b3440),
);
busGlass.name = "windows";
const busWheels = new Mesh(
  merge(
    // Out past the body's sides, which would hide them in flickers.
    [-3.0, 3.4].flatMap((z) =>
      [-1.12, 1.12].map((x) =>
        cylinder(
          new Vector3(x - 0.16, BUS_WHEEL_RADIUS, z),
          new Vector3(x + 0.16, BUS_WHEEL_RADIUS, z),
          BUS_WHEEL_RADIUS,
          12,
        ),
      ),
    ),
  ),
  material(0x1a1a1a),
);
busWheels.name = "wheels";
bus.add(busBody, busGlass, busWheels);

// GLTFExporter reads its Blobs with FileReader, which Node does not have.
class NodeFileReader {
  result: ArrayBuffer | null = null;
  onloadend: (() => void) | null = null;
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend?.();
    });
  }
}
Object.assign(globalThis, { FileReader: NodeFileReader });

async function write(
  name: string,
  model: Object3D,
  animations: AnimationClip[] = [],
) {
  const glb = (await new GLTFExporter().parseAsync(model, {
    binary: true,
    animations,
  })) as ArrayBuffer;
  writeFileSync(join(output, name), Buffer.from(glb));
  let triangles = 0;
  model.traverse((o) => {
    if (o instanceof Mesh) {
      const g = o.geometry as BufferGeometry;
      triangles += (g.index?.count ?? g.getAttribute("position").count) / 3;
    }
  });
  console.log(
    `${name}: ${triangles} triangles, ${animations.length} clips, ${glb.byteLength} bytes`,
  );
}

await write(
  "person.glb",
  person,
  Array.from({ length: PHASES }, (_, k) => walk(`walk${k}`, k / PHASES)),
);
await write("car.glb", car);
await write("bus.glb", bus);
