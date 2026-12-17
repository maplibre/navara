//! The layers JS sees, computed from its calls alone.

use std::collections::HashMap;

/// Each layer JS holds and has not deleted, with the source it last pointed
/// the layer at and the appearance it last named. A source update changes no
/// entry: the layer reloads on the same source, with the same appearance.
#[derive(Debug, Default)]
pub(super) struct Layers {
    held: HashMap<String, Held>,
}

/// What JS last named for a layer it holds.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Held {
    pub(super) source_id: String,
    /// The marker of the last appearance update, 0 before any.
    pub(super) appearance: u32,
}

impl Layers {
    /// `addLayer`, always with a new id.
    pub(super) fn add(&mut self, layer_id: &str, source_id: &str) {
        self.held.insert(
            layer_id.to_owned(),
            Held {
                source_id: source_id.to_owned(),
                appearance: 0,
            },
        );
    }

    /// `Layer.delete()`: the layer is gone, at once and for good.
    pub(super) fn delete(&mut self, layer_id: &str) {
        self.held.remove(layer_id);
    }

    /// `Layer.update({ source })`: moves a layer JS still holds, keeping its
    /// appearance; a deleted layer stays deleted.
    pub(super) fn re_point(&mut self, layer_id: &str, source_id: &str) {
        if let Some(held) = self.held.get_mut(layer_id) {
            source_id.clone_into(&mut held.source_id);
        }
    }

    /// `Layer.update({ <material> })`: restyles a layer JS still holds; a
    /// deleted layer stays deleted.
    pub(super) fn restyle(&mut self, layer_id: &str, appearance: u32) {
        if let Some(held) = self.held.get_mut(layer_id) {
            held.appearance = appearance;
        }
    }

    /// The source of a layer JS holds, `None` for a deleted one.
    pub(super) fn source_of(&self, layer_id: &str) -> Option<&str> {
        self.held.get(layer_id).map(|h| h.source_id.as_str())
    }

    /// What JS last named for a layer it holds, `None` for a deleted one.
    pub(super) fn held(&self, layer_id: &str) -> Option<&Held> {
        self.held.get(layer_id)
    }
}
