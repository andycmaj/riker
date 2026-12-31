// How long Home takes to answer: real asks in a row in one scratch Home,
// through the pool as the owner's line goes (so a session is resumed or left
// as it would be), with connector grants like the owner's. Prints each turn's
// wall time, where it went (claude's startup to its init line, the first
// reply, the requests), its context and whether it resumed. Costs tokens:
// every ask is a real `claude -p`.
//
//   bun packages/core/script/home-latency-bench.ts [--before] [--grants slack.read,notion.read,docs.read]
//     [--model sonnet] [--simple haiku] [--effort low] [--out runs.json] [ask ...]
//
// --before shows the model every connector tool (as before RIKER-1006), to
// compare. Only the Assistant's calls reach claude; a move that would start a
// task's agent gets a canned answer.

import * as Effect from "effect/Effect";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { AgentPool } from "@riker/core/agents";
import { removeAtExit, scratchHome } from "@riker/core/scratch-home";
import { type AgentRuntime, type ThoughtResult } from "@riker/core/brain";
import { claudeRuntime } from "../src/runtime";
import { DEFAULT_CONFIG, fixedConfig } from "@riker/core/config";
import { openDb } from "@riker/core/db";
import { ensureDocs } from "@riker/core/docs";
import { Engine } from "@riker/core/engine";
import { paths } from "@riker/core/paths";
import { liveSeams } from "@riker/core/seams";
import { setToolsCliPath } from "@riker/core/self";
import { makeStore } from "@riker/core/store";
import { Kind, SpendRole, TurnRole } from "@riker/core/types";
import { FakeMux } from "@riker/core/test/support/fake-mux";

const SAMPLE = [
  "what is waiting on me?",
  "make a coding task in rail-polish: the rail flickers when a task is archived",
  "show RIKER-0002",
  "move RIKER-0001 to later",
];

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    before: { type: "boolean", default: false },
    grants: { type: "string", default: "slack.read,notion.read,docs.read" },
    model: { type: "string", default: "sonnet" },
    simple: { type: "string", default: "haiku" },
    effort: { type: "string" },
    out: { type: "string" },
  },
  allowPositionals: true,
});
const asks = positionals.length ? positionals : SAMPLE;
const grants = values.grants ? values.grants.split(",") : [];

const TOOLS = resolve(import.meta.dir, "../../cli/src/riker-tools.ts");
setToolsCliPath(TOOLS);

process.env.RIKER_HOME = scratchHome("riker-home-bench-");
removeAtExit(process.env.RIKER_HOME);
const store = makeStore(openDb(paths.db()));
ensureDocs();
const rail = store.createProject({
  name: "rail-polish",
  tmuxSession: "rail-polish",
});
for (const title of [
  "Reply to Sam about the release date",
  "Fix the flaky rail twins test",
  "Draft Q4 roadmap notes",
]) {
  store.createTask({
    title,
    kind: Kind.general,
    channel: "owner",
    projectId: rail.id,
  });
}

const config = fixedConfig({
  ...DEFAULT_CONFIG,
  brain: {
    ...DEFAULT_CONFIG.brain,
    agentModel: "haiku",
    assistantModel: values.model!,
    assistantSimpleModel: values.simple!,
    ...(values.effort ? { assistantEffort: values.effort } : {}),
  },
  capabilities: {
    ...DEFAULT_CONFIG.capabilities,
    grants: { ...DEFAULT_CONFIG.capabilities.grants, assistant: grants },
  },
  autostart: false,
  spend: { capEnabled: false, dailyUsd: 0 },
});

let seen: ThoughtResult | null = null;
let model = "";
let resumed = false;
const brain: AgentRuntime = async (call, store) => {
  if (call.spend?.role !== SpendRole.assistant) {
    return {
      text: "on it",
      structured: null,
      sessionId: null,
      durationMs: 1,
      isError: false,
    };
  }
  if (values.before) {
    store.kvSet("mcp.tools", "[]");
  }
  model = call.model ?? "";
  resumed = Boolean(call.resume);
  seen = await claudeRuntime(call, store);
  return seen;
};
const seams = liveSeams({ mux: new FakeMux(), brain });

interface Run {
  ask: string;
  model: string;
  resumed: boolean;
  wallMs: number;
  initMs?: number;
  firstReplyMs?: number;
  requests: number;
  context?: number;
  cacheWrite?: number;
  costUsd?: number;
  steps: string[];
  answer: string;
}

const engine = new Engine({ config, seams, store });
const pool = new AgentPool({ config, seams, store });
const home = store.homeTask();
const runs: Run[] = [];
for (const ask of asks) {
  seen = null;
  store.addTurn({
    taskId: home.id,
    role: TurnRole.you,
    author: "you",
    body: ask,
  });
  const drain = setInterval(() => void engine.drainMoves(), 100);
  const started = Date.now();
  try {
    await Effect.runPromise(pool.request(home.id, "the owner typed", "owner"));
  } finally {
    clearInterval(drain);
  }
  const wallMs = Date.now() - started;
  await engine.drainMoves();
  const turn = store
    .turnsForTask(home.id)
    .findLast((t) => t.role === TurnRole.agent);
  const r = seen as ThoughtResult | null;
  const run: Run = {
    ask,
    model,
    resumed,
    wallMs,
    initMs: r?.timings?.initMs,
    firstReplyMs: r?.timings?.firstReplyMs,
    requests: r?.timings?.requests ?? 0,
    context: r?.context,
    cacheWrite: r?.usage?.cacheWrite,
    costUsd: r?.costUsd,
    steps: turn?.steps ? (JSON.parse(turn.steps) as string[]) : [],
    answer: turn?.body ?? "",
  };
  runs.push(run);
  console.log(
    `\n== ${ask}\n   ${model} ${resumed ? "resumed" : "new session"} | wall ${wallMs}ms | init ${run.initMs}ms | first reply ${run.firstReplyMs}ms | ${run.requests} requests | context ${run.context} | cache write ${run.cacheWrite} | $${run.costUsd?.toFixed(4)}`,
  );
  for (const s of run.steps) {
    console.log(`   step: ${s}`);
  }
  console.log(`   answer: ${run.answer.replace(/\n/g, "\n           ")}`);
}

const mean = (xs: number[]) =>
  xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0;
console.log(
  `\n== ${values.before ? "before (every connector tool shown)" : "after"}: ${runs.length} asks, wall ${mean(runs.map((r) => r.wallMs))}ms each, init ${mean(runs.map((r) => r.initMs ?? 0))}ms, first reply ${mean(runs.map((r) => r.firstReplyMs ?? 0))}ms, ${runs.filter((r) => r.resumed).length} resumed`,
);
if (values.out) {
  writeFileSync(values.out, JSON.stringify(runs, null, 2));
}
process.exit(0);
