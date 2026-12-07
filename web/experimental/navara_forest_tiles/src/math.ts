/** `[x, y, z]`. */
export type Vec3 = [number, number, number];
/** Unit quaternion `[x, y, z, w]`. */
export type Quat = [number, number, number, number];
/** 4×4 matrix, column-major as in glTF and 3D Tiles. */
export type Mat4 = number[];

const WGS84_A = 6378137;
const WGS84_E2 = 6.69437999014e-3;

const rad = (deg: number) => (deg * Math.PI) / 180;

/** ECEF position of a WGS84 longitude, latitude (degrees) and ellipsoidal
 * height (meters). */
export function ecef(lng: number, lat: number, height: number): Vec3 {
  const sinLat = Math.sin(rad(lat));
  const cosLat = Math.cos(rad(lat));
  const n = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
  return [
    (n + height) * cosLat * Math.cos(rad(lng)),
    (n + height) * cosLat * Math.sin(rad(lng)),
    (n * (1 - WGS84_E2) + height) * sinLat,
  ];
}

/** The east-north-up frame at a point on the ellipsoid, as a matrix from that
 * frame to ECEF. */
export function enuFrame(lng: number, lat: number): Mat4 {
  const sinLng = Math.sin(rad(lng));
  const cosLng = Math.cos(rad(lng));
  const sinLat = Math.sin(rad(lat));
  const cosLat = Math.cos(rad(lat));
  return [
    ...[-sinLng, cosLng, 0, 0],
    ...[-sinLat * cosLng, -sinLat * sinLng, cosLat, 0],
    ...[cosLat * cosLng, cosLat * sinLng, sinLat, 0],
    ...ecef(lng, lat, 0),
    1,
  ];
}

export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}

/** Inverse of a rotation + translation matrix (an ENU frame). */
export function invertRigid(m: Mat4): Mat4 {
  const t: Vec3 = [m[12], m[13], m[14]];
  const out = [
    ...[m[0], m[4], m[8], 0],
    ...[m[1], m[5], m[9], 0],
    ...[m[2], m[6], m[10], 0],
    0,
    0,
    0,
    1,
  ];
  for (let r = 0; r < 3; r++) {
    out[12 + r] = -(out[r] * t[0] + out[4 + r] * t[1] + out[8 + r] * t[2]);
  }
  return out;
}

export function transformPoint(m: Mat4, p: Vec3): Vec3 {
  return [0, 1, 2].map(
    (r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r],
  ) as Vec3;
}

export function compose(t: Vec3, q: Quat, s: Vec3): Mat4 {
  const [x, y, z, w] = q;
  const [x2, y2, z2] = [x + x, y + y, z + z];
  const [xx, xy, xz] = [x * x2, x * y2, x * z2];
  const [yy, yz, zz] = [y * y2, y * z2, z * z2];
  const [wx, wy, wz] = [w * x2, w * y2, w * z2];
  return [
    ...[(1 - (yy + zz)) * s[0], (xy + wz) * s[0], (xz - wy) * s[0], 0],
    ...[(xy - wz) * s[1], (1 - (xx + zz)) * s[1], (yz + wx) * s[1], 0],
    ...[(xz + wy) * s[2], (yz - wx) * s[2], (1 - (xx + yy)) * s[2], 0],
    ...t,
    1,
  ];
}

/** Translation, rotation and scale of an affine matrix without shear. */
export function decompose(m: Mat4): { t: Vec3; q: Quat; s: Vec3 } {
  const len = (i: number) => Math.hypot(m[i], m[i + 1], m[i + 2]);
  const s: Vec3 = [len(0), len(4), len(8)];
  const det =
    m[0] * (m[5] * m[10] - m[9] * m[6]) -
    m[4] * (m[1] * m[10] - m[9] * m[2]) +
    m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (det < 0) s[0] = -s[0];
  const r = (col: number, row: number) => m[col * 4 + row] / s[col];
  const [m11, m12, m13] = [r(0, 0), r(1, 0), r(2, 0)];
  const [m21, m22, m23] = [r(0, 1), r(1, 1), r(2, 1)];
  const [m31, m32, m33] = [r(0, 2), r(1, 2), r(2, 2)];
  const trace = m11 + m22 + m33;
  let q: Quat;
  if (trace > 0) {
    const k = 0.5 / Math.sqrt(trace + 1);
    q = [(m32 - m23) * k, (m13 - m31) * k, (m21 - m12) * k, 0.25 / k];
  } else if (m11 > m22 && m11 > m33) {
    const k = 2 * Math.sqrt(1 + m11 - m22 - m33);
    q = [0.25 * k, (m12 + m21) / k, (m13 + m31) / k, (m32 - m23) / k];
  } else if (m22 > m33) {
    const k = 2 * Math.sqrt(1 + m22 - m11 - m33);
    q = [(m12 + m21) / k, 0.25 * k, (m23 + m32) / k, (m13 - m31) / k];
  } else {
    const k = 2 * Math.sqrt(1 + m33 - m11 - m22);
    q = [(m13 + m31) / k, (m23 + m32) / k, 0.25 * k, (m21 - m12) / k];
  }
  return { t: [m[12], m[13], m[14]], q, s };
}

export function quatMultiply(a: Quat, b: Quat): Quat {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    ax * bw + aw * bx + ay * bz - az * by,
    ay * bw + aw * by + az * bx - ax * bz,
    az * bw + aw * bz + ax * by - ay * bx,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatRotate(q: Quat, v: Vec3): Vec3 {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + y * tz - z * ty,
    v[1] + w * ty + z * tx - x * tz,
    v[2] + w * tz + x * ty - y * tx,
  ];
}

/** Rotation by `angle` radians about +Y, the glTF up axis. */
export function quatYaw(angle: number): Quat {
  return [0, Math.sin(angle / 2), 0, Math.cos(angle / 2)];
}
