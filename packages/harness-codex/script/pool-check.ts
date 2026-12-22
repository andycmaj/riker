// One general task's turn on Codex through Riker's own agent pool, on a
// scratch RIKER_HOME: the task set to codex, the owner's line asking it to
// look itself up and retitle itself with riker-tools, an engine draining the
// moves meanwhile. Says what the turn did and who the move was asked by (an
// agent's move must come in as the agent's, never the owner's). Costs one
// real Codex turn.
//
//   bun packages/harness-codex/script/pool-check.ts [--codex-home DIR]

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Effect } from "effect";

const { values } = parseArgs({
  options: { "codex-home": { type: "string" } },
});
process.env.RIKER_HOME = mkdtempSync(join(tmpdir(), "riker-codex-pool-"));

const { BrainExited, routeRuntimes } = await import("@riker/core/brain");
const { DEFAULT_CONFIG, fixedConfig } = await import("@riker/core/config");
const { openDb } = await import("@riker/core/db");
const { Engine } = await import("@riker/core/engine");
const { liveSeams } = await import("@riker/core/seams");
const { setToolsCliPath } = await import("@riker/core/self");
const { makeStore, taskRef } = await import("@riker/core/store");
const { Kind, TurnRole } = await import("@riker/core/types");
const { FakeMux } = await import("@riker/core/test/support/fake-mux");
const { codexRuntimes } = await import("@riker/harness-codex");

setToolsCliPath(join(import.meta.dir, "../../cli/src/riker-tools.ts"));
const store = makeStore(openDb());
const config = fixedConfig({
  ...DEFAULT_CONFIG,
  runtime: { general: "codex", models: {} },
});
const brain = routeRuntimes(
  // Only Codex thinks here; a stray claude call fails rather than spend.
  () =>
    Promise.reject(
      new BrainExited({ code: null, stderr: "no claude in this check" }),
    ),
  codexRuntimes({ codexHome: values["codex-home"] }),
);
const engine = new Engine({
  store,
  seams: liveSeams({ mux: new FakeMux(), brain }),
  config,
});

const task = store.createTask({
  title: "Count the seats",
  kind: Kind.general,
  channel: "manual",
});
const ref = taskRef(task.id);
store.addTurn({
  taskId: task.id,
  role: TurnRole.you,
  author: "you",
  body: [
    `Look this task up with \`riker-tools task ${ref}\` and tell me its title.`,
    `Then retitle it: \`riker-tools move retitle ${ref} --title "Seats counted"\`.`,
  ].join(" "),
});

let draining = true;
const drain = (async () => {
  while (draining) {
    await engine.drainMoves();
    await Bun.sleep(200);
  }
})();
await Effect.runPromise(
  engine.pool.request(task.id, "the owner typed in the chat", "owner"),
);
draining = false;
await drain;

const turn = store.turnsForTask(task.id).at(-1)!;
const session = store.latestSession(task.id)!;
const moves = store.db.query("SELECT verb, asked_by, result FROM moves").all();
console.log(
  JSON.stringify(
    {
      turn: {
        status: turn.status,
        did: turn.did,
        body: turn.body,
        steps: JSON.parse(turn.steps ?? "[]"),
      },
      session: {
        runtime: session.runtime,
        runtime_id: session.runtime_id,
        hash: session.instructions_hash,
      },
      title: store.getTask(task.id)!.title,
      moves,
    },
    null,
    2,
  ),
);
process.exit(0);
