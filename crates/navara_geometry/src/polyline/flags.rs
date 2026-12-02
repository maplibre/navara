/// How a polyline is joined and ended, carried in one byte per line from the
/// tile geometry to the worker that builds it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PolylineFlags {
    /// A polygon ring: its repeated first vertex is a seam to join rather
    /// than two ends to cap.
    pub ring: bool,
    /// Whether the line's first and last points are ends of the line itself
    /// (`true`) or points where a tile clip cut it (`false`). A GeoJSON
    /// source's clip marks its cuts; for a vector tile the MVT parser infers
    /// them from the tile layer's clip rectangle. `None` for a polygon ring and
    /// for a line that is not tiled, whose geometry does not read them.
    pub ends: Option<(bool, bool)>,
}

const RING_BIT: u8 = 1;
const ENDS_KNOWN_BIT: u8 = 1 << 1;
const OWN_START_BIT: u8 = 1 << 2;
const OWN_END_BIT: u8 = 1 << 3;

impl PolylineFlags {
    /// A polygon ring.
    pub const RING: Self = Self {
        ring: true,
        ends: None,
    };

    pub fn to_byte(self) -> u8 {
        let mut byte = if self.ring { RING_BIT } else { 0 };
        if let Some((start, end)) = self.ends {
            byte |= ENDS_KNOWN_BIT;
            if start {
                byte |= OWN_START_BIT;
            }
            if end {
                byte |= OWN_END_BIT;
            }
        }
        byte
    }

    pub fn from_byte(byte: u8) -> Self {
        Self {
            ring: byte & RING_BIT != 0,
            ends: (byte & ENDS_KNOWN_BIT != 0)
                .then_some((byte & OWN_START_BIT != 0, byte & OWN_END_BIT != 0)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::PolylineFlags;

    #[test]
    fn flags_round_trip_through_a_byte() {
        for ring in [false, true] {
            for ends in [
                None,
                Some((false, false)),
                Some((true, false)),
                Some((false, true)),
                Some((true, true)),
            ] {
                let flags = PolylineFlags { ring, ends };
                assert_eq!(PolylineFlags::from_byte(flags.to_byte()), flags);
            }
        }
    }

    #[test]
    fn a_ring_flag_alone_leaves_the_ends_unknown() {
        // A polygon ring writes only the ring bit.
        assert_eq!(PolylineFlags::from_byte(1), PolylineFlags::RING);
        assert_eq!(PolylineFlags::from_byte(0), PolylineFlags::default());
    }
}
