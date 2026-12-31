// One general task's turn on Codex through Riker's own agent pool, on a
// scratch RIKER_HOME: the task set to codex, the owner's line asking it to
// look itself up and retitle itself, then a second turn on the resumed
// thread that leaves another task a note. Says what each turn did and who
// each move was asked by, and exits 1 unless both moves were made as the
// agent's, never the owner's. Costs two real Codex turns.
//
//   bun packages/harness-codex/script/pool-check.ts [--codex-home DIR]
//     [--model M]

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import * as Effect from "effect/Effect";

const { values } = parseArgs({
  options: { "codex-home": { type: "string" }, model: { type: "string" } },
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
  runtime: {
    general: "codex",
    models: values.model ? { codex: values.model } : {},
  },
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

const newTask = (title: string) =>
  store.createTask({ title, kind: Kind.general, channel: "manual" });
const task = newTask("Count the seats");
const other = newTask("Order chairs");
const ref = taskRef(task.id);

async function turn(body: string) {
  store.addTurn({ taskId: task.id, role: TurnRole.you, author: "you", body });
  await Effect.runPromise(
    engine.pool.request(task.id, "the owner typed in the chat", "owner"),
  );
  const last = store.turnsForTask(task.id).at(-1)!;
  const session = store.latestSession(task.id)!;
  return {
    status: last.status,
    did: last.did,
    body: last.body,
    steps: JSON.parse(last.steps ?? "[]"),
    thread: session.runtime_id,
    runtime: session.runtime,
  };
}

const first = await turn(
  `Look this task (${ref}) up in Riker and tell me its title. Then retitle it to "Seats counted".`,
);
const second = await turn(
  `Leave a note on ${taskRef(other.id)} for its agent: "42 seats".`,
);

const moves = store.db
  .query("SELECT verb, asked_by, status, result FROM moves ORDER BY id")
  .all() as { verb: string; asked_by: string; status: string }[];
const title = store.getTask(task.id)!.title;
const made = (verb: string) =>
  moves.some(
    (m) =>
      m.verb === verb && m.status === "done" && m.asked_by === `agent ${ref}`,
  );
const ok =
  title === "Seats counted" &&
  made("retitle") &&
  made("note") &&
  moves.every((m) => m.asked_by === `agent ${ref}`) &&
  first.steps.some((s: string) => s.startsWith("riker_lookup")) &&
  first.thread === second.thread;
console.log(JSON.stringify({ ok, first, second, title, moves }, null, 2));
process.exit(ok ? 0 : 1);
