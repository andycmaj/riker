// `bun run sim`: the real Riker on a scratch home, polling a fake GitHub
// (./github.ts) instead of gh. Triage, PR status, the rail, `riker-tools
// feedback` and nudges all run unchanged; `bun run sim:do` from another
// terminal (or a scenario) makes things happen on it. Never a real GitHub
// call: the api, the PR batch and Send are all the sim's.

import { triagePlugin } from "@riker/triage";
import { githubConfig, githubPlugin, type GithubComment } from "@riker/github";
import { slackConfig, slackPlugin } from "@riker/slack";
import { watch } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Thought, ThoughtResult } from "@riker/core/brain";
import { claudeRuntime } from "@riker/harness-claude";
import { DEFAULT_CONFIG, fixedConfig } from "@riker/core/config";
import { markNoticesSeen } from "@riker/core/notices";
import { openDb } from "@riker/core/db";
import { ensureDocs } from "@riker/core/docs";
import type { Engine } from "@riker/core/engine";
import type { EngineSetup } from "@riker/core/engine-layer";
import { configureLog, logger } from "@riker/core/log";
import {
  timedMux,
  TmuxMux,
  type MadeWorktree,
  type Worktree,
} from "@riker/core/mux";
import type { Sender } from "@riker/core/outbound";
import { taskPr } from "@riker/core/pr";
import { setGuidePrReviews } from "@riker/core/run-action";
import { paths } from "@riker/core/paths";
import { liveSeams } from "@riker/core/seams";
import { DEMO_AGENT_SUBCOMMAND, scriptArgv } from "@riker/core/self";
import { makeStore, type Store } from "@riker/core/store";
import { Kind, SpendRole, type TaskRow } from "@riker/core/types";
import { demoBrain, demoHome, useDemoHome } from "../demo";
import { makeCheckout, repoRoot, worktreeFor } from "./checkout";
import { applyEvent, playScenario, SCENARIOS } from "./events";
import { linkOpened, pointAt } from "./link";
import {
  emptyState,
  loadState,
  saveState,
  simApi,
  simMyPrs,
  simPrFetch,
  simReviews,
  SIM_REPO,
  SIM_TEAM,
  statePath,
  type SimState,
} from "./github";

const log = logger("sim");

export const SimBrain = { fake: "fake", haiku: "haiku" } as const;
export type SimBrain = (typeof SimBrain)[keyof typeof SimBrain];

export interface SimOptions {
  brain: SimBrain;
  scenario?: string;
}

function seed(store: Store, file: string): SimState {
  const source = repoRoot(dirname(fileURLToPath(import.meta.url)));
  const checkout = makeCheckout(source, paths.home());
  const work = store.createTask({
    title: "Simulated work on the riker checkout",
    summary:
      "A coding task on a scratch clone of Riker (no remote: nothing pushes). Its branch is a few real commits ahead of main; `bun run sim:do pr-open --mine` opens its PR.",
    kind: Kind.coding,
    repo: SIM_REPO,
    branch: checkout.work.branch,
    channel: "github",
    triageReason: "seeded by the sim",
  });
  store.updateTask(work.id, { worktree: checkout.work.path });
  const s = emptyState({
    checkout: checkout.path,
    base: checkout.base,
    commits: checkout.commits,
    work: { taskId: work.id, ...checkout.work },
  });
  saveState(file, s);
  return s;
}

// The demo's canned brain, but triage names a task after what it is about
// rather than "A demo ask".
async function simBrain(call: Thought, store: Store): Promise<ThoughtResult> {
  // A task action (the guided review) runs only on the owner's word, and
  // a canned answer reviews nothing: it is the one real model call.
  if (call.spend?.role === SpendRole.action) {
    return claudeRuntime(call, store);
  }
  const result = await demoBrain(call);
  const where = call.prompt.match(/^Where: (.+)$/m)?.[1];
  const props = call.schema?.properties ?? {};
  if (
    !("verdict" in props) ||
    !where ||
    typeof result.structured !== "object"
  ) {
    return result;
  }
  const title = where
    .replace(/^\S+ (PR|issue): /, "")
    .replace(/ \([^)]*\)$/, "");
  return { ...result, structured: { ...result.structured, title } };
}

// A task about a sim PR starts in a worktree on that PR's branch, so an
// agent (or a task action) has a real diff in front of it.
function simCwd(store: Store, task: TaskRow, file: string): string | null {
  if (task.worktree) {
    return task.worktree;
  }
  const pr = taskPr(store, task);
  const s = loadState(file);
  const pull =
    pr?.repo === s.repo ? s.pulls.find((p) => p.number === pr.number) : null;
  if (!pull || !s.checkout) {
    return null;
  }
  const path = worktreeFor(s.checkout, paths.home(), pull.head);
  store.updateTask(task.id, { worktree: path });
  return path;
}

// wt's pr:N asks GitHub for the PR's head; the sim's clone has no remote,
// so pr:N is the sim PR's own branch there. Anything else goes to wt.
class SimMux extends TmuxMux {
  constructor(
    socket: string | undefined,
    private readonly file: string,
  ) {
    super(socket);
  }

  override async worktree(w: Worktree): Promise<MadeWorktree> {
    const n = w.branch.match(/^pr:(\d+)$/)?.[1];
    const s = loadState(this.file);
    const pull = n ? s.pulls.find((p) => p.number === Number(n)) : null;
    if (!pull || !s.checkout) {
      return super.worktree(w);
    }
    return {
      path: worktreeFor(s.checkout, paths.home(), pull.head),
      branch: w.branch,
    };
  }
}

// What the sim's engine is built from, and what to do once it runs: hear
// the state file's writes now, and play the scenario.
export function simSetup(opts: SimOptions): {
  setup: EngineSetup;
  started: (engine: Engine) => void;
} {
  if (opts.scenario && !SCENARIOS[opts.scenario]) {
    throw new Error(
      `no scenario "${opts.scenario}" (one of ${Object.keys(SCENARIOS).join(", ")})`,
    );
  }
  useDemoHome(demoHome(process.env, "riker-sim-"));
  const store = makeStore(openDb());
  ensureDocs();
  markNoticesSeen(store);
  const file = statePath(paths.home());
  // The onboarding interview is not what the sim is for.
  store.kvSet("onboard.offered", new Date().toISOString());
  const state = loadState(file).checkout ? loadState(file) : seed(store, file);
  pointAt(paths.home());

  const haiku = opts.brain === SimBrain.haiku;
  const config = fixedConfig({
    ...DEFAULT_CONFIG,
    repos: { [SIM_REPO]: state.checkout ?? "" },
    github: { ...githubConfig.defaults, enabled: true, pollSeconds: 10 },
    slack: { ...slackConfig.defaults, enabled: false },
    brain: haiku
      ? { triageModel: "haiku", agentModel: "haiku", assistantModel: "haiku" }
      : DEFAULT_CONFIG.brain,
    spend: haiku ? { capEnabled: true, dailyUsd: 2 } : DEFAULT_CONFIG.spend,
    autostart: false,
    triage: {
      ...DEFAULT_CONFIG.triage,
      reviewTeams: [`${SIM_REPO.split("/")[0]}/${SIM_TEAM}`],
    },
    tmuxSocket: "riker-sim",
    log: { enabled: true, level: "info" },
  });
  configureLog(() => config.get().log);
  const tmux = timedMux(new SimMux(config.get().tmuxSocket, file));
  // Its PRs are not on GitHub: a review opens on the worktree, not the PR.
  setGuidePrReviews(false);
  // Send lands on the sim's GitHub as the owner's own doing.
  const sender: Sender = async (draft) => {
    if (draft.type !== "github_comment") {
      return "the sim has no Slack: nothing was sent";
    }
    const action = draft as GithubComment;
    const done = (() => {
      const s = loadState(file);
      const pr = action.number;
      const said = [
        applyEvent(s, { type: "comment", pr, by: s.me, body: action.body })
          .said,
      ];
      if (action.close === "approve") {
        said.push(
          applyEvent(s, {
            type: "review",
            pr,
            by: s.me,
            verdict: "approve",
            comments: 0,
            body: action.body,
          }).said,
        );
      }
      if (action.close === "merge") {
        said.push(applyEvent(s, { type: "merge", pr, by: s.me }).said);
      }
      saveState(file, s);
      return said.join("; ");
    })();
    return `sim: ${done}`;
  };
  const seams = liveSeams({
    mux: tmux,
    brain: haiku ? claudeRuntime : simBrain,
    sender,
  });
  const fake = fileURLToPath(new URL("../fake-claude.ts", import.meta.url));
  const github = githubPlugin({
    api: simApi(file),
    prs: simPrFetch(file),
    mine: simMyPrs(file),
    reviews: simReviews(file),
  });
  const setup: EngineSetup = {
    config,
    seams,
    store,
    noWorktrees: true,
    plugins: [triagePlugin(), github, slackPlugin()],
    launchOverride: (task, launch) => {
      const cwd = simCwd(store, task, file) ?? launch.cwd;
      const argv = haiku
        ? [launch.argv[0], "--model", "haiku", ...launch.argv.slice(1)]
        : [...scriptArgv(fake, DEMO_AGENT_SUBCOMMAND), task.title];
      return { ...launch, cwd, argv };
    },
  };

  const started = (engine: Engine) => {
    // A write to the state file is heard now, not on the next poll.
    let timer: ReturnType<typeof setTimeout> | null = null;
    watch(dirname(file), () => {
      if (timer) {
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        engine.spawn("sim poll", () => github.connector.poll(true));
      }, 300);
    });
    const scenario = opts.scenario;
    if (scenario) {
      engine.spawn("scenario", () =>
        playScenario(scenario, file, {
          onApplied: (done) => {
            log.info("scenario", { said: done.said });
            linkOpened(store, loadState(file), done);
          },
        }),
      );
    }
  };
  return { setup, started };
}
