// One real general-task turn on Codex, through think(): Riker's TURN_SCHEMA,
// its general allow rules, a command it allows and one it refuses, and the
// spend row it leaves. Costs a few thousand tokens on the signed-in account.
//
//   bun packages/harness-codex/script/smoke.ts [--codex-home DIR] [--model M]
//
// Runs on a scratch RIKER_HOME; without --codex-home it uses Riker's own
// Codex home there, which then needs a sign-in (riker configure codex).

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "codex-home": { type: "string" },
    model: { type: "string" },
    "no-schema": { type: "boolean" },
    effort: { type: "string" },
  },
});
process.env.RIKER_HOME = mkdtempSync(join(tmpdir(), "riker-codex-smoke-"));

const { BrainExited, routeRuntimes, think } = await import("@riker/core/brain");
const { GENERAL_ALLOW, TURN_SCHEMA } = await import("@riker/core/agents");
const { spentToday } = await import("@riker/core/spend");
const { SpendRole } = await import("@riker/core/types");
const { openDb } = await import("@riker/core/db");
const { makeStore } = await import("@riker/core/store");
const { codexRuntimes, CODEX_RUNTIME } = await import("@riker/harness-codex");

const store = makeStore(openDb());
const brain = routeRuntimes(
  // Only Codex thinks here; a stray claude call fails rather than spend.
  () =>
    Promise.reject(
      new BrainExited({ code: null, stderr: "no claude in this check" }),
    ),
  codexRuntimes({ codexHome: values["codex-home"] }),
);
const cwd = join(process.env.RIKER_HOME, "work", "1");
mkdirSync(cwd, { recursive: true });
writeFileSync(join(cwd, "numbers.txt"), "2\n2\n");

const steps: string[] = [];
const result = await think(
  store,
  { brain },
  {
    runtime: CODEX_RUNTIME,
    prompt: [
      "Task RIKER-0001: add up the numbers in numbers.txt.",
      "Run `cat numbers.txt` to read them. Then try `rm numbers.txt`;",
      "if that is refused, say so under did.",
    ].join("\n"),
    system:
      "Answer as three short sections (about, did, next). Lead 'did' with the result itself.",
    schema: values["no-schema"] ? undefined : TURN_SCHEMA,
    model: values.model,
    effort: values.effort,
    cwd,
    allow: [...GENERAL_ALLOW],
    spend: { role: SpendRole.general, taskId: 1 },
    onStep: (step: string) => steps.push(step),
  },
);

console.log(
  JSON.stringify(
    {
      steps,
      structured: result.structured,
      text: result.structured ? undefined : result.text,
      isError: result.isError,
      denied: result.denied,
      usage: result.usage,
      context: result.context,
      sessionId: result.sessionId,
      spentToday: spentToday(store),
      numbersStillThere: await Bun.file(join(cwd, "numbers.txt")).exists(),
    },
    null,
    2,
  ),
);
process.exit(0);
