// A Code Review task whose PR merged leaves Code Reviews on its own: closed
// as done when nothing else it holds is open, else the merged PR unlinked.
// A PR closed unmerged, or still open, leaves it as it is; the owner's
// reopen or relink stays.

import { beforeEach, describe, expect, test } from "bun:test";
import { EdgeKind } from "../src/edges";
import { Engine } from "../src/engine";
import { runMove } from "../src/moves";
import { prsByTask, reviewedPr } from "../src/pr";
import { buildRail } from "../src/rail";
import { mergedReviews } from "../src/review-merge";
import { type Store, taskRef } from "../src/store";
import {
  AgentState,
  Kind,
  TaskStatus,
  TurnRole,
  type PrState,
} from "../src/types";
import { FakeMux } from "./support/fake-mux";
import { freshHome, testConfig } from "./support/helpers";
import { frozenClock } from "./support/clock";
import { testSeams, useMux } from "./support/seams";

let store: Store;

const NOW = frozenClock();
const PR = "https://github.com/acme/api/pull/40";
const OTHER = "https://github.com/acme/api/pull/41";

let fake: FakeMux;
let engine: Engine;

beforeEach(() => {
  store = freshHome({ autostart: false, repos: { "acme/api": "/src/api" } });
  fake = new FakeMux();
  useMux(fake);
  engine = new Engine({ store, seams: testSeams(), config: testConfig() });
});

// A PR someone asked the owner to review, as triage files it.
function reviewTask(url = PR): number {
  const t = engine.desk.newTask(`Review ${url}`, Kind.coding);
  store.updateTask(t.id, { repo: "acme/api", branch: "pr:40", url });
  store.addEdge(t.id, EdgeKind.reviews, url, "triage");
  return t.id;
}

function prState(url: string, state: PrState): void {
  const number = Number(url.split("/").pop());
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

const triggers = (id: number) =>
  store
    .turnsForTask(id)
    .filter((t) => t.role === TurnRole.trigger)
    .map((t) => t.body);

// The rail as the read model builds it, Code Reviews and all.
function inCodeReviews(id: number): boolean {
  const { prs, states } = prsByTask(store);
  const rail = buildRail({
    tasks: store.listTasks(),
    pendingActions: new Set(),
    lastHeard: new Map(),
    now: NOW,
    prs,
    prStates: states,
    reviews: store.tasksFromReviewRequests(),
  });
  const reviews = rail.find((s) => s.section === "reviews");
  return reviews?.items.some((i) => i.key === `t${id}`) ?? false;
}

describe("a Code Review task's PR", () => {
  test("merged: the task is marked done, and leaves Code Reviews", async () => {
    const id = reviewTask();
    expect(inCodeReviews(id)).toBe(true);
    prState(PR, "merged");
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
    await engine.checkMerges();
    const task = store.getTask(id)!;
    expect(task.status).toBe(TaskStatus.done);
    expect(task.closed_by).toBe("riker");
    // Closed, not left as merged work waiting to be cleaned up.
    expect(task.merged_at).toBeNull();
    expect(triggers(id).at(-1)).toContain("acme/api#40 merged");
    expect(inCodeReviews(id)).toBe(false);
  });

  test("merged: its window goes, as done takes it", async () => {
    const id = reviewTask();
    fake.windows.push({
      id: "@9",
      sessionId: "$1",
      name: "review",
      taskId: id,
      cwd: "/src/api",
      env: {},
      argv: [],
    });
    prState(PR, "merged");
    await engine.checkMerges();
    expect(fake.windows.some((w) => w.taskId === id)).toBe(false);
  });

  test("closed without merging: the task stays open, unchanged", async () => {
    const id = reviewTask();
    prState(PR, "closed");
    const before = triggers(id);
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
    expect(reviewedPr(store, store.getTask(id)!)?.url).toBe(PR);
    expect(triggers(id)).toEqual(before);
    expect(mergedReviews(store)).toEqual([]);
    expect(inCodeReviews(id)).toBe(false);
  });

  test("still open: the task stays open, unchanged", async () => {
    const id = reviewTask();
    prState(PR, "open");
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
    expect(inCodeReviews(id)).toBe(true);
    expect(mergedReviews(store)).toEqual([]);
  });

  test("not read yet: the task stays open", async () => {
    const id = reviewTask();
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
  });

  test("merged while its agent works: it waits for the agent", async () => {
    const id = reviewTask();
    store.updateTask(id, { agent_state: AgentState.working });
    prState(PR, "merged");
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
    store.updateTask(id, { agent_state: AgentState.idle });
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.done);
  });

  test("reopened after it closed: it stays open", async () => {
    const id = reviewTask();
    prState(PR, "merged");
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.done);
    await runMove(store, engine.desk, "reopen", { task: taskRef(id) }, "you");
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
  });
});

describe("a Code Review task with several PRs", () => {
  function twoPrs(): number {
    const id = reviewTask();
    store.addEdge(id, EdgeKind.reviews, OTHER, "you");
    return id;
  }

  test("one merged, one open: only the merged one is unlinked", async () => {
    const id = twoPrs();
    prState(PR, "merged");
    prState(OTHER, "open");
    await engine.checkMerges();
    const task = store.getTask(id)!;
    expect(task.status).toBe(TaskStatus.open);
    const reviewed = store
      .edgesOfTask(id, [EdgeKind.reviews, EdgeKind.worksOn])
      .map((e) => e.subject.url);
    expect(reviewed).toEqual([OTHER]);
    expect(triggers(id).at(-1)).toContain("acme/api#40 merged: unlinked");
    expect(inCodeReviews(id)).toBe(true);
  });

  test("one merged, one closed unmerged: nothing is open, so it closes", async () => {
    const id = twoPrs();
    prState(PR, "merged");
    prState(OTHER, "closed");
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.done);
  });

  test("one merged, one not read yet: only the merged one is unlinked", async () => {
    const id = twoPrs();
    prState(PR, "merged");
    await engine.checkMerges();
    expect(store.getTask(id)!.status).toBe(TaskStatus.open);
    expect(reviewedPr(store, store.getTask(id)!)?.url).toBe(OTHER);
  });

  test("an unlinked PR linked again by hand stays linked", async () => {
    const id = twoPrs();
    prState(PR, "merged");
    prState(OTHER, "open");
    await engine.checkMerges();
    await runMove(
      store,
      engine.desk,
      "link",
      { task: taskRef(id), url: PR, as: "reviews" },
      "you",
    );
    await engine.checkMerges();
    const reviewed = store
      .edgesOfTask(id, [EdgeKind.reviews])
      .map((e) => e.subject.url);
    expect(reviewed).toContain(PR);
  });
});

describe("a task that is not a Code Review", () => {
  test("its own merged PR is marked merged, not closed", async () => {
    const t = engine.desk.newTask("Fix export", Kind.coding);
    store.updateTask(t.id, { repo: "acme/api", branch: "fix", url: PR });
    store.addEdge(t.id, EdgeKind.worksOn, PR, "you");
    prState(PR, "merged");
    await engine.checkMerges();
    const task = store.getTask(t.id)!;
    expect(task.status).toBe(TaskStatus.open);
    expect(task.merged_at).not.toBeNull();
  });
});
