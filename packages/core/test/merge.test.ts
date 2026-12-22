import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lane, laneOf } from "../src/lanes";
import { Engine } from "../src/engine";
import { checkMerges, unmergedWork } from "../src/merge";
import { TmuxMux } from "../src/mux";
import { type Connector, pluginOf } from "../src/plugins";
import { EdgeKind } from "../src/edges";
import type { Store } from "../src/store";
import {
  AgentState,
  Kind,
  TaskStatus,
  TurnRole,
  type TaskRow,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { config, freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();

let fake: FakeMux;

beforeEach(() => {
  store = freshHome({ repos: { "acme/api": "/src/api" } });
  fake = new FakeMux();
  useMux(fake);
});

function branchTask(branch = "fix-export") {
  const t = store.createTask({
    title: "Fix export",
    kind: Kind.coding,
    channel: "owner",
    repo: "acme/api",
    branch,
  });
  return t.id;
}

const triggers = (id: number) =>
  store
    .turnsForTask(id)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);

// One open task holds a PR, so a test with several tasks gives each its own.
function prState(
  id: number,
  state: "open" | "draft" | "closed" | "merged",
  number = 12,
) {
  const url = `https://github.com/acme/api/pull/${number}`;
  store.updateTask(id, { url });
  store.setPrStatus({
    subject_key: `github:acme/api#${number}`,
    repo: "acme/api",
    number,
    url,
    state,
    checks: "pass",
    review: "approved",
    mergeable: "unknown",
    queue: "none",
    queue_position: null,
    queue_reason: null,
    fetched_at: NOW.toISOString(),
    error: null,
  });
}

// Merged means a linked PR GitHub says merged, nothing else: a branch made
// from main with no commits is level with it, and git alone read that as
// landed and offered to remove a worktree holding uncommitted work.
describe("merged", () => {
  test("a fresh branch level with main and no PR is not merged", async () => {
    const id = branchTask();
    store.updateTask(id, { worktree: "/src/api.fix-export" });
    expect(await checkMerges(store, config())).toBe(0);
    const task = store.getTask(id)!;
    expect(task.merged_at).toBeNull();
    expect(laneOf(task, { hasPendingAction: false })).not.toBe(Lane.merged);
    expect(triggers(id).join("\n")).not.toContain("ready to clean up");
  });

  test("a merged PR marks the task merged, once, and it is not done", async () => {
    const id = branchTask();
    prState(id, "merged");
    expect(await checkMerges(store, config())).toBe(1);
    expect(await checkMerges(store, config())).toBe(0);
    const task = store.getTask(id)!;
    expect(task.merged_at).not.toBeNull();
    expect(task.status).toBe(TaskStatus.open);
    expect(laneOf(task, { hasPendingAction: false })).toBe(Lane.merged);
    expect(triggers(id).at(-1)).toContain("Merged (PR #12)");
  });

  test("an open, draft or closed PR is never merged", async () => {
    for (const [i, state] of (["open", "draft", "closed"] as const).entries()) {
      const id = branchTask(`b-${state}`);
      prState(id, state, 20 + i);
      expect(await checkMerges(store, config())).toBe(0);
      expect(store.getTask(id)!.merged_at).toBeNull();
    }
  });

  test("a mark with no merged PR behind it is undone", async () => {
    const bare = branchTask("bare");
    store.updateTask(bare, { merged_at: NOW.toISOString() });
    const closed = branchTask("closed");
    store.updateTask(closed, { merged_at: NOW.toISOString() });
    prState(closed, "closed");
    expect(await checkMerges(store, config())).toBe(2);
    expect(store.getTask(bare)!.merged_at).toBeNull();
    expect(store.getTask(closed)!.merged_at).toBeNull();
    expect(triggers(bare).at(-1)).toContain("not merged yet");
  });

  test("a linked PR not read yet changes nothing", async () => {
    const id = branchTask();
    store.updateTask(id, {
      url: "https://github.com/acme/api/pull/12",
      merged_at: NOW.toISOString(),
    });
    expect(await checkMerges(store, config())).toBe(0);
    expect(store.getTask(id)!.merged_at).not.toBeNull();
  });
});

// The turn that merges a PR is the one to look after: the clocks are minutes
// away, and GitHub's may be paused by a rate limit.
describe("a turn's end", () => {
  class Refresher implements Connector {
    readonly name = "refresher";
    readonly label = "Refresher";
    asked: number[] = [];
    attach() {}
    start() {}
    async refreshTask(task: TaskRow) {
      this.asked.push(task.id);
    }
  }

  function engineWith(c: Connector) {
    return new Engine({
      store,
      seams: testSeams(),
      config: testConfig(),
      offline: true,
      plugins: [pluginOf("p", { connectors: [c] })],
    });
  }

  test("an agent leaving working is a turn end; the first look and staying put are not", () => {
    const id = branchTask();
    const other = branchTask("other");
    store.updateTask(id, { agent_state: AgentState.working });
    store.updateTask(other, { agent_state: AgentState.working });
    const e = engineWith(new Refresher());
    expect(e.turnEnds()).toEqual([]);
    expect(e.turnEnds()).toEqual([]);
    store.updateTask(id, { agent_state: AgentState.idle });
    expect(e.turnEnds()).toEqual([id]);
    expect(e.turnEnds()).toEqual([]);
    store.updateTask(other, { agent_state: AgentState.ready });
    store.updateTask(id, { agent_state: AgentState.working });
    expect(e.turnEnds()).toEqual([other]);
    store.updateTask(id, { agent_state: AgentState.waiting });
    expect(e.turnEnds()).toEqual([id]);
  });

  test("marks it merged right away once its PR reads merged", async () => {
    const id = branchTask();
    const refresher = new Refresher();
    const e = engineWith(refresher);
    store.updateTask(id, { agent_state: AgentState.working });
    e.turnEnds();
    prState(id, "merged");
    store.updateTask(id, { agent_state: AgentState.ready });
    const [ended] = e.turnEnds();
    expect(await e.recheckMerge(ended)).toBe(true);
    expect(refresher.asked).toEqual([id]);
    expect(store.getTask(id)!.merged_at).not.toBeNull();
    expect(triggers(id).at(-1)).toContain("Merged (PR #12)");
    // Once: the clock's sweep after it finds nothing new.
    expect(await checkMerges(store, config())).toBe(0);
  });

  test("a turn's end on a branch with no PR does not mark it", async () => {
    const id = branchTask();
    const e = engineWith(new Refresher());
    expect(await e.recheckMerge(id)).toBe(false);
    expect(store.getTask(id)!.merged_at).toBeNull();
  });
});

describe("unmerged work at done", () => {
  function withPr(id: number, state: "open" | "closed" | "merged", n = 7) {
    store.addEdge(id, EdgeKind.follows, `github:acme/api#${n}`, "riker");
    store.setPrStatus({
      subject_key: `github:acme/api#${n}`,
      repo: "acme/api",
      number: n,
      url: `https://github.com/acme/api/pull/${n}`,
      state,
      checks: "pass",
      review: "none",
      mergeable: "clean",
      queue: "none",
      queue_position: null,
      queue_reason: null,
      fetched_at: "",
      error: null,
    });
  }
  const ask = (id: number) =>
    unmergedWork(store, testSeams(), config(), store.getTask(id)!);

  test("every task not merged asks, with or without a PR or branch", async () => {
    const chat = store.createTask({
      title: "Reply to Sam",
      kind: Kind.general,
      channel: "owner",
    });
    expect(await ask(chat.id)).toEqual({ why: null });
    const id = branchTask();
    fake.ahead.set("fix-export", 0);
    expect(await ask(id)).toEqual({ why: null });
    fake.ahead.delete("fix-export");
    expect(await ask(id)).toEqual({ why: null });
    const unmapped = store.createTask({
      title: "x",
      kind: Kind.coding,
      channel: "owner",
      repo: "acme/unmapped",
      branch: "y",
    });
    expect(await ask(unmapped.id)).toEqual({ why: null });
  });

  test("a branch with commits not in the base says how many", async () => {
    const id = branchTask();
    fake.ahead.set("fix-export", 4);
    expect(await ask(id)).toEqual({
      why: "Branch fix-export has 4 commits not merged",
    });
    fake.ahead.set("fix-export", 1);
    expect(await ask(id)).toEqual({
      why: "Branch fix-export has 1 commit not merged",
    });
  });

  test("merged, by mark or PR: nothing to ask", async () => {
    const marked = branchTask("a");
    store.updateTask(marked, { merged_at: NOW.toISOString() });
    expect(await ask(marked)).toBeNull();
    const viaPr = branchTask("c");
    withPr(viaPr, "merged");
    expect(await ask(viaPr)).toBeNull();
  });

  test("its PR speaks first: open or closed, whatever the branch holds", async () => {
    const id = branchTask();
    fake.ahead.set("fix-export", 4);
    withPr(id, "open");
    expect(await ask(id)).toEqual({ why: "PR #7 is open, not merged" });
    const closed = branchTask("other");
    withPr(closed, "closed", 8);
    expect(await ask(closed)).toEqual({ why: "PR #8 was closed, not merged" });
  });
});

describe("branchAhead (real git)", () => {
  async function sh(cwd: string, ...argv: string[]) {
    const proc = Bun.spawn(argv, {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
      },
    });
    if ((await proc.exited) !== 0) {
      throw new Error(
        `${argv.join(" ")}: ${await new Response(proc.stderr).text()}`,
      );
    }
  }

  test("branchAhead counts the branch's commits not in the base", async () => {
    const repo = mkdtempSync(join(tmpdir(), "riker-merge-"));
    const git = (...a: string[]) => sh(repo, "git", ...a);
    const commit = async (file: string) => {
      await Bun.write(join(repo, file), file);
      await git("add", file);
      await git("commit", "-qm", file);
    };
    await git("init", "-q", "-b", "main");
    await commit("a");
    await git("update-ref", "refs/remotes/origin/main", "main");
    const mux = new TmuxMux();
    await git("branch", "idle");
    expect(await mux.branchAhead(repo, "idle")).toBe(0);
    await git("checkout", "-qb", "work");
    await commit("b");
    await commit("c");
    await git("checkout", "-q", "main");
    expect(await mux.branchAhead(repo, "work")).toBe(2);
    // Merged on origin while the local main is behind: origin is the base.
    await git("update-ref", "refs/remotes/origin/main", "work");
    expect(await mux.branchAhead(repo, "work")).toBe(0);
    expect(await mux.branchAhead(repo, "nope")).toBeNull();
  });
});
