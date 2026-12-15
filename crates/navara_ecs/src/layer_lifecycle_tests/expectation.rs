//! The layers JS sees, computed from its calls alone.

use std::collections::HashMap;

/// Each layer JS holds and has not deleted, with the source it last pointed
/// the layer at. A source update changes no entry: the layer reloads on the
/// same source.
#[derive(Debug, Default)]
pub(super) struct Layers {
    source_of: HashMap<String, String>,
}

impl Layers {
    /// `addLayer`, always with a new id.
    pub(super) fn add(&mut self, layer_id: &str, source_id: &str) {
        self.source_of
            .insert(layer_id.to_owned(), source_id.to_owned());
    }

    /// `Layer.delete()`: the layer is gone, at once and for good.
    pub(super) fn delete(&mut self, layer_id: &str) {
        self.source_of.remove(layer_id);
    }

    /// `Layer.update({ source })`: moves a layer JS still holds; a deleted
    /// layer stays deleted.
    pub(super) fn re_point(&mut self, layer_id: &str, source_id: &str) {
        if let Some(source) = self.source_of.get_mut(layer_id) {
            *source = source_id.to_owned();
        }
    }

    /// The source of a layer JS holds, `None` for a deleted one.
    pub(super) fn source_of(&self, layer_id: &str) -> Option<&str> {
        self.source_of.get(layer_id).map(String::as_str)
    }
}
