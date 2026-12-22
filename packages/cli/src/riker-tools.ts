#!/usr/bin/env bun
// What a coding agent (and the Claude Code hooks it fires) calls back into Riker
// with. Plain TypeScript: runs under bare `bun`, no Solid preload, so a hook
// costs a process start and one SQLite write. The commands are tools.ts; this
// file sets up the process and runs them.

import { fileURLToPath } from "node:url";
import { runMain } from "citty";
import { loadConfig } from "@riker/core/config";
import { openDb } from "@riker/core/db";
import { makeStore } from "@riker/core/store";
import { configureLog } from "@riker/core/log";
import { defaultHome, homeUnmoved, legacyHome } from "@riker/core/paths";
import { flushPerf, startPerf, timing } from "@riker/core/perf";
import { lastingEntry, setToolsCliPath } from "@riker/core/self";
import { renderHelp } from "./help";
import { main, pageOf, pathOf, resolveArgv, useStore } from "./tools";

// Run on its own (hooks, agents), riker-tools is its own entry.
setToolsCliPath(lastingEntry(fileURLToPath(import.meta.url)));

// Help reads nothing from the home, so it answers before the checks below.
const asked = resolveArgv(process.argv.slice(2));
if (asked.help || asked.bare) {
  console.log(renderHelp(pageOf(asked.path, asked.cmd)));
  process.exit(0);
}

// Before riker first starts after the rename, ~/.aug is still aug's: writing
// would make an empty ~/.riker that the move then refuses to overwrite.
if (homeUnmoved()) {
  console.error(
    `riker-tools: ${legacyHome()} has not moved to ${defaultHome()} yet; start riker once to move it`,
  );
  process.exit(1);
}

// One store for the process, over riker.db under the home checked above.
useStore(makeStore(openDb()));

// A hook is one short process: config.json is read when a line is logged,
// not on every start.
configureLog(() => loadConfig().log);

// A hook's whole life, process start included, is what it costs the agent
// that waits on it: riker-tools.<command> (and the verb, for a move).
startPerf({ proc: "riker-tools" });
process.on("exit", () => {
  const [cmd, sub] = process.argv.slice(2);
  if (!cmd || cmd.startsWith("-")) {
    return;
  }
  const op =
    cmd === "move" && sub && !sub.startsWith("-") ? `${cmd}.${sub}` : cmd;
  timing(`riker-tools.${op}`, performance.now());
  flushPerf();
});

// citty shows usage itself on a bad call (a missing arg, an unknown command):
// the same page --help prints, then its error.
await runMain(main, {
  showUsage: async (cmd) => {
    console.log(renderHelp(pageOf(pathOf(cmd), cmd)));
  },
});
