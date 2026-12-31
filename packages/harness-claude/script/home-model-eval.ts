// Real Home asks on two models, each on a new session in a scratch
// RIKER_HOME seeded the same way, to compare what they answer, what they
// did and what they cost before config.brain.assistantSimpleModel goes on by
// default (core/home-model.ts). Costs tokens: every ask is a real
// `claude -p` per model.
//
//   bun packages/core/script/home-model-eval.ts [--models haiku,sonnet] [--out file.json] [ask ...]
//
// Only the Assistant's calls reach claude; a move that would start a task's
// agent gets a canned answer.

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
import { simpleAsk } from "@riker/core/home-model";
import { paths } from "@riker/core/paths";
import { liveSeams } from "@riker/core/seams";
import { setToolsCliPath } from "@riker/core/self";
import { makeStore, type Store } from "@riker/core/store";
import {
  AgentState,
  Kind,
  Priority,
  SpendRole,
  TaskStatus,
  TurnRole,
} from "@riker/core/types";
import { FakeMux } from "@riker/core/test/support/fake-mux";

const SAMPLE = [
  "what is waiting?",
  "what's running right now?",
  "show RIKER-0002",
  "where is RIKER-0003 at?",
  "done RIKER-0004",
  "stop RIKER-0003",
  "start RIKER-0001",
  "make a task called Rotate the GitHub token",
];

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    models: { type: "string", default: "haiku,sonnet" },
    out: { type: "string" },
  },
  allowPositionals: true,
});
const asks = positionals.length ? positionals : SAMPLE;
const models = values.models!.split(",");

const TOOLS = resolve(import.meta.dir, "../../cli/src/riker-tools.ts");
setToolsCliPath(TOOLS);

function seed(store: Store): void {
  const rail = store.createProject({
    name: "rail-polish",
    tmuxSession: "rail-polish",
  });
  store.createProject({ name: "billing", tmuxSession: "billing" });
  const tasks = [
    {
      title: "Reply to Sam about the release date",
      kind: Kind.general,
      state: AgentState.waiting,
      says: "Should I say Friday or next Tuesday?",
    },
    {
      title: "Fix the flaky rail twins test",
      kind: Kind.coding,
      state: AgentState.ready,
      says: "PR #41 is up, tests green",
      project: rail.id,
    },
    {
      title: "Draft Q4 roadmap notes",
      kind: Kind.general,
      state: AgentState.working,
      says: null,
    },
    {
      title: "Bump bun to 1.4",
      kind: Kind.coding,
      state: AgentState.none,
      says: null,
      later: true,
    },
    {
      title: "Review PR #38: one-pager on Home",
      kind: Kind.task,
      state: AgentState.none,
      says: null,
      urgent: true,
    },
  ];
  for (const t of tasks) {
    const row = store.createTask({
      title: t.title,
      kind: t.kind,
      channel: "owner",
      projectId: t.project ?? null,
      priority: t.urgent ? Priority.urgent : undefined,
    });
    store.updateTask(row.id, {
      agent_state: t.state,
      agent_says: t.says,
      ...(t.later ? { status: TaskStatus.later } : {}),
    });
  }
}

interface Run {
  model: string;
  ask: string;
  simple: boolean;
  answer: string;
  steps: string[];
  costUsd: number | null;
  usage: ThoughtResult["usage"] | null;
  durationMs: number;
  denied: string[];
}

async function once(model: string, ask: string): Promise<Run> {
  process.env.RIKER_HOME = scratchHome("riker-home-eval-");
  removeAtExit(process.env.RIKER_HOME);
  const store = makeStore(openDb(paths.db()));
  ensureDocs();
  seed(store);
  const config = fixedConfig({
    ...DEFAULT_CONFIG,
    brain: {
      ...DEFAULT_CONFIG.brain,
      agentModel: "haiku",
      assistantModel: model,
    },
    autostart: false,
    spend: { capEnabled: false, dailyUsd: 0 },
  });
  let seen: ThoughtResult | null = null;
  const brain: AgentRuntime = async (call) => {
    if (call.spend?.role !== SpendRole.assistant) {
      return {
        text: "on it",
        structured: null,
        sessionId: null,
        durationMs: 1,
        isError: false,
      };
    }
    seen = await claudeRuntime(call, store);
    return seen;
  };
  const seams = liveSeams({ mux: new FakeMux(), brain });
  const engine = new Engine({ config, seams, store });
  const drain = setInterval(() => void engine.drainMoves(), 100);
  const home = store.homeTask();
  store.addTurn({
    taskId: home.id,
    role: TurnRole.you,
    author: "you",
    body: ask,
  });
  const simple = simpleAsk(store, store.turnsForTask(home.id));
  try {
    await Effect.runPromise(
      new AgentPool({ config, seams, store }).request(
        home.id,
        "the owner typed",
        "owner",
      ),
    );
  } finally {
    clearInterval(drain);
  }
  await engine.drainMoves();
  const turn = store
    .turnsForTask(home.id)
    .findLast((t) => t.role === TurnRole.agent);
  const result = seen as ThoughtResult | null;
  return {
    model,
    ask,
    simple,
    answer: turn?.body ?? "",
    steps: turn?.steps ? (JSON.parse(turn.steps) as string[]) : [],
    costUsd: result?.costUsd ?? null,
    usage: result?.usage ?? null,
    durationMs: result?.durationMs ?? 0,
    denied: result?.denied ?? [],
  };
}

const runs: Run[] = [];
for (const ask of asks) {
  for (const model of models) {
    const run = await once(model, ask);
    runs.push(run);
    console.log(
      `\n== ${model} | ${ask} | simple=${run.simple} | $${run.costUsd?.toFixed(4)} | ${run.durationMs}ms | ${JSON.stringify(run.usage)}`,
    );
    for (const s of run.steps) {
      console.log(`  step: ${s}`);
    }
    console.log(`  answer: ${run.answer.replace(/\n/g, "\n          ")}`);
  }
}

console.log("\n== totals");
for (const model of models) {
  const mine = runs.filter((r) => r.model === model);
  const cost = mine.reduce((n, r) => n + (r.costUsd ?? 0), 0);
  const ms = mine.reduce((n, r) => n + r.durationMs, 0);
  console.log(
    `${model}: ${mine.length} asks, $${cost.toFixed(4)} ($${(cost / mine.length).toFixed(4)} each), ${Math.round(ms / mine.length)}ms each`,
  );
}
if (values.out) {
  writeFileSync(values.out, JSON.stringify(runs, null, 2));
}
process.exit(0);
