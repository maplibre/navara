//! The bugs the exploration masks so that it keeps looking for new ones,
//! each with a deterministic test that reproduces it.

use super::Step::{self, *};
use super::{Start, run_case};

/// A bug the exploration found and still masks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KnownBug {
    /// A pinch after a translation scales with the terrain distance kept
    /// from before the translation, which is too long, so the pinch can
    /// take the camera through the surface (`zoom_never_passes_the_surface`).
    PinchAfterTranslate,
}

impl KnownBug {
    const ALL: &[KnownBug] = &[KnownBug::PinchAfterTranslate];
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

/// The fingers go down 500 m above the ellipsoid (the frontend measures
/// the ellipsoid ahead), a translation moves the camera forward, and the
/// pinch that follows scales with the distance measured before it, which
/// is now too long.
fn pinch_after_translate() -> (Start, Vec<Step>) {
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
    (start, steps)
}

/// A pinch after a translation scales with the distance to the surface
/// from where the camera is, and stays above it.
#[test]
#[ignore = "bug: a pinch after a translation scales with the terrain distance kept from before the translation and can pass the surface"]
fn a_pinch_after_a_translation_never_passes_the_surface() {
    let (start, steps) = pinch_after_translate();
    run_case(start, false, &steps, KnownBugs::NONE).unwrap();
}

/// The exploration masks only the known bug's symptom: its case still
/// fails `zoom_never_passes_the_surface` unmasked, and passes masked. Once
/// the bug is fixed this fails, and the bug, its mask and its marker go.
#[test]
fn the_known_bug_still_fails_unmasked_and_passes_masked() {
    let (start, steps) = pinch_after_translate();
    let e = run_case(start, false, &steps, KnownBugs::NONE).unwrap_err();
    assert!(e.starts_with("zoom_never_passes_the_surface"), "{e}");
    let all = KnownBugs(1 << KnownBug::PinchAfterTranslate as u8);
    run_case(start, false, &steps, all).unwrap();
}
