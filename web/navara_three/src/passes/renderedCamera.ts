import { Matrix4, Vector3, type PerspectiveCamera } from "three";

/**
 * The camera a render pass's depth copies were drawn with. The live camera
 * moves between the engine update and the render (`postUpdate`,
 * `preRender`), so a pick reconstructs the depth copies with this pose
 * instead.
 */
export class RenderedCamera {
  readonly matrixWorld = new Matrix4();
  readonly projectionMatrixInverse = new Matrix4();
  far = 0;
  /**
   * Whether the depth copies hold a frame drawn with this pose: false until
   * the first render and after a resize reallocated them.
   */
  valid = false;

  /** Records the pose of the frame just drawn into the depth copies. */
  capture(camera: PerspectiveCamera): void {
    this.matrixWorld.copy(camera.matrixWorld);
    this.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    this.far = camera.far;
    this.valid = true;
  }

  /** Marks the depth copies as holding no frame. */
  invalidate(): void {
    this.valid = false;
  }

  /** The camera position, in world coordinates. */
  origin(target = new Vector3()): Vector3 {
    return target.setFromMatrixPosition(this.matrixWorld);
  }

  clone(): RenderedCamera {
    const copy = new RenderedCamera();
    copy.matrixWorld.copy(this.matrixWorld);
    copy.projectionMatrixInverse.copy(this.projectionMatrixInverse);
    copy.far = this.far;
    copy.valid = this.valid;
    return copy;
  }
}
