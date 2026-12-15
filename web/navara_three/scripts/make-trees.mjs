// Stylized low-poly trees: faceted (flat-shaded) crowns from jittered
// icospheres and stacked cones, colored per face through COLOR_0.
// Model space: meters, Y up, origin at the foot of the trunk.
// Usage: node make-trees.mjs <out dir>
import { Buffer } from "node:buffer";
import console from "node:console";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const out = process.argv[2] ?? ".";

const mulberry = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const srgbToLinear = (c) =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const hex = (h) =>
  [0, 2, 4].map((i) => parseInt(h.slice(1 + i, 3 + i), 16) / 255);

class Builder {
  positions = [];
  normals = [];
  colors = [];
  // One flat triangle, colored `rgb` (sRGB 0..1).
  tri(a, b, c, rgb) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ];
    const l = Math.hypot(...n) || 1;
    n = n.map((x) => x / l);
    const lin = rgb.map((x) => srgbToLinear(Math.min(1, Math.max(0, x))));
    for (const p of [a, b, c]) {
      this.positions.push(...p);
      this.normals.push(...n);
      this.colors.push(...lin);
    }
  }
  get triangles() {
    return this.positions.length / 9;
  }
}

// Icosphere (one subdivision, 80 faces), radii jittered per shared vertex so
// the facets stay closed.
function icosphere() {
  const t = (1 + Math.sqrt(5)) / 2;
  let v = [
    [-1, t, 0],
    [1, t, 0],
    [-1, -t, 0],
    [1, -t, 0],
    [0, -1, t],
    [0, 1, t],
    [0, -1, -t],
    [0, 1, -t],
    [t, 0, -1],
    [t, 0, 1],
    [-t, 0, -1],
    [-t, 0, 1],
  ].map((p) => {
    const l = Math.hypot(...p);
    return p.map((x) => x / l);
  });
  let f = [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1],
  ];
  const mid = new Map();
  const m = (a, b) => {
    const k = a < b ? `${a},${b}` : `${b},${a}`;
    if (!mid.has(k)) {
      const p = v[a].map((x, i) => (x + v[b][i]) / 2);
      const l = Math.hypot(...p);
      v.push(p.map((x) => x / l));
      mid.set(k, v.length - 1);
    }
    return mid.get(k);
  };
  f = f.flatMap(([a, b, c]) => {
    const ab = m(a, b),
      bc = m(b, c),
      ca = m(c, a);
    return [
      [a, ab, ca],
      [b, bc, ab],
      [c, ca, bc],
      [ab, bc, ca],
    ];
  });
  return { v, f };
}
const ICO = icosphere();

// A crown blob: center, radii (x, y, z), base color; darker toward its
// underside, each face a little brighter or darker.
function blob(b, rand, center, radii, base, jitter = 0.14) {
  const r = ICO.v.map(() => 1 + jitter * (2 * rand() - 1));
  const p = ICO.v.map((q, i) =>
    q.map((x, k) => center[k] + x * radii[k] * r[i]),
  );
  for (const [i, j, k] of ICO.f) {
    const ny = (ICO.v[i][1] + ICO.v[j][1] + ICO.v[k][1]) / 3; // -1 bottom .. 1 top
    const shade =
      (0.72 + 0.28 * (ny * 0.5 + 0.5)) * (1 + 0.07 * (2 * rand() - 1));
    b.tri(
      p[i],
      p[j],
      p[k],
      base.map((x) => x * shade),
    );
  }
}

// A tapered prism from y0 to y1 (no caps), leaning by `lean` at the top.
function trunk(b, rand, y0, y1, r0, r1, base, sides = 6, lean = [0, 0]) {
  const ring = (y, r, s) =>
    Array.from({ length: sides }, (_, i) => {
      const a = (i / sides) * 2 * Math.PI + 0.3;
      return [Math.cos(a) * r + lean[0] * s, y, Math.sin(a) * r + lean[1] * s];
    });
  const lo = ring(y0, r0, 0),
    hi = ring(y1, r1, 1);
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const s = 1 + 0.08 * (2 * rand() - 1);
    b.tri(
      lo[i],
      hi[j],
      lo[j],
      base.map((x) => x * s),
    );
    b.tri(
      lo[i],
      hi[i],
      hi[j],
      base.map((x) => x * s),
    );
  }
}

// A conifer tier: a jittered cone with a slightly hollow underside.
function tier(b, rand, yb, yt, rb, base, sides = 9) {
  const ring = Array.from({ length: sides }, (_, i) => {
    const a = (i / sides) * 2 * Math.PI + rand();
    const r = rb * (1 + 0.12 * (2 * rand() - 1));
    return [Math.cos(a) * r, yb - 0.08 * rb * rand(), Math.sin(a) * r];
  });
  const apex = [0, yt, 0];
  const under = [0, yb + 0.25 * (yt - yb), 0];
  for (let i = 0; i < sides; i++) {
    const j = (i + 1) % sides;
    const s = 1 + 0.07 * (2 * rand() - 1);
    b.tri(
      ring[i],
      apex,
      ring[j],
      base.map((x) => x * s),
    );
    b.tri(
      ring[j],
      under,
      ring[i],
      base.map((x) => x * 0.55),
    );
  }
}

const TREES = {
  // A round broadleaf: a big crown of five blobs.
  round(rand, crown = hex("#5fae4a"), bark = hex("#7a5236")) {
    const b = new Builder();
    trunk(b, rand, -0.3, 6, 0.42, 0.26, bark);
    blob(b, rand, [0, 6.6, 0], [2.9, 2.5, 2.9], crown);
    blob(
      b,
      rand,
      [1.7, 5.6, 0.6],
      [1.9, 1.6, 1.9],
      crown.map((x) => x * 0.95),
    );
    blob(
      b,
      rand,
      [-1.5, 5.8, -0.9],
      [2.0, 1.7, 2.0],
      crown.map((x) => x * 1.03),
    );
    blob(
      b,
      rand,
      [-0.4, 5.3, 1.7],
      [1.7, 1.4, 1.7],
      crown.map((x) => x * 0.92),
    );
    blob(
      b,
      rand,
      [0.4, 8.4, -0.2],
      [1.8, 1.5, 1.8],
      crown.map((x) => x * 1.08),
    );
    return b;
  },
  // A tall oval broadleaf with a pale trunk.
  poplar(rand) {
    const b = new Builder();
    const crown = hex("#9cc451");
    trunk(b, rand, -0.3, 4.5, 0.3, 0.2, hex("#d9d2c3"));
    blob(b, rand, [0, 7.2, 0], [1.9, 4.2, 1.9], crown);
    blob(
      b,
      rand,
      [0.6, 5.2, 0.5],
      [1.4, 2.0, 1.4],
      crown.map((x) => x * 0.93),
    );
    blob(
      b,
      rand,
      [-0.5, 9.6, -0.3],
      [1.2, 1.8, 1.2],
      crown.map((x) => x * 1.06),
    );
    return b;
  },
  // A conifer of four tiers.
  pine(rand) {
    const b = new Builder();
    const green = hex("#2f7a5a");
    trunk(b, rand, -0.3, 2.6, 0.34, 0.22, hex("#5e3b26"));
    const tiers = [
      [1.6, 6.2, 3.0],
      [3.6, 8.2, 2.5],
      [5.6, 10.0, 1.95],
      [7.6, 12.0, 1.3],
    ];
    tiers.forEach(([yb, yt, rb], k) =>
      tier(
        b,
        rand,
        yb,
        yt,
        rb,
        green.map((x) => x * (0.92 + 0.06 * k)),
      ),
    );
    return b;
  },
  // The round broadleaf in autumn.
  autumn(rand) {
    return TREES.round(rand, hex("#e0882f"), hex("#6b4630"));
  },
};

function glb(b) {
  const n = b.positions.length / 3;
  const pos = new Float32Array(b.positions),
    nor = new Float32Array(b.normals),
    col = new Float32Array(b.colors);
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n; i++)
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], pos[i * 3 + k]);
      max[k] = Math.max(max[k], pos[i * 3 + k]);
    }
  const bin = Buffer.concat([pos, nor, col].map((a) => Buffer.from(a.buffer)));
  const view = (i) => ({
    buffer: 0,
    byteOffset: i * n * 12,
    byteLength: n * 12,
    target: 34962,
  });
  const json = {
    asset: { version: "2.0", generator: "navara tmp-forest make-trees" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: "tree" }],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, material: 0 },
        ],
      },
    ],
    materials: [
      {
        name: "tree",
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0,
          roughnessFactor: 0.9,
        },
      },
    ],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [view(0), view(1), view(2)],
    accessors: [
      { bufferView: 0, componentType: 5126, count: n, type: "VEC3", min, max },
      { bufferView: 1, componentType: 5126, count: n, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: n, type: "VEC3" },
    ],
  };
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  const chunk = (buf, type) => {
    const h = Buffer.alloc(8);
    h.writeUInt32LE(buf.length, 0);
    h.writeUInt32LE(type, 4);
    return Buffer.concat([h, buf]);
  };
  return Buffer.concat([header, chunk(js, 0x4e4f534a), chunk(bin, 0x004e4942)]);
}

for (const [name, make] of Object.entries(TREES)) {
  const b = make(mulberry(name.length * 7919));
  writeFileSync(join(out, `toon_${name}.glb`), glb(b));
  console.log(`toon_${name}.glb  ${b.triangles} triangles`);
}
