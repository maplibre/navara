//! `navara_scatter_tiles` for `@navaramap/scatter-tiles`, which types and
//! documents it.

use js_sys::{Array, Reflect, Uint8Array};
use navara_scatter_tiles::Config;
use navara_wasm_utils::set_panic_hook;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn start() {
    set_panic_hook();
}

/// Builds the tileset (`navara_scatter_tiles::build_scatter_tiles`) of the
/// configuration `config`, as JSON text: read by `serde_json`, which refuses
/// unknown fields and keeps the order of property ids. Returns its summary
/// with `files`, an array of `[path, bytes]`.
#[wasm_bindgen(js_name = buildScatterTiles)]
pub fn build_scatter_tiles(
    geojson: &str,
    models: Vec<Uint8Array>,
    config: &str,
) -> Result<JsValue, JsError> {
    let config: Config = serde_json::from_str(config).map_err(|e| JsError::new(&e.to_string()))?;
    let models: Vec<Vec<u8>> = models.iter().map(Uint8Array::to_vec).collect();
    let tiles = navara_scatter_tiles::build_scatter_tiles(geojson, &models, &config)
        .map_err(|e| JsError::new(&e))?;
    let result = serde_wasm_bindgen::to_value(&tiles).map_err(|e| JsError::new(&e.to_string()))?;
    let files = Array::new();
    for (path, bytes) in &tiles.files {
        files.push(&Array::of2(
            &JsValue::from_str(path),
            &Uint8Array::from(bytes.as_slice()),
        ));
    }
    Reflect::set(&result, &"files".into(), &files)
        .map_err(|_| JsError::new("could not set files"))?;
    Ok(result)
}
