//! Exploration of collision detection with the ground: camera input,
//! programmatic moves and ground changes in any order, played on a camera
//! with collision detection over a mocked ground ([`super::collision`]) and
//! on its twin without the lift over the same ground, which shows the pose
//! asked for.
//!
//! Rules, after every frame:
//!
//! - `matches_its_twin`: the camera stands where its twin does, raised only
//!   as far as the ground needs: the same longitude, latitude and
//!   orientation, at the larger of the twin's height and the ground plus the
//!   near plane distance (within 1e-6 m). With collision detection off, in
//!   follow mode's free look and where the ground is unknown, exactly where
//!   the twin is. The twin takes the camera shown as its own pose where the
//!   engine commits the lift, outside follow mode: an input that carries a
//!   terrain sample, a `moveCamera`, collision detection switched off. The
//!   twin's inertia then goes on from the camera shown (its orbit moves by
//!   the lift too). So a drag, its inertia, a flight, auto-rotation and
//!   follow mode ride over the ground and come back down, never ratchet the
//!   camera up, and a press during inertia, or a click in follow mode, does
//!   not drop the camera back under the ground or keep it lifted.
//! - `above_ground`: with collision detection on, outside free look, the
//!   camera is at least the near plane distance above the ground where it is
//!   known.
//! - `idle_stays_still`: a frame with no input that left the twin's
//!   `Transform` unmarked and the ground and the lift as they were leaves
//!   the camera's `Transform` unmarked too.
//! - `lift_reports_a_change`: a frame in which only the lift changed (the
//!   twin did not move) reports `Change` when the twin reports nothing,
//!   outside follow mode (which reports nothing); otherwise the camera
//!   reports what its twin does.
//! - `lifted_counts_the_lift_that_moved_the_camera`: the running total
//!   `CameraController::lifted` changes in a frame by exactly the change of
//!   the lift, which raises the camera shown over the twin, from the lift
//!   left before the frame, or from none when the engine commits that lift
//!   into the pose in the frame (within 1e-5 m, the lift's rounding): a
//!   commit, which moves no camera, never changes it.
//! - `set_camera_keeps_its_height`: a `setCamera` or an instant `flyTo`
//!   places the pose asked for (the twin) at the height asked, also below
//!   the ellipsoid, while a terrain layer exists; without one, at least 1 m
//!   above the ellipsoid.
//!
//! The ground is a ridge on level ground at the ellipsoid, or 3,500 m below
//! it on the sea floor, where the camera starts below the ellipsoid; ground
//! changes keep its base.
//!
//! A deep run: `PROPTEST_RNG_SEED=$(date +%s) PROPTEST_CASES=1024 cargo test
//! -p navara_camera collision_exploration`.

use std::io::Write;

use bevy_ecs::change_detection::Tick;
use proptest::prelude::*;
use proptest::test_runner::{RngSeed, TestRunner};

use super::collision::{Ground, RIDGE_LNG, height, rig_over, transform_changed_at, twin_over};
use super::*;

const PR_SEED: u64 = 7;
const PR_CASES: u32 = 96;
const MAX_STEPS: usize = 30;
const MIN_CASES_PER_STATE: usize = 3;
const FRAME: f64 = 1000. / 60.;

/// The ridge, and the same ridge as coarser terrain draws it: higher.
const RIDGE: Ground = ridge(0.);
const COARSE_RIDGE: Ground = coarse_ridge(0.);
/// The sea floor 3,500 m below the ellipsoid, as in the Nankai Trough.
const SEA_FLOOR: f64 = -3500.;

/// The ridge rising 300 m from level ground at `base`.
const fn ridge(base: f64) -> Ground {
    Ground::Ridge { base, height: 300. }
}

/// [`ridge`] as coarser terrain draws it: 40 m higher.
const fn coarse_ridge(base: f64) -> Ground {
    Ground::Ridge {
        base: base + 40.,
        height: 340.,
    }
}

#[derive(Clone, Copy, Debug)]
enum Start {
    /// 50 m above the bay east of the ridge, looking 10° down toward it.
    Low,
    /// `setCamera` 100 m above the ellipsoid on the ridge's crest.
    OnTheCrest,
    /// 2,000 m up, looking 41° down.
    High,
    /// 3,450 m below the ellipsoid, 50 m above the sea floor east of its
    /// ridge, looking 10° down toward the ridge.
    Deep,
}

#[derive(Clone, Copy, Debug)]
enum Step {
    /// A wheel event, with a terrain sample measured from the camera shown
    /// (`sample`) or none.
    Wheel {
        delta: f32,
        sample: bool,
    },
    Frames(u8),
    /// The left button held (pressed with a sample first) and moved by
    /// `dx` this frame.
    Spin(i8),
    /// The right button held (pressed with a sample first) and moved by
    /// `dy` this frame.
    Tilt(i8),
    Release,
    /// `moveCamera` up, down, forward or back by `amount` meters.
    MoveCamera {
        direction: u8,
        amount: u8,
    },
    /// `setCamera` at a longitude near the ridge, 100 m above the
    /// ellipsoid or, `below`, 1,000 m below it: above the sea floor, under
    /// level ground at the ellipsoid.
    SetCamera {
        lng: i8,
        below: bool,
    },
    /// `lookAt` a point on the ridge from 100 m south and 20 m up.
    LookAt,
    /// `flyTo` 50 m above the ground's base across the ridge, at once or
    /// over 500 ms.
    FlyTo {
        animated: bool,
    },
    /// `rotateAroundAxis` about the Earth's axis every frame for `frames`
    /// frames: auto-rotation across the ridge.
    AutoRotate {
        frames: u8,
        angle: i8,
    },
    /// Follow mode on a target that walks west across the ridge for
    /// `frames` frames, then ends; `free_look` puts the camera at the target.
    /// A click (a press with a terrain sample, released a frame later) at
    /// frame `click`.
    Follow {
        free_look: bool,
        frames: u8,
        click: Option<u8>,
    },
    ToggleCollision,
    /// The ground changes under the camera.
    Ground(GroundChange),
}

#[derive(Clone, Copy, Debug)]
enum GroundChange {
    /// Finer terrain lands: the coarse ridge becomes the ridge.
    Refine,
    /// Coarser terrain shows: the ridge becomes the coarse ridge.
    Coarsen,
    /// The terrain layer goes away.
    Unload,
    /// The terrain layer comes back.
    Load,
    /// The exaggeration doubles the ridge.
    Exaggerate,
    /// Coarser terrain shows, and finer terrain lands three frames later.
    Settle,
}

fn generate_step() -> impl Strategy<Value = Step> {
    prop_oneof![
        3 => (prop::sample::select(vec![-100f32, -10., 10., 100.]), any::<bool>())
            .prop_map(|(delta, sample)| Step::Wheel { delta, sample }),
        3 => (1u8..30).prop_map(Step::Frames),
        4 => prop::sample::select(vec![-20i8, -5, 5, 20]).prop_map(Step::Spin),
        3 => prop::sample::select(vec![-5i8, -1, 1, 5]).prop_map(Step::Tilt),
        2 => Just(Step::Release),
        1 => (0u8..4, prop::sample::select(vec![5u8, 50]))
            .prop_map(|(direction, amount)| Step::MoveCamera { direction, amount }),
        1 => ((-3i8..=3), any::<bool>()).prop_map(|(lng, below)| Step::SetCamera { lng, below }),
        1 => Just(Step::LookAt),
        1 => any::<bool>().prop_map(|animated| Step::FlyTo { animated }),
        2 => (5u8..60, prop::sample::select(vec![-3i8, 3]))
            .prop_map(|(frames, angle)| Step::AutoRotate { frames, angle }),
        2 => (any::<bool>(), 5u8..40)
            .prop_flat_map(|(free_look, frames)| {
                prop::option::of(0..frames).prop_map(move |click| Step::Follow {
                    free_look,
                    frames,
                    click,
                })
            }),
        1 => Just(Step::ToggleCollision),
        4 => prop::sample::select(vec![
            GroundChange::Refine,
            GroundChange::Refine,
            GroundChange::Coarsen,
            GroundChange::Unload,
            GroundChange::Load,
            GroundChange::Exaggerate,
            GroundChange::Settle,
        ])
        .prop_map(Step::Ground),
    ]
}

fn generate_start() -> impl Strategy<Value = (Start, Ground)> {
    prop_oneof![
        6 => (
            prop_oneof![
                3 => Just(Start::Low),
                2 => Just(Start::OnTheCrest),
                1 => Just(Start::High),
            ],
            prop_oneof![
                3 => Just(RIDGE),
                2 => Just(COARSE_RIDGE),
                1 => Just(Ground::Flat(-50.)),
                1 => Just(Ground::Unknown),
            ],
        ),
        3 => prop_oneof![
            3 => Just(ridge(SEA_FLOOR)),
            1 => Just(coarse_ridge(SEA_FLOOR)),
            1 => Just(Ground::Unknown),
        ]
        .prop_map(|ground| (Start::Deep, ground)),
    ]
}

/// Declares [`Reach`] with one flag per state and its names.
macro_rules! reach_states {
    ($($(#[$doc:meta])* $state:ident,)*) => {
        /// States a case reached; the exploration fails when too few cases
        /// reach one, since a rule over a state no case reaches passes
        /// vacuously.
        #[derive(Clone, Copy, Debug, Default)]
        struct Reach {
            $($(#[$doc])* $state: bool,)*
        }

        impl Reach {
            const NAMES: &[&str] = &[$(stringify!($state),)*];

            fn flags(&self) -> Vec<bool> {
                vec![$(self.$state,)*]
            }
        }
    };
}

reach_states! {
    /// Lifted while a button was held.
    lifted_in_a_drag,
    /// Lifted in a frame of inertia, no button held.
    lifted_in_inertia,
    /// Lifted while a flight moved the camera.
    lifted_in_a_flight,
    /// Lifted in auto-rotation.
    lifted_in_auto_rotation,
    /// Lifted in follow mode.
    lifted_in_follow,
    /// The camera came back down to its twin after a lift.
    came_back_down,
    /// The lift shrank on a still camera (finer terrain landed).
    lift_shrank_when_still,
    /// The lift grew on a still camera.
    lift_grew_when_still,
    /// An input with a sample committed a lift.
    committed_by_an_input,
    /// A press with a sample committed a lift while inertia moved the
    /// camera.
    committed_in_inertia,
    /// A click in follow mode while the follow camera was lifted.
    clicked_in_follow_while_lifted,
    /// `moveCamera` committed a lift.
    committed_by_move_camera,
    /// Collision detection was switched off while lifted.
    switched_off_while_lifted,
    /// The camera was in free look under the ground.
    free_look_under_the_ground,
    /// `idle_stays_still` checked a lifted camera.
    idle_checked_while_lifted,
    /// `set_camera_keeps_its_height` checked a camera placed below the
    /// ellipsoid with a terrain layer.
    set_below_the_ellipsoid_with_terrain,
    /// `set_camera_keeps_its_height` checked a camera event below the
    /// ellipsoid without a terrain layer.
    set_below_the_ellipsoid_without_terrain,
    /// A camera below the ellipsoid was lifted above the sea floor.
    lifted_below_the_ellipsoid,
}

struct Explorer {
    /// The camera with collision detection.
    rig: ZoomRig,
    /// Its twin, without the lift ([`twin_over`]): the pose asked for.
    twin: ZoomRig,
    ground: Ground,
    /// Where the ground's level part lies: the ellipsoid, or the sea floor.
    base: f64,
    /// The lift the last frame left, as the rules expect it.
    lift: f64,
    left_held: bool,
    right_held: bool,
    /// An input reached the camera since the last frame.
    input: bool,
    /// The engine commits the lift into the pose in the next frame.
    committing: bool,
    reach: Reach,
}

impl Explorer {
    fn new(start: Start, ground: Ground) -> Self {
        let (camera, base) = match start {
            Start::Low => (super::collision::set_camera(139.841, 50., -10.), 0.),
            Start::OnTheCrest => (super::collision::set_camera(RIDGE_LNG, 100., -10.), 0.),
            Start::High => (super::collision::set_camera(139.841, 2000., -41.), 0.),
            Start::Deep => (below_the_ellipsoid(139.841, SEA_FLOOR + 50.), SEA_FLOOR),
        };
        let mut explorer = Self {
            rig: rig_over(ground, camera),
            twin: twin_over(ground, camera),
            ground,
            base,
            lift: 0.,
            left_held: false,
            right_held: false,
            input: false,
            committing: false,
            reach: Reach::default(),
        };
        // A terrain layer exists while the ground is known; the start's
        // camera event ran before the camera knew it.
        let terrain = ground != Ground::Unknown;
        explorer.each(|rig| rig.controller().has_terrain = terrain);
        explorer.lift = explorer.expected_lift();
        explorer
    }

    /// Runs `step` on both cameras.
    fn each(&mut self, step: impl Fn(&mut ZoomRig)) {
        step(&mut self.rig);
        step(&mut self.twin);
    }

    fn collision(&mut self) -> bool {
        self.rig.controller().enable_collision_detection
    }

    fn free_look(&mut self) -> bool {
        let controller = self.twin.controller();
        controller.enable_follow && controller.free_look
    }

    fn flying(&mut self) -> bool {
        let mut flights = self.rig.app.world_mut().query::<&CameraFlight>();
        flights
            .single(self.rig.app.world())
            .expect("one camera")
            .is_flying()
    }

    /// The lift the camera needs over the twin's pose.
    fn expected_lift(&mut self) -> f64 {
        if !self.collision() || self.free_look() {
            return 0.;
        }
        let asked = self.twin.camera();
        let near = CameraFrustum::auto_near_far(asked.translation.length()).0;
        // The engine makes no lift under 1 µm.
        self.ground
            .under(&asked)
            .map(|ground| ground + near - height(&asked))
            .filter(|lift| *lift > 1e-6)
            .unwrap_or(0.)
    }

    /// The engine makes the lift the camera's own pose, outside follow mode
    /// (the follow target and offset set the pose there): the twin takes
    /// the camera shown, which the rules found its own pose lifted, so that
    /// both continue from the same bits (a point measured exactly the near
    /// plane distance ahead stays on the same side of it for both). Its
    /// orbit, which inertia rebuilds the camera from, moves by the lift
    /// too, so that inertia goes on from the camera shown.
    fn commit(&mut self) {
        if self.lift == 0. || self.twin.controller().enable_follow {
            return;
        }
        self.committing = true;
        if self.coasting() {
            self.reach.committed_in_inertia = true;
        }
        let shown = self.rig.camera();
        let world = self.twin.app.world_mut();
        let mut cameras =
            world.query_filtered::<(&mut Transform, &mut Orbit), With<CameraMarker>>();
        let (mut transform, mut orbit) = cameras.single_mut(world).expect("one camera");
        let lifted = shown.translation - transform.translation;
        let turned = orbit.world_quat * (orbit.horizon_quat * orbit.vertical_quat);
        orbit.local_position += turned.inverse() * lifted;
        *transform = shown;
        self.lift = 0.;
    }

    /// Whether spin or zoom inertia still moves the twin.
    fn coasting(&mut self) -> bool {
        let (spin_duration, zoom_duration) = {
            let controller = self.twin.controller();
            (controller.spin_duration, controller.zoom_inertia_duration())
        };
        let mut inertias = self.twin.app.world_mut().query::<&CameraInertia>();
        let inertia = inertias.single(self.twin.app.world()).expect("one camera");
        (inertia.spin_time < spin_duration && inertia.spin != Vec3::ZERO)
            || (inertia.zoom_time < zoom_duration && inertia.zoom != 0.)
    }

    /// The point the frontend measures at the center of the camera shown:
    /// where its view ray first enters the ground, within 8 km.
    fn measure(&mut self) -> Option<Vec3> {
        let camera = self.rig.camera();
        let ground = self.ground;
        let below = |t: f64| {
            let p = camera.translation + camera.forward() * t;
            let lle = vec3_to_xyz(p).to_lle(WGS84_64);
            ground
                .at(lle.lng.deg().val(), lle.lat.deg().val())
                .is_some_and(|g| lle.height.val() < g)
        };
        let mut previous = 0.;
        for i in 1..=4000 {
            let t = 2. * f64::from(i);
            if below(t) {
                let (mut low, mut high) = (previous, t);
                for _ in 0..40 {
                    let mid = 0.5 * (low + high);
                    if below(mid) {
                        high = mid;
                    } else {
                        low = mid;
                    }
                }
                return Some(camera.translation + camera.forward() * high);
            }
            previous = t;
        }
        None
    }

    /// The frontend sends a terrain sample with an input (`starts`: the
    /// press that starts a gesture), measured from the camera shown, which
    /// commits the lift.
    fn send_sample(&mut self, starts: bool) {
        if self.rig.controller().lift > 0. {
            self.reach.committed_by_an_input = true;
        }
        self.commit();
        let point = self.measure();
        for rig in [&mut self.rig, &mut self.twin] {
            let camera = rig.camera();
            let mut controller = rig.controller();
            if starts {
                controller.start_gesture(point, &camera);
            }
            controller.set_terrain_sample(point, &camera);
        }
    }

    /// A move of a held gesture carries a sample only when the engine asks
    /// for one.
    fn gesture_move(&mut self) {
        if (self.left_held || self.right_held) && self.rig.controller().needs_gesture_sample() {
            self.send_sample(true);
        }
    }

    fn press(&mut self, button: MouseButton) {
        let starts = !(self.left_held || self.right_held);
        self.send_sample(starts);
        self.each(|rig| {
            rig.app
                .world_mut()
                .resource_mut::<ButtonInput<MouseButton>>()
                .press(button);
        });
        self.input = true;
    }

    fn camera_event(&mut self, event: CameraEvent) -> Result<(), String> {
        if let CameraEvent::Translate { .. } = event {
            if self.lift > 0. {
                self.reach.committed_by_move_camera = true;
            }
            self.commit();
        }
        self.each(|rig| {
            rig.app.world_mut().write_message(event);
        });
        self.input = true;
        self.frame()
    }

    /// The ground changes; a terrain layer exists while it is known.
    fn set_ground(&mut self, ground: Ground) {
        self.ground = ground;
        let terrain = ground != Ground::Unknown;
        self.each(|rig| {
            rig.app.world_mut().insert_resource(ground);
            rig.controller().has_terrain = terrain;
        });
    }

    /// A `setCamera` or an instant `flyTo` that places the pose asked for
    /// at `height` meters above the ellipsoid, then the rules.
    fn place(&mut self, event: CameraEvent, height: f64) -> Result<(), String> {
        self.camera_event(event)?;
        let terrain = self.twin.controller().has_terrain;
        let expected = if terrain { height } else { height.max(1.) };
        let asked = super::collision::height(&self.twin.camera());
        if (asked - expected).abs() > 1e-6 {
            return Err(format!(
                "set_camera_keeps_its_height: placed at {asked} m, asked {height} m, with{} a terrain layer",
                if terrain { "" } else { "out" }
            ));
        }
        if height < 0. {
            if terrain {
                self.reach.set_below_the_ellipsoid_with_terrain = true;
            } else {
                self.reach.set_below_the_ellipsoid_without_terrain = true;
            }
        }
        Ok(())
    }

    /// One frame on both cameras, then the rules.
    fn frame(&mut self) -> Result<(), String> {
        let asked_before = self.twin.camera();
        let ground_before = self.ground;
        let lift_before = self.lift;
        let changed_before = transform_changed_at(&mut self.rig);
        let twin_changed_before = transform_changed_at(&mut self.twin);
        let flying = self.flying();
        let (lifted_before, engine_lift_before) = {
            let controller = self.rig.controller();
            (controller.lifted(), controller.lift)
        };
        let committing = std::mem::take(&mut self.committing);
        self.rig.frame(FRAME);
        self.twin.frame(FRAME);
        let (lifted, engine_lift) = {
            let controller = self.rig.controller();
            (controller.lifted(), controller.lift)
        };
        let left = if committing { 0. } else { engine_lift_before };
        if ((lifted - lifted_before) - (engine_lift - left)).abs() > 1e-5 {
            return Err(format!(
                "lifted_counts_the_lift_that_moved_the_camera: {lifted_before} m became {lifted} m as the lift went from {engine_lift_before} m{} to {engine_lift} m",
                if committing { ", committed," } else { "" }
            ));
        }
        let input = std::mem::take(&mut self.input);
        let lift = self.expected_lift();
        self.lift = lift;
        let (shown, asked) = (self.rig.camera(), self.twin.camera());
        let (s, a) = (
            vec3_to_xyz(shown.translation).to_lle(WGS84_64),
            vec3_to_xyz(asked.translation).to_lle(WGS84_64),
        );
        if !((s.lng.val() - a.lng.val()).abs() < 1e-12
            && (s.lat.val() - a.lat.val()).abs() < 1e-12
            // q and -q are the same rotation.
            && (shown.rotation.abs_diff_eq(asked.rotation, 1e-9)
                || shown.rotation.abs_diff_eq(-asked.rotation, 1e-9))
            && (s.height.val() - a.height.val() - lift).abs() < 1e-6)
        {
            return Err(format!(
                "matches_its_twin: shown at {} m, the twin at {} m, lift {lift} m expected over ground {:?} (off by {:e} rad east, {:e} rad north, turned {:e} rad)",
                s.height.val(),
                a.height.val(),
                self.ground.under(&asked),
                s.lng.val() - a.lng.val(),
                s.lat.val() - a.lat.val(),
                (shown.rotation - asked.rotation)
                    .length()
                    .min((shown.rotation + asked.rotation).length())
            ));
        }
        let collision = self.collision();
        let free_look = self.free_look();
        if collision
            && !free_look
            && let Some(ground) = self.ground.under(&shown)
        {
            let near = CameraFrustum::auto_near_far(shown.translation.length()).0;
            if s.height.val() < ground + near - 1e-6 {
                return Err(format!(
                    "above_ground: the camera is {} m up over ground {ground} m",
                    s.height.val()
                ));
            }
        }
        let twin_still = asked == asked_before;
        let twin_marked = transform_changed_at(&mut self.twin) != twin_changed_before;
        // Lifts within 1e-5 m of each other can round either way.
        let lift_changed = (lift - lift_before).abs() > 1e-5;
        if !input && !twin_marked && self.ground == ground_before && lift == lift_before {
            let changed: Tick = transform_changed_at(&mut self.rig);
            if changed != changed_before {
                return Err(
                    "idle_stays_still: a still camera's Transform was marked changed".into(),
                );
            }
            self.reach.idle_checked_while_lifted |= lift > 0.;
        }
        let (statuses, twin_statuses) = (self.rig.statuses(), self.twin.statuses());
        let following = self.twin.controller().enable_follow;
        let expected = if twin_still && lift_changed && twin_statuses.is_empty() && !following {
            vec![CameraStatusType::Change]
        } else {
            twin_statuses
        };
        let rounding =
            twin_still && !lift_changed && lift != lift_before && expected.is_empty() && !following;
        if statuses != expected && !(rounding && statuses == [CameraStatusType::Change]) {
            return Err(format!(
                "lift_reports_a_change: reported {statuses:?}, expected {expected:?}"
            ));
        }
        // Reach.
        let reach = &mut self.reach;
        if lift > 0. {
            if self.left_held || self.right_held {
                reach.lifted_in_a_drag = true;
            } else if !twin_still && !flying {
                reach.lifted_in_inertia = true;
            }
            reach.lifted_in_a_flight |= flying;
        }
        reach.came_back_down |= lift_before > 0. && lift == 0. && !twin_still;
        if twin_still && !input {
            reach.lift_shrank_when_still |= lift < lift_before;
            reach.lift_grew_when_still |= lift > lift_before;
        }
        if free_look && let Some(ground) = self.ground.under(&shown) {
            reach.free_look_under_the_ground |= s.height.val() < ground;
        }
        reach.lifted_below_the_ellipsoid |= lift > 0. && s.height.val() < 0.;
        Ok(())
    }

    fn release(&mut self) -> Result<(), String> {
        self.left_held = false;
        self.right_held = false;
        self.each(|rig| {
            let mut buttons = rig
                .app
                .world_mut()
                .resource_mut::<ButtonInput<MouseButton>>();
            buttons.release(MouseButton::Left);
            buttons.release(MouseButton::Right);
        });
        self.input = true;
        self.frame()
    }

    fn step(&mut self, step: Step) -> Result<(), String> {
        match step {
            Step::Wheel { delta, sample } => {
                if sample && !self.flying() {
                    self.send_sample(false);
                }
                self.each(|rig| rig.send_wheel(delta));
                self.input = true;
                self.frame()?;
            }
            Step::Frames(n) => {
                for _ in 0..n {
                    self.frame()?;
                }
            }
            Step::Spin(dx) => {
                if !self.left_held {
                    self.press(MouseButton::Left);
                    self.left_held = true;
                } else {
                    self.gesture_move();
                }
                self.each(|rig| {
                    rig.app.world_mut().write_message(MouseMotion {
                        delta: [0.01 * f32::from(dx), 0.].into(),
                    });
                });
                self.input = true;
                self.frame()?;
            }
            Step::Tilt(dy) => {
                if !self.right_held {
                    self.press(MouseButton::Right);
                    self.right_held = true;
                } else {
                    self.gesture_move();
                }
                self.each(|rig| {
                    rig.app.world_mut().write_message(MouseMotion {
                        delta: [0., 0.01 * f32::from(dy)].into(),
                    });
                });
                self.input = true;
                self.frame()?;
            }
            Step::Release => self.release()?,
            Step::MoveCamera { direction, amount } => {
                let direction = [
                    CameraDirection::Up,
                    CameraDirection::Down,
                    CameraDirection::Forward,
                    CameraDirection::Backward,
                ][usize::from(direction)];
                self.camera_event(CameraEvent::Translate {
                    amount: f64::from(amount),
                    direction: CamDirType::Standard(direction),
                })?;
            }
            Step::SetCamera { lng, below } => {
                let lng = RIDGE_LNG + 0.001 * f64::from(lng);
                let height = if below { -1000. } else { 100. };
                let event = super::collision::set_camera(lng, height, -10.);
                self.place(event, height)?;
            }
            Step::LookAt => self.camera_event(CameraEvent::LookAt {
                target: Vec3::new(RIDGE_LNG, 35.5718, 0.),
                offset: Vec3::new(0., -100., 20.),
            })?,
            Step::FlyTo { animated } => {
                let lng = if self.lng() > RIDGE_LNG {
                    RIDGE_LNG - 0.006
                } else {
                    RIDGE_LNG + 0.006
                };
                let height = self.base + 50.;
                let event = CameraEvent::FlyTo {
                    position: Some(Vec3::new(lng, 35.5718, height)),
                    orientation: None,
                    duration: Some(if animated { 500. } else { 0. }),
                    max_height: Some(height),
                    distance: None,
                    easing: None,
                    id: 1,
                };
                if animated {
                    self.camera_event(event)?;
                } else {
                    self.place(event, height)?;
                }
            }
            Step::AutoRotate { frames, angle } => {
                for _ in 0..frames {
                    self.each(|rig| {
                        rig.app
                            .world_mut()
                            .write_message(CameraEvent::RotateAroundAxis {
                                axis: Some(Vec3::Z),
                                angle: 2e-6 * f64::from(angle),
                            });
                    });
                    self.input = true;
                    self.frame()?;
                    if self.lift > 0. {
                        self.reach.lifted_in_auto_rotation = true;
                    }
                }
            }
            Step::Follow {
                free_look,
                frames,
                click,
            } => {
                let target = |frame: u8| {
                    Some(Vec3::new(
                        RIDGE_LNG + 0.004 - 0.0002 * f64::from(frame),
                        35.5718,
                        if free_look { 50. } else { 0. },
                    ))
                };
                let start = if free_look {
                    CameraEvent::FollowFreeLook {
                        enabled: true,
                        target: target(0),
                    }
                } else {
                    CameraEvent::Follow {
                        enabled: true,
                        target: target(0),
                        offset: Some(Vec3::new(0., -100., 20.)),
                    }
                };
                self.camera_event(start)?;
                for frame in 1..frames {
                    let clicks = click == Some(frame);
                    if clicks {
                        if self.lift > 0. && !free_look {
                            self.reach.clicked_in_follow_while_lifted = true;
                        }
                        self.press(MouseButton::Left);
                    }
                    let event = if free_look {
                        CameraEvent::FollowFreeLook {
                            enabled: true,
                            target: target(frame),
                        }
                    } else {
                        CameraEvent::Follow {
                            enabled: true,
                            target: target(frame),
                            offset: None,
                        }
                    };
                    self.camera_event(event)?;
                    if clicks {
                        self.each(|rig| {
                            rig.app
                                .world_mut()
                                .resource_mut::<ButtonInput<MouseButton>>()
                                .release(MouseButton::Left);
                        });
                    }
                    if self.lift > 0. {
                        self.reach.lifted_in_follow = true;
                    }
                }
                let end = if free_look {
                    CameraEvent::FollowFreeLook {
                        enabled: false,
                        target: None,
                    }
                } else {
                    CameraEvent::Follow {
                        enabled: false,
                        target: None,
                        offset: None,
                    }
                };
                self.camera_event(end)?;
            }
            Step::ToggleCollision => {
                let on = !self.collision();
                if !on {
                    if self.lift > 0. {
                        self.reach.switched_off_while_lifted = true;
                    }
                    self.commit();
                }
                self.each(|rig| rig.controller().enable_collision_detection = on);
                self.input = true;
                self.frame()?;
            }
            Step::Ground(change) => {
                let base = self.base;
                let ground = match (change, self.ground) {
                    (GroundChange::Refine, _) => ridge(base),
                    (GroundChange::Coarsen, _) => coarse_ridge(base),
                    (GroundChange::Unload, _) => Ground::Unknown,
                    (GroundChange::Load, _) => ridge(base),
                    (GroundChange::Exaggerate, Ground::Ridge { base, height }) => Ground::Ridge {
                        base,
                        height: 2. * height,
                    },
                    (GroundChange::Exaggerate, ground) => ground,
                    (GroundChange::Settle, _) => {
                        self.set_ground(coarse_ridge(base));
                        for _ in 0..3 {
                            self.frame()?;
                        }
                        ridge(base)
                    }
                };
                self.set_ground(ground);
                self.frame()?;
            }
        }
        Ok(())
    }

    fn lng(&mut self) -> f64 {
        let camera = self.twin.camera();
        vec3_to_xyz(camera.translation)
            .to_lle(WGS84_64)
            .lng
            .deg()
            .val()
    }

    /// Lets the camera come to rest.
    fn settle(&mut self) -> Result<(), String> {
        self.release()?;
        for _ in 0..90 {
            self.frame()?;
        }
        Ok(())
    }
}

/// `setCamera` `height` meters above the ellipsoid (below it too) at `lng`
/// over Tokyo Bay, looking 10° down at heading -70°: as a camera 1 km from a
/// target it looks at, which places it below the ellipsoid whether or not
/// the camera knows of a terrain layer yet.
fn below_the_ellipsoid(lng: f64, height: f64) -> CameraEvent {
    let distance = 1000.;
    CameraEvent::Change {
        position: Some(Vec3::new(
            lng,
            35.5718,
            height + distance * (-10f64).to_radians().sin(),
        )),
        orientation: Some(CameraOrientation {
            heading: Some(-70.),
            pitch: Some(-10.),
            roll: Some(0.),
        }),
        distance: Some(distance),
    }
}

/// Runs `steps` from `start` over `ground` and checks the rules.
fn run_case(start: Start, ground: Ground, steps: &[Step]) -> Result<Reach, String> {
    let mut explorer = Explorer::new(start, ground);
    let case = |steps: &[Step]| format!("start {start:?}, ground {ground:?}, steps {steps:?}");
    for (i, step) in steps.iter().enumerate() {
        explorer
            .step(*step)
            .map_err(|e| format!("{e}; {}", case(&steps[..=i])))?;
    }
    explorer
        .settle()
        .map_err(|e| format!("{e}; {}", case(steps)))?;
    Ok(explorer.reach)
}

fn exploration_config() -> ProptestConfig {
    let mut config = ProptestConfig {
        source_file: Some(file!()),
        ..ProptestConfig::default()
    };
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = PR_CASES;
    }
    if std::env::var_os("PROPTEST_RNG_SEED").is_none() {
        config.rng_seed = RngSeed::Fixed(PR_SEED);
    }
    config
}

fn check_reached(counts: &[usize], min_cases: usize) -> Result<String, String> {
    let mut rare = vec![];
    let mut per_state = String::new();
    for (name, count) in Reach::NAMES.iter().zip(counts) {
        if *count < min_cases {
            rare.push(*name);
        }
        per_state.push_str(&format!(" {name}={count}"));
    }
    if !rare.is_empty() {
        return Err(format!(
            "fewer than {min_cases} cases reached {rare:?}; cases per state:{per_state}"
        ));
    }
    Ok(per_state)
}

/// Camera input, programmatic moves and ground changes in any order keep a
/// camera with collision detection above the ground, raised no further
/// than the ground needs over the pose asked for, still when nothing moves,
/// and reporting a lift alone as a change.
#[test]
fn collision_detection_keeps_its_rules_in_any_order() {
    let config = exploration_config();
    let min_cases = (MIN_CASES_PER_STATE * config.cases as usize / PR_CASES as usize).max(1);
    let mut runner = TestRunner::new(config);
    let counts = std::cell::RefCell::new(vec![0usize; Reach::NAMES.len()]);
    let strategy = (
        generate_start(),
        prop::collection::vec(generate_step(), 1..MAX_STEPS),
    );
    let result = runner.run(&strategy, |((start, ground), steps)| {
        let reach = run_case(start, ground, &steps).map_err(TestCaseError::fail)?;
        for (sum, reached) in counts.borrow_mut().iter_mut().zip(reach.flags()) {
            *sum += usize::from(reached);
        }
        Ok(())
    });
    if let Err(e) = result {
        panic!("{e}");
    }
    match check_reached(&counts.borrow(), min_cases) {
        Ok(per_state) => {
            writeln!(std::io::stderr(), "cases per reach state:{per_state}").unwrap();
        }
        Err(e) => panic!("{e}"),
    }
}

/// The reachability check fails when a state falls below its minimum.
#[test]
fn the_collision_exploration_fails_when_a_reach_state_falls_below_its_minimum() {
    let at_minimum = vec![MIN_CASES_PER_STATE; Reach::NAMES.len()];
    check_reached(&at_minimum, MIN_CASES_PER_STATE).unwrap();
    for (i, name) in Reach::NAMES.iter().enumerate() {
        let mut counts = at_minimum.clone();
        counts[i] -= 1;
        let e = check_reached(&counts, MIN_CASES_PER_STATE).unwrap_err();
        assert!(e.contains(&format!("{name:?}")), "{e}");
    }
}
