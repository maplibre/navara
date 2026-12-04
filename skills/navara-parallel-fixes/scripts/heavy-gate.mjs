#!/usr/bin/env node
// Usage: heavy-gate.mjs <command...>
//        heavy-gate.mjs --watch
//
// Runs <command> once free memory is at least MIN_FREE percent and the disk
// volume it reads has at least MIN_DISK_GB free, with at most MAX_SLOTS gated
// commands at once across every worktree and START_GAP seconds between
// starts. The exit status of <command> passes through (128 + n when a signal
// ended it); a TERM, INT or HUP sent to the gate stops the command with every
// process it started, and frees its slot. Exit 2 on a usage error (an
// option other than --watch, or anything after it; nothing is taken or
// written then) or when memory or disk cannot be read.
//
// --watch prints one line each time the machine changes state: "ok", "hold"
// (below HOLD_FREE percent or HOLD_DISK_GB: launch no new agent or reviewer)
// or "critical" (below CRIT_FREE or CRIT_DISK_GB), the last with the newest
// gated command and the `kill` that stops it; each line names the volume
// read. Run it in a Monitor.
//
// Settings, from the environment, with their defaults:
//   MIN_FREE       30  percent of memory free for a command to start
//   MIN_DISK_GB     5  GB free on the volume read for a command to start
//   MAX_SLOTS       2  gated commands at once, across every worktree
//   START_GAP      40  seconds between two starts
//   POLL            5  seconds between two checks while waiting
//   HOLD_FREE      20  --watch: "hold" below this percent of free memory
//   HOLD_DISK_GB    5  --watch: "hold" below this many GB of free disk
//   CRIT_FREE      10  --watch: "critical" below this percent
//   CRIT_DISK_GB    2  --watch: "critical" below this many GB
//   WATCH_INTERVAL 10  --watch: seconds between two readings
//   HEAVY_GATE_DIR <git common dir>/heavy-gate  the state directory
//
// Free memory is kern.memorystatus_level on macOS (the "Pages free" count that
// niceload reads stays near 200 MB on macOS even with half the RAM available)
// and MemAvailable/MemTotal on Linux. Free disk matters as much: macOS grows
// swap with files on the data volume, so a full disk turns memory pressure
// into a crash while memorystatus_level looks healthy. The volume read is
// /System/Volumes/Data on macOS (where its swap files grow) and / on Linux,
// which holds the build outputs; a Linux swap partition or file elsewhere
// is not read.
//
// State lives in the git common dir, so every worktree shares it. A slot or
// the start lock is a directory holding `owner` (pid and start time), put in
// place by one rename, so it never exists without its owner. One whose owner
// is dead, or whose pid now belongs to another process, is reclaimed. A
// signal handler runs only between event-loop turns, so it never interrupts
// taking or releasing a slot.
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { constants } from "node:os";
import { join } from "node:path";

const env = process.env;
/** A numeric setting from the environment; out of range exits 2. */
const setting = (name, fallback, { min = 0, integer = true } = {}) => {
  const raw = env[name] ?? String(fallback);
  const value = Number(raw);
  if (
    raw.trim() === "" ||
    !Number.isFinite(value) ||
    value < min ||
    (integer && !Number.isInteger(value))
  )
    usage(`${name} must be ${integer ? "an integer" : "a number"} of at least ${min}: '${raw}'`);
  return value;
};

function usage(why) {
  if (why) console.error(`heavy-gate: ${why}`);
  console.error("usage: heavy-gate.mjs <command...> | --watch");
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.length === 0) usage();
// An option the gate does not know would otherwise run as a command and
// take a slot.
if (args[0] === "--watch" ? args.length > 1 : args[0].startsWith("-"))
  usage(`unknown option or argument: ${args.join(" ")}`);

const MIN_FREE = setting("MIN_FREE", 30);
const percent = (name, value) => {
  if (value > 100) usage(`${name} is a percentage: ${value}`);
  return value;
};
const MIN_DISK_GB = setting("MIN_DISK_GB", 5);
const MAX_SLOTS = setting("MAX_SLOTS", 2, { min: 1 });
const START_GAP = setting("START_GAP", 40);
const POLL = setting("POLL", 5, { min: 0, integer: false });
const HOLD_FREE = percent("HOLD_FREE", setting("HOLD_FREE", 20));
const HOLD_DISK_GB = setting("HOLD_DISK_GB", 5);
const CRIT_FREE = percent("CRIT_FREE", setting("CRIT_FREE", 10));
const CRIT_DISK_GB = setting("CRIT_DISK_GB", 2);
const WATCH_INTERVAL = setting("WATCH_INTERVAL", 10, { min: 0.05, integer: false });
percent("MIN_FREE", MIN_FREE);
if (CRIT_FREE > HOLD_FREE || CRIT_DISK_GB > HOLD_DISK_GB)
  usage("CRIT_FREE and CRIT_DISK_GB must not exceed HOLD_FREE and HOLD_DISK_GB");

/** Output of a command, or "" when it fails. */
function output(cmd, cmdArgs, extraEnv) {
  try {
    return execFileSync(cmd, cmdArgs, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: extraEnv ? { ...env, ...extraEnv } : env,
    });
  } catch {
    return "";
  }
}

// A file the gate cannot write (a read-only or full disk) is a gate error,
// exit 2, never confused with the command's own exit status.
process.on("uncaughtException", (e) => {
  console.error(`heavy-gate: ${e.message}`);
  try {
    if (child) stopTree();
    release();
  } catch {}
  process.exit(2);
});

let DIR = env.HEAVY_GATE_DIR;
if (!DIR) {
  const common = output("git", [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]).trim();
  if (!common) {
    console.error("heavy-gate: not inside a git repository");
    process.exit(2);
  }
  DIR = join(common, "heavy-gate");
}
mkdirSync(DIR, { recursive: true });
const LOCK = join(DIR, "start.lock");

const darwin = () => output("uname", []).trim() === "Darwin";

function freePercent() {
  if (darwin()) return output("sysctl", ["-n", "kern.memorystatus_level"]).trim();
  try {
    const info = readFileSync("/proc/meminfo", "utf8");
    const total = Number(/^MemTotal:\s+(\d+)/m.exec(info)?.[1]);
    const avail = Number(/^MemAvailable:\s+(\d+)/m.exec(info)?.[1]);
    return total ? String(Math.floor((avail * 100) / total)) : "";
  } catch {
    return "";
  }
}

const volume = () => (darwin() ? "/System/Volumes/Data" : "/");

function freeDiskGb() {
  const out = darwin()
    ? output("df", ["-g", volume()])
    : output("df", ["-BG", "--output=avail", volume()]);
  const line = out.split("\n")[1] ?? "";
  const field = darwin() ? line.trim().split(/\s+/)[3] : line.trim();
  return (field ?? "").replace(/G$/, "");
}

/** Free memory and disk; exits 2 when either cannot be read. */
function readMachine() {
  const free = freePercent();
  const disk = freeDiskGb();
  if (!/^\d+$/.test(free) || !/^\d+$/.test(disk)) {
    console.error(
      `heavy-gate: cannot read free memory ('${free}') or disk ('${disk}')`,
    );
    release();
    process.exit(2);
  }
  return { free: Number(free), disk: Number(disk) };
}

/** Start time of a process, the same whatever the caller's locale and zone. */
const startedAt = (pid) =>
  output("ps", ["-o", "lstart=", "-p", String(pid)], { LC_ALL: "C", TZ: "UTC" })
    .replace(/\s+/g, " ")
    .trim();

// Without `ps` output the owner is the pid alone, checked by kill -0.
const ME = [process.pid, startedAt(process.pid)].filter(Boolean).join(" ");

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

const ageSeconds = (path) => (Date.now() - statSync(path).mtimeMs) / 1000;

/**
 * True while the process that owns <dir> runs. A dir without `owner` comes
 * from an earlier version of the gate: a `pid` file is checked by pid alone,
 * an empty dir counts as owned for `grace` seconds.
 */
function owned(dir, grace = 60) {
  try {
    const owner = readFileSync(join(dir, "owner"), "utf8").trim();
    const [pid, ...start] = owner.split(" ");
    if (!/^\d+$/.test(pid) || !alive(Number(pid))) return false;
    if (start.length === 0) return true;
    // When `ps` prints nothing now (a failed fork under memory pressure),
    // the live pid counts: never reclaim on a missing reading.
    const now = startedAt(pid);
    return now === "" || now === start.join(" ");
  } catch {
    try {
      const pid = readFileSync(join(dir, "pid"), "utf8").trim();
      return /^\d+$/.test(pid) && alive(Number(pid));
    } catch {
      try {
        return ageSeconds(dir) <= grace;
      } catch {
        return true;
      }
    }
  }
}

const ownedByMe = (dir) => {
  try {
    return readFileSync(join(dir, "owner"), "utf8").trim() === ME;
  } catch {
    return false;
  }
};

const unique = () => `${process.pid}-${Math.random().toString(36).slice(2)}`;

/** Creates <path> with this process as its owner, in one rename. */
function createOwned(path) {
  if (existsSync(path)) return false;
  const tmp = `${path}.tmp-${unique()}`;
  mkdirSync(tmp);
  writeFileSync(join(tmp, "owner"), `${ME}\n`);
  try {
    renameSync(tmp, path);
    return true;
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    return false;
  }
}

/** What identifies the holder of <dir>: its owner line, or for an earlier
 * gate version its pid file or the dir's mtime. */
function identity(dir) {
  for (const file of ["owner", "pid"]) {
    try {
      return `${file}:${readFileSync(join(dir, file), "utf8").trim()}`;
    } catch {}
  }
  try {
    return `mtime:${statSync(dir).mtimeMs}`;
  } catch {
    return null;
  }
}

/**
 * Removes <path> when its holder is gone, by renaming it to a name derived
 * from that holder. Of two waiters that judged the same dead holder, the
 * second rename fails because the first one's dir is already at that name;
 * a live lock taken meanwhile therefore cannot be moved by a stale judgment.
 * The renamed dir stays an hour (removeLeftovers) so the name stays taken.
 */
function reclaim(path, grace) {
  const id = identity(path);
  if (id === null || owned(path, grace) || identity(path) !== id) return;
  const stale = `${path}.stale-${createHash("sha1").update(id).digest("hex")}`;
  // Creating the stale name is the arbitration: only one reclaimer of this
  // holder gets it, and the dir it creates is never empty.
  try {
    mkdirSync(stale);
    writeFileSync(join(stale, "reclaimed"), `${ME}\n`);
  } catch {
    return;
  }
  try {
    renameSync(path, join(stale, "held"));
  } catch {
    // Gone already.
  }
}

/** Temporary dirs left by a killed gate, and reclaimed dirs, once old. */
function removeLeftovers() {
  for (const entry of readdirSync(DIR)) {
    const path = join(DIR, entry);
    try {
      if (
        (/\.tmp-/.test(entry) && ageSeconds(path) > 60 && !owned(path, 60)) ||
        (/\.stale-/.test(entry) && ageSeconds(path) > 3600)
      )
        rmSync(path, { recursive: true, force: true });
    } catch {
      // Removed by another gate.
    }
  }
}

const sleep = (seconds) =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000));

let slot = null;
let child = null;

function release() {
  if (slot && ownedByMe(slot)) rmSync(slot, { recursive: true, force: true });
  slot = null;
  if (ownedByMe(LOCK)) rmSync(LOCK, { recursive: true, force: true });
}
process.on("exit", release);

/** Takes a slot when memory, disk and the start gap allow. Under the lock. */
function tryStart() {
  for (let i = 1; i <= MAX_SLOTS; i++) {
    const d = join(DIR, `slot${i}`);
    if (createOwned(d)) {
      slot = d;
      break;
    }
    if (existsSync(d) && !owned(d)) reclaim(d, 60);
  }
  if (!slot) return null;
  const machine = readMachine();
  let last = 0;
  try {
    last = Number(readFileSync(join(DIR, "last_start"), "utf8")) || 0;
  } catch {}
  const now = Math.floor(Date.now() / 1000);
  if (
    machine.free < MIN_FREE ||
    machine.disk < MIN_DISK_GB ||
    now - last < START_GAP
  ) {
    rmSync(slot, { recursive: true, force: true });
    slot = null;
    return null;
  }
  writeFileSync(join(DIR, "last_start"), `${now}\n`);
  return machine;
}

/** Runs tryStart holding the start lock, held for milliseconds. */
async function startWhenAllowed() {
  for (;;) {
    if (createOwned(LOCK)) {
      try {
        const machine = tryStart();
        if (machine) return machine;
      } finally {
        if (ownedByMe(LOCK)) rmSync(LOCK, { recursive: true, force: true });
      }
      removeLeftovers();
      await sleep(POLL);
      continue;
    }
    // A lock without an owner only comes from an earlier gate version, and
    // is stale after 5 seconds.
    if (!owned(LOCK, 5)) reclaim(LOCK, 5);
    await sleep(0.1);
  }
}

/** A process and its descendants now, deepest first, with start times. */
function tree(pid, out = new Map()) {
  for (const c of output("pgrep", ["-P", String(pid)]).split(/\s+/))
    if (c) tree(Number(c), out);
  out.set(pid, startedAt(pid));
  return out;
}

// Descendants seen while the command runs: one whose parent exits is
// reparented and no longer under the command, but still stopped. One that
// starts and is reparented between two snapshots (a second apart) escapes.
const seen = new Map();
function remember() {
  if (!child) return;
  for (const [pid, start] of tree(child.pid)) if (start) seen.set(pid, start);
}

/** TERM to the command and every process it started that still runs. */
function stopTree() {
  remember();
  // The command itself is ours whatever `ps` says; any other pid is stopped
  // only while it still has the start time it was seen with.
  try {
    process.kill(child.pid, "SIGTERM");
  } catch {}
  for (const [pid, start] of seen) {
    if (pid === child.pid || startedAt(pid) !== start) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    if (child) {
      stopTree();
      return;
    }
    release();
    process.exit(128 + constants.signals[signal]);
  });

async function watch() {
  let state = "";
  for (;;) {
    const { free, disk } = readMachine();
    const now =
      free < CRIT_FREE || disk < CRIT_DISK_GB
        ? "critical"
        : free < HOLD_FREE || disk < HOLD_DISK_GB
          ? "hold"
          : "ok";
    if (now !== state) {
      let line = `[heavy-gate] ${now} free=${free}% disk=${disk}G on ${volume()}`;
      if (now === "critical") {
        // Newest first; a slot freed while it is read is skipped, and the
        // next live one is named.
        const slots = [];
        for (const entry of readdirSync(DIR)) {
          if (!/^slot\d+$/.test(entry)) continue;
          const d = join(DIR, entry);
          try {
            slots.push({ d, at: Number(readFileSync(join(d, "started"), "utf8")) });
          } catch {}
        }
        slots.sort((a, b) => b.at - a.at);
        let named = false;
        for (const { d } of slots) {
          try {
            if (!existsSync(d) || !owned(d)) continue;
            const cmd = readFileSync(join(d, "cmd"), "utf8").trim();
            const pid = (identity(d) ?? "").replace(/^(owner|pid):/, "").split(" ")[0];
            if (!pid) continue;
            line += `; stop the newest: kill ${pid} (${cmd})`;
            named = true;
            break;
          } catch {}
        }
        if (!named) {
          line += "; no gated command is running";
        }
      }
      console.log(line);
      state = now;
    }
    await sleep(WATCH_INTERVAL);
  }
}

if (args[0] === "--watch") {
  await watch();
} else {
  const { free, disk } = await startWhenAllowed();
  writeFileSync(join(slot, "cmd"), `${args.join(" ")}\n`);
  writeFileSync(join(slot, "started"), `${Math.floor(Date.now() / 1000)}\n`);
  console.error(`[heavy-gate] start (free=${free}%, disk=${disk}G): ${args.join(" ")}`);
  child = spawn(args[0], args.slice(1), { stdio: "inherit" });
  setInterval(remember, 1000).unref();
  child.on("error", (e) => {
    console.error(`heavy-gate: cannot run ${args[0]}: ${e.message}`);
    release();
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    release();
    process.exit(code ?? 128 + (constants.signals[signal] ?? 0));
  });
}
