// Riker's fixture day (`bun run demo`) in a real terminal, for the e2e tests.
//
// tui-test gives each test its own tmux server and a private TMUX_TMPDIR,
// removed with the test. The demo's own tmux server (`-L riker-demo`) lands
// there too, and so do the test's homes.

import { join } from "node:path";
import {
  commandApp,
  type DefineTuiOptions,
  opentuiApp,
} from "@andycmaj/tui-test";
import {
  ENV_FLAG,
  ENV_PREFIX,
  envName,
  envVar,
  LEGACY,
} from "@riker/core/brand";

const ROOT = join(import.meta.dir, "../../../..");

// Run from an agent's window, the app would inherit that task's variables.
const agentEnv = Object.keys(process.env).filter(
  (name) =>
    [ENV_FLAG, LEGACY.envFlag].includes(name) ||
    [ENV_PREFIX, LEGACY.envPrefix].some((prefix) => name.startsWith(prefix)),
);

const quote = (arg: string) => `'${arg.replaceAll("'", `'\\''`)}'`;

function demoApp() {
  const { command } = opentuiApp({
    cwd: ROOT,
    entry: "./packages/cli/src/riker.ts",
  });
  const run = [command].flat().map(quote).join(" ");
  // The shell fills in the homes, because only it knows this test's
  // TMUX_TMPDIR. HOME moves too, so ~/.riker is out of reach even for code
  // that ignores RIKER_HOME.
  const homes = `HOME="$TMUX_TMPDIR/user" ${envName("HOME")}="$TMUX_TMPDIR/home"`;
  return commandApp(`mkdir "$TMUX_TMPDIR/user"; ${homes} exec ${run}`, {
    cwd: ROOT,
    env: { [envName("FIXTURE")]: "demo", [envName("MOTION")]: "0" },
    unsetEnv: agentEnv,
  });
}

// Set by `bun run test:e2e`. A plain `bun test` finds these files too and
// skips their tests; bunfig's pathIgnorePatterns does nothing before bun 1.4.
export const E2E = envVar("E2E") !== undefined;

export const DEMO: DefineTuiOptions = {
  app: demoApp(),
  size: { cols: 140, rows: 40 },
  // Starting takes about 2s, more on a loaded machine.
  within: 10_000,
};
