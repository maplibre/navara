//! Reads the trace files `scripts/quint-traces.mjs` writes (its file comment
//! describes the format) and checks that they were generated from the model
//! on disk by the Quint version the root package.json pins.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

/// The first line of a trace file.
pub(super) struct Header {
    pub(super) model: String,
    pub(super) sha256: String,
    pub(super) quint: String,
    pub(super) backend: String,
    pub(super) main: String,
    pub(super) seed: String,
    pub(super) traces: usize,
    pub(super) steps: usize,
    pub(super) vars: Vec<String>,
    pub(super) observations: BTreeMap<String, u64>,
}

/// One step of a trace: the action, its picks, and the state variables it
/// changed.
pub(super) struct Step {
    pub(super) action: String,
    pub(super) picks: Map<String, Value>,
    pub(super) vars: Map<String, Value>,
}

pub(super) struct TraceFile {
    pub(super) header: Header,
    pub(super) traces: Vec<Vec<Step>>,
}

fn field<'a>(header: &'a Value, name: &str) -> Result<&'a Value, String> {
    header
        .get(name)
        .ok_or_else(|| format!("the header has no `{name}`"))
}

fn string(value: &Value) -> Result<String, String> {
    value
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| format!("{value} is not a string"))
}

fn count(value: &Value) -> Result<usize, String> {
    value
        .as_u64()
        .map(|n| n as usize)
        .ok_or_else(|| format!("{value} is not a count"))
}

fn parse_header(line: &str) -> Result<Header, String> {
    let header: Value =
        serde_json::from_str(line).map_err(|e| format!("the header is not JSON: {e}"))?;
    let strings = |name: &str| -> Result<Vec<String>, String> {
        field(&header, name)?
            .as_array()
            .ok_or_else(|| format!("the header's `{name}` is not an array"))?
            .iter()
            .map(string)
            .collect()
    };
    let mut observations = BTreeMap::new();
    for (k, v) in field(&header, "observations")?
        .as_object()
        .ok_or("the header's `observations` is not an object")?
    {
        observations.insert(k.clone(), count(v)? as u64);
    }
    Ok(Header {
        model: string(field(&header, "model")?)?,
        sha256: string(field(&header, "sha256")?)?,
        quint: string(field(&header, "quint")?)?,
        backend: string(field(&header, "backend")?)?,
        main: string(field(&header, "main")?)?,
        seed: string(field(&header, "seed")?)?,
        traces: count(field(&header, "traces")?)?,
        steps: count(field(&header, "steps")?)?,
        vars: strings("vars")?,
        observations,
    })
}

fn parse_step(value: Value) -> Result<Step, String> {
    let object = |v: Option<&Value>| -> Result<Map<String, Value>, String> {
        match v {
            None => Ok(Map::new()),
            Some(Value::Object(o)) => Ok(o.clone()),
            Some(other) => Err(format!("{other} is not an object")),
        }
    };
    match value {
        Value::String(action) => Ok(Step {
            action,
            picks: Map::new(),
            vars: Map::new(),
        }),
        Value::Array(parts) if !parts.is_empty() => Ok(Step {
            action: string(&parts[0])?,
            picks: object(parts.get(1))?,
            vars: object(parts.get(2))?,
        }),
        other => Err(format!("a step is a string or an array: {other}")),
    }
}

impl TraceFile {
    /// Reads the trace file of the instance `main`; every failure names the
    /// file and the command that regenerates it.
    pub(super) fn read(path: &Path, main: &str, origin: &Origin) -> Result<Self, String> {
        let mut header = None;
        Self::parse(path, &mut header).map_err(|what| {
            format!(
                "{}: {what}: regenerate it with\n  {}",
                path.display(),
                regenerate_command(origin, header.as_ref(), main)
            )
        })
    }

    fn parse(path: &Path, parsed_header: &mut Option<Header>) -> Result<Self, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("cannot read it: {e}"))?;
        let mut lines = text.lines();
        let header = parse_header(lines.next().ok_or("the file is empty")?)?;
        let (expected_traces, steps) = (header.traces, header.steps);
        *parsed_header = Some(header);
        let mut traces = vec![];
        for (t, line) in lines.enumerate() {
            let values: Vec<Value> = serde_json::from_str(line)
                .map_err(|e| format!("trace {} is not a JSON array: {e}", t + 1))?;
            // `init` and then `steps` steps.
            if values.len() != steps + 1 {
                return Err(format!(
                    "trace {} has {} steps, the header announces `init` and {steps}",
                    t + 1,
                    values.len()
                ));
            }
            traces.push(
                values
                    .into_iter()
                    .map(parse_step)
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| format!("trace {}: {e}", t + 1))?,
            );
        }
        if traces.len() != expected_traces {
            return Err(format!(
                "it holds {} traces, the header announces {expected_traces}",
                traces.len()
            ));
        }
        Ok(Self {
            header: parsed_header.take().unwrap(),
            traces,
        })
    }
}

/// The Quint backend `scripts/quint-traces.mjs` runs.
const BACKEND: &str = "typescript";

/// The settings the committed trace files are generated with.
pub(super) struct Settings {
    pub(super) model: String,
    pub(super) vars: Vec<String>,
    pub(super) seed: String,
    pub(super) traces: usize,
    pub(super) steps: usize,
}

/// Where a trace file came from, which decides the command that regenerates
/// it.
pub(super) enum Origin {
    /// Committed beside the model: regenerate every committed instance in
    /// place, with the committed settings.
    Committed {
        instances: Vec<String>,
        settings: Settings,
    },
    /// Generated into another directory (a deep run): regenerate that file
    /// there, with its own settings when its header is readable.
    Elsewhere { dir: PathBuf, settings: Settings },
}

/// The command that regenerates the trace files of `origin`; `header` is
/// the file's header when it could be read, `main` its instance.
pub(super) fn regenerate_command(origin: &Origin, header: Option<&Header>, main: &str) -> String {
    let command = |model: &str, mains: &str, vars: &[String], seed: &str, traces, steps| {
        format!(
            "node scripts/quint-traces.mjs {model} --main {mains} --vars {} --seed {seed} --traces {traces} --steps {steps}",
            vars.join(",")
        )
    };
    match (origin, header) {
        (
            Origin::Committed {
                instances,
                settings: s,
            },
            _,
        ) => command(
            &s.model,
            &instances.join(","),
            &s.vars,
            &s.seed,
            s.traces,
            s.steps,
        ),
        (Origin::Elsewhere { dir, .. }, Some(h)) => format!(
            "{} --out-dir {}",
            command(&h.model, main, &h.vars, &h.seed, h.traces, h.steps),
            dir.display()
        ),
        (Origin::Elsewhere { dir, settings: s }, None) => format!(
            "{} --out-dir {}",
            command(&s.model, main, &s.vars, "<its seed>", s.traces, s.steps),
            dir.display()
        ),
    }
}

/// The model's hash, the same for a CRLF checkout (`scripts/quint-traces.mjs`
/// hashes it the same way).
pub(super) fn model_hash(model: &[u8]) -> String {
    let mut lf = Vec::with_capacity(model.len());
    for (i, byte) in model.iter().enumerate() {
        if !(*byte == b'\r' && model.get(i + 1) == Some(&b'\n')) {
            lf.push(*byte);
        }
    }
    sha256_hex(&lf)
}

/// Fails when the traces were generated from another version of the model
/// or by another Quint version than `pinned_quint`, with the command that
/// regenerates them.
pub(super) fn check_stale(
    header: &Header,
    model: &[u8],
    pinned_quint: &str,
    origin: &Origin,
) -> Result<(), String> {
    let actual = model_hash(model);
    let why = if actual != header.sha256 {
        format!(
            "were generated from another version of {} (sha256 {}, the file on disk has {actual})",
            header.model, header.sha256
        )
    } else if header.quint != pinned_quint {
        format!(
            "were generated by Quint {}, package.json pins {pinned_quint}",
            header.quint
        )
    } else if header.backend != BACKEND {
        format!(
            "were generated on Quint's `{}` backend, the script runs `{BACKEND}`",
            header.backend
        )
    } else if let Origin::Committed { settings: s, .. } = origin
        && (header.model != s.model
            || header.vars != s.vars
            || header.seed != s.seed
            || header.traces != s.traces
            || header.steps != s.steps)
    {
        format!(
            "were generated with other settings than the committed ones (seed {}, {} traces of {} steps)",
            header.seed, header.traces, header.steps
        )
    } else {
        return Ok(());
    };
    Err(format!(
        "the traces of `{}` {why}: regenerate them with\n  {}",
        header.main,
        regenerate_command(origin, Some(header), &header.main)
    ))
}

/// SHA-256 of `bytes` in lowercase hex. ref: https://doi.org/10.6028/NIST.FIPS.180-4 §6.2
pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut message = bytes.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&((bytes.len() as u64) * 8).to_be_bytes());
    for block in message.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (i, word) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (state, value) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *state = state.wrapping_add(value);
        }
    }
    let mut hex = String::with_capacity(64);
    for word in h {
        hex.push_str(&format!("{word:08x}"));
    }
    hex
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(sha256: String, quint: &str) -> Header {
        Header {
            model: "m.qnt".to_string(),
            sha256,
            quint: quint.to_string(),
            backend: "typescript".to_string(),
            main: "inst".to_string(),
            seed: "7".to_string(),
            traces: 3,
            steps: 4,
            vars: vec!["a".to_string(), "b".to_string()],
            observations: BTreeMap::new(),
        }
    }

    fn settings() -> Settings {
        Settings {
            model: "m.qnt".to_string(),
            vars: vec!["a".to_string(), "b".to_string()],
            seed: "7".to_string(),
            traces: 3,
            steps: 4,
        }
    }

    fn committed() -> Origin {
        Origin::Committed {
            instances: vec!["inst".to_string(), "other".to_string()],
            settings: settings(),
        }
    }

    /// standard: FIPS 180-4 example vectors
    /// ref: https://csrc.nist.gov/projects/cryptographic-standards-and-guidelines/example-values
    #[test]
    fn sha256_matches_the_fips_examples() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // Two blocks: the padding does not fit after 56 bytes.
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    /// A CRLF checkout (`core.autocrlf=true`) hashes like the LF file the
    /// traces were generated from.
    #[test]
    fn the_hash_check_reads_crlf_as_lf() {
        let header = header(sha256_hex(b"module m {}\n// a\n"), "0.34.0");
        let check = |model: &[u8]| check_stale(&header, model, "0.34.0", &committed());
        assert_eq!(check(b"module m {}\r\n// a\r\n"), Ok(()));
        // A lone CR is kept.
        assert!(check(b"module m {}\r// a\n").is_err());
    }

    #[test]
    fn the_hash_check_names_the_regeneration_command() {
        let header = header(sha256_hex(b"model"), "0.34.0");
        assert_eq!(
            check_stale(&header, b"model", "0.34.0", &committed()),
            Ok(())
        );
        let err = check_stale(&header, b"model changed", "0.34.0", &committed()).unwrap_err();
        assert!(
            err.ends_with(
                "node scripts/quint-traces.mjs m.qnt --main inst,other --vars a,b --seed 7 --traces 3 --steps 4"
            ),
            "{err}"
        );
    }

    /// A deep run's file is regenerated where it is, not over the committed
    /// files.
    #[test]
    fn the_hash_check_regenerates_a_deep_run_in_its_directory() {
        let header = header(sha256_hex(b"model"), "0.34.0");
        let deep = Origin::Elsewhere {
            dir: PathBuf::from("/tmp/deep"),
            settings: settings(),
        };
        let err = check_stale(&header, b"model changed", "0.34.0", &deep).unwrap_err();
        assert!(
            err.ends_with(
                "node scripts/quint-traces.mjs m.qnt --main inst --vars a,b --seed 7 --traces 3 --steps 4 --out-dir /tmp/deep"
            ),
            "{err}"
        );
    }

    /// Traces generated by another Quint version than the root package.json
    /// pins are stale too.
    #[test]
    fn the_check_fails_on_another_quint_version() {
        let header = header(sha256_hex(b"model"), "0.33.0");
        let err = check_stale(&header, b"model", "0.34.0", &committed()).unwrap_err();
        assert!(
            err.contains("generated by Quint 0.33.0, package.json pins 0.34.0")
                && err.contains("--main inst,other"),
            "{err}"
        );
        let mut rust = self::header(sha256_hex(b"model"), "0.34.0");
        rust.backend = "rust".to_string();
        let err = check_stale(&rust, b"model", "0.34.0", &committed()).unwrap_err();
        assert!(err.contains("`rust` backend"), "{err}");
    }

    /// The committed command reproduces the committed files only when they
    /// were generated with the committed settings.
    #[test]
    fn the_check_fails_on_committed_traces_with_other_settings() {
        let mut other_seed = header(sha256_hex(b"model"), "0.34.0");
        other_seed.seed = "1796180000".to_string();
        let err = check_stale(&other_seed, b"model", "0.34.0", &committed()).unwrap_err();
        assert!(
            err.contains("other settings than the committed ones"),
            "{err}"
        );
        let deep = Origin::Elsewhere {
            dir: PathBuf::from("/tmp/deep"),
            settings: settings(),
        };
        assert_eq!(check_stale(&other_seed, b"model", "0.34.0", &deep), Ok(()));
    }

    /// A directory removed when the test ends, also when it fails.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let dir =
                std::env::temp_dir().join(format!("handover-trace-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, name: &str, text: &str) -> PathBuf {
            let path = self.0.join(name);
            std::fs::write(&path, text).unwrap();
            path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const HEADER: &str = concat!(
        r#"{"model":"m.qnt","sha256":"x","quint":"0.34.0","backend":"typescript","#,
        r#""main":"inst","seed":"7","traces":2,"steps":2,"vars":["a"],"observations":{}}"#,
    );
    const TRACE: &str = r#"[["init",{"l":1}],"pass","pass"]"#;

    /// Why reading `path` fails.
    fn read_failure(path: &Path, origin: &Origin) -> String {
        match TraceFile::read(path, "inst", origin) {
            Ok(_) => panic!("{} reads", path.display()),
            Err(e) => e,
        }
    }

    /// Each way a trace file can be broken names the file and the command
    /// that regenerates it.
    #[test]
    fn a_broken_trace_file_names_itself_and_the_regeneration_command() {
        let dir = TempDir::new("broken");
        let cases = [
            ("empty", String::new()),
            ("cut", format!("{HEADER}\n{TRACE}\n{}\n", &TRACE[..20])),
            ("fewer", format!("{HEADER}\n{TRACE}\n")),
            // A trace cut short but still valid JSON is rejected, not
            // replayed in part.
            (
                "truncated",
                format!("{HEADER}\n{TRACE}\n[[\"init\",{{\"l\":1}}],\"pass\"]\n"),
            ),
        ];
        let deep = Origin::Elsewhere {
            dir: dir.0.clone(),
            settings: settings(),
        };
        for (name, text) in cases {
            let path = dir.write(&format!("handover.{name}.jsonl"), &text);
            let err = read_failure(&path, &deep);
            assert!(
                err.contains(&path.display().to_string())
                    && err.contains("node scripts/quint-traces.mjs")
                    && err.contains(&format!("--out-dir {}", dir.0.display())),
                "{name}: {err}"
            );
        }
    }
}
