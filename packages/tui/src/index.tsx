// Entry point for Riker.

import { runApp } from "@andycmaj/opentui-app";
import * as Effect from "effect/Effect";
import { envVar } from "@riker/core/brand";
import { App } from "./app";
import { CrashGuard } from "./components/crash-guard";
import { parseCLI } from "./cli";
import { rikerBrain, rikerPlugins } from "./plugins";
import { fileConfig } from "@riker/core/config";
import {
  Engine as EngineService,
  engineRuntime,
  type EngineSetup,
} from "@riker/core/engine-layer";
import type { Engine } from "@riker/core/engine";
import { claimHome, releaseHome } from "@riker/core/home-lock";
import { configureLog, logCrashes, logger } from "@riker/core/log";
import { timedMux, TmuxMux } from "@riker/core/mux";
import { liveSeams } from "@riker/core/seams";
import { startPerf, timing } from "@riker/core/perf";
import { paths } from "@riker/core/paths";
import { exitCode } from "@riker/core/restart";
import { CMD } from "@riker/core/brand";
import { migrateHome } from "@riker/core/migrate-home";
import { openDb } from "@riker/core/db";
import { makeStore } from "@riker/core/store";

let migrated: string[] | null = null;

const cli = await parseCLI();
// aug's home moves to Riker's before anything opens it (core/migrate-home.ts).
// A fixture or the sim runs on a scratch home of its own.
if (!cli.fixture && !cli.sim) {
  const moved = migrateHome();
  if (moved.refuse) {
    console.error(`${CMD}: cannot move aug's home: ${moved.refuse}`);
    process.exit(1);
  }
  if (!moved.skip) {
    console.error(moved.steps.join("\n"));
  }
  migrated = moved.skip ? null : moved.steps;
}
// config.json, read again whenever it changes. Everything below is handed
// this source; nothing else reads the file.
const config = fileConfig();
configureLog(() => config.get().log);
logCrashes();
if (migrated) {
  logger(CMD).info("moved aug's home", { steps: migrated.join("; ") });
}
startPerf({ proc: "riker", sampleProcess: true });
logger("riker").info("start", {
  fixture: cli.fixture ?? (cli.sim ? "sim" : null),
  home: envVar("HOME") ?? null,
});

let setup: EngineSetup;
let started: (engine: Engine) => void = () => {};
if (cli.sim) {
  const { simSetup } = await import("@riker/fixtures/sim/index");
  ({ setup, started } = simSetup(cli.sim));
} else if (cli.fixture) {
  const { fixtureSetup } = await import("@riker/fixtures/demo");
  setup = fixtureSetup(cli.fixture);
} else {
  const tmux = timedMux(new TmuxMux(config.get().tmuxSocket));
  // riker.db under the home migrateHome settled; a fixture or the sim opens
  // a scratch one of its own.
  setup = {
    config,
    seams: liveSeams({ mux: tmux, brain: rikerBrain() }),
    store: makeStore(openDb()),
    plugins: rikerPlugins(),
  };
}

// Before the TUI takes the terminal, so the refusal is readable.
const claim = claimHome();
if (!claim.ok) {
  logger("riker").warn("home taken", { pid: claim.pid });
  console.error(
    `riker: already running on ${paths.home()} (pid ${claim.pid}).\n` +
      "Quit that one first, or run this one with RIKER_HOME set to another folder.",
  );
  process.exit(1);
}
process.on("exit", () => releaseHome());
// The one runtime: building it starts the engine, and disposing it closes
// the engine's scope, which stops its loops and interrupts its work.
const runtime = engineRuntime(setup);
const { engine } = await runtime.runPromise(EngineService.use(Effect.succeed));
started(engine);
// From process start; startup.first_frame is the screen itself.
timing("startup.engine", performance.now());

// opentui answers SIGHUP/SIGTERM by tearing the renderer down and nothing
// more, so the engine's fibers would keep a closed window's Riker running
// headless. The terminal is restored by the time this runs. A restart asked
// for (CrashGuard) exits with the code the dev launcher restarts on.
const exit = () => {
  engine.store.db.close();
  process.exit(exitCode());
};
await runApp(
  () => (
    <CrashGuard>
      <App
        engine={engine}
        runtime={runtime}
        theme={engine.desk.config().theme}
      />
    </CrashGuard>
  ),
  {
    exitOnDestroy: false,
    onDestroy: () => {
      runtime.dispose().then(exit, exit);
    },
  },
);
