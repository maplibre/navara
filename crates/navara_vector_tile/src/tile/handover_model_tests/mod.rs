//! Model-based test of the vector tile hand-over: traces of the Quint model
//! `handover.qnt` are replayed against the real `update_tiles` and
//! `clear_caches` systems, comparing after every step the tiles drawn
//! (features active and reported rendered) with the model's `drawn`.
//!
//! user: drawn-area-kept-until-replaced, handover-needs-constructed: the
//! model states them
//! as its invariant `drawnAreaKeptUntilReplaced`, which every committed trace
//! satisfies, so a replay that matches the model's `drawn` keeps them too.
//!
//! The traces are committed, one file per model instance
//! (`handover.<instance>.jsonl`), so the test needs neither Node nor Quint.
//! A test fails when a committed file was generated from another version of
//! `handover.qnt`, and names the command that regenerates them
//! (`scripts/quint-traces.mjs`).
//!
//! The model's selection is a level cut. The scene realizes it with one fixed
//! camera that sees the root, `(1, 0, 1)`, `(2, 1, 2)` and `(3, 1, 2)` and
//! nothing else, and a max SSE per level, between the errors of that level
//! and the coarser one. Assumptions the model shares: requests never fail or
//! get cancelled, the source has data for every tile, and nothing is evicted
//! (the budget is never exceeded).
//!
//! A deep run replays traces generated elsewhere, from a new seed, run from
//! the repository root (a relative `NAVARA_HANDOVER_TRACES_DIR` is read
//! from there too). Until maplibre/navara#1069 lands, replay `belowRoot`
//! only (`allLevels` fails on the root's hand-over):
//!
//! ```sh
//! node scripts/quint-traces.mjs crates/navara_vector_tile/src/tile/handover_model_tests/handover.qnt \
//!   --main allLevels,belowRoot --vars level,drawn --seed $(date +%s) --traces 3000 --out-dir target/handover-traces
//! NAVARA_HANDOVER_TRACES_DIR=target/handover-traces cargo test -p navara_vector_tile handover_below_the_root
//! # once maplibre/navara#1069 lands, both instances:
//! NAVARA_HANDOVER_TRACES_DIR=target/handover-traces cargo test -p navara_vector_tile handover_model_tests -- --include-ignored
//! ```

mod scene;
mod trace;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde_json::Value;

use scene::{TILES, Tiles, level_max_sse, model_id};
use trace::{Origin, Settings, Step, TraceFile, check_stale, regenerate_command};

const DIR: &str = "src/tile/handover_model_tests";

/// Per instance, every observation of the model and whether its traces must
/// reach it. An observation missing here fails the check, so adding one to
/// the model forces a decision.
const OBSERVATIONS: [(&str, &[(&str, bool)]); 2] = [
    (
        "allLevels",
        &[
            ("rootHeldUnbuilt", true),
            ("zoomOutHeld", true),
            ("zoomInHeld", true),
        ],
    ),
    (
        "belowRoot",
        &[
            // The root is never selected there.
            ("rootHeldUnbuilt", false),
            ("zoomOutHeld", true),
            ("zoomInHeld", true),
        ],
    ),
];

/// Where a trace replay went another way than the model: the trace's index,
/// the step, and what differs.
struct Divergence {
    trace: usize,
    step: usize,
    what: String,
}

fn pick(step: &Step, name: &str) -> usize {
    step.picks
        .get(name)
        .and_then(Value::as_u64)
        .unwrap_or_else(|| panic!("`{}` has no pick `{name}`", step.action)) as usize
}

fn describe(step: &Step) -> String {
    if step.picks.is_empty() {
        return step.action.clone();
    }
    let picks: Vec<String> = step.picks.iter().map(|(k, v)| format!("{k}={v}")).collect();
    format!("{}({})", step.action, picks.join(", "))
}

fn ids(value: &Value) -> BTreeSet<i64> {
    value
        .as_array()
        .expect("`drawn` is a set")
        .iter()
        .map(|v| v.as_i64().unwrap())
        .collect()
}

fn show(drawn: &BTreeSet<i64>) -> String {
    let tiles: Vec<String> = drawn
        .iter()
        .map(|id| match TILES.get(*id as usize) {
            Some(c) => format!("{id} {c:?}"),
            None => format!("{id} (outside the model)"),
        })
        .collect();
    format!("{{{}}}", tiles.join(", "))
}

/// Replays one trace on a fresh app.
fn replay_trace(steps: &[Step]) -> Result<(), (usize, String)> {
    let mut tiles: Option<Tiles> = None;
    let mut level = None;
    let mut model_level = None;
    let mut model_drawn = BTreeSet::new();
    for (i, step) in steps.iter().enumerate() {
        let applied = match step.action.as_str() {
            "init" => {
                let mut fresh = Tiles::new();
                fresh.set_level(pick(step, "l"));
                tiles = Some(fresh);
                level = Some(pick(step, "l"));
                Ok(())
            }
            action => {
                let tiles = tiles.as_mut().expect("a trace starts with `init`");
                match action {
                    "setView" => {
                        tiles.set_level(pick(step, "l"));
                        level = Some(pick(step, "l"));
                        Ok(())
                    }
                    "deliver" => tiles.deliver(TILES[pick(step, "t")]),
                    "construct" => tiles.construct(TILES[pick(step, "t")]),
                    "report" => tiles.report(TILES[pick(step, "t")]),
                    "pass" => tiles.pass(),
                    other => panic!("the driver has no action `{other}`"),
                }
            }
        };
        applied.map_err(|e| (i, e))?;
        if let Some(l) = step.vars.get("level") {
            model_level = Some(l.as_u64().unwrap() as usize);
        }
        if let Some(d) = step.vars.get("drawn") {
            model_drawn = ids(d);
        }
        assert_eq!(level, model_level, "the driver sets the model's level");
        // After every step, not only after a pass: a tile drawn before the
        // pass that may draw it is a divergence too.
        let drawn = tiles.as_ref().unwrap().drawn().map_err(|e| (i, e))?;
        if drawn != model_drawn {
            return Err((
                i,
                format!(
                    "drawn: the model {}, the implementation {}",
                    show(&model_drawn),
                    show(&drawn)
                ),
            ));
        }
    }
    Ok(())
}

fn committed_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(DIR)
}

fn read_model() -> Vec<u8> {
    std::fs::read(committed_dir().join("handover.qnt")).expect("the model")
}

/// The settings the committed trace files are generated with: the model's
/// header comment gives the same command.
fn committed_settings() -> Settings {
    Settings {
        model: format!("crates/navara_vector_tile/{DIR}/handover.qnt"),
        vars: vec!["level".to_string(), "drawn".to_string()],
        seed: "7".to_string(),
        traces: 300,
        steps: 30,
    }
}

/// Every instance `OBSERVATIONS` lists, regenerated together.
fn committed_origin() -> Origin {
    Origin::Committed {
        instances: OBSERVATIONS.iter().map(|(m, _)| m.to_string()).collect(),
        settings: committed_settings(),
    }
}

/// The trace file in `dir` of every instance `OBSERVATIONS` lists. Fails on
/// a missing one, and on a trace file of an instance it does not list.
fn committed_files(dir: &Path) -> Result<Vec<(PathBuf, String)>, String> {
    let regenerate = || regenerate_command(&committed_origin(), None, "");
    let mut files = vec![];
    for (main, _) in OBSERVATIONS {
        let path = dir.join(format!("handover.{main}.jsonl"));
        if !path.is_file() {
            return Err(format!(
                "{} is missing: regenerate the trace files with\n  {}",
                path.display(),
                regenerate()
            ));
        }
        files.push((path, main.to_string()));
    }
    for entry in std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let path = entry.map_err(|e| e.to_string())?.path();
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        if name.starts_with("handover.")
            && name.ends_with(".jsonl")
            && !files.iter().any(|(p, _)| *p == path)
        {
            return Err(format!(
                "{} holds an instance `OBSERVATIONS` does not list",
                path.display()
            ));
        }
    }
    Ok(files)
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

/// The Quint version the root package.json pins.
fn pinned_quint() -> String {
    let path = repo_root().join("package.json");
    let manifest: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("the root package.json"))
            .expect("package.json is JSON");
    manifest["devDependencies"]["@informalsystems/quint"]
        .as_str()
        .unwrap_or_else(|| panic!("{} pins no @informalsystems/quint", path.display()))
        .to_string()
}

/// Fails unless `observations` holds exactly the observations `OBSERVATIONS`
/// lists for `main`, each one it requires reached.
fn check_observations(main: &str, observations: &BTreeMap<String, u64>) -> Result<(), String> {
    let Some((_, expected)) = OBSERVATIONS.iter().find(|(m, _)| *m == main) else {
        return Err(format!(
            "`OBSERVATIONS` does not list the instance `{main}`"
        ));
    };
    for name in observations.keys() {
        if !expected.iter().any(|(e, _)| e == name) {
            return Err(format!(
                "`{main}` has the observation `{name}`, which `OBSERVATIONS` does not list: \
                 decide whether its traces must reach it"
            ));
        }
    }
    for (name, required) in *expected {
        match observations.get(*name) {
            None => return Err(format!("`{main}` has no observation `{name}`")),
            Some(0) if *required => {
                return Err(format!(
                    "no trace of `{main}` reaches `{name}`, so the replay checks nothing there"
                ));
            }
            Some(_) => {}
        }
    }
    Ok(())
}

/// `NAVARA_HANDOVER_TRACES_DIR` when set (relative to the repository root,
/// as the script's `--out-dir` is when run from there), else the committed
/// files.
fn trace_path(main: &str) -> (PathBuf, Origin) {
    let (dir, origin) = match std::env::var_os("NAVARA_HANDOVER_TRACES_DIR") {
        Some(dir) => {
            let dir = repo_root().join(dir);
            (
                dir.clone(),
                Origin::Elsewhere {
                    dir,
                    settings: committed_settings(),
                },
            )
        }
        None => (committed_dir(), committed_origin()),
    };
    (dir.join(format!("handover.{main}.jsonl")), origin)
}

/// Replays every trace of the model instance `main`.
fn replay(main: &str) {
    let (path, origin) = trace_path(main);
    let file = TraceFile::read(&path, main, &origin).unwrap_or_else(|e| panic!("{e}"));
    let header = &file.header;
    assert_eq!(header.main, main, "{}", path.display());
    for var in ["level", "drawn"] {
        assert!(
            header.vars.iter().any(|v| v == var),
            "the traces record `{var}`"
        );
    }
    if let Err(e) = check_stale(header, &read_model(), &pinned_quint(), &origin) {
        panic!("{e}");
    }
    if let Err(e) = check_observations(main, &header.observations) {
        panic!("{e}");
    }

    let mut divergences = vec![];
    let mut steps = 0;
    for (t, trace) in file.traces.iter().enumerate() {
        steps += trace.len();
        if let Err((step, what)) = replay_trace(trace) {
            divergences.push(Divergence {
                trace: t,
                step,
                what,
            });
        }
    }
    eprintln!(
        "{main}: replayed {} traces, {steps} steps (seed {}, {})",
        file.traces.len(),
        header.seed,
        path.display()
    );
    if let Some(first) = divergences.iter().min_by_key(|d| d.step) {
        let prefix: Vec<String> = file.traces[first.trace][..=first.step]
            .iter()
            .map(describe)
            .collect();
        panic!(
            "{} of {} traces of `{main}` diverge from the model. The shortest: trace {} \
             (line {} of {}), step {}:\n  {}\n{}",
            divergences.len(),
            file.traces.len(),
            first.trace + 1,
            first.trace + 2,
            path.display(),
            first.step,
            prefix.join(" "),
            first.what
        );
    }
}

/// Every committed trace file was generated from the model on disk, also
/// while its replay is ignored.
#[test]
fn every_committed_trace_file_matches_the_model() {
    let model = read_model();
    let pinned = pinned_quint();
    let origin = committed_origin();
    let files = committed_files(&committed_dir()).unwrap_or_else(|e| panic!("{e}"));
    for (path, main) in files {
        let header = TraceFile::read(&path, &main, &origin)
            .unwrap_or_else(|e| panic!("{e}"))
            .header;
        assert_eq!(header.main, main, "{}", path.display());
        if let Err(e) = check_stale(&header, &model, &pinned, &origin) {
            panic!("{e}");
        }
        if let Err(e) = check_observations(&main, &header.observations) {
            panic!("{}: {e}", path.display());
        }
    }
}

/// A deleted trace file of an instance fails, and the command regenerates
/// every instance.
#[test]
fn a_missing_trace_file_fails_the_check() {
    let dir = std::env::temp_dir().join(format!("handover-missing-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("handover.belowRoot.jsonl"), "").unwrap();
    let missing = committed_files(&dir);
    std::fs::write(dir.join("handover.allLevels.jsonl"), "").unwrap();
    std::fs::write(dir.join("handover.newInstance.jsonl"), "").unwrap();
    let unlisted = committed_files(&dir);
    std::fs::remove_dir_all(&dir).unwrap();
    let err = missing.err().unwrap_or_default();
    assert!(
        err.contains("handover.allLevels.jsonl") && err.contains("--main allLevels,belowRoot"),
        "{err}"
    );
    let err = unlisted.err().unwrap_or_default();
    assert!(err.contains("handover.newInstance.jsonl"), "{err}");
}

#[test]
fn the_observation_check_asks_for_a_decision_on_each_probe() {
    let counts = |entries: &[(&str, u64)]| -> BTreeMap<String, u64> {
        entries.iter().map(|(k, v)| (k.to_string(), *v)).collect()
    };
    let below = [
        ("rootHeldUnbuilt", 0),
        ("zoomOutHeld", 5),
        ("zoomInHeld", 5),
    ];
    assert_eq!(check_observations("belowRoot", &counts(&below)), Ok(()));
    // Required everywhere else.
    assert!(check_observations("allLevels", &counts(&below)).is_err());
    let zero_zoom_in = [
        ("rootHeldUnbuilt", 0),
        ("zoomOutHeld", 5),
        ("zoomInHeld", 0),
    ];
    assert!(check_observations("belowRoot", &counts(&zero_zoom_in)).is_err());
    let missing = [("rootHeldUnbuilt", 0), ("zoomOutHeld", 5)];
    assert!(check_observations("belowRoot", &counts(&missing)).is_err());
    let mut unlisted = counts(&below);
    unlisted.insert("newProbe".to_string(), 3);
    let err = check_observations("belowRoot", &unlisted).unwrap_err();
    assert!(err.contains("`newProbe`"), "{err}");
    assert!(check_observations("otherInstance", &counts(&below)).is_err());
}

#[test]
fn the_view_holds_the_model_tiles_and_each_level_selects_its_cut() {
    for (level, max_sse) in level_max_sse().iter().enumerate() {
        let mut tiles = Tiles::new();
        tiles.set_level(level);
        for _ in 0..4 {
            tiles.pass().unwrap();
            tiles.settle_frontend();
        }
        tiles.pass().unwrap();
        let expected: BTreeSet<i64> = TILES
            .into_iter()
            .filter(|c| c.2 == level)
            .map(model_id)
            .collect();
        assert_eq!(
            tiles.drawn().unwrap(),
            expected,
            "level {level} (max SSE {max_sse})"
        );
    }
}

/// The oracle counts a tile whose entity left the cache but whose features
/// are still active and reported.
#[test]
fn the_drawn_tiles_include_a_tile_no_longer_cached() {
    let mut tiles = Tiles::new();
    tiles.set_level(2);
    for _ in 0..4 {
        tiles.pass().unwrap();
        tiles.settle_frontend();
    }
    tiles.pass().unwrap();
    assert_eq!(tiles.drawn().unwrap(), BTreeSet::from([2, 3]));
    tiles.forget_rendered_tile(TILES[2]);
    assert_eq!(tiles.drawn().unwrap(), BTreeSet::from([2, 3]));
}

#[test]
#[ignore = "bug: the root takes over before it is built (maplibre/navara#1069)"]
fn handover_matches_the_model() {
    replay("allLevels");
}

/// Without selecting the root, so the root's hand-over cannot mask a
/// divergence elsewhere.
#[test]
fn handover_below_the_root_matches_the_model() {
    replay("belowRoot");
}
