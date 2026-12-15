# Navara Scatter Tiles

Builds a [3D Tiles 1.1](https://docs.ogc.org/cs/22-025r4/22-025r4.html) tileset of instanced glTF models from GeoJSON points, configured like the `scatter` material: each model is instanced once per tile with `EXT_mesh_gpu_instancing`, and each instance is a feature (`EXT_instance_features`) with its own properties (`EXT_structural_metadata`). `@navaramap/scatter-tiles` runs it through `navara_wasm_scatter_tiles`.
