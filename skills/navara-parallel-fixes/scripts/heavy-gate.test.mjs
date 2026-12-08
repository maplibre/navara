// node --test skills/navara-parallel-fixes/scripts/heavy-gate.test.mjs
//
// Each case runs the gate with fake `uname`, `sysctl` and `df` first on PATH,
// so memory and disk readings are set by the test on any OS.
//
// Faults planted by hand in heavy-gate.mjs, each caught by the case named:
//   empty reading accepted          -> "exits 2 on an empty or non-numeric ..."
//   no start lock                   -> "two gates started together ..."
//   dead slot never reclaimed       -> "reclaims the slot of a dead process"
//   live slot reclaimed             -> "waits while every slot is held ..."
//   owner checked by pid only       -> "reclaims a slot whose pid was reused ..."
//   start time read in the locale   -> "a live gate under another locale ..."
//   MIN_FREE / MIN_DISK_GB ignored  -> "waits while memory/disk is low"
//   START_GAP ignored               -> "waits for the start gap"
//   exit status dropped             -> "passes the exit status through"
//   signal exit not 128 + n         -> "a command killed by a signal ..."
//   only the direct child stopped   -> "SIGTERM stops the command, the processes ..."
//   HUP not handled                 -> "SIGHUP stops the command ..."
//   slot kept after the command     -> "frees its slot after the command"
//   dir created before its owner    -> "a signal while acquiring leaves no ..."
//   --watch threshold / newest      -> the "--watch" cases
//   legacy pid file ignored         -> "keeps a slot an earlier gate holds ..."
//   settings not range-checked      -> "exits 2 on a setting out of range"
//   ME with a trailing space        -> "without ps output the gate still frees ..."
//   descendants not remembered      -> "TERM also stops a process whose parent ..."
//   no option check, options only,
//   --watch extras accepted, check
//   after the state dir is made     -> "an unknown option exits 2 before ..."
//   --watch itself rejected         -> the "--watch" cases
//   the volume left out of the --watch line
//                                   -> "--watch names the volume it reads"
//   a default drifts from the header,
//   a setting or HEAVY_GATE_DIR
//   missing from it                 -> "the header lists every setting ..."
// Not tested: stopping a pid seen with an empty start time (it is never
// stored), since pid reuse cannot be arranged in a test.
// Not caught: the guard around reading a slot in --watch (only a slot freed
// between the scan and the read shows it), and the reclaim race itself
// (renaming a live lock on a stale judgment), which no test here can time.
// Not caught: writing `owner` after the rename instead of before. A signal
// handler cannot run between the two, so only a SIGKILL there shows it, and
// then the slot counts as owned for its 60-second grace.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const GATE = join(dirname(fileURLToPath(import.meta.url)), "heavy-gate.mjs");
const NODE = process.execPath;

/** An owner line as the gate writes it: pid and start time. */
const owner = (pid, start) =>
  `${pid} ${
    start ??
    spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    })
      .stdout.replace(/\s+/g, " ")
      .trim()
  }\n`;

/** A pid that no process has any more. */
const deadPid = () =>
  spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim();

/** A gate directory and a fake bin directory reporting `mem` % and `disk` GB. */
function machine({ mem = "80", disk = "100" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "heavy-gate-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const tool = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  tool("uname", "echo Darwin");
  tool("sysctl", `printf '%s' '${mem}'`);
  tool(
    "df",
    `echo "Filesystem 1G-blocks Used Available"; echo "/dev/x 500 100 ${disk}"`,
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HEAVY_GATE_DIR: join(root, "gate"),
    // Every setting explicit, so an exported value cannot change a case.
    MIN_FREE: "30",
    MIN_DISK_GB: "5",
    MAX_SLOTS: "2",
    START_GAP: "0",
    POLL: "0.2",
    HOLD_FREE: "20",
    HOLD_DISK_GB: "5",
    CRIT_FREE: "10",
    CRIT_DISK_GB: "2",
    LANG: "C",
  };
  delete env.LC_ALL;
  return { root, env, gate: env.HEAVY_GATE_DIR };
}

/** Resolves once `child` has exited, also when it already has. */
const exited = (child) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((r) => child.once("exit", r));

const run = (env, args, extra = {}, timeout = 20_000) =>
  spawnSync(NODE, [GATE, ...args], {
    env: { ...env, ...extra },
    encoding: "utf8",
    timeout,
  });

/** Starts the gate and reports whether `marker` appears within `ms`. */
async function startsWithin(env, marker, ms, extra = {}) {
  const child = spawn(NODE, [GATE, "touch", marker], {
    env: { ...env, ...extra },
    stdio: "ignore",
  });
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !existsSync(marker))
    await new Promise((r) => setTimeout(r, 50));
  const started = existsSync(marker);
  child.kill("SIGTERM");
  await exited(child);
  return started;
}

test("passes the exit status through", () => {
  const m = machine();
  const r = run(m.env, ["sh", "-c", "exit 3"]);
  assert.equal(r.status, 3);
  rmSync(m.root, { recursive: true, force: true });
});

test("passes the command's stdout and stderr through", () => {
  const m = machine();
  const r = run(m.env, ["sh", "-c", "echo out; echo ERR >&2"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "out\n");
  assert.match(r.stderr, /^ERR$/m);
  rmSync(m.root, { recursive: true, force: true });
});

test("a signal while acquiring leaves no owner-less lock or slot", async () => {
  const m = machine();
  // Never starts (MIN_FREE 100, the fake reading is 80), so every poll takes and frees the
  // start lock and a slot; signals land at random points of that.
  const env = { ...m.env, MIN_FREE: "100", POLL: "0" };
  for (let i = 0; i < 30; i++) {
    const gate = spawn(NODE, [GATE, "true"], { env, stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 50 + Math.random() * 150));
    gate.kill(i % 2 ? "SIGTERM" : "SIGINT");
    await exited(gate);
    const left = existsSync(m.gate)
      ? readdirSync(m.gate).filter(
          (f) => f !== "last_start" && !existsSync(join(m.gate, f, "owner")),
        )
      : [];
    assert.deepEqual(left, [], `run ${i} left ${left.join(", ")}`);
  }
  rmSync(m.root, { recursive: true, force: true });
});

test("a command killed by a signal exits 128 + n", () => {
  const m = machine();
  const r = run(m.env, ["sh", "-c", "kill -TERM $$"]);
  assert.equal(r.status, 143);
  rmSync(m.root, { recursive: true, force: true });
});

test("a command that cannot run exits 127 and frees its slot", () => {
  const m = machine();
  const r = run(m.env, ["no-such-command-heavy-gate"]);
  assert.equal(r.status, 127);
  assert.deepEqual(readdirSync(m.gate).filter((f) => f.startsWith("slot")), []);
  rmSync(m.root, { recursive: true, force: true });
});

test("frees its slot after the command", () => {
  const m = machine();
  assert.equal(run(m.env, ["true"]).status, 0);
  assert.deepEqual(
    readdirSync(m.gate).filter((f) => f.startsWith("slot")),
    [],
  );
  rmSync(m.root, { recursive: true, force: true });
});

test("an unknown option exits 2 before taking a slot or writing last_start", () => {
  const m = machine();
  for (const args of [["--help"], ["-x", "true"], ["--wach"], ["--watch", "extra"]]) {
    const r = run(m.env, args, {}, 3000);
    assert.equal(r.status, 2, `${args.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, /usage: heavy-gate/);
    assert.equal(existsSync(m.gate), false, `${args.join(" ")} created the state dir`);
  }
  rmSync(m.root, { recursive: true, force: true });
});

test("the header lists every setting with the default the code uses", () => {
  const source = readFileSync(GATE, "utf8");
  const header = source.slice(0, source.indexOf("\nimport "));
  const listed = Object.fromEntries(
    [...header.matchAll(/^\/\/ {3}([A-Z_]+) +(\S+) /gm)].map((m) => [m[1], m[2]]),
  );
  const used = Object.fromEntries(
    [...source.matchAll(/setting\("([A-Z_]+)", ([\d.]+)/g)].map((m) => [m[1], m[2]]),
  );
  assert.ok(Object.keys(used).length >= 10, `found ${Object.keys(used).length} settings`);
  assert.ok(source.includes("env.HEAVY_GATE_DIR"));
  assert.deepEqual(listed, { ...used, HEAVY_GATE_DIR: "<git" });
});

test("exits 2 without a command", () => {
  const m = machine();
  assert.equal(run(m.env, []).status, 2);
  rmSync(m.root, { recursive: true, force: true });
});

for (const [what, reading] of [
  ["memory", { mem: "" }],
  ["disk", { disk: "" }],
  ["memory", { mem: "n/a" }],
]) {
  test(`exits 2 on an empty or non-numeric ${what} reading`, () => {
    const m = machine(reading);
    const marker = join(m.root, "ran");
    const r = run(m.env, ["touch", marker]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /cannot read free memory/);
    assert.equal(existsSync(marker), false);
    rmSync(m.root, { recursive: true, force: true });
  });
}

test("waits while memory is low", async () => {
  const m = machine({ mem: "10" });
  assert.equal(await startsWithin(m.env, join(m.root, "ran"), 1000), false);
  rmSync(m.root, { recursive: true, force: true });
});

test("waits while disk is low", async () => {
  const m = machine({ disk: "1" });
  assert.equal(await startsWithin(m.env, join(m.root, "ran"), 1000), false);
  rmSync(m.root, { recursive: true, force: true });
});

test("waits while every slot is held by a live process", async () => {
  const m = machine();
  mkdirSync(join(m.gate, "slot1"), { recursive: true });
  writeFileSync(join(m.gate, "slot1/owner"), owner(process.pid));
  const marker = join(m.root, "ran");
  assert.equal(
    await startsWithin(m.env, marker, 1000, { MAX_SLOTS: "1" }),
    false,
  );
  rmSync(m.root, { recursive: true, force: true });
});

test("keeps a slot an earlier gate holds by its pid file", async () => {
  const m = machine();
  mkdirSync(join(m.gate, "slot1"), { recursive: true });
  writeFileSync(join(m.gate, "slot1/pid"), String(process.pid));
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(m.gate, "slot1"), old, old);
  assert.equal(
    await startsWithin(m.env, join(m.root, "ran"), 1000, { MAX_SLOTS: "1" }),
    false,
  );
  rmSync(m.root, { recursive: true, force: true });
});

test("reclaims the slot of a dead process", async () => {
  const m = machine();
  const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" });
  mkdirSync(join(m.gate, "slot1"), { recursive: true });
  writeFileSync(join(m.gate, "slot1/owner"), owner(dead.stdout.trim()));
  const marker = join(m.root, "ran");
  assert.equal(await startsWithin(m.env, marker, 3000, { MAX_SLOTS: "1" }), true);
  rmSync(m.root, { recursive: true, force: true });
});

test("reclaims a slot whose pid was reused by another process", async () => {
  const m = machine();
  mkdirSync(join(m.gate, "slot1"), { recursive: true });
  writeFileSync(
    join(m.gate, "slot1/owner"),
    owner(process.pid, "Thu Jan 1 00:00:00 1970"),
  );
  const marker = join(m.root, "ran");
  assert.equal(await startsWithin(m.env, marker, 3000, { MAX_SLOTS: "1" }), true);
  rmSync(m.root, { recursive: true, force: true });
});

test("reclaims an owner-less slot only once it is a minute old", async () => {
  const m = machine();
  mkdirSync(join(m.gate, "slot1"), { recursive: true });
  const marker = join(m.root, "ran");
  assert.equal(
    await startsWithin(m.env, marker, 1000, { MAX_SLOTS: "1" }),
    false,
    "a fresh owner-less slot is being taken",
  );
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(m.gate, "slot1"), old, old);
  assert.equal(await startsWithin(m.env, marker, 3000, { MAX_SLOTS: "1" }), true);
  rmSync(m.root, { recursive: true, force: true });
});

test("a live gate under another locale and zone keeps its slot", async () => {
  const m = machine();
  const holding = join(m.root, "holding");
  const first = spawn(
    NODE,
    [GATE, "sh", "-c", `touch ${holding}; sleep 3`],
    {
      env: { ...m.env, LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8", TZ: "Asia/Tokyo" },
      stdio: "ignore",
    },
  );
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(holding))
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(holding), "the first gate never started");
  const started = await startsWithin(m.env, join(m.root, "ran"), 1000, {
    MAX_SLOTS: "1",
    LC_ALL: "C",
    TZ: "UTC",
  });
  first.kill("SIGTERM");
  await exited(first);
  assert.equal(started, false);
  rmSync(m.root, { recursive: true, force: true });
});

test("an owner-less start lock blocks for 5 seconds, then is reclaimed", async () => {
  const m = machine();
  mkdirSync(join(m.gate, "start.lock"), { recursive: true });
  const marker = join(m.root, "ran");
  assert.equal(await startsWithin(m.env, marker, 800), false);
  const old = new Date(Date.now() - 10_000);
  utimesSync(join(m.gate, "start.lock"), old, old);
  assert.equal(await startsWithin(m.env, marker, 3000), true);
  rmSync(m.root, { recursive: true, force: true });
});

test("runs the command when the gate's stdin is closed", () => {
  const m = machine();
  const marker = join(m.root, "ran");
  const r = spawnSync("bash", ["-c", `"${NODE}" ${GATE} touch ${marker} <&-`], {
    env: m.env,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(marker));
  rmSync(m.root, { recursive: true, force: true });
});

test("reclaims a start lock left by a dead process", async () => {
  const m = machine();
  mkdirSync(join(m.gate, "start.lock"), { recursive: true });
  writeFileSync(join(m.gate, "start.lock/owner"), owner(deadPid(), "x"));
  assert.equal(await startsWithin(m.env, join(m.root, "ran"), 3000), true);
  rmSync(m.root, { recursive: true, force: true });
});

test("waits while a live process holds the start lock", async () => {
  const m = machine();
  mkdirSync(join(m.gate, "start.lock"), { recursive: true });
  writeFileSync(join(m.gate, "start.lock/owner"), owner(process.pid));
  assert.equal(await startsWithin(m.env, join(m.root, "ran"), 1000), false);
  rmSync(m.root, { recursive: true, force: true });
});

test("waits for the start gap", async () => {
  const m = machine();
  mkdirSync(m.gate, { recursive: true });
  writeFileSync(
    join(m.gate, "last_start"),
    String(Math.floor(Date.now() / 1000)),
  );
  const marker = join(m.root, "ran");
  assert.equal(
    await startsWithin(m.env, marker, 1000, { START_GAP: "100" }),
    false,
  );
  rmSync(m.root, { recursive: true, force: true });
});

test("two gates started together do not both pass the start gap", async () => {
  const m = machine();
  const env = { ...m.env, START_GAP: "100", MAX_SLOTS: "4" };
  const markers = [0, 1, 2, 3].map((i) => join(m.root, `ran${i}`));
  const children = markers.map((marker) =>
    spawn(NODE, [GATE, "touch", marker], { env, stdio: "ignore" }),
  );
  // A loaded machine can take seconds to start the first gate, so the
  // window for a second one opens only once the first has started.
  const count = () => markers.filter((f) => existsSync(f)).length;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && count() === 0)
    await new Promise((r) => setTimeout(r, 50));
  const first = count() > 0;
  if (first) await new Promise((r) => setTimeout(r, 1000));
  const started = count();
  for (const c of children) c.kill("SIGTERM");
  await Promise.all(children.map(exited));
  assert.ok(first, "no gate started within 20 s");
  assert.equal(
    started,
    1,
    `${started} of 4 gates started; START_GAP 100 should let only one through`,
  );
  rmSync(m.root, { recursive: true, force: true });
});

for (const signal of ["SIGTERM", "SIGHUP"])
test(`${signal} stops the command, the processes it started, and frees its slot`, async () => {
  const m = machine();
  const pidFile = join(m.root, "child.pid");
  const child = spawn(
    NODE,
    [GATE, "sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`],
    { env: m.env, stdio: "ignore" },
  );
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(pidFile))
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(pidFile), "the command never started");
  const started = Date.now();
  child.kill(signal);
  await exited(child);
  assert.ok(Date.now() - started < 5000, "the gate waited for the command");
  const pid = Number(spawnSync("cat", [pidFile], { encoding: "utf8" }).stdout);
  await new Promise((r) => setTimeout(r, 200));
  assert.throws(
    () => process.kill(pid, 0),
    "a process the command started is still running",
  );
  assert.deepEqual(
    readdirSync(m.gate).filter((f) => f.startsWith("slot")),
    [],
  );
  rmSync(m.root, { recursive: true, force: true });
});

/** The first line `--watch` prints. */
async function watchLine(env) {
  const child = spawn(NODE, [GATE, "--watch"], {
    env: { ...env, WATCH_INTERVAL: "0.2" },
  });
  const line = await new Promise((resolve) => {
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
      if (out.includes("\n")) resolve(out.split("\n")[0]);
    });
    child.once("exit", () => resolve(out));
  });
  child.kill("SIGTERM");
  return line;
}

test("--watch reports ok, hold and critical", async () => {
  for (const [reading, state] of [
    [{ mem: "50", disk: "100" }, "ok"],
    [{ mem: "15", disk: "100" }, "hold"],
    [{ mem: "50", disk: "4" }, "hold"],
    [{ mem: "5", disk: "100" }, "critical"],
    [{ mem: "50", disk: "1" }, "critical"],
  ]) {
    const m = machine(reading);
    assert.match(await watchLine(m.env), new RegExp(`^\\[heavy-gate\\] ${state} `));
    rmSync(m.root, { recursive: true, force: true });
  }
});

test("--watch names the volume it reads", async () => {
  const m = machine();
  assert.match(await watchLine(m.env), /^\[heavy-gate\] ok free=80% disk=100G on \/System\/Volumes\/Data$/);
  rmSync(m.root, { recursive: true, force: true });
});

test("--watch names the newest live gated command when critical", async () => {
  const m = machine({ mem: "5" });
  const sleepers = [spawn("sleep", ["30"]), spawn("sleep", ["30"])];
  for (const [slot, pid, cmd, at] of [
    ["slot1", sleepers[0].pid, "cargo build", "100"],
    ["slot2", sleepers[1].pid, "pnpm test", "200"],
    ["slot3", deadPid(), "a dead gate", "300"],
  ]) {
    mkdirSync(join(m.gate, slot), { recursive: true });
    writeFileSync(join(m.gate, slot, "owner"), owner(pid));
    writeFileSync(join(m.gate, slot, "cmd"), cmd);
    writeFileSync(join(m.gate, slot, "started"), at);
  }
  const line = await watchLine(m.env);
  for (const s of sleepers) s.kill();
  assert.match(line, new RegExp(`kill ${sleepers[1].pid} \\(pnpm test\\)`));
  rmSync(m.root, { recursive: true, force: true });
});

test("--watch exits 2 on an empty reading", () => {
  const m = machine({ mem: "" });
  const r = run(m.env, ["--watch"]);
  assert.equal(r.status, 2);
  rmSync(m.root, { recursive: true, force: true });
});

// Settings out of range, and holders checked without ps output.

test("exits 2 on a setting out of range", () => {
  const m = machine();
  for (const [name, value] of [
    ["MAX_SLOTS", "0"],
    ["MAX_SLOTS", "-1"],
    ["MAX_SLOTS", "1.5"],
    ["START_GAP", "x"],
    ["POLL", ""],
    ["MIN_FREE", "-5"],
    ["MIN_FREE", "101"],
    ["CRIT_FREE", "30"],
  ]) {
    const r = run(m.env, ["true"], { [name]: value });
    assert.equal(r.status, 2, `${name}=${value}: ${r.stderr}`);
  }
  rmSync(m.root, { recursive: true, force: true });
});

test("without ps output the gate still frees its own lock", async () => {
  const m = machine();
  writeFileSync(join(m.root, "bin", "ps"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(m.root, "bin", "ps"), 0o755);
  // Refused once (low memory), so the gate takes and frees the start lock.
  assert.equal(
    await startsWithin(m.env, join(m.root, "never"), 800, { MIN_FREE: "100" }),
    false,
  );
  const r = run(m.env, ["true"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(m.gate).filter((f) => f === "start.lock" || f.startsWith("slot")), []);
  rmSync(m.root, { recursive: true, force: true });
});

// A process reparented within a second of starting escapes (see the
// header of heavy-gate.mjs); this one's parent lives for two.
test("TERM also stops a process whose parent already exited", async () => {
  const m = machine();
  const pidFile = join(m.root, "orphan.pid");
  const gate = spawn(
    NODE,
    [GATE, "sh", "-c", `(sleep 47 & echo $! > ${pidFile}; sleep 2); sleep 30`],
    { env: m.env, stdio: "ignore" },
  );
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !existsSync(pidFile))
    await new Promise((r) => setTimeout(r, 50));
  assert.ok(existsSync(pidFile), "the command never started");
  // The subshell exits at 2 s; stop the command after that.
  await new Promise((r) => setTimeout(r, 3000));
  gate.kill("SIGTERM");
  await exited(gate);
  await new Promise((r) => setTimeout(r, 300));
  const pid = Number(readFileSync(pidFile, "utf8"));
  let running = true;
  try {
    process.kill(pid, 0);
  } catch {
    running = false;
  }
  if (running) process.kill(pid, "SIGKILL");
  assert.equal(running, false, "the reparented process is still running");
  rmSync(m.root, { recursive: true, force: true });
});

test("a live holder is kept when ps prints nothing at check time", async () => {
  const m = machine();
  const holder = spawn("sleep", ["30"]);
  mkdirSync(join(m.gate, "slot1"), { recursive: true });
  writeFileSync(join(m.gate, "slot1/owner"), owner(holder.pid));
  writeFileSync(join(m.root, "bin", "ps"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(m.root, "bin", "ps"), 0o755);
  const started = await startsWithin(m.env, join(m.root, "ran"), 1000, { MAX_SLOTS: "1" });
  holder.kill();
  assert.equal(started, false);
  rmSync(m.root, { recursive: true, force: true });
});

test("a gate that cannot write its state exits 2 without running the command", () => {
  const m = machine();
  mkdirSync(m.gate, { recursive: true });
  chmodSync(m.gate, 0o500);
  const marker = join(m.root, "ran");
  const r = run(m.env, ["touch", marker]);
  chmodSync(m.gate, 0o700);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(existsSync(marker), false);
  rmSync(m.root, { recursive: true, force: true });
});

test("--watch names the next live command when the newest slot is gone", async () => {
  const m = machine({ mem: "5" });
  const sleeper = spawn("sleep", ["30"]);
  mkdirSync(join(m.gate, "slot1"), { recursive: true });
  writeFileSync(join(m.gate, "slot1/owner"), owner(sleeper.pid));
  writeFileSync(join(m.gate, "slot1/cmd"), "cargo build");
  writeFileSync(join(m.gate, "slot1/started"), "100");
  // The newest slot lost its files mid-read: only `started` is left.
  mkdirSync(join(m.gate, "slot2"), { recursive: true });
  writeFileSync(join(m.gate, "slot2/started"), "200");
  const line = await watchLine(m.env);
  sleeper.kill();
  assert.match(line, new RegExp(`kill ${sleeper.pid} \\(cargo build\\)`));
  rmSync(m.root, { recursive: true, force: true });
});

test("a state dir that cannot be created exits 2", () => {
  const m = machine();
  const ro = join(m.root, "ro");
  mkdirSync(ro);
  chmodSync(ro, 0o500);
  const r = run(m.env, ["true"], { HEAVY_GATE_DIR: join(ro, "gate") });
  chmodSync(ro, 0o700);
  assert.equal(r.status, 2, r.stderr);
  rmSync(m.root, { recursive: true, force: true });
});
