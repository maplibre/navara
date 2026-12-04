//! The bugs the exploration masks so that it keeps looking for new ones,
//! each with a deterministic test that reproduces it. Both predate the
//! `enableCollisionDetection` option and are fixed in another change; once it lands,
//! its bug, mask and tests here go.

use super::Step::{self, *};
use super::{Sample, Start, Surface, run_case};

/// A bug the exploration found and still masks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KnownBug {
    /// A pinch after the camera moved other than along the view ray since
    /// the frontend's last sample (a translation, a camera event, a spin, a
    /// tilt about another point) scales with the terrain distance kept from
    /// before the move, which no longer reaches the measured point and can
    /// be too long, so the pinch can take the camera through the surface
    /// (`zoom_never_passes_the_surface`).
    PinchAfterMove,
    /// A zoom-out looking above the horizon with a surface measured ahead (a
    /// facade) scales with that surface's distance, which moves the camera
    /// back and down through the ground (`zoom_never_passes_the_surface`).
    ZoomOutLookingUpAtASurface,
}

impl KnownBug {
    const ALL: &[KnownBug] = &[
        KnownBug::PinchAfterMove,
        KnownBug::ZoomOutLookingUpAtASurface,
    ];

    /// The case that reproduces it with collision detection.
    fn reproduction(self) -> (Start, Surface, Vec<Step>) {
        match self {
            // The fingers go down 500 m above the ellipsoid (the frontend
            // measures the ellipsoid ahead), a translation moves the camera
            // forward, and the pinch that follows scales with the distance
            // measured before it, which is now too long.
            KnownBug::PinchAfterMove => {
                let mut steps = vec![
                    TouchGap,
                    Translate {
                        forward: true,
                        amount: 50,
                    },
                    Frames(40),
                ];
                for _ in 0..22 {
                    steps.extend([TouchPinch(15), Frames(8)]);
                }
                let start = Start::Above {
                    height: 500.,
                    pitch: -41.,
                };
                (start, Surface::Ellipsoid, steps)
            }
            // 1.7 m above the ellipsoid looking up at +20°, a facade 30 m
            // ahead measured with each of three notches of +100.
            KnownBug::ZoomOutLookingUpAtASurface => {
                let mut steps = vec![];
                for _ in 0..3 {
                    steps.extend([
                        Wheel {
                            delta: 100.,
                            sample: Sample::Measured,
                        },
                        Frames(18),
                    ]);
                }
                let start = Start::Above {
                    height: 1.7,
                    pitch: 20.,
                };
                (start, Surface::Facade(30.), steps)
            }
        }
    }
}

/// The set of masked [`KnownBug`]s.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct KnownBugs(u8);

impl KnownBugs {
    pub(super) const NONE: KnownBugs = KnownBugs(0);

    /// Every known bug but those `NAVARA_UNMASK_KNOWN_BUGS` names:
    /// [`KnownBug`] names or `all`, comma separated. Panics on an unknown
    /// name, which would otherwise leave every bug masked.
    pub(super) fn masked_unless_env() -> Self {
        let unmasked = std::env::var("NAVARA_UNMASK_KNOWN_BUGS").unwrap_or_default();
        let mut bugs = KnownBugs(0);
        for bug in KnownBug::ALL {
            bugs.0 |= 1 << *bug as u8;
        }
        for name in unmasked.split(',').map(str::trim).filter(|n| !n.is_empty()) {
            if name == "all" {
                return KnownBugs::NONE;
            }
            let Some(bug) = KnownBug::ALL.iter().find(|b| format!("{b:?}") == name) else {
                panic!(
                    "NAVARA_UNMASK_KNOWN_BUGS={unmasked:?}: {name:?} is no known bug; known: all, {:?}",
                    KnownBug::ALL
                );
            };
            bugs.0 &= !(1 << *bug as u8);
        }
        bugs
    }

    pub(super) fn masks(self, bug: KnownBug) -> bool {
        self.0 & (1 << bug as u8) != 0
    }
}

/// A pinch after a translation scales with the distance to the surface
/// from where the camera is, and stays above it.
#[test]
#[ignore = "bug: a pinch after a translation scales with the terrain distance kept from before the translation and can pass the surface"]
fn a_pinch_after_a_translation_never_passes_the_surface() {
    let (start, surface, steps) = KnownBug::PinchAfterMove.reproduction();
    run_case(start, surface, true, &steps, KnownBugs::NONE).unwrap();
}

/// A zoom-out looking above the horizon with a facade measured ahead stays
/// above the ground, as it does with nothing measured.
#[test]
#[ignore = "bug: a zoom-out looking above the horizon with a surface measured ahead moves the camera down through the ground"]
fn a_zoom_out_looking_up_at_a_facade_stays_above_the_ground() {
    let (start, surface, steps) = KnownBug::ZoomOutLookingUpAtASurface.reproduction();
    run_case(start, surface, true, &steps, KnownBugs::NONE).unwrap();
}

/// The exploration masks only each known bug's symptom: its case still
/// fails `zoom_never_passes_the_surface` unmasked, and passes with only its
/// own mask. Once a bug is fixed this fails, and the bug, its mask and its
/// marker go.
#[test]
fn each_known_bug_still_fails_unmasked_and_passes_masked() {
    for bug in KnownBug::ALL {
        let (start, surface, steps) = bug.reproduction();
        let e = run_case(start, surface, true, &steps, KnownBugs::NONE).unwrap_err();
        assert!(
            e.starts_with("zoom_never_passes_the_surface"),
            "{bug:?}: {e}"
        );
        let only = KnownBugs(1 << *bug as u8);
        if let Err(e) = run_case(start, surface, true, &steps, only) {
            panic!("{bug:?} masked: {e}");
        }
    }
}
