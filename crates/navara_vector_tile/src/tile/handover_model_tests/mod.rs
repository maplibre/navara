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

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde_json::Value;

use scene::{TILES, Tiles, level_max_sse, model_id};
use trace::{Step, TraceFile, check_model_hash};

const DIR: &str = "src/tile/handover_model_tests";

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
        let drawn = tiles.as_ref().unwrap().drawn();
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

/// The committed trace files, and the instances they hold.
fn committed_trace_files() -> Vec<(PathBuf, String)> {
    let mut files = vec![];
    for entry in std::fs::read_dir(committed_dir()).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap();
        if let Some(main) = name
            .strip_prefix("handover.")
            .and_then(|n| n.strip_suffix(".jsonl"))
        {
            files.push((path.clone(), main.to_string()));
        }
    }
    files.sort();
    assert!(
        !files.is_empty(),
        "no trace file in {}",
        committed_dir().display()
    );
    files
}

fn committed_instances() -> Vec<String> {
    committed_trace_files()
        .into_iter()
        .map(|(_, m)| m)
        .collect()
}

/// `NAVARA_HANDOVER_TRACES_DIR` when set (relative to the repository root,
/// as the script's `--out-dir` is when run from there), else the committed
/// files.
fn trace_path(main: &str) -> PathBuf {
    let dir = std::env::var_os("NAVARA_HANDOVER_TRACES_DIR").map_or_else(committed_dir, |dir| {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join(dir)
    });
    dir.join(format!("handover.{main}.jsonl"))
}

/// Replays every trace of the model instance `main`; `observed` are the
/// model's observations the traces must reach.
fn replay(main: &str, observed: &[&str]) {
    let path = trace_path(main);
    let file = TraceFile::read(&path);
    let header = &file.header;
    assert_eq!(header.main, main, "{}", path.display());
    for var in ["level", "drawn"] {
        assert!(
            header.vars.iter().any(|v| v == var),
            "the traces record `{var}`"
        );
    }
    if let Err(e) = check_model_hash(header, &read_model(), &committed_instances()) {
        panic!("{e}");
    }
    for name in observed {
        let count = header.observations.get(*name).copied().unwrap_or(0);
        assert!(
            count > 0,
            "no trace reaches `{name}`, so the replay checks nothing there"
        );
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
    let instances = committed_instances();
    for (path, main) in committed_trace_files() {
        let header = TraceFile::read(&path).header;
        assert_eq!(header.main, main, "{}", path.display());
        if let Err(e) = check_model_hash(&header, &model, &instances) {
            panic!("{e}");
        }
    }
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
        assert_eq!(tiles.drawn(), expected, "level {level} (max SSE {max_sse})");
    }
}

#[test]
#[ignore = "bug: the root takes over before it is built (maplibre/navara#1069)"]
fn handover_matches_the_model() {
    replay(
        "allLevels",
        &["rootHeldUnbuilt", "zoomOutHeld", "zoomInHeld"],
    );
}

/// Without selecting the root, so the root's hand-over cannot mask a
/// divergence elsewhere.
#[test]
fn handover_below_the_root_matches_the_model() {
    replay("belowRoot", &["zoomOutHeld", "zoomInHeld"]);
}
