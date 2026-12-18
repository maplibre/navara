import { NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { draco } from "@gltf-transform/functions";
import { createEncoderModule } from "draco3d";

/**
 * The GLB `glb` with its geometry Draco-compressed, for tests and the
 * `debug/scatter-tiles-lods` example page.
 */
export async function dracoCompressed(glb: Uint8Array): Promise<Uint8Array> {
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ "draco3d.encoder": await createEncoderModule() });
  const doc = await io.readBinary(glb);
  await doc.transform(draco());
  return io.writeBinary(doc);
}
