use crate::LayerDescription;
use bevy_ecs::prelude::Resource;
use std::collections::HashMap;

/// A store to preserve a relation between [`LayerId`] and [`LayerDescription`].
#[derive(Resource, Debug, Default)]
pub struct LayerDescStore {
    map: HashMap<String, LayerDescription>,
    order: HashMap<String, usize>,
    next_index: usize,
}

impl LayerDescStore {
    pub fn new() -> Self {
        Default::default()
    }

    pub fn add(&mut self, layer_id: String, desc: LayerDescription) {
        let index = self.reserve_index();
        self.order.insert(layer_id.clone(), index);
        self.map.insert(layer_id, desc);
    }

    /// Re-insert a layer while restoring a previously captured order index (used
    /// when a reset re-adds a layer, so `get_order` stays stable across a source
    /// update). Falls back to assigning a fresh index when `order` is `None`.
    pub fn add_with_order(
        &mut self,
        layer_id: String,
        desc: LayerDescription,
        order: Option<usize>,
    ) {
        match order {
            Some(index) => {
                self.order.insert(layer_id.clone(), index);
                self.map.insert(layer_id, desc);
            }
            None => self.add(layer_id, desc),
        }
    }

    /// An order index no layer has had and no later add gets.
    pub fn reserve_index(&mut self) -> usize {
        let index = self.next_index;
        self.next_index += 1;
        index
    }

    pub fn update(&mut self, layer_id: String, desc: LayerDescription) {
        self.map.insert(layer_id, desc);
    }

    pub fn delete(&mut self, layer_id: &str) {
        self.order.remove(layer_id);
        self.map.remove(layer_id);
    }

    pub fn get(&self, layer_id: &str) -> Option<&LayerDescription> {
        self.map.get(layer_id)
    }

    pub fn get_order(&self, layer_id: &str) -> Option<&usize> {
        self.order.get(layer_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::TilesLayer;

    fn desc(id: &str) -> LayerDescription {
        LayerDescription::Tiles(Box::new(TilesLayer {
            layer_id: id.to_owned(),
            source_id: None,
            appearance: None,
            elevation_heatmap_config: None,
            hillshade_config: None,
        }))
    }

    /// Adds and reserved indices share one sequence: each index is taken once,
    /// in call order.
    #[test]
    fn reserved_indices_are_unique_and_below_later_adds() {
        let mut store = LayerDescStore::new();
        store.add("A".to_owned(), desc("A"));
        let first = store.reserve_index();
        store.add("B".to_owned(), desc("B"));
        let second = store.reserve_index();

        assert_eq!(
            [
                store.get_order("A"),
                Some(&first),
                store.get_order("B"),
                Some(&second)
            ],
            [Some(&0), Some(&1), Some(&2), Some(&3)]
        );
    }
}
