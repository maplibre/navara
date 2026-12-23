import type { PolylineGeometryData } from "@navaramap/three-api";
import {
  Box3,
  BufferAttribute,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  Sphere,
  Vector3,
} from "three";

/** The arrays of {@link PolylineGeometryData} the volume line shader reads. */
export type VolumeLineArrays = Pick<
  PolylineGeometryData,
  | "position"
  | "startHigh"
  | "startLow"
  | "endHigh"
  | "endLow"
  | "startNormalAndLengthHigh"
  | "endNormalAndSegmentLength"
  | "rightNormalAndLineLength"
  | "indices"
>;

const point = new Vector3();

/**
 * The geometry of a volume line for `polyline.vert.glsl`: one box, drawn once
 * per segment with the segment's values as instanced attributes. Its bounding
 * sphere is set, since `position` holds the box and not the line.
 *
 * @internal
 */
export function createVolumeLineGeometry(
  arrays: VolumeLineArrays,
): InstancedBufferGeometry {
  const geometry = new InstancedBufferGeometry();
  geometry.instanceCount = arrays.startHigh.length / 3;
  geometry.setAttribute("position", new BufferAttribute(arrays.position, 3));
  geometry.setIndex(new BufferAttribute(arrays.indices, 1));

  const perSegment = (name: string, array: Float32Array, size: number) =>
    geometry.setAttribute(name, new InstancedBufferAttribute(array, size));
  perSegment("start_3d_high", arrays.startHigh, 3);
  perSegment("start_3d_low", arrays.startLow, 3);
  perSegment("end_3d_high", arrays.endHigh, 3);
  perSegment("end_3d_low", arrays.endLow, 3);
  perSegment(
    "start_normal_and_length_high",
    arrays.startNormalAndLengthHigh,
    4,
  );
  perSegment(
    "end_normal_and_segment_length",
    arrays.endNormalAndSegmentLength,
    4,
  );
  perSegment(
    "right_normal_and_line_length",
    arrays.rightNormalAndLineLength,
    4,
  );

  geometry.boundingSphere = boundingSphereOf(arrays);
  return geometry;
}

/** The sphere around every segment's start and end, in world coordinates. */
function boundingSphereOf(arrays: VolumeLineArrays): Sphere {
  const ends = [
    [arrays.startHigh, arrays.startLow],
    [arrays.endHigh, arrays.endLow],
  ];
  const forEachEnd = (visit: (end: Vector3) => void) => {
    for (const [high, low] of ends) {
      for (let i = 0; i < high.length; i += 3) {
        visit(
          point.set(
            high[i] + low[i],
            high[i + 1] + low[i + 1],
            high[i + 2] + low[i + 2],
          ),
        );
      }
    }
  };
  const box = new Box3();
  forEachEnd((end) => box.expandByPoint(end));
  const sphere = box.getBoundingSphere(new Sphere());
  let radiusSq = 0;
  forEachEnd((end) => {
    radiusSq = Math.max(radiusSq, sphere.center.distanceToSquared(end));
  });
  sphere.radius = Math.sqrt(radiusSq);
  return sphere;
}
