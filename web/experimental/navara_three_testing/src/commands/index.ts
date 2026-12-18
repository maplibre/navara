import * as abVisual from "./abVisual.js";
import * as bench from "./bench.js";
import * as gpuTime from "./gpuTime.js";
import * as leak from "./leak.js";
import * as pickAccuracy from "./pickAccuracy.js";
import * as pickOracle from "./pickOracle.js";
import * as shaderSweep from "./shaderSweep.js";
import * as sweep from "./sweep.js";

export type Command = {
  usage: string;
  help: string;
  /** Runs the command and returns its exit code. */
  run(argv: string[]): Promise<number>;
};

export const COMMANDS: Record<string, Command> = {
  "ab-visual": abVisual,
  "gpu-time": gpuTime,
  "pick-accuracy": pickAccuracy,
  "shader-sweep": shaderSweep,
  sweep,
  "pick-oracle": pickOracle,
  leak,
  bench,
};

const BROWSER_HELP = `Browser options (every command):
  --channel chrome          the system Google Chrome
  --executable-path <path>  a Chromium binary
  --headed                  show the window
Without either, Playwright's Chromium, falling back to the system Chrome.`;

const EXIT_HELP = `Exit codes: 0 pass; 1 findings (sweep, pick-oracle, leak); 2 a usage or
tool error, or nothing that could be judged (no case or dataset, a page that
never went idle, no pick). ab-visual, gpu-time, pick-accuracy and bench
measure: they mark a run whose page never went idle or logged errors or
failed requests "not run" and exit 0 when any run counted. shader-sweep
exits 2 when any of its page loads did not count.

Failed requests leave out those the page aborted itself and 404s of tile
URLs (a path ending in {z}/{x}/{y}, but not with the extension of 3D
Tiles content or a subtree, .b3dm .i3dm .pnts .cmpt .glb .gltf .subtree,
which a tileset requests only where it exists), where the source has no
data; under --offline a request the cache does not hold is one whatever
its URL. Errors leave out the console line Chrome logs for a 404 of a tile
URL, the cache's 404 under --offline included. Each page prints its tile
404s on stderr, one line per URL template:
"tile-404 <template> <n> of <m> requests", after "check with the user:"
when every request to the template 404'd (a wrong URL looks like that).`;

/** The full help of one command, or the command list without one. */
export function formatHelp(name?: string): string {
  const command = name ? COMMANDS[name] : undefined;
  if (!command) {
    return [
      "usage: navara-testing <command> [options]",
      "",
      ...Object.values(COMMANDS).map((c) => `  navara-testing ${c.usage}`),
      "",
      "navara-testing <command> --help describes a command's options, input files and output.",
      "",
      BROWSER_HELP,
      "",
      EXIT_HELP,
    ].join("\n");
  }
  return [
    `usage: navara-testing ${command.usage}`,
    "",
    command.help,
    "",
    BROWSER_HELP,
    "",
    EXIT_HELP,
  ].join("\n");
}

/**
 * Runs `navara-testing <args>` and returns the exit code: the command's, 2
 * for an unknown command or option and for an exception, 0 for help.
 */
export async function runCommand(args: readonly string[]): Promise<number> {
  const [name, ...argv] = args;
  const command = name ? COMMANDS[name] : undefined;
  const asksHelp = name === undefined || name === "--help" || name === "-h";
  if (!command && !asksHelp) {
    console.error(`unknown command "${name}"\n\n${formatHelp()}`);
    return 2;
  }
  if (!command || argv.includes("--help") || argv.includes("-h")) {
    console.log(formatHelp(command ? name : undefined));
    return 0;
  }
  try {
    return await command.run(argv);
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    return 2;
  }
}
