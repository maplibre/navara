#!/usr/bin/env node
import { main } from "./cli";

// Exit at once: a failed conversion may leave fetches or timers pending.
process.exit(await main(process.argv.slice(2)));
